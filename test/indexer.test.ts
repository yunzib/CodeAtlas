/**
 * @file 索引服务集成测试：覆盖首次索引、增量、删除与排除规则。
 * Indexer integration tests covering first index, incremental updates, deletion, and exclusions.
 *
 * 职责 / Responsibilities:
 * - 在临时工作区中跑完整链路：扫描 → 解析 → 提取 → SQLite → 搜索。
 * - 通过最终 ready 消息中的 `indexed N` 验证只重解析脏文件。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主；WASM 由测试辅助复制到临时目录。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IndexerService } from '../src/core/indexer';
import { readScanManifest } from '../src/core/scanManifest';
import type { IndexConfig, IndexSaveError, IndexStatus } from '../src/core/types';
import { canonicalFileUri } from '../src/core/uri';
import { createTempDir, createWasmDir } from './helpers';

let wasmDir: string;
let workspace: string;
let externalRoot: string;
let indexer: IndexerService;
const statuses: IndexStatus[] = [];

const config: IndexConfig = {
  exclude: ['**/build/**', '**/node_modules/**'],
  maxFileSizeKB: 1024,
  includePaths: [],
  defines: [],
  maxCandidates: 100,
  parseWorkersThread: 1,
};

/** 找到某次索引之后的第一条 ready 状态 / Find the first ready status after a marker. */
function readyAfter(marker: number): IndexStatus | undefined {
  return statuses.slice(marker).find((status) => status.phase === 'ready');
}

/** 等待文件系统 mtime 跨过增量判定阈值 / Wait for a distinguishable mtime. */
async function waitForMtime(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

beforeAll(async () => {
  wasmDir = await createWasmDir();
  workspace = await createTempDir('codeatlas-index-');
  externalRoot = await createTempDir('codeatlas-index-external-');
  await fs.writeFile(
    path.join(externalRoot, 'external.hpp'),
    'struct ExternalType { int value; };\n',
  );
  await fs.writeFile(path.join(workspace, 'a.cpp'), 'int alpha() { return 1; }\n');
  await fs.writeFile(path.join(workspace, 'b.cpp'), 'struct Beta { int value; };\n');
  await fs.mkdir(path.join(workspace, 'build'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'build', 'generated.cpp'), 'int generated;\n');

  indexer = new IndexerService({
    folders: [workspace],
    cacheDir: path.join(workspace, '.cache'),
    wasmDir,
    config,
    onStatus: (status) => statuses.push(status),
  });
  await indexer.init();
  expect(indexer.stats().files).toBe(0);
  await indexer.startFullIndex();
});

afterAll(async () => {
  await indexer?.dispose();
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(externalRoot, { recursive: true, force: true });
  await fs.rm(wasmDir, { recursive: true, force: true });
});

describe('IndexerService', () => {
  it('runs the full pipeline, updates only dirty files, and removes deleted files', async () => {
    // 首次索引：排除 build/，只索引两个文件。
    expect(indexer.stats().files).toBe(2);
    expect(indexer.stats().symbols).toBeGreaterThanOrEqual(3);
    expect(indexer.search({ query: 'alpha', limit: 10 })[0]?.name).toBe('alpha');
    expect(readyAfter(0)?.message).toContain('indexed 2');

    // 修改一个文件：增量重扫只应重新解析它。
    await waitForMtime();
    await fs.writeFile(path.join(workspace, 'a.cpp'), 'int gamma() { return 2; }\n');
    const afterModify = statuses.length;
    await indexer.reindex(false);
    expect(readyAfter(afterModify)?.message).toContain('indexed 1');
    expect(indexer.search({ query: 'gamma', limit: 10 })[0]?.name).toBe('gamma');
    expect(indexer.search({ query: 'alpha', limit: 10 })).toHaveLength(0);

    const aUri = canonicalFileUri(path.join(workspace, 'a.cpp'));
    const functionDefinitions = indexer.findDefinitions({
      query: 'gamma',
      limit: 5,
      currentUri: aUri,
      currentLine: 0,
      kinds: ['function', 'method'],
    });
    expect(functionDefinitions[0]?.name).toBe('gamma');

    // 删除文件：索引记录必须同步删除，避免跳转到不存在的路径。
    await fs.rm(path.join(workspace, 'b.cpp'));
    const afterDelete = statuses.length;
    await indexer.reindex(false);
    expect(readyAfter(afterDelete)?.phase).toBe('ready');
    expect(indexer.stats().files).toBe(1);
    expect(indexer.search({ query: 'Beta', limit: 10 })).toHaveLength(0);

    // 排除目录中的新文件不应改变索引规模。
    await fs.writeFile(path.join(workspace, 'build', 'ignored.cpp'), 'int ignored;\n');
    await indexer.reindex(false);
    expect(indexer.stats().files).toBe(1);

    // 强制重扫：即使文件未变化也重新解析。
    const afterForce = statuses.length;
    await indexer.reindex(true);
    expect(readyAfter(afterForce)?.message).toContain('indexed 1');

    // L1 includePaths：工作区外目录也进入扫描范围。
    indexer.updateConfig({ ...config, includePaths: [externalRoot] });
    await indexer.reindex(true);
    expect(indexer.stats().files).toBe(2);
    expect(indexer.search({ query: 'ExternalType', limit: 10 })[0]?.name).toBe('ExternalType');

    // 移除外部 includePaths 后，只保留工作区内的文件；工作区默认全扫，不再有 include 过滤。
    indexer.updateConfig({ ...config, includePaths: [] });
    await indexer.reindex(true);
    expect(indexer.stats().files).toBe(1);
    expect(indexer.search({ query: 'ExternalType', limit: 10 })).toHaveLength(0);
  });

  it('indexes existing files and scans without indexing via separate modes', async () => {
    const localWorkspace = await createTempDir('codeatlas-existing-');
    const cacheDir = path.join(localWorkspace, '.cache');
    const onePath = path.join(localWorkspace, 'one.cpp');
    const twoPath = path.join(localWorkspace, 'two.cpp');
    await fs.writeFile(onePath, 'int scan_only_one() { return 1; }\n');
    const service = new IndexerService({
      folders: [localWorkspace],
      cacheDir,
      wasmDir,
      config,
    });
    await service.init();
    try {
      // 首次全量索引会顺带写入扫描清单。
      await service.startFullIndex();
      expect(service.stats().files).toBe(1);
      expect(await readScanManifest(cacheDir)).toBeDefined();

      // 新增文件后只扫描：符号索引不变，但清单必须包含新文件。
      await fs.writeFile(twoPath, 'int scan_only_two() { return 2; }\n');
      await service.startScanOnly();
      expect(service.stats().files).toBe(1);
      const manifest = await readScanManifest(cacheDir);
      expect(manifest?.files.map((file) => path.basename(file.path)).sort()).toEqual([
        'one.cpp',
        'two.cpp',
      ]);

      // 从清单索引：无需再次遍历目录，新文件进入符号索引。
      await service.indexExistingFiles();
      expect(service.stats().files).toBe(2);
      expect(service.search({ query: 'scan_only_two', limit: 5 })[0]?.name).toBe('scan_only_two');

      // 强制重解析已有清单，文件内容变化会反映到符号表。
      await fs.writeFile(onePath, 'int scan_only_one_updated() { return 3; }\n');
      await service.indexExistingFiles();
      const oneSymbols = service
        .getSymbolsByFile(canonicalFileUri(onePath), 20)
        .map((symbol) => symbol.name);
      expect(oneSymbols).toContain('scan_only_one_updated');
      expect(oneSymbols).not.toContain('scan_only_one');

      // 清单之外的旧记录不会被误删；删除清理仍由 Scan + Index 负责。
      await fs.rm(twoPath);
      await service.indexExistingFiles();
      expect(service.stats().files).toBe(2);
    } finally {
      await service.dispose();
      await fs.rm(localWorkspace, { recursive: true, force: true });
    }
  });

  it('reports save failures without aborting the in-memory index', async () => {
    const localWorkspace = await createTempDir('codeatlas-save-error-');
    const blockedRoot = await createTempDir('codeatlas-blocked-cache-');
    // 用一个普通文件占住 cacheDir，模拟只读共享/无权限目录。
    const blockedCache = path.join(blockedRoot, 'cache');
    await fs.writeFile(blockedCache, 'not a directory');
    await fs.writeFile(path.join(localWorkspace, 'a.cpp'), 'int saved_symbol() { return 1; }\n');
    const errors: IndexSaveError[] = [];

    const service = new IndexerService({
      folders: [localWorkspace],
      cacheDir: blockedCache,
      wasmDir,
      config,
      onSaveError: (error) => errors.push(error),
    });
    await service.init();
    try {
      await service.indexFile(path.join(localWorkspace, 'a.cpp'));
      await service.flush().catch(() => undefined);

      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0]?.cacheDir).toBe(blockedCache);
      // 落盘失败不影响内存索引。
      expect(service.search({ query: 'saved_symbol', limit: 5 })[0]?.name).toBe('saved_symbol');
    } finally {
      await service.dispose();
      await fs.rm(localWorkspace, { recursive: true, force: true });
      await fs.rm(blockedRoot, { recursive: true, force: true });
    }
  });

  it('masks kernel transparent macros only inside a detected kernel tree', async () => {
    const sdk = await createTempDir('codeatlas-sdk-');
    await fs.mkdir(path.join(sdk, 'kernel', 'include', 'linux'), { recursive: true });
    await fs.writeFile(path.join(sdk, 'kernel', 'include', 'linux', 'kernel.h'), '#define __init\n');
    await fs.writeFile(path.join(sdk, 'kernel', 'include', 'linux', 'init.h'), '#define __initdata\n');
    await fs.mkdir(path.join(sdk, 'kernel', 'drivers'), { recursive: true });
    await fs.mkdir(path.join(sdk, 'app'), { recursive: true });
    const driver = path.join(sdk, 'kernel', 'drivers', 'foo.c');
    const widget = path.join(sdk, 'app', 'widget.cpp');
    await fs.writeFile(
      driver,
      'static int __init foo_init(void) { return 0; }\nstatic int foo_data __initdata;\n',
    );
    await fs.writeFile(widget, 'struct Widget { void __init(); };\n');

    const logs: string[] = [];
    const service = new IndexerService({
      folders: [sdk],
      cacheDir: path.join(sdk, '.cache'),
      wasmDir,
      config,
      onLog: (message) => logs.push(message),
    });
    try {
      await service.init();
      await service.startFullIndex();

      const driverSymbols = service.getSymbolsByFile(canonicalFileUri(driver), 20);
      const init = driverSymbols.find((symbol) => symbol.name === 'foo_init');
      expect(init?.kind).toBe('function');
      expect(init?.scope).toBe('');
      expect(driverSymbols.map((symbol) => symbol.name)).toContain('foo_data');
      expect(driverSymbols.map((symbol) => symbol.name)).not.toContain('__initdata');

      // 同一工作区里的普通 C++ 不受预设影响。
      expect(
        service.getSymbolsByFile(canonicalFileUri(widget), 20).map((symbol) => symbol.name),
      ).toContain('__init');
      expect(logs.some((message) => message.includes('detected kernel tree'))).toBe(true);
    } finally {
      await service.dispose();
      await fs.rm(sdk, { recursive: true, force: true });
    }
  });
});

describe('IndexerService references and device tree', () => {
  const EXTENDED_CONFIG: IndexConfig = {
    exclude: [],
    maxFileSizeKB: 1024,
    includePaths: [],
    defines: [],
    maxCandidates: 100,
    parseWorkersThread: 1,
  };

  it('scans references only in the declaring file and its direct includers', async () => {
    const ws = await createTempDir('codeatlas-refs-');
    const header = path.join(ws, 'include', 'lib.h');
    const caller = path.join(ws, 'include', 'a.c');
    const taker = path.join(ws, 'include', 'c.c');
    const outsider = path.join(ws, 'other', 'b.c');
    await fs.mkdir(path.dirname(header), { recursive: true });
    await fs.mkdir(path.dirname(outsider), { recursive: true });
    await fs.writeFile(header, 'void shared_api(void);\nstatic void local_helper(void) {}\n');
    await fs.writeFile(
      caller,
      '#include "lib.h"\nvoid a(void) { shared_api(); }\nstatic int local(void) { local_helper(); return 0; }\n',
    );
    await fs.writeFile(taker, '#include <lib.h>\nvoid c(void) { void (*fn)(void) = &shared_api; (void)fn; }\n');
    // 未 include 头文件：同名调用不应计入引用。
    await fs.writeFile(outsider, 'void b(void) { shared_api(); }\n');

    const service = new IndexerService({
      folders: [ws],
      cacheDir: path.join(ws, '.cache'),
      wasmDir,
      config: EXTENDED_CONFIG,
    });
    try {
      await service.init();
      await service.startFullIndex();

      const references = await service.findReferences('shared_api', canonicalFileUri(header));
      const files = new Set(references.map((reference) => reference.uri));
      expect(files.has(canonicalFileUri(caller))).toBe(true);
      expect(files.has(canonicalFileUri(taker))).toBe(true);
      expect(files.has(canonicalFileUri(outsider))).toBe(false);
      expect(references.length).toBe(2);

      // file-local 符号只扫声明文件。
      const localReferences = await service.findReferences(
        'local_helper',
        canonicalFileUri(header),
        { fileLocal: true },
      );
      expect(localReferences.every((reference) => reference.uri === canonicalFileUri(header))).toBe(
        true,
      );
      expect(localReferences).toEqual([]);
    } finally {
      await service.dispose();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it('indexes device tree nodes and labels and resolves label jumps', async () => {
    const ws = await createTempDir('codeatlas-dts-');
    const dtsi = path.join(ws, 'soc.dtsi');
    const board = path.join(ws, 'board.dts');
    await fs.writeFile(dtsi, 'uart0: serial@1000 {\n\tstatus = "okay";\n};\n');
    await fs.writeFile(board, '#include "soc.dtsi"\n/ {\n\tserial0 = &uart0;\n};\n');

    const service = new IndexerService({
      folders: [ws],
      cacheDir: path.join(ws, '.cache'),
      wasmDir,
      config: EXTENDED_CONFIG,
    });
    try {
      await service.init();
      await service.startFullIndex();

      const symbols = service.getSymbolsByFile(canonicalFileUri(dtsi), 20);
      expect(symbols.map((symbol) => `${symbol.kind}:${symbol.name}`)).toContain('dts_label:uart0');
      expect(symbols.map((symbol) => `${symbol.kind}:${symbol.name}`)).toContain(
        'dts_node:serial@1000',
      );

      // 从 `&uart0` 跳到标签定义。
      const definitions = service.findDefinitions({
        query: 'uart0',
        limit: 10,
        currentUri: canonicalFileUri(board),
        currentLine: 2,
      });
      expect(definitions[0]?.uri).toBe(canonicalFileUri(dtsi));

      // dts 里的 #include 走既有的 include 解析。
      const include = await service.resolveInclude(board, 'soc.dtsi', true);
      expect(include?.uri).toBe(canonicalFileUri(dtsi));
    } finally {
      await service.dispose();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

describe('IndexerService call hierarchy', () => {
  it('groups incoming calls by caller and resolves outgoing callees', async () => {
    const ws = await createTempDir('codeatlas-calls-');
    const header = path.join(ws, 'include', 'api.h');
    const first = path.join(ws, 'include', 'first.c');
    const second = path.join(ws, 'include', 'second.c');
    const outsider = path.join(ws, 'other', 'outsider.c');
    await fs.mkdir(path.dirname(header), { recursive: true });
    await fs.mkdir(path.dirname(outsider), { recursive: true });
    await fs.writeFile(header, 'int api(int value);\n');
    await fs.writeFile(
      first,
      '#include "api.h"\nstatic int helper(void) { return 1; }\nint caller_a(int x) {\n\tapi(x);\n\treturn api(x) + helper();\n}\n',
    );
    await fs.writeFile(second, '#include <api.h>\nint caller_b(void) {\n\treturn api(2);\n}\n');
    await fs.writeFile(outsider, 'int caller_c(void) {\n\treturn api(3);\n}\n');

    const service = new IndexerService({
      folders: [ws],
      cacheDir: path.join(ws, '.cache'),
      wasmDir,
      config: {
        exclude: [],
        maxFileSizeKB: 1024,
        includePaths: [],
        defines: [],
        maxCandidates: 100,
        parseWorkersThread: 1,
      },
    });
    try {
      await service.init();
      await service.startFullIndex();

      const incoming = await service.findIncomingCalls('api', canonicalFileUri(header));
      const callers = new Map(incoming.map((call) => [call.callerName, call]));
      expect([...callers.keys()].sort()).toEqual(['caller_a', 'caller_b']);
      // 同一调用者里的两处调用合并成一组。
      expect(callers.get('caller_a')?.callRanges).toHaveLength(2);
      expect(callers.get('caller_a')?.callerUri).toBe(canonicalFileUri(first));
      expect(callers.get('caller_b')?.callRanges).toHaveLength(1);

      // 出边：两个被调用者（api 解析到头文件，helper 是本地 static）。
      const outgoing = await service.findOutgoingCalls(
        'caller_a',
        canonicalFileUri(first),
        2,
        5,
      );
      const callees = new Map(outgoing.map((call) => [call.calleeName, call]));
      expect([...callees.keys()].sort()).toEqual(['api', 'helper']);
      expect(callees.get('api')?.calleeUri).toBe(canonicalFileUri(header));
      expect(callees.get('api')?.callRanges).toHaveLength(2);
      expect(callees.get('helper')?.calleeUri).toBe(canonicalFileUri(first));
    } finally {
      await service.dispose();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

describe('IndexerService paged search', () => {
  it('returns pages and module facets through the service', async () => {
    const ws = await createTempDir('codeatlas-search-page-');
    await fs.writeFile(
      path.join(ws, 'app.cppm'),
      'export module app;\nexport int alpha_one() { return 1; }\nexport int alpha_two() { return 2; }\n',
    );
    const service = new IndexerService({
      folders: [ws],
      cacheDir: path.join(ws, '.cache'),
      wasmDir,
      config: {
        exclude: [],
        maxFileSizeKB: 1024,
        includePaths: [],
        defines: [],
        maxCandidates: 100,
        parseWorkersThread: 1,
      },
    });
    try {
      await service.init();
      await service.startFullIndex();

      const first = service.searchPage({ query: 'alpha', limit: 1 });
      expect(first.items).toHaveLength(1);
      expect(first.hasMore).toBe(true);
      const second = service.searchPage({ query: 'alpha', limit: 1, offset: 1 });
      expect(second.items).toHaveLength(1);
      expect(second.items[0]?.name).not.toBe(first.items[0]?.name);
      expect(second.hasMore).toBe(false);
      expect(service.listModules()).toEqual([{ name: 'app', files: 1 }]);
    } finally {
      await service.dispose();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

describe('IndexerService workspace diagnostics', () => {
  it('summarizes parse errors, unresolved imports, and duplicate interfaces', async () => {
    const ws = await createTempDir('codeatlas-workspace-diag-');
    await fs.writeFile(path.join(ws, 'broken.cpp'), 'int broken( {\n');
    await fs.writeFile(path.join(ws, 'app.cppm'), 'export module app;\nimport missing.module;\n');
    await fs.writeFile(path.join(ws, 'dup1.cppm'), 'export module dup.demo;\nexport int one();\n');
    await fs.writeFile(path.join(ws, 'dup2.ixx'), 'export module dup.demo;\nexport int two();\n');
    await fs.writeFile(
      path.join(ws, 'impl.cpp'),
      'module dup.demo;\nint three() { return 3; }\n',
    );
    const service = new IndexerService({
      folders: [ws],
      cacheDir: path.join(ws, '.cache'),
      wasmDir,
      config: {
        exclude: [],
        maxFileSizeKB: 1024,
        includePaths: [],
        defines: [],
        maxCandidates: 100,
        parseWorkersThread: 1,
      },
    });
    try {
      await service.init();
      await service.startFullIndex();

      const report = service.workspaceDiagnostics();
      expect(report.parseErrorFileCount).toBe(1);
      expect(report.parseErrorFiles.map((file) => path.basename(file.path))).toEqual([
        'broken.cpp',
      ]);
      expect(report.unresolvedImportCount).toBe(1);
      expect(report.unresolvedImports).toEqual([
        { name: 'missing.module', importers: 1 },
      ]);
      expect(report.duplicateModuleInterfaceCount).toBe(1);
      expect(report.duplicateModuleInterfaces).toHaveLength(1);
      expect(report.duplicateModuleInterfaces[0]?.name).toBe('dup.demo');
      expect(
        report.duplicateModuleInterfaces[0]?.files.map((file) => path.basename(file.path)),
      ).toEqual(['dup1.cppm', 'dup2.ixx']);
      expect(report.truncated).toBe(false);
    } finally {
      await service.dispose();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

describe('IndexerService partial scans', () => {
  it('keeps indexed files that an incomplete scan did not reach', async () => {
    const ws = await createTempDir('codeatlas-partial-scan-');
    let deepDir = ws;
    // 超过扫描器默认 64 层，触发 partial，而不是只靠 mock。
    for (let depth = 0; depth < 70; depth++) {
      deepDir = path.join(deepDir, 'd');
    }
    const deepFile = path.join(deepDir, 'deep.cpp');
    await fs.mkdir(deepDir, { recursive: true });
    await fs.writeFile(deepFile, 'int deep_symbol() { return 1; }\n');
    await fs.writeFile(path.join(ws, 'top.cpp'), 'int top_symbol() { return 2; }\n');

    const partialStatuses: IndexStatus[] = [];
    const service = new IndexerService({
      folders: [ws],
      cacheDir: path.join(ws, '.cache'),
      wasmDir,
      config: {
        exclude: [],
        maxFileSizeKB: 1024,
        includePaths: [],
        defines: [],
        maxCandidates: 100,
        parseWorkersThread: 1,
      },
      onStatus: (status) => partialStatuses.push(status),
    });
    try {
      await service.init();
      await service.indexFile(deepFile);
      expect(service.stats().files).toBe(1);
      expect(service.search({ query: 'deep_symbol', limit: 5 })[0]?.name).toBe('deep_symbol');

      await service.startFullIndex(true);

      // 深目录文件在 partial 扫描中未出现，但旧索引记录必须保留。
      expect(service.stats().files).toBe(2);
      expect(service.search({ query: 'deep_symbol', limit: 5 })[0]?.name).toBe('deep_symbol');
      expect(service.search({ query: 'top_symbol', limit: 5 })[0]?.name).toBe('top_symbol');
      expect(partialStatuses.at(-1)?.message).toContain('scan incomplete');
    } finally {
      await service.dispose();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

describe('IndexerService include completion', () => {
  it('lists bounded directories and source/header files without escaping roots', async () => {
    const ws = await createTempDir('codeatlas-include-completion-');
    const includeDir = path.join(ws, 'include', 'ui');
    await fs.mkdir(path.join(includeDir, 'sub'), { recursive: true });
    await fs.writeFile(path.join(includeDir, 'widget.h'), 'struct Widget {};\n');
    await fs.writeFile(path.join(includeDir, 'panel.hpp'), 'struct Panel {};\n');
    await fs.writeFile(path.join(includeDir, 'notes.txt'), 'not a header\n');
    const main = path.join(ws, 'main.cpp');
    await fs.writeFile(main, '#include <ui/\n');
    const service = new IndexerService({
      folders: [ws],
      cacheDir: path.join(ws, '.cache'),
      wasmDir,
      config: {
        exclude: [],
        maxFileSizeKB: 1024,
        includePaths: [],
        defines: [],
        maxCandidates: 100,
        parseWorkersThread: 1,
      },
    });
    try {
      await service.init();

      const entries = await service.includeCompletion(main, 'ui/', false, 100);
      expect(entries.map((entry) => entry.name)).toEqual([
        'ui/sub/',
        'ui/panel.hpp',
        'ui/widget.h',
      ]);
      expect(entries[0]?.directory).toBe(true);

      // 空前缀列出根下的目录，便于逐级进入 include/。
      const rootEntries = await service.includeCompletion(main, '', false, 100);
      expect(
        rootEntries.some((entry) => entry.name === 'include/' && entry.directory),
      ).toBe(true);

      expect(await service.includeCompletion(main, '../', false, 100)).toEqual([]);
      expect(await service.includeCompletion(main, '/etc', false, 100)).toEqual([]);
      expect(await service.includeCompletion(main, 'ui/', false, 1)).toHaveLength(1);
    } finally {
      await service.dispose();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

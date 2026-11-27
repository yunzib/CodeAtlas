/**
 * @file 系统头与模块兜底测试：覆盖只解析根、include 闭包、std 映射。
 * Tests for resolve-only roots, include-closure fallback, and std module mapping.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IndexerService } from '../src/core/indexer';
import type { IndexConfig } from '../src/core/types';
import { canonicalFileUri } from '../src/core/uri';
import { createTempDir, createWasmDir } from './helpers';

let wasmDir: string;
let workspace: string;
let sysroot: string;

const baseConfig: IndexConfig = {
  exclude: [],
  maxFileSizeKB: 1024,
  includePaths: [],
  defines: [],
  maxCandidates: 100,
  parseWorkersThread: 1,
};

beforeAll(async () => {
  wasmDir = await createWasmDir();
  workspace = await createTempDir('codeatlas-stdlib-ws-');
  sysroot = await createTempDir('codeatlas-stdlib-sys-');
  await fs.mkdir(path.join(sysroot, 'bits'), { recursive: true });
  await fs.writeFile(
    path.join(sysroot, 'stdio.h'),
    'int printf(const char *format, ...);\nint puts(const char *text);\n',
  );
  await fs.writeFile(path.join(sysroot, 'a.h'), '#include "b.h"\n');
  await fs.writeFile(path.join(sysroot, 'b.h'), 'int deep_symbol(void);\n');
  await fs.writeFile(
    path.join(sysroot, 'macro.h'),
    [
      'namespace std _GLIBCXX_VISIBILITY(default)',
      '{',
      '_GLIBCXX_BEGIN_NAMESPACE_CONTAINER',
      '  template<typename _Tp>',
      '    class gadget',
      '    {',
      '    };',
      '_GLIBCXX_END_NAMESPACE_CONTAINER',
      '}',
      '',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(sysroot, 'bits', 'std.cc'),
    'module;\n#include <b.h>\nexport module std;\n',
  );
  await fs.writeFile(path.join(sysroot, 'bits', 'std.compat.cc'), 'export module std.compat;\n');
  await fs.writeFile(
    path.join(workspace, 'main.c'),
    '#include <stdio.h>\n#include <a.h>\nint main(void) { return printf("x"); }\n',
  );
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(sysroot, { recursive: true, force: true });
  await fs.rm(wasmDir, { recursive: true, force: true });
});

function makeIndexer(config: IndexConfig): IndexerService {
  return new IndexerService({
    folders: [workspace],
    cacheDir: path.join(workspace, '.cache'),
    wasmDir,
    config,
  });
}

describe('resolve-only include roots', () => {
  it('resolves system headers without adding them to the scan set', async () => {
    const indexer = makeIndexer({
      ...baseConfig,
      resolvePaths: [sysroot],
      resolveDepth: 2,
    });
    await indexer.init();
    try {
      const mainPath = path.join(workspace, 'main.c');
      const resolved = await indexer.resolveInclude(mainPath, 'stdio.h', false);
      expect(resolved?.uri).toBe(canonicalFileUri(path.join(sysroot, 'stdio.h')));

      await indexer.startFullIndex();
      // resolvePaths 不参与全量扫描：只有工作区的 main.c 入库。
      expect(indexer.stats().files).toBe(1);
    } finally {
      await indexer.dispose();
    }
  });

  it('finds declarations in the include closure and respects depth', async () => {
    const indexer = makeIndexer({
      ...baseConfig,
      resolvePaths: [sysroot],
      resolveDepth: 1,
    });
    await indexer.init();
    try {
      const mainPath = path.join(workspace, 'main.c');
      const source = await fs.readFile(mainPath, 'utf8');
      const direct = await indexer.findDefinitionInIncludes('printf', mainPath, source);
      expect(direct?.uri).toBe(canonicalFileUri(path.join(sysroot, 'stdio.h')));

      // 深度 1 只解析 a.h，看不到 b.h 里的 deep_symbol。
      expect(await indexer.findDefinitionInIncludes('deep_symbol', mainPath, source)).toBeUndefined();

      indexer.updateConfig({ ...baseConfig, resolvePaths: [sysroot], resolveDepth: 2 });
      const deep = await indexer.findDefinitionInIncludes('deep_symbol', mainPath, source);
      expect(deep?.uri).toBe(canonicalFileUri(path.join(sysroot, 'b.h')));
    } finally {
      await indexer.dispose();
    }
  });

  it('finds declarations hidden behind unknown macros', async () => {
    const indexer = makeIndexer({
      ...baseConfig,
      resolvePaths: [sysroot],
      resolveDepth: 1,
    });
    await indexer.init();
    try {
      const mainPath = path.join(workspace, 'main.c');
      // libstdc++ 用 `_GLIBCXX_*` 宏包裹命名空间和声明；提取器看不到 `gadget` 时，
      // 文本兜底仍应定位到 `class gadget`。
      const hit = await indexer.findDefinitionInIncludes(
        'gadget',
        mainPath,
        '#include <macro.h>\nstd::gadget<int> value;\n',
        'std',
      );
      expect(hit?.uri).toBe(canonicalFileUri(path.join(sysroot, 'macro.h')));
      expect(hit?.line).toBe(4);
    } finally {
      await indexer.dispose();
    }
  });
});

describe('module map', () => {
  it('resolves std and its sibling without indexing the whole root', async () => {
    const indexer = makeIndexer({
      ...baseConfig,
      resolvePaths: [sysroot],
      resolveDepth: 2,
      modules: { std: path.join(sysroot, 'bits', 'std.cc') },
    });
    await indexer.init();
    try {
      const mainPath = path.join(workspace, 'main.c');
      await indexer.indexFile(path.join(sysroot, 'bits', 'std.cc'));
      await indexer.indexFile(path.join(sysroot, 'bits', 'std.compat.cc'));
      const std = await indexer.resolveModule('std', mainPath);
      expect(std?.uri).toBe(canonicalFileUri(path.join(sysroot, 'bits', 'std.cc')));

      const compat = await indexer.resolveModule('std.compat', mainPath);
      expect(compat?.uri).toBe(canonicalFileUri(path.join(sysroot, 'bits', 'std.compat.cc')));

      expect(await indexer.resolveModule('std.unknown', mainPath)).toBeUndefined();

      // `import std;` 作为闭包起点：std.cc -> b.h，深度 3 内可达。
      const source = 'import std;\nint main(void) { return deep_symbol(); }\n';
      const hit = await indexer.findDefinitionInIncludes('deep_symbol', mainPath, source);
      expect(hit?.uri).toBe(canonicalFileUri(path.join(sysroot, 'b.h')));

      // 全量索引只扫工作区，但显式映射的模块源必须保留。
      await indexer.startFullIndex();
      expect(indexer.stats().files).toBe(3);
    } finally {
      await indexer.dispose();
    }
  });
});

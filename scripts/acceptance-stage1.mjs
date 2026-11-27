/**
 * @file 阶段一验收：用打包后的 Worker 在无构建文件的内核子集上跑完整链路。
 * Stage-one acceptance: run the packaged worker against a build-file-free kernel subset.
 *
 * 职责 / Responsibilities:
 * - 生成临时工作区与缓存目录，启动 dist/indexWorker.js。
 * - 通过 RPC 完成 init → ready → stats → search → definitions。
 * - 断言全局搜索与名字跳转可用，并输出验收摘要。
 * - 断言内核源码树里的透明宏被遮罩，树外的 C++ 不受影响（单文件、语法、诊断、解析池）。
 * - 断言同子树亲和与 `<asm/...>` 的架构解析在打包后的 Worker 里生效。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，因此不验证 UI 渲染。
 * - 不生成 Makefile/CMake/compile_commands.json，确保索引不依赖构建信息。
 * - 只用于本地/CI 验收，不参与 VSIX 打包。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workerPath = path.join(root, 'dist', 'indexWorker.js');
const wasmDir = path.join(root, 'dist', 'wasm');

/** 简单断言 / Minimal assertion. */
function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** 等待指定状态下标之后的 ready / Wait for a ready status after a marker. */
function waitForReady(client, marker, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const status = client.statuses.slice(marker).find((entry) => entry.phase === 'ready');
      if (status) {
        clearInterval(timer);
        resolve(status);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for ready'));
      }
    }, 50);
  });
}

/**
 * 写入无构建文件的内核子集。
 * Write a kernel subset without build files.
 *
 * 布局与真实 SDK 一致：内核树在 `kernel/`，U-Boot 树在 `u-boot/`，
 * 各自带自己的 `include/`。这样同子树亲和才有区分度。
 * Mirrors a real SDK layout so subtree affinity has something to separate.
 */
async function writeKernelSubset(workspace) {
  const kernelRoot = path.join(workspace, 'kernel');
  const includeDir = path.join(kernelRoot, 'include', 'linux');
  const schedDir = path.join(kernelRoot, 'kernel', 'sched');
  const archDir = path.join(kernelRoot, 'arch', 'x86', 'kernel');
  await fs.mkdir(includeDir, { recursive: true });
  await fs.mkdir(schedDir, { recursive: true });
  await fs.mkdir(archDir, { recursive: true });

  await fs.writeFile(
    path.join(includeDir, 'sched.h'),
    `#ifndef _LINUX_SCHED_H
#define _LINUX_SCHED_H

struct task_struct {
  int pid;
  unsigned long state;
};

enum task_state { TASK_RUNNING, TASK_INTERRUPTIBLE };

struct task_struct *find_task_by_pid(int pid);
void schedule(void);

#ifdef CONFIG_SMP
int smp_processor_id(void);
#else
int raw_smp_processor_id(void);
#endif

#endif
`,
  );

  // 同名头文件的兄弟树：kernel/ 与 u-boot/ 各有一份，用于验证同子树亲和。
  const ubootDir = path.join(workspace, 'u-boot', 'include', 'linux');
  await fs.mkdir(ubootDir, { recursive: true });
  await fs.writeFile(
    path.join(ubootDir, 'sched.h'),
    'struct task_struct { int uboot_pid; };\nvoid schedule(void);\n',
  );

  // 各架构各自的 asm/io.h：`<asm/io.h>` 必须解析到当前文件所在的 arch。
  for (const arch of ['x86', 'arm']) {
    const asmDir = path.join(kernelRoot, 'arch', arch, 'include', 'asm');
    await fs.mkdir(asmDir, { recursive: true });
    await fs.writeFile(path.join(asmDir, 'io.h'), `static inline void ${arch}_writeb(void) {}\n`);
  }

  await fs.writeFile(
    path.join(schedDir, 'core.c'),
    `#include <linux/sched.h>

struct task_struct *find_task_by_pid(int pid) {
  return 0;
}

void schedule(void) {
}
`,
  );

  await fs.writeFile(
    path.join(archDir, 'smp.c'),
    `#include <linux/sched.h>

#ifdef CONFIG_SMP
int smp_processor_id(void) {
  return 0;
}
#endif
`,
  );
}

/**
 * 启动 Worker 并建立最小 RPC 客户端。
 * Start the worker and create a minimal RPC client.
 */
function createClient() {
  // stdout/stderr 必须在构造时开启，否则 Worker 内部错误不会显示。
  const worker = new Worker(workerPath, { stdout: true, stderr: true });
  worker.stdout.on('data', (chunk) => process.stdout.write(`[worker] ${chunk}`));
  worker.stderr.on('data', (chunk) => process.stderr.write(`[worker] ${chunk}`));
  let closing = false;
  const pending = new Map();
  const statuses = [];
  let nextId = 1;
  let resolveReady;
  let rejectReady;
  let readyTimer;

  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  readyTimer = setTimeout(() => rejectReady(new Error('Timed out waiting for index ready')), 60_000);

  worker.on('message', (message) => {
    if (message.kind === 'response') {
      const entry = pending.get(message.id);
      if (!entry) {
        return;
      }
      pending.delete(message.id);
      if (message.error) {
        entry.reject(new Error(message.error.message));
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    if (message.kind === 'event' && message.event === 'status') {
      statuses.push(message.data);
      if (message.data.phase === 'ready') {
        clearTimeout(readyTimer);
        resolveReady(message.data);
      } else if (message.data.phase === 'error') {
        clearTimeout(readyTimer);
        rejectReady(new Error(message.data.message ?? 'Indexing failed'));
      }
    } else if (message.kind === 'event' && message.event === 'error') {
      console.error('[worker error]', message.data);
    }
  });

  worker.on('error', (error) => {
    if (!closing) {
      console.error('[worker crash]', error);
    }
    rejectReady(error);
  });
  worker.on('exit', (code) => {
    // terminate() 会以非零码退出，这是主动关闭而不是故障。
    if (!closing && code !== 0) {
      console.error(`[worker exit] code ${code}`);
      rejectReady(new Error(`Worker exited with code ${code}`));
    }
  });

  return {
    worker,
    statuses,
    ready,
    async terminate() {
      closing = true;
      await worker.terminate();
    },
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout: ${method}`));
        }, 30_000);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        worker.postMessage({ kind: 'request', id, method, params });
      });
    },
  };
}

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-ws-'));
const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-cache-'));
// 内核树之外的目录，用来确认方言预设不影响普通 C++。
const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-outside-'));
// 模拟编译器 sysroot：只参与解析，不进入工作区扫描。
const toolchainDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-toolchain-'));
const toolchainInclude = path.join(toolchainDir, 'include');
const client = createClient();

try {
  await writeKernelSubset(workspace);
  await fs.mkdir(path.join(toolchainInclude, 'bits'), { recursive: true });
  await fs.writeFile(
    path.join(toolchainInclude, 'stdio.h'),
    'int printf(const char *format, ...);\n',
  );
  await fs.writeFile(
    path.join(toolchainInclude, 'vector'),
    '#include <bits/stl_vector.h>\nnamespace std { namespace pmr { using vector = ::std::vector<int>; } }\n',
  );
  // 与 libstdc++ 一样，声明被未知宏包裹，提取器看不到 class vector。
  await fs.writeFile(
    path.join(toolchainInclude, 'bits', 'stl_vector.h'),
    [
      'namespace std _GLIBCXX_VISIBILITY(default)',
      '{',
      '_GLIBCXX_BEGIN_NAMESPACE_CONTAINER',
      '  template<typename _Tp>',
      '    class vector',
      '    {',
      '    };',
      '_GLIBCXX_END_NAMESPACE_CONTAINER',
      '}',
      '',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(toolchainInclude, 'bits', 'std.cc'),
    'module;\n#include <stdio.h>\n#include <vector>\nexport module std;\n',
  );

  await client.request('init', {
    folders: [workspace],
    cacheDir,
    wasmDir,
    config: {
      exclude: ['**/.git/**', '**/node_modules/**'],
      maxFileSizeKB: 4096,
      includePaths: [],
      resolvePaths: [toolchainInclude],
      resolveDepth: 2,
      modules: { std: path.join(toolchainInclude, 'bits', 'std.cc') },
      defines: [],
      maxCandidates: 100,
    },
  });

  // 默认不再自动全量索引；验收显式启动。
  await client.request('startFullIndex');

  const ready = await client.ready;
  const stats = await client.request('stats');  assert(stats.files >= 3, `expected at least 3 indexed files, got ${stats.files}`);
  assert(stats.symbols >= 8, `expected at least 8 symbols, got ${stats.symbols}`);

  const search = await client.request('search', { query: 'task_str', limit: 10 });
  assert(search.some((symbol) => symbol.name === 'task_struct'), 'task_struct not found by prefix search');

  const schedule = await client.request('search', { query: 'schedule', limit: 10 });
  assert(schedule.some((symbol) => symbol.name === 'schedule'), 'schedule not found');

  // 用索引返回的 URI，验证扩展宿主当前文件 URI 与存储格式一致。
  const files = await client.request('files');
  const coreUri = files.find((file) => file.path.replace(/\\/g, '/').endsWith('/kernel/sched/core.c'))?.uri;
  assert(coreUri, 'core.c was not indexed');
  const definitions = await client.request('definitions', {
    query: 'task_struct',
    limit: 10,
    currentUri: coreUri,
    currentLine: 0,
  });
  const definition = definitions.find((symbol) => symbol.name === 'task_struct');
  assert(definition, 'definition for task_struct not found');
  assert(definition.uri.endsWith('/include/linux/sched.h'), 'task_struct should resolve to the header');
  assert(definition.role === 'definition', 'task_struct should be a definition');

  const conditional = search.find((symbol) => symbol.name === 'smp_processor_id');
  if (conditional) {
    assert(conditional.conditional === true, 'CONFIG_SMP symbol should be marked conditional');
  }

  // 同子树亲和：kernel/ 与 u-boot/ 有同名 task_struct 时，从 kernel 文件出发优先 kernel/。
  const ubootDefinitions = await client.request('definitions', {
    query: 'task_struct',
    limit: 10,
    currentUri: coreUri,
    currentLine: 0,
  });
  assert(
    ubootDefinitions[0]?.uri.endsWith('/kernel/include/linux/sched.h'),
    `subtree affinity must prefer kernel/: ${ubootDefinitions.map((item) => item.uri).join(', ')}`,
  );

  // `<asm/io.h>` 按当前文件所在架构解析，不能落到别的 arch。
  const archInclude = await client.request('resolveInclude', {
    path: path.join(workspace, 'kernel', 'arch', 'x86', 'kernel', 'smp.c'),
    name: 'asm/io.h',
    quoted: false,
  });
  assert(
    archInclude?.uri.endsWith('/arch/x86/include/asm/io.h'),
    `asm/io.h must resolve to the current arch, got ${archInclude?.uri}`,
  );
  const genericInclude = await client.request('resolveInclude', {
    path: path.join(workspace, 'kernel', 'kernel', 'sched', 'core.c'),
    name: 'linux/sched.h',
    quoted: false,
  });
  assert(
    genericInclude?.uri.endsWith('/include/linux/sched.h'),
    `<linux/sched.h> must resolve through include/, got ${genericInclude?.uri}`,
  );

  // 只扫描：新文件进入清单但符号索引不变。
  await fs.writeFile(
    path.join(workspace, 'kernel', 'kernel', 'sched', 'scan_only.c'),
    'int scan_only_new(void) { return 0; }\n',
  );
  const scanMarker = client.statuses.length;
  await client.request('scanOnly');
  const scanReady = await waitForReady(client, scanMarker);
  const statsAfterScan = await client.request('stats');
  assert(
    statsAfterScan.files === stats.files,
    `scan only must not index files, got ${statsAfterScan.files}`,
  );
  assert(scanReady.message.includes('Scan only'), 'scan only summary missing');

  // 仅索引已有文件：从清单索引新文件，不重新扫描目录。
  const existingMarker = client.statuses.length;
  await client.request('indexExisting');
  const existingReady = await waitForReady(client, existingMarker);
  const statsAfterExisting = await client.request('stats');
  assert(
    statsAfterExisting.files === stats.files + 1,
    `expected one new indexed file, got ${statsAfterExisting.files}`,
  );
  const newSymbol = await client.request('search', { query: 'scan_only_new', limit: 10 });
  assert(
    newSymbol.some((symbol) => symbol.name === 'scan_only_new'),
    'scan_only_new not indexed from manifest',
  );
  console.log('[acceptance] scan only:', scanReady.message);
  console.log('[acceptance] index existing:', existingReady.message);

  // 内核方言：透明宏遮罩只作用于被识别为内核树的文件，树外的普通 C++ 不受影响。
  await fs.writeFile(path.join(workspace, 'kernel', 'include', 'linux', 'kernel.h'), '#define __init\n');
  await fs.writeFile(path.join(workspace, 'kernel', 'include', 'linux', 'init.h'), '#define __initdata\n');
  const driverPath = path.join(workspace, 'kernel', 'drivers', 'foo.c');
  const widgetPath = path.join(outsideDir, 'widget.cpp');
  await fs.mkdir(path.dirname(driverPath), { recursive: true });
  const driverSource = [
    'static int __init foo_init(void) { return 0; }',
    'static struct foo_priv { int count; } foo_default;',
    // 未遮罩时这一行会留下 ERROR 节点，用作下面的对照。
    'static struct foo_priv foo_plain __initdata;',
    'static DEVICE_ATTR_RW(foo_rw);',
    '',
  ].join('\n');
  await fs.writeFile(driverPath, driverSource);
  await fs.writeFile(widgetPath, 'struct Widget { void __init(); };\n');
  await client.request('indexFile', { path: driverPath });
  await client.request('indexFile', { path: widgetPath });

  /**
   * 断言内核驱动被遮罩 / Assert the kernel driver is masked.
   *
   * @param label 断言来源 / Label of the indexing path.
   * @param expectOutside 是否同时断言树外 C++；全量索引会清理扫描范围之外的文件记录。
   * @returns 驱动文件的 URI / Driver file URI.
   */
  async function assertDialect(label, expectOutside) {
    const indexed = await client.request('files');
    const driverUri = indexed.find((file) => file.path === driverPath)?.uri;
    const widgetUri = indexed.find((file) => file.path === widgetPath)?.uri;
    assert(driverUri, `${label}: files were not indexed`);
    assert(!expectOutside || widgetUri, `${label}: outside C++ was not indexed`);
    const symbols = await client.request('symbolsByFile', { uri: driverUri, limit: 50 });
    const names = symbols.map((symbol) => symbol.name);
    const init = symbols.find((symbol) => symbol.name === 'foo_init');
    assert(
      init && init.kind === 'function' && init.scope === '',
      `${label}: foo_init should be a plain function, got ${JSON.stringify(init)}`,
    );
    assert(
      names.includes('foo_default') && names.includes('count') && names.includes('foo_plain'),
      `${label}: annotated struct/variable symbols are missing: ${names.join(', ')}`,
    );
    assert(
      !names.includes('foo_rw') && !names.includes('__initdata'),
      `${label}: macro names leaked into the index: ${names.join(', ')}`,
    );
    if (!expectOutside) {
      return driverUri;
    }
    const widget = await client.request('symbolsByFile', { uri: widgetUri, limit: 50 });
    assert(
      widget.some((symbol) => symbol.name === '__init'),
      `${label}: C++ outside the kernel tree must stay untouched`,
    );
    return driverUri;
  }

  const driverUri = await assertDialect('indexFile', true);

  // 语法提示与 L1 诊断共用遮罩；不传 path 时无法探测源码树，假错误仍然存在，作为对照。
  const maskedSyntax = await client.request('syntax', {
    uri: driverUri,
    text: driverSource,
    version: 1,
    path: driverPath,
  });
  assert(maskedSyntax.diagnostics.length === 0, `masked kernel file should have no syntax error: ${JSON.stringify(maskedSyntax.diagnostics)}`);
  const unmaskedSyntax = await client.request('syntax', {
    uri: `${driverUri}?unmasked`,
    text: driverSource,
    version: 1,
  });
  assert(unmaskedSyntax.diagnostics.length > 0, 'control: unmasked kernel idioms should report a syntax error');
  const issues = await client.request('diagnostics', {
    path: driverPath,
    text: driverSource,
    version: 2,
    includeIndexRules: false,
  });
  assert(
    Array.isArray(issues) && issues.length === 0,
    `L1 diagnostics should be empty for a masked kernel file: ${JSON.stringify(issues)}`,
  );

  // 全量索引经过解析 Worker 池；workerData 里的方言必须同样生效。
  const reindexMarker = client.statuses.length;
  await client.request('reindex', { force: true });
  await waitForReady(client, reindexMarker);
  await assertDialect('reindex', false);

  // 引用查找：调用与取地址只在声明文件与其直接 includer 里扫描。
  const refDtsi = path.join(workspace, 'kernel', 'include', 'linux', 'refs.h');
  await fs.writeFile(refDtsi, 'void ref_target(void);\n');
  const refCaller = path.join(workspace, 'kernel', 'kernel', 'sched', 'refs.c');
  await fs.writeFile(refCaller, '#include <linux/refs.h>\nvoid use_refs(void) { void (*fn)(void) = &ref_target; ref_target(); (void)fn; }\n');
  const refOutsider = path.join(outsideDir, 'outsider.c');
  await fs.writeFile(refOutsider, 'void outsider(void) { ref_target(); }\n');
  for (const file of [refDtsi, refCaller, refOutsider]) {
    await client.request('indexFile', { path: file });
  }
  const refFiles = await client.request('files');
  const refHeaderUri = refFiles.find((file) => file.path === refDtsi)?.uri;
  const refCallerUri = refFiles.find((file) => file.path === refCaller)?.uri;
  assert(refHeaderUri && refCallerUri, 'reference fixture files were not indexed');
  const references = await client.request('references', {
    name: 'ref_target',
    uri: refHeaderUri,
    fileLocal: false,
    limit: 50,
  });
  assert(
    references.some((location) => location.uri === refCallerUri),
    `call site was not found: ${JSON.stringify(references)}`,
  );
  assert(
    references.every((location) => location.uri === refCallerUri),
    `non-includer files must be excluded: ${JSON.stringify(references)}`,
  );
  assert(references.length === 2, `expected a call and an address-of, got ${references.length}`);

  // 调用层级：入边按调用者分组，出边解析被调用者声明。
  const incoming = await client.request('incomingCalls', {
    name: 'ref_target',
    uri: refHeaderUri,
    fileLocal: false,
    limit: 20,
  });
  assert(
    incoming.length === 1 && incoming[0].callerName === 'use_refs',
    `incoming calls should group under use_refs: ${JSON.stringify(incoming)}`,
  );
  assert(
    incoming[0].callRanges.length === 1,
    `address-of must not count as an incoming call: ${JSON.stringify(incoming[0].callRanges)}`,
  );
  const outgoing = await client.request('outgoingCalls', {
    name: 'use_refs',
    uri: refCallerUri,
    startLine: 1,
    endLine: 1,
    limit: 20,
  });
  assert(
    outgoing.some(
      (call) => call.calleeName === 'ref_target' && call.calleeUri === refHeaderUri,
    ),
    `outgoing call did not resolve to the declaration: ${JSON.stringify(outgoing)}`,
  );
  console.log('[acceptance] call hierarchy: incoming grouped by caller, outgoing resolved');

  // dts/dtsi：节点与标签进入索引，`&label` 能跳到标签定义。
  const dtsiPath = path.join(workspace, 'kernel', 'arch', 'arm64', 'boot', 'dts', 'soc.dtsi');
  const dtsPath = path.join(workspace, 'kernel', 'arch', 'arm64', 'boot', 'dts', 'board.dts');
  await fs.mkdir(path.dirname(dtsPath), { recursive: true });
  await fs.writeFile(dtsiPath, 'uart0: serial@1000 {\n\tstatus = "okay";\n};\n');
  await fs.writeFile(dtsPath, '#include "soc.dtsi"\n/ {\n\tserial0 = &uart0;\n};\n');
  await client.request('indexFile', { path: dtsiPath });
  await client.request('indexFile', { path: dtsPath });
  const dtsFiles = await client.request('files');
  const dtsiUri = dtsFiles.find((file) => file.path === dtsiPath)?.uri;
  const dtsUri = dtsFiles.find((file) => file.path === dtsPath)?.uri;
  assert(dtsiUri && dtsUri, 'device tree files were not indexed');
  const dtsSymbols = await client.request('symbolsByFile', { uri: dtsiUri, limit: 20 });
  assert(
    dtsSymbols.some((symbol) => symbol.kind === 'dts_label' && symbol.name === 'uart0'),
    `device tree label missing: ${JSON.stringify(dtsSymbols.map((symbol) => symbol.name))}`,
  );
  const dtsDefinitions = await client.request('definitions', {
    query: 'uart0',
    limit: 10,
    currentUri: dtsUri,
    currentLine: 2,
  });
  assert(dtsDefinitions[0]?.uri === dtsiUri, '&uart0 did not resolve to the label');
  const dtsInclude = await client.request('resolveInclude', {
    path: dtsPath,
    name: 'soc.dtsi',
    quoted: true,
  });
  assert(dtsInclude?.uri === dtsiUri, 'dts include did not resolve');

  // 标准库：resolvePaths 只解析不扫描，F12 在 include/import 闭包里兜底；
  // `import std` 通过 modules 映射进入 std.cc 再展开。
  const stdlibPath = path.join(workspace, 'stdlib', 'main.cpp');
  await fs.mkdir(path.dirname(stdlibPath), { recursive: true });
  await fs.writeFile(
    stdlibPath,
    '#include <stdio.h>\n#include <vector>\nint main(void) { printf("x"); std::vector<int> v; }\n',
  );
  const stdioInclude = await client.request('resolveInclude', {
    path: stdlibPath,
    name: 'stdio.h',
    quoted: false,
  });
  assert(
    stdioInclude?.uri.endsWith('/include/stdio.h'),
    `<stdio.h> must resolve through resolvePaths, got ${stdioInclude?.uri}`,
  );
  const printfFallback = await client.request('definitionFallback', {
    name: 'printf',
    path: stdlibPath,
    text: '#include <stdio.h>\nint main(void) { return printf("x"); }\n',
  });
  assert(
    printfFallback?.uri.endsWith('/include/stdio.h') && printfFallback.line === 0,
    `printf fallback failed: ${JSON.stringify(printfFallback)}`,
  );
  const vectorFallback = await client.request('definitionFallback', {
    name: 'vector',
    path: stdlibPath,
    text: '#include <vector>\nstd::vector<int> values;\n',
    scope: 'std',
  });
  assert(
    vectorFallback?.uri.endsWith('/bits/stl_vector.h'),
    `std::vector fallback must skip the pmr alias and reach the class: ${JSON.stringify(vectorFallback)}`,
  );
  const stdModule = await client.request('resolveModule', {
    path: stdlibPath,
    name: 'std',
  });
  assert(
    stdModule?.uri.endsWith('/bits/std.cc'),
    `import std must use the module map, got ${stdModule?.uri}`,
  );
  const importFallback = await client.request('definitionFallback', {
    name: 'printf',
    path: stdlibPath,
    text: 'import std;\nint main(void) { return printf("x"); }\n',
  });
  assert(
    importFallback?.uri.endsWith('/include/stdio.h'),
    `printf through import std failed: ${JSON.stringify(importFallback)}`,
  );
  console.log('[acceptance] stdlib: header, printf, std::vector, import std');

  console.log('[acceptance] references: call and address-of only, includers only');
  console.log('[acceptance] device tree: label jump and include');
  console.log('[acceptance] dialect: kernel tree masked, C++ outside the tree untouched');

  console.log('[acceptance] ready:', ready.message);
  console.log('[acceptance] stats:', JSON.stringify(stats));
  console.log('[acceptance] search task_str:', search.map((symbol) => symbol.name).join(', '));
  console.log(
    '[acceptance] definition task_struct ->',
    definitions.map((symbol) => `${symbol.name}@${symbol.uri}`).join(', '),
  );
  console.log('[acceptance] PASS: stage-one indexing, search, and navigation');
} finally {
  await client.terminate();
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(cacheDir, { recursive: true, force: true });
  await fs.rm(outsideDir, { recursive: true, force: true });
  await fs.rm(toolchainDir, { recursive: true, force: true });
}

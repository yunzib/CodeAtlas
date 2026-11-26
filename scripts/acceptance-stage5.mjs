/**
 * @file 阶段五验收：验证打包后 Worker 的诊断 RPC。
 * Stage-five acceptance for the packaged worker's diagnostics RPC.
 *
 * 职责 / Responsibilities:
 * - 构造包含有效/缺失 include、有效/缺失模块与未索引文件的工作区。
 * - 通过 startFullIndex 建立索引，再断言 L1/L2 诊断、开关与上限。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，因此不验证 Problems 面板渲染。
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

/** 创建最小 RPC 客户端，并等待首次 ready。 / Minimal RPC client that waits for the first ready. */
function createClient() {
  const worker = new Worker(workerPath, { stdout: true, stderr: true });
  worker.stdout.on('data', (chunk) => process.stdout.write(`[worker] ${chunk}`));
  worker.stderr.on('data', (chunk) => process.stderr.write(`[worker] ${chunk}`));
  const pending = new Map();
  let nextId = 1;
  let closing = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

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
      if (message.data.phase === 'ready') {
        resolveReady(message.data);
      } else if (message.data.phase === 'error') {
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
    if (!closing && code !== 0) {
      console.error(`[worker exit] code ${code}`);
      rejectReady(new Error(`Worker exited with code ${code}`));
    }
  });

  return {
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

/** 默认诊断配置 / Default diagnostics configuration. */
function diagnosticsConfig(overrides = {}) {
  return {
    enabled: true,
    maxPerFile: 50,
    rules: {
      'syntax-error': true,
      'unindexed-file': true,
      'unresolved-include': true,
      'unresolved-import': true,
    },
    ...overrides,
  };
}

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-diag-'));
const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-diag-cache-'));
const client = createClient();

try {
  const mainPath = path.join(workspace, 'main.cpp');
  const modulePath = path.join(workspace, 'main.cppm');
  const moduleImplPath = path.join(workspace, 'demo.cppm');
  const headerPath = path.join(workspace, 'ok.h');
  const newPath = path.join(workspace, 'new.cpp');

  await fs.writeFile(headerPath, 'int ok_header;\n');
  await fs.writeFile(mainPath, '#include "ok.h"\n#include "missing.h"\n\nint main() { return 0; }\n');
  await fs.writeFile(moduleImplPath, 'export module demo;\nexport int demo_value();\n');
  await fs.writeFile(
    modulePath,
    'export module app;\nimport demo;\nimport missing.module;\nimport another.missing;\n',
  );

  await client.request('init', {
    folders: [workspace],
    cacheDir,
    wasmDir,
    config: {
      exclude: ['**/.git/**'],
      maxFileSizeKB: 4096,
      includePaths: [],
      defines: [],
      maxCandidates: 100,
    },
  });
  await client.request('startFullIndex');
  await client.ready;

  const mainText = await fs.readFile(mainPath, 'utf8');
  const mainIssues = await client.request('diagnostics', {
    path: mainPath,
    text: mainText,
    version: 1,
    config: diagnosticsConfig(),
    includeIndexRules: true,
  });
  assert(
    mainIssues.some(
      (issue) => issue.code === 'unresolved-include' && issue.data?.name === 'missing.h',
    ),
    'missing.h should be reported as unresolved',
  );
  assert(
    !mainIssues.some((issue) => issue.code === 'unresolved-include' && issue.data?.name === 'ok.h'),
    'ok.h should resolve through the current directory',
  );

  const moduleText = await fs.readFile(modulePath, 'utf8');
  const moduleIssues = await client.request('diagnostics', {
    path: modulePath,
    text: moduleText,
    version: 1,
    config: diagnosticsConfig(),
    includeIndexRules: true,
  });
  assert(
    moduleIssues.some(
      (issue) => issue.code === 'unresolved-import' && issue.data?.name === 'missing.module',
    ),
    'missing.module should be reported as not indexed',
  );
  assert(
    !moduleIssues.some((issue) => issue.code === 'unresolved-import' && issue.data?.name === 'demo'),
    'demo should resolve from the index',
  );

  // 输入过程中只跑 L1：L2 不应返回。
  const syntaxOnly = await client.request('diagnostics', {
    path: modulePath,
    text: moduleText,
    version: 1,
    config: diagnosticsConfig(),
    includeIndexRules: false,
  });
  assert(
    !syntaxOnly.some((issue) => issue.code.startsWith('unresolved-')),
    'includeIndexRules=false must skip index rules',
  );

  // 上限：2 个 import 问题 + 截断标记。
  const capped = await client.request('diagnostics', {
    path: modulePath,
    text: moduleText,
    version: 1,
    config: diagnosticsConfig({ maxPerFile: 1 }),
    includeIndexRules: true,
  });
  assert(
    capped.some((issue) => issue.code === 'diagnostics-truncated'),
    'maxPerFile should append a truncation marker',
  );

  // 关闭诊断。
  const disabled = await client.request('diagnostics', {
    path: modulePath,
    text: moduleText,
    version: 1,
    config: diagnosticsConfig({ enabled: false }),
    includeIndexRules: true,
  });
  assert(disabled.length === 0, 'enabled=false must return no diagnostics');

  // 新建文件未被索引：full index 之后创建，且没有 watcher。
  await fs.writeFile(newPath, 'int not_indexed_symbol;\n');
  const unindexed = await client.request('diagnostics', {
    path: newPath,
    text: await fs.readFile(newPath, 'utf8'),
    version: 1,
    config: diagnosticsConfig(),
    includeIndexRules: true,
  });
  assert(
    unindexed.some((issue) => issue.code === 'unindexed-file'),
    'new.cpp should be reported as unindexed',
  );

  console.log('[acceptance5] include:', mainIssues.map((issue) => issue.code).join(', '));
  console.log('[acceptance5] import:', moduleIssues.map((issue) => issue.code).join(', '));
  console.log('[acceptance5] PASS: diagnostics RPC, rules, switches, and caps');
} finally {
  await client.terminate();
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(cacheDir, { recursive: true, force: true });
}

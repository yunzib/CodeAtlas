/**
 * @file 阶段七验收：验证调用点语法快照、include/module 只读解析 RPC。
 * Stage-seven acceptance for call-site snapshots and read-only include/module resolution.
 *
 * 职责 / Responsibilities:
 * - 构造包含头文件、模块接口与函数调用的临时工作区。
 * - 断言 syntax.calls、resolveIncludeInfo 与 resolveModuleInfo 的返回。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，不验证 Hover/Signature Help 的 Markdown/UI。
 * - 只用于本地/CI 验收，不参与 VSIX 打包。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-hints-'));
const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-hints-cache-'));
const client = createClient();

try {
  const mainPath = path.join(workspace, 'main.cpp');
  const headerPath = path.join(workspace, 'ok.h');
  const modulePath = path.join(workspace, 'demo.cppm');
  const text = [
    '#include "ok.h"',
    'int add(int a, int b);',
    'void caller() { add(1, 2); }',
    '',
  ].join('\n');

  await fs.writeFile(headerPath, 'int ok_header;\n');
  await fs.writeFile(modulePath, 'export module demo;\nexport int demo_value();\n');
  await fs.writeFile(mainPath, text);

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

  const syntax = await client.request('syntax', {
    uri: pathToFileURL(mainPath).href,
    text,
    version: 1,
    path: mainPath,
  });
  const addCall = syntax.calls.find((call) => call.name === 'add');
  assert(addCall, 'syntax.calls should contain add()');
  assert(addCall.arguments.length === 2, 'add() should have two arguments');
  assert(addCall.scope === '', 'plain add() should not have a scope');

  const includeInfo = await client.request('resolveIncludeInfo', {
    path: mainPath,
    name: 'ok.h',
    quoted: true,
  });
  assert(includeInfo.found, 'ok.h should resolve');
  assert(includeInfo.indexed, 'ok.h should be indexed');
  assert(
    includeInfo.location?.uri.endsWith('ok.h'),
    'include resolution should point at ok.h',
  );

  const moduleInfo = await client.request('resolveModuleInfo', {
    path: mainPath,
    name: 'demo',
  });
  assert(moduleInfo.found, 'demo module should resolve');
  assert(moduleInfo.indexed, 'demo module should be indexed');
  assert(
    moduleInfo.location?.uri.endsWith('demo.cppm'),
    'module resolution should point at demo.cppm',
  );

  console.log('[acceptance7] calls:', syntax.calls.map((call) => call.name).join(', '));
  console.log('[acceptance7] include:', includeInfo.location?.uri);
  console.log('[acceptance7] module:', moduleInfo.location?.uri);
  console.log('[acceptance7] PASS: call sites and read-only include/module resolution');
} finally {
  await client.terminate();
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(cacheDir, { recursive: true, force: true });
}

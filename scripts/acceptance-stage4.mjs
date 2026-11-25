/**
 * @file 阶段四验收：模块导出/import 图与 C++26 语法特性。
 * Stage-four acceptance for module exports/import graph and C++26 syntax features.
 *
 * 职责 / Responsibilities:
 * - 索引两个模块单元，查询导出、import 边与模块文件。
 * - 验证 C++26 contract/reflection/splice 的语法特性快照。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，因此不验证补全菜单与侧边栏渲染。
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

const MODULE_SOURCE = `export module demo.core;

import helper;

export namespace demo {

export struct Widget {
  int id;
};

export int compute(int value);

}  // namespace demo

int internal(int value);
`;

const CXX26_SOURCE = `export module demo.core;
import helper;
int checked(int value) pre(value > 0) post(result: result > 0);
constexpr auto reflected = ^^int;
constexpr auto spliced = [:reflected:];
template <typename T> concept C = requires(T t) { t.foo(); };
`;

/** 简单断言 / Minimal assertion. */
function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** 创建最小 RPC 客户端 / Create a minimal RPC client. */
function createClient() {
  const worker = new Worker(workerPath);
  const pending = new Map();
  let nextId = 1;
  let closing = false;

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
    } else if (message.kind === 'event' && message.event === 'error') {
      console.error('[worker error]', message.data);
    }
  });

  worker.on('exit', (code) => {
    if (!closing && code !== 0) {
      console.error(`[worker exit] code ${code}`);
    }
  });

  return {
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

/** 等待首次索引文件 / Wait for the first index to populate files. */
async function waitForFiles(client, minimum, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const files = await client.request('files');
    if (files.length >= minimum) {
      return files;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${minimum} indexed file(s)`);
}

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept4-ws-'));
const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept4-cache-'));
const client = createClient();

try {
  await fs.writeFile(path.join(workspace, 'demo.cppm'), MODULE_SOURCE);
  await fs.writeFile(
    path.join(workspace, 'helper.cppm'),
    'export module helper;\nexport int helper_value;\n',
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

  const files = await waitForFiles(client, 2);
  const demoUri = files.find((file) => file.path.endsWith('demo.cppm'))?.uri;
  assert(demoUri, 'demo.cppm was not indexed');

  const exports = await client.request('moduleExports', { modules: ['demo.core'] });
  const exportNames = exports.map((symbol) => symbol.name);
  assert(exportNames.includes('Widget'), 'exported Widget missing');
  assert(exportNames.includes('compute'), 'exported compute missing');
  assert(!exportNames.includes('internal'), 'non-exported internal leaked into module exports');

  const info = await client.request('moduleInfo', { name: 'demo.core' });
  assert(info.files.length === 1, `unexpected module file count: ${info.files.length}`);
  assert(info.imports.includes('helper'), 'import edge to helper missing');
  assert(info.exports.some((symbol) => symbol.name === 'compute'), 'module exports missing compute');

  const snapshot = await client.request('syntax', {
    uri: demoUri,
    text: CXX26_SOURCE,
    version: 1,
  });
  assert(snapshot.diagnostics.length === 0, 'C++26 source should parse without diagnostics');
  const titles = new Set(snapshot.features.map((feature) => feature.title));
  for (const expected of ['C++20 module', 'C++20 import', 'C++26 contract', 'C++26 reflection', 'C++26 splice', 'C++20 concept']) {
    assert(titles.has(expected), `missing syntax feature: ${expected}`);
  }

  console.log('[acceptance4] files:', files.length);
  console.log('[acceptance4] demo.core exports:', exportNames.join(', '));
  console.log('[acceptance4] demo.core imports:', info.imports.join(', '));
  console.log('[acceptance4] syntax features:', [...titles].join(', '));
  console.log('[acceptance4] PASS: module exports/import graph and C++26 features');
} finally {
  await client.terminate();
  for (const directory of [workspace, cacheDir]) {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

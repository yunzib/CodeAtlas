/**
 * @file 阶段二验收：验证打包后 Worker 的语法分析、文件列表与单文件模式。
 * Stage-two acceptance for syntax analysis, file listing, and single-file mode.
 *
 * 职责 / Responsibilities:
 * - 启动 dist/indexWorker.js，请求 syntax/files/symbolsByFile。
 * - 验证诊断、折叠、语义标记与单文件（无工作区）模式。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，因此不验证 Provider 的 UI 渲染。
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

const SOURCE = `// comment
struct Item {
  int value;
};

int compute(int x) {
  return x + 1;
}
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
    worker,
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

/** 初始化 Worker / Initialize a worker instance. */
async function initialize(client, folders, cacheDir) {
  await client.request('init', {
    folders,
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
}

/** 等待后台首次索引产出文件 / Wait for the first background index to populate files. */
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

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept2-ws-'));
const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept2-cache-'));
const standaloneCache = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept2-standalone-'));
const clients = [];

try {
  await fs.writeFile(path.join(workspace, 'sample.cpp'), SOURCE);

  // 场景一：有工作区，完整索引 + 语法分析。
  const workspaceClient = createClient();
  clients.push(workspaceClient);
  await initialize(workspaceClient, [workspace], cacheDir);
  await workspaceClient.request('startFullIndex');
  const files = await waitForFiles(workspaceClient, 1);
  assert(files.length >= 1, 'expected at least one indexed file');
  const symbols = await workspaceClient.request('symbolsByFile', { uri: files[0].uri });
  assert(symbols.length >= 3, 'expected symbols for the indexed file');

  const snapshot = await workspaceClient.request('syntax', {
    uri: files[0].uri,
    text: SOURCE,
    version: 1,
  });
  assert(snapshot.diagnostics.length === 0, 'valid source should have no diagnostics');
  assert(snapshot.folds.length >= 2, 'expected struct and function folds');
  const tokenTypes = new Set(snapshot.tokens.map((token) => token.tokenType));
  for (const expected of ['comment', 'struct', 'function', 'keyword', 'number']) {
    assert(tokenTypes.has(expected), `missing semantic token type: ${expected}`);
  }

  const broken = await workspaceClient.request('syntax', {
    uri: 'file:///broken.cpp',
    text: 'struct Broken { int value;',
    version: 1,
  });
  assert(broken.diagnostics.length > 0, 'broken source should produce diagnostics');

  // 场景二：无工作区（单文件模式），索引关闭但语法分析仍可用。
  const standaloneClient = createClient();
  clients.push(standaloneClient);
  await initialize(standaloneClient, [], standaloneCache);
  const standalone = await standaloneClient.request('syntax', {
    uri: 'file:///standalone.cpp',
    text: SOURCE,
    version: 1,
  });
  assert(standalone.folds.length >= 2, 'single-file mode should still fold');
  assert(standalone.tokens.some((token) => token.tokenType === 'function'), 'single-file tokens missing');

  console.log('[acceptance2] files:', files.length, 'symbols:', symbols.length);
  console.log('[acceptance2] folds:', snapshot.folds.length, 'tokens:', snapshot.tokens.length);
  console.log('[acceptance2] diagnostics (broken):', broken.diagnostics.length);
  console.log('[acceptance2] single-file folds:', standalone.folds.length);
  console.log('[acceptance2] PASS: stage-two syntax analysis and single-file mode');
} finally {
  for (const client of clients) {
    await client.terminate();
  }
  for (const directory of [workspace, cacheDir, standaloneCache]) {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

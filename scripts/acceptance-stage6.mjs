/**
 * @file 阶段六验收：独立 textSearchWorker 的目录文本搜索。
 * Stage-six acceptance for the dedicated text-search worker.
 *
 * 职责 / Responsibilities:
 * - 启动 dist/textSearchWorker.js，构造临时目录并验证命中、过滤、上限与进度。
 * - 不启动索引 Worker，验证文本搜索不依赖符号索引。
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，不验证 Webview 渲染。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const workerPath = path.join(root, 'dist', 'textSearchWorker.js');

/** 简单断言 / Minimal assertion. */
function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** 建立最小 RPC 客户端 / Build a minimal RPC client. */
function createClient() {
  const worker = new Worker(workerPath, { stdout: true, stderr: true });
  worker.stdout.on('data', (chunk) => process.stdout.write(`[text-worker] ${chunk}`));
  worker.stderr.on('data', (chunk) => process.stderr.write(`[text-worker] ${chunk}`));
  const pending = new Map();
  const events = [];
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
    } else if (message.kind === 'event') {
      events.push({ event: message.event, data: message.data });
    }
  });
  worker.on('error', (error) => {
    if (!closing) {
      console.error('[text-worker crash]', error);
    }
    for (const entry of pending.values()) {
      entry.reject(error);
    }
    pending.clear();
  });

  return {
    events,
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ kind: 'request', id, method, params });
      });
    },
    async terminate() {
      closing = true;
      await worker.terminate();
    },
  };
}

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept6-'));
const client = createClient();

try {
  await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'build'), { recursive: true });
  await fs.writeFile(
    path.join(workspace, 'src', 'main.cpp'),
    'int Needle;\nint needle_lower;\nint NeedleWord;\n',
  );
  await fs.writeFile(path.join(workspace, 'src', 'other.h'), '// needle\n');
  await fs.writeFile(path.join(workspace, 'build', 'gen.cpp'), 'int Needle;\n');
  await fs.writeFile(path.join(workspace, 'binary.cpp'), Buffer.from('Needle\0x', 'utf8'));

  const request = {
    searchId: 'stage6-search',
    root: workspace,
    query: 'Needle',
    excludePatterns: ['**/build/**'],
    maxFileSizeBytes: 1024 * 1024,
  };
  const result = await client.request('textSearch', request);
  assert(Array.isArray(result.items) && result.items.length >= 2, `expected matches: ${JSON.stringify(result)}`);
  assert(
    result.items.some((item) => item.path.endsWith('main.cpp') && item.line === 0 && item.character === 4),
    `unexpected main.cpp hit: ${JSON.stringify(result.items)}`,
  );
  assert(
    result.items.every((item) => !item.path.includes('build') && !item.path.endsWith('binary.cpp')),
    `exclude/binary filter failed: ${JSON.stringify(result.items)}`,
  );
  assert(
    client.events.some((entry) => entry.event === 'textSearchProgress' && entry.data?.searchId === request.searchId),
    'textSearchProgress event missing',
  );

  const whole = await client.request('textSearch', {
    ...request,
    searchId: 'stage6-whole',
    query: 'Needle',
    wholeWord: true,
  });
  assert(whole.items.length > 0, `whole-word search returned nothing: ${JSON.stringify(whole)}`);
  assert(
    whole.items.every((item) => !item.preview.includes('NeedleWord')),
    `whole-word filter failed: ${JSON.stringify(whole.items)}`,
  );

  const caseSensitive = await client.request('textSearch', {
    ...request,
    searchId: 'stage6-case',
    query: 'needle',
    caseSensitive: true,
  });
  assert(
    caseSensitive.items.length > 0 && caseSensitive.items.every((item) => !item.preview.includes('Needle')),
    `case-sensitive filter failed: ${JSON.stringify(caseSensitive.items)}`,
  );

  const limited = await client.request('textSearch', {
    ...request,
    searchId: 'stage6-limit',
    query: 'Needle',
    maxResults: 1,
  });
  assert(limited.items.length === 1 && limited.truncated === true, `limit failed: ${JSON.stringify(limited)}`);

  await client.request('cancelTextSearch', { searchId: 'unknown-search' });
  console.log('[acceptance6] text search: positions, exclude, binary, whole-word, case, limit, progress');
  console.log('[acceptance] PASS: stage-six folder text search');
} finally {
  await client.terminate();
  await fs.rm(workspace, { recursive: true, force: true });
}

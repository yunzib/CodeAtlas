/**
 * @file 阶段八验收：验证成员查询与 include 路径补全 RPC。
 * Stage-eight acceptance for member queries and include-path completion RPCs.
 *
 * 职责 / Responsibilities:
 * - 构造含类型成员、include 目录与模块的临时工作区并建立索引。
 * - 断言 members / includeCompletion / listModules / search 的候选契约。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，不验证 CompletionItem 的分组、排序与 UI。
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

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-completion-'));
const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept-completion-cache-'));
const client = createClient();

try {
  const uiDir = path.join(workspace, 'include', 'ui');
  await fs.mkdir(uiDir, { recursive: true });
  await fs.writeFile(path.join(uiDir, 'widget.h'), 'struct UiWidget {};\n');
  await fs.writeFile(path.join(uiDir, 'extra.h'), 'int ui_extra;\n');
  await fs.writeFile(path.join(uiDir, 'notes.txt'), 'not a header\n');
  const modulePath = path.join(workspace, 'app.cppm');
  await fs.writeFile(modulePath, 'export module app;\nexport void app_entry();\n');
  const mainPath = path.join(workspace, 'main.cpp');
  await fs.writeFile(
    mainPath,
    [
      '#include "ui/widget.h"',
      'struct Widget { int value; void run(); };',
      'int global_helper();',
      'void caller() { Widget w; w.run(); }',
      '',
    ].join('\n'),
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

  const members = await client.request('members', { scope: 'Widget', limit: 100 });
  const memberNames = members.map((record) => record.name);
  assert(memberNames.includes('value'), 'members should contain field value');
  assert(memberNames.includes('run'), 'members should contain method run');
  assert(
    members.every((record) =>
      ['field', 'method', 'enumerator'].includes(record.kind),
    ),
    'members should only contain field/method/enumerator kinds',
  );
  assert(
    (await client.request('members', { scope: 'Missing', limit: 100 })).length === 0,
    'unknown scope should return no members',
  );

  const includeEntries = await client.request('includeCompletion', {
    path: mainPath,
    prefix: 'ui/',
    quoted: true,
    limit: 100,
  });
  const includeNames = includeEntries.map((entry) => entry.name);
  assert(includeNames.includes('ui/widget.h'), 'include completion should list widget.h');
  assert(includeNames.includes('ui/extra.h'), 'include completion should list extra.h');
  assert(
    !includeNames.includes('ui/notes.txt'),
    'include completion should filter non-header files',
  );
  assert(
    (await client.request('includeCompletion', {
      path: mainPath,
      prefix: '../',
      quoted: true,
      limit: 100,
    })).length === 0,
    'include completion should reject .. traversal',
  );

  const modules = await client.request('listModules', { limit: 100 });
  assert(
    modules.some((module) => module.name === 'app'),
    'listModules should expose the importable app module',
  );
  assert(
    Array.isArray(await client.request('listModules', { limit: 1, offset: 1 })),
    'listModules should accept a paging offset',
  );
  const globals = await client.request('search', { query: 'global', limit: 100 });
  assert(
    globals.some((record) => record.name === 'global_helper'),
    'FTS search should provide global completion candidates',
  );

  const files = await client.request('files');
  const mainFile = files.find((file) => file.path.endsWith('main.cpp'));
  assert(mainFile, 'indexed files should include main.cpp');
  assert(
    (await client.request('fileRecord', { uri: mainFile.uri }))?.path === mainFile.path,
    'fileRecord should return the single indexed file',
  );

  const counts = await client.request('symbolKindCounts', { uri: mainFile.uri });
  assert(
    counts.some((entry) => entry.kind === 'function' && entry.count >= 2),
    `symbolKindCounts should count main.cpp functions: ${JSON.stringify(counts)}`,
  );
  const firstSymbols = await client.request('symbolsByFilePage', {
    uri: mainFile.uri,
    kind: 'function',
    offset: 0,
    limit: 1,
  });
  const secondSymbols = await client.request('symbolsByFilePage', {
    uri: mainFile.uri,
    kind: 'function',
    offset: 1,
    limit: 1,
  });
  assert(firstSymbols.items.length === 1 && firstSymbols.hasMore, 'first symbol page should have more');
  assert(secondSymbols.items.length === 1, 'second symbol page should return the next symbol');
  assert(
    firstSymbols.items[0].id !== secondSymbols.items[0].id,
    'symbol pages should not repeat rows',
  );

  const structure = await client.request('moduleStructure', { name: 'app' });
  assert(structure.exportCount >= 1, `moduleStructure should count app exports: ${JSON.stringify(structure)}`);
  const moduleExports = await client.request('moduleExportsPage', {
    name: 'app',
    offset: 0,
    limit: 1,
  });
  assert(
    moduleExports.items.some((record) => record.name === 'app_entry'),
    'moduleExportsPage should return app_entry',
  );

  console.log('[acceptance8] members:', memberNames.join(', '));
  console.log('[acceptance8] includes:', includeNames.join(', '));
  console.log('[acceptance8] modules:', modules.map((module) => module.name).join(', '));
  console.log('[acceptance8] current-file pages:', counts.map((entry) => `${entry.kind}:${entry.count}`).join(', '));
  console.log('[acceptance8] PASS: member, include, and sidebar paging contracts');
} finally {
  await client.terminate();
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(cacheDir, { recursive: true, force: true });
}

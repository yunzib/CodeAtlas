/**
 * @file 阶段三验收：L1 includePaths/defines 与搜索响应。
 * Stage-three acceptance for L1 includePaths/defines and search responsiveness.
 *
 * 职责 / Responsibilities:
 * - 验证工作区外 includePaths 被索引。
 * - 验证 defines 只通过条件分支排序影响候选顺序。
 * - 测量打包后 Worker 的搜索往返延迟。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，因此不验证 Webview 渲染与键盘交互。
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

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept3-ws-'));
const external = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept3-ext-'));
const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-accept3-cache-'));
const client = createClient();

try {
  await fs.writeFile(
    path.join(workspace, 'main.c'),
    `#include "external.h"

#ifdef CONFIG_SMP
int selected(void) { return 1; }
#endif

#ifndef CONFIG_SMP
int selected(void) { return 0; }
#endif
`,
  );
  await fs.writeFile(
    path.join(external, 'external.h'),
    'struct ExternalType { int value; };\n',
  );
  await fs.writeFile(
    path.join(workspace, 'app.cppm'),
    'export module app;\nexport int AppThing() { return 1; }\n',
  );

  await client.request('init', {
    folders: [workspace],
    cacheDir,
    wasmDir,
    config: {
      exclude: ['**/.git/**'],
      maxFileSizeKB: 4096,
      includePaths: [external],
      defines: ['CONFIG_SMP'],
      maxCandidates: 100,
    },
  });
  await client.request('startFullIndex');

  const files = await waitForFiles(client, 3);
  assert(
    files.some((file) => file.path.endsWith('external.h')),
    'L1 includePaths directory was not indexed',
  );

  const externalSearch = await client.request('search', { query: 'ExternalType', limit: 10 });
  assert(
    externalSearch.some((symbol) => symbol.name === 'ExternalType'),
    'ExternalType not found after includePaths indexing',
  );

  // 分页搜索：过滤在 SQL 内完成，第二页不能重复第一页。
  const firstPage = await client.request('searchPage', { query: 'selected', limit: 1, offset: 0 });
  assert(firstPage.items.length === 1 && firstPage.hasMore === true, `unexpected first page: ${JSON.stringify(firstPage)}`);
  const secondPage = await client.request('searchPage', { query: 'selected', limit: 1, offset: 1 });
  assert(secondPage.items.length === 1, `unexpected second page: ${JSON.stringify(secondPage)}`);
  assert(
    secondPage.items[0].line !== firstPage.items[0].line,
    'search pages overlap or skip results',
  );
  assert(secondPage.hasMore === false, `last page must report hasMore=false: ${JSON.stringify(secondPage)}`);

  const onlyStruct = await client.request('searchPage', {
    query: 'ExternalType',
    limit: 10,
    kinds: ['struct'],
  });
  assert(onlyStruct.items.some((symbol) => symbol.name === 'ExternalType'), 'kind filter dropped a struct');
  const onlyFunction = await client.request('searchPage', {
    query: 'ExternalType',
    limit: 10,
    kinds: ['function'],
  });
  assert(onlyFunction.items.length === 0, 'kind filter returned a struct as function');

  const pathFiltered = await client.request('searchPage', {
    query: 'ExternalType',
    limit: 10,
    pathPrefix: external.replace(/\\/g, '/'),
  });
  assert(
    pathFiltered.items.length > 0 &&
      pathFiltered.items.every((symbol) => symbol.uri.endsWith('/external.h')),
    `path prefix filter failed: ${JSON.stringify(pathFiltered)}`,
  );

  const modules = await client.request('listModules', { limit: 100 });
  assert(
    modules.some((module) => module.name === 'app' && module.files >= 1),
    `module facet missing app: ${JSON.stringify(modules)}`,
  );

  const mainUri = files.find((file) => file.path.replace(/\\/g, '/').endsWith('/main.c'))?.uri;
  assert(mainUri, 'main.c was not indexed');
  const definitions = await client.request('definitions', {
    query: 'selected',
    limit: 10,
    currentUri: mainUri,
    currentLine: 0,
  });
  assert(definitions.length >= 2, 'expected both conditional definitions');
  assert(definitions[0].conditionScore > 0, 'CONFIG_SMP definition should rank first');
  assert(definitions[0].line === 3, `unexpected first definition line: ${definitions[0].line}`);
  assert(definitions[1].conditionScore < 0, 'negative branch should rank lower');

  // 模拟 Webview 输入即查询：连续请求，测量 Worker 往返。
  const samples = [];
  for (let index = 0; index < 5; index++) {
    const started = process.hrtime.bigint();
    const results = await client.request('search', { query: 'select', limit: 50 });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    samples.push({ elapsedMs, count: results.length });
  }
  const average = samples.reduce((sum, sample) => sum + sample.elapsedMs, 0) / samples.length;
  assert(samples.every((sample) => sample.count > 0), 'search returned no results');
  assert(average < 500, `search too slow: ${average.toFixed(1)} ms`);

  console.log('[acceptance3] files:', files.length);
  console.log('[acceptance3] external symbol:', externalSearch[0]?.name);
  console.log(
    '[acceptance3] conditional ranking:',
    definitions.map((symbol) => `${symbol.line + 1}:${symbol.conditionScore}`).join(', '),
  );
  console.log('[acceptance3] search avg:', `${average.toFixed(1)} ms`);
  console.log('[acceptance3] PASS: L1 config and responsive search');
} finally {
  await client.terminate();
  for (const directory of [workspace, external, cacheDir]) {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

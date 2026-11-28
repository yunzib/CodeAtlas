/**
 * @file Worker RPC 生命周期测试：验证非预期退出会拒绝请求并通知宿主。
 * Worker RPC lifecycle tests for unexpected-exit rejection and notification.
 *
 * 职责 / Responsibilities:
 * - 用一个收到消息就退出的临时 Worker 验证 exit 路径。
 *
 * 边界 / Boundaries:
 * - 不加载 Tree-sitter 或 SQLite；只测试消息通道。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IndexWorkerClient } from '../src/core/rpc';
import { createTempDir } from './helpers';

let directory: string;
let workerPath: string;

beforeAll(async () => {
  directory = await createTempDir('codeatlas-rpc-');
  workerPath = path.join(directory, 'exit-worker.cjs');
  await fs.writeFile(
    workerPath,
    [
      "const { parentPort } = require('node:worker_threads');",
      "parentPort.on('message', () => process.exit(0));",
      '',
    ].join('\n'),
    'utf8',
  );
});

afterAll(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

describe('IndexWorkerClient exit handling', () => {
  it('rejects pending requests and reports the exit code', async () => {
    const client = new IndexWorkerClient(workerPath);
    try {
      const exited = new Promise<number>((resolve) => client.onExit(resolve));
      await expect(client.request('noop')).rejects.toThrow(/exited with code 0/i);
      await expect(exited).resolves.toBe(0);
    } finally {
      client.dispose();
    }
  });

  it('does not report intentional dispose', async () => {
    const client = new IndexWorkerClient(workerPath);
    let reported = false;
    client.onExit(() => {
      reported = true;
    });
    client.dispose();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reported).toBe(false);
  });
});

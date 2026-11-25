/**
 * @file 扫描清单测试：覆盖原子写入、读取、排序与损坏回退。
 * Scan manifest tests covering round-trip, sorting, and corrupt-file fallback.
 *
 * 职责 / Responsibilities:
 * - 在临时目录中写入/读取清单，验证紧凑格式与版本校验。
 *
 * 边界 / Boundaries:
 * - 不启动索引 Worker，不访问 SQLite。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  readScanManifest,
  scanManifestPath,
  writeScanManifest,
} from '../src/core/scanManifest';
import { createTempDir } from './helpers';

let cacheDir: string;

beforeAll(async () => {
  cacheDir = await createTempDir('codeatlas-manifest-');
});

afterAll(async () => {
  await fs.rm(cacheDir, { recursive: true, force: true });
});

describe('scan manifest', () => {
  it('writes and reads the file list sorted by path', async () => {
    await writeScanManifest(cacheDir, [
      { path: 'c:/ws/b.cpp', mtimeMs: 20, size: 2 },
      { path: 'c:/ws/a.cpp', mtimeMs: 10, size: 1 },
    ]);

    const manifest = await readScanManifest(cacheDir);
    expect(manifest?.files.map((file) => file.path)).toEqual(['c:/ws/a.cpp', 'c:/ws/b.cpp']);
    expect(manifest?.files[0]).toEqual({ path: 'c:/ws/a.cpp', mtimeMs: 10, size: 1 });
    expect(manifest?.createdAt).toBeGreaterThan(0);
    expect(manifest?.partial).toBeUndefined();
  });

  it('marks a stopped scan as partial', async () => {
    await writeScanManifest(cacheDir, [{ path: 'c:/ws/a.cpp', mtimeMs: 1, size: 1 }], true);
    expect((await readScanManifest(cacheDir))?.partial).toBe(true);
  });

  it('returns undefined when the manifest is missing', async () => {
    const emptyDir = await createTempDir('codeatlas-manifest-missing-');
    try {
      expect(await readScanManifest(emptyDir)).toBeUndefined();
    } finally {
      await fs.rm(emptyDir, { recursive: true, force: true });
    }
  });

  it('returns undefined for corrupt or version-mismatched manifests', async () => {
    await fs.writeFile(scanManifestPath(cacheDir), '{not json', 'utf8');
    expect(await readScanManifest(cacheDir)).toBeUndefined();

    await fs.writeFile(
      scanManifestPath(cacheDir),
      JSON.stringify({ v: 999, t: Date.now(), f: [] }),
      'utf8',
    );
    expect(await readScanManifest(cacheDir)).toBeUndefined();
  });

  it('skips malformed entries instead of dropping the whole manifest', async () => {
    await fs.writeFile(
      scanManifestPath(cacheDir),
      JSON.stringify({
        v: 1,
        t: Date.now(),
        f: [
          ['c:/ws/ok.cpp', 1, 2],
          ['c:/ws/missing-size.cpp', 3],
          [42, 4, 5],
        ],
      }),
      'utf8',
    );

    const manifest = await readScanManifest(cacheDir);
    expect(manifest?.files).toEqual([{ path: 'c:/ws/ok.cpp', mtimeMs: 1, size: 2 }]);
  });
});

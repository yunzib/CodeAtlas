/**
 * @file 扫描器测试：覆盖扩展名过滤、排除 glob 与大小上限。
 * Scanner tests covering extension filtering, exclusion globs, and size limits.
 *
 * 职责 / Responsibilities:
 * - 在临时目录中构造文件树，验证扫描结果与相对路径匹配。
 *
 * 边界 / Boundaries:
 * - 不解析源码，不创建符号链接（Windows 权限不稳定）。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileGlob, isSupportedSourceFile, scanFolders } from '../src/core/scanner';
import { createTempDir } from './helpers';

let workspace: string;

beforeAll(async () => {
  workspace = await createTempDir('codeatlas-scan-');
  await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'build'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'buildroot'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'src', 'a.cpp'), 'int a;\n');
  await fs.writeFile(path.join(workspace, 'src', 'b.hpp'), 'int b;\n');
  await fs.writeFile(path.join(workspace, 'src', 'notes.txt'), 'ignore me\n');
  await fs.writeFile(path.join(workspace, 'build', 'generated.cpp'), 'int generated;\n');
  await fs.writeFile(path.join(workspace, 'buildroot', 'vendor.cpp'), 'int vendor_value;\n');
  await fs.writeFile(path.join(workspace, 'big.cpp'), 'x'.repeat(500));
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('scanFolders', () => {
  it('returns supported sources, applies exclusions, and skips large files', async () => {
    const incomplete: string[] = [];
    const files = await scanFolders([workspace], {
      // 裸目录名应按任意层级目录处理，例如 SDK 的 buildroot/prebuilts。
      excludePatterns: ['**/build/**', 'buildroot'],
      maxFileSizeBytes: 200,
      onIncomplete: (reason) => incomplete.push(reason),
    });
    const names = files.map((file) => path.basename(file.path)).sort();

    expect(names).toEqual(['a.cpp', 'b.hpp']);
    expect(incomplete).toEqual([]);
  });
});

describe('scan progress and cancellation', () => {
  it('reports directory/file progress while scanning', async () => {
    const progress: Array<{ directories: number; files: number }> = [];
    await scanFolders([workspace], {
      excludePatterns: [],
      maxFileSizeBytes: 1000,
      onProgress: (snapshot) => progress.push(snapshot),
    });

    expect(progress.length).toBeGreaterThan(0);
    expect(progress.some((snapshot) => snapshot.directories > 0)).toBe(true);
    expect(progress.at(-1)?.files).toBeGreaterThanOrEqual(4);
  });

  it('stops immediately when shouldStop is true', async () => {
    const files = await scanFolders([workspace], {
      excludePatterns: [],
      maxFileSizeBytes: 1000,
      shouldStop: () => true,
    });

    expect(files).toEqual([]);
  });

  it('does not descend past maxDepth and reports an incomplete scan', async () => {
    const deepRoot = await createTempDir('codeatlas-scan-depth-');
    await fs.mkdir(path.join(deepRoot, 'a', 'b', 'c'), { recursive: true });
    await fs.writeFile(path.join(deepRoot, 'root.cpp'), 'int root;\n');
    await fs.writeFile(path.join(deepRoot, 'a', 'b', 'c', 'deep.cpp'), 'int deep;\n');
    const incomplete: string[] = [];
    try {
      const files = await scanFolders([deepRoot], {
        excludePatterns: [],
        maxFileSizeBytes: 1000,
        maxDepth: 1,
        onIncomplete: (reason) => incomplete.push(reason),
      });
      expect(files.map((file) => path.basename(file.path))).toEqual(['root.cpp']);
      expect(incomplete).toHaveLength(1);
      expect(incomplete[0]).toMatch(/depth/i);
    } finally {
      await fs.rm(deepRoot, { recursive: true, force: true });
    }
  });

  it('reports incomplete when maxFiles is reached', async () => {
    const incomplete: string[] = [];
    const files = await scanFolders([workspace], {
      excludePatterns: [],
      maxFileSizeBytes: 1000,
      maxFiles: 1,
      onIncomplete: (reason) => incomplete.push(reason),
    });

    expect(files).toHaveLength(1);
    expect(incomplete).toHaveLength(1);
    expect(incomplete[0]).toMatch(/file count/i);
  });
});

describe('glob and extension helpers', () => {
  it('matches directory names at any depth', () => {
    const matcher = compileGlob('node_modules');
    expect(matcher.test('node_modules/pkg/a.cpp')).toBe(true);
    expect(matcher.test('src/node_modules/pkg/a.cpp')).toBe(true);
    expect(matcher.test('src/node_modules_backup/a.cpp')).toBe(false);
  });

  it('supports ** and ? without matching across path separators', () => {
    expect(compileGlob('**/out/**').test('src/out/generated.cpp')).toBe(true);
    expect(compileGlob('**/out/**').test('src/outbox/generated.cpp')).toBe(false);
    expect(compileGlob('src/*.cpp').test('src/a.cpp')).toBe(true);
    expect(compileGlob('src/*.cpp').test('src/nested/a.cpp')).toBe(false);
    expect(compileGlob('src/?.cpp').test('src/a.cpp')).toBe(true);
  });

  it('recognizes supported source extensions case-insensitively', () => {
    expect(isSupportedSourceFile('a.cpp')).toBe(true);
    expect(isSupportedSourceFile('A.CPP')).toBe(true);
    expect(isSupportedSourceFile('module.cppm')).toBe(true);
    expect(isSupportedSourceFile('readme.md')).toBe(false);
  });
});

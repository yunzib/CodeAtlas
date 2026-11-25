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
  await fs.writeFile(path.join(workspace, 'src', 'a.cpp'), 'int a;\n');
  await fs.writeFile(path.join(workspace, 'src', 'b.hpp'), 'int b;\n');
  await fs.writeFile(path.join(workspace, 'src', 'notes.txt'), 'ignore me\n');
  await fs.writeFile(path.join(workspace, 'build', 'generated.cpp'), 'int generated;\n');
  await fs.writeFile(path.join(workspace, 'big.cpp'), 'x'.repeat(500));
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe('scanFolders', () => {
  it('returns supported sources, applies exclusions, and skips large files', async () => {
    const files = await scanFolders([workspace], {
      excludePatterns: ['**/build/**'],
      maxFileSizeBytes: 200,
    });
    const names = files.map((file) => path.basename(file.path)).sort();

    expect(names).toEqual(['a.cpp', 'b.hpp']);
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

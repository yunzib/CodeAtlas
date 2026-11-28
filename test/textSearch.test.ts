/**
 * @file 目录内文本搜索测试：字面量、大小写、整词、上下文、上限与取消。
 * Tests for directory text search: literal matching, case, whole word, limits, cancellation.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeSource, isProbablyBinary } from '../src/core/sourceText';
import {
  searchTextInDirectory,
  type TextSearchOptions,
} from '../src/core/textSearch';
import { createTempDir } from './helpers';

let root: string;

const common: Omit<TextSearchOptions, 'query'> = {
  root: '',
  excludePatterns: ['**/excluded/**', '**/build/**'],
  maxFileSizeBytes: 100,
  maxFiles: 100,
  maxResults: 100,
  maxMatchesPerFile: 20,
  contextLines: 1,
};

beforeAll(async () => {
  root = await createTempDir('codeatlas-text-search-');
  common.root = root;
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.mkdir(path.join(root, 'excluded'), { recursive: true });
  await fs.mkdir(path.join(root, 'build'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'src', 'a.cpp'),
    'int Foo() { return 1; }\nint FooBar() { return 2; }\nint use_foo = 3;\n',
  );
  await fs.writeFile(path.join(root, 'src', 'b.h'), '// foo lower\nint value;\n');
  await fs.writeFile(path.join(root, 'src', 'crlf.cpp'), '\uFEFFint first;\r\nint beta = 2;\r\n');
  await fs.writeFile(path.join(root, 'src', 'many.cpp'), 'int ManyNeedle0;\nint ManyNeedle1;\nint ManyNeedle2;\n');
  await fs.writeFile(path.join(root, 'src', 'notes.txt'), 'TextOnlyNeedle\n');
  await fs.writeFile(path.join(root, 'excluded', 'skip.cpp'), 'int ExcludedNeedle;\n');
  await fs.writeFile(path.join(root, 'build', 'gen.cpp'), 'int ExcludedNeedle;\n');
  await fs.writeFile(path.join(root, 'binary.cpp'), Buffer.from('BinaryNeedle\0rest', 'utf8'));
  await fs.writeFile(path.join(root, 'large.cpp'), `LargeNeedle${'x'.repeat(200)}`);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('searchTextInDirectory', () => {
  it('matches literals case-insensitively by default and supports whole words', async () => {
    const insensitive = await searchTextInDirectory({ ...common, query: 'foo' });
    const paths = insensitive.items.map((item) => path.basename(item.path));
    expect(paths).toContain('a.cpp');
    expect(paths).toContain('b.h');

    const whole = await searchTextInDirectory({
      ...common,
      query: 'Foo',
      caseSensitive: true,
      wholeWord: true,
    });
    expect(whole.items.some((item) => item.preview.includes('Foo()'))).toBe(true);
    expect(whole.items.some((item) => item.preview.includes('FooBar'))).toBe(false);
    expect(whole.items.some((item) => item.preview.includes('use_foo'))).toBe(false);

    const exact = await searchTextInDirectory({
      ...common,
      query: 'FooBar',
      caseSensitive: true,
    });
    expect(exact.items).toHaveLength(1);
    expect(exact.items[0]?.path.endsWith('a.cpp')).toBe(true);
    expect(exact.items[0]?.character).toBe(4);
  });

  it('skips excluded, binary, oversized, and unsupported files', async () => {
    expect((await searchTextInDirectory({ ...common, query: 'ExcludedNeedle' })).items).toHaveLength(0);
    expect((await searchTextInDirectory({ ...common, query: 'BinaryNeedle' })).items).toHaveLength(0);
    expect((await searchTextInDirectory({ ...common, query: 'LargeNeedle' })).items).toHaveLength(0);
    expect((await searchTextInDirectory({ ...common, query: 'TextOnlyNeedle' })).items).toHaveLength(0);
    const binary = await searchTextInDirectory({ ...common, query: 'BinaryNeedle' });
    expect(binary.filesSkipped).toBeGreaterThanOrEqual(1);
  });

  it('returns context and UTF-16 positions', async () => {
    const result = await searchTextInDirectory({ ...common, query: 'value' });
    const hit = result.items.find((item) => item.path.endsWith('b.h'));
    expect(hit).toBeDefined();
    expect(hit?.line).toBe(1);
    expect(hit?.character).toBe(4);
    expect(hit?.before).toEqual(['// foo lower']);
  });

  it('handles BOM and CRLF line endings', async () => {
    const result = await searchTextInDirectory({
      ...common,
      query: 'beta',
      caseSensitive: true,
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.path.endsWith('crlf.cpp')).toBe(true);
    expect(result.items[0]?.line).toBe(1);
    expect(result.items[0]?.character).toBe(4);
  });

  it('caps results per file and in total', async () => {
    const perFile = await searchTextInDirectory({
      ...common,
      query: 'ManyNeedle',
      maxMatchesPerFile: 2,
    });
    expect(perFile.items).toHaveLength(2);
    expect(perFile.truncated).toBe(true);

    const total = await searchTextInDirectory({
      ...common,
      query: 'ManyNeedle',
      maxMatchesPerFile: 10,
      maxResults: 1,
    });
    expect(total.items).toHaveLength(1);
    expect(total.truncated).toBe(true);
  });

  it('reports scan/search phases, directory counts, and timings', async () => {
    const progress: Array<{
      phase: string;
      directories: number;
      filesFound: number;
      filesScanned: number;
      elapsedMs: number;
    }> = [];
    const result = await searchTextInDirectory({
      ...common,
      query: 'Foo',
      onProgress: (entry) => {
        progress.push({
          phase: entry.phase,
          directories: entry.directories,
          filesFound: entry.filesFound,
          filesScanned: entry.filesScanned,
          elapsedMs: entry.elapsedMs,
        });
      },
    });

    expect(progress.some((entry) => entry.phase === 'scanning')).toBe(true);
    expect(progress.some((entry) => entry.phase === 'searching' && entry.filesScanned > 0)).toBe(true);
    expect(result.directoriesScanned).toBeGreaterThan(0);
    expect(result.scanMs).toBeGreaterThanOrEqual(0);
    expect(result.searchMs).toBeGreaterThanOrEqual(0);
  });

  it('stops cooperatively and rejects a non-directory root', async () => {
    const cancelled = await searchTextInDirectory({
      ...common,
      query: 'Foo',
      shouldStop: () => true,
    });
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.items).toHaveLength(0);

    await expect(
      searchTextInDirectory({ ...common, root: path.join(root, 'src', 'a.cpp'), query: 'Foo' }),
    ).rejects.toThrow(/not a directory/);
  });
});

describe('source text guards', () => {
  it('strips a UTF-8 BOM and detects NUL bytes', () => {
    expect(decodeSource(Buffer.from([0xef, 0xbb, 0xbf, 0x41]))).toBe('A');
    expect(isProbablyBinary(Buffer.from([0x41, 0, 0x42]))).toBe(true);
    expect(isProbablyBinary(Buffer.from('plain text'))).toBe(false);
  });
});

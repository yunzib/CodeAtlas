/**
 * @file 模块对端补齐测试：覆盖不同名实现、跨目录布局与无工作区模式。
 * Module peer tests covering differently named implementations, split layouts, and no-workspace mode.
 *
 * 职责 / Responsibilities:
 * - 只索引一个文件时，按模块名补齐 `.cppm` 对端。
 * - 验证没有 workspace folder 时能向上推断项目根并找到模块接口。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code；使用临时目录与真实 WASM。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { containsLocation, selectDefinitionCandidates } from '../src/core/definitions';
import { IndexerService } from '../src/core/indexer';
import type { IndexConfig } from '../src/core/types';
import { canonicalFileUri } from '../src/core/uri';
import { createTempDir, createWasmDir } from './helpers';

let wasmDir: string;
let workspace: string;
let noWorkspaceRoot: string;
let noWorkspaceCache: string;

const config: IndexConfig = {
  exclude: [],
  maxFileSizeKB: 1024,
  includePaths: [],
  defines: [],
  maxCandidates: 100,
  parseWorkersThread: 1,
};

const FACE_CPPM = `export module kwik.render.text.face;

export class TextFace {
public:
  Size onMeasure(Constraints constraints);
};
`;

// 实现文件名故意与接口不同：只能靠模块名配对。
const FACE_CPP = `module kwik.render.text.face;

Size TextFace::onMeasure(Constraints constraints) {
  return constraints.constrain({0, 0});
}
`;

beforeAll(async () => {
  wasmDir = await createWasmDir();
  workspace = await createTempDir('codeatlas-peers-');
  await fs.mkdir(path.join(workspace, 'modules', 'render'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'src', 'render'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'modules', 'render', 'text_face.cppm'), FACE_CPPM);
  await fs.writeFile(path.join(workspace, 'src', 'render', 'text_face_ft.cpp'), FACE_CPP);

  noWorkspaceCache = await createTempDir('codeatlas-noroot-cache-');
  noWorkspaceRoot = await createTempDir('codeatlas-noroot-');
  await fs.mkdir(path.join(noWorkspaceRoot, '.git'));
  await fs.mkdir(path.join(noWorkspaceRoot, 'modules', 'render'), { recursive: true });
  await fs.mkdir(path.join(noWorkspaceRoot, 'src', 'render'), { recursive: true });
  await fs.writeFile(path.join(noWorkspaceRoot, 'modules', 'render', 'text_face.cppm'), FACE_CPPM);
  await fs.writeFile(path.join(noWorkspaceRoot, 'src', 'render', 'text_face_ft.cpp'), FACE_CPP);
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(noWorkspaceRoot, { recursive: true, force: true });
  await fs.rm(noWorkspaceCache, { recursive: true, force: true });
  await fs.rm(wasmDir, { recursive: true, force: true });
});

/** 在文件某一行定位单词并返回 0-based 列 / Locate a word and return its 0-based column. */
function columnOf(source: string, line: number, word: string): number {
  const text = source.split(/\r?\n/)[line] ?? '';
  const column = text.indexOf(word);
  expect(column).toBeGreaterThanOrEqual(0);
  return column;
}

/** 断言从实现能跳到接口 / Assert implementation resolves to the interface. */
function expectJumpToInterface(
  indexer: IndexerService,
  cppPath: string,
  cppmPath: string,
): void {
  const cppUri = canonicalFileUri(cppPath);
  const cppmUri = canonicalFileUri(cppmPath);
  const line = 2; // `Size TextFace::onMeasure(...)`
  const character = columnOf(FACE_CPP, line, 'onMeasure');
  const records = indexer.findDefinitions({
    query: 'onMeasure',
    limit: 100,
    currentUri: cppUri,
    currentLine: line,
    preferredKinds: ['function', 'method', 'macro'],
  });
  const self = records.find((record) => containsLocation(record, cppUri, line, character));
  expect(self?.role).toBe('definition');
  const selected = selectDefinitionCandidates(records, self, cppUri);
  expect(selected[0]?.uri).toBe(cppmUri);
  expect(selected[0]?.role).toBe('declaration');
}

describe('module peers', () => {
  it('indexes a differently named interface when only the implementation is indexed', async () => {
    const indexer = new IndexerService({
      folders: [workspace],
      cacheDir: path.join(workspace, '.cache'),
      wasmDir,
      config,
    });
    await indexer.init();
    try {
      await indexer.indexFile(path.join(workspace, 'src', 'render', 'text_face_ft.cpp'));
      expect(indexer.stats().files).toBe(2);
      expectJumpToInterface(
        indexer,
        path.join(workspace, 'src', 'render', 'text_face_ft.cpp'),
        path.join(workspace, 'modules', 'render', 'text_face.cppm'),
      );
    } finally {
      await indexer.dispose();
    }
  });

  it('infers a project root without any workspace folder', async () => {
    const indexer = new IndexerService({
      folders: [],
      cacheDir: noWorkspaceCache,
      wasmDir,
      config,
    });
    await indexer.init();
    try {
      await indexer.indexFile(path.join(noWorkspaceRoot, 'src', 'render', 'text_face_ft.cpp'));
      // 没有 workspace folder 时，从文件向上找到 .git 根并补齐 modules/ 下的接口。
      expect(indexer.stats().files).toBe(2);
      expectJumpToInterface(
        indexer,
        path.join(noWorkspaceRoot, 'src', 'render', 'text_face_ft.cpp'),
        path.join(noWorkspaceRoot, 'modules', 'render', 'text_face.cppm'),
      );

      // 单文件模式下的全量索引应从已索引文件反推项目根，而不是空扫描清库。
      await fs.writeFile(
        path.join(noWorkspaceRoot, 'modules', 'render', 'extra.cppm'),
        'export module kwik.extra;\n',
      );
      await indexer.startFullIndex();
      expect(indexer.stats().files).toBe(3);
    } finally {
      await indexer.dispose();
    }
  });
});

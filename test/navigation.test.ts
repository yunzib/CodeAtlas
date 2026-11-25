/**
 * @file 定义跳转集成测试：覆盖 .cpp ↔ .cppm、模块隔离与上下文 scope。
 * Navigation integration tests for .cpp/.cppm pairing, module isolation, and cursor scope.
 *
 * 职责 / Responsibilities:
 * - 在临时工作区跑完整索引，再用 Store + selectDefinitionCandidates 模拟 Provider。
 * - 使用规范 URI，覆盖 Windows 上 `file:///c%3A/...` 与索引 URI 的一致性。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主；不测试编辑器 UI 行为。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { containsLocation, selectDefinitionCandidates } from '../src/core/definitions';
import { IndexerService } from '../src/core/indexer';
import type { IndexConfig, SymbolRecord } from '../src/core/types';
import { canonicalFileUri } from '../src/core/uri';
import { createTempDir, createWasmDir } from './helpers';

let wasmDir: string;
let workspace: string;
let indexer: IndexerService;

const config: IndexConfig = {
  exclude: [],
  maxFileSizeKB: 1024,
  includePaths: [],
  defines: [],
  maxCandidates: 100,
  parseWorkersThread: 1,
};

const LAZY_CPPM = `export module kwik.lazy;

export namespace kwik::view {

export class LazyListRow {
public:
  Size onMeasure(Constraints constraints);
};

}  // namespace kwik::view

namespace view = kwik::view;
`;

const LAZY_CPP = `module kwik.lazy;

namespace kwik::view {

Size kwik::view::LazyListRow::onMeasure(Constraints constraints) {
  return children.front()->measure(constraints);
}

}  // namespace kwik::view
`;

const BUTTON_A_CPPM = `export module kwik.button.a;

export namespace kwik::button::a {
export class Button {
public:
  void effectBounds();
};
}
`;

const BUTTON_A_CPP = `module kwik.button.a;

namespace kwik::button::a {
void kwik::button::a::Button::effectBounds() {}
}
`;

const BUTTON_B_CPPM = `export module kwik.button.b;

export namespace kwik::button::b {
export class Button {
public:
  void effectBounds();
};
}
`;

const BUTTON_B_CPP = `module kwik.button.b;

namespace kwik::button::b {
void kwik::button::b::Button::effectBounds() {}
}
`;

beforeAll(async () => {
  wasmDir = await createWasmDir();
  workspace = await createTempDir('codeatlas-nav-');
  await fs.writeFile(path.join(workspace, 'lazy.cppm'), LAZY_CPPM);
  await fs.writeFile(path.join(workspace, 'lazy.cpp'), LAZY_CPP);
  await fs.writeFile(path.join(workspace, 'button_a.cppm'), BUTTON_A_CPPM);
  await fs.writeFile(path.join(workspace, 'button_a.cpp'), BUTTON_A_CPP);
  await fs.writeFile(path.join(workspace, 'button_b.cppm'), BUTTON_B_CPPM);
  await fs.writeFile(path.join(workspace, 'button_b.cpp'), BUTTON_B_CPP);

  indexer = new IndexerService({
    folders: [workspace],
    cacheDir: path.join(workspace, '.cache'),
    wasmDir,
    config,
  });
  await indexer.init();
  await indexer.startFullIndex();
});

afterAll(async () => {
  await indexer?.dispose();
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(wasmDir, { recursive: true, force: true });
});

/** 在文件某一行中定位单词并返回 0-based 列 / Locate a word on a line and return its 0-based column. */
function columnOf(source: string, line: number, word: string): number {
  const text = source.split(/\r?\n/)[line] ?? '';
  const column = text.indexOf(word);
  expect(column).toBeGreaterThanOrEqual(0);
  return column;
}

/** 找到光标所在记录 / Find the record under the cursor. */
function selfAt(
  records: SymbolRecord[],
  uri: string,
  line: number,
  character: number,
): SymbolRecord | undefined {
  return records.find((record) => containsLocation(record, uri, line, character));
}

describe('definition navigation', () => {
  it('goes from a .cpp implementation back to the .cppm declaration', () => {
    const cppUri = canonicalFileUri(path.join(workspace, 'lazy.cpp'));
    const line = 4; // `Size kwik::view::LazyListRow::onMeasure(...)`
    const character = columnOf(LAZY_CPP, line, 'onMeasure');
    const records = indexer.findDefinitions({
      query: 'onMeasure',
      limit: 100,
      currentUri: cppUri,
      currentLine: line,
      preferredKinds: ['function', 'method', 'macro'],
    });
    const self = selfAt(records, cppUri, line, character);
    expect(self?.role).toBe('definition');

    const selected = selectDefinitionCandidates(records, self, cppUri);
    expect(selected[0]?.uri).toBe(canonicalFileUri(path.join(workspace, 'lazy.cppm')));
    expect(selected[0]?.role).toBe('declaration');
  });

  it('goes from the .cppm declaration to the .cpp definition', () => {
    const cppUri = canonicalFileUri(path.join(workspace, 'lazy.cpp'));
    const cppmUri = canonicalFileUri(path.join(workspace, 'lazy.cppm'));
    const line = 6; // `  Size onMeasure(...)`
    const character = columnOf(LAZY_CPPM, line, 'onMeasure');
    const records = indexer.findDefinitions({
      query: 'onMeasure',
      limit: 100,
      currentUri: cppmUri,
      currentLine: line,
      preferredKinds: ['function', 'method', 'macro'],
    });
    const self = selfAt(records, cppmUri, line, character);
    expect(self?.role).toBe('declaration');

    const selected = selectDefinitionCandidates(records, self, cppmUri);
    expect(selected[0]?.uri).toBe(cppUri);
    expect(selected[0]?.role).toBe('definition');
  });

  it('resolves `view` to a real namespace definition, not a prefix match', () => {
    const cppUri = canonicalFileUri(path.join(workspace, 'lazy.cpp'));
    const records = indexer.findDefinitions({
      query: 'view',
      limit: 100,
      currentUri: cppUri,
      currentLine: 2,
    });

    expect(records.length).toBeGreaterThan(0);
    expect(records.every((record) => record.name === 'view')).toBe(true);
    expect(records.every((record) => record.kind === 'namespace')).toBe(true);
  });

  it('never falls back to prefix matches for an unindexed word', () => {
    expect(
      indexer.findDefinitions({
        query: 'nonexistent_fragment',
        limit: 20,
        currentUri: canonicalFileUri(path.join(workspace, 'lazy.cpp')),
        currentLine: 3,
      }),
    ).toEqual([]);
  });

  it('keeps same-named methods in their own module', () => {
    const aCppUri = canonicalFileUri(path.join(workspace, 'button_a.cpp'));
    const aCppmUri = canonicalFileUri(path.join(workspace, 'button_a.cppm'));
    const line = 3; // `void kwik::button::a::Button::effectBounds() {}`
    const character = columnOf(BUTTON_A_CPP, line, 'effectBounds');
    const records = indexer.findDefinitions({
      query: 'effectBounds',
      limit: 100,
      currentUri: aCppUri,
      currentLine: line,
      preferredKinds: ['function', 'method', 'macro'],
    });
    const self = selfAt(records, aCppUri, line, character);
    expect(self?.moduleName).toBe('kwik.button.a');

    const selected = selectDefinitionCandidates(records, self, aCppUri);
    expect(selected[0]?.uri).toBe(aCppmUri);
    expect(selected[0]?.moduleName).toBe('kwik.button.a');
  });
});

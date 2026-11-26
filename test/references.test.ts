/**
 * @file 引用扫描测试：覆盖调用、取地址与排除项。
 * Reference-scan tests covering calls, address-of uses, and exclusions.
 *
 * 职责 / Responsibilities:
 * - 用真实 grammar WASM 验证只有调用与取地址被计入引用。
 *
 * 边界 / Boundaries:
 * - 不访问数据库；候选文件筛选由索引器测试覆盖。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CppParser } from '../src/core/parser';
import { collectReferences } from '../src/core/references';
import { createWasmDir } from './helpers';

let wasmDir: string;
let parser: CppParser;

const SOURCE = `static int target(int value) { return value; }
int caller(void)
{
	int result = target(1);
	int (*pointer)(int) = target;
	int (*other)(int) = &target;
	int shadow = 0;
	return target(result) + (*pointer)(shadow) + (other != 0);
}
void take(int (*fn)(int));
void use(void) { take(&target); }
`;

beforeAll(async () => {
  wasmDir = await createWasmDir();
  parser = await CppParser.create({
    runtimeWasm: path.join(wasmDir, 'web-tree-sitter.wasm'),
    grammarWasm: path.join(wasmDir, 'tree-sitter-cpp.wasm'),
  });
});

afterAll(async () => {
  parser.dispose();
  await fs.rm(wasmDir, { recursive: true, force: true });
});

describe('collectReferences', () => {
  it('keeps call sites and address-of uses only', () => {
    const tree = parser.parse(SOURCE);
    try {
      const references = collectReferences(tree, 'file:///a.c', 'target');
      // 两处调用（第 4 行、第 8 行）+ 两处取地址（第 6 行、第 10 行）；
      // 声明与函数指针赋值 `= target` 不计入。
      expect(references.map((item) => item.line)).toEqual([3, 5, 7, 10]);
      expect(references.every((item) => item.uri === 'file:///a.c')).toBe(true);
      expect(references[0]?.character).toBeGreaterThan(0);
    } finally {
      tree.delete();
    }
  });

  it('returns nothing for unknown names', () => {
    const tree = parser.parse(SOURCE);
    try {
      expect(collectReferences(tree, 'file:///a.c', 'missing')).toEqual([]);
    } finally {
      tree.delete();
    }
  });
});

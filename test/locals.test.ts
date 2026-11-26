/**
 * @file 局部符号测试：覆盖参数/局部变量收集、可见性与成员类型提示。
 * Local-symbol tests covering collection, visibility, and member type hints.
 *
 * 职责 / Responsibilities:
 * - 用真实 grammar WASM 验证局部变量、参数与块级可见性。
 * - 用纯函数验证成员访问与 container_of/offsetof 的类型提示。
 *
 * 边界 / Boundaries:
 * - 不访问数据库与 vscode；局部符号只在当前文档内有效。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CppParser } from '../src/core/parser';
import {
  collectLocalVariables,
  findVisibleLocal,
  memberAccessBefore,
  memberTypeHintFromMacro,
  typeNameFromTypeText,
} from '../src/core/locals';
import type { LocalVariable } from '../src/core/locals';
import { createWasmDir } from './helpers';

let wasmDir: string;
let parser: CppParser;

const SOURCE = `struct platform_device { int id; };
struct foo { int count; };

static int probe(struct platform_device *pdev, int ret)
{
	struct foo *foo;
	int local = 0;
	foo->count = ret;
	{
		int local = 1;
		local = ret;
	}
	for (int index = 0; index < 2; index++) {
		foo->count = index;
	}
	local = 2;
	return local;
}
`;

const LINES = SOURCE.split('\n');

/**
 * 找到某行文本在源码中的行号 / Locate the line containing a marker.
 *
 * @param marker 行内片段 / Fragment of the line.
 * @param skip 跳过的匹配个数 / Matches to skip.
 * @returns 0-based 行号 / 0-based line number.
 */
function lineOf(marker: string, skip = 0): number {
  let seen = 0;
  for (let index = 0; index < LINES.length; index++) {
    if (LINES[index]!.includes(marker)) {
      if (seen === skip) {
        return index;
      }
      seen++;
    }
  }
  throw new Error(`marker not found: ${marker}`);
}

/** 按名字与光标位置过滤局部符号 / Filter locals by name and cursor position. */
function localsOf(locals: readonly LocalVariable[], name: string): LocalVariable[] {
  return locals.filter((local) => local.name === name);
}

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

describe('collectLocalVariables', () => {
  it('collects parameters and local variables with declared types', () => {
    const tree = parser.parse(SOURCE);
    try {
      const locals = collectLocalVariables(tree, SOURCE);
      const pdev = localsOf(locals, 'pdev')[0];
      expect(pdev?.kind).toBe('parameter');
      expect(pdev?.typeName).toBe('platform_device');
      expect(localsOf(locals, 'ret')[0]?.typeName).toBeUndefined();
      const foo = localsOf(locals, 'foo')[0];
      expect(foo?.kind).toBe('local');
      expect(foo?.typeName).toBe('foo');
      expect(foo?.typeText).toContain('struct foo');
      // 字段与全局变量不进入局部符号。
      expect(localsOf(locals, 'count')).toEqual([]);
    } finally {
      tree.delete();
    }
  });

  it('reports the declaration position, not the block start', () => {
    const tree = parser.parse(SOURCE);
    try {
      const locals = collectLocalVariables(tree, SOURCE);
      const foo = localsOf(locals, 'foo')[0]!;
      expect(foo.line).toBe(lineOf('struct foo *foo;'));
      expect(foo.character).toBe(LINES[foo.line]!.indexOf('foo;'));
    } finally {
      tree.delete();
    }
  });
});

describe('findVisibleLocal', () => {
  it('prefers the innermost declaration and falls back to the outer one', () => {
    const tree = parser.parse(SOURCE);
    try {
      const locals = collectLocalVariables(tree, SOURCE);
      const innerLine = lineOf('local = ret;');
      const outerLine = lineOf('local = 2;');
      const insideBlock = findVisibleLocal(locals, 'local', innerLine, 2);
      const afterBlock = findVisibleLocal(locals, 'local', outerLine, 2);
      expect(insideBlock?.line).toBe(lineOf('int local = 1;'));
      expect(afterBlock?.line).toBe(lineOf('int local = 0;'));
      expect(localsOf(locals, 'local')).toHaveLength(2);
    } finally {
      tree.delete();
    }
  });

  it('hides a variable before its declaration', () => {
    const tree = parser.parse(SOURCE);
    try {
      const locals = collectLocalVariables(tree, SOURCE);
      // `foo` 的声明行之前没有同名变量可见（参数列表里也没有）。
      const beforeDeclaration = findVisibleLocal(locals, 'foo', lineOf('static int probe'), 0);
      expect(beforeDeclaration).toBeUndefined();
    } finally {
      tree.delete();
    }
  });

  it('bounds for-init variables to the loop', () => {
    const tree = parser.parse(SOURCE);
    try {
      const locals = collectLocalVariables(tree, SOURCE);
      const insideLoop = findVisibleLocal(locals, 'index', lineOf('foo->count = index;'), 4);
      const afterLoop = findVisibleLocal(locals, 'index', lineOf('return local;'), 2);
      expect(insideLoop?.name).toBe('index');
      expect(afterLoop).toBeUndefined();
    } finally {
      tree.delete();
    }
  });
});

describe('memberAccessBefore', () => {
  it('recognizes arrow and dot access', () => {
    expect(memberAccessBefore('foo->')).toEqual({ receiver: 'foo', access: 'arrow' });
    expect(memberAccessBefore('  pkg.')).toEqual({ receiver: 'pkg', access: 'dot' });
    expect(memberAccessBefore('dev -> ')).toEqual({ receiver: 'dev', access: 'arrow' });
  });

  it('ignores expressions without a member access', () => {
    expect(memberAccessBefore('foo + ')).toBeUndefined();
    expect(memberAccessBefore('return foo->bar ')).toBeUndefined();
  });
});

describe('memberTypeHintFromMacro', () => {
  it('reads the type argument of container_of and offsetof', () => {
    expect(memberTypeHintFromMacro('x = container_of(node, struct foo, node')).toEqual({
      typeName: 'foo',
    });
    expect(memberTypeHintFromMacro('offsetof(struct bar, count')).toEqual({ typeName: 'bar' });
    expect(memberTypeHintFromMacro('offsetof(const struct list_head, next')).toEqual({
      typeName: 'list_head',
    });
  });

  it('keeps the remaining arguments across nested calls and newlines', () => {
    expect(memberTypeHintFromMacro('container_of(p,\n\tstruct foo *, member')).toEqual({
      typeName: 'foo',
    });
    expect(memberTypeHintFromMacro('container_of(p, struct foo, get_bar(1, 2)')).toEqual({
      typeName: 'foo',
    });
  });

  it('returns undefined for closed calls or unusable types', () => {
    expect(memberTypeHintFromMacro('container_of(node, struct foo, node)')).toBeUndefined();
    expect(memberTypeHintFromMacro('offsetof(unsigned long, x')).toBeUndefined();
    expect(memberTypeHintFromMacro('int value = 1;')).toBeUndefined();
  });
});

describe('typeNameFromTypeText', () => {
  it('extracts struct tags and typedef names', () => {
    expect(typeNameFromTypeText('static struct foo *')).toBe('foo');
    expect(typeNameFromTypeText('const struct list_head')).toBe('list_head');
    expect(typeNameFromTypeText('device_t')).toBe('device_t');
  });

  it('refuses primitive and qualified types without a usable name', () => {
    expect(typeNameFromTypeText('unsigned long')).toBeUndefined();
    expect(typeNameFromTypeText('const char *')).toBeUndefined();
    expect(typeNameFromTypeText('static')).toBeUndefined();
  });
});

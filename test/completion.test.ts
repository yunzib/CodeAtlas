/**
 * @file 补全上下文测试：模糊匹配、局部可见性、成员/include/import 前缀。
 * Completion-context tests for fuzzy matching, local visibility, and directive prefixes.
 *
 * 职责 / Responsibilities:
 * - 用纯文本与纯数据验证补全上下文解析，不依赖 Worker/VS Code。
 *
 * 边界 / Boundaries:
 * - 不访问文件系统、不加载 Tree-sitter、不启动扩展宿主。
 */

import { describe, expect, it } from 'vitest';
import {
  COMPLETION_KEYWORDS,
  COMPLETION_SNIPPETS,
  matchCompletionScore,
} from '../src/core/completion';
import { includeCompletionAt } from '../src/core/directives';
import { memberCompletionAt, visibleLocalsAt } from '../src/core/locals';
import type { LocalVariable } from '../src/core/locals';
import { importCompletionAt } from '../src/core/modules';

/** 构造一个局部变量 / Build a local variable with defaults. */
function makeLocal(
  name: string,
  overrides: Partial<LocalVariable> = {},
): LocalVariable {
  return {
    name,
    kind: 'local',
    typeText: 'int',
    line: 0,
    character: 0,
    endLine: 0,
    endCharacter: name.length,
    scopeStartLine: 0,
    scopeStartCharacter: 0,
    scopeEndLine: 20,
    scopeEndCharacter: 0,
    ...overrides,
  };
}

describe('completion fuzzy matching', () => {
  it('ranks prefix, identifier segments, subsequence, and one-edit matches', () => {
    expect(matchCompletionScore('Value', 'val')).toBe(998);
    expect(matchCompletionScore('getValue', 'val')).toBeGreaterThan(700);
    expect(matchCompletionScore('getValue', 'gv')).toBeGreaterThan(0);
    expect(matchCompletionScore('value', 'vlaue')).toBeGreaterThan(0);
    expect(matchCompletionScore('value', 'xyz')).toBe(0);
    expect(matchCompletionScore('value', '')).toBe(1);
  });

  it('exposes keywords and optional snippets', () => {
    expect(COMPLETION_KEYWORDS).toContain('constexpr');
    expect(COMPLETION_KEYWORDS).not.toContain('pre');
    expect(COMPLETION_KEYWORDS).not.toContain('post');
    expect(COMPLETION_SNIPPETS.map((snippet) => snippet.label)).toContain('for');
    expect(COMPLETION_SNIPPETS.find((snippet) => snippet.label === 'for')?.insertText).toContain(
      '$0',
    );
  });
});

describe('visibleLocalsAt', () => {
  it('keeps visible declarations, the latest shadow, and excludes future or out-of-scope locals', () => {
    const locals = [
      makeLocal('outer', {
        line: 1,
        scopeStartLine: 1,
        scopeEndLine: 10,
      }),
      makeLocal('inner', {
        line: 4,
        kind: 'parameter',
        typeText: 'const char *',
        scopeStartLine: 3,
        scopeEndLine: 8,
      }),
      makeLocal('shadow', { line: 2, typeText: 'int' }),
      makeLocal('shadow', { line: 5, typeText: 'long' }),
      makeLocal('future', { line: 9 }),
      makeLocal('out', { line: 1, scopeStartLine: 1, scopeEndLine: 2 }),
    ];

    const visible = visibleLocalsAt(locals, 6, 0);
    expect(visible.map((local) => local.name)).toEqual(['outer', 'inner', 'shadow']);
    expect(visible.find((local) => local.name === 'shadow')?.typeText).toBe('long');

    expect(visibleLocalsAt(locals, 3, 0).map((local) => local.name)).toEqual([
      'outer',
      'shadow',
    ]);
  });
});

describe('memberCompletionAt', () => {
  it('parses dot and arrow access with an optional partial member name', () => {
    expect(memberCompletionAt('  obj.fi')).toEqual({
      receiver: 'obj',
      access: 'dot',
      prefix: 'fi',
      start: 6,
    });
    expect(memberCompletionAt('return ptr->')).toEqual({
      receiver: 'ptr',
      access: 'arrow',
      prefix: '',
      start: 12,
    });
    expect(memberCompletionAt('this->value')).toEqual({
      receiver: 'this',
      access: 'arrow',
      prefix: 'value',
      start: 6,
    });
    expect(memberCompletionAt('std::vector<int> v; v.')).toMatchObject({
      receiver: 'v',
      access: 'dot',
      prefix: '',
    });
  });

  it('ignores non-member expressions', () => {
    expect(memberCompletionAt('foo::bar')).toBeUndefined();
    expect(memberCompletionAt('3.14')).toBeUndefined();
    expect(memberCompletionAt('obj->foo[')).toBeUndefined();
  });
});

describe('includeCompletionAt', () => {
  it('parses unclosed quoted and angle includes', () => {
    expect(includeCompletionAt('#include "ui/w')).toEqual({
      quoted: true,
      prefix: 'ui/w',
      start: 10,
    });
    expect(includeCompletionAt('# include <sys/')).toEqual({
      quoted: false,
      prefix: 'sys/',
      start: 11,
    });
    expect(includeCompletionAt('#include"')).toEqual({
      quoted: true,
      prefix: '',
      start: 9,
    });
  });

  it('ignores closed includes and comment text', () => {
    expect(includeCompletionAt('#include "foo.h"')).toBeUndefined();
    expect(includeCompletionAt('// #include "foo')).toBeUndefined();
    expect(includeCompletionAt('#include <foo>')).toBeUndefined();
  });
});

describe('importCompletionAt', () => {
  it('parses unclosed module-name prefixes', () => {
    expect(importCompletionAt('import fo')).toEqual({ prefix: 'fo', start: 7 });
    expect(importCompletionAt('export import demo.')).toEqual({
      prefix: 'demo.',
      start: 14,
    });
    expect(importCompletionAt('  import foo::bar')).toEqual({
      prefix: 'foo::bar',
      start: 9,
    });
  });

  it('ignores completed imports, header imports, and comments', () => {
    expect(importCompletionAt('import foo;')).toBeUndefined();
    expect(importCompletionAt('import <string>')).toBeUndefined();
    expect(importCompletionAt('import "x.h"')).toBeUndefined();
    expect(importCompletionAt('// import foo')).toBeUndefined();
  });
});

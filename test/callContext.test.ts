/**
 * @file 未完成调用文本上下文测试。
 * Text call-context tests for incomplete calls.
 *
 * 职责 / Responsibilities:
 * - 验证光标所在的未闭合调用名、作用域与实参序号。
 *
 * 边界 / Boundaries:
 * - 只测试纯文本扫描，不加载 Tree-sitter 或 VS Code。
 */

import { describe, expect, it } from 'vitest';
import { findCallContextAt } from '../src/core/callContext';

/** 用 `|` 标记光标并取文本上下文 / Resolve a context with `|` as the cursor marker. */
function contextAt(source: string) {
  const offset = source.indexOf('|');
  expect(offset).toBeGreaterThanOrEqual(0);
  return findCallContextAt(source.slice(0, offset) + source.slice(offset + 1), offset);
}

describe('findCallContextAt', () => {
  it('finds an incomplete call and its active argument', () => {
    expect(contextAt('void f() { foo(| }')).toEqual({
      name: 'foo',
      scope: '',
      activeParameter: 0,
    });
    expect(contextAt('void f() { foo(a, | }')).toEqual({
      name: 'foo',
      scope: '',
      activeParameter: 1,
    });
  });

  it('extracts namespace and member callee names', () => {
    expect(contextAt('void f() { ns::foo(a, | }')).toEqual({
      name: 'foo',
      scope: 'ns',
      activeParameter: 1,
    });
    expect(contextAt('void f() { obj.method(a, b, | }')).toEqual({
      name: 'method',
      scope: '',
      activeParameter: 2,
    });
  });

  it('handles nested and template calls', () => {
    expect(contextAt('void f() { outer(inner(1, | }')).toEqual({
      name: 'inner',
      scope: '',
      activeParameter: 1,
    });
    expect(contextAt('void f() { foo<int>(a, | }')).toEqual({
      name: 'foo',
      scope: '',
      activeParameter: 1,
    });
  });

  it('ignores control statements, strings, comments, and closed calls', () => {
    expect(contextAt('void f() { if (| }')).toBeUndefined();
    expect(contextAt('void f() { foo("|", 1); }')).toBeUndefined();
    expect(contextAt('void f() { foo(a); | }')).toBeUndefined();
    // 字符串里的括号不参与未闭合括号栈。
    expect(contextAt('void f() { foo("(", | }')).toEqual({
      name: 'foo',
      scope: '',
      activeParameter: 1,
    });
  });
});

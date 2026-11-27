/**
 * @file 声明文本解析测试：完整签名、参数、文档注释与宏续行。
 * Declaration parser tests for full signatures, parameters, doc comments, and macros.
 *
 * 职责 / Responsibilities:
 * - 用纯行窗口验证声明边界、参数名/类型与 `@param` 解析。
 *
 * 边界 / Boundaries:
 * - 不访问文件系统、不加载 Tree-sitter、不启动 VS Code。
 */

import { describe, expect, it } from 'vitest';
import {
  buildDeclarationSnippet,
  parseParameterDocs,
  parseParameterList,
} from '../src/core/declaration';
import type { SymbolKind } from '../src/core/types';

/** 在源码中解析指定符号的声明 / Parse one symbol declaration from source text. */
function parse(source: string, name: string, kind: SymbolKind = 'function') {
  const lines = source.split('\n');
  const callPattern = new RegExp(`\\b${name}\\s*\\(`);
  const callIndex = lines.findIndex(
    (line) => callPattern.test(line) && !line.trimStart().startsWith('*'),
  );
  const anchorIndex =
    callIndex >= 0
      ? callIndex
      : lines.findIndex(
          (line) => line.includes(name) && !line.trimStart().startsWith('*'),
        );
  expect(anchorIndex).toBeGreaterThanOrEqual(0);
  return buildDeclarationSnippet({ lines, anchorIndex, name, kind });
}

describe('declaration parser', () => {
  it('extracts a multi-line signature, parameters, and doc comments', () => {
    const snippet = parse(
      [
        '/**',
        ' * Adds two values.',
        ' * @param a first addend',
        ' * @param b second addend',
        ' */',
        'int add(',
        '  int a,',
        '  const char *b = "x"',
        ') {',
        '  return a;',
        '}',
      ].join('\n'),
      'add',
    );

    expect(snippet?.text).toContain('int add(');
    expect(snippet?.text).toContain('const char *b = "x"');
    expect(snippet?.text).not.toContain('return a');
    expect(snippet?.hasParameterList).toBe(true);
    expect(snippet?.parameters).toEqual([
      { label: 'int a', name: 'a', type: 'int' },
      { label: 'const char *b = "x"', name: 'b', type: 'const char *' },
    ]);
    expect(snippet?.docComment).toContain('Adds two values.');
    expect(snippet?.parameterDocs).toEqual({
      a: 'first addend',
      b: 'second addend',
    });
  });

  it('includes template and attribute prefixes without crossing the previous statement', () => {
    const snippet = parse(
      [
        'int before();',
        'template <typename T>',
        '[[nodiscard]] T id(T value) { return value; }',
      ].join('\n'),
      'id',
    );

    expect(snippet?.text).toContain('template <typename T>');
    expect(snippet?.text).toContain('[[nodiscard]] T id(T value)');
    expect(snippet?.text).not.toContain('int before');
    expect(snippet?.text).not.toContain('return value');
    expect(snippet?.parameters).toEqual([{ label: 'T value', name: 'value', type: 'T' }]);
  });

  it('keeps macro continuations and parses macro parameters', () => {
    const snippet = parse(
      ['#define MAX(a, b) \\', '  ((a) > (b) ? (a) : (b))'].join('\n'),
      'MAX',
      'macro',
    );

    expect(snippet?.text).toBe('#define MAX(a, b) \\\n  ((a) > (b) ? (a) : (b))');
    expect(snippet?.parameters.map((parameter) => parameter.name)).toEqual(['a', 'b']);
  });

  it('keeps brace initializers but stops at function and type bodies', () => {
    const variable = parse('int values[] = {1, 2, 3};', 'values', 'variable');
    expect(variable?.text).toBe('int values[] = {1, 2, 3};');

    const type = parse('struct Point { int x; int y; };', 'Point', 'struct');
    expect(type?.text).toBe('struct Point');
    expect(type?.hasParameterList).toBe(false);
  });

  it('does not attach doc comments across a blank line', () => {
    const snippet = parse(['// detached comment', '', 'void run();'].join('\n'), 'run');
    expect(snippet?.docComment).toBe('');
    expect(snippet?.text).toBe('void run();');
  });

  it('leaves unnamed parameters without names', () => {
    const parsed = parseParameterList(
      'void f(int, const char *, std::string);',
      'f',
    );
    expect(parsed.hasParameterList).toBe(true);
    expect(parsed.parameters.map((parameter) => parameter.name)).toEqual(['', '', '']);
    expect(parsed.parameters.map((parameter) => parameter.type)).toEqual([
      'int',
      'const char *',
      'std::string',
    ]);
  });

  it('extracts function-pointer parameter names', () => {
    const parsed = parseParameterList('void f(void (*cb)(int), int (*)(char));', 'f');
    expect(parsed.parameters.map((parameter) => parameter.name)).toEqual(['cb', '']);
    expect(parsed.parameters[0]?.type).toBe('void (*)(int)');
  });

  it('parses @param descriptions with continuation lines', () => {
    expect(
      parseParameterDocs(
        ['/**', ' * @param[in] value the value to use', ' *        across lines', ' * @return result', ' */'].join(
          '\n',
        ),
      ),
    ).toEqual({ value: 'the value to use across lines' });
  });
});

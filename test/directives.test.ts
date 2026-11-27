/**
 * @file 指令识别测试：覆盖 #include / import / module 的光标命中。
 * Directive detection tests for includes, imports, and module declarations.
 *
 * 职责 / Responsibilities:
 * - 验证 include 目标名、引号类型与模块名范围。
 * - 验证注释、头文件 import 与 `module;` 不会误触发。
 *
 * 边界 / Boundaries:
 * - 不访问文件系统；只测试纯文本匹配。
 */

import { describe, expect, it } from 'vitest';
import { headerUnitImportAt, includeDirectiveAt, moduleDirectiveAt } from '../src/core/directives';

/** 目标名在行内的起止列 / Start and end columns of a target on its line. */
function span(line: string, name: string): { start: number; end: number } {
  const start = line.indexOf(name);
  return { start, end: start + name.length };
}

describe('includeDirectiveAt', () => {
  it('finds quoted and angle includes under the cursor', () => {
    const quoted = '#include "quickjs.h"';
    expect(includeDirectiveAt(quoted, quoted.indexOf('quickjs'))).toEqual({
      name: 'quickjs.h',
      quoted: true,
      ...span(quoted, 'quickjs.h'),
    });

    const angle = '# include <kernel/sched.h>';
    expect(includeDirectiveAt(angle, angle.indexOf('kernel'))).toEqual({
      name: 'kernel/sched.h',
      quoted: false,
      ...span(angle, 'kernel/sched.h'),
    });
  });

  it('ignores cursors outside the include target and line comments', () => {
    const line = '#include "quickjs.h"';
    expect(includeDirectiveAt(line, 0)).toBeUndefined();
    const comment = '// #include "quickjs.h"';
    expect(includeDirectiveAt(comment, comment.indexOf('quickjs'))).toBeUndefined();
  });
});

describe('moduleDirectiveAt', () => {
  it('finds imported module names', () => {
    const line = 'import kwik.core.types;';
    expect(moduleDirectiveAt(line, line.indexOf('kwik'))).toEqual({
      name: 'kwik.core.types',
      kind: 'import',
      ...span(line, 'kwik.core.types'),
    });
    expect(moduleDirectiveAt(line, line.indexOf('types'))).toEqual({
      name: 'kwik.core.types',
      kind: 'import',
      ...span(line, 'kwik.core.types'),
    });
  });

  it('finds module declarations but not the global module fragment', () => {
    const declaration = 'export module kwik.engine.js_value;';
    expect(moduleDirectiveAt(declaration, declaration.indexOf('engine'))).toEqual({
      name: 'kwik.engine.js_value',
      kind: 'module',
      ...span(declaration, 'kwik.engine.js_value'),
    });
    expect(moduleDirectiveAt('module;', 0)).toBeUndefined();
  });

  it('ignores header-unit imports, comments, and the keyword itself', () => {
    expect(moduleDirectiveAt('import <string>;', 8)).toBeUndefined();
    const comment = '// import kwik.core.types;';
    expect(moduleDirectiveAt(comment, comment.indexOf('kwik'))).toBeUndefined();
    const line = 'import kwik.core.types;';
    expect(moduleDirectiveAt(line, 0)).toBeUndefined();
  });
});

describe('headerUnitImportAt', () => {
  it('recognizes header-unit imports and resolves their quoted form', () => {
    const angle = 'import <string>;';
    expect(headerUnitImportAt(angle, angle.indexOf('string'))).toEqual({
      name: 'string',
      quoted: false,
      ...span(angle, 'string'),
    });
    const quoted = 'import "quickjs.h";';
    expect(headerUnitImportAt(quoted, quoted.indexOf('quickjs'))).toEqual({
      name: 'quickjs.h',
      quoted: true,
      ...span(quoted, 'quickjs.h'),
    });
    expect(headerUnitImportAt(quoted, 0)).toBeUndefined();
  });
});

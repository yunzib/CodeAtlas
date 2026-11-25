/**
 * @file 模块语法工具测试：import 提取与作用域识别。
 * Module helper tests for import extraction and scope detection.
 *
 * 职责 / Responsibilities:
 * - 验证模块名、header import、分区与 `::` 作用域的解析。
 *
 * 边界 / Boundaries:
 * - 不依赖 vscode 或 Worker。
 */

import { describe, expect, it } from 'vitest';
import { moduleScopeAt, parseImportedModules } from '../src/core/modules';

describe('parseImportedModules', () => {
  it('extracts module imports and ignores header imports', () => {
    const text = `export module demo.core;
import foo;
import <string>;
import demo:part;
import foo;
`;
    expect(parseImportedModules(text)).toEqual(['foo', 'demo:part']);
  });
});

describe('moduleScopeAt', () => {
  it('extracts namespace scopes before the cursor', () => {
    expect(moduleScopeAt('demo::')).toBe('demo');
    expect(moduleScopeAt('demo::Widget::')).toBe('demo::Widget');
    expect(moduleScopeAt('demo.core')).toBeNull();
    expect(moduleScopeAt('int value = ')).toBeNull();
  });
});

/**
 * @file 作用域提取测试：覆盖限定名、模板限定名与空结果。
 * Scope extraction tests for qualifiers, template qualifiers, and empty results.
 *
 * 职责 / Responsibilities:
 * - 验证 `Button::`、`ui::Button::`、`Button<T>::` 与成员访问的差异。
 *
 * 边界 / Boundaries:
 * - 不依赖 vscode 或 Worker。
 */

import { describe, expect, it } from 'vitest';
import { qualifierBeforeCursor } from '../src/core/scopes';

describe('qualifierBeforeCursor', () => {
  it('extracts simple and nested qualifiers', () => {
    expect(qualifierBeforeCursor('Rect Button::')).toBe('Button');
    expect(qualifierBeforeCursor('void ui::Button::')).toBe('ui::Button');
    expect(qualifierBeforeCursor('  ns::Widget::')).toBe('ns::Widget');
  });

  it('drops template arguments', () => {
    expect(qualifierBeforeCursor('Rect Button<T>::')).toBe('Button');
    expect(qualifierBeforeCursor('void ui::Button<T, U>::')).toBe('ui::Button');
  });

  it('returns null without a scope qualifier', () => {
    expect(qualifierBeforeCursor('object.')).toBeNull();
    expect(qualifierBeforeCursor('int value = ')).toBeNull();
    expect(qualifierBeforeCursor('::')).toBeNull();
  });
});

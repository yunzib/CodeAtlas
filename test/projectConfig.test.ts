/**
 * @file 项目配置解析测试：覆盖合法字段、别名与非法 JSON。
 * Project config parser tests covering valid fields, aliases, and invalid JSON.
 *
 * 职责 / Responsibilities:
 * - 验证 include/exclude/includePaths/defines 的类型过滤与默认行为。
 *
 * 边界 / Boundaries:
 * - 不读取真实文件，不依赖 vscode。
 */

import { describe, expect, it } from 'vitest';
import { parseProjectConfig } from '../src/core/projectConfig';

describe('parseProjectConfig', () => {
  it('parses supported fields and drops invalid entries', () => {
    const config = parseProjectConfig(
      JSON.stringify({
        include: ['src', ' include ', 42, ''],
        exclude: ['build'],
        includePaths: ['../shared/include'],
        defines: ['CONFIG_SMP'],
        maxFileSizeKB: 2048,
      }),
    );
    expect(config).toEqual({
      include: ['src', 'include'],
      exclude: ['build'],
      includePaths: ['../shared/include'],
      defines: ['CONFIG_SMP'],
      maxFileSizeKB: 2048,
    });
  });

  it('accepts excludeDirs as an alias', () => {
    expect(parseProjectConfig('{"excludeDirs":["out"]}')).toEqual({ exclude: ['out'] });
  });

  it('returns an empty config for invalid JSON or wrong root types', () => {
    expect(parseProjectConfig('{')).toEqual({});
    expect(parseProjectConfig('[]')).toEqual({});
    expect(parseProjectConfig('null')).toEqual({});
  });
});

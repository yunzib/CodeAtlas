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

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseProjectConfig, resolveProjectCacheDir } from '../src/core/projectConfig';

describe('parseProjectConfig', () => {
  it('parses supported fields and drops invalid entries', () => {
    const config = parseProjectConfig(
      JSON.stringify({
        include: ['src', ' include ', 42, ''],
        exclude: ['build'],
        includePaths: ['../shared/include'],
        defines: ['CONFIG_SMP'],
        maxFileSizeKB: 2048,
        cacheDir: ' .cache/codeatlas ',
        parseWorkersThread: 2.9,
      }),
    );
    expect(config).toEqual({
      include: [
        { path: 'src', scan: true },
        { path: 'include', scan: true },
      ],
      exclude: ['build'],
      includePaths: [{ path: '../shared/include', scan: true }],
      defines: ['CONFIG_SMP'],
      maxFileSizeKB: 2048,
      cacheDir: '.cache/codeatlas',
      parseWorkersThread: 2,
    });
  });

  it('parses resolve-only include entries and module maps', () => {
    const config = parseProjectConfig(
      JSON.stringify({
        include: [
          '../third_party',
          { path: '/usr/include', scan: false },
          { path: '../third_party', scan: false },
          { scan: false },
        ],
        modules: { std: ' /usr/include/c++/bits/std.cc ', broken: 42 },
        resolveDepth: 9,
      }),
    );
    expect(config.include).toEqual([
      { path: '../third_party', scan: true },
      { path: '/usr/include', scan: false },
    ]);
    expect(config.modules).toEqual({ std: '/usr/include/c++/bits/std.cc' });
    expect(config.resolveDepth).toBe(3);
  });

  it('ignores an empty cacheDir', () => {
    expect(parseProjectConfig('{"cacheDir":"   "}')).toEqual({});
    expect(parseProjectConfig('{"cacheDir":42}')).toEqual({});
  });

  it('accepts excludeDirs as an alias', () => {
    expect(parseProjectConfig('{"excludeDirs":["out"]}')).toEqual({ exclude: ['out'] });
  });

  it('parses the dialect and extra transparent macros, falling back to auto', () => {
    expect(
      parseProjectConfig('{"dialect":"kernel","transparentMacros":["MY_API","MY_ATTR(...)"]}'),
    ).toEqual({ dialect: 'kernel', transparentMacros: ['MY_API', 'MY_ATTR(...)'] });
    expect(parseProjectConfig('{"dialect":"linux"}')).toEqual({ dialect: 'auto' });
    expect(parseProjectConfig('{"transparentMacros":"MY_API"}')).toEqual({});
  });

  it('parses the target architecture and ignores empty values', () => {
    expect(parseProjectConfig('{"arch":" arm64 "}')).toEqual({ arch: 'arm64' });
    expect(parseProjectConfig('{"arch":"   "}')).toEqual({});
    expect(parseProjectConfig('{"arch":42}')).toEqual({});
  });

  it('returns an empty config for invalid JSON or wrong root types', () => {
    expect(parseProjectConfig('{')).toEqual({});
    expect(parseProjectConfig('[]')).toEqual({});
    expect(parseProjectConfig('null')).toEqual({});
  });
});

describe('resolveProjectCacheDir', () => {
  const root = path.resolve('workspace-root');
  const fallback = path.join(root, '.vscode', 'cache', 'codeatlas');

  it('keeps the default directory when unset', () => {
    expect(resolveProjectCacheDir(undefined, root, fallback)).toBe(fallback);
    expect(resolveProjectCacheDir('  ', root, fallback)).toBe(fallback);
  });

  it('resolves relative directories against the workspace root', () => {
    expect(resolveProjectCacheDir('.cache/codeatlas', root, fallback)).toBe(
      path.resolve(root, '.cache', 'codeatlas'),
    );
  });

  it('keeps absolute directories and falls back without a workspace', () => {
    const absolute = path.resolve('shared-index-cache');
    expect(resolveProjectCacheDir(absolute, root, fallback)).toBe(absolute);
    expect(resolveProjectCacheDir('relative-cache', undefined, fallback)).toBe(fallback);
  });
});

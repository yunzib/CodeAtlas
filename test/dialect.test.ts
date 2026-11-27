/**
 * @file 方言遮罩测试：覆盖词表解析、等长遮罩、源码树探测与解析器。
 * Dialect masking tests covering rule parsing, same-length masking, detection, and the resolver.
 *
 * 职责 / Responsibilities:
 * - 用纯函数验证注释、字符串与预处理指令不被修改，位置保持不变。
 * - 用注入的存在性判断验证探测缓存，不访问真实源码树。
 *
 * 边界 / Boundaries:
 * - 不依赖 vscode，不读取工作区源码。
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DIALECT_PRESETS, normalizeDialectMode } from '../src/core/dialect/presets';
import {
  compileMaskLookup,
  maskTransparentMarkers,
  parseTransparentMacros,
} from '../src/core/dialect/mask';
import { DialectDetector } from '../src/core/dialect/detect';
import { DialectResolver } from '../src/core/dialect/resolver';

const kernel = compileMaskLookup(DIALECT_PRESETS.kernel);

/** 内核与 U-Boot 的识别文件 / Marker files of a kernel tree and a U-Boot tree. */
const KERNEL_MARKERS = ['/sdk/kernel/include/linux/kernel.h', '/sdk/kernel/include/linux/init.h'];
const UBOOT_MARKERS = [
  '/sdk/u-boot/include/command.h',
  '/sdk/u-boot/include/asm-generic/global_data.h',
];

/**
 * 构造一棵模拟源码树 / Build a fake source tree.
 *
 * @param existing 存在的识别文件 / Existing marker files.
 * @returns 存在性判断与调用记录 / Existence check plus a call log.
 */
function fakeTree(existing: string[]) {
  const present = new Set(existing.map((entry) => path.resolve(entry)));
  const calls: string[] = [];
  const fileExists = async (filePath: string): Promise<boolean> => {
    calls.push(filePath);
    return present.has(filePath);
  };
  return { fileExists, calls };
}

describe('maskTransparentMarkers', () => {
  it('returns the original string when nothing matches', () => {
    const source = 'int value = 1;\n// __init in a comment\n';
    expect(maskTransparentMarkers(source, kernel)).toBe(source);
    expect(maskTransparentMarkers('__init', compileMaskLookup({ plain: [], call: [] }))).toBe(
      '__init',
    );
  });

  it('masks plain macros with same-length spaces', () => {
    const source = 'static int __init foo_init(void) { return 0; }';
    const masked = maskTransparentMarkers(source, kernel);
    expect(masked).toHaveLength(source.length);
    expect(masked).toBe(source.replace('__init', '      '));
  });

  it('masks function-like macros together with their argument list', () => {
    const source = [
      'u32 qux __aligned(64);',
      'int bar __printf(1, get_fmt("a)b"));',
      'struct foo { u8 n __packed; } __attribute__((packed));',
    ].join('\n');
    const masked = maskTransparentMarkers(source, kernel);
    expect(masked).toHaveLength(source.length);
    expect(masked.split('\n')[0]).toBe(`u32 qux ${' '.repeat('__aligned(64)'.length)};`);
    expect(masked.split('\n')[1]).toBe(
      `int bar ${' '.repeat('__printf(1, get_fmt("a)b"))'.length)};`,
    );
    expect(masked.split('\n')[2]?.trim()).toBe(
      `struct foo { u8 n ${' '.repeat(8)}; } __attribute__((packed));`,
    );
  });

  it('leaves comments, strings, literals and preprocessor directives untouched', () => {
    const source = [
      '#define __init __section(".init.text")',
      '#define FOO(x) \\',
      '  do { __init } while (0)',
      'static const char *text = "__init";',
      '/* __init */ // __init',
      "char quote = '__';",
      'char raw[] = R"x(__init)x";',
    ].join('\n');
    expect(maskTransparentMarkers(source, kernel)).toBe(source);
  });

  it('keeps masking after a block comment opened on a directive line', () => {
    const source = [
      '#define MLX4_MAX_100M_UNITS_VAL 255 /*',
      "\t\t * work around: can't set values",
      '\t\t */',
      'struct S { int x; } __packed;',
      'static int __init foo(void) { return 0; }',
      'struct V v __initmv;',
    ].join('\n');
    const masked = maskTransparentMarkers(source, kernel);
    expect(masked).toHaveLength(source.length);
    expect(masked).not.toContain('__packed');
    expect(masked).not.toContain('__init');
    expect(masked).not.toContain('__initmv');
    expect(masked.split('\n')[3]?.trim()).toBe(
      `struct S { int x; } ${' '.repeat('__packed'.length)};`,
    );
    expect(masked.split('\n')[4]?.trim()).toBe(
      `static int ${' '.repeat('__init'.length)} foo(void) { return 0; }`,
    );
  });

  it('does not let an apostrophe in an unquoted directive swallow the rest', () => {
    const source = ["#error can't use this", 'static int __init foo(void);'].join('\n');
    const masked = maskTransparentMarkers(source, kernel);
    expect(masked).not.toContain('__init');
    expect(masked.split('\n')[1]?.trim()).toBe(
      `static int ${' '.repeat('__init'.length)} foo(void);`,
    );
  });

  it('resumes inline code after a block comment that started inside a directive', () => {
    const source = ['#define X 1 /* comment', '*/ struct S { int x; } __packed;'].join('\n');
    const masked = maskTransparentMarkers(source, kernel);
    expect(masked).not.toContain('__packed');
    expect(masked.split('\n')[1]?.trim()).toBe(
      `*/ struct S { int x; } ${' '.repeat('__packed'.length)};`,
    );
  });

  it('matches whole words only and masks a lone function-like name by itself', () => {
    const masked = maskTransparentMarkers(
      '__initialize ____cacheline_aligned __aligned',
      kernel,
    );
    expect(masked).toBe(
      `__initialize ${' '.repeat('____cacheline_aligned'.length)} ${' '.repeat('__aligned'.length)}`,
    );
  });
});

describe('parseTransparentMacros', () => {
  it('classifies entries and ignores invalid ones', () => {
    expect(
      parseTransparentMacros(['__my_attr', '  __my_fn(...) ', '__wrap()', '1bad', 'has space', '']),
    ).toEqual({ plain: ['__my_attr'], call: ['__my_fn', '__wrap'] });
  });

  it('treats a token listed in both classes as function-like', () => {
    const lookup = compileMaskLookup(parseTransparentMacros(['__dup', '__dup()']));
    expect(lookup.plain.has('__dup')).toBe(false);
    expect(lookup.call.has('__dup')).toBe(true);
  });

  it('derives a pre-filter needle shared by every token', () => {
    expect(kernel.needle).toBe('__');
    expect(compileMaskLookup({ plain: ['my_api'], call: [] }).needle).toBe('_');
    expect(compileMaskLookup({ plain: ['api'], call: [] }).needle).toBe('');
    expect(compileMaskLookup({ plain: [], call: [] }).empty).toBe(true);
  });
});

describe('normalizeDialectMode', () => {
  it('keeps valid modes and falls back to auto', () => {
    expect(normalizeDialectMode('uboot')).toBe('uboot');
    expect(normalizeDialectMode('none')).toBe('none');
    expect(normalizeDialectMode('linux')).toBe('auto');
    expect(normalizeDialectMode(undefined)).toBe('auto');
  });
});

describe('DialectDetector', () => {
  it('detects the nearest tree root and does not re-probe files inside a known tree', async () => {
    const tree = fakeTree([...KERNEL_MARKERS, ...UBOOT_MARKERS]);
    const detector = new DialectDetector(tree.fileExists);

    expect(await detector.detect('/sdk/kernel/drivers/clk/clk.c')).toBe('kernel');
    const probes = tree.calls.length;
    expect(probes).toBeGreaterThan(0);

    expect(await detector.detect('/sdk/kernel/drivers/gpio/pinctrl.c')).toBe('kernel');
    expect(tree.calls.length).toBe(probes);

    expect(await detector.detect('/sdk/u-boot/drivers/foo.c')).toBe('uboot');
    expect(await detector.detect('/sdk/app/main.cpp')).toBe('none');
    expect(await detector.detect(undefined)).toBe('none');
  });

  it('requires every marker file of a dialect', async () => {
    const tree = fakeTree([KERNEL_MARKERS[0]!]);
    expect(await new DialectDetector(tree.fileExists).detect('/sdk/kernel/drivers/clk.c')).toBe(
      'none',
    );
  });
});

describe('DialectResolver', () => {
  const driver = 'static int __init foo_init(void) { return 0; }';
  const widget = 'struct Widget { void __init(); };\n';

  it('leaves C++ outside known trees untouched in auto mode', async () => {
    const resolver = new DialectResolver('auto', [], fakeTree([]).fileExists);
    expect(await resolver.mask(widget, '/work/app/widget.cpp')).toBe(widget);
  });

  it('skips detection when the text cannot contain a preset token', async () => {
    const tree = fakeTree(KERNEL_MARKERS);
    const resolver = new DialectResolver('auto', [], tree.fileExists);
    expect(await resolver.mask('int value = 1;', '/sdk/kernel/drivers/clk.c')).toBe(
      'int value = 1;',
    );
    expect(tree.calls).toHaveLength(0);
  });

  it('masks kernel files inside a detected tree and keeps other C++ intact', async () => {
    const resolver = new DialectResolver('auto', [], fakeTree(KERNEL_MARKERS).fileExists);
    expect(await resolver.mask(driver, '/sdk/kernel/drivers/foo.c')).toBe(
      driver.replace('__init', '      '),
    );
    expect(await resolver.mask(widget, '/work/app/widget.cpp')).toBe(widget);
  });

  it('forces a preset without detection when the mode is explicit', async () => {
    const tree = fakeTree([]);
    const resolver = new DialectResolver('kernel', [], tree.fileExists);
    expect(await resolver.mask(widget, '/work/app/widget.cpp')).toBe(
      widget.replace('__init', '      '),
    );
    expect(tree.calls).toHaveLength(0);
  });

  it('keeps only user macros when the mode is none', async () => {
    const resolver = new DialectResolver('none', ['MY_API'], fakeTree(KERNEL_MARKERS).fileExists);
    expect(await resolver.mask('__init MY_API int x;', '/sdk/kernel/a.c')).toBe(
      `__init ${' '.repeat(6)} int x;`,
    );
  });

  it('applies user macros everywhere and merges them into a preset', async () => {
    const resolver = new DialectResolver(
      'auto',
      ['MY_API', 'MY_ATTR(...)'],
      fakeTree(KERNEL_MARKERS).fileExists,
    );
    const outside = 'MY_API void f(void);';
    expect(await resolver.mask(outside, '/work/a.c')).toBe(`${' '.repeat(7)}void f(void);`);
    const inside = 'static int __init MY_ATTR(4) foo_init(void) { return 0; }';
    expect(await resolver.mask(inside, '/sdk/kernel/drivers/foo.c')).toBe(
      `static int ${' '.repeat(6)} ${' '.repeat('MY_ATTR(4)'.length)} foo_init(void) { return 0; }`,
    );
  });

  it('recompiles the lookup after configure', async () => {
    const tree = fakeTree(KERNEL_MARKERS);
    const resolver = new DialectResolver('auto', [], tree.fileExists);
    expect(await resolver.mask(driver, '/sdk/kernel/drivers/foo.c')).toBe(
      driver.replace('__init', '      '),
    );
    resolver.configure('none', []);
    expect(await resolver.mask(driver, '/sdk/kernel/drivers/foo.c')).toBe(driver);
  });
});

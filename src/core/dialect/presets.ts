/**
 * @file 方言预设：Linux 内核与 U-Boot 常用的透明宏词表。
 * Dialect presets listing transparent macros used by the Linux kernel and U-Boot.
 *
 * 职责 / Responsibilities:
 * - 维护展开后只是属性、或不改变声明结构的宏。
 * 边界 / Boundaries:
 * - 只列词表，不做宏展开；词表只在文件被判定为对应源码树（或被显式指定）时使用。
 * - 不收录类型名（如 `__aligned_u64`）和会声明符号的宏（如 `DEFINE_MUTEX`）。
 * - 全部词都含 `__`：预筛只需一次子串查找，不含 `__` 的文本直接跳过探测。
 */

import type { DialectMaskRules, DialectMode, SourceDialect } from './types';

/** 全部合法的方言模式 / All valid dialect modes. */
export const DIALECT_MODES: readonly DialectMode[] = ['auto', 'kernel', 'uboot', 'none'];

/**
 * 内核里放在返回类型与函数名之间、声明符之后或结构体之后的属性宏。
 * Kernel attribute macros placed around declarators or after struct bodies.
 *
 * 这些宏在 C++ 语法里会被当成类型、作用域或名字的一部分，是内核符号
 * 丢失和挂错作用域的主要来源。
 * The C++ grammar mistakes them for types, scopes, or names.
 */
const KERNEL_ATTRIBUTE_MACROS = [
  '__init',
  '__initdata',
  '__initconst',
  '__initmv',
  '__exit',
  '__exitdata',
  '__init_or_module',
  '__mod_init',
  '__meminit',
  '__meminitdata',
  '__ref',
  '__refconst',
  '__reclaim_text',
  '__read_mostly',
  '__ro_after_init',
  '__data_racy',
  '__nosave',
  '__nosavedata',
  // sparse 指针与类型标注 / Sparse pointer and type annotations.
  '__iomem',
  '__user',
  '__kernel',
  '__force',
  '__rcu',
  '__percpu',
  '__bitwise',
  '__must_check',
  // 通用 GNU 属性 / Generic GNU attributes.
  '__packed',
  '__weak',
  '__used',
  '__unused',
  '__deprecated',
  '__maybe_unused',
  '__visible',
  '__noreturn',
  '__pure',
  '__cold',
  '__malloc',
  // 对齐与布局 / Alignment and layout.
  '__cacheline_aligned',
  '__cacheline_aligned_in_smp',
  '__cacheline_internodealigned_in_smp',
  '____cacheline_aligned',
  '____cacheline_aligned_in_smp',
  '____cacheline_internodealigned_in_smp',
  '____read_mostly',
  '__randomize_layout',
  '__no_randomize_layout',
  '__designated_init',
  // 插桩与 sanitizing 标注 / Instrumentation and sanitizer annotations.
  '__kprobes',
  '__hyp_text',
  '__nocfi',
  '__noinstr',
  '__no_kcsan',
  '__no_sanitize_address',
  '__no_sanitize_kernel',
  '__no_sanitize_undefined',
  '__latent_entropy',
  '__noinitretpoline',
  '__bpf_kfunc',
  '__tracepoint_string',
  '__tracepoint_int',
];

/**
 * 带参数、需要连同括号一起遮掉的内核宏。
 * Kernel macros whose argument list must be masked together with the name.
 *
 * 只遮名字会留下孤立的 `(64)`，语法树会把它当成函数声明。
 * Masking the name alone leaves `(64)`, which parses as a function declarator.
 */
const KERNEL_CALL_MACROS = [
  '__aligned',
  '__section',
  '__alias',
  '__printf',
  '__scanf',
  '__free',
  '__counted_by',
  // sparse 上下文标注 / Sparse context annotations.
  '__acquires',
  '__releases',
  '__acquire',
  '__release',
];

/** U-Boot 的 `include/compiler.h` 定义的属性宏 / Attribute macros from U-Boot's compiler.h. */
const UBOOT_ATTRIBUTE_MACROS = [
  '__packed',
  '__weak',
  '__used',
  '__unused',
  '__deprecated',
  '__maybe_unused',
  '__visible',
  '__noreturn',
  '__pure',
  '__aligned_largest',
];

/** U-Boot 带参数的属性宏 / U-Boot attribute macros with arguments. */
const UBOOT_CALL_MACROS = ['__aligned', '__section'];

/** 各源码树的透明宏预设 / Transparent-macro presets per source tree. */
export const DIALECT_PRESETS: Readonly<Record<SourceDialect, DialectMaskRules>> = {
  kernel: {
    plain: KERNEL_ATTRIBUTE_MACROS,
    call: KERNEL_CALL_MACROS,
  },
  uboot: {
    plain: UBOOT_ATTRIBUTE_MACROS,
    call: UBOOT_CALL_MACROS,
  },
};

/**
 * 把用户输入收窄为合法的方言模式 / Narrow user input to a valid dialect mode.
 *
 * @param mode 配置里的原始值 / Raw configured value.
 * @returns 合法模式；非法或缺失时为 `auto` / Valid mode, or `auto` when invalid or missing.
 */
export function normalizeDialectMode(mode: unknown): DialectMode {
  return typeof mode === 'string' && (DIALECT_MODES as readonly string[]).includes(mode)
    ? (mode as DialectMode)
    : 'auto';
}

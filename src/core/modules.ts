/**
 * @file 模块语法工具：解析 import 声明与光标处的模块/命名空间前缀。
 * Module syntax helpers for import declarations and cursor scope prefixes.
 *
 * 职责 / Responsibilities:
 * - 从文档文本中提取 `import foo;` 的模块名。
 * - 从光标所在行提取 `foo::` 形式的作用域前缀。
 * - 判断 import 名是否可能属于当前项目的具名模块。
 *
 * 边界 / Boundaries:
 * - 不做模块依赖解析、不验证模块是否存在。
 * - 不处理宏生成的 import。
 */

/** 模块接口文件扩展名列表；SQL 与正则共用同一来源 / Module interface extensions shared by SQL and regex. */
export const MODULE_INTERFACE_EXTENSIONS = ['.cppm', '.ixx', '.mpp', '.ccm', '.cxxm'] as const;

/** 模块接口文件匹配 / Module interface file pattern. */
export const MODULE_INTERFACE_PATTERN = new RegExp(
  `\\.(?:${MODULE_INTERFACE_EXTENSIONS.map((extension) => extension.slice(1)).join('|')})$`,
  'i',
);

/** import 声明匹配；忽略 header import（`import <string>;`）/ Ignore header imports. */
const IMPORT_PATTERN =
  /^\s*(?:export\s+)?import\s+(?:<[^>]+>|([A-Za-z_][\w.]*(?:::[A-Za-z_]\w*)*(?::[A-Za-z_]\w*)?))\s*;/gm;

/** 未闭合的 import 模块名前缀 / Unclosed import module prefix regex. */
const IMPORT_COMPLETION_PATTERN = /\b(?:export\s+)?import\s+([A-Za-z_][\w.:]*)$/;

/**
 * 提取文档 import 的模块名。
 * Extract module names imported by a document.
 *
 * @param text 文档全文 / Full document text.
 * @returns 去重后的模块名 / De-duplicated module names.
 */
export function parseImportedModules(text: string): string[] {
  const modules = new Set<string>();
  for (const match of text.matchAll(IMPORT_PATTERN)) {
    const name = match[1]?.trim();
    if (name) {
      modules.add(name);
    }
  }
  return [...modules];
}

/**
 * 判断 import 名是否可能属于当前项目的具名模块。
 * Whether an import name can be a project module name.
 *
 * 头文件 import（`<string>`、`"foo.h"`）、`std` 与 `std.*` 不会存在于项目的
 * 模块映射里；诊断规则用同一判定避免把标准库/外部头文件报成缺失模块。
 * Header imports and the standard library are excluded from project-module checks.
 *
 * @param name import 名 / Import name.
 * @returns 可能是项目模块时为 true / True when it can be a project module.
 */
export function isProjectModuleName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === 'std' || trimmed.startsWith('std.')) {
    return false;
  }
  return /^[A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*$/.test(trimmed);
}

/**
 * 解析光标前的未闭合 import 模块名前缀。
 * Parse an unclosed import module prefix before the cursor.
 *
 * `import foo` / `export import foo.bar.` 这类尚未输入分号的位置可用；
 * header import（`import <string>`）与注释后的文字不识别。
 * Handles incomplete named imports only; header imports and comments are ignored.
 *
 * @param linePrefix 光标前的整行文本 / Full line text before the cursor.
 * @returns 已输入模块名前缀与替换起点 / Typed module prefix and replacement start.
 */
export function importCompletionAt(
  linePrefix: string,
): { prefix: string; start: number } | undefined {
  const match = IMPORT_COMPLETION_PATTERN.exec(linePrefix);
  if (!match || match.index === undefined) {
    return undefined;
  }
  const comment = linePrefix.indexOf('//');
  if (comment >= 0 && match.index > comment) {
    return undefined;
  }
  const prefix = match[1] ?? '';
  return { prefix, start: linePrefix.length - prefix.length };
}

/**
 * 提取光标前的命名空间作用域。
 * Extract the namespace scope before the cursor.
 *
 * 只识别 `demo::` / `demo::Widget::` 形式，不把模块名中的点号当作作用域。
 * Only `::` scopes are recognized; dotted module names are not scopes.
 *
 * @param linePrefix 光标之前的当前行文本 / Text on the current line before the cursor.
 * @returns 作用域前缀；没有时返回 null / Scope prefix, or null.
 */
export function moduleScopeAt(linePrefix: string): string | null {
  const match = linePrefix.match(/([A-Za-z_]\w*(?:::\w+)*)::\w*$/);
  return match ? match[1]! : null;
}

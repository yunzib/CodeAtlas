/**
 * @file 模块语法工具：解析 import 声明与光标处的模块/命名空间前缀。
 * Module syntax helpers for import declarations and cursor scope prefixes.
 *
 * 职责 / Responsibilities:
 * - 从文档文本中提取 `import foo;` 的模块名。
 * - 从光标所在行提取 `foo::` 形式的作用域前缀。
 *
 * 边界 / Boundaries:
 * - 不做模块依赖解析、不验证模块是否存在。
 * - 不处理宏生成的 import。
 */

/** import 声明匹配；忽略 header import（`import <string>;`）/ Ignore header imports. */
const IMPORT_PATTERN =
  /^\s*(?:export\s+)?import\s+(?:<[^>]+>|([A-Za-z_][\w.]*(?:::[A-Za-z_]\w*)*(?::[A-Za-z_]\w*)?))\s*;/gm;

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

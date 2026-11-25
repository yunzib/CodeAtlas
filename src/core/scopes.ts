/**
 * @file 作用域提取：从光标前文本识别 `Class::` / `ns::Class::` 限定符。
 * Scope extraction for qualifiers like `Class::` and `ns::Class::`.
 *
 * 职责 / Responsibilities:
 * - 为定义跳转提供光标左侧最近的作用域限定符。
 * - 处理常见模板限定名 `Button<T>::`（去掉模板实参后取 `Button`）。
 *
 * 边界 / Boundaries:
 * - 只做文本级提取，不解析类型或模板参数。
 * - 不处理成员访问 `obj.`、宏拼接或跨行限定符。
 */

/**
 * 提取光标前的限定作用域。
 * Extract the qualified scope before the cursor.
 *
 * @param linePrefix 光标/标识符之前的当前行文本 / Current-line text before the identifier.
 * @returns 限定符；没有 `::` 作用域时返回 null / Qualifier, or null.
 */
export function qualifierBeforeCursor(linePrefix: string): string | null {
  const withoutTemplates = linePrefix.replace(/<[^<>]*>/g, '');
  const match = withoutTemplates.trimEnd().match(/([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)::\s*$/);
  return match ? match[1]! : null;
}

/**
 * @file 源码注释的 Markdown 降噪：去掉图片与可点击链接，避免远程资源加载。
 * Markdown sanitization for source comments: strip images and clickable links.
 *
 * 职责 / Responsibilities:
 * - 把源码里可能出现的图片/链接语法转成纯文本或行内代码。
 * - 为源码派生文本生成不会破坏代码围栏的 Markdown 代码块。
 * 边界 / Boundaries:
 * - 不做完整 Markdown 解析；只处理会触发网络请求或点击的语法。
 * - 不依赖 vscode；调用方仍需设置 supportHtml=false / isTrusted=false。
 */

/**
 * 图片、链接、引用链接与裸 URL。
 * Images, inline links, reference links, and bare URLs.
 *
 * 捕获组顺序：图片内联、图片引用、链接文本、链接目标、引用文本、裸 URL。
 * Capture group order: inline image, reference image, link label, link target,
 * reference label, and bare URL.
 */
const LINK_OR_IMAGE =
  /!\[([^\]]*)\]\([^)]*\)|!\[([^\]]*)\]\[[^\]]*\]|\[([^\]]+)\]\(([^)]*)\)|\[([^\]]+)\]\[[^\]]*\]|((?:https?:\/\/|mailto:)[^\s<>()]+)/gi;

/**
 * 去掉标签里的 Markdown 括号/感叹号。
 * Remove Markdown brackets and exclamation marks from a label.
 *
 * @param value 原始标签 / Raw label.
 * @returns 纯文本标签 / Plain-text label.
 */
function plainLabel(value: string): string {
  return value.replace(/[[\]()!]/g, '').trim();
}

/**
 * 清理 URL 中的反引号，避免破坏行内代码。
 * Remove backticks from a URL so it cannot break an inline code span.
 *
 * @param value 原始 URL / Raw URL.
 * @returns 可安全放入行内代码的 URL / URL safe for an inline code span.
 */
function safeTarget(value: string): string {
  return value.replace(/`/g, '').trim();
}

/**
 * 替换非代码片段中的图片/链接。
 * Replace images and links in a non-code segment.
 *
 * @param text 非代码片段 / Non-code segment.
 * @returns 降噪后的文本 / Neutralized text.
 */
function neutralize(text: string): string {
  // 先去掉引用定义，避免短引用（[id] / ![id]）重新变成链接或图片。
  const withoutDefinitions = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm, '');
  return withoutDefinitions.replace(
    LINK_OR_IMAGE,
    (
      match: string,
      imageInline: string | undefined,
      imageReference: string | undefined,
      label: string | undefined,
      target: string | undefined,
      referenceLabel: string | undefined,
      bareUrl: string | undefined,
    ): string => {
      if (imageInline !== undefined) {
        return plainLabel(imageInline);
      }
      if (imageReference !== undefined) {
        return plainLabel(imageReference);
      }
      if (label !== undefined) {
        const name = plainLabel(label);
        const url = safeTarget(target ?? '');
        // HTTP(S)/mailto 保留目标但放进行内代码；command:/vscode: 等只留文本。
        return /^(?:https?:\/\/|mailto:)/i.test(url) ? `${name} (\`${url}\`)` : name;
      }
      if (referenceLabel !== undefined) {
        return plainLabel(referenceLabel);
      }
      if (bareUrl !== undefined) {
        return `\`${safeTarget(bareUrl)}\``;
      }
      return match;
    },
  );
}

/**
 * 降低源码注释的 Markdown 风险。
 * Neutralize risky Markdown in source comments.
 *
 * 行内代码与围栏代码保持原样；其余片段中的图片语法被替换为 alt 文本，
 * 链接被替换为纯文本，HTTP(S)/mailto 目标放进行内代码，裸 URL 也放进
 * 行内代码，避免被渲染成可点击链接或自动加载图片。
 * Inline and fenced code is preserved. Images become alt text, links become
 * plain text, and HTTP(S)/mailto targets plus bare URLs are wrapped in inline
 * code so they are neither auto-linked nor loaded as images.
 *
 * @param value 源码注释文本 / Source-comment text.
 * @returns 可安全交给 MarkdownString 的文本 / Text safe for MarkdownString.
 */
export function sanitizeMarkdownText(value: string): string {
  if (!value) {
    return value;
  }
  const parts = value.split(/(```[\s\S]*?```|`[^`\n]*`)/);
  return parts
    .map((part, index) => (index % 2 === 1 ? part : neutralize(part)))
    .join('');
}

/**
 * 生成不会被内容破坏的行内代码。
 * Build an inline code span that source text cannot break.
 *
 * 反引号替换为单引号，换行折叠为空格；C++ 标识符通常不会包含这些字符，
 * 但异常源码不应改变 Markdown 结构。
 * Backticks become apostrophes and newlines become spaces so malformed
 * source cannot change the Markdown structure.
 *
 * @param value 源码文本 / Source text.
 * @returns 行内代码 / Inline code span.
 */
export function inlineCode(value: string): string {
  return `\`${value.replace(/`/g, "'").replace(/\r?\n/g, ' ').trim()}\``;
}

/**
 * 生成不会被内容破坏的 Markdown 代码块。
 * Build a Markdown code block whose fence cannot be broken by its content.
 *
 * @param value 代码内容 / Code content.
 * @param language 语言标识 / Language identifier.
 * @returns 代码块 Markdown / Markdown code block.
 */
export function safeMarkdownCodeBlock(value: string, language: string): string {
  const text = value.replace(/\r\n?/g, '\n');
  let longestFence = 0;
  for (const match of text.matchAll(/`+/g)) {
    longestFence = Math.max(longestFence, match[0].length);
  }
  const fence = '`'.repeat(Math.max(3, longestFence + 1));
  return `${fence}${language}\n${text}\n${fence}\n\n`;
}

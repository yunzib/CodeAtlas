/**
 * @file 补全匹配与静态候选：关键字、代码片段与有限模糊匹配。
 * Completion matching and static candidates: keywords, snippets, and bounded fuzzy matching.
 *
 * 职责 / Responsibilities:
 * - 给局部变量、成员、模块与关键字提供统一的匹配分数。
 * - 提供 C/C++ 关键字和少量代码片段；片段是否启用由设置决定。
 *
 * 边界 / Boundaries:
 * - 不访问索引或文件系统；不做全局模糊扫描。
 * - 不做类型推导、宏展开或 snippet 编辑。
 */

import { CPP_KEYWORDS } from './syntax';

/** 补全关键字：过滤语法分类专用的少量词 / Completion keywords excluding classifier-only entries. */
const NON_COMPLETION_KEYWORDS = new Set(['assert', 'post', 'pre']);

/** 可补全的 C/C++ 关键字 / C/C++ keywords offered by completion. */
export const COMPLETION_KEYWORDS: readonly string[] = [...CPP_KEYWORDS]
  .filter((keyword) => !NON_COMPLETION_KEYWORDS.has(keyword))
  .sort();

/** 一个代码片段候选 / One snippet candidate. */
export interface CompletionSnippet {
  /** 触发前缀与显示名 / Trigger prefix and label. */
  label: string;
  /** VS Code snippet 语法文本 / Text in VS Code snippet syntax. */
  insertText: string;
  /** 说明 / Description. */
  detail: string;
}

/**
 * 少量代码片段。
 * A small snippet set.
 *
 * 默认关闭；开启 `codeatlas.completion.snippets` 后由扩展层转成
 * `vscode.SnippetString`。
 * Disabled by default; the extension turns these into SnippetString when enabled.
 */
export const COMPLETION_SNIPPETS: readonly CompletionSnippet[] = [
  {
    label: 'for',
    insertText: 'for (${1:init}; ${2:condition}; ${3:increment}) {\n\t$0\n}',
    detail: 'for loop',
  },
  {
    label: 'while',
    insertText: 'while (${1:condition}) {\n\t$0\n}',
    detail: 'while loop',
  },
  {
    label: 'switch',
    insertText: 'switch (${1:value}) {\ncase ${2:value}:\n\t$0\n\tbreak;\ndefault:\n\tbreak;\n}',
    detail: 'switch statement',
  },
  {
    label: 'namespace',
    insertText: 'namespace ${1:name} {\n\t$0\n}',
    detail: 'namespace block',
  },
  {
    label: 'class',
    insertText: 'class ${1:Name} {\npublic:\n\t$0\n};',
    detail: 'class definition',
  },
  {
    label: 'struct',
    insertText: 'struct ${1:Name} {\n\t$0\n};',
    detail: 'struct definition',
  },
];

/**
 * 计算补全匹配分数。
 * Compute a completion match score.
 *
 * 分数从高到低：大小写不敏感前缀、标识符分段前缀、子序列、单字符编辑。
 * 返回 0 表示不匹配；全局符号仍由 FTS 前缀查询预筛，不在这里做全表模糊。
 * Prefix, identifier-segment, subsequence, then one-edit matching.
 *
 * @param name 候选名 / Candidate name.
 * @param prefix 已输入前缀 / Typed prefix.
 * @returns 匹配分数；0 表示不匹配 / Score, or 0 when unmatched.
 */
export function matchCompletionScore(name: string, prefix: string): number {
  if (!prefix) {
    return 1;
  }
  const lowerName = name.toLowerCase();
  const lowerPrefix = prefix.toLowerCase();
  if (lowerName.startsWith(lowerPrefix)) {
    return 1000 - (name.length - prefix.length);
  }
  for (const segment of identifierSegments(name)) {
    if (segment.startsWith(lowerPrefix)) {
      return 800 - (name.length - prefix.length);
    }
  }
  const subsequence = subsequenceScore(lowerName, lowerPrefix);
  if (subsequence > 0) {
    return subsequence;
  }
  if (withinOneEdit(lowerName, lowerPrefix)) {
    return 300 - Math.abs(name.length - prefix.length);
  }
  return 0;
}

/**
 * 拆分标识符为驼峰/下划线片段。
 * Split an identifier into camelCase/snake_case segments.
 *
 * @param name 标识符 / Identifier.
 * @returns 小写片段 / Lowercase segments.
 */
function identifierSegments(name: string): string[] {
  const segments = new Set<string>();
  for (const part of name.split(/[^A-Za-z0-9]+/)) {
    if (!part) {
      continue;
    }
    segments.add(part.toLowerCase());
    for (const match of part.matchAll(/[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])/g)) {
      if (match[0]) {
        segments.add(match[0].toLowerCase());
      }
    }
  }
  return [...segments];
}

/**
 * 子序列匹配分数。
 * Subsequence match score.
 *
 * @param lowerName 小写候选 / Lowercase candidate.
 * @param lowerPrefix 小写前缀 / Lowercase prefix.
 * @returns 分数；不匹配时为 0 / Score, or 0.
 */
function subsequenceScore(lowerName: string, lowerPrefix: string): number {
  let prefixIndex = 0;
  let lastMatch = -1;
  let gaps = 0;
  for (let index = 0; index < lowerName.length && prefixIndex < lowerPrefix.length; index++) {
    if (lowerName[index] !== lowerPrefix[prefixIndex]) {
      continue;
    }
    if (lastMatch >= 0) {
      gaps += index - lastMatch - 1;
    }
    lastMatch = index;
    prefixIndex++;
  }
  if (prefixIndex !== lowerPrefix.length) {
    return 0;
  }
  return 500 - gaps - (lowerName.length - lowerPrefix.length);
}

/**
 * 候选前段是否与前缀相差至多一次编辑。
 * Whether the candidate prefix is within one edit (including a transposition).
 *
 * @param lowerName 小写候选 / Lowercase candidate.
 * @param lowerPrefix 小写前缀 / Lowercase prefix.
 * @returns 接近时为 true / True when close enough.
 */
function withinOneEdit(lowerName: string, lowerPrefix: string): boolean {
  const candidate = lowerName.slice(0, lowerPrefix.length);
  if (candidate.length !== lowerPrefix.length) {
    return false;
  }
  const differences: number[] = [];
  for (let index = 0; index < candidate.length; index++) {
    if (candidate[index] !== lowerPrefix[index]) {
      differences.push(index);
      if (differences.length > 2) {
        return false;
      }
    }
  }
  if (differences.length <= 1) {
    return true;
  }
  return (
    differences.length === 2 &&
    differences[1] === differences[0]! + 1 &&
    candidate[differences[0]!] === lowerPrefix[differences[1]!] &&
    candidate[differences[1]!] === lowerPrefix[differences[0]!]
  );
}

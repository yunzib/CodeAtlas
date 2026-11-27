/**
 * @file 透明宏遮罩器：把方言词表里的宏按等长空格替换，保持全部位置不变。
 * Transparent-macro masker that blanks dialect macros with same-length spaces.
 *
 * 职责 / Responsibilities:
 * - 解析用户追加的透明宏写法，把预设与用户词表编译成整词查找表。
 * - 词法感知地跳过注释、字符串和预处理指令，只替换代码中的宏。
 * 边界 / Boundaries:
 * - 不是宏展开：不读取宏定义、不求值，只把已知词表里的名字抹掉。
 * - 不依赖 vscode；输出与输入等长，行列位置完全不变。
 */

import type { DialectMaskRules } from './types';

/**
 * 预编译的遮罩查找表 / Compiled mask lookup.
 *
 * 配置不变时每张表只编译一次，索引与语法提示在每次解析时直接复用。
 * Compiled once per configuration and reused by indexing and syntax analysis.
 */
export interface MaskLookup {
  /** 没有任何词时为 true，调用方可直接跳过遮罩 / True when there are no tokens. */
  readonly empty: boolean;
  /**
   * 全部词共有的子串；文本不含它时无需扫描。
   * Shared substring of all tokens; texts without it need no scan.
   */
  readonly needle: string;
  /** 只遮宏名的词 / Tokens masked on their own. */
  readonly plain: ReadonlySet<string>;
  /** 宏名连同其后括号一起遮的词 / Tokens masked together with their argument list. */
  readonly call: ReadonlySet<string>;
}

const CHAR_TAB = 0x09;
const CHAR_LF = 0x0a;
const CHAR_CR = 0x0d;
const CHAR_HASH = 0x23;
const CHAR_LPAREN = 0x28;
const CHAR_RPAREN = 0x29;
const CHAR_SLASH = 0x2f;
const CHAR_DQUOTE = 0x22;
const CHAR_SQUOTE = 0x27;
const CHAR_STAR = 0x2a;
const CHAR_BACKSLASH = 0x5c;
const CHAR_R = 0x52;

/** 宏名 / A macro name. */
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 带参数写法：`name()` 或 `name(...)` / Functional spelling. */
const CALL_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*(\.\.\.)?\s*\)$/;

/**
 * 解析用户追加的透明宏写法 / Parse user-supplied transparent macros.
 *
 * 写成 `name` 表示只遮宏名；写成 `name(...)` 或 `name()` 表示连同其后的括号参数。
 * 非法条目被忽略，不影响其余配置。
 * `name` masks the identifier; `name(...)` also masks the argument list.
 *
 * @param entries 用户配置的原始条目 / Raw configured entries.
 * @returns 分类后的规则 / Classified rules.
 */
export function parseTransparentMacros(entries: readonly string[]): DialectMaskRules {
  const plain: string[] = [];
  const call: string[] = [];
  for (const raw of entries) {
    const entry = typeof raw === 'string' ? raw.trim() : '';
    if (!entry) {
      continue;
    }
    const functional = CALL_PATTERN.exec(entry);
    if (functional) {
      call.push(functional[1]!);
      continue;
    }
    if (NAME_PATTERN.test(entry)) {
      plain.push(entry);
    }
  }
  return { plain, call };
}

/**
 * 把若干规则合并并编译成查找表 / Merge rules and compile them into a lookup.
 *
 * 同时出现在两类里的词按带参数处理：多遮一对括号不会破坏语法，少遮会。
 * A token listed in both classes is treated as functional.
 *
 * @param rules 预设与用户规则 / Preset and user rules.
 * @returns 可复用的查找表 / Reusable lookup.
 */
export function compileMaskLookup(...rules: readonly DialectMaskRules[]): MaskLookup {
  const plain = new Set<string>();
  const call = new Set<string>();
  for (const rule of rules) {
    for (const name of rule.plain) {
      plain.add(name);
    }
    for (const name of rule.call) {
      call.add(name);
    }
  }
  for (const name of call) {
    plain.delete(name);
  }
  const tokens = [...plain, ...call];
  const empty = tokens.length === 0;
  return {
    empty,
    // 预设词表全部含 `__`；用户追加的词可能不含，退化成 `_` 或不预筛。
    needle: empty ? '' : commonNeedle(tokens),
    plain,
    call,
  };
}

/**
 * 遮掉文本中的透明宏 / Mask transparent macros in a text.
 *
 * 只替换代码中的宏，注释、字符串与预处理指令（含续行）原样保留；
 * `#define __init …` 这类宏定义仍是可跳转的符号。
 * Comments, strings, and preprocessor directives stay untouched.
 *
 * @param text 源码全文 / Full source text.
 * @param lookup 编译好的查找表 / Compiled lookup.
 * @returns 遮罩后的等长文本；没有命中时返回原字符串 / Masked text of equal length, or the input.
 */
export function maskTransparentMarkers(text: string, lookup: MaskLookup): string {
  if (lookup.empty || (lookup.needle !== '' && !text.includes(lookup.needle))) {
    return text;
  }
  const length = text.length;
  // 起止位置成对存放；最后一次性拼接，避免每命中一处就复制整段文本。
  const ranges: number[] = [];
  let index = 0;
  while (index < length) {
    const code = text.charCodeAt(index);
    if (code === CHAR_SLASH) {
      const next = text.charCodeAt(index + 1);
      if (next === CHAR_SLASH) {
        index = lineEnd(text, index);
        continue;
      }
      if (next === CHAR_STAR) {
        index = afterBlockComment(text, index);
        continue;
      }
      index++;
      continue;
    }
    if (code === CHAR_DQUOTE) {
      index = afterString(text, index);
      continue;
    }
    if (code === CHAR_SQUOTE) {
      index = afterQuoted(text, index);
      continue;
    }
    if (code === CHAR_HASH) {
      if (atLineStart(text, index)) {
        index = afterDirective(text, index);
      } else {
        index++;
      }
      continue;
    }
    if (!isIdentifierStart(code)) {
      index++;
      continue;
    }
    const start = index++;
    while (index < length && isIdentifierPart(text.charCodeAt(index))) {
      index++;
    }
    const word = text.slice(start, index);
    if (lookup.plain.has(word)) {
      ranges.push(start, index);
      continue;
    }
    if (!lookup.call.has(word)) {
      continue;
    }
    let next = index;
    while (next < length && isBlank(text.charCodeAt(next))) {
      next++;
    }
    // 孤立的 `(64)` 会被语法树当成函数声明符，必须和宏名一起遮掉。
    if (next < length && text.charCodeAt(next) === CHAR_LPAREN) {
      index = afterParenthesized(text, next);
    }
    ranges.push(start, index);
  }
  if (ranges.length === 0) {
    return text;
  }

  const parts: string[] = [];
  let copied = 0;
  for (let cursor = 0; cursor < ranges.length; cursor += 2) {
    const start = ranges[cursor]!;
    const end = ranges[cursor + 1]!;
    if (start > copied) {
      parts.push(text.slice(copied, start));
    }
    parts.push(' '.repeat(end - start));
    copied = end;
  }
  parts.push(text.slice(copied));
  return parts.join('');
}

/**
 * 找出全部词共有的预筛子串 / Find a shared pre-filter substring.
 *
 * @param tokens 全部词 / All tokens.
 * @returns 共有子串；没有时为空串 / Shared substring, or an empty string.
 */
function commonNeedle(tokens: readonly string[]): string {
  for (const needle of ['__', '_']) {
    if (tokens.every((token) => token.includes(needle))) {
      return needle;
    }
  }
  return '';
}

/**
 * 判断字符码能否作为标识符首字符 / Whether a code can start an identifier.
 *
 * @param code 字符码 / Character code.
 * @returns 字母或下划线时为 true / True for a letter or underscore.
 */
function isIdentifierStart(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

/**
 * 判断字符码能否出现在标识符中间 / Whether a code can appear inside an identifier.
 *
 * @param code 字符码 / Character code.
 * @returns 字母、数字或下划线时为 true / True for a letter, digit, or underscore.
 */
function isIdentifierPart(code: number): boolean {
  return isIdentifierStart(code) || (code >= 0x30 && code <= 0x39);
}

/**
 * 判断字符码是否为空白 / Whether a code is blank.
 *
 * @param code 字符码 / Character code.
 * @returns 空格、制表符或换行时为 true / True for space, tab, or a line break.
 */
function isBlank(code: number): boolean {
  return code === 0x20 || code === CHAR_TAB || code === CHAR_LF || code === CHAR_CR;
}

/**
 * 判断字符码是否为行内空白 / Whether a code is horizontal whitespace.
 *
 * @param code 字符码 / Character code.
 * @returns 空格或制表符时为 true / True for space or tab.
 */
function isHorizontalSpace(code: number): boolean {
  return code === 0x20 || code === CHAR_TAB;
}

/**
 * 计算当前行的行尾位置 / Find the end of the current line.
 *
 * @param text 全文 / Full text.
 * @param start 行内起点 / Index inside the line.
 * @returns 换行符位置；`\r\n` 时指向 `\r`；没有换行时为文本长度 / Line-break index or text length.
 */
function lineEnd(text: string, start: number): number {
  const lineFeed = text.indexOf('\n', start);
  if (lineFeed < 0) {
    return text.length;
  }
  return text.charCodeAt(lineFeed - 1) === CHAR_CR ? lineFeed - 1 : lineFeed;
}

/**
 * 计算块注释的结束位置 / Find the end of a block comment.
 *
 * @param text 全文 / Full text.
 * @param start 起始定界符位置 / Index of the opening delimiter.
 * @returns 结束定界符之后的位置；未闭合时为文本长度 / Index after the closing delimiter, or text length.
 */
function afterBlockComment(text: string, start: number): number {
  const end = text.indexOf('*/', start + 2);
  return end < 0 ? text.length : end + 2;
}

/**
 * 计算字符串字面量的结束位置 / Find the end of a string literal.
 *
 * @param text 全文 / Full text.
 * @param quote 起始双引号位置 / Index of the opening quote.
 * @returns 结束双引号之后的位置 / Index after the closing quote.
 */
function afterString(text: string, quote: number): number {
  const raw = afterRawString(text, quote);
  return raw >= 0 ? raw : afterQuoted(text, quote);
}

/**
 * 计算引号字面量的结束位置 / Find the end of a quoted literal.
 *
 * 反斜杠转义跳过下一个字符，`'\''` 与 `"\\"` 都不会提前结束。
 * Escapes skip the next character so quotes inside do not end the literal.
 *
 * @param text 全文 / Full text.
 * @param start 起始引号位置 / Index of the opening quote.
 * @returns 结束引号之后的位置；未闭合时为文本长度 / Index after the closing quote, or text length.
 */
function afterQuoted(text: string, start: number): number {
  const quote = text.charCodeAt(start);
  for (let index = start + 1; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === CHAR_BACKSLASH) {
      index++;
      continue;
    }
    if (code === quote) {
      return index + 1;
    }
  }
  return text.length;
}

/**
 * 计算 C++ 原始字符串的结束位置 / Find the end of a C++ raw string.
 *
 * @param text 全文 / Full text.
 * @param quote 起始双引号位置 / Index of the opening quote.
 * @returns 结束位置；不是原始字符串时为 -1 / End index, or -1 when not a raw string.
 */
function afterRawString(text: string, quote: number): number {
  if (text.charCodeAt(quote - 1) !== CHAR_R) {
    return -1;
  }
  let start = quote - 2;
  while (start >= 0 && isIdentifierPart(text.charCodeAt(start))) {
    start--;
  }
  const prefix = text.slice(start + 1, quote - 1);
  if (prefix !== '' && prefix !== 'u8' && prefix !== 'u' && prefix !== 'U' && prefix !== 'L') {
    return -1;
  }
  const open = text.indexOf('(', quote + 1);
  if (open < 0) {
    return -1;
  }
  const delimiter = text.slice(quote + 1, open);
  const close = text.indexOf(`)${delimiter}"`, open + 1);
  return close < 0 ? text.length : close + delimiter.length + 2;
}

/**
 * 判断 `#` 是否位于行首 / Whether a `#` starts its line.
 *
 * @param text 全文 / Full text.
 * @param index `#` 的位置 / Index of the hash.
 * @returns 之前只有空白时为 true / True when only whitespace precedes it on the line.
 */
function atLineStart(text: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && isHorizontalSpace(text.charCodeAt(cursor))) {
    cursor--;
  }
  return cursor < 0 || text.charCodeAt(cursor) === CHAR_LF || text.charCodeAt(cursor) === CHAR_CR;
}

/**
 * 计算预处理指令的结束位置 / Find the end of a preprocessor directive.
 *
 * 以反斜杠结尾的行属于同一条指令，续行内容一并跳过。
 * Backslash-continued lines belong to the same directive and are skipped too.
 *
 * @param text 全文 / Full text.
 * @param hash `#` 的位置 / Index of the hash.
 * @returns 指令最后一行的行尾位置 / Line-break index after the last continued line.
 */
function afterDirective(text: string, hash: number): number {
  let index = hash;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === CHAR_BACKSLASH) {
      // GCC 接受反斜杠与换行之间的空白 / GCC allows blanks between backslash and newline.
      let next = index + 1;
      while (next < text.length && isHorizontalSpace(text.charCodeAt(next))) {
        next++;
      }
      if (text.charCodeAt(next) === CHAR_LF) {
        index = next + 1;
        continue;
      }
      if (text.charCodeAt(next) === CHAR_CR && text.charCodeAt(next + 1) === CHAR_LF) {
        index = next + 2;
        continue;
      }
      index++;
      continue;
    }
    if (code === CHAR_DQUOTE) {
      index = afterQuoted(text, index);
      continue;
    }
    if (code === CHAR_SQUOTE) {
      // 指令里的撇号（如 `#error can't ...`）通常没有配对引号；
      // 只有同一行内闭合时才按字符字面量跳过。
      // Only same-line character literals are skipped inside directives.
      const close = afterQuoted(text, index);
      if (close <= lineEnd(text, index)) {
        index = close;
        continue;
      }
      index++;
      continue;
    }
    if (code === CHAR_SLASH) {
      const next = text.charCodeAt(index + 1);
      if (next === CHAR_SLASH) {
        return lineEnd(text, index);
      }
      if (next === CHAR_STAR) {
        const close = afterBlockComment(text, index);
        const newline = text.indexOf('\n', index + 2);
        // 同一行内闭合：指令继续；跨行闭合说明指令在注释内的第一个换行处
        // 已结束，剩余文本从注释末尾按普通代码继续扫描。
        // An inline comment keeps the directive alive; a multi-line one ends it.
        if (newline < 0 || close <= newline) {
          index = close;
          continue;
        }
        return close;
      }
      index++;
      continue;
    }
    if (code === CHAR_LF || code === CHAR_CR) {
      return index;
    }
    index++;
  }
  return index;
}

/**
 * 计算配对括号的结束位置 / Find the end of a balanced parenthesized group.
 *
 * 括号内的字符串与注释不参与计数；嵌套括号逐层配对。
 * Strings and comments inside are skipped; nested groups are matched.
 *
 * @param text 全文 / Full text.
 * @param open 左括号位置 / Index of the opening parenthesis.
 * @returns 右括号之后的位置；未闭合时为文本长度 / Index after the closing parenthesis, or text length.
 */
function afterParenthesized(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; ) {
    const code = text.charCodeAt(index);
    if (code === CHAR_BACKSLASH) {
      index += 2;
      continue;
    }
    if (code === CHAR_SLASH) {
      const next = text.charCodeAt(index + 1);
      if (next === CHAR_SLASH) {
        index = lineEnd(text, index);
        continue;
      }
      if (next === CHAR_STAR) {
        index = afterBlockComment(text, index);
        continue;
      }
    } else if (code === CHAR_DQUOTE) {
      index = afterString(text, index);
      continue;
    } else if (code === CHAR_SQUOTE) {
      index = afterQuoted(text, index);
      continue;
    } else if (code === CHAR_LPAREN) {
      depth++;
    } else if (code === CHAR_RPAREN) {
      depth--;
      if (depth === 0) {
        return index + 1;
      }
    }
    index++;
  }
  return text.length;
}

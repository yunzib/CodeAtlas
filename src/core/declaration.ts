/**
 * @file 声明文本解析：从源码行窗口提取完整声明、参数与文档注释。
 * Declaration text parser for complete signatures, parameters, and doc comments.
 *
 * 职责 / Responsibilities:
 * - 在符号名所在行前后有界窗口内找到声明起点与结束位置。
 * - 提取函数参数、参数名/类型与默认值，解析 Doxygen `@param`。
 * - 提取紧贴声明上方的 `//` / `/** *\/` 文档注释。
 *
 * 边界 / Boundaries:
 * - 纯文本级：不解析类型、不做重载决议，也不展开宏。
 * - 不做 I/O；文件读取由扩展层负责。
 * - 只处理单个声明，参数/文档长度有上限。
 */

import type { SymbolKind } from './types';

/** 声明起点最多向上查找的行数 / Maximum lines searched upward for a declaration start. */
const MAX_LOOKBACK_LINES = 20;

/** 声明最多向下扫描的行数 / Maximum lines scanned downward for one declaration. */
const MAX_DECLARATION_LINES = 80;

/** 声明文本最大字符数 / Maximum declaration text length. */
const MAX_DECLARATION_CHARS = 2000;

/** 文档注释最大字符数 / Maximum doc-comment length. */
const MAX_DOC_CHARS = 1000;

/** 参数最大数量 / Maximum parameters per declaration. */
const MAX_PARAMETERS = 64;

/** 类型关键字集合，用于区分“只有类型、没有参数名”的形参 / Type-only parameter words. */
const TYPE_WORDS = new Set([
  'auto',
  'bool',
  'char',
  'char8_t',
  'char16_t',
  'char32_t',
  'const',
  'constexpr',
  'double',
  'float',
  'int',
  'long',
  'mutable',
  'restrict',
  'short',
  'signed',
  'static',
  'unsigned',
  'void',
  'volatile',
  'wchar_t',
]);

/** 一个函数形参 / One function parameter. */
export interface DeclarationParameter {
  /** 参数原文，包含默认值 / Parameter text, including its default value. */
  label: string;
  /** 参数名；无名字时为空串 / Parameter name, empty when unnamed. */
  name: string;
  /** 去掉参数名后的类型文本 / Type text with the parameter name removed. */
  type: string;
}

/** 一次声明解析结果 / Result of parsing one declaration. */
export interface DeclarationSnippet {
  /** 完整声明文本（不含函数体）/ Complete declaration text, excluding the body. */
  text: string;
  /** 形参列表 / Parameter list. */
  parameters: DeclarationParameter[];
  /** 是否找到了参数列表（空参数列表也为 true）/ Whether a parameter list was found. */
  hasParameterList: boolean;
  /** 紧贴声明的文档注释 / Doc comment directly above the declaration. */
  docComment: string;
  /** 参数名 → 说明 / Parameter name to description. */
  parameterDocs: Record<string, string>;
}

/** 声明解析输入 / Input for declaration parsing. */
export interface DeclarationSource {
  /** 符号名所在行附近的源码行 / Source lines around the symbol-name line. */
  lines: readonly string[];
  /** 符号名所在行在 lines 中的下标 / Index of the symbol-name line in lines. */
  anchorIndex: number;
  /** 符号名 / Symbol name. */
  name: string;
  /** 符号种类 / Symbol kind. */
  kind: SymbolKind;
}

/**
 * 从源码行窗口提取声明信息。
 * Extract declaration information from a source-line window.
 *
 * @param source 行窗口、符号名与种类 / Line window, symbol name, and kind.
 * @returns 声明信息；输入无效或找不到声明时 undefined / Declaration info, or undefined.
 */
export function buildDeclarationSnippet(
  source: DeclarationSource,
): DeclarationSnippet | undefined {
  const { lines, anchorIndex, name, kind } = source;
  if (anchorIndex < 0 || anchorIndex >= lines.length || !name) {
    return undefined;
  }

  const startIndex =
    kind === 'macro' || kind === 'enumerator'
      ? anchorIndex
      : findDeclarationStart(lines, anchorIndex);
  const text =
    kind === 'macro'
      ? collectMacroText(lines, anchorIndex)
      : collectDeclarationText(lines, startIndex, kind);
  if (!text) {
    return undefined;
  }

  const parsed =
    kind === 'function' || kind === 'method' || kind === 'macro'
      ? parseParameterList(text, name)
      : { parameters: [], hasParameterList: false };
  const docComment = extractDocComment(lines, startIndex);
  return {
    text,
    parameters: parsed.parameters,
    hasParameterList: parsed.hasParameterList,
    docComment,
    parameterDocs: parseParameterDocs(docComment),
  };
}

/**
 * 向上查找声明起点。
 * Find the start line of a declaration.
 *
 * 模板前缀、属性或换行返回类型会位于符号名所在行之前；遇到空行、注释、
 * 预处理指令或上一条语句结束时停止。
 * Stops at blank lines, comments, preprocessor lines, or a complete previous statement.
 *
 * @param lines 源码行 / Source lines.
 * @param anchorIndex 符号名行下标 / Symbol-name line index.
 * @returns 声明起始行下标 / Declaration start index.
 */
function findDeclarationStart(lines: readonly string[], anchorIndex: number): number {
  let start = anchorIndex;
  for (let index = anchorIndex - 1; index >= 0 && anchorIndex - index <= MAX_LOOKBACK_LINES; index--) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) {
      break;
    }
    if (
      trimmed.startsWith('//') ||
      trimmed.startsWith('/*') ||
      trimmed.startsWith('*') ||
      trimmed.endsWith('*/')
    ) {
      break;
    }
    if (trimmed.startsWith('#') || trimmed.startsWith('}')) {
      break;
    }
    if (/[;{}]\s*$/.test(trimmed)) {
      break;
    }
    if (/^(?:public|private|protected)\s*:/.test(trimmed)) {
      break;
    }
    start = index;
  }
  return start;
}

/**
 * 收集宏声明文本，包含反斜杠续行。
 * Collect macro declaration text, including backslash continuations.
 *
 * @param lines 源码行 / Source lines.
 * @param startIndex 宏起始行 / Macro start line.
 * @returns 宏声明文本 / Macro declaration text.
 */
function collectMacroText(lines: readonly string[], startIndex: number): string {
  const parts: string[] = [];
  for (
    let index = startIndex;
    index < lines.length && parts.length < MAX_DECLARATION_LINES;
    index++
  ) {
    const line = lines[index]!;
    parts.push(line);
    if (!/\\\s*$/.test(line)) {
      break;
    }
  }
  return trimDeclaration(parts.join('\n'));
}

/**
 * 收集普通声明文本，遇到函数体或语句结束。
 * Collect a normal declaration, stopping at a body or statement end.
 *
 * @param lines 源码行 / Source lines.
 * @param startIndex 声明起始行 / Declaration start line.
 * @param kind 符号种类 / Symbol kind.
 * @returns 声明文本；没有有效内容时 undefined / Declaration text, or undefined.
 */
function collectDeclarationText(
  lines: readonly string[],
  startIndex: number,
  kind: SymbolKind,
): string | undefined {
  const endIndex = Math.min(lines.length, startIndex + MAX_DECLARATION_LINES);
  let text = '';
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let quote: '"' | "'" | undefined;
  let blockComment = false;
  let lineComment = false;

  for (let lineIndex = startIndex; lineIndex < endIndex; lineIndex++) {
    const line = lines[lineIndex]!;
    if (lineIndex > startIndex) {
      text += '\n';
    }
    for (let index = 0; index < line.length; index++) {
      const char = line[index]!;
      const next = line[index + 1];
      if (lineComment) {
        break;
      }
      if (blockComment) {
        text += char;
        if (char === '*' && next === '/') {
          text += '/';
          index++;
          blockComment = false;
        }
        continue;
      }
      if (quote) {
        text += char;
        if (char === '\\' && next !== undefined) {
          text += next;
          index++;
          continue;
        }
        if (char === quote) {
          quote = undefined;
        }
        continue;
      }
      if (char === '/' && next === '/') {
        text += '//';
        index++;
        lineComment = true;
        continue;
      }
      if (char === '/' && next === '*') {
        text += '/*';
        index++;
        blockComment = true;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        text += char;
        continue;
      }

      if (char === '(') {
        parens++;
      } else if (char === ')') {
        parens = Math.max(0, parens - 1);
      } else if (char === '[') {
        brackets++;
      } else if (char === ']') {
        brackets = Math.max(0, brackets - 1);
      } else if (char === '{') {
        if (parens === 0 && brackets === 0 && braces === 0 && shouldStopAtBrace(text, kind)) {
          return trimDeclaration(text);
        }
        braces++;
      } else if (char === '}') {
        braces = Math.max(0, braces - 1);
      } else if (char === ';' && parens === 0 && brackets === 0 && braces === 0) {
        text += char;
        return trimDeclaration(text);
      }
      text += char;
    }
    lineComment = false;
    if (text.length > MAX_DECLARATION_CHARS * 2) {
      return trimDeclaration(text);
    }
  }
  return trimDeclaration(text);
}

/**
 * 顶层左大括号是否表示声明体结束。
 * Whether a top-level opening brace starts a declaration body.
 *
 * @param prefix 大括号之前的文本 / Text before the brace.
 * @param kind 符号种类 / Symbol kind.
 * @returns 应在此结束声明时为 true / True when the declaration should end here.
 */
function shouldStopAtBrace(prefix: string, kind: SymbolKind): boolean {
  switch (kind) {
    case 'class':
    case 'struct':
    case 'union':
    case 'enum':
    case 'namespace':
    case 'type_alias':
    case 'concept':
      return true;
    case 'function':
    case 'method':
      return prefix.includes(')');
    default:
      // 变量/字段：`int x{1}` 可在 `{` 前结束；`auto x = []{...}` 必须扫到 `;`。
      return !prefix.includes('=');
  }
}

/**
 * 去掉声明尾部空白并限制长度。
 * Trim a declaration and apply the length cap.
 *
 * @param text 原始文本 / Raw text.
 * @returns 规范化文本 / Normalized text.
 */
function trimDeclaration(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim()
    .slice(0, MAX_DECLARATION_CHARS);
}

/**
 * 提取紧贴声明上方的文档注释。
 * Extract the doc comment directly above a declaration.
 *
 * @param lines 源码行 / Source lines.
 * @param declarationStart 声明起始行 / Declaration start line.
 * @returns 规范化注释文本；没有时为空串 / Normalized comment text, or an empty string.
 */
function extractDocComment(lines: readonly string[], declarationStart: number): string {
  const parts: string[] = [];
  let index = declarationStart - 1;
  while (index >= 0 && declarationStart - index <= MAX_LOOKBACK_LINES) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) {
      break;
    }
    if (trimmed.startsWith('//')) {
      parts.unshift(trimmed);
      index--;
      continue;
    }
    if (trimmed.endsWith('*/')) {
      let begin = index;
      while (begin >= 0 && !lines[begin]!.includes('/*')) {
        begin--;
      }
      if (begin < 0) {
        break;
      }
      parts.unshift(...lines.slice(begin, index + 1));
      index = begin - 1;
      continue;
    }
    break;
  }
  if (parts.length === 0) {
    return '';
  }
  const normalized = parts
    .join('\n')
    .replace(/^\s*\/\*+/, '')
    .replace(/\*\/\s*$/, '')
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*\/\/[/!]?\s?/, '')
        .replace(/^\s*\*\s?/, '')
        .trimEnd(),
    )
    .join('\n')
    .trim();
  return normalized.slice(0, MAX_DOC_CHARS);
}

/**
 * 解析函数参数列表。
 * Parse a function parameter list.
 *
 * @param text 声明文本 / Declaration text.
 * @param name 符号名 / Symbol name.
 * @returns 参数与是否找到参数列表 / Parameters and whether a list was found.
 */
export function parseParameterList(
  text: string,
  name: string,
): { parameters: DeclarationParameter[]; hasParameterList: boolean } {
  const bounds = findParameterBounds(text, name);
  if (!bounds) {
    return { parameters: [], hasParameterList: false };
  }
  const parameters: DeclarationParameter[] = [];
  for (const raw of splitParameters(text.slice(bounds.open + 1, bounds.close))) {
    if (parameters.length >= MAX_PARAMETERS) {
      break;
    }
    const label = collapseWhitespace(raw);
    if (!label || label === 'void') {
      continue;
    }
    const withoutDefault = textBeforeDefault(raw).trim();
    let parameterName = '';
    let type = withoutDefault;
    const pointer = withoutDefault.match(/\(\s*[&*]\s*([A-Za-z_]\w*)\s*\)/);
    if (pointer) {
      parameterName = pointer[1]!;
      type = withoutDefault.replace(parameterName, '').trim();
    } else {
      const match = withoutDefault.match(/([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*$/);
      if (match) {
        const prefix = withoutDefault.slice(0, match.index).trim();
        const singleTypeLike =
          /^[A-Za-z_]\w*$/.test(withoutDefault) &&
          (/^[A-Z]/.test(withoutDefault) || TYPE_WORDS.has(withoutDefault));
        if (!singleTypeLike && !prefix.endsWith('::') && !isTypeOnly(withoutDefault)) {
          parameterName = match[1]!;
          type = prefix;
        }
      }
    }
    parameters.push({
      label,
      name: parameterName,
      type: type || label,
    });
  }
  return { parameters, hasParameterList: true };
}

/**
 * 找到参数列表的左右括号位置。
 * Find the opening and closing parentheses of the parameter list.
 *
 * @param text 声明文本 / Declaration text.
 * @param name 符号名 / Symbol name.
 * @returns 位置；找不到时 undefined / Bounds, or undefined.
 */
function findParameterBounds(
  text: string,
  name: string,
): { open: number; close: number } | undefined {
  if (name === 'operator()') {
    return undefined;
  }
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const nameIndex = text.indexOf(name, searchFrom);
    if (nameIndex < 0) {
      return undefined;
    }
    const before = nameIndex > 0 ? text[nameIndex - 1]! : '';
    const after = text[nameIndex + name.length] ?? '';
    if (/[A-Za-z0-9_]/.test(before) || /[A-Za-z0-9_]/.test(after)) {
      searchFrom = nameIndex + 1;
      continue;
    }
    let index = nameIndex + name.length;
    while (index < text.length) {
      const char = text[index]!;
      if (char === '(') {
        break;
      }
      if (char === ';' || char === '{' || char === '}') {
        return undefined;
      }
      if (char === '<') {
        const end = skipAngle(text, index);
        if (end < 0) {
          return undefined;
        }
        index = end + 1;
        continue;
      }
      index++;
    }
    if (text[index] === '(') {
      const close = findMatchingParen(text, index);
      if (close >= 0) {
        return { open: index, close };
      }
    }
    searchFrom = nameIndex + 1;
  }
  return undefined;
}

/**
 * 跳过模板参数 `<...>`。
 * Skip a template argument list.
 *
 * @param text 文本 / Text.
 * @param open 左尖括号位置 / Opening angle bracket.
 * @returns 右尖括号位置；不平衡时 -1 / Closing bracket, or -1.
 */
function skipAngle(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    const char = text[index]!;
    if (char === '<') {
      depth++;
    } else if (char === '>') {
      depth--;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

/**
 * 找到与左括号匹配的右括号。
 * Find the closing parenthesis matching an opening one.
 *
 * @param text 文本 / Text.
 * @param open 左括号位置 / Opening parenthesis.
 * @returns 右括号位置；不平衡时 -1 / Closing parenthesis, or -1.
 */
function findMatchingParen(text: string, open: number): number {
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let angles = 0;
  let quote: '"' | "'" | undefined;
  let blockComment = false;
  let lineComment = false;
  for (let index = open; index < text.length; index++) {
    const char = text[index]!;
    const next = text[index + 1];
    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
      }
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        index++;
        blockComment = false;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') {
        index++;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      index++;
      lineComment = true;
      continue;
    }
    if (char === '/' && next === '*') {
      index++;
      blockComment = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') {
      parens++;
    } else if (char === ')') {
      parens--;
      if (parens === 0) {
        return index;
      }
    } else if (char === '[') {
      brackets++;
    } else if (char === ']') {
      brackets = Math.max(0, brackets - 1);
    } else if (char === '{') {
      braces++;
    } else if (char === '}') {
      braces = Math.max(0, braces - 1);
    } else if (char === '<' && isAngleStart(text, index)) {
      angles++;
    } else if (char === '>' && angles > 0 && text[index - 1] !== '-') {
      angles--;
    }
  }
  return -1;
}

/**
 * 按顶层逗号切分参数。
 * Split parameters on top-level commas.
 *
 * @param text 参数列表内部文本 / Text inside the parameter list.
 * @returns 参数片段 / Parameter fragments.
 */
function splitParameters(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let angles = 0;
  let quote: '"' | "'" | undefined;
  let blockComment = false;
  let lineComment = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const next = text[index + 1];
    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
      }
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        index++;
        blockComment = false;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') {
        index++;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      index++;
      lineComment = true;
      continue;
    }
    if (char === '/' && next === '*') {
      index++;
      blockComment = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') {
      parens++;
    } else if (char === ')') {
      parens = Math.max(0, parens - 1);
    } else if (char === '[') {
      brackets++;
    } else if (char === ']') {
      brackets = Math.max(0, brackets - 1);
    } else if (char === '{') {
      braces++;
    } else if (char === '}') {
      braces = Math.max(0, braces - 1);
    } else if (char === '<' && isAngleStart(text, index)) {
      angles++;
    } else if (char === '>' && angles > 0 && text[index - 1] !== '-') {
      angles--;
    } else if (char === ',' && parens === 0 && brackets === 0 && braces === 0 && angles === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * 判断 `<` 是否可能是模板参数开始。
 * Whether `<` is likely a template-argument opener.
 *
 * @param text 文本 / Text.
 * @param index 尖括号位置 / Angle-bracket index.
 * @returns 模板参数开始时为 true / True when it starts template arguments.
 */
function isAngleStart(text: string, index: number): boolean {
  let previous = index - 1;
  while (previous >= 0 && /\s/.test(text[previous]!)) {
    previous--;
  }
  return previous < 0 || /[\w>\]:]/.test(text[previous]!);
}

/**
 * 取默认值之前的参数文本。
 * Take the parameter text before its default value.
 *
 * @param text 参数文本 / Parameter text.
 * @returns 不含默认值的文本 / Text without the default value.
 */
function textBeforeDefault(text: string): string {
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let angles = 0;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      if (char === '\\') {
        index++;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') {
      parens++;
    } else if (char === ')') {
      parens = Math.max(0, parens - 1);
    } else if (char === '[') {
      brackets++;
    } else if (char === ']') {
      brackets = Math.max(0, brackets - 1);
    } else if (char === '{') {
      braces++;
    } else if (char === '}') {
      braces = Math.max(0, braces - 1);
    } else if (char === '<' && isAngleStart(text, index)) {
      angles++;
    } else if (char === '>' && angles > 0 && text[index - 1] !== '-') {
      angles--;
    } else if (char === '=' && parens === 0 && brackets === 0 && braces === 0 && angles === 0) {
      const previous = text[index - 1];
      const next = text[index + 1];
      if (previous !== '=' && next !== '=' && previous !== '!' && previous !== '<' && previous !== '>') {
        return text.slice(0, index);
      }
    }
  }
  return text;
}

/**
 * 判断参数是否只有类型、没有名字。
 * Whether a parameter consists only of type words.
 *
 * @param text 参数文本 / Parameter text.
 * @returns 只有类型时为 true / True when the parameter is unnamed.
 */
function isTypeOnly(text: string): boolean {
  const words = text.match(/[A-Za-z_]\w*/g) ?? [];
  return words.length > 0 && words.every((word) => TYPE_WORDS.has(word));
}

/**
 * 解析 Doxygen `@param` / `\param` 说明。
 * Parse Doxygen `@param` / `\param` descriptions.
 *
 * @param docComment 文档注释 / Doc comment.
 * @returns 参数名 → 说明 / Parameter name to description.
 */
export function parseParameterDocs(docComment: string): Record<string, string> {
  const docs: Record<string, string> = {};
  let current: string | undefined;
  let description = '';
  const normalized = docComment
    .replace(/^\s*\/\*+/, '')
    .replace(/\*\/\s*$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*?\s?/, '').trimEnd())
    .join('\n');
  const flush = (): void => {
    if (current && description.trim()) {
      docs[current] = description.trim();
    }
    current = undefined;
    description = '';
  };
  for (const line of normalized.split('\n')) {
    const match = line.match(
      /^\s*(?:@|\\)param\s*(?:\[[^\]]+\]\s*)?([A-Za-z_]\w*)\s*[-:]?\s*(.*)$/,
    );
    if (match) {
      flush();
      current = match[1]!;
      description = match[2] ?? '';
      continue;
    }
    if (/^\s*(?:@|\\)\w+/.test(line)) {
      flush();
      continue;
    }
    if (current && line.trim()) {
      description += ` ${line.trim()}`;
    }
  }
  flush();
  return docs;
}

/**
 * 合并空白。
 * Collapse whitespace.
 *
 * @param text 文本 / Text.
 * @returns 单空格分隔文本 / Single-space separated text.
 */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

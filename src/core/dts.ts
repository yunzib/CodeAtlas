/**
 * @file Device Tree 解析：dts/dtsi 的节点、标签、引用与高亮标记。
 * Device-tree parsing for nodes, labels, references, and highlight tokens in dts/dtsi.
 *
 * 职责 / Responsibilities:
 * - 提取节点名、标签（`label:`）、`&label` 引用与 `#include` 指令。
 * - 提供语义标记与折叠范围，供语法高亮与大纲使用。
 * 边界 / Boundaries:
 * - 行级扫描，不构建完整语法树；不解析 C 预处理器表达式。
 * - 不依赖 vscode；不读取文件系统。
 */

import type { ExtractionResult } from './extractor';
import type { SemanticTokenInfo, SemanticTokenType } from './syntax';
import type { ExtractedInclude, ExtractedSymbol } from './types';

/** Device Tree 源文件扩展名 / Device-tree source extensions. */
const DTS_PATTERN = /\.(dts|dtsi)(?:[?#].*)?$/i;

/** 一轮解析的结果 / Result of one parse. */
export interface DtsAnalysis {
  /** 节点与标签符号 / Node and label symbols. */
  symbols: ExtractedSymbol[];
  /** `#include` 指令 / Include directives. */
  includes: ExtractedInclude[];
  /** 语义标记 / Semantic tokens. */
  tokens: SemanticTokenInfo[];
  /** 折叠范围 / Folding ranges. */
  folds: { startLine: number; endLine: number }[];
  /** 花括号是否平衡；不平衡记为 1 / 1 when braces are unbalanced. */
  parseErrors: number;
}

/** 节点声明匹配：可选标签 + 节点名 + `{` / Node declaration with an optional label. */
const NODE_PATTERN =
  /^(\s*)(?:([A-Za-z_][A-Za-z0-9_]*)[ \t]*:[ \t]*)?(&?[A-Za-z0-9,._+\-/]+(?:@[0-9a-fA-F]+)?)\s*\{\s*$/;

/** 属性名匹配 / Property name. */
const PROPERTY_PATTERN = /^(\s*)([A-Za-z0-9,._+#?-]+)\s*=/;

/** 指令匹配 / Directive keyword. */
const DIRECTIVE_PATTERN = /^(\s*)(\/[A-Za-z-]+\/|#[ \t]*[a-z]+)/;

/** `&label` 引用匹配 / `&label` reference. */
const REFERENCE_PATTERN = /&([A-Za-z_][A-Za-z0-9_]*)/g;

/** 数字匹配 / Number literal. */
const NUMBER_PATTERN = /\b(0x[0-9a-fA-F]+|\d+)\b/g;

/** 符号签名最大长度 / Maximum signature length. */
const SIGNATURE_MAX_LENGTH = 160;

/**
 * 判断文件是否属于 Device Tree 源文件。
 * Whether a file is a device-tree source.
 *
 * @param filePath 文件路径或 URI / File path or URI.
 * @returns 扩展名为 .dts/.dtsi 时为 true / True for .dts/.dtsi.
 */
export function isDtsFile(filePath: string): boolean {
  return DTS_PATTERN.test(filePath);
}

/**
 * 解析一个 Device Tree 源文件。
 * Parse one device-tree source file.
 *
 * @param text 文件全文 / Full source text.
 * @param uri 规范 URI / Canonical URI.
 * @returns 符号、指令、标记、折叠与错误标记 / Symbols, directives, tokens, folds, error flag.
 */
export function analyzeDts(text: string, uri: string): DtsAnalysis {
  const lines = text.split('\n');
  const masked = maskCommentsAndStrings(text);
  const tokens: SemanticTokenInfo[] = [];
  const symbols: ExtractedSymbol[] = [];
  const includes: ExtractedInclude[] = [];
  const folds: { startLine: number; endLine: number }[] = [];

  // 注释与字符串直接从原始文本取位置，遮罩文本只用于结构扫描。
  collectMaskedTokens(text, tokens);

  const scopeStack: { name: string; startLine: number }[] = [];

  for (let line = 0; line < lines.length; line++) {
    const original = lines[line] ?? '';
    const maskedLine = masked[line] ?? '';

    const include = /^\s*#\s*include\s+([<"])([^>"]+)[>"]/.exec(original);
    if (include?.[2]) {
      const nameStart = original.indexOf(include[2]);
      includes.push({
        name: include[2],
        quoted: include[1] === '"',
        line,
        character: nameStart,
        endLine: line,
        endCharacter: nameStart + include[2].length,
      });
    }

    const directive = DIRECTIVE_PATTERN.exec(maskedLine);
    if (directive?.[2]) {
      pushToken(tokens, line, directive[1]!.length, directive[2].length, 'keyword');
    }

    const node = NODE_PATTERN.exec(maskedLine);
    const scope = currentScope(scopeStack);
    if (node?.[3]) {
      const name = node[3];
      const nameCharacter = maskedLine.indexOf(name, node[1]!.length);
      if (node[2]) {
        symbols.push(
          makeDtsSymbol({
            uri,
            name: node[2],
            kind: 'dts_label',
            line,
            character: node[1]!.length,
            scope,
            signature: original.trim(),
          }),
        );
        pushToken(tokens, line, node[1]!.length, node[2].length, 'namespace');
      }
      if (!name.startsWith('&')) {
        symbols.push(
          makeDtsSymbol({
            uri,
            name,
            kind: 'dts_node',
            line,
            character: nameCharacter,
            scope,
            signature: original.trim(),
          }),
        );
        pushToken(tokens, line, nameCharacter, name.length, 'type');
      }
    } else {
      const property = PROPERTY_PATTERN.exec(maskedLine);
      if (property?.[2]) {
        pushToken(tokens, line, property[1]!.length, property[2].length, 'property');
      }
    }

    // 括号按字符顺序处理：节点名的开括号归属该节点，其余视为匿名块。
    let pendingName = node?.[3] ?? '';
    for (const character of maskedLine) {
      if (character === '{') {
        scopeStack.push({ name: pendingName, startLine: line });
        pendingName = '';
      } else if (character === '}') {
        const closed = scopeStack.pop();
        if (closed) {
          folds.push({ startLine: closed.startLine, endLine: line });
        }
      }
    }

    for (const reference of maskedLine.matchAll(REFERENCE_PATTERN)) {
      if (reference.index === undefined) {
        continue;
      }
      pushToken(tokens, line, reference.index, reference[0].length, 'function');
    }
    for (const number of maskedLine.matchAll(NUMBER_PATTERN)) {
      if (number.index === undefined) {
        continue;
      }
      pushToken(tokens, line, number.index, number[0].length, 'number');
    }
  }

  return {
    symbols,
    includes,
    tokens: normalizeTokens(tokens),
    folds,
    parseErrors: scopeStack.length === 0 ? 0 : 1,
  };
}

/**
 * 提取符号与指令，供索引写入。
 * Extract symbols and directives for indexing.
 *
 * @param text 文件全文 / Full source text.
 * @param uri 规范 URI / Canonical URI.
 * @returns 索引用的提取结果 / Extraction result for the index.
 */
export function extractDtsSymbols(text: string, uri: string): ExtractionResult {
  const analysis = analyzeDts(text, uri);
  return {
    symbols: analysis.symbols,
    moduleName: '',
    imports: [],
    includes: analysis.includes,
    parseErrors: analysis.parseErrors,
  };
}

/**
 * 只收集语义标记与折叠，供语法提示使用。
 * Collect only tokens and folds for syntax features.
 *
 * @param text 文件全文 / Full source text.
 * @param uri 规范 URI / Canonical URI.
 * @returns 标记、折叠与 `#include` 指令 / Tokens, folds, and includes.
 */
export function dtsSyntax(text: string, uri: string): {
  tokens: SemanticTokenInfo[];
  folds: { startLine: number; endLine: number }[];
  includes: ExtractedInclude[];
} {
  const analysis = analyzeDts(text, uri);
  return { tokens: analysis.tokens, folds: analysis.folds, includes: analysis.includes };
}

/**
 * 遮罩注释与字符串，保留长度与换行。
 * Mask comments and strings while preserving length and line breaks.
 *
 * @param text 源码全文 / Source text.
 * @returns 等长的遮罩文本 / Masked text of equal length.
 */
function maskCommentsAndStrings(text: string): string[] {
  const characters = text.split('');
  let index = 0;
  while (index < characters.length) {
    const current = characters[index]!;
    const next = characters[index + 1];
    if (current === '/' && next === '/') {
      while (index < characters.length && characters[index] !== '\n') {
        characters[index] = ' ';
        index++;
      }
      continue;
    }
    if (current === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      const stop = end < 0 ? characters.length : end + 2;
      for (let cursor = index; cursor < stop; cursor++) {
        if (characters[cursor] !== '\n') {
          characters[cursor] = ' ';
        }
      }
      index = stop;
      continue;
    }
    if (current === '"') {
      let cursor = index + 1;
      characters[index] = ' ';
      while (cursor < characters.length) {
        const character = characters[cursor]!;
        if (character === '\\') {
          characters[cursor] = ' ';
          if (cursor + 1 < characters.length) {
            characters[cursor + 1] = ' ';
          }
          cursor += 2;
          continue;
        }
        characters[cursor] = character === '\n' ? '\n' : ' ';
        if (character === '"') {
          cursor++;
          break;
        }
        cursor++;
      }
      index = cursor;
      continue;
    }
    index++;
  }
  return characters.join('').split('\n');
}

/**
 * 记录注释与字符串标记。
 * Record comment and string tokens.
 *
 * 单次扫描维护行列号；块注释按行拆分，避免跨行标记违反 VS Code 的约定。
 * One pass keeps line/column; block comments are split per line.
 *
 * @param text 源码全文 / Source text.
 * @param tokens 输出数组 / Output array.
 */
function collectMaskedTokens(text: string, tokens: SemanticTokenInfo[]): void {
  let line = 0;
  let character = 0;
  let index = 0;
  while (index < text.length) {
    const current = text[index]!;
    const next = text[index + 1];
    if (current === '/' && next === '/') {
      const startLine = line;
      const startCharacter = character;
      let length = 0;
      while (index < text.length && text.charCodeAt(index) !== 10) {
        index++;
        character++;
        length++;
      }
      pushToken(tokens, startLine, startCharacter, length, 'comment');
      continue;
    }
    if (current === '/' && next === '*') {
      let segmentLine = line;
      let segmentCharacter = character;
      let segmentLength = 0;
      index += 2;
      character += 2;
      segmentLength += 2;
      while (index < text.length) {
        if (text[index] === '*' && text[index + 1] === '/') {
          index += 2;
          character += 2;
          segmentLength += 2;
          break;
        }
        if (text.charCodeAt(index) === 10) {
          pushToken(tokens, segmentLine, segmentCharacter, segmentLength, 'comment');
          index++;
          line++;
          character = 0;
          segmentLine = line;
          segmentCharacter = 0;
          segmentLength = 0;
          continue;
        }
        index++;
        character++;
        segmentLength++;
      }
      pushToken(tokens, segmentLine, segmentCharacter, segmentLength, 'comment');
      continue;
    }
    if (current === '"') {
      const startLine = line;
      const startCharacter = character;
      let length = 0;
      index++;
      character++;
      length++;
      while (index < text.length) {
        if (text[index] === '\\') {
          index += 2;
          character += 2;
          length += 2;
          continue;
        }
        // 字符串在行尾或闭合引号处结束；未闭合时只标到行尾。
        if (text[index] === '"' || text.charCodeAt(index) === 10) {
          if (text[index] === '"') {
            index++;
            character++;
            length++;
          }
          break;
        }
        index++;
        character++;
        length++;
      }
      pushToken(tokens, startLine, startCharacter, length, 'string');
      continue;
    }
    if (text.charCodeAt(index) === 10) {
      line++;
      character = 0;
    } else {
      character++;
    }
    index++;
  }
}

/**
 * 当前节点路径。
 * Current node path.
 *
 * 根节点用 `/` 表示；子节点路径形如 `/soc/i2c@1000`，不出现 `//`。
 * The root is `/`; child paths never contain a double slash.
 *
 * @param stack 当前打开的节点栈 / Open node stack.
 * @returns 节点路径 / Node path.
 */
function currentScope(stack: { name: string }[]): string {
  let path = '';
  for (const entry of stack) {
    if (!entry.name) {
      continue;
    }
    if (entry.name === '/') {
      path = '/';
      continue;
    }
    path = path === '' || path === '/' ? `${path}${entry.name}` : `${path}/${entry.name}`;
  }
  return path;
}

/** 构造一个 Device Tree 符号 / Build a device-tree symbol. */
function makeDtsSymbol(options: {
  uri: string;
  name: string;
  kind: 'dts_node' | 'dts_label';
  line: number;
  character: number;
  scope: string;
  signature: string;
}): ExtractedSymbol {
  const { uri, name, kind, line, character, scope, signature } = options;
  // 根节点的子节点路径是 `/name`，不能拼成 `//name`。
  const qualifiedName = scope ? (scope === '/' ? `/${name}` : `${scope}/${name}`) : name;
  return {
    uri,
    name,
    qualifiedName,
    kind,
    role: 'definition',
    line,
    character,
    endLine: line,
    endCharacter: character + name.length,
    rangeEndLine: line,
    rangeEndCharacter: character + name.length,
    fileLocal: false,
    scope,
    moduleName: '',
    conditional: false,
    conditionalExpr: '',
    conditionScore: 0,
    isExport: false,
    signature: signature.slice(0, SIGNATURE_MAX_LENGTH),
  };
}

/** 追加一个语义标记 / Append one semantic token. */
function pushToken(
  tokens: SemanticTokenInfo[],
  line: number,
  character: number,
  length: number,
  tokenType: SemanticTokenType,
): void {
  if (length > 0) {
    tokens.push({ line, character, length, tokenType });
  }
}

/**
 * 排序并去除重叠标记。
 * Sort tokens and drop overlaps.
 *
 * @param tokens 原始标记 / Raw tokens.
 * @returns 可提交给 VS Code 的标记 / Tokens ready for VS Code.
 */
function normalizeTokens(tokens: SemanticTokenInfo[]): SemanticTokenInfo[] {
  tokens.sort(
    (left, right) =>
      left.line - right.line || left.character - right.character || right.length - left.length,
  );
  const result: SemanticTokenInfo[] = [];
  let lastLine = -1;
  let lastEnd = -1;
  for (const token of tokens) {
    if (token.line === lastLine && token.character < lastEnd) {
      continue;
    }
    result.push(token);
    lastLine = token.line;
    lastEnd = token.character + token.length;
  }
  return result;
}

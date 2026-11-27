/**
 * @file 语法分析：为诊断、折叠与语义高亮生成只读快照。
 * Syntax analysis producing read-only snapshots for diagnostics, folding, and semantic tokens.
 *
 * 职责 / Responsibilities:
 * - 用一个独立的 Tree-sitter 解析器分析当前打开的文档。
 * - 按文档 URI + 版本缓存快照，避免三个 Provider 重复解析同一版本。
 * - 输出与 vscode 解耦的纯数据，便于单元测试。
 *
 * 边界 / Boundaries:
 * - 不访问 SymbolStore，不依赖 vscode。
 * - 不做类型推导、宏展开或跨文件语义分析。
 * - 透明宏遮罩的词表由调用方解析后传入；这里只负责按等长替换。
 * - 只分析单个文档；工作区级诊断不在此层。
 */

import type { Node, Tree } from '@willbooster/web-tree-sitter';
import { calleeName, calleeScope } from './calls';
import { extractDirectives } from './extractor';
import { maskTransparentMarkers } from './dialect/mask';
import type { MaskLookup } from './dialect/mask';
import { dtsSyntax, isDtsFile } from './dts';
import { collectLocalVariables } from './locals';
import type { LocalVariable } from './locals';
import type { CppParser } from './parser';
import type { DocumentDirectives } from './types';

/** 语义标记类型，映射到 VS Code 标准 token type / VS Code semantic token types. */
export type SemanticTokenType =
  | 'namespace'
  | 'type'
  | 'class'
  | 'struct'
  | 'enum'
  | 'enumMember'
  | 'function'
  | 'method'
  | 'macro'
  | 'property'
  | 'variable'
  | 'keyword'
  | 'modifier'
  | 'comment'
  | 'string'
  | 'number'
  | 'operator';

/** 诊断信息，位置为 0-based / Diagnostic with 0-based positions. */
export interface SyntaxDiagnosticInfo {
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
  message: string;
}

/** 折叠范围，行号为 0-based / Folding range with 0-based lines. */
export interface FoldingRangeInfo {
  startLine: number;
  endLine: number;
  /** 折叠类型，用于 VS Code 的 comment/region 分类 / Folding kind. */
  kind?: 'comment' | 'region' | 'imports';
}

/** 语义标记，位置为 0-based / Semantic token with 0-based position. */
export interface SemanticTokenInfo {
  line: number;
  character: number;
  length: number;
  tokenType: SemanticTokenType;
}

/** 调用实参范围，位置为 0-based / One call argument range, 0-based. */
export interface CallArgumentSite {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
}

/**
 * 文档内的一个函数调用点。
 * One call site in the document.
 *
 * 只记录语法可见的被调用名、参数范围与实参范围，用于 Signature Help；
 * 不解析函数指针、重载或宏展开。
 * Captures syntax-level callee and argument ranges for signature help.
 */
export interface CallSite {
  /** 被调用名 / Callee name. */
  name: string;
  /** `::` 作用域；没有时为空串 / `::` scope, empty when absent. */
  scope: string;
  /** 调用表达式起始行 / Call expression start line. */
  line: number;
  /** 调用表达式起始列 / Call expression start character. */
  character: number;
  /** 调用表达式结束行 / Call expression end line. */
  endLine: number;
  /** 调用表达式结束列 / Call expression end character. */
  endCharacter: number;
  /** 参数列表起始行（左括号）/ Argument-list start line (opening parenthesis). */
  argumentsStartLine: number;
  /** 参数列表起始列 / Argument-list start character. */
  argumentsStartCharacter: number;
  /** 参数列表结束行（右括号）/ Argument-list end line (closing parenthesis). */
  argumentsEndLine: number;
  /** 参数列表结束列 / Argument-list end character. */
  argumentsEndCharacter: number;
  /** 顶层实参范围 / Top-level argument ranges. */
  arguments: CallArgumentSite[];
}

/** 单次语法分析结果 / Result of one syntax analysis. */
export interface SyntaxSnapshot {
  diagnostics: SyntaxDiagnosticInfo[];
  folds: FoldingRangeInfo[];
  tokens: SemanticTokenInfo[];
  features: SyntaxFeatureInfo[];
  /** 文档内调用点，供 Signature Help 使用 / Call sites for signature help. */
  calls: CallSite[];
  /**
   * 函数参数与局部变量；用于定义跳转的局部优先与成员类型提示。
   * Function parameters and locals used by definition disambiguation.
   *
   * 旧调用方（测试/嵌入）可能不提供该字段，读取时按空数组处理。
   * Older callers may omit it; readers treat it as empty.
   */
  locals: LocalVariable[];
}

/**
 * 一次解析同时产出语法快照与指令信息。
 * A single parse producing both the syntax snapshot and document directives.
 *
 * 诊断需要 include/import 位置；与快照共享同一棵树，避免重复解析。
 * Diagnostics reuse the same tree for directive positions instead of parsing again.
 */
export interface SyntaxDocumentAnalysis {
  /** 语法快照 / Syntax snapshot. */
  snapshot: SyntaxSnapshot;
  /** 模块与 include/import 指令 / Module and include/import directives. */
  directives: DocumentDirectives;
}

/** C++20/26 语法特性范围，用于无符号命中时的悬停 / Syntax feature range for hover fallback. */
export interface SyntaxFeatureInfo {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  title: string;
  detail: string;
}

/**
 * 空快照。
 * An empty snapshot.
 *
 * 每次返回新数组，避免调用方修改共享常量。
 * Fresh arrays each call, so callers cannot mutate shared state.
 *
 * @returns 空数组 / Empty arrays.
 */
export function emptySyntaxSnapshot(): SyntaxSnapshot {
  return { diagnostics: [], folds: [], tokens: [], features: [], calls: [], locals: [] };
}

/** 可折叠的语法节点 / Node types that produce folding ranges. */
const FOLDABLE_NODES = new Set([
  'function_definition',
  'class_specifier',
  'struct_specifier',
  'union_specifier',
  'enum_specifier',
  'namespace_definition',
  'compound_statement',
  'requirement_seq',
]);

/** 预处理分支节点 / Preprocessor branch node types. */
const PREPROC_BRANCHES = new Set(['preproc_ifdef', 'preproc_if', 'preproc_elif', 'preproc_else']);

/** 匿名关键字集合 / Anonymous keyword token types. */
const KEYWORDS = new Set([
  'alignas',
  'alignof',
  'asm',
  'auto',
  'break',
  'case',
  'catch',
  'class',
  'concept',
  'const',
  'consteval',
  'constexpr',
  'constinit',
  'const_cast',
  'continue',
  'co_await',
  'co_return',
  'co_yield',
  'decltype',
  'default',
  'delete',
  'do',
  'dynamic_cast',
  'else',
  'enum',
  'explicit',
  'export',
  'extern',
  'false',
  'final',
  'for',
  'friend',
  'goto',
  'if',
  'import',
  'inline',
  'module',
  'mutable',
  'namespace',
  'new',
  'noexcept',
  'nullptr',
  'operator',
  'override',
  'private',
  'protected',
  'public',
  'pre',
  'post',
  'assert',
  'register',
  'reinterpret_cast',
  'requires',
  'return',
  'sizeof',
  'static',
  'static_assert',
  'static_cast',
  'struct',
  'switch',
  'template',
  'this',
  'thread_local',
  'throw',
  'true',
  'try',
  'typedef',
  'typeid',
  'typename',
  'union',
  'using',
  'virtual',
  'volatile',
  'while',
]);

/** 供补全复用的 C/C++ 关键字集合 / C/C++ keyword set shared with completion. */
export const CPP_KEYWORDS: ReadonlySet<string> = KEYWORDS;

/**
 * 语法分析服务。
 * Syntax analysis service.
 *
 * 与索引解析器分开实例化；缓存按 URI 保存最近一次版本，限制 8 个文档，
 * 防止打开大量文件后无限增长。
 * Uses a separate parser and a small per-URI cache.
 */
export class SyntaxService {
  private readonly cache = new Map<
    string,
    { version: number; analysis: SyntaxDocumentAnalysis }
  >();

  /**
   * 创建语法分析服务。
   * Create the syntax service.
   *
   * @param parser 由 IndexerService 派生的独立解析器 / Independent parser from IndexerService.
   */
  constructor(private readonly parser: CppParser) {}

  /**
   * 分析一个文档版本并返回快照与指令。
   * Analyze a document version and return the snapshot plus directives.
   *
   * 相同 URI + 版本直接复用缓存；快照与 directives 来自同一次解析。
   * Cached by URI + version; both results come from one parse.
   *
   * @param uri 文档 URI / Document URI.
   * @param text 文档全文 / Full document text.
   * @param version VS Code 文档版本号 / VS Code document version.
   * @param lookup 透明宏遮罩查找表；省略时按原文解析 / Dialect mask lookup, optional.
   * @returns 语法快照与模块/include/import 指令 / Snapshot and directives.
   * @throws 当 Tree-sitter 解析失败时抛出 / If parsing fails.
   */
  analyzeDocument(
    uri: string,
    text: string,
    version: number,
    lookup?: MaskLookup,
  ): SyntaxDocumentAnalysis {
    const cached = this.cache.get(uri);
    if (cached?.version === version) {
      return cached.analysis;
    }

    // Device Tree 不经过 C++ grammar：行级扫描给出节点/标签标记与折叠。
    if (isDtsFile(uri)) {
      const dts = dtsSyntax(text, uri);
      const analysis: SyntaxDocumentAnalysis = {
        snapshot: {
          diagnostics: [],
          folds: dts.folds,
          tokens: dts.tokens,
          features: [],
          calls: [],
          locals: [],
        },
        directives: { moduleName: '', imports: [], includes: dts.includes },
      };
      this.remember(uri, version, analysis);
      return analysis;
    }

    // 遮罩是等长替换，行列位置与原文一致；读取标识符文本仍使用原文。
    // Masking preserves every position, so token text is still read from the original.
    const tree = this.parser.parse(lookup ? maskTransparentMarkers(text, lookup) : text);
    try {
      const analysis: SyntaxDocumentAnalysis = {
        snapshot: {
          diagnostics: collectDiagnostics(tree),
          folds: collectFoldingRanges(tree),
          tokens: collectSemanticTokens(tree, text),
          features: collectSyntaxFeatures(tree),
          calls: collectCallSites(tree),
          // 局部符号与语义标记共用同一棵树；遮罩是等长替换，位置与原文一致。
          locals: collectLocalVariables(tree, text),
        },
        directives: extractDirectives(tree),
      };
      this.remember(uri, version, analysis);
      return analysis;
    } finally {
      tree.delete();
    }
  }

  /**
   * 写入分析缓存并淘汰最旧文档。
   * Store an analysis and evict the oldest document.
   *
   * @param uri 文档 URI / Document URI.
   * @param version 文档版本 / Document version.
   * @param analysis 分析结果 / Analysis result.
   */
  private remember(uri: string, version: number, analysis: SyntaxDocumentAnalysis): void {
    this.cache.delete(uri);
    this.cache.set(uri, { version, analysis });
    if (this.cache.size > 8) {
      const oldest = this.cache.keys().next().value;
      if (oldest) {
        this.cache.delete(oldest);
      }
    }
  }

  /**
   * 分析一个文档版本；相同 URI + 版本直接复用缓存。
   * Analyze one document version, reusing the cache for the same URI and version.
   *
   * @param uri 文档 URI / Document URI.
   * @param text 文档全文 / Full document text.
   * @param version VS Code 文档版本号 / VS Code document version.
   * @param lookup 透明宏遮罩查找表；省略时按原文解析 / Dialect mask lookup, optional.
   * @returns 诊断、折叠与语义标记 / Diagnostics, folds, and semantic tokens.
   * @throws 当 Tree-sitter 解析失败时抛出 / If parsing fails.
   */
  analyze(uri: string, text: string, version: number, lookup?: MaskLookup): SyntaxSnapshot {
    return this.analyzeDocument(uri, text, version, lookup).snapshot;
  }

  /** 释放解析器与缓存 / Release the parser and cache. */
  dispose(): void {
    this.cache.clear();
    this.parser.dispose();
  }
}

/**
 * 收集语法错误。
 * Collect syntax errors.
 *
 * Tree-sitter 只提供 ERROR / MISSING 节点，没有可读错误消息；这里统一为
 * “Syntax error” 与 “Missing <token>”，避免伪造精确诊断。
 * Tree-sitter only exposes error/missing nodes, so messages stay generic.
 *
 * @param tree 语法树 / Parsed tree.
 * @returns 最多 200 条诊断 / Up to 200 diagnostics.
 */
export function collectDiagnostics(tree: Tree): SyntaxDiagnosticInfo[] {
  if (!tree.rootNode.hasError) {
    return [];
  }

  const diagnostics: SyntaxDiagnosticInfo[] = [];
  const visit = (node: Node): void => {
    if (diagnostics.length >= 200) {
      return;
    }
    if (node.isError || node.isMissing) {
      diagnostics.push({
        line: node.startPosition.row,
        character: node.startPosition.column,
        endLine: node.endPosition.row,
        endCharacter: node.endPosition.column,
        message: node.isMissing ? `Missing ${node.type}` : 'Syntax error',
      });
      // ERROR 子树内部通常还有重复错误，递归只会制造噪声。
      return;
    }
    for (const child of node.namedChildren) {
      visit(child);
    }
  };
  visit(tree.rootNode);
  return diagnostics;
}

/**
 * 收集折叠范围。
 * Collect folding ranges.
 *
 * 函数/类/命名空间/复合语句与预处理分支都折叠；多行注释单独标记为 comment。
 * 重叠范围交给 VS Code 选择，不在此层合并。
 * Overlapping ranges are left to VS Code; only exact duplicates are removed.
 *
 * @param tree 语法树 / Parsed tree.
 * @returns 按起始行排序的折叠范围 / Ranges sorted by start line.
 */
export function collectFoldingRanges(tree: Tree): FoldingRangeInfo[] {
  const ranges: FoldingRangeInfo[] = [];
  const seen = new Set<string>();

  const add = (startLine: number, endLine: number, kind?: FoldingRangeInfo['kind']): void => {
    if (endLine <= startLine) {
      return;
    }
    const key = `${startLine}:${endLine}:${kind ?? ''}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    ranges.push({ startLine, endLine, kind });
  };

  const visit = (node: Node): void => {
    const startLine = node.startPosition.row;
    const endLine = node.endPosition.row;
    if (node.type === 'comment') {
      add(startLine, endLine, 'comment');
    } else if (PREPROC_BRANCHES.has(node.type)) {
      add(startLine, endLine, 'region');
    } else if (FOLDABLE_NODES.has(node.type)) {
      add(startLine, endLine, 'region');
    }
    for (const child of node.namedChildren) {
      visit(child);
    }
  };
  visit(tree.rootNode);

  return ranges.sort((left, right) => left.startLine - right.startLine || right.endLine - left.endLine);
}

/**
 * 收集语义标记。
 * Collect semantic tokens.
 *
 * 只依赖语法节点类型，不做符号解析；因此同名变量与函数可能得到不同但稳定的
 * 语法分类。多行节点按行拆分，满足 VS Code token 不跨行的约束。
 * Syntax-only classification; multiline nodes are split per line.
 *
 * @param tree 语法树 / Parsed tree.
 * @param source 文档全文，用于计算多行节点每行的长度 / Source text for multiline lengths.
 * @returns 已排序且不重叠的语义标记 / Sorted, non-overlapping tokens.
 */
export function collectSemanticTokens(tree: Tree, source: string): SemanticTokenInfo[] {
  const lines = source.split('\n');
  const tokens: SemanticTokenInfo[] = [];

  const push = (node: Node, tokenType: SemanticTokenType): void => {
    const startLine = node.startPosition.row;
    const endLine = node.endPosition.row;
    if (startLine === endLine) {
      const length = node.endPosition.column - node.startPosition.column;
      if (length > 0) {
        tokens.push({ line: startLine, character: node.startPosition.column, length, tokenType });
      }
      return;
    }

    for (let line = startLine; line <= endLine; line++) {
      const start = line === startLine ? node.startPosition.column : 0;
      const end = line === endLine ? node.endPosition.column : (lines[line]?.length ?? 0);
      if (end > start) {
        tokens.push({ line, character: start, length: end - start, tokenType });
      }
    }
  };

  /** 只标记节点起始处的固定长度符号（如 `^^` / `[:`）。 */
  const pushSpan = (node: Node, length: number, tokenType: SemanticTokenType): void => {
    if (node.startPosition.row !== node.endPosition.row) {
      return;
    }
    if (node.endPosition.column - node.startPosition.column >= length) {
      tokens.push({
        line: node.startPosition.row,
        character: node.startPosition.column,
        length,
        tokenType,
      });
    }
  };

  const visit = (node: Node): void => {
    switch (node.type) {
      case 'comment':
        push(node, 'comment');
        return;
      case 'string_literal':
      case 'raw_string_literal':
      case 'char_literal':
      case 'concatenated_string':
      case 'system_lib_string':
        push(node, 'string');
        return;
      case 'number_literal':
        push(node, 'number');
        return;
      case 'primitive_type':
        push(node, 'type');
        return;
      case 'type_identifier':
        push(node, typeTokenFor(node));
        return;
      case 'namespace_identifier':
        push(node, 'namespace');
        return;
      case 'module_name':
        push(node, 'namespace');
        return;
      case 'reflect_expression':
        pushSpan(node, 2, 'operator');
        for (const child of node.namedChildren) {
          visit(child);
        }
        return;
      case 'splice_expression':
        pushSpan(node, 2, 'operator');
        if (node.startPosition.row === node.endPosition.row && node.endPosition.column - node.startPosition.column >= 4) {
          tokens.push({
            line: node.endPosition.row,
            character: node.endPosition.column - 2,
            length: 2,
            tokenType: 'operator',
          });
        }
        for (const child of node.namedChildren) {
          visit(child);
        }
        return;
      case 'concept_definition': {
        const name = node.childForFieldName('name');
        if (name) {
          push(name, 'type');
        }
        for (const child of node.namedChildren) {
          if (!name || !child.equals(name)) {
            visit(child);
          }
        }
        return;
      }
      case 'field_identifier':
        push(node, isFunctionIdentifier(node) ? 'method' : 'property');
        return;
      case 'operator_name':
        push(node, 'operator');
        return;
      case 'identifier':
        push(node, identifierTokenFor(node));
        return;
      case 'enumerator': {
        const name = node.childForFieldName('name');
        if (name) {
          push(name, 'enumMember');
        }
        for (const child of node.namedChildren) {
          if (!name || !child.equals(name)) {
            visit(child);
          }
        }
        return;
      }
      case 'preproc_def':
      case 'preproc_function_def': {
        const name = node.childForFieldName('name');
        if (name) {
          push(name, 'macro');
        }
        return;
      }
      case 'type_qualifier':
      case 'storage_class_specifier':
      case 'virtual_specifier':
        push(node, 'modifier');
        return;
      case 'true':
      case 'false':
      case 'nullptr':
        push(node, 'keyword');
        return;
      default:
        break;
    }

    if (!node.isNamed && KEYWORDS.has(node.type)) {
      push(node, 'keyword');
      return;
    }
    for (const child of node.children) {
      visit(child);
    }
  };
  visit(tree.rootNode);

  // 语义标记必须按行、列升序且不重叠；重叠时保留先到的、更宽的节点。
  tokens.sort(
    (left, right) => left.line - right.line || left.character - right.character || right.length - left.length,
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

/** 单文件最多采集的调用点与实参数 / Per-file call-site and argument caps. */
const MAX_CALL_SITES = 500;
const MAX_CALL_ARGUMENTS = 64;

/**
 * 收集文档内的函数调用点。
 * Collect function call sites in a document.
 *
 * 调用层次只依赖语法可见的被调用名、参数列表范围与顶层实参范围；用于
 * Signature Help，不做重载决议或类型推导。注释参数不计数。
 * Used by signature help; comments are not counted as arguments.
 *
 * @param tree 语法树 / Parsed tree.
 * @returns 最多 500 个调用点 / Up to 500 call sites.
 */
export function collectCallSites(tree: Tree): CallSite[] {
  const sites: CallSite[] = [];
  const visit = (node: Node): void => {
    if (sites.length >= MAX_CALL_SITES) {
      return;
    }
    if (node.type === 'call_expression') {
      const callee = node.childForFieldName('function');
      const argumentsNode = node.childForFieldName('arguments');
      if (callee && argumentsNode) {
        const name = calleeName(callee);
        if (name) {
          const args = argumentsNode.namedChildren
            .filter((child) => child.type !== 'comment')
            .slice(0, MAX_CALL_ARGUMENTS)
            .map((child) => ({
              startLine: child.startPosition.row,
              startCharacter: child.startPosition.column,
              endLine: child.endPosition.row,
              endCharacter: child.endPosition.column,
            }));
          sites.push({
            name,
            scope: calleeScope(callee) ?? '',
            line: node.startPosition.row,
            character: node.startPosition.column,
            endLine: node.endPosition.row,
            endCharacter: node.endPosition.column,
            argumentsStartLine: argumentsNode.startPosition.row,
            argumentsStartCharacter: argumentsNode.startPosition.column,
            argumentsEndLine: argumentsNode.endPosition.row,
            argumentsEndCharacter: argumentsNode.endPosition.column,
            arguments: args,
          });
        }
      }
    }
    for (const child of node.namedChildren) {
      visit(child);
    }
  };
  visit(tree.rootNode);
  return sites;
}

/**
 * 收集 C++20/26 语法特性范围。
 * Collect C++20/26 syntax feature ranges.
 *
 * 这些特性不一定对应符号，无符号命中时可用于悬停说明。
 * These features may not map to symbols, so they back the hover fallback.
 *
 * @param tree 语法树 / Parsed tree.
 * @returns 最多 100 条特性 / Up to 100 features.
 */
export function collectSyntaxFeatures(tree: Tree): SyntaxFeatureInfo[] {
  const features: SyntaxFeatureInfo[] = [];
  const visit = (node: Node): void => {
    if (features.length >= 100) {
      return;
    }
    switch (node.type) {
      case 'contract_specifier': {
        const keyword = node.text.trim().split(/[\s(]/)[0] ?? '';
        const label =
          keyword === 'pre' ? 'precondition' : keyword === 'post' ? 'postcondition' : 'contract assertion';
        features.push(featureOf(node, 'C++26 contract', `${label}; not evaluated by CodeAtlas.`));
        break;
      }
      case 'reflect_expression':
        features.push(featureOf(node, 'C++26 reflection', '`^^` produces a reflection value.'));
        break;
      case 'splice_expression':
        features.push(featureOf(node, 'C++26 splice', '`[: ... :]` splices a reflection value.'));
        break;
      case 'concept_definition':
        features.push(featureOf(node, 'C++20 concept', node.text.split('\n')[0] ?? ''));
        break;
      case 'module_declaration': {
        const name = node.childForFieldName('name')?.text ?? '';
        features.push(featureOf(node, 'C++20 module', name ? `Declares module \`${name}\`.` : ''));
        break;
      }
      case 'import_declaration': {
        const name = node.childForFieldName('name')?.text ?? node.text;
        features.push(featureOf(node, 'C++20 import', `Imports \`${name}\`.`));
        break;
      }
      default:
        break;
    }
    for (const child of node.namedChildren) {
      visit(child);
    }
  };
  visit(tree.rootNode);
  return features;
}

/** 构造一条特性范围 / Build one feature range. */
function featureOf(node: Node, title: string, detail: string): SyntaxFeatureInfo {
  return {
    startLine: node.startPosition.row,
    startCharacter: node.startPosition.column,
    endLine: node.endPosition.row,
    endCharacter: node.endPosition.column,
    title,
    detail,
  };
}

/** 根据父节点判断类型标识符的分类 / Classify a type identifier by its parent. */
function typeTokenFor(node: Node): SemanticTokenType {  const parent = node.parent;
  if (!parent || !parent.childForFieldName('name')?.equals(node)) {
    return 'type';
  }
  switch (parent.type) {
    case 'class_specifier':
      return 'class';
    case 'struct_specifier':
    case 'union_specifier':
      return 'struct';
    case 'enum_specifier':
      return 'enum';
    default:
      return 'type';
  }
}

/** 根据父节点判断普通标识符的分类 / Classify a plain identifier by its parent. */
function identifierTokenFor(node: Node): SemanticTokenType {
  const parent = node.parent;
  if (parent?.type === 'preproc_def' || parent?.type === 'preproc_function_def') {
    return 'macro';
  }
  if (parent?.type === 'enumerator') {
    return 'enumMember';
  }
  if (isFunctionIdentifier(node)) {
    return 'function';
  }
  if (parent?.type === 'field_expression' || parent?.type === 'field_identifier') {
    return 'property';
  }
  return 'variable';
}

/**
 * 判断标识符是否是函数名。
 * Whether an identifier is the name of a function declaration or call.
 *
 * 只沿 declarator/限定名链向上检查，避免把参数名误判为函数名。
 * Only walks declarator/qualified-name chains, so parameters stay variables.
 */
function isFunctionIdentifier(node: Node): boolean {
  let current: Node = node;
  for (let depth = 0; depth < 5 && current.parent; depth++) {
    const parent = current.parent;
    if (parent.type === 'function_declarator') {
      return parent.childForFieldName('declarator')?.equals(current) ?? false;
    }
    if (parent.type === 'call_expression') {
      return parent.childForFieldName('function')?.equals(current) ?? false;
    }
    if (
      parent.type === 'qualified_identifier' ||
      parent.type === 'field_expression' ||
      parent.type === 'template_function' ||
      parent.type === 'pointer_declarator' ||
      parent.type === 'reference_declarator'
    ) {
      current = parent;
      continue;
    }
    break;
  }
  return false;
}

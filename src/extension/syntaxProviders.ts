/**
 * @file 语法功能 Provider：诊断、悬停、补全、折叠、语义高亮与当前文件大纲。
 * Syntax providers: diagnostics, hover, completion, folding, semantic tokens, and document symbols.
 *
 * 职责 / Responsibilities:
 * - 把语法分析快照映射为 VS Code 的 Diagnostic/FoldingRange/SemanticTokens。
 * - 用 SymbolStore 的结果提供悬停、补全与大纲。
 * - 对文档变化做防抖分析，并按 URI + 版本缓存 RPC 结果。
 *
 * 边界 / Boundaries:
 * - 不直接解析源码；解析在 Worker 内完成。
 * - 不实现类型推导、成员补全或跨文件语义分析。
 * - 诊断只针对打开的单文件，不做工作区级诊断。
 */

import * as vscode from 'vscode';
import { moduleScopeAt, parseImportedModules } from '../core/modules';
import { emptySyntaxSnapshot } from '../core/syntax';
import type { SemanticTokenType, SyntaxFeatureInfo, SyntaxSnapshot } from '../core/syntax';
import type { SymbolKind, SymbolRecord } from '../core/types';
import { IndexController } from './controller';
import { toSymbolKind } from './providers';

/** 支持的语言选择器 / Supported language selectors. */
const LANGUAGES = ['c', 'cpp', 'objective-c', 'objective-cpp'];
const SELECTOR: vscode.DocumentSelector = LANGUAGES.map((language) => ({ language }));

/** 语义标记类型顺序必须与 Worker 输出字符串一致 / Legend order matches worker strings. */
const TOKEN_TYPES: SemanticTokenType[] = [
  'namespace',
  'type',
  'class',
  'struct',
  'enum',
  'enumMember',
  'function',
  'method',
  'macro',
  'property',
  'variable',
  'keyword',
  'modifier',
  'comment',
  'string',
  'number',
  'operator',
];

const LEGEND = new vscode.SemanticTokensLegend(TOKEN_TYPES.map(String), []);

/** 超过该长度的文档不做交互式语法分析 / Skip very large documents. */
const MAX_SYNTAX_LENGTH = 2 * 1024 * 1024;

/** 诊断防抖时间 / Diagnostics debounce. */
const DIAGNOSTIC_DEBOUNCE_MS = 300;

/** 悬停与补全的候选上限 / Candidate caps for hover and completion. */
const HOVER_LIMIT = 5;
const COMPLETION_LIMIT = 100;

/**
 * 语法功能控制器。
 * Syntax feature controller.
 *
 * 同一个文档版本只发起一次 Worker 分析，诊断/折叠/语义标记共享结果。
 * One analysis per document version is shared across providers.
 */
export class SyntaxController implements vscode.Disposable {
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('codeatlas');
  private readonly cache = new Map<string, { version: number; promise: Promise<SyntaxSnapshot> }>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];

  /**
   * 创建语法控制器并注册 Provider。
   * Create the syntax controller and register providers.
   *
   * @param controller 索引控制器，用于符号查询 / Index controller for symbol lookups.
   */
  constructor(private readonly controller: IndexController) {
    this.disposables.push(
      vscode.languages.registerHoverProvider(SELECTOR, new CodeAtlasHoverProvider(controller, this)),
      vscode.languages.registerCompletionItemProvider(
        SELECTOR,
        new CodeAtlasCompletionProvider(controller),
        ':',
      ),
      vscode.languages.registerDocumentSymbolProvider(SELECTOR, new CodeAtlasDocumentSymbolProvider(controller)),
      vscode.languages.registerFoldingRangeProvider(SELECTOR, new CodeAtlasFoldingProvider(this)),
      vscode.languages.registerDocumentSemanticTokensProvider(
        SELECTOR,
        new CodeAtlasSemanticTokensProvider(this),
        LEGEND,
      ),
      vscode.workspace.onDidOpenTextDocument((document) => this.scheduleDiagnostics(document)),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length > 0) {
          this.scheduleDiagnostics(event.document);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => this.clearDocument(document)),
      this.diagnostics,
    );

    for (const document of vscode.workspace.textDocuments) {
      this.scheduleDiagnostics(document);
    }
  }

  /**
   * 获取文档的语法快照。
   * Get the syntax snapshot for a document.
   *
   * @param document 打开的文档 / Open document.
   * @returns 语法快照；不支持或过大时为空快照 / Snapshot, or an empty one.
   */
  async analyze(document: vscode.TextDocument): Promise<SyntaxSnapshot> {
    if (!this.isSupported(document)) {
      return emptySyntaxSnapshot();
    }
    const text = document.getText();
    if (text.length > MAX_SYNTAX_LENGTH) {
      return emptySyntaxSnapshot();
    }

    const key = document.uri.toString();
    const cached = this.cache.get(key);
    if (cached?.version === document.version) {
      return cached.promise;
    }

    // 失败时退化为空快照：语法提示不可用不应影响编辑器其他功能。
    const promise = this.controller
      .analyzeSyntax(key, text, document.version)
      .catch(() => emptySyntaxSnapshot());
    this.cache.set(key, { version: document.version, promise });
    return promise;
  }

  /** 释放 Provider、诊断集合与缓存 / Release providers, diagnostics, and caches. */
  dispose(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.cache.clear();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  /** 文档是否属于支持的语言 / Whether the document uses a supported language. */
  private isSupported(document: vscode.TextDocument): boolean {
    return LANGUAGES.includes(document.languageId);
  }

  /** 防抖刷新诊断 / Debounced diagnostics refresh. */
  private scheduleDiagnostics(document: vscode.TextDocument): void {
    if (!this.isSupported(document)) {
      return;
    }
    const key = document.uri.toString();
    const previous = this.timers.get(key);
    if (previous) {
      clearTimeout(previous);
    }
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.refreshDiagnostics(document);
    }, DIAGNOSTIC_DEBOUNCE_MS);
    this.timers.set(key, timer);
  }

  /** 重新分析并更新诊断集合 / Re-analyze and update the diagnostic collection. */
  private async refreshDiagnostics(document: vscode.TextDocument): Promise<void> {
    if (document.isClosed) {
      return;
    }
    const snapshot = await this.analyze(document);
    if (document.isClosed) {
      return;
    }
    const diagnostics = snapshot.diagnostics.map((item) => {
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(item.line, item.character, item.endLine, item.endCharacter),
        item.message,
        vscode.DiagnosticSeverity.Error,
      );
      diagnostic.source = 'CodeAtlas';
      return diagnostic;
    });
    this.diagnostics.set(document.uri, diagnostics);
  }

  /** 清理关闭文档的缓存与诊断 / Clear caches and diagnostics for a closed document. */
  private clearDocument(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
    this.cache.delete(key);
    this.diagnostics.delete(document.uri);
  }
}

/** 悬停：展示符号签名、限定名与位置 / Hover with signature, qualified name, and location. */
class CodeAtlasHoverProvider implements vscode.HoverProvider {
  constructor(
    private readonly controller: IndexController,
    private readonly syntax: SyntaxController,
  ) {}

  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.Hover | undefined> {
    const wordRange = document.getWordRangeAtPosition(position, /[~A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) {
      return undefined;
    }
    const word = document.getText(wordRange);
    const records = await this.controller.findDefinitions(word, document.uri.toString(), position.line);
    if (records.length === 0) {
      // 无符号命中时回退到 C++20/26 语法特性说明（contract/reflection/module 等）。
      const snapshot = await this.syntax.analyze(document);
      const feature = snapshot.features.find((item) => containsPosition(item, position));
      if (!feature) {
        return undefined;
      }
      const markdown = new vscode.MarkdownString(`**${feature.title}**\n\n${feature.detail}`);
      return new vscode.Hover(
        markdown,
        new vscode.Range(
          feature.startLine,
          feature.startCharacter,
          feature.endLine,
          feature.endCharacter,
        ),
      );
    }

    const markdown = new vscode.MarkdownString();
    for (const record of records.slice(0, HOVER_LIMIT)) {
      markdown.appendMarkdown(`**${record.kind}** \`${record.qualifiedName}\`\n\n`);
      if (record.signature) {
        markdown.appendCodeblock(record.signature, 'cpp');
      }
      const relative = vscode.workspace.asRelativePath(vscode.Uri.parse(record.uri));
      const condition = record.conditional ? ` _(conditional: \`${record.conditionalExpr}\`)_` : '';
      markdown.appendMarkdown(`${relative}:${record.line + 1}${condition}\n\n`);
    }
    if (records.length > HOVER_LIMIT) {
      markdown.appendMarkdown(`_+${records.length - HOVER_LIMIT} more candidates_\n\n`);
    }
    return new vscode.Hover(markdown, wordRange);
  }
}

/** 补全：按前缀返回工作区符号 / Completion from indexed workspace symbols. */
class CodeAtlasCompletionProvider implements vscode.CompletionItemProvider {
  constructor(private readonly controller: IndexController) {}

  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.CompletionList | undefined> {
    const wordRange = document.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
    const prefix = wordRange ? document.getText(wordRange) : '';
    const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
    const scope = moduleScopeAt(linePrefix);
    if (prefix.length < 2 && !scope) {
      return undefined;
    }

    // import 过的模块导出优先：这是阶段四的模块桥接补全。
    const imported = parseImportedModules(document.getText());
    const moduleSymbols = imported.length > 0 ? await this.controller.moduleExports(imported) : [];
    const lower = prefix.toLowerCase();
    const filteredModules = moduleSymbols.filter(
      (record) =>
        (scope ? record.scope === scope || record.qualifiedName.startsWith(`${scope}::`) : true) &&
        (prefix ? record.name.toLowerCase().startsWith(lower) : true),
    );

    const records =
      prefix.length >= 2
        ? await this.controller.search(prefix, document.uri.toString(), position.line)
        : [];
    const moduleIds = new Set(filteredModules.map((record) => record.id));
    const seen = new Set<number>();
    const combined = [...filteredModules, ...records]
      .filter((record) => {
        if (seen.has(record.id)) {
          return false;
        }
        seen.add(record.id);
        return true;
      })
      .slice(0, COMPLETION_LIMIT);

    if (combined.length === 0) {
      return undefined;
    }
    const range = wordRange ?? new vscode.Range(position, position);
    const items = combined.map((record, index) => {
      const item = toCompletionItem(record, index, moduleIds.has(record.id) ? 'module export' : undefined);
      item.range = range;
      return item;
    });
    return new vscode.CompletionList(items, false);
  }
}

/** 当前文件大纲 / Document symbols for the built-in Outline view. */
class CodeAtlasDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  constructor(private readonly controller: IndexController) {}

  async provideDocumentSymbols(document: vscode.TextDocument): Promise<vscode.DocumentSymbol[]> {
    const records = await this.controller.getSymbolsByFile(document.uri.toString());
    return records.map((record) => {
      const range = new vscode.Range(
        record.line,
        record.character,
        record.endLine,
        record.endCharacter,
      );
      return new vscode.DocumentSymbol(
        record.name,
        record.qualifiedName,
        toSymbolKind(record.kind),
        range,
        range,
      );
    });
  }
}

/** 折叠：函数、类、命名空间、预处理分支与多行注释 / Folding ranges from syntax snapshots. */
class CodeAtlasFoldingProvider implements vscode.FoldingRangeProvider {
  constructor(private readonly syntax: SyntaxController) {}

  async provideFoldingRanges(document: vscode.TextDocument): Promise<vscode.FoldingRange[]> {
    const snapshot = await this.syntax.analyze(document);
    return snapshot.folds.map((fold) => {
      const kind =
        fold.kind === 'comment'
          ? vscode.FoldingRangeKind.Comment
          : fold.kind === 'region'
            ? vscode.FoldingRangeKind.Region
            : undefined;
      return new vscode.FoldingRange(fold.startLine, fold.endLine, kind);
    });
  }
}

/** 语义高亮：把 Worker 返回的绝对位置编码为 VS Code token / Encode tokens for VS Code. */
class CodeAtlasSemanticTokensProvider implements vscode.DocumentSemanticTokensProvider {
  constructor(private readonly syntax: SyntaxController) {}

  async provideDocumentSemanticTokens(document: vscode.TextDocument): Promise<vscode.SemanticTokens> {
    const snapshot = await this.syntax.analyze(document);
    const builder = new vscode.SemanticTokensBuilder(LEGEND);
    for (const token of snapshot.tokens) {
      const tokenType = TOKEN_TYPES.indexOf(token.tokenType);
      if (tokenType < 0) {
        continue;
      }
      builder.push(token.line, token.character, token.length, tokenType, 0);
    }
    return builder.build();
  }
}

/** 判断位置是否落在语法特性范围内 / Whether a position lies inside a syntax feature range. */
function containsPosition(feature: SyntaxFeatureInfo, position: vscode.Position): boolean {
  const afterStart =
    position.line > feature.startLine ||
    (position.line === feature.startLine && position.character >= feature.startCharacter);
  const beforeEnd =
    position.line < feature.endLine ||
    (position.line === feature.endLine && position.character <= feature.endCharacter);
  return afterStart && beforeEnd;
}

/** 构造补全项 / Build a completion item from a symbol record. */
function toCompletionItem(
  record: SymbolRecord,
  index: number,
  detailPrefix?: string,
): vscode.CompletionItem {
  const item = new vscode.CompletionItem(record.name, toCompletionItemKind(record.kind));
  const detail = record.signature || record.qualifiedName;
  item.detail = detailPrefix ? `${detailPrefix} · ${detail}` : detail;
  item.documentation = new vscode.MarkdownString(
    `**${record.kind}** \`${record.qualifiedName}\`\n\n${record.conditional ? `conditional: \`${record.conditionalExpr}\`` : ''}`,
  );
  // 用序号补齐排序，保持 Store 的候选顺序。
  item.sortText = index.toString().padStart(4, '0');
  return item;
}

/** 补全种类映射 / Map symbol kinds to completion item kinds. */
function toCompletionItemKind(kind: SymbolKind): vscode.CompletionItemKind {
  switch (kind) {
    case 'function':
      return vscode.CompletionItemKind.Function;
    case 'method':
      return vscode.CompletionItemKind.Method;
    case 'class':
      return vscode.CompletionItemKind.Class;
    case 'struct':
    case 'union':
      return vscode.CompletionItemKind.Struct;
    case 'enum':
      return vscode.CompletionItemKind.Enum;
    case 'enumerator':
      return vscode.CompletionItemKind.EnumMember;
    case 'namespace':
      return vscode.CompletionItemKind.Module;
    case 'macro':
      return vscode.CompletionItemKind.Constant;
    case 'variable':
      return vscode.CompletionItemKind.Variable;
    case 'field':
      return vscode.CompletionItemKind.Field;
    case 'type_alias':
    case 'concept':
      return vscode.CompletionItemKind.Interface;
    default:
      return vscode.CompletionItemKind.Text;
  }
}

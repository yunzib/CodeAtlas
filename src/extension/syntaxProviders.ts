/**
 * @file 语法功能 Provider：悬停、签名帮助、补全、折叠、语义高亮与当前文件大纲。
 * Syntax providers: hover, signature help, completion, folding, semantic tokens, and document symbols.
 *
 * 职责 / Responsibilities:
 * - 把语法分析快照映射为 VS Code 的 FoldingRange/SemanticTokens。
 * - 用 SymbolStore 的结果提供悬停、补全与大纲。
 * - 按 URI + 版本缓存 RPC 结果，供多个 Provider 共享。
 *
 * 边界 / Boundaries:
 * - 不直接解析源码；解析在 Worker 内完成。
 * - 不实现类型推导、成员补全或跨文件语义分析。
 * - 诊断由独立的 DiagnosticsController 发布，本文件不创建 DiagnosticCollection。
 */

import * as vscode from 'vscode';
import { findCallContextAt } from '../core/callContext';
import {
  COMPLETION_KEYWORDS,
  COMPLETION_SNIPPETS,
  matchCompletionScore,
} from '../core/completion';
import { parseParameterList } from '../core/declaration';
import {
  headerUnitImportAt,
  includeCompletionAt,
  includeDirectiveAt,
  moduleDirectiveAt,
} from '../core/directives';
import { memberCompletionAt, visibleLocalsAt } from '../core/locals';
import {
  inlineCode,
  safeMarkdownCodeBlock,
  sanitizeMarkdownText,
} from '../core/markdown';
import {
  importCompletionAt,
  moduleScopeAt,
  parseImportedModules,
} from '../core/modules';
import { qualifierBeforeCursor } from '../core/scopes';
import { emptySyntaxSnapshot } from '../core/syntax';
import type {
  CallSite,
  SemanticTokenType,
  SyntaxFeatureInfo,
  SyntaxSnapshot,
} from '../core/syntax';
import type { SymbolKind, SymbolRecord } from '../core/types';
import { canonicalFileUri } from '../core/uri';
import {
  isCompletionSnippetsEnabled,
  isSemanticHighlightingEnabled,
} from './config';
import { IndexController } from './controller';
import { DeclarationReader } from './declarationReader';
import { kindsForCursor, toSymbolKind } from './providers';

/** 支持的语言选择器 / Supported language selectors. */
const LANGUAGES = ['c', 'cpp', 'objective-c', 'objective-cpp'];
const SELECTOR: vscode.DocumentSelector = LANGUAGES.map((language) => ({ language }));

/**
 * 语法功能选择器：C/C++ 语言 + dts/dtsi 文件路径。
 * Syntax selector: C-family languages plus device-tree file patterns.
 *
 * dts 文件没有内置语言 id，用路径模式匹配；即使装了 Devicetree 扩展
 * （languageId 为 dts）也只会命中一种选择器，不会重复调用 Provider。
 * Device-tree files are matched by path, since no language id is guaranteed.
 */
const SYNTAX_SELECTOR: vscode.DocumentSelector = [
  ...LANGUAGES.map((language) => ({ language })),
  { scheme: 'file', pattern: '**/*.{dts,dtsi}' },
];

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

/** 悬停与补全的候选上限 / Candidate caps for hover and completion. */
const HOVER_LIMIT = 5;
const COMPLETION_LIMIT = 100;

/**
 * 创建不执行命令、不加载 HTML 的 MarkdownString。
 * Create a MarkdownString that cannot run commands or render HTML.
 *
 * 源码注释可能包含图片/链接；内容先经过 Markdown 降噪，并显式关闭
 * `supportHtml` 与 `isTrusted`。
 * Source comments may contain images/links; content is neutralized first and
 * both `supportHtml` and `isTrusted` are explicitly disabled.
 *
 * @param value 可选 Markdown 文本 / Optional Markdown text.
 * @returns 安全的 MarkdownString / Safe MarkdownString.
 */
function safeMarkdown(value?: string): vscode.MarkdownString {
  const markdown = new vscode.MarkdownString(
    value ? sanitizeMarkdownText(value) : undefined,
  );
  markdown.supportHtml = false;
  markdown.isTrusted = false;
  return markdown;
}

/**
 * 追加源码派生的代码块，围栏长度随内容自适应。
 * Append a source-derived code block with a content-safe fence length.
 *
 * @param markdown 目标 MarkdownString / Target MarkdownString.
 * @param value 代码内容 / Code content.
 * @param language 语言标识 / Language identifier.
 */
function appendSafeCodeBlock(
  markdown: vscode.MarkdownString,
  value: string,
  language: string,
): void {
  markdown.appendMarkdown(safeMarkdownCodeBlock(value, language));
}

/**
 * 补全来源分组。
 * Completion source groups.
 *
 * `sortText` 以组号开头，数字越小越靠前；组内用四位序号保持稳定顺序。
 * The leading digit orders sources; a four-digit suffix keeps group order stable.
 */
const GROUP = {
  LOCAL: '0',
  MEMBER: '1',
  MODULE_EXPORT: '2',
  MODULE: '3',
  INCLUDE: '4',
  KEYWORD: '5',
  SNIPPET: '6',
  GLOBAL: '7',
} as const;

/** Signature Help 最多展示的候选与签名长度 / Signature candidates and label cap. */
const SIGNATURE_LIMIT = 3;
const SIGNATURE_MAX_LENGTH = 1000;

/** 文档 URI 缓存键；file 文档使用与索引一致的规范 URI / Canonical cache key. */
function syntaxUri(document: vscode.TextDocument): string {
  return document.uri.scheme === 'file'
    ? canonicalFileUri(document.uri.fsPath)
    : document.uri.toString();
}

/** 是否 Device Tree 文件 / Whether the path is a device-tree file. */
function isDtsPath(filePath: string): boolean {
  return /\.(dts|dtsi)$/i.test(filePath);
}

/**
 * 语法功能控制器。
 * Syntax feature controller.
 *
 * 同一个文档版本只发起一次 Worker 分析，折叠/语义标记/悬停共享结果。
 * One analysis per document version is shared across providers.
 */
export class SyntaxController implements vscode.Disposable {
  private readonly cache = new Map<string, { version: number; promise: Promise<SyntaxSnapshot> }>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly declarationReader = new DeclarationReader();
  private readonly semanticTokensProvider: CodeAtlasSemanticTokensProvider;

  /**
   * 创建语法控制器并注册 Provider。
   * Create the syntax controller and register providers.
   *
   * @param controller 索引控制器，用于符号查询 / Index controller for symbol lookups.
   */
  constructor(private readonly controller: IndexController) {
    this.semanticTokensProvider = new CodeAtlasSemanticTokensProvider(this);
    this.disposables.push(
      vscode.languages.registerHoverProvider(
        SYNTAX_SELECTOR,
        new CodeAtlasHoverProvider(controller, this, this.declarationReader),
      ),
      vscode.languages.registerSignatureHelpProvider(
        SELECTOR,
        new CodeAtlasSignatureHelpProvider(controller, this, this.declarationReader),
        '(',
        ',',
      ),
      vscode.languages.registerCompletionItemProvider(
        SELECTOR,
        new CodeAtlasCompletionProvider(controller, this),
        ':',
        '.',
        '>',
        '"',
        '<',
        '/',
      ),
      vscode.languages.registerDocumentSymbolProvider(
        SYNTAX_SELECTOR,
        new CodeAtlasDocumentSymbolProvider(controller),
      ),
      vscode.languages.registerFoldingRangeProvider(SYNTAX_SELECTOR, new CodeAtlasFoldingProvider(this)),
      vscode.languages.registerDocumentSemanticTokensProvider(
        SYNTAX_SELECTOR,
        this.semanticTokensProvider,
        LEGEND,
      ),
      this.semanticTokensProvider,
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('codeatlas.syntax.semanticHighlighting')) {
          this.semanticTokensProvider.refresh();
        }
      }),
      // 诊断已迁移到 DiagnosticsController；这里只负责释放每版本文档的语法快照缓存。
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.cache.delete(syntaxUri(document));
      }),
    );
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

    const key = syntaxUri(document);
    const cached = this.cache.get(key);
    if (cached?.version === document.version) {
      return cached.promise;
    }

    // 失败时退化为空快照：语法提示不可用不应影响编辑器其他功能。
    const promise = this.controller
      .analyzeSyntax(
        key,
        text,
        document.version,
        document.uri.scheme === 'file' ? document.uri.fsPath : undefined,
      )
      .catch(() => emptySyntaxSnapshot());
    this.cache.set(key, { version: document.version, promise });
    return promise;
  }

  /** 释放 Provider 与缓存 / Release providers and caches. */
  dispose(): void {
    this.cache.clear();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  /** 文档是否属于支持的语言 / Whether the document uses a supported language. */
  private isSupported(document: vscode.TextDocument): boolean {
    return LANGUAGES.includes(document.languageId) || isDtsPath(document.uri.fsPath);
  }
}

/** 悬停：展示完整声明、文档注释、限定名与位置 / Hover with declarations, docs, and locations. */
class CodeAtlasHoverProvider implements vscode.HoverProvider {
  constructor(
    private readonly controller: IndexController,
    private readonly syntax: SyntaxController,
    private readonly reader: DeclarationReader,
  ) {}

  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.Hover | undefined> {
    const lineText = document.lineAt(position.line).text;
    const include = includeDirectiveAt(lineText, position.character);
    if (include) {
      return this.hoverInclude(document, include, position.line, false);
    }
    const headerUnit = headerUnitImportAt(lineText, position.character);
    if (headerUnit) {
      return this.hoverInclude(document, headerUnit, position.line, true);
    }
    const directive = moduleDirectiveAt(lineText, position.character);
    if (directive) {
      return this.hoverModule(document, directive, position.line);
    }

    const wordRange = document.getWordRangeAtPosition(position, /[~A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) {
      return undefined;
    }
    const word = document.getText(wordRange);
    const snapshot = await this.syntax.analyze(document);
    const kinds = kindsForCursor(snapshot, position, isDtsPath(document.uri.fsPath));
    if (kinds && kinds.length === 0) {
      return undefined;
    }
    const linePrefix = lineText.slice(0, wordRange.start.character);
    const scope = qualifierBeforeCursor(linePrefix) ?? undefined;
    const records = dedupeSymbols(
      await this.controller.findDefinitions(
        word,
        document.uri,
        position.line,
        scope,
        kinds,
      ),
      HOVER_LIMIT,
    );
    if (records.length === 0) {
      // 无符号命中时回退到 C++20/26 语法特性说明（contract/reflection/module 等）。
      const feature = snapshot.features.find((item) => containsPosition(item, position));
      if (!feature) {
        return undefined;
      }
      const markdown = safeMarkdown(`**${feature.title}**\n\n${feature.detail}`);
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

    const markdown = safeMarkdown();
    for (const record of records) {
      // DTS 是行级符号，不适用 C/C++ 声明解析。
      const info =
        record.kind === 'dts_node' || record.kind === 'dts_label'
          ? undefined
          : await this.reader.read(record);
      markdown.appendMarkdown(`**${record.kind}** ${inlineCode(record.qualifiedName)}\n\n`);
      const declaration = info?.text ?? record.signature;
      if (declaration) {
        appendSafeCodeBlock(markdown, clampText(declaration, 1200), 'cpp');
      }
      if (info?.docComment) {
        markdown.appendMarkdown(`${sanitizeMarkdownText(info.docComment)}\n\n`);
      }
      const documented = info
        ? info.parameters.filter(
            (parameter) => parameter.name && info.parameterDocs[parameter.name],
          )
        : [];
      if (documented.length > 0) {
        markdown.appendMarkdown('**Parameters**\n\n');
        for (const parameter of documented) {
          markdown.appendMarkdown(
            `- ${inlineCode(parameter.name)} — ${sanitizeMarkdownText(info!.parameterDocs[parameter.name]!)}\n`,
          );
        }
        markdown.appendMarkdown('\n');
      }
      if (record.kind === 'macro') {
        markdown.appendMarkdown('_Macro declaration; not expanded._\n\n');
      }
      const relative = vscode.workspace.asRelativePath(vscode.Uri.parse(record.uri));
      markdown.appendText(`${relative}:${record.line + 1}`);
      if (record.conditional) {
        markdown.appendMarkdown(` _(conditional: ${inlineCode(record.conditionalExpr)})_`);
      }
      markdown.appendMarkdown('\n\n');
    }
    return new vscode.Hover(markdown, wordRange);
  }

  /**
   * include / header-unit 目标悬停。
   * Hover for include and header-unit targets.
   *
   * @param document 当前文档 / Current document.
   * @param directive include 指令 / Include directive.
   * @param line 光标行 / Cursor line.
   * @param headerUnit 是否 header-unit import / Whether this is a header-unit import.
   * @returns 悬停内容 / Hover content.
   */
  private async hoverInclude(
    document: vscode.TextDocument,
    directive: { name: string; quoted: boolean; start: number; end: number },
    line: number,
    headerUnit: boolean,
  ): Promise<vscode.Hover> {
    const markdown = safeMarkdown();
    markdown.appendMarkdown(`**${headerUnit ? 'import header unit' : '#include'}** `);
    markdown.appendText(directive.name);
    markdown.appendMarkdown('\n\n');
    const resolution = await this.controller.resolveIncludeInfo(
      document,
      directive.name,
      directive.quoted,
    );
    if (!resolution) {
      markdown.appendMarkdown('_Index worker is not running._');
    } else if (!resolution.found || !resolution.location) {
      markdown.appendMarkdown(
        '_Not found in configured include paths or index. F12 may still scan quoted includes._',
      );
    } else {
      const relative = vscode.workspace.asRelativePath(
        vscode.Uri.parse(resolution.location.uri),
        false,
      );
      appendSafeCodeBlock(markdown, relative, 'text');
      markdown.appendMarkdown(`Indexed: ${resolution.indexed ? 'yes' : 'no'}\n\n`);
    }
    return new vscode.Hover(
      markdown,
      new vscode.Range(line, directive.start, line, directive.end),
    );
  }

  /**
   * import / module 模块名悬停。
   * Hover for imported or declared module names.
   *
   * @param document 当前文档 / Current document.
   * @param directive 模块指令 / Module directive.
   * @param line 光标行 / Cursor line.
   * @returns 悬停内容 / Hover content.
   */
  private async hoverModule(
    document: vscode.TextDocument,
    directive: { name: string; kind: 'import' | 'module'; start: number; end: number },
    line: number,
  ): Promise<vscode.Hover> {
    const markdown = safeMarkdown();
    markdown.appendMarkdown(
      `**${directive.kind === 'module' ? 'module' : 'import module'}** `,
    );
    markdown.appendText(directive.name);
    markdown.appendMarkdown('\n\n');
    const info = await this.controller.getModuleInfo(directive.name);
    if (info.files.length > 0) {
      markdown.appendMarkdown(`Indexed files: ${info.files.length}\n\n`);
      appendSafeCodeBlock(
        markdown,
        vscode.workspace.asRelativePath(vscode.Uri.parse(info.files[0]!.uri), false),
        'text',
      );
      if (info.imports.length > 0 || info.exports.length > 0) {
        markdown.appendMarkdown(
          `Imports: ${info.imports.length} · Exports: ${info.exports.length}\n\n`,
        );
      }
    } else {
      const resolution = await this.controller.resolveModuleInfo(document, directive.name);
      if (!resolution || !resolution.found || !resolution.location) {
        markdown.appendMarkdown('_Module is not indexed or mapped._');
      } else {
        appendSafeCodeBlock(
          markdown,
          vscode.workspace.asRelativePath(
            vscode.Uri.parse(resolution.location.uri),
            false,
          ),
          'text',
        );
        markdown.appendMarkdown(`Indexed: ${resolution.indexed ? 'yes' : 'no'}\n\n`);
      }
    }
    return new vscode.Hover(
      markdown,
      new vscode.Range(line, directive.start, line, directive.end),
    );
  }
}

/**
 * Signature Help：基于调用点与索引签名展示参数提示。
 * Signature help built from call sites and indexed declarations.
 *
 * 不做重载决议；按索引排序展示最多 3 个候选。
 * No overload resolution; shows up to three ranked candidates.
 */
class CodeAtlasSignatureHelpProvider implements vscode.SignatureHelpProvider {
  constructor(
    private readonly controller: IndexController,
    private readonly syntax: SyntaxController,
    private readonly reader: DeclarationReader,
  ) {}

  async provideSignatureHelp(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    _context: vscode.SignatureHelpContext,
  ): Promise<vscode.SignatureHelp | undefined> {
    const snapshot = await this.syntax.analyze(document);
    const call = findCallAt(snapshot.calls, position);
    let name: string;
    let scope: string;
    let line: number;
    let activeParameter: number;
    if (call) {
      name = call.name;
      scope = call.scope;
      line = call.line;
      activeParameter = argumentIndexAt(call, position);
    } else {
      // 输入 `foo(` 的瞬间语法树通常还没有 call_expression；用文本扫描兜底。
      const textCall = findCallContextAt(document.getText(), document.offsetAt(position));
      if (!textCall) {
        return undefined;
      }
      name = textCall.name;
      scope = textCall.scope;
      line = position.line;
      activeParameter = textCall.activeParameter;
    }
    const records = (
      await this.controller.findDefinitions(
        name,
        document.uri,
        line,
        scope || undefined,
        ['function', 'method'],
      )
    ).filter((record) => record.kind === 'function' || record.kind === 'method');
    if (token.isCancellationRequested) {
      return undefined;
    }

    const signatures: vscode.SignatureInformation[] = [];
    const seen = new Set<string>();
    for (const record of records.slice(0, SIGNATURE_LIMIT)) {
      const info = await this.reader.read(record);
      if (token.isCancellationRequested) {
        return undefined;
      }
      const declaration = info?.text ?? record.signature;
      if (!declaration) {
        continue;
      }
      const label = signatureLabel(declaration);
      if (!label || seen.has(label)) {
        continue;
      }
      seen.add(label);
      const parameters = info?.hasParameterList
        ? info.parameters
        : parseParameterList(declaration, record.name).parameters;
      const signature = new vscode.SignatureInformation(
        label,
        info?.docComment ? safeMarkdown(info.docComment) : undefined,
      );
      signature.parameters = parameters.map((parameter) => {
        const documentation =
          parameter.name && info?.parameterDocs[parameter.name]
            ? safeMarkdown(info.parameterDocs[parameter.name])
            : undefined;
        return new vscode.ParameterInformation(parameter.label, documentation);
      });
      signatures.push(signature);
    }
    if (signatures.length === 0) {
      return undefined;
    }

    const help = new vscode.SignatureHelp();
    help.signatures = signatures;
    help.activeSignature = 0;
    const parameterCount = signatures[0]?.parameters.length ?? 0;
    help.activeParameter =
      parameterCount > 0 ? Math.min(activeParameter, parameterCount - 1) : 0;
    return help;
  }
}

/**
 * 补全：局部变量、成员、模块、include 路径、关键字与全局符号。
 * Completion for locals, members, modules, include paths, keywords, and global symbols.
 *
 * 按上下文分流，用 `sortText` 分组；不做自动 import/include 编辑，也不做类型推导。
 * Context-routed with grouped sort text; no automatic edits or type inference.
 */
class CodeAtlasCompletionProvider implements vscode.CompletionItemProvider {
  constructor(
    private readonly controller: IndexController,
    private readonly syntax: SyntaxController,
  ) {}

  async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.CompletionList | undefined> {
    const lineText = document.lineAt(position.line).text;
    const linePrefix = lineText.slice(0, position.character);

    const include = includeCompletionAt(linePrefix);
    if (include) {
      return this.provideIncludeCompletion(document, position, include, token);
    }
    // 已闭合的 include/header-unit/import 目标内不提供符号补全。
    if (
      includeDirectiveAt(lineText, position.character) ||
      headerUnitImportAt(lineText, position.character) ||
      moduleDirectiveAt(lineText, position.character)
    ) {
      return undefined;
    }
    const importContext = importCompletionAt(linePrefix);
    if (importContext) {
      return this.provideModuleNameCompletion(document, position, importContext, token);
    }
    const member = memberCompletionAt(linePrefix);
    if (member) {
      return this.provideMemberCompletion(document, position, member, token);
    }
    return this.provideDefaultCompletion(document, position, linePrefix, token);
  }

  /**
   * include 路径候选：目录带 `/`，文件只保留源码/头文件扩展名。
   * Include-path candidates; directories end with `/`.
   *
   * @param document 当前文档 / Current document.
   * @param position 光标位置 / Cursor position.
   * @param context 未闭合 include 上下文 / Unclosed include context.
   * @param token 取消标记 / Cancellation token.
   * @returns 补全列表 / Completion list.
   */
  private async provideIncludeCompletion(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: { quoted: boolean; prefix: string; start: number },
    token: vscode.CancellationToken,
  ): Promise<vscode.CompletionList | undefined> {
    const entries = await this.controller.includeCompletion(
      document,
      context.prefix,
      context.quoted,
    );
    if (token.isCancellationRequested) {
      return undefined;
    }
    const range = new vscode.Range(
      position.line,
      context.start,
      position.line,
      position.character,
    );
    const items = entries.map((entry, index) => {
      const item = new vscode.CompletionItem(
        entry.name,
        entry.directory ? vscode.CompletionItemKind.Folder : vscode.CompletionItemKind.File,
      );
      item.detail = entry.directory ? 'include directory' : 'include file';
      item.filterText = entry.name;
      item.insertText = entry.name;
      item.range = range;
      item.sortText = groupSort(GROUP.INCLUDE, index);
      return item;
    });
    return items.length > 0 ? new vscode.CompletionList(items, false) : undefined;
  }

  /**
   * import 模块名候选。
   * Module-name candidates for `import`.
   *
   * @param document 当前文档 / Current document.
   * @param position 光标位置 / Cursor position.
   * @param context 未闭合 import 上下文 / Unclosed import context.
   * @param token 取消标记 / Cancellation token.
   * @returns 补全列表 / Completion list.
   */
  private async provideModuleNameCompletion(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: { prefix: string; start: number },
    token: vscode.CancellationToken,
  ): Promise<vscode.CompletionList | undefined> {
    const modules = await this.controller.listModules(500);
    if (token.isCancellationRequested) {
      return undefined;
    }
    const scored = modules
      .map((module) => ({
        module,
        score: matchCompletionScore(module.name, context.prefix),
      }))
      .filter((entry) => entry.score > 0)
      .sort(
        (left, right) =>
          right.score - left.score || left.module.name.localeCompare(right.module.name),
      )
      .slice(0, COMPLETION_LIMIT);
    const range = new vscode.Range(
      position.line,
      context.start,
      position.line,
      position.character,
    );
    const items = scored.map(({ module }, index) => {
      const item = new vscode.CompletionItem(module.name, vscode.CompletionItemKind.Module);
      item.detail = `module · ${module.files} file${module.files === 1 ? '' : 's'}`;
      item.documentation = safeMarkdown(`Imported module ${inlineCode(module.name)}.`);
      item.filterText = module.name;
      item.insertText = module.name;
      item.range = range;
      item.sortText = groupSort(GROUP.MODULE, index);
      return item;
    });
    return items.length > 0 ? new vscode.CompletionList(items, false) : undefined;
  }

  /**
   * 成员候选：由局部变量类型或 `this` 所在类型查询成员。
   * Member candidates from the local's type hint or the enclosing type of `this`.
   *
   * @param document 当前文档 / Current document.
   * @param position 光标位置 / Cursor position.
   * @param member 成员访问上下文 / Member-access context.
   * @param token 取消标记 / Cancellation token.
   * @returns 补全列表 / Completion list.
   */
  private async provideMemberCompletion(
    document: vscode.TextDocument,
    position: vscode.Position,
    member: {
      receiver: string;
      access: 'arrow' | 'dot';
      prefix: string;
      start: number;
    },
    token: vscode.CancellationToken,
  ): Promise<vscode.CompletionList | undefined> {
    const records = await this.memberCandidates(document, position, member.receiver);
    if (token.isCancellationRequested) {
      return undefined;
    }
    const scored = records
      .map((record) => ({ record, score: matchCompletionScore(record.name, member.prefix) }))
      .filter((entry) => entry.score > 0)
      .sort(
        (left, right) =>
          right.score - left.score || left.record.name.localeCompare(right.record.name),
      );
    const range = new vscode.Range(
      position.line,
      member.start,
      position.line,
      position.character,
    );
    const seen = new Set<string>();
    const items: vscode.CompletionItem[] = [];
    for (const { record } of scored) {
      if (seen.has(record.name)) {
        continue;
      }
      seen.add(record.name);
      const item = toCompletionItem(record, GROUP.MEMBER, items.length, 'member');
      item.range = range;
      items.push(item);
      if (items.length >= COMPLETION_LIMIT) {
        break;
      }
    }
    return items.length > 0 ? new vscode.CompletionList(items, false) : undefined;
  }

  /**
   * 普通补全：局部变量、模块导出、关键字/片段与全局符号。
   * Default completion: locals, module exports, keywords/snippets, and global symbols.
   *
   * @param document 当前文档 / Current document.
   * @param position 光标位置 / Cursor position.
   * @param linePrefix 光标前行文本 / Line text before the cursor.
   * @param token 取消标记 / Cancellation token.
   * @returns 补全列表 / Completion list.
   */
  private async provideDefaultCompletion(
    document: vscode.TextDocument,
    position: vscode.Position,
    linePrefix: string,
    token: vscode.CancellationToken,
  ): Promise<vscode.CompletionList | undefined> {
    const wordRange = document.getWordRangeAtPosition(position, /[A-Za-z_][A-Za-z0-9_]*/);
    const prefix = wordRange ? document.getText(wordRange) : '';
    const scope = moduleScopeAt(linePrefix);
    const range = wordRange ?? new vscode.Range(position, position);
    const items: vscode.CompletionItem[] = [];
    const seen = new Set<string>();
    const push = (item: vscode.CompletionItem): void => {
      if (seen.has(item.label.toString())) {
        return;
      }
      seen.add(item.label.toString());
      items.push(item);
    };

    const snapshot = await this.syntax.analyze(document);
    if (token.isCancellationRequested) {
      return undefined;
    }
    const locals = visibleLocalsAt(snapshot.locals, position.line, position.character)
      .map((local) => ({ local, score: matchCompletionScore(local.name, prefix) }))
      .filter((entry) => entry.score > 0)
      .sort(
        (left, right) =>
          right.score - left.score ||
          Number(right.local.kind === 'parameter') -
            Number(left.local.kind === 'parameter') ||
          left.local.name.localeCompare(right.local.name),
      );
    for (const { local } of locals) {
      const item = new vscode.CompletionItem(local.name, vscode.CompletionItemKind.Variable);
      item.detail = `${local.kind} · ${local.typeText || 'auto'}`;
      item.documentation = safeMarkdown(
        inlineCode(`${local.typeText || 'auto'} ${local.name}`),
      );
      item.filterText = local.name;
      item.range = range;
      item.sortText = groupSort(GROUP.LOCAL, items.length);
      push(item);
      if (items.length >= COMPLETION_LIMIT) {
        return new vscode.CompletionList(items, false);
      }
    }

    const imported = parseImportedModules(document.getText());
    if (imported.length > 0 && (prefix.length > 0 || scope)) {
      const moduleSymbols = await this.controller.moduleExports(imported);
      if (token.isCancellationRequested) {
        return undefined;
      }
      const scored = moduleSymbols
        .filter(
          (record) =>
            !scope ||
            record.scope === scope ||
            record.qualifiedName.startsWith(`${scope}::`),
        )
        .map((record) => ({
          record,
          score: matchCompletionScore(record.name, prefix),
        }))
        .filter((entry) => entry.score > 0)
        .sort(
          (left, right) =>
            right.score - left.score || left.record.name.localeCompare(right.record.name),
        );
      for (const { record } of scored) {
        const item = toCompletionItem(record, GROUP.MODULE_EXPORT, items.length, 'module export');
        item.range = range;
        push(item);
        if (items.length >= COMPLETION_LIMIT) {
          return new vscode.CompletionList(items, false);
        }
      }
    }

    if (prefix.length > 0) {
      // 片段先入，同名关键字被去重；关闭片段时仍保留关键字。
      if (isCompletionSnippetsEnabled()) {
        for (const snippet of COMPLETION_SNIPPETS) {
          if (matchCompletionScore(snippet.label, prefix) <= 0) {
            continue;
          }
          const item = new vscode.CompletionItem(
            snippet.label,
            vscode.CompletionItemKind.Snippet,
          );
          item.insertText = new vscode.SnippetString(snippet.insertText);
          item.detail = snippet.detail;
          item.filterText = snippet.label;
          item.range = range;
          item.sortText = groupSort(GROUP.SNIPPET, items.length);
          push(item);
        }
      }
      for (const keyword of COMPLETION_KEYWORDS) {
        if (matchCompletionScore(keyword, prefix) <= 0) {
          continue;
        }
        const item = new vscode.CompletionItem(keyword, vscode.CompletionItemKind.Keyword);
        item.detail = 'keyword';
        item.filterText = keyword;
        item.range = range;
        item.sortText = groupSort(GROUP.KEYWORD, items.length);
        push(item);
        if (items.length >= COMPLETION_LIMIT) {
          break;
        }
      }
    }

    // 全局候选仍走 FTS 前缀查询；Prefix>=2 才发起，避免一次命中整库。
    if (prefix.length >= 2 || (scope && prefix.length >= 1)) {
      const records = await this.controller.search(prefix, document.uri, position.line);
      if (token.isCancellationRequested) {
        return undefined;
      }
      for (const record of records) {
        const item = toCompletionItem(record, GROUP.GLOBAL, items.length);
        item.range = range;
        push(item);
        if (items.length >= COMPLETION_LIMIT) {
          break;
        }
      }
    }

    items.sort((left, right) => String(left.sortText).localeCompare(String(right.sortText)));
    return items.length > 0
      ? new vscode.CompletionList(items.slice(0, COMPLETION_LIMIT), false)
      : undefined;
  }

  /**
   * 查询成员候选：已知类型优先，未知类型回退当前文件成员。
   * Resolve member candidates, falling back to members of the current file.
   *
   * @param document 当前文档 / Current document.
   * @param position 光标位置 / Cursor position.
   * @param receiver 接收者 / Receiver.
   * @returns 成员符号 / Member symbols.
   */
  private async memberCandidates(
    document: vscode.TextDocument,
    position: vscode.Position,
    receiver: string,
  ): Promise<SymbolRecord[]> {
    let fileSymbols: SymbolRecord[] | undefined;
    const loadFileSymbols = async (): Promise<SymbolRecord[]> => {
      fileSymbols ??= await this.controller.getSymbolsByFile(document.uri);
      return fileSymbols;
    };

    let scope: string | undefined;
    if (receiver === 'this') {
      scope = enclosingContainer(await loadFileSymbols(), position.line)?.qualifiedName;
    } else {
      const snapshot = await this.syntax.analyze(document);
      scope = visibleLocalsAt(snapshot.locals, position.line, position.character).find(
        (local) => local.name === receiver,
      )?.typeName;
    }
    if (scope) {
      const members = await this.controller.listMembers(scope, 500);
      if (members.length > 0) {
        return members;
      }
    }
    return (await loadFileSymbols()).filter(
      (record) =>
        record.kind === 'field' || record.kind === 'method' || record.kind === 'enumerator',
    );
  }
}

/** 当前文件大纲 / Document symbols for the built-in Outline view. */
class CodeAtlasDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  constructor(private readonly controller: IndexController) {}

  async provideDocumentSymbols(document: vscode.TextDocument): Promise<vscode.DocumentSymbol[]> {
    const records = await this.controller.getSymbolsByFile(document.uri);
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
class CodeAtlasSemanticTokensProvider
  implements vscode.DocumentSemanticTokensProvider, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeSemanticTokens = this.changed.event;

  constructor(private readonly syntax: SyntaxController) {}

  async provideDocumentSemanticTokens(document: vscode.TextDocument): Promise<vscode.SemanticTokens> {
    if (!isSemanticHighlightingEnabled()) {
      return new vscode.SemanticTokens(new Uint32Array());
    }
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

  /** 配置变化后请求 VS Code 重新拉取 token / Request a refresh after a settings change. */
  refresh(): void {
    this.changed.fire();
  }

  /** 释放事件发射器 / Dispose the event emitter. */
  dispose(): void {
    this.changed.dispose();
  }
}

/** 判断位置是否落在语法特性范围内 / Whether a position lies inside a syntax feature range. */
function containsPosition(feature: SyntaxFeatureInfo, position: vscode.Position): boolean {  const afterStart =
    position.line > feature.startLine ||
    (position.line === feature.startLine && position.character >= feature.startCharacter);
  const beforeEnd =
    position.line < feature.endLine ||
    (position.line === feature.endLine && position.character <= feature.endCharacter);
  return afterStart && beforeEnd;
}

/** 比较两个 0-based 位置 / Compare two 0-based positions. */
function comparePosition(
  leftLine: number,
  leftCharacter: number,
  rightLine: number,
  rightCharacter: number,
): number {
  return leftLine - rightLine || leftCharacter - rightCharacter;
}

/**
 * 找到包含光标的调用点，嵌套时取最小参数范围。
 * Find the call site containing the cursor, preferring the innermost one.
 *
 * @param calls 调用点 / Call sites.
 * @param position 光标位置 / Cursor position.
 * @returns 调用点；光标不在参数列表内时 undefined / Call site, or undefined.
 */
function findCallAt(calls: readonly CallSite[], position: vscode.Position): CallSite | undefined {
  let best: CallSite | undefined;
  for (const call of calls) {
    if (
      comparePosition(
        position.line,
        position.character,
        call.argumentsStartLine,
        call.argumentsStartCharacter,
      ) < 0 ||
      comparePosition(
        position.line,
        position.character,
        call.argumentsEndLine,
        call.argumentsEndCharacter,
      ) >= 0
    ) {
      continue;
    }
    if (!best) {
      best = call;
      continue;
    }
    const start = comparePosition(
      call.argumentsStartLine,
      call.argumentsStartCharacter,
      best.argumentsStartLine,
      best.argumentsStartCharacter,
    );
    const end = comparePosition(
      call.argumentsEndLine,
      call.argumentsEndCharacter,
      best.argumentsEndLine,
      best.argumentsEndCharacter,
    );
    if (start > 0 || (start === 0 && end < 0)) {
      best = call;
    }
  }
  return best;
}

/**
 * 计算光标对应的实参序号。
 * Compute the active argument index at the cursor.
 *
 * @param call 调用点 / Call site.
 * @param position 光标位置 / Cursor position.
 * @returns 0-based 实参序号 / 0-based argument index.
 */
function argumentIndexAt(call: CallSite, position: vscode.Position): number {
  for (let index = 0; index < call.arguments.length; index++) {
    const argument = call.arguments[index]!;
    const afterStart =
      comparePosition(
        position.line,
        position.character,
        argument.startLine,
        argument.startCharacter,
      ) >= 0;
    const beforeEnd =
      comparePosition(
        position.line,
        position.character,
        argument.endLine,
        argument.endCharacter,
      ) <= 0;
    if (afterStart && beforeEnd) {
      return index;
    }
  }
  let completed = 0;
  for (const argument of call.arguments) {
    if (
      comparePosition(
        argument.startLine,
        argument.startCharacter,
        position.line,
        position.character,
      ) < 0
    ) {
      completed++;
    }
  }
  return call.arguments.length === 0
    ? 0
    : Math.min(completed, call.arguments.length - 1);
}

/**
 * 把声明文本压缩成单行签名标签。
 * Collapse declaration text into a single-line signature label.
 *
 * @param text 声明文本 / Declaration text.
 * @returns 签名标签 / Signature label.
 */
function signatureLabel(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)\s*/g, ')')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s*;\s*$/g, '')
    .trim()
    .slice(0, SIGNATURE_MAX_LENGTH);
}

/**
 * 按位置去重并截取符号候选。
 * De-duplicate symbols by location and apply a cap.
 *
 * @param records 候选 / Candidates.
 * @param limit 上限 / Maximum count.
 * @returns 去重后的候选 / De-duplicated candidates.
 */
function dedupeSymbols(records: readonly SymbolRecord[], limit: number): SymbolRecord[] {
  const seen = new Set<string>();
  const result: SymbolRecord[] = [];
  for (const record of records) {
    const key = `${record.uri}#${record.line}:${record.character}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(record);
    if (result.length >= limit) {
      break;
    }
  }
  return result;
}

/**
 * 截断过长文本。
 * Clamp overlong text.
 *
 * @param text 文本 / Text.
 * @param max 最大长度 / Maximum length.
 * @returns 截断后的文本 / Clamped text.
 */
function clampText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 构造补全分组排序键 / Build a grouped completion sort key. */
function groupSort(group: string, rank: number): string {
  return `${group}${Math.min(rank, 9999).toString().padStart(4, '0')}`;
}

/**
 * 找到包含光标的最内层类型定义。
 * Find the innermost class/struct/union containing the cursor line.
 *
 * @param records 当前文件符号 / Symbols of the current file.
 * @param line 光标行（0-based）/ 0-based cursor line.
 * @returns 容器类型；不在类型内时为 undefined / Enclosing type, or undefined.
 */
function enclosingContainer(
  records: readonly SymbolRecord[],
  line: number,
): SymbolRecord | undefined {
  let best: SymbolRecord | undefined;
  for (const record of records) {
    if (record.kind !== 'class' && record.kind !== 'struct' && record.kind !== 'union') {
      continue;
    }
    if (record.line > line || record.rangeEndLine < line) {
      continue;
    }
    if (!best || record.line > best.line) {
      best = record;
    }
  }
  return best;
}

/** 构造补全项 / Build a completion item from a symbol record. */
function toCompletionItem(
  record: SymbolRecord,
  group: string,
  rank: number,
  detailPrefix?: string,
): vscode.CompletionItem {
  const item = new vscode.CompletionItem(record.name, toCompletionItemKind(record.kind));
  const detail = record.signature || record.qualifiedName;
  item.detail = detailPrefix ? `${detailPrefix} · ${detail}` : detail;
  item.documentation = safeMarkdown(
    `**${record.kind}** ${inlineCode(record.qualifiedName)}\n\n${
      record.conditional ? `conditional: ${inlineCode(record.conditionalExpr)}` : ''
    }`,
  );
  item.filterText = record.name;
  // 组号 + 组内序号，保持同一来源的候选顺序。
  item.sortText = groupSort(group, rank);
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
    case 'dts_node':
      return vscode.CompletionItemKind.Struct;
    case 'dts_label':
      return vscode.CompletionItemKind.Constant;
    default:
      return vscode.CompletionItemKind.Text;
  }
}

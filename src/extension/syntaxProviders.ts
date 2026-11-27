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
import { parseParameterList } from '../core/declaration';
import { headerUnitImportAt, includeDirectiveAt, moduleDirectiveAt } from '../core/directives';
import { moduleScopeAt, parseImportedModules } from '../core/modules';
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
import { isSemanticHighlightingEnabled } from './config';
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
        new CodeAtlasCompletionProvider(controller),
        ':',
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
    for (const record of records) {
      // DTS 是行级符号，不适用 C/C++ 声明解析。
      const info =
        record.kind === 'dts_node' || record.kind === 'dts_label'
          ? undefined
          : await this.reader.read(record);
      markdown.appendMarkdown(`**${record.kind}** \`${record.qualifiedName}\`\n\n`);
      const declaration = info?.text ?? record.signature;
      if (declaration) {
        markdown.appendCodeblock(clampText(declaration, 1200), 'cpp');
      }
      if (info?.docComment) {
        markdown.appendMarkdown(`${info.docComment}\n\n`);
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
            `- \`${parameter.name}\` — ${info!.parameterDocs[parameter.name]}\n`,
          );
        }
        markdown.appendMarkdown('\n');
      }
      if (record.kind === 'macro') {
        markdown.appendMarkdown('_Macro declaration; not expanded._\n\n');
      }
      const relative = vscode.workspace.asRelativePath(vscode.Uri.parse(record.uri));
      const condition = record.conditional
        ? ` _(conditional: \`${record.conditionalExpr}\`)_`
        : '';
      markdown.appendMarkdown(`${relative}:${record.line + 1}${condition}\n\n`);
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
    const markdown = new vscode.MarkdownString();
    markdown.appendMarkdown(
      `**${headerUnit ? 'import header unit' : '#include'}** \`${directive.name}\`\n\n`,
    );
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
      markdown.appendCodeblock(relative, 'text');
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
    const markdown = new vscode.MarkdownString();
    markdown.appendMarkdown(
      `**${directive.kind === 'module' ? 'module' : 'import module'}** \`${directive.name}\`\n\n`,
    );
    const info = await this.controller.getModuleInfo(directive.name);
    if (info.files.length > 0) {
      markdown.appendMarkdown(`Indexed files: ${info.files.length}\n\n`);
      markdown.appendCodeblock(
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
        markdown.appendCodeblock(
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
        info?.docComment ? new vscode.MarkdownString(info.docComment) : undefined,
      );
      signature.parameters = parameters.map((parameter) => {
        const documentation =
          parameter.name && info?.parameterDocs[parameter.name]
            ? info.parameterDocs[parameter.name]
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
        ? await this.controller.search(prefix, document.uri, position.line)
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
function containsPosition(feature: SyntaxFeatureInfo, position: vscode.Position): boolean {
  const afterStart =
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
    case 'dts_node':
      return vscode.CompletionItemKind.Struct;
    case 'dts_label':
      return vscode.CompletionItemKind.Constant;
    default:
      return vscode.CompletionItemKind.Text;
  }
}

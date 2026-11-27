/**
 * @file VS Code Provider：全局符号搜索与定义跳转。
 * VS Code providers for workspace symbol search and go-to-definition.
 *
 * 职责 / Responsibilities:
 * - 把 Worker 返回的 SymbolRecord 映射为 VS Code SymbolInformation/Location。
 * - 从光标处提取名字并发起候选查询。
 * 边界 / Boundaries:
 * - 不访问数据库，不实现排序；排序在索引层完成。
 */

import * as vscode from 'vscode';
import type { CallRange } from '../core/calls';
import { containsLocation, isSameLocation, selectDefinitionCandidates } from '../core/definitions';
import { headerUnitImportAt, includeDirectiveAt, moduleDirectiveAt } from '../core/directives';
import { findVisibleLocal, memberAccessBefore, memberTypeHintFromMacro } from '../core/locals';
import type { LocalVariable } from '../core/locals';
import { qualifierBeforeCursor } from '../core/scopes';
import type { SourceLocation, SymbolKind, SymbolRecord } from '../core/types';
import type { SyntaxSnapshot } from '../core/syntax';
import { canonicalFileUri } from '../core/uri';
import { IndexController } from './controller';

/**
 * 注册全部 Provider。
 * Register all providers.
 *
 * 只注册 C/C++/Objective-C/Objective-C++ 四种语言：它们共享同一套
 * Tree-sitter C++ 语法，注册过多语言会让 Provider 在无关文件中被调用。
 * Only languages handled by the C++ grammar are registered.
 *
 * @param context 扩展上下文，用于自动释放 / Extension context for disposal.
 * @param controller 索引控制器 / Index controller.
 */
export function registerProviders(context: vscode.ExtensionContext, controller: IndexController): void {
  context.subscriptions.push(
    vscode.languages.registerWorkspaceSymbolProvider(new CodeAtlasWorkspaceSymbolProvider(controller)),
    vscode.languages.registerDefinitionProvider(
      [
        { language: 'c' },
        { language: 'cpp' },
        { language: 'objective-c' },
        { language: 'objective-cpp' },
        // dts/dtsi 没有稳定的 language id，按路径模式注册。
        { scheme: 'file', pattern: '**/*.{dts,dtsi}' },
      ],
      new CodeAtlasDefinitionProvider(controller),
    ),
    vscode.languages.registerReferenceProvider(
      [
        { language: 'c' },
        { language: 'cpp' },
        { language: 'objective-c' },
        { language: 'objective-cpp' },
      ],
      new CodeAtlasReferenceProvider(controller),
    ),
    vscode.languages.registerCallHierarchyProvider(
      [
        { language: 'c' },
        { language: 'cpp' },
        { language: 'objective-c' },
        { language: 'objective-cpp' },
      ],
      new CodeAtlasCallHierarchyProvider(controller),
    ),
  );
}

/**
 * 引用查找（Shift+F12）。
 * Reference lookup for Shift+F12.
 *
 * 只返回调用与取地址位置：候选文件是声明文件本身与直接 include 它的文件，
 * 不做全量引用表，也不把注释/字符串里的同名文本算进来。
 * Only call sites and address-of uses are returned, from the declaring file and its includers.
 */
class CodeAtlasReferenceProvider implements vscode.ReferenceProvider {
  constructor(private readonly controller: IndexController) {}

  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location[]> {
    const wordRange = document.getWordRangeAtPosition(position, /[~A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) {
      return [];
    }
    const word = document.getText(wordRange);
    const currentUri = canonicalFileUri(document.uri.fsPath);
    const records = await this.controller.findDefinitions(
      word,
      document.uri,
      position.line,
    );
    if (token.isCancellationRequested || records.length === 0) {
      return [];
    }
    // 光标在声明上时，声明记录本身就是目标；否则挑选排序最靠前的可见候选。
    const self = records.find(
      (record) =>
        isSameLocation(record, currentUri, wordRange.start.line, wordRange.start.character) ||
        containsLocation(record, currentUri, wordRange.start.line, wordRange.start.character),
    );
    const target =
      self ?? selectDefinitionCandidates(records, undefined, currentUri)[0] ?? records[0];
    if (!target) {
      return [];
    }
    const references = await this.controller.findReferences(word, target.uri, target.fileLocal);
    if (token.isCancellationRequested) {
      return [];
    }
    const locations = references.map(
      (reference) =>
        new vscode.Location(
          vscode.Uri.parse(reference.uri),
          new vscode.Position(reference.line, reference.character),
        ),
    );
    if (context.includeDeclaration) {
      locations.unshift(
        new vscode.Location(
          vscode.Uri.parse(target.uri),
          new vscode.Range(target.line, target.character, target.endLine, target.endCharacter),
        ),
      );
    }
    return locations;
  }
}

/**
 * 调用层级（Call Hierarchy）。
 * Call hierarchy provider.
 *
 * 入边复用引用扫描的候选文件（声明文件 + 直接 includer）；出边只扫定义文件。
 * 侧边栏树与 Peek 浮层由 VS Code 用同一组回调渲染，无需额外 UI。
 * Incoming reuses reference candidates; outgoing scans the definition file only.
 */
class CodeAtlasCallHierarchyProvider implements vscode.CallHierarchyProvider {
  constructor(private readonly controller: IndexController) {}

  async prepareCallHierarchy(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyItem[] | undefined> {
    const wordRange = document.getWordRangeAtPosition(position, /[~A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) {
      return undefined;
    }
    const word = document.getText(wordRange);
    const records = await this.controller.findDefinitions(word, document.uri, position.line);
    if (token.isCancellationRequested || records.length === 0) {
      return undefined;
    }
    const currentUri = canonicalFileUri(document.uri.fsPath);
    const self = records.find(
      (record) =>
        isSameLocation(record, currentUri, wordRange.start.line, wordRange.start.character) ||
        containsLocation(record, currentUri, wordRange.start.line, wordRange.start.character),
    );
    const target = self ?? selectDefinitionCandidates(records, undefined, currentUri)[0] ?? records[0];
    if (!target) {
      return undefined;
    }
    return [
      new vscode.CallHierarchyItem(
        toSymbolKind(target.kind),
        target.name,
        target.qualifiedName,
        vscode.Uri.parse(target.uri),
        new vscode.Range(
          target.line,
          target.character,
          target.rangeEndLine,
          target.rangeEndCharacter,
        ),
        new vscode.Range(target.line, target.character, target.endLine, target.endCharacter),
      ),
    ];
  }

  async provideCallHierarchyIncomingCalls(
    item: vscode.CallHierarchyItem,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyIncomingCall[]> {
    // item 里没有 fileLocal，按 item 的声明位置重新查一次。
    const itemUri = vscode.Uri.parse(item.uri.toString());
    const records = await this.controller.findDefinitions(
      item.name,
      itemUri,
      item.selectionRange.start.line,
    );
    const target =
      records.find(
        (record) =>
          record.uri === item.uri.toString() && record.line === item.selectionRange.start.line,
      ) ?? records[0];
    const calls = await this.controller.incomingCalls(
      item.name,
      item.uri.toString(),
      target?.fileLocal === true,
    );
    if (token.isCancellationRequested) {
      return [];
    }
    return calls.map((call) => ({
      from: new vscode.CallHierarchyItem(
        vscode.SymbolKind.Function,
        call.callerName,
        '',
        vscode.Uri.parse(call.callerUri),
        toRange(call.callerRange),
        toRange(call.callerSelection),
      ),
      fromRanges: call.callRanges.map(toRange),
    }));
  }

  async provideCallHierarchyOutgoingCalls(
    item: vscode.CallHierarchyItem,
    token: vscode.CancellationToken,
  ): Promise<vscode.CallHierarchyOutgoingCall[]> {
    const calls = await this.controller.outgoingCalls(
      item.name,
      item.uri.toString(),
      item.range.start.line,
      item.range.end.line,
    );
    if (token.isCancellationRequested) {
      return [];
    }
    return calls.map((call) => ({
      to: new vscode.CallHierarchyItem(
        toSymbolKind(call.calleeKind),
        call.calleeName,
        '',
        vscode.Uri.parse(call.calleeUri),
        toRange(call.calleeRange),
        toRange(call.calleeSelection),
      ),
      fromRanges: call.callRanges.map(toRange),
    }));
  }
}

/**
 * 调用层级范围转换。
 * Convert a call-hierarchy range payload.
 *
 * @param range 0-based 范围 / 0-based range.
 * @returns VS Code 范围 / VS Code range.
 */
function toRange(range: CallRange): vscode.Range {
  return new vscode.Range(range.line, range.character, range.endLine, range.endCharacter);
}

/**
 * 全局符号搜索。
 * Workspace symbol provider.
 *
 * 查询直接交给 Worker 的 FTS5；这里不做二次过滤或排序，
 * 保证所有视图看到同一套候选顺序。
 * Search and ordering are delegated to the worker so all views stay consistent.
 */
class CodeAtlasWorkspaceSymbolProvider implements vscode.WorkspaceSymbolProvider {
  constructor(private readonly controller: IndexController) {}

  async provideWorkspaceSymbols(
    query: string,
    token: vscode.CancellationToken,
  ): Promise<vscode.SymbolInformation[]> {
    // Ctrl/Cmd+T 没有 Webview 可用；用活动编辑器提供同文件/行偏好。
    // Use the active editor so workspace-symbol search shares the same context bias.
    const editor = vscode.window.activeTextEditor;
    const records = await this.controller.search(
      query,
      editor?.document.uri,
      editor?.selection.active.line,
    );
    // Worker 请求本身不可取消；只能在返回后丢弃结果，避免已取消的视图再渲染。
    if (token.isCancellationRequested) {
      return [];
    }
    return records.map(toSymbolInformation);
  }
}

/**
 * 定义跳转。
 * Definition provider.
 *
 * 先用语义标记给符号种类排序偏好（类型/函数/变量/宏等），再只返回最佳位置：
 * 多个 Location 会触发 VS Code 的选择框，而用户期望 Ctrl+Click 直接跳转。
 * 种类只影响排序而不做硬过滤：语法高亮的分类可能出错，硬过滤会造成“不跳”。
 * The syntax context only biases ranking; hard kind filters caused missing jumps.
 */
class CodeAtlasDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private readonly controller: IndexController) {}

  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location[]> {
    // `#include` 与 `import/module` 不是符号名；必须在普通标识符查询之前处理，
    // 否则 include 目标会落到同名变量，import 模块名会落到无关符号。
    const lineText = document.lineAt(position.line).text;
    const include = includeDirectiveAt(lineText, position.character);
    if (include) {
      const target = await this.controller.resolveInclude(document, include.name, include.quoted);
      return target && !token.isCancellationRequested ? [toLocation(target)] : [];
    }
    const headerUnit = headerUnitImportAt(lineText, position.character);
    if (headerUnit) {
      const target = await this.controller.resolveInclude(document, headerUnit.name, headerUnit.quoted);
      return target && !token.isCancellationRequested ? [toLocation(target)] : [];
    }
    const directive = moduleDirectiveAt(lineText, position.character);
    if (directive) {
      const target = await this.controller.resolveModule(document, directive.name);
      return target && !token.isCancellationRequested ? [toLocation(target)] : [];
    }

    // 默认 word pattern 不包含 `~`，析构函数会只取到名字部分；
    // 这里显式允许 `~` 和前导下划线，保证 `~Foo`/`_impl` 能整体匹配。
    const wordRange = document.getWordRangeAtPosition(position, /[~A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) {
      return [];
    }
    const word = document.getText(wordRange);
    // 局部符号与语义标记来自同一次解析，避免为一次 F12 解析两遍文档。
    const analysis = await this.controller.analyzeSyntax(
      canonicalFileUri(document.uri.fsPath),
      document.getText(),
      document.version,
      document.uri.scheme === 'file' ? document.uri.fsPath : undefined,
    );
    let preferredKinds = kindsForCursor(analysis, position, isDtsDocument(document));
    if (preferredKinds && preferredKinds.length === 0) {
      // 注释、字符串、关键字等位置不应跳转；这与“语法分类出错”不同。
      return [];
    }
    const linePrefix = document.lineAt(position.line).text.slice(0, wordRange.start.character);
    const scope = qualifierBeforeCursor(linePrefix) ?? undefined;

    // 局部变量与参数优先：C 里同名全局/字段极常见，跳到全局几乎总是错的。
    // 局部符号只在本文件有效，因此直接返回声明位置，不再查询索引。
    const locals = analysis.locals ?? [];
    const local = findVisibleLocal(locals, word, position.line, position.character);
    if (
      local &&
      !(local.line === wordRange.start.line && local.character === wordRange.start.character)
    ) {
      return [
        new vscode.Location(
          document.uri,
          new vscode.Range(local.line, local.character, local.endLine, local.endCharacter),
        ),
      ];
    }

    // 成员访问与 container_of/offsetof 只能推断出“成员所属类型”，
    // 作为软偏好交给索引层，推断错误时仍会落到其他同名候选。
    const preferredScopes = memberTypeHint(document, position, linePrefix, locals);
    if (preferredScopes.length > 0 && (!preferredKinds || preferredKinds.length === 0)) {
      preferredKinds = MEMBER_KINDS;
    }
    const records = await this.controller.findDefinitions(
      word,
      document.uri,
      position.line,
      scope,
      preferredKinds,
      preferredScopes,
    );
    if (token.isCancellationRequested) {
      return [];
    }
    if (records.length === 0) {
      // 索引里没有时，再顺着当前文件的 include/import 闭包找一次；
      // 这样 <stdio.h> 里的 printf 不必先点开头文件就能 F12。
      const fallback = await this.controller.findDefinitionInIncludes(word, document, scope);
      if (!fallback || token.isCancellationRequested) {
        return [];
      }
      const fallbackUri = canonicalFileUri(document.uri.fsPath);
      if (
        fallback.uri === fallbackUri &&
        fallback.line === wordRange.start.line &&
        fallback.character === wordRange.start.character
      ) {
        return [];
      }
      return [
        new vscode.Location(
          vscode.Uri.parse(fallback.uri),
          new vscode.Range(
            fallback.line,
            fallback.character,
            fallback.endLine,
            fallback.endCharacter,
          ),
        ),
      ];
    }
    const currentUri = canonicalFileUri(document.uri.fsPath);
    const currentStart = wordRange.start;
    const self = records.find(
      (record) =>
        isSameLocation(record, currentUri, currentStart.line, currentStart.character) ||
        containsLocation(record, currentUri, currentStart.line, currentStart.character),
    );
    const candidates = selectDefinitionCandidates(records, self, currentUri);
    if (candidates.length === 0) {
      return [];
    }
    // 只返回最佳候选：返回多个 Location 会让 VS Code 弹选择框，而不是直接跳转。
    // 需要浏览全部候选时使用工作区符号搜索。
    const best = candidates[0]!;
    // 自身位置不应作为“跳转成功”；否则编辑器看起来毫无反应。
    if (
      best.uri === currentUri &&
      best.line === currentStart.line &&
      best.character === currentStart.character
    ) {
      return [];
    }
    return [
      new vscode.Location(
        vscode.Uri.parse(best.uri),
        new vscode.Range(best.line, best.character, best.endLine, best.endCharacter),
      ),
    ];
  }
}

/** 类型上下文可匹配的符号种类 / Symbol kinds matching a type context. */
const TYPE_KINDS: SymbolKind[] = ['class', 'struct', 'union', 'enum', 'type_alias', 'concept'];

/** 成员访问可匹配的符号种类 / Symbol kinds matching a member access. */
const MEMBER_KINDS: SymbolKind[] = ['field', 'method', 'variable'];

/**
 * 用语义标记判断光标处应匹配哪些符号种类。
 * Use semantic tokens to decide which symbol kinds the cursor context allows.
 *
 * 基类名、类型标注会被分类为 type/class/struct/enum；变量名则优先变量与字段，
 * 避免同名变量抢占类/函数定义。返回值只用于排序，不做硬过滤。
 * 无法判断时返回 undefined；空数组表示注释/字符串等不应跳转的位置。
 * Kinds bias ranking only; [] means the position is not navigable.
 *
 * @param snapshot 当前文档的语法快照 / Syntax snapshot of the current document.
 * @param position 光标位置 / Cursor position.
 * @param dts 是否 Device Tree 文档 / Whether the document is a device tree.
 * @returns 优先的符号种类；空数组表示不应返回候选 / Preferred kinds; [] means none.
 */
export function kindsForCursor(
  snapshot: SyntaxSnapshot,
  position: vscode.Position,
  dts: boolean,
): SymbolKind[] | undefined {
  const token = snapshot.tokens.find(
    (candidate) =>
      candidate.line === position.line &&
      candidate.character <= position.character &&
      position.character < candidate.character + candidate.length,
  );
  if (!token) {
    return undefined;
  }
  if (dts) {
    // Device Tree：节点名与 `&label` 引用都解析到同名符号；
    // 属性名、字符串、数字与注释不导航。
    switch (token.tokenType) {
      case 'type':
        return ['dts_node', 'dts_label'];
      case 'namespace':
      case 'function':
        return ['dts_label'];
      default:
        return [];
    }
  }
  switch (token.tokenType) {
    case 'class':
    case 'struct':
    case 'enum':
    case 'type':
      return TYPE_KINDS;
    case 'function':
    case 'method':
      // 宏也可能以函数调用形式出现（如内核 pr_info/container_of），一并回退。
      return ['function', 'method', 'macro'];
    case 'variable':
      return ['variable', 'field', 'macro'];
    case 'property':
      return ['field', 'variable', 'method'];
    case 'enumMember':
      return ['enumerator'];
    case 'namespace':
      // `ns::Type` 里的 `ns` 可能被高亮为 namespace，也可能实际是类名。
      return ['namespace', 'class', 'struct', 'union', 'enum', 'type_alias', 'concept'];
    case 'macro':
      return ['macro'];
    case 'comment':
    case 'string':
    case 'number':
    case 'keyword':
    case 'modifier':
    case 'operator':
      return [];
    default:
      return undefined;
  }
}

/**
 * 判断文档是否是 Device Tree 文件。
 * Whether a document is a device-tree file.
 *
 * @param document 当前文档 / Current document.
 * @returns .dts/.dtsi 时为 true / True for .dts/.dtsi.
 */
function isDtsDocument(document: vscode.TextDocument): boolean {
  return /\.(dts|dtsi)$/i.test(document.uri.fsPath);
}

/**
 * 推断光标处成员所属的类型名。
 * Infer the owning type of the member under the cursor.
 *
 * 两条来源：`p->m` / `p.m` 里 `p` 的声明类型，以及 `container_of(p, struct T, m)`
 * / `offsetof(T, m)` 的类型参数。只看当前函数与光标附近的文本，不做类型推导。
 * Only local declarations and the surrounding macro call are consulted.
 *
 * @param document 当前文档 / Current document.
 * @param position 光标位置 / Cursor position.
 * @param linePrefix 光标所在行的前缀 / Text on the current line before the cursor.
 * @param locals 当前文档的局部符号 / Local symbols of the current document.
 * @returns 类型名提示；无法推断时为空数组 / Inferred type names, empty when unknown.
 */
function memberTypeHint(
  document: vscode.TextDocument,
  position: vscode.Position,
  linePrefix: string,
  locals: readonly LocalVariable[],
): string[] {
  const names: string[] = [];
  const access = memberAccessBefore(linePrefix);
  if (access) {
    const receiver = findVisibleLocal(locals, access.receiver, position.line, position.character);
    if (receiver?.typeName) {
      names.push(receiver.typeName);
    }
  }
  // 宏参数可能跨行；只回看少量行，避免为一次跳转复制整个文档。
  const startLine = Math.max(0, position.line - 6);
  const nearby = document.getText(
    new vscode.Range(startLine, 0, position.line, position.character),
  );
  const hint = memberTypeHintFromMacro(nearby);
  if (hint?.typeName && !names.includes(hint.typeName)) {
    names.push(hint.typeName);
  }
  return names;
}

/**
 * 源文件位置转 VS Code Location。
 * Map a resolved source location to a VS Code Location.
 *
 * @param target 规范 URI 与 0-based 位置 / Canonical URI and 0-based position.
 * @returns VS Code 跳转位置 / VS Code location.
 */
function toLocation(target: SourceLocation): vscode.Location {
  return new vscode.Location(
    vscode.Uri.parse(target.uri),
    new vscode.Position(target.line, target.character),
  );
}

/**
 * SymbolRecord 转 SymbolInformation。
 * Map a record to SymbolInformation.
 *
 * containerName 使用作用域，缺失时退回模块名；这让搜索结果能按命名空间分组。
 * Scope is used as the container name, falling back to the module name.
 */
function toSymbolInformation(record: SymbolRecord): vscode.SymbolInformation {
  return new vscode.SymbolInformation(
    record.name,
    toSymbolKind(record.kind),
    record.scope || record.moduleName,
    new vscode.Location(
      vscode.Uri.parse(record.uri),
      new vscode.Range(record.line, record.character, record.endLine, record.endCharacter),
    ),
  );
}

/**
 * 符号种类映射。
 * Map index symbol kinds to VS Code symbol kinds.
 *
 * @param kind 索引符号种类 / Index symbol kind.
 * @returns VS Code SymbolKind / VS Code symbol kind.
 */
export function toSymbolKind(kind: SymbolKind): vscode.SymbolKind {
  switch (kind) {
    case 'function':
      return vscode.SymbolKind.Function;
    case 'method':
      return vscode.SymbolKind.Method;
    case 'class':
      return vscode.SymbolKind.Class;
    case 'struct':
      return vscode.SymbolKind.Struct;
    case 'union':
      return vscode.SymbolKind.Struct;
    case 'enum':
      return vscode.SymbolKind.Enum;
    case 'enumerator':
      return vscode.SymbolKind.EnumMember;
    case 'namespace':
      return vscode.SymbolKind.Namespace;
    case 'macro':
      return vscode.SymbolKind.Constant;
    case 'variable':
      return vscode.SymbolKind.Variable;
    case 'field':
      return vscode.SymbolKind.Field;
    case 'type_alias':
    case 'concept':
      return vscode.SymbolKind.Interface;
    case 'dts_node':
      return vscode.SymbolKind.Struct;
    case 'dts_label':
      return vscode.SymbolKind.Constant;
    default:
      return vscode.SymbolKind.Object;
  }
}

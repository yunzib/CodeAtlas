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
import type { SymbolKind, SymbolRecord } from '../core/types';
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
      ],
      new CodeAtlasDefinitionProvider(controller),
    ),
  );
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
    const records = await this.controller.search(query);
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
 * 先用语义标记限定符号种类（类型/函数/变量/宏等），再只返回最佳位置：
 * 多个 Location 会触发 VS Code 的选择框，而用户期望 Ctrl+Click 直接跳转。
 * The syntax context narrows kinds and only the top-ranked location is returned.
 */
class CodeAtlasDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private readonly controller: IndexController) {}

  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location[]> {
    // 默认 word pattern 不包含 `~`，析构函数会只取到名字部分；
    // 这里显式允许 `~` 和前导下划线，保证 `~Foo`/`_impl` 能整体匹配。
    const wordRange = document.getWordRangeAtPosition(position, /[~A-Za-z_][A-Za-z0-9_]*/);
    if (!wordRange) {
      return [];
    }
    const word = document.getText(wordRange);
    const kinds = await definitionKinds(this.controller, document, position);
    const records = await this.controller.findDefinitions(
      word,
      document.uri.toString(),
      position.line,
      kinds,
    );
    if (token.isCancellationRequested || records.length === 0) {
      return [];
    }
    // 只返回 Store 排出的最佳候选：返回多个 Location 会让 VS Code 弹选择框，
    // 而不是直接跳转。需要浏览全部候选时使用工作区符号搜索。
    const best = records[0]!;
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

/**
 * 用语义标记判断光标处应匹配哪些符号种类。
 * Use semantic tokens to decide which symbol kinds the cursor context allows.
 *
 * 基类名、类型标注会被分类为 type/class/struct/enum；变量名则只查变量，
 * 避免同名变量抢占类/函数定义。无法判断时返回 undefined，保持原有按名查找。
 * Type contexts exclude variables; unknown contexts keep the old name-only lookup.
 *
 * @param controller 索引控制器 / Index controller.
 * @param document 当前文档 / Current document.
 * @param position 光标位置 / Cursor position.
 * @returns 允许的符号种类；空数组表示不应返回候选 / Allowed kinds; [] means none.
 */
async function definitionKinds(
  controller: IndexController,
  document: vscode.TextDocument,
  position: vscode.Position,
): Promise<SymbolKind[] | undefined> {
  const snapshot = await controller.analyzeSyntax(
    document.uri.toString(),
    document.getText(),
    document.version,
  );
  const token = snapshot.tokens.find(
    (candidate) =>
      candidate.line === position.line &&
      candidate.character <= position.character &&
      position.character < candidate.character + candidate.length,
  );
  if (!token) {
    return undefined;
  }
  switch (token.tokenType) {
    case 'class':
    case 'struct':
    case 'enum':
    case 'type':
      return TYPE_KINDS;
    case 'function':
    case 'method':
      return ['function', 'method'];
    case 'variable':
      return ['variable'];
    case 'property':
      return ['field'];
    case 'enumMember':
      return ['enumerator'];
    case 'namespace':
      return ['namespace'];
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
    default:
      return vscode.SymbolKind.Object;
  }
}

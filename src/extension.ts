/**
 * @file 扩展入口：激活顺序、命令与 Provider 注册。
 * Extension entry point for activation order, commands, and provider registration.
 *
 * 职责 / Responsibilities:
 * - 创建输出通道与 IndexController。
 * - 注册命令和 Provider，启动后台索引。
 * 边界 / Boundaries:
 * - 不包含解析、索引或 SQL 逻辑。
 */

import * as vscode from 'vscode';
import { SOURCE_GLOB } from './core/constants';
import { containsLocation, isSameLocation, selectDefinitionCandidates } from './core/definitions';
import type { SymbolKind } from './core/types';
import { canonicalFileUri } from './core/uri';
import { createProjectConfig } from './extension/config';
import { registerSymbolContext } from './extension/contextView';
import { IndexController } from './extension/controller';
import { DiagnosticsController } from './extension/diagnostics';
import { registerProviders } from './extension/providers';
import { SearchPanel } from './extension/searchPanel';
import { SymbolTreeProvider } from './extension/symbolTree';
import { SyntaxController } from './extension/syntaxProviders';
import { TextSearchPanel } from './extension/textSearchPanel';
import { showWorkspaceDiagnostics } from './extension/workspaceDiagnostics';

let controller: IndexController | undefined;

/** 标识符匹配：析构函数与前导下划线也算同一个词 / Identifier pattern. */
const WORD_PATTERN = /[~A-Za-z_][A-Za-z0-9_]*/;

/**
 * 激活扩展。
 * Activate the extension.
 *
 * 激活只做注册与后台启动，不等待索引完成；`onStartupFinished` 后用户
 * 可能立刻搜索，此时返回空结果是预期行为，状态栏会显示进度。
 * Activation never blocks on indexing; early searches may return partial results.
 *
 * @param context 扩展上下文 / Extension context.
 */
export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('CodeAtlas C++');
  controller = new IndexController(context, output);
  const syntax = new SyntaxController(controller);
  const diagnostics = new DiagnosticsController(controller);
  const symbolTree = new SymbolTreeProvider(controller);
  const searchPanel = new SearchPanel(controller);
  const textSearchPanel = new TextSearchPanel(
    vscode.Uri.joinPath(context.extensionUri, 'dist', 'textSearchWorker.js').fsPath,
  );

  context.subscriptions.push(
    output,
    controller,
    syntax,
    diagnostics,
    symbolTree,
    searchPanel,
    textSearchPanel,
  );
  context.subscriptions.push(
    vscode.commands.registerCommand('codeatlas.reindex', () => controller?.reindex()),
    vscode.commands.registerCommand('codeatlas.scanOnly', () => controller?.scanOnly()),
    vscode.commands.registerCommand('codeatlas.indexExisting', () => controller?.indexExisting()),
    vscode.commands.registerCommand('codeatlas.indexCurrentFile', () =>
      controller?.indexCurrentFile(),
    ),
    vscode.commands.registerCommand('codeatlas.showStatus', () => controller?.showStatus()),
    vscode.commands.registerCommand('codeatlas.showIndexHealth', () =>
      controller ? showIndexHealth(controller, output) : undefined,
    ),
    vscode.commands.registerCommand('codeatlas.showWorkspaceDiagnostics', () =>
      controller ? showWorkspaceDiagnostics(controller, output) : undefined,
    ),
    vscode.commands.registerCommand('codeatlas.findReferences', () => findReferences()),
    vscode.commands.registerCommand('codeatlas.openSearch', () => searchPanel.show()),
    vscode.commands.registerCommand(
      'codeatlas.searchSymbolsInFolder',
      (folderUri?: vscode.Uri) => searchPanel.show(folderUri),
    ),
    vscode.commands.registerCommand(
      'codeatlas.searchTextInFolder',
      (folderUri?: vscode.Uri) => textSearchPanel.show(folderUri),
    ),
    vscode.commands.registerCommand('codeatlas.createProjectConfig', () => createProjectConfig()),
    vscode.commands.registerCommand('codeatlas.fullIndexMenu', () => controller?.fullIndexMenu()),
    vscode.commands.registerCommand('codeatlas.refreshSymbols', () => symbolTree.refresh()),
    vscode.commands.registerCommand(
      'codeatlas.symbolTree.loadMoreSymbols',
      (uriKey: string, kind: SymbolKind) => symbolTree.loadMoreSymbols(uriKey, kind),
    ),
    vscode.commands.registerCommand('codeatlas.symbolTree.loadMoreModules', () =>
      symbolTree.loadMoreModules(),
    ),
    vscode.commands.registerCommand(
      'codeatlas.symbolTree.loadMoreModuleExports',
      (moduleName: string) => symbolTree.loadMoreModuleExports(moduleName),
    ),
    vscode.commands.registerCommand('codeatlas.moveToRightSide', async () => {
      try {
        // 先聚焦视图，再调用 VS Code 的“移动视图”命令；用户在目标列表选择 Secondary Side Bar。
        await vscode.commands.executeCommand('workbench.view.extension.codeatlas.focus');
        await vscode.commands.executeCommand('workbench.action.moveFocusedView', 'codeatlas.symbols');
      } catch {
        void vscode.window.showInformationMessage(
          'CodeAtlas: drag the CodeAtlas icon to the Secondary Side Bar, or right-click the view title and choose Move View.',
        );
      }
    }),
    vscode.commands.registerCommand(
      'codeatlas.openSymbol',
      async (
        uri: string,
        line: number,
        character: number,
        endLine?: number,
        endCharacter?: number,
      ) => {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
        const start = new vscode.Position(line, character);
        const end =
          typeof endLine === 'number'
            ? new vscode.Position(endLine, typeof endCharacter === 'number' ? endCharacter : character)
            : start;
        await vscode.window.showTextDocument(document, {
          preview: true,
          selection: new vscode.Range(start, end),
        });
      },
    ),
    vscode.window.registerTreeDataProvider('codeatlas.symbols', symbolTree),
  );

  registerProviders(context, controller);
  registerSymbolContext.register(context, controller);
  controller.start();
  output.appendLine('[CodeAtlas] activated');
}

/**
 * 展示索引健康度。
 * Show the index health report.
 *
 * 汇总工作区级诊断，并可打开第一个解析错误文件或完整诊断报告。
 * Summarizes workspace diagnostics and offers file navigation.
 *
 * @param controller 索引控制器 / Index controller.
 * @param output 扩展输出通道 / Extension output channel.
 */
async function showIndexHealth(
  controller: IndexController,
  output: vscode.OutputChannel,
): Promise<void> {
  const [health, report] = await Promise.all([
    controller.health(),
    controller.workspaceDiagnostics().catch(() => undefined),
  ]);
  if (!health) {
    void vscode.window.showInformationMessage('CodeAtlas: index worker is not running.');
    return;
  }
  const unresolvedImports = report?.unresolvedImportCount;
  const duplicateModules = report?.duplicateModuleInterfaceCount;
  const summary = [
    `Files: ${health.files}`,
    `Symbols: ${health.symbols}`,
    `Parse errors: ${health.parseErrorFiles}`,
    `Unresolved imports: ${unresolvedImports ?? 'n/a'}`,
    `Duplicate modules: ${duplicateModules ?? 'n/a'}`,
    `DB: ${formatBytes(health.databaseBytes)}`,
    `Cache: ${health.cacheDir}${health.cacheWritable ? '' : ' (read-only)'}`,
    `Backend: ${health.backend}`,
    `Parse workers: ${health.parseWorkers}${health.parseWorkersConfigured !== health.parseWorkers ? ` (configured ${health.parseWorkersConfigured})` : ''}`,
    `Process RSS: ${formatBytes(health.processRssBytes)}`,
    `Schema: v${health.schemaVersion}`,
    `Grammar: ${health.grammarVersion}`,
  ].join(' · ');
  const message = `CodeAtlas index health\n${summary}`;

  if (
    health.parseErrorFiles === 0 &&
    (unresolvedImports ?? 0) === 0 &&
    (duplicateModules ?? 0) === 0
  ) {
    void vscode.window.showInformationMessage(message);
    return;
  }
  const actions: string[] = [];
  if (health.parseErrorSamples[0]) {
    actions.push('Open first parse-error file');
  }
  if (report) {
    actions.push('Show diagnostics report');
  }
  const action = await vscode.window.showWarningMessage(message, ...actions);
  if (action === 'Open first parse-error file' && health.parseErrorSamples[0]) {
    const first = health.parseErrorSamples[0];
    const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(first.uri));
    await vscode.window.showTextDocument(document, { preview: true });
  } else if (action === 'Show diagnostics report') {
    await showWorkspaceDiagnostics(controller, output);
  }
}

/**
 * 用 VS Code 搜索查找当前标识符的引用。
 * Find references with VS Code's text search.
 *
 * 稳定 API 没有 `findTextInFiles`（仍是 proposed），因此复用
 * `workbench.action.findInFiles`：ripgrep 级搜索、可取消、尊重 search.exclude。
 * file-local（static / 匿名 namespace）符号只在声明文件内搜索，避免其他文件的
 * 同名符号混进结果。
 * Stable API lacks findTextInFiles, so the built-in search UI is used.
 * File-local symbols are searched inside their own file only.
 */
async function findReferences(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  if (!vscode.workspace.workspaceFolders?.length) {
    void vscode.window.showInformationMessage('CodeAtlas: open a folder to search references.');
    return;
  }
  const wordRange = editor.document.getWordRangeAtPosition(
    editor.selection.active,
    WORD_PATTERN,
  );
  if (!wordRange) {
    return;
  }
  const word = editor.document.getText(wordRange);
  // 普通标识符用整词匹配；析构函数 `~Foo` 用正则，避免整词模式漏掉 `~`。
  const special = word.startsWith('~');
  const fileLocal = await isFileLocalSymbol(editor.document, wordRange, word);
  await vscode.commands.executeCommand('workbench.action.findInFiles', {
    query: special ? escapeRegExp(word) : word,
    triggerSearch: true,
    isRegex: special,
    isCaseSensitive: true,
    matchWholeWord: !special,
    // file-local 符号不可能被其他文件使用，只搜当前文件。
    filesToInclude: fileLocal
      ? vscode.workspace.asRelativePath(editor.document.uri, false)
      : SOURCE_GLOB,
    useExcludeSettingsAndIgnoreFiles: true,
  });
}

/**
 * 判断光标处的符号是否是 file-local。
 * Whether the symbol under the cursor has internal linkage.
 *
 * 查询失败或符号未索引时返回 false：宁可搜全工作区，也不要漏掉引用。
 * Unknown or unindexed symbols fall back to a workspace-wide search.
 *
 * @param document 当前文档 / Current document.
 * @param wordRange 标识符范围 / Identifier range.
 * @param word 标识符 / Identifier.
 * @returns 声明为 static / 匿名 namespace 时为 true / True for internal-linkage symbols.
 */
async function isFileLocalSymbol(
  document: vscode.TextDocument,
  wordRange: vscode.Range,
  word: string,
): Promise<boolean> {
  if (!controller) {
    return false;
  }
  try {
    const records = await controller.findDefinitions(word, document.uri, wordRange.start.line);
    if (records.length === 0) {
      return false;
    }
    const currentUri = canonicalFileUri(document.uri.fsPath);
    const self = records.find(
      (record) =>
        isSameLocation(record, currentUri, wordRange.start.line, wordRange.start.character) ||
        containsLocation(record, currentUri, wordRange.start.line, wordRange.start.character),
    );
    if (self) {
      return self.fileLocal;
    }
    const best = selectDefinitionCandidates(records, undefined, currentUri)[0];
    return best?.fileLocal === true;
  } catch {
    return false;
  }
}

/** 字节数转可读文本 / Format bytes for display. */
function formatBytes(bytes: number): string {
  if (bytes <= 0) {
    return '0 MB';
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 转义正则元字符 / Escape regular expression metacharacters. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 停用扩展。
 * Deactivate the extension.
 *
 * VS Code 在关闭扩展宿主时调用；必须同步释放 Worker 和状态栏。
 * Called on shutdown; releases the worker and status bar synchronously.
 */
export function deactivate(): void {
  controller?.dispose();
  controller = undefined;
}

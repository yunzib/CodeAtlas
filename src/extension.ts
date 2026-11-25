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
import { createProjectConfig } from './extension/config';
import { IndexController } from './extension/controller';
import { registerProviders } from './extension/providers';
import { SearchPanel } from './extension/searchPanel';
import { SymbolTreeProvider } from './extension/symbolTree';
import { SyntaxController } from './extension/syntaxProviders';

let controller: IndexController | undefined;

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
  const symbolTree = new SymbolTreeProvider(controller);
  const searchPanel = new SearchPanel(controller);

  context.subscriptions.push(output, controller, syntax, symbolTree, searchPanel);
  context.subscriptions.push(
    vscode.commands.registerCommand('codeatlas.reindex', () => controller?.reindex()),
    vscode.commands.registerCommand('codeatlas.showStatus', () => controller?.showStatus()),
    vscode.commands.registerCommand('codeatlas.openSearch', () => searchPanel.show()),
    vscode.commands.registerCommand('codeatlas.createProjectConfig', () => createProjectConfig()),
    vscode.commands.registerCommand('codeatlas.fullIndexMenu', () => controller?.fullIndexMenu()),
    vscode.commands.registerCommand('codeatlas.refreshSymbols', () => symbolTree.refresh()),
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
      async (uri: string, line: number, character: number) => {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
        const position = new vscode.Position(line, character);
        await vscode.window.showTextDocument(document, {
          preview: true,
          selection: new vscode.Range(position, position),
        });
      },
    ),
    vscode.window.registerTreeDataProvider('codeatlas.symbols', symbolTree),
    controller.onDidChangeStatus((status) => {
      if (status.phase === 'ready') {
        symbolTree.refresh();
      }
    }),
  );

  registerProviders(context, controller);
  controller.start();
  output.appendLine('[CodeAtlas] activated');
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

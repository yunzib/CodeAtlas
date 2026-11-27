/**
 * @file 工作区诊断报告：写入 Output 并提供文件跳转。
 * Workspace diagnostics report writer with file navigation.
 *
 * 职责 / Responsibilities:
 * - 把解析错误、重复模块接口与未解析 import 汇总写入 Output。
 * - 用 QuickPick 列出可跳转的解析错误文件和重复接口文件。
 *
 * 边界 / Boundaries:
 * - 不执行诊断规则、不访问 SQLite；数据来自 Worker RPC。
 * - 不写入 Problems，避免工作区级问题逐条刷屏。
 */

import * as vscode from 'vscode';
import type { FileRecord, WorkspaceDiagnosticsReport } from '../core/types';
import type { IndexController } from './controller';

/** 携带打开目标的 QuickPick 项 / QuickPick item that carries an open target. */
interface DiagnosticsPickItem extends vscode.QuickPickItem {
  /** 要打开的文件 URI / File URI to open. */
  uri?: string;
}

/**
 * 展示工作区诊断报告。
 * Show the workspace diagnostics report.
 *
 * 报告先写入 Output，再弹出可跳转列表；未解析 import 只出现在 Output 中。
 * The report goes to Output first; unresolved imports are output-only.
 *
 * @param controller 索引控制器 / Index controller.
 * @param output 扩展输出通道 / Extension output channel.
 */
export async function showWorkspaceDiagnostics(
  controller: IndexController,
  output: vscode.OutputChannel,
): Promise<void> {
  let report: WorkspaceDiagnosticsReport | undefined;
  try {
    report = await controller.workspaceDiagnostics();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showWarningMessage(
      `CodeAtlas: cannot read workspace diagnostics: ${message}`,
    );
    return;
  }
  if (!report) {
    void vscode.window.showInformationMessage('CodeAtlas: index worker is not running.');
    return;
  }

  output.appendLine('');
  output.appendLine(formatWorkspaceDiagnostics(report));
  output.show(true);

  const items = buildQuickPickItems(report);
  if (items.length === 0) {
    void vscode.window.showInformationMessage(
      'CodeAtlas: workspace diagnostics report written to Output.',
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: 'CodeAtlas Workspace Diagnostics',
    placeHolder: 'Open a parse-error file or duplicate module interface',
    matchOnDescription: true,
  });
  if (picked?.uri) {
    await openReportFile(picked.uri);
  }
}

/**
 * 格式化工作区诊断报告。
 * Format the workspace diagnostics report.
 *
 * @param report 诊断报告 / Diagnostics report.
 * @returns 可直接写入 Output 的文本 / Text ready for the output channel.
 */
function formatWorkspaceDiagnostics(report: WorkspaceDiagnosticsReport): string {
  const lines = ['[CodeAtlas] workspace diagnostics'];
  lines.push(
    `Parse-error files: ${report.parseErrorFileCount}${capSuffix(
      report.parseErrorFiles.length,
      report.parseErrorFileCount,
    )}`,
  );
  for (const file of report.parseErrorFiles) {
    lines.push(
      `  ${displayPath(file)} (${formatCount(file.parseErrors, 'parse error')})`,
    );
  }

  lines.push(
    `Duplicate module interfaces: ${report.duplicateModuleInterfaceCount}${capSuffix(
      report.duplicateModuleInterfaces.length,
      report.duplicateModuleInterfaceCount,
    )}`,
  );
  for (const group of report.duplicateModuleInterfaces) {
    lines.push(`  ${group.name}`);
    for (const file of group.files) {
      lines.push(`    ${displayPath(file)}`);
    }
  }

  lines.push(
    `Unresolved imports: ${report.unresolvedImportCount}${capSuffix(
      report.unresolvedImports.length,
      report.unresolvedImportCount,
    )}`,
  );
  for (const item of report.unresolvedImports) {
    lines.push(`  ${item.name} (${formatCount(item.importers, 'importing file')})`);
  }
  return lines.join('\n');
}

/**
 * 构建可跳转的 QuickPick 列表。
 * Build the navigable QuickPick list.
 *
 * @param report 诊断报告 / Diagnostics report.
 * @returns QuickPick 项；没有可跳转目标时为空 / Items, empty when nothing is navigable.
 */
function buildQuickPickItems(report: WorkspaceDiagnosticsReport): DiagnosticsPickItem[] {
  const items: DiagnosticsPickItem[] = [];
  if (report.parseErrorFiles.length > 0) {
    items.push({
      label: 'Parse-error files',
      kind: vscode.QuickPickItemKind.Separator,
    });
    for (const file of report.parseErrorFiles) {
      items.push({
        label: `$(error) ${displayPath(file)}`,
        description: formatCount(file.parseErrors, 'parse error'),
        uri: file.uri,
      });
    }
  }
  const duplicateFiles = report.duplicateModuleInterfaces.flatMap((group) =>
    group.files.map((file) => ({ file, name: group.name })),
  );
  if (duplicateFiles.length > 0) {
    items.push({
      label: 'Duplicate module interfaces',
      kind: vscode.QuickPickItemKind.Separator,
    });
    for (const { file, name } of duplicateFiles) {
      items.push({
        label: `$(warning) ${displayPath(file)}`,
        description: `module "${name}"`,
        uri: file.uri,
      });
    }
  }
  return items;
}

/**
 * 打开报告中的文件。
 * Open a file from the report.
 *
 * @param uri 文件 URI / File URI.
 */
async function openReportFile(uri: string): Promise<void> {
  try {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
    await vscode.window.showTextDocument(document, { preview: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showWarningMessage(`CodeAtlas: cannot open ${uri}: ${message}`);
  }
}

/**
 * 显示工作区相对路径。
 * Display a workspace-relative path.
 *
 * @param file 文件记录 / File record.
 * @returns 相对路径；工作区外仍返回绝对路径 / Relative path, or absolute outside the workspace.
 */
function displayPath(file: FileRecord): string {
  return vscode.workspace.asRelativePath(vscode.Uri.parse(file.uri), false);
}

/**
 * 截断说明后缀。
 * Suffix describing a capped list.
 *
 * @param shown 已展示数量 / Shown count.
 * @param total 总数 / Total count.
 * @returns 空串或“showing first N”说明 / Empty or a "showing first N" note.
 */
function capSuffix(shown: number, total: number): string {
  return shown < total ? ` (showing first ${shown})` : '';
}

/**
 * 英文数量短语。
 * English count phrase.
 *
 * @param count 数量 / Count.
 * @param noun 单数名词 / Singular noun.
 * @returns 例如 `1 parse error` / For example, `1 parse error`.
 */
function formatCount(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

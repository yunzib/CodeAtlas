/**
 * @file 状态栏：显示索引阶段、进度与符号总数。
 * Status bar item that shows index phase, progress, and symbol count.
 *
 * 职责 / Responsibilities:
 * - 把 IndexStatus 映射为状态栏文本、图标与 tooltip。
 * 边界 / Boundaries:
 * - 不发起索引请求，不访问数据库。
 */

import * as vscode from 'vscode';
import type { IndexStatus } from '../core/types';

/**
 * 状态栏控制器。
 * Status bar controller.
 *
 * 只消费 `IndexStatus` 事件，不主动查询数据库；索引状态由 Worker 推送，
 * 保证状态栏与真实索引进度一致。
 * Event-driven; it never queries the database directly.
 */
export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;

  /**
   * 创建并显示状态栏项。
   * Create and show the status bar item.
   *
   * @param command 点击状态栏时执行的命令 / Command executed on click.
   */
  constructor(command: string) {
    // Left + 100：靠近左侧但让位给 Git/诊断等更高优先级项。
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.name = 'CodeAtlas C++';
    this.item.command = command;
    this.item.text = '$(circle-slash) CodeAtlas';
    this.item.tooltip = 'CodeAtlas: not started';
    this.item.show();
  }

  /**
   * 从索引状态事件更新状态栏。
   * Update the status bar from an index status event.
   *
   * 只有扫描/索引阶段显示进度计数；ready 阶段显示总数会让状态栏长期占用宽度。
   * Progress counts appear only while scanning/indexing to save status bar space.
   *
   * @param status Worker 推送的状态快照 / Status snapshot pushed by the worker.
   */
  update(status: IndexStatus): void {
    const progress =
      status.phase === 'indexing' || status.phase === 'scanning'
        ? ` ${status.processedFiles}/${status.totalFiles}`
        : '';
    const icon =
      status.phase === 'ready'
        ? '$(check)'
        : status.phase === 'error'
          ? '$(warning)'
          : status.phase === 'disabled'
            ? '$(circle-slash)'
            : '$(sync~spin)';

    this.item.text = `${icon} CodeAtlas${progress}`;

    const tooltip = new vscode.MarkdownString();
    tooltip.appendMarkdown(`**CodeAtlas C++**\n\n`);
    tooltip.appendMarkdown(`Status: ${status.phase}\n\n`);
    tooltip.appendMarkdown(`Files: ${status.indexedFiles}/${status.totalFiles}\n\n`);
    tooltip.appendMarkdown(`Symbols: ${status.symbols}`);
    if (status.message) {
      // message 可能包含文件名与错误信息，MarkdownString 默认不转义，
      // 这里只用于本扩展生成的文本，不拼接外部 HTML。
      tooltip.appendMarkdown(`\n\n${status.message}`);
    }
    this.item.tooltip = tooltip;
  }

  /** 释放状态栏项 / Dispose the status bar item. */
  dispose(): void {
    this.item.dispose();
  }
}

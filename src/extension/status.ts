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
  private readonly progressItem: vscode.StatusBarItem;
  /** 上次写入的主文本；重复赋值会让 `~spin` 动画重新开始，看起来像抖动。 */
  private lastText = '';
  /** 上次写入的进度文本 / Last progress text. */
  private lastProgressText = '';
  /** 上次写入的 tooltip 内容标识；高频更新会让悬停提示闪动。 */
  private lastTooltipKey = '';
  /** 进度项是否可见 / Whether the progress item is visible. */
  private progressVisible = false;

  /**
   * 创建并显示状态栏项。
   * Create and show the status bar item.
   *
   * 动画图标与进度数字拆成两个 item：图标文本保持稳定才能持续旋转；
   * 进度数字单独更新，既保留进度显示又不会重启动画。
   * The animated icon and the counter are separate items so the spin never restarts.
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
    this.lastText = this.item.text;

    // 右侧一格显示 `123/456` 或 `Scanning`，无动画，不会影响主图标。
    this.progressItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
    this.progressItem.name = 'CodeAtlas Index Progress';
    this.progressItem.command = command;
    this.progressItem.text = '0/0';
    this.progressItem.tooltip = 'CodeAtlas: indexing progress';
  }

  /**
   * 从索引状态事件更新状态栏。
   * Update the status bar from an index status event.
   *
   * 索引期间主图标文本保持完全不变，进度在相邻 item 显示；
   * tooltip 只在阶段/最终统计变化时重建，避免悬停时闪动。
   * The icon text stays constant while running; tooltips are rebuilt only on phase changes.
   *
   * @param status Worker 推送的状态快照 / Status snapshot pushed by the worker.
   */
  update(status: IndexStatus): void {
    const running =
      status.phase === 'scanning' ||
      status.phase === 'indexing' ||
      status.phase === 'finalizing';
    const icon =
      running
        ? '$(sync~spin)'
        : status.phase === 'error'
          ? '$(warning)'
          : status.phase === 'disabled'
            ? '$(circle-slash)'
            : '$(play)';

    const text = `${icon} CodeAtlas`;
    if (text !== this.lastText) {
      this.item.text = text;
      this.lastText = text;
    }

    if (running) {
      // 扫描阶段显示已发现文件数；索引阶段显示 processed/total；收尾阶段单独提示。
      const progress =
        status.phase === 'scanning'
          ? status.totalFiles > 0
            ? `Scanning ${status.totalFiles}`
            : 'Scanning'
          : status.phase === 'finalizing'
            ? 'Finalizing'
            : `${status.processedFiles}/${status.totalFiles}`;
      if (progress !== this.lastProgressText) {
        this.progressItem.text = progress;
        this.lastProgressText = progress;
      }
      if (!this.progressVisible) {
        this.progressItem.show();
        this.progressVisible = true;
      }
    } else if (this.progressVisible) {
      this.progressItem.hide();
      this.progressVisible = false;
      this.lastProgressText = '';
    }

    // 运行中只用阶段作为 key：每文件 message/计数变化不应重写 tooltip，
    // 否则鼠标悬停在状态栏上时提示会反复关闭/重开。
    const tooltipKey = running
      ? `running:${status.phase}`
      : `${status.phase}|${status.indexedFiles}|${status.totalFiles}|${status.symbols}|${status.message ?? ''}`;
    if (tooltipKey === this.lastTooltipKey) {
      return;
    }
    this.lastTooltipKey = tooltipKey;

    const tooltip = new vscode.MarkdownString();
    tooltip.supportHtml = false;
    tooltip.isTrusted = false;
    tooltip.appendMarkdown(`**CodeAtlas C++**\n\n`);
    tooltip.appendMarkdown(`Status: ${status.phase}\n\n`);
    tooltip.appendMarkdown(`Files: ${status.indexedFiles}/${status.totalFiles}\n\n`);
    tooltip.appendMarkdown(`Symbols: ${status.symbols}`);
    if (running) {
      tooltip.appendMarkdown(`\n\nProgress is shown in the counter next to this icon.`);
      tooltip.appendMarkdown(`\n\nClick to stop the full index.`);
    } else {
      tooltip.appendMarkdown(`\n\nClick to start a full index.`);
    }
    if (status.message) {
      // 错误信息可能包含文件名或外部错误文本，用 appendText 避免被解释为 Markdown。
      tooltip.appendText(`\n\n${status.message}`);
    }
    this.item.tooltip = tooltip;
  }

  /** 释放状态栏项 / Dispose the status bar items. */
  dispose(): void {
    this.item.dispose();
    this.progressItem.dispose();
  }
}

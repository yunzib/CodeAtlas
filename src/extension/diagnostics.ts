/**
 * @file 诊断发布控制器：把 Worker 规则结果映射为 VS Code Problems。
 * Diagnostics controller that publishes worker rule results to VS Code Problems.
 *
 * 职责 / Responsibilities:
 * - 监听打开/修改/保存，按文档 clean 状态选择 L1 或 L1+L2。
 * - 维护单一 DiagnosticCollection，处理开关、严重级别与关闭清理。
 * - 索引 ready 后刷新可见文档，消除未索引的短暂提示。
 *
 * 边界 / Boundaries:
 * - 不实现规则、不访问索引库；规则在 Worker 内执行。
 * - 不解析文本、不做 include/import 解析。
 */

import * as vscode from 'vscode';
import type { DiagnosticIssue, DiagnosticSeverity } from '../core/diagnostics/types';
import { isSupportedSourceFile } from '../core/scanner';
import { readDiagnosticsConfig } from './config';
import type { IndexController } from './controller';

/** 支持诊断的语言 / Languages that receive diagnostics. */
const LANGUAGES = new Set(['c', 'cpp', 'objective-c', 'objective-cpp']);

/** 修改后的诊断防抖 / Debounce after edits. */
const EDIT_DEBOUNCE_MS = 300;

/** 打开文件后等待索引的延迟 / Delay before the first full pass after opening. */
const OPEN_DELAY_MS = 1000;

/** 与扩展层语法分析一致的文档大小上限 / Same document cap as syntax analysis. */
const MAX_DOCUMENT_LENGTH = 2 * 1024 * 1024;

/**
 * 诊断控制器。
 * Diagnostics controller.
 */
export class DiagnosticsController implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection('codeatlas');
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];

  /**
   * 创建诊断控制器并注册监听。
   * Create the diagnostics controller and register listeners.
   *
   * @param controller 索引控制器，提供诊断 RPC / Index controller providing the diagnostics RPC.
   */
  constructor(private readonly controller: IndexController) {
    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((document) =>
        this.schedule(document, OPEN_DELAY_MS, undefined),
      ),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.contentChanges.length > 0) {
          // 输入过程中只跑 L1；L2 需要索引一致性，保存后再跑。
          this.schedule(event.document, EDIT_DEBOUNCE_MS, false);
        }
      }),
      vscode.workspace.onDidSaveTextDocument((document) =>
        this.schedule(document, EDIT_DEBOUNCE_MS, true),
      ),
      vscode.workspace.onDidCloseTextDocument((document) => this.clearDocument(document)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('codeatlas.diagnostics')) {
          this.onConfigurationChanged();
        }
      }),
      this.controller.onDidChangeStatus((status) => {
        if (status.phase === 'ready') {
          this.refreshVisible();
        }
      }),
      this.collection,
    );

    for (const document of vscode.workspace.textDocuments) {
      this.schedule(document, OPEN_DELAY_MS, undefined);
    }
  }

  /**
   * 释放诊断集合、定时器与监听。
   * Dispose the collection, timers, and listeners.
   */
  dispose(): void {
    this.clearAll();
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  /** 是否是需要诊断的源文件 / Whether the document is a supported source file. */
  private isSupported(document: vscode.TextDocument): boolean {
    return (
      document.uri.scheme === 'file' &&
      LANGUAGES.has(document.languageId) &&
      isSupportedSourceFile(document.uri.fsPath)
    );
  }

  /** 安排一次诊断；includeIndexRules 省略时按 clean 状态决定 / Schedule one pass. */
  private schedule(
    document: vscode.TextDocument,
    delay: number,
    includeIndexRules: boolean | undefined,
  ): void {
    if (!this.isSupported(document)) {
      this.clearDocument(document);
      return;
    }
    if (!readDiagnosticsConfig().enabled) {
      this.clearDocument(document);
      return;
    }

    const key = document.uri.toString();
    const previous = this.timers.get(key);
    if (previous) {
      clearTimeout(previous);
    }
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.refresh(document, includeIndexRules);
    }, delay);
    this.timers.set(key, timer);
  }

  /** 执行一次诊断并发布 / Run one pass and publish. */
  private async refresh(
    document: vscode.TextDocument,
    includeIndexRules: boolean | undefined,
  ): Promise<void> {
    if (document.isClosed || !this.isSupported(document)) {
      this.clearDocument(document);
      return;
    }
    const config = readDiagnosticsConfig();
    if (!config.enabled) {
      this.clearDocument(document);
      return;
    }
    const text = document.getText();
    if (text.length > MAX_DOCUMENT_LENGTH) {
      this.clearDocument(document);
      return;
    }

    const version = document.version;
    const issues = await this.controller.analyzeDiagnostics({
      path: document.uri.fsPath,
      text,
      version,
      config,
      includeIndexRules: includeIndexRules ?? !document.isDirty,
    });
    if (document.isClosed || document.version !== version) {
      return;
    }
    this.publish(document, issues);
  }

  /** 把规则结果写入 DiagnosticCollection / Publish rule issues. */
  private publish(document: vscode.TextDocument, issues: DiagnosticIssue[]): void {
    if (issues.length === 0) {
      this.collection.delete(document.uri);
      return;
    }
    const diagnostics = issues.map((issue) => {
      const startLine = Math.max(0, issue.line);
      const startCharacter = Math.max(0, issue.character);
      const endLine = Math.max(startLine, issue.endLine);
      const endCharacter =
        endLine === startLine
          ? Math.max(startCharacter, issue.endCharacter)
          : Math.max(0, issue.endCharacter);
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(startLine, startCharacter, endLine, endCharacter),
        issue.message,
        toSeverity(issue.severity),
      );
      diagnostic.source = 'CodeAtlas';
      diagnostic.code = issue.code;
      return diagnostic;
    });
    this.collection.set(document.uri, diagnostics);
  }

  /** 配置变化：关闭时清空，否则重跑可见文档 / React to diagnostics settings. */
  private onConfigurationChanged(): void {
    if (!readDiagnosticsConfig().enabled) {
      this.clearAll();
      return;
    }
    this.refreshVisible();
  }

  /** 刷新可见编辑器 / Refresh visible editors. */
  private refreshVisible(): void {
    if (!readDiagnosticsConfig().enabled) {
      return;
    }
    for (const editor of vscode.window.visibleTextEditors) {
      this.schedule(editor.document, EDIT_DEBOUNCE_MS, undefined);
    }
  }

  /** 清理单个文档 / Clear one document. */
  private clearDocument(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const timer = this.timers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
    this.collection.delete(document.uri);
  }

  /** 清理全部定时器与诊断 / Clear all timers and diagnostics. */
  private clearAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.collection.clear();
  }
}

/** 严重级别映射 / Map rule severity to VS Code severity. */
function toSeverity(severity: DiagnosticSeverity): vscode.DiagnosticSeverity {
  switch (severity) {
    case 'error':
      return vscode.DiagnosticSeverity.Error;
    case 'warning':
      return vscode.DiagnosticSeverity.Warning;
    default:
      return vscode.DiagnosticSeverity.Information;
  }
}

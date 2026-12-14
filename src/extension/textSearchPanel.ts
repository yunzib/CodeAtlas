/**
 * @file 目录内文本搜索 Webview：选择目录、输入关键字、浏览命中。
 * Folder-scoped text search webview for literal keyword matching.
 *
 * 职责 / Responsibilities:
 * - 选择目录（工作区根、Explorer 右键或系统目录对话框）。
 * - 通过独立 textSearchWorker 扫描文件内容，展示按文件分组的命中。
 * - 支持大小写、整词、取消、进度与结果跳转。
 * 边界 / Boundaries:
 * - 不读 SQLite、不依赖符号索引，索引关闭时仍可使用。
 * - 不加载外部资源；脚本使用 nonce CSP。
 * - 首版只搜 C/C++/DTS、只做字面量单行匹配。
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import * as vscode from 'vscode';
import { IndexWorkerClient, type RpcTiming } from '../core/rpc';
import {
  TEXT_SEARCH_MAX_QUERY_LENGTH,
  type TextSearchMatch,
  type TextSearchProgress,
  type TextSearchResult,
} from '../core/textSearch';
import { readIndexConfig } from './config';

/** 取消后等待 Worker 响应的宽限时间 / Grace period before terminating a stuck search. */
const CANCEL_GRACE_MS = 2000;

/** 发送给 Webview 的单条命中 / Match DTO sent to the webview. */
interface TextSearchDto {
  uri: string;
  path: string;
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
  preview: string;
  previewMatchStart: number;
  previewMatchLength: number;
  before: string[];
  after: string[];
}

/** 工作区根目录选项 / Workspace-root option. */
interface RootOption {
  name: string;
  path: string;
}

/**
 * 目录内文本搜索面板。
 * Folder-scoped text search panel.
 */
export class TextSearchPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private client: IndexWorkerClient | undefined;
  private clientEvents: { dispose(): void } | undefined;
  private active: { requestId: number; searchId: string; startedAt: number } | undefined;
  /** 最近一次搜索请求号；用于保证最新请求一定收到结果或错误 / Latest request id. */
  private latestRequestId = 0;
  /** 取消兜底定时器 / Cancel fallback timer. */
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;
  /** 已由兜底逻辑取消的搜索 / Search already cancelled by the fallback. */
  private cancelledSearchId: string | undefined;
  private initialRoot: vscode.Uri | undefined;

  /**
   * 创建文本搜索面板。
   * Create the text-search panel.
   *
   * @param workerPath 编译后的 textSearchWorker 路径 / Compiled text-search worker path.
   */
  constructor(private readonly workerPath: string) {}

  /**
   * 打开或聚焦面板；可传入 Explorer 右键的目录。
   * Open or focus, optionally for a folder.
   *
   * @param folderUri Explorer 右键的目录；命令面板打开时省略 / Folder from Explorer; omitted from the palette.
   */
  show(folderUri?: vscode.Uri): void {
    if (folderUri && !isSupportedFolderUri(folderUri)) {
      void vscode.window.showWarningMessage(
        'CodeAtlas: text search only supports local or remote file-system folders.',
      );
      return;
    }
    if (folderUri) {
      this.initialRoot = folderUri;
    } else if (!this.initialRoot) {
      this.initialRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
    }
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
      if (folderUri) {
        void this.panel.webview.postMessage({ type: 'setRoot', path: folderUri.fsPath });
      }
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'codeatlas.textSearch',
      'CodeAtlas Text Search',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      },
    );
    this.panel = panel;
    panel.webview.html = renderTextSearchHtml(panel.webview, randomUUID());
    panel.onDidDispose(
      () => {
        this.panel = undefined;
        this.active = undefined;
        // Webview 重建后 requestId 从 1 重新开始；不清零会让新请求被当成旧请求。
        this.latestRequestId = 0;
        this.cancelledSearchId = undefined;
        this.clearCancelTimer();
        this.disposeClient();
      },
      null,
      this.disposables,
    );
    panel.webview.onDidReceiveMessage(
      (message: unknown) => {
        void this.handleMessage(message);
      },
      null,
      this.disposables,
    );
  }

  /** 释放面板、Worker 与监听 / Dispose the panel, worker, and listeners. */
  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    this.active = undefined;
    this.latestRequestId = 0;
    this.cancelledSearchId = undefined;
    this.clearCancelTimer();
    this.disposeClient();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  /** 懒启动独立文本搜索 Worker / Lazily start the dedicated text-search worker. */
  private ensureClient(): IndexWorkerClient {
    if (!this.client) {
      this.client = new IndexWorkerClient(this.workerPath);
      this.clientEvents = this.client.onEvent((event, data) => {
        if (event === 'textSearchProgress') {
          this.handleProgress(data);
        }
      });
    }
    return this.client;
  }

  /** 终止文本搜索 Worker / Terminate the text-search worker. */
  private disposeClient(): void {
    this.clientEvents?.dispose();
    this.clientEvents = undefined;
    this.client?.dispose();
    this.client = undefined;
  }

  /** 清除取消兜底定时器 / Clear the cancel fallback timer. */
  private clearCancelTimer(): void {
    if (this.cancelTimer) {
      clearTimeout(this.cancelTimer);
      this.cancelTimer = undefined;
    }
  }

  /** 转发 Worker 进度 / Forward worker progress to the webview. */
  private handleProgress(data: unknown): void {
    const active = this.active;
    if (!active || !data || typeof data !== 'object') {
      return;
    }
    const progress = data as Partial<TextSearchProgress> & { searchId?: unknown };
    if (progress.searchId !== active.searchId) {
      return;
    }
    void this.panel?.webview.postMessage({
      type: 'progress',
      requestId: active.requestId,
      phase: progress.phase === 'scanning' ? 'scanning' : 'searching',
      directories: Number(progress.directories ?? 0),
      filesFound: Number(progress.filesFound ?? 0),
      filesScanned: Number(progress.filesScanned ?? 0),
      matches: Number(progress.matches ?? 0),
      currentPath: String(progress.currentPath ?? ''),
      elapsedMs: Number(progress.elapsedMs ?? 0),
    });
  }

  /** 取消超时后终止 Worker / Terminate the worker if cancellation does not land in time. */
  private armCancelFallback(active: {
    requestId: number;
    searchId: string;
    startedAt: number;
  }): void {
    this.clearCancelTimer();
    this.cancelTimer = setTimeout(() => {
      this.cancelTimer = undefined;
      if (this.active?.searchId !== active.searchId) {
        return;
      }
      // 取消标记只在 Worker 走到检查点时生效；大目录/大文件读取期间可能一直
      // 不响应，直接终止 Worker，让 Webview 退出 Searching 状态。
      this.active = undefined;
      this.cancelledSearchId = active.searchId;
      this.disposeClient();
      void this.postCancelled(active.requestId, Date.now() - active.startedAt);
    }, CANCEL_GRACE_MS);
  }

  /** 处理 Webview 消息 / Handle a webview message. */
  private async handleMessage(message: unknown): Promise<void> {
    if (!message || typeof message !== 'object') {
      return;
    }
    const data = message as {
      type?: unknown;
      requestId?: unknown;
      root?: unknown;
      query?: unknown;
      caseSensitive?: unknown;
      wholeWord?: unknown;
      currentPath?: unknown;
      uri?: unknown;
      line?: unknown;
      character?: unknown;
      endLine?: unknown;
      endCharacter?: unknown;
      side?: unknown;
    };

    if (data.type === 'ready') {
      await this.sendConfig();
      return;
    }

    if (data.type === 'pickFolder') {
      await this.pickFolder(typeof data.currentPath === 'string' ? data.currentPath : '');
      return;
    }

    if (data.type === 'search') {
      await this.runSearch(data);
      return;
    }

    if (data.type === 'cancel') {
      const active = this.active;
      if (active) {
        if (this.client) {
          void this.client
            .request('cancelTextSearch', { searchId: active.searchId })
            .catch(() => false);
        }
        this.armCancelFallback(active);
      }
      return;
    }

    if (data.type === 'open') {
      const uri = String(data.uri ?? '');
      if (!uri) {
        return;
      }
      const line = Number(data.line ?? 0);
      const character = Number(data.character ?? 0);
      const endLine = Number(data.endLine ?? line);
      const endCharacter = Number(data.endCharacter ?? character);
      try {
        if (data.side === true) {
          const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
          const range = new vscode.Range(line, character, endLine, endCharacter);
          await vscode.window.showTextDocument(document, {
            viewColumn: vscode.ViewColumn.Beside,
            preview: true,
            selection: range,
          });
        } else {
          await vscode.commands.executeCommand(
            'codeatlas.openSymbol',
            uri,
            line,
            character,
            endLine,
            endCharacter,
          );
        }
      } catch (error) {
        void vscode.window.showWarningMessage(
          `CodeAtlas: cannot open result: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /** 发送工作区根目录与默认目录 / Send workspace roots and the default folder. */
  private async sendConfig(): Promise<void> {
    if (!this.panel) {
      return;
    }
    const roots: RootOption[] = (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      name: folder.name,
      path: folder.uri.fsPath,
    }));
    const defaultRoot = this.initialRoot?.fsPath ?? roots[0]?.path ?? '';
    await this.panel.webview.postMessage({ type: 'config', roots, defaultRoot });
  }

  /** 打开系统目录选择器 / Open the native folder picker. */
  private async pickFolder(currentPath: string): Promise<void> {
    if (!this.panel) {
      return;
    }
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Search here',
      defaultUri: currentPath && path.isAbsolute(currentPath) ? vscode.Uri.file(currentPath) : undefined,
    });
    if (!selected || selected.length === 0) {
      return;
    }
    const folder = selected[0]!;
    if (!isSupportedFolderUri(folder)) {
      await this.panel.webview.postMessage({
        type: 'error',
        requestId: 0,
        message: 'Only local or remote file-system folders are supported by text search.',
      });
      return;
    }
    this.initialRoot = folder;
    await this.panel.webview.postMessage({
      type: 'folder',
      path: folder.fsPath,
      display: vscode.workspace.asRelativePath(folder, true),
    });
  }

  /** 执行一次文本搜索 / Run one text search. */
  private async runSearch(data: {
    requestId?: unknown;
    root?: unknown;
    query?: unknown;
    caseSensitive?: unknown;
    wholeWord?: unknown;
  }): Promise<void> {
    const requestId = Number(data.requestId ?? 0);
    this.latestRequestId = Math.max(this.latestRequestId, requestId);
    this.cancelledSearchId = undefined;
    const root = String(data.root ?? '').trim();
    const query = String(data.query ?? '').slice(0, TEXT_SEARCH_MAX_QUERY_LENGTH);
    if (!root || !path.isAbsolute(root)) {
      await this.postError(requestId, 'Choose an absolute folder path first.');
      return;
    }
    if (!query.trim()) {
      await this.postResults(
        requestId,
        {
          items: [],
          truncated: false,
          cancelled: false,
          filesScanned: 0,
          filesSkipped: 0,
          directoriesScanned: 0,
          scanMs: 0,
          searchMs: 0,
        },
        { queueMs: 0, workMs: 0, totalMs: 0 },
      );
      return;
    }

    const searchId = randomUUID();
    try {
      const previous = this.active;
      if (previous && this.client) {
        // 不等待取消响应：Worker 可能正卡在长文件/大目录里，等待会让新搜索
        // 一直停在 Searching。取消标记随后处理，旧搜索会在下一个检查点退出。
        void this.client
          .request('cancelTextSearch', { searchId: previous.searchId })
          .catch(() => false);
      }
      this.active = { requestId, searchId, startedAt: Date.now() };
      await this.panel?.webview.postMessage({ type: 'accepted', requestId });

      const config = readIndexConfig();
      const measured = await this.ensureClient().requestTimed<TextSearchResult>('textSearch', {
        searchId,
        root,
        query,
        caseSensitive: data.caseSensitive === true,
        wholeWord: data.wholeWord === true,
        excludePatterns: config.exclude,
        maxFileSizeBytes: config.maxFileSizeKB * 1024,
      });
      if (this.active?.searchId !== searchId) {
        return;
      }
      this.active = undefined;
      this.clearCancelTimer();
      await this.postResults(requestId, measured.value, measured.timing);
    } catch (error) {
      if (this.cancelledSearchId === searchId) {
        // 兜底逻辑已经回传 cancelled，Worker 终止导致的 reject 不再重复报错。
        this.cancelledSearchId = undefined;
        return;
      }
      if (requestId !== this.latestRequestId) {
        // 已被更新请求取代，由最新请求负责结束 Searching 状态。
        return;
      }
      this.active = undefined;
      this.clearCancelTimer();
      // Worker 可能已崩溃；释放后下次搜索会重新启动，避免请求永远挂起。
      this.disposeClient();
      await this.postError(
        requestId,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** 兜底取消完成后回传空结果 / Send a synthetic cancelled result after the fallback. */
  private async postCancelled(requestId: number, elapsedMs: number): Promise<void> {
    await this.panel?.webview.postMessage({
      type: 'results',
      requestId,
      items: [],
      truncated: false,
      cancelled: true,
      filesScanned: 0,
      filesSkipped: 0,
      directoriesScanned: 0,
      scanMs: 0,
      searchMs: 0,
      elapsedMs: Math.max(0, elapsedMs),
      queueMs: 0,
      workerMs: 0,
    });
  }

  /** 发送结果 / Send results to the webview. */
  private async postResults(
    requestId: number,
    result: TextSearchResult,
    timing: RpcTiming,
  ): Promise<void> {
    await this.panel?.webview.postMessage({
      type: 'results',
      requestId,
      items: result.items.map(toDto),
      truncated: result.truncated,
      cancelled: result.cancelled,
      filesScanned: result.filesScanned,
      filesSkipped: result.filesSkipped,
      directoriesScanned: result.directoriesScanned,
      scanMs: result.scanMs,
      searchMs: result.searchMs,
      elapsedMs: timing.totalMs,
      queueMs: timing.queueMs,
      workerMs: timing.workMs,
    });
  }

  /** 发送错误 / Send an error to the webview. */
  private async postError(requestId: number, message: string): Promise<void> {
    await this.panel?.webview.postMessage({ type: 'error', requestId, message });
  }
}

/** 判断目录 URI 是否由 Node fs 可读 / Whether the folder URI is readable through Node fs. */
function isSupportedFolderUri(uri: vscode.Uri): boolean {
  return uri.scheme === 'file' || uri.scheme === 'vscode-remote';
}

/** 转换为 Webview DTO / Convert a match to a webview DTO. */
function toDto(match: TextSearchMatch): TextSearchDto {
  return {
    uri: match.uri,
    path: vscode.workspace
      .asRelativePath(vscode.Uri.parse(match.uri), true)
      .replace(/\\/g, '/'),
    line: match.line,
    character: match.character,
    endLine: match.endLine,
    endCharacter: match.endCharacter,
    preview: match.preview,
    previewMatchStart: match.previewMatchStart,
    previewMatchLength: match.previewMatchLength,
    before: match.before,
    after: match.after,
  };
}

/**
 * 渲染文本搜索页 HTML。
 * Render the text-search page HTML.
 *
 * @param webview Webview 实例 / Webview instance.
 * @param nonce 脚本 nonce / Script nonce.
 * @returns 完整 HTML / Complete HTML document.
 */
function renderTextSearchHtml(webview: vscode.Webview, nonce: string): string {
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>CodeAtlas Text Search</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0;
    padding: 0;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    padding: 10px 12px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35));
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--vscode-editor-background);
  }
  .bar input[type="text"] {
    padding: 6px 8px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 3px;
    outline: none;
  }
  .bar input[type="text"]:focus { border-color: var(--vscode-focusBorder); }
  #root { flex: 1; min-width: 220px; }
  #query { flex: 1; min-width: 220px; }
  .bar select, .bar button {
    padding: 5px 8px;
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border: 0;
    border-radius: 3px;
    cursor: pointer;
  }
  .bar select {
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
  }
  .bar button:hover { background: var(--vscode-button-hoverBackground); }
  .bar button.secondary {
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    background: var(--vscode-button-secondaryBackground, transparent);
  }
  .bar label { display: inline-flex; gap: 4px; align-items: center; font-size: 12px; opacity: .85; }
  .count { font-size: 12px; opacity: .7; min-width: 36px; text-align: right; }
  .status { padding: 8px 12px; font-size: 12px; opacity: .75; }
  .status.error { color: var(--vscode-errorForeground); opacity: 1; }
  .file-group { margin-top: 4px; }
  .file-title {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 600;
    background: var(--vscode-sideBarSectionHeader-background, transparent);
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.18));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.18));
    cursor: pointer;
  }
  .file-title span:last-child { opacity: .6; font-weight: 400; }
  .hit {
    padding: 6px 12px;
    border-bottom: 1px solid transparent;
    cursor: pointer;
  }
  .hit:hover { background: var(--vscode-list-hoverBackground); }
  .hit.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .hit-line { display: flex; gap: 8px; align-items: baseline; font-family: var(--vscode-editor-font-family); font-size: 12px; }
  .hit-line .loc { opacity: .6; min-width: 64px; }
  .hit-line .preview { white-space: pre; overflow: hidden; text-overflow: ellipsis; }
  .context {
    margin-left: 72px;
    font-family: var(--vscode-editor-font-family);
    font-size: 12px;
    opacity: .45;
    white-space: pre;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  mark { background: var(--vscode-editor-findMatchHighlightBackground); color: inherit; }
  .empty { padding: 24px 12px; opacity: .6; text-align: center; }
  .hint { padding: 6px 12px; font-size: 11px; opacity: .55; }
  kbd {
    font-family: var(--vscode-editor-font-family);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35));
    border-radius: 3px;
    padding: 0 4px;
  }
</style>
</head>
<body>
  <div class="bar">
    <select id="workspace"><option value="">Workspace roots…</option></select>
    <input id="root" type="text" placeholder="Absolute folder path" />
    <button id="browse" class="secondary" type="button">Browse…</button>
  </div>
  <div class="bar">
    <input id="query" type="text" placeholder="Keyword in file contents" autofocus />
    <label><input id="case" type="checkbox" /> Aa</label>
    <label><input id="word" type="checkbox" /> Whole word</label>
    <button id="search" type="button">Search</button>
    <button id="cancel" class="secondary" type="button" disabled>Cancel</button>
    <span id="count" class="count"></span>
  </div>
  <div id="status" class="status">Choose a folder and enter a keyword.</div>
  <div id="results"></div>
  <div class="hint"><kbd>Enter</kbd> 搜索/打开 · <kbd>↑</kbd>/<kbd>↓</kbd> 选择 · <kbd>Ctrl/Cmd+Click</kbd> 侧开 · 只搜 C/C++/DTS 文本</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const workspaceSelect = document.getElementById('workspace');
  const rootInput = document.getElementById('root');
  const browse = document.getElementById('browse');
  const queryInput = document.getElementById('query');
  const caseInput = document.getElementById('case');
  const wordInput = document.getElementById('word');
  const searchButton = document.getElementById('search');
  const cancelButton = document.getElementById('cancel');
  const count = document.getElementById('count');
  const status = document.getElementById('status');
  const results = document.getElementById('results');
  let latestRequest = 0;
  let items = [];
  let visibleItems = [];
  let selected = -1;
  let searching = false;

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function setStatus(text, isError) {
    status.textContent = text || '';
    status.className = isError ? 'status error' : 'status';
  }

  function formatMs(value) {
    const ms = Number(value);
    if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
    if (ms >= 1000) return (ms / 1000).toFixed(ms >= 10_000 ? 0 : 1) + ' s';
    return (ms < 10 ? ms.toFixed(1) : String(Math.round(ms))) + ' ms';
  }

  function setSearching(value) {
    searching = value;
    searchButton.disabled = value;
    cancelButton.disabled = !value;
    searchButton.textContent = value ? 'Searching…' : 'Search';
  }

  /**
   * 输入变化时作废旧请求。
   * Invalidate the running request when the query changes.
   *
   * 大目录搜索可能持续很久；如果 Search 按钮一直禁用，用户会以为按钮失效。
   * 改关键字/选项后立即恢复按钮，并通知宿主取消旧搜索。
   */
  function markDirty() {
    if (searching) {
      latestRequest += 1;
      setSearching(false);
      vscode.postMessage({ type: 'cancel', requestId: latestRequest });
    }
    setStatus('Query changed — press Search or Enter.');
  }

  function requestSearch() {
    const root = rootInput.value.trim();
    const query = queryInput.value.trim();
    if (!root) {
      setStatus('Choose a folder first.', true);
      return;
    }
    if (!query) {
      items = [];
      visibleItems = [];
      selected = -1;
      count.textContent = '';
      results.innerHTML = '<div class="empty">Enter a keyword.</div>';
      setStatus('Enter a keyword.');
      return;
    }
    latestRequest += 1;
    items = [];
    visibleItems = [];
    selected = -1;
    count.textContent = '';
    results.innerHTML = '';
    setStatus('Searching…');
    setSearching(true);
    vscode.postMessage({
      type: 'search',
      requestId: latestRequest,
      root,
      query,
      caseSensitive: caseInput.checked,
      wholeWord: wordInput.checked,
    });
  }

  function requestCancel() {
    if (!searching) return;
    setStatus('Cancelling…');
    cancelButton.disabled = true;
    vscode.postMessage({ type: 'cancel', requestId: latestRequest });
  }

  function itemHtml(item, index) {
    const before = item.before.map((line) => '<div class="context">' + escapeHtml(line) + '</div>').join('');
    const after = item.after.map((line) => '<div class="context">' + escapeHtml(line) + '</div>').join('');
    const preview = escapeHtml(item.preview.slice(0, item.previewMatchStart)) +
      '<mark>' + escapeHtml(item.preview.slice(item.previewMatchStart, item.previewMatchStart + item.previewMatchLength)) + '</mark>' +
      escapeHtml(item.preview.slice(item.previewMatchStart + item.previewMatchLength));
    return '<div class="hit' + (index === selected ? ' selected' : '') + '" data-index="' + index + '">' +
      before +
      '<div class="hit-line"><span class="loc">' + (item.line + 1) + ':' + (item.character + 1) + '</span>' +
      '<span class="preview">' + preview + '</span></div>' +
      after + '</div>';
  }

  function render() {
    if (items.length === 0) {
      visibleItems = [];
      if (results.innerHTML === '') {
        results.innerHTML = '<div class="empty">No matches</div>';
      }
      count.textContent = '';
      return;
    }
    visibleItems = items.slice();
    const groups = new Map();
    for (const item of items) {
      if (!groups.has(item.path)) groups.set(item.path, []);
      groups.get(item.path).push(item);
    }
    let html = '';
    let index = 0;
    for (const [filePath, group] of groups) {
      html += '<div class="file-group"><div class="file-title" data-path="' + escapeHtml(filePath) + '">' +
        '<span>' + escapeHtml(filePath) + '</span><span>' + group.length + '</span></div>';
      for (const item of group) {
        html += itemHtml(item, index++);
      }
      html += '</div>';
    }
    results.innerHTML = html;
    const active = results.querySelector('.hit.selected');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function open(index, side) {
    const item = visibleItems[index];
    if (!item) return;
    vscode.postMessage({
      type: 'open',
      uri: item.uri,
      line: item.line,
      character: item.character,
      endLine: item.endLine,
      endCharacter: item.endCharacter,
      side: Boolean(side),
    });
  }

  workspaceSelect.addEventListener('change', () => {
    const selectedRoot = workspaceSelect.value;
    if (selectedRoot) {
      rootInput.value = selectedRoot;
      workspaceSelect.value = '';
      markDirty();
    }
  });
  rootInput.addEventListener('input', markDirty);
  queryInput.addEventListener('input', markDirty);
  caseInput.addEventListener('change', markDirty);
  wordInput.addEventListener('change', markDirty);
  browse.addEventListener('click', () => {
    vscode.postMessage({ type: 'pickFolder', currentPath: rootInput.value.trim() });
  });
  searchButton.addEventListener('click', requestSearch);
  cancelButton.addEventListener('click', requestCancel);
  queryInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      requestSearch();
    }
  });
  results.addEventListener('click', (event) => {
    const target = event.target.closest('.hit');
    if (!target) return;
    open(Number(target.dataset.index), event.ctrlKey || event.metaKey);
  });

  window.addEventListener('keydown', (event) => {
    const tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'TEXTAREA') return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      selected = Math.min(visibleItems.length - 1, selected + 1);
      render();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      selected = Math.max(0, selected - 1);
      render();
    } else if (event.key === 'Enter' && !searching) {
      event.preventDefault();
      open(selected, false);
    }
  });

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'config') {
      const roots = Array.isArray(message.roots) ? message.roots : [];
      workspaceSelect.innerHTML = '<option value="">Workspace roots…</option>' + roots.map((root) =>
        '<option value="' + escapeHtml(root.path) + '">' + escapeHtml(root.name) + '</option>').join('');
      if (!rootInput.value && message.defaultRoot) {
        rootInput.value = message.defaultRoot;
      }
      return;
    }
    if (message.type === 'setRoot' || message.type === 'folder') {
      if (typeof message.path === 'string' && message.path !== rootInput.value) {
        rootInput.value = message.path;
        markDirty();
      }
      return;
    }
    if (message.type === 'accepted') {
      if (message.requestId === latestRequest) setStatus('Searching…');
      return;
    }
    if (message.type === 'progress') {
      if (message.requestId !== latestRequest) return;
      const directories = Number(message.directories || 0);
      const filesFound = Number(message.filesFound || 0);
      const filesScanned = Number(message.filesScanned || 0);
      const matches = Number(message.matches || 0);
      const elapsed = formatMs(message.elapsedMs);
      if (message.phase === 'scanning') {
        count.textContent = '';
        setStatus('Scanning ' + directories + ' dirs · ' + filesFound + ' files found · ' + elapsed);
      } else {
        count.textContent = String(matches);
        setStatus('Scanned ' + directories + ' dirs · ' + filesFound + ' files · ' +
          filesScanned + ' read · ' + matches + ' matches · ' + elapsed);
      }
      return;
    }
    if (message.type === 'error') {
      if (message.requestId !== 0 && message.requestId !== latestRequest) return;
      setSearching(false);
      setStatus(message.message || 'Search failed', true);
      return;
    }
    if (message.type !== 'results') return;
    if (message.requestId !== latestRequest) return;
    items = Array.isArray(message.items) ? message.items : [];
    selected = items.length > 0 ? 0 : -1;
    setSearching(false);
    const totalMs = Number(message.elapsedMs || 0);
    const scanMs = Number(message.scanMs || 0);
    const searchMs = Number(message.searchMs || 0);
    const queueMs = Number(message.queueMs || 0);
    const timing = totalMs > 0
      ? ' · ' + formatMs(totalMs) + ' total (scan ' + formatMs(scanMs) +
        ', read ' + formatMs(searchMs) + ', queue ' + formatMs(queueMs) + ')'
      : '';
    if (message.cancelled) {
      setStatus('Search cancelled' + timing);
    } else if (message.truncated) {
      setStatus('Showing the first ' + items.length + ' matches; refine the keyword' + timing);
    } else {
      setStatus(items.length + ' matches in ' + Number(message.filesScanned || 0) + ' files' +
        (message.filesSkipped ? ' · ' + message.filesSkipped + ' skipped' : '') + timing);
    }
    count.textContent = String(items.length);
    results.innerHTML = '';
    render();
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

/**
 * @file Webview 全局搜索：显式查询、过滤、分组与分页。
 * Webview global search with explicit queries, filters, grouping, and paging.
 *
 * 职责 / Responsibilities:
 * - 创建/复用一个 Webview 面板，承载搜索输入、过滤与结果列表。
 * - 用户按 Search/Enter 才发给 IndexController，由 Worker 做 FTS5 粗筛、过滤与分页。
 * - 在 Webview 内做展示层分组/高亮与键盘导航，避免主线程重复渲染。
 *
 * 边界 / Boundaries:
 * - 不直接访问数据库或 Worker。
 * - 不加载外部资源；脚本使用 nonce CSP。
 * - 单页上限固定 200，总候选由 `codeatlas.search.maxCandidates` 控制。
 */

import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { SymbolKind, SymbolRecord } from '../core/types';
import { IndexController, type SearchPageRequest } from './controller';
import { SYMBOL_KIND_LABELS, SYMBOL_KIND_ORDER } from './symbolKinds';

/** 单页结果数 / Symbols fetched per page. */
const SEARCH_PAGE_SIZE = 200;
/** 模块下拉最多展示的模块数 / Maximum modules in the filter dropdown. */
const MAX_MODULES = 500;
/** 查询文本上限 / Maximum query length. */
const MAX_QUERY_LENGTH = 200;
/** 目录过滤文本上限 / Maximum path-filter length. */
const MAX_PATH_LENGTH = 300;

/** 发送给 Webview 的结果 DTO / Result DTO sent to the webview. */
interface SearchResultDto {
  id: number;
  name: string;
  qualifiedName: string;
  kind: string;
  uri: string;
  line: number;
  character: number;
  signature: string;
  conditional: boolean;
  conditionalExpr: string;
  moduleName: string;
  scope: string;
  role: string;
  path: string;
}

/** Webview 过滤条件 / Search filters from the webview. */
interface SearchFilters {
  kind?: SymbolKind;
  module?: string;
  pathPrefix: string;
  preferCurrentFile: boolean;
  preferCurrentScope: boolean;
}

/** 可用于过滤的符号种类 / Symbol kinds accepted from the webview. */
const KIND_SET = new Set<string>(SYMBOL_KIND_ORDER);

/**
 * 全局搜索面板。
 * Global search panel.
 *
 * 面板单例：重复执行命令时 reveal 已有面板，保留输入与结果。
 * Singleton panel: repeated commands reveal the existing panel.
 */
export class SearchPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  /**
   * 最后一次有效编辑器上下文。
   * Last valid editor context.
   *
   * Webview 获得焦点时 `activeTextEditor` 可能变成 undefined；不能因此丢掉
   * 用户刚才所在的文件与行号，否则“当前文件优先”会时有时无。
   */
  private editorContext: { uri: vscode.Uri; line: number } | undefined;
  /**
   * 从资源管理器右键带入的目录过滤。
   * Folder path filter supplied by the Explorer context menu.
   *
   * `undefined` 表示没有新的目录请求；空串表示工作区根（清除过滤）。
   * `undefined` means no new folder request; "" means workspace root (clear filter).
   */
  private folderRequest: string | undefined;
  /** Webview 是否已完成首轮脚本初始化 / Whether the webview finished its first script run. */
  private webviewReady = false;

  /**
   * 创建搜索面板控制器。
   * Create the search panel controller.
   *
   * @param controller 索引控制器 / Index controller.
   */
  constructor(private readonly controller: IndexController) {
    this.updateEditorContext(vscode.window.activeTextEditor);
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => this.updateEditorContext(editor)),
      // 光标在同一文件内移动时 activeTextEditor 不变，仍需更新行号。
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (event.textEditor === vscode.window.activeTextEditor) {
          this.updateEditorContext(event.textEditor);
        }
      }),
    );
  }

  /**
   * 打开或聚焦搜索面板。
   * Open or focus the search panel.
   *
   * @param folderUri 资源管理器右键的目录；命令面板打开时省略 / Folder from Explorer; omitted from the palette.
   */
  show(folderUri?: vscode.Uri): void {
    if (folderUri) {
      this.folderRequest = folderPrefix(folderUri);
    }
    this.updateEditorContext(vscode.window.activeTextEditor);
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
      void this.sendFacets();
      void this.sendFolderRequest();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'codeatlas.search',
      'CodeAtlas Search',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      },
    );
    this.panel = panel;
    this.webviewReady = false;

    const nonce = randomBytes(16).toString('base64');
    panel.webview.html = renderSearchHtml(panel.webview, nonce);
    panel.onDidDispose(
      () => {
        this.panel = undefined;
        this.webviewReady = false;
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

  /** 释放面板与监听 / Dispose the panel and listeners. */
  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    this.webviewReady = false;
    this.folderRequest = undefined;
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  /** 记录最后一次有效编辑器上下文 / Remember the last valid editor context. */
  private updateEditorContext(editor: vscode.TextEditor | undefined): void {
    if (!editor) {
      return;
    }
    this.editorContext = {
      uri: editor.document.uri,
      line: editor.selection.active.line,
    };
  }

  /** 把目录过滤请求发给 Webview / Send the folder-filter request to the webview. */
  private async sendFolderRequest(): Promise<void> {
    if (!this.panel || !this.webviewReady || this.folderRequest === undefined) {
      return;
    }
    await this.panel.webview.postMessage({ type: 'folder', path: this.folderRequest });
    this.folderRequest = undefined;
  }

  /** 把模块列表发给 Webview / Send module facets to the webview. */
  private async sendFacets(): Promise<void> {
    if (!this.panel) {
      return;
    }
    try {
      const modules = await this.controller.listModules(MAX_MODULES);
      await this.panel.webview.postMessage({ type: 'facets', modules });
    } catch {
      // 模块列表只是筛选辅助；失败时保留现有下拉内容。
    }
  }

  /** 处理 Webview 消息 / Handle a webview message. */
  private async handleMessage(message: unknown): Promise<void> {
    if (!message || typeof message !== 'object') {
      return;
    }
    const data = message as {
      type?: unknown;
      query?: unknown;
      requestId?: unknown;
      offset?: unknown;
      filters?: unknown;
      uri?: unknown;
      line?: unknown;
      character?: unknown;
      side?: unknown;
    };

    if (data.type === 'ready') {
      this.webviewReady = true;
      await this.sendFacets();
      await this.sendFolderRequest();
      return;
    }

    if (data.type === 'facets') {
      await this.sendFacets();
      return;
    }

    if (data.type === 'search') {
      const query = String(data.query ?? '').slice(0, MAX_QUERY_LENGTH);
      const requestId = Number(data.requestId ?? 0);
      const offset = Math.max(0, Math.floor(Number(data.offset ?? 0)));
      const filters = parseFilters(data.filters);
      if (!query.trim()) {
        await this.panel?.webview.postMessage({
          type: 'results',
          requestId,
          query,
          results: [],
          hasMore: false,
          offset: 0,
          append: false,
          elapsedMs: 0,
          queueMs: 0,
          workerMs: 0,
        });
        return;
      }
      const useContext = filters.preferCurrentFile || filters.preferCurrentScope;
      const request: SearchPageRequest = {
        query,
        offset,
        limit: SEARCH_PAGE_SIZE,
        kinds: filters.kind ? [filters.kind] : undefined,
        modules: filters.module !== undefined ? [filters.module] : undefined,
        pathPrefix: filters.pathPrefix || undefined,
        preferCurrentFile: filters.preferCurrentFile,
        preferCurrentScope: filters.preferCurrentScope,
        currentUri: useContext ? this.editorContext?.uri : undefined,
        currentLine: useContext ? this.editorContext?.line : undefined,
      };
      try {
        const measured = await this.controller.searchPageMeasured(request);
        await this.panel?.webview.postMessage({
          type: 'results',
          requestId,
          query,
          results: measured.page.items.map(toDto),
          hasMore: measured.page.hasMore,
          offset,
          append: offset > 0,
          elapsedMs: measured.timing.totalMs,
          queueMs: measured.timing.queueMs,
          workerMs: measured.timing.workMs,
        });
      } catch (error) {
        await this.panel?.webview.postMessage({
          type: 'error',
          requestId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (data.type === 'open') {
      const uri = String(data.uri ?? '');
      const line = Number(data.line ?? 0);
      const character = Number(data.character ?? 0);
      if (!uri) {
        return;
      }
      if (data.side === true) {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
        const position = new vscode.Position(line, character);
        await vscode.window.showTextDocument(document, {
          viewColumn: vscode.ViewColumn.Beside,
          preview: true,
          selection: new vscode.Range(position, position),
        });
      } else {
        await vscode.commands.executeCommand('codeatlas.openSymbol', uri, line, character);
      }
    }
  }
}

/**
 * 把资源管理器目录转换为搜索路径前缀。
 * Convert an Explorer folder to a search path prefix.
 *
 * 工作区根返回空串（不限制路径）；工作区外的目录保留绝对路径，Store 支持
 * 绝对前缀比较。
 * Workspace root yields ""; outside folders keep their absolute path.
 *
 * @param uri 目录 URI / Folder URI.
 * @returns `/` 分隔的路径前缀 / Slash-separated path prefix.
 */
function folderPrefix(uri: vscode.Uri): string {
  const relative = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
  return relative === '.' ? '' : relative;
}

/** 解析并收紧 Webview 过滤条件 / Validate and clamp webview filters. */
function parseFilters(value: unknown): SearchFilters {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const kind =
    typeof raw.kind === 'string' && KIND_SET.has(raw.kind) ? (raw.kind as SymbolKind) : undefined;
  const module =
    typeof raw.module === 'string' && raw.module.length <= MAX_QUERY_LENGTH
      ? raw.module
      : undefined;
  const pathPrefix =
    typeof raw.pathPrefix === 'string'
      ? raw.pathPrefix.slice(0, MAX_PATH_LENGTH).trim()
      : '';
  return {
    kind,
    module,
    pathPrefix,
    preferCurrentFile: raw.preferCurrentFile !== false,
    preferCurrentScope: raw.preferCurrentScope === true,
  };
}

/** 转换为 Webview DTO / Convert a symbol record to a webview DTO. */
function toDto(record: SymbolRecord): SearchResultDto {
  return {
    id: record.id,
    name: record.name,
    qualifiedName: record.qualifiedName,
    kind: record.kind,
    uri: record.uri,
    line: record.line,
    character: record.character,
    signature: record.signature,
    conditional: record.conditional,
    conditionalExpr: record.conditionalExpr,
    moduleName: record.moduleName,
    scope: record.scope,
    role: record.role,
    path: vscode.workspace
      .asRelativePath(vscode.Uri.parse(record.uri))
      .replace(/\\/g, '/'),
  };
}

/**
 * 渲染搜索页 HTML。
 * Render the search page HTML.
 *
 * 所有动态文本都在 Webview 内通过 textContent/转义后写入；HTML 里不拼接符号数据。
 * All symbol data is rendered client-side with escaping, never interpolated into HTML.
 *
 * @param webview Webview 实例 / Webview instance.
 * @param nonce 脚本 nonce / Script nonce.
 * @returns 完整 HTML / Complete HTML document.
 */
function renderSearchHtml(webview: vscode.Webview, nonce: string): string {
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  const kindOptions = SYMBOL_KIND_ORDER.map(
    (kind) => `<option value="${kind}">${SYMBOL_KIND_LABELS[kind]}</option>`,
  ).join('');
  const kindLabels = JSON.stringify(SYMBOL_KIND_LABELS);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>CodeAtlas Search</title>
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
  .search-bar {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 10px 12px;
    background: var(--vscode-editor-background);
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35));
  }
  .search-bar input {
    flex: 1;
    min-width: 0;
    padding: 6px 8px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 3px;
    outline: none;
  }
  .search-bar input:focus { border-color: var(--vscode-focusBorder); }
  .search-bar button {
    padding: 6px 14px;
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border: 0;
    border-radius: 3px;
    cursor: pointer;
    white-space: nowrap;
  }
  .search-bar button:hover { background: var(--vscode-button-hoverBackground); }
  .search-bar button:disabled { opacity: .55; cursor: default; }
  .count { font-size: 12px; opacity: .7; min-width: 36px; text-align: right; }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 10px;
    align-items: center;
    padding: 8px 12px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.2));
    font-size: 12px;
  }
  .filters select,
  .filters input[type="text"] {
    padding: 3px 6px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 3px;
    font-size: 12px;
  }
  .filters input[type="text"] { width: 180px; }
  .filters label { display: inline-flex; gap: 4px; align-items: center; opacity: .85; }
  .filters .spacer { flex: 1; }
  .status { display: block; padding: 7px 12px; font-size: 12px; opacity: .75; }
  .status:empty { display: none; }
  .status.error {
    color: var(--vscode-errorForeground);
    opacity: 1;
    background: var(--vscode-inputValidation-errorBackground, transparent);
  }
  .group { margin-top: 2px; }
  .group-title {
    display: flex;
    justify-content: space-between;
    padding: 5px 12px;
    font-size: 11px;
    letter-spacing: .04em;
    text-transform: uppercase;
    opacity: .65;
    background: var(--vscode-sideBarSectionHeader-background, transparent);
    border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,.18));
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.18));
  }
  .result {
    padding: 6px 12px;
    cursor: pointer;
    border-bottom: 1px solid transparent;
  }
  .result:hover { background: var(--vscode-list-hoverBackground); }
  .result.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .row1 { display: flex; gap: 8px; align-items: baseline; }
  .kind {
    font-size: 11px;
    text-transform: uppercase;
    opacity: .65;
    min-width: 64px;
  }
  .name { font-weight: 600; }
  .meta { font-size: 12px; opacity: .75; margin-left: 72px; }
  .signature {
    font-family: var(--vscode-editor-font-family);
    font-size: 12px;
    opacity: .85;
    margin: 2px 0 0 72px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  mark { background: var(--vscode-editor-findMatchHighlightBackground); color: inherit; }
  .empty { padding: 24px 12px; opacity: .6; text-align: center; }
  .hint { padding: 6px 12px; font-size: 11px; opacity: .55; }
  .footer { padding: 10px 12px; text-align: center; }
  .footer button {
    padding: 5px 14px;
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border: 0;
    border-radius: 3px;
    cursor: pointer;
  }
  .footer button:hover { background: var(--vscode-button-hoverBackground); }
  kbd {
    font-family: var(--vscode-editor-font-family);
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35));
    border-radius: 3px;
    padding: 0 4px;
  }
</style>
</head>
<body>
  <div class="search-bar">
    <input id="query" type="text" placeholder="Search C/C++ symbols (Enter to search)" autofocus />
    <button id="search" type="button">Search</button>
    <span id="count" class="count"></span>
  </div>
  <div class="filters">
    <select id="kind"><option value="*">All kinds</option>${kindOptions}</select>
    <select id="module"><option value="*">All modules</option><option value="">No module</option></select>
    <input id="path" type="text" placeholder="Path prefix (e.g. kernel/drivers)" />
    <label><input id="prefer-file" type="checkbox" checked /> 当前文件</label>
    <label><input id="prefer-scope" type="checkbox" /> 当前作用域</label>
    <span class="spacer"></span>
    <select id="group">
      <option value="none">No grouping</option>
      <option value="kind">Group by kind</option>
      <option value="module">Group by module</option>
      <option value="directory">Group by directory</option>
    </select>
  </div>
  <div id="status" class="status"></div>
  <div id="results"></div>
  <div id="footer" class="footer"></div>
  <div class="hint"><kbd>↑</kbd>/<kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 搜索/跳转 · <kbd>Ctrl/Cmd+Click</kbd> 侧开</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const KIND_LABELS = ${kindLabels};
  const input = document.getElementById('query');
  const count = document.getElementById('count');
  const kindSelect = document.getElementById('kind');
  const moduleSelect = document.getElementById('module');
  const pathInput = document.getElementById('path');
  const preferFile = document.getElementById('prefer-file');
  const preferScope = document.getElementById('prefer-scope');
  const groupSelect = document.getElementById('group');
  const searchButton = document.getElementById('search');
  const status = document.getElementById('status');
  const results = document.getElementById('results');
  const footer = document.getElementById('footer');
  let latestRequest = 0;
  let lastSearchKey = '';
  let searching = false;
  let items = [];
  let visibleItems = [];
  let selected = -1;
  let hasMore = false;

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeRegExp(value) {
    return value.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
  }

  function highlight(value, query) {
    const parts = query.split(/[^A-Za-z0-9_]+/).filter(Boolean);
    if (parts.length === 0) return escapeHtml(value);
    const regex = new RegExp('(' + parts.map(escapeRegExp).join('|') + ')', 'ig');
    let result = '';
    let last = 0;
    let match;
    while ((match = regex.exec(value)) !== null) {
      result += escapeHtml(value.slice(last, match.index));
      result += '<mark>' + escapeHtml(match[0]) + '</mark>';
      last = match.index + match[0].length;
    }
    result += escapeHtml(value.slice(last));
    return result;
  }

  function currentFilters() {
    const filters = {
      preferCurrentFile: preferFile.checked,
      preferCurrentScope: preferScope.checked,
      pathPrefix: pathInput.value.trim(),
    };
    if (kindSelect.value !== '*') filters.kind = kindSelect.value;
    if (moduleSelect.value !== '*') filters.module = moduleSelect.value;
    return filters;
  }

  function currentSearchKey() {
    return input.value.trim() + '\\n' + JSON.stringify(currentFilters());
  }

  function formatMs(value) {
    const ms = Number(value);
    if (!Number.isFinite(ms) || ms <= 0) return '0 ms';
    return (ms < 10 ? ms.toFixed(1) : String(Math.round(ms))) + ' ms';
  }

  function setStatus(text, isError) {
    status.textContent = text || '';
    status.className = isError ? 'status error' : 'status';
  }

  function setSearching(value) {
    searching = value;
    searchButton.disabled = value;
    searchButton.textContent = value ? 'Searching…' : 'Search';
    input.setAttribute('aria-busy', value ? 'true' : 'false');
  }

  function markDirty() {
    if (searching) {
      // 让旧请求的响应失效；Worker 仍会跑完，但不会覆盖当前输入。
      latestRequest += 1;
      setSearching(false);
    }
    setStatus(input.value.trim() ? 'Query changed — press Search or Enter.' : 'Type to search indexed symbols.');
  }

  function groupKey(item) {
    if (groupSelect.value === 'kind') return item.kind;
    if (groupSelect.value === 'module') return item.moduleName || 'No module';
    if (groupSelect.value === 'directory') {
      const slash = item.path.lastIndexOf('/');
      return slash >= 0 ? item.path.slice(0, slash) : '.';
    }
    return '';
  }

  function buildVisibleItems() {
    if (groupSelect.value === 'none') {
      return items.slice();
    }
    const groups = new Map();
    for (const item of items) {
      const key = groupKey(item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const ordered = [];
    for (const group of groups.values()) {
      for (const item of group) ordered.push(item);
    }
    return ordered;
  }

  function groupTitle(key) {
    if (groupSelect.value === 'kind') return KIND_LABELS[key] || key;
    return key;
  }

  function itemHtml(item, index, query) {
    const sig = item.signature
      ? '<div class="signature">' + escapeHtml(item.signature) + '</div>'
      : '';
    const conditional = item.conditional
      ? ' · conditional: ' + escapeHtml(item.conditionalExpr)
      : '';
    return '<div class="result' + (index === selected ? ' selected' : '') +
      '" data-index="' + index + '">' +
      '<div class="row1"><span class="kind">' + escapeHtml(item.kind) + '</span>' +
      '<span class="name">' + highlight(item.name, query) + '</span></div>' +
      '<div class="meta">' + highlight(item.qualifiedName, query) + ' · ' +
      escapeHtml(item.path) + ':' + (item.line + 1) + conditional + '</div>' + sig + '</div>';
  }

  function render() {
    count.textContent = items.length ? String(items.length) + (hasMore ? '+' : '') : '';
    if (items.length === 0) {
      visibleItems = [];
      results.innerHTML = input.value.trim()
        ? '<div class="empty">No symbols</div>'
        : '<div class="empty">Type to search indexed symbols</div>';
      footer.innerHTML = '';
      return;
    }
    visibleItems = buildVisibleItems();
    const query = input.value;
    let html = '';
    if (groupSelect.value === 'none') {
      html = visibleItems.map((item, index) => itemHtml(item, index, query)).join('');
    } else {
      const groups = new Map();
      for (const item of items) {
        const key = groupKey(item);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      let index = 0;
      for (const [key, group] of groups) {
        html += '<div class="group"><div class="group-title"><span>' +
          escapeHtml(groupTitle(key)) + '</span><span>' + group.length + '</span></div>';
        for (const item of group) {
          html += itemHtml(item, index++, query);
        }
        html += '</div>';
      }
    }
    results.innerHTML = html;
    footer.innerHTML = hasMore ? '<button id="load-more" type="button">Load more</button>' : '';
    const active = results.querySelector('.result.selected');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function postSearch(requestId, offset) {
    vscode.postMessage({
      type: 'search',
      query: input.value,
      requestId,
      offset,
      filters: currentFilters(),
    });
  }

  function searchNow() {
    if (searching && currentSearchKey() === lastSearchKey) {
      return;
    }
    const query = input.value.trim();
    if (!query) {
      latestRequest += 1;
      items = [];
      visibleItems = [];
      selected = -1;
      hasMore = false;
      setSearching(false);
      setStatus('Type to search indexed symbols.');
      render();
      return;
    }
    const requestId = ++latestRequest;
    lastSearchKey = currentSearchKey();
    items = [];
    visibleItems = [];
    selected = -1;
    hasMore = false;
    setStatus('Searching…');
    setSearching(true);
    results.innerHTML = '';
    footer.innerHTML = '';
    postSearch(requestId, 0);
  }

  function appendResults(message) {
    const next = Array.isArray(message.results) ? message.results : [];
    items = message.append ? items.concat(next) : next;
    hasMore = message.hasMore === true;
    selected = message.append && items.length > 0 ? Math.min(selected, items.length - 1) : (items.length > 0 ? 0 : -1);
    render();
  }

  function applyFacets(modules) {
    const current = moduleSelect.value;
    const options = ['<option value="*">All modules</option>', '<option value="">No module</option>'];
    for (const module of Array.isArray(modules) ? modules : []) {
      if (!module || typeof module.name !== 'string' || !module.name) continue;
      options.push('<option value="' + escapeHtml(module.name) + '">' +
        escapeHtml(module.name) + ' (' + Number(module.files || 0) + ')</option>');
    }
    moduleSelect.innerHTML = options.join('');
    moduleSelect.value = current;
    if (moduleSelect.value !== current && current && current !== '*') {
      const option = document.createElement('option');
      option.value = current;
      option.textContent = current;
      moduleSelect.appendChild(option);
      moduleSelect.value = current;
    }
  }

  function mergeResultModules(results) {
    const known = new Set(Array.from(moduleSelect.options).map((option) => option.value));
    for (const item of Array.isArray(results) ? results : []) {
      if (!item.moduleName || known.has(item.moduleName)) continue;
      known.add(item.moduleName);
      const option = document.createElement('option');
      option.value = item.moduleName;
      option.textContent = item.moduleName;
      moduleSelect.appendChild(option);
    }
  }

  input.addEventListener('input', markDirty);
  pathInput.addEventListener('input', markDirty);
  kindSelect.addEventListener('change', markDirty);
  moduleSelect.addEventListener('change', markDirty);
  preferFile.addEventListener('change', markDirty);
  preferScope.addEventListener('change', markDirty);
  searchButton.addEventListener('click', searchNow);
  groupSelect.addEventListener('change', () => {
    selected = visibleItems.length > 0 ? 0 : -1;
    render();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      selected = Math.min(visibleItems.length - 1, selected + 1);
      render();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      selected = Math.max(0, selected - 1);
      render();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (currentSearchKey() === lastSearchKey && visibleItems.length > 0) {
        open(selected, event.ctrlKey || event.metaKey);
      } else {
        searchNow();
      }
    }
  });

  results.addEventListener('click', (event) => {
    const target = event.target.closest('.result');
    if (!target) return;
    open(Number(target.dataset.index), event.ctrlKey || event.metaKey);
  });

  footer.addEventListener('click', (event) => {
    if (!event.target.closest('#load-more')) return;
    const requestId = ++latestRequest;
    setStatus('Loading more…');
    postSearch(requestId, items.length);
  });

  function open(index, side) {
    const item = visibleItems[index];
    if (!item) return;
    vscode.postMessage({
      type: 'open',
      uri: item.uri,
      line: item.line,
      character: item.character,
      side: Boolean(side),
    });
  }

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || message.type === 'facets') {
      if (message && message.type === 'facets') applyFacets(message.modules);
      return;
    }
    if (message.type === 'folder') {
      pathInput.value = typeof message.path === 'string' ? message.path : '';
      markDirty();
      input.focus();
      setStatus(pathInput.value
        ? 'Folder filter: ' + pathInput.value + '. Type a query and press Search.'
        : 'Type a query and press Search.');
      return;
    }
    if (message.type === 'error') {
      if (message.requestId !== latestRequest) return;
      setSearching(false);
      setStatus(message.message || 'Search failed', true);
      return;
    }
    if (message.type !== 'results') return;
    if (message.requestId !== latestRequest) return;
    setSearching(false);
    mergeResultModules(message.results);
    appendResults(message);
    const totalMs = Number(message.elapsedMs || 0);
    const queueMs = Number(message.queueMs || 0);
    const workerMs = Number(message.workerMs || 0);
    const timing = totalMs > 0
      ? ' · ' + formatMs(totalMs) + ' total (queue ' + formatMs(queueMs) + ', worker ' + formatMs(workerMs) + ')'
      : '';
    const countText = items.length === 0
      ? 'No symbols'
      : String(items.length) + (hasMore ? '+' : '') + ' result' + (items.length === 1 ? '' : 's');
    setStatus(countText + timing);
  });

  setStatus('Type a query, then press Search or Enter.');
  vscode.postMessage({ type: 'ready' });
  render();
</script>
</body>
</html>`;
}

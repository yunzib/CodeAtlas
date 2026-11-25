/**
 * @file Webview 全局搜索：输入即查询、键盘选择与跳转。
 * Webview global search with instant queries, keyboard selection, and navigation.
 *
 * 职责 / Responsibilities:
 * - 创建/复用一个 Webview 面板，承载搜索输入与结果列表。
 * - 把输入防抖后发给 IndexController，由 Worker 做 FTS5 粗筛。
 * - 在 Webview 内做展示层排序/高亮与键盘导航，避免主线程重复渲染。
 *
 * 边界 / Boundaries:
 * - 不直接访问数据库或 Worker。
 * - 不加载外部资源；脚本使用 nonce CSP。
 * - 结果集上限由 `codeatlas.search.maxCandidates` 控制。
 */

import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { SymbolRecord } from '../core/types';
import { IndexController } from './controller';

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
  path: string;
}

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
   * 创建搜索面板控制器。
   * Create the search panel controller.
   *
   * @param controller 索引控制器 / Index controller.
   */
  constructor(private readonly controller: IndexController) {}

  /** 打开或聚焦搜索面板 / Open or focus the search panel. */
  show(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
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

    const nonce = randomBytes(16).toString('base64');
    panel.webview.html = renderSearchHtml(panel.webview, nonce);
    panel.onDidDispose(
      () => {
        this.panel = undefined;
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
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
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
      uri?: unknown;
      line?: unknown;
      character?: unknown;
      side?: unknown;
    };

    if (data.type === 'search') {
      const query = String(data.query ?? '').slice(0, 200);
      const requestId = Number(data.requestId ?? 0);
      if (!query.trim()) {
        await this.panel?.webview.postMessage({ type: 'results', requestId, query, results: [] });
        return;
      }
      const editor = vscode.window.activeTextEditor;
      try {
        const records = await this.controller.search(
          query,
          editor?.document.uri.toString(),
          editor?.selection.active.line,
        );
        await this.panel?.webview.postMessage({
          type: 'results',
          requestId,
          query,
          results: records.map(toDto),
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
    path: vscode.workspace.asRelativePath(vscode.Uri.parse(record.uri)),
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
    display: flex;
    flex-direction: column;
    height: 100vh;
  }
  .search-bar {
    display: flex;
    gap: 8px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.35));
    position: sticky;
    top: 0;
    background: var(--vscode-editor-background);
    z-index: 2;
  }
  #query {
    flex: 1;
    padding: 6px 8px;
    font-size: 14px;
    color: var(--vscode-input-foreground);
    background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
    outline: none;
  }
  #query:focus { border-color: var(--vscode-focusBorder); }
  .count { align-self: center; opacity: .7; font-size: 12px; white-space: nowrap; }
  #results { overflow: auto; flex: 1; padding: 4px 0 12px; }
  .result {
    padding: 6px 12px;
    border-left: 2px solid transparent;
    cursor: pointer;
  }
  .result:hover { background: var(--vscode-list-hoverBackground); }
  .result.selected {
    background: var(--vscode-list-activeSelectionBackground);
    color: var(--vscode-list-activeSelectionForeground);
    border-left-color: var(--vscode-focusBorder);
  }
  .row1 { display: flex; align-items: baseline; gap: 8px; }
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
    <input id="query" type="text" placeholder="Search C/C++ symbols (Ctrl/Cmd+Enter to open aside)" autofocus />
    <span id="count" class="count"></span>
  </div>
  <div id="results"></div>
  <div class="hint"><kbd>↑</kbd>/<kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 跳转 · <kbd>Ctrl/Cmd+Click</kbd> 侧开</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const input = document.getElementById('query');
  const results = document.getElementById('results');
  const count = document.getElementById('count');
  let latestRequest = 0;
  let debounceTimer = 0;
  let items = [];
  let selected = -1;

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

  function render() {
    count.textContent = items.length ? String(items.length) : '';
    if (items.length === 0) {
      results.innerHTML = input.value.trim()
        ? '<div class="empty">No symbols</div>'
        : '<div class="empty">Type to search indexed symbols</div>';
      return;
    }
    const query = input.value;
    results.innerHTML = items.map((item, index) => {
      const sig = item.signature ? '<div class="signature">' + escapeHtml(item.signature) + '</div>' : '';
      const conditional = item.conditional ? ' · conditional: ' + escapeHtml(item.conditionalExpr) : '';
      return '<div class="result' + (index === selected ? ' selected' : '') + '" data-index="' + index + '">' +
        '<div class="row1"><span class="kind">' + escapeHtml(item.kind) + '</span>' +
        '<span class="name">' + highlight(item.name, query) + '</span></div>' +
        '<div class="meta">' + highlight(item.qualifiedName, query) + ' · ' +
        escapeHtml(item.path) + ':' + (item.line + 1) + conditional + '</div>' + sig + '</div>';
    }).join('');
    const active = results.querySelector('.result.selected');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function requestSearch() {
    latestRequest += 1;
    vscode.postMessage({ type: 'search', query: input.value, requestId: latestRequest });
  }

  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(requestSearch, 120);
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      selected = Math.min(items.length - 1, selected + 1);
      render();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      selected = Math.max(0, selected - 1);
      render();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      open(selected, event.ctrlKey || event.metaKey);
    }
  });

  results.addEventListener('click', (event) => {
    const target = event.target.closest('.result');
    if (!target) return;
    open(Number(target.dataset.index), event.ctrlKey || event.metaKey);
  });

  function open(index, side) {
    const item = items[index];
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
    if (!message || message.type !== 'results') return;
    if (message.requestId !== latestRequest) return;
    items = Array.isArray(message.results) ? message.results : [];
    selected = items.length > 0 ? 0 : -1;
    render();
  });

  render();
</script>
</body>
</html>`;
}

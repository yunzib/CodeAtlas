/**
 * @file 扩展控制器：管理 Worker 生命周期、文件监听、状态栏与命令。
 * Extension controller that manages the worker lifecycle, file watchers, status bar, and commands.
 *
 * 职责 / Responsibilities:
 * - 读取配置并启动索引 Worker。
 * - 把文件系统变化转成增量索引请求。
 * - 向 Provider 暴露搜索与定义查询。
 * 边界 / Boundaries:
 * - 不做解析或索引，不直接访问 SQLite。
 */

import path from 'node:path';
import * as vscode from 'vscode';
import { SOURCE_GLOB } from '../core/constants';
import { IndexWorkerClient } from '../core/rpc';
import { emptySyntaxSnapshot, SyntaxSnapshot } from '../core/syntax';
import type { FileRecord, IndexStatus, ModuleInfo, SearchOptions, SymbolKind, SymbolRecord } from '../core/types';
import { isIndexEnabled, maxCandidates, readIndexConfig } from './config';
import { StatusBar } from './status';

/**
 * 索引控制器。
 * Index controller.
 *
 * 主线程只负责生命周期、配置、文件监听与 UI；解析、SQLite、排序全部在 Worker 内，
 * 保证扩展宿主在索引 Linux 内核级代码库时仍可响应。
 * The host only manages lifecycle, settings, watchers, and UI; heavy work stays in the worker.
 */
export class IndexController implements vscode.Disposable {
  private client: IndexWorkerClient | undefined;
  private watcher: vscode.FileSystemWatcher | undefined;
  private clientEvents: { dispose(): void } | undefined;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly statusBar = new StatusBar('codeatlas.showStatus');
  private readonly statusEmitter = new vscode.EventEmitter<IndexStatus>();
  /** 状态事件；侧边栏在索引完成后刷新 / Status events used by the sidebar tree. */
  readonly onDidChangeStatus = this.statusEmitter.event;
  private status: IndexStatus = {
    phase: 'idle',
    totalFiles: 0,
    processedFiles: 0,
    indexedFiles: 0,
    symbols: 0,
  };
  private disposed = false;

  /**
   * 创建索引控制器。
   * Create the index controller.
   *
   * @param context 扩展上下文，提供存储目录与生命周期 / Extension context.
   * @param output 诊断输出通道 / Diagnostic output channel.
   */
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {
    this.disposables.push(this.statusBar);
    this.disposables.push(this.statusEmitter);
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('codeatlas')) {
          void this.onConfigurationChanged(event);
        }
      }),
    );
  }

  /**
   * 启动索引与语法 Worker。
   * Start the indexing and syntax worker.
   *
   * 没有工作区目录时仍启动 Worker：不索引任何文件，但语义高亮、折叠、
   * 诊断、悬停与补全可在单个打开的文件上工作。
   * The worker also starts without a workspace so single-file syntax features work.
   */
  start(): void {
    if (this.disposed || this.client) {
      return;
    }
    if (!isIndexEnabled()) {
      this.updateStatus({
        phase: 'disabled',
        totalFiles: 0,
        processedFiles: 0,
        indexedFiles: 0,
        symbols: 0,
        message: 'Indexing is disabled in settings.',
      });
      return;
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    const workerPath = vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'indexWorker.js').fsPath;
    const wasmDir = vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'wasm').fsPath;
    const workspaceRoots = folders.map((folder) => folder.uri.fsPath);
    // 有工作区时按构想文档落盘到 <workspace>/.vscode/cache/；
    // 单文件模式没有工作区，退回扩展存储目录，只用于语法/空索引。
    const cacheDir =
      workspaceRoots.length > 0
        ? path.join(workspaceRoots[0]!, '.vscode', 'cache', 'codeatlas')
        : (this.context.storageUri ?? this.context.globalStorageUri).fsPath;

    this.output.appendLine(`[CodeAtlas] starting worker: ${workerPath}`);
    const client = new IndexWorkerClient(workerPath);
    this.client = client;
    this.clientEvents = client.onEvent((event, data) => {
      if (event === 'status') {
        this.updateStatus(data as IndexStatus);
      } else if (event === 'error') {
        const error = data as { message?: string; stack?: string };
        this.output.appendLine(`[CodeAtlas] worker error: ${error.message ?? 'unknown'}`);
        if (error.stack) {
          this.output.appendLine(error.stack);
        }
      }
    });

    // 监听 glob 由 SOURCE_EXTENSIONS 派生，保证与扫描器支持的类型完全一致。
    // 单文件模式没有工作区，不创建 watcher。
    if (workspaceRoots.length > 0) {
      this.watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
      this.watcher.onDidCreate((uri) => this.scheduleIndex(uri));
      this.watcher.onDidChange((uri) => this.scheduleIndex(uri));
      this.watcher.onDidDelete((uri) => this.removeIndex(uri));
    }

    // init 在后台完成首次索引；不 await，避免激活流程被大工作区阻塞。
    void client
      .request('init', {
        folders: workspaceRoots,
        cacheDir,
        wasmDir,
        config: readIndexConfig(),
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.output.appendLine(`[CodeAtlas] init failed: ${message}`);
        this.updateStatus({
          phase: 'error',
          totalFiles: 0,
          processedFiles: 0,
          indexedFiles: 0,
          symbols: 0,
          message,
        });
      });
  }

  /**
   * 重新扫描工作区。
   * Rescan the workspace.
   *
   * 没有活动 Worker 时退化为启动流程；否则强制重解析全部文件。
   * Falls back to start() when no worker is running.
   */
  async reindex(): Promise<void> {
    if (!this.client) {
      this.start();
      return;
    }
    try {
      await this.client.request('reindex', { force: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[CodeAtlas] reindex failed: ${message}`);
      void vscode.window.showErrorMessage(`CodeAtlas reindex failed: ${message}`);
    }
  }

  /**
   * 搜索符号；空查询直接返回，避免无意义的 Worker 往返。
   * Search symbols; empty queries short-circuit.
   *
   * @param query 用户输入 / User query.
   * @param currentUri 当前文件，用于同文件优先 / Current file for same-file preference.
   * @param currentLine 当前行（0-based），用于距离排序 / Current 0-based line.
   * @returns 已排序的候选符号 / Ranked candidates.
   */
  async search(query: string, currentUri?: string, currentLine?: number): Promise<SymbolRecord[]> {
    if (!this.client || query.trim().length === 0) {
      return [];
    }
    const options: SearchOptions = { query, limit: maxCandidates() };
    if (currentUri) {
      options.currentUri = currentUri;
      options.currentLine = currentLine;
    }
    return this.client.request<SymbolRecord[]>('search', options);
  }

  /**
   * 查找定义候选。
   * Find definition candidates.
   *
   * @param word 光标处的标识符 / Identifier under the cursor.
   * @param currentUri 当前文件 URI，用于同文件优先 / Current file URI for same-file preference.
   * @param currentLine 当前行（0-based），用于距离排序 / Current 0-based line for proximity.
   * @param kinds 语法上下文限定的符号种类 / Symbol kinds allowed by the syntax context.
   * @returns 已排序的候选符号 / Ranked candidates.
   */
  async findDefinitions(
    word: string,
    currentUri: string,
    currentLine: number,
    kinds?: SymbolKind[],
  ): Promise<SymbolRecord[]> {
    if (!this.client || word.trim().length === 0) {
      return [];
    }
    const options: SearchOptions = {
      query: word,
      limit: maxCandidates(),
      currentUri,
      currentLine,
      kinds,
    };
    return this.client.request<SymbolRecord[]>('definitions', options);
  }

  /**
   * 请求语法分析快照。
   * Request a syntax-analysis snapshot.
   *
   * @param uri 文档 URI / Document URI.
   * @param text 文档全文 / Full text.
   * @param version 文档版本号 / Document version.
   * @returns 诊断、折叠与语义标记 / Diagnostics, folds, and tokens.
   * @throws 当 Worker 请求失败时抛出 / If the worker request fails.
   */
  async analyzeSyntax(uri: string, text: string, version: number): Promise<SyntaxSnapshot> {
    if (!this.client) {
      return emptySyntaxSnapshot();
    }
    return this.client.request<SyntaxSnapshot>('syntax', { uri, text, version });
  }

  /**
   * 列出已索引文件。
   * List indexed files.
   *
   * @returns 文件记录；Worker 未启动时为空数组 / File records, or [].
   */
  async listFiles(): Promise<FileRecord[]> {
    if (!this.client) {
      return [];
    }
    return this.client.request<FileRecord[]>('files');
  }

  /**
   * 当前文件的符号。
   * Symbols of one file.
   *
   * @param uri 文件 URI / File URI.
   * @returns 符号记录；Worker 未启动时为空数组 / Symbols, or [].
   */
  async getSymbolsByFile(uri: string): Promise<SymbolRecord[]> {
    if (!this.client) {
      return [];
    }
    return this.client.request<SymbolRecord[]>('symbolsByFile', { uri, limit: 5000 });
  }

  /**
   * 查询模块导出符号。
   * Query exported symbols of modules.
   *
   * @param modules 模块名列表 / Module names.
   * @returns 导出符号；Worker 未启动时为空数组 / Exports, or [].
   */
  async moduleExports(modules: string[]): Promise<SymbolRecord[]> {
    if (!this.client || modules.length === 0) {
      return [];
    }
    return this.client.request<SymbolRecord[]>('moduleExports', { modules });
  }

  /**
   * 读取模块信息。
   * Read module information.
   *
   * @param name 模块名 / Module name.
   * @returns 文件、import 与导出 / Files, imports, and exports.
   */
  async getModuleInfo(name: string): Promise<ModuleInfo> {
    if (!this.client) {
      return { name, files: [], imports: [], exports: [] };
    }
    return this.client.request<ModuleInfo>('moduleInfo', { name });
  }

  /** 通过信息提示展示当前索引快照 / Show the current index snapshot as an information message. */
  showStatus(): void {
    const details = [
      `Phase: ${this.status.phase}`,
      `Files: ${this.status.indexedFiles}/${this.status.totalFiles}`,
      `Symbols: ${this.status.symbols}`,
    ];
    if (this.status.message) {
      details.push(this.status.message);
    }
    void vscode.window.showInformationMessage(`CodeAtlas C++\n${details.join(' · ')}`);
  }

  /**
   * 释放控制器。
   * Release the controller.
   *
   * 先清理防抖定时器，再断开监听并终止 Worker；顺序保证不会在关闭过程中
   * 还有排队中的 indexFile 请求写入已关闭的 Worker。
   * Timers are cleared before the worker is terminated to avoid late writes.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.clientEvents?.dispose();
    this.clientEvents = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.client?.dispose();
    this.client = undefined;
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  /**
   * 文件变化的防抖增量索引。
   * Debounced incremental index for a changed file.
   *
   * 350ms 覆盖编辑器保存/格式化产生的连续事件；按文件路径分别计时，
   * 避免多个文件同时保存时互相取消。防抖窗口内文件仍可能只写了一半，
   * 因此只保证“最终会重解析”，不保证每次中间状态都被索引。
   * A per-file debounce absorbs save/format bursts; the final state is indexed.
   */
  private scheduleIndex(uri: vscode.Uri): void {
    const key = uri.fsPath;
    const previous = this.timers.get(key);
    if (previous) {
      clearTimeout(previous);
    }
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.client
        ?.request('indexFile', { path: key })
        .catch((error: unknown) => this.output.appendLine(`[CodeAtlas] indexFile failed: ${String(error)}`));
    }, 350);
    this.timers.set(key, timer);
  }

  /**
   * 立即删除文件的索引。
   * Remove a deleted file from the index immediately.
   *
   * 删除不做防抖：用户已经看不到文件，继续返回旧符号会造成无效跳转。
   * No debounce: stale symbols for a deleted file are worse than a cheap request.
   */
  private removeIndex(uri: vscode.Uri): void {
    void this.client
      ?.request('removeFile', { path: uri.fsPath })
      .catch((error: unknown) => this.output.appendLine(`[CodeAtlas] removeFile failed: ${String(error)}`));
  }

  /**
   * 处理配置变化。
   * Handle configuration changes.
   *
   * 只有影响“哪些文件参与索引”的设置才触发全量重扫；
   * 搜索候选数等纯查询设置只更新内存，避免一次设置修改引发长时间索引。
   * Only file-set settings trigger a full rescan; query-only settings do not.
   */
  private async onConfigurationChanged(event: vscode.ConfigurationChangeEvent): Promise<void> {
    if (event.affectsConfiguration('codeatlas.index.enabled')) {
      if (isIndexEnabled()) {
        this.start();
      } else {
        this.stop();
      }
      return;
    }

    if (!this.client) {
      return;
    }

    try {
      await this.client.request('updateConfig', readIndexConfig());
      if (
        event.affectsConfiguration('codeatlas.index.exclude') ||
        event.affectsConfiguration('codeatlas.index.maxFileSizeKB') ||
        event.affectsConfiguration('codeatlas.index.includePaths') ||
        event.affectsConfiguration('codeatlas.index.defines')
      ) {
        await this.client.request('reindex', { force: true });
      }
    } catch (error) {
      this.output.appendLine(`[CodeAtlas] config update failed: ${String(error)}`);
    }
  }

  /**
   * 停止索引并释放 Worker。
   * Stop indexing and release the worker.
   *
   * 保留状态栏但切换为 disabled，让用户知道是设置关闭而非索引故障。
   * The status bar stays visible in the disabled state to explain why.
   */
  private stop(): void {
    this.clientEvents?.dispose();
    this.clientEvents = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.client?.dispose();
    this.client = undefined;
    this.updateStatus({
      phase: 'disabled',
      totalFiles: 0,
      processedFiles: 0,
      indexedFiles: 0,
      symbols: 0,
      message: 'Indexing is disabled in settings.',
    });
  }

  /** 更新状态栏与内部快照 / Update the status bar and internal snapshot. */
  private updateStatus(status: IndexStatus): void {
    this.status = status;
    this.statusBar.update(status);
    this.statusEmitter.fire(status);
  }
}

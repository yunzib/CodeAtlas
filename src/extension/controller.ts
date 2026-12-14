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
import type { DiagnosticIssue, DiagnosticsRequest } from '../core/diagnostics/types';
import type { IncomingCall, OutgoingCall } from '../core/calls';
import { IndexWorkerClient, type RpcTiming } from '../core/rpc';
import { isSupportedSourceFile } from '../core/scanner';
import { emptySyntaxSnapshot, SyntaxSnapshot } from '../core/syntax';
import { canonicalFileUri } from '../core/uri';
import type {
  FallbackLocation,
  FileRecord,
  IncludeResolution,
  IndexExistingResult,
  IndexHealth,
  IndexSaveError,
  IndexStatus,
  IncludeCompletionEntry,
  ModuleInfo,
  ModuleResolution,
  ModuleStructure,
  ModuleSummary,
  SearchOptions,
  SearchPage,
  SourceLocation,
  SymbolKind,
  SymbolKindCount,
  SymbolPage,
  SymbolRecord,
  WorkspaceDiagnosticsReport,
} from '../core/types';
import { resolveProjectCacheDir } from '../core/projectConfig';
import { isIndexEnabled, maxCandidates, readIndexCacheDir, readIndexConfig } from './config';
import { StatusBar } from './status';

/**
 * 定义跳转的候选上限。
 * Candidate cap for go-to-definition.
 *
 * 跳转只需要少量候选；沿用搜索的 500 上限会让每次 F12 把数百条完整记录
 * 序列化到扩展宿主，既慢又占内存。100 条足够覆盖同名重载与多模块声明。
 * Navigation needs only a handful of candidates; 100 covers overloads and module declarations.
 */
const DEFINITION_LIMIT = 100;

/** Worker 自动重启的时间窗口 / Time window for automatic worker restarts. */
const WORKER_CRASH_WINDOW_MS = 60_000;

/** 时间窗口内允许的自动重启次数 / Allowed automatic restarts per window. */
const WORKER_CRASH_LIMIT = 3;

/** 搜索面板分页请求 / Paged search request from the search panel. */
export interface SearchPageRequest {
  /** 用户输入 / User query. */
  query: string;
  /** 分页偏移 / Paging offset. */
  offset?: number;
  /** 本页数量 / Page size. */
  limit?: number;
  /** 符号种类过滤 / Symbol-kind filter. */
  kinds?: SymbolKind[];
  /** 模块过滤；空串表示无模块 / Module filter; "" means no module. */
  modules?: string[];
  /** 目录前缀过滤 / Directory prefix filter. */
  pathPrefix?: string;
  /** 是否优先当前文件 / Whether to prefer the current file. */
  preferCurrentFile?: boolean;
  /** 是否优先当前作用域 / Whether to prefer the enclosing scope. */
  preferCurrentScope?: boolean;
  /** 当前编辑器 / Current editor. */
  currentUri?: vscode.Uri;
  /** 当前光标行 / Current cursor line. */
  currentLine?: number;
}

/** 带耗时拆解的搜索页 / Search page with timing breakdown. */
export interface SearchPageMeasurement {
  /** 当前页 / Current page. */
  page: SearchPage;
  /** Worker 排队与执行耗时 / Queue and execution timing. */
  timing: RpcTiming;
}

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
  private configWatcher: vscode.FileSystemWatcher | undefined;
  private clientEvents: { dispose(): void } | undefined;
  private clientExit: { dispose(): void } | undefined;
  private workerRestartTimer: NodeJS.Timeout | undefined;
  private readonly workerCrashTimes: number[] = [];
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly statusBar = new StatusBar('codeatlas.fullIndexMenu');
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
  /** 当前 Worker 使用的索引目录；用于检测配置变化并重启 / Active index directory. */
  private cacheDir: string | undefined;
  /** 是否已有保存失败警告在显示，避免连续失败叠出多个弹窗 / Whether a save warning is showing. */
  private saveErrorShowing = false;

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
      vscode.workspace.onDidOpenTextDocument((document) => this.indexOpenedDocument(document)),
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
    if (this.disposed) {
      return;
    }
    if (this.workerRestartTimer) {
      clearTimeout(this.workerRestartTimer);
      this.workerRestartTimer = undefined;
    }
    if (this.client) {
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
    // 项目配置可覆盖索引目录；只配置目录，index.db 文件名仍由索引器决定。
    const cacheDir = this.computeCacheDir(workspaceRoots);
    this.cacheDir = cacheDir;

    this.output.appendLine(`[CodeAtlas] starting worker: ${workerPath}`);
    this.output.appendLine(`[CodeAtlas] index directory: ${cacheDir}`);
    const client = new IndexWorkerClient(workerPath);
    this.client = client;
    this.clientExit?.dispose();
    this.clientExit = client.onExit((code) => this.handleWorkerExit(client, code));
    this.clientEvents = client.onEvent((event, data) => {
      if (event === 'status') {
        this.updateStatus(data as IndexStatus);
      } else if (event === 'error') {
        const error = data as { message?: string; stack?: string };
        this.output.appendLine(`[CodeAtlas] worker error: ${error.message ?? 'unknown'}`);
        if (error.stack) {
          this.output.appendLine(error.stack);
        }
      } else if (event === 'saveError') {
        const error = data as IndexSaveError;
        this.output.appendLine(
          `[CodeAtlas] save failed: ${error.message} (cache: ${error.cacheDir})`,
        );
        void this.notifySaveError(error);
      } else if (event === 'log') {
        const log = data as { message?: string };
        if (log.message) {
          this.output.appendLine(`[CodeAtlas] ${log.message}`);
        }
      }
    });

    // 监听 glob 由 SOURCE_EXTENSIONS 派生，保证与扫描器支持的类型完全一致。
    // 单文件模式没有工作区，不创建 watcher。Worker 因索引目录变化重启时，
    // watcher 已存在则复用，避免重复注册事件。
    if (workspaceRoots.length > 0 && !this.watcher) {
      this.watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
      this.watcher.onDidCreate((uri) => this.scheduleIndex(uri));
      this.watcher.onDidChange((uri) => this.scheduleIndex(uri));
      this.watcher.onDidDelete((uri) => this.removeIndex(uri));
    }

    // 项目配置文件变化需要立即重读并重建索引。
    if (workspaceRoots.length > 0 && !this.configWatcher) {
      this.configWatcher = vscode.workspace.createFileSystemWatcher(
        '**/.vscode/{codeatlas,cppindex}.json',
      );
      const reload = (): void => {
        void this.reloadProjectConfig();
      };
      this.configWatcher.onDidCreate(reload);
      this.configWatcher.onDidChange(reload);
      this.configWatcher.onDidDelete(reload);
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
        // 初始化失败（例如缓存归属冲突）时释放 Worker，下一次命令/配置变化可重试。
        if (this.client === client) {
          this.clientEvents?.dispose();
          this.clientEvents = undefined;
          this.clientExit?.dispose();
          this.clientExit = undefined;
          client.dispose();
          this.client = undefined;
          this.cacheDir = undefined;
        }
        this.updateStatus({
          phase: 'error',
          totalFiles: 0,
          processedFiles: 0,
          indexedFiles: 0,
          symbols: 0,
          message,
        });
      });

    // 恢复的已打开文档可能早于监听器注册，这里补一次打开文件索引。
    for (const document of vscode.workspace.textDocuments) {
      this.indexOpenedDocument(document);
    }
  }

  /**
   * 计算索引目录。
   * Resolve the index cache directory.
   *
   * 默认 `<第一个工作区>/.vscode/cache/codeatlas`；项目配置 `cacheDir`
   * 可覆盖为相对/绝对目录。单文件模式沿用扩展存储目录。
   * Project config overrides the default directory; only directories are accepted.
   *
   * @param workspaceRoots 工作区根目录 / Workspace roots.
   * @returns 绝对目录路径 / Absolute directory path.
   */
  private computeCacheDir(workspaceRoots: string[]): string {
    const fallback =
      workspaceRoots.length > 0
        ? path.join(workspaceRoots[0]!, '.vscode', 'cache', 'codeatlas')
        : (this.context.storageUri ?? this.context.globalStorageUri).fsPath;
    const configured = readIndexCacheDir();
    if (configured && path.extname(configured).toLowerCase() === '.db') {
      // 配置项只接受目录；误填 index.db 时退回默认目录，避免创建 foo.db/ 目录。
      this.output.appendLine(
        `[CodeAtlas] cacheDir must be a directory, not a .db file: ${configured}; using default.`,
      );
      return fallback;
    }
    return resolveProjectCacheDir(configured, workspaceRoots[0], fallback);
  }

  /**
   * 启动全量索引。
   * Start a full workspace index.
   *
   * 没有活动 Worker 时退化为启动流程。
   * Falls back to start() when no worker is running.
   */
  async startFullIndex(): Promise<void> {
    if (!this.client) {
      this.start();
      return;
    }
    try {
      await this.client.request('startFullIndex');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[CodeAtlas] start full index failed: ${message}`);
      void vscode.window.showErrorMessage(`CodeAtlas full index failed: ${message}`);
    }
  }

  /**
   * 仅扫描工作区并保存文件清单，不解析符号。
   * Scan the workspace and save the file list without indexing.
   */
  async scanOnly(): Promise<void> {
    if (!this.client) {
      this.start();
      return;
    }
    try {
      await this.client.request('scanOnly');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[CodeAtlas] scan only failed: ${message}`);
      void vscode.window.showErrorMessage(`CodeAtlas scan failed: ${message}`);
    }
  }

  /**
   * 仅索引已有文件：不重新扫描工作区。
   * Index existing files without scanning the workspace.
   */
  async indexExisting(): Promise<void> {
    if (!this.client) {
      this.start();
      return;
    }
    try {
      // 先给出即时反馈：停止扫描后队列里可能还有正在收尾的 I/O，命令不一定立刻开始。
      this.output.appendLine('[CodeAtlas] index existing requested');
      void vscode.window.setStatusBarMessage('CodeAtlas: indexing existing files…', 3000);
      const result = (await this.client.request('indexExisting')) as
        | IndexExistingResult
        | undefined;
      if (!result || result.files === 0) {
        this.output.appendLine('[CodeAtlas] index existing: no files available');
        void vscode.window.showWarningMessage(
          'CodeAtlas: no scan manifest or indexed files. Run Scan + Index first.',
        );
        return;
      }
      const source =
        result.partial === true
          ? 'partial scan'
          : result.source === 'manifest'
            ? 'last scan'
            : 'indexed files';
      this.output.appendLine(`[CodeAtlas] index existing: ${result.files} files from ${source}`);
      void vscode.window.showInformationMessage(
        `CodeAtlas: Index Existing processed ${result.files} files from ${source}.`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[CodeAtlas] index existing failed: ${message}`);
      void vscode.window.showErrorMessage(`CodeAtlas index failed: ${message}`);
    }
  }

  /**
   * 扫描并索引当前编辑器中的 C/C++ 文件。
   * Scan and index the active C/C++ file.
   *
   * 单文件索引会读取当前磁盘内容，并补齐模块对端；不会触发工作区扫描。
   * Re-reads the file from disk and fills module peers without a workspace scan.
   */
  async indexCurrentFile(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (
      !editor ||
      editor.document.uri.scheme !== 'file' ||
      !isSupportedSourceFile(editor.document.uri.fsPath)
    ) {
      void vscode.window.showInformationMessage('CodeAtlas: open a C/C++ file to index it.');
      return;
    }
    if (!this.client) {
      this.start();
      return;
    }
    const filePath = editor.document.uri.fsPath;
    try {
      await this.client.request('indexFile', { path: filePath });
      this.output.appendLine(`[CodeAtlas] indexed current file: ${filePath}`);
      void vscode.window.setStatusBarMessage(
        `CodeAtlas: indexed ${path.basename(filePath)}`,
        3000,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`[CodeAtlas] index current file failed: ${message}`);
      void vscode.window.showErrorMessage(`CodeAtlas index failed: ${message}`);
    }
  }

  /**
   * 停止全量索引。
   * Stop the full index.
   *
   * Worker 会在当前文件解析完成后退出，不会强杀 WASM 或中断事务。
   * The worker exits at the next safe checkpoint.
   */
  async stopFullIndex(): Promise<void> {
    if (!this.client) {
      return;
    }
    try {
      await this.client.request('stopFullIndex');
    } catch (error) {
      this.output.appendLine(`[CodeAtlas] stop full index failed: ${String(error)}`);
    }
  }

  /**
   * 状态栏菜单：选择扫描/索引方式，运行中只提供停止。
   * Status-bar menu for scan/index modes; only Stop while a run is active.
   */
  async fullIndexMenu(): Promise<void> {
    const running =
      this.status.phase === 'scanning' ||
      this.status.phase === 'indexing' ||
      this.status.phase === 'finalizing';
    type MenuAction = 'start' | 'scan' | 'existing' | 'current' | 'stop';
    const items: Array<{ label: string; description: string; action: MenuAction }> = running
      ? [
          {
            label: 'Stop',
            description: 'Stop after the current file finishes',
            action: 'stop',
          },
        ]
      : [
          {
            label: 'Scan + Index',
            description: 'Scan the workspace and index changed files',
            action: 'start',
          },
          {
            label: 'Scan Only',
            description: 'Scan the workspace and save the file list; do not parse',
            action: 'scan',
          },
          {
            label: 'Index Existing Files',
            description: 'Reindex the last scan list without scanning',
            action: 'existing',
          },
          {
            label: 'Scan + Index Current File',
            description: 'Reindex the active C/C++ file and its module peers',
            action: 'current',
          },
        ];
    const choice = await vscode.window.showQuickPick(items, {
      placeHolder: running
        ? 'CodeAtlas full index is running'
        : 'Choose a scan/index action (opened files are indexed automatically)',
    });
    if (!choice) {
      return;
    }
    switch (choice.action) {
      case 'scan':
        await this.scanOnly();
        break;
      case 'existing':
        await this.indexExisting();
        break;
      case 'current':
        await this.indexCurrentFile();
        break;
      case 'stop':
        await this.stopFullIndex();
        break;
      default:
        await this.startFullIndex();
        break;
    }
  }

  /** 重新扫描工作区 / Rescan the workspace. */
  async reindex(): Promise<void> {
    await this.startFullIndex();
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
  async search(query: string, currentUri?: vscode.Uri, currentLine?: number): Promise<SymbolRecord[]> {
    if (!this.client || query.trim().length === 0) {
      return [];
    }
    const options: SearchOptions = { query, limit: maxCandidates() };
    if (currentUri) {
      // 必须与 Worker 写入索引时使用同一套 URI 规范化；直接用 Uri.toString()
      // 在 Windows 上会得到 `%3A` 盘符，和索引里的 `C:` 永远不相等。
      options.currentUri = canonicalFileUri(currentUri.fsPath);
      options.currentLine = currentLine;
    }
    return this.client.request<SymbolRecord[]>('search', options);
  }

  /**
   * 分页搜索；过滤与分页都在 Worker 内完成。
   * Paged search with SQL-side filters and paging.
   *
   * 总数受 `codeatlas.search.maxCandidates` 约束；最后一页会提前返回
   * `hasMore=false`，避免面板请求已超出上限的 offset。
   * The candidate cap bounds all pages; the final capped page reports no more.
   *
   * @param request 查询、过滤与分页参数 / Query, filters, and paging options.
   * @returns 当前页与是否还有下一页 / Current page and whether more remain.
   */
  async searchPage(request: SearchPageRequest): Promise<SearchPage> {
    return (await this.searchPageMeasured(request)).page;
  }

  /**
   * 分页搜索并返回排队/执行耗时。
   * Paged search with queue and execution timing.
   *
   * 搜索面板用耗时区分“Worker 正忙导致排队”与“SQL/FTS 本身慢”，避免在
   * 没有数据时凭感觉调 FTS 查询。
   * The panel uses timing to distinguish worker queueing from slow FTS/SQL.
   *
   * @param request 查询、过滤与分页参数 / Query, filters, and paging options.
   * @returns 当前页与耗时拆解 / Current page and timing breakdown.
   */
  async searchPageMeasured(request: SearchPageRequest): Promise<SearchPageMeasurement> {
    const empty: SearchPage = { items: [], hasMore: false };
    const emptyTiming: RpcTiming = { queueMs: 0, workMs: 0, totalMs: 0 };
    if (!this.client || request.query.trim().length === 0) {
      return { page: empty, timing: emptyTiming };
    }
    const max = maxCandidates();
    const offset = Math.max(0, Math.floor(request.offset ?? 0));
    if (offset >= max) {
      return { page: empty, timing: emptyTiming };
    }
    const limit = Math.max(1, Math.min(Math.floor(request.limit ?? 200), max - offset));
    const options: SearchOptions = {
      query: request.query,
      limit,
      offset,
      kinds: request.kinds,
      modules: request.modules,
      pathPrefix: request.pathPrefix,
      preferCurrentFile: request.preferCurrentFile,
      preferCurrentScope: request.preferCurrentScope,
    };
    if (request.currentUri) {
      // 必须与 Worker 写入索引时使用同一套 URI 规范化。
      options.currentUri = canonicalFileUri(request.currentUri.fsPath);
      if (request.currentLine !== undefined) {
        options.currentLine = request.currentLine;
      }
    }
    const measured = await this.client.requestTimed<SearchPage>('searchPage', options);
    if (measured.timing.totalMs >= 500) {
      this.output.appendLine(
        `[CodeAtlas] slow search "${request.query.slice(0, 80)}" ` +
          `total=${Math.round(measured.timing.totalMs)}ms ` +
          `queue=${Math.round(measured.timing.queueMs)}ms ` +
          `worker=${Math.round(measured.timing.workMs)}ms`,
      );
    }
    const page = measured.value;
    return {
      page:
        offset + page.items.length >= max
          ? { items: page.items, hasMore: false }
          : page,
      timing: measured.timing,
    };
  }

  /**
   * 列出已索引模块，供搜索面板筛选。
   * List indexed modules for the search panel filter.
   *
   * @param limit 最大模块数 / Maximum number of modules.
   * @param offset 偏移 / Offset.
   * @returns 模块摘要 / Module summaries.
   */
  async listModules(limit = 500, offset = 0): Promise<ModuleSummary[]> {
    if (!this.client) {
      return [];
    }
    return this.client.request<ModuleSummary[]>('listModules', { limit, offset });
  }

  /**
   * 按类型/命名空间列成员。
   * List members of a type or namespace.
   *
   * @param scope 类型或命名空间 / Type or namespace name.
   * @param limit 最大返回数 / Maximum rows.
   * @returns 成员符号；Worker 未启动时为空数组 / Members, or [].
   */
  async listMembers(scope: string, limit = 500): Promise<SymbolRecord[]> {
    if (!this.client || !scope.trim()) {
      return [];
    }
    return this.client.request<SymbolRecord[]>('members', { scope, limit });
  }

  /**
   * 列出 include 路径候选。
   * List include-path candidates.
   *
   * @param document 当前文档 / Current document.
   * @param prefix 已输入路径 / Typed path.
   * @param quoted 是否双引号 include / Whether the directive used quotes.
   * @param limit 最大候选数 / Maximum candidates.
   * @returns 目录与文件候选；Worker 未启动时为空数组 / Candidates, or [].
   */
  async includeCompletion(
    document: vscode.TextDocument,
    prefix: string,
    quoted: boolean,
    limit = 100,
  ): Promise<IncludeCompletionEntry[]> {
    if (!this.client || document.uri.scheme !== 'file') {
      return [];
    }
    return this.client.request<IncludeCompletionEntry[]>('includeCompletion', {
      path: document.uri.fsPath,
      prefix,
      quoted,
      limit,
    });
  }

  /**
   * 查找定义候选。
   * Find definition candidates.
   *
   * @param word 光标处的标识符 / Identifier under the cursor.
   * @param currentUri 当前文件 URI，用于同文件优先 / Current file URI for same-file preference.
   * @param currentLine 当前行（0-based），用于上下文与距离排序 / Cursor line for context ranking.
   * @param scope 光标前的限定作用域 / Qualifier before the cursor.
   * @param preferredKinds 语法上下文倾向的符号种类 / Kind preference from the syntax context.
   * @param preferredScopes 成员访问推断出的作用域，仅影响排序 / Inferred scopes, ranking only.
   * @returns 已排序的候选符号 / Ranked candidates.
   */
  async findDefinitions(
    word: string,
    currentUri: vscode.Uri,
    currentLine: number,
    scope?: string,
    preferredKinds?: SymbolKind[],
    preferredScopes?: string[],
  ): Promise<SymbolRecord[]> {
    if (!this.client || word.trim().length === 0) {
      return [];
    }
    const options: SearchOptions = {
      query: word,
      limit: DEFINITION_LIMIT,
      currentUri: canonicalFileUri(currentUri.fsPath),
      currentLine,
      preferredKinds,
    };
    if (scope) {
      options.scope = scope;
    }
    if (preferredScopes && preferredScopes.length > 0) {
      options.preferredScopes = preferredScopes;
    }
    return this.client.request<SymbolRecord[]>('definitions', options);
  }

  /**
   * 索引没命中时，从当前文件的 include/import 闭包里找定义。
   * Look for a definition in the current file's include/import closure.
   *
   * 只对本地文件可用；文本随请求传给 Worker，兼容未保存修改。
   * Local files only; the document text is sent to handle unsaved changes.
   *
   * @param word 光标处的标识符 / Identifier under the cursor.
   * @param document 当前文档 / Current document.
   * @param scope 限定名作用域（如 `std`）/ Qualifier scope such as `std`.
   * @returns 命中位置；找不到时为 undefined / Hit location, or undefined.
   */
  async findDefinitionInIncludes(
    word: string,
    document: vscode.TextDocument,
    scope?: string,
  ): Promise<FallbackLocation | undefined> {
    if (!this.client || document.uri.scheme !== 'file' || word.trim().length === 0) {
      return undefined;
    }
    return this.client.request<FallbackLocation | undefined>('definitionFallback', {
      name: word,
      path: document.uri.fsPath,
      text: document.getText(),
      scope,
    });
  }

  /**
   * 查找符号的调用与取地址位置。
   * Find call sites and address-of uses of a symbol.
   *
   * 只扫声明文件与其直接 includer；file-local 符号只扫声明文件。
   * Only the declaring file and its direct includers are scanned.
   *
   * @param name 符号名 / Symbol name.
   * @param declaringUri 声明文件 URI / Declaring file URI.
   * @param fileLocal 是否为文件内私有符号 / Whether the symbol is file-local.
   * @returns 引用位置；Worker 未启动时为空 / Reference locations, empty without a worker.
   */
  async findReferences(
    name: string,
    declaringUri: string,
    fileLocal: boolean,
  ): Promise<SourceLocation[]> {
    if (!this.client) {
      return [];
    }
    return this.client.request<SourceLocation[]>('references', {
      name,
      uri: declaringUri,
      fileLocal,
      limit: 200,
    });
  }

  /**
   * 采集入边调用（谁调用了这个函数）。
   * Collect incoming calls (who calls this function).
   *
   * @param name 函数名 / Function name.
   * @param declaringUri 声明文件 URI / Declaring file URI.
   * @param fileLocal 是否为文件内私有符号 / Whether the symbol is file-local.
   * @returns 按调用者分组的入边调用 / Incoming calls grouped by caller.
   */
  async incomingCalls(
    name: string,
    declaringUri: string,
    fileLocal: boolean,
  ): Promise<IncomingCall[]> {
    if (!this.client) {
      return [];
    }
    return this.client.request<IncomingCall[]>('incomingCalls', {
      name,
      uri: declaringUri,
      fileLocal,
      limit: 100,
    });
  }

  /**
   * 采集出边调用（这个函数调用了谁）。
   * Collect outgoing calls (what this function calls).
   *
   * @param name 函数名 / Function name.
   * @param uri 定义文件 URI / Definition file URI.
   * @param startLine 函数起始行 / Function start line.
   * @param endLine 函数结束行 / Function end line.
   * @returns 按被调用者分组的出边调用 / Outgoing calls grouped by callee.
   */
  async outgoingCalls(
    name: string,
    uri: string,
    startLine: number,
    endLine: number,
  ): Promise<OutgoingCall[]> {
    if (!this.client) {
      return [];
    }
    return this.client.request<OutgoingCall[]>('outgoingCalls', {
      name,
      uri,
      startLine,
      endLine,
      limit: 100,
    });
  }

  /**
   * 请求语法分析快照。
   * Request a syntax-analysis snapshot.
   *
   * @param uri 文档 URI / Document URI.
   * @param text 文档全文 / Full text.
   * @param version 文档版本号 / Document version.
   * @param filePath 文档的本地路径，用于源码树探测；非本地文档省略 / Local file path, optional.
   * @returns 诊断、折叠与语义标记 / Diagnostics, folds, and tokens.
   * @throws 当 Worker 请求失败时抛出 / If the worker request fails.
   */
  async analyzeSyntax(
    uri: string,
    text: string,
    version: number,
    filePath?: string,
  ): Promise<SyntaxSnapshot> {
    if (!this.client) {
      return emptySyntaxSnapshot();
    }
    return this.client.request<SyntaxSnapshot>('syntax', { uri, text, version, path: filePath });
  }

  /**
   * 分析当前文档诊断。
   * Analyze diagnostics for one document.
   *
   * 诊断失败不应弹出错误打断阅读；只写 Output 并返回空结果。
   * Failures are logged and yield no diagnostics rather than interrupting the user.
   *
   * @param request 诊断请求 / Diagnostics request.
   * @returns 规则产出的问题 / Issues produced by the rules.
   */
  async analyzeDiagnostics(request: DiagnosticsRequest): Promise<DiagnosticIssue[]> {
    if (!this.client) {
      return [];
    }
    try {
      return await this.client.request<DiagnosticIssue[]>('diagnostics', request);
    } catch (error) {
      this.output.appendLine(
        `[CodeAtlas] diagnostics failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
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
   * @returns 符号记录；Worker 未启动时为空数组 / Symbol records, or [].
   */
  async getSymbolsByFile(uri: vscode.Uri): Promise<SymbolRecord[]> {
    if (!this.client) {
      return [];
    }
    return this.client.request<SymbolRecord[]>('symbolsByFile', {
      uri: canonicalFileUri(uri.fsPath),
      limit: 5000,
    });
  }

  /**
   * 索引 Worker 是否已启动。
   * Whether the index worker is running.
   *
   * 只看客户端是否存在：Worker 初始化中的查询会等待 `ready`，仍算运行中；
   * 关闭索引、初始化失败或连续崩溃停止重启时为 false。
   *
   * @returns Worker 客户端可用时为 true / True when a worker client exists.
   */
  isWorkerRunning(): boolean {
    return this.client !== undefined;
  }

  /**
   * 读取单个文件索引记录。
   * Read one indexed file record.
   *
   * @param uri 文件 URI / File URI.
   * @returns 记录；未索引或 Worker 未启动时为 undefined / Record, or undefined.
   */
  async getFileRecord(uri: vscode.Uri): Promise<FileRecord | undefined> {
    if (!this.client) {
      return undefined;
    }
    return this.client.request<FileRecord | undefined>('fileRecord', {
      uri: canonicalFileUri(uri.fsPath),
    });
  }

  /**
   * 当前文件按种类聚合的符号数。
   * Symbol counts grouped by kind for one file.
   *
   * @param uri 文件 URI / File URI.
   * @returns 按种类计数；Worker 未启动时为空数组 / Counts, or [].
   */
  async getSymbolKindCounts(uri: vscode.Uri): Promise<SymbolKindCount[]> {
    if (!this.client) {
      return [];
    }
    return this.client.request<SymbolKindCount[]>('symbolKindCounts', {
      uri: canonicalFileUri(uri.fsPath),
    });
  }

  /**
   * 当前文件某一类符号的分页查询。
   * Paged symbols of one kind for one file.
   *
   * @param uri 文件 URI / File URI.
   * @param kind 符号种类 / Symbol kind.
   * @param offset 偏移 / Offset.
   * @param limit 本页数量 / Page size.
   * @returns 当前页；Worker 未启动时为空 / Page, or empty.
   */
  async getSymbolsByFilePage(
    uri: vscode.Uri,
    kind: SymbolKind,
    offset = 0,
    limit = 100,
  ): Promise<SymbolPage> {
    if (!this.client) {
      return { items: [], hasMore: false };
    }
    return this.client.request<SymbolPage>('symbolsByFilePage', {
      uri: canonicalFileUri(uri.fsPath),
      kind,
      offset,
      limit,
    });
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

  /**
   * 读取模块结构摘要。
   * Read a module structure summary.
   *
   * @param name 模块名 / Module name.
   * @returns imports 与导出总数 / Imports and export count.
   */
  async getModuleStructure(name: string): Promise<ModuleStructure> {
    if (!this.client) {
      return { name, imports: [], exportCount: 0 };
    }
    return this.client.request<ModuleStructure>('moduleStructure', { name });
  }

  /**
   * 分页读取模块导出符号。
   * Read exported symbols of one module page by page.
   *
   * @param name 模块名 / Module name.
   * @param offset 偏移 / Offset.
   * @param limit 本页数量 / Page size.
   * @returns 当前页 / Current page.
   */
  async getModuleExportsPage(
    name: string,
    offset = 0,
    limit = 100,
  ): Promise<SymbolPage> {
    if (!this.client) {
      return { items: [], hasMore: false };
    }
    return this.client.request<SymbolPage>('moduleExportsPage', { name, offset, limit });
  }

  /**
   * 解析 `#include` 目标。
   * Resolve an include target.
   *
   * @param document 当前文档 / Current document.
   * @param name include 目标原文 / Raw include target.
   * @param quoted 是否双引号 include / Whether the directive used quotes.
   * @returns 目标位置；无法解析时为 undefined / Target location, or undefined.
   */
  async resolveInclude(
    document: vscode.TextDocument,
    name: string,
    quoted: boolean,
  ): Promise<SourceLocation | undefined> {
    if (!this.client || !name.trim()) {
      return undefined;
    }
    return this.client.request<SourceLocation | undefined>('resolveInclude', {
      path: document.uri.fsPath,
      name,
      quoted,
    });
  }

  /**
   * 只读解析 include 目标并报告索引状态。
   * Resolve an include target without indexing and report its status.
   *
   * @param document 当前文档 / Current document.
   * @param name include 目标原文 / Raw include target.
   * @param quoted 是否双引号 include / Whether the directive used quotes.
   * @returns 解析结果；Worker 未启动时 undefined / Resolution, or undefined.
   */
  async resolveIncludeInfo(
    document: vscode.TextDocument,
    name: string,
    quoted: boolean,
  ): Promise<IncludeResolution | undefined> {
    if (!this.client || !name.trim()) {
      return undefined;
    }
    return this.client.request<IncludeResolution>('resolveIncludeInfo', {
      path: document.uri.fsPath,
      name,
      quoted,
    });
  }

  /**
   * 解析 `import` / `module` 声明中的模块名。
   * Resolve an imported or declared module name.
   *
   * @param document 当前文档 / Current document.
   * @param name 完整模块名 / Full module name.
   * @returns 模块文件位置；无法解析时为 undefined / Module location, or undefined.
   */
  async resolveModule(
    document: vscode.TextDocument,
    name: string,
  ): Promise<SourceLocation | undefined> {
    if (!this.client || !name.trim()) {
      return undefined;
    }
    return this.client.request<SourceLocation | undefined>('resolveModule', {
      path: document.uri.fsPath,
      name,
    });
  }

  /**
   * 只读解析模块目标并报告索引状态。
   * Resolve a module target without indexing and report its status.
   *
   * @param document 当前文档 / Current document.
   * @param name 完整模块名 / Full module name.
   * @returns 解析结果；Worker 未启动时 undefined / Resolution, or undefined.
   */
  async resolveModuleInfo(
    document: vscode.TextDocument,
    name: string,
  ): Promise<ModuleResolution | undefined> {
    if (!this.client || !name.trim()) {
      return undefined;
    }
    return this.client.request<ModuleResolution>('resolveModuleInfo', {
      path: document.uri.fsPath,
      name,
    });
  }

  /**
   * 读取索引健康度。
   * Read index health.
   *
   * @returns 健康度快照；Worker 未启动时为 undefined / Health snapshot, or undefined.
   */
  async health(): Promise<IndexHealth | undefined> {
    if (!this.client) {
      return undefined;
    }
    return this.client.request<IndexHealth>('health');
  }

  /**
   * 读取工作区诊断汇总。
   * Read the workspace diagnostics report.
   *
   * @returns 报告；Worker 未启动时为 undefined / Report, or undefined without a worker.
   */
  async workspaceDiagnostics(): Promise<WorkspaceDiagnosticsReport | undefined> {
    if (!this.client) {
      return undefined;
    }
    return this.client.request<WorkspaceDiagnosticsReport>('workspaceDiagnostics');
  }

  /**
   * 提示索引落盘失败。
   * Warn about an index persistence failure.
   *
   * 每次保存失败都会提示；若上一个警告仍未关闭则只写 Output，避免弹窗堆叠。
   * Every failure warns unless the previous warning is still open.
   *
   * @param error 保存错误 / Save error.
   */
  private async notifySaveError(error: IndexSaveError): Promise<void> {
    if (this.disposed || this.saveErrorShowing) {
      return;
    }
    this.saveErrorShowing = true;
    try {
      const action = await vscode.window.showWarningMessage(
        `CodeAtlas: 索引目录没有写入权限\n${error.cacheDir}\n索引只保存在内存，关闭窗口后会丢失。`,
        'Show Index Health',
        'Open Output',
      );
      if (action === 'Show Index Health') {
        await vscode.commands.executeCommand('codeatlas.showIndexHealth');
      } else if (action === 'Open Output') {
        this.output.show();
      }
    } finally {
      this.saveErrorShowing = false;
    }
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
    if (this.workerRestartTimer) {
      clearTimeout(this.workerRestartTimer);
      this.workerRestartTimer = undefined;
    }
    this.workerCrashTimes.length = 0;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.clientEvents?.dispose();
    this.clientEvents = undefined;
    this.clientExit?.dispose();
    this.clientExit = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.configWatcher?.dispose();
    this.configWatcher = undefined;
    this.client?.dispose();
    this.client = undefined;
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }

  /**
   * 打开文件时增量索引该文件。
   * Index an opened file incrementally.
   *
   * 默认模式不再全量扫描工作区；打开 C/C++ 文件先刷新它自身，保证搜索/跳转立即有数据。
   * No workspace-wide scan by default; opening a source file refreshes that file.
   *
   * @param document 打开的文档 / Opened document.
   */
  private indexOpenedDocument(document: vscode.TextDocument): void {
    if (!isIndexEnabled() || document.uri.scheme !== 'file') {
      return;
    }
    if (!isSupportedSourceFile(document.uri.fsPath)) {
      return;
    }
    this.scheduleIndex(document.uri);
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
   * 项目配置文件变化后重读并重建索引。
   * Reload project config and rebuild the index after config file changes.
   */
  private async reloadProjectConfig(): Promise<void> {
    const client = this.client;
    if (!client) {
      // 上次 init 失败后没有活动 Worker；配置变化是重试的时机。
      this.start();
      return;
    }

    // 索引目录变化无法在当前 Worker 内热切换：先落盘旧库，再重启 Worker。
    // 新目录会由下一次打开文件/手动全量索引逐步填充。
    const workspaceRoots = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
    const nextCacheDir = this.computeCacheDir(workspaceRoots);
    if (nextCacheDir !== this.cacheDir) {
      this.output.appendLine(
        `[CodeAtlas] index directory changed: ${this.cacheDir ?? '(none)'} -> ${nextCacheDir}`,
      );
      this.clientEvents?.dispose();
      this.clientEvents = undefined;
      this.clientExit?.dispose();
      this.clientExit = undefined;
      await client.request('flush').catch(() => undefined);
      client.dispose();
      this.client = undefined;
      this.cacheDir = undefined;
      this.start();
      return;
    }

    try {
      await client.request('updateConfig', readIndexConfig());
      await client.request('reindex', { force: true });
    } catch (error) {
      this.output.appendLine(`[CodeAtlas] project config reload failed: ${String(error)}`);
    }
  }

  /**
   * Worker 非预期退出后的自动重启。
   * Restart the worker after an unexpected exit.
   *
   * 60 秒内最多自动重启 3 次；超过后停止重试并提示重载窗口，避免崩溃循环
   * 持续占用 CPU。重启复用现有文件监听，索引目录会重新计算。
   * At most three restarts per 60 seconds; beyond that the host asks the user
   * to reload instead of looping. Existing watchers are reused.
   *
   * @param client 退出的客户端 / Client that exited.
   * @param code 退出码 / Exit code.
   */
  private handleWorkerExit(client: IndexWorkerClient, code: number): void {
    if (this.disposed || this.client !== client) {
      return;
    }
    this.output.appendLine(`[CodeAtlas] index worker exited unexpectedly with code ${code}`);
    this.clientEvents?.dispose();
    this.clientEvents = undefined;
    this.clientExit?.dispose();
    this.clientExit = undefined;
    client.dispose();
    this.client = undefined;
    this.cacheDir = undefined;

    const now = Date.now();
    const recent = this.workerCrashTimes.filter((at) => now - at < WORKER_CRASH_WINDOW_MS);
    recent.push(now);
    this.workerCrashTimes.length = 0;
    this.workerCrashTimes.push(...recent);

    if (recent.length > WORKER_CRASH_LIMIT) {
      this.updateStatus({
        ...this.status,
        phase: 'error',
        message: `Index worker exited with code ${code}; automatic restart stopped.`,
      });
      void vscode.window
        .showWarningMessage(
          `CodeAtlas: 索引 Worker 连续退出（code ${code}），已停止自动重启。`,
          'Reload Window',
        )
        .then((action) => {
          if (action === 'Reload Window') {
            void vscode.commands.executeCommand('workbench.action.reloadWindow');
          }
        });
      return;
    }

    const delay = 1000 * recent.length;
    this.updateStatus({
      ...this.status,
      phase: 'error',
      message: `Index worker exited with code ${code}; restarting in ${delay} ms.`,
    });
    if (this.workerRestartTimer) {
      clearTimeout(this.workerRestartTimer);
    }
    this.workerRestartTimer = setTimeout(() => {
      this.workerRestartTimer = undefined;
      this.start();
    }, delay);
  }

  /**
   * 停止索引并释放 Worker。
   * Stop indexing and release the worker.
   *
   * 保留状态栏但切换为 disabled，让用户知道是设置关闭而非索引故障。
   * The status bar stays visible in the disabled state to explain why.
   */
  private stop(): void {
    if (this.workerRestartTimer) {
      clearTimeout(this.workerRestartTimer);
      this.workerRestartTimer = undefined;
    }
    this.workerCrashTimes.length = 0;
    this.clientEvents?.dispose();
    this.clientEvents = undefined;
    this.clientExit?.dispose();
    this.clientExit = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.configWatcher?.dispose();
    this.configWatcher = undefined;
    this.client?.dispose();
    this.client = undefined;
    this.cacheDir = undefined;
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

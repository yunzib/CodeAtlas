/**
 * @file 索引服务：扫描、解析、提取、写入与状态上报。
 * Indexer service that scans, parses, extracts, stores, and reports progress.
 *
 * 职责 / Responsibilities:
 * - 首次全量索引、脏文件增量索引、删除同步与落盘节流。
 * - 为 Worker/测试提供搜索、定义查询与状态接口。
 * 边界 / Boundaries:
 * - 不依赖 vscode；解析与数据库操作都在本服务内串行执行。
 * - 单文件失败只记录并跳过，不中断全局索引。
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { canonicalFileUri } from './uri';
import { CppParser } from './parser';
import { extractSymbols } from './extractor';
import type { ExtractionResult } from './extractor';
import {
  ParseWorkerPool,
  resolveParseWorkersThread,
  type ParseTaskResult,
} from './parsePool';
import { compileGlob, isExcluded, isSupportedSourceFile, scanFolders, ScannedFile } from './scanner';
import { decodeSource, isProbablyBinary } from './sourceText';
import { readScanManifest, writeScanManifest } from './scanManifest';
import { MODULE_INTERFACE_PATTERN, isProjectModuleName } from './modules';
import { SqliteStore } from './store';
import { GRAMMAR_VERSION, SCHEMA_VERSION } from './constants';
import { normalizeDialectMode } from './dialect/presets';
import { DialectResolver } from './dialect/resolver';
import type { MaskLookup } from './dialect/mask';
import { collectReferences } from './references';
import { collectIncomingCallSites, collectOutgoingCallSites } from './calls';
import type { IncomingCall, OutgoingCall } from './calls';
import { extractDtsSymbols, isDtsFile } from './dts';
import type { Tree } from '@willbooster/web-tree-sitter';
import type {
  FallbackLocation,
  FileMeta,
  FileRecord,
  IncludeResolution,
  IndexConfig,
  IndexExistingResult,
  IndexHealth,
  IndexSaveError,
  IndexStats,
  IndexStatus,
  IndexerInitOptions,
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
} from './types';

/**
 * 索引服务选项。
 * Indexer service options.
 *
 * `onStatus` 由 Worker 注入并转发给主线程；测试可省略。
 * `onStatus` is injected by the worker and forwarded to the host.
 */
export interface IndexerOptions extends IndexerInitOptions {
  /** 状态上报 / Status events. */
  onStatus?: (status: IndexStatus) => void;
  /**
   * 落盘失败上报；索引仍在内存可用。
   * Persistence failure; the in-memory index remains usable.
   */
  onSaveError?: (error: IndexSaveError) => void;
  /** 运行日志，转发到扩展输出面板 / Runtime log forwarded to the output channel. */
  onLog?: (message: string) => void;
}

/** 单文件索引结果 / Result of indexing one file. */
interface FileIndexResult {
  /** 是否实际写入（跳过/失败时为 false）/ Whether rows were written. */
  indexed: boolean;
  /** 写入的符号数 / Number of symbols written. */
  symbols: number;
}

/** 兜底命中的重载位置 / Location hit returned by the include fallback. */
interface FallbackHit {
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
}

/** 批量预读的源码 / Source preloaded by the full-index read pipeline. */
interface PreloadedSource {
  buffer: Buffer;
  mtimeMs: number;
  size: number;
}

/** 全量索引的来源与清理策略 / Source and cleanup policy of a full-index run. */
interface FullIndexOptions {
  /** 是否删除扫描列表中不存在的旧记录 / Remove records absent from the scan list. */
  removeMissing?: boolean;
  /** 来源：目录扫描或已有文件列表 / Origin: workspace scan or an existing file list. */
  origin?: 'scan' | 'existing';
}

/**
 * 索引阶段预读并发与内存预算。
 * Read-ahead concurrency and memory budget during indexing.
 *
 * 实际并发取“最多 8 个文件”和“16 MB 预算”两者更严格的一个；
 * 大文件会自动降低并发，解析仍然一次只处理一个文件。
 * Concurrency is capped by both 8 files and a 16 MB buffer budget.
 */
const READ_CONCURRENCY = 8;
const READ_BUDGET_BYTES = 16 * 1024 * 1024;

/**
 * 增量保存防抖时间。
 * Debounce before persisting a watcher-triggered update.
 *
 * sql.js 的 save() 必须导出整库；每保存一次文件就写一遍全库会让大工程
 * 的内存和 IO 峰值成倍上升。2 秒足以合并连续保存，同时保证崩溃损失很小。
 * Full-database exports are expensive; batching keeps memory peaks low.
 */
const INCREMENTAL_SAVE_DELAY_MS = 2000;

/**
 * 全量索引期间的落盘间隔。
 * Flush interval during a full index.
 *
 * 每次导出都会复制整个数据库；大库上过于频繁会把索引时间成倍放大。
 * 60 秒一次 + 结束强制落盘，崩溃时最多丢失约一分钟索引工作（可重建）。
 * Time-based flushing caps memory spikes and full-database export overhead.
 */
const FULL_INDEX_SAVE_INTERVAL_MS = 60_000;

/** 单文件解析+写库超过该阈值时写 Output / Log files slower than this threshold. */
const SLOW_FILE_LOG_MS = 1000;

/** 模块实现扩展名；C 文件不支持模块，不参与 / Module implementation extensions. */
const MODULE_IMPLEMENTATION_PATTERN = /\.(cpp|cc|cxx|c\+\+)$/i;

/** 模块对端缓存有效期 / Module peer cache lifetime. */
const MODULE_CACHE_TTL_MS = 5 * 60_000;

/** F12 兜底：普通 include 闭包最多解析的文件数 / File cap for the include-closure fallback. */
const FALLBACK_MAX_FILES = 100;
/** F12 兜底：从 std 等模块源出发时的文件数上限 / File cap when starting from a module source. */
const FALLBACK_MODULE_MAX_FILES = 300;
/** F12 兜底：单次最多读取的源文本字节数 / Byte cap per fallback lookup. */
const FALLBACK_MAX_BYTES = 8 * 1024 * 1024;
/** F12 兜底结果缓存有效期 / Fallback result cache lifetime. */
const FALLBACK_CACHE_TTL = 2 * 60_000;
/** F12 兜底结果缓存条目上限 / Fallback result cache entry cap. */
const FALLBACK_CACHE_LIMIT = 200;

/** 单个根目录扫描结果最多缓存的条目数 / Maximum files cached per scan root. */
const SCAN_CACHE_MAX_FILES = 20_000;

/** include 补全最多读取的根目录数 / Root cap for include completion. */
const MAX_INCLUDE_COMPLETION_ROOTS = 32;
/** include 补全单个目录最多检查的条目数 / Entry cap inspected per directory. */
const MAX_INCLUDE_COMPLETION_ENTRIES = 1000;

/** 可作为 include 目标的文件扩展名 / File extensions offered by include completion. */
const INCLUDE_COMPLETION_EXTENSIONS = new Set([
  '.h',
  '.hh',
  '.hpp',
  '.hxx',
  '.h++',
  '.inl',
  '.ipp',
  '.tpp',
  '.tcc',
  '.inc',
  '.def',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.c++',
  '.m',
  '.mm',
  '.s',
  '.asm',
]);

/**
 * 判断文件是否可作为 include 补全候选。
 * Whether a file is a plausible include target.
 *
 * @param name 文件名 / File name.
 * @returns 扩展名属于源码/头文件时为 true / True for source or header extensions.
 */
function isIncludeCompletionFile(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && INCLUDE_COMPLETION_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

/**
 * 对端发现时单次扫描的文件上限。
 * Maximum files returned by an opportunistic peer scan.
 *
 * 推断出的项目根可能意外落在用户主目录；达到上限立即停止遍历，
 * 宁可找不到对端，也不能让一次 F12 触发整盘扫描。
 * Bounds opportunistic scans so a wrong inferred root cannot walk the whole disk.
 */
const PEER_SCAN_FILE_LIMIT = 30_000;

/** 单次模块补齐最多索引的文件数 / Maximum peer files indexed per call. */
const MODULE_PEER_INDEX_LIMIT = 40;

/** 构建模块映射时最多读取的接口文件数 / Maximum module interfaces read per scan. */
const MODULE_INTERFACE_SCAN_LIMIT = 2_000;

/** 构建模块映射时最多读取的实现文件数 / Maximum implementation headers read per scan. */
const MODULE_IMPLEMENTATION_SCAN_LIMIT = 2_000;

/** 工作区诊断报告的列表上限 / List caps for the workspace diagnostics report. */
const WORKSPACE_DIAGNOSTIC_FILE_LIMIT = 200;
const WORKSPACE_DIAGNOSTIC_MODULE_LIMIT = 50;

/**
 * 读取模块声明的头部字节数。
 * Header bytes read to find a module declaration.
 *
 * 实现文件可能先有 `module;` 全局片段和大量 include，16 KiB 覆盖常见写法，
 * 又不会让 2000 个实现文件的扫描产生过大 I/O。
 * 16 KiB covers global module fragments and include blocks without huge I/O.
 */
const MODULE_HEAD_BYTES = 16_384;

/** 推断项目根时向上查找的层数上限 / Maximum parent levels searched for a project marker. */
const PROJECT_ROOT_MAX_DEPTH = 12;

/** 项目根标记目录 / Project root marker directories. */
const PROJECT_ROOT_MARKERS = ['.git', '.hg', '.svn', '.vscode'];

/** 模块对端：接口文件与同名实现/头文件 / Module peers: interface plus same-stem files. */
interface ModulePeerEntry {
  interfacePath: string;
  peers: string[];
}

/**
 * 索引服务：所有索引任务在单条 Promise 队列上串行执行。
 * Indexer service that serializes all indexing work on one promise queue.
 *
 * 串行化的原因：Tree-sitter 解析器与 sql.js 连接都不是并发安全的，
 * 且并发解析多个大文件会让 WASM 堆内存瞬间翻倍。搜索是只读的，
 * 在队列之外直接执行，避免被长时间索引阻塞。
 * Serialization keeps the parser and sql.js connection single-threaded; searches bypass it.
 */
export class IndexerService {
  private parser: CppParser | undefined;
  private store: SqliteStore | undefined;
  private config: IndexConfig;
  private excludeMatchers: RegExp[];
  private stopped = false;
  /** 当前全量索引运行 id；Stop 时递增可取消已排队/运行中的任务 / Run id used for cancellation. */
  private runId = 0;
  /** 串行队列尾部；每个任务都挂在这里，保证不会并发 / Tail of the serial task queue. */
  private tail: Promise<void> = Promise.resolve();
  /** 上次状态上报时间，用于节流 / Last status emission, used for throttling. */
  private lastStatusAt = 0;
  /** 是否有尚未落盘的索引变更 / Whether the database has unsaved changes. */
  private saveDirty = false;
  /** 增量落盘防抖定时器 / Debounce timer for incremental saves. */
  private saveTimer: NodeJS.Timeout | undefined;
  /** 上次落盘时间，用于全量索引期间的节流 / Last flush time, used during full indexing. */
  private lastSaveAt = 0;
  /** 正在执行的落盘任务，避免两个 export 同时写同一个临时文件 / In-flight save. */
  private saveInFlight: Promise<void> | undefined;
  /** 最近一次落盘是否失败；用于全量索引完成消息 / Whether the last save failed. */
  private saveFailed = false;
  /** 按根目录缓存的扫描结果 / Scanned files cached per root. */
  private readonly rootScans = new Map<string, { at: number; files: ScannedFile[] }>();
  /** 模块名到接口/对端文件的映射缓存 / Module-name to interface/peer map cache. */
  private readonly moduleMaps = new Map<string, { at: number; modules: Map<string, ModulePeerEntry> }>();
  /** F12 include 闭包兜底的结果缓存 / Cached include-closure fallback results. */
  private readonly fallbackCache = new Map<
    string,
    { at: number; location: FallbackLocation | undefined }
  >();
  /** 解析 Worker 池；未配置路径时不启用 / Parse worker pool, disabled without a path. */
  private parsePool: ParseWorkerPool | undefined;
  /** 解析池配置键，用于配置变化时重建 / Pool config key used to rebuild on changes. */
  private parsePoolKey = '';
  /** 实际解析 Worker 数 / Active parse worker count. */
  private parseWorkers = 0;
  /** 配置的解析 Worker 数 / Configured parse worker count. */
  private parseWorkersConfigured = 0;
  /** 方言解析器：决定文件是否需要透明宏遮罩 / Dialect resolver for transparent-macro masking. */
  private dialect: DialectResolver;

  /**
   * 创建索引服务。
   * Create the index service.
   *
   * @param options 工作区、缓存目录、WASM 目录、配置与状态回调 / Workspace, paths, config, status hook.
   */
  constructor(private readonly options: IndexerOptions) {
    this.config = normalizeConfig(options.config);
    // 预先编译排除规则：文件监听会高频触发，每次重新编译正则代价过高。
    this.excludeMatchers = this.config.exclude.map(compileGlob);
    this.dialect = new DialectResolver(
      this.config.dialect ?? 'auto',
      this.config.transparentMacros ?? [],
      undefined,
      (root, dialect) => this.options.onLog?.(`dialect: detected ${dialect} tree at ${root}`),
    );
  }

  /**
   * 初始化解析器与数据库。
   * Initialize the parser and database.
   *
   * 默认不启动全量扫描：打开的文件通过文件监听/打开事件增量索引，
   * 用户可在状态栏显式启动全量索引。这样大仓库激活时不会立刻占满 IO。
   * No full scan by default; opened/changed files are indexed incrementally.
   *
   * @throws 当 WASM 或数据库初始化失败时抛出 / If WASM/database init fails.
   */
  async init(): Promise<void> {
    this.parser = await CppParser.create({
      runtimeWasm: path.join(this.options.wasmDir, 'web-tree-sitter.wasm'),
      grammarWasm: path.join(this.options.wasmDir, 'tree-sitter-cpp.wasm'),
    });
    this.store = await SqliteStore.open({
      dbPath: path.join(this.options.cacheDir, 'index.db'),
      wasmPath: path.join(this.options.wasmDir, 'sql-wasm.wasm'),
      schemaVersion: SCHEMA_VERSION,
      grammarVersion: GRAMMAR_VERSION,
    });

    if (this.options.folders.length === 0) {
      // 没有 workspace folder 时仍索引打开的单个文件，并按模块名/同名文件
      // 向上推断项目根、补齐 .cppm/.cpp 对端；因此不再标记为完全 disabled。
      this.emit(
        {
          phase: 'idle',
          totalFiles: 0,
          processedFiles: 0,
          indexedFiles: 0,
          symbols: 0,
          message: 'No workspace folder; opened files and their module peers are indexed.',
        },
        true,
      );
      return;
    }

    const stats = this.store.stats();
    this.emit(
      {
        phase: 'idle',
        totalFiles: 0,
        processedFiles: 0,
        indexedFiles: stats.files,
        symbols: stats.symbols,
        message: 'Open a file to index it, or start a full index from the status bar.',
      },
      true,
    );
  }

  /** 等待当前队列中的索引任务完成；测试与关闭流程使用 / Wait for queued work; used by tests and shutdown. */
  waitForIdle(): Promise<void> {
    return this.tail;
  }

  /**
   * 启动全量索引。
   * Start a full workspace index.
   *
   * 每次启动分配新的 runId；停止时递增 runId，可让已排队或运行中的任务在下一次检查点退出。
   * Each run gets an id; stopping increments it so queued/running work exits at the next checkpoint.
   *
   * 默认增量：mtime/size 未变的文件直接跳过。用户手动重扫时没有必要
   * 重新解析整个工作区；只有配置变化才需要 force=true。
   * Incremental by default; only configuration changes force a full reparse.
   *
   * @param force 为 true 时忽略 mtime/size / Re-parse everything when true.
   * @returns 扫描与索引完成后 resolve / Resolves after the pass completes.
   */
  startFullIndex(force = false): Promise<void> {
    const runId = ++this.runId;
    return this.enqueue(() => this.fullIndex(force, runId));
  }

  /**
   * 仅扫描工作区并保存文件清单，不解析符号。
   * Scan the workspace and save the file list without parsing symbols.
   *
   * 用于先确认扫描范围/耗时，再用“仅索引已有文件”解析；不会修改现有符号索引。
   * Useful before indexing existing files; the symbol index is left untouched.
   *
   * @returns 扫描完成后 resolve / Resolves after the scan completes.
   */
  startScanOnly(): Promise<void> {
    const runId = ++this.runId;
    return this.enqueue(() => this.scanOnly(runId));
  }

  /**
   * 仅索引已有文件：优先使用上次扫描清单，否则使用索引库文件记录。
   * Index existing files without scanning the workspace.
   *
   * 强制重新解析清单中的文件；不遍历目录，也不删除清单之外的旧记录。
   * Force-reparses the list; never walks directories or removes other records.
   *
   * @returns 来源与处理文件数 / Source and number of processed files.
   */
  indexExistingFiles(): Promise<IndexExistingResult> {
    const runId = ++this.runId;
    return this.enqueue(() => this.indexExisting(runId));
  }

  /**
   * 停止全量索引。
   * Stop the full index.
   *
   * 只设置取消标记并立即上报 stopped；当前文件解析完成后在下一个检查点退出，
   * 不会强杀 Tree-sitter 或中断数据库事务。
   * Sets a cancellation id and reports stopped; exits at the next safe checkpoint.
   */
  stopFullIndex(): void {
    this.runId++;
    const stats = this.stats();
    this.emit(
      {
        phase: 'ready',
        totalFiles: 0,
        processedFiles: 0,
        indexedFiles: stats.files,
        symbols: stats.symbols,
        message: 'Full index stopped.',
      },
      true,
    );
  }

  /**
   * 兼容旧调用：reindex 等同于启动全量索引。
   * Backward-compatible alias for starting a full index.
   *
   * @param force 是否强制重解析 / Whether to force re-parsing.
   * @returns 完成后 resolve / Resolves when done.
   */
  reindex(force = true): Promise<void> {
    return this.startFullIndex(force);
  }

  /**
   * 索引单个脏文件。
   * Index a single dirty file.
   *
   * 写入内存索引是同步完成的，查询立即可见；磁盘落盘做 2 秒防抖，
   * 避免每次保存都导出整个数据库。扩展关闭时会强制 flush。
   * The in-memory index is updated immediately; disk persistence is debounced.
   *
   * @param filePath 源文件绝对路径 / Absolute source path.
   */
  indexFile(filePath: string): Promise<void> {
    return this.enqueue(async () => {
      const uri = canonicalFileUri(filePath);
      const knownFile = this.store?.getFile(uri) !== undefined;
      if (MODULE_INTERFACE_PATTERN.test(filePath)) {
        // 接口内容可能改变模块名，映射必须重读。
        this.moduleMaps.clear();
      }
      const result = await this.indexOne(filePath);
      if (result.indexed) {
        const context = this.store?.getFileContext(uri);
        if (context?.moduleName) {
          // 新文件不在缓存的扫描结果里；清掉后才能被模块对端发现。
          if (!knownFile) {
            this.rootScans.clear();
            this.moduleMaps.clear();
          }
        }
        // 只打开 button.cpp 时，button.cppm 可能从未被索引；
        // 按模块名/同名文件补齐对端，跨目录（modules/ 与 src/）同样成立。
        await this.indexModulePeers(filePath);
      }
      this.scheduleSave();
      this.emitCurrent('ready');
    });
  }

  /**
   * 删除文件的索引记录。
   * Remove a deleted file from the index.
   *
   * @param filePath 已删除文件的绝对路径 / Absolute path of the deleted file.
   */
  removeFile(filePath: string): Promise<void> {
    return this.enqueue(async () => {
      // 删除后扫描缓存仍会列出该路径；模块映射可能指向不存在的对端。
      this.rootScans.clear();
      this.moduleMaps.clear();
      this.store?.removeFile(canonicalFileUri(filePath));
      this.saveDirty = true;
      this.scheduleSave();
      this.emitCurrent('ready');
    });
  }

  /**
   * 更新配置；调用方决定是否触发重扫。
   * Update configuration; the caller decides whether to reindex.
   *
   * 这里只更新内存状态，不隐式重扫：搜索上限等设置变化不应触发昂贵的全量索引。
   * Only in-memory state changes; expensive rescans are the caller's decision.
   *
   * @param config 新的索引配置 / New index configuration.
   */
  updateConfig(config: IndexConfig): void {
    const previous = this.config;
    this.config = normalizeConfig(config);
    this.excludeMatchers = this.config.exclude.map(compileGlob);
    // 扫描根、排除规则或 includePaths 变化后，旧的对端缓存不再可信。
    this.rootScans.clear();
    this.moduleMaps.clear();
    this.fallbackCache.clear();
    this.dialect.configure(this.config.dialect, this.config.transparentMacros);
    if (
      previous.parseWorkersThread !== this.config.parseWorkersThread ||
      previous.maxFileSizeKB !== this.config.maxFileSizeKB ||
      previous.dialect !== this.config.dialect ||
      previous.transparentMacros?.join('\u0000') !== this.config.transparentMacros?.join('\u0000') ||
      previous.defines.join('\u0000') !== this.config.defines.join('\u0000')
    ) {
      // 解析池的 workerData/大小上限已过期；下次全量索引重建。
      this.parsePool?.dispose();
      this.parsePool = undefined;
      this.parsePoolKey = '';
    }
  }

  /**
   * 搜索符号；只读查询绕过索引队列。
   * Search symbols; read-only queries bypass the indexing queue.
   *
   * 索引进行中会看到部分结果，这是为了让搜索在首次索引期间仍然可用。
   * Partial results during the first index are intentional.
   *
   * @param options 查询、上限与光标上下文 / Query, limit, and cursor context.
   * @returns 已排序的候选符号 / Ranked candidates.
   */
  search(options: SearchOptions): SymbolRecord[] {
    return this.store?.search(options) ?? [];
  }

  /**
   * 分页搜索，供搜索面板使用。
   * Paged search for the search panel.
   *
   * @param options 查询、过滤与分页参数 / Query, filters, and paging options.
   * @returns 当前页与是否还有下一页 / Current page and whether more remain.
   */
  searchPage(options: SearchOptions): SearchPage {
    return this.store?.searchPage(options) ?? { items: [], hasMore: false };
  }

  /**
   * 列出已索引模块及文件数。
   * List indexed modules with file counts.
   *
   * @param limit 最大模块数 / Maximum number of modules.
   * @param offset 偏移 / Offset.
   * @returns 模块摘要 / Module summaries.
   */
  listModules(limit = 500, offset = 0): ModuleSummary[] {
    return this.store?.listModules(limit, offset) ?? [];
  }

  /**
   * 查找定义候选。
   * Find definition candidates.
   *
   * @param options 名字、上限与光标上下文 / Name, limit, and cursor context.
   * @returns 已排序的候选符号 / Ranked candidates.
   */
  findDefinitions(options: SearchOptions): SymbolRecord[] {
    return this.store?.findDefinitions(options) ?? [];
  }

  /**
   * 按类型/命名空间列成员，供成员补全使用。
   * List members of a type or namespace for member completion.
   *
   * @param scope 类型或命名空间 / Type or namespace name.
   * @param limit 最大返回数 / Maximum rows.
   * @returns 成员符号 / Member symbols.
   */
  listMembers(scope: string, limit = 500): SymbolRecord[] {
    return this.store?.listMembers(scope, limit) ?? [];
  }

  /**
   * 列出 include 路径补全候选。
   * List include-path completion candidates.
   *
   * 只读取候选根下的一层目录，不递归、不写索引。已输入路径按 `/` 拆分：
   * 最后一段作为名字前缀，前面的目录在根目录下做有界 `readdir`。
   * 目录以 `/` 结尾；`..`、绝对路径和逃逸出根的目录一律拒绝。
   * Reads one directory level per root; rejects `..`, absolute paths, and root escapes.
   *
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @param prefix 已输入的 include 路径 / Typed include path.
   * @param quoted 是否双引号 include / Whether the directive used quotes.
   * @param limit 最大候选数 / Maximum candidates.
   * @returns 去重后的目录与文件候选 / De-duplicated directory and file candidates.
   */
  async includeCompletion(
    filePath: string,
    prefix: string,
    quoted: boolean,
    limit = 100,
  ): Promise<IncludeCompletionEntry[]> {
    const target = prefix.replace(/\\/g, '/');
    const rawSegments = target.split('/');
    if (rawSegments.some((segment) => segment === '..')) {
      return [];
    }
    if (path.isAbsolute(target) || /^[A-Za-z]:/.test(target)) {
      return [];
    }

    const directoryOnly = target.endsWith('/');
    const segments = rawSegments.filter((segment) => segment.length > 0 && segment !== '.');
    const base = directoryOnly ? '' : (segments.pop() ?? '');
    const directoryPrefix = segments.join('/');
    const cap = Math.max(1, Math.min(200, Math.floor(limit)));
    const lowerBase = base.toLowerCase();
    const roots = await this.includeCompletionRoots(filePath, quoted);
    const results: IncludeCompletionEntry[] = [];
    const seen = new Set<string>();

    for (const root of roots) {
      if (results.length >= cap) {
        break;
      }
      const directory = path.resolve(root, directoryPrefix);
      const relative = path.relative(root, directory);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        continue;
      }
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        // 根目录不存在或不可读；继续尝试下一个候选根。
        continue;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      let inspected = 0;
      for (const entry of entries) {
        if (inspected++ >= MAX_INCLUDE_COMPLETION_ENTRIES || results.length >= cap) {
          break;
        }
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (base && !entry.name.toLowerCase().startsWith(lowerBase)) {
          continue;
        }
        const directoryEntry = entry.isDirectory();
        if (!directoryEntry && !isIncludeCompletionFile(entry.name)) {
          continue;
        }
        const name = `${directoryPrefix ? `${directoryPrefix}/` : ''}${entry.name}${
          directoryEntry ? '/' : ''
        }`;
        const key = name.toLowerCase();
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        results.push({ name, directory: directoryEntry, root });
      }
    }

    // 目录排在前，方便继续输入下一级；文件按名字稳定排序。
    results.sort(
      (left, right) =>
        Number(right.directory) - Number(left.directory) || left.name.localeCompare(right.name),
    );
    return results;
  }

  /**
   * 当前文件的符号。
   * Symbols of one file.
   *
   * @param uri 文件 URI / File URI.
   * @param limit 最大返回数 / Maximum rows to return.
   * @returns 按位置排序的符号 / Symbols ordered by position.
   */
  getSymbolsByFile(uri: string, limit = 5000): SymbolRecord[] {
    return this.store?.getSymbolsByFile(uri, limit) ?? [];
  }

  /**
   * 当前文件按种类聚合的符号数。
   * Symbol counts grouped by kind for one file.
   *
   * @param uri 文件 URI / File URI.
   * @returns 按种类计数 / Counts per kind.
   */
  getSymbolKindCounts(uri: string): SymbolKindCount[] {
    return this.store?.getSymbolKindCounts(uri) ?? [];
  }

  /**
   * 当前文件某一类符号的分页查询。
   * Paged symbols of one kind for one file.
   *
   * @param uri 文件 URI / File URI.
   * @param kind 符号种类 / Symbol kind.
   * @param offset 偏移 / Offset.
   * @param limit 本页数量 / Page size.
   * @returns 当前页与是否还有下一页 / Current page and whether more remain.
   */
  getSymbolsByFilePage(
    uri: string,
    kind: SymbolKind,
    offset = 0,
    limit = 100,
  ): SymbolPage {
    return this.store?.getSymbolsByFilePage(uri, kind, offset, limit) ?? {
      items: [],
      hasMore: false,
    };
  }

  /**
   * 索引统计。
   * Index statistics.
   *
   * @returns 文件数与符号数 / File and symbol counts.
   */
  stats(): IndexStats {
    return this.store?.stats() ?? { files: 0, symbols: 0 };
  }

  /**
   * 索引健康度快照。
   * Index health snapshot.
   *
   * 数据库体积与进程 RSS 在这里读取，便于用户判断“不跳”是未索引、
   * 解析失败还是内存压力导致。解析错误样例限制为 20 条。
   * Reads DB size and process RSS so failures can be diagnosed without logs.
   *
   * @returns 版本、统计、解析错误样例与内存信息 / Versions, stats, parse errors, and memory.
   */
  async health(): Promise<IndexHealth> {
    const stats = this.stats();
    const store = this.store;
    const parseErrorFiles = store?.parseErrorCount() ?? 0;
    const parseErrorSamples = store?.parseErrorFiles(20) ?? [];
    let databaseBytes = 0;
    const databasePath = store?.databaseFilePath();
    if (databasePath) {
      // node:sqlite 使用 WAL；未 checkpoint 的数据在 -wal 文件里，也要计入体积。
      for (const suffix of ['', '-wal']) {
        try {
          databaseBytes += (await fs.stat(`${databasePath}${suffix}`)).size;
        } catch {
          // 文件不存在或尚未落盘。
        }
      }
    }
    let cacheWritable = false;
    try {
      // 网络盘/只读共享在这里会失败；健康度报告据此提示迁移 cacheDir。
      await fs.mkdir(this.options.cacheDir, { recursive: true });
      await fs.access(this.options.cacheDir, fsConstants.W_OK);
      cacheWritable = true;
    } catch {
      cacheWritable = false;
    }
    return {
      ...stats,
      parseErrorFiles,
      parseErrorSamples,
      databaseBytes,
      cacheDir: this.options.cacheDir,
      cacheWritable,
      backend: store?.backendName ?? 'none',
      parseWorkers: this.parseWorkers,
      parseWorkersConfigured: this.parseWorkersConfigured || this.config.parseWorkersThread,
      processRssBytes: process.memoryUsage().rss,
      schemaVersion: SCHEMA_VERSION,
      grammarVersion: GRAMMAR_VERSION,
    };
  }

  /**
   * 工作区诊断汇总。
   * Summarize workspace-level index diagnostics.
   *
   * 只在显式命令中调用；列表有上限，计数完整，避免大工程把全部未解析
   * import 或错误文件送进扩展宿主。
   * Lists are capped while totals stay complete.
   *
   * @returns 解析错误、未解析 import 与重复模块接口 / Parse errors, unresolved imports, and duplicate interfaces.
   */
  workspaceDiagnostics(): WorkspaceDiagnosticsReport {
    const store = this.store;
    if (!store) {
      return {
        parseErrorFiles: [],
        parseErrorFileCount: 0,
        unresolvedImports: [],
        unresolvedImportCount: 0,
        duplicateModuleInterfaces: [],
        duplicateModuleInterfaceCount: 0,
        truncated: false,
      };
    }
    const parseErrorFileCount = store.parseErrorCount();
    const parseErrorFiles = store.parseErrorFiles(WORKSPACE_DIAGNOSTIC_FILE_LIMIT);
    const unresolvedImportCount = store.unresolvedImportCount();
    const unresolvedImports = store.listUnresolvedImports(WORKSPACE_DIAGNOSTIC_MODULE_LIMIT);
    const duplicateModuleInterfaceCount = store.duplicateModuleInterfaceCount();
    const duplicateModuleInterfaces = store.listDuplicateModuleInterfaces(
      WORKSPACE_DIAGNOSTIC_MODULE_LIMIT,
    );
    return {
      parseErrorFiles,
      parseErrorFileCount,
      unresolvedImports,
      unresolvedImportCount,
      duplicateModuleInterfaces,
      duplicateModuleInterfaceCount,
      truncated:
        parseErrorFiles.length < parseErrorFileCount ||
        unresolvedImports.length < unresolvedImportCount ||
        duplicateModuleInterfaces.length < duplicateModuleInterfaceCount,
    };
  }

  /**
   * 当前状态快照；状态栏以事件流为准，这里用于命令展示。
   * Snapshot for the status command.
   *
   * @returns 当前阶段与统计 / Current phase and statistics.
   */
  status(): IndexStatus {
    const stats = this.stats();
    return {
      phase: this.store ? 'ready' : 'idle',
      totalFiles: stats.files,
      processedFiles: stats.files,
      indexedFiles: stats.files,
      symbols: stats.symbols,
    };
  }

  /**
   * 立即落盘并清除待保存标记。
   * Flush the database now and clear the dirty flag.
   *
   * @throws 当写入数据库文件失败时抛出 / If writing the database file fails.
   */
  async flush(): Promise<void> {
    this.cancelScheduledSave();
    this.lastSaveAt = Date.now();
    const store = this.store;
    if (!store) {
      return;
    }
    // 防抖定时器与全量索引的定期落盘可能同时触发；save() 使用固定 .tmp 文件名，
    // 并发写会互相覆盖。这里串行化，并保证等待后仍会写入最新状态。
    if (this.saveInFlight) {
      await this.saveInFlight.catch(() => undefined);
    }
    const task = store.save();
    this.saveInFlight = task;
    try {
      await task;
      // 只有写入成功才清除脏标记；失败后保留，权限恢复/下次更新时会重试。
      this.saveDirty = false;
      this.saveFailed = false;
    } catch (error) {
      this.saveDirty = true;
      this.saveFailed = true;
      const message = error instanceof Error ? error.message : String(error);
      this.options.onSaveError?.({ message, cacheDir: this.options.cacheDir });
      throw error;
    } finally {
      if (this.saveInFlight === task) {
        this.saveInFlight = undefined;
      }
    }
  }

  /**
   * 安排一次防抖落盘。
   * Schedule a debounced save.
   *
   * 已有一个待执行的定时器时不再重复安排，避免连续保存产生多次全库导出。
   * Only one timer is kept, so bursts collapse into a single export.
   */
  private scheduleSave(): void {
    this.saveDirty = true;
    if (this.saveTimer) {
      return;
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.flush().catch(() => undefined);
    }, INCREMENTAL_SAVE_DELAY_MS);
  }

  /** 取消尚未触发的防抖落盘 / Cancel a pending debounced save. */
  private cancelScheduledSave(): void {
    if (!this.saveTimer) {
      return;
    }
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
  }

  /**
   * 创建共享 grammar 的语法分析解析器。
   * Create a parser for interactive syntax analysis sharing the loaded grammar.
   *
   * 与索引解析器分开实例化：两者可能同时解析不同文档，Parser 不可重入。
   * Separate instance because Parser is not reentrant.
   *
   * @returns 独立解析器 / Independent parser.
   * @throws 当索引服务尚未初始化时抛出 / If the service is not initialized.
   */
  createSyntaxParser(): CppParser {
    if (!this.parser) {
      throw new Error('IndexerService is not initialized');
    }
    return this.parser.createSharedInstance();
  }

  /**
   * 列出已索引文件。
   * List indexed files.
   *
   * @returns 文件记录；用于侧边栏树 / File records for the sidebar tree.
   */
  listFiles(): FileRecord[] {
    return this.store?.listFiles() ?? [];
  }

  /**
   * 读取单个文件索引记录。
   * Read one indexed file record.
   *
   * 诊断只做存在性判断，不能走 `listFiles()` 拉取全表。
   * Diagnostics use this O(1) lookup instead of loading the full file table.
   *
   * @param uri 规范文件 URI / Canonical file URI.
   * @returns 记录；未索引时为 undefined / Record, or undefined when not indexed.
   */
  getFileRecord(uri: string): FileRecord | undefined {
    return this.store?.getFile(uri);
  }

  /**
   * 文件是否被工作区排除规则忽略。
   * Whether a file is ignored by workspace exclusions.
   *
   * @param filePath 文件绝对路径 / Absolute file path.
   * @returns 命中 exclude 时为 true / True when excluded.
   */
  isIgnoredFile(filePath: string): boolean {
    return this.isIgnoredPath(filePath);
  }

  /**
   * 模块名是否已有索引文件。
   * Whether a module name has indexed files.
   *
   * @param name 模块名 / Module name.
   * @returns 存在时返回 true / True when indexed.
   */
  hasModule(name: string): boolean {
    return this.store?.hasModule(name) ?? false;
  }

  /**
   * 查询模块导出符号。
   * Query exported symbols of modules.
   *
   * @param moduleNames 模块名列表 / Module names.
   * @returns 导出符号 / Exported symbols.
   */
  getModuleExports(moduleNames: string[]): SymbolRecord[] {
    return this.store?.getModuleExports(moduleNames) ?? [];
  }

  /**
   * 读取模块信息。
   * Read module information.
   *
   * @param name 模块名 / Module name.
   * @returns 文件、import 与导出 / Files, imports, and exports.
   */
  getModuleInfo(name: string): ModuleInfo {
    return this.store?.getModuleInfo(name) ?? { name, files: [], imports: [], exports: [] };
  }

  /**
   * 读取模块结构摘要。
   * Read a module structure summary.
   *
   * @param name 模块名 / Module name.
   * @returns imports 与导出总数 / Imports and export count.
   */
  getModuleStructure(name: string): ModuleStructure {
    return this.store?.getModuleStructure(name) ?? { name, imports: [], exportCount: 0 };
  }

  /**
   * 分页读取模块导出符号。
   * Read exported symbols of one module page by page.
   *
   * @param name 模块名 / Module name.
   * @param offset 偏移 / Offset.
   * @param limit 本页数量 / Page size.
   * @returns 当前页与是否还有下一页 / Current page and whether more remain.
   */
  getModuleExportsPage(name: string, offset = 0, limit = 100): SymbolPage {
    return this.store?.getModuleExportsPage(name, offset, limit) ?? {
      items: [],
      hasMore: false,
    };
  }

  /**
   * 解析 include 目标并返回可跳转位置。
   * Resolve an include target to a navigable location.
   *
   * 解析顺序：当前文件目录（引号 include 优先）→ 工作区/includePaths →
   * 当前文件祖先目录（最多 6 层）→ 已索引文件路径后缀。
   * 找到后立即返回位置；若目标尚未索引，后台补索引，不阻塞 Ctrl+Click。
   * Quoted includes try the current directory first; unindexed targets are indexed in the background.
   *
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @param name include 目标原文 / Raw include target.
   * @param quoted 是否双引号 include / Whether the directive used quotes.
   * @returns 规范 URI 与起始位置；无法解析时为 undefined / Target location, or undefined.
   */
  async resolveInclude(filePath: string, name: string, quoted: boolean): Promise<SourceLocation | undefined> {
    const resolution = await this.resolveIncludeTarget(filePath, name, quoted, {
      indexMissing: true,
      scanFallback: true,
    });
    return resolution.location;
  }

  /**
   * 解析 include 目标的详细结果。
   * Resolve an include target with detail for diagnostics.
   *
   * 与导航使用同一候选顺序，但可以关闭“未索引时后台补索引”和
   * “按文件名扫描工作区”兜底；诊断必须只读、不能触发索引风暴。
   * Diagnostics can disable background indexing and the workspace scan fallback.
   *
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @param name include 目标原文 / Raw include target.
   * @param quoted 是否双引号 include / Whether the directive used quotes.
   * @param options 解析策略 / Resolution policy.
   * @returns 是否找到、是否已索引与跳转位置 / Found/indexed flags and location.
   */
  async resolveIncludeTarget(
    filePath: string,
    name: string,
    quoted: boolean,
    options: { indexMissing?: boolean; scanFallback?: boolean } = {},
  ): Promise<IncludeResolution> {
    const target = name.trim();
    if (!target) {
      return { found: false, indexed: false, via: 'none' };
    }
    const indexMissing = options.indexMissing ?? true;
    const scanFallback = options.scanFallback ?? true;

    const candidates = await this.includeCandidates(filePath, target, quoted);
    for (const candidate of candidates) {
      if (await isFile(candidate)) {
        const uri = canonicalFileUri(candidate);
        const indexed = this.store?.getFile(uri) !== undefined;
        return {
          found: true,
          indexed,
          location: this.locationForFile(candidate, { indexMissing }),
          via: 'candidate',
        };
      }
    }
    // 磁盘解析失败时，用索引中的路径后缀兜底。
    const indexed = this.store?.findFileByPathSuffix(target);
    if (indexed) {
      return {
        found: true,
        indexed: true,
        location: { uri: indexed.uri, line: 0, character: 0 },
        via: 'index-suffix',
      };
    }
    // 引号 include 允许按文件名扫描工作区；诊断默认关闭该兜底。
    if (!quoted || !scanFallback) {
      return { found: false, indexed: false, via: 'none' };
    }
    const scanned = await this.findScannedFileBySuffix(filePath, target);
    if (!scanned) {
      return { found: false, indexed: false, via: 'none' };
    }
    const scannedUri = canonicalFileUri(scanned);
    return {
      found: true,
      indexed: this.store?.getFile(scannedUri) !== undefined,
      location: this.locationForFile(scanned, { indexMissing }),
      via: 'scan-suffix',
    };
  }

  /**
   * 生成 include 候选路径。
   * Build include candidate paths in resolution order.
   *
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @param target include 目标 / Include target.
   * @param quoted 是否双引号 include / Whether the directive used quotes.
   * @returns 去重后的候选路径 / De-duplicated candidate paths.
   */
  private async includeCandidates(
    filePath: string,
    target: string,
    quoted: boolean,
  ): Promise<Set<string>> {
    const candidates = new Set<string>();
    if (path.isAbsolute(target)) {
      candidates.add(path.normalize(target));
    }
    const relative = path.resolve(path.dirname(filePath), target);
    if (quoted) {
      candidates.add(relative);
    }
    const arch = this.resolveArchHint(filePath);
    // 内核/源码树的常见布局：`<root>/include/<target>` 与 `<root>/arch/<arch>/include/<target>`。
    // 只增加候选，不改变“文件必须存在才算命中”的判定。
    const addRootCandidates = (root: string): void => {
      candidates.add(path.resolve(root, target));
      candidates.add(path.resolve(root, 'include', target));
      candidates.add(path.resolve(root, 'include', 'uapi', target));
      if (arch) {
        candidates.add(path.resolve(root, 'arch', arch, 'include', target));
        candidates.add(path.resolve(root, 'arch', arch, 'include', 'uapi', target));
      }
    };
    for (const root of this.includeRoots()) {
      addRootCandidates(root);
    }
    const inferred = await inferProjectRoot(filePath);
    if (inferred) {
      addRootCandidates(inferred);
    }
    if (!quoted) {
      // 尖括号按 includePaths 优先；最后仍试当前目录，兼容零配置工程的相对写法。
      candidates.add(relative);
    }

    // 祖先目录：覆盖 `src/`、`include/` 这类未写入 includePaths 的子根。
    let ancestor = path.dirname(path.dirname(path.resolve(filePath)));
    for (let depth = 0; depth < 6; depth++) {
      candidates.add(path.resolve(ancestor, target));
      candidates.add(path.resolve(ancestor, 'include', target));
      candidates.add(path.resolve(ancestor, 'include', 'uapi', target));
      if (arch) {
        candidates.add(path.resolve(ancestor, 'arch', arch, 'include', target));
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        break;
      }
      ancestor = parent;
    }
    return candidates;
  }

  /**
   * 解析目标架构名。
   * Resolve the target architecture name.
   *
   * 优先使用 L1 配置；未配置时从当前文件路径的 `/arch/<name>/` 段推断，
   * 这正是内核 `<asm/...>` 头文件的约定。两者都没有时返回 undefined。
   * Configured value wins; otherwise the current file's own arch segment is used.
   *
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @returns 架构名 / Architecture name, or undefined.
   */
  private resolveArchHint(filePath: string): string | undefined {
    const configured = this.config.arch?.trim();
    if (configured) {
      return configured;
    }
    const match = /[\\/]arch[\\/]([A-Za-z0-9_]+)[\\/]/.exec(filePath);
    return match?.[1];
  }

  /**
   * 在已扫描的工作区文件中按后缀查找 include 目标。
   * Find an include target by suffix among scanned workspace files.
   *
   * 只用于引号 include 的兜底；依赖扫描缓存（5 分钟）避免每次 Ctrl+Click 都遍历。
   * Quoted-include fallback only, backed by the five-minute scan cache.
   *
   * @param currentPath 当前文件路径，用于确定项目根 / Current file used to find roots.
   * @param target include 目标 / Include target.
   * @returns 最短匹配文件路径 / Shortest matching file path, or undefined.
   */
  private async findScannedFileBySuffix(currentPath: string, target: string): Promise<string | undefined> {
    if (target.includes('..')) {
      return undefined;
    }
    const roots = await this.relatedRoots(currentPath);
    if (roots.length === 0) {
      return undefined;
    }
    const files = await this.scanRootsCached(roots);
    const suffix = `/${target.replace(/\\/g, '/').replace(/^\.?\//, '')}`;
    const normalizedSuffix = process.platform === 'win32' ? suffix.toLowerCase() : suffix;
    const arch = this.resolveArchHint(currentPath);
    const matches = files.filter((file) => {
      const normalized = file.path.replace(/\\/g, '/');
      return (process.platform === 'win32' ? normalized.toLowerCase() : normalized).endsWith(
        normalizedSuffix,
      );
    });
    // 先按架构提示排：`<asm/io.h>` 在 23 个 arch 下同名，最短路径是 arch/sh，
    // 不能靠长度决定。没有提示时仍退回最短路径，保证结果稳定。
    const archRank = (filePath: string): number => {
      if (!arch) {
        return 0;
      }
      return filePath.replace(/\\/g, '/').includes(`/arch/${arch}/`) ? 0 : 1;
    };
    matches.sort(
      (left, right) => archRank(left.path) - archRank(right.path) || left.path.length - right.path.length,
    );
    return matches[0]?.path;
  }

  /**
   * 查找符号的调用与取地址位置。
   * Find call sites and address-of uses of a symbol.
   *
   * 按需扫描而不是维护全量引用表：file-local 符号只扫声明文件；
   * 其他符号只扫声明文件与直接 include 了该头文件的文件。
   * Candidates are the declaring file plus its direct includers; nothing else is read.
   *
   * @param name 符号名 / Symbol name.
   * @param declaringUri 声明所在文件的规范 URI / Canonical URI of the declaring file.
   * @param options file-local 标记与结果上限 / File-local flag and result cap.
   * @returns 引用位置 / Reference locations.
   */
  async findReferences(
    name: string,
    declaringUri: string,
    options: { fileLocal?: boolean; limit?: number } = {},
  ): Promise<SourceLocation[]> {
    const store = this.store;
    const parser = this.parser;
    const symbol = name.trim();
    if (!store || !parser || !symbol) {
      return [];
    }
    const declaring = store.getFile(declaringUri);
    if (!declaring) {
      return [];
    }
    const limit = Math.max(1, Math.min(1000, options.limit ?? 200));
    // file-local 符号不可能被其他文件使用；否则只看声明文件与直接 includer。
    const candidates = this.candidateReferenceFiles(declaring, options.fileLocal === true);
    const visited = new Set<string>();
    const locations: SourceLocation[] = [];
    for (const file of candidates) {
      if (locations.length >= limit) {
        break;
      }
      if (visited.has(file.uri)) {
        continue;
      }
      visited.add(file.uri);
      const tree = await this.parseIndexedFile(file);
      if (!tree) {
        continue;
      }
      try {
        for (const location of collectReferences(tree, file.uri, symbol)) {
          locations.push(location);
          if (locations.length >= limit) {
            break;
          }
        }
      } finally {
        tree.delete();
      }
    }
    return locations;
  }

  /**
   * 采集入边调用：谁调用了这个函数。
   * Collect incoming calls: who calls this function.
   *
   * 候选文件与引用查找一致：声明文件 + 直接 includer；file-local 只扫声明文件。
   * 结果按调用者函数分组，供 CallHierarchyItem 的 fromRanges 使用。
   * Candidates match reference lookup; results are grouped by caller function.
   *
   * @param name 函数名 / Function name.
   * @param declaringUri 声明文件 URI / Declaring file URI.
   * @param options file-local 标记与分组上限 / File-local flag and group cap.
   * @returns 入边调用 / Incoming calls.
   */
  async findIncomingCalls(
    name: string,
    declaringUri: string,
    options: { fileLocal?: boolean; limit?: number } = {},
  ): Promise<IncomingCall[]> {
    const store = this.store;
    const symbol = name.trim();
    if (!store || !symbol) {
      return [];
    }
    const declaring = store.getFile(declaringUri);
    if (!declaring) {
      return [];
    }
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const groups = new Map<string, IncomingCall>();
    for (const file of this.candidateReferenceFiles(declaring, options.fileLocal === true)) {
      if (groups.size >= limit) {
        break;
      }
      const tree = await this.parseIndexedFile(file);
      if (!tree) {
        continue;
      }
      try {
        for (const site of collectIncomingCallSites(tree, symbol)) {
          const key = `${file.uri}:${site.caller.range.line}:${site.caller.range.character}`;
          const existing = groups.get(key);
          if (existing) {
            existing.callRanges.push(site.call);
            continue;
          }
          if (groups.size >= limit) {
            break;
          }
          groups.set(key, {
            callerName: site.caller.name,
            callerUri: file.uri,
            callerRange: site.caller.range,
            callerSelection: site.caller.selection,
            callRanges: [site.call],
          });
        }
      } finally {
        tree.delete();
      }
    }
    return [...groups.values()];
  }

  /**
   * 采集出边调用：这个函数调用了谁。
   * Collect outgoing calls: what this function calls.
   *
   * 只扫定义所在文件；每个被调用名尝试用索引解析到声明，解析不到时用调用点本身。
   * Only the definition file is scanned; each callee is resolved through the index when possible.
   *
   * @param name 函数名 / Function name.
   * @param uri 定义所在文件 URI / Definition file URI.
   * @param startLine 函数起始行 / Function start line.
   * @param endLine 函数结束行 / Function end line.
   * @param limit 分组上限 / Group cap.
   * @returns 出边调用 / Outgoing calls.
   */
  async findOutgoingCalls(
    name: string,
    uri: string,
    startLine: number,
    endLine: number,
    limit = 100,
  ): Promise<OutgoingCall[]> {
    const store = this.store;
    if (!store || !name.trim()) {
      return [];
    }
    const file = store.getFile(uri);
    if (!file) {
      return [];
    }
    const tree = await this.parseIndexedFile(file);
    if (!tree) {
      return [];
    }
    const maxGroups = Math.max(1, Math.min(200, limit));
    try {
      const sites = collectOutgoingCallSites(tree, { startLine, endLine });
      const groups = new Map<string, OutgoingCall>();
      for (const site of sites) {
        if (groups.size >= maxGroups) {
          break;
        }
        const resolved = store.findDefinitions({
          query: site.name,
          limit: 5,
          currentUri: uri,
          currentLine: site.call.line,
        })[0];
        const key = resolved
          ? `${resolved.uri}:${resolved.line}:${resolved.character}`
          : `${file.uri}:${site.name}`;
        const existing = groups.get(key);
        if (existing) {
          existing.callRanges.push(site.call);
          continue;
        }
        groups.set(key, {
          calleeName: resolved?.name ?? site.name,
          calleeUri: resolved?.uri ?? file.uri,
          calleeKind: resolved?.kind ?? 'function',
          calleeRange: resolved
            ? {
                line: resolved.line,
                character: resolved.character,
                endLine: resolved.rangeEndLine,
                endCharacter: resolved.rangeEndCharacter,
              }
            : site.call,
          calleeSelection: resolved
            ? {
                line: resolved.line,
                character: resolved.character,
                endLine: resolved.endLine,
                endCharacter: resolved.endCharacter,
              }
            : site.call,
          callRanges: [site.call],
        });
      }
      return [...groups.values()];
    } finally {
      tree.delete();
    }
  }

  /**
   * 读取并解析一个已索引文件。
   * Read and parse one indexed file.
   *
   * 复用索引与引用扫描的同一套判断：大小上限、二进制探测、方言遮罩。
   * Shares the size cap, binary probe, and dialect masking with indexing.
   *
   * @param file 文件记录 / File record.
   * @returns 语法树；跳过或失败时为 undefined，调用方负责 delete / Tree, or undefined.
   */
  private async parseIndexedFile(file: FileRecord): Promise<Tree | undefined> {
    const parser = this.parser;
    if (!parser) {
      return undefined;
    }
    const maxBytes = this.config.maxFileSizeKB * 1024;
    try {
      const stat = await fs.stat(file.path);
      if (!stat.isFile() || stat.size > maxBytes) {
        return undefined;
      }
      const buffer = await fs.readFile(file.path);
      if (isProbablyBinary(buffer)) {
        return undefined;
      }
      const source = await this.dialect.mask(decodeSource(buffer), file.path);
      return parser.parse(source);
    } catch {
      // 单个文件读取/解析失败只跳过：引用与调用层级不应中断。
      return undefined;
    }
  }

  /**
   * 计算引用/调用扫描的候选文件。
   * Candidate files for reference and call scans.
   *
   * file-local 符号只看声明文件；其他符号加上直接 include 该头文件的文件。
   * File-local symbols stay in their own file; others add direct includers.
   *
   * @param declaring 声明文件记录 / Declaring file record.
   * @param fileLocal 是否 file-local / Whether the symbol is file-local.
   * @returns 候选文件 / Candidate files.
   */
  private candidateReferenceFiles(declaring: FileRecord, fileLocal: boolean): FileRecord[] {
    if (fileLocal || !this.store) {
      return [declaring];
    }
    return [declaring, ...this.store.filesIncluding(declaring.path)];
  }

  /**
   * 解析 import / module 声明中的模块名。
   * Resolve an imported or declared module name.
   *
   * 先查已索引模块文件；未索引时按模块名映射查找并后台补索引。
   * `std`、头文件 import 与未知模块返回 undefined，避免落到普通符号查询造成误跳。
   * Returns undefined for std/header/unknown modules so the caller does not fall back to symbol search.
   *
   * @param name 完整模块名 / Full module name.
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @param options.indexMissing 未索引时是否后台补索引 / Whether to index missing targets.
   * @returns 模块接口/实现对端位置；无法解析时为 undefined / Module target, or undefined.
   */
  async resolveModule(
    name: string,
    filePath: string,
    options: { indexMissing?: boolean } = {},
  ): Promise<SourceLocation | undefined> {
    const moduleName = name.trim();
    // 显式模块映射优先：`std` / `std.compat` 以及工作区外模块。
    const mapped = await this.mappedModuleFile(moduleName);
    if (mapped) {
      return this.locationForFile(mapped, options);
    }
    // 没有映射的 std 仍不猜：避免落到同名符号或错误的模块文件。
    if (moduleName === 'std' || moduleName === 'std.compat') {
      return undefined;
    }
    if (!isProjectModuleName(moduleName)) {
      return undefined;
    }
    const currentUri = canonicalFileUri(filePath);
    const info = this.store?.getModuleInfo(moduleName);
    const chosen = chooseModuleTarget(info?.files ?? [], currentUri);
    if (chosen) {
      return { uri: chosen.uri, line: 0, character: 0 };
    }

    const roots = await this.relatedRoots(filePath);
    if (roots.length === 0) {
      return undefined;
    }
    const modules = await this.moduleFileMap(roots);
    const entry = modules?.get(moduleName);
    if (!entry) {
      return undefined;
    }
    const candidate = [entry.interfacePath, ...entry.peers].find(
      (candidatePath) => canonicalFileUri(candidatePath) !== currentUri,
    );
    return candidate ? this.locationForFile(candidate, options) : undefined;
  }

  /**
   * 只读解析模块目标并报告索引状态。
   * Resolve a module target without indexing and report its index status.
   *
   * Hover 使用该入口：不触发后台补索引，避免鼠标移动导致索引写库。
   * Hover uses this entry so mouse movement cannot trigger indexing.
   *
   * @param name 完整模块名 / Full module name.
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @returns 是否找到、是否已索引与位置 / Found/indexed state and location.
   */
  async resolveModuleInfo(name: string, filePath: string): Promise<ModuleResolution> {
    const location = await this.resolveModule(name, filePath, { indexMissing: false });
    if (!location) {
      return { found: false, indexed: false };
    }
    return {
      found: true,
      indexed: this.store?.getFile(location.uri) !== undefined,
      location,
    };
  }

  /**
   * 从模块映射解析出可用的模块源文件。
   * Resolve a usable module source file from the configured module map.
   *
   * `std.compat` 缺省时从 `std` 推导同目录兄弟文件，反之亦然。
   * Missing `std.compat` / `std` entries are derived from the sibling file.
   *
   * @param name 模块名 / Module name.
   * @returns 已存在的绝对路径；没有映射或文件不存在时为 undefined / Existing path, or undefined.
   */
  private async mappedModuleFile(name: string): Promise<string | undefined> {
    const modules = this.config.modules ?? {};
    let configured = modules[name];
    if (!configured) {
      if (name === 'std.compat' && modules.std) {
        configured = siblingModulePath(modules.std, 'std.compat');
      } else if (name === 'std' && modules['std.compat']) {
        configured = siblingModulePath(modules['std.compat']!, 'std');
      }
    }
    return configured ? this.resolveConfiguredFile(configured) : undefined;
  }

  /**
   * 解析配置中的文件路径；相对路径按工作区根展开。
   * Resolve a configured file path, expanding relative values per workspace root.
   */
  private async resolveConfiguredFile(value: string): Promise<string | undefined> {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    if (path.isAbsolute(trimmed)) {
      const absolute = path.normalize(trimmed);
      return (await isFile(absolute)) ? absolute : undefined;
    }
    for (const folder of this.options.folders) {
      const candidate = path.resolve(folder, trimmed);
      if (await isFile(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  /**
   * 全量清理时必须保留的模块源文件。
   * Module source files that must survive full-index cleanup.
   */
  private pinnedModulePaths(): Set<string> {
    const pinned = new Set<string>();
    const add = (value: string): void => {
      const trimmed = value.trim();
      if (!trimmed) {
        return;
      }
      if (path.isAbsolute(trimmed)) {
        pinned.add(comparablePath(trimmed));
        return;
      }
      for (const folder of this.options.folders) {
        pinned.add(comparablePath(path.resolve(folder, trimmed)));
      }
    };
    for (const [name, target] of Object.entries(this.config.modules ?? {})) {
      add(target);
      const sibling = siblingModulePath(target, name === 'std' ? 'std.compat' : 'std');
      if (sibling) {
        add(sibling);
      }
    }
    return pinned;
  }

  /**
   * 在索引没命中时，从当前文件的 include/import 闭包里找定义。
   * Find a definition in the current file's include/import closure.
   *
   * 只做语法级扫描：不展开宏、不判断 `#if`；深度、文件数与总字节都有上限。
   * Syntax-only lookup with depth, file-count and byte limits.
   *
   * @param name 精确符号名 / Exact symbol name.
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @param sourceText 当前文档文本（可含未保存修改）/ Current document text, possibly unsaved.
   * @param scope 限定名作用域（如 `std`）/ Qualifier scope such as `std`.
   * @returns 命中位置；找不到时为 undefined / Hit location, or undefined.
   */
  async findDefinitionInIncludes(
    name: string,
    filePath: string,
    sourceText?: string,
    scope?: string,
  ): Promise<FallbackLocation | undefined> {
    const symbol = name.trim();
    const requestedScope = scope?.trim() ?? '';
    const depthLimit = this.config.resolveDepth ?? 2;
    if (!symbol || !filePath || depthLimit <= 0 || !this.parser) {
      return undefined;
    }
    const cacheKey = [
      comparablePath(filePath),
      sourceText === undefined ? 'disk' : textHash(sourceText),
      symbol,
      requestedScope,
      String(depthLimit),
    ].join('\u0000');
    const cached = this.fallbackCache.get(cacheKey);
    if (cached && Date.now() - cached.at < FALLBACK_CACHE_TTL) {
      return cached.location;
    }

    let parser: CppParser | undefined;
    try {
      parser = this.parser.createSharedInstance();
      const current =
        sourceText === undefined
          ? await this.parseFallbackPath(filePath, parser)
          : await this.parseFallbackText(sourceText, filePath, parser);
      if (!current) {
        return undefined;
      }

      const hasMappedImport = current.result.imports.some((entry) => {
        if (/^["<]/.test(entry)) {
          return false;
        }
        const modules = this.config.modules ?? {};
        return (
          modules[entry] !== undefined ||
          (entry === 'std' && modules['std.compat'] !== undefined) ||
          (entry === 'std.compat' && modules.std !== undefined)
        );
      });
      const maxFiles = hasMappedImport ? FALLBACK_MODULE_MAX_FILES : FALLBACK_MAX_FILES;
      const queue: Array<{ path: string; depth: number; maxDepth: number }> = [];
      const visited = new Set<string>([comparablePath(filePath)]);
      let files = 0;
      let bytes = current.source.length;
      let looseHit: { path: string; hit: FallbackHit } | undefined;

      const pick = (
        symbols: ExtractionResult['symbols'],
        source: string,
        symbolPath: string,
      ): FallbackHit | undefined => {
        const scoped = requestedScope
          ? pickScopedFallbackSymbol(symbols, symbol, requestedScope)
          : undefined;
        if (scoped) {
          return scoped;
        }
        const any = pickFallbackSymbol(symbols, symbol);
        if (any) {
          if (requestedScope) {
            // 宏包裹的声明可能丢掉作用域；此时以同文件的强声明（class/struct 等）为准。
            if (any.scope === '') {
              const strong = findTextualSymbol(source, symbol);
              if (strong && !strong.weak) {
                return strong.hit;
              }
            }
            // 先记住不匹配作用域的候选，闭包里找不到更合适的再退回。
            looseHit ??= { path: symbolPath, hit: any };
            return undefined;
          }
          return any;
        }
        // 宏包裹的声明（如 libstdc++ 的 `class vector`）可能无法被提取，
        // 用声明模式补一次文本级查找；弱候选留给作用域匹配失败时退回。
        const textual = findTextualSymbol(source, symbol);
        if (!textual) {
          return undefined;
        }
        if (textual.weak && requestedScope) {
          looseHit ??= { path: symbolPath, hit: textual.hit };
          return undefined;
        }
        return textual.hit;
      };

      const enqueue = async (
        fromPath: string,
        target: string,
        quoted: boolean,
        depth: number,
        maxDepth: number,
      ): Promise<void> => {
        if (files + queue.length >= maxFiles) {
          return;
        }
        const resolved = await this.findIncludePath(fromPath, target, quoted);
        if (!resolved) {
          return;
        }
        const key = comparablePath(resolved);
        if (visited.has(key)) {
          return;
        }
        visited.add(key);
        queue.push({ path: resolved, depth, maxDepth });
      };

      const currentHit = pick(current.result.symbols, current.source, filePath);
      if (currentHit) {
        return this.completeFallback(cacheKey, filePath, currentHit, false);
      }
      for (const include of current.result.includes) {
        await enqueue(filePath, include.name, include.quoted, 1, depthLimit);
      }
      for (const imported of current.result.imports) {
        if (/^["<]/.test(imported)) {
          const quoted = imported.startsWith('"');
          await enqueue(filePath, imported.slice(1, -1), quoted, 1, depthLimit);
          continue;
        }
        const mapped = await this.mappedModuleFile(imported);
        if (!mapped) {
          continue;
        }
        const key = comparablePath(mapped);
        if (visited.has(key)) {
          continue;
        }
        visited.add(key);
        // 模块源通常还要经过一层聚合头（如 bits/stdc++.h）才到具体声明。
        queue.push({ path: mapped, depth: 1, maxDepth: depthLimit + 1 });
      }

      while (queue.length > 0) {
        if (files >= maxFiles || bytes >= FALLBACK_MAX_BYTES) {
          break;
        }
        const node = queue.shift()!;
        files++;
        const parsed = await this.parseFallbackPath(node.path, parser);
        if (!parsed) {
          continue;
        }
        bytes += parsed.source.length;
        const hit = pick(parsed.result.symbols, parsed.source, node.path);
        if (hit) {
          return this.completeFallback(cacheKey, node.path, hit);
        }
        if (node.depth >= node.maxDepth) {
          continue;
        }
        for (const include of parsed.result.includes) {
          await enqueue(node.path, include.name, include.quoted, node.depth + 1, node.maxDepth);
        }
      }

      if (looseHit) {
        return this.completeFallback(cacheKey, looseHit.path, looseHit.hit);
      }
      this.fallbackCache.set(cacheKey, { at: Date.now(), location: undefined });
      this.trimFallbackCache();
      return undefined;
    } catch {
      // 兜底失败只返回空，不影响正常定义查询。
      return undefined;
    } finally {
      parser?.dispose();
    }
  }

  /** 记录兜底命中；未索引的头文件后台补索引 / Record a hit and index the header in the background. */
  private completeFallback(
    cacheKey: string,
    filePath: string,
    hit: { line: number; character: number; endLine: number; endCharacter: number },
    indexMissing = true,
  ): FallbackLocation {
    const uri = canonicalFileUri(filePath);
    const location: FallbackLocation = {
      uri,
      line: hit.line,
      character: hit.character,
      endLine: hit.endLine,
      endCharacter: hit.endCharacter,
    };
    this.fallbackCache.set(cacheKey, { at: Date.now(), location });
    this.trimFallbackCache();
    if (indexMissing && this.store && !this.store.getFile(uri)) {
      void this.indexFile(filePath).catch(() => undefined);
    }
    return location;
  }

  /** 控制兜底缓存大小 / Cap the fallback cache size. */
  private trimFallbackCache(): void {
    while (this.fallbackCache.size > FALLBACK_CACHE_LIMIT) {
      const oldest = this.fallbackCache.keys().next().value;
      if (!oldest) {
        return;
      }
      this.fallbackCache.delete(oldest);
    }
  }

  /**
   * 用 include 候选找文件，不触发索引或工作区扫描。
   * Find an include file without indexing or workspace-wide scans.
   */
  private async findIncludePath(
    filePath: string,
    target: string,
    quoted: boolean,
  ): Promise<string | undefined> {
    const trimmed = target.trim();
    if (!trimmed) {
      return undefined;
    }
    for (const candidate of await this.includeCandidates(filePath, trimmed, quoted)) {
      if (await isFile(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }

  /** 解析磁盘文件用于兜底 / Parse a file from disk for the fallback. */
  private async parseFallbackPath(
    filePath: string,
    parser: CppParser,
  ): Promise<{ result: ExtractionResult; source: string } | undefined> {
    const maxBytes = this.config.maxFileSizeKB * 1024;
    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size > maxBytes) {
        return undefined;
      }
      const buffer = await fs.readFile(filePath);
      if (isProbablyBinary(buffer)) {
        return undefined;
      }
      const source = await this.dialect.mask(decodeSource(buffer), filePath);
      const tree = parser.parse(source);
      try {
        return {
          result: extractSymbols(tree, canonicalFileUri(filePath), this.config.defines),
          source,
        };
      } finally {
        tree.delete();
      }
    } catch {
      return undefined;
    }
  }

  /** 解析文档文本用于兜底 / Parse document text for the fallback. */
  private async parseFallbackText(
    text: string,
    filePath: string,
    parser: CppParser,
  ): Promise<{ result: ExtractionResult; source: string } | undefined> {
    if (text.length > this.config.maxFileSizeKB * 1024) {
      return undefined;
    }
    try {
      const source = await this.dialect.mask(text, filePath);
      const tree = parser.parse(source);
      try {
        return {
          result: extractSymbols(tree, canonicalFileUri(filePath), this.config.defines),
          source,
        };
      } finally {
        tree.delete();
      }
    } catch {
      return undefined;
    }
  }

  /**
   * 文件路径转可跳转位置；未索引时后台补索引。
   * Convert a file path to a location, indexing it in the background when needed.
   *
   * @param filePath 目标文件绝对路径 / Target absolute file path.
   * @param options.indexMissing 未索引时是否后台补索引 / Whether to index missing targets.
   * @returns 规范 URI 与文件起始位置 / Canonical URI and start position.
   */
  private locationForFile(filePath: string, options: { indexMissing?: boolean } = {}): SourceLocation {
    const uri = canonicalFileUri(filePath);
    if (options.indexMissing !== false && !this.store?.getFile(uri)) {
      // 不 await：Ctrl+Click 应先打开文件，符号索引可以稍后完成。
      void this.indexFile(filePath).catch(() => undefined);
    }
    return { uri, line: 0, character: 0 };
  }

  /**
   * 停止服务并释放资源。
   * Stop the service and release resources.
   *
   * 先等待队列尾部，避免在解析/写入过程中关闭数据库；落盘失败不阻塞关闭，
   * 因为此时扩展正在退出，抛出也无人能处理。
   * Waits for queued work, then closes; a failed final save does not block shutdown.
   */
  async dispose(): Promise<void> {
    this.stopped = true;
    this.cancelScheduledSave();
    this.parsePool?.dispose();
    this.parsePool = undefined;
    await this.tail.catch(() => undefined);
    await this.flush().catch(() => undefined);
    this.parser?.dispose();
    this.store?.close();
    this.parser = undefined;
    this.store = undefined;
  }

  /**
   * 创建或复用解析 Worker 池。
   * Create or reuse the parse worker pool.
   *
   * 池数量按配置与机器资源夹紧；defines/文件大小上限变化时重建。
   * The pool is clamped by CPU/memory and rebuilt when parsing inputs change.
   *
   * @returns 解析池；未配置入口路径时为 undefined / Pool, or undefined when not configured.
   */
  private ensureParsePool(): ParseWorkerPool | undefined {
    const workerPath = this.options.parseWorkerPath;
    if (!workerPath) {
      return undefined;
    }
    const resolved = resolveParseWorkersThread(this.config.parseWorkersThread);
    this.parseWorkers = resolved.count;
    this.parseWorkersConfigured = resolved.configured;
    const key = [
      workerPath,
      resolved.count,
      this.config.maxFileSizeKB,
      this.config.defines.join('\u0001'),
      this.config.dialect ?? '',
      (this.config.transparentMacros ?? []).join('\u0001'),
    ].join('|');
    if (this.parsePool && this.parsePoolKey === key) {
      return this.parsePool;
    }
    this.parsePool?.dispose();
    this.parsePool = new ParseWorkerPool(
      workerPath,
      {
        runtimeWasm: path.join(this.options.wasmDir, 'web-tree-sitter.wasm'),
        grammarWasm: path.join(this.options.wasmDir, 'tree-sitter-cpp.wasm'),
        defines: this.config.defines,
        maxFileSizeBytes: this.config.maxFileSizeKB * 1024,
        dialect: this.config.dialect,
        transparentMacros: this.config.transparentMacros,
      },
      resolved.count,
    );
    this.parsePoolKey = key;
    this.options.onLog?.(
      `parse workers: ${resolved.count} (configured ${resolved.configured}, ` +
        `cpu half=${resolved.cpuHalf}, memory cap=${resolved.memoryHalf})`,
    );
    return this.parsePool;
  }

  /**
   * 把已解析结果写入存储。
   * Persist an already parsed extraction result.
   *
   * @param uri 规范 URI / Canonical URI.
   * @param filePath 文件路径 / File path.
   * @param mtimeMs 文件 mtime / File mtime.
   * @param size 文件大小 / File size.
   * @param result 提取结果 / Extraction result.
   * @returns 写入结果 / Index result.
   */
  private writeExtraction(
    uri: string,
    filePath: string,
    mtimeMs: number,
    size: number,
    result: ExtractionResult,
  ): FileIndexResult {
    const store = this.store;
    if (!store) {
      return { indexed: false, symbols: 0 };
    }
    const meta: FileMeta = {
      uri,
      path: filePath,
      mtimeMs,
      size,
      moduleName: result.moduleName,
      imports: result.imports,
      includes: result.includes,
      symbolCount: result.symbols.length,
      parseErrors: result.parseErrors,
    };
    store.upsertFile(meta, result.symbols);
    this.saveDirty = true;
    return { indexed: true, symbols: result.symbols.length };
  }

  /**
   * 仅扫描工作区并写入清单。
   * Scan the workspace and persist the file list.
   *
   * 不解析、不写符号；扫描失败或用户停止时保留旧清单与旧索引。
   * Never parses or writes symbols; failures keep the previous manifest and index.
   *
   * @param runId 本次运行 id / Run id.
   */
  private async scanOnly(runId: number): Promise<void> {
    const store = this.store;
    if (!store || this.stopped || runId !== this.runId) {
      return;
    }
    this.rootScans.clear();
    this.moduleMaps.clear();

    const scanStarted = Date.now();
    const stats = store.stats();
    this.emit(
      {
        phase: 'scanning',
        totalFiles: 0,
        processedFiles: 0,
        indexedFiles: stats.files,
        symbols: stats.symbols,
        message: 'Scanning workspace (no index)',
      },
      true,
    );

    let scanned: ScannedFile[];
    let scanIncomplete = false;
    try {
      const roots = await this.fullIndexRoots(store);
      if (roots.length === 0) {
        this.emit(
          {
            phase: 'ready',
            totalFiles: 0,
            processedFiles: 0,
            indexedFiles: stats.files,
            symbols: stats.symbols,
            message: 'No workspace folder; open a C/C++ file to build an index.',
          },
          true,
        );
        return;
      }
      scanned = await scanFolders(roots, {
        excludePatterns: this.config.exclude,
        maxFileSizeBytes: this.config.maxFileSizeKB * 1024,
        shouldStop: () => this.stopped || runId !== this.runId,
        onIncomplete: (reason) => {
          scanIncomplete = true;
          this.options.onLog?.(`scan only incomplete: ${reason}`);
        },
        onProgress: (progress) => {
          // 停止后可能还有迟到的进度回调；不能让它把状态栏切回 Scanning。
          if (this.stopped || runId !== this.runId) {
            return;
          }
          this.emit({
            phase: 'scanning',
            totalFiles: progress.files,
            processedFiles: 0,
            indexedFiles: stats.files,
            symbols: stats.symbols,
            message: `Scanning ${progress.directories} dirs · ${progress.files} files`,
          });
        },
      });
    } catch (error) {
      this.emit(
        {
          phase: 'error',
          totalFiles: 0,
          processedFiles: 0,
          indexedFiles: stats.files,
          symbols: stats.symbols,
          message: error instanceof Error ? error.message : String(error),
        },
        true,
      );
      return;
    }

    const scanMs = Date.now() - scanStarted;
    const cancelled = runId !== this.runId;
    if (this.stopped) {
      return;
    }
    if (cancelled && scanned.length === 0) {
      this.options.onLog?.(`scan only stopped before finding files: ${scanMs} ms`);
      return;
    }
    // 停止时也保存已发现的文件，便于随后用 Index Existing Files 继续；
    // 0 个文件不写，避免用空清单覆盖上一次有效结果。
    const manifestSaved = await this.saveScanManifest(scanned, cancelled || scanIncomplete);
    if (cancelled) {
      this.options.onLog?.(
        `scan only stopped: saved ${scanned.length} files as partial manifest` +
          (manifestSaved ? '' : ' (save failed)'),
      );
      return;
    }
    if (scanIncomplete) {
      this.options.onLog?.('scan only incomplete: manifest saved as partial');
    }
    const duration = scanMs >= 1000 ? `${(scanMs / 1000).toFixed(1)} s` : `${scanMs} ms`;
    this.emit(
      {
        phase: 'ready',
        totalFiles: scanned.length,
        processedFiles: 0,
        indexedFiles: stats.files,
        symbols: stats.symbols,
        message:
          `Scan only: ${scanned.length} files in ${duration}` +
          (scanIncomplete ? '; scan incomplete' : '') +
          (manifestSaved ? '' : '; file list could not be saved'),
      },
      true,
    );
  }

  /**
   * 仅索引已有文件列表。
   * Index an existing file list without scanning directories.
   *
   * 来源优先级：上次扫描清单 → 索引库文件记录。强制重解析，不做 mtime/size 跳过；
   * 不删除清单之外的记录，避免用过期的清单误删新索引。
   * Prefers the last scan manifest, falls back to indexed records, and forces a reparse.
   *
   * @param runId 本次运行 id / Run id.
   * @returns 来源与文件数 / Source and file count.
   */
  private async indexExisting(runId: number): Promise<IndexExistingResult> {
    const store = this.store;
    if (!store || this.stopped || runId !== this.runId) {
      return { files: 0, source: 'none' };
    }

    const manifest = await readScanManifest(this.options.cacheDir);
    let scanned: ScannedFile[];
    const source: IndexExistingResult['source'] = manifest ? 'manifest' : 'indexed';
    if (manifest) {
      scanned = manifest.files;
      this.options.onLog?.(
        `index existing: ${manifest.partial ? 'partial ' : ''}scan manifest ${scanned.length} files ` +
          `(${new Date(manifest.createdAt).toISOString()})`,
      );
    } else {
      scanned = store.listFiles().map((file) => ({
        path: file.path,
        mtimeMs: file.mtimeMs,
        size: file.size,
      }));
      this.options.onLog?.(`index existing: no manifest; using ${scanned.length} indexed files`);
    }

    if (scanned.length === 0) {
      const stats = store.stats();
      this.emit(
        {
          phase: 'ready',
          totalFiles: 0,
          processedFiles: 0,
          indexedFiles: stats.files,
          symbols: stats.symbols,
          message: manifest
            ? 'Scan manifest is empty; run Scan + Index to refresh.'
            : 'No indexed files; run Scan + Index first.',
        },
        true,
      );
      return { files: 0, source, partial: manifest?.partial };
    }

    await this.fullIndex(true, runId, scanned, { origin: 'existing', removeMissing: false });
    return { files: scanned.length, source, partial: manifest?.partial };
  }

  /**
   * 保存扫描清单；失败只记日志，不影响本次扫描/索引。
   * Persist the scan manifest; failures are logged and never abort indexing.
   *
   * @param scanned 扫描结果 / Scanned files.
   * @param partial 是否为被停止的不完整扫描 / Whether the scan was stopped early.
   * @returns 是否成功写入 / Whether the manifest was written.
   */
  private async saveScanManifest(scanned: ScannedFile[], partial = false): Promise<boolean> {
    try {
      await writeScanManifest(this.options.cacheDir, scanned, partial);
      return true;
    } catch (error) {
      this.options.onLog?.(
        `scan manifest save failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /**
   * 全量扫描并索引。
   * Scan the workspace and index changed files.
   *
   * 扫描失败时保留旧索引：权限抖动或网络盘断开不应让用户失去可用索引。
   * 增量判定要求 size 与 mtime 同时未变；只看 mtime 会漏掉粗粒度文件系统上的快速修改。
   * A failed scan keeps the old index; both size and mtime must match to skip a file.
   *
   * @param force 为 true 时忽略增量判定 / Ignore incremental checks when true.
   * @param runId 本次运行 id，用于取消 / Run id used for cancellation.
   * @param preScanned 已有文件列表；省略时先扫描工作区 / Existing file list; scan when omitted.
   * @param options 清理策略与来源 / Cleanup policy and origin.
   */
  private async fullIndex(
    force: boolean,
    runId: number,
    preScanned?: ScannedFile[],
    options: FullIndexOptions = {},
  ): Promise<void> {
    const store = this.store;
    const parser = this.parser;
    if (!store || !parser || this.stopped || runId !== this.runId) {
      return;
    }
    const origin = options.origin ?? 'scan';
    const wantRemoveMissing = options.removeMissing ?? origin === 'scan';
    // 全量扫描会重新发现文件；旧的对端/模块映射可能已过期。
    this.rootScans.clear();
    this.moduleMaps.clear();

    const scanStarted = Date.now();
    // 扫描阶段只取一次统计；循环内不再执行 COUNT(*)，否则大库会被拖垮。
    const initialStats = store.stats();
    this.emit(
      preScanned
        ? {
            phase: 'indexing',
            totalFiles: preScanned.length,
            processedFiles: 0,
            indexedFiles: initialStats.files,
            symbols: initialStats.symbols,
            message: 'Indexing existing files',
          }
        : {
            phase: 'scanning',
            totalFiles: 0,
            processedFiles: 0,
            indexedFiles: initialStats.files,
            symbols: initialStats.symbols,
            message: 'Scanning workspace',
          },
      true,
    );

    let scanned: ScannedFile[];
    let scanMs = 0;
    let scanIncomplete = false;
    if (preScanned) {
      // 仅索引已有文件：不遍历目录，也不删除清单之外的旧记录。
      scanned = preScanned;
      if (scanned.length === 0) {
        this.emit(
          {
            phase: 'ready',
            totalFiles: 0,
            processedFiles: 0,
            indexedFiles: initialStats.files,
            symbols: initialStats.symbols,
            message: 'No files to index. Run Scan only or Scan + Index first.',
          },
          true,
        );
        return;
      }
    } else {
      try {
        const roots = await this.fullIndexRoots(store);
        if (roots.length === 0) {
          // 单文件模式且没有可推断的项目根：绝不能用一个空扫描去删除已有索引。
          this.emit(
            {
              phase: 'ready',
              totalFiles: 0,
              processedFiles: 0,
              indexedFiles: initialStats.files,
              symbols: initialStats.symbols,
              message: 'No workspace folder; open a C/C++ file to build an index.',
            },
            true,
          );
          return;
        }
        // 工作区默认全扫，exclude 已在扫描器内剪枝；includePaths 是额外外部根。
        scanned = await scanFolders(roots, {
          excludePatterns: this.config.exclude,
          maxFileSizeBytes: this.config.maxFileSizeKB * 1024,
          shouldStop: () => this.stopped || runId !== this.runId,
          onIncomplete: (reason) => {
            scanIncomplete = true;
            this.options.onLog?.(`scan incomplete: ${reason}`);
          },
          onProgress: (progress) => {
            // 扫描阶段用已发现文件数作为 totalFiles，状态栏从 Scanning 变成 Scanning N。
            // 停止后迟到的回调直接丢弃，避免状态栏重新显示 Scanning。
            if (this.stopped || runId !== this.runId) {
              return;
            }
            this.emit({
              phase: 'scanning',
              totalFiles: progress.files,
              processedFiles: 0,
              indexedFiles: initialStats.files,
              symbols: initialStats.symbols,
              message: `Scanning ${progress.directories} dirs · ${progress.files} files`,
            });
          },
        });
      } catch (error) {
        // 扫描失败不清空旧索引：错误状态下仍应能搜索上一次的索引结果。
        this.emit(
          {
            phase: 'error',
            totalFiles: 0,
            processedFiles: 0,
            indexedFiles: initialStats.files,
            symbols: initialStats.symbols,
            message: error instanceof Error ? error.message : String(error),
          },
          true,
        );
        return;
      }
    }

    if (!preScanned) {
      scanMs = Date.now() - scanStarted;
      if (this.stopped) {
        return;
      }
      if (runId !== this.runId) {
        // 用户停止扫描：保存已发现的文件，随后可用 Index Existing Files 继续；
        // 0 个文件不写，避免覆盖上一次有效清单。
        if (scanned.length > 0) {
          const saved = await this.saveScanManifest(scanned, true);
          this.options.onLog?.(
            `scan stopped: saved ${scanned.length} files as partial manifest` +
              (saved ? '' : ' (save failed)'),
          );
        } else {
          this.options.onLog?.(`scan stopped before finding files: ${scanMs} ms`);
        }
        return;
      }
      this.options.onLog?.(
        `scan finished: ${scanMs} ms, ${scanned.length} files` +
          (scanIncomplete ? ' (incomplete)' : ''),
      );
      // 清单写入失败只影响“仅索引已有文件”的回退，不影响本次索引。
      await this.saveScanManifest(scanned, scanIncomplete);
    }

    if (this.stopped || runId !== this.runId) {
      return;
    }

    const existing = new Map(store.listFiles().map((file) => [file.uri, file]));
    const scannedUris = new Set(scanned.map((file) => canonicalFileUri(file.path)));

    // 扫描不完整时保留未出现的旧记录：临时权限/网络错误不能触发全局清理。
    const removeMissing = wantRemoveMissing && !scanIncomplete;
    if (wantRemoveMissing && scanIncomplete) {
      this.options.onLog?.('scan incomplete: skipping removal of unseen index records');
    }

    // 删除已不存在的文件，避免跳转到已被删除的路径。
    // 已有文件列表可能来自较早的扫描，不能据此删除索引记录。
    if (removeMissing) {
      const pinned = this.pinnedModulePaths();
      for (const record of existing.values()) {
        if (!scannedUris.has(record.uri) && !pinned.has(comparablePath(record.path))) {
          store.removeFile(record.uri);
          this.saveDirty = true;
          existing.delete(record.uri);
        }
      }
    }

    // 删除完成后取一次基准计数，之后在内存中增减，避免逐文件 COUNT(*)。
    let dbFiles = store.stats().files;
    let dbSymbols = store.stats().symbols;

    let processed = 0;
    let indexed = 0;
    let lastError = '';
    let stoppedEarly = false;
    const total = scanned.length;
    // 以扫描完成时刻为落盘节流基准，避免第一个文件就触发一次全库导出。
    this.lastSaveAt = Date.now();

    interface PendingIndexFile {
      file: ScannedFile;
      uri: string;
      previous: FileRecord | undefined;
    }
    let pending: PendingIndexFile[] = [];
    let pendingBytes = 0;
    let aborted = false;

    const scanLabel = scanMs >= 1000 ? `${(scanMs / 1000).toFixed(1)} s` : `${scanMs} ms`;
    const emitIndexing = (): void => {
      this.emit({
        phase: 'indexing',
        totalFiles: total,
        processedFiles: processed,
        indexedFiles: dbFiles,
        symbols: dbSymbols,
        message: lastError || `Indexed ${indexed} file(s) · scan ${scanLabel}`,
      });
    };

    const maybeFlush = async (): Promise<void> => {
      // 按时间而不是按文件数落盘：每次 save() 都会导出整库，
      // 文件数阈值在符号量大的工程里会制造频繁的全库复制和内存峰值。
      if (this.saveDirty && Date.now() - this.lastSaveAt >= FULL_INDEX_SAVE_INTERVAL_MS) {
        // 落盘失败已通过 onSaveError 上报；索引继续在内存中构建。
        await this.flush().catch(() => undefined);
      }
    };

    const parsePool = this.ensureParsePool();
    try {
    const batchConcurrency = parsePool ? parsePool.size : READ_CONCURRENCY;

    /** 应用单文件索引结果到计数与旧记录删除 / Apply a per-file result to counters. */
    const applyIndexResult = (item: PendingIndexFile, result: FileIndexResult): void => {
      if (result.indexed) {
        indexed++;
        // 文件级替换：先扣旧符号，再累加新符号；首次出现的文件才增加文件数。
        if (item.previous) {
          dbSymbols -= item.previous.symbolCount;
        } else {
          dbFiles++;
        }
        dbSymbols += result.symbols;
      } else if (item.previous) {
        // 文件已变成二进制或被大小上限排除：保留旧记录会让跳转指向失效内容。
        store.removeFile(item.uri);
        this.saveDirty = true;
        existing.delete(item.uri);
        dbFiles--;
        dbSymbols -= item.previous.symbolCount;
      }
    };

    // 有解析池时，由池并发解析，索引 Worker 只负责顺序写库；
    // 没有池时退回批量预读 + 单线程解析（测试/单文件环境）。
    const processPending = async (): Promise<void> => {
      if (pending.length === 0) {
        return;
      }
      const batch = pending;
      pending = [];
      pendingBytes = 0;

      if (parsePool) {
        const parses = await Promise.all(
          batch.map(async (item) => {
            const startedAt = Date.now();
            try {
              return {
                item,
                startedAt,
                parsed: await parsePool.parse({
                  path: item.file.path,
                  mtimeMs: item.file.mtimeMs,
                  size: item.file.size,
                }),
              };
            } catch (error) {
              return { item, startedAt, error };
            }
          }),
        );

        for (const entry of parses) {
          if (this.stopped) {
            aborted = true;
            return;
          }
          if (runId !== this.runId) {
            stoppedEarly = true;
            aborted = true;
            return;
          }
          processed++;
          if ('error' in entry) {
            lastError = `${path.basename(entry.item.file.path)}: ${
              entry.error instanceof Error ? entry.error.message : String(entry.error)
            }`;
          } else if (!entry.parsed.ok) {
            if (entry.parsed.skipped) {
              applyIndexResult(entry.item, { indexed: false, symbols: 0 });
            } else {
              lastError = `${path.basename(entry.item.file.path)}: ${
                entry.parsed.message ?? 'parse failed'
              }`;
            }
          } else {
            try {
              const result = this.writeExtraction(
                entry.item.uri,
                entry.item.file.path,
                entry.item.file.mtimeMs,
                entry.parsed.size,
                entry.parsed.result,
              );
              applyIndexResult(entry.item, result);
            } catch (error) {
              lastError = `${path.basename(entry.item.file.path)}: ${
                error instanceof Error ? error.message : String(error)
              }`;
            }
          }
          const elapsedMs = Date.now() - entry.startedAt;
          if (elapsedMs >= SLOW_FILE_LOG_MS) {
            this.options.onLog?.(
              `slow file: ${entry.item.file.path} ${elapsedMs} ms (${entry.item.file.size} bytes)`,
            );
          }
          emitIndexing();
          await maybeFlush();
        }
        return;
      }

      // 无解析池：并发读取一批文件，解析/写库仍按顺序执行。
      const reads = await Promise.all(
        batch.map(async (item) => {
          try {
            return { item, buffer: await fs.readFile(item.file.path) };
          } catch (error) {
            return { item, error };
          }
        }),
      );

      for (const read of reads) {
        if (this.stopped) {
          aborted = true;
          return;
        }
        if (runId !== this.runId) {
          stoppedEarly = true;
          aborted = true;
          return;
        }
        processed++;
        const startedAt = Date.now();
        if (!('buffer' in read) || !read.buffer) {
          const message = read.error instanceof Error ? read.error.message : String(read.error);
          lastError = `${path.basename(read.item.file.path)}: ${message}`;
        } else {
          try {
            const result = await this.indexOne(read.item.file.path, {
              buffer: read.buffer,
              mtimeMs: read.item.file.mtimeMs,
              size: read.item.file.size,
            });
            applyIndexResult(read.item, result);
          } catch (error) {
            // 单文件失败继续处理其余文件，旧索引保持不变。
            lastError = `${path.basename(read.item.file.path)}: ${
              error instanceof Error ? error.message : String(error)
            }`;
          }
        }
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= SLOW_FILE_LOG_MS) {
          this.options.onLog?.(
            `slow file: ${read.item.file.path} ${elapsedMs} ms (${read.item.file.size} bytes)`,
          );
        }
        emitIndexing();
        await maybeFlush();
      }
    };

    for (const file of scanned) {
      if (this.stopped) {
        return;
      }
      if (runId !== this.runId) {
        stoppedEarly = true;
        break;
      }
      const uri = canonicalFileUri(file.path);
      const previous = existing.get(uri);
      const unchanged =
        !force &&
        previous !== undefined &&
        previous.size === file.size &&
        Math.abs(previous.mtimeMs - file.mtimeMs) < 1;

      if (unchanged) {
        processed++;
        emitIndexing();
        await maybeFlush();
        continue;
      }

      const wouldExceedCount = pending.length >= batchConcurrency;
      const wouldExceedBudget =
        !parsePool && pending.length > 0 && pendingBytes + file.size > READ_BUDGET_BYTES;
      if (wouldExceedCount || wouldExceedBudget) {
        await processPending();
        if (aborted) {
          break;
        }
      }

      pending.push({ file, uri, previous });
      pendingBytes += file.size;
      if (
        pending.length >= batchConcurrency ||
        (!parsePool && pendingBytes >= READ_BUDGET_BYTES)
      ) {
        await processPending();
        if (aborted) {
          break;
        }
      }
    }

    if (!aborted) {
      await processPending();
    }
    } finally {
      // 全量索引结束后释放解析 Worker，避免空闲线程长期占用内存；
      // 下次全量索引会重新创建池。
      this.parsePool?.dispose();
      this.parsePool = undefined;
      this.parsePoolKey = '';
      this.parseWorkers = 0;
    }

    // 收尾阶段单独上报，避免最后几个文件之后长时间没有状态反馈。
    const finalizeStarted = Date.now();
    this.emit(
      {
        phase: 'finalizing',
        totalFiles: total,
        processedFiles: processed,
        indexedFiles: dbFiles,
        symbols: dbSymbols,
        message: stoppedEarly
          ? 'Saving partial index…'
          : 'Finalizing FTS merge and saving index…',
      },
      true,
    );

    // 有界合并 FTS 段；用户停止时不额外做维护，直接保存已有结果。
    const ftsStarted = Date.now();
    if (!stoppedEarly) {
      store.optimize();
    }
    const ftsMs = Date.now() - ftsStarted;

    // 落盘是 sql.js 模式下唯一必须整库导出的步骤，单独计时。
    const saveStarted = Date.now();
    await this.flush().catch(() => undefined);
    const saveMs = Date.now() - saveStarted;

    const statsStarted = Date.now();
    const finalStats = store.stats();
    const statsMs = Date.now() - statsStarted;
    if (!stoppedEarly) {
      this.options.onLog?.(
        `finalize: ${Date.now() - finalizeStarted} ms (fts ${ftsMs} ms, ` +
          `save ${saveMs} ms, stats ${statsMs} ms)`,
      );
    }

    const totalMs = Date.now() - scanStarted;
    const saveNote = this.saveFailed ? '; cache directory is not writable, index kept in memory' : '';
    const scanNote = scanIncomplete ? '; scan incomplete, stale records kept' : '';
    const sourceLabel = origin === 'existing' ? 'existing file list' : `scan ${scanMs} ms`;
    const resultNote = `${finalStats.files} files, ${finalStats.symbols} symbols`;
    const summary = stoppedEarly
      ? `Full index stopped after ${processed}/${total} files (indexed ${indexed}; ${resultNote})`
      : `Ready in ${totalMs} ms (${sourceLabel}, indexed ${indexed}; ${resultNote})${lastError ? `; ${lastError}` : ''}${saveNote}${scanNote}`;
    this.options.onLog?.(
      `index ${stoppedEarly ? 'stopped' : 'finished'}: ${processed}/${total} processed, ` +
        `${indexed} indexed, ${resultNote}, ${totalMs} ms` +
        (lastError ? `; last error: ${lastError}` : '') +
        (saveNote || scanNote ? `${saveNote}${scanNote}` : ''),
    );
    this.emit(
      {
        phase: 'ready',
        totalFiles: total,
        processedFiles: processed,
        indexedFiles: finalStats.files,
        symbols: finalStats.symbols,
        message: summary,
      },
      true,
    );
  }

  /**
   * 索引一个文件。
   * Index one file.
   *
   * 读取失败、超大文件、二进制文件都返回 `indexed: false` 而不是抛错；
   * 只有解析/写入异常才向上抛，由调用方决定是否保留旧索引。
   * Expected skips return false; unexpected failures throw to the caller.
   *
   * @param filePath 源文件绝对路径 / Absolute source path.
   * @param preloaded 扫描阶段预读的源码与元数据；省略时自行 stat/read / Preloaded source, optional.
   * @returns 是否写入以及写入的符号数 / Whether rows were written and how many.
   * @throws 当文件读取、解析或 SQL 写入失败时抛出 / On read/parse/SQL failure.
   */
  private async indexOne(filePath: string, preloaded?: PreloadedSource): Promise<FileIndexResult> {
    const store = this.store;
    const parser = this.parser;
    if (!store || !parser || !isSupportedSourceFile(filePath) || this.isIgnoredPath(filePath)) {
      return { indexed: false, symbols: 0 };
    }

    const maxBytes = this.config.maxFileSizeKB * 1024;
    let buffer: Buffer;
    let mtimeMs: number;
    let size: number;
    if (preloaded) {
      // 扫描刚读过 mtime/size，不再为每个文件重复 SMB stat；
      // 以实际读到的字节数作为 size，防止扫描后文件继续增长。
      if (preloaded.size > maxBytes || preloaded.buffer.length > maxBytes) {
        return { indexed: false, symbols: 0 };
      }
      buffer = preloaded.buffer;
      mtimeMs = preloaded.mtimeMs;
      size = buffer.length;
    } else {
      const stat = await fs.stat(filePath);
      if (!stat.isFile() || stat.size > maxBytes) {
        // 监听事件可能在扫描之后到达；这里按最新大小再判一次。
        return { indexed: false, symbols: 0 };
      }
      buffer = await fs.readFile(filePath);
      mtimeMs = stat.mtimeMs;
      size = stat.size;
    }
    // 简单二进制探测：前 8 KiB 出现 NUL 视为非文本。
    // 只检查头部，避免为了判定类型而扫描整个大文件。
    if (isProbablyBinary(buffer)) {
      return { indexed: false, symbols: 0 };
    }

    // 方言遮罩只作用于交给 Tree-sitter 的副本，位置不变；未识别的源码树原样返回。
    const source = await this.dialect.mask(decodeSource(buffer), filePath);
    const uri = canonicalFileUri(filePath);
    // Device Tree 走行级扫描：C++ grammar 会把 dts 解析成大量错误节点。
    if (isDtsFile(filePath)) {
      return this.writeExtraction(uri, filePath, mtimeMs, size, extractDtsSymbols(source, uri));
    }
    const tree = parser.parse(source);
    try {
      const result = extractSymbols(tree, uri, this.config.defines);
      return this.writeExtraction(uri, filePath, mtimeMs, size, result);
    } finally {
      tree.delete();
    }
  }

  /**
   * 解析一个文件的方言遮罩查找表。
   * Resolve the dialect mask lookup for one file.
   *
   * 语法提示在调用方同步解析，所以由这里先异步完成源码树探测。
   * The caller parses synchronously, so tree detection happens here.
   *
   * @param filePath 文件绝对路径；非本地文件可省略 / Absolute file path, optional.
   * @param text 源码全文，用于预筛 / Full source text, used for pre-filtering.
   * @returns 查找表；不需要遮罩时为 undefined / Lookup, or undefined when nothing is masked.
   */
  dialectLookup(filePath: string | undefined, text: string): Promise<MaskLookup | undefined> {
    return this.dialect.resolve(filePath, text);
  }

  /**
   * 补齐当前文件的模块对端。
   * Index module peers of the just-indexed file.
   *
   * 模块工程通常把接口放在 `modules/`、实现放在 `src/`，两者共享模块名。
   * 只打开其中一份时，另一份从未进入索引，跨目录跳转就会失败。
   * 这里按“模块名 → 接口 + 同名文件”建立映射，只补缺失文件；
   * 同时把当前文件 import 的项目模块纳入，让基类/类型跳转可用。
   * 不扫描、也不索引 third_party 中的非模块文件。
   * Peers are matched by module name and same stem, so `modules/x.cppm`
   * and `src/x.cpp` pair even when they live in different directories.
   */
  private async indexModulePeers(filePath: string): Promise<void> {
    const store = this.store;
    if (!store) {
      return;
    }
    const uri = canonicalFileUri(filePath);
    const context = store.getFileContext(uri);
    if (!context.moduleName && context.imports.length === 0) {
      return;
    }
    const projectImports = context.imports.filter(isProjectModuleName);
    const needsPeers =
      (context.moduleName !== '' && !store.hasOtherFileWithModule(context.moduleName, uri)) ||
      projectImports.some((name) => !store.hasOtherFileWithModule(name, ''));
    if (!needsPeers) {
      return;
    }

    const roots = await this.relatedRoots(filePath);
    if (roots.length === 0) {
      return;
    }
    const modules = await this.moduleFileMap(roots);
    if (!modules) {
      // 没有项目根/模块接口时，退化为同目录同名文件。
      await this.indexSameStemPeer(filePath, uri);
      return;
    }

    let budget = MODULE_PEER_INDEX_LIMIT;
    const queue: Array<{ name: string; depth: number }> = [];
    if (context.moduleName) {
      queue.push({ name: context.moduleName, depth: 0 });
    }
    for (const name of projectImports) {
      queue.push({ name, depth: 0 });
    }
    const visited = new Set<string>();

    while (queue.length > 0 && budget > 0) {
      const current = queue.shift()!;
      if (!current.name || visited.has(current.name)) {
        continue;
      }
      visited.add(current.name);
      const entry = modules.get(current.name);
      if (!entry) {
        continue;
      }
      for (const candidate of [entry.interfacePath, ...entry.peers]) {
        if (budget <= 0) {
          break;
        }
        const peerUri = canonicalFileUri(candidate);
        if (peerUri === uri || store.getFile(peerUri)) {
          continue;
        }
        try {
          const result = await this.indexOne(candidate);
          if (!result.indexed) {
            continue;
          }
          budget--;
          // 只沿直接 import 深入一层：足够覆盖基类/核心类型，又不会把整库拉进来。
          if (current.depth < 1) {
            for (const imported of store.getFileContext(peerUri).imports.filter(isProjectModuleName)) {
              queue.push({ name: imported, depth: current.depth + 1 });
            }
          }
        } catch {
          // 单个对端失败不影响已完成的当前文件索引。
        }
      }
    }
  }

  /**
   * 同目录同名文件补齐。
   * Index same-stem files in the same directory.
   *
   * 无项目根标记时的兜底：不递归扫描，避免单文件模式打开一个文件就遍历整块磁盘。
   * Fallback for single-file mode without a project marker.
   */
  private async indexSameStemPeer(filePath: string, uri: string): Promise<void> {
    const directory = path.dirname(filePath);
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    const stem = comparableStem(filePath);
    let budget = 8;
    for (const entry of entries) {
      if (budget <= 0) {
        break;
      }
      if (!entry.isFile() || !isSupportedSourceFile(entry.name) || comparableStem(entry.name) !== stem) {
        continue;
      }
      const candidate = path.join(directory, entry.name);
      const candidateUri = canonicalFileUri(candidate);
      if (candidateUri === uri || this.store?.getFile(candidateUri)) {
        continue;
      }
      try {
        const result = await this.indexOne(candidate);
        if (result.indexed) {
          budget--;
        }
      } catch {
        // 跳过无法解析的同名文件。
      }
    }
  }

  /**
   * 计算对端搜索根目录。
   * Resolve roots used for module peer discovery.
   *
   * 工作区、includePaths 与从当前文件向上推断的项目根合并去重；
   * 没有工作区时，后者让 `C:/proj/src/x.cpp` 仍能找到 `C:/proj/modules/x.cppm`。
   * Workspace roots, includePaths, and an inferred project root are merged.
   */
  private async relatedRoots(filePath: string): Promise<string[]> {
    const roots = new Set(this.scanRoots().map((root) => path.resolve(root)));
    const inferred = await inferProjectRoot(filePath);
    if (inferred) {
      roots.add(inferred);
    }
    if (roots.size === 0) {
      roots.add(path.dirname(path.resolve(filePath)));
    }
    return removeNestedRoots([...roots]);
  }

  /** 扫描多个根目录并复用单根缓存 / Scan roots with per-root caching. */
  private async scanRootsCached(roots: string[]): Promise<ScannedFile[]> {
    const files: ScannedFile[] = [];
    for (const root of roots) {
      files.push(...(await this.scanRootCached(root)));
    }
    return files;
  }

  /** 扫描单个根目录并缓存元数据 / Scan one root and cache its metadata. */
  private async scanRootCached(root: string): Promise<ScannedFile[]> {
    const key = path.resolve(root);
    const now = Date.now();
    const cached = this.rootScans.get(key);
    if (cached && now - cached.at < MODULE_CACHE_TTL_MS) {
      return cached.files;
    }
    let files: ScannedFile[];
    try {
      files = await scanFolders([key], {
        excludePatterns: this.config.exclude,
        maxFileSizeBytes: this.config.maxFileSizeKB * 1024,
        maxFiles: PEER_SCAN_FILE_LIMIT,
      });
    } catch {
      return [];
    }
    if (files.length <= SCAN_CACHE_MAX_FILES) {
      this.rootScans.set(key, { at: now, files });
    }
    return files;
  }

  /**
   * 构建模块名到接口/对端文件的映射。
   * Build a module-name to interface/peer map.
   *
   * 只读取模块接口与 `.cpp/.cc/.cxx` 的头部（16 KiB），不解析全文；
   * 同名对端由文件主干推导，不同名实现由头部模块名挂接。
   * Only bounded headers are read; same-stem peers and differently named
   * implementation units are both attached to their module name.
   *
   * @param roots 搜索根目录 / Scan roots.
   * @returns 模块映射；没有接口文件时为 undefined / Map, or undefined.
   */
  private async moduleFileMap(roots: string[]): Promise<Map<string, ModulePeerEntry> | undefined> {
    const key = roots.join('|');
    const now = Date.now();
    const cached = this.moduleMaps.get(key);
    if (cached && now - cached.at < MODULE_CACHE_TTL_MS) {
      return cached.modules;
    }

    const files = await this.scanRootsCached(roots);
    const interfaces = files
      .filter((file) => MODULE_INTERFACE_PATTERN.test(file.path))
      .slice(0, MODULE_INTERFACE_SCAN_LIMIT);

    // 同名文件索引：`modules/element/button.cppm` ↔ `src/element/button.cpp`。
    const byStem = new Map<string, string[]>();
    for (const file of files) {
      const stem = comparableStem(file.path);
      const bucket = byStem.get(stem) ?? [];
      bucket.push(file.path);
      byStem.set(stem, bucket);
    }

    const modules = new Map<string, ModulePeerEntry>();
    for (const file of interfaces) {
      const moduleName = await readModuleName(file.path);
      if (!moduleName || modules.has(moduleName)) {
        continue;
      }
      const peers = (byStem.get(comparableStem(file.path)) ?? []).filter(
        (candidate) => candidate !== file.path && !MODULE_INTERFACE_PATTERN.test(candidate),
      );
      modules.set(moduleName, { interfacePath: file.path, peers: peers.slice(0, 8) });
    }

    // 实现文件不一定与接口同名（如 text_face.cppm ↔ text_face_ft.cpp）。
    // 只读取 .cpp/.cc/.cxx 的头部匹配模块名，把不同名的实现也挂到同一模块。
    // 若接口本身使用 .cpp 扩展名，也会在这里补出模块映射。
    // Different-named implementation units are attached by module name.
    const implementations = files
      .filter((file) => MODULE_IMPLEMENTATION_PATTERN.test(file.path))
      .slice(0, MODULE_IMPLEMENTATION_SCAN_LIMIT);
    for (const file of implementations) {
      const moduleName = await readModuleName(file.path);
      if (!moduleName) {
        continue;
      }
      let entry = modules.get(moduleName);
      if (!entry) {
        entry = { interfacePath: file.path, peers: [] };
        modules.set(moduleName, entry);
        continue;
      }
      if (entry.interfacePath === file.path || entry.peers.includes(file.path)) {
        continue;
      }
      if (entry.peers.length < 8) {
        entry.peers.push(file.path);
      }
    }
    if (modules.size === 0) {
      return undefined;
    }
    // 大根目录不缓存模块映射，避免 20 万文件时长期驻留内存。
    if (files.length <= SCAN_CACHE_MAX_FILES) {
      this.moduleMaps.set(key, { at: now, modules });
    }
    return modules;
  }

  /** 立即上报当前状态 / Emit the current status immediately. */
  private emitCurrent(phase: IndexStatus['phase']): void {
    const stats = this.stats();
    this.emit(
      {
        phase,
        totalFiles: stats.files,
        processedFiles: stats.files,
        indexedFiles: stats.files,
        symbols: stats.symbols,
      },
      true,
    );
  }

  /** 状态上报，按时间节流 / Emit status, throttled by time. */
  private emit(status: IndexStatus, force = false): void {
    const now = Date.now();
    // 每个文件一次 postMessage 会把主线程淹没；250ms 足够进度计数可读，
    // 也减少状态栏文本/tooltip 的刷新次数。阶段切换与完成事件 force 不受限制。
    if (!force && now - this.lastStatusAt < 250) {
      return;
    }
    this.lastStatusAt = now;
    this.options.onStatus?.(status);
  }

  /**
   * 解析扫描根目录：工作区 + L1 includePaths。
   * Resolve scan roots: workspace folders plus L1 includePaths.
   *
   * 相对 includePath 按每个工作区根目录展开；绝对路径直接使用。路径去重后
   * 再交给扫描器，避免同一目录被扫描两次。
   * Relative include paths expand per workspace root; absolute paths are used as-is.
   *
   * @returns 去重后的绝对扫描根 / De-duplicated absolute scan roots.
   */
  private scanRoots(): string[] {
    return this.resolveConfiguredRoots(this.config.includePaths);
  }

  /**
   * 解析 include 使用的全部根：扫描根 + 只解析根。
   * All include roots: scanned roots plus resolve-only roots.
   *
   * 只解析根不参与全量扫描，但仍用于 include 候选与 F12 兜底。
   * Resolve-only roots never feed the scanner.
   */
  private includeRoots(): string[] {
    return this.resolveConfiguredRoots([
      ...this.config.includePaths,
      ...(this.config.resolvePaths ?? []),
    ]);
  }

  /**
   * 计算 include 补全的候选根目录。
   * Resolve candidate roots for include completion.
   *
   * 与 F12 的 include 顺序保持一致：双引号先看当前目录，再看配置根与推断项目根，
   * 最后补充祖先目录；每个根都展开 `include/`、`include/uapi/` 与
   * `arch/<arch>/include/` 变体。结果去重并限制数量。
   * Mirrors include resolution: current directory, configured roots, inferred root, ancestors.
   *
   * @param filePath 当前文件绝对路径 / Current absolute file path.
   * @param quoted 是否双引号 include / Whether the directive used quotes.
   * @returns 去重后的绝对根目录 / De-duplicated absolute roots.
   */
  private async includeCompletionRoots(filePath: string, quoted: boolean): Promise<string[]> {
    const roots = new Set<string>();
    const arch = this.resolveArchHint(filePath);
    const addVariants = (root: string): void => {
      const resolved = path.resolve(root);
      roots.add(resolved);
      roots.add(path.join(resolved, 'include'));
      roots.add(path.join(resolved, 'include', 'uapi'));
      if (arch) {
        roots.add(path.join(resolved, 'arch', arch, 'include'));
        roots.add(path.join(resolved, 'arch', arch, 'include', 'uapi'));
      }
    };

    if (quoted) {
      // 引号 include 只优先当前目录；是否还有 include/ 由后面的根展开。
      roots.add(path.dirname(path.resolve(filePath)));
    }
    for (const root of this.includeRoots()) {
      addVariants(root);
    }
    const inferred = await inferProjectRoot(filePath);
    if (inferred) {
      addVariants(inferred);
    }
    if (!quoted) {
      // 尖括号 include 的最后兜底也是当前目录，与 F12 的候选顺序一致。
      roots.add(path.dirname(path.resolve(filePath)));
    }

    let ancestor = path.dirname(path.dirname(path.resolve(filePath)));
    for (let depth = 0; depth < 6; depth++) {
      addVariants(ancestor);
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        break;
      }
      ancestor = parent;
    }
    return [...roots].slice(0, MAX_INCLUDE_COMPLETION_ROOTS);
  }

  /**
   * 把配置中的相对根展开到每个工作区。
   * Expand configured relative roots against every workspace folder.
   *
   * @param configured 配置中的根列表 / Configured roots.
   * @returns 去重后的绝对根 / De-duplicated absolute roots.
   */
  private resolveConfiguredRoots(configured: string[]): string[] {
    const roots = new Set(this.options.folders.map((folder) => path.resolve(folder)));
    for (const configuredRoot of configured) {
      const trimmed = configuredRoot.trim();
      if (!trimmed) {
        continue;
      }
      if (path.isAbsolute(trimmed)) {
        roots.add(path.resolve(trimmed));
        continue;
      }
      for (const folder of this.options.folders) {
        roots.add(path.resolve(folder, trimmed));
      }
    }
    return [...roots];
  }

  /**
   * 计算全量索引的扫描根。
   * Resolve scan roots for a full index.
   *
   * 有工作区时使用工作区 + includePaths；没有工作区时，从已索引文件反推项目根，
   * 让单文件模式下的“开始全量索引”可用，同时避免空扫描把已有索引删光。
   * Without a workspace, roots are inferred from already indexed files.
   *
   * @param store 当前索引库 / Current store.
   * @returns 去重后的扫描根；无法推断时为空 / De-duplicated roots, empty when unknown.
   */
  private async fullIndexRoots(store: SqliteStore): Promise<string[]> {
    const roots = new Set(this.scanRoots().map((root) => path.resolve(root)));
    if (roots.size === 0) {
      for (const file of store.listFiles()) {
        const root = await inferProjectRoot(file.path);
        // 全量索引没有文件数上限；只有 VCS 标记或 modules/ + src 布局才可信，
        // 避免把用户主目录（只有 `.vscode`）当成项目根整盘扫描。
        if (root && (await isPlausibleProjectRoot(root))) {
          roots.add(root);
        }
      }
    }
    return removeNestedRoots([...roots]);
  }

  /**
   * 工作区排除规则判断（用于文件监听事件）。
   * Exclusion check for watcher-triggered files.
   *
   * 扫描器已应用排除规则，但 watcher 会报告排除目录内的变化，必须再判一次；
   * 不在任何工作区内的路径返回 false，交给后续大小/类型检查。
   * The scanner already excludes paths, but watcher events need a second check.
   */
  private isIgnoredPath(filePath: string): boolean {
    for (const folder of this.options.folders) {
      const relative = path.relative(folder, filePath);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        continue;
      }
      return isExcluded(relative.replace(/\\/g, '/'), this.excludeMatchers);
    }
    return false;
  }

  /**
   * 串行执行索引任务。
   * Run indexing tasks serially.
   *
   * `tail` 必须吞掉错误，否则一次失败会让后续任务永远挂在 rejected Promise 上；
   * 返回给调用方的 `next` 仍保留原始 rejection，便于上报错误。
   * The tail swallows errors to keep the queue alive; callers still see the rejection.
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

/** 兼容旧配置/脚本缺失字段 / Normalize configs from older callers. */
function normalizeConfig(config: IndexConfig): IndexConfig {
  const arch = typeof config.arch === 'string' ? config.arch.trim() : '';
  const modules: Record<string, string> = {};
  for (const [name, target] of Object.entries(config.modules ?? {})) {
    const key = name.trim();
    const value = typeof target === 'string' ? target.trim() : '';
    if (key && value) {
      modules[key] = value;
    }
  }
  const depth = Number.isFinite(config.resolveDepth) ? Math.floor(config.resolveDepth!) : 2;
  return {
    ...config,
    includePaths: config.includePaths ?? [],
    resolvePaths: config.resolvePaths ?? [],
    modules,
    resolveDepth: Math.max(0, Math.min(3, depth)),
    parseWorkersThread: config.parseWorkersThread ?? 1,
    dialect: normalizeDialectMode(config.dialect),
    transparentMacros: Array.isArray(config.transparentMacros) ? config.transparentMacros : [],
    // 非法架构名（含路径分隔符/空白）忽略，避免拼接出越界路径。
    arch: /^[A-Za-z0-9_-]+$/.test(arch) ? arch : undefined,
  };
}

/**
 * 从模块文件中选出跳转目标。
 * Choose the navigation target among a module's files.
 *
 * 优先非当前的模块接口（`.cppm/.ixx/.mpp`），其次任意其他文件；
 * 点击接口自身的 `export module` 时优先跳到对端实现。
 * Prefers a non-current interface, then any other file.
 */
function chooseModuleTarget(files: FileRecord[], currentUri: string): FileRecord | undefined {
  const candidates = files.filter((file) => file.uri !== currentUri);
  return candidates.find((file) => MODULE_INTERFACE_PATTERN.test(file.uri)) ?? candidates[0];
}

/**
 * 由 `std.cc` / `std.compat.cc` 推导同目录兄弟模块源。
 * Derive the sibling module source in the same directory.
 */
function siblingModulePath(filePath: string, name: string): string | undefined {
  const base = path.basename(filePath);
  const match = /^std(\.compat)?(\.[A-Za-z0-9]+)$/i.exec(base);
  if (!match) {
    return undefined;
  }
  return path.join(path.dirname(filePath), `${name}${match[2]}`);
}

/** 用路径的规范形式比较；Windows 下忽略大小写 / Comparable path form. */
function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 从未保存文档计算稳定的短哈希，用于兜底缓存 / Stable short hash for unsaved text. */
function textHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

/** 从提取结果里选同名符号：定义优先 / Pick an exact-name symbol, preferring definitions. */
function pickFallbackSymbol(
  symbols: ExtractionResult['symbols'],
  name: string,
): ExtractionResult['symbols'][number] | undefined {
  const matches = symbols.filter((symbol) => symbol.name === name);
  return matches.find((symbol) => symbol.role === 'definition') ?? matches[0];
}

/** 在指定作用域内选同名符号；用于 `std::vector` 这类限定名 / Pick within a requested scope. */
function pickScopedFallbackSymbol(
  symbols: ExtractionResult['symbols'],
  name: string,
  scope: string,
): ExtractionResult['symbols'][number] | undefined {
  const matches = symbols.filter(
    (symbol) =>
      symbol.name === name && (symbol.scope === scope || symbol.scope.endsWith(`::${scope}`)),
  );
  return matches.find((symbol) => symbol.role === 'definition') ?? matches[0];
}

/** 文本级查找结果；weak 表示别名等低置信候选 / Textual hit; weak marks aliases. */
interface TextualSymbol {
  hit: FallbackHit;
  weak: boolean;
}

/**
 * 按声明模式在源码里查找符号。
 * Find a symbol by declaration pattern in source text.
 *
 * 提取器遇到被未知宏包裹的声明（典型是 libstdc++ 的
 * `_GLIBCXX_BEGIN_NAMESPACE_CONTAINER`）会漏掉符号；这里按
 * `class/struct/union/enum`、`#define`、`using`/`typedef` 做一次文本兜底。
 * Extraction misses declarations wrapped in unknown macros; this is a textual fallback.
 */
function findTextualSymbol(source: string, name: string): TextualSymbol | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const strong = [
    new RegExp(`\\b(?:class|struct|union|enum)\\s+(?:class\\s+)?${escaped}\\b`),
    new RegExp(`#\\s*define\\s+${escaped}\\b`),
  ];
  for (const pattern of strong) {
    const hit = findCodeMatch(pattern, source, name);
    if (hit) {
      return { hit, weak: false };
    }
  }
  const weak = [
    new RegExp(`\\busing\\s+${escaped}\\s*=`),
    new RegExp(`\\btypedef\\b[^;]*\\b${escaped}\\s*;`),
  ];
  for (const pattern of weak) {
    const hit = findCodeMatch(pattern, source, name);
    if (hit) {
      return { hit, weak: true };
    }
  }
  return undefined;
}

/** 找第一个不在注释/字符串里的正则命中 / First regex match outside comments and strings. */
function findCodeMatch(pattern: RegExp, source: string, name: string): FallbackHit | undefined {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const regex = new RegExp(pattern.source, flags);
  for (let match = regex.exec(source); match; match = regex.exec(source)) {
    const offset = match.index + match[0].lastIndexOf(name);
    if (offset >= match.index && isCodeOffset(source, offset)) {
      return offsetToHit(source, offset, name.length);
    }
  }
  return undefined;
}

/** 判断偏移是否位于注释或字符串外 / Whether an offset is outside comments and strings. */
function isCodeOffset(source: string, offset: number): boolean {
  let state: 'code' | 'line' | 'block' | 'string' | 'char' = 'code';
  for (let index = 0; index < offset; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (state === 'code') {
      if (char === '/' && next === '/') {
        state = 'line';
        index++;
      } else if (char === '/' && next === '*') {
        state = 'block';
        index++;
      } else if (char === '"') {
        state = 'string';
      } else if (char === "'") {
        state = 'char';
      }
    } else if (state === 'line') {
      if (char === '\n') {
        state = 'code';
      }
    } else if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'code';
        index++;
      }
    } else if (state === 'string') {
      if (char === '\\') {
        index++;
      } else if (char === '"') {
        state = 'code';
      }
    } else if (char === '\\') {
      index++;
    } else if (char === "'") {
      state = 'code';
    }
  }
  return state === 'code';
}

/** 偏移转行列位置 / Convert a source offset to a range. */
function offsetToHit(source: string, offset: number, length: number): FallbackHit {
  let line = 0;
  let lineStart = 0;
  for (let index = 0; index < offset; index++) {
    if (source.charCodeAt(index) === 10) {
      line++;
      lineStart = index + 1;
    }
  }
  const character = offset - lineStart;
  return { line, character, endLine: line, endCharacter: character + length };
}

/**
 * 判断路径是否为文件。
 * Whether a path points to a regular file.
 */
async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

/**
 * 提取用于同名匹配的文件主干。
 * File stem used for same-stem matching.
 *
 * Windows 文件系统不区分大小写；Linux 保持原样，避免 `Button.cpp` 与
 * `button.cppm` 被误配到同一模块。
 * Case-insensitive only on Windows.
 */
function comparableStem(value: string): string {
  const base = path.basename(value);
  const extension = path.extname(base);
  const stem = extension ? base.slice(0, -extension.length) : base;
  return process.platform === 'win32' ? stem.toLowerCase() : stem;
}

/**
 * 读取模块接口文件头部的模块名。
 * Read the module name from the head of a module interface file.
 *
 * 只读 4 KiB；不解析全文，也不读取 `.cpp` 实现文件。正则允许模块分区
 * （`demo:part`）与点分模块名（`kwik.element.button`），并跳过 `module;`。
 * Reads a bounded header only; supports dotted and partitioned names.
 *
 * @param filePath 模块接口文件路径 / Module interface path.
 * @returns 模块名；无法识别时为 null / Module name, or null.
 */
async function readModuleName(filePath: string): Promise<string | null> {
  let handle: import('node:fs/promises').FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const buffer = Buffer.alloc(MODULE_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MODULE_HEAD_BYTES, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
    const match = text.match(
      /^\s*(?:export\s+)?module\s+([A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*)\s*;/m,
    );
    return match?.[1] ?? null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * 从文件向上推断项目根目录。
 * Infer a project root by walking up from the file.
 *
 * 使用 `.git/.hg/.svn/.vscode` 作为目录标记，不读取或解析任何构建文件；
 * 这是单文件模式（没有 workspace folder）下找到 `modules/` 与 `src/` 的关键。
 * Uses VCS/editor marker directories only, never build files.
 *
 * @param filePath 源文件绝对路径 / Absolute source path.
 * @returns 项目根；未找到时为 null / Project root, or null.
 */
async function inferProjectRoot(filePath: string): Promise<string | null> {
  let current = path.dirname(path.resolve(filePath));
  let vscodeCandidate: string | null = null;
  let layoutCandidate: string | null = null;
  for (let depth = 0; depth < PROJECT_ROOT_MAX_DEPTH; depth++) {
    let hasVscode = false;
    for (const marker of PROJECT_ROOT_MARKERS) {
      try {
        const stat = await fs.stat(path.join(current, marker));
        if (marker === '.vscode') {
          if (!stat.isDirectory()) {
            continue;
          }
          hasVscode = true;
          continue;
        }
        // git worktree/submodule 的 `.git` 是文件而不是目录；两者都算项目根信号。
        if (!stat.isDirectory() && !stat.isFile()) {
          continue;
        }
        return current;
      } catch {
        // 标记不存在，继续检查下一个。
      }
    }
    // `.vscode` 也可能出现在用户主目录；只接受离文件较近的候选，
    // 避免单文件模式把整个主目录当成项目根。
    if (hasVscode && depth <= 3 && vscodeCandidate === null) {
      vscodeCandidate = current;
    }
    // 没有 VCS/编辑器标记的纯源码工程：`modules/` 与 `src`(或 `include`)
    // 并列的目录通常就是项目根。只做目录存在性判断，不读取构建文件。
    if (layoutCandidate === null && depth <= 4 && (await hasModuleLayout(current))) {
      layoutCandidate = current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return vscodeCandidate ?? layoutCandidate;
}

/**
 * 是否是可信的项目根。
 * Whether a directory is a trustworthy project root.
 *
 * `.vscode` 也存在于用户主目录，不能单独作为全量索引根；
 * 这里只接受 VCS 标记或 `modules/` + `src|include/` 源码布局。
 * `.vscode` alone is not enough for an unbounded full scan.
 */
async function isPlausibleProjectRoot(directory: string): Promise<boolean> {
  for (const marker of ['.git', '.hg', '.svn']) {
    try {
      const stat = await fs.stat(path.join(directory, marker));
      if (stat.isDirectory() || stat.isFile()) {
        return true;
      }
    } catch {
      // 继续检查布局。
    }
  }
  return hasModuleLayout(directory);
}

/** 目录是否同时包含模块目录与源码目录 / Whether the directory has module and source roots. */
async function hasModuleLayout(directory: string): Promise<boolean> {
  const [modules, src, include] = await Promise.all([
    isDirectory(path.join(directory, 'modules')),
    isDirectory(path.join(directory, 'src')),
    isDirectory(path.join(directory, 'include')),
  ]);
  return modules && (src || include);
}

/** 路径是否存在且为目录 / Whether a path is an existing directory. */
async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 去掉被其他根目录包含的重复根。
 * Remove roots nested inside another root.
 *
 * 工作区是 `proj/sub`、推断根是 `proj` 时，两次扫描会重复读取同一批文件。
 * 只保留最外层根，减少 I/O 与缓存内存。
 */
function removeNestedRoots(roots: string[]): string[] {
  const unique = [...new Set(roots.map((root) => path.resolve(root)))];
  const sorted = unique.sort((left, right) => left.length - right.length);
  return sorted.filter(
    (root, index) =>
      !sorted.some((other, otherIndex) => otherIndex !== index && isPathInside(root, other)),
  );
}

/** child 是否位于 parent 目录内 / Whether child is inside parent. */
function isPathInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

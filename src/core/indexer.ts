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

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CppParser } from './parser';
import { extractSymbols } from './extractor';
import { compileGlob, isExcluded, isSupportedSourceFile, scanFolders, ScannedFile } from './scanner';
import { SqliteStore } from './store';
import { GRAMMAR_VERSION, SCHEMA_VERSION } from './constants';
import type {
  FileMeta,
  FileRecord,
  IndexConfig,
  IndexStats,
  IndexStatus,
  IndexerInitOptions,
  ModuleInfo,
  SearchOptions,
  SymbolRecord,
} from './types';

/**
 * 索引服务选项。
 * Indexer service options.
 *
 * `onStatus` 由 Worker 注入并转发给主线程；测试可省略。
 * `onStatus` is injected by the worker and forwarded to the host.
 */
export interface IndexerOptions extends IndexerInitOptions {
  onStatus?: (status: IndexStatus) => void;
}

/** 单文件索引结果 / Result of indexing one file. */
interface FileIndexResult {
  /** 是否实际写入（跳过/失败时为 false）/ Whether rows were written. */
  indexed: boolean;
  /** 写入的符号数 / Number of symbols written. */
  symbols: number;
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
  /** 串行队列尾部；每个任务都挂在这里，保证不会并发 / Tail of the serial task queue. */
  private tail: Promise<void> = Promise.resolve();
  /** 上次状态上报时间，用于节流 / Last status emission, used for throttling. */
  private lastStatusAt = 0;

  /**
   * 创建索引服务。
   * Create the index service.
   *
   * @param options 工作区、缓存目录、WASM 目录、配置与状态回调 / Workspace, paths, config, status hook.
   */
  constructor(private readonly options: IndexerOptions) {
    this.config = options.config;
    // 预先编译排除规则：文件监听会高频触发，每次重新编译正则代价过高。
    this.excludeMatchers = options.config.exclude.map(compileGlob);
  }

  /**
   * 初始化解析器与数据库，并在后台启动首次索引。
   * Initialize the parser and database, then start the first index in the background.
   *
   * 首次索引在后台执行而不是 await：扩展激活和状态栏必须立刻可用，
   * 索引期间搜索会看到逐步增长的部分结果，这是可接受的降级。
   * The first index runs in the background so activation is never blocked.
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
      this.emit(
        {
          phase: 'disabled',
          totalFiles: 0,
          processedFiles: 0,
          indexedFiles: 0,
          symbols: 0,
          message: 'No workspace folder; syntax features only.',
        },
        true,
      );
      return;
    }

    void this.enqueue(() => this.fullIndex(false)).catch((error) => {
      this.emit(
        {
          phase: 'error',
          totalFiles: 0,
          processedFiles: 0,
          indexedFiles: 0,
          symbols: 0,
          message: error instanceof Error ? error.message : String(error),
        },
        true,
      );
    });
  }

  /** 等待当前队列中的索引任务完成；测试与关闭流程使用 / Wait for queued work; used by tests and shutdown. */
  waitForIdle(): Promise<void> {
    return this.tail;
  }

  /**
   * 强制或增量重扫工作区。
   * Rescan the workspace, optionally forcing all files.
   *
   * @param force 为 true 时忽略 mtime/size，重解析全部文件 / Re-parse everything when true.
   * @returns 扫描与索引完成后 resolve / Resolves after the pass completes.
   */
  reindex(force = true): Promise<void> {
    return this.enqueue(() => this.fullIndex(force));
  }

  /**
   * 索引单个脏文件。
   * Index a single dirty file.
   *
   * 文件监听事件会立即落盘：用户刚保存的文件必须能被搜索到，
   * 即使随后扩展宿主崩溃，也不应丢失这次更新。
   * Saves immediately so a just-saved file survives a host crash.
   *
   * @param filePath 源文件绝对路径 / Absolute source path.
   */
  indexFile(filePath: string): Promise<void> {
    return this.enqueue(async () => {
      await this.indexOne(filePath);
      await this.store?.save();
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
      this.store?.removeFile(toUri(filePath));
      await this.store?.save();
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
    this.config = config;
    this.excludeMatchers = config.exclude.map(compileGlob);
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
   * 索引统计。
   * Index statistics.
   *
   * @returns 文件数与符号数 / File and symbol counts.
   */
  stats(): IndexStats {
    return this.store?.stats() ?? { files: 0, symbols: 0 };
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

  /** 落盘 / Flush the database to disk. */
  async flush(): Promise<void> {
    await this.store?.save();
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
   * 停止服务并释放资源。
   * Stop the service and release resources.
   *
   * 先等待队列尾部，避免在解析/写入过程中关闭数据库；落盘失败不阻塞关闭，
   * 因为此时扩展正在退出，抛出也无人能处理。
   * Waits for queued work, then closes; a failed final save does not block shutdown.
   */
  async dispose(): Promise<void> {
    this.stopped = true;
    await this.tail.catch(() => undefined);
    await this.store?.save().catch(() => undefined);
    this.parser?.dispose();
    this.store?.close();
    this.parser = undefined;
    this.store = undefined;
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
   */
  private async fullIndex(force: boolean): Promise<void> {
    const store = this.store;
    const parser = this.parser;
    if (!store || !parser || this.stopped) {
      return;
    }

    const scanStarted = Date.now();
    // 扫描阶段只取一次统计；循环内不再执行 COUNT(*)，否则大库会被拖垮。
    const initialStats = store.stats();
    this.emit(
      {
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
    try {
      scanned = await scanFolders(this.scanRoots(), {
        excludePatterns: this.config.exclude,
        maxFileSizeBytes: this.config.maxFileSizeKB * 1024,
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

    const existing = new Map(store.listFiles().map((file) => [file.uri, file]));
    const scannedUris = new Set(scanned.map((file) => toUri(file.path)));

    // 删除已不存在的文件，避免跳转到已被删除的路径。
    for (const record of existing.values()) {
      if (!scannedUris.has(record.uri)) {
        store.removeFile(record.uri);
        existing.delete(record.uri);
      }
    }

    // 删除完成后取一次基准计数，之后在内存中增减，避免逐文件 COUNT(*)。
    let dbFiles = store.stats().files;
    let dbSymbols = store.stats().symbols;

    let processed = 0;
    let indexed = 0;
    let lastError = '';
    const total = scanned.length;
    const scanMs = Date.now() - scanStarted;

    for (const file of scanned) {
      if (this.stopped) {
        return;
      }
      processed++;
      const uri = toUri(file.path);
      const previous = existing.get(uri);
      const unchanged =
        !force &&
        previous !== undefined &&
        previous.size === file.size &&
        Math.abs(previous.mtimeMs - file.mtimeMs) < 1;

      if (!unchanged) {
        try {
          const result = await this.indexOne(file.path);
          if (result.indexed) {
            indexed++;
            // 文件级替换：先扣旧符号，再累加新符号；首次出现的文件才增加文件数。
            if (previous) {
              dbSymbols -= previous.symbolCount;
            } else {
              dbFiles++;
            }
            dbSymbols += result.symbols;
          } else if (previous) {
            // 文件已变成二进制或被大小上限排除：保留旧记录会让跳转指向失效内容。
            store.removeFile(uri);
            existing.delete(uri);
            dbFiles--;
            dbSymbols -= previous.symbolCount;
          }
        } catch (error) {
          // 单文件失败继续处理其余文件，旧索引保持不变。
          lastError = `${path.basename(file.path)}: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      this.emit({
        phase: 'indexing',
        totalFiles: total,
        processedFiles: processed,
        indexedFiles: dbFiles,
        symbols: dbSymbols,
        message: lastError || `Indexed ${indexed} file(s)`,
      });

      // 定期落盘把内存导出成本分摊开；每 50 个已解析文件一次，
      // 而不是每个文件一次，避免大库索引被 sql.js 的全量 export 拖慢。
      if (indexed > 0 && indexed % 50 === 0) {
        await store.save();
      }
    }

    await store.save();
    const finalStats = store.stats();
    this.emit(
      {
        phase: 'ready',
        totalFiles: total,
        processedFiles: processed,
        indexedFiles: finalStats.files,
        symbols: finalStats.symbols,
        message: `Ready in ${Date.now() - scanStarted} ms (scan ${scanMs} ms, indexed ${indexed})${lastError ? `; ${lastError}` : ''}`,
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
   * @returns 是否写入以及写入的符号数 / Whether rows were written and how many.
   * @throws 当文件读取、解析或 SQL 写入失败时抛出 / On read/parse/SQL failure.
   */
  private async indexOne(filePath: string): Promise<FileIndexResult> {
    const store = this.store;
    const parser = this.parser;
    if (!store || !parser || !isSupportedSourceFile(filePath) || this.isIgnoredPath(filePath)) {
      return { indexed: false, symbols: 0 };
    }

    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > this.config.maxFileSizeKB * 1024) {
      // 监听事件可能在扫描之后到达；这里按最新大小再判一次。
      return { indexed: false, symbols: 0 };
    }

    const buffer = await fs.readFile(filePath);
    // 简单二进制探测：前 8 KiB 出现 NUL 视为非文本。
    // 只检查头部，避免为了判定类型而扫描整个大文件。
    const probe = buffer.subarray(0, Math.min(buffer.length, 8192));
    if (probe.includes(0)) {
      return { indexed: false, symbols: 0 };
    }

    const source = decodeSource(buffer);
    const uri = toUri(filePath);
    const tree = parser.parse(source);
    try {
      const result = extractSymbols(tree, uri, this.config.defines);
      const meta: FileMeta = {
        uri,
        path: filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        moduleName: result.moduleName,
        imports: result.imports,
        symbolCount: result.symbols.length,
        parseErrors: result.parseErrors,
      };
      store.upsertFile(meta, result.symbols);
      return { indexed: true, symbols: result.symbols.length };
    } finally {
      tree.delete();
    }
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
    // 每个文件一次 postMessage 会把主线程淹没；100ms 足够状态栏流畅，
    // 阶段切换与完成事件使用 force 保证不被节流吞掉。
    if (!force && now - this.lastStatusAt < 100) {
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
    const roots = new Set(this.options.folders.map((folder) => path.resolve(folder)));
    for (const includePath of this.config.includePaths) {
      const trimmed = includePath.trim();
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
  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.tail.then(task);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/** 文件路径转 URI / Convert a file path to a file URI. */
function toUri(filePath: string): string {
  return pathToFileURL(filePath).href;
}

/**
 * 解码源码并移除 BOM。
 * Decode source text and strip a BOM.
 *
 * 编辑器不把 BOM 计入列号；保留它会让索引位置比实际光标偏移一列。
 * The editor does not count a BOM as a column, so it must be stripped.
 */
function decodeSource(buffer: Buffer): string {
  const text = buffer.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

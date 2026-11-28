/**
 * @file SQLite 存储层：持久化文件与符号，提供 FTS5 粗筛和候选排序。
 * SQLite store that persists files and symbols and provides FTS5 coarse search and ranking.
 *
 * 职责 / Responsibilities:
 * - 创建/迁移索引 schema，维护 FTS5 外部内容表与触发器。
 * - 提供文件级增量写入、删除、搜索、定义查询与落盘。
 * 边界 / Boundaries:
 * - 不做语法解析，不依赖 vscode，不把全量符号加载到内存。
 * - 搜索必须在 SQL 层限制候选数量。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import initSqlJs, { Database } from 'fts5-sql-bundle';
import { MODULE_INTERFACE_EXTENSIONS } from './modules';
import {
  createNodeSqliteBackend,
  probeNodeSqliteOwnership,
  SqlBackend,
  SqlJsBackend,
  STORE_KIND,
} from './sqlBackend';
import type {
  DuplicateModuleInterface,
  ExtractedSymbol,
  FileMeta,
  FileRecord,
  IndexStats,
  ModuleInfo,
  ModuleStructure,
  ModuleSummary,
  SearchOptions,
  SearchPage,
  SymbolKindCount,
  SymbolPage,
  SymbolRecord,
  SymbolKind,
  UnresolvedImportSummary,
} from './types';

/**
 * 存储打开参数。
 * Options for opening the store.
 *
 * `dbPath` 为空时退化为纯内存库，供单元测试使用；扩展运行时始终传路径。
 * An omitted `dbPath` yields an in-memory database for tests.
 */
export interface StoreOpenOptions {
  /** 数据库文件路径；省略则不落盘 / Database file path; omit for in-memory. */
  dbPath?: string;
  /** sql.js WASM 路径 / Path to the SQLite WASM binary. */
  wasmPath: string;
  /** 当前 schema 版本 / Current schema version. */
  schemaVersion: number;
  /** 当前 grammar 版本 / Current grammar version. */
  grammarVersion: string;
}

/** 数据库行 / Untyped row returned by the backend. */
type Row = Record<string, unknown>;

/**
 * 未解析 import 的 SQL 条件。
 * SQL predicate for imports whose module is absent.
 *
 * 与 `unresolved-import` 规则口径一致：跳过空名、标准库和模块分区；
 * `substr`/`instr` 避免 LIKE 把 `_` 当通配符。
 * Matches the rule: skip empty names, std, and partitions.
 */
const UNRESOLVED_IMPORT_PREDICATE = `i.module_name <> ''
  AND i.module_name <> 'std'
  AND substr(i.module_name, 1, 4) <> 'std.'
  AND instr(i.module_name, ':') = 0
  AND NOT EXISTS (SELECT 1 FROM files f WHERE f.module_name = i.module_name)`;

/**
 * 模块接口文件的 SQL 条件。
 * SQL predicate for module-interface files.
 *
 * @param alias files 表别名 / Alias of the files table.
 * @returns 带占位符的 OR 条件 / OR predicate with placeholders.
 */
function moduleInterfacePredicate(alias: string): string {
  return MODULE_INTERFACE_EXTENSIONS.map(
    () => `LOWER(${alias}.path) LIKE ?`,
  ).join(' OR ');
}

/**
 * 模块接口 SQL 条件的参数。
 * Parameters for the module-interface predicate.
 *
 * @returns LIKE 模式数组 / LIKE patterns.
 */
function moduleInterfaceParams(): string[] {
  return MODULE_INTERFACE_EXTENSIONS.map((extension) => `%${extension}`);
}

/** 缓存目录归属标记文件名 / Cache-directory ownership marker file name. */
const CACHE_MARKER_NAME = '.codeatlas-cache';

/** 归属标记内容，供用户人工识别 / Marker content for manual identification. */
const CACHE_MARKER_CONTENT = 'codeatlas-index-cache-v1\n';

/**
 * 缓存目录中由 CodeAtlas 写入的文件名。
 * File names written by CodeAtlas in the cache directory.
 *
 * 无归属标记时，这些名字已存在就拒绝使用，避免覆盖无关文件；其他名字
 * （例如 `.gitkeep`）不会与本插件冲突。
 * Without a marker, any of these names blocks use so unrelated files are
 * never overwritten; other names such as `.gitkeep` are harmless.
 */
const CACHE_FILE_NAMES = new Set([
  CACHE_MARKER_NAME,
  'index.db',
  'index.db-wal',
  'index.db-shm',
  'index.db-journal',
  'index.db.tmp',
  'scan-manifest.json',
  'scan-manifest.json.tmp',
]);

/**
 * 缓存目录归属标记路径。
 * Path of the cache-directory ownership marker.
 *
 * @param dbPath 索引库路径 / Index database path.
 * @returns 同目录下的标记路径 / Marker path in the same directory.
 */
function cacheMarkerPath(dbPath: string): string {
  return path.join(path.dirname(dbPath), CACHE_MARKER_NAME);
}

/**
 * 缓存目录是否带有 CodeAtlas 归属标记。
 * Whether the cache directory carries the CodeAtlas ownership marker.
 *
 * @param dbPath 索引库路径 / Index database path.
 * @returns 标记存在且为文件时为 true / True when the marker is an existing file.
 */
async function hasCacheMarker(dbPath: string): Promise<boolean> {
  try {
    return (await fs.stat(cacheMarkerPath(dbPath))).isFile();
  } catch {
    return false;
  }
}

/**
 * 尽力写入缓存目录归属标记；已有标记时不覆盖。
 * Best-effort marker creation; an existing marker is never overwritten.
 *
 * 目录不可写时不在这里报错：后续数据库落盘会给出真实错误，而数据库自身的
 * meta 仍可在下次启动时证明归属。
 * Write failures are left to the later database operation; database metadata
 * can still prove ownership on the next start.
 *
 * @param dbPath 索引库路径 / Index database path.
 */
async function ensureCacheMarker(dbPath: string | undefined): Promise<void> {
  if (!dbPath) {
    return;
  }
  try {
    await fs.writeFile(cacheMarkerPath(dbPath), CACHE_MARKER_CONTENT, {
      encoding: 'utf8',
      flag: 'wx',
    });
  } catch {
    // EEXIST 表示已有标记；其他错误由后续数据库操作暴露。
  }
}

/**
 * 生成缓存冲突错误。
 * Build a cache-conflict error that is safe to show to the user.
 *
 * @param dbPath 冲突的索引库路径 / Conflicting database path.
 * @param detail 冲突原因 / Conflict reason.
 * @returns 带处理建议的错误 / Error with recovery guidance.
 */
function cacheConflict(dbPath: string, detail: string): Error {
  return new Error(
    `Refusing to use cache database "${dbPath}": ${detail}. ` +
      'Move the existing file away or configure a dedicated, empty codeatlas cacheDir.',
  );
}

/**
 * 检查缓存目录是否可安全使用。
 * Check whether the cache directory can be used safely.
 *
 * 无归属标记且 `index.db` 不存在时，目录中不能已有 CodeAtlas 会写入的
 * 同名文件（如 `scan-manifest.json`），否则可能覆盖无关文件。已有
 * `index.db` 时先放行，由 SqliteStore 校验数据库 meta 后决定补标记还是拒绝。
 * Without a marker and without index.db, no CodeAtlas target filenames may
 * exist so unrelated files are never overwritten. When an existing index.db
 * is present, ownership is verified by SqliteStore.
 *
 * @param dbPath 索引库路径 / Index database path.
 * @returns 数据库文件是否已存在 / Whether the database file already exists.
 * @throws 目录非空且无归属标记时 / When the directory is non-empty and unmarked.
 */
async function inspectCacheDirectory(dbPath: string): Promise<boolean> {
  let existed = false;
  let symbolicLink = false;
  try {
    const stat = await fs.lstat(dbPath);
    symbolicLink = stat.isSymbolicLink();
    existed = stat.isFile();
  } catch {
    existed = false;
  }
  if (symbolicLink) {
    throw cacheConflict(dbPath, 'the cache database must not be a symbolic link');
  }
  if (await hasCacheMarker(dbPath)) {
    return existed;
  }
  if (existed) {
    return true;
  }

  let entries: string[];
  try {
    entries = await fs.readdir(path.dirname(dbPath));
  } catch {
    // 目录不可读或 cacheDir 本身是文件；后续打开会给出真实错误。
    return false;
  }
  const conflicts = entries.filter((entry) => CACHE_FILE_NAMES.has(entry.toLowerCase()));
  if (conflicts.length > 0) {
    throw cacheConflict(
      dbPath,
      `the cache directory already contains ${conflicts.join(', ')} and has no CodeAtlas marker`,
    );
  }
  await ensureCacheMarker(dbPath);
  return false;
}

/**
 * 删除数据库主文件与 journal/WAL/SHM 附属文件。
 * Remove the main database file and its journal/WAL/SHM sidecars.
 */
async function removeDatabaseFiles(dbPath: string): Promise<void> {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    await fs.rm(`${dbPath}${suffix}`, { force: true }).catch(() => undefined);
  }
}

/** SQLite 索引存储 / SQLite-backed index store. */
export class SqliteStore {
  private readonly db: SqlBackend;

  private constructor(
    db: SqlBackend,
    private readonly dbPath: string | undefined,
    private readonly schemaVersion: number,
    private readonly grammarVersion: string,
  ) {
    this.db = db;
  }

  /**
   * 当前 SQL 后端名称（node:sqlite / sql.js）。
   * Active SQL backend name.
   *
   * @returns 后端标识 / Backend identifier.
   */
  get backendName(): string {
    return this.db.kind;
  }

  /**
   * 打开或创建索引数据库。schema/grammar 版本不匹配时重建空库。
   * Open or create the index database, rebuilding an empty one on version mismatch.
   *
   * 优先使用 Node 内置 node:sqlite（磁盘库）；不可用时回退 sql.js。
   * 版本不符时只重建确认属于 CodeAtlas 的旧库；无归属标记且 meta 不匹配的
   * `index.db` 会被保留并报错，避免误删同名数据库。
   * Prefers Node's built-in node:sqlite; falls back to sql.js on older runtimes.
   * Only owned databases are rebuilt; an unmarked, non-CodeAtlas index.db is kept.
   *
   * @param options WASM 路径、版本与可选的落盘路径 / WASM path, versions, optional file path.
   * @returns 已完成 schema 初始化的存储实例 / Store with an initialized schema.
   * @throws 当可用后端无法初始化，或缓存目录/数据库归属冲突时 / On backend or ownership conflicts.
   */
  static async open(options: StoreOpenOptions): Promise<SqliteStore> {
    let existed = false;
    let skipNodeBackend = false;
    if (options.dbPath) {
      // node:sqlite 直接打开文件，目录必须已存在；sql.js 回退也会在 save 时创建。
      await fs.mkdir(path.dirname(options.dbPath), { recursive: true }).catch(() => undefined);
      existed = await inspectCacheDirectory(options.dbPath);

      // 无标记的旧库先用只读连接确认归属，避免 node:sqlite 打开无关库时
      // 切换 WAL 或 checkpoint。探测不可用时跳过 node 后端，由 sql.js 只读判断。
      if (existed && !(await hasCacheMarker(options.dbPath))) {
        const owned = probeNodeSqliteOwnership(options.dbPath);
        if (owned === false) {
          throw cacheConflict(
            options.dbPath,
            'it is not a CodeAtlas index and the cache directory has no marker',
          );
        }
        if (owned === true) {
          await ensureCacheMarker(options.dbPath);
        } else {
          skipNodeBackend = true;
        }
      }
    }

    const nodeBackend = skipNodeBackend ? undefined : createNodeSqliteBackend(options.dbPath);
    if (nodeBackend) {
      const store = new SqliteStore(nodeBackend, options.dbPath, options.schemaVersion, options.grammarVersion);
      if (!options.dbPath || !existed) {
        // 新库或纯内存测试库：初始化仅做 CREATE IF NOT EXISTS。
        const initialized = store.initialize();
        await ensureCacheMarker(options.dbPath);
        return initialized;
      }
      // 已有库必须先确认归属，连兼容库也不例外；否则可能写坏同名数据库。
      if (!(await hasCacheMarker(options.dbPath)) && !store.hasOwnMetadata()) {
        nodeBackend.close();
        throw cacheConflict(
          options.dbPath,
          'it is not a CodeAtlas index and the cache directory has no marker',
        );
      }
      await ensureCacheMarker(options.dbPath);
      if (store.isCompatible()) {
        const initialized = store.initialize();
        return initialized;
      }
      // 版本不匹配：确认归属后清理主库与 journal/WAL/SHM，再建空库。
      nodeBackend.close();
      await removeDatabaseFiles(options.dbPath);
      existed = false;
      const freshBackend = createNodeSqliteBackend(options.dbPath);
      if (freshBackend) {
        const freshStore = new SqliteStore(
          freshBackend,
          options.dbPath,
          options.schemaVersion,
          options.grammarVersion,
        );
        const initialized = freshStore.initialize();
        await ensureCacheMarker(options.dbPath);
        return initialized;
      }
      // FTS5 探测失败等极端情况：继续回退 sql.js。
    }

    const SQL = await initSqlJs({ locateFile: () => options.wasmPath });
    let db: Database | undefined;
    let loaded = false;

    if (options.dbPath) {
      try {
        const bytes = await fs.readFile(options.dbPath);
        // Buffer 本身就是 Uint8Array；再用 new Uint8Array(bytes) 会整库复制一份。
        // 这里只建立视图，避免打开大库时内存出现 2 倍峰值。
        // Reuse the Buffer's storage instead of copying the whole database.
        db = new SQL.Database(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        loaded = true;
      } catch {
        db = undefined;
      }
    }
    db ??= new SQL.Database();

    const store = new SqliteStore(
      new SqlJsBackend(db),
      options.dbPath,
      options.schemaVersion,
      options.grammarVersion,
    );
    if (existed && options.dbPath) {
      // 已有库必须先确认归属；未加载成功（损坏/非 SQLite）也不例外。
      if (!(await hasCacheMarker(options.dbPath)) && !store.hasOwnMetadata()) {
        db.close();
        throw cacheConflict(
          options.dbPath,
          'it is not a CodeAtlas index and the cache directory has no marker',
        );
      }
      await ensureCacheMarker(options.dbPath);
      if (loaded && store.isCompatible()) {
        const initialized = store.initialize();
        return initialized;
      }
      // 版本不符或文件损坏：只清理确认归属的库。
      db.close();
      await removeDatabaseFiles(options.dbPath);
      const fresh = new SQL.Database();
      const freshStore = new SqliteStore(
        new SqlJsBackend(fresh),
        options.dbPath,
        options.schemaVersion,
        options.grammarVersion,
      );
      const initialized = freshStore.initialize();
      await ensureCacheMarker(options.dbPath);
      return initialized;
    }
    const initialized = store.initialize();
    await ensureCacheMarker(options.dbPath);
    return initialized;
  }

  /** 是否需要重建 / Whether this database matches the current schema and grammar. */
  private isCompatible(): boolean {
    try {
      const meta = this.queryAll("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'");
      if (meta.length === 0) {
        return false;
      }
      return (
        this.readMeta('schema_version') === String(this.schemaVersion) &&
        this.readMeta('grammar_version') === this.grammarVersion
      );
    } catch {
      return false;
    }
  }

  /**
   * 数据库是否由 CodeAtlas 创建。
   * Whether this database carries CodeAtlas ownership metadata.
   *
   * 旧版库没有 store_kind，但一定有 schema_version/grammar_version/created_at；
   * 三者齐全才视为旧版 CodeAtlas 库，避免误删同名的其他数据库。
   * Legacy stores lack store_kind but always have the three legacy keys.
   *
   * @returns 归属明确时为 true / True when ownership is clear.
   */
  private hasOwnMetadata(): boolean {
    try {
      const meta = this.queryAll("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'");
      if (meta.length === 0) {
        return false;
      }
      if (this.readMeta('store_kind') === STORE_KIND) {
        return true;
      }
      return (
        this.readMeta('schema_version') !== null &&
        this.readMeta('grammar_version') !== null &&
        this.readMeta('created_at') !== null
      );
    } catch {
      return false;
    }
  }

  /** 创建 schema 与 meta / Create the schema and metadata. */
  private initialize(): SqliteStore {
    // FTS5 使用 external content（content='symbols'）而不是复制文本：
    // symbols 是唯一事实来源，倒排索引只额外保存词项，存储更省。
    // 两个触发器负责同步；删除必须走 FTS5 的 'delete' 命令，
    // 否则 external content 的 rowid 会与倒排索引脱节并导致查询错乱。
    this.db.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uri TEXT NOT NULL UNIQUE,
        path TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        module_name TEXT NOT NULL DEFAULT '',
        symbol_count INTEGER NOT NULL DEFAULT 0,
        parse_errors INTEGER NOT NULL DEFAULT 0,
        indexed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS symbols (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        qualified_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        role TEXT NOT NULL,
        line INTEGER NOT NULL,
        character INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        end_character INTEGER NOT NULL,
        range_end_line INTEGER NOT NULL DEFAULT 0,
        range_end_character INTEGER NOT NULL DEFAULT 0,
        scope TEXT NOT NULL DEFAULT '',
        file_local INTEGER NOT NULL DEFAULT 0,
        conditional INTEGER NOT NULL DEFAULT 0,
        conditional_expr TEXT NOT NULL DEFAULT '',
        is_export INTEGER NOT NULL DEFAULT 0,
        signature TEXT NOT NULL DEFAULT '',
        condition_score INTEGER NOT NULL DEFAULT 0,
        search_text TEXT NOT NULL
      );

      -- 文件级查询与“光标所在容器”查询都按 file_id 过滤；带上 line 可直接有序取最近符号。
      CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id, line);
      -- 定义查询必须是大小写敏感的精确同名；BINARY 索引才能命中。
      CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
      -- 不再创建 idx_symbols_qualified：没有查询按 qualified_name 过滤或排序。
      -- 老库可能仍保留该索引，属预期；不要删除或迁移。
      CREATE INDEX IF NOT EXISTS idx_files_module ON files(module_name);

      CREATE TABLE IF NOT EXISTS file_imports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        module_name TEXT NOT NULL,
        UNIQUE(file_id, module_name)
      );

      CREATE INDEX IF NOT EXISTS idx_file_imports_module ON file_imports(module_name);

      -- include 边只保存目标名与位置；解析在查询期完成，避免索引时做大量 stat。
      CREATE TABLE IF NOT EXISTS file_includes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        quoted INTEGER NOT NULL DEFAULT 0,
        line INTEGER NOT NULL,
        character INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_file_includes_file ON file_includes(file_id);
      CREATE INDEX IF NOT EXISTS idx_file_includes_name ON file_includes(name);

      CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
        name,
        qualified_name,
        search_text,
        content='symbols',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TRIGGER IF NOT EXISTS symbols_ai AFTER INSERT ON symbols BEGIN
        INSERT INTO symbols_fts(rowid, name, qualified_name, search_text)
        VALUES (new.id, new.name, new.qualified_name, new.search_text);
      END;

      CREATE TRIGGER IF NOT EXISTS symbols_ad AFTER DELETE ON symbols BEGIN
        INSERT INTO symbols_fts(symbols_fts, rowid, name, qualified_name, search_text)
        VALUES ('delete', old.id, old.name, old.qualified_name, old.search_text);
      END;
    `);

    this.writeMeta('store_kind', STORE_KIND);
    this.writeMeta('schema_version', String(this.schemaVersion));
    this.writeMeta('grammar_version', this.grammarVersion);
    this.writeMeta('created_at', String(Date.now()));
    return this;
  }

  /**
   * 写入或替换一个文件的全部符号。
   * Replace all symbols for one file.
   *
   * 采用“先删后插”的文件级替换，而不是逐符号 diff：实现简单，
   * 且删除/插入触发器会自动维护 FTS5；整个操作在同一事务内，失败则回滚。
   * File-level delete-then-insert keeps FTS triggers correct and is transactional.
   *
   * @param file 文件元数据 / File metadata.
   * @param symbols 该文件的全部符号，可为空 / All symbols for the file, possibly empty.
   * @returns 新写入的文件 id / The newly inserted file id.
   * @throws 当 SQL 执行失败时抛出，事务已回滚 / On SQL failure, after rollback.
   */
  upsertFile(file: FileMeta, symbols: ExtractedSymbol[]): number {
    this.db.run('BEGIN');
    try {
      this.db.run('DELETE FROM symbols WHERE file_id IN (SELECT id FROM files WHERE uri = ?)', [file.uri]);
      this.db.run('DELETE FROM files WHERE uri = ?', [file.uri]);
      this.db.run(
        `INSERT INTO files(uri, path, mtime_ms, size, module_name, symbol_count, parse_errors, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          file.uri,
          file.path,
          file.mtimeMs,
          file.size,
          file.moduleName,
          file.symbolCount,
          file.parseErrors,
          Date.now(),
        ],
      );
      // sql.js 没有 RETURNING 封装，last_insert_rowid() 必须紧跟 INSERT 读取。
      const fileId = Number(this.queryOne('SELECT last_insert_rowid() AS id')?.id ?? 0);

      // import 边单独存表：一个文件可导入多个模块，后续模块补全与 import 图都依赖它。
      const importInsert = this.db.prepare(
        'INSERT OR IGNORE INTO file_imports(file_id, module_name) VALUES (?, ?)',
      );
      try {
        for (const moduleName of new Set(file.imports)) {
          if (moduleName) {
            importInsert.run([fileId, moduleName]);
          }
        }
      } finally {
        importInsert.free();
      }

      const includeInsert = this.db.prepare(
        'INSERT INTO file_includes(file_id, name, quoted, line, character) VALUES (?, ?, ?, ?, ?)',
      );
      try {
        for (const include of file.includes) {
          includeInsert.run([
            fileId,
            include.name,
            include.quoted ? 1 : 0,
            include.line,
            include.character,
          ]);
        }
      } finally {
        includeInsert.free();
      }

      // 预编译一次、复用绑定，避免为每个符号重复解析 SQL；
      // 大文件可能有上千个符号，这个差异在磁盘索引时会被放大。
      const insert = this.db.prepare(
        `INSERT INTO symbols(
          file_id, name, qualified_name, kind, role, line, character, end_line, end_character,
          range_end_line, range_end_character, scope, file_local, conditional, conditional_expr,
          is_export, signature, condition_score, search_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      try {
        for (const symbol of symbols) {
          insert.run([
            fileId,
            symbol.name,
            symbol.qualifiedName,
            symbol.kind,
            symbol.role,
            symbol.line,
            symbol.character,
            symbol.endLine,
            symbol.endCharacter,
            symbol.rangeEndLine,
            symbol.rangeEndCharacter,
            symbol.scope,
            symbol.fileLocal ? 1 : 0,
            symbol.conditional ? 1 : 0,
            symbol.conditionalExpr,
            symbol.isExport ? 1 : 0,
            symbol.signature,
            symbol.conditionScore,
            buildSearchText(symbol.name, symbol.qualifiedName),
          ]);
        }
      } finally {
        insert.free();
      }

      this.db.run('COMMIT');
      return fileId;
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
  }

  /**
   * 删除一个文件及其符号。
   * Delete a file and its symbols.
   *
   * @param uri 文件 URI / File URI.
   */
  removeFile(uri: string): void {
    this.db.run('BEGIN');
    try {
      this.db.run('DELETE FROM symbols WHERE file_id IN (SELECT id FROM files WHERE uri = ?)', [uri]);
      this.db.run('DELETE FROM files WHERE uri = ?', [uri]);
      this.db.run('COMMIT');
    } catch (error) {
      this.db.run('ROLLBACK');
      throw error;
    }
  }

  /**
   * 读取文件索引元数据。
   * Read file metadata used for incremental decisions.
   *
   * @returns 全部已索引文件 / All indexed files.
   */
  listFiles(): FileRecord[] {
    return this.queryAll(
      `SELECT id, uri, path, mtime_ms AS mtimeMs, size, module_name AS moduleName,
              symbol_count AS symbolCount, parse_errors AS parseErrors, indexed_at AS indexedAt
       FROM files`,
    ).map(mapFileRow);
  }

  /**
   * 读取单个文件记录。
   * Read one file record.
   *
   * @param uri 文件 URI / File URI.
   * @returns 记录；不存在时为 undefined / The record, or undefined.
   */
  getFile(uri: string): FileRecord | undefined {
    const row = this.queryOne(
      `SELECT id, uri, path, mtime_ms AS mtimeMs, size, module_name AS moduleName,
              symbol_count AS symbolCount, parse_errors AS parseErrors, indexed_at AS indexedAt
       FROM files WHERE uri = ?`,
      [uri],
    );
    return row ? mapFileRow(row) : undefined;
  }

  /**
   * 判断模块名是否已有索引文件。
   * Whether a module name has at least one indexed file.
   *
   * 只做存在性查询，走 `idx_files_module`；诊断不能为此加载模块符号。
   * Existence-only query using `idx_files_module`; no symbols are loaded.
   *
   * @param name 模块名 / Module name.
   * @returns 存在时返回 true / True when at least one file declares the module.
   */
  hasModule(name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) {
      return false;
    }
    return (
      this.queryOne('SELECT 1 AS present FROM files WHERE module_name = ? LIMIT 1', [trimmed]) !==
      undefined
    );
  }

  private filePathOf(uri: string): string {
    return this.getFile(uri)?.path ?? '';
  }

  /**
   * 找出 include 了给定头文件的文件。
   * Find files that include the given header.
   *
   * `file_includes` 只存 include 目标原文，因此按“路径后缀等于 include 名”反查：
   * `linux/sched.h` 能匹配到 `.../include/linux/sched.h`。只取最长的几个匹配名，
   * 避免 `sched.h` 这类宽泛名字把整棵树的 includer 都拉进来。
   * Include names are matched as path suffixes; the most specific names win.
   *
   * @param headerPath 头文件绝对路径 / Absolute header path.
   * @param limit 最多返回的文件数 / Maximum files to return.
   * @returns 直接 include 该头文件的文件记录 / Files that directly include the header.
   */
  filesIncluding(headerPath: string, limit = 300): FileRecord[] {
    if (!headerPath) {
      return [];
    }
    const normalizedHeader = normalizeIncludePath(headerPath);
    const names = this.queryAll('SELECT DISTINCT name FROM file_includes')
      .map((row) => String(row.name ?? ''))
      .filter((name) => {
        const candidate = normalizeIncludePath(name);
        return (
          candidate.length > 0 &&
          (normalizedHeader === candidate || normalizedHeader.endsWith(`/${candidate}`))
        );
      })
      // 名字越长越具体：优先 `linux/sched.h`，不要把 `sched.h` 也当成同一目标。
      .sort((left, right) => right.length - left.length)
      .slice(0, 8);
    if (names.length === 0) {
      return [];
    }
    const placeholders = names.map(() => '?').join(',');
    const rows = this.queryAll(
      `SELECT DISTINCT f.id, f.uri, f.path, f.mtime_ms AS mtimeMs, f.size,
              f.module_name AS moduleName, f.symbol_count AS symbolCount,
              f.parse_errors AS parseErrors, f.indexed_at AS indexedAt
       FROM file_includes i
       JOIN files f ON f.id = i.file_id
       WHERE i.name IN (${placeholders})
       ORDER BY f.path ASC
       LIMIT ?`,
      [...names, limit],
    );
    return rows.map(mapFileRow);
  }

  /**
   * 按路径后缀查找已索引文件。
   * Find an indexed file by path suffix.
   *
   * `#include "kernel/sched.h"` 无法从工作区根直接解析时，用它兜底：
   * 在已索引文件里找以 `/kernel/sched.h` 或 `\kernel\sched.h` 结尾的路径。
   * 使用 `substr` 而不是 `LIKE`，保持 Linux 上的大小写敏感。
   * Used as a fallback when include-path resolution fails; case-sensitive via substr.
   *
   * @param suffix 包含目录的相对路径 / Relative include target with directories.
   * @returns 最短匹配文件；没有时为 undefined / Shortest matching file, or undefined.
   */
  findFileByPathSuffix(suffix: string): FileRecord | undefined {
    const normalized = suffix.replace(/\\/g, '/').replace(/^\.?\//, '');
    if (!normalized) {
      return undefined;
    }
    const unix = `/${normalized}`;
    const windows = `\\${normalized.replace(/\//g, '\\')}`;
    const row = this.queryOne(
      `SELECT id, uri, path, mtime_ms AS mtimeMs, size, module_name AS moduleName,
              symbol_count AS symbolCount, parse_errors AS parseErrors, indexed_at AS indexedAt
       FROM files
       WHERE substr(path, ?) = ? OR substr(path, ?) = ?
       ORDER BY LENGTH(path) ASC
       LIMIT 1`,
      [-unix.length, unix, -windows.length, windows],
    );
    return row ? mapFileRow(row) : undefined;
  }

  /**
   * FTS5 粗筛与候选排序。
   * FTS5 coarse filter and candidate ranking.
   *
   * 排序意图：精确同名优先，其次是同文件、无条件分支，最后用 bm25 比较词频。
   * 候选上限在 SQL 内生效，避免把整库符号拉进 JS 再截断。
   * Exact name and same-file matches outrank bm25; LIMIT stays inside SQL.
   *
   * @param options 查询、上限与光标上下文 / Query, limit, and cursor context.
   * @returns 已排序的候选符号 / Ranked candidate symbols.
   */
  search(options: SearchOptions): SymbolRecord[] {
    return this.searchPage(options).items;
  }

  /**
   * 分页搜索：FTS5 粗筛后按上下文排序，并在 SQL 内完成过滤与分页。
   * Paged search with SQL-side filtering, ranking, and offset.
   *
   * 过滤必须在 LIMIT 之前完成，否则客户端过滤会漏掉被截断的候选。
   * Filters run before LIMIT so paging never hides matching symbols.
   *
   * @param options 查询、过滤与分页参数 / Query, filters, and paging options.
   * @returns 当前页与是否还有下一页 / Current page and whether more remain.
   */
  searchPage(options: SearchOptions): SearchPage {
    const match = toFtsQuery(options.query);
    const kinds = options.kinds ?? [];
    if (!match || (options.kinds !== undefined && kinds.length === 0)) {
      return { items: [], hasMore: false };
    }
    const limit = clampLimit(options.limit);
    const offset = Math.max(0, Math.min(MAX_SEARCH_OFFSET, Math.floor(options.offset ?? 0)));
    const currentUri = options.currentUri ?? '';
    const currentLine = options.currentLine ?? -1;
    const preferCurrentFile = options.preferCurrentFile !== false;
    const preferCurrentScope = options.preferCurrentScope === true;
    const contextScope =
      preferCurrentScope && currentUri && currentLine >= 0
        ? this.enclosingScope(currentUri, currentLine)
        : '';

    const where: string[] = ['symbols_fts MATCH ?'];
    const params: unknown[] = [match];
    if (kinds.length > 0) {
      where.push(`s.kind IN (${kinds.map(() => '?').join(',')})`);
      params.push(...kinds);
    }

    // 模块过滤：空串代表“没有模块的文件”，与具名模块共存时用 OR。
    const modules = (options.modules ?? []).filter((module) => typeof module === 'string');
    if (modules.length > 0) {
      const named = modules.filter(Boolean);
      const clauses: string[] = [];
      if (named.length > 0) {
        clauses.push(`f.module_name IN (${named.map(() => '?').join(',')})`);
        params.push(...named);
      }
      if (modules.includes('')) {
        clauses.push("f.module_name = ''");
      }
      if (clauses.length > 0) {
        where.push(`(${clauses.join(' OR ')})`);
      }
    }

    // 目录前缀：统一分隔符；Windows 路径大小写不敏感，与索引路径保持一致。
    // 绝对前缀从头比较；相对前缀按路径段匹配，方便输入 `kernel/drivers`。
    const pathPrefix = normalizeSearchPathPrefix(options.pathPrefix ?? '');
    if (pathPrefix) {
      const normalizedPath =
        process.platform === 'win32'
          ? "lower(replace(f.path, char(92), '/'))"
          : "replace(f.path, char(92), '/')";
      const absolutePrefix = /^(?:[A-Za-z]:\/|\/\/|\/)/.test(pathPrefix);
      if (absolutePrefix) {
        where.push(`substr(${normalizedPath}, 1, ?) = ?`);
        params.push(pathPrefix.length, pathPrefix);
      } else {
        where.push(`(substr(${normalizedPath}, 1, ?) = ? OR instr(${normalizedPath}, ?) > 0)`);
        params.push(pathPrefix.length, pathPrefix, `/${pathPrefix}/`);
      }
    }

    const order: string[] = ['CASE WHEN s.name = ? THEN 0 ELSE 1 END'];
    const orderParams: unknown[] = [options.query.trim()];
    if (preferCurrentFile && currentUri) {
      order.push('CASE WHEN f.uri = ? THEN 0 ELSE 1 END');
      orderParams.push(currentUri);
      if (currentLine >= 0) {
        order.push('CASE WHEN f.uri = ? THEN ABS(s.line - ?) ELSE 0 END');
        orderParams.push(currentUri, currentLine);
      }
    }
    if (contextScope) {
      order.push(
        `CASE
           WHEN s.scope = ? THEN 0
           WHEN ? LIKE s.scope || '::%' THEN 1
           WHEN s.scope LIKE ? || '::%' THEN 2
           ELSE 3
         END`,
      );
      orderParams.push(contextScope, contextScope, contextScope);
    }
    order.push('s.conditional ASC');
    order.push('s.condition_score DESC');
    // bm25 权重：name 10、qualified_name 4、search_text 1；数值越大越重要。
    order.push('bm25(symbols_fts, 10.0, 4.0, 1.0)');
    // 分页必须要有最终稳定键，否则相同 bm25/条件的行可能跨页重复或丢失。
    order.push('s.id ASC');

    const rows = this.queryAll(
      `SELECT ${SYMBOL_COLUMNS}
       FROM symbols_fts
       JOIN symbols s ON s.id = symbols_fts.rowid
       JOIN files f ON f.id = s.file_id
       WHERE ${where.join(' AND ')}
       ORDER BY ${order.join(', ')}
       LIMIT ? OFFSET ?`,
      [...params, ...orderParams, limit + 1, offset],
    );
    const mapped = rows.map(mapSymbolRow);
    const hasMore = mapped.length > limit;
    return {
      items: hasMore ? mapped.slice(0, limit) : mapped,
      hasMore,
    };
  }

  /**
   * 列出已索引模块及其文件数，供搜索面板筛选。
   * List indexed modules with file counts for the search panel.
   *
   * @param limit 最大模块数 / Maximum number of modules.
   * @param offset 偏移 / Offset.
   * @returns 按名称排序的模块摘要 / Name-sorted module summaries.
   */
  listModules(limit = 500, offset = 0): ModuleSummary[] {
    const rows = this.queryAll(
      `SELECT module_name AS name, COUNT(*) AS files
       FROM files
       WHERE module_name <> ''
       GROUP BY module_name
       ORDER BY module_name ASC
       LIMIT ? OFFSET ?`,
      [clampLimit(limit), Math.max(0, Math.floor(offset))],
    );
    return rows.map((row) => ({
      name: String(row.name ?? ''),
      files: Number(row.files ?? 0),
    }));
  }

  /**
   * 定义查询：只按精确名字匹配，并用光标上下文收敛候选。
   * Definition lookup: exact name only, narrowed by cursor context.
   *
   * C++ 标识符大小写敏感，因此不使用 NOCASE；也绝不回退到 FTS 前缀搜索。
   * 前缀回退会把 `view` 命中所有限定名里含 `view` 的符号（例如整个
   * `namespace kwik::view`），再按行号距离排序，最终跳到完全无关的函数。
   * 找不到同名符号时应返回空，让编辑器保持原地，而不是制造错误跳转。
   * Names are case-sensitive and there is no prefix fallback: a wrong jump is worse than no jump.
   *
   * 排序意图（从强到弱）：
   * 1. 同模块 / 当前文件 import 的模块；
   * 2. 光标所在 scope（含外层 namespace）；
   * 3. 同文件；
   * 4. 语法上下文优先的符号种类；
   * 5. 定义优先于声明；
   * 6. 无条件分支、L1 defines 排序分；
   * 7. 同文件内距离；跨文件不再比较行号。
   * Ranking is identity-first; cross-file line numbers are meaningless and no longer compared.
   *
   * @param options 名字、上限与光标上下文 / Name, limit, and cursor context.
   * @returns 已排序的候选符号 / Ranked candidates.
   */
  findDefinitions(options: SearchOptions): SymbolRecord[] {
    const name = options.query.trim();
    if (!name) {
      return [];
    }
    const kinds = options.kinds;
    if (kinds && kinds.length === 0) {
      return [];
    }
    const limit = clampLimit(options.limit);
    const currentUri = options.currentUri ?? '';
    const currentLine = options.currentLine ?? -1;
    const explicitScope = options.scope?.trim() ?? '';
    const preferredKinds = options.preferredKinds ?? [];

    // 当前文件的模块/import 上下文与光标所在容器。两个查询都走文件索引，
    // 比把所有逻辑塞进一条巨型 SQL 更容易维护，也不会引入全表扫描。
    const moduleContext = currentUri
      ? this.moduleContext(currentUri)
      : { moduleName: '', imports: [] as string[] };
    const contextScope = currentUri && currentLine >= 0 ? this.enclosingScope(currentUri, currentLine) : '';

    const where: string[] = ['s.name = ?'];
    // 第一个参数属于 current_includes CTE 的当前文件 URI。
    const params: unknown[] = [currentUri, name];
    if (explicitScope) {
      // `Button::effectBounds` / `ui::Button::effectBounds` 允许后缀匹配，
      // 因为实现处的 scope 可能包含外层 namespace。
      where.push('(s.scope = ? OR s.scope GLOB ?)');
      params.push(explicitScope, `*::${explicitScope}`);
    }
    if (kinds) {
      where.push(`s.kind IN (${kinds.map(() => '?').join(',')})`);
      params.push(...kinds);
    }

    const order: string[] = [];
    // 1. 模块亲和度：同模块 > 非模块文件/import 模块 > 其他模块。
    //    多模块工程里同名类/方法非常常见，模块身份比行号可靠得多。
    const moduleOrder = ['CASE'];
    moduleOrder.push("WHEN f.module_name = ? AND ? <> '' THEN 0");
    moduleOrder.push("WHEN f.module_name = '' THEN 1");
    if (moduleContext.imports.length > 0) {
      moduleOrder.push(`WHEN f.module_name IN (${moduleContext.imports.map(() => '?').join(',')}) THEN 1`);
    }
    moduleOrder.push('ELSE 2 END');
    order.push(moduleOrder.join(' '));
    params.push(moduleContext.moduleName, moduleContext.moduleName, ...moduleContext.imports);

    // 2. 光标所在容器（类/命名空间/函数）的 scope 亲和度。
    order.push(
      `CASE
         WHEN ? = '' THEN 0
         WHEN s.scope = ? THEN 0
         WHEN ? LIKE s.scope || '::%' THEN 1
         WHEN s.scope LIKE ? || '::%' THEN 2
         ELSE 3
       END`,
    );
    params.push(contextScope, contextScope, contextScope, contextScope);

    // 3. 文件内部链接性：当前文件的 static/匿名 namespace 优先；
    //    其他文件的 file-local 符号排在所有可外部链接候选之后。
    //    这样点击 static 调用不会先撞上另一个 .c 里的同名 static。
    order.push(
      `CASE
         WHEN s.file_local = 1 AND f.uri = ? THEN 0
         WHEN s.file_local = 1 THEN 2
         ELSE 1
       END`,
    );
    params.push(currentUri);

    // 4. 语法上下文优先的种类；不匹配的候选保留，只排后。
    if (preferredKinds.length > 0) {
      order.push(`CASE WHEN s.kind IN (${preferredKinds.map(() => '?').join(',')}) THEN 0 ELSE 1 END`);
      params.push(...preferredKinds);
    }

    // 4b. 成员访问推断出的类型作用域：命中的字段/方法排前，但不做硬过滤，
    //     推断错误时仍能落到同名的其他候选。
    const preferredScopes = (options.preferredScopes ?? []).filter(Boolean);
    if (preferredScopes.length > 0) {
      // `s.scope` 可能是完整限定名（ns::Type），因此同时接受后缀形式。
      const clauses = preferredScopes
        .map(() => 'WHEN (s.scope = ? OR s.scope GLOB ?) THEN 0')
        .join(' ');
      order.push(`CASE ${clauses} ELSE 1 END`);
      for (const preferred of preferredScopes) {
        params.push(preferred, `*::${preferred}`);
      }
    }

    // 5. 定义优先于前向声明，其次同文件。
    //    把 role 放在 same-file 之前：点击一个前向声明时，另一文件的真正定义
    //    应优先于同文件的声明，否则会跳到原地附近。
    order.push("CASE WHEN s.role = 'definition' THEN 0 ELSE 1 END");
    order.push('CASE WHEN f.uri = ? THEN 0 ELSE 1 END');
    params.push(currentUri);

    // 6. include 亲和度：同角色、非当前文件的候选里，当前文件直接 include
    //    的头文件优先。只做直接 include，不做传递闭包（避免查询变慢）。
    // char(92) 是反斜杠，避免在 JS/SQL 两层里处理转义。
    const normalizedPath =
      process.platform === 'win32'
        ? "lower(replace(f.path, char(92), '/'))"
        : "replace(f.path, char(92), '/')";
    const normalizedName =
      process.platform === 'win32'
        ? "lower(replace(ci.name, char(92), '/'))"
        : "replace(ci.name, char(92), '/')";
    order.push(
      `CASE WHEN EXISTS (
         SELECT 1 FROM current_includes ci
         WHERE ${normalizedPath} = ${normalizedName}
            OR substr(${normalizedPath}, -length(${normalizedName}) - 1) = '/' || ${normalizedName}
       ) THEN 0 ELSE 1 END`,
    );

    // 7. 同子树亲和：候选与当前文件的最长公共目录前缀越近越靠前。
    //    kernel/ 与 u-boot/、各 arch 之间常有同名头文件与符号，
    //    只有路径前缀能区分它们；跨文件行号对此毫无帮助。
    // Nearest common directory prefix wins; only path structure separates sibling trees.
    const currentPath = currentUri ? this.filePathOf(currentUri) : '';
    const prefixes = subtreePrefixes(currentPath);
    if (prefixes.length > 0) {
      const clauses = prefixes
        .map((_prefix, index) => `WHEN substr(${normalizedPath}, 1, ?) = ? THEN ${index}`)
        .join(' ');
      order.push(`CASE ${clauses} ELSE ${prefixes.length} END`);
      for (const prefix of prefixes) {
        params.push(prefix.length, prefix);
      }
    }

    // 8. 条件分支与 L1 排序分。
    order.push('s.conditional ASC');
    order.push('s.condition_score DESC');

    // 9. 只有同文件的行号距离有意义；跨文件比较 ABS(line) 会把任意行号当成“近”。
    order.push('CASE WHEN f.uri = ? THEN ABS(s.line - ?) ELSE 0 END');
    params.push(currentUri, currentLine);
    order.push('s.line ASC');

    params.push(limit);
    const rows = this.queryAll(
      `WITH current_includes AS (
         SELECT replace(name, char(92), '/') AS name
         FROM file_includes
         WHERE file_id = (SELECT id FROM files WHERE uri = ?)
       )
       SELECT ${SYMBOL_COLUMNS}
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       WHERE ${where.join(' AND ')}
       ORDER BY ${order.join(', ')}
       LIMIT ?`,
      params,
    );
    return rows.map(mapSymbolRow);
  }

  /**
   * 读取已索引文件的模块名与 import 列表。
   * Read an indexed file's module name and imports.
   *
   * 索引器在打开/保存文件后会用它决定是否需要补齐模块对端文件。
   * Used by the indexer to decide whether module peer files need indexing.
   *
   * @param uri 规范文件 URI / Canonical file URI.
   * @returns 模块上下文；文件未索引时为空 / Module context, empty when unknown.
   */
  getFileContext(uri: string): { moduleName: string; imports: string[] } {
    return this.moduleContext(uri);
  }

  /**
   * 是否已有其他文件声明同一模块。
   * Whether any other indexed file declares the given module.
   *
   * @param moduleName 模块名 / Module name.
   * @param excludingUri 排除的当前文件 URI / Current file URI to exclude.
   * @returns 存在对端文件时为 true / True when a peer file exists.
   */
  hasOtherFileWithModule(moduleName: string, excludingUri: string): boolean {
    if (!moduleName) {
      return false;
    }
    return (
      this.queryOne('SELECT 1 AS found FROM files WHERE module_name = ? AND uri <> ? LIMIT 1', [
        moduleName,
        excludingUri,
      ]) !== undefined
    );
  }

  /**
   * 读取当前文件的模块名与 import 列表。
   * Read the current file's module name and imports.
   *
   * @param uri 规范文件 URI / Canonical file URI.
   * @returns 模块上下文；文件未索引时为空 / Module context, empty when unknown.
   */
  private moduleContext(uri: string): { moduleName: string; imports: string[] } {
    const file = this.queryOne('SELECT id, module_name AS moduleName FROM files WHERE uri = ?', [uri]);
    if (!file) {
      return { moduleName: '', imports: [] };
    }
    const imports = this.queryAll(
      'SELECT module_name AS moduleName FROM file_imports WHERE file_id = ? ORDER BY module_name ASC',
      [Number(file.id)],
    ).map((row) => String(row.moduleName ?? ''));
    return { moduleName: String(file.moduleName ?? ''), imports };
  }

  /**
   * 计算光标所在的容器 scope。
   * Resolve the innermost container scope containing the cursor line.
   *
   * 使用整体声明范围（而不是名字 token 范围）判断包含关系：
   * 函数体、类体、namespace 体都覆盖到闭合括号所在行。
   * Uses whole declaration ranges, so function/class/namespace bodies are covered.
   *
   * @param uri 规范文件 URI / Canonical file URI.
   * @param line 光标行（0-based）/ 0-based cursor line.
   * @returns 容器 scope；顶层或未知时为空串 / Container scope, or ''.
   */
  private enclosingScope(uri: string, line: number): string {
    const row = this.queryOne(
      `SELECT CASE
                WHEN s.kind = 'namespace' OR s.kind IN ('class', 'struct', 'union', 'enum')
                  THEN s.qualified_name
                ELSE s.scope
              END AS scope
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       WHERE f.uri = ?
         AND s.kind IN ('namespace', 'class', 'struct', 'union', 'enum', 'function', 'method')
         AND s.line <= ?
         AND s.range_end_line >= ?
       ORDER BY s.line DESC, s.character DESC, s.range_end_line ASC
       LIMIT 1`,
      [uri, line, line],
    );
    return row ? String(row.scope ?? '') : '';
  }

  /**
   * 按类型/命名空间列成员。
   * List members of a type or namespace.
   *
   * 只返回字段、方法与枚举值；`scope` 精确匹配，或按 `::` 后缀匹配，
   * 让 `Type` 也能命中 `ns::Type` 的成员。类型名中的 GLOB 元字符不会出现在
   * C++ 标识符里，因此不需要额外转义。
   * Matches the scope exactly or as a `::` suffix; GLOB metacharacters cannot occur in C++ names.
   *
   * @param scope 类型或命名空间 / Type or namespace name.
   * @param limit 最大返回数 / Maximum rows.
   * @returns 按名字与位置排序的成员 / Members ordered by name and position.
   */
  listMembers(scope: string, limit = 500): SymbolRecord[] {
    const name = scope.trim();
    if (!name) {
      return [];
    }
    return this.queryAll(
      `SELECT ${SYMBOL_COLUMNS}
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.kind IN ('field', 'method', 'enumerator')
         AND (s.scope = ? OR s.scope GLOB '*::' || ?)
       ORDER BY s.name ASC, s.line ASC, s.character ASC
       LIMIT ?`,
      [name, name, clampLimit(limit)],
    ).map(mapSymbolRow);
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
    return this.queryAll(
      `SELECT ${SYMBOL_COLUMNS}
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE f.uri = ?
       ORDER BY s.line ASC, s.character ASC
       LIMIT ?`,
      [uri, clampLimit(limit)],
    ).map(mapSymbolRow);
  }

  /**
   * 当前文件按种类聚合的符号数。
   * Symbol counts grouped by kind for one file.
   *
   * 侧边栏只需要总数就能生成分组和分页，不读取符号行；即使当前文件有
   * 数万条宏，首屏也只返回十几个分组。
   * The sidebar needs only counts to build groups and paging, not symbol rows.
   *
   * @param uri 文件 URI / File URI.
   * @returns 按种类计数的符号数 / Counts per symbol kind.
   */
  getSymbolKindCounts(uri: string): SymbolKindCount[] {
    return this.queryAll(
      `SELECT s.kind AS kind, COUNT(*) AS count
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE f.uri = ?
       GROUP BY s.kind`,
      [uri],
    ).map((row) => ({
      kind: String(row.kind) as SymbolKind,
      count: Number(row.count ?? 0),
    }));
  }

  /**
   * 当前文件某一类符号的分页查询。
   * Paged symbols of one kind for one file.
   *
   * 排序固定为源码位置；`id` 作为最后的稳定键，避免同一行同列的
   * 符号在翻页时重复或丢失。
   * Position order with `id` as the final stable key for paging.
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
    const pageSize = clampLimit(limit);
    const start = Math.max(0, Math.floor(offset));
    const rows = this.queryAll(
      `SELECT ${SYMBOL_COLUMNS}
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE f.uri = ? AND s.kind = ?
       ORDER BY s.line ASC, s.character ASC, s.id ASC
       LIMIT ? OFFSET ?`,
      [uri, kind, pageSize + 1, start],
    ).map(mapSymbolRow);
    const hasMore = rows.length > pageSize;
    return {
      items: hasMore ? rows.slice(0, pageSize) : rows,
      hasMore,
    };
  }

  /**
   * 查询模块导出符号。
   * Query exported symbols of modules.
   *
   * 只返回 `is_export=1` 的符号；没有 export 标记的模块级符号不参与跨模块补全。
   * Only explicitly exported symbols are returned.
   *
   * @param moduleNames 模块名列表 / Module names.
   * @param limit 最大返回数 / Maximum rows.
   * @returns 按模块名与符号名排序的导出 / Exports ordered by module and name.
   */
  getModuleExports(moduleNames: string[], limit = 1000): SymbolRecord[] {
    const names = [...new Set(moduleNames.map((name) => name.trim()).filter(Boolean))];
    if (names.length === 0) {
      return [];
    }
    const placeholders = names.map(() => '?').join(',');
    return this.queryAll(
      `SELECT ${SYMBOL_COLUMNS}
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE f.module_name IN (${placeholders}) AND s.is_export = 1
         AND s.kind NOT IN ('field', 'method', 'enumerator')
       ORDER BY f.module_name ASC, s.name ASC, s.line ASC
       LIMIT ?`,
      [...names, clampLimit(limit)],
    ).map(mapSymbolRow);
  }

  /**
   * 模块结构摘要：imports 与导出总数。
   * Module structure summary: imports and total exports.
   *
   * 侧边栏展开模块时只需要这两个数字，不读取模块文件表；文件浏览交给搜索面板。
   * The sidebar needs only imports and export count, not the module file list.
   *
   * @param name 模块名 / Module name.
   * @returns imports 与导出总数 / Imports and export count.
   */
  getModuleStructure(name: string): ModuleStructure {
    const imports = this.queryAll(
      `SELECT DISTINCT i.module_name AS moduleName
       FROM file_imports i JOIN files f ON f.id = i.file_id
       WHERE f.module_name = ?
       ORDER BY moduleName ASC`,
      [name],
    ).map((row) => String(row.moduleName));
    const exportCount = Number(
      this.queryOne(
        `SELECT COUNT(*) AS count
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE f.module_name = ? AND s.is_export = 1
           AND s.kind NOT IN ('field', 'method', 'enumerator')`,
        [name],
      )?.count ?? 0,
    );
    return { name, imports, exportCount };
  }

  /**
   * 模块导出符号分页。
   * Paged exported symbols of one module.
   *
   * @param name 模块名 / Module name.
   * @param offset 偏移 / Offset.
   * @param limit 本页数量 / Page size.
   * @returns 当前页与是否还有下一页 / Current page and whether more remain.
   */
  getModuleExportsPage(name: string, offset = 0, limit = 100): SymbolPage {
    const pageSize = clampLimit(limit);
    const start = Math.max(0, Math.floor(offset));
    const rows = this.queryAll(
      `SELECT ${SYMBOL_COLUMNS}
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE f.module_name = ? AND s.is_export = 1
         AND s.kind NOT IN ('field', 'method', 'enumerator')
       ORDER BY s.name ASC, s.line ASC, s.id ASC
       LIMIT ? OFFSET ?`,
      [name, pageSize + 1, start],
    ).map(mapSymbolRow);
    const hasMore = rows.length > pageSize;
    return {
      items: hasMore ? rows.slice(0, pageSize) : rows,
      hasMore,
    };
  }

  /**
   * 读取模块信息：文件、import 与导出。
   * Read module information: files, imports, and exports.
   *
   * @param name 模块名 / Module name.
   * @returns 模块信息；不存在时为空结构 / Module info, empty when absent.
   */
  getModuleInfo(name: string): ModuleInfo {
    const files = this.queryAll(
      `SELECT id, uri, path, mtime_ms AS mtimeMs, size, module_name AS moduleName,
              symbol_count AS symbolCount, parse_errors AS parseErrors, indexed_at AS indexedAt
       FROM files WHERE module_name = ? ORDER BY path ASC LIMIT 500`,
      [name],
    ).map(mapFileRow);
    const imports = this.queryAll(
      `SELECT DISTINCT i.module_name AS moduleName
       FROM file_imports i JOIN files f ON f.id = i.file_id
       WHERE f.module_name = ?
       ORDER BY moduleName ASC`,
      [name],
    ).map((row) => String(row.moduleName));
    return {
      name,
      files,
      imports,
      exports: this.getModuleExports([name], 2000),
    };
  }

  /**
   * 索引统计。
   * Aggregate index statistics.
   *
   * @returns 文件数与符号数 / File and symbol counts.
   */
  stats(): IndexStats {
    const files = Number(this.queryOne('SELECT COUNT(*) AS count FROM files')?.count ?? 0);
    const symbols = Number(this.queryOne('SELECT COUNT(*) AS count FROM symbols')?.count ?? 0);
    return { files, symbols };
  }

  /**
   * 解析错误文件数量。
   * Number of files with parse errors.
   *
   * @returns 文件数 / File count.
   */
  parseErrorCount(): number {
    return Number(this.queryOne('SELECT COUNT(*) AS count FROM files WHERE parse_errors <> 0')?.count ?? 0);
  }

  /**
   * 解析错误文件样例。
   * Sample files with parse errors.
   *
   * @param limit 最大返回数 / Maximum rows.
   * @returns 按索引时间倒序的文件记录 / Files ordered by index time descending.
   */
  parseErrorFiles(limit = 20): FileRecord[] {
    return this.queryAll(
      `SELECT id, uri, path, mtime_ms AS mtimeMs, size, module_name AS moduleName,
              symbol_count AS symbolCount, parse_errors AS parseErrors, indexed_at AS indexedAt
       FROM files
       WHERE parse_errors <> 0
       ORDER BY indexed_at DESC, path ASC
       LIMIT ?`,
      [clampLimit(limit)],
    ).map(mapFileRow);
  }

  /**
   * 未解析 import 的模块数。
   * Number of unresolved imported modules.
   *
   * @returns 不同模块名数量 / Number of distinct module names.
   */
  unresolvedImportCount(): number {
    const row = this.queryOne(
      `SELECT COUNT(DISTINCT i.module_name) AS count
       FROM file_imports i
       WHERE ${UNRESOLVED_IMPORT_PREDICATE}`,
    );
    return Number(row?.count ?? 0);
  }

  /**
   * 未解析 import 汇总。
   * Summarize imports whose modules are absent.
   *
   * @param limit 最大模块数 / Maximum number of modules.
   * @returns 按引用文件数与模块名排序 / Sorted by importer count, then name.
   */
  listUnresolvedImports(limit = 50): UnresolvedImportSummary[] {
    return this.queryAll(
      `SELECT i.module_name AS name, COUNT(DISTINCT i.file_id) AS importers
       FROM file_imports i
       WHERE ${UNRESOLVED_IMPORT_PREDICATE}
       GROUP BY i.module_name
       ORDER BY importers DESC, i.module_name ASC
       LIMIT ?`,
      [clampLimit(limit)],
    ).map((row) => ({
      name: String(row.name ?? ''),
      importers: Number(row.importers ?? 0),
    }));
  }

  /**
   * 重复模块接口的模块数。
   * Number of module names with multiple interface files.
   *
   * @returns 重复模块名数量 / Number of duplicate module names.
   */
  duplicateModuleInterfaceCount(): number {
    const row = this.queryOne(
      `SELECT COUNT(*) AS count
       FROM (
         SELECT f.module_name
         FROM files f
         WHERE f.module_name <> '' AND (${moduleInterfacePredicate('f')})
         GROUP BY f.module_name
         HAVING COUNT(*) > 1
       )`,
      moduleInterfaceParams(),
    );
    return Number(row?.count ?? 0);
  }

  /**
   * 重复模块接口分组。
   * Duplicate module-interface groups.
   *
   * 只统计 `.cppm/.ixx/.mpp/.ccm/.cxxm`；同模块名的 `.cpp` 实现单元不算重复。
   * Only interface extensions count; implementation units are ignored.
   *
   * @param limit 最大模块数 / Maximum number of module names.
   * @returns 按模块名排序、文件按路径排序 / Grouped by name, files sorted by path.
   */
  listDuplicateModuleInterfaces(limit = 50): DuplicateModuleInterface[] {
    const names = this.queryAll(
      `SELECT f.module_name AS name
       FROM files f
       WHERE f.module_name <> '' AND (${moduleInterfacePredicate('f')})
       GROUP BY f.module_name
       HAVING COUNT(*) > 1
       ORDER BY f.module_name ASC
       LIMIT ?`,
      [...moduleInterfaceParams(), clampLimit(limit)],
    ).map((row) => String(row.name ?? ''));
    if (names.length === 0) {
      return [];
    }
    const placeholders = names.map(() => '?').join(',');
    const rows = this.queryAll(
      `SELECT id, uri, path, mtime_ms AS mtimeMs, size, module_name AS moduleName,
              symbol_count AS symbolCount, parse_errors AS parseErrors, indexed_at AS indexedAt
       FROM files f
       WHERE f.module_name IN (${placeholders}) AND (${moduleInterfacePredicate('f')})
       ORDER BY f.module_name ASC, f.path ASC`,
      [...names, ...moduleInterfaceParams()],
    ).map(mapFileRow);

    const grouped = new Map<string, FileRecord[]>();
    for (const row of rows) {
      const files = grouped.get(row.moduleName);
      if (files) {
        files.push(row);
      } else {
        grouped.set(row.moduleName, [row]);
      }
    }
    return names.map((name) => ({ name, files: grouped.get(name) ?? [] }));
  }

  /**
   * 数据库文件路径；内存库返回 undefined。
   * Database file path, or undefined for an in-memory store.
   *
   * @returns 路径或 undefined / Path or undefined.
   */
  databaseFilePath(): string | undefined {
    return this.dbPath;
  }

  /**
   * 保存数据库。
   * Persist the database.
   *
   * node:sqlite 提交即落盘，只做 WAL checkpoint；sql.js 需要整库导出，
   * 先写临时文件，再用 rename 覆盖旧库。rename 在 POSIX 与 Windows 上都
   * 替换目标文件，崩溃时不会出现“旧库已删、新库未就位”的窗口。
   * node:sqlite only checkpoints WAL; sql.js writes a temporary file and renames
   * it over the old database so a crash never leaves the target missing.
   */
  async save(): Promise<void> {
    if (!this.dbPath) {
      return;
    }
    if (this.db.persistent) {
      this.db.checkpoint();
      return;
    }
    await fs.mkdir(path.dirname(this.dbPath), { recursive: true });
    const data = this.db.exportBytes();
    if (!data) {
      return;
    }
    const temporary = `${this.dbPath}.tmp`;
    // export() 已经返回 Uint8Array；再 Buffer.from(data) 会复制整库，直接写入即可。
    try {
      await fs.writeFile(temporary, data);
      await fs.rename(temporary, this.dbPath);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * 有界合并 FTS 段并更新查询统计。
   * Bounded FTS segment merge plus query-planner statistics.
   *
   * 不再使用全量 `optimize`：它要求一次重写整个倒排索引，在数万文件、
   * 数百万符号的 SDK 上会在最后一个文件之后长时间阻塞 Worker，看起来像
   * “卡在最后几个文件”。`merge` 只处理有限页，配合 FTS5 默认 automerge
   * 已足够控制段数量；剩余整理留给后续全量索引。
   * Full `optimize` rewrites the whole index and can look like a hang after the
   * last file; bounded `merge` plus FTS5 automerge keeps maintenance predictable.
   */
  optimize(): void {
    try {
      // FTS5 的 merge 命令最多处理 N 页；256 页在 Worker 内是可接受的短停顿。
      this.db.run("INSERT INTO symbols_fts(symbols_fts, rank) VALUES ('merge', 256)");
      this.db.run('PRAGMA optimize');
    } catch {
      // 优化失败不影响索引可用性；下次全量索引会再次尝试。
    }
  }

  /** 关闭数据库 / Close the database. */
  close(): void {
    this.db.close();
  }

  /** 读取 meta 值 / Read a metadata value. */
  private readMeta(key: string): string | null {
    const row = this.queryOne('SELECT value FROM meta WHERE key = ?', [key]);
    return row ? String(row.value) : null;
  }

  /** 写入 meta 值 / Write a metadata value. */
  private writeMeta(key: string, value: string): void {
    this.db.run('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
      key,
      value,
    ]);
  }

  /** 查询多行 / Query multiple rows. */
  private queryAll(sql: string, params: unknown[] = []): Row[] {
    return this.db.queryAll(sql, params);
  }

  /** 查询一行 / Query one row. */
  private queryOne(sql: string, params: unknown[] = []): Row | undefined {
    return this.queryAll(sql, params)[0];
  }
}

/** 搜索列清单 / Shared symbol column list. */
const SYMBOL_COLUMNS = `s.id AS id, s.file_id AS fileId, f.uri AS uri,
  s.name AS name, s.qualified_name AS qualifiedName, s.kind AS kind, s.role AS role,
  s.line AS line, s.character AS character, s.end_line AS endLine, s.end_character AS endCharacter,
  s.range_end_line AS rangeEndLine, s.range_end_character AS rangeEndCharacter,
  s.scope AS scope, s.file_local AS fileLocal, f.module_name AS moduleName, s.conditional AS conditional,
  s.conditional_expr AS conditionalExpr, s.condition_score AS conditionScore,
  s.is_export AS isExport, s.signature AS signature`;

/** 把数据库行映射为文件记录 / Map a row to a file record. */
function mapFileRow(row: Row): FileRecord {
  return {
    id: Number(row.id),
    uri: String(row.uri),
    path: String(row.path),
    mtimeMs: Number(row.mtimeMs),
    size: Number(row.size),
    moduleName: String(row.moduleName ?? ''),
    symbolCount: Number(row.symbolCount ?? 0),
    parseErrors: Number(row.parseErrors ?? 0),
    indexedAt: Number(row.indexedAt ?? 0),
  };
}

/** 把数据库行映射为符号记录 / Map a row to a symbol record. */
function mapSymbolRow(row: Row): SymbolRecord {
  return {
    id: Number(row.id),
    fileId: Number(row.fileId),
    uri: String(row.uri),
    name: String(row.name),
    qualifiedName: String(row.qualifiedName),
    kind: String(row.kind) as SymbolRecord['kind'],
    role: String(row.role) as SymbolRecord['role'],
    line: Number(row.line),
    character: Number(row.character),
    endLine: Number(row.endLine),
    endCharacter: Number(row.endCharacter),
    rangeEndLine: Number(row.rangeEndLine ?? row.endLine ?? 0),
    rangeEndCharacter: Number(row.rangeEndCharacter ?? row.endCharacter ?? 0),
    scope: String(row.scope ?? ''),
    fileLocal: Number(row.fileLocal) !== 0,
    moduleName: String(row.moduleName ?? ''),
    conditional: Number(row.conditional) !== 0,
    conditionalExpr: String(row.conditionalExpr ?? ''),
    conditionScore: Number(row.conditionScore ?? 0),
    isExport: Number(row.isExport) !== 0,
    signature: String(row.signature ?? ''),
  };
}

/**
 * 构造 FTS5 查询，按前缀匹配每个标识符片段。
 * Build a prefix-matching FTS5 query.
 *
 * 用户正在输入时通常只有前缀，因此每个词都加 `*`；最多取 8 个词，
 * 防止粘贴整行代码生成超长 MATCH 表达式。双引号转义是必须的：
 * FTS5 的 MATCH 是查询语法，未转义的 `"`/`-`/`OR` 会被当作运算符。
 * Tokens are quoted to avoid FTS5 operator injection; capped at 8 terms.
 *
 * @param input 原始查询 / Raw user input.
 * @returns 合法的 FTS5 MATCH 表达式；无有效词时为空串 / MATCH expression, or ''.
 */
export function toFtsQuery(input: string): string {
  const tokens = input
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 0)
    .slice(0, 8);
  if (tokens.length === 0) {
    return '';
  }
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"*`).join(' AND ');
}

/**
 * 生成 FTS 搜索文本，补充驼峰/下划线拆分。
 * Build the FTS search text with camelCase/snake_case expansions.
 *
 * unicode61 分词器不会把 `task_struct` 拆成 `task`/`struct`，
 * 也不认识 `TaskState` 的词边界；提前写入拆分结果，前缀查询才能命中片段。
 * unicode61 does not split identifiers, so expansions are stored ahead of time.
 *
 * @param name 未限定名 / Unqualified name.
 * @param qualifiedName 限定名 / Qualified name.
 * @returns 空格分隔的搜索文本 / Space-separated search text.
 */
export function buildSearchText(name: string, qualifiedName: string): string {
  const parts = new Set<string>([name, qualifiedName]);
  for (const token of splitIdentifier(name)) {
    parts.add(token);
  }
  for (const token of splitIdentifier(qualifiedName)) {
    parts.add(token);
  }
  return [...parts].join(' ');
}

/**
 * 拆分标识符为搜索词。
 * Split an identifier into searchable tokens.
 *
 * 先按非字母数字切分（下划线、`::`、模板实参），再按大小写边界拆分；
 * 用 Set 去重，避免 `foo::foo` 这类限定名重复占用词项。
 * Splits on punctuation, then on case boundaries, de-duplicated.
 *
 * @param value 标识符或限定名 / Identifier or qualified name.
 * @returns 去重后的搜索词 / De-duplicated tokens.
 */
export function splitIdentifier(value: string): string[] {
  const tokens = new Set<string>();
  const cleaned = value.replace(/[^\p{L}\p{N}]+/gu, ' ');
  for (const chunk of cleaned.split(/\s+/)) {
    if (!chunk) {
      continue;
    }
    tokens.add(chunk);
    const parts = chunk
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/\s+/);
    for (const part of parts) {
      if (part) {
        tokens.add(part);
      }
    }
  }
  return [...tokens];
}

/**
 * 限制候选数量。
 * Clamp the candidate limit.
 *
 * 上限 5000 防止设置被误配成极大值后拖垮 Worker 与扩展宿主；
 * 下限 1 保证 SQL 的 LIMIT 语义有效。
 * @param limit 原始上限 / Requested limit.
 * @returns 夹紧到 [1, 5000] 的整数 / Integer in [1, 5000].
 */
function clampLimit(limit: number): number {
  return Math.max(1, Math.min(5000, Math.floor(limit)));
}

/** 搜索分页允许的最大偏移；避免误配导致 FTS 反复深翻。 */
const MAX_SEARCH_OFFSET = 10_000;

/**
 * 规范化搜索目录前缀。
 * Normalize a search path prefix.
 *
 * @param value 用户输入 / User input.
 * @returns `/` 分隔的前缀；Windows 下小写 / Slash-separated prefix, lowercased on Windows.
 */
function normalizeSearchPathPrefix(value: string): string {
  let prefix = value.trim().replace(/\\/g, '/');
  while (prefix.startsWith('./')) {
    prefix = prefix.slice(2);
  }
  prefix = prefix.replace(/\/+$/, '');
  if (!prefix) {
    return '';
  }
  return process.platform === 'win32' ? prefix.toLowerCase() : prefix;
}

/** 同子树亲和最多比较的目录层数 / Directory levels compared for subtree affinity. */
const SUBTREE_PREFIX_DEPTH = 4;

/**
 * 规范化 include 目标以便做后缀比较。
 * Normalize an include target for suffix comparison.
 *
 * Windows 路径大小写不敏感，统一转小写并去掉前导 `./`；
 * POSIX 保持大小写，避免把 `Foo.h` 与 `foo.h` 当成同一目标。
 *
 * @param value 路径或 include 名 / Path or include name.
 * @returns 用于比较的规范字符串 / Normalized string for comparison.
 */
function normalizeIncludePath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/^\.?\//, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 生成当前文件的目录前缀链，供同子树亲和排序使用。
 * Build the directory-prefix chain of the current file for subtree affinity.
 *
 * 依次返回所在目录、上级目录……直到根；路径统一为正斜杠，
 * Windows 上转小写以匹配 SQL 侧的规范化表达式。
 * Returns the file's directory and its ancestors, normalized for SQL comparison.
 *
 * @param filePath 当前文件路径 / Current file path.
 * @returns 前缀列表，最长在最前；没有目录时为空 / Prefixes, most specific first.
 */
function subtreePrefixes(filePath: string): string[] {
  if (!filePath) {
    return [];
  }
  const normalized =
    process.platform === 'win32' ? filePath.replace(/\\/g, '/').toLowerCase() : filePath.replace(/\\/g, '/');
  const prefixes: string[] = [];
  let directory = normalized.slice(0, normalized.lastIndexOf('/') + 1);
  for (let depth = 0; depth < SUBTREE_PREFIX_DEPTH && directory.length > 0; depth++) {
    prefixes.push(directory);
    const parent = directory.slice(0, directory.lastIndexOf('/', directory.length - 2) + 1);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  return prefixes;
}

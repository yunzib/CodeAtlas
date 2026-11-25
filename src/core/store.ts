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
import type {
  ExtractedSymbol,
  FileMeta,
  FileRecord,
  IndexStats,
  ModuleInfo,
  SearchOptions,
  SymbolRecord,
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

/** 数据库行 / Untyped row returned by sql.js. */
type Row = Record<string, unknown>;

/** SQLite 索引存储 / SQLite-backed index store. */
export class SqliteStore {
  private readonly db: Database;

  private constructor(
    db: Database,
    private readonly dbPath: string | undefined,
    private readonly schemaVersion: number,
    private readonly grammarVersion: string,
  ) {
    this.db = db;
  }

  /**
   * 打开或创建索引数据库。schema/grammar 版本不匹配时重建空库。
   * Open or create the index database, rebuilding an empty one on version mismatch.
   *
   * sql.js 会把整个数据库读入内存，因此这里不做增量迁移：版本不符时直接丢弃旧库，
   * 让下一次全量索引重建，避免为一次性升级编写易错的迁移代码。
   * sql.js loads the whole database into memory, so version mismatch rebuilds instead of migrating.
   *
   * @param options WASM 路径、版本与可选的落盘路径 / WASM path, versions, optional file path.
   * @returns 已完成 schema 初始化的存储实例 / Store with an initialized schema.
   * @throws 当 SQLite WASM 无法初始化时抛出 / If the SQLite WASM cannot initialize.
   */
  static async open(options: StoreOpenOptions): Promise<SqliteStore> {
    const SQL = await initSqlJs({ locateFile: () => options.wasmPath });
    let db: Database | undefined;
    let loaded = false;

    if (options.dbPath) {
      try {
        const bytes = await fs.readFile(options.dbPath);
        db = new SQL.Database(new Uint8Array(bytes));
        loaded = true;
      } catch {
        db = undefined;
      }
    }
    db ??= new SQL.Database();

    const store = new SqliteStore(db, options.dbPath, options.schemaVersion, options.grammarVersion);
    if (loaded && !store.isCompatible()) {
      db.close();
      const fresh = new SQL.Database();
      return new SqliteStore(fresh, options.dbPath, options.schemaVersion, options.grammarVersion).initialize();
    }
    return store.initialize();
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
        scope TEXT NOT NULL DEFAULT '',
        module_name TEXT NOT NULL DEFAULT '',
        conditional INTEGER NOT NULL DEFAULT 0,
        conditional_expr TEXT NOT NULL DEFAULT '',
        is_export INTEGER NOT NULL DEFAULT 0,
        signature TEXT NOT NULL DEFAULT '',
        condition_score INTEGER NOT NULL DEFAULT 0,
        search_text TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id);
      CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
      CREATE INDEX IF NOT EXISTS idx_symbols_qualified ON symbols(qualified_name);
      CREATE INDEX IF NOT EXISTS idx_symbols_module ON symbols(module_name);

      CREATE TABLE IF NOT EXISTS file_imports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        module_name TEXT NOT NULL,
        UNIQUE(file_id, module_name)
      );

      CREATE INDEX IF NOT EXISTS idx_file_imports_module ON file_imports(module_name);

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

      // 预编译一次、复用绑定，避免为每个符号重复解析 SQL；
      // 大文件可能有上千个符号，这个差异在磁盘索引时会被放大。
      const insert = this.db.prepare(
        `INSERT INTO symbols(
          file_id, name, qualified_name, kind, role, line, character, end_line, end_character,
          scope, module_name, conditional, conditional_expr, is_export, signature, condition_score, search_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
            symbol.scope,
            symbol.moduleName,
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
    const match = toFtsQuery(options.query);
    if (!match) {
      return [];
    }
    const limit = clampLimit(options.limit);
    const currentUri = options.currentUri ?? '';
    // bm25 权重：name 10、qualified_name 4、search_text 1；数值越大越重要。
    const rows = this.queryAll(
      `SELECT ${SYMBOL_COLUMNS}
       FROM symbols_fts
       JOIN symbols s ON s.id = symbols_fts.rowid
       JOIN files f ON f.id = s.file_id
       WHERE symbols_fts MATCH ?
       ORDER BY
         CASE WHEN s.name = ? THEN 0 ELSE 1 END,
         CASE WHEN f.uri = ? THEN 0 ELSE 1 END,
         s.conditional ASC,
         s.condition_score DESC,
         bm25(symbols_fts, 10.0, 4.0, 1.0)
       LIMIT ?`,
      [match, options.query.trim(), currentUri, limit],
    );
    return rows.map(mapSymbolRow);
  }

  /**
   * 名字定义查询：优先同文件、定义角色、无条件分支、距离近的候选。
   * Definition lookup preferring same file, definitions, unconditional branches, and proximity.
   *
   * 精确匹配失败时回退到 FTS 前缀搜索，支持用户只记得名字片段的情况；
   * 回退是有意的，否则跳转会因大小写或前缀输入直接返回空。
   * Falls back to prefix search so partial input still yields candidates.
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
    const kindFilter = kinds ? ` AND s.kind IN (${kinds.map(() => '?').join(',')})` : '';
    const rows = this.queryAll(
      `SELECT ${SYMBOL_COLUMNS}
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       WHERE s.name = ? COLLATE NOCASE${kindFilter}
       ORDER BY
         CASE WHEN s.role = 'definition' THEN 0 ELSE 1 END,
         CASE WHEN f.uri = ? THEN 0 ELSE 1 END,
         s.conditional ASC,
         s.condition_score DESC,
         ABS(s.line - ?) ASC
       LIMIT ?`,
      [name, ...(kinds ?? []), currentUri, currentLine, limit],
    );
    if (rows.length > 0) {
      return rows.map(mapSymbolRow);
    }
    // 有明确语法种类时不做前缀回退，避免把同名变量当作类型返回。
    return kinds ? [] : this.search(options);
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
       WHERE s.module_name IN (${placeholders}) AND s.is_export = 1
         AND s.kind NOT IN ('field', 'method', 'enumerator')
       ORDER BY s.module_name ASC, s.name ASC, s.line ASC
       LIMIT ?`,
      [...names, clampLimit(limit)],
    ).map(mapSymbolRow);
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
  stats(): IndexStats {    const files = Number(this.queryOne('SELECT COUNT(*) AS count FROM files')?.count ?? 0);
    const symbols = Number(this.queryOne('SELECT COUNT(*) AS count FROM symbols')?.count ?? 0);
    return { files, symbols };
  }

  /**
   * 导出并原子写入数据库文件。
   * Export and atomically write the database file.
   *
   * sql.js 是内存数据库，只有 export() 才能得到完整字节；先写临时文件再 rename，
   * 避免写入中途崩溃留下半截数据库。没有 `dbPath` 时是纯内存模式，直接跳过。
   * Write to a temp file then rename so a crash cannot leave a truncated database.
   */
  async save(): Promise<void> {
    if (!this.dbPath) {
      return;
    }
    await fs.mkdir(path.dirname(this.dbPath), { recursive: true });
    const data = this.db.export();
    const temporary = `${this.dbPath}.tmp`;
    await fs.writeFile(temporary, Buffer.from(data));
    await fs.rm(this.dbPath, { force: true });
    await fs.rename(temporary, this.dbPath);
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
    const statement = this.db.prepare(sql);
    try {
      statement.bind(params);
      const rows: Row[] = [];
      while (statement.step()) {
        rows.push(statement.getAsObject() as Row);
      }
      return rows;
    } finally {
      statement.free();
    }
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
  s.scope AS scope, s.module_name AS moduleName, s.conditional AS conditional,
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
    scope: String(row.scope ?? ''),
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

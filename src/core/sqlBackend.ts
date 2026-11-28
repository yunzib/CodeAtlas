/**
 * @file SQL 后端抽象：优先使用 Node 内置 node:sqlite，失败时回退 sql.js。
 * SQL backend abstraction preferring Node's built-in node:sqlite, with a sql.js fallback.
 *
 * 职责 / Responsibilities:
 * - 为 SqliteStore 提供统一的 exec/run/query/prepare/close 接口。
 * - node:sqlite 是磁盘库，提交即落盘；sql.js 仍是整库内存 + export。
 * - 启动时探测 node:sqlite 与 FTS5；不可用时无缝回退。
 *
 * 边界 / Boundaries:
 * - 不实现业务查询；SQL 语句仍由 SqliteStore 持有。
 * - node:sqlite 在旧 Node（VS Code）中不存在，必须允许回退。
 */

import type { Database as SqlJsDatabase } from 'fts5-sql-bundle';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

/** CodeAtlas 数据库 meta 中的存储类型值 / Store-kind meta value. */
export const STORE_KIND = 'codeatlas-index';

/** SQL 查询返回的通用行 / Generic row returned by the backend. */
export type SqlRow = Record<string, unknown>;

/** 预编译语句 / Prepared statement wrapper. */
export interface SqlPreparedStatement {
  /** 执行一次 / Execute once with positional parameters. */
  run(params: unknown[]): void;
  /** 释放资源；node:sqlite 无显式释放，空实现 / Release resources; no-op for node:sqlite. */
  free(): void;
}

/** 存储层依赖的最小 SQL 后端接口 / Minimal SQL backend used by the store. */
export interface SqlBackend {
  /** 后端名称，用于健康度展示 / Backend name for the health report. */
  readonly kind: 'node:sqlite' | 'sql.js';
  /** 是否直接持久化（false 时需要 export 落盘）/ Whether writes go directly to disk. */
  readonly persistent: boolean;
  exec(sql: string): void;
  run(sql: string, params?: unknown[]): void;
  queryAll(sql: string, params?: unknown[]): SqlRow[];
  prepare(sql: string): SqlPreparedStatement;
  /** sql.js 返回整库字节；node:sqlite 返回 undefined / Full DB bytes for sql.js only. */
  exportBytes(): Uint8Array | undefined;
  /** node:sqlite：把 WAL 合并回主库；sql.js：空实现 / WAL checkpoint for node:sqlite. */
  checkpoint(): void;
  close(): void;
}

/** sql.js 适配器：保持现有整库内存模型 / Adapter preserving the sql.js in-memory model. */
export class SqlJsBackend implements SqlBackend {
  /** 后端标识 / Backend identifier. */
  readonly kind = 'sql.js' as const;
  /** 内存库不直接落盘 / In-memory backend does not persist directly. */
  readonly persistent = false;

  /**
   * 包装 sql.js 数据库。
   * Wrap a sql.js database.
   *
   * @param db sql.js 数据库 / sql.js database.
   */
  constructor(private readonly db: SqlJsDatabase) {}

  /**
   * 执行多条 SQL。
   * Execute one or more SQL statements.
   *
   * @param sql SQL 文本 / SQL text.
   */
  exec(sql: string): void {
    this.db.exec(sql);
  }

  /**
   * 执行单条 SQL。
   * Execute one SQL statement.
   *
   * @param sql SQL 文本 / SQL text.
   * @param params 位置参数 / Positional parameters.
   */
  run(sql: string, params: unknown[] = []): void {
    this.db.run(sql, params);
  }

  /**
   * 查询多行。
   * Query multiple rows.
   *
   * @param sql SQL 文本 / SQL text.
   * @param params 位置参数 / Positional parameters.
   * @returns 行对象 / Row objects.
   */
  queryAll(sql: string, params: unknown[] = []): SqlRow[] {
    const statement = this.db.prepare(sql);
    try {
      statement.bind(params);
      const rows: SqlRow[] = [];
      while (statement.step()) {
        rows.push(statement.getAsObject() as SqlRow);
      }
      return rows;
    } finally {
      statement.free();
    }
  }

  /**
   * 预编译一条 SQL。
   * Prepare one SQL statement.
   *
   * @param sql SQL 文本 / SQL text.
   * @returns 可重复执行的语句 / Reusable prepared statement.
   */
  prepare(sql: string): SqlPreparedStatement {
    const statement = this.db.prepare(sql);
    return {
      run: (params) => statement.run(params),
      free: () => statement.free(),
    };
  }

  /**
   * 导出整库字节。
   * Export the whole database.
   *
   * @returns 数据库字节 / Database bytes.
   */
  exportBytes(): Uint8Array {
    return this.db.export();
  }

  /** 内存库无需 checkpoint / In-memory databases need no checkpoint. */
  checkpoint(): void {
    // 内存库无需 checkpoint。
  }

  /** 关闭数据库 / Close the database. */
  close(): void {
    this.db.close();
  }
}

/** node:sqlite 适配器：磁盘库、WAL、提交即落盘 / Disk-backed adapter using node:sqlite. */
export class NodeSqliteBackend implements SqlBackend {
  /** 后端标识 / Backend identifier. */
  readonly kind = 'node:sqlite' as const;
  /** 磁盘库提交即落盘 / Disk-backed writes persist on commit. */
  readonly persistent = true;

  /**
   * 包装 node:sqlite 数据库。
   * Wrap a node:sqlite database.
   *
   * @param db DatabaseSync 实例 / DatabaseSync instance.
   */
  constructor(private readonly db: DatabaseSync) {}

  /**
   * 执行多条 SQL。
   * Execute one or more SQL statements.
   *
   * @param sql SQL 文本 / SQL text.
   */
  exec(sql: string): void {
    this.db.exec(sql);
  }

  /**
   * 执行单条 SQL。
   * Execute one SQL statement.
   *
   * @param sql SQL 文本 / SQL text.
   * @param params 位置参数 / Positional parameters.
   */
  run(sql: string, params: unknown[] = []): void {
    const statement = this.db.prepare(sql);
    statement.run(...(params as SQLInputValue[]));
  }

  /**
   * 查询多行。
   * Query multiple rows.
   *
   * @param sql SQL 文本 / SQL text.
   * @param params 位置参数 / Positional parameters.
   * @returns 行对象 / Row objects.
   */
  queryAll(sql: string, params: unknown[] = []): SqlRow[] {
    const statement = this.db.prepare(sql);
    return statement.all(...(params as SQLInputValue[])) as SqlRow[];
  }

  /**
   * 预编译一条 SQL。
   * Prepare one SQL statement.
   *
   * @param sql SQL 文本 / SQL text.
   * @returns 可重复执行的语句 / Reusable prepared statement.
   */
  prepare(sql: string): SqlPreparedStatement {
    const statement = this.db.prepare(sql);
    return {
      run: (params) => statement.run(...(params as SQLInputValue[])),
      // StatementSync 由 GC 管理；保持接口与 sql.js 一致。
      free: () => undefined,
    };
  }

  /** 磁盘库不需要整库导出 / Disk-backed stores need no full export. */
  exportBytes(): undefined {
    return undefined;
  }

  /** 把 WAL 合并回主库 / Merge WAL back into the main database. */
  checkpoint(): void {
    try {
      // 保证 sql.js 回退/备份看到完整数据。
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // 只读库或 WAL 不可用时忽略；数据仍在主库/WAL 中。
    }
  }

  /** 先 checkpoint 再关闭 / Checkpoint then close. */
  close(): void {
    try {
      this.checkpoint();
    } finally {
      this.db.close();
    }
  }
}

/**
 * 创建 node:sqlite 后端。
 * Create a node:sqlite backend when the runtime supports it and FTS5 is enabled.
 *
 * 通过动态 require 避免旧 Node 在模块加载阶段失败；环境变量
 * `CODEATLAS_SQL_BACKEND=sqljs` 可强制回退，供测试/排障使用。
 * Dynamic require keeps older Node runtimes loadable; env var forces the fallback.
 *
 * @param dbPath 数据库文件路径；省略时为内存库 / Database path, omitted for in-memory.
 * @returns 可用后端；不可用时 undefined / Backend, or undefined when unavailable.
 */
export function createNodeSqliteBackend(dbPath: string | undefined): SqlBackend | undefined {
  if (process.env.CODEATLAS_SQL_BACKEND === 'sqljs') {
    return undefined;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sqlite = require('node:sqlite') as typeof import('node:sqlite');
    const db = new sqlite.DatabaseSync(dbPath ?? ':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON');
      // WAL 提升批量写入性能；不支持时保留默认 journal，不影响可用性。
      try {
        db.exec('PRAGMA journal_mode = WAL');
        db.exec('PRAGMA synchronous = NORMAL');
        // 32 MB 页缓存：比 sql.js 整库驻留低得多，同时避免大库写入时频繁换页。
        db.exec('PRAGMA cache_size = -32768');
        db.exec('PRAGMA temp_store = MEMORY');
        // 降低自动 checkpoint 频率，批量写入期间少做整段合并。
        db.exec('PRAGMA wal_autocheckpoint = 4000');
      } catch {
        // 网络盘/只读库可能不接受 WAL；继续使用默认模式。
      }
      // 验证 FTS5；不可用时回退 sql.js。
      db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS temp.codeatlas_fts5_probe USING fts5(x)');
      db.exec('DROP TABLE temp.codeatlas_fts5_probe');
    } catch {
      db.close();
      return undefined;
    }
    return new NodeSqliteBackend(db);
  } catch {
    return undefined;
  }
}

/**
 * 只读探测数据库是否由 CodeAtlas 创建。
 * Read-only probe for CodeAtlas ownership metadata.
 *
 * 用 node:sqlite 的 `readOnly` 连接查询 `meta`，不打开写连接，也不会切换
 * journal 模式。运行时没有 node:sqlite、强制 sqljs 或探测失败时返回
 * undefined，由调用方改用 sql.js 只读加载后再判断。
 * Uses a read-only node:sqlite connection and never opens a writable one.
 * Returns undefined when unavailable, so the caller can inspect via sql.js.
 *
 * @param dbPath 数据库路径 / Database path.
 * @returns 已确认归属时为 true/false；无法探测时为 undefined / Ownership or unavailable.
 */
export function probeNodeSqliteOwnership(dbPath: string): boolean | undefined {
  if (process.env.CODEATLAS_SQL_BACKEND === 'sqljs') {
    return undefined;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sqlite = require('node:sqlite') as typeof import('node:sqlite');
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const meta = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
        .all() as Array<{ name?: string }>;
      if (meta.length === 0) {
        return false;
      }
      const rows = db
        .prepare(
          "SELECT key, value FROM meta WHERE key IN ('store_kind', 'schema_version', 'grammar_version', 'created_at')",
        )
        .all() as Array<{ key?: string; value?: string }>;
      const values = new Map(
        rows.map((row) => [String(row.key ?? ''), String(row.value ?? '')]),
      );
      if (values.get('store_kind') === STORE_KIND) {
        return true;
      }
      return (
        values.has('schema_version') &&
        values.has('grammar_version') &&
        values.has('created_at')
      );
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * @file 项目配置文件解析：读取 `.vscode/codeatlas.json` 的纯数据部分。
 * Project config parser for the data fields of `.vscode/codeatlas.json`.
 *
 * 职责 / Responsibilities:
 * - 校验并规范化 include/exclude/includePaths/defines/maxFileSizeKB/cacheDir/dialect。
 * - 对非法 JSON 或错误类型返回空配置，不阻塞索引。
 *
 * 边界 / Boundaries:
 * - 不读取文件、不依赖 vscode；文件定位由扩展层完成。
 * - 不处理 VS Code 设置合并或重索引。
 */

import path from 'node:path';
import { normalizeDialectMode } from './dialect/presets';
import type { DialectMode } from './dialect/types';

/** 项目配置文件字段 / Project config file fields. */
export interface ProjectConfig {
  /**
   * 工作区**外**额外要扫描的目录/文件。
   * Extra directories/files outside the workspace.
   *
   * 工作区本身默认全扫；缩小工作区范围请用 `exclude`。
   * The workspace is scanned by default; use `exclude` to narrow it.
   */
  include?: string[];
  /** 工作区内排除 glob / Workspace exclusion globs. */
  exclude?: string[];
  /** `include` 的兼容别名，同为外部扫描根 / Alias for external roots, kept for compatibility. */
  includePaths?: string[];
  /** 条件分支排序宏 / Macros used for conditional ranking. */
  defines?: string[];
  /** 单文件大小上限 / Per-file size cap. */
  maxFileSizeKB?: number;
  /** 解析 Worker 线程数；默认 1，按 CPU/内存夹紧 / Parse worker threads. */
  parseWorkersThread?: number;
  /**
   * 源码树方言；缺省为 `auto`，按文件所在源码树识别。
   * Source-tree dialect; `auto` by default, detected per file.
   */
  dialect?: DialectMode;
  /**
   * 目标架构名；留空时从文件路径的 `/arch/<name>/` 推断。
   * Target architecture; inferred from the file's `/arch/<name>/` segment when empty.
   */
  arch?: string;
  /**
   * 用户追加的透明宏；`name` 只遮宏名，`name(...)` 连同括号参数。
   * Extra transparent macros; `name` or `name(...)`.
   */
  transparentMacros?: string[];
  /**
   * 索引库所在目录（不是文件路径）。
   * Directory that holds the index database(s), not a file path.
   *
   * 相对路径按第一个工作区根目录解析；绝对路径直接使用。留空时保持
   * `<workspace>/.vscode/cache/codeatlas/`。目录内当前使用 `index.db`，
   * 未来拆分多个库文件时无需改配置。
   * Relative to the first workspace root; empty keeps the default directory.
   */
  cacheDir?: string;
}

/**
 * 解析项目配置文本。
 * Parse project config text.
 *
 * @param text JSON 文本 / JSON text.
 * @returns 规范化后的配置；非法输入返回空对象 / Normalized config, {} on invalid input.
 */
export function parseProjectConfig(text: string): ProjectConfig {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {};
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {};
  }

  const record = data as Record<string, unknown>;
  const config: ProjectConfig = {};
  const include = stringArray(record.include);
  const exclude = stringArray(record.exclude ?? record.excludeDirs);
  const includePaths = stringArray(record.includePaths);
  const defines = stringArray(record.defines);
  if (include) {
    config.include = include;
  }
  if (exclude) {
    config.exclude = exclude;
  }
  if (includePaths) {
    config.includePaths = includePaths;
  }
  if (defines) {
    config.defines = defines;
  }
  if (typeof record.maxFileSizeKB === 'number' && record.maxFileSizeKB > 0) {
    config.maxFileSizeKB = record.maxFileSizeKB;
  }
  if (typeof record.cacheDir === 'string' && record.cacheDir.trim()) {
    config.cacheDir = record.cacheDir.trim();
  }
  if (
    typeof record.parseWorkersThread === 'number' &&
    Number.isFinite(record.parseWorkersThread) &&
    record.parseWorkersThread > 0
  ) {
    config.parseWorkersThread = Math.floor(record.parseWorkersThread);
  }
  if (typeof record.dialect === 'string') {
    // 非法值回落到 auto，和缺省行为一致。
    config.dialect = normalizeDialectMode(record.dialect);
  }
  if (typeof record.arch === 'string' && record.arch.trim()) {
    config.arch = record.arch.trim();
  }
  const transparentMacros = stringArray(record.transparentMacros);
  if (transparentMacros) {
    config.transparentMacros = transparentMacros;
  }
  return config;
}

/**
 * 解析索引目录配置。
 * Resolve the configured index directory.
 *
 * 只接受目录：相对路径按第一个工作区根目录解析，绝对路径原样使用；
 * 未配置或没有工作区时使用默认目录。数据库文件名仍由索引器决定，
 * 这样未来拆成多个库文件时无需改配置。
 * Relative paths resolve against the first workspace root; the file name stays internal.
 *
 * @param configured 项目配置中的 `cacheDir` / Configured `cacheDir`.
 * @param workspaceRoot 第一个工作区根目录 / First workspace root.
 * @param fallback 默认目录 / Default directory.
 * @returns 绝对目录路径 / Absolute directory path.
 */
export function resolveProjectCacheDir(
  configured: string | undefined,
  workspaceRoot: string | undefined,
  fallback: string,
): string {
  const value = configured?.trim();
  if (!value) {
    return fallback;
  }
  if (path.isAbsolute(value)) {
    return path.resolve(value);
  }
  if (!workspaceRoot) {
    return fallback;
  }
  return path.resolve(workspaceRoot, value);
}

/** 规范化为非空字符串数组 / Normalize to a non-empty string array. */
function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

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

/** 一条 include 根配置 / One include-root entry. */
export interface IncludeEntry {
  /** 目录路径 / Directory path. */
  path: string;
  /**
   * 是否参与全量扫描；默认 true。false 表示只用于解析与按需索引。
   * Whether this root is scanned; false keeps it resolve-only.
   */
  scan?: boolean;
}

/** 用户配置中的 include 条目：字符串或对象 / String or object include entry. */
export type IncludeEntryConfig = string | IncludeEntry;

/** 规范化后的 include 条目 / Normalized include entry. */
export interface NormalizedIncludeEntry {
  path: string;
  scan: boolean;
}

/** 项目配置文件字段 / Project config file fields. */
export interface ProjectConfig {
  /**
   * 工作区**外**额外 include 根；字符串默认扫描，`{ path, scan: false }` 只解析。
   * Extra include roots; strings are scanned, `scan: false` keeps them resolve-only.
   *
   * 工作区本身默认全扫；缩小工作区范围请用 `exclude`。
   * The workspace is scanned by default; use `exclude` to narrow it.
   */
  include?: IncludeEntryConfig[];
  /** 工作区内排除 glob / Workspace exclusion globs. */
  exclude?: string[];
  /** `include` 的兼容别名，同为外部 include 根 / Alias for external include roots. */
  includePaths?: IncludeEntryConfig[];
  /**
   * 模块名 → 模块源文件；用于 `import std;` 或工作区外模块。
   * Module name to module source file, used by `import std;` and external modules.
   */
  modules?: Record<string, string>;
  /**
   * F12 兜底向下查找的 include 层数；0 关闭，默认 2。
   * Include-closure depth for the definition fallback; 0 disables it.
   */
  resolveDepth?: number;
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
  const include = normalizeIncludeEntries(record.include);
  const exclude = stringArray(record.exclude ?? record.excludeDirs);
  const includePaths = normalizeIncludeEntries(record.includePaths);
  const modules = normalizeModuleMap(record.modules);
  const defines = stringArray(record.defines);
  if (include.length > 0) {
    config.include = include;
  }
  if (exclude) {
    config.exclude = exclude;
  }
  if (includePaths.length > 0) {
    config.includePaths = includePaths;
  }
  if (modules) {
    config.modules = modules;
  }
  if (
    typeof record.resolveDepth === 'number' &&
    Number.isFinite(record.resolveDepth) &&
    record.resolveDepth >= 0
  ) {
    config.resolveDepth = Math.min(3, Math.floor(record.resolveDepth));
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

/**
 * 规范化 include 条目：字符串默认扫描，对象可关闭扫描。
 * Normalize include entries; strings scan by default, objects may disable it.
 *
 * 同一路径同时出现扫描与非扫描时保留扫描，避免用户误配导致文件缺失。
 * A scan=true entry wins over scan=false for the same path.
 *
 * @param value 原始配置值 / Raw configured value.
 * @returns 去重后的规范化条目 / De-duplicated normalized entries.
 */
export function normalizeIncludeEntries(value: unknown): NormalizedIncludeEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: NormalizedIncludeEntry[] = [];
  const indexes = new Map<string, number>();
  for (const item of value) {
    let rawPath = '';
    let scan = true;
    if (typeof item === 'string') {
      rawPath = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as Record<string, unknown>;
      if (typeof entry.path === 'string') {
        rawPath = entry.path;
      }
      if (typeof entry.scan === 'boolean') {
        scan = entry.scan;
      }
    }
    const trimmed = rawPath.trim();
    if (!trimmed) {
      continue;
    }
    const normalized = path.normalize(trimmed);
    const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const existing = indexes.get(key);
    if (existing !== undefined) {
      if (scan && !entries[existing]!.scan) {
        entries[existing]!.scan = true;
      }
      continue;
    }
    indexes.set(key, entries.length);
    entries.push({ path: trimmed, scan });
  }
  return entries;
}

/**
 * 规范化模块映射；空名/空路径/非字符串条目忽略。
 * Normalize the module map; invalid entries are ignored.
 *
 * @param value 原始配置值 / Raw configured value.
 * @returns 模块名到路径的映射；没有有效条目时为 undefined / Map, or undefined.
 */
export function normalizeModuleMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const modules: Record<string, string> = {};
  for (const [rawName, rawPath] of Object.entries(value as Record<string, unknown>)) {
    if (typeof rawPath !== 'string') {
      continue;
    }
    const name = rawName.trim();
    const target = rawPath.trim();
    if (name && target) {
      modules[name] = target;
    }
  }
  return Object.keys(modules).length > 0 ? modules : undefined;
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

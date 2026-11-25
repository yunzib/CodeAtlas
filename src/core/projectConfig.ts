/**
 * @file 项目配置文件解析：读取 `.vscode/codeatlas.json` 的纯数据部分。
 * Project config parser for the data fields of `.vscode/codeatlas.json`.
 *
 * 职责 / Responsibilities:
 * - 校验并规范化 include/exclude/includePaths/defines/maxFileSizeKB。
 * - 对非法 JSON 或错误类型返回空配置，不阻塞索引。
 *
 * 边界 / Boundaries:
 * - 不读取文件、不依赖 vscode；文件定位由扩展层完成。
 * - 不处理 VS Code 设置合并或重索引。
 */

/** 项目配置文件字段 / Project config file fields. */
export interface ProjectConfig {
  /** 仅扫描这些工作区相对路径 / Workspace-relative scan restrictions. */
  include?: string[];
  /** 额外排除 glob / Additional exclusion globs. */
  exclude?: string[];
  /** 额外扫描根 / Additional scan roots. */
  includePaths?: string[];
  /** 条件分支排序宏 / Macros used for conditional ranking. */
  defines?: string[];
  /** 单文件大小上限 / Per-file size cap. */
  maxFileSizeKB?: number;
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
  return config;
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

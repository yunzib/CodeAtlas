/**
 * @file 诊断模块类型：问题模型、规则协议与配置。
 * Diagnostics types: issue model, rule contract, and configuration.
 *
 * 职责 / Responsibilities:
 * - 定义与 vscode 解耦的 DiagnosticIssue、DiagnosticRule、DiagnosticIndexView。
 * - 提供默认规则开关与配置归一化，供 Worker 与扩展层共用。
 *
 * 边界 / Boundaries:
 * - 不导入 vscode，不访问 SQLite，不加载 Tree-sitter。
 * - 规则只产出纯数据，发布由扩展层负责。
 */

import type { SyntaxSnapshot } from '../syntax';
import type { DocumentDirectives, FileRecord, IncludeResolution } from '../types';

/** 诊断严重级别 / Diagnostic severity. */
export type DiagnosticSeverity = 'error' | 'warning' | 'info';

/** 诊断来源：语法或索引一致性 / Diagnostic origin: syntax or index consistency. */
export type DiagnosticSource = 'syntax' | 'index';

/**
 * 一条诊断问题。
 * One diagnostic issue.
 *
 * 位置为 0-based，与 Tree-sitter/VS Code 转换层一致；`code` 使用规则 id，
 * 便于用户按规则过滤和关闭。
 * Positions are 0-based; `code` is the rule id for filtering.
 */
export interface DiagnosticIssue {
  /** 规则 id / Rule id. */
  code: string;
  /** 面向用户的消息 / User-facing message. */
  message: string;
  /** 严重级别 / Severity. */
  severity: DiagnosticSeverity;
  /** 起始行 / Start line. */
  line: number;
  /** 起始列 / Start column. */
  character: number;
  /** 结束行 / End line. */
  endLine: number;
  /** 结束列 / End column. */
  endCharacter: number;
  /** 来源分类 / Source category. */
  source: DiagnosticSource;
  /** 可选结构化数据，供未来 quick fix / Optional data for future quick fixes. */
  data?: Record<string, string | number | boolean>;
}

/** 默认文件级诊断上限 / Default per-file diagnostic cap. */
export const DEFAULT_MAX_DIAGNOSTICS_PER_FILE = 50;

/** 配置允许的最大诊断上限 / Maximum configurable diagnostic cap. */
export const MAX_DIAGNOSTICS_PER_FILE = 500;

/** 默认规则开关；未知规则默认关闭 / Default rule switches; unknown rules stay off. */
export const DEFAULT_DIAGNOSTIC_RULES: Readonly<Record<string, boolean>> = {
  'syntax-error': true,
  'unindexed-file': true,
  'unresolved-include': true,
  'unresolved-import': true,
};

/**
 * 默认规则严重级别。
 * Default severity per rule.
 *
 * 规则本身仍声明 `defaultSeverity`；这里用于配置归一化，保证扩展层与 Worker
 * 在缺省设置下得到一致结果。
 * Used during config normalization so host and worker agree on defaults.
 */
export const DEFAULT_DIAGNOSTIC_SEVERITIES: Readonly<
  Record<string, DiagnosticSeverity>
> = {
  'syntax-error': 'error',
  'unindexed-file': 'info',
  'unresolved-include': 'warning',
  'unresolved-import': 'info',
};

/**
 * 诊断配置。
 * Diagnostics configuration.
 */
export interface DiagnosticsConfig {
  /** 是否启用诊断 / Whether diagnostics are enabled. */
  enabled: boolean;
  /** 每文件最多问题数 / Maximum issues per file. */
  maxPerFile: number;
  /** 规则开关 / Per-rule switches. */
  rules: Record<string, boolean>;
  /** 规则严重级别覆盖 / Per-rule severity overrides. */
  severity: Record<string, DiagnosticSeverity>;
}

/** 一次文件诊断请求 / One file-diagnostics request. */
export interface DiagnosticsRequest {
  /** 文件绝对路径 / Absolute file path. */
  path: string;
  /** 当前文档文本 / Current document text. */
  text: string;
  /** VS Code 文档版本 / VS Code document version. */
  version: number;
  /** 生效配置 / Effective configuration. */
  config: DiagnosticsConfig;
  /** 是否执行 L2 索引规则 / Whether to run L2 index rules. */
  includeIndexRules: boolean;
}

/**
 * 诊断可用的有界索引查询。
 * Bounded index queries available to diagnostic rules.
 *
 * 不暴露 SqliteStore 或 listFiles，避免规则误加载全量符号/文件。
 * Deliberately excludes the store and listFiles to keep rules bounded.
 */
export interface DiagnosticIndexView {
  /** 读取单个文件记录 / Read one file record. */
  getFile(uri: string): FileRecord | undefined;
  /** 文件是否被 exclude 忽略 / Whether the file is excluded. */
  isIgnored(filePath: string): boolean;
  /** 模块名是否已有索引文件 / Whether a module has indexed files. */
  hasModule(name: string): boolean;
  /** 解析 include，诊断模式禁止后台索引 / Resolve an include without background indexing. */
  resolveInclude(filePath: string, name: string, quoted: boolean): Promise<IncludeResolution>;
}

/**
 * 规则执行上下文。
 * Context passed to one diagnostic rule.
 */
export interface DiagnosticRuleContext {
  /** 规范文件 URI / Canonical file URI. */
  uri: string;
  /** 文件绝对路径 / Absolute file path. */
  filePath: string;
  /** 当前文档文本 / Current document text. */
  text: string;
  /** 同一次解析的语法快照 / Syntax snapshot from the same parse. */
  snapshot: SyntaxSnapshot;
  /** include/import/module 指令 / Include, import, and module directives. */
  directives: DocumentDirectives;
  /** 有界索引查询 / Bounded index queries. */
  index: DiagnosticIndexView;
  /** 生效配置 / Effective configuration. */
  config: DiagnosticsConfig;
}

/**
 * 一条诊断规则。
 * One diagnostic rule.
 */
export interface DiagnosticRule {
  /** 规则 id / Rule id. */
  id: string;
  /** 作用域；首期只执行 file / Scope; only file rules run in this phase. */
  scope: 'file' | 'workspace';
  /** 默认严重级别 / Default severity. */
  defaultSeverity: DiagnosticSeverity;
  /**
   * 执行规则。
   * Run the rule.
   *
   * @param context 规则上下文 / Rule context.
   * @returns 问题列表 / Issues.
   */
  run(context: DiagnosticRuleContext): DiagnosticIssue[] | Promise<DiagnosticIssue[]>;
}

/**
 * 归一化外部传入的诊断配置。
 * Normalize an externally supplied diagnostics configuration.
 *
 * Worker RPC 的 params 是 unknown；这里集中校验布尔值、上限与规则表，
 * 避免各规则重复处理脏数据。
 * Centralizes validation for unknown RPC params.
 *
 * @param value 原始配置 / Raw configuration.
 * @returns 可安全使用的配置 / Safe configuration.
 */
export function normalizeDiagnosticsConfig(value: unknown): DiagnosticsConfig {
  const candidate =
    typeof value === 'object' && value !== null ? (value as Partial<DiagnosticsConfig>) : {};
  const rawMax = typeof candidate.maxPerFile === 'number' ? candidate.maxPerFile : NaN;
  const maxPerFile = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(MAX_DIAGNOSTICS_PER_FILE, Math.floor(rawMax)))
    : DEFAULT_MAX_DIAGNOSTICS_PER_FILE;
  const rules: Record<string, boolean> = { ...DEFAULT_DIAGNOSTIC_RULES };
  if (typeof candidate.rules === 'object' && candidate.rules !== null) {
    for (const [id, enabled] of Object.entries(candidate.rules)) {
      if (typeof enabled === 'boolean' && id in DEFAULT_DIAGNOSTIC_RULES) {
        rules[id] = enabled;
      }
    }
  }
  const severity: Record<string, DiagnosticSeverity> = {
    ...DEFAULT_DIAGNOSTIC_SEVERITIES,
  };
  if (typeof candidate.severity === 'object' && candidate.severity !== null) {
    for (const [id, value] of Object.entries(candidate.severity)) {
      if (
        id in DEFAULT_DIAGNOSTIC_SEVERITIES &&
        (value === 'error' || value === 'warning' || value === 'info')
      ) {
        severity[id] = value;
      }
    }
  }
  return {
    enabled: candidate.enabled !== false,
    maxPerFile,
    rules,
    severity,
  };
}

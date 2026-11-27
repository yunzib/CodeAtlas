/**
 * @file 诊断规则注册表：执行文件级规则并合并结果。
 * Diagnostic rule registry that runs file-scope rules and merges results.
 *
 * 职责 / Responsibilities:
 * - 维护首期规则表，按配置开关与执行层级筛选。
 * - 单条规则失败不影响其他规则；统一排序并执行每文件上限。
 *
 * 边界 / Boundaries:
 * - 不发布 VS Code 诊断，不访问 vscode。
 * - 工作区级规则不在首期执行。
 */

import type {
  DiagnosticIssue,
  DiagnosticRule,
  DiagnosticRuleContext,
} from './types';
import { syntaxErrorRule } from './rules/syntaxError';
import { unindexedFileRule } from './rules/unindexedFile';
import { unresolvedIncludeRule } from './rules/unresolvedInclude';
import { unresolvedImportRule } from './rules/unresolvedImport';

/** 首期文件级规则 / First-phase file-scope rules. */
const FILE_RULES: readonly DiagnosticRule[] = [
  syntaxErrorRule,
  unindexedFileRule,
  unresolvedIncludeRule,
  unresolvedImportRule,
];

/**
 * 执行当前文档的诊断规则。
 * Run diagnostics rules for the current document.
 *
 * `includeIndexRules=false` 只跑语法规则，用于输入过程中的实时 L1；
 * 保存后传 true，才执行 include/import/未索引等 L2 规则。
 * `includeIndexRules=false` runs syntax-only rules for live L1 feedback.
 *
 * @param context 规则上下文 / Rule context.
 * @param includeIndexRules 是否执行 L2 索引规则 / Whether to run index rules.
 * @returns 排序并截断后的问题 / Sorted and capped issues.
 */
export async function runFileDiagnostics(
  context: DiagnosticRuleContext,
  includeIndexRules: boolean,
): Promise<DiagnosticIssue[]> {
  if (!context.config.enabled) {
    return [];
  }
  // 排除目录不产生任何诊断（包括语法错误），与索引范围保持一致。
  if (context.index.isIgnored(context.filePath)) {
    return [];
  }

  const issues: DiagnosticIssue[] = [];
  for (const rule of FILE_RULES) {
    if (rule.scope !== 'file') {
      continue;
    }
    if (!includeIndexRules && rule.id !== 'syntax-error') {
      continue;
    }
    if (context.config.rules[rule.id] === false) {
      continue;
    }
    try {
      const produced = await rule.run(context);
      // 配置覆盖必须作用在规则结果上；规则内部仍保留自己的默认级别。
      const severity = context.config.severity[rule.id];
      issues.push(
        ...produced.map((issue) => (severity ? { ...issue, severity } : issue)),
      );
    } catch {
      // 单条规则失败不能让整个诊断请求失败；忽略该规则即可。
    }
  }

  issues.sort(
    (left, right) =>
      left.line - right.line ||
      left.character - right.character ||
      left.endLine - right.endLine ||
      left.endCharacter - right.endCharacter,
  );

  const max = context.config.maxPerFile;
  if (issues.length > max) {
    issues.length = max;
    issues.push({
      code: 'diagnostics-truncated',
      message: `Diagnostics truncated at ${max} issues; raise codeatlas.diagnostics.maxPerFile to see more.`,
      severity: 'info',
      line: 0,
      character: 0,
      endLine: 0,
      endCharacter: 0,
      source: 'index',
    });
  }
  return issues;
}

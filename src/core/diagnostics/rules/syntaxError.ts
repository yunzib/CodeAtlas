/**
 * @file L1 语法错误诊断规则。
 * L1 syntax-error diagnostic rule.
 *
 * 职责 / Responsibilities:
 * - 把 SyntaxSnapshot 中的 ERROR/MISSING 映射为统一 DiagnosticIssue。
 * - 让语法诊断也受 `codeatlas.diagnostics` 开关控制。
 *
 * 边界 / Boundaries:
 * - 不解析文本、不做跨文件分析。
 * - 消息沿用 Tree-sitter 的通用文案，不伪造精确错误。
 */

import type { DiagnosticIssue, DiagnosticRule } from '../types';

/**
 * 语法错误规则。
 * Syntax-error rule.
 */
export const syntaxErrorRule: DiagnosticRule = {
  id: 'syntax-error',
  scope: 'file',
  defaultSeverity: 'error',
  run(context): DiagnosticIssue[] {
    return context.snapshot.diagnostics.map((item) => ({
      code: 'syntax-error',
      message: item.message,
      severity: 'error',
      line: item.line,
      character: item.character,
      endLine: item.endLine,
      endCharacter: item.endCharacter,
      source: 'syntax',
    }));
  },
};

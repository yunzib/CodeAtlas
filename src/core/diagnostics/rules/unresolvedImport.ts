/**
 * @file import 未索引诊断规则。
 * Unresolved-import diagnostic rule.
 *
 * 职责 / Responsibilities:
 * - 对当前文件的具名模块 import 检查索引库，不存在时给出 Information。
 * - 跳过 std、header unit、模块分区与非项目模块名，避免无意义噪声。
 *
 * 边界 / Boundaries:
 * - 只查索引库，不扫描磁盘、不触发模块对端发现。
 * - “不在索引库”不等于“模块一定不存在”；消息提示可运行 Scan + Index。
 */

import { isProjectModuleName } from '../../modules';
import type { DiagnosticIssue, DiagnosticRule } from '../types';

/** 单次规则最多检查的 import 数 / Maximum imports checked per run. */
const MAX_IMPORTS = 100;

/**
 * import 未索引规则。
 * Unresolved-import rule.
 */
export const unresolvedImportRule: DiagnosticRule = {
  id: 'unresolved-import',
  scope: 'file',
  defaultSeverity: 'info',
  run(context): DiagnosticIssue[] {
    if (context.index.isIgnored(context.filePath)) {
      return [];
    }
    // 当前文件未索引时先由 unindexed-file 解释，避免每个 import 都报一次。
    if (!context.index.getFile(context.uri)) {
      return [];
    }

    const issues: DiagnosticIssue[] = [];
    const seen = new Set<string>();
    let checked = 0;
    for (const directive of context.directives.imports) {
      if (checked >= MAX_IMPORTS) {
        break;
      }
      const name = directive.name.trim();
      // 模块分区（`import foo:part;`）不是独立模块，不参与缺失检查。
      if (!name || name.includes(':') || !isProjectModuleName(name)) {
        continue;
      }
      if (seen.has(name)) {
        continue;
      }
      seen.add(name);
      checked++;
      if (context.index.hasModule(name)) {
        continue;
      }
      issues.push({
        code: 'unresolved-import',
        message: `Module "${name}" is not in the index. Run Scan + Index if it belongs to this workspace.`,
        severity: 'info',
        line: directive.line,
        character: directive.character,
        endLine: directive.endLine,
        endCharacter: directive.endCharacter,
        source: 'index',
        data: { name },
      });
    }
    return issues;
  },
};

/**
 * @file 未索引文件诊断规则。
 * Unindexed-file diagnostic rule.
 *
 * 职责 / Responsibilities:
 * - 当前文件不在索引库时给出 Information，解释“为什么搜不到/跳不过去”。
 * - 排除目录跳过，避免给用户不想索引的文件刷提示。
 *
 * 边界 / Boundaries:
 * - 不触发索引；是否补索引由打开文件/全量索引流程负责。
 * - 只在文档 clean 时由扩展层请求，避免打字过程中反复闪烁。
 */

import type { DiagnosticIssue, DiagnosticRule } from '../types';

/**
 * 未索引文件规则。
 * Unindexed-file rule.
 */
export const unindexedFileRule: DiagnosticRule = {
  id: 'unindexed-file',
  scope: 'file',
  defaultSeverity: 'info',
  run(context): DiagnosticIssue[] {
    if (context.index.isIgnored(context.filePath)) {
      return [];
    }
    if (context.index.getFile(context.uri)) {
      return [];
    }
    return [
      {
        code: 'unindexed-file',
        message:
          'This file is not in the index. Run Scan + Index if cross-file navigation is incomplete.',
        severity: 'info',
        line: 0,
        character: 0,
        endLine: 0,
        endCharacter: 0,
        source: 'index',
        data: { uri: context.uri },
      },
    ];
  },
};

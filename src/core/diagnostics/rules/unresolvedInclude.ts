/**
 * @file include 未解析诊断规则。
 * Unresolved-include diagnostic rule.
 *
 * 职责 / Responsibilities:
 * - 对当前文件的双引号 #include 执行只读解析，找不到目标时给出 Warning。
 * - 与导航共享候选顺序，但禁止后台补索引和工作区扫描。
 *
 * 边界 / Boundaries:
 * - 尖括号 include 由编译器系统路径解析，零配置无法判断系统头是否存在，默认不报。
 * - 不读取构建系统，不执行宏展开。
 * - 仅检查候选路径与索引路径后缀；仅靠未索引文件名扫描才能找到的目标可能误报。
 */

import type { DiagnosticIssue, DiagnosticRule } from '../types';

/** 单次规则最多检查的 include 数；避免保存后对超大文件做过多路径探测。 */
const MAX_INCLUDES = 50;

/**
 * include 未解析规则。
 * Unresolved-include rule.
 */
export const unresolvedIncludeRule: DiagnosticRule = {
  id: 'unresolved-include',
  scope: 'file',
  defaultSeverity: 'warning',
  async run(context): Promise<DiagnosticIssue[]> {
    if (context.index.isIgnored(context.filePath)) {
      return [];
    }
    // 当前文件尚未索引时，unindexed-file 已经给出解释；避免叠加噪声。
    if (!context.index.getFile(context.uri)) {
      return [];
    }

    const issues: DiagnosticIssue[] = [];
    const seen = new Set<string>();
    let checked = 0;
    for (const include of context.directives.includes) {
      if (checked >= MAX_INCLUDES) {
        break;
      }
      // 尖括号 include 由编译器/系统 include 路径解析；CodeAtlas 不读取这些路径，
      // 直接跳过，避免 <stdbool.h> / <stdio.h> 这类系统头刷 Warning。
      if (!include.quoted) {
        continue;
      }
      const key = include.name;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      checked++;

      const resolution = await context.index.resolveInclude(
        context.filePath,
        include.name,
        include.quoted,
      );
      if (resolution.found) {
        continue;
      }
      issues.push({
        code: 'unresolved-include',
        message: `Cannot resolve include "${include.name}".`,
        severity: 'warning',
        line: include.line,
        character: include.character,
        endLine: include.endLine,
        endCharacter: include.endCharacter,
        source: 'index',
        data: { name: include.name, quoted: include.quoted },
      });
    }
    return issues;
  },
};

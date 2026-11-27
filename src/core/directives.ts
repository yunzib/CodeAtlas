/**
 * @file 预处理与模块指令识别：从光标所在行提取 `#include` / `import` / `module` 目标。
 * Directive detection for includes, imports, and module declarations on the cursor line.
 *
 * 职责 / Responsibilities:
 * - 给定义跳转提供 `#include "x.h"` 的目标名。
 * - 给 `import foo;` / `export module foo;` 提供完整模块名。
 *
 * 边界 / Boundaries:
 * - 只做单行文本匹配，不展开宏、不处理跨行指令。
 * - 不访问文件系统，不判断目标是否存在。
 */

/** 文档中的一条 include 指令 / One include directive occurrence. */
export interface IncludeDirective {
  /** 原始目标，例如 `quickjs.h` 或 `kernel/sched.h` / Raw include target. */
  name: string;
  /** 双引号 include（先相对当前文件解析）/ Quoted include resolves relative to the file. */
  quoted: boolean;
  /** 目标起始列（0-based，行内）/ Target start column, 0-based within the line. */
  start: number;
  /** 目标结束列 / Target end column. */
  end: number;
}

/** 文档中的一条模块指令 / One module or import directive. */
export interface ModuleDirective {
  /** 完整模块名，例如 `kwik.engine.js_value` / Full module name. */
  name: string;
  /** 指令类型：声明或导入 / Declaration or import. */
  kind: 'import' | 'module';
  /** 模块名起始列（0-based，行内）/ Module-name start column, 0-based within the line. */
  start: number;
  /** 模块名结束列 / Module-name end column. */
  end: number;
}

/** include 指令正则；`# include` 也接受 / Include regex, also accepts `# include`. */
const INCLUDE_PATTERN = /#\s*include\s*(["<])([^">]+)([">])/g;

/** import 指令正则；只接受模块名，不匹配 `<header>` / Import regex for named modules. */
const IMPORT_PATTERN = /\b(?:export\s+)?import\s+([A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*)\s*;/g;

/** module 声明正则；`module;` 没有名字，不会匹配 / Module declaration regex. */
const MODULE_PATTERN = /\b(?:export\s+)?module\s+([A-Za-z_]\w*(?:[.:][A-Za-z_]\w*)*)\s*;/g;

/** 头文件单元 import：`import <string>;` / `import "foo.h";` / Header-unit import regex. */
const HEADER_UNIT_PATTERN = /\b(?:export\s+)?import\s*(["<])([^">]+)([">])\s*;/g;

/** 未闭合的 include 指令；只用于光标前的整行前缀 / Unclosed include prefix regex. */
const INCLUDE_COMPLETION_PATTERN = /#\s*include\s*(["<])([^">]*)$/;

/**
 * 计算捕获组在整行中的起始位置。
 * Compute the start offset of a capture group in the full line.
 *
 * @param match 正则匹配 / Regex match.
 * @param group 组号 / Capture group index.
 * @returns 起始列；组不存在时为 -1 / Start column, or -1 when absent.
 */
function groupStart(match: RegExpExecArray, group: number): number {
  const text = match[group];
  return text ? match.index + match[0].indexOf(text) : -1;
}

/**
 * 判断位置是否落在匹配组的字符范围内。
 * Whether a cursor position falls inside a regex capture group.
 *
 * @param match 正则匹配 / Regex match.
 * @param group 组号 / Capture group index.
 * @param character 光标列（0-based）/ 0-based cursor column.
 * @returns 位于组内时为 true / True when inside the group.
 */
function insideGroup(match: RegExpExecArray, group: number, character: number): boolean {
  const text = match[group];
  const start = groupStart(match, group);
  return !!text && start >= 0 && character >= start && character < start + text.length;
}

/** 行内注释开始位置；没有时返回 -1 / Start of a `//` comment, or -1. */
function lineCommentIndex(text: string): number {
  const index = text.indexOf('//');
  return index >= 0 ? index : -1;
}

/**
 * 提取光标下的 include 目标。
 * Extract the include target under the cursor.
 *
 * @param lineText 光标所在行文本 / Current line text.
 * @param character 光标列（0-based）/ 0-based cursor column.
 * @returns include 指令；光标不在目标内时为 undefined / Directive, or undefined.
 */
export function includeDirectiveAt(lineText: string, character: number): IncludeDirective | undefined {
  const comment = lineCommentIndex(lineText);
  INCLUDE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INCLUDE_PATTERN.exec(lineText)) !== null) {
    if (comment >= 0 && match.index > comment) {
      break;
    }
    if (!insideGroup(match, 2, character)) {
      continue;
    }
    const start = groupStart(match, 2);
    return { name: match[2]!.trim(), quoted: match[1] === '"', start, end: start + match[2]!.length };
  }
  return undefined;
}

/**
 * 提取光标下的头文件单元 import。
 * Extract a C++20 header-unit import target.
 *
 * `import <string>;` / `import "quickjs.h";` 不是具名模块，按 include 方式解析；
 * 识别它们可以避免回退到同名符号造成误跳。
 * Header-unit imports resolve like includes and never fall back to symbol lookup.
 *
 * @param lineText 光标所在行文本 / Current line text.
 * @param character 光标列（0-based）/ 0-based cursor column.
 * @returns 头文件单元目标；光标不在目标内时为 undefined / Target, or undefined.
 */
export function headerUnitImportAt(
  lineText: string,
  character: number,
): IncludeDirective | undefined {
  const comment = lineCommentIndex(lineText);
  HEADER_UNIT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HEADER_UNIT_PATTERN.exec(lineText)) !== null) {
    if (comment >= 0 && match.index > comment) {
      break;
    }
    if (!insideGroup(match, 2, character)) {
      continue;
    }
    const start = groupStart(match, 2);
    return { name: match[2]!.trim(), quoted: match[1] === '"', start, end: start + match[2]!.length };
  }
  return undefined;
}

/**
 * 解析光标前的未闭合 include 路径。
 * Parse an unclosed include path before the cursor.
 *
 * 只处理 `#include "路径` / `#include <路径` 这种尚未输入结束引号的情况；
 * 指令前的 `//` 注释不会被识别。返回的 `start` 是路径首字符在行内的位置，
 * 补全时用它替换已输入的目录与片段。
 * Only unclosed quoted/angle includes are recognized, with comments excluded.
 *
 * @param linePrefix 光标前的整行文本 / Full line text before the cursor.
 * @returns 是否双引号、已输入路径与替换起点 / Quoted flag, typed path, and replacement start.
 */
export function includeCompletionAt(
  linePrefix: string,
): { quoted: boolean; prefix: string; start: number } | undefined {
  const match = INCLUDE_COMPLETION_PATTERN.exec(linePrefix);
  if (!match || match.index === undefined) {
    return undefined;
  }
  const comment = lineCommentIndex(linePrefix);
  if (comment >= 0 && match.index > comment) {
    return undefined;
  }
  const prefix = match[2] ?? '';
  return {
    quoted: match[1] === '"',
    prefix,
    start: linePrefix.length - prefix.length,
  };
}

/**
 * 提取光标下的 import / module 模块名。
 * Extract the imported or declared module name under the cursor.
 *
 * 先匹配 `import`，再匹配 `module`；两者都要求完整模块名与分号。
 * Imports are checked before declarations; both require a complete name and semicolon.
 *
 * @param lineText 光标所在行文本 / Current line text.
 * @param character 光标列（0-based）/ 0-based cursor column.
 * @returns 模块指令；光标不在模块名内时为 undefined / Directive, or undefined.
 */
export function moduleDirectiveAt(lineText: string, character: number): ModuleDirective | undefined {
  const comment = lineCommentIndex(lineText);
  for (const [pattern, kind] of [
    [IMPORT_PATTERN, 'import'],
    [MODULE_PATTERN, 'module'],
  ] as const) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(lineText)) !== null) {
      if (comment >= 0 && match.index > comment) {
        break;
      }
      if (!insideGroup(match, 1, character)) {
        continue;
      }
      const start = groupStart(match, 1);
      return {
        name: match[1]!,
        kind,
        start,
        end: start + match[1]!.length,
      };
    }
  }
  return undefined;
}

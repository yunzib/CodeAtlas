/**
 * @file 未完成调用的文本上下文：在语法树无法给出调用点时兜底。
 * Text fallback for incomplete calls that the syntax tree cannot represent.
 *
 * 职责 / Responsibilities:
 * - 从前缀文本找到光标所在的未闭合 `(`，提取被调用名、`::` 作用域与实参序号。
 * - 支持嵌套调用、模板调用与成员调用的方法名。
 *
 * 边界 / Boundaries:
 * - 只做文本扫描；不判断类型、不解析宏、不做重载决议。
 * - 只在 Signature Help 的 AST 路径失败时使用。
 */

/** 控制语句关键字，不触发 Signature Help / Control keywords that never open a call. */
const CONTROL_KEYWORDS = new Set([
  'alignof',
  'asm',
  'catch',
  'co_await',
  'co_return',
  'co_yield',
  'const_cast',
  'constexpr',
  'decltype',
  'delete',
  'dynamic_cast',
  'for',
  'if',
  'new',
  'noexcept',
  'reinterpret_cast',
  'requires',
  'return',
  'sizeof',
  'static_assert',
  'static_cast',
  'switch',
  'throw',
  'typeid',
  'while',
]);

/** 文本扫描得到的调用上下文 / Call context obtained from text. */
export interface TextCallContext {
  /** 被调用名 / Callee name. */
  name: string;
  /** `::` 作用域；没有时为空串 / `::` scope, empty when absent. */
  scope: string;
  /** 当前实参序号 / Active argument index. */
  activeParameter: number;
}

/**
 * 找到光标所在的未完成调用。
 * Find the incomplete call containing the cursor.
 *
 * @param text 当前文档全文 / Full document text.
 * @param offset 光标偏移（UTF-16 code unit）/ Cursor offset in UTF-16 code units.
 * @returns 调用上下文；无法判断时 undefined / Call context, or undefined.
 */
export function findCallContextAt(text: string, offset: number): TextCallContext | undefined {
  if (offset <= 0 || offset > text.length) {
    return undefined;
  }
  const scan = scanOpenParens(text, offset);
  if (scan.inCommentOrString) {
    return undefined;
  }
  const open = scan.openParens[scan.openParens.length - 1];
  if (open === undefined) {
    return undefined;
  }
  const callee = calleeBefore(text, open);
  if (!callee || CONTROL_KEYWORDS.has(callee.name)) {
    return undefined;
  }
  return {
    ...callee,
    activeParameter: activeParameterAt(text, open, offset),
  };
}

/**
 * 扫描到光标位置的未闭合左括号。
 * Scan for unmatched opening parentheses up to the cursor.
 *
 * @param text 文本 / Text.
 * @param offset 光标偏移 / Cursor offset.
 * @returns 左括号栈与是否位于注释/字符串 / Paren stack and comment/string state.
 */
function scanOpenParens(
  text: string,
  offset: number,
): { openParens: number[]; inCommentOrString: boolean } {
  const openParens: number[] = [];
  let quote: '"' | "'" | undefined;
  let blockComment = false;
  let lineComment = false;
  for (let index = 0; index < offset; index++) {
    const char = text[index]!;
    const next = text[index + 1];
    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
      }
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        index++;
        blockComment = false;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') {
        index++;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      index++;
      lineComment = true;
      continue;
    }
    if (char === '/' && next === '*') {
      index++;
      blockComment = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') {
      openParens.push(index);
    } else if (char === ')') {
      openParens.pop();
    }
  }
  return {
    openParens,
    inCommentOrString: quote !== undefined || blockComment || lineComment,
  };
}

/**
 * 取左括号之前的被调用名与作用域。
 * Extract the callee name and scope before an opening parenthesis.
 *
 * @param text 文本 / Text.
 * @param open 左括号偏移 / Opening-parenthesis offset.
 * @returns 名字与作用域；不是标识符调用时 undefined / Name and scope, or undefined.
 */
function calleeBefore(text: string, open: number): { name: string; scope: string } | undefined {
  let end = open;
  while (end > 0 && /\s/.test(text[end - 1]!)) {
    end--;
  }
  if (text[end - 1] === '>') {
    const angle = matchingAngleBackward(text, end - 1);
    if (angle < 0) {
      return undefined;
    }
    end = angle;
    while (end > 0 && /\s/.test(text[end - 1]!)) {
      end--;
    }
  }
  let start = end;
  while (start > 0 && /[A-Za-z0-9_~]/.test(text[start - 1]!)) {
    start--;
  }
  const name = text.slice(start, end);
  if (!/^~?[A-Za-z_]\w*$/.test(name)) {
    return undefined;
  }

  let scope = '';
  let cursor = start;
  while (cursor >= 2 && text[cursor - 1] === ':' && text[cursor - 2] === ':') {
    let partStart = cursor - 2;
    while (partStart > 0 && /[A-Za-z0-9_]/.test(text[partStart - 1]!)) {
      partStart--;
    }
    const part = text.slice(partStart, cursor - 2);
    if (!/^[A-Za-z_]\w*$/.test(part)) {
      break;
    }
    scope = scope ? `${part}::${scope}` : part;
    cursor = partStart;
  }
  return { name, scope };
}

/**
 * 从右尖括号向左找匹配的左尖括号。
 * Find the matching opening angle bracket from a closing one.
 *
 * @param text 文本 / Text.
 * @param close 右尖括号偏移 / Closing angle-bracket offset.
 * @returns 左尖括号偏移；不平衡时 -1 / Opening offset, or -1.
 */
function matchingAngleBackward(text: string, close: number): number {
  let depth = 0;
  for (let index = close; index >= 0; index--) {
    const char = text[index]!;
    if (char === '>') {
      depth++;
    } else if (char === '<') {
      depth--;
      if (depth === 0) {
        return index;
      }
    } else if (char === ';' || char === '{' || char === '}') {
      return -1;
    }
  }
  return -1;
}

/**
 * 计算左括号到光标之间的顶层逗号数量。
 * Count top-level commas between an opening parenthesis and the cursor.
 *
 * @param text 文本 / Text.
 * @param open 左括号偏移 / Opening-parenthesis offset.
 * @param offset 光标偏移 / Cursor offset.
 * @returns 当前实参序号 / Active argument index.
 */
function activeParameterAt(text: string, open: number, offset: number): number {
  let commas = 0;
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let angles = 0;
  let quote: '"' | "'" | undefined;
  let blockComment = false;
  let lineComment = false;
  for (let index = open + 1; index < offset; index++) {
    const char = text[index]!;
    const next = text[index + 1];
    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
      }
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        index++;
        blockComment = false;
      }
      continue;
    }
    if (quote) {
      if (char === '\\') {
        index++;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      index++;
      lineComment = true;
      continue;
    }
    if (char === '/' && next === '*') {
      index++;
      blockComment = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(') {
      parens++;
    } else if (char === ')') {
      parens = Math.max(0, parens - 1);
    } else if (char === '[') {
      brackets++;
    } else if (char === ']') {
      brackets = Math.max(0, brackets - 1);
    } else if (char === '{') {
      braces++;
    } else if (char === '}') {
      braces = Math.max(0, braces - 1);
    } else if (char === '<' && isAngleStart(text, index)) {
      angles++;
    } else if (char === '>' && angles > 0 && text[index - 1] !== '-') {
      angles--;
    } else if (
      char === ',' &&
      parens === 0 &&
      brackets === 0 &&
      braces === 0 &&
      angles === 0
    ) {
      commas++;
    }
  }
  return commas;
}

/**
 * 判断 `<` 是否可能是模板参数开始。
 * Whether `<` is likely a template-argument opener.
 *
 * @param text 文本 / Text.
 * @param index 尖括号位置 / Angle-bracket index.
 * @returns 模板参数开始时为 true / True when it starts template arguments.
 */
function isAngleStart(text: string, index: number): boolean {
  let previous = index - 1;
  while (previous >= 0 && /\s/.test(text[previous]!)) {
    previous--;
  }
  return previous < 0 || /[\w>\]:]/.test(text[previous]!);
}

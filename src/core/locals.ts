/**
 * @file 局部符号：从当前文档收集函数参数与局部变量，供跳转消歧使用。
 * Local symbols collected from the current document for definition disambiguation.
 *
 * 职责 / Responsibilities:
 * - 遍历函数体，收集参数与局部变量、声明位置与可见范围。
 * - 从 `p->field` / `p.field` 与 `container_of(p, struct T, m)` 推断成员访问的类型提示。
 * 边界 / Boundaries:
 * - 只做语法级收集，不做类型推导；类型提示只是声明文本里的名字。
 * - 不进入全局索引，不依赖 vscode；局部符号只对当前文档有效。
 */

import type { Node, Tree } from '@willbooster/web-tree-sitter';

/**
 * 一个函数参数或局部变量。
 * A function parameter or local variable.
 *
 * 位置为 0-based；`scope` 是该变量可见的语句/块范围，用于判断光标处是否可见。
 * Positions are 0-based; `scope` bounds where the variable is visible.
 */
export interface LocalVariable {
  /** 变量名 / Variable name. */
  name: string;
  /** 参数或局部变量 / Parameter or local variable. */
  kind: 'parameter' | 'local';
  /** 声明类型原文，例如 `struct foo *` / Raw declared type text. */
  typeText: string;
  /**
   * 可用作作用域提示的类型名（结构体/联合体标签或 typedef 名）。
   * Type name usable as a scope hint (struct tag or typedef name).
   */
  typeName?: string;
  /** 名字起始行 / Name start line. */
  line: number;
  /** 名字起始列 / Name start column. */
  character: number;
  /** 名字结束行 / Name end line. */
  endLine: number;
  /** 名字结束列 / Name end column. */
  endCharacter: number;
  /** 可见范围起始行 / Visibility start line. */
  scopeStartLine: number;
  /** 可见范围起始列 / Visibility start column. */
  scopeStartCharacter: number;
  /** 可见范围结束行 / Visibility end line. */
  scopeEndLine: number;
  /** 可见范围结束列 / Visibility end column. */
  scopeEndCharacter: number;
}

/** 局部符号收集上限；超过后跳转仍可用，但不再记录以免 RPC 负载失控 / Collection cap. */
export const MAX_LOCAL_VARIABLES = 1000;

/** 声明前缀里不构成类型名的关键字 / Keywords that never form a type name. */
const TYPE_KEYWORDS = new Set([
  'const',
  'volatile',
  'restrict',
  'static',
  'extern',
  'register',
  'inline',
  '__inline',
  '__inline__',
  'auto',
  'signed',
  'unsigned',
  'struct',
  'union',
  'enum',
]);

/** C 基本类型关键字；出现在前缀末尾时不是可用的作用域名 / Primitive type keywords. */
const PRIMITIVE_TYPES = new Set([
  'void',
  'char',
  'short',
  'int',
  'long',
  'float',
  'double',
  'bool',
  '_Bool',
  '__int128',
]);

/**
 * 收集一个文档中的函数参数与局部变量。
 * Collect parameters and local variables from one document.
 *
 * 变量可见性取最近的块语句；`for` 初始化里的声明取整个 `for` 语句，
 * 避免循环变量在循环之后仍然“可见”。超过上限后停止收集。
 * Visibility uses the nearest block; `for`-init declarations are bounded by the loop.
 *
 * @param tree 语法树 / Parsed tree.
 * @param source 文档全文，用于截取声明类型前缀 / Document text used to slice type prefixes.
 * @returns 参数与局部变量，按声明位置排序 / Parameters and locals in declaration order.
 */
export function collectLocalVariables(tree: Tree, source: string): LocalVariable[] {
  const locals: LocalVariable[] = [];
  if (locals.length >= MAX_LOCAL_VARIABLES) {
    return locals;
  }

  /** 变量在哪个范围内可见 / The statement or block that bounds visibility. */
  const visibilityScope = (node: Node): Node => {
    for (let current = node.parent; current; current = current.parent) {
      switch (current.type) {
        case 'for_statement':
        case 'for_range_loop':
        case 'catch_clause':
          // 循环变量只在循环内有效；用整条语句的上界作为可见范围。
          return current;
        case 'compound_statement':
        case 'function_definition':
          return current;
        default:
          break;
      }
    }
    return tree.rootNode;
  };

  /**
   * 记录一个声明符。
   * Record one declarator.
   *
   * @param declaration 声明节点，用于取类型前缀 / Declaration node providing the type prefix.
   * @param declarator 声明符 / Declarator node.
   * @param kind 参数或局部变量 / Parameter or local variable.
   * @param scope 可见范围 / Visibility scope.
   */
  const record = (declaration: Node, declarator: Node, kind: LocalVariable['kind'], scope: Node): void => {
    if (locals.length >= MAX_LOCAL_VARIABLES) {
      return;
    }
    const nameNode = localNameNode(declarator);
    if (!nameNode || nameNode.type !== 'identifier') {
      return;
    }
    const typeText = typePrefix(source, declaration, declarator);
    const variable: LocalVariable = {
      name: nameNode.text,
      kind,
      typeText,
      line: nameNode.startPosition.row,
      character: nameNode.startPosition.column,
      endLine: nameNode.endPosition.row,
      endCharacter: nameNode.endPosition.column,
      scopeStartLine: scope.startPosition.row,
      scopeStartCharacter: scope.startPosition.column,
      scopeEndLine: scope.endPosition.row,
      scopeEndCharacter: scope.endPosition.column,
    };
    const typeName = typeNameFromTypeText(typeText);
    if (typeName) {
      variable.typeName = typeName;
    }
    locals.push(variable);
  };

  const visit = (node: Node): void => {
    if (locals.length >= MAX_LOCAL_VARIABLES) {
      return;
    }
    switch (node.type) {
      case 'function_definition': {
        const declarator = node.childForFieldName('declarator');
        const body = node.childForFieldName('body');
        if (declarator) {
          // 参数列表可能出现在多层声明符里；只取最外层的参数表。
          const parameters = findParameters(declarator);
          for (const parameter of parameters) {
            const scope = body ?? node;
            // 类型前缀要截到参数自己的声明符之前；用参数节点本身会得到空串。
            const parameterDeclarator = parameter.childForFieldName('declarator') ?? parameter;
            record(parameter, parameterDeclarator, 'parameter', scope);
          }
        }
        if (body) {
          visit(body);
        }
        return;
      }
      case 'declaration': {
        // 只有函数体内的声明才是局部变量；文件级声明的可见性由索引负责。
        if (!insideFunction(node)) {
          return;
        }
        const scope = visibilityScope(node);
        for (const declarator of node.childrenForFieldName('declarator')) {
          record(node, declarator, 'local', scope);
        }
        return;
      }
      case 'for_statement':
      case 'for_range_loop': {
        const initializer = node.childForFieldName('initializer');
        if (initializer?.type === 'declaration') {
          for (const declarator of initializer.childrenForFieldName('declarator')) {
            record(initializer, declarator, 'local', node);
          }
        }
        for (const child of node.namedChildren) {
          visit(child);
        }
        return;
      }
      default: {
        for (const child of node.namedChildren) {
          visit(child);
        }
      }
    }
  };

  visit(tree.rootNode);
  locals.sort(
    (left, right) =>
      left.line - right.line || left.character - right.character || left.endCharacter - right.endCharacter,
  );
  return locals;
}

/**
 * 查找光标处可见的局部符号。
 * Find the local symbol visible at a position.
 *
 * 同名遮蔽由“声明位置最靠后”决定：内层块里的声明覆盖外层。
 * The latest declaration wins, which matches block shadowing.
 *
 * @param locals 已收集的局部符号 / Collected local symbols.
 * @param name 标识符 / Identifier.
 * @param line 光标行（0-based）/ 0-based line.
 * @param character 光标列（0-based）/ 0-based column.
 * @returns 最内层可见的同名符号；没有时为 undefined / Innermost visible match, or undefined.
 */
export function findVisibleLocal(
  locals: readonly LocalVariable[],
  name: string,
  line: number,
  character: number,
): LocalVariable | undefined {
  let best: LocalVariable | undefined;
  for (const local of locals) {
    if (local.name !== name) {
      continue;
    }
    if (!positionWithin(local.scopeStartLine, local.scopeStartCharacter, local.scopeEndLine, local.scopeEndCharacter, line, character)) {
      continue;
    }
    // 声明之前不可见；同一行的声明要求光标在名字之后。
    if (line < local.line || (line === local.line && character < local.character)) {
      continue;
    }
    if (!best || local.line > best.line || (local.line === best.line && local.character > best.character)) {
      best = local;
    }
  }
  return best;
}

/**
 * 列出光标处可见的局部变量与参数。
 * List locals and parameters visible at the cursor.
 *
 * 同名遮蔽只保留最内层/最新的声明；声明位置在光标之后的不返回。
 * Later declarations shadow earlier ones; declarations after the cursor are excluded.
 *
 * @param locals 已收集的局部符号 / Collected local symbols.
 * @param line 光标行（0-based）/ 0-based line.
 * @param character 光标列（0-based）/ 0-based column.
 * @returns 可见符号，按声明位置排序 / Visible symbols sorted by declaration position.
 */
export function visibleLocalsAt(
  locals: readonly LocalVariable[],
  line: number,
  character: number,
): LocalVariable[] {
  const byName = new Map<string, LocalVariable>();
  for (const local of locals) {
    if (
      !positionWithin(
        local.scopeStartLine,
        local.scopeStartCharacter,
        local.scopeEndLine,
        local.scopeEndCharacter,
        line,
        character,
      )
    ) {
      continue;
    }
    if (line < local.line || (line === local.line && character < local.character)) {
      continue;
    }
    const current = byName.get(local.name);
    if (
      !current ||
      local.line > current.line ||
      (local.line === current.line && local.character > current.character)
    ) {
      byName.set(local.name, local);
    }
  }
  return [...byName.values()].sort(
    (left, right) =>
      left.line - right.line ||
      left.character - right.character ||
      left.name.localeCompare(right.name),
  );
}

/**
 * 从声明文本中提取可用的类型名。
 * Extract a usable type name from a declared type text.
 *
 * 只认结构体/联合体/枚举标签与末尾的 typedef 名；基本类型不返回，
 * 因为它们没有可索引的成员。
 * Only struct/union/enum tags and trailing typedef names are usable as scope hints.
 *
 * @param typeText 声明类型原文 / Raw declared type text.
 * @returns 类型名；无法判断时为 undefined / Type name, or undefined.
 */
export function typeNameFromTypeText(typeText: string): string | undefined {
  const tagged = /(?:^|[^A-Za-z0-9_])(?:struct|union|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(typeText);
  if (tagged?.[1]) {
    return tagged[1];
  }
  const words = typeText.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  for (let index = words.length - 1; index >= 0; index--) {
    const word = words[index]!;
    if (TYPE_KEYWORDS.has(word) || PRIMITIVE_TYPES.has(word)) {
      return undefined;
    }
    return word;
  }
  return undefined;
}

/**
 * 判断光标前的接收者是否是成员访问。
 * Detect whether the identifier before the cursor is a member access.
 *
 * @param linePrefix 光标所在行的前缀文本 / Text on the current line before the cursor.
 * @returns 接收者与访问形式；不是成员访问时为 undefined / Receiver and access kind, or undefined.
 */
export function memberAccessBefore(
  linePrefix: string,
): { receiver: string; access: 'arrow' | 'dot' } | undefined {
  const match = /([A-Za-z_][A-Za-z0-9_]*)\s*(->|\.)\s*$/.exec(linePrefix);
  if (!match?.[1] || !match[2]) {
    return undefined;
  }
  return { receiver: match[1], access: match[2] === '->' ? 'arrow' : 'dot' };
}

/**
 * 解析光标前的成员补全上下文。
 * Parse member-completion context before the cursor.
 *
 * 与 `memberAccessBefore` 不同，允许操作符后已经输入部分成员名。
 * Unlike `memberAccessBefore`, a partial member name after the operator is allowed.
 *
 * @param linePrefix 光标所在行的前缀文本 / Text on the current line before the cursor.
 * @returns 接收者、访问形式、已输入成员前缀与替换起点 / Receiver, access, prefix, and replacement start.
 */
export function memberCompletionAt(
  linePrefix: string,
):
  | {
      receiver: string;
      access: 'arrow' | 'dot';
      prefix: string;
      start: number;
    }
  | undefined {
  const match = /([A-Za-z_][A-Za-z0-9_]*)\s*(->|\.)\s*([A-Za-z_][A-Za-z0-9_]*)?$/.exec(
    linePrefix,
  );
  if (!match?.[1] || !match[2] || match.index === undefined) {
    return undefined;
  }
  const prefix = match[3] ?? '';
  return {
    receiver: match[1],
    access: match[2] === '->' ? 'arrow' : 'dot',
    prefix,
    start: match.index + match[0].length - prefix.length,
  };
}

/**
 * 从 `container_of` / `offsetof` 调用推断成员所属类型。
 * Infer the owning type of a member from a `container_of` or `offsetof` call.
 *
 * 只解析光标所在的最内层未闭合调用；找不到或参数不足时返回 undefined。
 * Only the innermost unclosed call containing the cursor is parsed.
 *
 * @param text 光标之前的若干行文本（含当前行前缀）/ Text before the cursor, including the line prefix.
 * @returns 类型提示 / Type hint.
 */
export function memberTypeHintFromMacro(text: string): { typeName: string } | undefined {
  const open = innermostCallOpen(text);
  if (!open) {
    return undefined;
  }
  const args = splitTopLevelArguments(text.slice(open.index + open.name.length + 1));
  if (!args) {
    return undefined;
  }
  const typeArgument = open.name === 'offsetof' ? args[0] : args[1];
  if (!typeArgument) {
    return undefined;
  }
  const typeName = typeNameFromTypeText(typeArgument);
  return typeName ? { typeName } : undefined;
}

/** 声明符最内层的名字节点 / Innermost name node of a declarator. */
function localNameNode(node: Node | null): Node | null {
  if (!node) {
    return null;
  }
  switch (node.type) {
    case 'identifier':
      return node;
    case 'init_declarator':
    case 'pointer_declarator':
    case 'reference_declarator':
    case 'array_declarator':
    case 'parenthesized_declarator':
    case 'attributed_declarator':
    case 'function_declarator': {
      const inner = node.childForFieldName('declarator') ?? lastNamedChild(node);
      return localNameNode(inner);
    }
    default: {
      for (const child of node.namedChildren) {
        const found = localNameNode(child);
        if (found) {
          return found;
        }
      }
      return null;
    }
  }
}

/**
 * 取声明中声明符之前的类型前缀文本。
 * Slice the declared type prefix that precedes a declarator.
 *
 * @param source 文档全文 / Document text.
 * @param declaration 声明节点，视为类型来源 / Declaration node acting as the type source.
 * @param declarator 声明符 / Declarator node.
 * @returns 归一化后的类型文本 / Normalized type text.
 */
function typePrefix(source: string, declaration: Node, declarator: Node): string {
  const start = declaration.startIndex;
  const end = Math.max(start, declarator.startIndex);
  return source.slice(start, end).replace(/\s+/g, ' ').trim();
}

/** 声明是否位于函数体内 / Whether a declaration sits inside a function body. */
function insideFunction(node: Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'function_definition') {
      return true;
    }
  }
  return false;
}

/** 在声明符里找参数列表 / Find the parameter list inside a declarator. */
function findParameters(node: Node | null): Node[] {
  if (!node) {
    return [];
  }
  if (node.type === 'parameter_list') {
    return node.namedChildren.filter((child) => child.type === 'parameter_declaration');
  }
  for (const child of node.namedChildren) {
    const found = findParameters(child);
    if (found.length > 0) {
      return found;
    }
  }
  return [];
}

/** 位置是否落在给定范围内 / Whether a position falls inside a range. */
function positionWithin(
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
  line: number,
  character: number,
): boolean {
  if (line < startLine || line > endLine) {
    return false;
  }
  if (line === startLine && character < startCharacter) {
    return false;
  }
  if (line === endLine && character > endCharacter) {
    return false;
  }
  return true;
}

/**
 * 找光标前最内层未闭合的类型宏调用。
 * Find the innermost unclosed `space_of`/`offsetof` call before the cursor.
 *
 * @param text 光标前的文本 / Text before the cursor.
 * @returns 宏名与起始位置；没有时为 undefined / Macro name and index, or undefined.
 */
function innermostCallOpen(text: string): { name: string; index: number } | undefined {
  for (const name of ['container_of', 'offsetof']) {
    const index = text.lastIndexOf(`${name}(`);
    if (index < 0) {
      continue;
    }
    if (countOpenParentheses(text.slice(index + name.length)) <= 0) {
      continue;
    }
    return { name, index };
  }
  return undefined;
}

/** 统计未闭合的左括号数量 / Count unclosed opening parentheses. */
function countOpenParentheses(text: string): number {
  let depth = 0;
  for (const character of text) {
    if (character === '(') {
      depth++;
    } else if (character === ')') {
      depth--;
    }
  }
  return depth;
}

/**
 * 按顶层逗号拆参数。
 * Split arguments on top-level commas.
 *
 * 括号内的逗号不拆分；光标处未闭合的最后一层允许缺失右括号。
 * Commas inside parentheses are kept; the last unclosed argument is allowed.
 *
 * @param text 参数文本 / Argument text.
 * @returns 参数列表；括号结构异常时为 undefined / Argument list, or undefined.
 */
function splitTopLevelArguments(text: string): string[] | undefined {
  const args: string[] = [];
  let depth = 0;
  let current = '';
  for (const character of text) {
    if (character === '(' || character === '[' || character === '{') {
      depth++;
    } else if (character === ')' || character === ']' || character === '}') {
      depth--;
      if (depth < 0) {
        return undefined;
      }
    } else if (character === ',' && depth === 0) {
      args.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  // 光标所在的最后一个参数此时还没有右括号，保留它。
  args.push(current);
  return args;
}

/** 最后一个命名子节点 / Last named child. */
function lastNamedChild(node: Node): Node | null {
  const children = node.namedChildren;
  return children.length > 0 ? children[children.length - 1]! : null;
}

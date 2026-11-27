/**
 * @file 调用层级：采集入边调用点与出边被调用名。
 * Call-hierarchy collection for incoming call sites and outgoing callees.
 *
 * 职责 / Responsibilities:
 * - 入边：找出指向某函数的调用点，并带上调用者函数的范围，供 CallHierarchyItem 使用。
 * - 出边：扫出函数体内的调用表达式，返回被调用名与调用位置。
 * 边界 / Boundaries:
 * - 纯语法级：不解析函数指针、宏展开或重载；`obj->method()` 只取方法名。
 * - 不访问数据库；被调用者解析由索引器完成。
 */

import type { Node, Tree } from '@willbooster/web-tree-sitter';
import type { SymbolKind } from './types';

/** 一段源码范围，位置为 0-based / A 0-based source range. */
export interface CallRange {
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
}

/** 调用者函数的信息 / Enclosing function information. */
export interface EnclosingFunction {
  /** 函数名 / Function name. */
  name: string;
  /** 整个函数体的范围 / Full function range. */
  range: CallRange;
  /** 函数名 token 的范围 / Name token range. */
  selection: CallRange;
}

/** 入边调用点 / An incoming call site. */
export interface IncomingCallSite {
  /** 调用者函数 / Calling function. */
  caller: EnclosingFunction;
  /** 调用点范围 / Call-site range. */
  call: CallRange;
}

/** 出边被调用名 / An outgoing callee occurrence. */
export interface OutgoingCallSite {
  /** 被调用的名字 / Called name. */
  name: string;
  /** 调用点范围 / Call-site range. */
  call: CallRange;
}

/**
 * 一次 Call Hierarchy 入边结果，按调用者函数分组。
 * One incoming-call result grouped by the calling function.
 */
export interface IncomingCall {
  /** 调用者函数名 / Calling function name. */
  callerName: string;
  /** 调用者所在文件 / File of the caller. */
  callerUri: string;
  /** 调用者函数范围 / Caller function range. */
  callerRange: CallRange;
  /** 调用者名字 token 范围 / Caller name token range. */
  callerSelection: CallRange;
  /** 该调用者里命中的调用点 / Call sites inside the caller. */
  callRanges: CallRange[];
}

/**
 * 一次 Call Hierarchy 出边结果，按被调用者分组。
 * One outgoing-call result grouped by the callee.
 */
export interface OutgoingCall {
  /** 被调用者名字 / Callee name. */
  calleeName: string;
  /** 被调用者解析到的文件 / Resolved file of the callee. */
  calleeUri: string;
  /** 被调用者种类；未解析时按 function 处理 / Callee kind, function when unresolved. */
  calleeKind: SymbolKind;
  /** 被调用者声明范围 / Callee declaration range. */
  calleeRange: CallRange;
  /** 被调用者名字 token 范围 / Callee name token range. */
  calleeSelection: CallRange;
  /** 函数体内命中的调用点 / Call sites inside the function body. */
  callRanges: CallRange[];
}

/** 单文件采集上限 / Per-file collection caps. */
export const MAX_CALL_SITES_PER_FILE = 200;

/**
 * 采集指向某个名字的调用点。
 * Collect call sites that target a name.
 *
 * 只认普通标识符调用（`foo(...)`）；`obj->method()` 与函数指针调用不在入边范围内。
 * Only plain `foo(...)` calls are collected; member and function-pointer calls are out of scope.
 *
 * @param tree 已解析的语法树 / Parsed tree.
 * @param calleeName 被调用名 / Callee name.
 * @returns 调用点与所在函数 / Call sites with their enclosing functions.
 */
export function collectIncomingCallSites(tree: Tree, calleeName: string): IncomingCallSite[] {
  const sites: IncomingCallSite[] = [];
  if (!calleeName) {
    return sites;
  }

  const visit = (node: Node): void => {
    if (sites.length >= MAX_CALL_SITES_PER_FILE) {
      return;
    }
    if (node.type === 'identifier' && node.text === calleeName && isCallee(node)) {
      const caller = enclosingFunction(node);
      if (caller) {
        sites.push({ caller, call: rangeOf(node) });
      }
    }
    for (const child of node.namedChildren) {
      visit(child);
    }
  };

  visit(tree.rootNode);
  return sites;
}

/**
 * 采集函数体内的调用表达式。
 * Collect call expressions inside a function body.
 *
 * 传入函数范围而不是节点，是因为引用扫描按“候选文件”批量解析，
 * 调用方可能来自另一次索引记录；按行范围过滤足以覆盖常见情况。
 * The function range is passed by value since the tree may come from another file read.
 *
 * @param tree 已解析的语法树 / Parsed tree.
 * @param range 函数范围（起止行）/ Function range in lines.
 * @returns 被调用名与调用位置 / Callee names and call-site ranges.
 */
export function collectOutgoingCallSites(
  tree: Tree,
  range: { startLine: number; endLine: number },
): OutgoingCallSite[] {
  const sites: OutgoingCallSite[] = [];
  const visit = (node: Node): void => {
    if (sites.length >= MAX_CALL_SITES_PER_FILE) {
      return;
    }
    if (node.type === 'call_expression') {
      const line = node.startPosition.row;
      if (line >= range.startLine && line <= range.endLine) {
        const callee = node.childForFieldName('function');
        const name = callee ? calleeName(callee) : undefined;
        if (callee && name) {
          sites.push({ name, call: rangeOf(callee) });
        }
      }
    }
    for (const child of node.namedChildren) {
      visit(child);
    }
  };
  visit(tree.rootNode);
  return sites;
}

/**
 * 判断标识符是否位于调用表达式的函数位置。
 * Whether an identifier is the callee of a call expression.
 *
 * @param node 标识符节点 / Identifier node.
 * @returns 是调用目标时为 true / True when the node is a call target.
 */
function isCallee(node: Node): boolean {
  const parent = node.parent;
  if (parent?.type !== 'call_expression') {
    return false;
  }
  const callee = parent.childForFieldName('function');
  return callee !== null && callee.id === node.id;
}

/**
 * 取被调用表达式的名字。
 * Extract the called name from a callee expression.
 *
 * @param callee 调用表达式的函数节点 / The callee node.
 * @returns 名字；无法识别时 undefined / Name, or undefined.
 */
export function calleeName(callee: Node): string | undefined {
  switch (callee.type) {
    case 'identifier':
      return callee.text;
    case 'field_expression': {
      // `obj->method()`：只取方法名，归属类型无法在语法层确定。
      const field = callee.childForFieldName('field');
      return field?.text;
    }
    case 'template_function':
    case 'qualified_identifier': {
      const name = callee.childForFieldName('name');
      return name?.text ?? callee.text.replace(/<.*$/s, '');
    }
    default:
      return undefined;
  }
}

/**
 * 取调用目标的 `::` 作用域。
 * Extract the `::` qualifier of a callee.
 *
 * 只识别 `ns::foo` 这类显式命名空间/类限定；`obj.method()` / `ptr->method()`
 * 的接收者类型无法在语法层确定，不返回作用域。
 * Only explicit `::` qualifiers are returned; receiver types are not inferred.
 *
 * @param callee 调用表达式的函数节点 / The callee node.
 * @returns 作用域前缀；没有时 undefined / Scope prefix, or undefined.
 */
export function calleeScope(callee: Node): string | undefined {
  const match = callee.text.match(/^([A-Za-z_]\w*(?:::\w+)*)::/);
  return match?.[1];
}

/**
 * 找到包含某个节点的最内层函数定义。
 * Find the innermost function definition that contains a node.
 *
 * @param node 起始节点 / Starting node.
 * @returns 调用者信息；不在函数内时为 undefined / Caller info, or undefined when outside a function.
 */
function enclosingFunction(node: Node): EnclosingFunction | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type !== 'function_definition') {
      continue;
    }
    const declarator = current.childForFieldName('declarator');
    const nameNode = declarator ? declaratorNameNode(declarator) : null;
    if (!nameNode) {
      return undefined;
    }
    return {
      name: nameNode.text,
      range: rangeOf(current),
      selection: rangeOf(nameNode),
    };
  }
  return undefined;
}

/**
 * 在声明符里找最内层的名字节点。
 * Find the innermost name node inside a declarator.
 *
 * @param node 声明符 / Declarator.
 * @returns 名字节点；没有时 null / Name node, or null.
 */
function declaratorNameNode(node: Node | null): Node | null {
  if (!node) {
    return null;
  }
  switch (node.type) {
    case 'identifier':
    case 'field_identifier':
    case 'type_identifier':
    case 'destructor_name':
    case 'operator_name':
      return node;
    case 'qualified_identifier':
      return declaratorNameNode(node.childForFieldName('name'));
    default: {
      const inner = node.childForFieldName('declarator') ?? lastNamedChild(node);
      if (inner) {
        return declaratorNameNode(inner);
      }
      for (const child of node.namedChildren) {
        const found = declaratorNameNode(child);
        if (found) {
          return found;
        }
      }
      return null;
    }
  }
}

/** 节点范围 / Range of a node. */
function rangeOf(node: Node): CallRange {
  return {
    line: node.startPosition.row,
    character: node.startPosition.column,
    endLine: node.endPosition.row,
    endCharacter: node.endPosition.column,
  };
}

/** 最后一个命名子节点 / Last named child. */
function lastNamedChild(node: Node): Node | null {
  const children = node.namedChildren;
  return children.length > 0 ? children[children.length - 1]! : null;
}

/**
 * @file 引用扫描：在已解析的语法树中找出符号的调用与取地址位置。
 * Reference scanning that finds call sites and address-of uses in a parsed tree.
 *
 * 职责 / Responsibilities:
 * - 只保留 `foo(...)` 调用与 `&foo` 取地址两类引用。
 * - 返回位置，供 Shift+F12 与调用关系视图使用。
 * 边界 / Boundaries:
 * - 不做类型推导；声明、赋值给变量等其他出现形式不计入引用。
 * - 不访问数据库与文件系统，调用方负责提供语法树。
 */

import type { Node, Tree } from '@willbooster/web-tree-sitter';
import type { SourceLocation } from './types';

/** 单文件最多返回的引用数 / Maximum references returned per file. */
export const MAX_REFERENCES_PER_FILE = 200;

/**
 * 收集一个文件中符号的调用与取地址位置。
 * Collect call sites and address-of uses of a symbol in one file.
 *
 * 只认两类出现形式：调用表达式的函数位置，以及 `&foo` 的取地址。
 * 声明本身、赋值给函数指针、作为参数传递（未取地址）都不计入。
 * Only call positions and `&foo` count; declarations and plain argument passing do not.
 *
 * @param tree 已解析的语法树 / Parsed tree.
 * @param uri 文件规范 URI / Canonical file URI.
 * @param name 符号名 / Symbol name.
 * @returns 引用位置，最多 `MAX_REFERENCES_PER_FILE` 条 / Up to the per-file cap.
 */
export function collectReferences(tree: Tree, uri: string, name: string): SourceLocation[] {
  const references: SourceLocation[] = [];
  if (!name) {
    return references;
  }

  const visit = (node: Node): void => {
    if (references.length >= MAX_REFERENCES_PER_FILE) {
      return;
    }
    if (node.type === 'identifier' && node.text === name && isReferenceUse(node)) {
      references.push({
        uri,
        line: node.startPosition.row,
        character: node.startPosition.column,
      });
    }
    for (const child of node.namedChildren) {
      visit(child);
    }
  };

  visit(tree.rootNode);
  return references;
}

/**
 * 判断标识符是否处于“调用”或“取地址”位置。
 * Whether an identifier sits in a call or address-of position.
 *
 * @param node 标识符节点 / Identifier node.
 * @returns 是引用用法时为 true / True for call and address-of uses.
 */
function isReferenceUse(node: Node): boolean {
  const parent = node.parent;
  if (!parent) {
    return false;
  }
  if (parent.type === 'call_expression') {
    const callee = parent.childForFieldName('function');
    return callee !== null && callee.id === node.id;
  }
  if (parent.type === 'pointer_expression') {
    // `&foo`：只认取地址，不认 `*ptr` 解引用。
    const argument = parent.childForFieldName('argument');
    return parent.text.trimStart().startsWith('&') && argument !== null && argument.id === node.id;
  }
  return false;
}

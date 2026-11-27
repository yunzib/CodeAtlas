/**
 * @file 符号种类的展示顺序、标签与图标。
 * Display order, labels, and icons for symbol kinds.
 *
 * 搜索面板与侧边栏共用同一份定义，避免两处种类列表漂移。
 * Shared by the search panel and symbol tree so kind lists cannot drift.
 */

import type { SymbolKind } from '../core/types';

/** 符号种类展示顺序 / Display order of symbol kinds. */
export const SYMBOL_KIND_ORDER: SymbolKind[] = [
  'namespace',
  'class',
  'struct',
  'union',
  'enum',
  'concept',
  'type_alias',
  'function',
  'method',
  'macro',
  'variable',
  'field',
  'enumerator',
  'dts_node',
  'dts_label',
];

/** 符号种类显示名 / Human-readable kind labels. */
export const SYMBOL_KIND_LABELS: Record<SymbolKind, string> = {
  function: 'Functions',
  method: 'Methods',
  class: 'Classes',
  struct: 'Structs',
  union: 'Unions',
  enum: 'Enums',
  enumerator: 'Enumerators',
  namespace: 'Namespaces',
  macro: 'Macros',
  variable: 'Variables',
  field: 'Fields',
  type_alias: 'Type Aliases',
  concept: 'Concepts',
  dts_node: 'Device Tree Nodes',
  dts_label: 'Device Tree Labels',
};

/** 符号种类图标 / Codicon names per symbol kind. */
export const SYMBOL_KIND_ICONS: Record<SymbolKind, string> = {
  function: 'symbol-function',
  method: 'symbol-method',
  class: 'symbol-class',
  struct: 'symbol-struct',
  union: 'symbol-struct',
  enum: 'symbol-enum',
  enumerator: 'symbol-enum-member',
  namespace: 'symbol-namespace',
  macro: 'symbol-constant',
  variable: 'symbol-variable',
  field: 'symbol-field',
  type_alias: 'symbol-interface',
  concept: 'symbol-interface',
  dts_node: 'symbol-struct',
  dts_label: 'symbol-constant',
};

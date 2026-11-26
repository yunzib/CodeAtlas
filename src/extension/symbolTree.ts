/**
 * @file 侧边栏符号树：按模块/文件与符号种类浏览索引。
 * Sidebar symbol tree browsing modules/files and grouping symbols by kind.
 *
 * 职责 / Responsibilities:
 * - 惰性加载文件、符号分组与符号节点。
 * - 点击符号打开对应文件与位置。
 * - 索引完成或用户刷新时重建树。
 *
 * 边界 / Boundaries:
 * - 不访问数据库；数据来自 IndexController 的 Worker RPC。
 * - 不解析源码，不做语义分组。
 */

import path from 'node:path';
import * as vscode from 'vscode';
import type { FileRecord, SymbolKind, SymbolRecord } from '../core/types';
import { IndexController } from './controller';

/** 单个文件的最大符号数 / Maximum symbols shown per file. */
const MAX_SYMBOLS_PER_FILE = 5000;
/** 根节点最大文件数，防止超大工作区一次性渲染 / Maximum root files. */
const MAX_FILES = 5000;

/** 模块节点 / Module node. */
interface ModuleNode {
  type: 'module';
  name: string;
  files: FileRecord[];
}

/** 模块 import 分组 / Module imports section. */
interface ModuleImportsNode {
  type: 'module-imports';
  moduleName: string;
  imports: string[];
}

/** 模块导出分组 / Module exports section. */
interface ModuleExportsNode {
  type: 'module-exports';
  moduleName: string;
  symbols: SymbolRecord[];
}

/** 单个 import 目标 / One imported module. */
interface ModuleImportNode {
  type: 'module-import';
  name: string;
}

/** 文件节点 / File node. */
interface FileNode {
  type: 'file';
  file: FileRecord;
}

/** 符号种类分组节点 / Symbol-kind group node. */
interface KindNode {
  type: 'kind';
  file: FileRecord;
  kind: SymbolKind;
  symbols: SymbolRecord[];
}

/** 符号节点 / Symbol node. */
interface SymbolNode {
  type: 'symbol';
  symbol: SymbolRecord;
}

/** 树节点联合类型 / Tree node union. */
type TreeNode =
  | ModuleNode
  | ModuleImportsNode
  | ModuleExportsNode
  | ModuleImportNode
  | FileNode
  | KindNode
  | SymbolNode;

/** 符号种类展示顺序 / Display order of symbol kinds. */
const KIND_ORDER: SymbolKind[] = [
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
];

/** 符号种类显示名 / Human-readable kind labels. */
const KIND_LABELS: Record<SymbolKind, string> = {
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
const KIND_ICONS: Record<SymbolKind, string> = {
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

/**
 * 侧边栏符号树 Provider。
 * Sidebar symbol tree provider.
 */
export class SymbolTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined>();
  /** 树数据变化事件 / Tree data change event. */
  readonly onDidChangeTreeData = this.emitter.event;

  /**
   * 创建符号树。
   * Create the symbol tree.
   *
   * @param controller 索引控制器 / Index controller.
   */
  constructor(private readonly controller: IndexController) {}

  /** 请求重建整棵树 / Request a full tree refresh. */
  refresh(): void {
    this.emitter.fire(undefined);
  }

  /**
   * 获取子节点。
   * Get child nodes.
   *
   * @param element 父节点；省略表示根 / Parent node; omitted for the root.
   * @returns 子节点列表 / Child nodes.
   */
  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      const files = await this.controller.listFiles();
      return this.buildRoot(files);
    }
    if (element.type === 'module') {
      const info = await this.controller.getModuleInfo(element.name);
      const children: TreeNode[] = [];
      if (info.imports.length > 0) {
        children.push({ type: 'module-imports', moduleName: element.name, imports: info.imports });
      }
      if (info.exports.length > 0) {
        children.push({ type: 'module-exports', moduleName: element.name, symbols: info.exports });
      }
      children.push(...info.files.map((file): TreeNode => ({ type: 'file', file })));
      return children;
    }
    if (element.type === 'module-imports') {
      return element.imports.map((name): TreeNode => ({ type: 'module-import', name }));
    }
    if (element.type === 'module-exports') {
      return element.symbols.map((symbol): TreeNode => ({ type: 'symbol', symbol }));
    }
    if (element.type === 'module-import') {
      return [];
    }
    if (element.type === 'file') {
      const symbols = await this.controller.getSymbolsByFile(vscode.Uri.parse(element.file.uri));
      return this.groupByKind(element.file, symbols.slice(0, MAX_SYMBOLS_PER_FILE));
    }
    if (element.type === 'kind') {
      return element.symbols.map((symbol) => ({ type: 'symbol', symbol }));
    }
    return [];
  }

  /**
   * 构造树节点展示。
   * Build the tree item for a node.
   *
   * @param element 树节点 / Tree node.
   * @returns VS Code 树节点 / VS Code tree item.
   */
  getTreeItem(element: TreeNode): vscode.TreeItem {
    if (element.type === 'module') {
      const item = new vscode.TreeItem(
        `module ${element.name}`,
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `module:${element.name}`;
      item.description = `${element.files.length} files`;
      item.iconPath = new vscode.ThemeIcon('symbol-namespace');
      return item;
    }

    if (element.type === 'module-imports') {
      const item = new vscode.TreeItem('Imports', vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `module-imports:${element.moduleName}`;
      item.description = `${element.imports.length}`;
      item.iconPath = new vscode.ThemeIcon('symbol-namespace');
      return item;
    }

    if (element.type === 'module-exports') {
      const item = new vscode.TreeItem('Exports', vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `module-exports:${element.moduleName}`;
      item.description = `${element.symbols.length}`;
      item.iconPath = new vscode.ThemeIcon('symbol-interface');
      return item;
    }

    if (element.type === 'module-import') {
      const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.None);
      item.id = `module-import:${element.name}`;
      item.tooltip = `import ${element.name};`;
      item.iconPath = new vscode.ThemeIcon('symbol-namespace');
      return item;
    }

    if (element.type === 'file') {
      const item = new vscode.TreeItem(
        path.basename(element.file.path),
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `file:${element.file.uri}`;
      const relative = vscode.workspace.asRelativePath(vscode.Uri.parse(element.file.uri));
      const directory = path.dirname(relative);
      item.description = directory === '.' ? '' : directory;
      item.tooltip = `${element.file.path}\n${element.file.symbolCount} symbols`;
      item.iconPath = new vscode.ThemeIcon('file-code');
      return item;
    }

    if (element.type === 'kind') {
      const item = new vscode.TreeItem(
        KIND_LABELS[element.kind],
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `kind:${element.file.uri}:${element.kind}`;
      item.description = `${element.symbols.length}`;
      item.iconPath = new vscode.ThemeIcon(KIND_ICONS[element.kind]);
      return item;
    }

    const symbol = element.symbol;
    const item = new vscode.TreeItem(symbol.name, vscode.TreeItemCollapsibleState.None);
    item.id = `symbol:${symbol.id}`;    item.description = symbol.signature || symbol.qualifiedName;
    item.tooltip = `${symbol.kind} ${symbol.qualifiedName}\n${symbol.uri}:${symbol.line + 1}`;
    item.iconPath = new vscode.ThemeIcon(KIND_ICONS[symbol.kind]);
    item.command = {
      command: 'codeatlas.openSymbol',
      title: 'Open symbol',
      arguments: [symbol.uri, symbol.line, symbol.character],
    };
    return item;
  }

  /** 释放事件发射器 / Dispose the event emitter. */
  dispose(): void {
    this.emitter.dispose();
  }

  /** 按模块与普通文件构造根节点 / Build root nodes grouped by module. */
  private buildRoot(files: FileRecord[]): TreeNode[] {
    const limited = files.slice(0, MAX_FILES);
    const modules = new Map<string, FileRecord[]>();
    const loose: FileNode[] = [];

    for (const file of limited) {
      if (file.moduleName) {
        const bucket = modules.get(file.moduleName) ?? [];
        bucket.push(file);
        modules.set(file.moduleName, bucket);
      } else {
        loose.push({ type: 'file', file });
      }
    }

    const moduleNodes: ModuleNode[] = [...modules.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, moduleFiles]) => ({ type: 'module', name, files: moduleFiles }));
    loose.sort((left, right) => left.file.path.localeCompare(right.file.path));
    return [...moduleNodes, ...loose];
  }

  /** 按种类分组符号 / Group symbols by kind. */
  private groupByKind(file: FileRecord, symbols: SymbolRecord[]): TreeNode[] {
    const groups = new Map<SymbolKind, SymbolRecord[]>();
    for (const symbol of symbols) {
      const bucket = groups.get(symbol.kind) ?? [];
      bucket.push(symbol);
      groups.set(symbol.kind, bucket);
    }

    const nodes: TreeNode[] = [];
    for (const kind of KIND_ORDER) {
      const bucket = groups.get(kind);
      if (bucket && bucket.length > 0) {
        nodes.push({ type: 'kind', file, kind, symbols: bucket });
      }
    }
    return nodes;
  }
}

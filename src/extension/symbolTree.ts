/**
 * @file 侧边栏符号树：当前文件按种类分页 + 模块 imports/exports。
 * Sidebar tree: current-file symbols grouped by kind with paging, plus module imports/exports.
 *
 * 职责 / Responsibilities:
 * - 跟随活动编辑器，只加载当前文件的符号计数与当前展开的分类页。
 * - 保留模块级 imports/exports 入口，但不加载整个工作区文件列表。
 * - 点击符号打开对应文件与位置。
 *
 * 边界 / Boundaries:
 * - 不访问数据库；数据来自 IndexController 的 Worker RPC。
 * - 不解析源码，不做语义分组。
 */

import path from 'node:path';
import * as vscode from 'vscode';
import type {
  FileRecord,
  ModuleStructure,
  ModuleSummary,
  SymbolKind,
  SymbolKindCount,
  SymbolRecord,
} from '../core/types';
import { isSupportedSourceFile } from '../core/scanner';
import { IndexController } from './controller';
import {
  SYMBOL_KIND_ICONS as KIND_ICONS,
  SYMBOL_KIND_LABELS as KIND_LABELS,
  SYMBOL_KIND_ORDER as KIND_ORDER,
} from './symbolKinds';

/** 每个分类每次加载的符号数 / Symbols loaded per kind page. */
const SYMBOL_PAGE_SIZE = 100;
/** 模块列表每页数量 / Modules loaded per page. */
const MODULE_PAGE_SIZE = 100;
/** 索引状态刷新防抖 / Index-status refresh debounce. */
const REFRESH_DEBOUNCE_MS = 400;

/** 当前活动文件 / Active file node. */
interface CurrentFileNode {
  type: 'current-file';
  uri: vscode.Uri;
  key: string;
  label: string;
}

/** 符号种类分组 / Symbol-kind group. */
interface KindNode {
  type: 'kind';
  uriKey: string;
  uri: vscode.Uri;
  kind: SymbolKind;
  count: number;
}

/** 符号节点 / Symbol node. */
interface SymbolNode {
  type: 'symbol';
  symbol: SymbolRecord;
  idPrefix: string;
}

/** 当前文件分类的“加载更多” / Load-more node for a file kind. */
interface MoreSymbolsNode {
  type: 'more-symbols';
  uriKey: string;
  kind: SymbolKind;
  remaining: number;
}

/** 模块根节点 / Modules root node. */
interface ModulesRootNode {
  type: 'modules-root';
}

/** 模块节点 / Module node. */
interface ModuleNode {
  type: 'module';
  name: string;
  files: number;
}

/** 模块 imports 分组 / Module imports section. */
interface ModuleImportsNode {
  type: 'module-imports';
  moduleName: string;
  imports: string[];
}

/** 模块 exports 分组 / Module exports section. */
interface ModuleExportsNode {
  type: 'module-exports';
  moduleName: string;
  count: number;
}

/** 单个 import 目标 / One imported module. */
interface ModuleImportNode {
  type: 'module-import';
  moduleName: string;
  name: string;
}

/** 模块列表的“加载更多” / Load-more node for the module list. */
interface MoreModulesNode {
  type: 'more-modules';
}

/** 模块 exports 的“加载更多” / Load-more node for module exports. */
interface MoreModuleExportsNode {
  type: 'more-module-exports';
  moduleName: string;
  remaining: number;
}

/** 空状态/提示节点 / Empty-state or hint node. */
interface MessageNode {
  type: 'message';
  label: string;
  description?: string;
  command?: string;
  /** 稳定节点 id，避免多个模块的空状态发生冲突 / Stable id for empty-state nodes. */
  id?: string;
}

/** 树节点联合类型 / Tree node union. */
type TreeNode =
  | CurrentFileNode
  | KindNode
  | SymbolNode
  | MoreSymbolsNode
  | ModulesRootNode
  | ModuleNode
  | ModuleImportsNode
  | ModuleExportsNode
  | ModuleImportNode
  | MoreModulesNode
  | MoreModuleExportsNode
  | MessageNode;

/** 分页缓存 / Paged result cache. */
interface PageState {
  items: SymbolRecord[];
  hasMore: boolean;
  loaded: boolean;
  loading?: Promise<void>;
}

/** 模块列表分页缓存 / Module list paging cache. */
interface ModuleListState {
  items: ModuleSummary[];
  hasMore: boolean;
  loaded: boolean;
  loading?: Promise<void>;
}

/**
 * 侧边栏符号树 Provider。
 * Sidebar symbol tree provider.
 */
export class SymbolTreeProvider implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined>();
  /** 树数据变化事件 / Tree data change event. */
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly counts = new Map<string, SymbolKindCount[]>();
  private readonly fileRecords = new Map<string, FileRecord | undefined>();
  private readonly symbolPages = new Map<string, PageState>();
  private readonly moduleExportsPages = new Map<string, PageState>();
  private readonly moduleStructures = new Map<string, ModuleStructure>();
  private readonly moduleList: ModuleListState = {
    items: [],
    hasMore: false,
    loaded: false,
  };
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * 最后一次有效的 C/C++ 活动文件。
   * Last valid active C/C++ file.
   *
   * 焦点进入 Webview/面板时 `activeTextEditor` 会变成 undefined；此时继续
   * 显示刚才的文件，而不是把整棵树变成空状态。
   */
  private currentFile: CurrentFileNode | undefined;
  /** 当前活动编辑器存在但不是支持的源文件 / Active editor exists but is unsupported. */
  private unsupportedActive = false;

  /**
   * 创建符号树。
   * Create the symbol tree.
   *
   * @param controller 索引控制器 / Index controller.
   */
  constructor(private readonly controller: IndexController) {
    this.updateCurrentFile(vscode.window.activeTextEditor);
    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => this.onActiveEditorChanged(editor)),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (this.activeKey() === document.uri.toString()) {
          this.scheduleRefresh();
        }
      }),
      controller.onDidChangeStatus((status) => {
        if (status.phase === 'ready') {
          this.scheduleRefresh();
        }
      }),
    );
  }

  /** 请求重建整棵树 / Request a full tree refresh. */
  refresh(): void {
    this.clearAllCaches();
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
    try {
      if (!element) {
        return this.buildRoot();
      }
      if (element.type === 'current-file') {
        return await this.getCurrentFileChildren(element);
      }
      if (element.type === 'kind') {
        return await this.getKindChildren(element);
      }
      if (element.type === 'modules-root') {
        return await this.getModulesRootChildren();
      }
      if (element.type === 'module') {
        return await this.getModuleChildren(element);
      }
      if (element.type === 'module-imports') {
        return element.imports.map(
          (name): TreeNode => ({
            type: 'module-import',
            moduleName: element.moduleName,
            name,
          }),
        );
      }
      if (element.type === 'module-exports') {
        return await this.getModuleExportsChildren(element);
      }
      return [];
    } catch (error) {
      return [
        {
          type: 'message',
          label: 'Index unavailable',
          description: error instanceof Error ? error.message : String(error),
        },
      ];
    }
  }

  /**
   * 构造树节点展示。
   * Build the tree item for a node.
   *
   * @param element 树节点 / Tree node.
   * @returns VS Code 树节点 / VS Code tree item.
   */
  getTreeItem(element: TreeNode): vscode.TreeItem {
    if (element.type === 'current-file') {
      const item = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = `current:${element.key}`;
      const relative = vscode.workspace.asRelativePath(element.uri, true);
      const directory = path.dirname(relative);
      item.description = directory === '.' ? '' : directory;
      item.tooltip = `${element.uri.fsPath}\nSymbols from the index; save to refresh.`;
      item.iconPath = new vscode.ThemeIcon('file-code');
      return item;
    }

    if (element.type === 'kind') {
      const item = new vscode.TreeItem(
        KIND_LABELS[element.kind],
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `kind:${element.uriKey}:${element.kind}`;
      item.description = `${element.count}`;
      item.iconPath = new vscode.ThemeIcon(KIND_ICONS[element.kind]);
      return item;
    }

    if (element.type === 'more-symbols') {
      const item = new vscode.TreeItem(
        `Load more (${element.remaining} remaining)`,
        vscode.TreeItemCollapsibleState.None,
      );
      item.id = `more:${element.uriKey}:${element.kind}`;
      item.iconPath = new vscode.ThemeIcon('chevron-down');
      item.command = {
        command: 'codeatlas.symbolTree.loadMoreSymbols',
        title: 'Load more symbols',
        arguments: [element.uriKey, element.kind],
      };
      return item;
    }

    if (element.type === 'modules-root') {
      const item = new vscode.TreeItem('Modules', vscode.TreeItemCollapsibleState.Collapsed);
      item.id = 'modules';
      item.description = 'C++ modules';
      item.iconPath = new vscode.ThemeIcon('symbol-namespace');
      return item;
    }

    if (element.type === 'module') {
      const item = new vscode.TreeItem(
        `module ${element.name}`,
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `module:${element.name}`;
      item.description = `${element.files} files`;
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
      item.description = `${element.count}`;
      item.iconPath = new vscode.ThemeIcon('symbol-interface');
      return item;
    }

    if (element.type === 'module-import') {
      const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.None);
      item.id = `module-import:${element.moduleName}:${element.name}`;
      item.tooltip = `import ${element.name};`;
      item.iconPath = new vscode.ThemeIcon('symbol-namespace');
      return item;
    }

    if (element.type === 'more-modules') {
      const item = new vscode.TreeItem(
        'Load more modules',
        vscode.TreeItemCollapsibleState.None,
      );
      item.id = 'more-modules';
      item.iconPath = new vscode.ThemeIcon('chevron-down');
      item.command = {
        command: 'codeatlas.symbolTree.loadMoreModules',
        title: 'Load more modules',
      };
      return item;
    }

    if (element.type === 'more-module-exports') {
      const item = new vscode.TreeItem(
        `Load more (${element.remaining} remaining)`,
        vscode.TreeItemCollapsibleState.None,
      );
      item.id = `more-module-exports:${element.moduleName}`;
      item.iconPath = new vscode.ThemeIcon('chevron-down');
      item.command = {
        command: 'codeatlas.symbolTree.loadMoreModuleExports',
        title: 'Load more module exports',
        arguments: [element.moduleName],
      };
      return item;
    }

    if (element.type === 'message') {
      const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
      item.id = element.id ?? `message:${element.label}:${element.description ?? ''}`;
      item.description = element.description;
      item.iconPath = new vscode.ThemeIcon('info');
      if (element.command) {
        item.command = { command: element.command, title: element.label };
      }
      return item;
    }

    const symbol = element.symbol;
    const item = new vscode.TreeItem(symbol.name, vscode.TreeItemCollapsibleState.None);
    item.id = `${element.idPrefix}:${symbol.id}`;
    item.description = symbol.signature || symbol.qualifiedName;
    item.tooltip = `${symbol.kind} ${symbol.qualifiedName}\n${symbol.uri}:${symbol.line + 1}`;
    item.iconPath = new vscode.ThemeIcon(KIND_ICONS[symbol.kind]);
    item.command = {
      command: 'codeatlas.openSymbol',
      title: 'Open symbol',
      arguments: [symbol.uri, symbol.line, symbol.character],
    };
    return item;
  }

  /**
   * 加载当前文件下一分类页。
   * Load the next page of a current-file kind.
   *
   * @param uriKey 文件 URI 字符串 / File URI string.
   * @param kind 符号种类 / Symbol kind.
   */
  async loadMoreSymbols(uriKey: string, kind: SymbolKind): Promise<void> {
    const state = this.symbolPages.get(this.kindPageKey(uriKey, kind));
    if (!state?.hasMore || state.loading) {
      return;
    }
    state.loading = (async () => {
      const page = await this.controller.getSymbolsByFilePage(
        vscode.Uri.parse(uriKey),
        kind,
        state.items.length,
        SYMBOL_PAGE_SIZE,
      );
      state.items.push(...page.items);
      state.hasMore = page.hasMore;
      state.loaded = true;
    })();
    try {
      await state.loading;
    } finally {
      state.loading = undefined;
    }
    this.emitter.fire(undefined);
  }

  /** 加载下一批模块 / Load the next module page. */
  async loadMoreModules(): Promise<void> {
    if (!this.moduleList.hasMore || this.moduleList.loading) {
      return;
    }
    this.moduleList.loading = (async () => {
      const rows = await this.controller.listModules(
        MODULE_PAGE_SIZE + 1,
        this.moduleList.items.length,
      );
      this.moduleList.items.push(...rows.slice(0, MODULE_PAGE_SIZE));
      this.moduleList.hasMore = rows.length > MODULE_PAGE_SIZE;
      this.moduleList.loaded = true;
    })();
    try {
      await this.moduleList.loading;
    } finally {
      this.moduleList.loading = undefined;
    }
    this.emitter.fire(undefined);
  }

  /**
   * 加载模块导出的下一页。
   * Load the next page of module exports.
   *
   * @param moduleName 模块名 / Module name.
   */
  async loadMoreModuleExports(moduleName: string): Promise<void> {
    const key = this.moduleExportsKey(moduleName);
    const state = this.moduleExportsPages.get(key);
    if (!state?.hasMore || state.loading) {
      return;
    }
    state.loading = (async () => {
      const page = await this.controller.getModuleExportsPage(
        moduleName,
        state.items.length,
        SYMBOL_PAGE_SIZE,
      );
      state.items.push(...page.items);
      state.hasMore = page.hasMore;
      state.loaded = true;
    })();
    try {
      await state.loading;
    } finally {
      state.loading = undefined;
    }
    this.emitter.fire(undefined);
  }

  /** 释放事件发射器与监听 / Dispose the emitter and listeners. */
  dispose(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.emitter.dispose();
  }

  /** 活动文件变化：只丢弃当前文件缓存 / Active-file change discards current-file caches. */
  private onActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
    if (!editor) {
      // 焦点进入 Webview 时不丢上下文；保持当前文件。
      this.emitter.fire(undefined);
      return;
    }
    const next = this.toCurrentFile(editor);
    if (!next) {
      this.unsupportedActive = true;
      this.currentFile = undefined;
      this.clearCurrentCaches();
      this.emitter.fire(undefined);
      return;
    }
    this.unsupportedActive = false;
    if (this.currentFile?.key !== next.key) {
      this.currentFile = next;
      this.clearCurrentCaches();
    }
    this.emitter.fire(undefined);
  }

  /** 记录活动编辑器中的受支持源文件 / Remember a supported active source file. */
  private updateCurrentFile(editor: vscode.TextEditor | undefined): void {
    if (!editor) {
      return;
    }
    const next = this.toCurrentFile(editor);
    if (next) {
      this.currentFile = next;
      this.unsupportedActive = false;
    } else {
      this.currentFile = undefined;
      this.unsupportedActive = true;
    }
  }

  /** 把编辑器转成当前文件节点 / Convert an editor to a current-file node. */
  private toCurrentFile(editor: vscode.TextEditor): CurrentFileNode | undefined {
    const document = editor.document;
    if (document.uri.scheme !== 'file' || !isSupportedSourceFile(document.uri.fsPath)) {
      return undefined;
    }
    return {
      type: 'current-file',
      uri: document.uri,
      key: document.uri.toString(),
      label: path.basename(document.uri.fsPath),
    };
  }

  /** 索引状态变化后合并刷新 / Coalesce refreshes after index-status changes. */
  private scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.clearCurrentCaches();
      this.clearModuleCaches();
      this.emitter.fire(undefined);
    }, REFRESH_DEBOUNCE_MS);
  }

  /** 根节点：当前文件 + 模块入口 / Root: active file plus module entry. */
  private buildRoot(): TreeNode[] {
    if (!this.currentFile) {
      return [
        {
          type: 'message',
          label: this.unsupportedActive
            ? 'Current file is not a supported source file'
            : 'No active C/C++ file',
          description: this.unsupportedActive
            ? 'Open a C/C++ or DTS file.'
            : 'Open a source file or search symbols.',
          command: 'codeatlas.openSearch',
        },
        { type: 'modules-root' },
      ];
    }
    return [this.currentFile, { type: 'modules-root' }];
  }

  /** 当前文件的分类节点 / Kind nodes for the active file. */
  private async getCurrentFileChildren(element: CurrentFileNode): Promise<TreeNode[]> {
    const counts = await this.loadCounts(element);
    if (counts.length === 0) {
      const record = await this.loadFileRecord(element);
      return [
        record
          ? {
              type: 'message',
              label: 'No symbols in this file',
              id: `current-empty:${element.key}`,
            }
          : {
              type: 'message',
              label: 'File is not indexed',
              description: 'Index the current file to show symbols.',
              command: 'codeatlas.indexCurrentFile',
              id: `current-unindexed:${element.key}`,
            },
      ];
    }
    const byKind = new Map(counts.map((entry) => [entry.kind, entry.count]));
    return KIND_ORDER.filter((kind) => (byKind.get(kind) ?? 0) > 0).map(
      (kind): TreeNode => ({
        type: 'kind',
        uriKey: element.key,
        uri: element.uri,
        kind,
        count: byKind.get(kind) ?? 0,
      }),
    );
  }

  /** 某一分类的已加载页 / Loaded page for one kind. */
  private async getKindChildren(element: KindNode): Promise<TreeNode[]> {
    const key = this.kindPageKey(element.uriKey, element.kind);
    const state = await this.loadSymbolPage(key, element);
    const nodes: TreeNode[] = state.items.map((symbol) => ({
      type: 'symbol',
      symbol,
      idPrefix: key,
    }));
    if (state.hasMore) {
      nodes.push({
        type: 'more-symbols',
        uriKey: element.uriKey,
        kind: element.kind,
        remaining: Math.max(0, element.count - state.items.length),
      });
    }
    return nodes;
  }

  /** 模块列表子节点 / Module-list children. */
  private async getModulesRootChildren(): Promise<TreeNode[]> {
    const state = await this.loadModuleList();
    if (state.items.length === 0) {
      return [{ type: 'message', label: 'No C++ modules indexed', id: 'modules-empty' }];
    }
    const nodes: TreeNode[] = state.items.map((module) => ({
      type: 'module',
      name: module.name,
      files: module.files,
    }));
    if (state.hasMore) {
      nodes.push({ type: 'more-modules' });
    }
    return nodes;
  }

  /** 模块的 imports/exports 分组 / Module imports/exports sections. */
  private async getModuleChildren(element: ModuleNode): Promise<TreeNode[]> {
    const structure = await this.loadModuleStructure(element.name);
    const nodes: TreeNode[] = [];
    if (structure.imports.length > 0) {
      nodes.push({
        type: 'module-imports',
        moduleName: element.name,
        imports: structure.imports,
      });
    }
    if (structure.exportCount > 0) {
      nodes.push({
        type: 'module-exports',
        moduleName: element.name,
        count: structure.exportCount,
      });
    }
    if (nodes.length === 0) {
      nodes.push({
        type: 'message',
        label: 'No imports or exports',
        id: `module-empty:${element.name}`,
      });
    }
    return nodes;
  }

  /** 模块导出的已加载页 / Loaded page for module exports. */
  private async getModuleExportsChildren(element: ModuleExportsNode): Promise<TreeNode[]> {
    const key = this.moduleExportsKey(element.moduleName);
    const state = await this.loadModuleExportsPage(key, element);
    const nodes: TreeNode[] = state.items.map((symbol) => ({
      type: 'symbol',
      symbol,
      idPrefix: key,
    }));
    if (state.hasMore) {
      nodes.push({
        type: 'more-module-exports',
        moduleName: element.moduleName,
        remaining: Math.max(0, element.count - state.items.length),
      });
    }
    return nodes;
  }

  /** 读取当前文件分类计数 / Load kind counts for the active file. */
  private async loadCounts(node: CurrentFileNode): Promise<SymbolKindCount[]> {
    const cached = this.counts.get(node.key);
    if (cached) {
      return cached;
    }
    const counts = await this.controller.getSymbolKindCounts(node.uri);
    this.counts.set(node.key, counts);
    return counts;
  }

  /** 读取当前文件记录 / Load the active file record. */
  private async loadFileRecord(node: CurrentFileNode): Promise<FileRecord | undefined> {
    if (this.fileRecords.has(node.key)) {
      return this.fileRecords.get(node.key);
    }
    const record = await this.controller.getFileRecord(node.uri);
    this.fileRecords.set(node.key, record);
    return record;
  }

  /** 读取当前文件分类页 / Load a current-file kind page. */
  private async loadSymbolPage(key: string, node: KindNode): Promise<PageState> {
    const cached = this.symbolPages.get(key);
    if (cached) {
      if (cached.loading) {
        await cached.loading;
      }
      return cached;
    }
    const state: PageState = { items: [], hasMore: false, loaded: false };
    this.symbolPages.set(key, state);
    state.loading = (async () => {
      const page = await this.controller.getSymbolsByFilePage(
        node.uri,
        node.kind,
        0,
        SYMBOL_PAGE_SIZE,
      );
      state.items = page.items;
      state.hasMore = page.hasMore;
      state.loaded = true;
    })();
    try {
      await state.loading;
    } finally {
      state.loading = undefined;
    }
    return state;
  }

  /** 读取模块列表第一页 / Load the first module page. */
  private async loadModuleList(): Promise<ModuleListState> {
    if (this.moduleList.loaded) {
      return this.moduleList;
    }
    if (this.moduleList.loading) {
      await this.moduleList.loading;
      return this.moduleList;
    }
    this.moduleList.loading = (async () => {
      const rows = await this.controller.listModules(MODULE_PAGE_SIZE + 1, 0);
      this.moduleList.items = rows.slice(0, MODULE_PAGE_SIZE);
      this.moduleList.hasMore = rows.length > MODULE_PAGE_SIZE;
      this.moduleList.loaded = true;
    })();
    try {
      await this.moduleList.loading;
    } finally {
      this.moduleList.loading = undefined;
    }
    return this.moduleList;
  }

  /** 读取模块结构 / Load module structure. */
  private async loadModuleStructure(name: string): Promise<ModuleStructure> {
    const cached = this.moduleStructures.get(name);
    if (cached) {
      return cached;
    }
    const structure = await this.controller.getModuleStructure(name);
    this.moduleStructures.set(name, structure);
    return structure;
  }

  /** 读取模块导出第一页 / Load the first module exports page. */
  private async loadModuleExportsPage(
    key: string,
    node: ModuleExportsNode,
  ): Promise<PageState> {
    const cached = this.moduleExportsPages.get(key);
    if (cached) {
      if (cached.loading) {
        await cached.loading;
      }
      return cached;
    }
    const state: PageState = { items: [], hasMore: false, loaded: false };
    this.moduleExportsPages.set(key, state);
    state.loading = (async () => {
      const page = await this.controller.getModuleExportsPage(
        node.moduleName,
        0,
        SYMBOL_PAGE_SIZE,
      );
      state.items = page.items;
      state.hasMore = page.hasMore;
      state.loaded = true;
    })();
    try {
      await state.loading;
    } finally {
      state.loading = undefined;
    }
    return state;
  }

  /** 当前文件分页缓存键 / Page cache key for a file kind. */
  private kindPageKey(uriKey: string, kind: SymbolKind): string {
    return `kind:${uriKey}:${kind}`;
  }

  /** 模块导出分页缓存键 / Page cache key for module exports. */
  private moduleExportsKey(moduleName: string): string {
    return `module:${moduleName}:exports`;
  }

  /** 当前显示文件 URI 字符串 / Displayed-file URI string. */
  private activeKey(): string | undefined {
    return this.currentFile?.key;
  }

  /** 清除当前文件缓存 / Clear current-file caches. */
  private clearCurrentCaches(): void {
    this.counts.clear();
    this.fileRecords.clear();
    this.symbolPages.clear();
  }

  /** 清除模块缓存 / Clear module caches. */
  private clearModuleCaches(): void {
    this.moduleExportsPages.clear();
    this.moduleStructures.clear();
    this.moduleList.items = [];
    this.moduleList.hasMore = false;
    this.moduleList.loaded = false;
    this.moduleList.loading = undefined;
  }

  /** 清除所有缓存 / Clear all caches. */
  private clearAllCaches(): void {
    this.clearCurrentCaches();
    this.clearModuleCaches();
  }
}

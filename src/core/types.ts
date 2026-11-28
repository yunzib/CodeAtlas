/**
 * @file 公共类型定义：主线程、Worker、索引器与存储层共享的数据结构。
 * Shared type definitions for the extension host, worker, indexer, and store.
 *
 * 职责 / Responsibilities:
 * - 定义符号、文件、索引状态、配置与 RPC 消息的公共类型。
 * 边界 / Boundaries:
 * - 不包含运行时逻辑，不依赖 vscode。
 */

import type { DialectMode } from './dialect/types';

/**
 * 文件内位置，用于 include/module 跳转结果。
 * A file location used by include/module resolution.
 *
 * 与 SymbolRecord 不同，它不要求目标已建立符号索引；`#include "x.h"` 可以
 * 直接跳到尚未索引的头文件。
 * Unlike SymbolRecord, the target need not be symbol-indexed.
 */
export interface SourceLocation {
  /** 规范文件 URI / Canonical file URI. */
  uri: string;
  /** 行（0-based）/ 0-based line. */
  line: number;
  /** 列（0-based）/ 0-based character. */
  character: number;
}

/** 定义兜底命中的位置，带结束范围 / Fallback definition hit with an end range. */
export interface FallbackLocation extends SourceLocation {
  /** 结束行（0-based）/ 0-based end line. */
  endLine: number;
  /** 结束列（0-based）/ 0-based end character. */
  endCharacter: number;
}

/** 符号种类 / Symbol kinds indexed by the extractor. */
export type SymbolKind =
  | 'function'
  | 'method'
  | 'class'
  | 'struct'
  | 'union'
  | 'enum'
  | 'enumerator'
  | 'namespace'
  | 'macro'
  | 'variable'
  | 'field'
  | 'type_alias'
  | 'concept'
  /** Device Tree 节点 / Device-tree node. */
  | 'dts_node'
  /** Device Tree 标签 / Device-tree label. */
  | 'dts_label';

/** 符号角色 / Whether the occurrence defines or declares the symbol. */
export type SymbolRole = 'definition' | 'declaration';

/**
 * 从语法树提取出的符号，尚未写入数据库。
 * A symbol extracted from a syntax tree, not yet stored.
 *
 * 位置字段与 VS Code 的 Position 一致，均为 0-based；数据库按原值存储，
 * 避免在索引层与视图层之间反复做 1-based/0-based 转换。
 * Position fields follow VS Code's 0-based convention and are stored as-is.
 */
export interface ExtractedSymbol {
  /** 所属文件的 file URI / File URI that owns the symbol. */
  uri: string;
  /** 未限定名字，例如 `schedule` / Unqualified name, e.g. `schedule`. */
  name: string;
  /** 带作用域的限定名，例如 `kernel::schedule` / Scope-qualified name. */
  qualifiedName: string;
  kind: SymbolKind;
  role: SymbolRole;
  /** 名字起始行（0-based）/ Zero-based start line of the name token. */
  line: number;
  /** 名字起始列（0-based）/ Zero-based start column of the name token. */
  character: number;
  /** 名字结束行（0-based）/ Zero-based end line of the name token. */
  endLine: number;
  /** 名字结束列（0-based）/ Zero-based end column of the name token. */
  endCharacter: number;
  /**
   * 声明/定义整体结束行（0-based），用于判断光标位于哪个容器内。
   * End line of the whole declaration/definition, used for enclosing-scope lookup.
   */
  rangeEndLine: number;
  /** 整体结束列（0-based）/ End column of the whole declaration/definition. */
  rangeEndCharacter: number;
  /**
   * 是否具有文件/模块内部链接性。
   * Whether the symbol has internal (file/module) linkage.
   *
   * 源文件中的 `static` 函数/变量、匿名 namespace 内的符号不能跨文件使用；
   * 头文件里的 `static inline` 会被每个包含者使用，因此不标记。
   * `static` in source files and anonymous namespaces; header statics stay shared.
   */
  fileLocal: boolean;
  /** 外层命名空间/类作用域，不含自身名字 / Enclosing scope, excluding the symbol itself. */
  scope: string;
  /** C++20 模块名；非模块文件为空串 / Module name, empty for non-module files. */
  moduleName: string;
  /** 是否位于条件编译分支内，仅用于排序降权 / Whether inside a conditional branch; ranking only. */
  conditional: boolean;
  /** 合并后的条件表达式，仅用于展示与排序 / Combined condition expression for display and ranking only. */
  conditionalExpr: string;
  /** 条件编译是否应提高排序优先级；仅来自 L1 defines，不做活跃判断 / Ranking boost from L1 defines only. */
  conditionScore: number;
  /** 是否由 `export` 声明导出 / Whether declared with `export`. */
  isExport: boolean;
  /** 声明首行摘要，最长 160 字符 / First-line declaration signature, capped at 160 chars. */
  signature: string;
}

/**
 * 一条 `#include` 指令。
 * One `#include` directive occurrence.
 *
 * 只记录目标名与位置，不保存解析后的路径；解析依赖工作区/includePaths，
 * 在查询期做更稳妥，也避免索引时对每个 include 做文件系统探测。
 * Targets are resolved at query time; no filesystem probing during extraction.
 */
export interface ExtractedInclude {
  /** include 目标，例如 `quickjs.h` / Include target. */
  name: string;
  /** 双引号 include / Whether the directive used quotes. */
  quoted: boolean;
  /** 行（0-based）/ 0-based line. */
  line: number;
  /** 列（0-based）/ 0-based column. */
  character: number;
  /** 结束行 / End line. */
  endLine: number;
  /** 结束列 / End column. */
  endCharacter: number;
}

/**
 * 一条 `import` 指令及其位置。
 * One `import` directive with its source range.
 *
 * 只用于当前文档诊断；不写入索引库，避免为 import 位置增加存储成本。
 * Used by current-document diagnostics only; import ranges are not persisted.
 */
export interface ImportDirective {
  /** 模块名或 header unit 文本 / Module name or header-unit text. */
  name: string;
  /** 行（0-based）/ 0-based line. */
  line: number;
  /** 列（0-based）/ 0-based column. */
  character: number;
  /** 结束行 / End line. */
  endLine: number;
  /** 结束列 / End column. */
  endCharacter: number;
}

/**
 * 当前文档的模块与指令信息。
 * Module and directive information for one document.
 *
 * 由同一次 Tree-sitter 解析产出，供诊断规则使用；不构建完整符号表。
 * Produced by the same parse as the syntax snapshot; no full symbol list is built.
 */
export interface DocumentDirectives {
  /** `module` 声明名；没有时为空串 / Declared module name, empty when absent. */
  moduleName: string;
  /** import 指令 / Import directives. */
  imports: ImportDirective[];
  /** include 指令 / Include directives. */
  includes: ExtractedInclude[];
}

/**
 * include 解析结果。
 * Result of resolving one include target.
 *
 * `found` 表示目标存在；`indexed` 表示目标已在索引库。诊断只能使用
 * `indexMissing: false` 的解析，避免为了报错而触发后台索引。
 * `indexed` tells whether the target is in the index; diagnostics must not trigger indexing.
 */
export interface IncludeResolution {
  /** 是否找到目标 / Whether a target was found. */
  found: boolean;
  /** 目标是否已索引 / Whether the target is already indexed. */
  indexed: boolean;
  /** 跳转位置；未找到时省略 / Navigation location, omitted when not found. */
  location?: SourceLocation;
  /** 解析途径 / Resolution route. */
  via: 'candidate' | 'index-suffix' | 'scan-suffix' | 'none';
}

/**
 * 模块目标的只读解析结果。
 * Read-only module target resolution result.
 *
 * 供 Hover 显示模块源文件与索引状态；不触发后台补索引。
 * Used by hover to show the module source and index status without indexing.
 */
export interface ModuleResolution {
  /** 是否找到目标 / Whether a target was found. */
  found: boolean;
  /** 目标是否已索引 / Whether the target is already indexed. */
  indexed: boolean;
  /** 模块源文件位置；未找到时省略 / Module source location, omitted when absent. */
  location?: SourceLocation;
}

/**
 * include 路径补全候选。
 * One include-path completion candidate.
 *
 * `name` 已包含用户输入的目录前缀，可直接替换当前路径片段；目录以 `/` 结尾。
 * `name` already includes the typed directory prefix and directories end with `/`.
 */
export interface IncludeCompletionEntry {
  /** 可插入的路径 / Insertable path. */
  name: string;
  /** 是否为目录 / Whether the candidate is a directory. */
  directory: boolean;
  /** 读取该候选的根目录 / Root directory the entry was read from. */
  root: string;
}

/** 数据库中的符号记录 / A symbol record loaded from the database. */
export interface SymbolRecord extends ExtractedSymbol {
  id: number;
  fileId: number;
}

/**
 * 数据库中的文件索引记录。
 * A file row in the index database.
 *
 * `mtimeMs` 与 `size` 是增量索引的唯一判据：只有两者同时未变才跳过重解析。
 * They are the only incremental signals: a file is skipped only when both match.
 */
export interface FileRecord {
  id: number;
  uri: string;
  path: string;
  /** 文件 mtime，epoch 毫秒 / File mtime in epoch milliseconds. */
  mtimeMs: number;
  size: number;
  moduleName: string;
  symbolCount: number;
  /** 解析错误标记，0 或 1 / Parse-error flag, 0 or 1. */
  parseErrors: number;
  /** 写入索引的时间，epoch 毫秒 / Time indexed, in epoch milliseconds. */
  indexedAt: number;
}

/**
 * 写入索引前的文件元数据，不包含数据库生成的 id 与时间戳。
 * File metadata before insertion, without database-generated id or timestamps.
 */
export interface FileMeta {
  uri: string;
  path: string;
  mtimeMs: number;
  size: number;
  moduleName: string;
  /** 文件 import 的模块名 / Modules imported by this file. */
  imports: string[];
  /** 文件中的 `#include` 指令 / Include directives in the file. */
  includes: ExtractedInclude[];
  symbolCount: number;
  parseErrors: number;
}

/**
 * 索引配置，来自 VS Code 设置。
 * Index configuration received from VS Code settings.
 *
 * 工作区默认全扫，`exclude` 用于跳过工作区内目录；`includePaths` 用于加入
 * 工作区外的目录。不要据此宣称支持构建系统。
 * The workspace is scanned by default; exclude prunes it, includePaths adds external roots.
 */
export interface IndexConfig {
  /** 工作区内排除 glob，相对每个扫描根 / Workspace exclusion globs relative to each scan root. */
  exclude: string[];
  /** 单文件大小上限（KB），超过则跳过 / Per-file size cap in KB. */
  maxFileSizeKB: number;
  /**
   * 额外扫描根（工作区外/相对工作区根或绝对路径）。
   * External scan roots, relative to a workspace root or absolute.
   *
   * 项目配置的 `include` 与 `includePaths` 都会合并到这里。
   * Project-config `include` and `includePaths` are merged into this list.
   */
  includePaths: string[];
  /**
   * 只用于 include 解析、不参与全量扫描的根。
   * Resolve-only include roots; never scanned.
   *
   * 项目配置里 `{ path, scan: false }` 的条目进入这里。
   * Entries configured with `scan: false` land here.
   */
  resolvePaths?: string[];
  /**
   * 模块名 → 模块源文件；`std` / `std.compat` 及工作区外模块使用。
   * Module name to module source file, including `std` / `std.compat`.
   */
  modules?: Record<string, string>;
  /**
   * F12 include 闭包兜底的层数；0 关闭，默认 2。
   * Include-closure depth for the definition fallback; 0 disables it.
   */
  resolveDepth?: number;
  /** L1：用户宏，仅用于条件分支排序 / L1 macros used only for conditional ranking. */
  defines: string[];
  /** 返回给视图的最大候选数 / Maximum candidates returned to views. */
  maxCandidates: number;
  /**
   * 解析 Worker 线程数；默认 1，按 CPU/内存上限夹紧。
   * Parse worker thread count; default 1, clamped by CPU/memory limits.
   */
  parseWorkersThread: number;
  /**
   * 源码方言；默认 `auto`，按文件所在的源码树识别，识别不出时不做任何处理。
   * Source-tree dialect; `auto` detects per file and leaves unknown trees untouched.
   */
  dialect?: DialectMode;
  /**
   * 目标架构名（如 `arm64`），只影响 include 解析与路径排序。
   * Target architecture name (e.g. `arm64`); affects include resolution and ordering only.
   *
   * 留空时从当前文件路径里的 `/arch/<name>/` 推断；仍推断不出则不做架构偏好。
   * Empty means infer from the current file's `/arch/<name>/` segment.
   */
  arch?: string;
  /**
   * 用户追加的透明宏；`name` 只遮宏名，`name(...)` 连同括号参数。
   * Extra transparent macros; `name` or `name(...)`.
   */
  transparentMacros?: string[];
}

/** 索引阶段 / Indexing phases exposed to the status bar. */
export type IndexPhase =
  | 'idle'
  | 'scanning'
  | 'indexing'
  | 'finalizing'
  | 'ready'
  | 'error'
  | 'disabled';

/**
 * 索引状态事件，由 Worker 推送给状态栏。
 * Status event emitted by the worker to the status bar.
 *
 * `indexedFiles` 是数据库中已成功索引的文件总数，而 `processedFiles`
 * 是本轮扫描已经处理过的数量；两者在增量索引时可能不同。
 * `indexedFiles` is the total in the database, `processedFiles` is this pass.
 */
export interface IndexStatus {
  phase: IndexPhase;
  /** 本轮扫描发现的文件数 / Files discovered in this pass. */
  totalFiles: number;
  /** 本轮已处理文件数 / Files processed in this pass. */
  processedFiles: number;
  /** 数据库中已索引文件总数 / Total files present in the database. */
  indexedFiles: number;
  /** 数据库中的符号总数 / Total symbols in the database. */
  symbols: number;
  /** 供状态栏展示的附加信息 / Optional detail for the status bar. */
  message?: string;
}

/**
 * 搜索选项。
 * Options for symbol search.
 *
 * `currentUri`/`currentLine` 只影响排序偏向（同文件、近距离优先），
 * 不改变匹配条件，避免“跳转结果随光标漂移”破坏可预测性。
 * They only bias ranking; matching itself stays cursor-independent.
 */
export interface SearchOptions {
  /** 用户输入或光标处的名字 / User query or identifier under the cursor. */
  query: string;
  /** 最大候选数，由存储层再次夹紧 / Candidate cap, clamped by the store. */
  limit: number;
  /** 当前文件，用于同文件优先 / Current file, used for same-file preference. */
  currentUri?: string;
  /** 当前行（0-based），用于距离排序 / Current 0-based line, used for distance ranking. */
  currentLine?: number;
  /** 仅在这些符号种类中查找；空数组表示不返回候选 / Restrict to these kinds; [] yields none. */
  kinds?: SymbolKind[];
  /**
   * 优先返回的符号种类；不匹配的候选仍保留，只在排序中靠后。
   * Preferred kinds are ranked first but never remove candidates.
   *
   * 语法高亮的种类判断可能出错；硬过滤会让可跳转的符号直接消失，
   * 因此这里只做排序偏好，把“宁可不跳”改成“宁可排后”。
   * Token classification can be wrong, so this must not hard-filter.
   */
  preferredKinds?: SymbolKind[];
  /** 光标前的限定作用域，例如 `Button` 或 `ui::Button` / Qualifier before the cursor. */
  scope?: string;
  /**
   * 优先匹配的符号作用域，例如成员访问推断出的结构体标签。
   * Preferred symbol scopes, e.g. a struct tag inferred from a member access.
   *
   * 与 `scope` 不同，这是软偏好：不匹配的候选仍保留，只排后。
   * Unlike `scope`, this only reorders candidates and never filters them.
   */
  preferredScopes?: string[];
  /**
   * 仅返回这些模块中的符号；空串表示无模块文件。
   * Restrict results to these modules; "" selects files without a module.
   */
  modules?: string[];
  /** 目录前缀过滤；统一用 `/` 分隔 / Directory prefix filter using `/`. */
  pathPrefix?: string;
  /** 分页偏移（0-based）/ 0-based paging offset. */
  offset?: number;
  /**
   * 是否优先当前文件；默认 true。
   * Prefer the current file; defaults to true when `currentUri` is set.
   */
  preferCurrentFile?: boolean;
  /**
   * 是否优先当前光标所在作用域；默认 false。
   * Prefer the scope enclosing the cursor; defaults to false.
   */
  preferCurrentScope?: boolean;
}

/** 搜索分页结果 / Paged search result. */
export interface SearchPage {
  /** 当前页符号 / Symbols in this page. */
  items: SymbolRecord[];
  /** 是否还有下一页 / Whether another page is available. */
  hasMore: boolean;
}

/** 单个文件的符号种类计数 / Symbol-kind count for one file. */
export interface SymbolKindCount {
  /** 符号种类 / Symbol kind. */
  kind: SymbolKind;
  /** 该种类的符号总数 / Total symbols of this kind. */
  count: number;
}

/** 符号分页结果 / Paged symbol result. */
export interface SymbolPage {
  /** 当前页符号 / Symbols in this page. */
  items: SymbolRecord[];
  /** 是否还有下一页 / Whether another page is available. */
  hasMore: boolean;
}

/** 模块结构摘要，不包含文件与导出明细 / Module structure summary without files or exports. */
export interface ModuleStructure {
  /** 模块名 / Module name. */
  name: string;
  /** 这些文件 import 的模块 / Modules imported by the module's files. */
  imports: string[];
  /** 导出符号总数 / Total exported symbols. */
  exportCount: number;
}

/** 搜索面板的模块筛选项 / Module facet for the search panel. */
export interface ModuleSummary {
  /** 模块名 / Module name. */
  name: string;
  /** 文件数 / Number of files. */
  files: number;
}

/** 未解析 import 汇总 / Unresolved import summary. */
export interface UnresolvedImportSummary {
  /** import 名 / Import name. */
  name: string;
  /** 引用该模块的文件数 / Number of importing files. */
  importers: number;
}

/** 重复模块接口分组 / Duplicate module-interface group. */
export interface DuplicateModuleInterface {
  /** 模块名 / Module name. */
  name: string;
  /** 同名接口文件，按路径排序 / Interface files with the same name, sorted by path. */
  files: FileRecord[];
}

/**
 * 工作区诊断报告。
 * Workspace diagnostics report.
 *
 * 列表有上限，计数始终完整；`truncated` 表示任一列表被截断。
 * Lists are capped while totals stay complete; `truncated` flags any capped list.
 */
export interface WorkspaceDiagnosticsReport {
  /** 解析错误文件列表 / Parse-error file list. */
  parseErrorFiles: FileRecord[];
  /** 解析错误文件总数 / Total parse-error files. */
  parseErrorFileCount: number;
  /** 未解析 import 列表 / Unresolved import list. */
  unresolvedImports: UnresolvedImportSummary[];
  /** 未解析 import 总数 / Total unresolved imports. */
  unresolvedImportCount: number;
  /** 重复模块接口列表 / Duplicate module-interface groups. */
  duplicateModuleInterfaces: DuplicateModuleInterface[];
  /** 重复模块接口总数 / Total duplicate module-interface groups. */
  duplicateModuleInterfaceCount: number;
  /** 是否有列表被截断 / Whether any list is capped. */
  truncated: boolean;
}

/**
 * 索引器初始化参数。
 * Parameters used to initialize the worker-side indexer.
 *
 * 路径必须是绝对路径：Worker 的 cwd 与扩展宿主无关，相对路径会随启动方式漂移。
 * All paths must be absolute because the worker's cwd is not the workspace root.
 */
export interface IndexerInitOptions {
  /** 工作区根目录绝对路径，可多个 / Absolute workspace roots. */
  folders: string[];
  /** 索引数据库缓存目录 / Directory for the index database. */
  cacheDir: string;
  /** WASM 资源目录（dist/wasm）/ Directory containing the WASM assets. */
  wasmDir: string;
  /** 解析 Worker 入口路径（dist/parseWorker.js）；省略时禁用解析池 / Parse worker entry path. */
  parseWorkerPath?: string;
  config: IndexConfig;
}

/**
 * 索引落盘失败事件。
 * Index persistence failure event.
 *
 * 保存失败时索引仍在内存可用，但窗口关闭后会丢失；扩展层用该事件提示用户。
 * The in-memory index stays usable, but it is lost on restart.
 */
export interface IndexSaveError {
  /** 面向用户的错误信息 / User-facing error message. */
  message: string;
  /** 索引目录 / Index directory. */
  cacheDir: string;
}

/** 索引统计快照 / Aggregate index statistics. */
export interface IndexStats {
  /** 已索引文件数 / Indexed files. */
  files: number;
  /** 符号总数 / Total symbols. */
  symbols: number;
}

/** “仅索引已有文件”的来源与规模 / Source and size of an index-existing run. */
export interface IndexExistingResult {
  /** 本次处理的文件数 / Number of files processed. */
  files: number;
  /** 文件列表来源 / Source of the file list. */
  source: 'manifest' | 'indexed' | 'none';
  /** 清单是否来自未完成的扫描 / Whether the manifest came from an incomplete scan. */
  partial?: boolean;
}

/**
 * 索引健康度快照，用于诊断“为什么不跳”。
 * Index health snapshot used to diagnose failed navigation.
 *
 * `parseErrorSamples` 只带少量文件，避免把大工程的全部错误文件送进扩展宿主。
 * Only a small sample of parse-error files is returned to the host.
 */
export interface IndexHealth extends IndexStats {
  /** 解析错误文件总数 / Number of files with parse errors. */
  parseErrorFiles: number;
  /** 解析错误文件样例 / Sample parse-error files. */
  parseErrorSamples: FileRecord[];
  /** 数据库文件字节数；内存库为 0 / Database size in bytes; 0 for in-memory. */
  databaseBytes: number;
  /** 索引目录 / Index cache directory. */
  cacheDir: string;
  /** 索引目录是否可写；网络盘/只读共享时为 false / Whether the cache directory is writable. */
  cacheWritable: boolean;
  /** SQL 后端：node:sqlite 或 sql.js / SQL backend: node:sqlite or sql.js. */
  backend: string;
  /** 实际解析 Worker 数 / Active parse worker count. */
  parseWorkers: number;
  /** 配置的解析 Worker 数 / Configured parse worker count. */
  parseWorkersConfigured: number;
  /** Worker 所在进程的 RSS / RSS of the process hosting the worker. */
  processRssBytes: number;
  /** 当前 schema 版本 / Current schema version. */
  schemaVersion: number;
  /** 当前 grammar 版本 / Current grammar version. */
  grammarVersion: string;
}

/** 模块信息：文件、入边 import 与导出符号 / Module files, imports, and exported symbols. */
export interface ModuleInfo {
  /** 模块名 / Module name. */
  name: string;
  /** 属于该模块的文件 / Files declaring this module. */
  files: FileRecord[];
  /** 这些文件 import 的模块名 / Modules imported by these files. */
  imports: string[];
  /** 带 export 标记的符号 / Symbols marked with export. */
  exports: SymbolRecord[];
}

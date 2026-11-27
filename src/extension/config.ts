/**
 * @file VS Code 配置读取：把设置转换为索引配置。
 * VS Code configuration reader that maps settings to index configuration.
 *
 * 职责 / Responsibilities:
 * - 读取 codeatlas.* 设置并提供默认值。
 * - 判断索引是否启用。
 * - 读取诊断开关、每文件上限、规则表与严重级别。
 * 边界 / Boundaries:
 * - 不启动 Worker，不包含索引逻辑。
 */

import { readFileSync } from 'node:fs';
import * as vscode from 'vscode';
import {
  DEFAULT_MAX_DIAGNOSTICS_PER_FILE,
  normalizeDiagnosticsConfig,
} from '../core/diagnostics/types';
import type { DiagnosticSeverity, DiagnosticsConfig } from '../core/diagnostics/types';
import { normalizeDialectMode } from '../core/dialect/presets';
import type { ProjectConfig } from '../core/projectConfig';
import {
  normalizeIncludeEntries,
  normalizeModuleMap,
  parseProjectConfig,
} from '../core/projectConfig';
import type { IndexConfig } from '../core/types';

const DEFAULT_EXCLUDES = [
  '**/.git/**',
  '**/.svn/**',
  '**/.hg/**',
  '**/node_modules/**',
  '**/build/**',
  '**/out/**',
  '**/dist/**',
  '**/cmake-build-*/**',
  '**/.cache/**',
  '**/.vscode/**',
  '**/.vs/**',
  '**/.idea/**',
  '**/bazel-*/**',
];

/**
 * 读取第一个工作区根目录的项目配置文件。
 * Read the project config file from the first workspace root.
 *
 * 优先 `.vscode/codeatlas.json`，其次兼容 `.vscode/cppindex.json`；文件不存在或
 * JSON 非法时返回空配置，不影响 VS Code 设置与默认值。
 * Prefers codeatlas.json, then cppindex.json; invalid files fall back to settings.
 *
 * @returns 项目配置字段 / Project config fields.
 */
function readProjectConfig(): ProjectConfig {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    return {};
  }
  for (const name of ['codeatlas.json', 'cppindex.json']) {
    const file = vscode.Uri.joinPath(folder.uri, '.vscode', name).fsPath;
    try {
      return parseProjectConfig(readFileSync(file, 'utf8'));
    } catch {
      // 文件不存在或不可读，尝试下一个约定文件名。
    }
  }
  return {};
}

/**
 * 读取项目配置文件中的索引目录。
 * Read the configured index directory from the project config.
 *
 * 只返回原始配置字符串；相对路径由调用方按工作区根目录解析。
 * Returns the raw value; the caller resolves relative paths.
 *
 * @returns 目录配置；未配置时为 undefined / Configured directory, or undefined.
 */
export function readIndexCacheDir(): string | undefined {
  return readProjectConfig().cacheDir;
}

/**
 * 读取索引配置。
 * Read the index configuration.
 *
 * 工作区默认全扫；`exclude` 合并设置与项目配置，`include` 与 `includePaths`
 * 合并为工作区外的扫描根。项目文件可以缩小/扩展范围，但不能取消默认保护目录。
 * The workspace is scanned by default; excludes are merged and external roots are combined.
 *
 * @returns 当前生效的索引配置 / The effective index configuration.
 */
export function readIndexConfig(): IndexConfig {
  const configuration = vscode.workspace.getConfiguration('codeatlas');
  const project = readProjectConfig();
  const exclude = [
    ...new Set([
      ...configuration.get<string[]>('index.exclude', DEFAULT_EXCLUDES),
      ...(project.exclude ?? []),
    ]),
  ];
  // include 与 includePaths 是同一组外部根；字符串默认扫描，对象可用 scan:false 关闭扫描。
  const includeEntries = normalizeIncludeEntries([
    ...(project.include ?? []),
    ...(project.includePaths ?? []),
    ...configuration.get<unknown[]>('index.includePaths', []),
  ]);
  const includePaths = includeEntries.filter((entry) => entry.scan).map((entry) => entry.path);
  const resolvePaths = includeEntries.filter((entry) => !entry.scan).map((entry) => entry.path);
  const modules = {
    ...(normalizeModuleMap(configuration.get<unknown>('index.modules', {})) ?? {}),
    ...(project.modules ?? {}),
  };
  const configuredDepth = project.resolveDepth ?? configuration.get<number>('index.resolveDepth', 2);
  const resolveDepth = Number.isFinite(configuredDepth)
    ? Math.max(0, Math.min(3, Math.floor(configuredDepth)))
    : 2;
  return {
    exclude,
    maxFileSizeKB: project.maxFileSizeKB ?? configuration.get<number>('index.maxFileSizeKB', 4096),
    includePaths,
    resolvePaths,
    modules,
    resolveDepth,
    defines: project.defines ?? configuration.get<string[]>('index.defines', []),
    maxCandidates: configuration.get<number>('search.maxCandidates', 500),
    parseWorkersThread:
      project.parseWorkersThread ?? configuration.get<number>('index.parseWorkersThread', 1),
    // 非法值回落到 auto，与缺省行为一致。
    dialect: normalizeDialectMode(
      project.dialect ?? configuration.get<string>('index.dialect', 'auto'),
    ),
    // 架构名只影响 include 解析与路径排序；留空时按文件路径推断。
    arch: project.arch ?? configuration.get<string>('index.arch', '').trim(),
    // 用户追加的透明宏在预设之外生效；项目配置与 VS Code 设置合并去重。
    transparentMacros: [
      ...new Set([
        ...(project.transparentMacros ?? []),
        ...configuration.get<string[]>('index.transparentMacros', []),
      ]),
    ],
  };
}

/**
 * 索引是否启用。
 * Whether indexing is enabled.
 *
 * 每次调用都重新读取设置，保证用户切换开关后无需重载窗口。
 * Read on every call so the setting takes effect without a window reload.
 *
 * @returns 设置为启用时返回 true / True when enabled in settings.
 */
export function isIndexEnabled(): boolean {
  return vscode.workspace.getConfiguration('codeatlas').get<boolean>('index.enabled', true);
}

/**
 * 是否启用 CodeAtlas 语义高亮。
 * Whether CodeAtlas semantic highlighting is enabled.
 *
 * 与 clangd 等扩展重叠时可由用户关闭；关闭只影响语义 token，不影响诊断、
 * 悬停与补全。
 * Only affects semantic tokens, not diagnostics, hover, or completion.
 *
 * @returns 启用时为 true / True when enabled.
 */
export function isSemanticHighlightingEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('codeatlas')
    .get<boolean>('syntax.semanticHighlighting', true);
}

/**
 * 是否在补全中提供代码片段。
 * Whether completion offers snippets.
 *
 * 默认关闭，避免默认插入多行代码；关闭时仍提供关键字补全。
 * Off by default; keyword completion remains available.
 *
 * @returns 启用时为 true / True when enabled.
 */
export function isCompletionSnippetsEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('codeatlas')
    .get<boolean>('completion.snippets', false);
}

/**
 * 读取诊断配置。
 * Read diagnostics configuration.
 *
 * 每次调用重新读取设置；规则表只接受已知 id 的布尔值，上限做 1–500 夹紧。
 * Read on every call; unknown rule ids are ignored and the cap is clamped.
 *
 * @returns 当前生效的诊断配置 / Effective diagnostics configuration.
 */
export function readDiagnosticsConfig(): DiagnosticsConfig {
  const configuration = vscode.workspace.getConfiguration('codeatlas');
  // 复用 core 的归一化，避免扩展层与 Worker 对脏配置产生不同结果。
  return normalizeDiagnosticsConfig({
    enabled: configuration.get<boolean>('diagnostics.enabled', true),
    maxPerFile: configuration.get<number>(
      'diagnostics.maxPerFile',
      DEFAULT_MAX_DIAGNOSTICS_PER_FILE,
    ),
    rules: configuration.get<Record<string, boolean>>('diagnostics.rules', {}),
    severity: configuration.get<Record<string, DiagnosticSeverity>>(
      'diagnostics.severity',
      {},
    ),
  });
}

/**
 * 创建项目配置模板。
 * Create a project config template.
 *
 * 已存在时直接打开，不覆盖用户内容；空 include 表示扫描整个工作区，
 * 空 exclude 表示只使用默认排除与 VS Code 设置。
 * Opens an existing file instead of overwriting; empty include means all workspace files.
 *
 * @returns 配置文件 URI；无工作区时返回 undefined / Config URI, or undefined without a workspace.
 */
export async function createProjectConfig(): Promise<vscode.Uri | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showWarningMessage('CodeAtlas: open a workspace folder before creating a project config.');
    return undefined;
  }

  const directory = vscode.Uri.joinPath(folder.uri, '.vscode');
  const file = vscode.Uri.joinPath(directory, 'codeatlas.json');
  try {
    await vscode.workspace.fs.stat(file);
  } catch {
    const template = {
      _comment:
        'The workspace is scanned by default; exclude removes workspace-relative paths. include adds directories OUTSIDE the workspace. cacheDir is a directory (relative to this workspace or absolute); empty keeps .vscode/cache/codeatlas.',
      // 工作区外的额外扫描根；工作区内缩小范围请用 exclude。
      include: [],
      // 依赖源码（third_party/vendor）通常占索引体积和内存的绝大部分；
      // 需要浏览它们时，从这里删除对应条目即可。
      exclude: ['third_party', '3rdparty', 'vendor', '**/build-*/**'],
      defines: [],
      // 只配置目录，不配置 index.db 文件名；未来拆分多个库文件时仍兼容。
      cacheDir: '',
      // 解析 Worker 数；默认 1，超过机器一半 CPU/内存会被自动夹紧。
      parseWorkersThread: 1,
      // auto 按文件所在源码树识别内核/U-Boot；也可填 kernel / uboot / none。
      dialect: 'auto',
      // 追加的透明宏：name 只遮宏名，name(...) 连同括号参数。
      transparentMacros: [],
    };
    try {
      await vscode.workspace.fs.createDirectory(directory);
      await vscode.workspace.fs.writeFile(file, Buffer.from(`${JSON.stringify(template, null, 2)}\n`, 'utf8'));
    } catch (error) {
      void vscode.window.showErrorMessage(
        `CodeAtlas: failed to create project config: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  await vscode.window.showTextDocument(file);
  return file;
}

/**
 * 读取单次查询的最大候选数。
 * Read the maximum candidate count for one query.
 *
 * @returns 设置值；非法值由存储层夹紧 / Configured value, clamped by the store.
 */
export function maxCandidates(): number {
  return vscode.workspace.getConfiguration('codeatlas').get<number>('search.maxCandidates', 500);
}

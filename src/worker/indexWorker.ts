/**
 * @file 索引 Worker 入口：承载解析、SQLite 与索引任务。
 * Index worker entry point that hosts parsing, SQLite, and indexing.
 *
 * 职责 / Responsibilities:
 * - 接收主线程 RPC，初始化 IndexerService。
 * - 转发状态事件，处理搜索、定义、增量索引与退出。
 * 边界 / Boundaries:
 * - 不依赖 vscode；不直接操作 Webview 或 StatusBar。
 */

import path from 'node:path';
import { IndexerService } from '../core/indexer';
import { serveWorkerRpc } from '../core/rpc';
import { emptySyntaxSnapshot, SyntaxService } from '../core/syntax';
import type { SyntaxDocumentAnalysis } from '../core/syntax';
import { runFileDiagnostics } from '../core/diagnostics/registry';
import {
  normalizeDiagnosticsConfig,
  type DiagnosticIndexView,
} from '../core/diagnostics/types';
import { canonicalFileUri } from '../core/uri';
import type {
  IndexerInitOptions,
  IndexConfig,
  IndexStatus,
  SearchOptions,
  SymbolKind,
} from '../core/types';

/** 诊断请求的最大文本长度；与扩展层 MAX_SYNTAX_LENGTH 保持一致 / Diagnostic text cap. */
const MAX_DIAGNOSTIC_TEXT = 2 * 1024 * 1024;

let service: IndexerService | undefined;
let syntax: SyntaxService | undefined;
/**
 * init 成功前保持 pending，避免早到的搜索在数据库尚未打开时返回空结果。
 * Stays pending until init succeeds so early searches do not see an empty database.
 */
let resolveReady!: () => void;
let rejectReady!: (error: Error) => void;
const ready = new Promise<void>((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});
// init 失败时若还没有请求在等待，防止产生 unhandledRejection。
void ready.catch(() => undefined);

// 先创建 RPC 服务，再在 init 处理器里把 onStatus 接到 rpc.emit 上。
const rpc = serveWorkerRpc({
  async init(params: unknown): Promise<void> {
    const options = params as IndexerInitOptions;
    service = new IndexerService({
      ...options,
      // 打包后 parseWorker.js 与 indexWorker.js 同目录；测试/嵌入可显式覆盖。
      parseWorkerPath: options.parseWorkerPath ?? path.join(__dirname, 'parseWorker.js'),
      onStatus: (status: IndexStatus) => rpc.emit('status', status),
      onSaveError: (error) => rpc.emit('saveError', error),
      onLog: (message) => rpc.emit('log', { message }),
    });
    try {
      await service.init();
      // 索引解析器与语法提示解析器共用 grammar，但各自持有 Parser 实例。
      syntax = new SyntaxService(service.createSyntaxParser());
      resolveReady();
    } catch (error) {
      // 初始化失败时释放已创建的 Parser/Store，避免缓存目录冲突后残留资源。
      await service?.dispose().catch(() => undefined);
      service = undefined;
      // 让已经排队的请求快速失败，而不是永远等待一个不会完成的初始化。
      rejectReady(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  },

  async search(params: unknown) {
    await ready;
    return service?.search(params as SearchOptions) ?? [];
  },

  async searchPage(params: unknown) {
    await ready;
    return service?.searchPage(params as SearchOptions) ?? { items: [], hasMore: false };
  },

  async listModules(params: unknown) {
    await ready;
    const { limit, offset } = (params ?? {}) as { limit?: number; offset?: number };
    return (
      service?.listModules(
        typeof limit === 'number' ? limit : 500,
        typeof offset === 'number' ? offset : 0,
      ) ?? []
    );
  },

  async definitions(params: unknown) {
    await ready;
    return service?.findDefinitions(params as SearchOptions) ?? [];
  },

  async definitionFallback(params: unknown) {
    await ready;
    const { name, path, text, scope } = params as {
      name: string;
      path: string;
      text?: string;
      scope?: string;
    };
    if (typeof name !== 'string' || typeof path !== 'string') {
      return undefined;
    }
    return service?.findDefinitionInIncludes(
      name,
      path,
      typeof text === 'string' ? text : undefined,
      typeof scope === 'string' ? scope : undefined,
    );
  },

  async references(params: unknown) {
    await ready;
    const { name, uri, fileLocal, limit } = params as {
      name: string;
      uri: string;
      fileLocal?: boolean;
      limit?: number;
    };
    if (typeof name !== 'string' || typeof uri !== 'string') {
      return [];
    }
    return service?.findReferences(name, uri, { fileLocal, limit }) ?? [];
  },

  async incomingCalls(params: unknown) {
    await ready;
    const { name, uri, fileLocal, limit } = params as {
      name: string;
      uri: string;
      fileLocal?: boolean;
      limit?: number;
    };
    if (typeof name !== 'string' || typeof uri !== 'string') {
      return [];
    }
    return service?.findIncomingCalls(name, uri, { fileLocal, limit }) ?? [];
  },

  async outgoingCalls(params: unknown) {
    await ready;
    const { name, uri, startLine, endLine, limit } = params as {
      name: string;
      uri: string;
      startLine?: number;
      endLine?: number;
      limit?: number;
    };
    if (typeof name !== 'string' || typeof uri !== 'string') {
      return [];
    }
    return (
      service?.findOutgoingCalls(
        name,
        uri,
        typeof startLine === 'number' ? startLine : 0,
        typeof endLine === 'number' ? endLine : 0,
        typeof limit === 'number' ? limit : 100,
      ) ?? []
    );
  },

  async symbolsByFile(params: unknown) {
    await ready;
    const { uri, limit } = params as { uri: string; limit?: number };
    return service?.getSymbolsByFile(uri, limit) ?? [];
  },

  async symbolKindCounts(params: unknown) {
    await ready;
    const { uri } = params as { uri?: unknown };
    if (typeof uri !== 'string') {
      return [];
    }
    return service?.getSymbolKindCounts(uri) ?? [];
  },

  async symbolsByFilePage(params: unknown) {
    await ready;
    const { uri, kind, offset, limit } = (params ?? {}) as {
      uri?: unknown;
      kind?: unknown;
      offset?: unknown;
      limit?: unknown;
    };
    if (typeof uri !== 'string' || typeof kind !== 'string') {
      return { items: [], hasMore: false };
    }
    return (
      service?.getSymbolsByFilePage(
        uri,
        kind as SymbolKind,
        typeof offset === 'number' ? offset : 0,
        typeof limit === 'number' ? limit : 100,
      ) ?? { items: [], hasMore: false }
    );
  },

  async fileRecord(params: unknown) {
    await ready;
    const { uri } = params as { uri?: unknown };
    if (typeof uri !== 'string') {
      return undefined;
    }
    return service?.getFileRecord(uri);
  },

  async members(params: unknown) {
    await ready;
    const { scope, limit } = (params ?? {}) as { scope?: string; limit?: number };
    if (typeof scope !== 'string') {
      return [];
    }
    return service?.listMembers(scope, typeof limit === 'number' ? limit : 500) ?? [];
  },

  async includeCompletion(params: unknown) {
    await ready;
    const { path, prefix, quoted, limit } = (params ?? {}) as {
      path?: string;
      prefix?: string;
      quoted?: boolean;
      limit?: number;
    };
    if (typeof path !== 'string' || typeof prefix !== 'string') {
      return [];
    }
    return (
      service?.includeCompletion(
        path,
        prefix,
        quoted === true,
        typeof limit === 'number' ? limit : 100,
      ) ?? []
    );
  },

  async files() {
    await ready;
    return service?.listFiles() ?? [];
  },

  async moduleExports(params: unknown) {
    await ready;
    const { modules } = params as { modules: string[] };
    return service?.getModuleExports(modules) ?? [];
  },

  async moduleInfo(params: unknown) {
    await ready;
    const { name } = params as { name: string };
    return service?.getModuleInfo(name) ?? { name, files: [], imports: [], exports: [] };
  },

  async moduleStructure(params: unknown) {
    await ready;
    const { name } = params as { name?: unknown };
    if (typeof name !== 'string') {
      return { name: '', imports: [], exportCount: 0 };
    }
    return service?.getModuleStructure(name) ?? { name, imports: [], exportCount: 0 };
  },

  async moduleExportsPage(params: unknown) {
    await ready;
    const { name, offset, limit } = (params ?? {}) as {
      name?: unknown;
      offset?: unknown;
      limit?: unknown;
    };
    if (typeof name !== 'string') {
      return { items: [], hasMore: false };
    }
    return (
      service?.getModuleExportsPage(
        name,
        typeof offset === 'number' ? offset : 0,
        typeof limit === 'number' ? limit : 100,
      ) ?? { items: [], hasMore: false }
    );
  },

  async resolveInclude(params: unknown) {
    await ready;
    const { path, name, quoted } = params as { path: string; name: string; quoted?: boolean };
    return service?.resolveInclude(path, name, quoted === true);
  },

  async resolveIncludeInfo(params: unknown) {
    await ready;
    const { path, name, quoted } = params as { path: string; name: string; quoted?: boolean };
    return service?.resolveIncludeTarget(path, name, quoted === true, {
      indexMissing: false,
      scanFallback: false,
    });
  },

  async resolveModule(params: unknown) {
    await ready;
    const { path, name } = params as { path: string; name: string };
    return service?.resolveModule(name, path);
  },

  async resolveModuleInfo(params: unknown) {
    await ready;
    const { path, name } = params as { path: string; name: string };
    return service?.resolveModuleInfo(name, path);
  },

  async syntax(params: unknown) {
    await ready;
    const { uri, text, version, path } = params as {
      uri: string;
      text: string;
      version: number;
      path?: string;
    };
    // 方言探测是异步的，而解析本身同步；先在这里解析出遮罩查找表。
    const lookup = service ? await service.dialectLookup(path, text) : undefined;
    return syntax?.analyze(uri, text, version, lookup) ?? emptySyntaxSnapshot();
  },

  async diagnostics(params: unknown) {
    await ready;
    const indexer = service;
    const syntaxService = syntax;
    if (!indexer || !syntaxService) {
      return [];
    }
    const {
      path: filePath,
      text,
      version,
      config,
      includeIndexRules,
    } = params as {
      path?: string;
      text?: string;
      version?: number;
      config?: unknown;
      includeIndexRules?: boolean;
    };
    if (typeof filePath !== 'string' || typeof text !== 'string' || text.length > MAX_DIAGNOSTIC_TEXT) {
      return [];
    }
    const normalized = normalizeDiagnosticsConfig(config);
    if (!normalized.enabled) {
      return [];
    }

    const uri = canonicalFileUri(filePath);
    let analysis: SyntaxDocumentAnalysis;
    try {
      const lookup = await indexer.dialectLookup(filePath, text);
      analysis = syntaxService.analyzeDocument(
        uri,
        text,
        typeof version === 'number' ? version : 0,
        lookup,
      );
    } catch {
      // 解析失败时语法诊断不可用；不能把异常冒泡成 Worker 未捕获错误。
      return [];
    }

    const index: DiagnosticIndexView = {
      getFile: (targetUri) => indexer.getFileRecord(targetUri),
      isIgnored: (targetPath) => indexer.isIgnoredFile(targetPath),
      hasModule: (name) => indexer.hasModule(name),
      resolveInclude: (currentPath, name, quoted) =>
        indexer.resolveIncludeTarget(currentPath, name, quoted, {
          indexMissing: false,
          scanFallback: false,
        }),
    };

    return runFileDiagnostics(
      {
        uri,
        filePath,
        text,
        snapshot: analysis.snapshot,
        directives: analysis.directives,
        index,
        config: normalized,
      },
      includeIndexRules !== false,
    );
  },

  async indexFile(params: unknown) {
    await ready;
    const { path } = params as { path: string };
    await service?.indexFile(path);
  },

  async removeFile(params: unknown) {
    await ready;
    const { path } = params as { path: string };
    await service?.removeFile(path);
  },

  async reindex(params: unknown) {
    await ready;
    const { force } = params as { force?: boolean };
    await service?.startFullIndex(force ?? true);
  },

  async startFullIndex(params: unknown) {
    await ready;
    const { force } = (params ?? {}) as { force?: boolean };
    await service?.startFullIndex(force ?? false);
  },

  async scanOnly() {
    await ready;
    await service?.startScanOnly();
  },

  async indexExisting() {
    await ready;
    return (await service?.indexExistingFiles()) ?? { files: 0, source: 'none' };
  },

  async stopFullIndex() {
    await ready;
    service?.stopFullIndex();
  },

  async updateConfig(params: unknown) {
    await ready;
    service?.updateConfig(params as IndexConfig);
  },

  async stats() {
    await ready;
    return service?.stats() ?? { files: 0, symbols: 0 };
  },

  async health() {
    await ready;
    return service?.health();
  },

  async workspaceDiagnostics() {
    await ready;
    return service?.workspaceDiagnostics();
  },

  async flush() {
    await ready;
    await service?.flush();
  },

  async dispose() {
    await ready;
    syntax?.dispose();
    syntax = undefined;
    await service?.dispose();
    service = undefined;
    rpc.dispose();
  },
});

process.on('uncaughtException', (error) => {
  // 未捕获异常后进程状态可能已不可信；先上报，再由 exitCode 让宿主感知并重建 Worker。
  rpc.emit('error', { message: error.message, stack: error.stack });
  process.exitCode = 1;
});

process.on('unhandledRejection', (reason) => {
  rpc.emit('error', {
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
  process.exitCode = 1;
});

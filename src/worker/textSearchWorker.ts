/**
 * @file 文本搜索 Worker：独立承载目录内关键字扫描。
 * Dedicated worker for directory-scoped text search.
 *
 * 职责 / Responsibilities:
 * - 接收 textSearch / cancelTextSearch RPC。
 * - 转发进度事件，避免长扫描阻塞索引 Worker 与 SQLite。
 * 边界 / Boundaries:
 * - 不打开 SQLite、不解析 C++、不依赖 vscode。
 * - 只读文件内容，不写任何索引或缓存。
 */

import { serveWorkerRpc } from '../core/rpc';
import {
  searchTextInDirectory,
  type TextSearchOptions,
  type TextSearchProgress,
} from '../core/textSearch';

/** 运行中的搜索取消标记 / Cancellation tokens for running searches. */
const searches = new Map<string, { cancelled: boolean; lastProgressAt: number }>();

const rpc = serveWorkerRpc({
  async textSearch(params: unknown): Promise<unknown> {
    const request = (params ?? {}) as Partial<TextSearchOptions> & { searchId?: unknown };
    if (
      typeof request.searchId !== 'string' ||
      typeof request.root !== 'string' ||
      typeof request.query !== 'string'
    ) {
      throw new Error('textSearch requires searchId, root, and query');
    }
    const token = { cancelled: false, lastProgressAt: 0 };
    searches.set(request.searchId, token);
    try {
      return await searchTextInDirectory({
        root: request.root,
        query: request.query,
        caseSensitive: request.caseSensitive,
        wholeWord: request.wholeWord,
        excludePatterns: request.excludePatterns,
        maxFileSizeBytes: request.maxFileSizeBytes,
        maxFiles: request.maxFiles,
        maxResults: request.maxResults,
        maxMatchesPerFile: request.maxMatchesPerFile,
        contextLines: request.contextLines,
        shouldStop: () => token.cancelled,
        onProgress: (progress: TextSearchProgress) => {
          const now = Date.now();
          if (now - token.lastProgressAt < 200) {
            return;
          }
          token.lastProgressAt = now;
          rpc.emit('textSearchProgress', {
            searchId: request.searchId,
            ...progress,
          });
        },
      });
    } finally {
      searches.delete(request.searchId);
    }
  },

  async cancelTextSearch(params: unknown): Promise<boolean> {
    const { searchId } = (params ?? {}) as { searchId?: unknown };
    if (typeof searchId !== 'string') {
      return false;
    }
    const token = searches.get(searchId);
    if (!token) {
      return false;
    }
    token.cancelled = true;
    return true;
  },
});

process.on('uncaughtException', (error) => {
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

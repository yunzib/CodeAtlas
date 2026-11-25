/**
 * @file VS Code 配置读取：把设置转换为索引配置。
 * VS Code configuration reader that maps settings to index configuration.
 *
 * 职责 / Responsibilities:
 * - 读取 codeatlas.* 设置并提供默认值。
 * - 判断索引是否启用。
 * 边界 / Boundaries:
 * - 不启动 Worker，不包含索引逻辑。
 */

import * as vscode from 'vscode';
import type { IndexConfig } from '../core/types';

const DEFAULT_EXCLUDES = [
  '**/.git/**',
  '**/node_modules/**',
  '**/build/**',
  '**/out/**',
  '**/dist/**',
  '**/.vscode/**',
];

/**
 * 读取索引配置。
 * Read the index configuration.
 *
 * 这里的默认值与 package.json 的 `configuration` 默认值重复，是刻意的：
 * 用户配置可能来自 workspace/folder 层级，`get()` 的 fallback 必须自洽，
 * 不能依赖“package.json 一定已注册默认值”这一隐式前提。
 * Defaults are duplicated on purpose so `get()` stays self-contained.
 *
 * @returns 当前生效的索引配置 / The effective index configuration.
 */
export function readIndexConfig(): IndexConfig {
  const configuration = vscode.workspace.getConfiguration('codeatlas');
  return {
    exclude: configuration.get<string[]>('index.exclude', DEFAULT_EXCLUDES),
    maxFileSizeKB: configuration.get<number>('index.maxFileSizeKB', 4096),
    includePaths: configuration.get<string[]>('index.includePaths', []),
    defines: configuration.get<string[]>('index.defines', []),
    maxCandidates: configuration.get<number>('search.maxCandidates', 500),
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
 * 读取单次查询的最大候选数。
 * Read the maximum candidate count for one query.
 *
 * @returns 设置值；非法值由存储层夹紧 / Configured value, clamped by the store.
 */
export function maxCandidates(): number {
  return vscode.workspace.getConfiguration('codeatlas').get<number>('search.maxCandidates', 500);
}

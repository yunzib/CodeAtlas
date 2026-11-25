/**
 * @file 测试辅助：定位并复制 WASM 资源。
 * Test helper that locates and copies WASM assets.
 *
 * 职责 / Responsibilities:
 * - 为解析器与 SQLite 测试提供同一目录下的 WASM 文件。
 * 边界 / Boundaries:
 * - 不启动扩展宿主，不访问 VS Code API。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 项目根目录 / Project root. */
export const projectRoot = process.cwd();

/** 源 WASM 路径 / Source WASM paths. */
export const wasmSources = {
  runtime: path.join(projectRoot, 'node_modules', '@willbooster', 'web-tree-sitter', 'web-tree-sitter.wasm'),
  grammar: path.join(projectRoot, 'node_modules', '@willbooster', 'tree-sitter-cpp', 'tree-sitter-cpp.wasm'),
  sqlite: path.join(projectRoot, 'node_modules', 'fts5-sql-bundle', 'dist', 'sql-wasm.wasm'),
};

/**
 * 创建包含全部 WASM 的临时目录。
 * Create a temporary directory containing all WASM files.
 *
 * @returns 临时目录绝对路径 / Absolute path to the temporary directory.
 * @throws 当复制失败时抛出 / If copying fails.
 */
export async function createWasmDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'codeatlas-wasm-'));
  await fs.copyFile(wasmSources.runtime, path.join(directory, 'web-tree-sitter.wasm'));
  await fs.copyFile(wasmSources.grammar, path.join(directory, 'tree-sitter-cpp.wasm'));
  await fs.copyFile(wasmSources.sqlite, path.join(directory, 'sql-wasm.wasm'));
  return directory;
}

/**
 * 创建临时工作区目录。
 * Create a temporary workspace directory.
 *
 * @param prefix 目录名前缀，便于定位测试来源 / Prefix used to identify the test.
 * @returns 临时目录绝对路径 / Absolute path to the temporary directory.
 */
export async function createTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * @file Vitest 配置：在 Node 环境运行核心索引测试。
 * Vitest configuration for running core index tests in Node.
 *
 * 职责 / Responsibilities:
 * - 限定测试目录、超时与运行环境。
 * - 隔离 WASM 全局状态，避免测试之间互相污染。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code 扩展宿主，不加载 vscode 模块。
 */

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // 首次解析要编译/加载 WASM，冷启动明显慢于普通单测。
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // forks 让每个测试文件拥有独立进程：web-tree-sitter 与 sql.js 都持有
    // WASM 全局单例，共享进程会让初始化顺序影响结果。
    pool: 'forks',
  },
});

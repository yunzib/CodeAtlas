/**
 * @file 构建脚本：打包扩展与 Worker，并复制 WASM 与许可证。
 * Build script that bundles the extension and worker and copies WASM assets and licenses.
 *
 * 职责 / Responsibilities:
 * - 用 esbuild 生成 dist/extension.js、indexWorker.js、parseWorker.js 与 textSearchWorker.js。
 * - 把 Tree-sitter 与 SQLite 的 WASM 固定复制到 dist/wasm。
 * - 复制第三方许可证，保证 VSIX 可再分发。
 *
 * 边界 / Boundaries:
 * - 不执行测试，不发布 VSIX，不修改 package.json。
 * - 不把 WASM 打进 JS bundle：扩展宿主与 Worker 需要按路径加载二进制。
 */

import { context, build } from 'esbuild';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, 'dist');
const wasmDir = path.join(dist, 'wasm');
const licenseDir = path.join(dist, 'licenses');
const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * 两个入口共享的构建选项。
 * Shared build options for both entries.
 *
 * 目标 Node 20 对应 VS Code 1.96 的扩展宿主运行时；CJS 是扩展宿主与
 * `new Worker(path)` 都能直接加载的格式，避免额外配置 ESM 解析。
 * Node 20 matches VS Code 1.96; CJS is loadable by both host and worker.
 */
const shared = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
  // vscode 由扩展宿主注入，打包会把它变成运行时缺失的模块。
  external: ['vscode'],
  alias: {
    // 包默认导出是 ESM 构建，其中 `createRequire(import.meta.url)` 在 CJS bundle
    // 里会拿到 undefined；显式指向官方 CJS 构建，避免运行时崩溃。
    '@willbooster/web-tree-sitter': path.join(
      root,
      'node_modules',
      '@willbooster',
      'web-tree-sitter',
      'web-tree-sitter.cjs',
    ),
  },
};

/**
 * Worker 必须单独打包：主线程通过文件路径启动它，不能作为 extension.js 的一部分。
 * The worker is a separate bundle because it is loaded by path.
 */
const builds = [
  {
    ...shared,
    entryPoints: [path.join(root, 'src', 'extension.ts')],
    outfile: path.join(dist, 'extension.js'),
  },
  {
    ...shared,
    entryPoints: [path.join(root, 'src', 'worker', 'indexWorker.ts')],
    outfile: path.join(dist, 'indexWorker.js'),
  },
  {
    ...shared,
    entryPoints: [path.join(root, 'src', 'worker', 'parseWorker.ts')],
    outfile: path.join(dist, 'parseWorker.js'),
  },
  {
    ...shared,
    entryPoints: [path.join(root, 'src', 'worker', 'textSearchWorker.ts')],
    outfile: path.join(dist, 'textSearchWorker.js'),
  },
];

/**
 * 复制 WASM 与许可证。
 * Copy WASM binaries and licenses.
 *
 * 文件名是硬编码契约：parser.ts / store.ts 按固定名字拼接路径，
 * 重命名会导致 WASM 加载失败，因此复制时不做哈希或改名。
 * Filenames are a hard-coded contract with parser.ts and store.ts.
 */
async function copyAssets() {
  await fs.mkdir(wasmDir, { recursive: true });
  await fs.mkdir(licenseDir, { recursive: true });

  const assets = [
    [
      path.join(root, 'node_modules', '@willbooster', 'web-tree-sitter', 'web-tree-sitter.wasm'),
      path.join(wasmDir, 'web-tree-sitter.wasm'),
    ],
    [
      path.join(root, 'node_modules', '@willbooster', 'tree-sitter-cpp', 'tree-sitter-cpp.wasm'),
      path.join(wasmDir, 'tree-sitter-cpp.wasm'),
    ],
    [
      path.join(root, 'node_modules', 'fts5-sql-bundle', 'dist', 'sql-wasm.wasm'),
      path.join(wasmDir, 'sql-wasm.wasm'),
    ],
    [
      path.join(root, 'node_modules', '@willbooster', 'web-tree-sitter', 'LICENSE'),
      path.join(licenseDir, 'web-tree-sitter.LICENSE.txt'),
    ],
    [
      path.join(root, 'node_modules', '@willbooster', 'tree-sitter-cpp', 'LICENSE'),
      path.join(licenseDir, 'tree-sitter-cpp.LICENSE.txt'),
    ],
    [
      path.join(root, 'node_modules', 'fts5-sql-bundle', 'LICENSE'),
      path.join(licenseDir, 'fts5-sql-bundle.LICENSE.txt'),
    ],
  ];

  for (const [source, target] of assets) {
    await fs.copyFile(source, target);
  }
}

await copyAssets();

if (watch) {
  // watch 模式复用 esbuild context，避免每次变更重新初始化插件与缓存。
  const contexts = await Promise.all(builds.map((options) => context(options)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log('[esbuild] watching...');
} else {
  await Promise.all(builds.map((options) => build(options)));
}

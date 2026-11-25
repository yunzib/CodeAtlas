/**
 * @file 打包脚本：把 VSIX 输出到 dist/pack，只保留最新版本。
 * Packaging script that writes the VSIX to dist/pack and keeps only the latest.
 *
 * 职责 / Responsibilities:
 * - 调用本地 vsce，输出带版本号的文件到 dist/pack。
 * - 打包成功后再清理旧 VSIX，失败时保留上一份可用产物。
 *
 * 边界 / Boundaries:
 * - 不修改 package.json 版本，不发布到 Marketplace。
 * - dist/pack 不参与 VSIX 自身内容（.vscodeignore 已排除）。
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const version = String(packageJson.version);
const outputDir = path.join(root, 'dist', 'pack');
const outputFile = path.join(outputDir, `codeatlas-cpp-${version}.vsix`);

await fs.mkdir(outputDir, { recursive: true });

// vsce 会触发 vscode:prepublish（build）；使用本地 CLI 而非 npx，避免网络。
// GitCode 不在 vsce 自动识别的 GitHub/GitLab 之列，显式给出 README 链接的基地址。
const vsceCli = path.join(root, 'node_modules', '@vscode', 'vsce', 'vsce');
execFileSync(
  process.execPath,
  [
    vsceCli,
    'package',
    '--no-dependencies',
    '--baseContentUrl',
    'https://gitcode.com/metarealm/CodeAtlas/blob/main',
    '--baseImagesUrl',
    'https://gitcode.com/metarealm/CodeAtlas/raw/main',
    '--out',
    outputFile,
  ],
  {
    cwd: root,
    stdio: 'inherit',
  },
);

// 成功后再清理旧包：打包失败时上一份仍然可用。
for (const entry of await fs.readdir(outputDir)) {
  if (!entry.endsWith('.vsix') || entry === path.basename(outputFile)) {
    continue;
  }
  await fs.rm(path.join(outputDir, entry), { force: true });
}

console.log(`[package] ${path.relative(root, outputFile)}`);

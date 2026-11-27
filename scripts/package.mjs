/**
 * @file 打包脚本：把 VSIX 输出到 dist/pack，只保留最新版本。
 * Packaging script that writes the VSIX to dist/pack and keeps only the latest.
 *
 * 职责 / Responsibilities:
 * - 调用本地 vsce，输出带版本号的文件到 dist/pack。
 * - 为扩展详情页生成精简 README：去掉仓库用途的“文档/许可”章节与许可徽章。
 * - 打包成功后再清理旧 VSIX，失败时保留上一份可用产物。
 *
 * 边界 / Boundaries:
 * - 不修改仓库 README，不修改 package.json 版本，不发布到 Marketplace。
 * - dist/pack 不参与 VSIX 自身内容（.vscodeignore 已排除）。
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 生成扩展详情页使用的 README。
 * Build the README shown on the extension details page.
 *
 * 仓库 README 保留开发文档与许可章节；VS Code 详情页只展示功能说明，
 * 因此打包时移除许可徽章、第 9 节“文档”和第 12 节“许可”，并重排章节号。
 * The repository README keeps dev docs and licensing; the packaged one does not.
 *
 * @param readme 仓库 README 原文 / Repository README text.
 * @returns 详情页 README / README for the extension page.
 */
function buildDisplayReadme(readme) {
  const text = readme
    .replace(/^<img alt="license"[^\n]*\n?/m, '')
    .replace(/# 9\. 文档\r?\n[\s\S]*?(?=# 10\. 目录结构)/, '')
    .replace(/# 12\. 许可\r?\n[\s\S]*$/, '')
    .replace('# 10. 目录结构', '# 9. 目录结构')
    .replace('# 11. 已知限制', '# 10. 已知限制')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
  return `${text}\n`;
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const version = String(packageJson.version);
const outputDir = path.join(root, 'dist', 'pack');
const outputFile = path.join(outputDir, `codeatlas-cpp-${version}.vsix`);
const displayReadme = path.join(outputDir, 'display-readme.md');
const displayReadmeRelative = path.relative(root, displayReadme).replace(/\\/g, '/');

await fs.mkdir(outputDir, { recursive: true });
await fs.writeFile(
  displayReadme,
  buildDisplayReadme(await fs.readFile(path.join(root, 'README.md'), 'utf8')),
  'utf8',
);

// vsce 会触发 vscode:prepublish（build）；使用本地 CLI 而非 npx，避免网络。
// GitCode 不在 vsce 自动识别的 GitHub/GitLab 之列，显式给出 README 链接的基地址。
const vsceCli = path.join(root, 'node_modules', '@vscode', 'vsce', 'vsce');
try {
  execFileSync(
    process.execPath,
    [
      vsceCli,
      'package',
      '--no-dependencies',
      '--readme-path',
      displayReadmeRelative,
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
} finally {
  await fs.rm(displayReadme, { force: true });
}

// 成功后再清理旧包：打包失败时上一份仍然可用。
for (const entry of await fs.readdir(outputDir)) {
  if (!entry.endsWith('.vsix') || entry === path.basename(outputFile)) {
    continue;
  }
  await fs.rm(path.join(outputDir, entry), { force: true });
}

console.log(`[package] ${path.relative(root, outputFile)}`);

/**
 * @file 文件 URI 规范化：让扩展宿主与 Worker 使用同一种 URI 字符串。
 * Canonical file URI used by both the extension host and the index worker.
 *
 * 职责 / Responsibilities:
 * - 把绝对文件路径转成索引库中唯一的 URI 表示。
 * - 在 Windows 上对齐 VS Code `Uri.toString()` 的格式（盘符小写、冒号编码为 `%3A`）。
 *
 * 边界 / Boundaries:
 * - 只处理本地文件路径，不处理 remote/webview URI。
 * - 不依赖 vscode；扩展层传入 `Uri.fsPath` 后再调用这里。
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 把本地绝对路径转换为索引使用的规范 URI。
 * Convert an absolute local path into the canonical URI stored in the index.
 *
 * VS Code 的 `Uri.toString()` 会把 Windows 盘符小写并把 `:` 编码成 `%3A`，
 * 而 Node 的 `pathToFileURL()` 保留 `C:`。索引与扩展宿主如果各用一套，
 * `record.uri === document.uri.toString()` 在 Windows 上永远不成立，
 * 自身符号识别、同文件优先和大纲查询都会失效。
 * VS Code encodes the Windows drive colon; the mismatch breaks self detection.
 *
 * @param fsPath 绝对文件路径 / Absolute file path.
 * @returns 规范 URI，例如 `file:///c%3A/ws/a.cpp` / Canonical URI.
 */
export function canonicalFileUri(fsPath: string): string {
  const href = pathToFileURL(path.resolve(fsPath)).href;
  if (process.platform !== 'win32') {
    return href;
  }
  // 只改盘符部分：`file:///C:/dir` → `file:///c%3A/dir`。
  // 路径其余字符继续使用 pathToFileURL 的百分号编码，两侧调用同一函数即可一致。
  return href.replace(/^file:\/\/\/([A-Za-z]):/, (_match, drive: string) => {
    return `file:///${drive.toLowerCase()}%3A`;
  });
}

/**
 * @file 源码文本读取守卫：解码、BOM 与二进制探测。
 * Source-text read guards shared by indexing and text search.
 *
 * 职责 / Responsibilities:
 * - 统一 UTF-8 解码与 BOM 移除。
 * - 用固定大小的前缀探测二进制文件。
 * 边界 / Boundaries:
 * - 不做字符集嗅探；非 UTF-8 文本按 UTF-8 解码。
 * - 不读取文件、不依赖 vscode。
 */

/** 二进制探测读取的前缀字节数 / Prefix bytes probed for binary content. */
export const BINARY_PROBE_BYTES = 8192;

/**
 * 解码源码并移除 BOM。
 * Decode source text and strip a BOM.
 *
 * 编辑器不把 BOM 计入列号；保留它会让索引与搜索结果的位置比实际光标偏移一列。
 * The editor does not count a BOM as a column, so it must be stripped.
 *
 * @param buffer 文件内容 / File content.
 * @returns UTF-8 文本 / UTF-8 text.
 */
export function decodeSource(buffer: Buffer): string {
  const text = buffer.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * 粗略判断二进制内容。
 * Conservatively detect binary content.
 *
 * 前 8 KiB 出现 NUL 即视为二进制；这会把 UTF-16 文本也判为二进制，
 * 与索引器的既有边界一致。
 * A NUL in the first 8 KiB is treated as binary, matching the indexer.
 *
 * @param buffer 文件内容 / File content.
 * @returns 可能是二进制时为 true / True when likely binary.
 */
export function isProbablyBinary(buffer: Buffer): boolean {
  return buffer
    .subarray(0, Math.min(buffer.length, BINARY_PROBE_BYTES))
    .includes(0);
}

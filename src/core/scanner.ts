/**
 * @file 文件扫描器：发现工作区中的 C/C++ 源文件并应用排除规则。
 * Workspace scanner that discovers C/C++ source files and applies exclusions.
 *
 * 职责 / Responsibilities:
 * - 递归遍历工作区目录，跳过排除目录、符号链接、超大文件。
 * - 支持简单的 glob 排除模式。
 * 边界 / Boundaries:
 * - 只返回文件元数据，不读取文件内容，不依赖 vscode。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { SOURCE_EXTENSIONS } from './constants';

/** 扫描到的文件 / A scanned source file. */
export interface ScannedFile {
  /** 绝对路径 / Absolute path. */
  path: string;
  /** mtime，epoch 毫秒 / mtime in epoch milliseconds. */
  mtimeMs: number;
  /** 文件大小（字节）/ Size in bytes. */
  size: number;
}

/** 扫描选项 / Scanner options. */
export interface ScanOptions {
  /** 排除 glob，匹配相对路径 / Exclusion globs matched against relative paths. */
  excludePatterns: string[];
  /** 单文件大小上限（字节）/ Per-file size cap in bytes. */
  maxFileSizeBytes: number;
  /**
   * 最大返回文件数；达到后停止遍历。
   * Maximum files to return; traversal stops when reached.
   *
   * 用于“向上推断项目根”这类可能落到用户主目录的扫描，避免为补一个模块对端
   * 而遍历整块磁盘。全量索引不设置该上限。
   * Bounds opportunistic scans; full indexing leaves it unset.
   */
  maxFiles?: number;
}

/**
 * 扫描一个或多个工作区目录。
 * Scan one or more workspace folders.
 *
 * 路径会去重（Windows 不区分大小写），无法读取的目录会被跳过而不是中断整次扫描。
 * Paths are de-duplicated case-insensitively on Windows; unreadable directories are skipped.
 *
 * @param folders 工作区根目录绝对路径 / Absolute workspace roots.
 * @param options 排除规则与大小上限 / Exclusions and size cap.
 * @returns 所有符合条件的源文件元数据 / Metadata for all matching source files.
 */
export async function scanFolders(folders: string[], options: ScanOptions): Promise<ScannedFile[]> {
  const seen = new Set<string>();
  const files: ScannedFile[] = [];
  const matchers = options.excludePatterns.map(compileGlob);

  for (const folder of folders) {
    if (options.maxFiles !== undefined && files.length >= options.maxFiles) {
      break;
    }
    const root = path.resolve(folder);
    await walk(root, root, options, matchers, seen, files);
  }

  return files;
}

/**
 * 判断文件名是否属于支持的源文件。
 * Whether a filename has a supported source extension.
 *
 * 只看扩展名、不读内容，保证扫描阶段足够便宜。
 * Extension-only; contents are not read during scanning.
 *
 * @param filePath 文件路径或文件名 / File path or name.
 * @returns 扩展名受支持时为 true / True for a supported extension.
 */
export function isSupportedSourceFile(filePath: string): boolean {
  return SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/**
 * 编译 glob 为忽略大小写的正则。
 * Compile a glob into a case-insensitive regular expression.
 *
 * 只支持 `**`、`*`、`?` 三种通配符：索引排除不需要完整 glob 语义，
 * 自实现可避免为一个设置项引入额外依赖。忽略大小写是为了适配 Windows。
 * Only `**`, `*`, and `?` are supported; matching is case-insensitive for Windows.
 *
 * @param pattern 用户配置的 glob / User-configured glob.
 * @returns 匹配相对路径（`/` 分隔）的正则 / Regex over `/`-separated relative paths.
 */
export function compileGlob(pattern: string): RegExp {
  let normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!normalized) {
    return /^$/;
  }
  // 只有目录名时按任意层级目录处理，例如 node_modules。
  if (!normalized.includes('/') && !/[*?]/.test(normalized)) {
    normalized = `**/${normalized}/**`;
  }
  let source = '^';
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index]!;
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        index++;
        if (normalized[index + 1] === '/') {
          index++;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  source += '$';
  return new RegExp(source, 'i');
}

/**
 * 判断相对路径是否命中排除规则。
 * Whether a relative path matches an exclusion pattern.
 *
 * @param relativePath 相对工作区根的路径 / Path relative to a workspace root.
 * @param matchers 预编译的排除正则 / Precompiled exclusion regexes.
 * @returns 命中任一规则时为 true / True if any pattern matches.
 */
export function isExcluded(relativePath: string, matchers: RegExp[]): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return matchers.some((matcher) => matcher.test(normalized));
}

/** 递归遍历目录 / Recursively walk a directory. */
async function walk(
  current: string,
  root: string,
  options: ScanOptions,
  matchers: RegExp[],
  seen: Set<string>,
  out: ScannedFile[],
): Promise<void> {
  if (options.maxFiles !== undefined && out.length >= options.maxFiles) {
    return;
  }
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch {
    // 权限不足或目录在扫描期间被删除时跳过：单个目录失败不应让整次索引失败。
    return;
  }

  for (const entry of entries) {
    if (options.maxFiles !== undefined && out.length >= options.maxFiles) {
      return;
    }
    const absolute = path.join(current, entry.name);
    const relative = path.relative(root, absolute).replace(/\\/g, '/');

    // 跳过符号链接，避免环和越界访问。
    if (entry.isSymbolicLink()) {
      continue;
    }

    if (entry.isDirectory()) {
      if (!isExcluded(`${relative}/`, matchers)) {
        await walk(absolute, root, options, matchers, seen, out);
      }
      continue;
    }

    if (!entry.isFile() || isExcluded(relative, matchers) || !isSupportedSourceFile(entry.name)) {
      continue;
    }

    let stat: import('node:fs').Stats;
    try {
      stat = await fs.stat(absolute);
    } catch {
      // readdir 与 stat 之间文件可能被删除，属于正常竞态。
      continue;
    }
    if (stat.size > options.maxFileSizeBytes) {
      // 超大文件多由生成代码或压缩数据造成，解析成本高且导航价值低。
      continue;
    }

    // Windows 文件系统不区分大小写，同一文件可能经不同大小写路径进入两次。
    const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ path: absolute, mtimeMs: stat.mtimeMs, size: stat.size });
  }
}

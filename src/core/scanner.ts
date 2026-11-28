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

/** 扫描进度快照 / Scan progress snapshot. */
export interface ScanProgress {
  /** 已遍历目录数 / Directories visited. */
  directories: number;
  /** 已发现源文件数 / Source files found. */
  files: number;
  /** 当前目录 / Current directory. */
  currentPath: string;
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
  /** 进度回调，按时间节流 / Progress callback, time-throttled. */
  onProgress?: (progress: ScanProgress) => void;
  /**
   * 扫描不完整时回调一次，例如目录不可读、达到深度/文件数上限。
   * Called once when the scan is incomplete, e.g. unreadable directories or limits.
   *
   * 调用方据此跳过“删除扫描列表中不存在的索引记录”，避免临时错误误删索引。
   * Callers use this to skip pruning records absent from an incomplete scan.
   */
  onIncomplete?: (reason: string) => void;
  /** 返回 true 时尽快停止扫描 / Return true to stop scanning soon. */
  shouldStop?: () => boolean;
  /** 最大目录深度，默认 64；防止 junction/符号链接环 / Maximum depth. */
  maxDepth?: number;
}

/** 默认最大目录深度 / Default maximum directory depth. */
const DEFAULT_MAX_SCAN_DEPTH = 64;

/** 源文件 stat 并发数；SMB 上避免逐个等待网络往返 / Concurrent stat limit. */
const STAT_CONCURRENCY = 16;

/** 进度回调最小间隔 / Minimum interval between progress callbacks. */
const PROGRESS_INTERVAL_MS = 200;

/** 扫描过程中的可变状态 / Mutable scan state. */
interface ScanState {
  directories: number;
  lastProgressAt: number;
  /** 是否已报告扫描不完整 / Whether an incomplete scan was already reported. */
  incomplete: boolean;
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
  const state: ScanState = { directories: 0, lastProgressAt: 0, incomplete: false };

  const markIncomplete = (reason: string): void => {
    if (state.incomplete) {
      return;
    }
    state.incomplete = true;
    options.onIncomplete?.(reason);
  };

  const report = (currentPath: string, force = false): void => {
    if (!options.onProgress) {
      return;
    }
    const now = Date.now();
    if (!force && now - state.lastProgressAt < PROGRESS_INTERVAL_MS) {
      return;
    }
    state.lastProgressAt = now;
    options.onProgress({
      directories: state.directories,
      files: files.length,
      currentPath,
    });
  };

  for (const folder of folders) {
    if (options.shouldStop?.()) {
      break;
    }
    if (options.maxFiles !== undefined && files.length >= options.maxFiles) {
      markIncomplete(`maximum file count ${options.maxFiles} reached`);
      break;
    }
    const root = path.resolve(folder);
    await walk(root, root, options, matchers, seen, files, 0, state, report, markIncomplete);
    report(root, true);
  }

  return options.maxFiles === undefined ? files : files.slice(0, options.maxFiles);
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
  depth: number,
  state: ScanState,
  report: (currentPath: string, force?: boolean) => void,
  markIncomplete: (reason: string) => void,
): Promise<void> {
  if (options.shouldStop?.()) {
    return;
  }
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_SCAN_DEPTH;
  if (depth > maxDepth) {
    markIncomplete(`maximum scan depth ${maxDepth} reached at ${current}`);
    return;
  }
  if (options.maxFiles !== undefined && out.length >= options.maxFiles) {
    markIncomplete(`maximum file count ${options.maxFiles} reached`);
    return;
  }

  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch (error) {
    // 权限不足/网络错误时跳过并标记不完整；目录被删除（ENOENT）是正常竞态。
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      markIncomplete(`cannot read directory ${current}`);
    }
    return;
  }
  state.directories++;
  report(current);

  // 先递归子目录，再把本层源文件的 stat 按并发批量执行；
  // SMB 上逐个等待 stat 会让扫描时间随文件数线性放大。
  const fileEntries: string[] = [];
  for (const entry of entries) {
    if (options.shouldStop?.()) {
      return;
    }
    if (options.maxFiles !== undefined && out.length >= options.maxFiles) {
      markIncomplete(`maximum file count ${options.maxFiles} reached`);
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
        await walk(
          absolute,
          root,
          options,
          matchers,
          seen,
          out,
          depth + 1,
          state,
          report,
          markIncomplete,
        );
      }
      continue;
    }

    if (!entry.isFile() || isExcluded(relative, matchers) || !isSupportedSourceFile(entry.name)) {
      continue;
    }
    fileEntries.push(absolute);
  }

  for (let index = 0; index < fileEntries.length; index += STAT_CONCURRENCY) {
    if (options.shouldStop?.()) {
      return;
    }
    if (options.maxFiles !== undefined && out.length >= options.maxFiles) {
      markIncomplete(`maximum file count ${options.maxFiles} reached`);
      return;
    }
    const batch = fileEntries.slice(index, index + STAT_CONCURRENCY);
    await Promise.all(
      batch.map(async (absolute) => {
        if (options.shouldStop?.()) {
          return;
        }
        let stat: import('node:fs').Stats;
        try {
          stat = await fs.stat(absolute);
        } catch {
          // readdir 与 stat 之间文件可能被删除，属于正常竞态。
          return;
        }
        if (stat.size > options.maxFileSizeBytes) {
          // 超大文件多由生成代码或压缩数据造成，解析成本高且导航价值低。
          return;
        }

        // Windows 文件系统不区分大小写，同一文件可能经不同大小写路径进入两次。
        const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
        if (seen.has(key)) {
          return;
        }
        seen.add(key);
        out.push({ path: absolute, mtimeMs: stat.mtimeMs, size: stat.size });
      }),
    );
    report(current);
  }
}

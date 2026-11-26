/**
 * @file 源码树探测：判断文件是否位于 Linux 内核或 U-Boot 源码树内。
 * Source-tree detection deciding whether a file lives in a Linux kernel or U-Boot tree.
 *
 * 职责 / Responsibilities:
 * - 从文件所在目录向上查找带识别文件的源码树根。
 * - 按目录缓存结果，并按已识别的树根做路径前缀匹配。
 * 边界 / Boundaries:
 * - 只判断文件是否存在，不读取任何构建系统文件的内容。
 * - 不依赖 vscode；识别不出时返回 `none`，调用方保持默认行为。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { SourceDialect } from './types';

/** 判断路径是否存在 / Whether a path exists. */
export type FileExists = (filePath: string) => Promise<boolean>;

/** 探测结果：源码树类型或未识别 / Detected source tree, or none. */
export type DetectedDialect = SourceDialect | 'none';

/**
 * 各源码树根目录下的识别文件 / Marker files found at a source-tree root.
 *
 * 需要两个文件同时存在：单个文件可能在被复制出来的头文件目录里出现。
 * Two markers are required; one alone may appear in vendored header directories.
 */
const DIALECT_MARKERS: Readonly<Record<SourceDialect, readonly string[]>> = {
  kernel: ['include/linux/kernel.h', 'include/linux/init.h'],
  uboot: ['include/command.h', 'include/asm-generic/global_data.h'],
};

/** 探测顺序 / Probe order. */
const DIALECT_ORDER: readonly SourceDialect[] = ['kernel', 'uboot'];

/** 向上查找的最大层数，防止 junction 或符号链接造成的环 / Maximum ancestor levels. */
const MAX_ANCESTORS = 32;

/** 最多记住的树根数量 / Maximum number of remembered tree roots. */
const MAX_ROOTS = 32;

/**
 * 默认的存在性判断 / Default existence check.
 *
 * @param filePath 绝对路径 / Absolute path.
 * @returns 路径可访问时为 true / True when the path is accessible.
 */
async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断目录是否位于树根之下 / Whether a directory is inside a tree root.
 *
 * @param directory 文件所在目录 / Directory of the file.
 * @param root 已识别的树根 / Detected tree root.
 * @returns 相等或为其子目录时为 true / True when equal or nested.
 */
function containsDirectory(directory: string, root: string): boolean {
  if (process.platform === 'win32') {
    const left = directory.toLowerCase();
    const right = root.toLowerCase();
    return left === right || left.startsWith(right + path.sep);
  }
  return directory === root || directory.startsWith(root + path.sep);
}

/**
 * 源码树探测器 / Source-tree detector.
 *
 * 结果按目录缓存；识别出树根后，同一棵树内的后续文件只做字符串前缀比较，
 * 在 SMB 共享上不会为每个源码目录各发一次 stat。
 * Results are memoized per directory; after a root is found, later files in the
 * same tree only need a prefix comparison, avoiding per-directory stats on SMB.
 */
export class DialectDetector {
  /** 各目录的探测结果 / Probe results per directory. */
  private readonly directories = new Map<string, Promise<DetectedDialect>>();
  /** 已识别的树根，最近的在前 / Detected tree roots, most recent first. */
  private readonly roots: { root: string; dialect: SourceDialect }[] = [];
  /** 首次识别到源码树时的回调 / Callback invoked for each newly detected tree root. */
  private readonly onTreeDetected?: (root: string, dialect: SourceDialect) => void;

  /**
   * 创建探测器 / Create a detector.
   *
   * @param fileExists 存在性判断，测试可注入 / Existence check, injectable in tests.
   * @param onTreeDetected 首次识别到源码树时的回调 / Callback for a newly detected tree root.
   */
  constructor(
    private readonly fileExists: FileExists = defaultFileExists,
    onTreeDetected?: (root: string, dialect: SourceDialect) => void,
  ) {
    this.onTreeDetected = onTreeDetected;
  }

  /**
   * 探测文件所属的源码树 / Detect the source tree that owns a file.
   *
   * @param filePath 文件绝对路径；没有路径时视为未识别 / Absolute file path, or undefined.
   * @returns 源码树类型；识别不出时为 `none` / Detected dialect, or `none`.
   */
  detect(filePath: string | undefined): Promise<DetectedDialect> {
    if (!filePath) {
      return Promise.resolve('none');
    }
    const directory = path.dirname(path.resolve(filePath));
    for (const known of this.roots) {
      if (containsDirectory(directory, known.root)) {
        return Promise.resolve(known.dialect);
      }
    }
    return this.detectDirectory(directory, 0);
  }

  /**
   * 探测一个目录及其祖先 / Probe a directory and its ancestors.
   *
   * @param directory 绝对目录 / Absolute directory.
   * @param depth 已向上查找的层数 / Ancestor levels already climbed.
   * @returns 源码树类型；识别不出时为 `none` / Detected dialect, or `none`.
   */
  private detectDirectory(directory: string, depth: number): Promise<DetectedDialect> {
    const cached = this.directories.get(directory);
    if (cached) {
      return cached;
    }
    // 探测内部把异常吞成“未识别”，这里的 Promise 不会 reject，可以安全缓存。
    const pending = this.probe(directory, depth);
    this.directories.set(directory, pending);
    return pending;
  }

  /**
   * 检查一个目录并按需向上递归 / Check one directory and climb when needed.
   *
   * @param directory 绝对目录 / Absolute directory.
   * @param depth 已向上查找的层数 / Ancestor levels already climbed.
   * @returns 源码树类型；识别不出时为 `none` / Detected dialect, or `none`.
   */
  private async probe(directory: string, depth: number): Promise<DetectedDialect> {
    for (const dialect of DIALECT_ORDER) {
      if (await this.hasMarkers(directory, dialect)) {
        if (this.roots.every((known) => known.root !== directory)) {
          this.roots.unshift({ root: directory, dialect });
          if (this.roots.length > MAX_ROOTS) {
            this.roots.length = MAX_ROOTS;
          }
        }
        this.onTreeDetected?.(directory, dialect);
        return dialect;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory || depth >= MAX_ANCESTORS) {
      return 'none';
    }
    return this.detectDirectory(parent, depth + 1);
  }

  /**
   * 目录是否带有某源码树的全部识别文件 / Whether a directory has every marker of a dialect.
   *
   * @param directory 绝对目录 / Absolute directory.
   * @param dialect 源码树类型 / Source tree type.
   * @returns 全部存在时为 true / True when all markers exist.
   */
  private async hasMarkers(directory: string, dialect: SourceDialect): Promise<boolean> {
    for (const marker of DIALECT_MARKERS[dialect]) {
      let exists = false;
      try {
        exists = await this.fileExists(path.join(directory, marker));
      } catch {
        // 无权限等情况按“不存在”处理：探测失败不应影响索引。
        exists = false;
      }
      if (!exists) {
        return false;
      }
    }
    return true;
  }
}

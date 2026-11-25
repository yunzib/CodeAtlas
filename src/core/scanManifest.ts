/**
 * @file 扫描清单：缓存最近一次成功扫描的文件列表。
 * Scan manifest that caches the file list from the last successful scan.
 *
 * 职责 / Responsibilities:
 * - 把扫描结果（路径、mtime、size）原子写入索引目录。
 * - 为“仅索引已有文件”提供不重新遍历目录的文件来源。
 *
 * 边界 / Boundaries:
 * - 不解析源码、不写 SQLite 符号表。
 * - 清单是缓存数据，损坏或版本不匹配时按不存在处理，触发调用方回退。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ScannedFile } from './scanner';

/** 清单文件名 / Manifest file name. */
const MANIFEST_FILE = 'scan-manifest.json';

/** 清单格式版本；字段变化时递增 / Manifest format version. */
const MANIFEST_VERSION = 1;

/**
 * 扫描清单。
 * A persisted scan result.
 */
export interface ScanManifest {
  /** 扫描完成时间（epoch 毫秒）/ Scan completion time in epoch milliseconds. */
  createdAt: number;
  /** 扫描到的源文件 / Scanned source files. */
  files: ScannedFile[];
  /** 是否来自被停止的不完整扫描 / Whether it came from a stopped, incomplete scan. */
  partial?: boolean;
}

/** 磁盘上的紧凑格式 / Compact on-disk representation. */
interface StoredScanManifest {
  /** 版本 / Version. */
  v: number;
  /** 扫描时间 / Scan time. */
  t: number;
  /** 是否不完整 / Whether the scan was incomplete. */
  p?: boolean;
  /** `[path, mtimeMs, size]` 元组 / Tuples of path, mtime, and size. */
  f: Array<[string, number, number]>;
}

/**
 * 扫描清单文件路径。
 * Path of the scan manifest.
 *
 * @param cacheDir 索引缓存目录 / Index cache directory.
 * @returns 清单文件绝对路径 / Absolute manifest path.
 */
export function scanManifestPath(cacheDir: string): string {
  return path.join(cacheDir, MANIFEST_FILE);
}

/**
 * 原子写入扫描清单。
 * Atomically write the scan manifest.
 *
 * 先写临时文件再 rename：扫描中途失败或进程退出时不会留下半截清单。
 * Writes a temporary file and renames it so a crash never leaves a partial list.
 *
 * @param cacheDir 索引缓存目录 / Index cache directory.
 * @param files 扫描结果 / Scanned files.
 * @param partial 是否为被停止的不完整扫描 / Whether the scan was stopped early.
 * @throws 当目录不可写或 rename 失败时抛出 / If the directory is not writable.
 */
export async function writeScanManifest(
  cacheDir: string,
  files: ScannedFile[],
  partial = false,
): Promise<void> {
  const target = scanManifestPath(cacheDir);
  await fs.mkdir(cacheDir, { recursive: true });
  const stored: StoredScanManifest = {
    v: MANIFEST_VERSION,
    t: Date.now(),
    ...(partial ? { p: true } : {}),
    f: [...files]
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
      .map((file) => [file.path, file.mtimeMs, file.size]),
  };
  const temporary = `${target}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(stored), 'utf8');
  await fs.rename(temporary, target);
}

/**
 * 读取扫描清单。
 * Read the scan manifest.
 *
 * 文件缺失、JSON 损坏或版本不匹配都返回 undefined；调用方回退到索引库记录。
 * Missing, corrupt, or version-mismatched manifests return undefined.
 *
 * @param cacheDir 索引缓存目录 / Index cache directory.
 * @returns 清单；不可用时为 undefined / The manifest, or undefined when unusable.
 */
export async function readScanManifest(cacheDir: string): Promise<ScanManifest | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(scanManifestPath(cacheDir), 'utf8');
  } catch {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<StoredScanManifest>;
    if (
      parsed.v !== MANIFEST_VERSION ||
      typeof parsed.t !== 'number' ||
      !Array.isArray(parsed.f)
    ) {
      return undefined;
    }
    const files: ScannedFile[] = [];
    for (const entry of parsed.f) {
      if (!Array.isArray(entry) || entry.length < 3) {
        continue;
      }
      const [filePath, mtimeMs, size] = entry;
      if (typeof filePath !== 'string' || typeof mtimeMs !== 'number' || typeof size !== 'number') {
        continue;
      }
      files.push({ path: filePath, mtimeMs, size });
    }
    return { createdAt: parsed.t, files, ...(parsed.p === true ? { partial: true } : {}) };
  } catch {
    return undefined;
  }
}

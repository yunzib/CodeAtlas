/**
 * @file 目录内文本搜索：按关键字扫描 C/C++/DTS 源码内容。
 * Directory-scoped literal text search over C/C++/DTS source files.
 *
 * 职责 / Responsibilities:
 * - 用扫描器枚举目录，逐文件读取并做字面量匹配。
 * - 返回稳定的文件/行/列位置、预览与上下文。
 * - 通过 shouldStop 支持协作式取消，所有结果集都有硬上限。
 * 边界 / Boundaries:
 * - 不读 SQLite、不写索引、不依赖 vscode。
 * - 只做单行字面量匹配，不展开宏、不做正则、不处理跨行命中。
 * - 仅支持 UTF-8 文本；前 8 KiB 含 NUL 的文件按二进制跳过。
 */

import { promises as fs } from 'node:fs';
import { canonicalFileUri } from './uri';
import { scanFolders } from './scanner';
import { decodeSource, isProbablyBinary } from './sourceText';

/** 查询文本上限 / Maximum query length. */
export const TEXT_SEARCH_MAX_QUERY_LENGTH = 200;
/** 单次搜索最多枚举的文件数 / Maximum files enumerated per search. */
export const TEXT_SEARCH_MAX_FILES = 20_000;
/** 单次搜索最多返回的命中数 / Maximum matches returned per search. */
export const TEXT_SEARCH_MAX_RESULTS = 1_000;
/** 单文件最多返回的命中数 / Maximum matches per file. */
export const TEXT_SEARCH_MAX_MATCHES_PER_FILE = 100;
/** 默认上下文行数 / Default context lines around a hit. */
export const TEXT_SEARCH_CONTEXT_LINES = 2;

/** 预览中命中前后保留的字符数 / Characters kept around the hit in a preview. */
const PREVIEW_RADIUS = 80;
/** 上下文行展示上限 / Maximum characters shown per context line. */
const CONTEXT_LINE_MAX = 300;
/** 每扫描这么多文件让出一次事件循环 / Files processed between event-loop yields. */
const YIELD_EVERY_FILES = 1;

/** 文本搜索选项 / Text-search options. */
export interface TextSearchOptions {
  /** 搜索根目录绝对路径 / Absolute search root. */
  root: string;
  /** 关键字 / Keyword. */
  query: string;
  /** 大小写敏感；默认 false / Case-sensitive; default false. */
  caseSensitive?: boolean;
  /** 整词匹配；默认 false / Whole-word matching; default false. */
  wholeWord?: boolean;
  /** 排除 glob，匹配相对搜索根的路径 / Exclusion globs relative to the root. */
  excludePatterns?: string[];
  /** 单文件大小上限（字节）/ Per-file size cap in bytes. */
  maxFileSizeBytes?: number;
  /** 最多枚举文件数 / Maximum files enumerated. */
  maxFiles?: number;
  /** 最多返回命中数 / Maximum matches returned. */
  maxResults?: number;
  /** 单文件最多命中数 / Maximum matches per file. */
  maxMatchesPerFile?: number;
  /** 上下文行数 / Context lines around each hit. */
  contextLines?: number;
  /** 返回 true 时尽快停止 / Return true to stop soon. */
  shouldStop?: () => boolean;
  /** 进度回调 / Progress callback. */
  onProgress?: (progress: TextSearchProgress) => void;
}

/** 文本搜索阶段 / Text-search phase. */
export type TextSearchPhase = 'scanning' | 'searching';

/** 文本搜索进度 / Text-search progress. */
export interface TextSearchProgress {
  /** 当前阶段：枚举目录或读取文件 / Current phase: scanning or reading files. */
  phase: TextSearchPhase;
  /** 已遍历目录数 / Directories visited. */
  directories: number;
  /** 已发现的支持源文件数 / Source files found. */
  filesFound: number;
  /** 已读取文件数 / Files read. */
  filesScanned: number;
  /** 已收集命中数 / Matches collected. */
  matches: number;
  /** 当前目录或文件 / Current directory or file. */
  currentPath: string;
  /** 从搜索开始到现在的耗时（毫秒）/ Elapsed milliseconds since the search started. */
  elapsedMs: number;
}

/** 一条文本命中 / One text match. */
export interface TextSearchMatch {
  /** 规范文件 URI / Canonical file URI. */
  uri: string;
  /** 文件绝对路径 / Absolute file path. */
  path: string;
  /** 命中行（0-based）/ 0-based hit line. */
  line: number;
  /** 命中起始列（UTF-16）/ Start column in UTF-16 code units. */
  character: number;
  /** 结束行（与 line 相同）/ End line, equal to `line`. */
  endLine: number;
  /** 结束列（UTF-16）/ End column in UTF-16 code units. */
  endCharacter: number;
  /** 命中行预览 / Hit-line preview. */
  preview: string;
  /** 预览内命中起始偏移 / Match start inside the preview. */
  previewMatchStart: number;
  /** 预览内命中长度 / Match length inside the preview. */
  previewMatchLength: number;
  /** 命中前上下文 / Context lines before the hit. */
  before: string[];
  /** 命中后上下文 / Context lines after the hit. */
  after: string[];
}

/** 文本搜索结果 / Text-search result. */
export interface TextSearchResult {
  /** 命中列表 / Matches. */
  items: TextSearchMatch[];
  /** 是否因上限截断 / Whether a cap stopped the search. */
  truncated: boolean;
  /** 是否被取消 / Whether the search was cancelled. */
  cancelled: boolean;
  /** 已读取文件数 / Files read. */
  filesScanned: number;
  /** 跳过文件数（二进制/读取失败）/ Files skipped as binary or unreadable. */
  filesSkipped: number;
  /** 已遍历目录数 / Directories visited. */
  directoriesScanned: number;
  /** 目录枚举耗时（毫秒）/ Directory traversal time in milliseconds. */
  scanMs: number;
  /** 文件读取与匹配耗时（毫秒）/ File reading and matching time in milliseconds. */
  searchMs: number;
}

/**
 * 在指定目录内搜索关键字。
 * Search a directory for a literal keyword.
 *
 * @param options 根目录、查询与上限 / Root, query, and limits.
 * @returns 命中、截断与取消状态 / Matches, truncation, and cancellation state.
 * @throws 当根目录不存在或不是目录时抛出 / If the root is missing or not a directory.
 */
export async function searchTextInDirectory(
  options: TextSearchOptions,
): Promise<TextSearchResult> {
  const query = options.query.slice(0, TEXT_SEARCH_MAX_QUERY_LENGTH);
  if (!query.trim()) {
    return {
      items: [],
      truncated: false,
      cancelled: false,
      filesScanned: 0,
      filesSkipped: 0,
      directoriesScanned: 0,
      scanMs: 0,
      searchMs: 0,
    };
  }
  const stat = await fs.stat(options.root);
  if (!stat.isDirectory()) {
    throw new Error(`Search root is not a directory: ${options.root}`);
  }

  const maxFiles = clamp(options.maxFiles ?? TEXT_SEARCH_MAX_FILES, 1, 100_000);
  const maxResults = clamp(options.maxResults ?? TEXT_SEARCH_MAX_RESULTS, 1, 10_000);
  const maxMatchesPerFile = clamp(
    options.maxMatchesPerFile ?? TEXT_SEARCH_MAX_MATCHES_PER_FILE,
    1,
    1_000,
  );
  const contextLines = clamp(options.contextLines ?? TEXT_SEARCH_CONTEXT_LINES, 0, 5);
  const maxFileSizeBytes = clamp(
    options.maxFileSizeBytes ?? 4 * 1024 * 1024,
    1,
    64 * 1024 * 1024,
  );
  const regex = new RegExp(
    escapeRegExp(query),
    options.caseSensitive === true ? 'g' : 'gi',
  );

  const startedAt = Date.now();
  let directoriesScanned = 0;
  let filesFound = 0;
  const scanStartedAt = Date.now();
  let files = await scanFolders([options.root], {
    excludePatterns: options.excludePatterns ?? [],
    maxFileSizeBytes,
    maxFiles,
    shouldStop: options.shouldStop,
    onProgress: (progress) => {
      directoriesScanned = progress.directories;
      filesFound = progress.files;
      options.onProgress?.({
        phase: 'scanning',
        directories: progress.directories,
        filesFound: progress.files,
        filesScanned: 0,
        matches: 0,
        currentPath: progress.currentPath,
        elapsedMs: Date.now() - startedAt,
      });
    },
  });
  files = files.slice().sort((left, right) => left.path.localeCompare(right.path));
  filesFound = files.length;
  const scanMs = Date.now() - scanStartedAt;

  const items: TextSearchMatch[] = [];
  let truncated = files.length >= maxFiles;
  let cancelled = options.shouldStop?.() === true;
  let filesScanned = 0;
  let filesSkipped = 0;
  const searchStartedAt = Date.now();
  options.onProgress?.({
    phase: 'searching',
    directories: directoriesScanned,
    filesFound,
    filesScanned: 0,
    matches: 0,
    currentPath: options.root,
    elapsedMs: Date.now() - startedAt,
  });

  for (const file of files) {
    if (options.shouldStop?.()) {
      cancelled = true;
      break;
    }
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(file.path);
    } catch {
      filesSkipped++;
      continue;
    }
    if (isProbablyBinary(buffer)) {
      filesSkipped++;
      continue;
    }
    filesScanned++;
    const uri = canonicalFileUri(file.path);
    const lines = decodeSource(buffer).split(/\r?\n/);
    let fileMatches = 0;

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const line = lines[lineIndex]!;
      regex.lastIndex = 0;
      let match = regex.exec(line);
      while (match) {
        if (isWholeWordMatch(line, match.index, match[0].length, options.wholeWord === true)) {
          const preview = buildPreview(line, match.index, match[0].length);
          items.push({
            uri,
            path: file.path,
            line: lineIndex,
            character: match.index,
            endLine: lineIndex,
            endCharacter: match.index + match[0].length,
            preview: preview.text,
            previewMatchStart: preview.matchStart,
            previewMatchLength: match[0].length,
            before: lines.slice(Math.max(0, lineIndex - contextLines), lineIndex).map(clipContext),
            after: lines
              .slice(lineIndex + 1, Math.min(lines.length, lineIndex + 1 + contextLines))
              .map(clipContext),
          });
          fileMatches++;
          if (fileMatches >= maxMatchesPerFile) {
            truncated = true;
            break;
          }
          if (items.length >= maxResults) {
            truncated = true;
            break;
          }
        }
        match = regex.exec(line);
      }
      if (fileMatches >= maxMatchesPerFile || items.length >= maxResults) {
        break;
      }
      if (options.shouldStop?.()) {
        cancelled = true;
        break;
      }
    }

    options.onProgress?.({
      phase: 'searching',
      directories: directoriesScanned,
      filesFound,
      filesScanned,
      matches: items.length,
      currentPath: file.path,
      elapsedMs: Date.now() - startedAt,
    });
    if (cancelled || items.length >= maxResults) {
      break;
    }
    if (filesScanned % YIELD_EVERY_FILES === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  return {
    items,
    truncated,
    cancelled,
    filesScanned,
    filesSkipped,
    directoriesScanned,
    scanMs,
    searchMs: Date.now() - searchStartedAt,
  };
}

/** 把数字夹紧到整数区间 / Clamp a number to an integer range. */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/** 转义正则元字符 / Escape regex metacharacters. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 判断命中两侧是否满足整词边界 / Whether both sides satisfy whole-word boundaries. */
function isWholeWordMatch(
  line: string,
  index: number,
  length: number,
  wholeWord: boolean,
): boolean {
  if (!wholeWord) {
    return true;
  }
  return !isWordChar(line[index - 1]) && !isWordChar(line[index + length]);
}

/** 判断字符是否属于 C/C++ 标识符字符 / Whether a character is an identifier character. */
function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_]/.test(char);
}

/** 构造命中行预览并计算预览内偏移 / Build a bounded preview and its match offset. */
function buildPreview(
  line: string,
  matchIndex: number,
  matchLength: number,
): { text: string; matchStart: number } {
  const start = Math.max(0, matchIndex - PREVIEW_RADIUS);
  const end = Math.min(line.length, matchIndex + matchLength + PREVIEW_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < line.length ? '…' : '';
  return {
    text: prefix + line.slice(start, end) + suffix,
    matchStart: prefix.length + matchIndex - start,
  };
}

/** 裁剪上下文行；不改变命中行的位置 / Clip a context line without touching hit positions. */
function clipContext(line: string): string {
  return line.length > CONTEXT_LINE_MAX ? `${line.slice(0, CONTEXT_LINE_MAX)}…` : line;
}

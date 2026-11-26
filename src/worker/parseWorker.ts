/**
 * @file 解析 Worker：读取单个源文件并用 Tree-sitter 提取符号。
 * Parse worker that reads one source file and extracts symbols with Tree-sitter.
 *
 * 职责 / Responsibilities:
 * - 加载共享 grammar 的独立 Parser 实例。
 * - 读取、二进制探测、遮罩透明宏、解析、提取，并把结果回传给索引 Worker。
 * - 不访问 SQLite；符号写库仍由唯一索引 Worker 完成。
 *
 * 边界 / Boundaries:
 * - 每个 Worker 同时只处理一个文件，避免结果无限堆积。
 * - 不读取配置/项目文件；defines、方言与大小上限由主 Worker 通过 workerData 传入。
 */

import { promises as fs } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { CppParser } from '../core/parser';
import { extractSymbols } from '../core/extractor';
import type { ExtractionResult } from '../core/extractor';
import { extractDtsSymbols, isDtsFile } from '../core/dts';
import { DialectResolver } from '../core/dialect/resolver';
import type { ParseTask, ParseTaskResult, ParseWorkerData } from '../core/parsePool';
import { canonicalFileUri } from '../core/uri';

/** 回传消息 / Response message. */
interface ParseResponse {
  id: number;
  result?: ParseTaskResult;
}

/** 主 Worker 下发的消息 / Task message from the index worker. */
interface ParseRequest {
  id: number;
  task: ParseTask;
}

const data = workerData as ParseWorkerData | undefined;
if (!data || !parentPort) {
  throw new Error('parseWorker must run inside a worker thread with workerData');
}

/** 透明宏遮罩的方言解析器；每个 Worker 各持一份探测缓存 / Dialect resolver, one cache per worker. */
const dialect = new DialectResolver(data.dialect ?? 'auto', data.transparentMacros ?? []);

/** Parser 初始化；失败时每个任务都返回错误 / Parser initialization; failures surface per task. */
const ready = CppParser.create({
  runtimeWasm: data.runtimeWasm,
  grammarWasm: data.grammarWasm,
}).catch((error: unknown) => {
  throw error instanceof Error ? error : new Error(String(error));
});
// 没有任务时也不能产生 unhandledRejection；任务处理器仍会拿到真实错误。
void ready.catch(() => undefined);

/**
 * 读取并解析一个文件。
 * Read and parse one file.
 *
 * @param task 路径与扫描元数据 / Path and scan metadata.
 * @returns 解析结果 / Parse result.
 */
async function parseFile(task: ParseTask): Promise<ParseTaskResult> {
  if (task.size > data!.maxFileSizeBytes) {
    return { ok: false, skipped: true };
  }
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(task.path);
  } catch (error) {
    return {
      ok: false,
      skipped: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (buffer.length > data!.maxFileSizeBytes) {
    return { ok: false, skipped: true };
  }
  // 前 8 KiB 出现 NUL 视为二进制。
  const probe = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (probe.includes(0)) {
    return { ok: false, skipped: true };
  }

  const parser = await ready;
  const uri = canonicalFileUri(task.path);
  // Device Tree 走行级扫描；C++ grammar 不适配 dts 语法。
  if (isDtsFile(task.path)) {
    const dtsResult = extractDtsSymbols(decodeSource(buffer), uri);
    return { ok: true, result: dtsResult, size: buffer.length };
  }
  // 透明宏遮罩只作用于交给 Tree-sitter 的副本，位置不变；未识别的源码树原样返回。
  const source = await dialect.mask(decodeSource(buffer), task.path);
  const tree = parser.parse(source);
  try {
    const result: ExtractionResult = extractSymbols(tree, uri, data!.defines);
    return { ok: true, result, size: buffer.length };
  } finally {
    tree.delete();
  }
}

/** 去掉 UTF-8 BOM / Strip a UTF-8 BOM. */
function decodeSource(buffer: Buffer): string {
  const text = buffer.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

parentPort.on('message', (message: ParseRequest) => {
  void (async () => {
    let result: ParseTaskResult;
    try {
      result = await parseFile(message.task);
    } catch (error) {
      result = {
        ok: false,
        skipped: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const response: ParseResponse = { id: message.id, result };
    parentPort!.postMessage(response);
  })();
});

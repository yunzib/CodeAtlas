/**
 * @file 解析 Worker 池：有界并发解析文件，写库仍由唯一索引 Worker 串行完成。
 * Bounded parse-worker pool that parallelizes parsing while keeping one SQLite writer.
 *
 * 职责 / Responsibilities:
 * - 按配置与机器资源计算解析 Worker 数。
 * - 把文件解析任务分发给 Worker，并做有界排队/背压。
 * - Worker 崩溃时拒绝未完成任务，避免索引队列永久挂起。
 *
 * 边界 / Boundaries:
 * - 不访问 SQLite，不持有全量符号；每个 Worker 同时只处理一个文件。
 * - 结果通过结构化克隆回传，队列大小由调用方的在途任务数控制。
 */

import { Worker } from 'node:worker_threads';
import os from 'node:os';
import type { ExtractionResult } from './extractor';
import type { DialectMode } from './dialect/types';

/** 单个文件的解析任务 / Parse task for one file. */
export interface ParseTask {
  /** 绝对文件路径 / Absolute file path. */
  path: string;
  /** 扫描得到的 mtime，避免 Worker 再 stat / mtime from the scan. */
  mtimeMs: number;
  /** 扫描得到的文件大小 / Size from the scan. */
  size: number;
}

/** 解析 Worker 的返回结果 / Result returned by a parse worker. */
export type ParseTaskResult =
  | {
      /** 解析成功 / Parsing succeeded. */
      ok: true;
      /** 提取结果 / Extraction result. */
      result: ExtractionResult;
      /** 实际读取的字节数 / Bytes actually read. */
      size: number;
    }
  | {
      /** 解析被跳过或失败 / Parse was skipped or failed. */
      ok: false;
      /** 是否属于正常跳过（二进制/超限）/ Whether this is an expected skip. */
      skipped: boolean;
      /** 错误信息 / Error message. */
      message?: string;
    };

/** 解析 Worker 启动参数 / Parse worker startup data. */
export interface ParseWorkerData {
  /** web-tree-sitter 运行时 WASM / Tree-sitter runtime WASM. */
  runtimeWasm: string;
  /** C++ grammar WASM / C++ grammar WASM. */
  grammarWasm: string;
  /** L1 宏，仅影响排序分 / L1 defines used for ranking. */
  defines: string[];
  /** 单文件大小上限（字节）/ Per-file size cap in bytes. */
  maxFileSizeBytes: number;
  /** 源码方言模式 / Source-tree dialect mode. */
  dialect?: DialectMode;
  /** 用户追加的透明宏 / Extra transparent macros. */
  transparentMacros?: string[];
}

/** 解析 Worker 数量解析结果 / Resolved parse worker count. */
export interface ParseWorkerCount {
  /** 实际使用数 / Effective count. */
  count: number;
  /** 配置值（正整数）/ Configured value. */
  configured: number;
  /** CPU 一半上限 / Half of logical CPUs. */
  cpuHalf: number;
  /** 内存一半上限 / Memory-derived cap. */
  memoryHalf: number;
}

/** 每个 Worker 的保守内存预算 / Conservative memory budget per worker. */
const MEMORY_PER_WORKER_BYTES = 256 * 1024 * 1024;

/**
 * 按配置和机器资源计算解析 Worker 数。
 * Resolve the parse worker count from config and machine limits.
 *
 * 默认 1；配置超过“CPU 一半”或“内存一半”时取上限，保证解析池不占用
 * 超过机器一半的资源。每 Worker 按 256 MB 峰值估算。
 * Defaults to 1; caps at half of CPUs and half of available memory.
 *
 * @param configured 配置值 / Configured value.
 * @returns 实际数量与各上限 / Effective count and caps.
 */
export function resolveParseWorkersThread(configured: number): ParseWorkerCount {
  const configuredValue =
    Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 1;
  const cores =
    typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const cpuHalf = Math.max(1, Math.floor(cores / 2));
  // 解析池最多使用“物理内存一半”和“当前可用内存”的较小值。
  const memoryBudget = Math.min(os.totalmem() / 2, os.freemem());
  const memoryHalf = Math.max(1, Math.floor(memoryBudget / MEMORY_PER_WORKER_BYTES));
  return {
    count: Math.max(1, Math.min(configuredValue, cpuHalf, memoryHalf)),
    configured: configuredValue,
    cpuHalf,
    memoryHalf,
  };
}

/** 池内的待执行任务 / Queued parse task. */
interface QueuedTask {
  task: ParseTask;
  id: number;
  resolve: (result: ParseTaskResult) => void;
  reject: (error: Error) => void;
}

/** Worker 槽位 / One worker slot. */
interface WorkerSlot {
  worker: Worker;
  pending?: QueuedTask;
  closed: boolean;
}

/**
 * 有界解析 Worker 池。
 * Bounded parse worker pool.
 *
 * 调用方通过控制同时在途的 `parse()` 数量实现背压；池本身不做无界缓存。
 * Callers bound in-flight parse() calls; the pool keeps only a FIFO queue.
 */
export class ParseWorkerPool {
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: QueuedTask[] = [];
  private nextId = 1;
  private disposed = false;

  /**
   * 创建并启动解析 Worker。
   * Create and start parse workers.
   *
   * @param workerPath dist/parseWorker.js 绝对路径 / Absolute parse worker path.
   * @param workerData WASM 路径与配置 / WASM paths and config.
   * @param count Worker 数（已夹紧）/ Worker count, already clamped.
   */
  constructor(
    private readonly workerPath: string,
    private readonly workerData: ParseWorkerData,
    private readonly count: number,
  ) {
    for (let index = 0; index < count; index++) {
      this.addSlot();
    }
  }

  /**
   * 实际 Worker 数。
   * Effective worker count.
   *
   * @returns 当前可用 Worker 数 / Currently available worker count.
   */
  get size(): number {
    return this.slots.length;
  }

  /**
   * 提交一个文件解析任务。
   * Submit one file parse task.
   *
   * @param task 文件路径与扫描元数据 / File path and scan metadata.
   * @returns 解析结果 / Parse result.
   * @throws 当池已释放或 Worker 崩溃时 reject / If disposed or workers fail.
   */
  parse(task: ParseTask): Promise<ParseTaskResult> {
    if (this.disposed || this.slots.length === 0) {
      return Promise.reject(new Error('Parse worker pool is not available'));
    }
    return new Promise<ParseTaskResult>((resolve, reject) => {
      this.queue.push({ task, id: this.nextId++, resolve, reject });
      this.drain();
    });
  }

  /** 释放全部 Worker 与排队任务 / Dispose all workers and queued tasks. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const error = new Error('Parse worker pool disposed');
    for (const queued of this.queue.splice(0)) {
      queued.reject(error);
    }
    for (const slot of this.slots) {
      slot.closed = true;
      slot.pending?.reject(error);
      slot.pending = undefined;
      void slot.worker.terminate();
    }
    this.slots.length = 0;
  }

  /** 添加一个 Worker 槽位 / Add one worker slot. */
  private addSlot(): void {
    const worker = new Worker(this.workerPath, { workerData: this.workerData });
    const slot: WorkerSlot = { worker, closed: false };
    this.slots.push(slot);
    worker.on('message', (message: unknown) => this.onMessage(slot, message));
    worker.on('error', (error) => this.onFailure(slot, error));
    worker.on('exit', (code) => {
      if (!slot.closed) {
        this.onFailure(slot, new Error(`Parse worker exited with code ${code}`));
      }
    });
  }

  /** 分发排队任务 / Dispatch queued tasks to idle workers. */
  private drain(): void {
    if (this.disposed) {
      return;
    }
    for (const slot of this.slots) {
      if (slot.pending || slot.closed) {
        continue;
      }
      const queued = this.queue.shift();
      if (!queued) {
        return;
      }
      slot.pending = queued;
      slot.worker.postMessage({ id: queued.id, task: queued.task });
    }
  }

  /** 处理 Worker 返回 / Handle a worker response. */
  private onMessage(slot: WorkerSlot, message: unknown): void {
    const pending = slot.pending;
    if (!pending || slot.closed) {
      return;
    }
    const data = message as { id?: number; result?: ParseTaskResult };
    if (data.id !== pending.id || !data.result) {
      return;
    }
    slot.pending = undefined;
    pending.resolve(data.result);
    this.drain();
  }

  /** 处理 Worker 崩溃 / Handle a worker crash. */
  private onFailure(slot: WorkerSlot, error: Error): void {
    if (slot.closed) {
      return;
    }
    slot.closed = true;
    const index = this.slots.indexOf(slot);
    if (index >= 0) {
      this.slots.splice(index, 1);
    }
    slot.pending?.reject(error);
    slot.pending = undefined;
    void slot.worker.terminate();
    if (!this.disposed) {
      this.drain();
      if (this.slots.length === 0) {
        // 所有 Worker 都失败：拒绝队列，避免索引永久等待。
        for (const queued of this.queue.splice(0)) {
          queued.reject(error);
        }
      }
    }
  }
}

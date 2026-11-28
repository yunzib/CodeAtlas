/**
 * @file Worker RPC：主线程与索引 Worker 之间的类型化消息通道。
 * Typed RPC channel between the extension host and the index worker.
 *
 * 职责 / Responsibilities:
 * - 定义请求、响应、事件消息。
 * - 主线程侧封装 Worker 生命周期与 Promise 请求。
 * - Worker 侧分发请求并回传事件。
 * 边界 / Boundaries:
 * - 只传可序列化数据，不传 vscode 对象或函数。
 */

import { parentPort, Worker } from 'node:worker_threads';

/**
 * RPC 请求消息。
 * RPC request message.
 *
 * `id` 由主线程单调递增；响应必须带回同一个 id，Worker 侧不保存会话状态。
 * `id` is allocated by the host; the worker keeps no per-request state.
 */
export interface RpcRequest {
  kind: 'request';
  id: number;
  method: string;
  params?: unknown;
  /**
   * 是否请求 Worker 回传执行耗时。
   * Whether the worker should return execution timing.
   *
   * 高频语法请求不开启，避免每条响应多带一个对象。
   * High-frequency syntax requests leave this off to keep responses small.
   */
  timed?: boolean;
  /** 发送时刻（epoch ms），由主线程填写 / Send timestamp filled by the host. */
  sentAt?: number;
}

/**
 * RPC 响应消息。
 * RPC response message.
 *
 * 成功时 `result` 有值，失败时 `error` 有值，两者互斥。
 * Exactly one of `result`/`error` is set.
 */
export interface RpcResponse {
  kind: 'response';
  id: number;
  result?: unknown;
  error?: { message: string; stack?: string };
  /** 仅在 `timed` 请求上返回 / Present only for timed requests. */
  timing?: { queueMs: number; workMs: number };
}

/**
 * 请求耗时拆解。
 * Request timing breakdown.
 *
 * `queueMs` 是主线程发送到 Worker 开始执行之间的等待，`workMs` 是
 * handler 本身（含 SQL/扫描）的耗时；两者都高时才是真的查询慢。
 * `queueMs` is host-to-handler wait; `workMs` is handler time including SQL.
 */
export interface RpcTiming {
  /** Worker 事件循环排队时间 / Time waiting in the worker event loop. */
  queueMs: number;
  /** Handler 执行时间 / Handler execution time. */
  workMs: number;
  /** 主线程观察到的总往返时间 / Total round-trip observed by the host. */
  totalMs: number;
}

/** 带耗时的 RPC 结果 / RPC result with timing. */
export interface RpcResult<T> {
  /** Worker 返回的业务结果 / Handler result. */
  value: T;
  /** 耗时拆解 / Timing breakdown. */
  timing: RpcTiming;
}

/**
 * RPC 事件消息，用于 Worker 主动推送（如索引状态、未捕获异常）。
 * Pushed by the worker for status updates and uncaught errors.
 */
export interface RpcEvent {
  kind: 'event';
  event: string;
  data?: unknown;
}

/** Worker 消息联合类型 / Union of worker messages. */
export type WorkerMessage = RpcRequest | RpcResponse | RpcEvent;

/**
 * 主线程侧的 Worker 客户端。
 * Worker client used by the extension host.
 *
 * 所有消息必须是结构化克隆可序列化的纯数据；不能传 vscode 对象、函数或
 * Tree-sitter Tree，否则 postMessage 会抛 DataCloneError。
 * Only structured-cloneable payloads are allowed.
 */
export class IndexWorkerClient {
  private readonly worker: Worker;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      sentAt: number;
    }
  >();
  private readonly eventListeners = new Set<(event: string, data: unknown) => void>();
  private readonly exitListeners = new Set<(code: number) => void>();
  private nextId = 1;
  private disposed = false;

  /**
   * 创建并启动 Worker。
   * Create and start the worker.
   *
   * @param workerPath 编译后的 Worker 入口绝对路径 / Absolute path to the compiled worker entry.
   */
  constructor(workerPath: string) {
    this.worker = new Worker(workerPath);
    this.worker.on('message', (message: WorkerMessage) => {
      if (message.kind === 'response') {
        // 迟到的响应可能对应已超时/已取消的请求，直接丢弃。
        const pending = this.pending.get(message.id);
        if (!pending) {
          return;
        }
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(new Error(message.error.message));
        } else {
          const totalMs = Math.max(0, Date.now() - pending.sentAt);
          const queueMs = Math.max(0, Number(message.timing?.queueMs ?? 0));
          const workMs = Math.max(0, Number(message.timing?.workMs ?? 0));
          pending.resolve({
            value: message.result,
            timing: { queueMs, workMs, totalMs },
          });
        }
      } else if (message.kind === 'event') {
        for (const listener of this.eventListeners) {
          listener(message.event, message.data);
        }
      }
    });
    this.worker.on('error', (error) => {
      // Worker 崩溃后不会再有响应，必须让所有等待者失败，避免 UI 永久挂起。
      this.rejectAll(error);
    });
    this.worker.on('exit', (code) => {
      if (this.disposed) {
        return;
      }
      // 非预期退出（包括 code 0）都要拒绝挂起请求，并通知宿主重启。
      this.rejectAll(new Error(`Index worker exited with code ${code}`));
      for (const listener of this.exitListeners) {
        listener(code);
      }
    });
  }

  /**
   * 发送请求；Promise 在收到同 id 响应时 resolve/reject。
   * Send a request; settles when a response with the same id arrives.
   *
   * @param method Worker 端注册的方法名 / Handler name registered in the worker.
   * @param params 可结构化克隆的参数 / Structured-cloneable parameters.
   * @returns Worker 返回的结果 / The handler result.
   * @throws 当 Worker 返回错误、崩溃或客户端已释放时 reject / On worker error or disposal.
   */
  async request<T>(method: string, params?: unknown): Promise<T> {
    return (await this.sendRequest<T>(method, params, false)).value;
  }

  /**
   * 发送请求并返回 Worker 侧排队/执行耗时。
   * Send a request and return queue/execution timing from the worker.
   *
   * 只有搜索、文本搜索这类需要诊断长尾的操作使用；普通请求仍走 `request()`。
   * Used by search operations that need latency diagnosis; normal calls use `request()`.
   *
   * @param method Worker 端注册的方法名 / Handler name registered in the worker.
   * @param params 可结构化克隆的参数 / Structured-cloneable parameters.
   * @returns 结果与耗时拆解 / Result and timing breakdown.
   * @throws 当 Worker 返回错误、崩溃或客户端已释放时 reject / On worker error or disposal.
   */
  requestTimed<T>(method: string, params?: unknown): Promise<RpcResult<T>> {
    return this.sendRequest<T>(method, params, true);
  }

  /** 发送请求并选择是否让 Worker 计时 / Send a request with optional worker timing. */
  private sendRequest<T>(
    method: string,
    params: unknown,
    timed: boolean,
  ): Promise<RpcResult<T>> {
    if (this.disposed) {
      return Promise.reject(new Error('Index worker is disposed'));
    }
    const id = this.nextId++;
    const sentAt = Date.now();
    return new Promise<RpcResult<T>>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        sentAt,
      });
      const message: RpcRequest = {
        kind: 'request',
        id,
        method,
        params,
        timed,
        sentAt,
      };
      this.worker.postMessage(message);
    });
  }

  /**
   * 订阅 Worker 事件。
   * Subscribe to worker events.
   *
   * @param listener 收到事件名与数据时调用 / Called with the event name and payload.
   * @returns 用于取消订阅的句柄 / Handle used to unsubscribe.
   */
  onEvent(listener: (event: string, data: unknown) => void): { dispose: () => void } {
    this.eventListeners.add(listener);
    return { dispose: () => this.eventListeners.delete(listener) };
  }

  /**
   * 订阅 Worker 退出事件。
   * Subscribe to unexpected worker exits.
   *
   * 主动 `dispose()` 不会触发；退出码包含 0，宿主应视作需要重建 Worker。
   * Intentional dispose does not fire; code 0 is included because the host
   * still needs to rebuild the worker.
   *
   * @param listener 收到退出码时调用 / Called with the exit code.
   * @returns 用于取消订阅的句柄 / Handle used to unsubscribe.
   */
  onExit(listener: (code: number) => void): { dispose: () => void } {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  /**
   * 终止 Worker。
   * Terminate the worker.
   *
   * 先标记 disposed，避免 terminate 触发的 exit 事件再次 reject 已清空的请求。
   * Marks disposed first so the exit event does not double-reject.
   */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.rejectAll(new Error('Index worker disposed'));
    this.exitListeners.clear();
    void this.worker.terminate();
  }

  /** 拒绝所有未完成请求 / Reject all pending requests. */
  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/** Worker 侧可注册的方法；返回值必须可结构化克隆 / Handlers whose results must be cloneable. */
export type RpcHandlers = Record<string, (params: unknown) => unknown | Promise<unknown>>;

/** Worker 侧 RPC 服务句柄 / Worker-side RPC server handle. */
export interface WorkerRpcServer {
  emit(event: string, data?: unknown): void;
  dispose(): void;
}

/**
 * 在 Worker 内启动 RPC 分发。
 * Start request dispatch inside the worker.
 *
 * 每个请求放到独立的 async IIFE 中执行，而不是在监听器里 await：
 * EventEmitter 不会等待 async 监听器，阻塞等待也无法阻止后续消息到达，
 * 显式 IIFE 至少能让异常被逐个捕获并转成响应。
 * Each request runs in its own async IIFE so failures become responses.
 *
 * @param handlers 方法名到处理函数的映射 / Map of method names to handlers.
 * @returns 可发送事件与释放监听的句柄 / Handle for emitting events and detaching.
 * @throws 当不在 worker 线程中调用时抛出 / If not called inside a worker thread.
 */
export function serveWorkerRpc(handlers: RpcHandlers): WorkerRpcServer {
  const port = parentPort;
  if (!port) {
    throw new Error('serveWorkerRpc must run inside a worker thread');
  }

  const listener = (message: WorkerMessage): void => {
    if (message.kind !== 'request') {
      return;
    }
    void (async () => {
      const receivedAt = Date.now();
      try {
        const handler = handlers[message.method];
        if (!handler) {
          throw new Error(`Unknown worker method: ${message.method}`);
        }
        const result = await handler(message.params);
        const response: RpcResponse = { kind: 'response', id: message.id, result };
        if (message.timed) {
          response.timing = {
            queueMs: Math.max(0, receivedAt - Number(message.sentAt ?? receivedAt)),
            workMs: Math.max(0, Date.now() - receivedAt),
          };
        }
        port.postMessage(response);
      } catch (error) {
        const response: RpcResponse = {
          kind: 'response',
          id: message.id,
          error: {
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          },
        };
        if (message.timed) {
          response.timing = {
            queueMs: Math.max(0, receivedAt - Number(message.sentAt ?? receivedAt)),
            workMs: Math.max(0, Date.now() - receivedAt),
          };
        }
        port.postMessage(response);
      }
    })();
  };

  port.on('message', listener);

  return {
    emit(event: string, data?: unknown): void {
      const message: RpcEvent = { kind: 'event', event, data };
      port.postMessage(message);
    },
    dispose(): void {
      port.off('message', listener);
    },
  };
}

/**
 * @file 解析 Worker 数量测试：默认值、CPU/内存夹紧。
 * Parse worker count tests for defaults and resource clamping.
 *
 * 职责 / Responsibilities:
 * - 验证默认 1、非法值回退、超限值被 CPU/内存上限压回。
 *
 * 边界 / Boundaries:
 * - 不启动 Worker；只验证纯函数。
 */

import { describe, expect, it } from 'vitest';
import { resolveParseWorkersThread } from '../src/core/parsePool';

describe('resolveParseWorkersThread', () => {
  it('defaults to one for zero/invalid values', () => {
    expect(resolveParseWorkersThread(0).count).toBe(1);
    expect(resolveParseWorkersThread(-1).count).toBe(1);
    expect(resolveParseWorkersThread(Number.NaN).count).toBe(1);
  });

  it('keeps a configured value within the machine limits', () => {
    const resolved = resolveParseWorkersThread(1);
    expect(resolved.count).toBe(1);
    expect(resolved.configured).toBe(1);
  });

  it('clamps oversized values to half of CPU and memory', () => {
    const resolved = resolveParseWorkersThread(999);
    expect(resolved.count).toBeGreaterThanOrEqual(1);
    expect(resolved.count).toBeLessThanOrEqual(resolved.cpuHalf);
    expect(resolved.count).toBeLessThanOrEqual(resolved.memoryHalf);
    expect(resolved.count).toBeLessThanOrEqual(999);
  });
});

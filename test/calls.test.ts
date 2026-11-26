/**
 * @file 调用层级测试：覆盖入边调用点、调用者范围与出边被调用名。
 * Call-hierarchy tests covering incoming sites, caller ranges, and outgoing callees.
 *
 * 职责 / Responsibilities:
 * - 用真实 grammar WASM 验证调用点采集与范围过滤。
 *
 * 边界 / Boundaries:
 * - 不访问数据库；被调用者解析由索引器测试覆盖。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CppParser } from '../src/core/parser';
import { collectIncomingCallSites, collectOutgoingCallSites } from '../src/core/calls';
import { createWasmDir } from './helpers';

let wasmDir: string;
let parser: CppParser;

const SOURCE = `static int target(int value) { return value; }
static int helper(void) { return 1; }

int first(int x)
{
	target(1);
	return target(x) + helper();
}

int second(void)
{
	return target(2);
}

static int outside = target(3);

int member(struct ops *ops, int x)
{
	return ops->run(x);
}
`;

beforeAll(async () => {
  wasmDir = await createWasmDir();
  parser = await CppParser.create({
    runtimeWasm: path.join(wasmDir, 'web-tree-sitter.wasm'),
    grammarWasm: path.join(wasmDir, 'tree-sitter-cpp.wasm'),
  });
});

afterAll(async () => {
  parser.dispose();
  await fs.rm(wasmDir, { recursive: true, force: true });
});

describe('collectIncomingCallSites', () => {
  it('groups calls by the enclosing function', () => {
    const tree = parser.parse(SOURCE);
    try {
      const sites = collectIncomingCallSites(tree, 'target');
      const callers = new Map(sites.map((site) => [site.caller.name, site.call]));
      expect([...callers.keys()].sort()).toEqual(['first', 'second']);
      // 文件级初始化里的调用没有调用者，不计入。
      expect(sites.every((site) => site.caller.name !== '')).toBe(true);
    } finally {
      tree.delete();
    }
  });

  it('reports the caller function and name token ranges', () => {
    const tree = parser.parse(SOURCE);
    try {
      const sites = collectIncomingCallSites(tree, 'target');
      const first = sites.find((site) => site.caller.name === 'first');
      expect(first?.caller.range.line).toBe(3);
      expect(first?.caller.range.endLine).toBe(7);
      expect(first?.caller.selection.character).toBe(4);
      expect(first?.call.character).toBeGreaterThan(0);
    } finally {
      tree.delete();
    }
  });
});

describe('collectOutgoingCallSites', () => {
  it('collects calls inside a function range only', () => {
    const tree = parser.parse(SOURCE);
    try {
      const sites = collectOutgoingCallSites(tree, { startLine: 3, endLine: 7 });
      expect(sites.map((site) => site.name)).toEqual(['target', 'target', 'helper']);
    } finally {
      tree.delete();
    }
  });

  it('takes the method name from member calls', () => {
    const tree = parser.parse(SOURCE);
    try {
      const sites = collectOutgoingCallSites(tree, { startLine: 16, endLine: 19 });
      expect(sites.map((site) => site.name)).toEqual(['run']);
    } finally {
      tree.delete();
    }
  });
});

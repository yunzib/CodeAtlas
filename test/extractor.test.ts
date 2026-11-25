/**
 * @file 提取器测试：覆盖声明、作用域、条件分支、Modules 与错误容忍。
 * Extractor tests covering declarations, scopes, conditional branches, modules, and error tolerance.
 *
 * 职责 / Responsibilities:
 * - 用真实 grammar WASM 解析夹具，验证符号名、种类、角色与标记。
 *
 * 边界 / Boundaries:
 * - 不访问数据库，不启动扩展宿主。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractSymbols } from '../src/core/extractor';
import type { ExtractionResult } from '../src/core/extractor';
import { CppParser } from '../src/core/parser';
import { createWasmDir, projectRoot } from './helpers';

let wasmDir: string;
let parser: CppParser;

beforeAll(async () => {
  wasmDir = await createWasmDir();
  parser = await CppParser.create({
    runtimeWasm: path.join(wasmDir, 'web-tree-sitter.wasm'),
    grammarWasm: path.join(wasmDir, 'tree-sitter-cpp.wasm'),
  });
});

afterAll(() => {
  parser.dispose();
});

/** 解析一个夹具并释放语法树 / Parse one fixture and release the tree. */
async function extractFixture(name: string, defines: string[] = []): Promise<ExtractionResult> {
  const source = await fs.readFile(path.join(projectRoot, 'test', 'fixtures', name), 'utf8');
  const tree = parser.parse(source);
  try {
    return extractSymbols(tree, `file:///fixtures/${name}`, defines);
  } finally {
    tree.delete();
  }
}

describe('extractSymbols', () => {
  it('extracts structs, fields, methods, enums, aliases, macros, and functions', async () => {
    const result = await extractFixture('sample.hpp');
    const names = result.symbols.map((symbol) => symbol.qualifiedName);

    expect(names).toContain('kernel::task_struct');
    expect(names).toContain('kernel::task_struct::pid');
    expect(names).toContain('kernel::task_struct::run');
    expect(names).toContain('kernel::task_struct::count');
    expect(names).toContain('kernel::task_state');
    expect(names).toContain('kernel::task_state::running');
    expect(names).toContain('kernel::task_state::sleeping');
    expect(names).toContain('kernel::task_ptr');
    expect(names).toContain('container_of');
    expect(names).toContain('kernel::schedule');

    expect(result.symbols.find((symbol) => symbol.name === 'task_struct')?.kind).toBe('struct');
    expect(result.symbols.find((symbol) => symbol.qualifiedName === 'kernel::task_struct::pid')?.kind).toBe('field');
    expect(result.symbols.find((symbol) => symbol.qualifiedName === 'kernel::task_struct::run')?.kind).toBe('method');
    expect(result.symbols.find((symbol) => symbol.name === 'task_ptr')?.kind).toBe('type_alias');
    expect(result.symbols.find((symbol) => symbol.name === 'container_of')?.kind).toBe('macro');
    expect(result.symbols.find((symbol) => symbol.name === 'schedule')?.role).toBe('declaration');
  });

  it('keeps every conditional branch with a condition marker for ranking', async () => {
    const result = await extractFixture('sample.hpp');
    const smp = result.symbols.find((symbol) => symbol.name === 'smp_call');
    const up = result.symbols.find((symbol) => symbol.name === 'up_call');

    expect(smp?.conditional).toBe(true);
    expect(smp?.conditionalExpr).toContain('CONFIG_SMP');
    expect(up?.conditional).toBe(true);
    expect(result.symbols.find((symbol) => symbol.name === 'task_struct')?.conditional).toBe(false);
  });

  it('distinguishes multi-declarators and function pointers from functions', async () => {
    const result = await extractFixture('sample.hpp');

    expect(result.symbols.find((symbol) => symbol.name === 'first_value')?.kind).toBe('variable');
    expect(result.symbols.find((symbol) => symbol.name === 'second_value')?.kind).toBe('variable');
    expect(result.symbols.find((symbol) => symbol.name === 'callback')?.kind).toBe('variable');
    expect(result.symbols.find((symbol) => symbol.name === 'callback')?.role).toBe('declaration');
    expect(result.symbols.find((symbol) => symbol.name === 'ext_value')?.role).toBe('declaration');
  });

  it('recovers the class scope of out-of-class definitions', async () => {
    const result = await extractFixture('qualified.cpp');
    const definition = result.symbols.find(
      (symbol) => symbol.qualifiedName === 'outer::Widget::draw' && symbol.role === 'definition',
    );
    const declaration = result.symbols.find(
      (symbol) => symbol.qualifiedName === 'outer::Widget::draw' && symbol.role === 'declaration',
    );

    expect(definition).toBeDefined();
    expect(declaration).toBeDefined();
    expect(definition?.scope).toBe('outer::Widget');
  });

  it('marks forward declarations as declarations', async () => {
    const result = await extractFixture('forward.hpp');
    for (const name of ['ForwardClass', 'ForwardStruct', 'ForwardEnum']) {
      const symbol = result.symbols.find((candidate) => candidate.name === name);
      expect(symbol?.role).toBe('declaration');
    }
  });

  it('uses L1 defines only to score conditional branches', async () => {
    const withoutDefines = await extractFixture('sample.hpp');
    const withDefines = await extractFixture('sample.hpp', ['CONFIG_SMP']);

    expect(withoutDefines.symbols.find((symbol) => symbol.name === 'smp_call')?.conditionScore).toBe(0);
    expect(withDefines.symbols.find((symbol) => symbol.name === 'smp_call')?.conditionScore).toBeGreaterThan(0);
    // 条件标记仍然存在，defines 不会把它变成“活跃分支”。
    expect(withDefines.symbols.find((symbol) => symbol.name === 'smp_call')?.conditional).toBe(true);
  });

  it('does not treat include guards as conditional branches', async () => {
    const result = await extractFixture('guarded.hpp');

    expect(result.symbols.find((symbol) => symbol.name === 'guarded_type')?.conditional).toBe(false);
    expect(result.symbols.find((symbol) => symbol.name === 'guarded_function')?.conditional).toBe(false);
    expect(result.symbols.some((symbol) => symbol.name === 'GUARDED_SAMPLE_H')).toBe(false);
  });

  it('records the module name, imports, and export flag', async () => {
    const result = await extractFixture('module.cppm');

    expect(result.moduleName).toBe('demo.core');
    expect(result.imports).toContain('<string>');
    expect(result.symbols.find((symbol) => symbol.name === 'Widget')?.isExport).toBe(true);
    expect(result.symbols.find((symbol) => symbol.name === 'compute')?.isExport).toBe(true);
  });

  it('parses contracts without failing and marks broken files', async () => {
    const contracts = await extractFixture('contracts.cpp');
    expect(contracts.symbols.some((symbol) => symbol.name === 'checked')).toBe(true);

    const broken = await extractFixture('broken.cpp');
    expect(broken.parseErrors).toBe(1);
  });
});

/**
 * @file 语法分析测试：覆盖诊断、折叠、语义标记与缓存。
 * Syntax analysis tests covering diagnostics, folding, semantic tokens, and caching.
 *
 * 职责 / Responsibilities:
 * - 用真实 grammar WASM 验证单文档语法快照。
 *
 * 边界 / Boundaries:
 * - 不依赖 vscode；只测试与编辑器解耦的纯数据。
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DIALECT_PRESETS } from '../src/core/dialect/presets';
import { compileMaskLookup } from '../src/core/dialect/mask';
import { CppParser } from '../src/core/parser';
import { SyntaxService } from '../src/core/syntax';
import type { SyntaxSnapshot } from '../src/core/syntax';
import { createWasmDir, projectRoot } from './helpers';

let wasmDir: string;
let syntax: SyntaxService;
const uri = 'file:///syntax.cpp';

const SOURCE = `// top comment
struct Task {
  int pid;
  void run(int state);
};

void schedule(Task *task) {
  if (task) {
    task->run(1);
  }
}

#define LIMIT 42
`;

beforeAll(async () => {
  wasmDir = await createWasmDir();
  const parser = await CppParser.create({
    runtimeWasm: path.join(wasmDir, 'web-tree-sitter.wasm'),
    grammarWasm: path.join(wasmDir, 'tree-sitter-cpp.wasm'),
  });
  syntax = new SyntaxService(parser);
});

afterAll(async () => {
  syntax.dispose();
  const { promises: fs } = await import('node:fs');
  await fs.rm(wasmDir, { recursive: true, force: true });
});

/** 找到指定文本对应的标记 / Find the token covering the given text. */
function tokenFor(snapshot: SyntaxSnapshot, line: number, text: string): string | undefined {
  return snapshot.tokens.find(
    (token) =>
      token.line === line &&
      token.length === text.length &&
      token.character >= 0,
  )?.tokenType;
}

describe('SyntaxService', () => {
  it('produces no diagnostics for valid source', () => {
    const snapshot = syntax.analyze(uri, SOURCE, 1);
    expect(snapshot.diagnostics).toEqual([]);
  });

  it('collects call sites with scopes and top-level arguments', () => {
    const calls = syntax.analyze(
      'file:///calls.cpp',
      [
        'namespace ns { void target(int a, const char *b); }',
        'void caller() {',
        '  ns::target(1, f(2));',
        '  target(3, /* note */ 4);',
        '}',
      ].join('\n'),
      1,
    ).calls;

    const targets = calls.filter((call) => call.name === 'target');
    expect(targets).toHaveLength(2);
    expect(targets[0]?.scope).toBe('ns');
    expect(targets[0]?.arguments).toHaveLength(2);
    // 嵌套调用独立采集，外层实参范围包含内层调用。
    expect(calls.some((call) => call.name === 'f')).toBe(true);
    // 注释参数不计数。
    expect(targets[1]?.arguments).toHaveLength(2);
  });

  it('reports syntax errors for broken source', () => {
    const snapshot = syntax.analyze('file:///broken.cpp', 'struct Broken { int value;', 1);
    expect(snapshot.diagnostics.length).toBeGreaterThan(0);
    expect(snapshot.diagnostics[0]?.message.length).toBeGreaterThan(0);
  });

  it('folds structs, functions, and nested blocks', () => {
    const snapshot = syntax.analyze(uri, SOURCE, 1);
    const starts = snapshot.folds.map((fold) => fold.startLine);

    expect(starts).toContain(1); // struct Task
    expect(starts).toContain(6); // schedule body
    expect(starts.some((line) => line >= 7 && line <= 8)).toBe(true); // if block
    expect(snapshot.folds.every((fold) => fold.endLine > fold.startLine)).toBe(true);
    expect(snapshot.folds[0]?.startLine).toBe(1);

    const commented = syntax.analyze('file:///comment.cpp', '/* line one\nline two */\nint value;\n', 1);
    expect(commented.folds[0]?.kind).toBe('comment');
  });

  it('classifies comments, types, functions, fields, keywords, and numbers', () => {
    const snapshot = syntax.analyze(uri, SOURCE, 1);
    const tokens = snapshot.tokens;

    expect(tokenFor(snapshot, 0, '// top comment')).toBe('comment');
    expect(tokens.some((token) => token.tokenType === 'struct')).toBe(true);
    expect(tokens.some((token) => token.tokenType === 'function')).toBe(true);
    expect(tokens.some((token) => token.tokenType === 'method')).toBe(true);
    expect(tokens.some((token) => token.tokenType === 'property')).toBe(true);
    expect(tokens.some((token) => token.tokenType === 'keyword')).toBe(true);
    expect(tokens.some((token) => token.tokenType === 'number')).toBe(true);
    expect(tokens.some((token) => token.tokenType === 'macro')).toBe(true);
  });

  it('returns sorted, non-overlapping tokens', () => {
    const snapshot = syntax.analyze(uri, SOURCE, 1);
    let lastLine = -1;
    let lastEnd = -1;
    for (const token of snapshot.tokens) {
      expect(token.length).toBeGreaterThan(0);
      if (token.line === lastLine) {
        expect(token.character).toBeGreaterThanOrEqual(lastEnd);
      } else {
        expect(token.line).toBeGreaterThan(lastLine);
      }
      lastLine = token.line;
      lastEnd = token.character + token.length;
    }
  });

  it('exposes C++20/26 module and contract features for hover', () => {
    const source = `export module demo.core;
import foo;
int checked(int value) pre(value > 0) post(result: result > 0);
constexpr auto reflected = ^^int;
constexpr auto spliced = [:reflected:];
template <typename T> concept C = requires(T t) { t.foo(); };
`;
    const snapshot = syntax.analyze('file:///cxx26.cpp', source, 1);
    const titles = snapshot.features.map((feature) => feature.title);

    expect(titles).toContain('C++20 module');
    expect(titles).toContain('C++20 import');
    expect(titles).toContain('C++26 contract');
    expect(titles).toContain('C++26 reflection');
    expect(titles).toContain('C++26 splice');
    expect(titles).toContain('C++20 concept');
    expect(snapshot.tokens.filter((token) => token.tokenType === 'operator').length).toBeGreaterThan(0);
    expect(snapshot.tokens.some((token) => token.tokenType === 'namespace')).toBe(true);

    const folded = syntax.analyze(
      'file:///concept.cpp',
      'template <typename T> concept C = requires(T t) {\n  t.foo();\n};\n',
      1,
    );
    expect(folded.folds.some((range) => range.startLine === 0 && range.endLine >= 1)).toBe(true);

    const inheritance = syntax.analyze(
      'file:///inherit.cpp',
      'struct Base {};\nstruct Derived : public Base {};\n',
      1,
    );
    const baseToken = inheritance.tokens.find(
      (token) => token.line === 1 && token.tokenType === 'type' && token.length === 4,
    );
    expect(baseToken).toBeDefined();

    const call = syntax.analyze(
      'file:///call.cpp',
      'int add(int a, int b) { return a + b; }\nint main() { return add(1, 2); }\n',
      1,
    );
    expect(call.tokens.some((token) => token.line === 1 && token.tokenType === 'function')).toBe(true);

    const methodDefinition = syntax.analyze(
      'file:///method.cpp',
      'struct Button { Rect effectBounds() const; };\nRect Button::effectBounds() const { return {}; }\n',
      1,
    );
    const nameToken = methodDefinition.tokens.find(
      (token) => token.line === 1 && token.tokenType === 'function' && token.length === 'effectBounds'.length,
    );
    expect(nameToken).toBeDefined();
  });

  it('returns directives from the same analysis as the snapshot', () => {
    const moduleUri = 'file:///directives.cppm';
    const moduleSource = 'export module demo.core;\nimport helper;\n';
    const first = syntax.analyzeDocument(moduleUri, moduleSource, 1);
    expect(first.snapshot.diagnostics).toEqual([]);
    expect(first.directives.moduleName).toBe('demo.core');
    expect(first.directives.imports.map((item) => item.name)).toContain('helper');
    expect(syntax.analyzeDocument(moduleUri, moduleSource, 1)).toBe(first);

    const includeAnalysis = syntax.analyzeDocument(
      'file:///directives.cpp',
      '#include "x.h"\n#include <vector>\nint value;\n',
      1,
    );
    expect(includeAnalysis.directives.includes.map((item) => item.name)).toEqual([
      'x.h',
      'vector',
    ]);
    expect(includeAnalysis.directives.includes[0]?.quoted).toBe(true);
    expect(includeAnalysis.directives.includes[1]?.quoted).toBe(false);
  });

  it('reuses the cached snapshot for the same URI and version', () => {
    const first = syntax.analyze(uri, SOURCE, 1);
    const second = syntax.analyze(uri, SOURCE, 1);
    expect(second).toBe(first);
  });

  it('analyzes device tree files without the C++ parser', () => {
    const dtsUri = 'file:///board.dts';
    const source =
      '#include "soc.dtsi"\nuart0: serial@1000 {\n\tstatus = "okay";\n};\nserial0 = &uart0;\n';
    const analysis = syntax.analyzeDocument(dtsUri, source, 1);
    expect(analysis.directives.includes.map((item) => item.name)).toEqual(['soc.dtsi']);
    expect(analysis.snapshot.diagnostics).toEqual([]);
    expect(analysis.snapshot.folds.length).toBeGreaterThan(0);
    expect(analysis.snapshot.tokens.some((token) => token.tokenType === 'namespace')).toBe(true);
    expect(analysis.snapshot.tokens.some((token) => token.tokenType === 'function')).toBe(true);
    expect(analysis.snapshot.locals).toEqual([]);
  });

  it('exposes parameters and locals from the same parse', () => {
    const analysis = syntax.analyzeDocument(uri, SOURCE, 1);
    const task = analysis.snapshot.locals.find((local) => local.name === 'task');
    expect(task?.kind).toBe('parameter');
    expect(task?.typeName).toBe('Task');
    expect(analysis.snapshot.locals.map((local) => local.name)).not.toContain('pid');
  });

  it('drops false syntax errors from kernel attribute macros when a mask lookup is given', async () => {
    const kernelUri = 'file:///kernel/kernel_driver.c';
    const source = await fsp.readFile(
      path.join(projectRoot, 'test', 'fixtures', 'kernel_driver.c'),
      'utf8',
    );
    // 参数里的 `__iomem` 与名字后的属性宏会留下 ERROR 节点，未遮罩时被报成语法错误；
    // 缺失的 `::` 是匿名节点，本来就不会被 collectDiagnostics 报出。
    expect(syntax.analyze(kernelUri, source, 1).diagnostics).toHaveLength(2);
    const masked = syntax.analyze(kernelUri, source, 2, compileMaskLookup(DIALECT_PRESETS.kernel));
    expect(masked.diagnostics).toEqual([]);
  });
});

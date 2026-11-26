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
import { extractDirectives, extractSymbols } from '../src/core/extractor';
import type { ExtractionResult } from '../src/core/extractor';
import { DIALECT_PRESETS } from '../src/core/dialect/presets';
import { compileMaskLookup, maskTransparentMarkers } from '../src/core/dialect/mask';
import type { MaskLookup } from '../src/core/dialect/mask';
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

  it('emits every component of a nested namespace and namespace aliases', async () => {
    const result = await extractFixture('nested_namespace.cppm');
    const namespaces = result.symbols.filter((symbol) => symbol.kind === 'namespace');

    const kwik = namespaces.find((symbol) => symbol.name === 'kwik');
    const view = namespaces.find((symbol) => symbol.name === 'view' && symbol.scope === 'kwik');
    const alias = namespaces.find((symbol) => symbol.name === 'view' && symbol.scope === '');

    expect(kwik?.qualifiedName).toBe('kwik');
    expect(view?.qualifiedName).toBe('kwik::view');
    // `namespace view = kwik::view;` 是可点击的真实定义位置，必须进入索引。
    expect(alias).toBeDefined();
  });

  it('treats qualified out-of-class functions as methods and records their full range', async () => {
    const result = await extractFixture('nested_namespace.cppm');
    const declaration = result.symbols.find(
      (symbol) => symbol.qualifiedName === 'kwik::view::LazyListRow::onMeasure' && symbol.role === 'declaration',
    );
    const definition = result.symbols.find(
      (symbol) => symbol.qualifiedName === 'kwik::view::LazyListRow::onMeasure' && symbol.role === 'definition',
    );
    const classSymbol = result.symbols.find((symbol) => symbol.name === 'LazyListRow');

    expect(declaration?.kind).toBe('method');
    expect(definition?.kind).toBe('method');
    expect(definition?.scope).toBe('kwik::view::LazyListRow');
    // 类/函数的整体范围必须覆盖到闭合括号，供光标容器判断使用。
    expect(classSymbol?.rangeEndLine).toBeGreaterThan(classSymbol?.line ?? 0);
    expect(definition?.rangeEndLine).toBeGreaterThan(definition?.line ?? 0);
  });

  it('prefixes enclosing namespaces for out-of-class definitions', async () => {
    const result = await extractFixture('namespace_definition.cpp');
    const definition = result.symbols.find(
      (symbol) => symbol.qualifiedName === 'ui::Button::effectBounds' && symbol.role === 'definition',
    );
    const declaration = result.symbols.find(
      (symbol) => symbol.qualifiedName === 'ui::Button::effectBounds' && symbol.role === 'declaration',
    );

    expect(definition?.scope).toBe('ui::Button');
    expect(declaration?.scope).toBe('ui::Button');
  });

  it('distinguishes pointer-return functions from function pointers', async () => {
    const result = await extractFixture('pointer_function.hpp');
    const functionSymbol = result.symbols.find(
      (symbol) => symbol.name === 'findById' && symbol.scope === '',
    );
    const memberSymbol = result.symbols.find(
      (symbol) => symbol.name === 'findById' && symbol.scope === 'Holder',
    );
    const callback = result.symbols.find((symbol) => symbol.name === 'callback');

    expect(functionSymbol?.kind).toBe('function');
    expect(functionSymbol?.role).toBe('declaration');
    expect(memberSymbol?.kind).toBe('method');
    expect(memberSymbol?.role).toBe('declaration');
    expect(callback?.kind).toBe('variable');
  });

  it('marks static and anonymous-namespace symbols as file-local', async () => {
    const result = await extractFixture('static_linkage.cpp');

    expect(result.symbols.find((symbol) => symbol.name === 'file_only')?.fileLocal).toBe(true);
    expect(result.symbols.find((symbol) => symbol.name === 'file_only_var')?.fileLocal).toBe(true);
    expect(result.symbols.find((symbol) => symbol.name === 'anon_only')?.fileLocal).toBe(true);
    expect(result.symbols.find((symbol) => symbol.name === 'HiddenInAnon')?.fileLocal).toBe(true);
    expect(result.symbols.find((symbol) => symbol.name === 'member')?.fileLocal).toBe(true);
    expect(result.symbols.find((symbol) => symbol.name === 'visible')?.fileLocal).toBe(false);
  });

  it('keeps static symbols in headers externally reachable', async () => {
    const result = await extractFixture('static_linkage.hpp');

    // 头文件会被每个包含者各自实例化；从包含者跳到头文件是合法路径。
    expect(result.symbols.find((symbol) => symbol.name === 'header_static')?.fileLocal).toBe(false);
    expect(result.symbols.find((symbol) => symbol.name === 'header_anon')?.fileLocal).toBe(false);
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

  it('records include targets and positions for ranking', async () => {
    const result = await extractFixture('includes.cpp');

    expect(result.includes.map((include) => include.name)).toEqual([
      'quickjs.h',
      'linux/sched.h',
    ]);
    expect(result.includes[0]?.quoted).toBe(true);
    expect(result.includes[1]?.quoted).toBe(false);
    expect(result.includes[0]?.line).toBe(0);
    expect(result.includes[1]?.line).toBe(1);
  });

  it('records the module name, imports, and export flag', async () => {
    const result = await extractFixture('module.cppm');

    expect(result.moduleName).toBe('demo.core');
    expect(result.imports).toContain('<string>');
    expect(result.symbols.find((symbol) => symbol.name === 'Widget')?.isExport).toBe(true);
    expect(result.symbols.find((symbol) => symbol.name === 'compute')?.isExport).toBe(true);
  });

  it('extracts directives and positions without building symbols', async () => {
    const source = await fs.readFile(
      path.join(projectRoot, 'test', 'fixtures', 'module.cppm'),
      'utf8',
    );
    const tree = parser.parse(source);
    try {
      const directives = extractDirectives(tree);
      expect(directives.moduleName).toBe('demo.core');
      expect(directives.imports.map((item) => item.name)).toContain('<string>');
      const headerUnit = directives.imports.find((item) => item.name === '<string>');
      expect(headerUnit?.line).toBeGreaterThanOrEqual(0);
      expect(headerUnit?.endCharacter).toBeGreaterThan(0);
      expect(directives.includes).toEqual([]);
    } finally {
      tree.delete();
    }
  });

  it('extracts include positions through extractDirectives', async () => {
    const source = await fs.readFile(
      path.join(projectRoot, 'test', 'fixtures', 'includes.cpp'),
      'utf8',
    );
    const tree = parser.parse(source);
    try {
      const directives = extractDirectives(tree);
      expect(directives.includes.map((item) => item.name)).toEqual([
        'quickjs.h',
        'linux/sched.h',
      ]);
      expect(directives.includes[0]?.line).toBe(0);
      expect(directives.includes[0]?.character).toBeGreaterThan(0);
      expect(directives.includes[1]?.quoted).toBe(false);
    } finally {
      tree.delete();
    }
  });

  it('parses contracts without failing and marks broken files', async () => {
    const contracts = await extractFixture('contracts.cpp');
    expect(contracts.symbols.some((symbol) => symbol.name === 'checked')).toBe(true);

    const broken = await extractFixture('broken.cpp');
    expect(broken.parseErrors).toBe(1);
  });
});

/**
 * 读取夹具、按查找表遮罩后解析提取。
 * Read a fixture, mask it with a lookup, then parse and extract.
 *
 * @param name 夹具文件名 / Fixture file name.
 * @param lookup 透明宏查找表；省略时按原文解析 / Transparent-macro lookup, optional.
 * @returns 提取结果与原文 / Extraction result plus the original text.
 */
async function extractWithMask(name: string, lookup?: MaskLookup): Promise<{
  result: ExtractionResult;
  source: string;
  treeHasError: boolean;
}> {
  const source = await fs.readFile(path.join(projectRoot, 'test', 'fixtures', name), 'utf8');
  const tree = parser.parse(lookup ? maskTransparentMarkers(source, lookup) : source);
  try {
    return {
      result: extractSymbols(tree, `file:///fixtures/${name}`),
      source,
      treeHasError: tree.rootNode.hasError,
    };
  } finally {
    tree.delete();
  }
}

describe('extractSymbols with kernel idioms', () => {
  it('keeps the function name when the tree guesses a MISSING "::" qualifier', async () => {
    // 未遮罩时 `__init foo_init` 被猜成 `__init :: foo_init`；兜底只丢弃假作用域。
    const { result } = await extractWithMask('kernel_driver.c');
    const init = result.symbols.find((symbol) => symbol.name === 'foo_init');
    expect(init?.kind).toBe('function');
    expect(init?.scope).toBe('');
    expect(init?.fileLocal).toBe(true);
  });

  it('skips macro invocations, compound literals and typeless macro definitions', async () => {
    const { result } = await extractWithMask('kernel_driver.c');
    const names = result.symbols.map((symbol) => symbol.name);
    // `static DEVICE_ATTR_RW(foo_rw);` 不是变量声明。
    expect(names).not.toContain('foo_rw');
    // `(struct clk_init_data){ … }` 只是类型引用，不是 struct 定义。
    expect(result.symbols.filter((symbol) => symbol.name === 'clk_init_data')).toHaveLength(0);
    // `SYSCALL_DEFINE0(foo_sys) { … }` 没有返回类型，是宏生成的函数定义。
    expect(names).not.toContain('foo_sys');
    expect(names).not.toContain('SYSCALL_DEFINE0');
  });

  it('extracts annotated functions and variables once transparent macros are masked', async () => {
    const { result, source, treeHasError } = await extractWithMask(
      'kernel_driver.c',
      compileMaskLookup(DIALECT_PRESETS.kernel),
    );
    const byName = (name: string) => result.symbols.find((symbol) => symbol.name === name);
    const names = result.symbols.map((symbol) => symbol.name);

    expect(treeHasError).toBe(false);
    for (const name of ['foo_init', 'foo_exit', 'foo_map', 'foo_ioctl']) {
      expect(byName(name)?.kind).toBe('function');
      expect(byName(name)?.scope).toBe('');
    }
    expect(byName('foo_default')?.kind).toBe('variable');
    expect(byName('foo_debug')?.kind).toBe('variable');
    expect(byName('foo_bank')?.kind).toBe('variable');
    expect(byName('foo_data')?.kind).toBe('variable');
    expect(byName('foo_desc')?.kind).toBe('struct');
    expect(byName('foo_descs')?.kind).toBe('variable');
    expect(byName('regs')?.kind).toBe('field');
    expect(byName('pr_fmt')?.kind).toBe('macro');

    for (const name of [
      '__init',
      '__exit',
      '__iomem',
      '__initdata',
      '__initconst',
      '__free',
      'CPU_METHOD_OF_DECLARE',
      'SYSCALL_DEFINE0',
      'foo_rw',
    ]) {
      expect(names).not.toContain(name);
    }

    // 遮罩是等长替换：符号行列与原文完全一致。
    const expectedLine = source.slice(0, source.indexOf('foo_init(void)')).split('\n').length - 1;
    expect(byName('foo_init')?.line).toBe(expectedLine);
  });

  it('indexes struct bodies declared together with a variable', async () => {
    const tree = parser.parse('static struct desc { unsigned int nr; } descs;\n');
    try {
      const result = extractSymbols(tree, 'file:///fixtures/inline.c');
      // 声明符先于类型位置的结构体写入；读取时按行号排序。
      expect(result.symbols.map((symbol) => `${symbol.kind}:${symbol.qualifiedName}`)).toEqual([
        'variable:descs',
        'struct:desc',
        'field:desc::nr',
      ]);
    } finally {
      tree.delete();
    }
  });
});

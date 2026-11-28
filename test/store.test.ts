/**
 * @file 存储层测试：覆盖 FTS5 搜索、排序、删除与持久化。
 * Store tests covering FTS5 search, ranking, deletion, and persistence.
 *
 * 职责 / Responsibilities:
 * - 用内存库验证 FTS5 schema、前缀查询、候选排序与版本重建。
 * - 用临时文件验证保存/重开后索引仍然可用。
 *
 * 边界 / Boundaries:
 * - 不解析源码；符号由测试直接构造。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/core/store';
import type { ExtractedSymbol, FileMeta } from '../src/core/types';
import { createTempDir, createWasmDir } from './helpers';

let wasmDir: string;
let sqliteWasm: string;
let store: SqliteStore;

beforeAll(async () => {
  wasmDir = await createWasmDir();
  sqliteWasm = path.join(wasmDir, 'sql-wasm.wasm');
});

afterAll(async () => {
  await fs.rm(wasmDir, { recursive: true, force: true });
});

beforeEach(async () => {
  store = await SqliteStore.open({
    wasmPath: sqliteWasm,
    schemaVersion: 1,
    grammarVersion: 'test-grammar',
  });
});

afterEach(() => {
  store.close();
});

/** 构造一个带默认值的符号 / Build a symbol with defaults. */
function makeSymbol(
  overrides: Partial<ExtractedSymbol> & Pick<ExtractedSymbol, 'name' | 'qualifiedName'>,
): ExtractedSymbol {
  return {
    uri: 'file:///a.cpp',
    kind: 'function',
    role: 'definition',
    line: 0,
    character: 0,
    endLine: 0,
    endCharacter: 1,
    rangeEndLine: 0,
    rangeEndCharacter: 1,
    scope: '',
    fileLocal: false,
    moduleName: '',
    conditional: false,
    conditionalExpr: '',
    conditionScore: 0,
    isExport: false,
    signature: '',
    ...overrides,
  };
}

/** 构造文件元数据 / Build file metadata. */
function makeMeta(uri: string, symbols: ExtractedSymbol[], overrides: Partial<FileMeta> = {}): FileMeta {
  return {
    uri,
    path: uri.replace('file:///', ''),
    mtimeMs: 1,
    size: 1,
    moduleName: '',
    imports: [],
    includes: [],
    symbolCount: symbols.length,
    parseErrors: 0,
    ...overrides,
  };
}

describe('SqliteStore search', () => {
  it('matches prefixes and split identifier parts', () => {
    const uri = 'file:///kernel.cpp';
    const symbols = [
      makeSymbol({ uri, name: 'task_struct', qualifiedName: 'kernel::task_struct', kind: 'struct' }),
      makeSymbol({ uri, name: 'task_state', qualifiedName: 'kernel::task_state', kind: 'enum' }),
      makeSymbol({ uri, name: 'schedule', qualifiedName: 'kernel::schedule' }),
    ];
    store.upsertFile(makeMeta(uri, symbols), symbols);

    const prefix = store.search({ query: 'task', limit: 10 }).map((record) => record.name);
    expect(prefix).toEqual(expect.arrayContaining(['task_struct', 'task_state']));

    const split = store.search({ query: 'task st', limit: 10 }).map((record) => record.name);
    expect(split).toEqual(expect.arrayContaining(['task_struct', 'task_state']));

    const exact = store.search({ query: 'task_struct', limit: 10 });
    expect(exact[0]?.name).toBe('task_struct');
  });

  it('treats FTS operators in user input as literal text', () => {
    const uri = 'file:///a.cpp';
    const symbols = [makeSymbol({ uri, name: 'task_struct', qualifiedName: 'task_struct', kind: 'struct' })];
    store.upsertFile(makeMeta(uri, symbols), symbols);

    expect(() => store.search({ query: 'task" OR 1=1 --', limit: 10 })).not.toThrow();
    expect(() => store.search({ query: 'NEAR(task struct)', limit: 10 })).not.toThrow();
  });

  it('filters search results by kind, module, and path prefix', () => {
    const appUri = 'file:///project/src/app/widget.cpp';
    const libUri = 'file:///project/src/lib/widget.cpp';
    const testUri = 'file:///project/tests/widget.cpp';
    const appFunction = makeSymbol({
      uri: appUri,
      name: 'WidgetFunction',
      qualifiedName: 'WidgetFunction',
    });
    const appClass = makeSymbol({
      uri: appUri,
      name: 'WidgetClass',
      qualifiedName: 'WidgetClass',
      kind: 'class',
    });
    const libValue = makeSymbol({
      uri: libUri,
      name: 'WidgetLibValue',
      qualifiedName: 'WidgetLibValue',
      kind: 'variable',
    });
    const testClass = makeSymbol({
      uri: testUri,
      name: 'WidgetTestClass',
      qualifiedName: 'WidgetTestClass',
      kind: 'class',
    });
    store.upsertFile(makeMeta(appUri, [appFunction, appClass], { moduleName: 'app' }), [
      appFunction,
      appClass,
    ]);
    store.upsertFile(makeMeta(libUri, [libValue], { moduleName: 'lib' }), [libValue]);
    store.upsertFile(makeMeta(testUri, [testClass]), [testClass]);

    const byKind = store.searchPage({ query: 'Widget', limit: 10, kinds: ['class'] });
    expect(byKind.items.map((record) => record.name).sort()).toEqual([
      'WidgetClass',
      'WidgetTestClass',
    ]);

    expect(
      store.searchPage({ query: 'Widget', limit: 10, modules: ['app'] }).items.map((record) => record.name).sort(),
    ).toEqual(['WidgetClass', 'WidgetFunction']);
    expect(
      store.searchPage({ query: 'Widget', limit: 10, modules: ['lib'] }).items.map((record) => record.name),
    ).toEqual(['WidgetLibValue']);
    expect(
      store.searchPage({ query: 'Widget', limit: 10, modules: [''] }).items.map((record) => record.name),
    ).toEqual(['WidgetTestClass']);
    expect(
      store
        .searchPage({ query: 'Widget', limit: 10, pathPrefix: 'project/src/app' })
        .items.map((record) => record.name)
        .sort(),
    ).toEqual(['WidgetClass', 'WidgetFunction']);

    expect(store.listModules()).toEqual([
      { name: 'app', files: 1 },
      { name: 'lib', files: 1 },
    ]);
  });

  it('pages search results without duplicates or gaps', () => {
    const uri = 'file:///paging.cpp';
    const symbols = Array.from({ length: 5 }, (_value, index) =>
      makeSymbol({
        uri,
        name: `PageItem${index}`,
        qualifiedName: `PageItem${index}`,
        line: index,
      }),
    );
    store.upsertFile(makeMeta(uri, symbols), symbols);

    const first = store.searchPage({ query: 'PageItem', limit: 2 });
    const second = store.searchPage({ query: 'PageItem', limit: 2, offset: 2 });
    const third = store.searchPage({ query: 'PageItem', limit: 2, offset: 4 });
    expect(first.items).toHaveLength(2);
    expect(first.hasMore).toBe(true);
    expect(second.items).toHaveLength(2);
    expect(second.hasMore).toBe(true);
    expect(third.items).toHaveLength(1);
    expect(third.hasMore).toBe(false);

    const names = [...first.items, ...second.items, ...third.items].map((record) => record.name);
    expect(new Set(names).size).toBe(5);
    expect(store.searchPage({ query: 'PageItem', limit: 2, offset: 10 })).toEqual({
      items: [],
      hasMore: false,
    });
  });

  it('honors current-file and current-scope preference toggles', () => {
    const otherUri = 'file:///project/other.cpp';
    const currentUri = 'file:///project/current.cpp';
    const other = makeSymbol({
      uri: otherUri,
      name: 'ContextTarget',
      qualifiedName: 'Beta::ContextTarget',
      scope: 'Beta',
      line: 1,
    });
    const container = makeSymbol({
      uri: currentUri,
      name: 'Alpha',
      qualifiedName: 'Alpha',
      kind: 'class',
      line: 0,
      rangeEndLine: 100,
    });
    const current = makeSymbol({
      uri: currentUri,
      name: 'ContextTarget',
      qualifiedName: 'Alpha::ContextTarget',
      scope: 'Alpha',
      line: 90,
    });
    store.upsertFile(makeMeta(otherUri, [other]), [other]);
    store.upsertFile(makeMeta(currentUri, [container, current]), [container, current]);

    expect(
      store.searchPage({
        query: 'ContextTarget',
        limit: 10,
        currentUri,
        currentLine: 10,
        preferCurrentFile: true,
      }).items[0]?.uri,
    ).toBe(currentUri);
    // 关闭当前文件优先后按稳定 id 顺序；开启当前作用域优先后回到 Alpha。
    expect(
      store.searchPage({
        query: 'ContextTarget',
        limit: 10,
        currentUri,
        currentLine: 10,
        preferCurrentFile: false,
      }).items[0]?.uri,
    ).toBe(otherUri);
    expect(
      store.searchPage({
        query: 'ContextTarget',
        limit: 10,
        currentUri,
        currentLine: 10,
        preferCurrentFile: false,
        preferCurrentScope: true,
      }).items[0]?.uri,
    ).toBe(currentUri);
  });

  it('prefers same file, definitions, unconditional branches, and nearby lines', () => {
    const fileA = 'file:///a.cpp';
    const fileB = 'file:///b.cpp';
    const fileC = 'file:///c.cpp';
    const symbols = [
      makeSymbol({
        uri: fileA,
        name: 'schedule',
        qualifiedName: 'schedule',
        role: 'definition',
        conditional: true,
        conditionalExpr: 'CONFIG_SMP',
        line: 10,
      }),
      makeSymbol({ uri: fileB, name: 'schedule', qualifiedName: 'schedule', role: 'declaration', line: 10 }),
      makeSymbol({ uri: fileC, name: 'schedule', qualifiedName: 'schedule', role: 'definition', line: 200 }),
    ];
    store.upsertFile(makeMeta(fileA, [symbols[0]!]), [symbols[0]!]);
    store.upsertFile(makeMeta(fileB, [symbols[1]!]), [symbols[1]!]);
    store.upsertFile(makeMeta(fileC, [symbols[2]!]), [symbols[2]!]);

    const sameFile = store.findDefinitions({
      query: 'schedule',
      limit: 10,
      currentUri: fileA,
      currentLine: 10,
    });
    expect(sameFile[0]?.uri).toBe(fileA);

    const fromElsewhere = store.findDefinitions({
      query: 'schedule',
      limit: 10,
      currentUri: 'file:///d.cpp',
      currentLine: 0,
    });
    // 定义优先于声明；同为定义时，无条件分支优先于条件分支。
    expect(fromElsewhere[0]?.uri).toBe(fileC);
    expect(fromElsewhere[1]?.uri).toBe(fileA);
    expect(fromElsewhere[2]?.uri).toBe(fileB);
  });

  it('uses conditionScore to rank conditional branches after unconditional ones', () => {
    const fileA = 'file:///score-low.cpp';
    const fileB = 'file:///score-high.cpp';
    const fileC = 'file:///score-none.cpp';
    const low = makeSymbol({
      uri: fileA,
      name: 'score_target',
      qualifiedName: 'score_target',
      conditional: true,
      conditionalExpr: '!CONFIG_SMP',
      conditionScore: -1,
    });
    const high = makeSymbol({
      uri: fileB,
      name: 'score_target',
      qualifiedName: 'score_target',
      conditional: true,
      conditionalExpr: 'CONFIG_SMP',
      conditionScore: 1,
    });
    const none = makeSymbol({ uri: fileC, name: 'score_target', qualifiedName: 'score_target' });
    store.upsertFile(makeMeta(fileA, [low]), [low]);
    store.upsertFile(makeMeta(fileB, [high]), [high]);
    store.upsertFile(makeMeta(fileC, [none]), [none]);

    const ranked = store.findDefinitions({ query: 'score_target', limit: 10, currentUri: 'file:///other.cpp' });
    expect(ranked.map((record) => record.uri)).toEqual([fileC, fileB, fileA]);
  });

  it('filters definitions by syntax kinds', () => {
    const typeUri = 'file:///type.hpp';
    const variableUri = 'file:///variable.cpp';
    const type = makeSymbol({
      uri: typeUri,
      name: 'SameName',
      qualifiedName: 'SameName',
      kind: 'class',
      role: 'definition',
      line: 1,
    });
    const variable = makeSymbol({
      uri: variableUri,
      name: 'SameName',
      qualifiedName: 'SameName',
      kind: 'variable',
      role: 'definition',
      line: 2,
    });
    store.upsertFile(makeMeta(typeUri, [type]), [type]);
    store.upsertFile(makeMeta(variableUri, [variable]), [variable]);

    const typeLookup = store.findDefinitions({
      query: 'SameName',
      limit: 10,
      currentUri: variableUri,
      currentLine: 2,
      kinds: ['class', 'struct', 'union', 'enum', 'type_alias', 'concept'],
    });
    expect(typeLookup.map((record) => record.uri)).toEqual([typeUri]);

    const variableLookup = store.findDefinitions({
      query: 'SameName',
      limit: 10,
      currentUri: typeUri,
      currentLine: 1,
      kinds: ['variable'],
    });
    expect(variableLookup.map((record) => record.uri)).toEqual([variableUri]);

    expect(
      store.findDefinitions({ query: 'SameName', limit: 10, kinds: [] }),
    ).toEqual([]);
  });

  it('filters definitions by qualified scope', () => {
    const buttonUri = 'file:///button.cpp';
    const widgetUri = 'file:///widget.cpp';
    const button = makeSymbol({
      uri: buttonUri,
      name: 'effectBounds',
      qualifiedName: 'ui::Button::effectBounds',
      kind: 'method',
      scope: 'ui::Button',
      role: 'definition',
      line: 10,
    });
    const widget = makeSymbol({
      uri: widgetUri,
      name: 'effectBounds',
      qualifiedName: 'Widget::effectBounds',
      kind: 'method',
      scope: 'Widget',
      role: 'definition',
      line: 20,
    });
    store.upsertFile(makeMeta(buttonUri, [button]), [button]);
    store.upsertFile(makeMeta(widgetUri, [widget]), [widget]);

    const scoped = store.findDefinitions({
      query: 'effectBounds',
      limit: 10,
      currentUri: 'file:///other.cpp',
      kinds: ['function', 'method'],
      scope: 'Button',
    });
    expect(scoped.map((record) => record.uri)).toEqual([buttonUri]);

    const nested = store.findDefinitions({
      query: 'effectBounds',
      limit: 10,
      currentUri: 'file:///other.cpp',
      kinds: ['function', 'method'],
      scope: 'ui::Button',
    });
    expect(nested.map((record) => record.uri)).toEqual([buttonUri]);
  });

  it('matches exact names case-sensitively and never falls back to prefixes', () => {
    const uri = 'file:///ui.cppm';
    const symbols = [
      makeSymbol({ uri, name: 'kwik::view', qualifiedName: 'kwik::view', kind: 'namespace' }),
      makeSymbol({ uri, name: 'View', qualifiedName: 'View', kind: 'class' }),
    ];
    store.upsertFile(makeMeta(uri, symbols), symbols);

    // 旧实现会退化为 FTS 前缀搜索，把 `view` 命中所有限定名含 view 的符号。
    expect(store.findDefinitions({ query: 'view', limit: 10 })).toEqual([]);
    expect(store.findDefinitions({ query: 'View', limit: 10 }).map((record) => record.name)).toEqual([
      'View',
    ]);
  });

  it('ranks candidates inside the cursor scope first', () => {
    const uri = 'file:///a.cppm';
    const inside = makeSymbol({
      uri,
      name: 'measure',
      qualifiedName: 'A::measure',
      kind: 'method',
      scope: 'A',
      line: 0,
      rangeEndLine: 20,
    });
    const outside = makeSymbol({
      uri,
      name: 'measure',
      qualifiedName: 'B::measure',
      kind: 'method',
      scope: 'B',
      line: 30,
      rangeEndLine: 40,
    });
    store.upsertFile(makeMeta(uri, [inside, outside]), [inside, outside]);

    const ranked = store.findDefinitions({
      query: 'measure',
      limit: 10,
      currentUri: uri,
      currentLine: 10,
    });
    expect(ranked[0]?.qualifiedName).toBe('A::measure');
  });

  it('keeps static symbols file-local in definition ranking', () => {
    const fileA = 'file:///a.c';
    const fileB = 'file:///b.c';
    const fileC = 'file:///c.c';
    const localStatic = makeSymbol({
      uri: fileA,
      name: 'helper',
      qualifiedName: 'helper',
      role: 'declaration',
      fileLocal: true,
      line: 2,
    });
    const otherStatic = makeSymbol({
      uri: fileB,
      name: 'helper',
      qualifiedName: 'helper',
      role: 'definition',
      fileLocal: true,
      line: 1,
    });
    const global = makeSymbol({
      uri: fileC,
      name: 'helper',
      qualifiedName: 'helper',
      role: 'definition',
      line: 3,
    });
    store.upsertFile(makeMeta(fileA, [localStatic]), [localStatic]);
    store.upsertFile(makeMeta(fileB, [otherStatic]), [otherStatic]);
    store.upsertFile(makeMeta(fileC, [global]), [global]);

    // 当前文件有同名 static：即使其他文件有 definition，也应优先本地候选。
    const fromA = store.findDefinitions({
      query: 'helper',
      limit: 10,
      currentUri: fileA,
      currentLine: 2,
    });
    expect(fromA[0]?.uri).toBe(fileA);

    // 其他文件调用：全局定义优先，file-local 候选必须排在后面。
    const fromOther = store.findDefinitions({
      query: 'helper',
      limit: 10,
      currentUri: 'file:///d.c',
      currentLine: 0,
    });
    expect(fromOther[0]?.uri).toBe(fileC);
    expect(fromOther.slice(1).every((record) => record.fileLocal)).toBe(true);
  });

  it('prefers declarations from directly included headers', () => {
    const mainUri = 'file:///src/main.c';
    const includedUri = 'file:///include/linux/sched.h';
    const otherUri = 'file:///include/other/sched.h';
    const included = makeSymbol({
      uri: includedUri,
      name: 'task_lookup',
      qualifiedName: 'task_lookup',
      role: 'declaration',
      line: 10,
    });
    const other = makeSymbol({
      uri: otherUri,
      name: 'task_lookup',
      qualifiedName: 'task_lookup',
      role: 'declaration',
      line: 20,
    });
    const includes = [
      {
        name: 'linux/sched.h',
        quoted: false,
        line: 0,
        character: 0,
        endLine: 0,
        endCharacter: 10,
      },
    ];
    store.upsertFile(makeMeta(mainUri, [], { includes }), []);
    store.upsertFile(makeMeta(includedUri, [included]), [included]);
    store.upsertFile(makeMeta(otherUri, [other]), [other]);

    const ranked = store.findDefinitions({
      query: 'task_lookup',
      limit: 10,
      currentUri: mainUri,
      currentLine: 0,
    });
    expect(ranked[0]?.uri).toBe(includedUri);
  });

  it('prefers the current module over same-named symbols in other modules', () => {
    const fileA = 'file:///module-a.cppm';
    const fileB = 'file:///module-b.cppm';
    const symbolA = makeSymbol({
      uri: fileA,
      name: 'onMeasure',
      qualifiedName: 'A::onMeasure',
      kind: 'method',
      scope: 'A',
      moduleName: 'mod.a',
      line: 80,
      rangeEndLine: 90,
    });
    const symbolB = makeSymbol({
      uri: fileB,
      name: 'onMeasure',
      qualifiedName: 'B::onMeasure',
      kind: 'method',
      scope: 'B',
      moduleName: 'mod.b',
      line: 1,
      rangeEndLine: 10,
    });
    store.upsertFile(makeMeta(fileA, [symbolA], { moduleName: 'mod.a' }), [symbolA]);
    store.upsertFile(makeMeta(fileB, [symbolB], { moduleName: 'mod.b' }), [symbolB]);

    const ranked = store.findDefinitions({
      query: 'onMeasure',
      limit: 10,
      currentUri: fileA,
      currentLine: 80,
    });
    expect(ranked[0]?.qualifiedName).toBe('A::onMeasure');
  });

  it('ranks definitions over same-file forward declarations', () => {
    const declarationUri = 'file:///decl.cpp';
    const definitionUri = 'file:///def.hpp';
    const declaration = makeSymbol({
      uri: declarationUri,
      name: 'BaseClass',
      qualifiedName: 'BaseClass',
      kind: 'class',
      role: 'declaration',
      line: 5,
    });
    const definition = makeSymbol({
      uri: definitionUri,
      name: 'BaseClass',
      qualifiedName: 'BaseClass',
      kind: 'class',
      role: 'definition',
      line: 1,
    });
    store.upsertFile(makeMeta(declarationUri, [declaration]), [declaration]);
    store.upsertFile(makeMeta(definitionUri, [definition]), [definition]);

    const ranked = store.findDefinitions({
      query: 'BaseClass',
      limit: 10,
      currentUri: declarationUri,
      currentLine: 5,
    });
    expect(ranked[0]?.uri).toBe(definitionUri);
  });

  it('indexes module imports and returns only exported symbols', () => {
    const uri = 'file:///demo.cppm';
    const symbols = [
      makeSymbol({
        uri,
        name: 'Widget',
        qualifiedName: 'demo::Widget',
        kind: 'struct',
        moduleName: 'demo.core',
        scope: 'demo',
        isExport: true,
      }),
      makeSymbol({
        uri,
        name: 'internal',
        qualifiedName: 'demo::internal',
        moduleName: 'demo.core',
        scope: 'demo',
        isExport: false,
      }),
    ];
    store.upsertFile(makeMeta(uri, symbols, { moduleName: 'demo.core', imports: ['std.core', 'helper'] }), symbols);

    expect(store.getModuleExports(['demo.core']).map((record) => record.name)).toEqual(['Widget']);

    const info = store.getModuleInfo('demo.core');
    expect(info.files).toHaveLength(1);
    expect(info.imports).toEqual(['helper', 'std.core']);
    expect(info.exports.map((record) => record.name)).toEqual(['Widget']);
  });

  it('checks module existence without loading symbols', () => {
    const uri = 'file:///exists.cppm';
    store.upsertFile(makeMeta(uri, [], { moduleName: 'demo.core' }), []);

    expect(store.hasModule('demo.core')).toBe(true);
    expect(store.hasModule('  demo.core  ')).toBe(true);
    expect(store.hasModule('missing.module')).toBe(false);
    expect(store.hasModule('')).toBe(false);
  });

  it('counts file symbols by kind and pages without duplicates', () => {
    const uri = 'file:///paged.cpp';
    const symbols = [
      makeSymbol({ uri, name: 'alpha', qualifiedName: 'alpha', line: 10 }),
      makeSymbol({ uri, name: 'beta', qualifiedName: 'beta', line: 20 }),
      makeSymbol({ uri, name: 'Gamma', qualifiedName: 'Gamma', kind: 'struct', line: 5 }),
      makeSymbol({ uri, name: 'DELTA', qualifiedName: 'DELTA', kind: 'macro', line: 1 }),
    ];
    store.upsertFile(makeMeta(uri, symbols), symbols);

    expect(store.getSymbolKindCounts(uri)).toEqual(
      expect.arrayContaining([
        { kind: 'function', count: 2 },
        { kind: 'struct', count: 1 },
        { kind: 'macro', count: 1 },
      ]),
    );

    const first = store.getSymbolsByFilePage(uri, 'function', 0, 1);
    const second = store.getSymbolsByFilePage(uri, 'function', 1, 1);
    expect(first.items.map((record) => record.name)).toEqual(['alpha']);
    expect(first.hasMore).toBe(true);
    expect(second.items.map((record) => record.name)).toEqual(['beta']);
    expect(second.hasMore).toBe(false);
    expect(new Set([...first.items, ...second.items].map((record) => record.id)).size).toBe(2);
  });

  it('summarizes module structure and pages exported symbols', () => {
    const uri = 'file:///paged.cppm';
    const symbols = [
      makeSymbol({
        uri,
        name: 'Alpha',
        qualifiedName: 'paged::Alpha',
        kind: 'struct',
        moduleName: 'demo.paged',
        isExport: true,
      }),
      makeSymbol({
        uri,
        name: 'Beta',
        qualifiedName: 'paged::Beta',
        kind: 'function',
        moduleName: 'demo.paged',
        isExport: true,
      }),
      makeSymbol({
        uri,
        name: 'field',
        qualifiedName: 'paged::field',
        kind: 'field',
        moduleName: 'demo.paged',
        isExport: true,
      }),
      makeSymbol({
        uri,
        name: 'internal',
        qualifiedName: 'paged::internal',
        moduleName: 'demo.paged',
      }),
    ];
    store.upsertFile(
      makeMeta(uri, symbols, { moduleName: 'demo.paged', imports: ['helper', 'std.core'] }),
      symbols,
    );

    expect(store.getModuleStructure('demo.paged')).toEqual({
      name: 'demo.paged',
      imports: ['helper', 'std.core'],
      exportCount: 2,
    });
    const first = store.getModuleExportsPage('demo.paged', 0, 1);
    const second = store.getModuleExportsPage('demo.paged', 1, 1);
    expect(first.items.map((record) => record.name)).toEqual(['Alpha']);
    expect(first.hasMore).toBe(true);
    expect(second.items.map((record) => record.name)).toEqual(['Beta']);
    expect(second.hasMore).toBe(false);
  });

  it('pages the module list with a stable offset', () => {
    for (const name of ['alpha', 'beta', 'gamma']) {
      const uri = `file:///${name}.cppm`;
      store.upsertFile(makeMeta(uri, [], { moduleName: name }), []);
    }
    expect(store.listModules(2, 0).map((module) => module.name)).toEqual(['alpha', 'beta']);
    expect(store.listModules(2, 2).map((module) => module.name)).toEqual(['gamma']);
  });

  it('reports parse-error files and the database path', () => {
    const goodUri = 'file:///good.cpp';
    const brokenUri = 'file:///broken.cpp';
    const good = makeSymbol({ uri: goodUri, name: 'good_symbol', qualifiedName: 'good_symbol' });
    const broken = makeSymbol({ uri: brokenUri, name: 'broken_symbol', qualifiedName: 'broken_symbol' });
    store.upsertFile(makeMeta(goodUri, [good]), [good]);
    store.upsertFile(makeMeta(brokenUri, [broken], { parseErrors: 1 }), [broken]);

    expect(store.parseErrorCount()).toBe(1);
    expect(store.parseErrorFiles(5).map((file) => file.uri)).toEqual([brokenUri]);
    // 内存库没有落盘路径。
    expect(store.databaseFilePath()).toBeUndefined();
  });

  it('summarizes unresolved imports with deduplicated importer counts', () => {
    const appUri = 'file:///app.cppm';
    store.upsertFile(makeMeta(appUri, [], { moduleName: 'app' }), []);
    store.upsertFile(
      makeMeta('file:///a.cpp', [], {
        imports: ['missing.one', 'missing.one', 'std', 'std.core', 'pkg:part', 'app'],
      }),
      [],
    );
    store.upsertFile(
      makeMeta('file:///b.cpp', [], { imports: ['missing.one', 'missing.two'] }),
      [],
    );
    store.upsertFile(
      makeMeta('file:///c.cpp', [], { imports: ['missing.three', 'missing.four'] }),
      [],
    );

    expect(store.unresolvedImportCount()).toBe(4);
    expect(store.listUnresolvedImports(10)).toEqual([
      { name: 'missing.one', importers: 2 },
      { name: 'missing.four', importers: 1 },
      { name: 'missing.three', importers: 1 },
      { name: 'missing.two', importers: 1 },
    ]);
    expect(store.listUnresolvedImports(2).map((item) => item.name)).toEqual([
      'missing.one',
      'missing.four',
    ]);
  });

  it('finds duplicate module interfaces but ignores implementation units', () => {
    store.upsertFile(
      makeMeta('file:///project/src/dup_a.cppm', [], { moduleName: 'dup.demo' }),
      [],
    );
    store.upsertFile(
      makeMeta('file:///project/src/dup_b.ixx', [], { moduleName: 'dup.demo' }),
      [],
    );
    store.upsertFile(
      makeMeta('file:///project/src/dup.cpp', [], { moduleName: 'dup.demo' }),
      [],
    );
    store.upsertFile(
      makeMeta('file:///project/src/single.cppm', [], { moduleName: 'single.demo' }),
      [],
    );

    expect(store.duplicateModuleInterfaceCount()).toBe(1);
    const groups = store.listDuplicateModuleInterfaces(10);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.name).toBe('dup.demo');
    expect(groups[0]?.files.map((file) => file.path)).toEqual([
      'project/src/dup_a.cppm',
      'project/src/dup_b.ixx',
    ]);
  });

  it('falls back to sql.js when forced', async () => {
    const previous = process.env.CODEATLAS_SQL_BACKEND;
    process.env.CODEATLAS_SQL_BACKEND = 'sqljs';
    const fallback = await SqliteStore.open({
      wasmPath: sqliteWasm,
      schemaVersion: 1,
      grammarVersion: 'test-grammar',
    });
    try {
      expect(fallback.backendName).toBe('sql.js');
      const uri = 'file:///fallback.cpp';
      const symbols = [makeSymbol({ uri, name: 'fallback_symbol', qualifiedName: 'fallback_symbol' })];
      fallback.upsertFile(makeMeta(uri, symbols), symbols);
      expect(fallback.search({ query: 'fallback', limit: 5 })[0]?.name).toBe('fallback_symbol');
    } finally {
      fallback.close();
      if (previous === undefined) {
        delete process.env.CODEATLAS_SQL_BACKEND;
      } else {
        process.env.CODEATLAS_SQL_BACKEND = previous;
      }
    }
  });

  it('removes all symbols of a file', () => {
    const uri = 'file:///a.cpp';
    const symbols = [makeSymbol({ uri, name: 'gone', qualifiedName: 'gone' })];
    store.upsertFile(makeMeta(uri, symbols), symbols);
    expect(store.stats().files).toBe(1);
    expect(store.search({ query: 'gone', limit: 5 })).toHaveLength(1);

    store.removeFile(uri);

    expect(store.stats()).toEqual({ files: 0, symbols: 0 });
    expect(store.search({ query: 'gone', limit: 5 })).toHaveLength(0);
  });
});

describe('SqliteStore persistence', () => {
  it('persists symbols across save and reopen', async () => {
    const directory = await createTempDir('codeatlas-store-');
    const dbPath = path.join(directory, 'index.db');
    try {
      const uri = 'file:///persisted.cpp';
      const symbols = [makeSymbol({ uri, name: 'persisted', qualifiedName: 'persisted' })];
      const first = await SqliteStore.open({
        dbPath,
        wasmPath: sqliteWasm,
        schemaVersion: 1,
        grammarVersion: 'test-grammar',
      });
      first.upsertFile(makeMeta(uri, symbols), symbols);
      await first.save();
      await expect(fs.stat(`${dbPath}.tmp`)).rejects.toThrow();
      first.close();

      const reopened = await SqliteStore.open({
        dbPath,
        wasmPath: sqliteWasm,
        schemaVersion: 1,
        grammarVersion: 'test-grammar',
      });
      expect(reopened.stats()).toEqual({ files: 1, symbols: 1 });
      expect(reopened.search({ query: 'persisted', limit: 5 })[0]?.name).toBe('persisted');
      reopened.close();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('rebuilds the database when the schema version changes', async () => {
    const directory = await createTempDir('codeatlas-store-version-');
    const dbPath = path.join(directory, 'index.db');
    try {
      const first = await SqliteStore.open({
        dbPath,
        wasmPath: sqliteWasm,
        schemaVersion: 1,
        grammarVersion: 'test-grammar',
      });
      const uri = 'file:///old.cpp';
      const symbols = [makeSymbol({ uri, name: 'old_symbol', qualifiedName: 'old_symbol' })];
      first.upsertFile(makeMeta(uri, symbols), symbols);
      await first.save();
      first.close();

      const upgraded = await SqliteStore.open({
        dbPath,
        wasmPath: sqliteWasm,
        schemaVersion: 2,
        grammarVersion: 'test-grammar',
      });
      expect(upgraded.stats()).toEqual({ files: 0, symbols: 0 });
      upgraded.close();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

describe('SqliteStore cache ownership', () => {
  const markerName = '.codeatlas-cache';

  /** 临时库打开参数 / Options for a file-backed store. */
  const fileOptions = (dbPath: string) => ({
    dbPath,
    wasmPath: sqliteWasm,
    schemaVersion: 1,
    grammarVersion: 'test-grammar',
  });

  /** 创建一个与 CodeAtlas 无关的 SQLite 库 / Create a non-CodeAtlas SQLite database. */
  async function makeUnrelatedDatabase(dbPath: string): Promise<void> {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE notes (text TEXT NOT NULL)');
      db.prepare('INSERT INTO notes(text) VALUES (?)').run('keep me');
    } finally {
      db.close();
    }
  }

  it('creates an ownership marker for a new cache directory', async () => {
    const directory = await createTempDir('codeatlas-store-marker-');
    const dbPath = path.join(directory, 'index.db');
    try {
      const fresh = await SqliteStore.open(fileOptions(dbPath));
      fresh.close();
      expect((await fs.stat(path.join(directory, markerName))).isFile()).toBe(true);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses to delete an unrelated index.db without a marker', async () => {
    for (const backend of ['node', 'sqljs'] as const) {
      const directory = await createTempDir(`codeatlas-store-unrelated-${backend}-`);
      const dbPath = path.join(directory, 'index.db');
      const previous = process.env.CODEATLAS_SQL_BACKEND;
      if (backend === 'sqljs') {
        process.env.CODEATLAS_SQL_BACKEND = 'sqljs';
      }
      try {
        await makeUnrelatedDatabase(dbPath);
        await expect(SqliteStore.open(fileOptions(dbPath))).rejects.toThrow(
          /not a CodeAtlas index/i,
        );

        const { DatabaseSync } = await import('node:sqlite');
        const check = new DatabaseSync(dbPath);
        try {
          const rows = check.prepare('SELECT text FROM notes').all() as Array<{ text?: string }>;
          expect(rows[0]?.text).toBe('keep me');
          const journal = check.prepare('PRAGMA journal_mode').get() as {
            journal_mode?: string;
          };
          expect(String(journal.journal_mode).toLowerCase()).toBe('delete');
        } finally {
          check.close();
        }
        await expect(fs.stat(path.join(directory, markerName))).rejects.toThrow();
      } finally {
        if (previous === undefined) {
          delete process.env.CODEATLAS_SQL_BACKEND;
        } else {
          process.env.CODEATLAS_SQL_BACKEND = previous;
        }
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('refuses a cache directory with a conflicting manifest', async () => {
    const directory = await createTempDir('codeatlas-store-conflict-');
    const dbPath = path.join(directory, 'index.db');
    const manifest = path.join(directory, 'scan-manifest.json');
    try {
      await fs.writeFile(manifest, '{"v":1,"t":1,"f":[]}', 'utf8');
      await expect(SqliteStore.open(fileOptions(dbPath))).rejects.toThrow(/already contains/i);
      expect(await fs.readFile(manifest, 'utf8')).toBe('{"v":1,"t":1,"f":[]}');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('allows unrelated files such as .gitkeep in an unmarked directory', async () => {
    const directory = await createTempDir('codeatlas-store-gitkeep-');
    const dbPath = path.join(directory, 'index.db');
    const gitkeep = path.join(directory, '.gitkeep');
    try {
      await fs.writeFile(gitkeep, '', 'utf8');
      const fresh = await SqliteStore.open(fileOptions(dbPath));
      fresh.close();
      expect(await fs.readFile(gitkeep, 'utf8')).toBe('');
      expect((await fs.stat(path.join(directory, markerName))).isFile()).toBe(true);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite a file that is not a SQLite database', async () => {
    const directory = await createTempDir('codeatlas-store-invalid-');
    const dbPath = path.join(directory, 'index.db');
    try {
      await fs.writeFile(dbPath, 'important data', 'utf8');
      await expect(SqliteStore.open(fileOptions(dbPath))).rejects.toThrow(
        /not a CodeAtlas index/i,
      );
      expect(await fs.readFile(dbPath, 'utf8')).toBe('important data');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('recognizes a legacy CodeAtlas database and recreates the marker', async () => {
    const directory = await createTempDir('codeatlas-store-legacy-marker-');
    const dbPath = path.join(directory, 'index.db');
    const marker = path.join(directory, markerName);
    try {
      const first = await SqliteStore.open(fileOptions(dbPath));
      first.close();
      await fs.rm(marker, { force: true });

      const reopened = await SqliteStore.open(fileOptions(dbPath));
      expect(reopened.stats()).toEqual({ files: 0, symbols: 0 });
      reopened.close();
      expect((await fs.stat(marker)).isFile()).toBe(true);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps the marker across sql.js save and reopen', async () => {
    const directory = await createTempDir('codeatlas-store-sqljs-marker-');
    const dbPath = path.join(directory, 'index.db');
    const previous = process.env.CODEATLAS_SQL_BACKEND;
    process.env.CODEATLAS_SQL_BACKEND = 'sqljs';
    try {
      const first = await SqliteStore.open(fileOptions(dbPath));
      const uri = 'file:///sqljs-marker.cpp';
      const symbols = [makeSymbol({ uri, name: 'sqljs_marker', qualifiedName: 'sqljs_marker' })];
      first.upsertFile(makeMeta(uri, symbols), symbols);
      await first.save();
      first.close();
      expect((await fs.stat(path.join(directory, markerName))).isFile()).toBe(true);

      const reopened = await SqliteStore.open(fileOptions(dbPath));
      expect(reopened.stats()).toEqual({ files: 1, symbols: 1 });
      reopened.close();
    } finally {
      if (previous === undefined) {
        delete process.env.CODEATLAS_SQL_BACKEND;
      } else {
        process.env.CODEATLAS_SQL_BACKEND = previous;
      }
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

describe('SqliteStore schema indexes', () => {
  /** 读取 symbols 表上的索引名 / Read index names on the symbols table. */
  async function symbolIndexNames(dbPath: string): Promise<string[]> {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db.prepare("PRAGMA index_list('symbols')").all() as Array<{ name?: string }>;
      return rows.map((row) => String(row.name ?? ''));
    } finally {
      db.close();
    }
  }

  /** 临时库打开参数 / Options for a file-backed store. */
  const fileOptions = (dbPath: string) => ({
    dbPath,
    wasmPath: sqliteWasm,
    schemaVersion: 1,
    grammarVersion: 'test-grammar',
  });

  it('does not create the unused qualified-name index for new databases', async () => {
    const directory = await createTempDir('codeatlas-store-index-');
    const dbPath = path.join(directory, 'index.db');
    try {
      const fresh = await SqliteStore.open(fileOptions(dbPath));
      const uri = 'file:///fresh.cpp';
      const symbols = [makeSymbol({ uri, name: 'fresh_symbol', qualifiedName: 'fresh_symbol' })];
      fresh.upsertFile(makeMeta(uri, symbols), symbols);
      await fresh.save();
      fresh.close();

      const indexes = await symbolIndexNames(dbPath);
      expect(indexes).toContain('idx_symbols_name');
      expect(indexes).not.toContain('idx_symbols_qualified');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('leaves an existing qualified-name index untouched', async () => {
    const directory = await createTempDir('codeatlas-store-legacy-');
    const dbPath = path.join(directory, 'index.db');
    try {
      const first = await SqliteStore.open(fileOptions(dbPath));
      first.close();

      // 模拟旧版建出的库：手工补上已不再创建的索引。
      const { DatabaseSync } = await import('node:sqlite');
      const legacy = new DatabaseSync(dbPath);
      legacy.exec('CREATE INDEX idx_symbols_qualified ON symbols(qualified_name)');
      legacy.close();

      const reopened = await SqliteStore.open(fileOptions(dbPath));
      const uri = 'file:///legacy.cpp';
      const symbols = [makeSymbol({ uri, name: 'legacy_symbol', qualifiedName: 'legacy_symbol' })];
      reopened.upsertFile(makeMeta(uri, symbols), symbols);
      expect(reopened.findDefinitions({ query: 'legacy_symbol', limit: 5 })[0]?.name).toBe('legacy_symbol');
      expect(reopened.search({ query: 'legacy', limit: 5 })[0]?.name).toBe('legacy_symbol');
      await reopened.save();
      reopened.close();

      expect(await symbolIndexNames(dbPath)).toContain('idx_symbols_qualified');
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

describe('SqliteStore definition ranking', () => {
  it('ranks the inferred struct scope before same-named fields elsewhere', () => {
    const uri = 'file:///kernel/net/probe.c';
    const symbols = [
      makeSymbol({ uri, name: 'count', qualifiedName: 'foo::count', kind: 'field', scope: 'foo', line: 1 }),
      makeSymbol({ uri, name: 'count', qualifiedName: 'bar::count', kind: 'field', scope: 'bar', line: 2 }),
    ];
    store.upsertFile(makeMeta(uri, symbols), symbols);

    // 没有类型提示时按声明顺序；有提示时命中作用域的排前。
    const plain = store.findDefinitions({ query: 'count', limit: 10, currentUri: uri });
    expect(plain.map((record) => record.scope)).toEqual(['foo', 'bar']);
    const inferred = store.findDefinitions({
      query: 'count',
      limit: 10,
      currentUri: uri,
      preferredScopes: ['bar'],
    });
    expect(inferred.map((record) => record.scope)).toEqual(['bar', 'foo']);
    // 软偏好：不匹配的候选必须保留。
    expect(inferred).toHaveLength(2);
  });

  it('prefers candidates from the nearest common directory prefix', () => {
    const kernel = 'file:///sdk/kernel/include/linux/sched.h';
    const uboot = 'file:///sdk/u-boot/include/linux/sched.h';
    const current = 'file:///sdk/kernel/drivers/net/probe.c';
    const kernelSymbol = makeSymbol({
      uri: kernel,
      name: 'schedule',
      qualifiedName: 'schedule',
      kind: 'function',
    });
    const ubootSymbol = makeSymbol({
      uri: uboot,
      name: 'schedule',
      qualifiedName: 'schedule',
      kind: 'function',
    });
    store.upsertFile(makeMeta(kernel, [kernelSymbol]), [kernelSymbol]);
    store.upsertFile(makeMeta(uboot, [ubootSymbol]), [ubootSymbol]);
    store.upsertFile(makeMeta(current, []), []);

    const records = store.findDefinitions({
      query: 'schedule',
      limit: 10,
      currentUri: current,
      currentLine: 0,
    });
    expect(records.map((record) => record.uri)).toEqual([kernel, uboot]);
  });

  it('keeps the ranking stable when the current file is not indexed', () => {
    const first = 'file:///a/one.c';
    const second = 'file:///b/two.c';
    const symbols = [
      makeSymbol({ uri: first, name: 'shared', qualifiedName: 'shared', line: 3 }),
      makeSymbol({ uri: second, name: 'shared', qualifiedName: 'shared', line: 1 }),
    ];
    store.upsertFile(makeMeta(first, [symbols[0]!]), [symbols[0]!]);
    store.upsertFile(makeMeta(second, [symbols[1]!]), [symbols[1]!]);

    const records = store.findDefinitions({
      query: 'shared',
      limit: 10,
      currentUri: 'file:///not-indexed/here.c',
    });
    // 没有当前文件路径时不做同子树亲和，跨文件按既有规则（行号升序）排序。
    expect(records.map((record) => record.uri)).toEqual([second, first]);
  });
});

describe('SqliteStore include reverse lookup', () => {
  it('finds direct includers by the most specific include name', () => {
    const header = 'file:///ws/include/linux/sched.h';
    const headerSymbol = makeSymbol({
      uri: header,
      name: 'task_struct',
      qualifiedName: 'task_struct',
      kind: 'struct',
    });
    store.upsertFile(makeMeta(header, [headerSymbol]), [headerSymbol]);

    const usesLinuxPath = 'file:///ws/kernel/core.c';
    store.upsertFile(
      makeMeta(usesLinuxPath, [], {
        includes: [
          { name: 'linux/sched.h', quoted: false, line: 0, character: 0, endLine: 0, endCharacter: 1 },
        ],
      }),
      [],
    );
    const usesBareName = 'file:///ws/mm/page.c';
    store.upsertFile(
      makeMeta(usesBareName, [], {
        includes: [
          { name: 'sched.h', quoted: true, line: 0, character: 0, endLine: 0, endCharacter: 1 },
        ],
      }),
      [],
    );
    const unrelated = 'file:///ws/net/socket.c';
    store.upsertFile(
      makeMeta(unrelated, [], {
        includes: [
          { name: 'net/sock.h', quoted: false, line: 0, character: 0, endLine: 0, endCharacter: 1 },
        ],
      }),
      [],
    );

    // 后缀匹配：`linux/sched.h` 与 `sched.h` 都指向同一个头文件，`net/sock.h` 不是。
    const includers = store.filesIncluding('/ws/include/linux/sched.h');
    // 按路径排序，保证引用/调用层级结果稳定可复现。
    expect(includers.map((file) => file.uri)).toEqual([usesLinuxPath, usesBareName]);
    expect(store.filesIncluding('/ws/include/linux/none.h')).toEqual([]);
  });
});

describe('SqliteStore member listing', () => {
  it('matches exact or :: suffix scopes and only returns member kinds', () => {
    const uri = 'file:///member.cpp';
    const symbols = [
      makeSymbol({
        uri,
        name: 'value',
        qualifiedName: 'ns::Widget::value',
        kind: 'field',
        scope: 'ns::Widget',
      }),
      makeSymbol({
        uri,
        name: 'run',
        qualifiedName: 'ns::Widget::run',
        kind: 'method',
        scope: 'ns::Widget',
      }),
      makeSymbol({
        uri,
        name: 'Mode',
        qualifiedName: 'ns::Widget::Mode',
        kind: 'enumerator',
        scope: 'ns::Widget',
      }),
      makeSymbol({
        uri,
        name: 'Helper',
        qualifiedName: 'ns::Widget::Helper',
        kind: 'struct',
        scope: 'ns::Widget',
      }),
      makeSymbol({
        uri,
        name: 'global_value',
        qualifiedName: 'global_value',
        kind: 'field',
        scope: '',
      }),
    ];
    store.upsertFile(makeMeta(uri, symbols), symbols);

    expect(store.listMembers('ns::Widget').map((record) => record.name)).toEqual([
      'Mode',
      'run',
      'value',
    ]);
    // 只给短类型名时按 `::` 后缀命中。
    expect(store.listMembers('Widget').map((record) => record.name)).toEqual([
      'Mode',
      'run',
      'value',
    ]);
    expect(store.listMembers('Widget', 2).map((record) => record.name)).toEqual(['Mode', 'run']);
    expect(store.listMembers('')).toEqual([]);
    expect(store.listMembers('Missing')).toEqual([]);
  });
});

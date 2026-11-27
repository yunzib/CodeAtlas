/**
 * @file 诊断规则测试：覆盖语法、未索引、include/import 与上限。
 * Diagnostics rule tests covering syntax, unindexed files, includes/imports, and caps.
 *
 * 职责 / Responsibilities:
 * - 用纯数据上下文验证规则输出、开关、跳过条件与截断。
 *
 * 边界 / Boundaries:
 * - 不加载 WASM、不访问 SQLite、不启动 Worker。
 */

import { describe, expect, it } from 'vitest';
import { runFileDiagnostics } from '../src/core/diagnostics/registry';
import {
  DEFAULT_DIAGNOSTIC_RULES,
  DEFAULT_DIAGNOSTIC_SEVERITIES,
  normalizeDiagnosticsConfig,
  type DiagnosticIndexView,
  type DiagnosticRuleContext,
  type DiagnosticsConfig,
} from '../src/core/diagnostics/types';
import type { DocumentDirectives, FileRecord, IncludeResolution } from '../src/core/types';

/** 已索引文件的占位记录 / Placeholder indexed record. */
const INDEXED_FILE = {
  id: 1,
  uri: 'file:///ws/a.cpp',
  path: '/ws/a.cpp',
  mtimeMs: 1,
  size: 1,
  moduleName: '',
  symbolCount: 0,
  parseErrors: 0,
  indexedAt: 1,
} satisfies FileRecord;

/** 默认配置 / Default configuration. */
function makeConfig(overrides: Partial<DiagnosticsConfig> = {}): DiagnosticsConfig {
  return {
    enabled: true,
    maxPerFile: 50,
    rules: { ...DEFAULT_DIAGNOSTIC_RULES },
    severity: { ...DEFAULT_DIAGNOSTIC_SEVERITIES },
    ...overrides,
  };
}

/** 默认索引视图 / Default index view. */
function makeIndex(overrides: Partial<DiagnosticIndexView> = {}): DiagnosticIndexView {
  return {
    getFile: () => INDEXED_FILE,
    isIgnored: () => false,
    hasModule: () => true,
    resolveInclude: async (): Promise<IncludeResolution> => ({
      found: true,
      indexed: true,
      via: 'candidate',
    }),
    ...overrides,
  };
}

/** 默认上下文 / Default context. */
function makeContext(
  overrides: {
    directives?: Partial<DocumentDirectives>;
    snapshotDiagnostics?: DiagnosticRuleContext['snapshot']['diagnostics'];
    index?: Partial<DiagnosticIndexView>;
    config?: Partial<DiagnosticsConfig>;
  } = {},
): DiagnosticRuleContext {
  return {
    uri: 'file:///ws/a.cpp',
    filePath: '/ws/a.cpp',
    text: '',
    snapshot: {
      diagnostics: overrides.snapshotDiagnostics ?? [],
      folds: [],
      tokens: [],
      features: [],
      calls: [],
      locals: [],
    },
    directives: {
      moduleName: '',
      imports: [],
      includes: [],
      ...overrides.directives,
    },
    index: makeIndex(overrides.index),
    config: makeConfig(overrides.config),
  };
}

describe('diagnostics rules', () => {
  it('maps syntax errors and honors the syntax-error switch', async () => {
    const context = makeContext({
      snapshotDiagnostics: [
        { line: 1, character: 2, endLine: 1, endCharacter: 3, message: 'Syntax error' },
      ],
    });

    const issues = await runFileDiagnostics(context, false);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'syntax-error',
      severity: 'error',
      line: 1,
      character: 2,
    });

    context.config.rules['syntax-error'] = false;
    expect(await runFileDiagnostics(context, false)).toEqual([]);
  });

  it('applies per-rule severity overrides', async () => {
    const context = makeContext({
      snapshotDiagnostics: [
        { line: 0, character: 0, endLine: 0, endCharacter: 1, message: 'Syntax error' },
      ],
      config: {
        severity: { ...DEFAULT_DIAGNOSTIC_SEVERITIES, 'syntax-error': 'info' },
      },
    });

    const issues = await runFileDiagnostics(context, false);
    expect(issues[0]).toMatchObject({ code: 'syntax-error', severity: 'info' });
  });

  it('normalizes severity overrides and ignores invalid values', () => {
    const config = normalizeDiagnosticsConfig({
      severity: {
        'syntax-error': 'warning',
        'unresolved-import': 'bogus',
        'unknown-rule': 'error',
      },
    });

    expect(config.severity['syntax-error']).toBe('warning');
    expect(config.severity['unresolved-import']).toBe('info');
    expect(config.severity['unknown-rule']).toBeUndefined();
  });

  it('reports unindexed files unless the file is excluded', async () => {
    const missing = makeContext({ index: { getFile: () => undefined } });
    const issues = await runFileDiagnostics(missing, true);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'unindexed-file', severity: 'info' });

    const excluded = makeContext({
      index: { getFile: () => undefined, isIgnored: () => true },
    });
    expect(await runFileDiagnostics(excluded, true)).toEqual([]);
  });

  it('reports unresolved includes at the directive range', async () => {
    const calls: Array<[string, string, boolean]> = [];
    const context = makeContext({
      directives: {
        includes: [
          {
            name: 'missing.h',
            quoted: true,
            line: 2,
            character: 10,
            endLine: 2,
            endCharacter: 21,
          },
        ],
      },
      index: {
        resolveInclude: async (filePath, name, quoted) => {
          calls.push([filePath, name, quoted]);
          return { found: false, indexed: false, via: 'none' };
        },
      },
    });

    const issues = await runFileDiagnostics(context, true);
    expect(calls).toEqual([['/ws/a.cpp', 'missing.h', true]]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'unresolved-include',
      severity: 'warning',
      line: 2,
      character: 10,
      endCharacter: 21,
    });
  });

  it('ignores angle includes because compiler system paths are unknown', async () => {
    let calls = 0;
    const context = makeContext({
      directives: {
        includes: [
          {
            name: 'stdio.h',
            quoted: false,
            line: 0,
            character: 10,
            endLine: 0,
            endCharacter: 18,
          },
        ],
      },
      index: {
        resolveInclude: async () => {
          calls++;
          return { found: false, indexed: false, via: 'none' };
        },
      },
    });

    expect(await runFileDiagnostics(context, true)).toEqual([]);
    expect(calls).toBe(0);
  });

  it('does not report include/import rules while the current file is unindexed', async () => {
    const context = makeContext({
      index: { getFile: () => undefined },
      directives: {
        includes: [
          { name: 'missing.h', quoted: true, line: 0, character: 0, endLine: 0, endCharacter: 1 },
        ],
        imports: [
          { name: 'missing.module', line: 1, character: 0, endLine: 1, endCharacter: 1 },
        ],
      },
    });

    const issues = await runFileDiagnostics(context, true);
    expect(issues.map((issue) => issue.code)).toEqual(['unindexed-file']);
  });

  it('only checks project module imports and reports missing ones as info', async () => {
    const context = makeContext({
      directives: {
        imports: [
          { name: 'std', line: 0, character: 0, endLine: 0, endCharacter: 1 },
          { name: '<vector>', line: 1, character: 0, endLine: 1, endCharacter: 1 },
          { name: 'demo:part', line: 2, character: 0, endLine: 2, endCharacter: 1 },
          { name: 'demo', line: 3, character: 0, endLine: 3, endCharacter: 1 },
          { name: 'fmt', line: 4, character: 0, endLine: 4, endCharacter: 1 },
        ],
      },
      index: {
        hasModule: (name) => name === 'demo',
      },
    });

    const issues = await runFileDiagnostics(context, true);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'unresolved-import',
      severity: 'info',
      line: 4,
      data: { name: 'fmt' },
    });
  });

  it('skips index rules when includeIndexRules is false', async () => {
    const context = makeContext({
      directives: {
        includes: [
          { name: 'missing.h', quoted: true, line: 0, character: 0, endLine: 0, endCharacter: 1 },
        ],
      },
      index: {
        resolveInclude: async () => ({ found: false, indexed: false, via: 'none' }),
      },
    });

    expect(await runFileDiagnostics(context, false)).toEqual([]);
  });

  it('truncates issues at maxPerFile and appends a marker', async () => {
    const context = makeContext({
      snapshotDiagnostics: [
        { line: 0, character: 0, endLine: 0, endCharacter: 1, message: 'e1' },
        { line: 1, character: 0, endLine: 1, endCharacter: 1, message: 'e2' },
        { line: 2, character: 0, endLine: 2, endCharacter: 1, message: 'e3' },
      ],
      config: { maxPerFile: 2 },
    });

    const issues = await runFileDiagnostics(context, false);
    expect(issues).toHaveLength(3);
    expect(issues.at(-1)?.code).toBe('diagnostics-truncated');
  });

  it('returns nothing when diagnostics are disabled', async () => {
    const context = makeContext({ config: { enabled: false } });
    expect(await runFileDiagnostics(context, true)).toEqual([]);
  });
});

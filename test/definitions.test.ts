/**
 * @file 定义候选筛选测试：覆盖自身跳过、作用域与模块接口优先。
 * Definition candidate tests for self skipping, scope narrowing, and module preference.
 *
 * 职责 / Responsibilities:
 * - 验证 `.cpp` 实现优先跳 `.cppm` 而不是本地重复声明。
 *
 * 边界 / Boundaries:
 * - 不依赖 vscode；候选由测试构造。
 */

import { describe, expect, it } from 'vitest';
import { containsLocation, selectDefinitionCandidates } from '../src/core/definitions';
import type { SymbolRecord } from '../src/core/types';

/** 构造符号记录 / Build a symbol record. */
function record(overrides: Partial<SymbolRecord> & Pick<SymbolRecord, 'id' | 'uri' | 'kind' | 'scope'>): SymbolRecord {
  return {
    fileId: 1,
    name: 'findById',
    qualifiedName: 'View::findById',
    role: 'declaration',
    line: 1,
    character: 0,
    endLine: 1,
    endCharacter: 8,
    rangeEndLine: 1,
    rangeEndCharacter: 8,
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

describe('selectDefinitionCandidates', () => {
  const cppUri = 'file:///view.cpp';
  const self = record({
    id: 1,
    uri: cppUri,
    kind: 'function',
    scope: 'View',
    role: 'definition',
    line: 10,
  });
  const localDeclaration = record({
    id: 2,
    uri: cppUri,
    kind: 'method',
    scope: 'View',
    role: 'declaration',
    line: 2,
  });
  const moduleDeclaration = record({
    id: 3,
    uri: 'file:///view.cppm',
    kind: 'method',
    scope: 'ui::View',
    role: 'declaration',
    line: 3,
  });
  const otherModuleDeclaration = record({
    id: 4,
    uri: 'file:///other.cppm',
    kind: 'method',
    scope: 'other::View',
    role: 'declaration',
    line: 3,
  });

  it('prefers a module interface declaration over a local duplicate', () => {
    const selected = selectDefinitionCandidates(
      [self, localDeclaration, moduleDeclaration],
      self,
      cppUri,
    );
    expect(selected.map((candidate) => candidate.id)).toEqual([3]);
  });

  it('narrows candidates by the self symbol scope', () => {
    const namespacedSelf = { ...self, id: 5, scope: 'ui::View' };
    const selected = selectDefinitionCandidates(
      [namespacedSelf, moduleDeclaration, otherModuleDeclaration],
      namespacedSelf,
      cppUri,
    );
    expect(selected.map((candidate) => candidate.id)).toEqual([3]);
  });

  it('prefers candidates from the same C++20 module', () => {
    const moduleSelf = { ...self, id: 6, moduleName: 'kwik.element.button' };
    const sameModule = {
      ...moduleDeclaration,
      id: 7,
      moduleName: 'kwik.element.button',
    };
    const otherModule = {
      ...otherModuleDeclaration,
      id: 8,
      moduleName: 'kwik.other.element',
    };
    const selected = selectDefinitionCandidates(
      [moduleSelf, otherModule, sameModule],
      moduleSelf,
      cppUri,
    );
    expect(selected.map((candidate) => candidate.id)).toEqual([7]);
  });

  it('keeps a local declaration when no other file has one', () => {
    const selected = selectDefinitionCandidates([self, localDeclaration], self, cppUri);
    expect(selected.map((candidate) => candidate.id)).toEqual([2]);
  });

  it('leaves call-site candidates unchanged', () => {
    const selected = selectDefinitionCandidates([self, localDeclaration], undefined, cppUri);
    expect(selected.map((candidate) => candidate.id)).toEqual([1, 2]);
  });

  it('drops static symbols declared in other files', () => {
    const otherStatic = record({
      id: 30,
      uri: 'file:///other.cpp',
      kind: 'function',
      scope: '',
      role: 'definition',
      fileLocal: true,
    });
    const global = record({
      id: 31,
      uri: 'file:///global.cpp',
      kind: 'function',
      scope: '',
      role: 'definition',
    });

    const selected = selectDefinitionCandidates([otherStatic, global], undefined, cppUri);
    expect(selected.map((candidate) => candidate.id)).toEqual([31]);
  });

  it('does not jump from a type definition to its forward declaration', () => {
    const definition = record({
      id: 10,
      uri: 'file:///forward.hpp',
      kind: 'class',
      scope: '',
      role: 'definition',
    });
    const forward = record({
      id: 11,
      uri: 'file:///other.hpp',
      kind: 'class',
      scope: '',
      role: 'declaration',
    });
    const selected = selectDefinitionCandidates([definition, forward], definition, 'file:///forward.hpp');
    expect(selected).toEqual([]);
  });

  it('detects the symbol under a cursor inside the identifier', () => {
    const declaration = record({
      id: 20,
      uri: cppUri,
      kind: 'method',
      scope: 'View',
      role: 'declaration',
      line: 4,
      character: 9,
      endLine: 4,
      endCharacter: 18,
    });
    expect(containsLocation(declaration, cppUri, 4, 12)).toBe(true);
    expect(containsLocation(declaration, cppUri, 4, 18)).toBe(false);
    expect(containsLocation(declaration, cppUri, 5, 12)).toBe(false);
  });
});

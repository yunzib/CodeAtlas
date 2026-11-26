/**
 * @file include / module 解析测试：覆盖头文件跳转、模块名跳转与后台补索引。
 * Include/module resolution tests for headers, module names, and background indexing.
 *
 * 职责 / Responsibilities:
 * - 验证 `#include` 能解析到 includePaths/相对路径目标。
 * - 验证 `import`/`module` 能解析到模块接口或实现对端。
 * - 验证未索引头文件会先返回位置、再后台补索引。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code；使用临时工作区与真实 WASM。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IndexerService } from '../src/core/indexer';
import type { IndexConfig } from '../src/core/types';
import { canonicalFileUri } from '../src/core/uri';
import { createTempDir, createWasmDir } from './helpers';

let wasmDir: string;
let workspace: string;
let indexer: IndexerService;

const config: IndexConfig = {
  exclude: [],
  maxFileSizeKB: 1024,
  includePaths: ['include'],
  defines: [],
  maxCandidates: 100,
  parseWorkersThread: 1,
};

const MODULE_CPPM = `export module demo.core;

export class Demo {
public:
  void run();
};
`;

const MODULE_CPP = `module demo.core;

void Demo::run() {}
`;

const MAIN_CPP = `module;

#include "quickjs.h"

export module demo.app;

import demo.core;
`;

beforeAll(async () => {
  wasmDir = await createWasmDir();
  workspace = await createTempDir('codeatlas-resolve-');
  await fs.mkdir(path.join(workspace, 'modules'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'include'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'vendor'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'modules', 'demo.cppm'), MODULE_CPPM);
  await fs.writeFile(path.join(workspace, 'src', 'demo.cpp'), MODULE_CPP);
  await fs.writeFile(path.join(workspace, 'src', 'main.cpp'), MAIN_CPP);
  await fs.writeFile(path.join(workspace, 'include', 'quickjs.h'), 'int js_value;\n');
  await fs.writeFile(path.join(workspace, 'vendor', 'vendor.h'), 'int vendor_symbol;\n');

  indexer = new IndexerService({
    folders: [workspace],
    cacheDir: path.join(workspace, '.cache'),
    wasmDir,
    config,
  });
  await indexer.init();
  await indexer.startFullIndex();
});

afterAll(async () => {
  await indexer?.dispose();
  await fs.rm(workspace, { recursive: true, force: true });
  await fs.rm(wasmDir, { recursive: true, force: true });
});

describe('include and module resolution', () => {
  it('resolves an included header through includePaths', async () => {
    const target = await indexer.resolveInclude(
      path.join(workspace, 'src', 'main.cpp'),
      'quickjs.h',
      false,
    );
    expect(target).toEqual({
      uri: canonicalFileUri(path.join(workspace, 'include', 'quickjs.h')),
      line: 0,
      character: 0,
    });
  });

  it('returns detailed include resolution without indexing missing targets', async () => {
    const header = path.join(workspace, 'include', 'new_header.h');
    await fs.writeFile(header, 'int new_header_symbol;\n');

    const result = await indexer.resolveIncludeTarget(
      path.join(workspace, 'src', 'main.cpp'),
      'new_header.h',
      false,
      { indexMissing: false, scanFallback: false },
    );
    expect(result).toMatchObject({ found: true, indexed: false, via: 'candidate' });
    expect(result.location?.uri).toBe(canonicalFileUri(header));

    // 诊断模式不能触发后台索引。
    await indexer.waitForIdle();
    expect(indexer.getFileRecord(canonicalFileUri(header))).toBeUndefined();
  });

  it('reports a missing include without scanning the workspace', async () => {
    const result = await indexer.resolveIncludeTarget(
      path.join(workspace, 'src', 'main.cpp'),
      'definitely_missing_xyz.h',
      true,
      { indexMissing: false, scanFallback: false },
    );
    expect(result).toEqual({ found: false, indexed: false, via: 'none' });
  });

  it('resolves a quoted relative header and indexes it in the background', async () => {
    const target = await indexer.resolveInclude(
      path.join(workspace, 'src', 'main.cpp'),
      '../vendor/vendor.h',
      true,
    );
    expect(target?.uri).toBe(canonicalFileUri(path.join(workspace, 'vendor', 'vendor.h')));

    // resolveInclude 不阻塞索引；等待队列后头文件符号应可查询。
    await indexer.waitForIdle();
    expect(indexer.getSymbolsByFile(target!.uri).some((symbol) => symbol.name === 'vendor_symbol')).toBe(
      true,
    );
  });

  it('finds a quoted include by file name when include paths do not cover it', async () => {
    const thirdParty = path.join(workspace, 'third_party', 'quickjs');
    await fs.mkdir(thirdParty, { recursive: true });
    await fs.writeFile(path.join(thirdParty, 'quickjs_late.h'), 'int quickjs_late_symbol;\n');

    const target = await indexer.resolveInclude(
      path.join(workspace, 'src', 'main.cpp'),
      'quickjs_late.h',
      true,
    );
    expect(target?.uri).toBe(canonicalFileUri(path.join(thirdParty, 'quickjs_late.h')));

    await indexer.waitForIdle();
    expect(
      indexer.getSymbolsByFile(target!.uri).some((symbol) => symbol.name === 'quickjs_late_symbol'),
    ).toBe(true);
  });

  it('resolves imports and module declarations to another module file', async () => {
    const cppmUri = canonicalFileUri(path.join(workspace, 'modules', 'demo.cppm'));
    const cppPath = path.join(workspace, 'src', 'demo.cpp');

    const imported = await indexer.resolveModule('demo.core', cppPath);
    expect(imported?.uri).toBe(cppmUri);

    // 在接口自身点击模块名时，优先跳到对端实现。
    const declared = await indexer.resolveModule('demo.core', path.join(workspace, 'modules', 'demo.cppm'));
    expect(declared?.uri).toBe(canonicalFileUri(cppPath));

    expect(await indexer.resolveModule('std', cppPath)).toBeUndefined();
    expect(await indexer.resolveModule('unknown.module', cppPath)).toBeUndefined();
  });
});

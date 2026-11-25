/**
 * @file URI 规范化测试：覆盖 Windows 盘符编码与大小写。
 * Canonical URI tests covering the Windows drive encoding and casing.
 *
 * 职责 / Responsibilities:
 * - 确保索引与扩展宿主使用同一套 URI 字符串。
 *
 * 边界 / Boundaries:
 * - 不启动 VS Code；只验证 core 的规范化函数。
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalFileUri } from '../src/core/uri';

describe('canonicalFileUri', () => {
  it('matches VS Code drive encoding on Windows', () => {
    if (process.platform !== 'win32') {
      expect(canonicalFileUri('/tmp/a.cpp')).toBe(pathToFileURL('/tmp/a.cpp').href);
      return;
    }

    // VS Code 的 Uri.toString() 是 file:///c%3A/...，索引必须使用同一形式。
    expect(canonicalFileUri('C:\\ws\\a.cpp')).toBe('file:///c%3A/ws/a.cpp');
    expect(canonicalFileUri('c:\\ws\\a.cpp')).toBe('file:///c%3A/ws/a.cpp');
    // Samba 映射网络驱动器：盘符同样小写 + %3A。
    expect(canonicalFileUri('Z:\\repo\\a.cpp')).toBe('file:///z%3A/repo/a.cpp');
  });

  it('keeps UNC paths as file URLs with an authority on Windows', () => {
    if (process.platform !== 'win32') {
      return;
    }
    const unc = '\\\\server\\share\\dir\\a.cpp';
    // UNC 不走盘符编码：file://server/share/dir/a.cpp。
    expect(canonicalFileUri(unc)).toBe(pathToFileURL(unc).href);
    expect(canonicalFileUri(unc)).toBe('file://server/share/dir/a.cpp');
  });

  it('keeps drive casing normalization stable for the same file', () => {
    const upper = canonicalFileUri(path.resolve('C:\\ws\\same.cpp'));
    const lower = canonicalFileUri(path.resolve('c:\\ws\\same.cpp'));
    expect(upper.toLowerCase()).toBe(lower.toLowerCase());
  });
});

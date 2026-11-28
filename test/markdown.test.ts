/**
 * @file Markdown 安全测试：验证源码注释中的图片/链接不会触发远程加载或点击。
 * Markdown safety tests for images/links in source comments.
 *
 * 职责 / Responsibilities:
 * - 覆盖图片、内联链接、引用链接、裸 URL 与代码块保护。
 *
 * 边界 / Boundaries:
 * - 纯文本处理，不依赖 vscode。
 */

import { describe, expect, it } from 'vitest';
import {
  inlineCode,
  safeMarkdownCodeBlock,
  sanitizeMarkdownText,
} from '../src/core/markdown';

describe('sanitizeMarkdownText', () => {
  it('removes image loads and clickable links', () => {
    const output = sanitizeMarkdownText(
      'See ![diagram](https://tracker.example/pixel.png) and ' +
        '[docs](https://example.com/guide) or [run](command:workbench.action.terminal).',
    );

    expect(output).not.toContain('![');
    expect(output).not.toContain('](http');
    expect(output).not.toContain('command:');
    expect(output).toContain('diagram');
    expect(output).toContain('docs');
    expect(output).toContain('`https://example.com/guide`');
  });

  it('neutralizes reference images, reference links, and bare URLs', () => {
    const output = sanitizeMarkdownText(
      '![preview][img] [manual][doc] https://example.com/raw\n' +
        '[img]: https://tracker.example/image.png\n',
    );

    expect(output).not.toContain('![');
    expect(output).not.toContain('][');
    expect(output).not.toContain('tracker.example');
    expect(output).toContain('preview');
    expect(output).toContain('manual');
    expect(output).toContain('`https://example.com/raw`');
  });

  it('preserves inline and fenced code', () => {
    const input = '`![x](https://example.com/x.png)`\n```cpp\n![y](https://example.com/y.png)\n```';
    expect(sanitizeMarkdownText(input)).toBe(input);
  });
});

describe('safeMarkdownCodeBlock', () => {
  it('uses a longer fence when the content contains backticks', () => {
    const output = safeMarkdownCodeBlock('```\ncode', 'cpp');
    expect(output.startsWith('````cpp\n')).toBe(true);
    expect(output.endsWith('````\n\n')).toBe(true);
  });
});

describe('inlineCode', () => {
  it('keeps malformed source text inside a single code span', () => {
    expect(inlineCode('a`b\nc')).toBe("`a'b c`");
  });
});

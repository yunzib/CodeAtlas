/**
 * @file 声明读取：按符号位置有界读取源文件并解析完整声明。
 * Declaration reader that reads a bounded source window for a symbol.
 *
 * 职责 / Responsibilities:
 * - 通过 VS Code 文档 API 打开声明文件，读取符号名所在行前后的有限窗口。
 * - 调用纯函数 `buildDeclarationSnippet()` 提取声明、参数与文档注释。
 * - 按文档版本缓存解析结果，避免 Hover/Signature Help 反复读取同一符号。
 *
 * 边界 / Boundaries:
 * - 只读取文件，不修改文档、不触发索引。
 * - 文件不可读或窗口过大时返回 undefined，调用方回退索引中的签名。
 */

import * as vscode from 'vscode';
import { buildDeclarationSnippet } from '../core/declaration';
import type { DeclarationSnippet } from '../core/declaration';
import type { SymbolRecord } from '../core/types';

/** 符号名行之前读取的行数 / Lines read before the symbol-name line. */
const LOOKBACK_LINES = 20;

/** 符号名行之后读取的行数 / Lines read after the symbol-name line. */
const LOOKAHEAD_LINES = 80;

/** 声明缓存的最大条目数 / Maximum cached declaration snippets. */
const MAX_CACHE_ENTRIES = 128;

/**
 * 声明读取器。
 * Declaration reader.
 */
export class DeclarationReader {
  private readonly cache = new Map<string, DeclarationSnippet | undefined>();

  /**
   * 读取符号的完整声明。
   * Read the full declaration for a symbol.
   *
   * @param record 符号记录 / Symbol record.
   * @returns 声明信息；读取失败时 undefined / Declaration info, or undefined.
   */
  async read(record: SymbolRecord): Promise<DeclarationSnippet | undefined> {
    let document: vscode.TextDocument;
    try {
      document = await vscode.workspace.openTextDocument(vscode.Uri.parse(record.uri));
    } catch {
      return undefined;
    }
    // 未保存文档的行号可能与索引记录不一致，回退到索引签名，避免展示错行声明。
    if (document.isDirty) {
      return undefined;
    }

    const key = `${record.uri}#${document.version}#${record.line}:${record.character}:${record.name}`;
    if (this.cache.has(key)) {
      return this.cache.get(key);
    }

    const startLine = Math.max(0, record.line - LOOKBACK_LINES);
    const endLine = Math.min(document.lineCount, record.line + LOOKAHEAD_LINES);
    const lines: string[] = [];
    for (let line = startLine; line < endLine; line++) {
      lines.push(document.lineAt(line).text);
    }
    const snippet = buildDeclarationSnippet({
      lines,
      anchorIndex: record.line - startLine,
      name: record.name,
      kind: record.kind,
    });

    this.cache.set(key, snippet);
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest) {
        this.cache.delete(oldest);
      }
    }
    return snippet;
  }
}

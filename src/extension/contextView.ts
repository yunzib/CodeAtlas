/**
 * @file 上下文窗口：在侧边只读视图里显示光标处符号的定义片段。
 * Symbol context view that shows the definition snippet of the symbol under the cursor.
 *
 * 职责 / Responsibilities:
 * - 解析光标处标识符，取索引里最匹配的定义。
 * - 读取定义文件并截取上下文，用只读虚拟文档在侧边打开。
 * 边界 / Boundaries:
 * - 不修改文件、不跳走；内容来自磁盘上的已索引文件。
 * - 不解析语法，只按行截取；符号未索引时提示而不报错。
 */

import * as vscode from 'vscode';
import { containsLocation, isSameLocation, selectDefinitionCandidates } from '../core/definitions';
import type { SymbolRecord } from '../core/types';
import { canonicalFileUri } from '../core/uri';
import type { IndexController } from './controller';

/** 虚拟文档 scheme / Virtual document scheme. */
const CONTEXT_SCHEME = 'codeatlas-context';

/** 定义前后保留的行数 / Lines kept before and after the definition. */
const CONTEXT_RADIUS = 12;

/** 片段最大字符数，避免为超长函数复制整份文件 / Snippet size cap. */
const MAX_CONTEXT_CHARS = 8000;

/** 标识符匹配：与定义跳转保持一致 / Identifier pattern shared with go-to-definition. */
const WORD_PATTERN = /[~A-Za-z_][A-Za-z0-9_]*/;

/**
 * 上下文内容提供者。
 * Content provider for readonly context documents.
 */
class SymbolContextContentProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();

  /**
   * 保存并返回一个文档 URI。
   * Store a snippet and return its document URI.
   *
   * @param key 唯一键 / Unique key.
   * @param content 文档内容 / Document content.
   * @returns 可打开的 URI / URI that can be opened.
   */
  set(key: string, content: string): vscode.Uri {
    const uri = vscode.Uri.parse(`${CONTEXT_SCHEME}:${key}`);
    this.contents.set(uri.toString(), content);
    return uri;
  }

  /**
   * 返回文档内容。
   * Provide document content.
   *
   * @param uri 文档 URI / Document URI.
   * @returns 内容；未知 URI 返回空串 / Content, or an empty string.
   */
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }
}

/**
 * 上下文窗口的注册与命令实现。
 * Registration and command implementation for the context view.
 */
export const registerSymbolContext = {
  provider: new SymbolContextContentProvider(),

  /**
   * 注册内容提供者与命令。
   * Register the content provider and command.
   *
   * @param context 扩展上下文 / Extension context.
   * @param controller 索引控制器 / Index controller.
   */
  register(context: vscode.ExtensionContext, controller: IndexController): void {
    const provider = this.provider;
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(CONTEXT_SCHEME, provider),
      vscode.commands.registerCommand('codeatlas.showSymbolContext', () =>
        showSymbolContext(controller, provider),
      ),
    );
  },

  /**
   * 命令入口：为活动编辑器显示上下文。
   * Command entry: show the context for the active editor.
   *
   * @param controller 索引控制器 / Index controller.
   * @returns 命令完成后 resolve / Resolves when the view is open.
   */
  show(controller: IndexController): Promise<void> {
    return showSymbolContext(controller, this.provider);
  },
};

/**
 * 显示光标处符号的定义片段。
 * Show the definition snippet of the symbol under the cursor.
 *
 * @param controller 索引控制器 / Index controller.
 * @param provider 内容提供者 / Content provider.
 * @returns 视图打开后 resolve / Resolves after the view opens.
 */
async function showSymbolContext(
  controller: IndexController,
  provider: SymbolContextContentProvider,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const wordRange = editor.document.getWordRangeAtPosition(
    editor.selection.active,
    WORD_PATTERN,
  );
  if (!wordRange) {
    return;
  }
  const word = editor.document.getText(wordRange);
  const target = await resolveTarget(controller, editor.document, wordRange, word);
  if (!target) {
    void vscode.window.showInformationMessage(
      `CodeAtlas: no indexed definition for "${word}" (index the file first).`,
    );
    return;
  }
  const snippet = await readSnippet(target);
  if (!snippet) {
    void vscode.window.showInformationMessage(
      `CodeAtlas: cannot read the context for "${word}".`,
    );
    return;
  }
  const key = `${Date.now()}-${pathTail(target.uri)}`;
  const uri = provider.set(key, snippet);
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document, {
    viewColumn: vscode.ViewColumn.Beside,
    preview: true,
    preserveFocus: true,
  });
}

/**
 * 选出光标处符号的定义记录。
 * Pick the definition record for the symbol under the cursor.
 *
 * @param controller 索引控制器 / Index controller.
 * @param document 当前文档 / Current document.
 * @param wordRange 标识符范围 / Identifier range.
 * @param word 标识符 / Identifier.
 * @returns 最佳候选；没有时 undefined / Best candidate, or undefined.
 */
async function resolveTarget(
  controller: IndexController,
  document: vscode.TextDocument,
  wordRange: vscode.Range,
  word: string,
): Promise<SymbolRecord | undefined> {
  const records = await controller.findDefinitions(word, document.uri, wordRange.start.line);
  if (records.length === 0) {
    return undefined;
  }
  const currentUri = canonicalFileUri(document.uri.fsPath);
  const self = records.find(
    (record) =>
      isSameLocation(record, currentUri, wordRange.start.line, wordRange.start.character) ||
      containsLocation(record, currentUri, wordRange.start.line, wordRange.start.character),
  );
  return self ?? selectDefinitionCandidates(records, undefined, currentUri)[0] ?? records[0];
}

/**
 * 读取定义附近的代码片段。
 * Read the snippet around a definition.
 *
 * @param record 符号记录 / Symbol record.
 * @returns 带文件头的片段；读取失败时 undefined / Snippet with a header, or undefined.
 */
async function readSnippet(record: SymbolRecord): Promise<string | undefined> {
  let document: vscode.TextDocument;
  try {
    document = await vscode.workspace.openTextDocument(vscode.Uri.parse(record.uri));
  } catch {
    return undefined;
  }
  const startLine = Math.max(0, record.line - CONTEXT_RADIUS);
  const endLine = Math.min(document.lineCount - 1, record.rangeEndLine + CONTEXT_RADIUS);
  const lines: string[] = [];
  for (let line = startLine; line <= endLine; line++) {
    const prefix = line === record.line ? '▶ ' : '  ';
    lines.push(`${prefix}${document.lineAt(line).text}`);
  }
  const header = [
    `// ${record.qualifiedName || record.name} · ${record.kind}`,
    `// ${vscode.workspace.asRelativePath(vscode.Uri.parse(record.uri), false)}:${record.line + 1}`,
    record.signature ? `// ${record.signature}` : '',
    '// CodeAtlas context view (read-only)',
    '',
  ].filter(Boolean);
  return `${header.join('\n')}\n${lines.join('\n')}\n`.slice(0, MAX_CONTEXT_CHARS);
}

/**
 * 取 URI 的尾部作为文档键。
 * Take the URI tail as a document key.
 *
 * @param uri 文件 URI / File URI.
 * @returns 文件名 / File name.
 */
function pathTail(uri: string): string {
  const parts = uri.split('/');
  return parts[parts.length - 1] ?? 'context';
}

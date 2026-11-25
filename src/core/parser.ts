/**
 * @file 解析服务：封装 web-tree-sitter 与 C++ 语法 WASM。
 * Parser service wrapping web-tree-sitter and the C++ grammar WASM.
 *
 * 职责 / Responsibilities:
 * - 加载一次运行时与语法，供索引和语法提示共享。
 * - 暴露最小的 parse/dispose 接口。
 * 边界 / Boundaries:
 * - 不提取符号，不访问数据库，不依赖 vscode。
 */

import { Language, Parser, Tree } from '@willbooster/web-tree-sitter';

/**
 * 解析器所需的 WASM 路径。
 * WASM paths required by the parser.
 *
 * 两个文件必须位于同一目录不受限，但运行时与语法版本必须成对升级：
 * grammar 由特定 web-tree-sitter ABI 编译，混用会加载失败。
 * Runtime and grammar must be upgraded together to keep the ABI compatible.
 */
export interface ParserPaths {
  /** web-tree-sitter 运行时 WASM / web-tree-sitter runtime WASM. */
  runtimeWasm: string;
  /** C++ grammar WASM / C++ grammar WASM. */
  grammarWasm: string;
}

/** C++ 语法解析器 / C++ syntax parser. */
export class CppParser {
  private constructor(
    private readonly parser: Parser,
    private readonly language: Language,
  ) {}

  /**
   * 初始化 Tree-sitter 运行时并加载 C++ 语法。
   * Initialize the Tree-sitter runtime and load the C++ grammar.
   *
   * 只应在 Worker 内调用一次；重复初始化会重复注册全局 WASM 运行时。
   * Call once per worker; repeated init would register the runtime again.
   *
   * @param paths 运行时与语法 WASM 的绝对路径 / Absolute runtime and grammar WASM paths.
   * @returns 可复用的解析器实例 / A reusable parser instance.
   * @throws 当 WASM 缺失、版本不匹配或语法加载失败时抛出 / If WASM loading fails.
   */
  static async create(paths: ParserPaths): Promise<CppParser> {
    await Parser.init({
      // web-tree-sitter 会按固定文件名请求运行时 WASM。
      locateFile: () => paths.runtimeWasm,
    });
    const language = await Language.load(paths.grammarWasm);
    const parser = new Parser();
    parser.setLanguage(language);
    return new CppParser(parser, language);
  }

  /**
   * 创建共享同一份 grammar 的第二个解析器实例。
   * Create a second parser sharing the already-loaded grammar.
   *
   * web-tree-sitter 的 Parser 不是并发安全的：索引解析与交互式语法分析必须各用
   * 一个实例，但 Language 是只读的，可以安全共享，避免重复加载 WASM。
   * Parsers are not reentrant; the read-only Language can be shared.
   *
   * @returns 独立解析器，调用方负责 dispose / Independent parser owned by the caller.
   */
  createSharedInstance(): CppParser {
    const parser = new Parser();
    parser.setLanguage(this.language);
    return new CppParser(parser, this.language);
  }

  /**
   * 解析源码；调用方负责 delete() 返回的树。
   * Parse source text; the caller owns the returned tree and must delete it.
   *
   * Tree 持有 WASM 堆内存，不释放会在长时间索引中持续增长。
   * Trees hold WASM heap memory; leaking them grows memory during long indexing runs.
   *
   * @param source 已解码的 UTF-8 源码 / Decoded UTF-8 source text.
   * @returns 语法树；调用方必须在使用后 `tree.delete()` / Caller must delete it.
   * @throws 当底层解析器返回空树时抛出 / If the parser returns no tree.
   */
  parse(source: string): Tree {
    const tree = this.parser.parse(source);
    if (!tree) {
      throw new Error('Tree-sitter returned no tree');
    }
    return tree;
  }

  /** 释放解析器及其 WASM 资源 / Release the parser and its WASM resources. */
  dispose(): void {
    this.parser.delete();
  }
}

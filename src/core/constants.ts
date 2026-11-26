/**
 * @file 常量：索引 schema、语法版本、文件类型与文件监听 glob。
 * Constants for the index schema, grammar version, supported file types, and watcher glob.
 *
 * 职责 / Responsibilities:
 * - 集中管理会触发索引缓存失效的版本号。
 * - 定义参与索引的源文件扩展名，并派生文件监听 glob。
 * 边界 / Boundaries:
 * - 不包含 I/O 或业务逻辑，不依赖 vscode。
 */

/**
 * 索引 schema/语义版本；修改表结构或提取/排序语义时必须递增。
 * Increment when the schema or extraction/ranking semantics change.
 *
 * 当前没有迁移逻辑：版本不匹配会直接重建空库，因此递增意味着用户需要重新索引。
 * There is no migration yet; a bump forces a full rebuild.
 */
export const SCHEMA_VERSION = 10;

/**
 * 语法版本；升级 grammar WASM 时必须递增。
 * Increment when the grammar WASM changes.
 *
 * 节点类型或字段名可能随 grammar 升级变化，旧索引必须整体失效。
 * Node types/fields may change across grammar upgrades, so old rows must be invalidated.
 */
export const GRAMMAR_VERSION = 'tree-sitter-cpp-44.0.0';

/** 参与索引的源文件扩展名（小写）/ Supported source extensions, lower-case. */
export const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.c++',
  '.h',
  '.hh',
  '.hpp',
  '.hxx',
  '.h++',
  '.ipp',
  '.inl',
  '.tcc',
  '.tpp',
  '.ixx',
  '.cppm',
  '.ccm',
  '.cxxm',
  '.mpp',
  // Device Tree 源文件：由 dts.ts 行级扫描，不经过 C++ grammar。
  '.dts',
  '.dtsi',
]);

/**
 * 文件监听 glob，由扩展名集合派生，避免监听器与扫描器的支持范围不一致。
 * Watcher glob derived from the extension set so watcher and scanner cannot drift.
 *
 * VS Code 的 glob 使用 `{}` 展开；`+` 按字面量处理，可安全出现在扩展名中。
 * VS Code expands `{}`; `+` is treated literally and is safe in extensions.
 */
export const SOURCE_GLOB = `**/*.{${[...SOURCE_EXTENSIONS].map((extension) => extension.slice(1)).join(',')}}`;

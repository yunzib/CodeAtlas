# 阶段一工作日志：共享核心与基础索引链路

- 日期：2026-11-25
- 阶段：一 / Stage 1
- 状态：代码与自动化验收完成；VS Code UI 手动 smoke test 待执行
- 对应验收：仅有源码、无任何构建文件的内核子集上打开即索引，全局搜索与名字跳转可用

## 1. 阶段目标

搭建零配置 C/C++ 符号索引的最小闭环：

1. 扫描工作区中的 C/C++ 源文件，不读取 `compile_commands.json`、CMake、Makefile/Kbuild。
2. 用 Tree-sitter 做语法级符号提取，不依赖编译器前端、LSP 或原生进程。
3. 用 SQLite + FTS5 持久化索引，支持粗筛与候选排序。
4. 在 Worker 中完成解析与索引，主线程只负责注册、转发与 UI。
5. 提供全局符号搜索与名字定义跳转，支持文件保存/删除的增量更新。
6. 条件编译的所有分支都索引，只按条件标记降权。

## 2. 交付内容

### 2.1 工程与构建

- `package.json`：扩展清单、命令、配置项、构建/检查/验收脚本。
- `tsconfig.json`：TypeScript strict 配置。
- `esbuild.mjs`：打包 `extension.js` 与 `indexWorker.js`，复制 WASM 与第三方许可证。
- `vitest.config.mts`：Node 环境、fork 隔离、30 秒超时。
- `.vscodeignore`：仅打包 `dist/`、README、LICENSE 等运行所需文件。
- `scripts/check-comments.mjs`：注释规范自动检查。
- `scripts/acceptance-stage1.mjs`：用打包后的 Worker 做阶段一验收。

### 2.2 核心索引

- `src/core/types.ts`：符号、文件、配置、状态、RPC 共享类型；位置统一 0-based。
- `src/core/constants.ts`：schema/grammar 版本、源文件扩展名、watcher glob。
- `src/core/parser.ts`：加载 web-tree-sitter 与 C++ grammar，供索引链路复用。
- `src/core/extractor.ts`：提取函数、方法、类、结构体、枚举、枚举项、命名空间、宏、变量、字段、类型别名、concept 与 Modules 信息。
- `src/core/scanner.ts`：递归扫描、扩展名过滤、glob 排除、符号链接跳过、大小上限。
- `src/core/store.ts`：SQLite schema、FTS5 外部内容表、触发器、文件级替换、搜索与排序、原子落盘。
- `src/core/indexer.ts`：扫描 → 解析 → 提取 → 写入的串行流水线，增量判定与状态上报。
- `src/core/rpc.ts`：主线程/Worker 类型化 RPC，请求 id、事件推送与错误传播。
- `src/worker/indexWorker.ts`：Worker 入口，初始化门控、状态转发与未捕获异常上报。

### 2.3 扩展集成

- `src/extension.ts`：激活、命令与 Provider 注册。
- `src/extension/controller.ts`：Worker 生命周期、配置变化、文件监听、防抖增量、状态栏。
- `src/extension/providers.ts`：WorkspaceSymbolProvider 与 DefinitionProvider。
- `src/extension/status.ts`：状态栏阶段、进度与 tooltip。
- `src/extension/config.ts`：`codeatlas.*` 设置读取。

### 2.4 测试与文档

- `test/extractor.test.ts`：声明、多声明符、函数指针、类外定义、条件分支、include guard、Modules、错误容忍。
- `test/store.test.ts`：FTS5 前缀搜索、操作符转义、排序、删除、保存重开、版本重建。
- `test/scanner.test.ts`：扩展名、排除 glob、`**`/`*`/`?`、大小上限。
- `test/indexer.test.ts`：首次索引、只重解析脏文件、删除同步、排除目录、强制重扫。
- `test/fixtures/`：内核风格头文件、Modules、contracts、损坏文件、限定名、include guard。
- `README.md`、`LICENSE`、本工作日志。

## 3. 索引流程

```text
activate
  → IndexController.start()
  → new Worker(dist/indexWorker.js)
  → RPC init(folders, cacheDir, wasmDir, config)
  → IndexerService.init()
      → CppParser.create()
      → SqliteStore.open(<workspace>/.vscode/cache/codeatlas/index.db)
      → 后台 fullIndex()
          → scanFolders()
          → 删除已不存在文件
          → 逐文件 size/mtime 判定
          → parse → extractSymbols → upsertFile
          → 每 50 个已解析文件落盘一次
  → status 事件 → 状态栏
```

搜索与定义查询走同一 Worker 的只读 RPC，不进入索引队列，因此首次索引期间也能返回部分结果。

## 4. 存储与排序

### 4.1 Schema

- `meta`：`schema_version`、`grammar_version`、`created_at`。
- `files`：URI、路径、mtime、大小、模块名、符号数、解析错误标记、索引时间。
- `symbols`：名字、限定名、种类、角色、位置、作用域、模块名、条件标记、导出标记、签名、预计算搜索文本。
- `symbols_fts`：FTS5 外部内容表（`content='symbols'`），避免重复存储文本。
- 插入/删除触发器维护 FTS5；删除使用 FTS5 `'delete'` 命令，保证 external content 的 rowid 一致。

### 4.2 搜索

- 用户输入按非字母数字切分，每个词转成 `"token"*` 前缀查询，最多 8 个词。
- 双引号转义，防止 `MATCH` 操作符注入。
- `search_text` 预写入驼峰/下划线拆分结果，弥补 unicode61 不拆标识符的问题。
- 排序：精确同名 → 同文件 → 非条件分支 → bm25（name 权重 10、qualified_name 4、search_text 1）。
- 候选上限在 SQL 内生效，避免把整库符号加载到 JS。
- 定义查询先精确匹配名字，失败后回退到前缀搜索。

### 4.3 增量

- 文件级替换：同一事务内删除旧符号/文件行，再插入新行。
- 只有 `size` 与 `mtime` 同时未变才跳过重解析。
- 文件删除、变为二进制或超过大小上限时，删除旧索引，避免跳转到失效内容。
- 单文件失败只记录错误并继续；扫描失败保留旧索引。
- 全量索引期间在内存增减统计，避免逐文件执行 `COUNT(*)`。

## 5. 条件编译与 Modules

- `#ifdef`/`#if`/`#elif`/`#else` 的所有分支都索引；`conditional` 标记用于降权。
- 不实现“活跃/非活跃宏”判断，不读取构建宏配置。
- 文件级 include guard（顶层 `#ifndef X` 后紧跟 `#define X`）不视为条件分支，guard 宏本身不索引，避免整个头文件被系统性降权。
- C++20 `module_declaration`、`import_declaration`、`export_declaration` 做语法桥接：记录模块名、import 名与导出标记，不建立模块依赖图。
- 宏不套用 namespace/class 作用域，因为预处理宏是全局文本替换。

## 6. Worker 与 RPC

- 消息统一为 `{kind: 'request' | 'response' | 'event'}`，只传结构化克隆数据。
- 主线程为每个请求分配递增 id，Worker 原样回传；崩溃/退出时拒绝所有未完成请求。
- Worker 的 `init` 成功前，搜索请求保持 pending；初始化失败则快速 reject，避免返回空结果。
- 索引任务在单条 Promise 队列上串行执行；Tree-sitter 与 sql.js 都不是并发安全的。
- 状态事件按 100ms 节流；阶段切换与完成事件强制发送。

## 7. 构建与运行时问题

- `fts5-sql-bundle@1.0.2` 固定版本：官方 `sql.js` 默认构建不含 FTS5，实测报 `no such module: fts5`；该包基于 SQLite 3.49.1，FTS5 可用。
- `@willbooster/web-tree-sitter@23.1.0` 与 `@willbooster/tree-sitter-cpp@44.0.0` 必须成对升级。
- esbuild 打包时把 `@willbooster/web-tree-sitter` 别名到官方 CJS 构建：默认 ESM 构建中的 `createRequire(import.meta.url)` 在 CJS bundle 中会变成 `undefined`，导致 Worker 启动崩溃。
- WASM 以固定文件名复制到 `dist/wasm/`：`web-tree-sitter.wasm`、`tree-sitter-cpp.wasm`、`sql-wasm.wasm`。
- 第三方许可证复制到 `dist/licenses/` 并打包进 VSIX。

## 8. 验证记录

### 8.1 自动化检查

```text
npm run check
  → tsc --noEmit：通过
  → check:comments：19 个文件通过
  → vitest：4 个测试文件、18 个测试通过
```

### 8.2 打包后 Worker 验收

```text
npm run acceptance:stage1
[acceptance] ready: Ready in ~45 ms (scan ~10 ms, indexed 3)
[acceptance] stats: {"files":3,"symbols":13}
[acceptance] search task_str: task_struct, pid, state
[acceptance] definition task_struct -> .../include/linux/sched.h
[acceptance] PASS: stage-one indexing, search, and navigation
```

验收工作区只包含：

- `include/linux/sched.h`
- `kernel/sched/core.c`
- `arch/x86/kernel/smp.c`

没有 Makefile、CMakeLists.txt、`compile_commands.json` 或任何构建产物。

### 8.3 VSIX

```text
npm run package
→ codeatlas-cpp-0.0.1.vsix
→ 13 个文件，约 1.11 MB
→ dist/extension.js、dist/indexWorker.js、dist/wasm/*、dist/licenses/*、README、LICENSE
```

## 9. 本阶段发现并修复的问题

1. 宏被错误套用 namespace 作用域，产生 `kernel::container_of` 这类不存在的限定名。
2. 类内成员函数声明被标成 `definition`，现改为 `declaration`；内联定义仍由 `function_definition` 处理。
3. `outer::Widget::draw` 因 grammar 右结合嵌套被解析成 `Widget::draw`，现递归拼接作用域并下钻到最内层名字。
4. include guard 把所有头文件符号标记为条件分支，现识别顶层 guard 并跳过 guard 宏。
5. Worker 打包使用 ESM 版 web-tree-sitter，`import.meta.url` 在 CJS 中为 undefined，导致启动崩溃；改为别名到官方 CJS 构建。
6. 全量索引逐文件执行 `COUNT(*)`，大库会退化；改为扫描前取一次统计并在内存增减。
7. watcher glob 与扫描器扩展名集合不一致；改为从 `SOURCE_EXTENSIONS` 派生。
8. Worker 初始化前到达的搜索请求可能返回空结果；改为 pending 门控，初始化失败快速 reject。
9. 索引库位置曾改为扩展存储目录，与构想文档不一致；已恢复为工作区 `.vscode/cache/codeatlas/`。

## 10. 已知限制与风险

- 纯语法级：不展开宏、不做重载解析、模板实例化或类型推导。
- L1 配置项 `includePaths`、`defines` 仅透传，尚未参与解析或排序。
- 阶段一未提供大纲、语法提示、调用层级；这些属于阶段二及以后。
- 多根工作区暂用第一个根目录存放索引库。
- 搜索请求在 Worker 侧不可取消，取消只在主线程丢弃结果。
- Worker 崩溃后不会自动重启，需要重载窗口或重新触发索引；后续阶段应补自动恢复。
- include guard 识别仅覆盖顶层 `#ifndef X`/`#define X` 形式。
- FTS5 依赖第三方 SQLite 构建，升级前必须重跑搜索与持久化测试。
- 未在真实 VS Code 窗口中对 Linux 内核子集做人工 UI 验收；自动化验收已覆盖打包后 Worker 的完整链路。

## 11. 下一阶段入口

阶段二目标：诊断、悬停、补全、语义高亮、折叠；文件/模块树与符号分组。

进入阶段二前建议：

1. 在 VS Code 中安装 VSIX，用一个真实内核子集完成一次人工 smoke test。
2. 确认阶段一状态栏、搜索、跳转与增量更新的实际体验。
3. 再开始语法提示与侧边栏，避免在未验证的 UI 体验上继续叠加功能。

---
name: CodeAtlas C++ 开发 / Development
description: 开发、修改或评审 CodeAtlas C++（零配置 Source Insight 式 C/C++ 符号索引 VS Code 插件）时使用；包含架构红线、模块边界、TypeScript 代码规范、技术验证项、路线图与验收标准。Use when developing, modifying, or reviewing CodeAtlas C++, a zero-config Source Insight-style C/C++ symbol index VS Code extension.
---

# CodeAtlas C++ 开发指南 / Development Guide

## 定位 / Positioning

零配置、安装即用的 VS Code 插件：不依赖编译器前端和构建系统，用 Tree-sitter 做语法级解析、SQLite 做持久化全局符号索引，为 C/C++（尤其是 Linux 内核级代码库）提供全局符号搜索、跨文件导航和语法提示，并识别 C++20 Modules 与 C++26 新语法。

A zero-config, install-and-use VS Code extension. It relies on Tree-sitter for syntax-level parsing and SQLite for a persistent global symbol index instead of a compiler frontend or build system. It provides global symbol search, cross-file navigation, and syntax assistance for C/C++ codebases, especially Linux-kernel-scale trees, and recognizes C++20 Modules and C++26 syntax.

对外表述：不是 clangd 的替代品，而是代码阅读场景的补充；不承诺编译器级语义、类型推导和重载决议。

External positioning: a complement to clangd for code reading, not a replacement. Compiler-grade semantics, type deduction, and overload resolution are explicitly out of scope.

## 开始任务前 / Before You Start

1. 读 `项目构想.md`，它是需求与架构决策的唯一来源。
   Read `项目构想.md`; it is the single source of truth for requirements and architecture decisions.
2. `compile_commands.json` / CMake 支持已从范围中移除；构想文档第 3.2 节与末尾附录的相关讨论仅作历史记录，不得据此重新引入 L2。本 skill 记录的范围裁剪优先于文档旧内容。
   `compile_commands.json` / CMake support has been removed from scope. The related discussion in Section 3.2 and the closing appendix of the concept document is historical; do not reintroduce L2 from it. Scope decisions recorded in this skill override stale document text.
3. 阶段一实现已存在；开工前先读 `docs/stage-1-worklog.md` 与相关源码，不要假设目录或 API 与旧描述一致。
   Stage 1 is implemented; read `docs/stage-1-worklog.md` and the code first. Do not assume the tree matches older descriptions.
4. 跨阶段、引入新依赖、改变架构决策前，先向用户确认，不要自行扩大范围。
   Ask the user before crossing roadmap stages, adding dependencies, or changing architecture decisions. Do not expand scope unilaterally.

## 架构红线 / Architecture Red Lines

1. **零配置默认 / Zero-config by default** — Never read or require build-system outputs (`compile_commands.json`, CMake, Makefile/Kbuild), external tools (bear/compiledb, clangd), or sidecar processes.
   不读取、不要求任何构建系统产物（`compile_commands.json`、CMake、Makefile/Kbuild）、外部工具（bear/compiledb、clangd）或独立进程。在仅有源码的 Linux 内核树上打开文件夹，索引与跳转必须可用。

2. **编译上下文只来自源码与用户配置 / Compile context comes only from source and user config** — L0 source heuristics (default) and L1 explicit user config. No build-system parsing and no active-branch inference.
   编译上下文只有两层：L0 纯源码启发式（默认）、L1 用户显式配置。不解析构建系统，不读取 `compile_commands.json`，不推断活跃分支。L1 缺失时核心功能不得降级，不得报错或阻塞索引。

3. **单一 VSIX、平台无关 / Single platform-independent VSIX** — No native binaries, sidecar processes, or LSP/JSON-RPC by default. Any native dependency requires explicit user approval.
   默认不引入原生二进制、独立进程、LSP/JSON-RPC。任何原生依赖都必须先获得用户批准。

4. **不做编译器级语义 / No compiler-grade semantics** — Tree-sitter only. No macro expansion, template instantiation, overload resolution, or type deduction.
   只用 Tree-sitter 语法树；不实现宏展开、模板实例化、重载决议、类型推导。跳转给出候选排序，不假装唯一精确。

5. **解析服务唯一 / One parse service** — Indexing and syntax features share one parser and one syntax-tree cache.
   索引与语法提示共享同一个解析服务和语法树缓存；任何模块不得自行加载或调用 Tree-sitter。

6. **SymbolStore 唯一 / One SymbolStore** — All providers, tree views, and webviews query the same SymbolStore interface.
   所有 Provider、TreeView、Webview 通过同一 SymbolStore 接口查询；面板层不得重复实现索引逻辑。

7. **Worker 隔离 / Worker isolation** — Parsing, indexing, and SQLite I/O run in `worker_threads` (extension host), not browser Web Workers. The main thread only registers, forwards, and renders UI.
   解析、索引、SQLite 读写放在 `worker_threads`（扩展宿主环境，不是浏览器 Web Worker）；主线程只做注册、转发和 UI。

8. **索引层粗筛，视图层精排 / Filter in the index, rank in the view** — Filtering happens in SQLite/FTS5. Never load all symbols into the webview or keep them in extension-host memory. The candidate set must have a hard cap (value TBD; the cap itself is mandatory).
   过滤在 SQLite/FTS5 完成；严禁把全量符号送进 Webview 或长期驻留扩展宿主内存。候选集必须有上限（数值待定，但上限本身是红线）。

9. **持久化 + 增量 / Persistent + incremental** — Persist the index and reopen it on restart; reparse only dirty files. Any index-schema or grammar-version change must invalidate the old cache.
   索引落盘，重启直接打开；只重解析脏文件。索引 schema 或语法版本变化时必须使旧缓存失效。

10. **条件编译全分支索引 / Index all conditional branches** — Without macro state, index every branch and mark it `conditional`; never pretend to know the active branch. Active/inactive macro marking is out of scope.
    没有宏状态时，所有分支符号都索引并标记 `conditional`，不猜测活跃分支。不实现“活跃/非活跃宏标记”；条件分支统一参与排序并降权。

11. **Modules 只做语法桥接 / Syntax-level Modules bridge** — Map `.cppm` export module/import and exported symbols; never parse or generate compiler BMI.
    提取 `.cppm` 的 export module/import 与导出符号映射；不解析、不生成编译器 BMI。

12. **优雅降级 / Graceful degradation** — Parse failures, encoding errors, and unresolved includes are logged and skipped; they must never abort the global index.
    单文件解析失败、编码异常、引用缺失都只记录并跳过，不得中断全局索引。

## 模块边界 / Module Boundaries

| 层 / Layer | 负责 / Owns | 禁止 / Must not |
|---|---|---|
| 适配层 / Adapter | Provider 注册、命令、状态栏、配置、生命周期 / Provider registration, commands, status bar, config, lifecycle | 解析、索引、SQL 逻辑 / Parsing, indexing, SQL |
| 共享核心 / Core | 解析服务、文档管理、SQLite、文件监听与调度、Worker 协议 / Parser, documents, SQLite, watcher/scheduler, worker protocol | 依赖 `vscode` UI API / Depend on `vscode` UI APIs |
| 源码上下文 / Source context | L0 `#include` 启发式（默认）、L1 用户配置、包含路径与宏 / L0 include heuristics (default), L1 user config, include paths and defines | 读取 `compile_commands.json`/CMake/Makefile/Kbuild；阻塞默认索引 / Read build outputs or block default indexing |
| 索引 / Indexer | 符号提取、模块依赖图、增量索引、SymbolStore / Symbol extraction, module graph, incremental indexing, SymbolStore | UI 与面板逻辑 / UI and panel logic |
| 语法提示 / Syntax | 诊断、悬停、补全、语义高亮、折叠 / Diagnostics, hover, completion, semantic tokens, folding | 自建解析器或独立语法树 / Own parser or separate trees |
| 面板 / Panels | TreeView、Webview 全局搜索 / Tree views, webview search | 直接访问数据库或重复索引 / Direct DB access or duplicate indexing |

## 建议目录 / Suggested Layout

以下为建议，阶段一脚手架时与用户确认后再定。
This is a proposal; confirm it with the user when scaffolding Stage 1.

```text
src/
  extension/   # 激活、Provider、命令、状态栏 / activation, providers, commands, status bar
  core/        # 解析、文档、数据库、监听调度、Worker 协议 / parser, docs, DB, watcher, protocol
  indexer/     # 符号提取、模块图、SymbolStore / extraction, module graph, SymbolStore
  syntax/      # 诊断、悬停、补全、语义高亮、折叠 / diagnostics, hover, completion, tokens, folding
  panels/      # TreeView、Webview / tree views, webview
  shared/      # 类型、日志、配置 / types, logging, config
  worker/      # Worker 入口 / worker entry
wasm/          # 固定版本的 Tree-sitter/SQLite WASM 与许可证 / pinned WASM and licenses
test/fixtures/ # 小型 C/C++ 与内核片段 / small C/C++ and kernel excerpts
```

## 技术选型 / Technology Choices

| 关注点 / Concern | 选择 / Choice | 状态与注意事项 / Status & notes |
|---|---|---|
| 语言 / Language | TypeScript | 已定 / Decided. Strict mode required. |
| 语法解析 / Parser | `@willbooster/tree-sitter-cpp` | v44.0.0 自带 `tree-sitter-cpp.wasm`（约 1.76 MB）/ ships the WASM. Its peer is `@willbooster/web-tree-sitter@^23.1.0`; do not mix with official `web-tree-sitter@0.27.x` unless ABI compatibility is verified. |
| 编译信息 / Build info | 不读取 / Not read | 已定 / Decided: no `compile_commands.json`, CMake, Makefile/Kbuild, or active-branch inference. |
| 持久化 / Persistence | SQLite WASM | 待 spike / Spike pending: verify FTS5 is compiled in and how the DB is persisted from a Node worker. Browser OPFS/IndexedDB VFS does not apply. |
| 搜索 / Search | SQLite FTS5 | 待 spike / Spike pending: C++ identifier tokenization (`_`, `::`). Prefer a normalized search column instead of feeding raw symbol names to the tokenizer. |
| 隔离 / Isolation | `worker_threads` | Typed, versioned, cancellable, backpressured messages / 消息协议需类型化、带版本、可取消、有背压. |
| 构建 / Build | esbuild（建议 / proposed） | 脚手架阶段确认 / Confirm when scaffolding. |
| 测试 / Tests | Vitest（建议 / proposed） | 脚手架阶段确认 / Confirm when scaffolding. |
| 分发 / Distribution | 单一 VSIX / Single VSIX | Ship WASM assets pinned, with licenses / WASM 资产随包分发，固定版本并保留许可证. |

## 必须先做的技术验证 / Required Spikes

在写大规模实现前完成以下 spike，结论写入 `docs/spikes/` 或构想文档。
Complete these spikes before large-scale implementation. Record results in `docs/spikes/` or the concept document.

1. **语法覆盖 / Grammar coverage** — 用目标 WASM 解析 C++20 modules、`.cppm`、C++26 contracts/reflection 样例，确认节点类型与 query 可用。
   Parse C++20 modules, `.cppm`, and C++26 contracts/reflection samples with the target WASM; verify node types and queries.
2. **FTS5 与分词 / FTS5 and tokenization** — 验证所选 SQLite WASM 含 FTS5；用 `task_struct`、`foo::bar`、`container_of` 验证搜索命中与排序。
   Verify the chosen SQLite WASM includes FTS5; test hit rate and ranking with `task_struct`, `foo::bar`, and `container_of`.
3. **落盘策略 / Persistence strategy** — 验证批量事务吞吐、重启打开时间、数据库体积；评估整库导出是否可接受，必要时改用自定义 VFS 或增量快照。
   Measure batch-write throughput, reopen time, and DB size. Evaluate whether full-database export is acceptable; otherwise use a custom VFS or incremental snapshots.
4. **打包 / Packaging** — 验证 WASM、Worker、Webview 资源在 VSIX 中的路径解析，Windows/Linux 均可用。
   Verify WASM, worker, and webview asset resolution inside the VSIX on both Windows and Linux.
5. **规模 / Scale** — 在 Linux 内核子集上测首次索引、增量索引、候选查询延迟与内存上限。
   Measure first index, incremental index, candidate-query latency, and memory ceiling on a Linux kernel subset.

未验证前，不要围绕假设写大量代码。
Do not build large amounts of code around unverified assumptions.

## 路线图与验收 / Roadmap & Acceptance

| 阶段 / Stage | 内容 / Scope | 验收 / Acceptance |
|---|---|---|
| 一 / 1 | 共享核心、Tree-sitter 解析、SQLite 持久化、符号提取、增量索引、WorkspaceSymbol/Definition / Core, parser, persistence, extraction, incremental indexing, providers | 仅有源码、无任何构建文件的内核子集上打开即索引，搜索与跳转可用 / Indexing starts on open on a source-only kernel subset with no build files; search and navigation work |
| 二 / 2 | 诊断、悬停、补全、语义高亮、折叠；文件/模块树、符号分组 / Syntax features and tree views | 打开单文件即有语法提示；侧边栏可浏览 / Syntax assistance on a single file; sidebar browsing works |
| 三 / 3 | L1 用户配置；Webview 全局搜索 / L1 user config; webview search | L1 配置生效；无构建文件时搜索输入即响应 / L1 config takes effect; responsive search without build files |
| 四 / 4 | `.cppm` 模块映射与 import 图；C++26 高亮/折叠/悬停 / Module mapping and C++26 features | `import foo;` 后可按模块导出补全；新语法正确高亮 / Module-export completion after import; correct highlighting |
| 五（可选）/ 5 (optional) | 调用关系、轻量作用域消歧 / Call graph, lightweight scope disambiguation | 调用视图可用；成员跳转准确率提升且未引入类型系统 / Call view works; member navigation improves without a type system |

不跳过阶段验收。用户明确要求调整顺序时，先说明对依赖和验收的影响。
Do not skip stage acceptance. If the user explicitly reorders stages, explain the impact on dependencies and acceptance first.

## 代码规范（必须遵守）/ Code Standards (Mandatory)

### 注释 / Comments

1. **每个源文件必须有文件头注释 / Every source file must start with a file-header comment.**
   文件头至少包含：文件用途、主要职责、边界与注意事项。模板如下 / The header must state the file's purpose, main responsibilities, and boundaries/notes:

   ```ts
   /**
    * @file Symbol extractor.
    * 符号提取器：把 Tree-sitter 语法树转换为 SymbolRecord。
    *
    * 职责 / Responsibilities:
    * - 遍历函数、类、结构体、枚举、宏、命名空间、变量声明。
    * - 记录名字、种类、位置、作用域、模块名与条件分支标记。
    *
    * 边界 / Boundaries:
    * - 不访问数据库，不依赖 vscode，不执行宏展开。
    */
   ```

2. **所有导出符号必须有文档注释 / Every exported symbol must have a doc comment.**
   函数、类、接口、类型、常量都要说明用途、参数、返回值、异常和副作用；参数或返回值无意义时也要说明其约定。没有文档注释的导出符号视为未完成。
   Functions, classes, interfaces, types, and constants must document purpose, parameters, return values, thrown errors, and side effects. An exported symbol without a doc comment is incomplete.

3. **非显然逻辑必须解释“为什么” / Non-obvious logic must explain why.**
   重点包括 Tree-sitter query、候选排序、增量编辑、SQL/FTS5、Worker 协议、并发与取消逻辑。不要用注释复述代码本身。
   Focus on Tree-sitter queries, candidate ranking, incremental edits, SQL/FTS5, worker protocol, and concurrency/cancellation. Do not restate what the code already says.

4. **注释必须与代码同步 / Comments must stay in sync.**
   修改行为时同步更新相关注释；删除过期或被注释掉的代码。禁止提交与实现矛盾的注释。
   Update comments in the same change that alters behavior. Remove stale or commented-out code. Never commit comments that contradict the implementation.

5. **注释语言 / Comment language** — 中文为主，专有名词、协议字段和标准术语保留英文；同一文件内保持一致。
   Chinese is the default, with English kept for proper nouns, protocol fields, and standard terms. Keep one language consistent within a file.

### 类型与依赖 / Types & Dependencies

6. **TypeScript 严格模式 / TypeScript strict mode** — 禁止在模块边界使用 `any`；外部输入用 `unknown` 并显式收窄。
   No `any` at module boundaries. Use `unknown` for external input and narrow explicitly.

7. **依赖方向单向 / One-way dependency direction** — `core`、`indexer`、`syntax` 不得导入 `vscode`；只有 `extension` 与 `panels` 接触 VS Code API。
   `core`, `indexer`, and `syntax` must not import `vscode`; only `extension` and `panels` touch VS Code APIs.

8. **Worker 协议 / Worker protocol** — 消息类型化、带协议版本、支持取消与背压；禁止裸 `postMessage` 字符串。
   Typed, versioned messages with cancellation and backpressure. No bare string `postMessage`.

### 数据与健壮性 / Data & Robustness

9. **数据库版本化 / Versioned database** — schema 带版本号与迁移；语法/WASM 版本变化时使缓存失效。
   The schema carries a version and migrations. Grammar/WASM changes invalidate the cache.

10. **健壮性清单 / Robustness checklist** — 编码探测、BOM、CRLF、符号链接、超大生成文件、二进制探测、排除目录、多根工作区、删除/重命名、关闭时取消。
    Encoding detection, BOM, CRLF, symlinks, huge generated files, binary detection, excluded directories, multi-root workspaces, deletes/renames, and cancellation on shutdown.

11. **测试 / Tests** — 夹具覆盖宏与 `#ifdef` 双分支、命名空间、模板、`.cppm`、contracts/reflection、GBK/CRLF/BOM、语法错误文件；增量测试必须断言只有脏文件被重解析。
    Fixtures cover macros and both `#ifdef` branches, namespaces, templates, `.cppm`, contracts/reflection, GBK/CRLF/BOM, and syntactically broken files. Incremental tests must assert that only dirty files are reparsed.

12. **Webview 安全 / Webview security** — 使用 CSP，不加载远程资源，校验消息来源。
    Use CSP, load no remote resources, and validate message origins.

13. **依赖审批 / Dependency approval** — 不擅自新增运行时依赖；禁止原生模块，除非用户批准。
    Do not add runtime dependencies unilaterally. Native modules are forbidden unless the user approves them.

## 性能与规模原则 / Performance & Scale

- 构想文档中 SourceLook 的“693 万符号、0.78 秒加载”是参考上限，不是本项目承诺。
  The “6.93M symbols, 0.78s load” SourceLook figure is a reference ceiling, not a project promise.
- 优化前先与用户定义基准数据集和指标；不用纯合成数据代替内核子集。
  Define the benchmark dataset and metrics with the user before optimizing. Do not substitute synthetic data for a kernel subset.
- 任何“把全量符号读进内存再过滤”的实现都违反红线。
  Any implementation that loads all symbols into memory before filtering violates the red lines.
- 性能改动前后必须用同一数据集报告：索引吞吐、候选查询 p50/p95、数据库体积、重启打开时间、峰值内存。
  For every performance change, report the same dataset's index throughput, candidate-query p50/p95, DB size, reopen time, and peak memory.

## 文档与决策 / Documentation & Decisions

- 架构决策变更：先提议并获得用户同意，再同步更新 `项目构想.md` 和本 skill。
  For architecture changes, propose first and get user approval, then update `项目构想.md` and this skill together.
- spike 结论、基准数据、协议/schema 细节放 `docs/`；SKILL.md 保持精简，必要时拆到 `references/`。
  Put spike results, benchmarks, and protocol/schema details in `docs/`. Keep SKILL.md concise and split details into `references/` when needed.
- **每个阶段结束后必须写工作日志**：`docs/stage-N-worklog.md`，记录目标、交付、关键决策、验证结果、修复的问题、已知限制与下一阶段入口。未写日志视为该阶段未完成。
  Every completed stage requires `docs/stage-N-worklog.md` covering goals, deliverables, decisions, verification, fixes, limitations, and next-stage entry. A stage without a log is incomplete.
- 正式项目名尚未确定（构想文档第 8 节）；发布标识（publisher、extension id、命令前缀）等用户确认后再定。
  The official project name is undecided (concept document, Section 8). Wait for user confirmation before fixing publisher, extension ID, or command prefixes.

## 待用户确认 / Open Questions

- 正式名称与 UI 语言 / Official name and UI language.
- 是否现在开始阶段一脚手架，以及构建/测试/包管理器选型 / Whether to scaffold Stage 1 now, and build/test/package-manager choices.
- 索引数据库位置：按构想文档实现为 `<workspace>/.vscode/cache/codeatlas/`；多根工作区与 `.gitignore` 策略仍需确认 / Index DB location follows the concept doc; multi-root and `.gitignore` policy still need confirmation.
- L1 配置的载体与格式（`.vscode/cppindex.json` 还是插件设置）/ L1 config carrier and format (`.vscode/cppindex.json` vs extension settings).
- 候选集上限、跳转延迟目标、基准数据集 / Candidate cap, navigation latency targets, benchmark dataset.
- 是否接受 `docs/spikes/` 与 `docs/decisions/` 目录约定 / Whether to adopt `docs/spikes/` and `docs/decisions/`.

## 变更记录 / Changelog

- 2026-11-25：根据 `项目构想.md` 初稿创建；确认单 skill、中英双语、TypeScript，并加入强制注释规范。
  Initial draft from `项目构想.md`; single skill, bilingual, TypeScript, mandatory comment standards.
- 2026-11-25：移除 `compile_commands.json`/CMake 解析与活跃宏标记；编译上下文仅保留 L0 启发式与 L1 用户配置。
  Removed `compile_commands.json`/CMake parsing and active-macro marking; compile context keeps only L0 heuristics and L1 user config.
- 2026-11-25：阶段一实现完成并通过打包后 Worker 验收；新增 `docs/stage-1-worklog.md` 与“每阶段写工作日志”规则。
  Stage 1 implemented and verified through the packaged worker; added the stage-1 worklog and the per-stage worklog rule.
- 2026-11-25：阶段二实现完成：诊断、悬停、补全、语义高亮、折叠、大纲、模块/文件/种类侧边栏与单文件模式；记录 `docs/stage-2-worklog.md`。
  Stage 2 implemented: diagnostics, hover, completion, semantic tokens, folding, outline, module/file/kind sidebar, and single-file mode; logged in `docs/stage-2-worklog.md`.
- 2026-11-25：阶段三实现完成：L1 includePaths/defines、conditions 排序分、Webview 全局搜索；记录 `docs/stage-3-worklog.md`。
  Stage 3 implemented: L1 includePaths/defines, conditional ranking score, and Webview global search; logged in `docs/stage-3-worklog.md`.
- 2026-11-25：阶段四实现完成：模块表/import 图、模块导出补全、侧边栏 Imports/Exports、C++26 contract/reflection/splice 高亮与悬停；记录 `docs/stage-4-worklog.md`。
  Stage 4 implemented: module/import graph, module-export completion, sidebar Imports/Exports, and C++26 syntax support; logged in `docs/stage-4-worklog.md`.

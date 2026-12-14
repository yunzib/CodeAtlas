---
name: codeatlas-cpp
description: 开发、修改或评审 CodeAtlas C++（零配置 Source Insight 风格 C/C++ 符号索引 VS Code 扩展）时使用；包含架构红线、源码分层、索引流水线、SQLite/FTS5 与 Worker 约定、定义排序规则、配置语义、测试验收与打包发布流程。Use when developing, modifying, or reviewing CodeAtlas C++, a zero-config Source Insight-style C/C++ symbol index VS Code extension.
---

# CodeAtlas C++ 开发指南

## 定位

零配置、安装即用的 VS Code 扩展：不读取编译器前端和构建系统，用 Tree-sitter 做语法级解析、SQLite + FTS5 做持久化全局索引，为 C/C++（尤其是 Linux 内核级代码库）提供全局符号搜索、跨文件导航和语法提示，并识别 C++20 Modules 与 C++26 新语法。

对外表述：**不是 clangd 的替代品**，而是代码阅读场景的补充；不承诺编译器级语义、类型推导和重载决议。

## 当前状态（0.1.41）

- 索引触发：手动全量索引 + 打开/修改文件时的增量索引；**不做启动自动全量索引**。
- 扫描/索引可分开控制：`Scan + Index`、`Scan Only`、`Index Existing Files`、`Scan + Index Current File`。
- 扫描白名单：`.c/.cc/.cpp/.cxx/.c++`、`.h/.hh/.hpp/.hxx/.h++`、`.ipp/.inl/.tcc/.tpp`、`.ixx/.cppm/.ccm/.cxxm/.mpp`、`.dts/.dtsi`；不含 `.s/.S` 汇编与二进制/镜像/压缩包。默认排除 `.git/.svn/.hg` 任意层级、`node_modules/build/out/dist/cmake-build-*/bazel-*/.cache/.vscode/.vs/.idea`。`Scan + Index`/`Scan Only` 应用 `exclude`，单文件与增量索引只检查扩展名；完整规则见 README 2.2.1。
- 全量索引：扫描 → 增量判定（mtime/size）→ 批量解析/写库；默认启用解析 Worker 池 `parseWorkersThread=1`。
- 索引 Worker 非预期退出：按 1/2/3 秒退避自动重启；60 秒内超过 3 次停止并提示重载窗口。
- 扫描清单：`scan-manifest.json` 缓存在索引目录，供“仅索引已有文件”跳过目录遍历。
- 存储：schema 10；优先 `node:sqlite`（磁盘库/WAL），不可用时回退 sql.js；FTS5 搜索。新库不建 `idx_symbols_qualified`（无查询使用）；老库保留该索引，不 DROP、不迁移。
- 导航：精确同名定义跳转、`#include` / `import` / `module` 跳转、模块对端、file-local、include 亲和度、局部变量优先、成员类型收窄、同子树亲和；Shift+F12 按需引用（调用与取地址）。
- 标准库：`include` 条目可用 `{ path, scan:false }` 只解析不扫描；F12 索引未命中时走 include/import 闭包兜底（默认 2 层，模块 import +1）；`modules` 映射 `std`/`std.compat` 到工具链模块源。
- 搜索：Webview 支持种类/模块/目录过滤（SQL 内完成）、按种类/模块/目录分组、每页 200 条 Load More、当前文件/当前作用域优先开关；Ctrl/Cmd+T 传活动编辑器上下文；引用 includer 按路径稳定排序。输入/过滤变化不自动查询，Search 或 Enter 才发请求；状态显示总耗时并拆分 `queue`/`worker`，慢查询写 Output。Explorer 右键文件夹可 `CodeAtlas: Search Symbols in Folder` 带入路径过滤。
- 侧边栏：`Symbols` 只显示当前文件，按种类分组；先查 `GROUP BY kind` 计数，展开分类每页 100 条，`Load more` 继续；`Modules` 保留 imports/exports 并分页；不再 `listFiles()` 拉全工作区文件表。
- 目录文本搜索：`CodeAtlas: Search Text in Folder` 使用独立 `textSearchWorker`，按字面量扫描 C/C++/DTS 内容，支持大小写/整词、上下文、取消与结果跳转；不读 SQLite，索引关闭时可用；扫描阶段显示目录/文件发现进度，完成后显示 scan/read/queue 耗时。
- 语法：诊断、悬停（完整声明/文档注释/宏声明）、Signature Help、补全、语义高亮、折叠、大纲；C++20 Modules 与 C++26 contract/reflection/splice。
- 提示：`syntax.calls` 提供调用点/实参范围；Signature Help 最多 3 个索引候选，未闭合调用由文本扫描兜底；include/import Hover 只读解析路径与索引状态；`codeatlas.syntax.semanticHighlighting` 可关闭语义高亮。
- 补全：当前文档局部变量/参数、`obj.`/`ptr->` 轻量成员、`import` 模块名、include 路径、关键字与可选片段、模块导出与全局符号；按来源分组并用有限模糊匹配；`codeatlas.completion.snippets` 默认关闭。
- 诊断：L1 语法错误实时；L2 保存后检查未索引文件、未解析 include/import；规则可开关、可调严重级别；健康度汇总解析错误文件、未解析 import 与重复模块接口（只写 Output/QuickPick，不刷 Problems）。
- 方言：自动识别 Linux 内核 / U-Boot 源码树，解析前把透明宏按等长遮掉；其他 C/C++ 不经过遮罩。
- 配置：`include`/`includePaths`（工作区外 include 根，字符串默认扫描，`{path,scan:false}` 只解析）、`modules`（模块名→模块源）、`resolveDepth`（F12 兜底深度）、`exclude`（工作区内剪枝）、`defines`、`cacheDir`、`parseWorkersThread`、`dialect`/`transparentMacros`/`arch`、`diagnostics.*`、`syntax.semanticHighlighting`、`completion.snippets`。
- 远程：Samba 映射盘、UNC、Remote-SSH/WSL/Dev Containers（`extensionKind: workspace`）。
- 测试基线：29 个测试文件、246 个测试；`acceptance:stage1..8` 全绿。
- 打包：`dist/pack/codeatlas-cpp-<version>.vsix`，每次只保留最新。

## 仓库与命令

```text
src/core/      解析、提取、扫描、模块、SQLite/FTS5、排序、URI、Worker RPC
src/core/diagnostics/  问题模型、规则注册表、syntax/unindexed/include/import 规则
src/core/dialect/      透明宏词表、遮罩器、源码树探测、方言解析器
src/core/locals.ts     参数/局部变量收集、可见性、成员类型提示（纯语法）
src/core/completion.ts 补全模糊匹配、关键字与可选片段（不访问索引/FS）
src/core/references.ts 引用扫描（只收调用与取地址）
src/core/calls.ts      调用层级采集（入边调用者、出边被调用名）
src/core/dts.ts        Device Tree 行级解析：节点、标签、&引用、高亮标记
src/worker/    indexWorker（唯一写库者）、parseWorker（只解析）、textSearchWorker（只读文本搜索）
src/extension/ Provider、命令、状态栏、配置、Webview、符号树、Problems 发布
test/          单元测试与 C/C++ 夹具
scripts/       验收、注释检查、打包
docs/          项目构想、阶段工作日志；task-list.md 为本地忽略文件
```

```bash
npm run check              # typecheck + 注释规范 + 单元测试
npm run acceptance:stage1  # 打包后 Worker：索引/搜索/跳转/方言遮罩
npm run acceptance:stage2  # 语法分析与单文件模式
npm run acceptance:stage3  # L1 配置与搜索响应
npm run acceptance:stage4  # 模块导出/import 图与 C++26
npm run acceptance:stage5  # 诊断规则、开关/严重级别、工作区汇总与未索引文件
npm run acceptance:stage6  # 独立目录文本搜索 Worker
npm run acceptance:stage7  # 调用点、include/module 只读解析
npm run acceptance:stage8  # 成员查询、include 路径补全、当前文件/模块分页
npm run build              # esbuild 生成 dist/
npm run package            # 生成 VSIX 到 dist/pack，只保留最新
```

修改行为后必须同时跑 `npm run check` 与对应 acceptance；打包后用 VSIX 做一次基本启动检查。

## 源码分层

| 层 | 负责 | 禁止 |
|---|---|---|
| `src/extension` | Provider 注册、命令、状态栏、配置、生命周期、Webview | 解析、索引、SQL |
| `src/core` | 解析服务、提取、扫描、Store、排序、URI、Worker 协议 | 导入 `vscode` |
| `src/worker` | 索引 Worker 与解析 Worker 入口 | UI 逻辑 |
| `test` | 单元测试、夹具、验收辅助 | 依赖真实 VS Code 窗口 |

依赖方向单向：`extension → worker → core`。`core` 不依赖 VS Code API。

## 索引流水线

1. `scanner.ts` 扫描工作区与 `scan:true` 的 include 根，应用 `exclude`、大小上限、符号链接跳过与去重；`scan:false` 的根只参与解析。
2. 扫描成功后把文件列表写入 `<cacheDir>/scan-manifest.json`；`Scan Only` 到此为止，不改符号索引。目录不可读或达到深度/文件数上限时标记 `partial`。
3. `indexer.ts` 读取已有文件记录，按 size/mtime 跳过未变化文件；只有完整扫描的 `Scan + Index` 才删除已不存在的文件，partial 扫描跳过清理。
4. 变化文件按批次送入解析：
   - 有 `parseWorkerPath`：`parsePool` 并发解析，每个 Worker 同时一个文件；
   - 无解析池（测试/嵌入）：批量预读，最多 8 文件 / 16 MB，单线程解析；
   - 解析前经 `DialectResolver` 判断是否需要透明宏遮罩；索引主线程、解析 Worker、语法提示三条路径共用同一规则；
   - 写库始终由索引 Worker 顺序执行，SQLite 只有一个写者。
5. 解析结果经 `writeExtraction()` 写文件、符号、include、module 与 FTS 表。
6. 每 60 秒落盘一次；结束进入 `finalizing`：有界 FTS `merge`（256 页，不再全量 `optimize`）→ 强制落盘 → 统计，Output 记录 `finalize: fts/save/stats`。全量索引结束释放解析池，慢于 1 秒的单文件写 `slow file` 日志。

模式边界：

- `Index Existing Files` 优先读扫描清单，缺失时回退 `files` 表；**强制重解析**清单内文件，不遍历目录、不删除清单外记录。
- `Scan + Index Current File` 复用 `indexFile()`：读取当前磁盘内容、解析并补齐模块对端，不触发工作区扫描。
- 清单是缓存：扫描失败不覆盖旧清单；用户停止、目录不可读或达到深度/文件数上限时写入带 `partial` 标记的清单，供 `Index Existing Files` 继续；partial 清单不会触发缺失记录清理。清单过期时新增/删除文件不会自动发现。

模块对端按**模块名**配对，不按文件名；文件名不同也支持。无工作区时从已索引文件推断项目根。

## 存储与查询

- `store.ts` 是唯一 SymbolStore；`schema 10` 包含 `file_local`、符号结束位置、`file_includes`。
- `sqlBackend.ts` 抽象 `SqlBackend`：
  - `NodeSqliteBackend`：`node:sqlite`，磁盘库、WAL、保存时 checkpoint；
  - `SqlJsBackend`：sql.js，整库内存 + `db.export()`；
  - `CODEATLAS_SQL_BACKEND=sqljs` 可强制回退。
- 定义查询只做**大小写敏感精确同名**，禁止 FTS 前缀回退；找不到就返回空。
- 排序在 SQL 与候选选择阶段完成：模块/import → 光标 scope → 语法种类 → 定义优先 → 同文件 → 无条件分支 → defines → 同文件行距；另考虑 file-local 与直接 include 亲和度。
- 搜索候选有硬上限（`codeatlas.search.maxCandidates`，默认 500），不得把全量符号加载到扩展宿主或 Webview。

## 导航规则（改动前先读）

- `canonicalFileUri()` 统一 Windows 盘符与 `%3A` 编码；主线程与 Worker 必须使用同一函数，否则会出现 `.cpp` 跳不到 `.cppm`。
- 命名空间分段、namespace alias、类外方法作用域都参与索引；`kwik::view` 需要能命中嵌套 `view`。
- 源文件中的 `static` / 匿名 namespace 标记为 `fileLocal`；头文件 `static inline` 不标记。其他文件的 file-local 候选必须排除。
- 条件编译所有分支都索引，只按 `conditional` 降权，不推断活跃分支。
- 类/结构体/枚举前向声明标记 `declaration`，不能抢占 `definition`。
- 光标位于实现函数自身时跳过当前符号：`.cpp` 优先回 `.cppm` 声明，`.cppm` 优先回 `.cpp` 定义。
- 同一模块多个文件时，接口（`.cppm/.ixx/.mpp`）与实现按模块名和角色选择，不按文件名硬编码。
- `#include` 解析只依赖源码路径、工作区、include 根（`scan:true` + `scan:false`）与祖先目录；不读取构建系统。候选根还包括 `<root>/include/...`、`<root>/include/uapi/...` 与 `<root>/arch/<arch>/include/...`。
- **include/import 闭包兜底**：索引查询为空时，`findDefinitionInIncludes()` 从当前文档的 `#include` / `import` 出发 BFS；普通根按 `resolveDepth`（默认 2），模块入口 `maxDepth + 1`；普通文件上限 100、含模块 import 上限 300、总字节 8 MB、缓存 2 分钟。只做语法级扫描，不展开宏、不判断 `#if`。
- 闭包命中的选择顺序：作用域匹配的同名符号 → 当前文件/闭包内同名符号 → 文本级强声明（`class`/`struct`/`union`/`enum`/`#define`）→ 弱别名（`using`/`typedef`）。宏包裹导致提取器漏掉 `class vector` 时，文本级查找会跳过注释/字符串。
- **`modules` 映射**：`resolveModule` 先查映射（支持 `std`/`std.compat` 缺省时从兄弟文件推导）；未映射的 `std`/`std.compat` 返回 undefined，其他 `std.*` 继续拦截。映射文件进入 `pinnedModulePaths()`，全量清理不删除。
- **局部变量优先**：F12 先查当前文档语法快照里的参数/局部变量（按块范围判断可见性），命中即跳到声明，不再查询索引。局部符号不进全局库。
- **成员类型收窄**：`p->m` / `p.m` 用 `p` 的声明类型名、`container_of(p, struct T, m)` / `offsetof(T, m)` 用类型参数，作为 `preferredScopes` 软偏好传给 Store；推断错误时仍保留其他同名候选，不得改成硬过滤。
- **同子树亲和**：Store 用当前文件路径的前 4 层目录前缀做排名，区分 `kernel/` 与 `u-boot/`、各 arch；当前文件未索引时跳过该排名。
- **架构提示**：`arch` 配置优先，其次从文件路径 `/arch/<name>/` 推断；只影响 include 解析与后缀兜底排序，不影响索引文件集合。

## 搜索与分页（0.1.33）

- 核心契约：`SearchOptions` 增加 `modules/pathPrefix/offset/preferCurrentFile/preferCurrentScope`；`SearchPage { items, hasMore }`；`SqliteStore.searchPage()` 负责 SQL 内过滤、排序与 `LIMIT ? OFFSET ?`，`search()` 只是返回 `items` 的兼容包装。
- 过滤：kind 走 `s.kind`；module 走 `f.module_name`（空串表示无模块文件）；目录前缀统一 `/`，绝对前缀从头比较，相对前缀按 `/prefix/` 路径段匹配，Windows 下小写。
- 排序：精确同名 → 当前文件/行距离（`preferCurrentFile !== false`）→ 当前 scope（`enclosingScope`，仅 `preferCurrentScope`）→ 条件分支 → bm25 → `s.id ASC`。`s.id` 是分页稳定键，不能删。
- 分页：每页最多 200；Store 一次取 `limit + 1` 计算 `hasMore`；offset 最大 10000；扩展层再用 `codeatlas.search.maxCandidates` 截断总候选。
- `listModules()` 用 `files.module_name GROUP BY` 提供筛选下拉，默认上限 500；不新增 schema/索引。
- Webview：`search` 消息携带 `filters/offset/requestId`；输入/过滤变化只标记 dirty 并递增 requestId，不自动查询，Search 或 Enter 才发送；旧响应直接丢弃；`results` 带 `hasMore/offset/append` 与 `elapsedMs/queueMs/workerMs`；`facets` 提供模块列表；`error` 必须在 UI 显示。
- 上下文：Webview 获得焦点时 `activeTextEditor` 可能为空，`SearchPanel` 保存最后一次有效 URI/行号；`Ctrl/Cmd+T` 由 Provider 传活动编辑器 URI/行。
- 分组：前端按 kind/module/directory 分组，保留扁平索引用于 ↑/↓/Enter；分组计数只代表已加载页。
- 引用/调用：`filesIncluding()` 用 `ORDER BY f.path ASC` 保证 includer 顺序稳定；声明文件仍排第一。
- DTS 侧边栏：`SYMBOL_KIND_ORDER` 必须包含 `dts_node`/`dts_label`；搜索面板与侧边栏共用 `src/extension/symbolKinds.ts`，不要各自维护种类表。

## 侧边栏与搜索性能（0.1.39）

- 侧边栏 `Symbols` 只显示当前活动文件，按 `SYMBOL_KIND_ORDER` 分组；根节点不调用 `listFiles()`。`Modules` 是单独的懒加载入口，只读 `listModules()`，展开模块才查结构。
- 计数与分页：`getSymbolKindCounts(uri)` 用 `GROUP BY kind`；`getSymbolsByFilePage(uri, kind, offset, limit)` 每页 100，`s.line/character/id` 稳定排序；`Load more` 是显式命令，不是滚动事件（TreeView 无 scroll/viewport API）。已加载页缓存在 Provider，切换文件与索引 ready 时失效。
- 模块：`listModules(limit, offset)` 分页；`getModuleStructure(name)` 只返回 imports 与 exportCount，不读模块文件列表；`getModuleExportsPage(name, offset, limit)` 复用 `is_export=1` 且排除 field/method/enumerator。`getModuleInfo()` 保留给旧调用方，树不要用它拉 500 文件/2000 导出。
- 文件夹符号搜索：`codeatlas.searchSymbolsInFolder` 与文本搜索一样挂在 `explorer/context`（`explorerResourceIsFolder`）；`SearchPanel.show(folderUri)` 把目录转成路径前缀，经 `folder` 消息写入 Webview，并聚焦查询框。
- `view/title` 参数陷阱：树视图标题按钮会把当前选中节点作为第一个参数传入（VS Code `TreeViewPane` 的 action runner 使用 `treeView.getSelection()`）。文件夹类命令必须先经过 `folderUriFromCommandArg()`，只接受 `Uri`/`Uri[]`，忽略树节点；否则选中任意符号后 `Search Text in Folder` 会把节点当目录并提前 return，表现为“有时候打不开/点了没反应”。
- 当前文件解析：`Symbols` 优先 `activeTextEditor`；焦点在 Webview 时 `activeTextEditor` 为 `undefined`，从 `visibleTextEditors` 选最后一个受支持文件兜底，并保留仍可见的当前文件。手动刷新会重新同步并 `reveal({expand:true})`，树重新可见时也刷新；状态刷新监听 `ready` 与 `idle`。空计数/缺失文件记录不缓存，Worker 未运行时显示重启入口。
- 耗时观测：`IndexWorkerClient.requestTimed()` 在 RPC 响应里带回 `queueMs`（主线程发送到 Worker handler 开始）与 `workMs`（handler 执行），主线程补 `totalMs`；`SearchPanel` 与 `TextSearchPanel` 分别显示。`queue` 高说明 Worker 被索引/SQL 占用，`worker` 高才是 SQL/FTS/处理慢。慢于 500 ms 的符号查询写 Output。普通请求仍走 `request()`，不携带 timing。
- 决策顺序：先看 `queue`/`worker` 拆分再调 FTS；不要先加独立搜索连接或文件列表缓存。侧边栏已移除 `listFiles()`，文件列表缓存不再是瓶颈；文本搜索的目录枚举目前每次搜索重扫，若 `scanMs` 持续高再考虑按根+exclude 的短期缓存，并处理文件变化失效。

## 目录文本搜索（0.1.34）

- 架构：`src/core/textSearch.ts` 纯 Node 引擎；`src/worker/textSearchWorker.ts` 独立 Worker；`src/extension/textSearchPanel.ts` 独立 Webview。不要塞进 indexWorker，避免长扫描阻塞 SQLite/FTS 与索引落盘。
- 引擎：`scanFolders([root], …)` 枚举 C/C++/DTS 文件（`isSupportedSourceFile`），按路径排序；逐文件 `fs.readFile`，`isProbablyBinary` 跳过二进制，`decodeSource` 处理 UTF-8 BOM；按行做转义后的字面量正则匹配，`caseSensitive` 用 `i` 开关，`wholeWord` 手工检查两侧 `[A-Za-z0-9_]`。
- 位置：`line/character/endCharacter` 都是 0-based UTF-16；预览围绕命中截断并给出 `previewMatchStart`；上下文行只用于展示。
- 上限：20000 文件、1000 条命中、单文件 100 条、上下文 0–5、查询 ≤200；`truncated` 明确标识截断。`shouldStop` 在文件间和行间检查。
- Worker：`textSearch` 维护 `searchId` 取消 token，`cancelTextSearch` 置位；`textSearchProgress` 200ms 节流，带 `phase/directories/filesFound/filesScanned/matches/elapsedMs`。RPC 无 init，索引关闭也能启动；面板用 `requestTimed()` 获取最终排队/执行耗时。
- Webview：目录选择（工作区根/绝对路径/Browse/Explorer 右键）、显式 Search（不按击键扫描）、Aa/整词、Cancel、按文件分组的结果与进度。扫描阶段显示目录/文件发现，读取阶段显示已读文件/命中/耗时；结果带 `scanMs/searchMs/elapsedMs/queueMs`。`requestId` + `searchId` 双保险，旧响应丢弃。
- 边界：仅 UTF-8、仅 C/C++/DTS、字面量单行、不区分注释/字符串（都会命中）、不支持正则/跨行/`.gitignore`/`search.exclude`；不写索引、不改 schema。

## 语法功能边界

| 功能 | 现状 | 边界 |
|---|---|---|
| 悬停 | 签名、限定名、位置、条件标记 | 依赖索引；无类型推导 |
| 补全 | 局部/参数、轻量成员、模块名/导出、include 路径、关键字/片段、全局符号；按来源分组与有限模糊匹配 | 成员类型只取局部声明提示或 `this` 类型，不做重载/模板/宏推导；无自动 import/include 编辑、无 clangd 去重 |
| 语义高亮 | 语法分类，含 C++26 | 与 clangd 可能重叠，暂无开关 |
| 折叠 | 函数/类/命名空间/预处理/注释/requires | 语法级 |
| 大纲 | 索引中的函数/类/字段 | 无局部变量；依赖保存后的索引 |
| 诊断 | L1 实时语法 + L2 保存后索引一致性 | 不是编译诊断；L2 不检查未保存内容；规则可关闭/调级 |

高亮/折叠/L1 诊断解析当前文档（含未保存内容）；补全从当前文档语法树读取局部符号，但成员/模块/全局候选仍依赖索引；悬停/定义/大纲依赖索引；L2 诊断只使用已保存文件与索引。

## 诊断模块（0.1.25）

- 结构：`src/core/diagnostics/types.ts`（问题/规则/配置）、`registry.ts`（规则表、开关、上限）、`rules/*.ts`；`src/extension/diagnostics.ts` 只负责发布 Problems。
- 数据流：文档事件 → `DiagnosticsController` → Worker `diagnostics` RPC → `SyntaxService.analyzeDocument()`（一次解析产出 snapshot + directives）→ registry → `DiagnosticIssue[]`。
- 时机：L1 在打开/修改/保存后 300ms 实时运行；L2 只在文档 clean（打开/保存后）运行；索引 `ready` 后刷新可见文档。
- 首期规则：
  - `syntax-error`（Error）：映射 Tree-sitter ERROR/MISSING；
  - `unindexed-file`（Information）：`getFile(uri)` 为空；排除目录跳过；
  - `unresolved-include`（Warning）：只查双引号 include 的候选路径 + 索引路径后缀；尖括号系统头默认不报；不做工作区扫描、不后台补索引；
  - `unresolved-import`（Information）：只查 `hasModule()`；跳过 `std`、header unit、`:part`。
- 设置：`codeatlas.diagnostics.enabled` / `maxPerFile` / `rules` / `severity`；`enabled=false` 同时关闭 L1+L2 并清空 collection；`exclude` 命中的文件不产生任何诊断。`severity` 在 `normalizeDiagnosticsConfig` 中合并默认值并校验，registry 在规则返回后覆盖 issue 级别；未知规则/非法值忽略。
- 工作区汇总（0.1.35）：`WorkspaceDiagnosticsReport` + `IndexerService.workspaceDiagnostics()`；Store 查询 `parseErrorFiles`、`listUnresolvedImports`（跳过 `std`、分区、已存在模块，按引用文件数排序）、`listDuplicateModuleInterfaces`（只统计 `.cppm/.ixx/.mpp/.ccm/.cxxm`，同模块名 `.cpp` 不算）。列表上限 200/50/50，计数完整。Worker RPC `workspaceDiagnostics`；`CodeAtlas: Show Workspace Diagnostics` 写 Output + QuickPick 跳转，健康度只显示计数。
- 新增规则：在 `rules/` 加纯函数、在 registry 注册、在 package.json 加默认开关与默认级别、在 `test/diagnostics.test.ts` 补 fixture；首期只支持 file scope，工作区级规则进健康度/命令而不是逐条 Problems。
- 禁止：`listFiles()`、全量符号、为诊断触发后台索引、调用 clangd/clang-tidy。

## 提示与签名（0.1.36）

- 调用点：`SyntaxSnapshot.calls` 由 `collectCallSites(tree)` 采集（最多 500 个），复用 `calls.ts` 的 `calleeName`/`calleeScope`；记录参数列表范围与顶层实参范围，注释参数不计。嵌套调用取包含光标的最小参数范围。
- 未闭合调用：`src/core/callContext.ts` 的 `findCallContextAt(text, offset)` 用文本扫描兜底 `foo(` / `foo(a, `，跳过控制语句、字符串与注释；只有 AST 没有调用点时使用。
- 声明文本：`src/core/declaration.ts` 从有界行窗口提取声明起点/终点、参数（含默认值、函数指针名）、`//`/`/** */` 文档注释与 Doxygen `@param`；宏按反斜杠续行，不做展开。函数体/类型体在 `{` 处截断，变量大括号初始化保留到 `;`。
- 文件读取：`src/extension/declarationReader.ts` 用 `openTextDocument` + `lineAt` 只读符号行前后 20/80 行，按 URI+version 缓存 128 条；dirty 文档直接返回 undefined（索引行号可能过期）。
- Hover：先用 `kindsForCursor` 与 `qualifierBeforeCursor` 收敛候选，按位置去重后最多 5 个；优先展示完整声明、文档注释和 `@param` 列表，失败回退 `record.signature`；宏只显示声明。`#include`/header unit/`import`/`module` 在普通标识符查询前处理，指令类型带行内 `start/end`。源码注释经 `sanitizeMarkdownText()` 降噪，`MarkdownString` 显式关闭 `supportHtml`/`isTrusted`，代码块围栏按内容加长。
- include/import Hover：`resolveIncludeInfo` 调 `resolveIncludeTarget(..., {indexMissing:false,scanFallback:false})`；`resolveModuleInfo` 调 `resolveModule(..., {indexMissing:false})` 并检查 store 索引状态；都不触发后台补索引。
- Signature Help：`SyntaxController` 注册 `(`/`,` 触发；有 AST 调用点用 `calls`，否则用 `findCallContextAt`；`findDefinitions(..., ['function','method'])` 最多 3 个候选；展示参数、文档注释与 `@param`，`activeParameter` 由实参位置夹紧。不做重载决议/类型推导；宏、构造、函数指针不显示。
- 语义高亮开关：`codeatlas.syntax.semanticHighlighting`（默认 true）；关闭时 Provider 返回空 token，配置变化通过 `onDidChangeSemanticTokens` 刷新，不影响诊断/Hover/补全。
- 边界：不升 schema、不建参数索引；不实现 Inlay Hints（本轮用户选择先不做）；完整声明依赖按需读取源码，dirty/读取失败时回退。

## 补全（0.1.37）

- 上下文：`includeCompletionAt(linePrefix)`（未闭合 `#include "…"`/`<…>`）、`importCompletionAt(linePrefix)`（未闭合 `import foo`）、`memberCompletionAt(linePrefix)`（`obj.`/`ptr->`）、`moduleScopeAt`（`foo::`）依次分流；已闭合的 include/header-unit/import/module 目标内不提供符号补全。
- 候选：局部变量/参数来自 `SyntaxSnapshot.locals` + `visibleLocalsAt`（当前作用域、声明在光标前、同名取最新）；成员优先 `listMembers(typeName)`（Store 按 `scope` 精确或 `::` 后缀查 `field/method/enumerator`），`this->` 用当前文件包含光标的 class/struct/union，类型未知回退当前文件成员；include 路径由 `IndexerService.includeCompletion` 有界 `readdir` 一层目录；import 模块名用 `listModules`；全局仍走 FTS 前缀。
- 匹配：`matchCompletionScore` 依次为大小写不敏感前缀 > 驼峰/下划线分段前缀 > 子序列 > 单字符编辑/换位；全局符号不做全表模糊。
- 分组：`sortText` 前缀 0 局部、1 成员、2 模块导出、3 模块名、4 include、5 关键字、6 片段、7 全局；同一来源保持稳定顺序。`filterText` 使用实际插入文本。
- 片段：`src/core/completion.ts` 的 `COMPLETION_SNIPPETS`（for/while/switch/namespace/class/struct），由 `codeatlas.completion.snippets` 控制，默认 false；开启后同名关键字被片段去重。
- 边界：include 补全拒绝 `..`、绝对路径与根目录逃逸，最多 32 个根、单目录检查 1000 项、总候选 100；成员不做重载/模板/宏类型推导；不做自动 import/include 的 `additionalTextEdits`，不读取 clangd 结果做跨 Provider 去重；宏参数补全不在本轮。

## 方言遮罩（0.1.26）

- 结构：`src/core/dialect/` 下 `types.ts`（模式与规则）、`presets.ts`（内核/U-Boot 词表）、`mask.ts`（等长遮罩器）、`detect.ts`（源码树探测）、`resolver.ts`（按文件给出查找表）。
- 定位：内核的 `__init`、`__iomem`、`__initdata`、`__aligned(n)` 这类宏展开后只是属性，C++ 语法会把它们当成类型、作用域或名字。遮罩只把已知词表里的名字替换成等长空格，**不是宏展开**：不读宏定义、不求值。
- 隔离：默认 `dialect: auto`，只有文件被判定为内核/U-Boot 源码树才遮罩；其他 C/C++ 原样解析，C++ 里叫 `__init` 的成员不受影响。
- 探测：从文件所在目录向上找同时含 `include/linux/kernel.h` + `include/linux/init.h`（内核）或 `include/command.h` + `include/asm-generic/global_data.h`（U-Boot）的目录；只判断文件是否存在。识别到树根后按路径前缀缓存，同一棵树内不再 stat。
- 预筛：文本不含 `__`（且不含用户追加的词）时直接跳过探测；因此预设词表里的词必须全部含 `__`，新增条目时不要破坏这一点。
- 遮罩器：整词匹配；跳过注释、字符串、原始字符串和预处理指令（含反斜杠续行），`#define __init …` 仍是可跳转的宏；带参数的宏（`call` 类）连同其后配对括号一起遮。0.1.31 起，指令行内开始、跨行结束的块注释按注释处理，不会因注释正文里的撇号让后续宏漏遮。
- 位置：输出与输入等长，行列完全不变；`SyntaxService` 读取标识符文本时仍用原文。
- 通用兜底（对所有文件生效，必须保持很窄）：`qualified_identifier` 的 `::` 为 MISSING 时丢弃假作用域；类型标识符紧贴括号声明符的声明按宏调用跳过；没有返回类型且名字是普通标识符的函数定义跳过；复合字面量里的类型不入库；声明类型位置的结构体定义要下钻。
- 词表维护：不收录类型名（如 `__aligned_u64`）和会声明符号的宏（如 `DEFINE_MUTEX`）；能正常解析、只是产出假符号的语句（`SYSCALL_DEFINE*`、`DEVICE_ATTR_*`）交给提取器兜底，不进词表。

## 调用层级（0.1.29）

- 结构：`src/core/calls.ts`（`collectIncomingCallSites` / `collectOutgoingCallSites`）、`IndexerService.findIncomingCalls()` / `findOutgoingCalls()`、Worker `incomingCalls` / `outgoingCalls` RPC、`CodeAtlasCallHierarchyProvider`。
- 入边：候选文件与引用一致（声明文件 + 直接 includer；file-local 只扫声明文件），按调用者函数分组，`callRanges` 给 VS Code 的 `fromRanges`。只认 `foo(...)`，`obj->m()` 与函数指针不算入边。
- 出边：只扫定义所在文件，按调用行范围过滤；每个名字用 `store.findDefinitions` 解析到声明，解析不到就用调用点本身。`calleeKind` 未解析时按 `function`。
- Provider 不需要自定义 UI：注册 `registerCallHierarchyProvider` 后，右键 `Show Call Hierarchy` 与 `Shift+Alt+H` 由 VS Code 渲染侧边栏树和 Peek 浮层。
- 上限：入边/出边各 100 组，单文件 200 个调用点；不做全量调用图。
- `provideCallHierarchyIncomingCalls` 会按 item 的声明位置再查一次 `fileLocal`，因为 `CallHierarchyItem` 不带该字段。

## 配置语义

- `include` / `includePaths`：工作区**外**额外 include 根；字符串默认 `scan:true`，对象 `{ path, scan:false }` 只解析不扫描。不是工作区内白名单。
- `modules`：模块名 → 模块源文件，相对路径按工作区根解析（多根时取第一个存在的文件）；项目配置覆盖同名 VS Code 设置。映射文件 pinned，全量清理保留。
- `resolveDepth`：F12 include 闭包深度，默认 2，夹紧到 0–3；0 关闭兜底；具名 `import` 为模块源额外加一层。
- `exclude`：工作区内 glob，扫描时剪枝；缩小工作区范围用它。
- `defines`：只做条件分支排序，不做活跃分支判断。
- `cacheDir`：只配置目录，默认 `<workspace>/.vscode/cache/codeatlas/`；相对第一个工作区根目录解析，绝对路径按扩展宿主机器解析。首次使用无标记目录时不能已有 `index.db`/`scan-manifest.json` 等同名缓存文件，插件写入 `.codeatlas-cache` 归属标记；存在同名文件且无标记、或 `index.db` 不是 CodeAtlas 库时拒绝启动并保留原文件。
- `parseWorkersThread`：默认 1；按 `floor(CPU/2)` 与内存一半夹紧；每 Worker 约 80–150 MB，4 GB 机器建议保持 1。
- `diagnostics.enabled` / `maxPerFile` / `rules` / `severity`：L1+L2 总开关、每文件上限（1–500）、逐规则开关与严重级别；修改只重跑可见文档，不触发 reindex/Worker 重启。
- `syntax.semanticHighlighting`：语义 token 开关，默认 true；关闭只影响 Semantic Tokens，不影响诊断/Hover/Signature Help/补全，无需重启 Worker。
- `completion.snippets`：补全片段开关，默认 false；开启只影响片段候选，关键字补全始终可用。
- `dialect`：`auto`（默认）按文件识别内核/U-Boot 源码树；`kernel` / `uboot` 对所有文件强制启用；`none` 关闭预设。非法值回落到 `auto`。
- `arch`：目标架构名，只影响 include 解析与路径排序；留空并从路径推断不出时不做架构偏好。修改只需 `updateConfig`，不触发 reindex。
- `transparentMacros`：用户追加的透明宏，`name` 只遮宏名、`name(...)` 连同括号参数；与预设合并，对所有文件生效。改动后需要重建索引（解析池按配置键重建）。
- 配置只读取第一个工作区根目录；修改后 Worker 自动重启，旧索引目录不迁移。

## 引用与上下文（0.1.28）

- 结构：`src/core/references.ts`（只收调用与取地址）、`Store.filesIncluding()`（按 include 名后缀反查 includer）、`IndexerService.findReferences()`、Worker `references` RPC、`CodeAtlasReferenceProvider`、`src/extension/contextView.ts`。
- 策略：按需扫描，不维护全量引用表。候选 = 声明文件 + 直接 include 该头文件的文件（`file_includes` 只存 include 名，所以按“路径后缀等于 include 名”反查，取最长的 8 个名字）；file-local 符号只扫声明文件。结果上限 200 条。
- 只收两类位置：`call_expression` 的函数位置与 `&foo` 取地址；声明、函数指针赋值、普通传参不计入。每个候选文件复用同一套方言遮罩后再解析。
- Shift+F12 是索引版；`CodeAtlas: Find References (Search)` 仍是文本搜索，但 file-local 符号会把 `filesToInclude` 限定到当前文件。
- 上下文窗口：`codeatlas-context:` 虚拟文档 + 只读侧边视图，按行截取定义前后 12 行并标记定义行；不跳走、不修改文件。

## Device Tree（0.1.28）

- `src/core/dts.ts` 行级扫描（不使用 C++ grammar）：节点 `name@addr {`、标签 `label:`、`&label` 引用、`#include`、折叠与语义标记。
- 符号种类 `dts_node` / `dts_label` 存在 symbols 表里，`kind` 是 TEXT，不需要 schema 升级；根节点路径是 `/`，子节点不出现 `//`。
- 索引：`indexer.indexOne()` 与 `parseWorker` 在扩展名为 `.dts/.dtsi` 时改走 `extractDtsSymbols`；`syntax.ts` 的 `analyzeDocument` 同样分支，避免 C++ grammar 产出大量 ERROR。
- Provider：dts 没有稳定 languageId，定义/悬停/语义高亮/折叠/大纲用路径模式 `**/*.{dts,dtsi}` 注册；补全只给 C/C++。
- 高亮映射：节点名 → `type`，标签 → `namespace`，`&label` → `function`，属性 → `property`；`kindsForCursor` 在 dts 文档里把 `type` 映射到 `['dts_node','dts_label']`、`namespace`/`function` 映射到 `['dts_label']`。
- 边界：不处理预处理器条件、`/delete-node/` 的作用、`&{/path}`；括号不平衡只记 `parseErrors=1`，不产出诊断。

## 远程与 URI
- Windows 盘符路径统一为小写盘符 + `%3A`（如 `file:///z%3A/...`）；UNC 为 `file://server/share/...`。
- Remote-SSH / WSL / Dev Containers：扩展装在远端，远端宿主看到的是远端 `file:` 路径；`extensionKind` 必须是 `workspace`。
- Samba 映射盘可用；索引库建议用 `cacheDir` 放到主机本地盘。
- 只读共享保存失败要提示，索引保留在内存；不得静默丢弃错误。

## 架构红线（必须遵守）

1. 零配置默认：不读取 `compile_commands.json`、CMake、Makefile/Kbuild，不依赖 clangd/bear 等外部工具。
2. 编译上下文只有 L0 源码启发式与 L1 用户配置；L1 缺失时核心功能不得降级。
3. 单一平台无关 VSIX；不引入原生二进制、独立进程、LSP/JSON-RPC，除非用户明确批准。
4. 只用 Tree-sitter；不做宏展开、模板实例化、重载决议、类型推导。透明宏遮罩只把已知词表里的名字替换成等长空格，不属于宏展开。
5. 索引与语法提示共享解析服务；不得各自加载 Tree-sitter。
6. 所有 Provider/TreeView/Webview 通过同一 SymbolStore 查询。
7. 解析、索引、SQLite I/O 在 `worker_threads`；主线程只做注册、转发与渲染。
8. 过滤在 SQLite/FTS5 完成；候选集必须有硬上限，禁止全量符号进 Webview。
9. 索引持久化 + 增量；schema/grammar 变化必须使旧缓存失效。
10. 条件编译全分支索引，只降权不猜测。
11. Modules 只做语法桥接，不生成/解析 BMI。
12. 单文件解析失败、编码异常、引用缺失只记录并跳过，不得中断全局索引。

## 代码规范

- 每个源文件有 `@file` 头注释；导出符号有 JSDoc；有参数/返回值时写 `@param` / `@returns`。
- 注释解释“为什么、约束、边界”，不复述代码；中文为主，术语保留英文。
- TypeScript strict；模块边界不用 `any`，外部输入用 `unknown` 收窄。
- 新增运行时依赖、原生模块、独立进程前必须获得用户批准。
- SQL/schema 改动：升级 schema 版本、更新 store 测试，并确认旧缓存会自动重建。
- Worker RPC 改动：同步 `types.ts` / `rpc.ts` / `indexWorker.ts` / controller，保持消息类型化。
- 排序或导航改动：必须补 `definitions` / `navigation` / `store` 测试，避免“乱跳”回归。

## 已知坑

- Windows `Uri.toString()` 是 `file:///c%3A/...`，Node `pathToFileURL` 是 `file:///C:/...`；不做规范化会导致跳转失效。
- 定义查询加 `COLLATE NOCASE` 或 FTS 前缀回退会造成同名符号乱跳。
- `static` 不区分会导致跨文件误跳；头文件 `static inline` 又要保持可达。
- 状态栏主文本每次更新会重置 `~spin` 动画；动画图标与进度数字必须拆成两个 item。
- `node:sqlite` 在 Node 24 仍是 experimental，必须保留 sql.js 回退并处理 WAL/SHM 文件。
- 扫描是 I/O 密集型：提高并发不提升 CPU；在 SMB 上盲目增加并发可能变慢，调整前先用同一数据集测 `scan finished` 耗时。
- 扫描清单是缓存：写入失败/损坏要回退到 `files` 表；`Index Existing Files` 不能删除清单之外的记录，否则过期清单会误删新索引。
- L2 诊断只在文档 clean 时运行；编辑时 collection 只保留 L1，保存后再恢复 L2，避免未保存文本与索引不一致。
- 标准库 F12 兜底是语法级：不调用编译器、不读构建系统、不展开宏、不判断 `#if`、不读 BMI/`.pcm`；不要把 `scan:false` 根加进全量扫描，否则工具链会把索引撑爆。兜底文件数/字节/缓存上限不要随手放宽。
- 兜底解析不能要求 `isSupportedSourceFile`：libstdc++ 的 `<vector>`、`<cstdio>` 等头文件没有扩展名，过滤掉会直接失效。
- 文本级声明兜底只匹配声明模式并跳过注释/字符串；不要把普通函数调用 `foo(` 加进去，否则会跳到调用点。
- `unresolved-include` 不做工作区文件名扫描，也不触发后台索引；尖括号 include 的系统路径不可知，默认跳过，只对双引号 include 报警。仅靠扫描兜底才能找到的未索引头文件可能误报，用户可关闭该规则。
- 诊断解析必须显式传 `indexMissing:false, scanFallback:false`；不要复用导航默认的 `resolveInclude` 策略。
- VSIX 打包必须排除 `dist/pack/**` 与 `**/*.vsix`，否则安装包会包含自身。
- 索引目录不可写时保存会失败；通过 `onSaveError` 提示，不要让异常吞掉。
- web-tree-sitter 每次取子节点都返回新的包装对象，`child !== other` 永远为真；比较节点要用 `id` 或位置。
- `collectDiagnostics` 只遍历命名子节点，匿名的 MISSING（如缺失的 `::`、`;`）不会报出来；“没有诊断”不等于“没有解析错误”。
- 内核名字后的属性是否留下 ERROR 节点取决于写法：`struct foo x __initdata;` 会，`int x __read_mostly;` 与 `struct foo *p __initdata;` 不会。
- 语法路径只有拿到本地文件路径才能探测源码树；`syntax` RPC 必须带 `path`，非本地文档不遮罩。
- 全量索引会清理扫描范围之外的文件记录（例如工作区外单独打开并索引过的文件），这是既有行为，不是方言模块引入的。
- `SyntaxSnapshot.locals` 只收集函数体内的参数/局部变量；`for` 初始化变量以整条循环语句为可见范围。字段、全局变量与函数内嵌套函数不在其中。
- 参数的类型前缀必须截到参数自己的 `declarator` 之前；用参数节点本身当声明符会得到空类型。
- `container_of` / `offsetof` 的类型提示只解析光标所在的最内层未闭合调用；已闭合或参数不足时返回 undefined，不能报错。
- 引用只扫“声明文件 + 直接 includer”：传递 includer、未被索引的文件、构建系统生成的头文件都不会命中；函数指针赋值与宏展开后的调用不计入。
- dts 的 Provider 用路径模式注册；没有 Devicetree 扩展时编辑器仍按纯文本显示，语义高亮不会叠加。dts 行级扫描不处理预处理器条件、`/delete-node/` 的作用与 `&{/path}` 引用。
- 调用层级按需扫描：入边同引用范围，出边只扫定义文件；不建全量调用图。回调注册（register(foo)）与函数指针调用不会出现在出边里。
- 同子树亲和只在候选真正位于各自子树内时才区分（`kernel/include/...` vs `u-boot/include/...`）。如果内核头文件放在工作区顶层 `include/`，两者前缀相同，仍会退回到行号排序。

## Git 操作规范

- **禁止自动 push**：没有用户在当次对话中的明确许可（如“push”“推送”“同步远程”），不得执行 `git push`，也不得创建远端 tag、PR 或 release。
- 一次授权只对当次操作有效；此前允许过提交/推送、测试通过或版本已打包，都不能推断为后续任务也允许推送。
- 默认只做本地修改；用户明确要求提交时才 `git commit`，默认提交到 `main`，不创建新分支。
- 未经明确要求，不执行 `git reset --hard`、`git rebase`、`git push --force`、`git clean -fdx` 等破坏性操作。
- 提交前检查 `git status` 与 `git diff --check`；只暂存本次相关文件，不提交 `docs/task-list.md`、`.zcode/`、临时测试、缓存或本地日志。
- 推送前再次确认 README/LICENSE 与实现一致、无本地绝对路径/密钥、`dist/pack` 仅最新产物；推送后报告 commit 与远端分支。

## 文档与发布

- 架构决策变更：先与用户确认，再同步更新 `docs/项目构想.md` 与本 skill。
- 每个阶段结束写 `docs/stage-N-worklog.md`；当前阶段的新改动追加到 `docs/stage-4-worklog.md`。
- `docs/task-list.md` 是本地规划文件，不纳入 git；同步远程前确认它仍被忽略。
- 不单独维护 CHANGELOG，发布记录以 git 提交历史为准（提交信息用中文）。
- 版本保持在 `0.1.x`；发布前更新 `package.json` 版本，`npm run package` 后确认 `dist/pack` 只有最新 VSIX。
- 远程仓库：`https://gitcode.com/metarealm/CodeAtlas.git`；vsce 不自动识别 GitCode，打包脚本用 `--baseContentUrl` / `--baseImagesUrl` 重写 README 相对链接。
- 同步远程前检查：README/LICENSE 与实现一致、无本地绝对路径/密钥、`docs/task-list.md` 未入库、`dist/pack` 仅最新产物。

## 变更记录

- 2026-11-25：按 0.1.23 实现重写；移除早期“SQLite WASM 待验证”“阶段一脚手架”等过期描述，补充 `node:sqlite`、解析 Worker、URI 规范化、打包与当前测试基线。
- 2026-11-26：0.1.24 增加扫描/索引独立控制（扫描清单、四种入口）与对应测试；更新流水线边界与清单缓存注意事项。
- 2026-11-26：0.1.25 新增诊断模块（L1 开关 + 未索引/include/import 规则）、诊断设置与 acceptance:stage5；测试基线 17/114；尖括号系统头不参与 unresolved-include。
- 2026-11-26：0.1.26 新增方言遮罩模块（内核/U-Boot 透明宏、源码树探测、`dialect`/`transparentMacros` 配置）与提取器通用兜底；schema 10；测试基线 18/139；stage1 增加方言链路验收。
- 2026-11-27：0.1.27 新增 C 跳转消歧：局部变量优先跳转、成员访问与 container_of/offsetof 类型收窄（`preferredScopes`）、同子树目录亲和、include 候选根与 `arch` 配置；测试基线 19/158；stage1 增加子树与架构解析验收。
- 2026-11-27：0.1.28 新增引用与调用关系（Shift+F12 按需引用、file-local 文本搜索限定、上下文窗口命令）与 dts/dtsi 支持（标签/节点跳转、语义高亮、折叠）；测试基线 21/170。
- 2026-11-27：0.1.29 新增调用层级（CallHierarchyProvider）：入边按调用者分组、出边解析被调用者；测试基线 22/175。
- 2026-11-27：0.1.30 新库不再创建未使用的 `idx_symbols_qualified`（实测 173 MB，无 WHERE/ORDER BY 使用）；老库不 DROP、schema 保持 10；测试基线 22/177。
- 2026-11-27：0.1.31 修复遮罩器跨行指令注释（`#define … /*` 后的撇号导致后续宏漏遮），`__initmv` 加入内核词表；测试基线 22/180。
- 2026-11-27：0.1.32 增加标准库导航：`include` 条目 `{path,scan:false}` 只解析不扫描、`modules` 映射 `std`/`std.compat`、F12 include/import 闭包兜底（深度/文件数/字节/缓存上限、宏包裹声明的文本兜底）；测试基线 23/185；stage1 增加 `<stdio.h>`、`printf`、`std::vector`、`import std` 验收。实测 MinGW-w64 GCC 16.2：`printf` → `stdio.h`，`std::vector` → `bits/stl_vector.h`，`import std` → `bits/std.cc`。
- 2026-11-27：新增 Git 操作规范：没有用户当次明确许可，禁止 push、远端 tag、PR 与 release；一次授权只对当次有效。
- 2026-11-27：0.1.33 搜索/查找体验：`SearchOptions` 过滤/offset、`searchPage` 稳定分页、`listModules` 模块筛选、Webview 种类/模块/目录过滤与分组、每页 200 条 Load More、当前文件/scope 开关、Ctrl/Cmd+T 当前文件优先、引用 includer 路径排序、dts 侧边栏种类修复；测试基线 23/189；不升 schema。
- 2026-11-27：0.1.34 目录文本搜索：独立 textSearchWorker + Webview，C/C++/DTS 字面量单行扫描、大小写/整词、上下文、取消、20000 文件/1000 命中上限；抽取 sourceText 守卫；不读 SQLite、不改 schema，索引关闭可用；新增 acceptance:stage6。
- 2026-11-27：0.1.35 工作区诊断：Store 汇总未解析 import/重复模块接口，`workspaceDiagnostics` RPC + `CodeAtlas: Show Workspace Diagnostics` Output/QuickPick 跳转，健康度显示计数；规则严重级别可配置；不做未解析 include 聚合、错误行分布、Quick Fix 与 L3 lint；测试基线 24/201；不升 schema。
- 2026-11-27：0.1.36 提示与签名：`SyntaxSnapshot.calls` 调用点/实参范围，未闭合调用文本兜底；`declaration.ts` 完整声明/参数/文档注释解析 + `DeclarationReader` 按需读取；Hover 展示完整声明/文档/宏声明与 include/import 路径/索引状态；Signature Help 最多 3 个候选；`codeatlas.syntax.semanticHighlighting` 开关；新增 acceptance:stage7；不升 schema、不做 Inlay Hints。
- 2026-11-27：0.1.37 核心补全：局部/参数、`obj.`/`ptr->` 轻量成员、import 模块名、include 路径、关键字与可选片段、来源分组、有限模糊匹配；`listMembers`/`includeCompletion` Worker RPC；`codeatlas.completion.snippets` 默认 false；不做自动 import/include 编辑、clangd 去重与宏参数补全；新增 acceptance:stage8；不升 schema、测试基线 27/225。
- 2026-11-28：0.1.38 安全加固：cacheDir 归属标记 + 只读探测、partial 扫描跳过缺失清理、sql.js 原子落盘、Worker 崩溃自动重启、源码注释 Markdown 降噪；新增 markdown/rpc/ownership 测试。
- 2026-11-28：0.1.39 侧边栏与搜索性能：`Symbols` 改为当前文件按种类分页（100/页，`Load more`），`Modules` 独立保留 imports/exports 并分页；新增 `symbolKindCounts`/`symbolsByFilePage`/`fileRecord`/`moduleStructure`/`moduleExportsPage` RPC 与 `listModules` offset。符号搜索改为 Search/Enter 触发，状态显示耗时并拆分 RPC `queue/work`；文本搜索显示目录遍历与 scan/read/queue 耗时；Explorer 增加 `Search Symbols in Folder`。`requestTimed()` 只在诊断请求上启用；不升 schema；测试基线 29/246。
- 2026-11-28：0.1.40 修复大索引收尾停顿：`Store.optimize()` 从 FTS5 全量 `optimize` 改为有界 `merge`（256 页）+ `PRAGMA optimize`；新增 `finalizing` 状态、`finalize: fts/save/stats` 与 `index finished` Output 日志、单文件 >1s `slow file` 日志；最终状态增加文件/符号数。全量 500k 符号基准：sql.js optimize 361 ms → 约 2 ms，node:sqlite 321 ms → 约 1 ms。不升 schema。
- 2026-12-13：0.1.41 侧边栏/文本搜索 UI 修复：`view/title` 命令会转发选中树节点，`searchTextInFolder`/`searchSymbolsInFolder` 改为只接受 `Uri`，修复选中符号后 `Search Text in Folder` 打不开或无法聚焦已有面板。`Symbols` 在 `activeTextEditor` 为 `undefined`（Webview 聚焦）时用 `visibleTextEditors` 兜底，手动刷新重新同步并展开当前文件，改用 `createTreeView` 监听可见性，状态刷新补 `idle`，空计数/缺失记录不再负缓存，Worker 未运行显示重启入口。文本搜索 Webview 输入变化即恢复 Search 并作废旧请求；取消 2 秒未生效则终止 Worker 并回传 cancelled。不升 schema；测试基线 29/246。

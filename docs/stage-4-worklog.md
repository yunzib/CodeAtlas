# 阶段四工作日志：模块映射、import 图与 C++26

- 日期：2026-11-25
- 阶段：四 / Stage 4
- 状态：代码与打包后 Worker 验收完成；VS Code UI 人工验收由用户后续安装执行
- 对应验收：`import foo;` 后可按模块导出补全；C++26 语法正确高亮/折叠/悬停

## 1. 阶段目标

1. 建立文件级模块映射：
   - 记录每个 `.cppm` 的模块声明。
   - 记录 `import` 边，形成可浏览的 import 图。
   - 查询模块导出，供补全使用。
2. 在侧边栏展示模块 Imports/Exports。
3. 补齐 C++26 语法支持：
   - contract（`pre`/`post`/`assert`）。
   - reflection（`^^`）。
   - splice（`[: ... :]`）。
   - concept/requires 的折叠。
4. 增加 C++20/26 语法特性的悬停说明。

## 2. 交付内容

### 2.1 模块持久化

- `src/core/types.ts`
  - `FileMeta.imports`：文件 import 的模块名。
  - `ModuleInfo`：模块文件、import 边与导出符号。
- `src/core/store.ts`
  - 新表 `file_imports(file_id, module_name)`，唯一约束与外键级联删除。
  - `SCHEMA_VERSION` 从 2 升到 3。
  - `getModuleExports(moduleNames)`：只返回 `is_export=1` 且排除字段/方法/枚举项的符号。
  - `getModuleInfo(name)`：模块文件、import 列表与导出。
- `src/core/indexer.ts`
  - 提取结果中的 `imports` 写入 `FileMeta`。
  - 暴露 `getModuleExports` / `getModuleInfo`。

### 2.2 模块 RPC 与 Worker

- `src/worker/indexWorker.ts`
  - 新增 `moduleExports`、`moduleInfo` RPC。

### 2.3 模块补全

- `src/core/modules.ts`
  - `parseImportedModules(text)`：提取 `import foo;` / `import demo:part;`，忽略 header import。
  - `moduleScopeAt(linePrefix)`：识别 `demo::` / `demo::Widget::`。
- `src/extension/syntaxProviders.ts`
  - 补全时解析当前文档 import 的模块，查询模块导出。
  - 模块导出优先于普通工作区搜索，并去重。
  - 支持 `::` 触发字符；`demo::` 时按作用域过滤。
  - 模块导出项的 detail 标记为 `module export`。

### 2.4 侧边栏模块视图

`src/extension/symbolTree.ts`：

- 模块节点展开为：
  - `Imports (N)`：import 目标列表。
  - `Exports (N)`：模块导出符号。
  - 文件列表。
- 导出符号可直接点击跳转；import 目标显示为命名空间图标叶节点。

### 2.5 C++26 语法

`src/core/syntax.ts`：

- 语义高亮：
  - `module_name` → namespace。
  - `reflect_expression` 的 `^^` → operator。
  - `splice_expression` 的 `[:` / `:]` → operator。
  - contract 的 `pre` / `post` / `assert` → keyword。
  - `concept_definition` 名字 → type。
- 折叠：
  - `requirement_seq` 加入可折叠节点，requires 块可折叠。
- 悬停：
  - `SyntaxSnapshot.features` 记录 C++20 module/import、C++20 concept、C++26 contract/reflection/splice 的范围、标题与说明。
  - 无符号命中时，Hover Provider 回退到语法特性说明。

### 2.6 测试与验收

- `test/modules.test.ts`：import 提取（含 header/partition）与 `::` 作用域。
- `test/store.test.ts`：模块导出过滤、import 边、模块文件信息。
- `test/syntax.test.ts`：C++26 语义标记、特性列表、requires 折叠。
- `scripts/acceptance-stage4.mjs`：两个模块单元的导出/import 与 C++26 快照验收。

## 3. 关键设计决策

| 决策 | 原因 |
|---|---|
| import 边单独建表 | 模块图查询不需要反序列化 JSON；外键级联删除简化增量删除 |
| 模块导出过滤字段/方法/枚举项 | 模块作用域补全只需要可直接引用的模块级名字，字段/成员不属于模块 API |
| 补全先查 import 模块导出 | 满足“import 后补全”，同时保留普通前缀搜索作为兜底 |
| 语法特性写入快照 | Hover 不需要为每次悬停额外解析；与语义标记共享一次分析 |
| C++26 只做语法级 | 不求值 contract、不执行 reflection/splice，遵守“近似但全局”的定位 |
| schema 升到 3 | 新表需要重建；继续沿用版本不匹配重建空库的策略 |

## 4. 验证记录

### 4.1 自动化检查

```text
npm run check
  → tsc --noEmit：通过
  → check:comments：26 个文件通过
  → vitest：6 个测试文件、30 个测试通过
```

### 4.2 打包后 Worker 验收

```text
npm run acceptance:stage4
[acceptance4] files: 2
[acceptance4] demo.core exports: Widget, compute, demo
[acceptance4] demo.core imports: helper
[acceptance4] syntax features: C++20 module, C++20 import, C++26 contract, C++26 reflection, C++26 splice, C++20 concept
[acceptance4] PASS: module exports/import graph and C++26 features
```

覆盖：

- `export module demo.core;` 与 `import helper;` 被持久化。
- 非 export 的 `internal` 不进入模块导出。
- 字段 `id` 与方法不进入模块导出补全候选。
- contract/reflection/splice/concept/module/import 特性均生成悬停范围。

### 4.3 VSIX

```text
npm run package
→ codeatlas-cpp-0.0.1.vsix
→ 13 个文件，约 1.12 MB
→ dist/extension.js 29.6 KB
→ dist/indexWorker.js 133.7 KB
```

## 5. 修复的问题

1. import 正则最初不支持模块分区 `demo:part` 的单冒号；已扩展并补测试。
2. 模块导出曾包含字段 `id` 与方法；已在 SQL 查询中过滤字段/方法/枚举项。
3. 验收用例把 `internal` 放在 `export namespace` 内，语义上它确实被导出；已把非导出函数移到 namespace 外。
4. C++26 `^^` / `[:` 若直接标记整个表达式会吞掉内部类型/标识符；改为只标记运算符边界并继续遍历子节点。

## 6. 已知限制与风险

- import 图是文件级直达边；不支持传递闭包、反向依赖或模块分区实例化。
- 模块补全不解析 `export { ... }` 重命名、`export using` 或宏生成的导出。
- 模块导出过滤字段/方法/枚举项是阶段四的简化规则。
- C++26 contract/reflection/splice 只做语法高亮与说明，不求值。
- schema 3 升级会触发一次全量重建。
- 模块补全的 UI 行为（触发时机、排序）未在真实 VS Code 窗口中人工验收。
- 侧边栏模块 Exports/Imports 每次展开都会请求 Worker；大模块可能有可感知延迟。

## 7. 下一阶段入口

阶段五为可选：调用关系与轻量作用域消歧。

建议先做：

1. 用户安装 VSIX，验证模块补全、侧边栏 Imports/Exports 与 C++26 高亮/悬停。
2. 确认模块导出补全在真实 `.cppm` 工程中的噪声水平。
3. 再决定是否实现调用边提取与成员跳转消歧。

## 8. 后续可用性修复（0.1.1）

- Activity Bar 增加 CodeAtlas 独立入口，避免与 Explorer 目录树混在一起。
- 搜索面板改为在右侧编辑组（`ViewColumn.Beside`）打开。
- 新增 `CodeAtlas: Move Symbols to Right Side`：调用 VS Code 原生移动视图命令，用户在目标列表选择 `Secondary Side Bar`。
- VS Code 不允许扩展直接把视图声明到 Secondary Side Bar；布局移动后由 VS Code 持久化。
- 版本从 `0.0.1` 升到 `0.1.0`，再升到 `0.1.1`，避免同版本 VSIX 不覆盖旧安装。
- 0.1.2：前向声明改为 `declaration`；`findDefinitions` 定义优先于同文件声明；DefinitionProvider 只返回最佳候选，避免 Ctrl+Click 弹出选择框。索引版本升到 4，旧缓存自动重建。
- 0.1.3：DefinitionProvider 先用语义标记限定符号种类（基类名只匹配类型，变量名只匹配变量），避免同名变量抢占父类；`findDefinitions` 支持 `kinds` 过滤且不再回退到跨种类前缀搜索。
- 0.1.4：新增 `.vscode/codeatlas.json` 项目配置（include/exclude/includePaths/defines），文件变化自动重建索引；函数/变量上下文补充宏回退；修复无法跳转到宏式函数定义的问题。
- 0.1.5：扩大默认排除目录；新增 `CodeAtlas: Create Project Config` 一键生成配置模板（不自动覆盖），明确空 include/ exclude 的默认语义。
- 0.1.6：DefinitionProvider 跳过光标所在的同一符号，修复从 `.cpp` 的 `Class::method()` 实现跳回自身、无法跳到 `.cppm` 类内声明的问题。
- 0.1.7：定义查询加入光标前的限定作用域（`Button::` / `ui::Button::`），作用域后缀匹配并优先精确作用域；类外定义合并外层 namespace，修复同名方法跳到其他类实现的问题。
- 0.1.8：用光标所在定义自身的完整 scope 再收敛候选，修复 namespace 内 `Button::method()` 与其他 namespace 同名类混淆。索引版本升到 5，旧缓存自动重建。
- 0.1.9：修复指针返回函数声明 `View *findById(...)` 被误判为变量的问题；`pointer_declarator → function_declarator` 现在继续下钻，函数指针变量仍保持变量。索引版本升到 6，双向跳转恢复。
- 0.1.10：定义候选优先其他文件的对应声明，并优先模块接口 `.cppm/.ixx/.mpp`，修复 `.cpp` 本地重复声明/头文件声明压过 `.cppm` 的问题。
- 0.2.0：索引触发模式改为“打开/修改文件增量索引”；启动时不再自动全量扫描。状态栏点击可选择开始/停止全量索引；停止通过 runId 在安全点生效。验收脚本与单元测试改为显式启动全量索引。
- 0.2.1：定义候选加入同模块优先，修复 `kwik.element.button` 这类多模块工程中 `.cppm`/`.cpp` 同名方法跨模块乱跳；结合自身 scope 过滤后，`Button::effectBounds` 等实现可回到对应模块声明。
- 0.1.11：导航正确性与内存修复（见第 9 节）。按用户要求，版本序列回到 `0.1.x`；`0.2.0/0.2.1` 的未发布改动并入本版本。

## 9. 0.1.11：导航正确性与内存修复

### 9.1 根因

1. **Windows URI 不一致**：VS Code `Uri.toString()` 为 `file:///c%3A/...`，索引用 `pathToFileURL()` 存成 `file:///C:/...`。`self` 永远识别不到，`selectDefinitionCandidates` 提前返回，`.cpp` 实现只能选中自身；同文件排序、大纲 `symbolsByFile` 查询也一起失效。
2. **定义查询回退到 FTS 前缀搜索**：点击 `view` 时若只有 `namespace kwik::view`，前缀搜索命中所有限定名含 `view` 的符号，再按行号距离排序，跳到 `onMeasure` 之类无关函数。
3. **排序键与 C++ 语义不匹配**：`name = ? COLLATE NOCASE` 让 `view` 与 `View` 混淆；跨文件比较 `ABS(line)` 没有意义；硬种类过滤在语义标记误判时直接“不跳”。
4. **模块对端缺失**：`modules/element/button.cppm` 与 `src/element/button.cpp` 分属不同目录；按需索引只收打开的那一份。实现文件还可能叫 `text_face_ft.cpp`，与接口 `text_face.cppm` 不同名。
5. **内存**：sql.js 每次 `save()` 导出整库；打开时 Buffer→Uint8Array 再复制；签名 240 字符、`symbols.module_name` 冗余；每分钟/每 50 文件落盘制造全库复制峰值。真实工程 `kwik-ui` 的 6466 文件中约 6200 个来自 `third_party`。

### 9.2 修复

- 新增 `src/core/uri.ts`：统一规范 URI；Windows 盘符小写、冒号编码为 `%3A`，扩展宿主与 Worker 使用同一函数。
- Schema 升到 7：新增整体声明范围 `range_end_line/character`；移除 `symbols.module_name`（改由 `files` join）；新增大小写敏感名字索引；签名上限 160。
- 定义查询：
  - 大小写敏感精确同名；**删除前缀回退**；
  - 排序改为 模块/import → 光标容器 scope → 语法种类偏好 → 定义优先 → 同文件 → 条件分支/defines → 同文件行距；
  - 通过整体声明范围计算光标所在容器，同名方法按类/命名空间收敛；
  - 语义种类只做排序偏好，不再硬过滤。
- 提取器：嵌套 `namespace kwik::view` 逐级索引；`namespace view = ...` 别名索引；类外限定函数标记为 `method`；记录整体范围。
- 模块对端：
  - 只打开一个文件时，按模块名扫描 `.cppm/.ixx/.mpp` 头部建立映射；实现文件按模块名补挂，支持不同名实现；
  - 补齐接口、同名实现与直接 import 的模块（深度 1，单次上限 40 文件）；
  - 无 workspace folder 时，从文件向上用 `.git/.hg/.svn/.vscode` 或 `modules/`+`src|include/` 推断项目根；
  - 无工作区的全量索引从已索引文件反推项目根，且只接受 VCS 标记或 modules 布局，避免空扫描清库或扫描用户主目录；
  - 对端扫描有 3 万文件上限与 5 分钟缓存，避免误落用户主目录时全盘遍历。
- 内存/IO：
  - 打开库时复用 Buffer 内存；`save()` 直接写 `Uint8Array`，去掉 `Buffer.from` 整库复制；
  - 增量保存 2 秒防抖并串行化；全量索引改为 15 秒时间节流 + 结束一次；
  - 全量索引结束执行 FTS optimize；`startFullIndex` 默认增量，只有配置变化 force；
  - 项目配置模板默认排除 `third_party/3rdparty/vendor/build-*`。

### 9.3 实测（kwik-ui，Windows，219,932 符号）

| 索引范围 | 索引时间 | 数据库 | 稳定 RSS |
| --- | --- | --- | --- |
| 含 `third_party` | 39–45 s | 78.6 MB | 443.8 MB |
| 排除 `third_party` | 2.1 s | 2.9 MB | 93.7 MB |

按需打开 `src/element/button.cpp`：639 ms 内索引 41 个文件（含 `button.cppm`、`view.cppm`、`view.cpp` 与直接 import 模块），`onMeasure` 候选顺序为 `button.cpp` 定义 → `button.cppm` 声明 → `view.cpp` 定义 → `view.cppm` 声明。

### 9.4 验证

- `npm run check`：typecheck、注释规范、12 个测试文件 63 个测试通过。
- `acceptance:stage1..4` 全部通过；stage1 的 `currentUri` 改为使用索引返回的 URI。
- 新增 `test/navigation.test.ts`（`.cpp ↔ .cppm`、跨模块同名、`view` 精确命中、无前缀回退）与 `test/modulePeers.test.ts`（不同名实现、无工作区项目根推断）。

### 9.5 已知限制

- 模块对端只读文件头 16 KiB；实现文件在 2000 个之后或被排除目录中时可能漏挂。
- sql.js 在 WASM 中持有整库，索引库大小决定稳定内存；排除 vendored 依赖是最有效的降内存方式。
- 索引 schema 升到 7，旧库会自动重建，需要重新全量索引一次。

## 10. 0.1.12：include/import 跳转与状态栏动画

### 10.1 问题

1. 索引期间状态栏 `$(sync~spin)` 每 100 ms 被重写一次文本，动画不断重启，看起来是“抖动”而不是旋转。
2. `#include "quickjs.h"` 位于 `module;` 全局模块片段内，未建立任何跳转；`import kwik.engine.js_value;` 的模块名会落到普通同名符号，产生误跳。

### 10.2 修复

- `src/extension/status.ts`：索引期间文本固定为 `$(sync~spin) CodeAtlas`，只在图标状态变化时赋值；进度移入 tooltip，动画不再重启。
- 新增 `src/core/directives.ts`：单行识别 `#include`、`import`、`module`，返回完整目标名与光标命中范围；忽略 `//` 注释、`import <header>;` 与 `module;`。
- 定义跳转在普通符号查询之前拦截指令：
  - `#include`：`IndexerService.resolveInclude` 按当前目录 → 工作区/`includePaths` → 祖先目录 → 索引路径后缀 → 引号 include 的工作区文件名兜底解析；找到后立即返回位置，未索引文件后台补索引。
  - `import` / `module`：`IndexerService.resolveModule` 先查已索引模块文件，再按模块名映射查找；优先非当前的 `.cppm/.ixx/.mpp`，点击接口自身时优先跳到实现。
  - `import <header>;` / `import "x.h";`：识别为 header unit，按 include 方式解析；`import std;` 不跳转。
  - 指令识别失败时返回空，不再回退到同名符号。
- 新增 Worker RPC `resolveInclude` / `resolveModule` 与控制器方法。

### 10.3 实测（kwik-ui）

- `resolveInclude(modules/engine/js_value.cppm, "quickjs.h")` → `third_party/quickjs/quickjs.h`，10 ms（扫描缓存已由模块对端建立）。
- `resolveModule("kwik.core.types")` → `modules/core/types.cppm`，4 ms。
- `resolveModule("kwik.engine.js_value")` 在接口自身 → `src/engine/js_value.cpp`，145 ms。
- `resolveModule("std")` → 空（不误跳）。
- 按需索引 `js_value.cppm`：1.1 s 内索引 6 个文件，并后台补索引 `quickjs.h`。

### 10.4 验证

- 新增 `test/directives.test.ts`（6 个）与 `test/resolution.test.ts`（4 个）。
- `npm run check`：14 个测试文件 73 个测试通过。
- 状态栏动画为 VS Code UI 行为，需安装 VSIX 人工确认。

### 10.5 已知限制

- include 解析不读取构建系统；宏形式 include 不支持；引号 include 的按文件名兜底受 `exclude` 限制，首次可能触发一次工作区元数据扫描。
- `import <header>;` 按 header unit 解析；`import std;` 保持不跳转。

## 11. 0.1.13：状态栏进度与索引触发决策

### 11.1 修复

- 状态栏拆成两个 item：
  - 主 item 文本固定为 `$(sync~spin) CodeAtlas`，索引期间不再重写，旋转动画不会重启。
  - 相邻进度 item 显示 `已处理/总数`（扫描阶段显示 `Scanning`），索引结束自动隐藏。
- tooltip 只在阶段或最终统计变化时重建；索引期间不再随每个文件刷新，悬停提示不再闪动。
- 索引状态上报节流从 100 ms 调整为 250 ms，减少状态栏刷新频率。
- 索引触发方式确定：保持手动全量索引 + 打开文件/模块对端增量索引，不做自动全量索引。

### 11.2 文档

- 新增本地规划文档 `docs/task-list.md`，加入 `.gitignore`，不纳入版本管理。
- 任务清单按“日常使用优先级”重排：static/file-local → Find References → include-aware 排序 → 健康度 → 搜索/诊断。

### 11.3 验证

- `npm run check`：14 个测试文件 73 个测试通过。
- 状态栏进度/悬停行为需安装 VSIX 人工确认。

## 12. 0.1.14：日常使用优化（static / 引用 / 健康度）

### 12.1 static / file-local

- `ExtractedSymbol.fileLocal`：源文件中的 `static` 函数/变量、匿名 namespace 内的符号。
- 头文件里的 `static inline` 与匿名 namespace 不标记：它们会被每个包含者实例化，从包含者跳到头文件是合法路径。
- 限定名函数（`A::f`）与类成员不因 `static` 误标；宏始终不属于 file-local。
- schema 升到 9：新增 `symbols.file_local` 与 `file_includes`。
- `findDefinitions` 排序：当前文件的 file-local 候选优先；其他文件的 file-local 候选排到可外部链接候选之后。
- `selectDefinitionCandidates`：排除其他文件的 file-local 候选；全部不可见时宁可不跳。
- 测试：源文件同名 static、匿名 namespace 类/成员、头文件 static inline、Store 排序与候选过滤。

### 12.2 include 边与直接 include 排序

- 提取器记录 `#include` 目标名、引号类型与行列位置，写入 `file_includes`。
- 只保存目标名，不在索引时解析路径：避免对每个 include 做 stat/扫描。
- `findDefinitions` 新增直接 include 亲和度：
  - 同角色、非当前文件的候选中，路径以当前文件某个 include 目标结尾的优先；
  - 支持 `/` 与 `\` 归一化；Windows 忽略大小写，Linux 保持大小写敏感；
  - 不做传递 include 闭包，避免内核 include 图让查询变慢。
- 测试：include 提取（引号/尖括号/位置）与 Store 排序（两个头文件同名声明，当前文件 include 的那个优先）。

### 12.3 Find References

- 新增命令 `CodeAtlas: Find References (Search)`，编辑器右键菜单可用。
- VS Code 稳定 API 没有 `workspace.findTextInFiles`（仍为 proposed），因此复用 `workbench.action.findInFiles`：
  - 普通标识符整词匹配、大小写敏感；
  - 析构函数 `~Foo` 使用正则；
  - 限制在 C/C++ 源文件 glob，尊重 `search.exclude`/.gitignore；
  - 文本级结果，可能包含注释/宏/重名；不写入索引库。
- 尚未注册 `ReferenceProvider`（Shift+F12），需要自定义扫描或等待稳定 API。

### 12.4 索引健康度

- 新增 `IndexHealth` 类型与 `health` RPC。
- 命令 `CodeAtlas: Show Index Health` 显示：文件数、符号数、解析错误文件数、数据库大小、进程 RSS、schema/grammar 版本。
- 有解析错误时提供“打开第一个错误文件”动作；样例限制 20 条，避免大工程一次性传输。
- 用于区分“未索引 / 解析失败 / 确实没有同名符号”。

### 12.5 验证

- `npm run check`：14 个测试文件 80 个测试通过。
- `acceptance:stage1..4` 全部通过（schema 9 临时库重建）。
- static、include 排序与健康度有单元测试；Find References 依赖 VS Code 命令，需安装 VSIX 人工确认。

### 12.6 已知限制

- Find References 是文本搜索，不是语义引用；Shift+F12 尚未接入。
- include 排序只做直接 include，不做传递闭包；`../` 形式的 include 目标可能无法按路径后缀匹配。
- 搜索过滤（P1-3）、诊断降噪（P1-4）、Linux CI（P0-6）仍待做。
- schema 9 升级会重建索引。

## 13. 0.1.15：索引目录可配置

### 13.1 配置

- 项目配置 `.vscode/codeatlas.json` 新增 `cacheDir`：
  - 只接受**目录**，不配置 `index.db` 文件名；
  - 相对路径按第一个工作区根目录解析，绝对路径直接使用；
  - 为空/缺省保持原有 `<workspace>/.vscode/cache/codeatlas/`；
  - 误填 `.db` 文件路径时回退默认目录并写入输出日志。
- 目录内当前仍使用 `index.db`，为后续拆分多个库文件预留。
- 项目配置模板新增 `cacheDir: ""` 与说明。

### 13.2 运行时

- `IndexController` 启动时计算实际目录并传给 Worker。
- 配置文件变化时比较新旧目录：
  - 目录变化：先请求 Worker `flush` 旧库，再重启 Worker；watcher 复用，不重复注册；
  - 目录不变：保持原有 `updateConfig + reindex` 流程。
- 新目录不会迁移旧索引；打开文件/手动全量索引按原策略填充。

### 13.3 验证

- `test/projectConfig.test.ts`：`cacheDir` 解析/空白忽略、相对路径/绝对路径/默认目录解析。
- `npm run check` 与 `acceptance:stage1..4` 通过。
- 目录切换为 VS Code 扩展宿主行为，需安装 VSIX 人工确认。

### 13.4 已知限制

- `cacheDir` 与其他项目配置一样只读取第一个工作区根目录。
- 修改目录会重启 Worker，当前内存中的未落盘状态由 `flush` 保护；旧目录文件不删除、不迁移。

## 14. 语法提示能力现状（0.1.15 文档补充）

本节记录当前已实现的语法功能与边界，不改变行为；实现集中在：

- `src/extension/syntaxProviders.ts`：Hover、Completion、DocumentSymbol、Folding、SemanticTokens、诊断调度。
- `src/core/syntax.ts`：语义标记、折叠、诊断、C++20/26 特性快照。

### 14.1 能力

| 功能 | 实现 |
| --- | --- |
| Hover | `findDefinitions` 前 5 条：种类、限定名、签名、位置、条件标记；无符号时回退 C++20/26 特性说明 |
| Completion | 2 字符以上前缀查询工作区符号；`import` 后的模块导出优先；`:` 触发；模块作用域过滤 |
| 语义高亮 | 自定义 Semantic Tokens：类型/类/函数/方法/宏/变量/字段/命名空间/模块/关键字/注释/字符串/数字/运算符/C++26 |
| 折叠 | 函数、类、命名空间、预处理分支、注释、requires |
| 大纲 | 索引中的函数/类/字段；DocumentSymbol 使用索引位置 |
| 诊断 | Tree-sitter ERROR/MISSING，单文件、300ms 防抖、2MB 上限 |

### 14.2 边界

- **数据源分裂**：高亮/折叠/诊断直接解析当前文档（含未保存内容）；补全/悬停/定义/大纲依赖索引（保存/打开后的状态）。
- 索引跳过函数内局部变量与参数，因此补全/悬停不覆盖局部名；这不是 bug，是当前“全局阅读索引”的取舍。
- 补全是工作区符号前缀 + 模块导出，不按类型过滤；`obj.` 不会按对象类型列成员。
- 语义高亮只做语法分类，不做类型解析；与 clangd 的 Semantic Tokens 可能重叠，当前无开关。
- 诊断只报语法错误，不是编译诊断；宏密集代码可能误报，当前无开关。
- 未实现：Signature Help、代码操作/快速修复、重命名、Inlay Hints、格式化、调用层级。
- 单文件/无工作区模式：高亮/折叠/诊断可用；补全随打开文件被索引而逐步可用。

### 14.3 后续任务

- P1-7：局部变量/参数补全、include 路径补全、Signature Help、功能开关。
- P1-8：与 clangd/C++ 扩展的语义高亮、诊断、补全共存策略。
- 定位保持“clangd 的阅读补充”，不承诺完整 IntelliSense。

## 15. 0.1.16：远程与网络路径确认

### 15.1 SSH / WSL

- 确认 VS Code 远程扩展宿主的 URI transformer：
  - 进入扩展 API 的 `vscode-remote:` 会转换为 `file:`（远端路径）；
  - 扩展发出的 `file:` 会转换回带 authority 的 `vscode-remote:`。
- 因此 **插件安装在远端时不存在跨本地/远端路径问题**，Worker 也在远端读取 `fsPath`；原 `document.uri.scheme !== 'file'` 过滤不会误伤远程工作区。
- `package.json` 增加 `"extensionKind": ["workspace"]`，明确扩展应在工作区所在端运行，避免被强制装到 UI 端后读不到远端文件。
- 不做 URI 映射改造；Remote-SSH/WSL 实机 smoke 仍待执行。

### 15.2 Samba / 映射网络驱动器

- 路径与 URI 覆盖：
  - 映射盘：`Z:\repo\a.cpp` → `file:///z%3A/repo/a.cpp`；
  - UNC：`\\server\share\dir\a.cpp` → `file://server/share/dir/a.cpp`；
  - 新增 Windows 测试覆盖映射盘与 UNC。
- `cacheDir` 默认仍为 `<workspace>/.vscode/cache/codeatlas/`；可配置绝对路径到主机本地盘，网络盘慢时推荐这样做。
- `Show Index Health` 增加索引目录与可写状态；只读共享/无权限时标记 `(read-only)`，便于判断保存失败原因。
- 已知限制（写入 README）：
  - SMB/CIFS 文件监听可能不完整，必要时手动全量索引；
  - 只读共享需把 `cacheDir` 指到本地可写目录；
  - Windows 映射大小写敏感共享时，`Foo.c`/`foo.c` 可能被视为同一文件。
- 未做网络盘自动检测/自动迁移：映射盘无法可靠识别，默认路径按用户要求保持不变。

### 15.3 验证

- `npm run check` 与 `acceptance:stage1..4` 通过。
- 新增 URI 测试：映射盘 `Z:`、UNC authority。
- 仍需人工验证：Windows 映射盘上的读写、保存监听、索引库放本地盘 vs 网络盘；Remote-WSL/SSH 远端安装 smoke。

## 16. 0.1.17：索引保存失败提示

### 16.1 根因

- 防抖落盘的定时器使用 `void this.flush().catch(() => undefined)`，Samba 只读/无权限时 `EPERM` 被静默吞掉。
- `flush()` 在写入前就把 `saveDirty` 置为 false，失败后不会重试。
- 用户只能手动执行 `Show Index Health` 才能看到 `(read-only)`。

### 16.2 修复

- `IndexerService` 新增 `onSaveError` 回调：
  - 保存失败时上报 `IndexSaveError { message, cacheDir }`；
  - `saveDirty` 保持 true，权限恢复或下次更新时重试；
  - 全量索引期间的定期/最终落盘失败不再中断索引，状态消息追加 `cache directory is not writable, index kept in memory`。
- Worker 新增 `saveError` 事件。
- `IndexController` 每次收到保存失败：
  - 写 Output（含错误与 cacheDir）；
  - 弹出一次“索引目录没有写入权限”的警告，提供 `Show Index Health` / `Open Output`；
  - 若上一个警告仍未关闭，只写 Output，避免弹窗堆叠；关闭后再失败会再次弹出。
- 索引目录可写时行为不变，不新增启动探测。

### 16.3 验证

- 新增 Indexer 测试：用一个普通文件占住 cacheDir，`flush()` 失败时触发 `onSaveError`，内存索引仍可搜索。
- `npm run check`：14 个测试文件 86 个测试通过。
- Samba 只读共享实机提示需安装 0.1.17 确认。

## 17. 0.1.18：修正 include / exclude 语义

### 17.1 问题

- 旧定义把 `include` 当作“工作区内白名单”，但它只在扫描完成后过滤，扫描器仍遍历整个工作区。
- 在 Rockchip SDK + SMB 映射盘上，`"include": ["kernel/include"]` 不会减少扫描量，`buildroot`、`prebuilts`、`external`、`IMAGE` 等仍被递归。
- 正确语义应是：工作区默认全扫；`exclude` 跳过工作区内容；`include` 加入工作区外的额外根。

### 17.2 修复

- `IndexConfig` 删除工作区 `include` 字段；工作区默认全扫。
- `IndexerService` 删除 `isIncluded()`，`indexOne` 与 `fullIndex` 不再按 include 过滤。
- 项目配置 `include` 改为外部扫描根；`includePaths` 保留为同义兼容字段。
- `readIndexConfig()` 合并：
  - `project.include`
  - `project.includePaths`
  - VS Code `codeatlas.index.includePaths`
- 删除 VS Code 设置 `codeatlas.index.include`；`exclude` 仍为工作区相对 glob，并在扫描器内剪枝。
- 配置模板更新：`include` 表示工作区外目录，`exclude` 表示工作区内排除；模板不再生成 `includePaths`。
- README 增加 SDK 排除示例与 0.1.18 迁移说明。

### 17.3 迁移

- 旧配置 `"include": ["src", "kernel"]` 不再限制工作区；请改为：
  ```json
  "exclude": ["buildroot", "prebuilts", "external", "u-boot", "IMAGE"]
  ```
- 工作区外目录：
  ```json
  "include": ["../shared/include"]
  ```

### 17.4 验证

- 更新 indexer 测试：外部根测试仍走 `includePaths`；移除工作区 `include` 限制。
- 新增 scanner 测试：裸目录名 `buildroot` 在扫描时被剪枝。
- `npm run check`：14 个测试文件 86 个测试通过。
- `acceptance:stage1..4` 全部通过。
- SDK 全扫是否变快取决于 `exclude` 是否覆盖大目录；扫描进度/取消（P1）仍待做。

## 18. 0.1.19：扫描进度、取消与 SMB stat 并发

### 18.1 问题

- 扫描阶段只在开始时发一次 `Scanning workspace`，`totalFiles` 一直为 0，状态栏只显示 `Scanning`，看起来像卡死。
- `scanFolders` 不检查取消；Stop 只能在整棵目录树走完后生效（用户实测“停止正常”是因为已经进入索引阶段）。
- 每个源文件串行 `fs.stat`，SMB 上逐个等待网络往返。
- 没有目录深度上限，Windows junction/环可能造成极深递归。

### 18.2 修复

- `ScanOptions` 新增：
  - `onProgress({ directories, files, currentPath })`，200ms 节流；
  - `shouldStop()`，在目录/文件/批次边界检查；
  - `maxDepth`，默认 64。
- 扫描器先递归子目录，再把本层源文件的 `stat` 按 8 个并发批量执行；降低 SMB 延迟放大。
- `fullIndex` 扫描阶段：
  - 用已发现文件数作为 `totalFiles`；
  - 状态栏扫描阶段显示 `Scanning N`，N 持续增长；
  - Stop 在扫描阶段生效；停止后不删除旧索引。
- 状态栏：扫描阶段 `Scanning N`，索引阶段 `processed/total`。

### 18.3 验证

- Scanner 测试新增：进度回调、`shouldStop` 立即停止、`maxDepth` 限制。
- `npm run check`：14 个测试文件 89 个测试通过。
- `acceptance:stage1..4` 全部通过。
- 仍需实机确认：SDK `kernel` 子树的扫描速度、状态栏计数增长、扫描阶段 Stop。

## 19. 0.1.20：索引阶段批量预读与低内存提速

### 19.1 问题

- 54k 文件首次索引时，`indexOne` 逐个 `fs.stat` + `fs.readFile`，SMB 往返被完全串行化。
- 扫描阶段已经拿到 mtime/size，索引阶段又 stat 一次，额外 54k 次网络往返。
- 每 15 秒导出整库一次，数据库增长后重复复制/写盘成本明显。

### 19.2 修复

- `indexOne` 支持预读源码：
  - 全量索引把扫描得到的 mtime/size 与已读 Buffer 传入；
  - 不再重复 `fs.stat`/`fs.readFile`；
  - watcher/单文件索引保持原有路径。
- 全量索引批量预读：
  - 并发读取文件，最多 **8 个**；
  - 同时受 **16 MB 预读预算**限制，大文件自动降低并发，单个超大文件单独读；
  - Parser 仍串行解析，写入 SQLite 仍按顺序，解析树不并发叠加。
- 全量索引落盘间隔 15 秒 → 60 秒，结束仍强制落盘；减少整库导出次数和峰值。
- 扫描阶段源文件 `stat` 并发 8 → 16。

### 19.3 内存边界

- 预读 Buffer 额外峰值约 16 MB（默认 4 MB 单文件上限下，最多 4 个大文件并发；小文件最多 8 个）。
- 解析树仍同时只存在一个。
- 稳定 RSS 仍由 sql.js 索引库大小决定，这批优化不改变存储模型。

### 19.4 验证

- `npm run check`：14 个测试文件 89 个测试通过。
- `acceptance:stage1..4` 全部通过。
- 首次索引对比需删除/更换 `index.db` 后重跑；增量索引会跳过未变化文件，不能直接对比。

## 20. 0.1.21：扫描完成即输出耗时

### 20.1 改动

- `IndexerService` 新增 `onLog` 回调，Worker 转发 `log` 事件到扩展输出面板。
- 扫描阶段刚结束时立即写 Output：
  ```
  [CodeAtlas] scan finished: 12345 ms, 54000 files
  ```
- 索引阶段状态消息带上扫描耗时：
  ```
  Indexed N file(s) · scan 12.3 s
  ```
- 最终 `Ready in ... (scan ... ms, indexed ...)` 保持不变。

### 20.2 验证

- `npm run check`：14 个测试文件、89 个测试通过。
- 不再需要等完整索引结束才能判断扫描耗时；扫描结束即可在 `CodeAtlas C++` 输出面板看到。

## 21. 0.1.22：优先使用 Node 内置 node:sqlite

### 21.1 背景

- 当前 sql.js 是 SQLite WASM + 整库内存 + `db.export()` 全库导出；54k 文件时内存和保存成本高。
- VS Code 1.147 / Electron 43.8.9 / Node 24.22.1 已内置 `node:sqlite`，实测 FTS5 可用：
  - 用 VS Code 自带 `Code.exe` 以 `ELECTRON_RUN_AS_NODE=1` 执行探测，`DatabaseSync` 与 `CREATE VIRTUAL TABLE ... fts5` 均成功。
- Node 24 仍将 `node:sqlite` 标为 experimental，需保留回退。

### 21.2 实现

- 新增 `src/core/sqlBackend.ts`：
  - `SqlBackend` 接口：exec/run/query/prepare/export/checkpoint/close；
  - `NodeSqliteBackend`：`DatabaseSync`，磁盘库，WAL，提交即落盘；
  - `SqlJsBackend`：包装现有 sql.js Database，保持整库导出；
  - `createNodeSqliteBackend` 动态 require + FTS5 探测，失败返回 undefined。
- `SqliteStore.open`：
  - 优先 node:sqlite；schema/grammar 不匹配时删除主库/WAL/SHM 后重建；
  - 不可用时回退 sql.js；
  - `CODEATLAS_SQL_BACKEND=sqljs` 可强制回退（测试/排障）。
- `save()`：
  - node:sqlite 只做 `PRAGMA wal_checkpoint(TRUNCATE)`，不再整库导出；
  - sql.js 保持原原子导出逻辑。
- `close()` 先 checkpoint 再关闭；`removeDatabaseFiles` 清理 `index.db-wal/-shm`。
- `Show Index Health` 增加 `Backend` 字段；DB 体积计入 `-wal`。
- 现有 schema 9、FTS5、SQL 查询不变；旧 sql.js 数据库可直接打开。

### 21.3 验证

- 新增 Store 测试：强制 `CODEATLAS_SQL_BACKEND=sqljs` 时回退可用。
- 后台 Worker 实测：`backend=node:sqlite`，索引 1 文件后 DB 0.22 MB、RSS 59.5 MB，缓存目录生成 `index.db`/`-wal`/`-shm`。
- 合成基准（4000 文件 / 18 万符号，同一脚本）：

  | 后端 | 索引时间 | DB | 峰值 RSS |
  | --- | --- | --- | --- |
  | sql.js（旧） | 30.8 s | 81.3 MB | 435.9 MB |
  | node:sqlite（0.1.22） | 29.9 s | 80.8 MB | 128.8 MB |

  node:sqlite 使用 32 MB 页缓存 + WAL + `wal_autocheckpoint=4000`；速度持平，峰值内存约降到 1/3.4。
- `npm run check`：14 个测试文件、90 个测试通过。
- `acceptance:stage1..4` 全部通过。
- 54k 文件实机对比待用户安装 0.1.22 后执行（首次索引需删除/更换 index.db）。

## 22. 0.1.23：可配置解析 Worker 池

### 22.1 配置

- 项目配置 `parseWorkersThread`，默认 `1`：
  ```json
  { "parseWorkersThread": 1 }
  ```
- VS Code 设置 `codeatlas.index.parseWorkersThread`，默认 `1`。
- 实际数量按机器资源夹紧：
  - CPU 上限：`floor(逻辑核数 / 2)`；
  - 内存上限：`floor(min(物理内存一半, 当前可用内存) / 256 MB)`；
  - 最终 `max(1, min(配置值, cpuHalf, memoryHalf))`。
- 4 GB 机器通常最多 2 个解析 Worker；默认仍为 1。

### 22.2 架构

- 索引 Worker（唯一 SQLite 写库）按配置创建 `ParseWorkerPool`；
- 每个解析 Worker：
  - 加载独立 Tree-sitter Parser；
  - 读取一个文件、解析、提取符号；
  - 返回 `ExtractionResult`；
- 写库 Worker 收到结果后调用 `writeExtraction()` 顺序写 SQLite；
- 每个 Worker 同时只处理一个文件，批次大小 = Worker 数，形成有界背压；
- 全量索引结束后解析池立即释放，避免空闲 Worker 长期占用内存；
- 没有 `parseWorkerPath`（单元测试/嵌入）时退回原批量预读 + 单线程解析。

### 22.3 可观测性

- 全量索引开始时 Output：
  ```
  [CodeAtlas] parse workers: 2 (configured 2, cpu half=4, memory cap=23)
  ```
- `Show Index Health` 增加 `Parse workers`（实际/配置值）。

### 22.4 验证

- 新增 `test/parsePool.test.ts`：默认值、非法值、CPU/内存夹紧。
- 新增 projectConfig 解析 `parseWorkersThread` 测试。
- 后台 Worker 实测 20 文件、配置 2：Output 打印 2 个解析 Worker，索引完成；结束后池释放。
- `npm run check`：15 个测试文件、93 个测试通过。
- `acceptance:stage1..4` 全部通过。
- 54k 文件实机吞吐对比待用户安装 0.1.23 后执行。

## 23. 0.1.24：扫描与索引独立控制

### 23.1 问题

- 全量索引固定为“扫描 → 索引”：想只确认扫描范围、或配置变化后只重建符号时，也必须等完整目录遍历。
- 扫描在 SMB 上耗时明显（54k 文件约 118 s），而符号解析与写库是另一段成本，两者没有独立入口。
- 曾尝试并发目录遍历（16 个 readdir + 32 个全局 stat），在 SMB 上体感变慢、CPU 不升，已回退，不作为 0.1.24 内容。
- 停止扫描后马上执行 `Index Existing Files` 曾表现为“没有反应”：停止前扫到的文件没有清单，且命令要排在旧扫描的在途 I/O 之后。

### 23.2 新增入口

状态栏菜单与命令面板提供四种模式：

| 入口 | 行为 | 遍历目录 | 改符号索引 |
| --- | --- | --- | --- |
| `Scan + Index` | 扫描 + 增量索引；默认入口 | 是 | 是 |
| `Scan Only` | 只扫描并保存文件清单 | 是 | 否 |
| `Index Existing Files` | 按清单/索引记录强制重解析 | 否 | 是 |
| `Scan + Index Current File` | 重新读取并索引当前 C/C++ 文件与模块对端 | 否 | 是 |

对应命令：

- `codeatlas.reindex` / `CodeAtlas: Reindex Workspace`
- `codeatlas.scanOnly` / `CodeAtlas: Scan Workspace (No Index)`
- `codeatlas.indexExisting` / `CodeAtlas: Index Existing Files`
- `codeatlas.indexCurrentFile` / `CodeAtlas: Scan + Index Current File`

### 23.3 扫描清单

- 新增 `src/core/scanManifest.ts`：
  - 清单路径 `<cacheDir>/scan-manifest.json`；
  - 紧凑格式 `{ v, t, p?, f: [[path, mtimeMs, size], ...] }`，按路径排序；`p` 表示不完整扫描；
  - 先写 `.tmp` 再 rename，扫描失败或进程退出不会留下半截清单；
  - 缺失、JSON 损坏、版本不匹配都返回 undefined。
- `Scan + Index` 扫描成功后顺带写清单；`Scan Only` 只写清单。
- 用户停止扫描时：已发现文件 >0 则写入 `partial` 清单，0 个文件不覆盖旧清单；随后 `Index Existing Files` 可直接继续。
- `Index Existing Files` 优先读清单，缺失时回退 `files` 表；强制重解析，不做 mtime/size 跳过。
- 清单可能过期：该模式不发现新增/删除文件，也不删除清单外记录；删除清理仍由 `Scan + Index` 负责。

### 23.4 实现

- `IndexerService`：
  - 新增 `startScanOnly()` / `indexExistingFiles()`，与全量索引共用 `runId` 取消与串行队列；
  - `fullIndex()` 增加 `preScanned` 来源与 `removeMissing` / `origin` 选项；
  - `Index Existing Files` 复用同一解析/写库流水线，最终消息标注 `existing file list`；
  - `Scan + Index Current File` 复用现有 `indexFile()`，包含模块对端补齐。
- Worker RPC 增加 `scanOnly` / `indexExisting`；控制器与 `package.json` 注册三个新命令。
- 状态栏菜单运行中只显示 Stop；空闲时显示四个入口。
- 停止后的迟到扫描进度回调直接丢弃，避免状态栏从 ready 又跳回 Scanning。
- `Index Existing Files` 返回来源与文件数；控制器立即写 Output/状态栏提示，结束弹信息框，0 文件时弹警告而不是静默返回。

### 23.5 验证

- 新增 `test/scanManifest.test.ts`：写入/读取、排序、部分扫描标记、缺失、损坏、版本不匹配、坏条目跳过。
- `test/indexer.test.ts` 新增集成测试：
  - `Scan Only` 不改符号索引，但清单包含新文件；
  - `Index Existing Files` 从清单索引新文件、强制重解析；
  - 清单外旧记录不会被误删。
- `acceptance:stage1` 扩展：打包后 Worker 依次执行 `startFullIndex` → `scanOnly` → `indexExisting`，验证新符号可搜索。
- `npm run check`：16 个测试文件、99 个测试通过；`acceptance:stage1..4` 全绿。

## 24. 0.1.25：诊断模块与索引一致性规则

### 24.1 问题

- 诊断只有 L1 语法错误：`collectDiagnostics()` 产出 ERROR/MISSING，扩展层固定映射为 Error，没有开关。
- 跳转失败时无法区分“没索引 / include 没解析 / import 模块不在索引 / 确实没有符号”。
- 诊断与 clangd 可能重叠，但没有按规则关闭的入口。

### 24.2 模块边界

- 新增 `src/core/diagnostics/`：
  - `types.ts`：`DiagnosticIssue`、`DiagnosticRule`、`DiagnosticsConfig`、`DiagnosticIndexView`；
  - `registry.ts`：规则表、开关、逐规则异常隔离、排序与 `maxPerFile` 截断；
  - `rules/syntaxError.ts`、`unindexedFile.ts`、`unresolvedInclude.ts`、`unresolvedImport.ts`。
- 新增 `src/extension/diagnostics.ts`：
  - 单一 `DiagnosticCollection('codeatlas')`；
  - 300ms 防抖、L1/L2 时机、配置变化、索引 ready 后刷新可见文档；
  - `codeatlas.diagnostics.enabled=false` 时清空并停止请求。
- `SyntaxController` 不再创建 DiagnosticCollection/防抖，只保留语法快照缓存与 Provider。

### 24.3 数据与解析

- `extractDirectives(tree)`：一次树遍历只提取 `module_declaration` / `import_declaration` / `preproc_include` 及位置，不构建符号表。
- `SyntaxService.analyzeDocument()`：同一次解析产出 `snapshot + directives`，`analyze()` 继续返回 snapshot。
- `IndexerService` 增加有界查询：
  - `getFileRecord(uri)`（O(1)）；
  - `isIgnoredFile(path)`；
  - `hasModule(name)`（走 `idx_files_module`）；
  - `resolveIncludeTarget(..., { indexMissing, scanFallback })`。
- `resolveInclude` 重构为复用 `resolveIncludeTarget`，导航行为不变；诊断使用 `indexMissing:false, scanFallback:false`，不触发后台索引或工作区扫描。
- `isProjectModuleName` 移入 `modules.ts`，索引与诊断共用。

### 24.4 规则与设置

| 规则 | 级别 | 时机 | 行为 |
| --- | --- | --- | --- |
| `syntax-error` | Error | 实时 | 映射 Tree-sitter ERROR/MISSING |
| `unindexed-file` | Information | 打开/保存后 | 当前文件不在索引库；排除目录跳过 |
| `unresolved-include` | Warning | 打开/保存后 | 只查双引号 include；候选路径 + 索引路径后缀都找不到 |
| `unresolved-import` | Information | 打开/保存后 | 项目模块不在索引库；跳过 std/header unit/分区 |

设置：

```json
{
  "codeatlas.diagnostics.enabled": true,
  "codeatlas.diagnostics.maxPerFile": 50,
  "codeatlas.diagnostics.rules": {
    "syntax-error": true,
    "unindexed-file": true,
    "unresolved-include": true,
    "unresolved-import": true
  }
}
```

### 24.5 验证

- 新增 `test/diagnostics.test.ts`：规则输出、开关、排除目录、未索引跳过、include 位置、import 过滤、L2 开关、截断。
- `test/extractor.test.ts` 增加 `extractDirectives` 位置测试；`test/syntax.test.ts` 增加 analyzeDocument/缓存测试；`test/store.test.ts` 增加 `hasModule`；`test/resolution.test.ts` 增加 `resolveIncludeTarget` 只读解析测试。
- 新增 `scripts/acceptance-stage5.mjs`：打包后 Worker 验证有效/缺失 include、有效/缺失模块、未索引文件、`includeIndexRules=false`、`enabled=false` 与 `maxPerFile` 截断。
- `npm run check`：17 个测试文件、114 个测试通过；`acceptance:stage1..5` 全绿。

### 24.6 误报修复：系统头 include

- 实测 `#include <stdbool.h>` / `<stdio.h>` / `<stdint.h>` / `<string.h>` 被报 `Cannot resolve include`。
- 原因：`unresolved-include` 把尖括号 include 也当作项目候选路径检查；系统/编译器 include 路径不在 CodeAtlas 的零配置范围内。
- 修复：规则只检查双引号 include；尖括号 include 默认跳过，避免系统头刷屏。双引号 include 仍检查候选路径与索引路径后缀。
- 测试：新增“angle include 不调用解析器、不产生诊断”的规则测试；`acceptance:stage1..5` 回归。

## 25. 0.1.26：内核 / U-Boot 方言遮罩

### 25.1 问题

- RK3566 SDK 索引库快照（2026-11-26）：只入库 2,813 个文件（几乎全是 `kernel/arch`），其中 51% 带解析错误标记；`__init` 假作用域 2,641 个，属性名当符号名 236 个，宏名当符号名 181 个。
- 合成片段实测（未遮罩）：
  - `static int __init foo_init(void)` 被解析成带 MISSING `::` 的 `qualified_identifier`，函数记成 method、作用域 `__init`；
  - `foo __initdata;`、`u8 n __packed;`、`*p __free(kfree) = NULL;` 让变量或字段丢失，或名字记成属性名；
  - `static DEVICE_ATTR_RW(x)` 记成变量 `x`；`SYSCALL_DEFINEn(…){…}` 记成函数；`&(struct T){…}` 记成 struct 定义，同文件 F12 会抢在头文件真定义前面。

### 25.2 设计决策

- 内核方言处理单独成模块，只在文件被判定为内核 / U-Boot 源码树时生效，普通 C++ 不经过它（用户确认）。
- 遮罩不是宏展开：只把词表里的名字替换成等长空格，位置不变。不改 grammar、不做常开词表、不做独立扩展或进程。
- 文本预筛 + 树根前缀缓存：不含 `__` 的文本不探测，识别到树根后同树文件只做字符串比较，避免在 SMB 上逐目录 stat。

### 25.3 实现

- 新增 `src/core/dialect/`：`types.ts`、`presets.ts`（内核 / U-Boot 词表）、`mask.ts`（等长遮罩器）、`detect.ts`（源码树探测）、`resolver.ts`（按文件给出查找表）。
- 接入三条解析路径：索引主线程 `indexOne()`、解析 Worker `parseWorker.ts`、语法提示 `SyntaxService.analyzeDocument()`；`syntax` RPC 新增 `path`。
- 提取器通用兜底（对所有文件生效）：MISSING `::` 丢弃假作用域；类型标识符紧贴括号声明符的声明按宏调用跳过；无返回类型且名字是普通标识符的函数定义跳过；复合字面量不入库；声明类型位置的结构体定义下钻。
- 配置：`codeatlas.index.dialect`（`auto`/`kernel`/`uboot`/`none`）、`codeatlas.index.transparentMacros`；项目配置 `dialect` / `transparentMacros`。
- schema 9 → 10，旧索引自动重建。

### 25.4 过程中的发现

- web-tree-sitter 每次取子节点都返回新的包装对象，`child !== declarator` 永远为真，兜底一度完全不生效；改为按节点 `id` 比较。
- `collectDiagnostics` 只遍历命名子节点，匿名的 MISSING `::` 不会报出。此前“`__init` 函数会报假语法错误”的判断不成立：未遮罩的内核驱动夹具只有 2 条假诊断（参数里的 `__iomem`、`struct foo x __initdata;`）。
- `SYSCALL_DEFINE*` 不含 `__`，放进预设会把预筛子串从 `__` 拉低成 `_`；这类语句本来解析无错，改由提取器兜底处理。
- 全量索引会清理扫描范围之外的文件记录（既有行为，与本模块无关），验收脚本据此调整。

### 25.5 验证

- 新增 `test/dialect.test.ts`（18 个用例）与 `test/fixtures/kernel_driver.c`；`extractor` +4、`syntax` +1、`indexer` +1、`projectConfig` +1。
- 整份内核驱动夹具：遮罩后 `hasError=false`，`foo_default` / `foo_bank` / `foo_data` / `regs` 等符号恢复，无属性名或宏名符号。
- `npm run check`：18 个测试文件、139 个测试通过；`acceptance:stage1..5` 全绿。
- `acceptance-stage1` 新增方言链路：单文件索引、树外 C++ 不受影响、`syntax` RPC 遮罩、未遮罩对照、L1 诊断、解析 Worker 池全量重索引。

## 26. 0.1.27：C 跳转消歧

### 26.1 问题

- F12 一个局部变量或参数，可能跳到其他文件里同名的全局变量或字段：定义查询只按名字与光标 scope 匹配，C 没有类作用域可用。
- `p->member` 只能按名字碰运气；`container_of(ptr, struct T, m)` 的 `m` 同样无法收窄到 `T`。
- `<asm/io.h>` 在 23 个 arch 下同名（`arch/sh/include/asm/io.h` 最短），include 解析会落到错误架构。
- 候选跨 `kernel/` 与 `u-boot/`、跨各 arch 时，跨文件行号排序毫无意义。

### 26.2 局部符号

- 新增 `src/core/locals.ts`：`collectLocalVariables(tree, source)` 收集函数参数与局部变量（名字、声明位置、声明类型文本、类型名、可见块范围），上限 1000 条。
- 参数的类型前缀截到参数自己的 `declarator` 之前；`for` 初始化变量以整条循环语句为可见范围。
- `findVisibleLocal()` 按块范围 + 声明位置判断可见性，同名遮蔽取最靠后的声明。
- 成员类型提示：`memberAccessBefore()` 解析 `p->` / `p.` 的接收者；`memberTypeHintFromMacro()` 解析光标所在最内层未闭合的 `container_of` / `offsetof` 类型参数，支持跨行与嵌套调用。
- `SyntaxSnapshot` 增加 `locals`，与 tokens/folds 共用同一次解析；F12 时局部命中直接跳到声明，不查询索引。

### 26.3 排序与解析

- `SearchOptions.preferredScopes`：成员访问/类型宏推断出的作用域，作为软偏好（`s.scope = ? OR s.scope GLOB '*::<name>'`），不匹配的候选保留。
- 同子树亲和：取当前文件前 4 层目录前缀，`substr(f.path,1,?) = ?` 逐级比较；当前文件未索引时跳过。
- include 候选根：`<root>/include/...`、`<root>/include/uapi/...`、`<root>/arch/<arch>/include/...`；祖先目录同样尝试 `include/` 与 `include/uapi/`。
- 架构提示：`arch` 配置优先，其次从文件路径 `/arch/<name>/` 推断；后缀兜底排序改为先按架构命中、再按路径长度，`<asm/...>` 不再固定落到 `arch/sh`。

### 26.4 边界

- 只做语法级推断：typedef 别名按名字匹配同名结构体，函数指针返回值、宏包装类型无法解析；推断失败退回普通同名候选，不做硬过滤。
- 同子树亲和依赖“各自子树内都有 include/”的布局（真实 SDK 的 `kernel/include` vs `u-boot/include`）；内核头文件平铺在工作区顶层时前缀相同，仍按行号排序。

### 26.5 验证

- 新增 `test/locals.test.ts`（12 个用例）；`store` +3（preferredScopes、同子树亲和、当前文件未索引）、`resolution` +2（arch 直连与后缀兜底）、`syntax` +1、`projectConfig` +1。
- `npm run check`：19 个测试文件、158 个测试通过；`acceptance:stage1..5` 全绿。
- `acceptance-stage1` 改为真实 SDK 布局（`kernel/` 与 `u-boot/` 各自带 `include/`），新增同子树亲和与 `<asm/io.h>` 架构解析断言。

## 27. 0.1.28：引用与上下文窗口、Device Tree

### 27.1 引用与调用关系

- 问题：Shift+F12 没有索引版实现；文本版 Find References 对 file-local 符号会搜到其他文件的同名符号。
- `src/core/references.ts`：只收 `call_expression` 的函数位置与 `&foo` 取地址，声明/赋值/传参不计入，单文件上限 200。
- `Store.filesIncluding()`：`file_includes` 只存 include 名，按“头文件路径以 include 名结尾”反查，取最长的 8 个名字再查 includer。
- `IndexerService.findReferences()`：候选 = 声明文件 + 直接 includer；file-local 只扫声明文件；每个候选复用方言遮罩后解析；总上限 200。
- Worker 增加 `references` RPC；`CodeAtlasReferenceProvider` 负责解析光标符号并返回 Location（可按 `includeDeclaration` 附带定义）。
- 文本版 Find References：查索引判断符号是否 file-local，命中时 `filesToInclude` 限定当前文件。
- 上下文窗口：`src/extension/contextView.ts` 注册 `codeatlas-context:` 虚拟文档，命令 `CodeAtlas: Show Symbol Context` 在侧边显示定义前后 12 行。

### 27.2 Device Tree

- 新增 `src/core/dts.ts` 行级扫描：节点、标签、`&label`、`#include`、折叠与语义标记；根节点路径 `/`，子节点不出现 `//`。
- `SOURCE_EXTENSIONS` 增加 `.dts/.dtsi`；`indexer.indexOne()` 与 `parseWorker` 分流到 `extractDtsSymbols`，`SyntaxService.analyzeDocument` 分流到 `dtsSyntax`。
- 新增符号种类 `dts_node` / `dts_label`（schema 不变）；`toSymbolKind`、补全图标、符号树标签与图标补齐。
- Provider 用路径模式 `**/*.{dts,dtsi}` 注册定义/悬停/大纲/折叠/语义高亮；`kindsForCursor` 在 dts 文档里按 tokens 收窄到标签或节点。
- 高亮映射：节点名 → `type`，标签 → `namespace`，`&label` → `function`，属性名 → `property`，指令 → `keyword`。

### 27.3 验证

- 新增 `test/references.test.ts`（2）、`test/dts.test.ts`（6）；`store` +1（include 反查）、`indexer` +2（引用候选范围、dts 索引与标签跳转）、`syntax` +1（dts 快照）。
- `npm run check`：21 个测试文件、170 个测试通过；`acceptance:stage1..5` 全绿。
- `acceptance-stage1` 增加引用（只含调用与取地址、排除非 includer）与 Device Tree（标签跳转、`#include` 解析）验收。

## 28. 0.1.29：调用层级

### 28.1 问题

- 引用与调用关系只剩「调用层级」未做：Shift+F12 只给平铺的调用点，无法沿调用链上下展开，也没有分组。
- Source Insight 的关系窗口本质是树而不是关系图；VS Code 的 Call Hierarchy 同样是树，侧边栏与 Peek 共用一组回调。

### 28.2 实现

- `src/core/calls.ts`：
  - `collectIncomingCallSites(tree, name)`：只认 `foo(...)`，回溯到最内层 `function_definition`，返回调用者名字、函数范围与名字 token 范围。
  - `collectOutgoingCallSites(tree, { startLine, endLine })`：扫函数体内的调用表达式，`obj->m()` 只取方法名，`qualified_identifier` / `template_function` 取名字部分。
  - 上限：单文件 200 个调用点。
- `IndexerService.findIncomingCalls()`：候选文件与引用相同（声明文件 + 直接 includer；file-local 只扫声明文件），按调用者分组，合并同一调用者的多处调用。
- `IndexerService.findOutgoingCalls()`：只扫定义所在文件，按函数行范围过滤；每个被调用名用 `store.findDefinitions` 解析到声明，解析不到时用调用点本身；按目标分组并回传 `calleeKind`。
- 抽出 `parseIndexedFile()` 与 `candidateReferenceFiles()`，引用与调用层级共用大小上限、二进制探测和方言遮罩。
- Worker 增加 `incomingCalls` / `outgoingCalls` RPC；controller 增加同名方法。
- `CodeAtlasCallHierarchyProvider`：`prepareCallHierarchy` 复用定义查询与候选选择；incoming 按 item 的声明位置重查 `fileLocal`（`CallHierarchyItem` 不带该字段）；outgoing 用 `item.range` 的行范围。注册后侧边栏树与 `Shift+Alt+H` Peek 都由 VS Code 渲染。

### 28.3 验证

- 新增 `test/calls.test.ts`（4）：调用者分组、函数与名字 token 范围、行范围过滤、成员调用取方法名。
- `test/indexer.test.ts` +1：入边分组与 callRanges 合并、出边 `api` 解析到头文件、`helper` 留在本地。
- `npm run check`：22 个测试文件、175 个测试通过；`acceptance:stage1..5` 全绿。
- `acceptance-stage1` 增加调用层级验收：入边只有真实调用（取地址不计）、出边解析到声明。

## 29. 0.1.30：新库不再创建未使用的 qualified_name 索引

### 29.1 实测与结论

- 全量库 54,169 文件 / 4,655,960 符号 / 1.65 GB；`dbstat`：`idx_symbols_qualified` 173 MB、`idx_symbols_name` 153 MB。
- 全仓库核查 `qualified_name` 只出现在建表、INSERT、FTS 触发器与两处 SELECT 列清单；没有 WHERE / ORDER BY / GROUP BY / DISTINCT / UNIQUE。定义查询是 `s.name = ?`，固定走 `idx_symbols_name`。
- C++20 模块解析走 `files.module_name` 与 `file_imports`，与该索引无关；FTS 使用 `symbols_fts`，触发器不依赖 SQL 索引。
- signature 上限早已是 160（`SIGNATURE_MAX_LENGTH`），平均约 40 B，降到 120 只省十几 MB，不做；`types.ts` 中「240」的过期注释修正为 160。
- 分表（按目录/kind）不做：点查成本取决于命中行数，4.66M 行未到需要分片的量级；分表会破坏跨树同名排序与单连接原子写入。

### 29.2 实现

- `store.ts` schema 不再创建 `idx_symbols_qualified`；不加 `DROP INDEX`，`SCHEMA_VERSION` 保持 10，老库打开后索引原样保留。
- 现有 `C:\codeatlas-cache\tspi` 库验证：`PRAGMA index_list('symbols')` 仍含该索引，173 MB，未被改动。
- 新增 `test/store.test.ts` 两条用例：新库不含该索引；手工补索引模拟老库后重开，索引仍在且定义/FTS 正常。

### 29.3 验证

- `npm run check`：22 个测试文件、177 个测试通过；`acceptance:stage1` 全绿。
- 新库/重建库预计少约 173 MB，写入少维护一棵 B 树；读延迟不变（本就没有查询使用）。
- 延迟复测（LIMIT 500，真实 `toFtsQuery` 路径）：`i2c_*` 97/116 ms、`of_property_*` 24/82 ms、`clk_pre*` 35/41 ms、`regmap_*` 25/36 ms（p50/p95）；`flags` 55/68 ms。

## 30. 0.1.31：修复遮罩器跨行指令注释

### 30.1 问题（全量库复验）

- 3.6 抽样复验发现全量库仍有 `EXPORT_SYMBOL*` 非宏 86、`module_init` 等非宏 30、`__packed` 变量 7、`__initmv` 作用域 170、`__attribute__` 变量 4。
- 定点复现（当前代码）：`kernel/drivers/fsi/fsi-core.c` 的 9 个 `EXPORT_SYMBOL_GPL` 被记成函数；`kernel/include/linux/mlx4/device.h` 的 23 处 `__packed` 遮罩后仍剩 22 处；`arch/alpha/kernel/sys_alcor.c` 的 `__initmv` 字段作用域错误。
- 根因：`mask.ts` 的 `afterDirective` 只跳到指令行行尾。`#define X 255 /*` 在指令行内开启跨行块注释，注释正文被当代码；下一行 `can't` 的撇号触发 `afterQuoted`，扫描器一路找下一个 `'`，中间的 `__packed` / `__user` 全部漏遮。`__user` 漏遮造成 fsi-core 解析错误，错误恢复把后续 `EXPORT_SYMBOL_GPL(...)` 当成函数声明。

### 30.2 实现

- `afterDirective` 改为逐字符扫描：处理字符串、`//` 行注释、`/* */` 块注释与反斜杠续行。
  - 块注释在同一行闭合：指令继续；
  - 跨行闭合：指令在注释内的第一个换行处已结束，返回注释末尾，让主循环按普通代码继续扫描，避免把 `*/` 之后的行内代码一起吞掉。
- `KERNEL_ATTRIBUTE_MACROS` 增加 `__initmv`（alpha 机器向量属性；`arch/alpha` 的 3 个文件、170 个字段）。
- `test/dialect.test.ts` 新增 3 条用例：指令行内跨行注释后继续遮罩；跨行注释结束后恢复行内代码扫描；`#error can't …` 这类无配对撇号不吞掉后续代码。

### 30.3 验证

- `npm run check`：22 个测试文件、180 个测试通过；`acceptance:stage1` 全绿。
- z: 盘在修复后断开，无法对 fsi-core / mlx4 定点复测；需在 SDK 实机重跑全量（约 38 分钟），复验计数与 29.4% 解析错误率。

## 31. 0.1.32：标准库与 import std 导航

### 31.1 问题与方案

- 普通使用中 `<stdbool.h>` / `<stdio.h>` / `<stdint.h>` / `<string.h>` 无法 Ctrl+Click，`printf` / `memcpy` 等函数也无法 F12：系统头文件不在工作区，索引里没有它们。
- 编译器路径探测和文件名启发式都不可靠；最终选择“内置支持 + 显式配置”：复用 include 配置，新增只解析根和模块映射，不调用编译器、不读构建系统。
- 没有走“把整个 SDK/工具链加入索引”的路线：libstdc++ 头文件多且宏密集，全量扫描会显著放大索引体积和解析错误；改为按需解析 include/import 闭包。

### 31.2 配置与索引

- `include` / `includePaths` 条目支持 `string | { path, scan?: boolean }`，字符串默认 `scan:true`；`scan:false` 只参与 include 解析与 F12 兜底，不进入扫描、全量索引与模块 peer。
- 新增 `modules: Record<string, string>`：模块名映射到模块源文件；`std` / `std.compat` 缺省时从兄弟文件推导。映射文件进入 pinned 集合，全量清理不删除。
- 新增 `resolveDepth`（默认 2，0–3），控制 F12 兜底的 include 层数。
- `scanRoots()` 只返回 `scan:true` 根；`includeCandidates()` 使用全部根；`resolveModule()` 先查映射，未映射的 `std` / `std.compat` 仍返回 undefined。
- F12 兜底 `findDefinitionInIncludes()`：从当前文档的 `#include` / `import` 出发 BFS，普通文件上限 100、含模块 import 上限 300、总字节 8 MB，结果缓存 2 分钟；命中后台补索引。
- 模块入口额外加一层深度（默认 3），覆盖 `std.cc` → 聚合头 → 声明；`completeFallback()` 统一返回完整范围。
- 宏包裹声明（libstdc++ 的 `_GLIBCXX_BEGIN_NAMESPACE_CONTAINER` 等）可能被提取器漏掉；增加文本级声明兜底：`class/struct/union/enum`、`#define` 为强候选，`using`/`typedef` 为弱候选，跳过注释与字符串。`std::vector` 因此能从 `<vector>` 的 `pmr` 别名继续走到 `bits/stl_vector.h` 的 `class vector`。
- 兜底解析不要求 `isSupportedSourceFile`：`<vector>` 等无扩展名头文件必须能解析。

### 31.3 接入与验收

- Worker 新增 `definitionFallback` RPC；controller 传当前文档文本与光标限定名 scope；provider 在索引候选为空时调用，返回完整 `Location`，并跳过当前位置。
- `test/stdlib.test.ts`（4）：只解析根不扫描、`printf` 闭包与深度 1/2、宏包裹声明的文本兜底、`std`/`std.compat` 映射与 pinned 清理。
- `test/projectConfig.test.ts`：include 条目规范化、`scan:false`、`modules`、`resolveDepth` 夹紧。
- `acceptance:stage1` 增加模拟 sysroot：`<stdio.h>` 解析、`printf` 兜底、`std::vector` 跳过 pmr 别名、`import std` 模块映射与 `printf` 兜底。
- `npm run check`：23 个测试文件、185 个测试通过。

### 31.4 本机 MinGW 实测

- 工具链：`C:\software\x86_64-16.2.0-release-posix-seh-ucrt-rt_v14-rev1\mingw64`，GCC 16.2。
- `<stdio.h>` → `x86_64-w64-mingw32/include/stdio.h`；`printf` → 同文件第 349 行（0 基）。
- `<vector>` → `include/c++/vector`；`std::vector` → `include/c++/bits/stl_vector.h` 第 459 行（`class vector`）。
- `import std` → `include/c++/bits/std.cc`；`import std;` 下 `std::vector` 同样到达 `bits/stl_vector.h`。
- 临时实测文件不提交；提交测试使用临时 sysroot，不写死本机路径。

### 31.5 边界

- 不调用编译器、不读 `compile_commands.json` / CMake / Kbuild、不展开宏、不判断 `#if`、不读 BMI / `.pcm`。
- 兜底只按当前文档的直接/传递 include 找同名声明，不处理重载决议与模板特化；返回第一个强候选。
- 未配置 `modules` 时 `import std;` 仍不跳转；`scan:false` 根不参与全量索引，搜索不到系统头里的符号，只能通过 include 跳转与 F12 兜底到达。

## 32. 0.1.33：搜索/查找体验第一版

### 32.1 问题

- `SearchOptions.kinds/scope/currentLine` 在 `store.search` 中未生效；搜索只有 FTS 前缀 + 同文件排序，没有过滤、分页、分组。
- Webview 结果是扁平列表；过滤只能靠肉眼，500 条截断后再过滤会漏结果。
- Ctrl/Cmd+T 不传当前文件；Shift+F12 的 includer 顺序没有 ORDER BY，结果不稳定；侧边栏 `KIND_ORDER` 漏了 dts 种类。
- 诊断/代码检查按用户要求放到下一批；本批不升 schema、不触发重建。

### 32.2 后端

- `SearchOptions` 增加 `modules/pathPrefix/offset/preferCurrentFile/preferCurrentScope`；新增 `SearchPage { items, hasMore }`。
- `SqliteStore.searchPage()`：
  - SQL 内过滤 kind / module（空串 = 无模块）/ 目录前缀；相对前缀按 `/prefix/` 路径段匹配，绝对前缀从头比较，Windows 转小写。
  - 排序：精确同名 → 当前文件/行距离 → 当前 scope（`enclosingScope`，软偏好）→ 条件分支 → bm25 → `s.id ASC`。
  - `LIMIT ? OFFSET ?` 一次取 `limit + 1` 计算 `hasMore`；offset 上限 10000，稳定 tiebreaker 保证跨页不重复/不丢行。
- `search()` 保留为 `searchPage().items` 包装；新增 `listModules()` 按 `files.module_name` 分组（默认 500）。
- `filesIncluding()` 增加 `ORDER BY f.path ASC`，引用与调用层级的 includer 顺序稳定。
- `IndexerService.searchPage()/listModules()` 与 Worker `searchPage/listModules` RPC 接通。

### 32.3 前端

- `IndexController.searchPage()` 统一构造 `SearchOptions`，用 `codeatlas.search.maxCandidates` 截断总候选；`listModules()` 供筛选下拉。
- `SearchPanel`：
  - 保存最后一次有效编辑器 URI/行，避免 Webview 获得焦点后 `activeTextEditor` 为空导致“当前文件优先”失效。
  - 过滤栏：种类、模块、目录前缀；开关：当前文件优先（默认开）、当前作用域优先（默认关）。
  - 分组：None / Kind / Module / Directory；保留扁平索引供键盘导航。
  - 每页 200 条 Load More；`hasMore` 由后端返回；`error` 消息在 UI 显示。
  - 输入事件立即递增 requestId 再防抖，旧响应直接丢弃；结果 DTO 增加 moduleName/scope/role。
- `CodeAtlasWorkspaceSymbolProvider` 传入活动编辑器 URI/行，Ctrl/Cmd+T 也优先当前文件与光标附近。
- 抽出 `src/extension/symbolKinds.ts`，侧边栏与搜索面板共用种类顺序/标签/图标；补 `dts_node`/`dts_label`，修复 dts 符号在侧边栏消失。

### 32.4 验证

- `test/store.test.ts` +3：过滤（kind/module/path）、分页无重复/漏项、当前文件/scope 开关；`listModules` 与 includer 路径排序断言。
- `test/indexer.test.ts` +1：`searchPage` 两页与 `listModules` 集成。
- `acceptance-stage3`：增加 `searchPage` 分页、kind/path 过滤与 `listModules` 断言。
- `npm run check`：23 个测试文件、189 个测试通过。
- 限制：Webview 过滤/分组/Load More 的 UI 交互尚未在真实 VS Code 窗口做人工验收；分组计数只代表已加载页；FTS 仍是分词前缀匹配。

## 33. 0.1.34：目录内文本关键字搜索

### 33.1 需求与边界

- 用户需要“指定目录下按关键字搜文件内容”，与现有符号搜索（FTS5 只查符号名）区分。
- 确认首版只搜 C/C++ 源文件、头文件和 dts/dtsi；字面量匹配，支持大小写与整词，不做正则。
- 不读 SQLite、不写索引、不改 schema；索引关闭时仍可使用。

### 33.2 实现

- 新增 `src/core/sourceText.ts`：统一 `decodeSource()`（UTF-8 + BOM）与 `isProbablyBinary()`（前 8 KiB NUL 探测）；`indexer.ts` 改为共用。
- 新增 `src/core/textSearch.ts`：
  - `scanFolders([root])` 枚举文件并应用 exclude/大小/符号链接规则；结果按路径排序。
  - 逐文件读取，二进制跳过；按行做转义后的字面量匹配；`wholeWord` 检查两侧 `[A-Za-z0-9_]`。
  - 返回 0-based UTF-16 位置、预览（含 `previewMatchStart`）与前后 2 行上下文。
  - 上限：20000 文件、1000 条命中、单文件 100 条、查询 200 字符；`shouldStop` 协作取消。
- 新增 `src/worker/textSearchWorker.ts`：
  - 独立 Worker，`textSearch` / `cancelTextSearch` RPC；`searchId` 取消 token。
  - `textSearchProgress` 200ms 节流；无 init、不打开 SQLite。
- `esbuild.mjs` 增加 `dist/textSearchWorker.js` 入口。
- 新增 `src/extension/textSearchPanel.ts`：
  - 独立 Webview；命令 `CodeAtlas: Search Text in Folder`，Explorer 右键文件夹直接带入。
  - 工作区根下拉、绝对路径输入、`Browse…`；显式 Search/Cancel；Aa/整词。
  - 结果按文件分组，显示行列、命中预览、上下文；Enter/单击跳转，Ctrl/Cmd+Click 侧开。
  - `requestId` + `searchId` 丢弃旧响应；面板懒启动独立 Worker，关闭时终止。
- `src/extension.ts` 注册面板与命令；`package.json` 增加命令、视图标题与 Explorer 右键菜单、`acceptance:stage6`。

### 33.3 验证

- 新增 `test/textSearch.test.ts`（7）：字面量/大小写/整词、上下文与位置、BOM/CRLF、exclude/二进制/超大/非源码跳过、每文件/总数截断、取消、非目录根、sourceText 守卫。
- 新增 `scripts/acceptance-stage6.mjs`：独立 Worker 的命中位置、exclude、二进制、整词、大小写、上限与 progress 事件。
- `npm run check`：24 个测试文件、196 个测试通过；`acceptance:stage6` 通过。
- 边界：仅 UTF-8、仅 C/C++/DTS、字面量单行；不解析 `.gitignore`/`search.exclude`；Webview UI 仍需真实 VS Code 手工验收。

## 34. 0.1.35：工作区诊断汇总与严重级别

### 34.1 需求与边界

- 现有诊断只覆盖打开/保存的文件，缺少工作区级视图：解析失败文件、未解析 import、重复模块接口只能逐文件查看。
- 规则只能开关，不能按规则调整 Error/Warning/Information。
- 本批只做“汇总 + 列表跳转 + 严重级别”，不实现 Quick Fix、未使用 include、include 环、错误行分布与 L3 lint。
- 不聚合未解析 include：仍由 L2 规则逐文件检查，避免命令触发全工作区 include 磁盘解析。
- 不改 schema，复用 `files.parse_errors`、`files.module_name` 与 `file_imports`。

### 34.2 实现

- `src/core/modules.ts` 统一导出 `MODULE_INTERFACE_EXTENSIONS` 与 `MODULE_INTERFACE_PATTERN`，`indexer.ts`、`definitions.ts`、`store.ts` 共用，避免 SQL 与正则漂移。
- `src/core/types.ts` 新增 `UnresolvedImportSummary`、`DuplicateModuleInterface`、`WorkspaceDiagnosticsReport`。
- `SqliteStore` 新增：
  - `unresolvedImportCount()` / `listUnresolvedImports(limit)`：跳过空名、`std`、`std.*` 与模块分区，只统计索引中不存在的模块；按引用文件数降序、模块名升序。
  - `duplicateModuleInterfaceCount()` / `listDuplicateModuleInterfaces(limit)`：只统计 `.cppm/.ixx/.mpp/.ccm/.cxxm`，按模块名分组后取文件；`.cpp` 实现单元不计入。
- `IndexerService.workspaceDiagnostics()`：解析错误文件上限 200、未解析 import 与重复接口各 50；总数完整，任一列表截断时置 `truncated`。
- Worker 新增 `workspaceDiagnostics` RPC；`IndexController` 暴露同名方法。
- 新增 `src/extension/workspaceDiagnostics.ts`：
  - 报告写入 `CodeAtlas C++` Output；
  - QuickPick 列出解析错误文件（错误数）和重复接口文件（模块名），选中打开；
  - 未解析 import 只写 Output，不写入 Problems。
- `CodeAtlas: Show Index Health` 增加未解析 import 与重复模块计数，动作可打开完整报告；新增 `CodeAtlas: Show Workspace Diagnostics` 命令。
- 严重级别：`DEFAULT_DIAGNOSTIC_SEVERITIES` + `DiagnosticsConfig.severity`；`normalizeDiagnosticsConfig` 校验并补默认值，registry 在规则返回后覆盖 issue 级别；`readDiagnosticsConfig` 改为复用同一归一化。
- `package.json` 新增 `codeatlas.diagnostics.severity` 设置（每规则 enum）。

### 34.3 验证

- `test/store.test.ts` 增加未解析 import 与重复接口查询用例（去重计数、std/分区/已存在模块排除、实现文件排除、路径排序）。
- `test/diagnostics.test.ts` 增加严重级别覆盖与非法值归一化用例。
- `test/indexer.test.ts` 增加独立工作区的 `workspaceDiagnostics()` 集成用例。
- `scripts/acceptance-stage5.mjs` 增加解析错误文件、未解析 import、重复接口、截断与严重级别断言。
- `npm run check`：24 个测试文件、201 个测试通过；`acceptance:stage5` 通过。
- 限制：列表有上限；不计算错误行分布；工作区级问题不进 Problems；重复模块只按接口扩展名判断，不分析 C++ 模块语义。

## 35. 0.1.36：提示与签名

### 35.1 需求与边界

- §3.2 的 Signature Help、Hover 增强、`#include`/`import` 目标 Hover、语义高亮开关。
- 用户选择本轮不做 Inlay Hints，先评估噪声；不引入参数/类型 Inlay 设置。
- 保持语法级：不做类型推导、重载决议、宏展开、clangd 集成；不升 schema。
- 索引不保存完整声明/参数/文档注释，Hover/Signature Help 按需读取声明文件。

### 35.2 实现

- `src/core/syntax.ts`：`SyntaxSnapshot.calls` + `collectCallSites()`，记录被调用名、`::` 作用域、参数列表与顶层实参范围；最多 500 个调用点、64 个实参；注释参数不计数。`calls.ts` 导出 `calleeName`、新增 `calleeScope`。
- 新增 `src/core/callContext.ts`：AST 无法表示未闭合 `foo(` 时，文本扫描未闭合括号、被调用名/作用域与顶层逗号数；跳过控制语句、字符串和注释。
- 新增 `src/core/declaration.ts`：
  - 从符号名行附近的有界窗口找声明起点/终点，函数体/类型体在 `{` 截断，变量大括号初始化保留到 `;`；
  - 宏按反斜杠续行收集，不展开；
  - 解析多行参数、默认值、函数指针参数名；
  - 提取 `//` / `/** */` 文档注释与 Doxygen `@param`。
- 新增 `src/extension/declarationReader.ts`：`openTextDocument` + `lineAt` 读取符号行前后 20/80 行，按 URI+version 缓存 128 条；dirty 文档回退索引签名。
- Hover：
  - 指令优先：include/header unit 显示只读解析路径与 indexed 状态；import/module 显示索引文件数/首个路径/import/export 计数或映射源；
  - 普通符号用 `kindsForCursor` + `qualifierBeforeCursor` 收敛、按位置去重、最多 5 个；
  - 展示完整声明、文档注释、`@param` 参数说明；宏只显示 `#define` 声明与续行；失败回退 `record.signature`。
- Signature Help：`SyntaxController` 注册 `(`/`,` 触发；AST 调用点缺失时用 `findCallContextAt`；`findDefinitions(..., ['function','method'])` 最多 3 个候选；参数来自声明解析，`activeParameter` 按实参位置夹紧。不做重载决议；宏、构造、函数指针不显示。
- include/module 只读解析：新增 `resolveIncludeInfo`（`indexMissing:false,scanFallback:false`）与 `resolveModuleInfo`（`resolveModule` 可选 `indexMissing:false`，检查 store 索引状态）；Controller/Worker 暴露 RPC。
- 语义高亮：新增 `codeatlas.syntax.semanticHighlighting`（默认 true）；Provider 关闭时返回空 token，配置变化触发 `onDidChangeSemanticTokens`。
- 指令范围：`IncludeDirective`/`ModuleDirective` 增加行内 `start/end`，用于 Hover 下划线。

### 35.3 验证

- 新增 `test/declaration.test.ts`（8）：多行签名、模板/属性、宏续行、大括号初始化、文档注释边界、未命名参数、函数指针参数名、`@param` 续行。
- 新增 `test/callContext.test.ts`（4）：未闭合调用、命名空间/成员调用、嵌套/模板调用、控制语句/字符串/注释/已闭合调用。
- `test/syntax.test.ts` 增加调用点/作用域/实参/注释参数断言；`test/directives.test.ts` 增加指令范围断言；`test/diagnostics.test.ts` fixture 补 `calls`。
- 新增 `scripts/acceptance-stage7.mjs`：`syntax.calls`、`resolveIncludeInfo`、`resolveModuleInfo` 的 Worker 契约。
- `npm run check`：26 个测试文件、214 个测试通过；`acceptance:stage7` 通过。
- 限制：Hover/Signature Help 的真实 VS Code Markdown/参数切换 UI 仍需手工验收；include Hover 不触发 F12 的引号 include 工作区扫描；dirty 文档回退首行签名；不实现 Inlay Hints。

## 36. 0.1.37：核心补全

### 36.1 需求与边界

- §3.3 补全；用户选择“核心补全”：局部变量/参数、轻量成员、关键字/片段、include 路径、import 模块名、来源分组与有限模糊匹配。
- 不做自动 `import` / 自动补 `#include` 的 `additionalTextEdits`，不做 clangd 等 Provider 的跨来源去重；宏参数补全、完整类型推导不在本轮。
- 成员只做语法级类型提示：局部变量的声明类型名或 `this` 所在 class/struct/union；推断不出时回退当前文件成员。
- include 补全只读候选根下一层目录，不递归、不写索引；拒绝 `..`、绝对路径和根目录逃逸。
- 不升 schema；不需要重建索引。

### 36.2 实现

- 新增 `src/core/completion.ts`：`matchCompletionScore`（大小写不敏感前缀 > 驼峰/下划线分段前缀 > 子序列 > 单字符编辑/换位）；关键字复用 `syntax.ts` 导出的 `CPP_KEYWORDS`，过滤 `pre`/`post`/`assert`；`COMPLETION_SNIPPETS` 提供 for/while/switch/namespace/class/struct。
- `src/core/locals.ts`：新增 `visibleLocalsAt()`（作用域 + 声明位置 + 同名最新）与 `memberCompletionAt()`（`obj.`/`ptr->` + 已输入部分成员名与替换起点）。
- `src/core/directives.ts` / `src/core/modules.ts`：新增未闭合 `#include` / `import` 前缀解析，返回前缀与替换起点；注释后的文本不识别。
- Store：`SqliteStore.listMembers(scope, limit)` 只查 `field/method/enumerator`，`scope` 精确或 `::` 后缀匹配；`IndexerService.listMembers()` 透传。
- include 补全：`IndexerService.includeCompletion(filePath, prefix, quoted, limit)` 复用 include 解析口径（当前目录、include 根、`include/`、`include/uapi/`、`arch/<arch>/include/`、推断项目根与祖先目录），最多 32 个根、单目录检查 1000 项、总候选 100；目录带 `/`，文件只留源码/头文件扩展名。
- Worker/Controller：新增 `members` 与 `includeCompletion` RPC 及对应方法。
- Provider 重写：
  - 触发字符 `: . > " < /`；未闭合 include/import 先分流，已闭合指令内不提供符号补全；
  - 成员由局部类型或 `this` 容器查询 `listMembers`，失败回退当前文件成员；
  - 普通补全依次加入局部变量、模块导出、关键字/片段、全局 FTS 前缀候选，按名字去重；
  - `sortText` 分组 0 局部、1 成员、2 模块导出、3 模块名、4 include、5 关键字、6 片段、7 全局；`filterText` 用实际插入文本；每个 await 后检查取消。
- 设置：新增 `codeatlas.completion.snippets`（默认 false）。

### 36.3 验证

- 新增 `test/completion.test.ts`（9）：模糊匹配四档、关键字/片段、`visibleLocalsAt` 作用域/遮蔽/未来声明、成员 `./->`/替换位置、include/import 前缀与注释/闭合排除。
- `test/store.test.ts` 增加 `listMembers` 精确/后缀/kind/limit；`test/indexer.test.ts` 增加 include 补全的目录/扩展名过滤、`..`/绝对路径拒绝与上限。
- 新增 `scripts/acceptance-stage8.mjs`：`members`、`includeCompletion`、`listModules`、`search` 的 Worker 契约。
- `npm run check`：27 个测试文件、225 个测试通过；`acceptance:stage8` 通过。
- 限制：CompletionItem 的分组排序、片段开关与 clangd 共存仍需在 VS Code UI 手工验收；成员候选不做重载/模板/宏类型推导；不提供自动 import/include 编辑。

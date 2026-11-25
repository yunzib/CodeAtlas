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

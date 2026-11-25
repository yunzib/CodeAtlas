# 阶段二工作日志：语法提示与侧边栏浏览

- 日期：2026-11-25
- 阶段：二 / Stage 2
- 状态：代码与打包后 Worker 验收完成；VS Code UI 人工验收由用户后续安装执行
- 对应验收：打开单文件即有语法提示；侧边栏可浏览

## 1. 阶段目标

在阶段一索引链路之上补齐编辑器内的语法级能力：

1. 诊断：显示 Tree-sitter 解析错误。
2. 悬停：展示符号种类、限定名、签名与位置。
3. 补全：按前缀返回已索引符号。
4. 语义高亮：注释、字符串、类型、函数、宏、关键字等。
5. 折叠：函数、类、命名空间、复合语句、预处理分支与多行注释。
6. 当前文件大纲与 Explorer 侧边栏：按模块/文件、符号种类浏览。
7. 单文件模式：没有工作区目录时仍提供语法高亮、折叠与诊断。

## 2. 交付内容

### 2.1 共享解析服务

- `src/core/parser.ts`
  - `CppParser.createSharedInstance()`：复用已加载的 `Language`，为语法提示创建独立 `Parser`。
  - 原因：web-tree-sitter 的 `Parser` 不可重入；索引解析与交互分析可能同时进行，但 grammar 是只读的。
- `src/core/indexer.ts`
  - `createSyntaxParser()`：从索引解析器派生语法解析器。
  - `listFiles()`：供侧边栏读取文件列表。
- `src/worker/indexWorker.ts`
  - `syntax` RPC：分析单文档并返回诊断/折叠/语义标记。
  - `files` RPC：返回已索引文件。
  - Worker 初始化时同时创建索引解析器与语法解析器。

### 2.2 语法分析核心

`src/core/syntax.ts`：

- `SyntaxService`：按 URI + 文档版本缓存快照，最多缓存 8 个文档。
- `collectDiagnostics()`：遍历 `ERROR` / `MISSING` 节点，最多 200 条。
- `collectFoldingRanges()`：函数、类、结构体、联合、枚举、命名空间、复合语句、预处理分支、多行注释。
- `collectSemanticTokens()`：
  - 注释、字符串、数字、类型、类/结构体/枚举、函数/方法、宏、字段、变量、关键字、修饰符、运算符。
  - 多行节点按行拆分，保证 token 不跨行。
  - 排序并过滤重叠，满足 VS Code 语义标记协议。
- 输出为纯数据，不依赖 vscode，便于单元测试。

### 2.3 VS Code Provider

`src/extension/syntaxProviders.ts`：

- `SyntaxController`：
  - 注册悬停、补全、大纲、折叠、语义标记 Provider。
  - 监听文档打开/修改/关闭，300ms 防抖刷新诊断。
  - 同一文档版本只发起一次分析，三个 Provider 共享结果。
  - 超过 2MB 的文档跳过交互式语法分析。
- 悬停：最多 5 个候选，展示种类、限定名、签名、相对路径与条件标记。
- 补全：前缀至少 2 个字符，最多 100 项，保持 Store 的候选顺序。
- 大纲：使用 SymbolStore 的当前文件符号。
- 折叠与语义标记：消费 Worker 快照。

### 2.4 侧边栏

`src/extension/symbolTree.ts`：

- Explorer 视图 `codeatlas.symbols`（CodeAtlas Symbols）。
- 根节点：
  - 有模块名的文件按 `module <name>` 分组。
  - 普通文件按路径排序。
- 文件节点：按符号种类分组（Namespaces、Classes、Structs、Functions…）。
- 符号节点：点击执行 `codeatlas.openSymbol`，打开文件并定位。
- 索引进入 ready、文件增量更新完成后自动刷新；也提供 `CodeAtlas: Refresh Symbol Tree`。

### 2.5 单文件模式

`src/extension/controller.ts`：

- 没有工作区目录时仍启动 Worker，但跳过扫描与 watcher。
- 索引库回退到扩展存储目录；工作区存在时仍使用 `<workspace>/.vscode/cache/codeatlas/`。
- 语法高亮、折叠、诊断可用；悬停/补全因没有索引结果而为空。

### 2.6 工程配置

- `package.json`
  - 新增 `CodeAtlas Symbols` Explorer 视图。
  - 新增 `codeatlas.refreshSymbols` 命令与视图标题按钮。
  - 保留原有搜索/跳转/重索引命令。
- `scripts/acceptance-stage2.mjs`：打包后 Worker 的语法分析与单文件模式验收。

## 3. 关键设计决策

| 决策 | 原因 |
|---|---|
| 语法解析器与索引解析器分开实例 | `Parser` 不可重入；`Language` 只读可共享，避免重复加载 WASM |
| 快照按 URI + 版本缓存 | 诊断/折叠/语义三个 Provider 会针对同一版本各调用一次 |
| 语义标记在 Worker 生成 | 主线程不做 Tree-sitter 遍历，避免大文件阻塞 UI |
| 诊断只针对打开文档 | 工作区级诊断会放大解析成本，阶段二不承诺 |
| 补全只做前缀匹配 | 阶段二没有类型信息，不做成员/重载感知补全 |
| 单文件模式启动 Worker 但不索引 | 满足“打开单文件即有语法提示”，同时不伪造工作区索引 |
| 侧边栏按模块/文件/种类分组 | 与“文件/模块树、符号分组”验收对应，且保持惰性加载 |

## 4. 验证记录

### 4.1 自动化检查

```text
npm run check
  → tsc --noEmit：通过
  → check:comments：23 个文件通过
  → vitest：5 个测试文件、24 个测试通过
```

新增 `test/syntax.test.ts` 覆盖：

- 合法源码无诊断；损坏源码有诊断。
- 结构体/函数/嵌套块折叠；多行注释折叠。
- 注释、结构体、函数、方法、字段、关键字、数字、宏的语义分类。
- 语义标记按行列排序且不重叠。
- 同 URI + 版本命中缓存。

### 4.2 打包后 Worker 验收

```text
npm run acceptance:stage2
[acceptance2] files: 1 symbols: 3
[acceptance2] folds: 2 tokens: 12
[acceptance2] diagnostics (broken): 1
[acceptance2] single-file folds: 2
[acceptance2] PASS: stage-two syntax analysis and single-file mode
```

覆盖：

- 有工作区：索引文件、读取符号、语法分析、损坏源码诊断。
- 无工作区：Worker 初始化后语法分析仍可用。

### 4.3 VSIX

```text
npm run package
→ codeatlas-cpp-0.0.1.vsix
→ 13 个文件，约 1.12 MB
→ dist/extension.js 18.3 KB
→ dist/indexWorker.js 128.9 KB
```

## 5. 修复的问题

1. `CompletionItem` 构造函数误用 `SymbolKind`，补充 `CompletionItemKind` 映射。
2. 类内成员函数名是 `field_identifier`，原逻辑标成 property；现按函数名判定为 method。
3. 单行注释没有折叠范围，测试改为验证多行注释折叠。
4. 无工作区时控制器提前返回，导致单文件语法提示不可用；现允许 Worker 在无工作区下启动。

## 6. 已知限制与风险

- 补全没有类型信息，不支持 `obj.` 成员补全、重载筛选或模板参数补全。
- 诊断消息为通用的 `Syntax error` / `Missing <token>`，可能对新语法产生误报。
- 单文件模式只提供语法高亮、折叠与诊断；悬停/补全需要工作区索引。
- 关闭 `codeatlas.index.enabled` 会停止 Worker，语法提示同时不可用。
- 语义分类是语法级启发式，同名变量/函数在不同上下文可能得到不同分类。
- 每次文档版本变化仍完整重解析，尚未使用 Tree-sitter 增量编辑。
- 侧边栏根节点最多 5000 个文件、每文件最多 5000 个符号，尚无分页。
- 未在真实 VS Code 窗口中做人工 UI 验收；用户计划后续安装 VSIX 测试。

## 7. 下一阶段入口

阶段三：L1 用户配置；Webview 全局搜索。

进入阶段三前建议先完成：

1. 用户安装 VSIX，验证语义高亮、折叠、诊断、悬停、补全与侧边栏。
2. 观察大文件下的语义标记性能与诊断噪声。
3. 再实现 L1 配置与 Webview 搜索，避免在未验证的语法体验上继续叠加 UI。

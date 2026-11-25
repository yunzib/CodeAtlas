# 阶段三工作日志：L1 配置与 Webview 全局搜索

- 日期：2026-11-25
- 阶段：三 / Stage 3
- 状态：代码与打包后 Worker 验收完成；Webview UI 人工验收由用户后续安装执行
- 对应验收：L1 配置生效；无构建文件时搜索输入即响应

## 1. 阶段目标

1. 让 L1 用户配置真正参与索引与排序：
   - `includePaths`：把工作区外目录纳入扫描。
   - `defines`：影响条件编译分支的候选排序。
2. 实现 Webview 全局搜索：
   - 输入即查询、结果列表、键盘选择。
   - Enter 跳转，Ctrl/Cmd+Click 侧开。
   - 不依赖任何构建文件或外部进程。
3. 保持架构红线：SQLite FTS5 粗筛、展示层高亮、无 LSP/原生进程。

## 2. 交付内容

### 2.1 L1 includePaths

- `src/core/indexer.ts`
  - 新增 `scanRoots()`：工作区根目录 + `includePaths`。
  - 相对路径按每个工作区根目录展开；绝对路径直接使用；去重后交给扫描器。
  - 工作区外文件同样进入索引与定义跳转。
- `src/core/types.ts`、`package.json`、README 更新配置语义。

### 2.2 L1 defines 排序

- `src/core/extractor.ts`
  - `extractSymbols(tree, uri, defines)` 新增 L1 宏参数。
  - `WalkContext.conditionScore` 沿嵌套条件累加。
  - 识别 `#ifdef NAME`、`#ifndef NAME`、`defined(NAME)`、`!defined(NAME)` 的简单正向/负向匹配。
  - `condition` / `conditional` 标记保持不变，不产生“活跃/非活跃” UI 标记。
- `src/core/types.ts`
  - `ExtractedSymbol.conditionScore`。
- `src/core/store.ts`
  - `symbols.condition_score` 列；搜索与定义排序在 `conditional ASC` 后使用 `condition_score DESC`。
  - `SCHEMA_VERSION` 从 1 升到 2；旧索引会重建。
- `src/core/indexer.ts`
  - 解析时传入 `this.config.defines`。

### 2.3 Webview 全局搜索

- `src/extension/searchPanel.ts`
  - 单例 `WebviewPanel`，命令 `codeatlas.openSearch`。
  - 输入 120ms 防抖；`requestId` 丢弃过期响应。
  - 结果展示：种类、名字、限定名、相对路径:行号、签名、条件标记。
  - 客户端转义与安全高亮；CSP 使用 nonce，不加载外部资源。
  - ↑/↓ 选择，Enter 跳转，Ctrl/Cmd+Click 在侧边打开。
- `src/extension/controller.ts`
  - `search(query, currentUri?, currentLine?)` 支持同文件/光标上下文排序。
- `src/extension.ts`、`package.json`
  - 注册命令 `CodeAtlas: Search Symbols`。

### 2.4 测试与验收

- `test/extractor.test.ts`：L1 defines 只改变 `conditionScore`，不改变条件标记。
- `test/store.test.ts`：无条件分支优先；条件分支按 `conditionScore` 排序。
- `test/indexer.test.ts`：`includePaths` 把工作区外目录纳入索引。
- `scripts/acceptance-stage3.mjs`：L1 配置 + 搜索延迟验收。

## 3. 关键设计决策

| 决策 | 原因 |
|---|---|
| includePaths 作为额外扫描根 | 直接复用扫描/增量/存储链路，避免引入 include 解析器 |
| defines 只生成排序分 | 遵守“不做活跃分支判断”的架构红线 |
| condition_score 持久化 | 每次搜索重新计算宏匹配会把成本压到查询路径；索引时计算一次更稳 |
| schema 版本升到 2 | 新增列；无迁移逻辑时按既有策略重建索引 |
| Webview 防抖 + requestId | 输入即响应，同时避免乱序响应覆盖新结果 |
| 客户端高亮/选择 | 索引层只返回受限候选，展示层不回调扩展宿主做逐字符处理 |
| CSP nonce + 无外部资源 | Webview 只渲染本地数据，降低注入面 |

## 4. 验证记录

### 4.1 自动化检查

```text
npm run check
  → tsc --noEmit：通过
  → check:comments：24 个文件通过
  → vitest：5 个测试文件、26 个测试通过
```

### 4.2 打包后 Worker 验收

```text
npm run acceptance:stage3
[acceptance3] files: 2
[acceptance3] external symbol: ExternalType
[acceptance3] conditional ranking: 4:1, 8:-1
[acceptance3] search avg: 0.9 ms
[acceptance3] PASS: L1 config and responsive search
```

覆盖：

- 工作区外的 `external.h` 被 `includePaths` 索引。
- `CONFIG_SMP` 正向分支 `conditionScore=1` 排在负向分支 `-1` 前。
- 连续 5 次搜索往返平均 0.9ms（本机内存库）。

### 4.3 VSIX

```text
npm run package
→ codeatlas-cpp-0.0.1.vsix
→ 13 个文件
→ dist/extension.js 约 27 KB
→ dist/indexWorker.js 约 130 KB
```

## 5. 修复的问题

1. 条件分排序最初先判断正向 `defined(NAME)`，导致 `!defined(NAME)` 被误判为正向；改为先判断否定形式。
2. Webview 高亮最初先转义再正则替换，可能把 `&lt;` 中的字符包进 `<mark>`；改为按原文分段后分别转义。
3. 验收脚本对条件分支行号预期偏一行；按实际 0-based 行号修正。
4. `SCHEMA_VERSION` 升级后，旧索引按设计重建，避免缺列查询失败。

## 6. 已知限制与风险

- `defines` 只识别简单宏测试；复杂表达式、`#elif`、`#else` 不计算倾向分。
- 工作区外 `includePaths` 的变化没有独立 watcher，需要重新索引。
- schema 升级会触发一次全量重建；大库首次打开成本明显。
- Webview 结果最多受 `codeatlas.search.maxCandidates` 限制，尚未分页。
- Webview UI 未在真实 VS Code 窗口中人工验收；自动化只验证 Worker 数据链路。
- 搜索延迟数字来自本机内存库测试，不代表 Linux 内核全量索引的真实磁盘/内存压力。

## 7. 下一阶段入口

阶段四：`.cppm` 模块映射与 import 图；C++26 高亮/折叠/悬停。

进入阶段四前建议：

1. 用户安装 VSIX，验证 Webview 搜索、L1 配置、侧边栏与语法提示。
2. 在真实内核子集上确认 schema 2 重建后的索引时间与搜索延迟。
3. 再实现模块映射与 import 图，避免在没有真实体验反馈时扩大模块范围。

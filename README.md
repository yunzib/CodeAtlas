# CodeAtlas C++

零配置、Source Insight 风格的 C/C++ 符号索引与阅读辅助（VS Code 扩展）。

Zero-config, Source Insight-style C/C++ symbol indexing for VS Code.

## 当前阶段 / Current Stage

阶段四：索引 + 语法提示 + L1 配置 + Webview 搜索 + Modules/C++26。

- 打开工作区即后台扫描 C/C++ 源文件，无需 `compile_commands.json`、CMake 或 Makefile。
- Tree-sitter 语法级提取函数、类、结构体、枚举、宏、类型别名、变量与 C++20 Modules 信息。
- SQLite + FTS5 持久化索引，支持前缀搜索、大小写与驼峰/下划线片段匹配。
- 全局符号搜索（`Go to Symbol in Workspace`）与基于名字的定义跳转。
- 诊断、悬停、前缀补全、语义高亮与折叠；当前文件可在大纲中浏览。
- Webview 全局搜索：输入即查询、键盘选择、Enter 跳转、Ctrl/Cmd+Click 侧开。
- L1 配置：`includePaths` 扩展扫描目录；`defines` 仅用于条件分支排序。
- 模块映射：记录 `export module` / `import` 边；侧边栏展示模块 Imports/Exports；import 后补全模块导出。
- C++26：contract、reflection（`^^`）与 splice（`[: :]`）的语义高亮、折叠与悬停说明。
- 文件保存/删除触发增量索引，索引库落盘到工作区 `.vscode/cache/codeatlas/`。
- 条件编译的所有分支都参与索引，仅按条件标记降权，不做“活跃宏”判断。
- 没有工作区目录时仍提供单文件语法高亮、折叠与诊断。

Stage four: modules and C++26 support on top of indexing and syntax assistance.

## 使用 / Usage

1. 安装 VSIX（`codeatlas-cpp-*.vsix`）。
2. 打开包含 C/C++ 源码的工作区，状态栏显示索引进度。
3. `Ctrl/Cmd+T` 搜索工作区符号；`F12`/`Ctrl+Click` 跳转定义。
4. 悬停查看签名与位置；输入两个字符以上可获得索引符号补全。
5. 点击 Activity Bar 的 CodeAtlas 图标，展开 `Symbols` 浏览模块、文件、imports、exports 与符号分组。
6. 点击侧边栏标题栏的搜索图标，或执行命令 `CodeAtlas: Search Symbols`，在编辑区打开 Webview 搜索。
7. 在 `.cppm` 文件 `import foo;` 后，输入 `foo::` 或标识符前缀可获得模块导出补全。
8. 命令面板提供 `CodeAtlas: Reindex Workspace`、`CodeAtlas: Show Index Status` 与 `CodeAtlas: Refresh Symbol Tree`。

## 定义跳转 / Navigation

- `F12` / `Ctrl+Click` 直接跳到 Store 排名最高的候选，不再弹出多候选选择框。
- 先用语义标记限定符号种类：基类/类型位置只匹配类、结构体、枚举、别名；变量位置只匹配变量，避免同名变量抢占。
- 排序：定义优先于声明，其次同文件、无条件分支、L1 defines 倾向分与距离。
- 类/结构体/枚举的前向声明标记为 `declaration`，不会抢占真正的 `definition`。
- 需要浏览重载或全部候选时，使用 `Ctrl/Cmd+T` 工作区符号搜索或 Webview 搜索。

## 右侧布局 / Right Side Layout

VS Code 不允许扩展把侧边栏视图直接声明到右侧 Secondary Side Bar。可任选一种方式：

1. 拖动 Activity Bar 的 CodeAtlas 图标到右侧 Secondary Side Bar（推荐，VS Code 会记住布局）。
2. 点击 CodeAtlas 视图标题栏的 → 按钮，或执行命令 `CodeAtlas: Move Symbols to Right Side`，然后在列表中选择 `Secondary Side Bar`。

移动后如果不再需要左侧图标，可右键 Activity Bar 隐藏 CodeAtlas；视图仍保留在右侧。Webview 搜索面板默认在右侧编辑器组打开。

## 设置 / Settings

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `codeatlas.index.enabled` | `true` | 启用后台索引 |
| `codeatlas.index.exclude` | 常见构建/依赖目录 | 不参与索引的 glob |
| `codeatlas.index.maxFileSizeKB` | `4096` | 超过大小的文件跳过 |
| `codeatlas.index.includePaths` | `[]` | L1 额外扫描目录，相对工作区根目录或绝对路径 |
| `codeatlas.index.defines` | `[]` | L1 宏，仅参与条件分支排序 |
| `codeatlas.search.maxCandidates` | `500` | 单次查询返回上限 |

`codeatlas.index.includePaths` 用于把工作区外的目录纳入扫描；`codeatlas.index.defines` 只影响条件分支的候选排序，不做活跃分支判断。

## 开发 / Development

```bash
npm install
npm run check              # typecheck + 注释规范 + 测试
npm run acceptance:stage1  # 打包后 Worker 的索引/搜索/跳转验收
npm run acceptance:stage2  # 语法分析与单文件模式验收
npm run acceptance:stage3  # L1 配置与搜索响应验收
npm run acceptance:stage4  # 模块导出/import 图与 C++26 特性验收
npm run build              # 生成 dist/
npm run package            # 生成 VSIX
```

## 已知限制 / Known Limitations

- 不做语义分析、重载解析、模板实例化或宏展开；结果以语法名为准。
- 不读取构建系统信息；跨文件宏配置不影响索引集合。
- `defines` 只识别简单的 `#ifdef` / `#ifndef` / `defined()` 形式，用于排序而非活跃分支判断。
- 模块 import 图是文件级直达边，不做传递闭包、反向依赖或模块分区实例化。
- 模块补全只使用显式 `export` 标记且过滤字段/方法/枚举项；不解析模块导出重命名。
- C++26 支持限于语法级高亮、折叠与悬停，不求值 contract、不执行 reflection/splice。
- 工作区外 `includePaths` 的增量文件变化不会触发现成 watcher，需要重新索引。
- 补全只按工作区符号前缀匹配，不提供类型感知的成员补全。
- 诊断来自 Tree-sitter 的 ERROR/MISSING 节点，消息为通用文本，可能对部分新语法误报。
- 单文件模式（无工作区）只提供语法高亮、折叠与诊断；悬停/补全需要先建立索引。
- 关闭 `codeatlas.index.enabled` 会同时停止语法 Worker，语法提示不可用。
- 符号树最多展示 5000 个文件、每文件 5000 个符号；尚无虚拟化分页。
- Webview 搜索尚未在真实 VS Code 窗口中做人工 UI 验收。
- 索引存于工作区 `.vscode/cache/codeatlas/`；schema 升级后首次打开会重建索引。

## 许可 / License

MIT，见 `LICENSE`。第三方组件许可见 `dist/licenses/`。

# CodeAtlas C++

零配置、Source Insight 风格的 C/C++ 符号索引与阅读辅助（VS Code 扩展）。

Zero-config, Source Insight-style C/C++ symbol indexing for VS Code.

## 当前阶段 / Current Stage

当前阶段：按需索引 + 语法提示 + L1 配置 + Webview 搜索 + Modules/C++26。

- 打开 C/C++ 文件时增量索引该文件；默认不再启动全量扫描。
- 打开模块文件时按模块名自动补齐对端：`modules/x.cppm` ↔ `src/x.cpp`，即使文件名不同或不在同一目录。
- 没有工作区目录时，从打开的文件向上查找 `.git/.hg/.svn/.vscode` 或 `modules/`+`src/` 布局推断项目根，模块对端同样可用。
- 状态栏可启动/停止全量索引：点击状态栏图标，选择开始或停止。全量索引期间主图标持续旋转，相邻计数显示 `已处理/总数`，结束后自动隐藏。
- Tree-sitter 语法级提取函数、类、结构体、枚举、宏、类型别名、变量与 C++20 Modules 信息。
- SQLite + FTS5 持久化索引，支持前缀搜索、大小写与驼峰/下划线片段匹配。
- 全局符号搜索（`Go to Symbol in Workspace`）与精确同名的定义跳转。
- `static` / 匿名 namespace 的 file-local 标记：源文件私有符号不会跨文件误跳；头文件 `static inline` 保持可跳转。
- `CodeAtlas: Find References (Search)`：用 VS Code 内置搜索查找当前标识符的引用，编辑器右键可用。
- `CodeAtlas: Show Index Health`：查看文件/符号数、解析错误文件、数据库大小、进程 RSS 与 schema/grammar 版本。
- 诊断、悬停、前缀补全、语义高亮与折叠；当前文件可在大纲中浏览。
- Webview 全局搜索：输入即查询、键盘选择、Enter 跳转、Ctrl/Cmd+Click 侧开。
- L1 配置：`includePaths` 扩展扫描目录；`defines` 仅用于条件分支排序。
- 模块映射：记录 `export module` / `import` 边；侧边栏展示模块 Imports/Exports；import 后补全模块导出。
- C++26：contract、reflection（`^^`）与 splice（`[: :]`）的语义高亮、折叠与悬停说明。
- 文件保存/删除触发增量索引，索引库落盘到工作区 `.vscode/cache/codeatlas/`。
- 条件编译的所有分支都参与索引，仅按条件标记降权，不做“活跃宏”判断。
- 没有工作区目录时仍提供单文件语法高亮、折叠与诊断，并索引打开的源码及其模块对端。

Stage: on-demand indexing plus syntax, modules, and Webview search.

## 使用 / Usage

1. 安装 VSIX（`codeatlas-cpp-*.vsix`）。
2. 打开包含 C/C++ 源码的工作区；状态栏显示索引进度。
3. 打开文件后会自动增量索引该文件；若文件声明了 C++20 模块，还会按模块名补齐接口/实现与直接 import 的模块。点击状态栏播放图标可启动全量索引，运行中点击可停止。
4. `Ctrl/Cmd+T` 搜索工作区符号；`F12`/`Ctrl+Click` 跳转定义。
5. 悬停查看签名与位置；输入两个字符以上可获得索引符号补全。
6. 点击 Activity Bar 的 CodeAtlas 图标，展开 `Symbols` 浏览模块、文件、imports、exports 与符号分组。
7. 点击侧边栏标题栏的搜索图标，或执行命令 `CodeAtlas: Search Symbols`，在编辑区打开 Webview 搜索。
8. 在 `.cppm` 文件 `import foo;` 后，输入 `foo::` 或标识符前缀可获得模块导出补全。
9. 命令面板提供 `CodeAtlas: Reindex Workspace`、`CodeAtlas: Show Index Status`、`CodeAtlas: Show Index Health`、`CodeAtlas: Find References (Search)` 与 `CodeAtlas: Refresh Symbol Tree`。
10. 编辑器右键 `CodeAtlas: Find References (Search)` 会在 VS Code 搜索面板中查找当前标识符的引用；结果是文本级搜索，可能包含注释/宏/重名。

## 定义跳转 / Navigation

- `F12` / `Ctrl+Click` 直接跳到 Store 排名最高的候选，不再弹出多候选选择框。
- **`#include` 跳转**：支持 `#include "quickjs.h"` / `#include <sys/types.h>`。引号形式先相对当前文件，再查工作区、`includePaths`、文件祖先目录；最后按文件名在已扫描工作区中兜底（`third_party/quickjs/quickjs.h` 这类未写入 includePaths 的头文件也能找到）。未索引头文件会先打开，再后台补索引。
- **`import` / `module` 跳转**：光标在模块名内时直接解析到模块接口或实现对端；`import std;` 不跳转，`import <header>;` / `import "x.h";` 按 include 方式解析。
- 只按**大小写敏感的精确同名**匹配；找不到同名符号时不跳转，不再退化为前缀搜索（前缀回退是“乱跳”的根源）。
- 语义标记只影响符号种类排序，不做硬过滤：基类/类型名优先类/结构体/枚举/别名，变量名优先变量/字段。
- 光标前的 `Class::` / `ns::Class::` 限定符参与查询，排除其他类中的同名方法。
- 光标所在容器（类/命名空间/函数）通过整体声明范围精确计算；同名候选优先当前 scope 与外层 namespace。
- 命名空间内的类外定义会把外层 namespace 补进完整作用域（如 `ui::Button::effectBounds`）。
- 排序：同模块 / import 模块 → 光标 scope → 语法种类 → 定义优先 → 同文件 → 无条件分支 → L1 defines → 同文件行距。
- 类/结构体/枚举的前向声明标记为 `declaration`，不会抢占真正的 `definition`；点击类型定义本身不会跳到前向声明。
- 源文件中的 `static`/匿名 namespace 符号标记为 file-local：当前文件优先，其他文件的同名 file-local 候选会被排除；头文件 `static inline` 不标记。
- 定义排序参考当前文件的直接 `#include`：同角色、非当前文件的候选中，被 include 的头文件优先；不做传递闭包。
- 光标位于实现函数自身时，会跳过当前符号：`.cpp` 实现优先跳回同模块 `.cppm` 声明，`.cppm` 声明优先跳到 `.cpp` 定义。
- 模块对端按**模块名**配对，不依赖文件名：`text_face.cppm` 可以对应 `text_face_ft.cpp`。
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
| `codeatlas.index.include` | `[]` | 仅索引这些工作区相对路径；为空表示整个工作区 |
| `codeatlas.index.includePaths` | `[]` | L1 额外扫描目录，相对工作区根目录或绝对路径 |
| `codeatlas.index.defines` | `[]` | L1 宏，仅参与条件分支排序 |
| `codeatlas.search.maxCandidates` | `500` | 单次查询返回上限 |

`codeatlas.index.includePaths` 用于把工作区外的目录纳入扫描；`codeatlas.index.defines` 只影响条件分支的候选排序，不做活跃分支判断。

## 项目配置文件 / Project Config

**配置文件是可选的**：默认扫描整个工作区，并排除 `.git`、`node_modules`、`build`、`out`、`dist`、`cmake-build-*`、`.cache`、`.vscode`、`.vs`、`.idea`、`bazel-*` 等常见目录。

需要缩小范围时，执行 `CodeAtlas: Create Project Config` 生成 `.vscode/codeatlas.json`（已存在则直接打开，不覆盖），或在第一个工作区根目录手动创建（也兼容 `.vscode/cppindex.json`）：

```json
{
  "include": ["src", "include", "kernel"],
  "exclude": ["third_party", "**/generated/**"],
  "includePaths": ["../shared/include"],
  "defines": ["CONFIG_SMP"],
  "maxFileSizeKB": 4096
}
```

- `include`：只索引这些工作区相对文件/目录；`[]` 表示整个工作区。
- `exclude`：在 VS Code 设置与默认排除之外追加 glob；`[]` 表示只用默认值。
- `includePaths` / `defines` / `maxFileSizeKB`：覆盖对应 VS Code 设置。
- 文件变化会自动重读并触发全量重建索引。
- 配置文件目前按第一个工作区根目录读取；多根工作区可先用 `include`/`exclude` 缩小范围。
- **生成的配置模板默认排除 `third_party` / `3rdparty` / `vendor` 与 `build-*`**：依赖源码通常是索引体积和内存的主要来源；需要浏览它们时，从 `exclude` 中删除对应条目并重建索引。

内存占用主要由索引库大小决定，而索引库大小主要由 vendored 依赖决定。实测 `kwik-ui`（6466 文件、22 万符号）：

| 索引范围 | 索引时间 | 数据库 | 稳定 RSS |
| --- | --- | --- | --- |
| 含 `third_party` | ~39–45 s | 78.6 MB | ~444 MB |
| 排除 `third_party` | ~2.1 s | 2.9 MB | ~94 MB |

如果点击父类跳到了安装目录或其他无关目录的 `.cppm`，用 `include` 把索引限制到项目源码目录，或把这些目录加入 `exclude`。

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

- 默认只索引打开或修改过的文件，并自动补齐其模块对端与直接 import；其他跨文件搜索/跳转仍需先打开相关文件或启动全量索引。
- 全量索引停止在下一个检查点生效，正在解析的当前文件会完成后再退出。
- 不做语义分析、重载解析、模板实例化或宏展开；结果以语法名为准。
- 不读取构建系统信息；跨文件宏配置不影响索引集合。
- `defines` 只识别简单的 `#ifdef` / `#ifndef` / `defined()` 形式，用于排序而非活跃分支判断。
- 模块 import 图是文件级直达边，不做传递闭包、反向依赖或模块分区实例化。
- 模块补全只使用显式 `export` 标记且过滤字段/方法/枚举项；不解析模块导出重命名。
- C++26 支持限于语法级高亮、折叠与悬停，不求值 contract、不执行 reflection/splice。
- 工作区外 `includePaths` 的增量文件变化不会触发现成 watcher，需要重新索引。
- 补全只按工作区符号前缀匹配，不提供类型感知的成员补全。
- 诊断来自 Tree-sitter 的 ERROR/MISSING 节点，消息为通用文本，可能对部分新语法误报。
- 单文件模式（无工作区）会索引打开的源码、模块对端与直接 import；推断项目根依赖 `.git/.hg/.svn/.vscode` 或 `modules/`+`src|include/` 布局，找不到时只补齐同目录同名文件。
- 模块对端发现只读取 `.cppm/.ixx/.mpp` 与 `.cpp/.cc/.cxx` 的头部 16 KiB；单次最多读取 2000 个实现文件，超出后可能漏掉文件名与接口完全不同的实现单元。
- include 解析不读取构建系统：尖括号 include 只查当前文件目录、工作区、`includePaths`、祖先目录与已索引路径后缀；引号 include 额外按文件名扫描工作区（受 `exclude` 限制），首次可能触发一次元数据扫描。宏形式 include（`#include HEADER`）不支持。
- `import` 具名模块解析到模块文件；`import <header>;` 按 include 解析；`import std;` 保持不跳转。
- Find References 复用 VS Code 文本搜索（稳定 API 无 `findTextInFiles`），是文本级结果，不区分注释/宏/重名；Shift+F12 语义引用尚未实现。
- 索引 schema 9：`file_local` 与 `file_includes` 变更会触发一次重建；`Show Index Health` 可查看解析错误文件。
- 关闭 `codeatlas.index.enabled` 会同时停止语法 Worker，语法提示不可用。
- 符号树最多展示 5000 个文件、每文件 5000 个符号；尚无虚拟化分页。
- Webview 搜索尚未在真实 VS Code 窗口中做人工 UI 验收。
- 索引存于工作区 `.vscode/cache/codeatlas/`；schema 升级后首次打开会重建索引。
- SQLite 由 sql.js 运行在 WASM 内存中，索引库越大，稳定内存越高；排除 `third_party/vendor` 是最有效的降内存手段。

## 许可 / License

MIT，见 `LICENSE`。第三方组件许可见 `dist/licenses/`。

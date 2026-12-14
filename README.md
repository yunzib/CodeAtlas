<div align="center">
<img src="media/icon.png" alt="CodeAtlas icon" width="96" height="96">
<h1>CodeAtlas C++</h1>
<p>无需构建的 C/C++ 代码地图 · 全局检索 / 跳转 / 悬停提示 / 补全 / 诊断</p>
</div>

<p align="center">
<img alt="release" src="https://img.shields.io/badge/release-v0.1.41-brightgreen" />
<img alt="vscode" src="https://img.shields.io/badge/vscode-%5E1.96-blue" />
<img alt="license" src="https://img.shields.io/badge/license-MIT-blue" />
<img alt="platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20Remote-lightgrey" />
</p>

# 1. 项目描述

CodeAtlas C++ 把 C/C++ 代码库变成一张无需构建的全局地图：不需要 `compile_commands.json`、CMake 或 Makefile，打开工作区即可用 Tree-sitter 建立语法级全局索引，并用 SQLite + FTS5 持久化，提供全局检索、跳转、悬停提示、补全与语法/索引诊断；适用于 Linux 内核、芯片 SDK、遗留代码等难以构建的工程，并支持 C++20 Modules 与 C++26 语法。

对外定位：**不是 clangd 的替代品**，而是代码阅读场景的补充；不承诺编译器级语义、类型推导和重载决议。

当前阶段：按需索引 + 语法提示 + L1 配置 + Webview 搜索 + Modules/C++26。

- 打开 C/C++ 文件时增量索引该文件；默认不再启动全量扫描。
- 打开模块文件时按模块名自动补齐对端：`modules/x.cppm` ↔ `src/x.cpp`，即使文件名不同或不在同一目录。
- 没有工作区目录时，从打开的文件向上查找 `.git/.hg/.svn/.vscode` 或 `modules/`+`src/` 布局推断项目根，模块对端同样可用。
- 状态栏可启动/停止全量索引：点击状态栏图标，选择开始或停止。扫描阶段相邻计数显示 `Scanning 已发现文件数`，索引阶段显示 `已处理/总数`，最后收尾显示 `Finalizing`；Stop 在扫描阶段也生效，结束后计数自动隐藏。
- 扫描与索引可分开控制：`Scan Only` 只更新文件清单，`Index Existing Files` 不扫描目录直接重索引，`Scan + Index Current File` 只处理当前文件。
- 全量索引采用有界读取：无解析 Worker 池时批量预读最多 8 个文件 / 16 MB；有解析池时每个 Worker 同时读取一个文件。索引落盘间隔 60 秒，结束强制落盘；FTS 收尾使用有界 `merge`，不再全量重写倒排索引。完成后 Output 打印 `index finished`、文件/符号数、总耗时与 `fts/save/stats` 拆分，慢于 1 秒的单文件也会记录。
- 全量索引可启用解析 Worker 池（`parseWorkersThread`，默认 1）：解析并行、SQLite 单写库；超过机器一半 CPU/内存会自动夹紧，结束后释放。
- 索引 Worker 非预期退出时按 1/2/3 秒退避自动重启；60 秒内超过 3 次停止重试并提示重载窗口，避免崩溃循环。
- Tree-sitter 语法级提取函数、类、结构体、枚举、宏、类型别名、变量与 C++20 Modules 信息。
- SQLite + FTS5 持久化索引：优先使用 Node 内置 `node:sqlite`（磁盘库、WAL），旧 Node 自动回退 sql.js；支持前缀搜索、大小写与驼峰/下划线片段匹配。
- 全局符号搜索（`Go to Symbol in Workspace`）与精确同名的定义跳转；Ctrl/Cmd+T 会优先当前文件与光标附近。
- `static` / 匿名 namespace 的 file-local 标记：源文件私有符号不会跨文件误跳；头文件 `static inline` 保持可跳转。
- `CodeAtlas: Find References (Search)`：用 VS Code 内置搜索查找当前标识符的引用，编辑器右键可用。
- `CodeAtlas: Show Index Health`：查看文件/符号数、解析错误文件、未解析 import、重复模块接口、数据库大小、索引目录与可写状态、SQL 后端（node:sqlite/sql.js）、进程 RSS 与 schema/grammar 版本。
- `CodeAtlas: Show Workspace Diagnostics`：把解析错误文件、重复模块接口与未解析 import 汇总到 Output，并可从 QuickPick 打开解析错误文件或重复接口文件；不逐条写入 Problems。
- 诊断：L1 语法错误实时提示；L2 在打开/保存后检查未索引文件、未解析 include/import；规则可按开关关闭，也可按规则设置 Error/Warning/Information。
- 内核 / U-Boot 方言：自动识别源码树，解析前把 `__init`、`__iomem`、`__initdata` 这类透明宏按等长遮掉，内核函数和变量不再丢失或记错名字；其他 C/C++ 不受影响。可用 `dialect` 与 `transparentMacros` 调整。
- C 跳转消歧：局部变量与参数优先跳本函数内的声明；`p->m`、`container_of(p, struct T, m)`、`offsetof(T, m)` 用推断出的类型收窄成员候选；同名符号按与当前文件的公共目录前缀排序（`kernel/` 与 `u-boot/`、各 arch 之间）。
- `#include` 解析增加 `<root>/include/...`、`<root>/include/uapi/...`、`<root>/arch/<arch>/include/...` 候选；`<asm/...>` 按当前文件所在架构解析，可用 `arch` 覆盖。
- 引用查找（Shift+F12）：按需扫描声明文件与直接 include 它的文件，只返回调用与取地址处；file-local 符号只扫声明文件。includer 按路径稳定排序。文本版 Find References 对 file-local 符号也限定当前文件。
- 调用层级：右键 `Show Call Hierarchy` 或 `Shift+Alt+H`，入边按调用者函数分组（声明文件 + 直接 includer），出边列出函数体内的被调用名并尽量解析到声明；侧边栏树与 Peek 浮层由 VS Code 渲染。
- 上下文窗口：`CodeAtlas: Show Symbol Context` 在侧边只读视图里显示光标处符号的定义片段，不离开当前文件。
- Device Tree：`dts`/`dtsi` 进入索引，`label:` 与 `&label` 支持定义跳转，节点名、标签、属性、引用、注释与字符串有语义高亮，节点块可折叠。
- 补全：当前文档的局部变量/参数、`obj.`/`ptr->` 成员、`import` 模块名、include 路径、关键字与少量可选片段；按来源分组排序，支持有限模糊匹配。`import foo;` 后的模块导出补全保留。
- Signature Help：在函数调用参数列表中显示参数名、类型与 `@param` 说明；输入 `(` 或 `,` 触发，最多展示 3 个索引候选，不做重载决议。
- Hover 增强：优先读取声明文件展示完整签名、文档注释与参数说明；宏只显示声明不展开；`#include` / header unit / `import` / `module` 目标显示解析路径与索引状态。源码注释中的图片/链接会降噪，Markdown 关闭 HTML 与命令链接，远程图片不会自动加载。
- 语义高亮开关：`codeatlas.syntax.semanticHighlighting=false` 可关闭 CodeAtlas Semantic Tokens，避免与 clangd 重叠。
- Webview 全局搜索：Search 按钮或 Enter 触发（输入与过滤变化不再自动查询）、按种类/模块/目录过滤、按种类/模块/目录分组、每页 200 条 Load More、当前文件/当前作用域优先开关、错误提示；状态栏显示结果数与总耗时，并拆分 `queue`（Worker 忙）与 `worker`（SQL/FTS 执行）；键盘选择、Enter 跳转、Ctrl/Cmd+Click 侧开。Explorer 右键文件夹可用 `CodeAtlas: Search Symbols in Folder` 带入目录过滤。
- 目录内文本搜索：`CodeAtlas: Search Text in Folder` 或 Explorer 右键文件夹，按关键字扫描 C/C++/DTS 文件内容；支持大小写、整词、上下文、取消与结果跳转，不依赖符号索引；扫描阶段显示已遍历目录/已发现文件，完成后显示总耗时与 scan/read 拆分。
- L1 配置：`includePaths` 扩展 include 根，`scan: false` 的条目只解析不扫描；`defines` 仅用于条件分支排序。
- 标准库 / 外部头文件：`include` / `includePaths` 条目可写成 `{ "path": "...", "scan": false }`，只参与解析、不加入全量扫描；`F12` 在索引没命中时从当前文件的 `#include` / `import` 闭包按需找声明（默认 2 层，模块入口再 +1），`printf`、`memcpy` 这类系统函数也能跳。
- `import std;`：用 `modules` 把模块名映射到模块源文件（如 MinGW 的 `bits/std.cc`）；映射文件在全量清理时保留。未映射的 `std` / `std.compat` 仍不猜，避免误跳。
- 模块映射：记录 `export module` / `import` 边；侧边栏展示模块 Imports/Exports；import 后补全模块导出。
- C++26：contract、reflection（`^^`）与 splice（`[: :]`）的语义高亮、折叠与悬停说明。
- 文件保存/删除触发增量索引，索引库默认落盘到工作区 `.vscode/cache/codeatlas/`；项目配置 `cacheDir` 可改为其他目录（只配置目录）。
- 条件编译的所有分支都参与索引，仅按条件标记降权，不做“活跃宏”判断。
- 没有工作区目录时仍提供单文件语法高亮、折叠与诊断，并索引打开的源码及其模块对端。

# 2. 安装与使用

1. 安装 VSIX（`codeatlas-cpp-*.vsix`）。
2. 打开包含 C/C++ 源码的工作区；状态栏显示索引进度。
3. 打开文件后会自动增量索引该文件；若文件声明了 C++20 模块，还会按模块名补齐接口/实现与直接 import 的模块。点击状态栏播放图标可启动全量索引，运行中点击可停止。
4. `Ctrl/Cmd+T` 搜索工作区符号；`F12`/`Ctrl+Click` 跳转定义。
5. 悬停查看签名与位置；输入标识符可获得局部变量/参数、关键字、模块导出与索引符号补全；输入 `obj.` / `ptr->` 获得轻量成员补全；`#include "..."` 内输入路径可获得 include 候选。
6. 点击 Activity Bar 的 CodeAtlas 图标，`Symbols` 显示当前文件的符号种类分组；每组每次加载 100 条，底部 `Load more` 继续加载。`Modules` 分组保留 imports/exports，不再加载整个工作区文件列表。
7. 点击侧边栏标题栏的搜索图标，或执行命令 `CodeAtlas: Search Symbols`，在编辑区打开 Webview 搜索；输入关键字后按 Search 或 Enter 执行。Explorer 右键文件夹可执行 `CodeAtlas: Search Symbols in Folder`（带入目录过滤）或 `CodeAtlas: Search Text in Folder`（目录文本搜索）。
8. 在 `.cppm` 文件 `import foo;` 后，输入 `foo::` 或标识符前缀可获得模块导出补全；输入 `import ` 时可直接补全已索引模块名。
9. 命令面板提供 `CodeAtlas: Reindex Workspace`、`CodeAtlas: Show Index Status`、`CodeAtlas: Show Index Health`、`CodeAtlas: Show Workspace Diagnostics`、`CodeAtlas: Search Symbols`、`CodeAtlas: Search Symbols in Folder`、`CodeAtlas: Search Text in Folder`、`CodeAtlas: Find References (Search)`、`CodeAtlas: Show Symbol Context` 与 `CodeAtlas: Refresh Symbol Tree`。
10. 编辑器右键 `CodeAtlas: Find References (Search)` 会在 VS Code 搜索面板中查找当前标识符的引用；file-local 符号只搜当前文件，其他符号是全工作区文本搜索，可能包含注释/宏/重名。
11. `Shift+F12` 使用索引版引用查找：只返回调用与取地址位置，候选文件是声明文件及其直接 includer。
12. 编辑器右键 `CodeAtlas: Show Symbol Context` 在侧边打开只读定义片段。
13. 选中函数后右键 `Show Call Hierarchy`（或 `Shift+Alt+H`）查看调用层级；展开 Incoming / Outgoing 时按需扫描，首次展开可能有短暂延迟。

## 2.1 右侧布局

VS Code 不允许扩展把侧边栏视图直接声明到右侧 Secondary Side Bar。可任选一种方式：

1. 拖动 Activity Bar 的 CodeAtlas 图标到右侧 Secondary Side Bar（推荐，VS Code 会记住布局）。
2. 点击 CodeAtlas 视图标题栏的 → 按钮，或执行命令 `CodeAtlas: Move Symbols to Right Side`，然后在列表中选择 `Secondary Side Bar`。

移动后如果不再需要左侧图标，可右键 Activity Bar 隐藏 CodeAtlas；视图仍保留在右侧。Webview 搜索面板默认在右侧编辑器组打开。

## 2.2 扫描与索引控制

点击状态栏 CodeAtlas 图标，菜单提供四种入口：

| 入口 | 行为 | 遍历目录 | 修改符号索引 |
| --- | --- | --- | --- |
| `Scan + Index` | 扫描工作区，增量索引变化文件；默认入口 | 是 | 是 |
| `Scan Only` | 只扫描并保存文件清单，不解析符号 | 是 | 否 |
| `Index Existing Files` | 按上次扫描清单（没有则按索引库文件记录）强制重解析 | 否 | 是 |
| `Scan + Index Current File` | 重新读取并索引当前编辑器中的 C/C++ 文件及其模块对端 | 否 | 是 |

- `Scan Only` 把清单写入索引目录的 `scan-manifest.json`，不会删除或修改现有符号；扫描失败时保留旧清单，用户停止时则把已发现文件保存为“不完整清单”，可随后用 `Index Existing Files` 继续索引这部分文件。
- 目录不可读、达到扫描深度/文件数上限时，本次扫描标记为不完整并写入 `partial` 清单；`Scan + Index` 会跳过“删除扫描列表中不存在的记录”，避免临时权限/网络错误误删索引。完整扫描才执行缺失清理。
- `Index Existing Files` 不发现新增/删除文件：新增文件需要先 `Scan Only`（或 `Scan + Index`），删除记录由完整的 `Scan + Index` 清理。
- 四种模式都支持运行中 `Stop`；`Index Existing Files` 与 `Scan + Index Current File` 会显示索引进度。
- 对应命令：`CodeAtlas: Reindex Workspace`、`CodeAtlas: Scan Workspace (No Index)`、`CodeAtlas: Index Existing Files`、`CodeAtlas: Scan + Index Current File`。

### 2.2.1 索引范围与默认排除

扫描器不是“排除二进制后缀”，而是先按扩展名白名单收文件。当前参与索引的类型：

```text
.c .cc .cpp .cxx .c++
.h .hh .hpp .hxx .h++
.ipp .inl .tcc .tpp
.ixx .cppm .ccm .cxxm .mpp
.dts .dtsi
```

因此 `.o`、`.a`、`.so`、`.ko`、`.elf`、`.bin`、`.img`、`.dtb`、`.itb`、`.gz`、`.xz`、`.zip`、`vmlinux`、`System.map`、`.config`、`*.cmd`、`*.d` 等不会进入符号索引。`.s` / `.S` 汇编也不在白名单中，当前不索引汇编。

VS Code 设置中的默认排除目录：

```text
**/.git/** **/.svn/** **/.hg/**
**/node_modules/**
**/build/** **/out/** **/dist/** **/cmake-build-*/** **/bazel-*/**
**/.cache/** **/.vscode/** **/.vs/** **/.idea/**
```

项目配置模板还会加入 `third_party`、`3rdparty`、`vendor` 与 `**/build-*/**`。

扫描阶段还会跳过符号链接、超过 `maxFileSizeKB`（默认 4096）的文件；解析前发现前 8 KiB 含 NUL 的内容按二进制跳过。全量扫描只收白名单文件，`exclude` 先对目录剪枝。

`.git`、`.svn`、`.hg` 是任意层级的目录排除：`**/.git/**` 会匹配 `.git/`、`sub/.git/`、`a/b/.git/`，所以子模块/嵌套仓库的元数据不会被遍历；匹配大小写不敏感。`.git` 若是文件或符号链接，也会因白名单/符号链接规则被跳过。

注意两个边界：

- 自定义 `codeatlas.index.exclude` 会替换默认列表，不会自动合并；请保留 `**/.git/**` 等默认项。
- `Scan + Index` / `Scan Only` 走扫描器并应用 `exclude`；`Scan + Index Current File` 和打开/保存触发的增量索引只检查扩展名，不检查 `exclude`。显式打开 `.git` 或 `build/` 下的 `.c/.h` 仍可能被单独索引。

Linux / U-Boot 构建产物大部分因扩展名不在白名单而自然跳过；真正容易多收的是生成头文件和生成 `.c`，例如 `include/generated/**` 与 `*.mod.c`。需要降低噪声时可在项目配置追加：

```json
{
  "exclude": ["**/build-*/**", "**/output/**", "**/include/generated/**", "**/*.mod.c"]
}
```

如果依赖 `CONFIG_*` 宏跳转，不要排除 `include/generated`。

# 3. 查找与导航

- `F12` / `Ctrl+Click` 直接跳到 Store 排名最高的候选，不再弹出多候选选择框。
- **`#include` 跳转**：支持 `#include "quickjs.h"` / `#include <sys/types.h>`。引号形式先相对当前文件，再查工作区、`includePaths`、文件祖先目录；尖括号形式还会尝试 `<根>/include/...`、`<根>/include/uapi/...` 与 `<根>/arch/<arch>/include/...`，最后按文件名在已扫描工作区中兜底（`third_party/quickjs/quickjs.h` 这类未写入 includePaths 的头文件也能找到）。`{ "path": "...", "scan": false }` 的条目只用于这里和 F12 兜底，不会把整个工具链加入索引。未索引头文件会先打开，再后台补索引。
- **架构感知**：`<asm/io.h>` 这类头文件在不同 arch 下同名，解析时按当前文件路径里的 `/arch/<name>/` 段（或被 `arch` 设置覆盖）挑选，不再落到最短路径的 `arch/sh`。
- **`import` / `module` 跳转**：光标在模块名内时直接解析到模块接口或实现对端；`import std;` / `import std.compat;` 通过 `modules` 映射跳转，未映射时保持不跳转；`import <header>;` / `import "x.h";` 按 include 方式解析。
- **索引没命中时的 include 闭包兜底**：从当前文档的 `#include` / `import` 出发，用扫描根、只解析根和 `modules` 映射广度优先找同名声明。普通 include 默认 `resolveDepth` 2 层；`import` 的模块源多算一层（默认 3 层，覆盖 `std.cc` → 聚合头 → 声明）。上限 100 个普通文件 / 300 个模块文件 / 8 MB，2 分钟缓存；命中后返回声明位置并后台补索引。`std::vector` 这类被 libstdc++ 宏包裹、提取器漏掉的声明会再按 `class` / `struct` / `using` 等模式做一次文本级定位。
- 只按**大小写敏感的精确同名**匹配；找不到同名符号时不跳转，不再退化为前缀搜索（前缀回退是“乱跳”的根源）。
- 语义标记只影响符号种类排序，不做硬过滤：基类/类型名优先类/结构体/枚举/别名，变量名优先变量/字段。
- 光标前的 `Class::` / `ns::Class::` 限定符参与查询，排除其他类中的同名方法。
- 光标所在容器（类/命名空间/函数）通过整体声明范围精确计算；同名候选优先当前 scope 与外层 namespace。
- 命名空间内的类外定义会把外层 namespace 补进完整作用域（如 `ui::Button::effectBounds`）。
- 排序：同模块 / import 模块 → 光标 scope → 语法种类 → 定义优先 → 同文件 → 无条件分支 → L1 defines → 同文件行距。
- 类/结构体/枚举的前向声明标记为 `declaration`，不会抢占真正的 `definition`；点击类型定义本身不会跳到前向声明。
- 源文件中的 `static`/匿名 namespace 符号标记为 file-local：当前文件优先，其他文件的同名 file-local 候选会被排除；头文件 `static inline` 不标记。
- **局部变量优先**：光标处标识符如果命中当前函数内可见的参数/局部变量，F12 直接跳到它的声明，不再查询全局索引。C 里同名全局、同名字段极常见，这条规则避免大片误跳。
- **成员访问收窄**：`p->m` / `p.m` 会按 `p` 的声明类型（结构体/联合体标签或 typedef 名）优先匹配该类型的成员；`container_of(p, struct T, m)` 与 `offsetof(T, m)` 用第二个参数的类型收窄。推断不出来时仍是普通同名候选，不会过滤掉。
- **同子树亲和**：候选与当前文件的公共目录前缀越近越靠前，用于区分 `kernel/` 与 `u-boot/`、各 `arch/` 之间的同名符号。
- 定义排序参考当前文件的直接 `#include`：同角色、非当前文件的候选中，被 include 的头文件优先；不做传递闭包。
- 光标位于实现函数自身时，会跳过当前符号：`.cpp` 实现优先跳回同模块 `.cppm` 声明，`.cppm` 声明优先跳到 `.cpp` 定义。
- 模块对端按**模块名**配对，不依赖文件名：`text_face.cppm` 可以对应 `text_face_ft.cpp`。
- 需要浏览重载或全部候选时，使用 `Ctrl/Cmd+T` 工作区符号搜索或 Webview 搜索。
- Webview 搜索的过滤在 Worker 的 SQL 内完成：种类、模块、目录前缀都先过滤再分页，避免“先截断 500 条再过滤”导致漏结果。当前文件/作用域优先是排序开关，不做硬过滤。
- 搜索每页 200 条，`Load More` 按 offset 追加；总候选受 `codeatlas.search.maxCandidates` 约束。分组（种类/模块/目录）和组内计数基于已加载页，不是全库统计。
- 输入、路径过滤或过滤条件变化后不会自动查询；按 `Search` 或 Enter 才发送请求，避免输入过程中反复占用 Worker。状态栏显示 `总耗时`，并拆分 `queue`（请求在 Worker 事件循环排队）与 `worker`（handler 内 SQL/FTS/序列化）；慢于 500 ms 的查询同时写入 Output。
- Explorer 右键文件夹执行 `CodeAtlas: Search Symbols in Folder`，会把该目录的相对/绝对路径填入路径过滤并聚焦搜索框；与文本搜索的右键入口并列。
- 侧边栏 `Symbols` 只显示当前活动文件的符号，按种类分组；每组首次加载 100 条，`Load more` 继续分页，不设 5000 条截断。`Modules` 独立展示模块 imports/exports，模块列表与 exports 同样分页；不再调用 `listFiles()` 拉取整个工作区文件表。

## 3.1 目录内文本搜索

`CodeAtlas: Search Text in Folder` 打开独立面板；Explorer 右键文件夹会直接把该目录带入面板。它搜索**文件内容**，不是符号索引：

- 目录：工作区根下拉、绝对路径输入或 `Browse…` 系统目录选择。
- 匹配：默认大小写不敏感的字面量子串；可开 `Aa`（大小写敏感）和 `Whole word`（整词）。首版不支持正则、不跨行，注释和字符串里的命中也会返回。
- 文件：与符号索引共用 [2.2.1 的扩展名白名单](#221-索引范围与默认排除)，只搜 C/C++ 源文件、头文件与 `.dts/.dtsi`；跳过符号链接、二进制（前 8 KiB 含 NUL）、超大文件和 `exclude` 命中的目录。
- 结果：按文件分组，显示 `行:列`、命中行与前后 2 行上下文；Enter/单击跳转，Ctrl/Cmd+Click 侧开。
- 上限：最多扫描 20000 个文件、返回 1000 条命中、单文件 100 条；超出显示截断提示。
- 独立 Worker 扫描，不打开 SQLite、不写索引，索引关闭时仍可用；取消会尽快终止当前搜索。
- 进度分两个阶段：`Scanning N dirs · M files found` 显示目录遍历，进入读取后显示 `files read · matches`；状态持续显示已用时间。完成后显示总耗时，并拆分 `scan`（目录枚举）、`read`（文件读取/匹配）与 `queue`（Worker 排队）。
- 仅支持 UTF-8（含 BOM）。不读取 `.gitignore` / `search.exclude`，只使用 `codeatlas.index.exclude` 与默认排除目录；排除 glob 按所选目录的相对路径匹配，子目录根下建议用 `**/generated/**` 这类模式。

# 4. 语法提示

| 功能 | 当前能力 | 边界 |
| --- | --- | --- |
| 悬停 Hover | 符号种类、限定名、签名、文件位置、条件编译标记；无符号时回退显示 C++20/26 特性（module/import/concept/contract/reflection/splice） | 依赖索引；局部变量/参数不在索引中；不做类型推导 |
| 补全 Completion | 当前文档局部变量/参数；`obj.` / `ptr->` 成员；`import` 模块名；include 路径；关键字与可选片段；模块导出与全局符号；按来源分组，支持前缀/驼峰/下划线/子序列/单字符编辑匹配 | 成员类型只来自局部声明提示或 `this` 所在类型，不做重载/模板/宏类型推导；不做自动 import/include 编辑；不读取 clangd 结果去重；`codeatlas.completion.snippets` 默认关闭 |
| 语义高亮 | 自定义 Semantic Tokens：类型、类/结构体/枚举、函数/方法、宏、变量、字段、枚举项、命名空间、模块名、关键字、注释、字符串、数字、运算符、C++26 `^^` / `[: :]` | 语法级分类，不做类型解析；可用 `codeatlas.syntax.semanticHighlighting` 关闭，避免与 clangd/C++ 扩展重叠 |
| 折叠 Folding | 函数、类、命名空间、预处理分支、注释、requires 等 | 语法级 |
| 引用 References | `Shift+F12` 返回调用与取地址位置；`CodeAtlas: Find References (Search)` 仍走文本搜索 | 只扫声明文件与直接 includer；不覆盖函数指针赋值、宏展开后的调用 |
| 调用层级 Call Hierarchy | 入边按调用者分组、出边解析被调用者；侧边栏树与 Peek | 按需扫描，不建全量调用图；`obj->m()` 只取方法名，函数指针与宏展开不解析 |
| 上下文窗口 | 命令在侧边显示光标处符号的定义片段（只读） | 按行截取，不做语法美化 |
| 大纲 Document Symbols | 来自索引的函数/类/字段等 | 只有索引符号，函数内局部变量不显示；依赖保存后的索引 |
| 诊断 Diagnostics | L1 语法错误实时提示；L2 打开/保存后检查未索引文件、未解析 include/import；健康度汇总解析错误、未解析 import 与重复模块接口 | 语法级 + 索引一致性，不是编译诊断；L2 不检查未保存内容；规则可关闭、可调严重级别；工作区级问题不写入 Problems |
| 签名提示 Signature Help | 调用点来自当前文档语法树，参数来自索引声明；最多 3 个候选 | 只支持已索引的函数/方法；不做重载决议、类型推导、宏展开；输入中的未闭合调用用文本扫描兜底 |
| 代码操作 / 快速修复 / 重命名 / Inlay Hints / 格式化 / 调用层级 | 未实现 | — |

关键区别：

- **高亮、折叠、诊断**直接解析当前文档，包含未保存内容。
- **补全、悬停、定义、大纲**依赖索引；补全还会从当前文档语法树读取局部变量与参数，未保存的局部改动即时可见，但新的全局符号仍需索引后出现。
- 补全提供局部变量、轻量成员、模块名/导出、include 路径与关键字，不是 clangd 级 IntelliSense；`obj.` 只有在局部变量声明类型可识别或接收者是 `this` 时才能按类型列成员。
- 语义高亮是语法分类，同名变量/函数按语法位置分类，可能与 clangd 不完全一致。
- 单文件/无工作区模式：高亮、折叠、诊断可用；补全的全局/成员候选随打开文件被索引而逐步可用。
- 写代码时的完整 IntelliSense 建议继续使用 clangd；CodeAtlas 的补全更适合按名字找全局符号、模块导出与 include 路径。

# 5. 设置与项目配置

## 5.1 VS Code 设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `codeatlas.index.enabled` | `true` | 启用后台索引 |
| `codeatlas.index.exclude` | 常见构建/依赖目录 | 工作区内不参与索引的 glob；在扫描时剪枝 |
| `codeatlas.index.maxFileSizeKB` | `4096` | 超过大小的文件跳过 |
| `codeatlas.index.includePaths` | `[]` | 工作区**外**额外 include 根；字符串默认扫描，`{ "path": "...", "scan": false }` 只解析不扫描 |
| `codeatlas.index.modules` | `{}` | 模块名 → 模块源文件（如 `std` → `.../bits/std.cc`），供 `import` 跳转与兜底使用 |
| `codeatlas.index.resolveDepth` | `2` | F12 include 闭包深度（0–3）；`0` 关闭兜底，模块 import 额外 +1 |
| `codeatlas.index.defines` | `[]` | L1 宏，仅参与条件分支排序 |
| `codeatlas.index.parseWorkersThread` | `1` | 全量索引的解析 Worker 数；超过机器一半 CPU/内存会自动夹紧 |
| `codeatlas.index.dialect` | `auto` | 源码树方言：`auto` 按文件识别 Linux 内核 / U-Boot 源码树；`kernel` / `uboot` 对所有文件强制启用；`none` 关闭 |
| `codeatlas.index.arch` | `（空）` | 目标架构名（如 `arm64`），用于 `<asm/...>` 等 include 解析；留空时按文件路径的 `/arch/<name>/` 段推断 |
| `codeatlas.index.transparentMacros` | `[]` | 追加的透明宏：`name` 只遮宏名，`name(...)` 连同括号参数；对所有文件生效 |
| `codeatlas.syntax.semanticHighlighting` | `true` | 是否启用 CodeAtlas 语义高亮；关闭后不影响诊断、悬停和补全 |
| `codeatlas.completion.snippets` | `false` | 是否在补全中提供 `for`/`while`/`switch`/`namespace`/`class`/`struct` 多行片段；关闭时仍有关键字补全 |
| `codeatlas.diagnostics.enabled` | `true` | 启用 L1+L2 诊断；关闭后同时清空 Problems |
| `codeatlas.diagnostics.maxPerFile` | `50` | 每文件最大诊断数（1–500）；超出时追加截断提示 |
| `codeatlas.diagnostics.rules` | 全部 `true` | 按规则开关：`syntax-error` / `unindexed-file` / `unresolved-include` / `unresolved-import` |
| `codeatlas.diagnostics.severity` | 规则默认值 | 按规则设置 `error` / `warning` / `info`；未知规则或非法值被忽略 |
| `codeatlas.search.maxCandidates` | `500` | 搜索总候选上限；Webview 每页固定 200 条，Load More 不超过该上限 |

L1 语法错误在输入时实时刷新；L2 索引规则只在打开/保存后、文档没有未保存修改时运行，避免打字过程中出现暂时的未解析警告。

工作区默认全扫；缩小范围用 `exclude`，加入工作区外目录用 `includePaths`。`defines` 只影响条件分支的候选排序，不做活跃分支判断。

## 5.2 项目配置文件

**配置文件是可选的**：默认扫描整个工作区，并排除 `.git`、`node_modules`、`build`、`out`、`dist`、`cmake-build-*`、`.cache`、`.vscode`、`.vs`、`.idea`、`bazel-*` 等常见目录。

需要缩小范围时，执行 `CodeAtlas: Create Project Config` 生成 `.vscode/codeatlas.json`（已存在则直接打开，不覆盖），或在第一个工作区根目录手动创建（也兼容 `.vscode/cppindex.json`）：

```json
{
  "include": [
    "../shared/include",
    { "path": "../sdk/sysroot/usr/include", "scan": false }
  ],
  "exclude": ["third_party", "**/generated/**"],
  "defines": ["CONFIG_SMP"],
  "maxFileSizeKB": 4096,
  "cacheDir": ".cache/codeatlas",
  "parseWorkersThread": 1,
  "resolveDepth": 2,
  "dialect": "auto",
  "arch": "arm64",
  "transparentMacros": []
}
```

- `include`：工作区**外**额外 include 根（相对第一个工作区根目录或绝对路径）；字符串默认加入全量扫描，对象 `{ "path": "...", "scan": false }` 只解析、不扫描。`[]` 表示只扫工作区。**不是**工作区内白名单。
- `exclude`：工作区内不参与索引的 glob，扫描时直接剪枝；`[]` 表示只用默认值。缩小工作区范围用它。
- `includePaths`：与 `include` 同义的外部根，保留兼容；项目配置与 VS Code 设置会合并。同一路径同时出现 `scan: true` 与 `false` 时以扫描为准。
- `modules`：模块名到模块源文件的映射，主要用于工具链的 `std` / `std.compat`。相对路径按工作区根解析（多根时取第一个存在的文件）；映射文件即使在工作区外，全量清理也不会删除。
- `resolveDepth`：F12 兜底的 include 闭包深度，默认 `2`（0–3）；`0` 关闭。含具名 `import` 的文档会为模块源额外加一层。
- `defines` / `maxFileSizeKB`：覆盖对应 VS Code 设置。
- `cacheDir`：索引库**目录**（不是 `index.db` 文件路径）。相对路径按第一个工作区根目录解析，绝对路径直接使用；为空/缺省保持 `<workspace>/.vscode/cache/codeatlas/`。目录内当前使用 `index.db`，为后续拆分多个库文件预留。首次使用无标记目录时，目录中不能已有 `index.db` / `scan-manifest.json` 等同名缓存文件（建议使用空目录，`.gitkeep` 等无关文件不影响）：插件会写入 `.codeatlas-cache` 归属标记；之后才会重建 `index.db`。存在同名文件且无标记、或 `index.db` 不是 CodeAtlas 库时会拒绝启动并保留原文件，避免误删/覆盖。修改后 Worker 会自动重启并使用新目录，新目录从打开文件/手动全量索引开始填充。
- `parseWorkersThread`：全量索引使用的解析 Worker 数，默认 `1`。超过当前机器一半 CPU 或一半可用内存时自动压到上限；每个 Worker 同时只处理一个文件，SQLite 仍只有一个写库线程。全量索引结束后解析池会释放，避免空闲内存占用。
- 文件变化会自动重读并触发全量重建索引。
- 配置文件目前按第一个工作区根目录读取；多根工作区用 `exclude` 缩小工作区范围，用 `include`/`includePaths` 加入外部根。
- `dialect`：`auto`（默认）按文件所在的源码树识别 Linux 内核 / U-Boot；`kernel` / `uboot` 对所有文件强制启用；`none` 关闭预设。
- `arch`：目标架构名，用于 `<asm/...>` 等 include 解析与路径排序；留空时从文件路径的 `/arch/<name>/` 段推断，两者都没有时不做架构偏好。
- `transparentMacros`：追加的透明宏，与预设合并后对所有文件生效；`name` 只遮宏名，`name(...)` 连同括号参数。
- **生成的配置模板默认排除 `third_party` / `3rdparty` / `vendor` 与 `build-*`**：依赖源码通常是索引体积和内存的主要来源；需要浏览它们时，从 `exclude` 中删除对应条目并重建索引。

> 0.1.18 语义修正：旧版本的 `include` 是“工作区内白名单”，现在改为“工作区外扫描根”。旧配置请把工作区内的路径限制改到 `exclude`。

## 5.3 标准库与 import std（MinGW 示例）

系统头文件和标准库源码通常不在工作区里。把工具链的 include 根写成 `scan: false`，只用于解析；需要 `import std;` 时再加 `modules` 映射：

```json
{
  "include": [
    { "path": "C:/toolchains/mingw64/lib/gcc/x86_64-w64-mingw32/16.2.0/include", "scan": false },
    { "path": "C:/toolchains/mingw64/x86_64-w64-mingw32/include", "scan": false },
    { "path": "C:/toolchains/mingw64/lib/gcc/x86_64-w64-mingw32/16.2.0/include/c++", "scan": false },
    { "path": "C:/toolchains/mingw64/lib/gcc/x86_64-w64-mingw32/16.2.0/include/c++/x86_64-w64-mingw32", "scan": false },
    { "path": "C:/toolchains/mingw64/lib/gcc/x86_64-w64-mingw32/16.2.0/include/c++/backward", "scan": false }
  ],
  "modules": {
    "std": "C:/toolchains/mingw64/lib/gcc/x86_64-w64-mingw32/16.2.0/include/c++/bits/std.cc",
    "std.compat": "C:/toolchains/mingw64/lib/gcc/x86_64-w64-mingw32/16.2.0/include/c++/bits/std.compat.cc"
  },
  "resolveDepth": 2
}
```

配置后：

- `<stdio.h>` / `<stdint.h>` / `<string.h>` 可直接 Ctrl+Click 打开；F12 在 `printf` / `memcpy` 上按 include 闭包找到声明。
- `<vector>` 可打开；`std::vector` 会继续进入 `bits/stl_vector.h`，即使 libstdc++ 用 `_GLIBCXX_*` 宏包裹了类声明。
- `import std;` 跳到 `bits/std.cc`；F12 在 `printf` 上也能从 `std.cc` 的 include 闭包找到声明。
- 这些目录**不参与全量扫描**，索引体积不会因为整套 libstdc++ 膨胀；只有 F12 兜底时按需读取，结果缓存 2 分钟。
- 兜底是语法级的：不调用编译器、不读 `compile_commands.json` / CMake / Kbuild、不展开宏、不判断 `#if`、不读 BMI / `.pcm`。因此重载、模板特化、条件分支里的声明只能尽力而为；路径版本不同时按本机工具链调整。
- 未配置 `modules` 时 `import std;` 仍不跳转；其他 `std.*` 模块名也不会猜。

## 5.4 Linux SDK 示例

在一个 Linux SDK 里只读内核，可以排除其它顶层目录。内核源码树（根目录有 `include/linux/kernel.h`）会被自动识别，`__init` / `__iomem` / `__initdata` 这类宏不需要额外配置：

```json
{
  "include": [],
  "exclude": [
    "buildroot",
    "prebuilts",
    "external",
    "u-boot",
    "yocto",
    "rockdev",
    "IMAGE",
    "tools",
    "rkbin",
    "app",
    "debian",
    "device",
    "kernel/Documentation/**",
    "kernel/tools/**",
    "kernel/scripts/**",
    "kernel/samples/**"
  ],
  "cacheDir": "C:/codeatlas-cache/sdk"
}
```

如果点击父类跳到了安装目录或其他无关目录的 `.cppm`，把这些目录加入 `exclude`，或只把项目源码目录作为工作区打开。

# 6. 远程与网络路径

| 场景 | 支持情况 | 说明 |
| --- | --- | --- |
| 本地 Windows / Linux 文件夹 | 支持 | 默认行为 |
| Samba 映射网络驱动器（`Z:\repo`） | 支持 | 路径/URI 已覆盖；默认索引库在工作区 `.vscode/cache/codeatlas/` |
| Windows UNC（`\\server\share\repo`） | 支持 | 索引 URI 为 `file://server/share/...` |
| Linux SMB 挂载（`/mnt/share`） | 支持 | 普通 POSIX 路径 |
| VS Code Remote-SSH / Remote-WSL / Dev Containers | 支持（**扩展需装在远端**） | `extensionKind` 为 `workspace`；远端扩展宿主看到的是远端 `file:` 路径，不存在跨本地/远端路径 |
| 虚拟工作区（`vscode-vfs:`，如 GitHub 仓库） | 不支持 | Worker 读不到虚拟文件系统 |

网络盘注意事项：

- **索引库位置**：默认跟随工作区（`<workspace>/.vscode/cache/codeatlas/`）。网络盘上 SQLite 会反复读写整个索引库，速度慢时建议用 `cacheDir` 指到主机本地盘：
  ```json
  {
    "cacheDir": "C:/Users/me/codeatlas-cache"
  }
  ```
  `cacheDir` 只接受目录；相对路径按第一个工作区根目录解析，绝对路径按**扩展宿主所在机器**解析。Remote-SSH/WSL 中的绝对路径是远端路径，不是客户端本地路径。首次使用自定义目录时请不要预置 `index.db`/`scan-manifest.json` 等同名文件（建议使用空目录）；插件会写入 `.codeatlas-cache` 标记。若存在同名文件且没有标记，或 `index.db` 不是 CodeAtlas 库，会拒绝启动并保留文件，不会把它当旧索引删除。
- **文件监听**：SMB/CIFS 的 inotify/文件事件可能不完整，保存后不一定触发增量索引；不可用时手动执行 `Start full index`（未变化文件会按 mtime/size 跳过）。
- **扫描耗时**：扫描阶段显示 `Scanning 已发现文件数`；SMB 上仍会遍历目录并 `stat` 源文件，大目录建议用 `exclude` 跳过，Stop 可在扫描阶段停止。
- **只读共享**：默认缓存目录不可写时，索引仍会在内存中工作，但每次保存失败都会弹出“索引目录没有写入权限”的警告（弹窗未关闭时只写 Output）；关闭窗口后内存索引丢失。请把 `cacheDir` 指到本地可写目录。
- 大小写敏感共享通过 Windows 映射盘访问时，`Foo.c`/`foo.c` 可能被当成同一文件；这是平台大小写规则的边界。

# 7. 性能与内存

- 全量索引批量读取：无解析 Worker 池时并发最多 8 个文件、缓冲最多 16 MB；有解析池时每个 Worker 同时读取一个文件。
- 落盘间隔 60 秒，结束强制落盘；避免每个文件都导出整库。
- 解析 Worker 池由 `parseWorkersThread` 控制，默认 1；写库始终单线程。
- 优先使用磁盘型 `node:sqlite`（WAL），不可用时回退 sql.js；回退时整库驻留 WASM 内存。
- 内存占用主要由索引库大小决定，而索引库大小主要由 vendored 依赖决定；排除 `third_party` / `vendor` 是最有效的降内存手段。

0.1.21 之前 sql.js 的实测数据（kwik-ui）：

| 索引范围 | 索引时间 | 数据库 | 稳定 RSS |
| --- | --- | --- | --- |
| 含 `third_party` | ~39–45 s | 78.6 MB | ~444 MB |
| 排除 `third_party` | ~2.1 s | 2.9 MB | ~94 MB |

0.1.22 起优先使用磁盘型 `node:sqlite`，合成基准（4000 文件 / 18 万符号）峰值 RSS 从 436 MB 降到 129 MB，速度基本持平；真实工程数据待复测。完整基准记录见 [阶段四工作日志](docs/stage-4-worklog.md)。

# 8. 开发与验证

```bash
npm install
npm run check              # typecheck + 注释规范 + 单元测试
npm run acceptance:stage1  # 打包后 Worker 的索引/搜索/跳转验收
npm run acceptance:stage2  # 语法分析与单文件模式验收
npm run acceptance:stage3  # L1 配置与搜索响应验收
npm run acceptance:stage4  # 模块导出/import 图与 C++26 特性验收
npm run acceptance:stage5  # 诊断规则、开关、严重级别、工作区汇总与未索引文件验收
npm run acceptance:stage6  # 独立目录文本搜索 Worker 验收
npm run acceptance:stage7  # 调用点、include/module 只读解析验收
npm run acceptance:stage8  # 成员查询、include 路径补全、当前文件/模块分页验收
npm run build              # 生成 dist/
npm run package            # 生成 VSIX 到 dist/pack（只保留最新）
```

- 当前测试基线：27 个测试文件、225 个测试通过。
- VSIX 输出到 `dist/pack/codeatlas-cpp-<version>.vsix`，打包成功后清理旧包。
- 代码注释规范由 `npm run check:comments` 校验：每个源文件有 `@file` 头，导出符号有 JSDoc。
- 修改行为后同步更新 `README.md`、相关 `docs/` 文档和 `.agents/skills/codeatlas-cpp/SKILL.md`。

# 9. 文档

- [文档索引](docs/README.md)
- [项目构想与架构决策](docs/项目构想.md)
- [阶段一工作日志](docs/stage-1-worklog.md)
- [阶段二工作日志](docs/stage-2-worklog.md)
- [阶段三工作日志](docs/stage-3-worklog.md)
- [阶段四工作日志](docs/stage-4-worklog.md)

`docs/task-list.md` 是本地规划文档，不纳入版本管理。发布记录以 git 提交历史为准，不单独维护 CHANGELOG。

# 10. 目录结构

```text
src/
  core/       Tree-sitter 解析、提取、扫描、SQLite/FTS5、符号排序、URI 规范化、Device Tree 行级解析
  core/diagnostics/  诊断问题模型、规则注册表与文件级规则
  core/dialect/      内核/U-Boot 透明宏词表、遮罩器与源码树探测
  extension/  Provider、命令、状态栏、配置、Webview、符号树、Problems 发布、上下文窗口
  worker/     索引 Worker 与解析 Worker（worker_threads）
  extension/  Provider、命令、状态栏、配置、Webview、符号树、Problems 发布
test/         单元测试与 C/C++ 语法夹具
scripts/      验收、注释检查、打包脚本
docs/         项目构想、阶段工作日志、本地任务清单
dist/pack/    打包输出（每次只保留最新 VSIX）
media/        扩展图标 `icon.png` / `icon.svg` 与 Activity Bar 单色 `codeatlas.svg`
```

# 11. 已知限制

- 默认只索引打开或修改过的文件，并自动补齐其模块对端与直接 import；其他跨文件搜索/跳转仍需先打开相关文件或启动全量索引。
- `Scan Only` / `Index Existing Files` 依赖索引目录中的 `scan-manifest.json`；清单缺失或损坏时回退到索引库文件记录。`Scan Only` 不修改符号索引，`Index Existing Files` 不发现新增/删除文件。
- 全量索引停止在下一个检查点生效，正在解析的当前文件会完成后再退出。
- 不做语义分析、重载解析、模板实例化或宏展开；结果以语法名为准。
- 不读取构建系统信息；跨文件宏配置不影响索引集合。
- `defines` 只识别简单的 `#ifdef` / `#ifndef` / `defined()` 形式，用于排序而非活跃分支判断。
- 模块 import 图是文件级直达边，不做传递闭包、反向依赖或模块分区实例化。
- 模块补全只使用显式 `export` 标记且过滤字段/方法/枚举项；不解析模块导出重命名。
- 补全的成员查询只按 `scope` 精确或 `::` 后缀匹配；局部变量类型只取声明中的类型名，`auto`、函数返回值、模板实例化与宏包装类型无法推断时会回退到当前文件成员。include 路径补全只读取候选根下的一层目录，不递归、不写索引，并拒绝 `..` 与绝对路径。
- C++26 支持限于语法级高亮、折叠与悬停，不求值 contract、不执行 reflection/splice。
- 工作区外 `includePaths` 的增量文件变化不会触发现成 watcher，需要重新索引。
- 补全不做自动 `import` / 自动补 `#include` 的 `additionalTextEdits`，也不做 clangd 等 Provider 的跨来源去重；宏参数补全与完整类型推导不在补全范围内。
- Signature Help 只处理已索引的函数/方法，按索引排序展示最多 3 个候选；不做重载决议、类型推导、宏展开。`obj.method()` 无法确定接收者类型时只按方法名查找；输入中的未闭合调用由文本扫描兜底，控制语句与字符串/注释内的括号会被排除。
- Hover 的完整声明和文档注释按需读取声明文件；文档未保存（dirty）或读取失败时回退到索引中的首行签名。宏只显示 `#define` 与续行，不展开；文档注释按文本关联，不解析 C++ 语义。注释中的图片/链接会降噪为文本或行内代码，`MarkdownString` 显式关闭 HTML 与命令链接，避免远程资源加载。
- include/import Hover 使用只读解析，不触发后台补索引或工作区文件名扫描；因此引号 include 如果只能靠 F12 的工作区扫描找到，Hover 会显示“未找到”。模块 Hover 只显示索引文件或 `modules` 映射路径，不读取 BMI/`.pcm`。
- `codeatlas.syntax.semanticHighlighting=false` 只关闭 CodeAtlas 的 Semantic Tokens；编辑器自带语法高亮、诊断、Hover 和补全不受影响。
- 诊断只做语法与索引一致性，不是编译诊断；L1 来自 Tree-sitter ERROR/MISSING，消息通用，可能对新语法误报。
- 方言遮罩只覆盖预设词表和 `transparentMacros` 里列出的宏，其他宏写法仍可能产生假符号或解析错误标记；被遮掉的词不再有 CodeAtlas 语义高亮（编辑器自带的语法高亮不受影响）。方言识别只判断识别文件是否存在，不读取构建系统内容。
- 局部变量与成员类型提示都是语法级推断：`typedef` 别名只能按名字匹配同名结构体，跨文件的 `static` 局部类型、函数指针返回值、宏包装的类型都无法解析；推断不出来时退回普通同名候选。局部符号只在当前文档内生效，不对未保存内容做跨文件分析。
- 引用查找按需扫描：只覆盖“声明文件 + 直接 include 该头文件的文件”，不看传递 includer、构建系统生成的头文件或未被索引的文件；函数指针赋值 `fp = foo`、宏展开后的调用不计入。file-local 符号只扫声明文件。结果上限 200 条。
- Device Tree 支持是行级扫描：不处理 C 预处理器条件、`/delete-node/` 的作用、`&{/path}` 形式；`dts`/`dtsi` 通过文件路径匹配 Provider，需要 Devicetree 扩展提供 languageId 时高亮才会叠加显示。
- 调用层级是按需扫描：入边范围与引用相同（声明文件 + 直接 includer），出边只扫定义所在文件；不建全量调用图。`obj->method()` 只取方法名，函数指针调用、宏展开后的调用、回调注册（`register(foo)`）都不计入。入边/出边各上限 100 组、单文件 200 个调用点。
- L2 只在打开/保存后运行：`unresolved-include` 只检查双引号 include，尖括号由编译器系统路径解析，默认不报；检查候选路径与已索引路径后缀，不做工作区文件名扫描；`unresolved-import` 只查索引库，`std` / header unit / 模块分区不报；`unindexed-file` 为 Information。
- 诊断规则可按 `codeatlas.diagnostics.rules` 单独关闭，也可用 `codeatlas.diagnostics.severity` 调整级别；`codeatlas.diagnostics.enabled=false` 同时关闭 L1。
- 工作区诊断汇总只读索引：解析错误文件列表上限 200 条，未解析 import 与重复模块接口各 50 条，总数始终完整；不聚合未解析 include、不计算解析错误行分布、不提供 Quick Fix。重复模块只统计 `.cppm/.ixx/.mpp/.ccm/.cxxm` 接口文件，同模块名的 `.cpp` 实现单元不算重复；工作区级问题只写入 Output/QuickPick，不写入 Problems。
- 单文件模式（无工作区）会索引打开的源码、模块对端与直接 import；推断项目根依赖 `.git/.hg/.svn/.vscode` 或 `modules/`+`src|include/` 布局，找不到时只补齐同目录同名文件。
- 模块对端发现只读取 `.cppm/.ixx/.mpp` 与 `.cpp/.cc/.cxx` 的头部 16 KiB；单次最多读取 2000 个实现文件，超出后可能漏掉文件名与接口完全不同的实现单元。
- include 解析不读取构建系统：尖括号 include 只查当前文件目录、工作区、`includePaths`（含 `scan:false` 的只解析根）、祖先目录与已索引路径后缀；引号 include 额外按文件名扫描工作区（受 `exclude` 限制），首次可能触发一次元数据扫描。宏形式 include（`#include HEADER`）不支持。
- `import` 具名模块解析到模块文件；`import <header>;` 按 include 解析；`import std;` / `std.compat` 需要 `modules` 映射，未映射时不跳转。
- 标准库 F12 兜底有边界：只按当前文档的 include/import 闭包向下找，不调用编译器、不读构建系统、不展开宏、不判断 `#if`、不读 BMI/`.pcm`；普通文件上限 100 个、模块文件 300 个、总计 8 MB。重载与模板特化只返回第一个同名声明；被未知宏包裹的声明用文本模式兜底，注释/字符串内的同名文本会被跳过。
- `modules` 映射文件固定保留，但不会因此把整个工具链加入索引；映射错误或路径不存在时该 `import` 不跳转。
- Find References 复用 VS Code 文本搜索（稳定 API 无 `findTextInFiles`），是文本级结果，不区分注释/宏/重名；`Shift+F12` 是索引版语义引用（按需扫描声明文件与直接 includer）。
- Webview 搜索过滤在 SQL 内完成，但分组/组内计数基于已加载页；分页 offset 上限 10000，总候选仍受 `codeatlas.search.maxCandidates` 限制。FTS 匹配仍是分词前缀，不做拼写纠错或正则。
- Webview 搜索的过滤、分组、Load More、键盘与错误提示尚未在真实 VS Code 窗口中做人工 UI 验收；当前自动化只覆盖 Worker 的查询/过滤/分页契约。
- 目录文本搜索是字面量、单行、UTF-8 的按需扫描：不解析 `.gitignore`/`search.exclude`、不支持正则或跨行、不搜 `.txt/.md` 等非 C/C++/DTS 文件；2 万文件/1000 条命中后截断。独立 Worker 只读取文件，不修改索引。
- 索引 schema 10：提取语义或 `file_local` / `file_includes` 变更会触发一次重建；`Show Index Health` 可查看解析错误文件。
- 存储优先 `node:sqlite`（Node 24 仍标记 experimental），旧 Node 自动回退 sql.js；node:sqlite 使用 WAL，缓存目录会出现 `index.db-wal`/`index.db-shm`，保存/关闭时 checkpoint。sql.js 落盘先写 `index.db.tmp`，再用 rename 原子替换旧库，不再先删除目标文件。
- `parseWorkersThread` 只加速全量索引的解析阶段；SQLite 写库仍是单线程。每个解析 Worker 约 80–150 MB（大生成头文件更高），4 GB 内存建议保持默认 `1`。
- 全量索引最后不再执行 FTS5 全量 `optimize`（O(索引大小)，大 SDK 上会长时间阻塞 Worker），改为有界 `merge` + `PRAGMA optimize`。sql.js 回退模式的最终整库 `export()`/写文件仍可能占用数秒，状态栏会显示 `Finalizing`，Output 会记录 `fts/save/stats` 耗时。
- 关闭 `codeatlas.index.enabled` 会同时停止语法 Worker，语法提示不可用。Worker 崩溃会自动重启；60 秒内连续 4 次退出会停止重试并提示重载窗口。
- 侧边栏当前文件视图按种类分页：首次只查计数，展开分类加载 100 条，`Load more` 继续；模块列表与模块 exports 同样每页 100 条。VS Code TreeView 没有滚动位置 API，因此是显式分页而不是滚动到底自动加载；已加载页缓存在扩展宿主内，切换文件/保存/索引完成时失效。
- 索引默认存于工作区 `.vscode/cache/codeatlas/`，可用项目配置 `cacheDir` 改到其他目录；只接受目录，误填 `.db` 文件会回退默认目录。schema 升级后首次打开只重建带 `.codeatlas-cache` 标记的旧库；无标记且不是 CodeAtlas 库的 `index.db` 会保留并报错。
- `cacheDir` 与项目配置一样只读取第一个工作区根目录；修改后 Worker 自动重启，旧目录中的索引不会迁移。
- 回退 sql.js 时整库运行在 WASM 内存中，索引库越大，稳定内存越高；优先 `node:sqlite` 可避免这一限制。

# 12. 许可

MIT License，Copyright (c) 2026 CodeAtlas C++ contributors，见 [LICENSE](LICENSE)。第三方组件许可见 `dist/licenses/`。

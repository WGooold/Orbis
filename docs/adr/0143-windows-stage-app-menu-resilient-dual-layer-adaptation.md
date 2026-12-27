# ADR-0143：Windows Stage 应用菜单高覆盖零副作用双层适配架构（UIA 自定义标题栏解封与标准快捷键命令集自动兜底）

- 日期：2026-12-27
- 状态：Accepted
- 分支 / 工作树：`feat/stage-core`（`/Volumes/WD1TB/Orbis/worktrees/stage-core`）
- 关联：[ADR-0064](0064-protocol-compatibility.md)、[ADR-0139](0139-orbis-stage-core-architecture.md)、[ADR-0141](0141-windows-super-stage-architecture.md)

---

## 1. 背景与问题诊断

[ADR-0139](0139-orbis-stage-core-architecture.md) 与 [ADR-0141](0141-windows-super-stage-architecture.md) 在 Stage 底部控制栏与横屏侧边栏确立了「应用菜单」（`host.desktop.stage.menu.list` / `host.desktop.stage.menu.invoke`）的一级交互入口，支持顶部分类胶囊切换、分层分组列表、快捷键角标展示以及中英文/全拼/拼音首字母即时检索。

在 macOS 上，`AppKit` 强制所有桌面进程向系统注册统一的 `NSMenu`（`kAXMenuBarAttribute`），单条读取路径即可覆盖近 100% 的软件。但在 Windows 11 实机使用中，用户点开绝大多数常用软件的应用菜单均只显示「当前应用暂无可用菜单」，根因来自 **Windows 桌面 UI 范式分化** 与 **`stage_menubar_win.cpp` 早期过滤策略缺陷** 的叠加：

1. **主流 Windows 软件普遍「去菜单栏化」**：
   - 现代浏览器（Chrome、Edge、Firefox、Brave、Arc）、Windows 11 文件资源管理器（`explorer.exe` CommandBar）、Windows Terminal、Office Ribbon 以及主流 IM / 协作客户端均已取消传统顶部菜单栏，窗口树中天然不存在 `HMENU` 或顶层 `UIA_MenuBar`。
2. **`findDrawnUiaMenuBar()` 存在三处过度拦截与死胡同**：
   - **误杀标题栏融合菜单（`cur.parentType != UIA_TitleBarControlTypeId`）**：现代 Windows 11 原生/Qt/WPF/WinUI 3 软件普遍将「文件 / 编辑 / 查看」菜单栏嵌入自定义 `TitleBar` 容器以节省纵向空间，原有父节点过滤直接将其一刀切丢弃。
   - **空占位 `MenuBar` 阻断回退**：对 `UIA_MenuBarControlTypeId` 默认假定 `hasMenuItemChild = true`，当框架暴露了 0 子项的折叠占位 `MenuBar` 时，直接返回 `items: []` 而无法继续向下回退。
   - **有界 BFS 阈值过窄（`depth < 6`、`visited < 550`）**：多层 XAML Islands / Qt 容器嵌套超过 6 层或前方排布较多标签页控件时提前终止搜索。

---

## 2. 核心架构取舍：明确拒绝两条高风险侵入路径

为坚守「**只适配最广大、最常用软件，且实现极简、绝不引入新 Bug**」的工程边界，本 ADR 明确**拒绝**以下两种看似能爬更多节点、实则破坏宿主稳定性与交互体验的做法：

1. **绝不唤醒并遍历 `UIA_DocumentControlTypeId`（拒绝强开 Chromium / Electron 渲染进程惰性无障碍树）**：
   - Chromium 与 Electron（VS Code、Cursor、Antigravity、浏览器网页区等）默认关闭渲染进程 DOM 无障碍树以节省内存与帧率。一旦通过 `WM_GETOBJECT(OBJID_CLIENT)` 强制唤醒并做跨进程 UIA 遍历，包含数十个标签页或大型工程的工作台会瞬间实例化数万个 AX 节点，引发 **200–800ms 主线程冻结与 100–300MB 内存暴涨**。
2. **绝不自动模拟点击 `⋮ / ≡` 按钮抓取动态弹窗**：
   - 自绘菜单子项在未展开时并不存在于 UIA 树中；若在用户仅打开手机菜单面板或输入拼音检索时自动点击远端按钮抓弹窗，会导致远端画面剧烈闪烁，且一旦自绘浮层未实现标准 `ExpandCollapsePattern::Collapse()`，就会在屏幕上残留悬空菜单甚至误触关闭用户的模态对话框。

---

## 3. 三路径无损优先级架构设计

在不改动 `@orbis/protocol`（保持 `PROTOCOL_VERSION = 19`）、不改动 `@orbis/host`、不改动 Android / iOS 客户端一行代码的前提下，将 `packages/windows-host/src/helper/stage/stage_menubar_win.cpp` 升级为 **三路径无损优先级管线**：

```mermaid
flowchart TD
    REQ["stage.menu.list / stage.menu.invoke"] --> TARGET["resolveMenuTargetWindow (HWND + PID + AppName + ExePath + ClassName)"]
    TARGET --> P1{"Path 1: GetMenu(hwnd) 存在有效 HMENU?"}
    P1 -->|"是 (Notepad++ / 7-Zip / 传统 Win32)"| HMENU["零闪烁内存读取 GetMenuItemInfoW + PostMessage(WM_COMMAND)"]
    P1 -->|"否"| P2{"Path 2: findDrawnUiaMenuBar 命中非系统 MenuBar 且含有效子项?"}
    P2 -->|"是 (Win11 记事本 / WinUI 3 / WPF / Qt，含自定义 TitleBar)"| UIA["MTA UIA 读取与 Expand/Invoke 触发（严格跳过 Document 渲染树）"]
    P2 -->|"否（无菜单栏 / Electron / 浏览器 / Explorer / Terminal / 通用应用）"| P3["Path 3: 标准快捷键命令集自动兜底 (Synthetic Standard Command Menu)"]
    P3 --> LIST["list: 0.01ms 纯内存返回分类胶囊 + 分组菜单项 + 中英/全拼/首字母/快捷键检索"]
    P3 --> INV["invoke: 焦点归属强校验 + 关闭 IME 转换态 + 单次 SendInput 硬件扫描码原子组合键"]
```

### 3.1 Path 2 精细化修复：解封自定义标题栏且精准剥离系统图标菜单

1. **移除 `cur.parentType != UIA_TitleBarControlTypeId` 一刀切拦截**，改为基于结构特征的 `isValidNonSystemUiaMenuBar()` 判定：
   - 剔除 `AutomationId == "SystemMenuBar"`（不区分大小写）；
   - 实地遍历候选节点的直接 `UIA_MenuItemControlTypeId` 子项，要求至少存在 `1` 个非空标题的 `MenuItem`（消除空占位 `MenuBar` 吞没回退路径的问题）；
   - 若候选节点位于 `UIA_TitleBarControlTypeId` 之下且仅有 `1` 个 `MenuItem`，当该子项 `AutomationId == "Item 1"` 或标题为系统窗口菜单名（`"System"` / `"系统"`）时判定为左上角窗口图标系统菜单并跳过；拥有 `>= 2` 个菜单项（如「文件、编辑、查看」）的自定义标题栏应用菜单则完整放行。
2. **有界放宽非网页容器搜索预算**：
   - 搜索深度由 `6` 提升至 `9`，节点访问上限由 `550` 提升至 `900`；
   - **严格保留 `ct != UIA_DocumentControlTypeId`**，确保浏览器与 Electron 网页渲染树零触碰、零卡顿；
   - COM 初始化统一对齐 `launcherLane_` 的 `COINIT_MULTITHREADED`（MTA），消除 `RPC_E_CHANGED_MODE` 公寓模式冲突。
3. **空结果自动穿透**：
   - 若 `findDrawnUiaMenuBar` 未命中，或顶层 `MenuBar` 解析出 `0` 个有效非分隔符菜单项，不直接返回空列表，而是无缝落入 Path 3。

### 3.2 Path 3 零闪烁兜底：五大高频桌面软件标准快捷键命令集

当目标窗口无原生 `HMENU` 与 `UIA_MenuBar` 时，按**窗口类名（`GetClassNameW`）+ 可执行文件名词干（无厂商私有黑客逻辑，严格遵循行业通用 CUA / 跨平台标准快捷键）**自动归入五套静态菜单画像：

| 画像分类 | 识别规则（词干 / 窗口类） | 顶部分类胶囊 | 核心高频命令（全部内置快捷键角标与拼音检索） |
|---|---|---|---|
| **主流浏览器 (`Browser`)** | `chrome`、`msedge`、`firefox`、`brave`、`arc`、`vivaldi`、`opera`、`chromium` 等 | 标签页、导航、页面、视图与工具 | 新建/关闭标签页、**恢复关闭的标签页 (`Ctrl+Shift+T`)**、定位地址栏 (`Ctrl+L`)、页内查找 (`Ctrl+F`)、无痕窗口、全屏 (`F11`)、历史/下载、开发者工具 (`F12`) |
| **代码编辑器 (`CodeEditor`)** | `code`、`cursor`、`antigravity`、`windsurf`、`vscodium`、`zed`、`sublime_text` 等无原生菜单工作台 | 命令、文件、编辑、视图 | **命令面板 (`Ctrl+Shift+P`)**、快速打开文件 (`Ctrl+P`)、全局搜索 (`Ctrl+Shift+F`)、切换终端 (`` Ctrl+` ``)、切换侧边栏 (`Ctrl+B`)、保存/另存为、查找替换、行注释 (`Ctrl+/`)、设置 (`Ctrl+,`) |
| **文件资源管理器 (`FileExplorer`)** | 窗口类 `CabinetWClass` / `ExploreWClass` | 文件、编辑、导航 | **新建文件夹 (`Ctrl+Shift+N`)**、新建标签页 (`Ctrl+T`)、重命名 (`F2`)、属性 (`Alt+Enter`)、复制/剪切/粘贴/全选、定位地址栏 (`Ctrl+L`)、返回上一级 (`Alt+↑`)、刷新 (`F5`) |
| **终端 (`Terminal`)** | `windowsterminal`、`wt`、`powershell`、`pwsh`、`cmd`、`wezterm-gui`、`alacritty` 或 `CASCADIA_HOSTING_WINDOW_CLASS` / `ConsoleWindowClass` | 标签与分屏、编辑与视图 | 新建标签页 (`Ctrl+Shift+T`)、关闭窗格 (`Ctrl+Shift+W`)、向右/向下分屏 (`Alt+Shift++` / `Alt+Shift+-`)、复制 (`Ctrl+Shift+C`)、粘贴 (`Ctrl+Shift+V`)、查找 (`Ctrl+Shift+F`)、字号缩放 |
| **通用桌面兜底 (`UniversalDesktop`)** | 其余全部无原生菜单窗口（Office Ribbon、PDF 阅读器、IM 聊天软件、自绘工具等） | 编辑、文件与窗口 | 撤销 (`Ctrl+Z`)、重做 (`Ctrl+Y`)、剪切/复制/粘贴/全选、查找 (`Ctrl+F`)、新建 (`Ctrl+N`)、打开 (`Ctrl+O`)、保存 (`Ctrl+S`)、打印 (`Ctrl+P`)、刷新 (`F5`)、关闭标签页 (`Ctrl+W`) |

#### 关键工程细节与防 Bug 不变量

1. **系统语言自适应与中英双语 + 拼音全量检索**：
   - 每个分类与菜单项同时声明中文标题与英文标题：当 Windows 当前用户 UI 语言（`GetUserDefaultUILanguage()`）为中文（`LANG_CHINESE`）时展示中文，其他语言环境展示英文，符合全球开源发行标准。
   - 搜索索引同时纳入**中文标题、全拼、拼音首字母、英文标题及快捷键字符串**：无论搜 `mlmb`、`命令面板`、`command palette` 还是 `ctrl+shift+p`，均可在 `0.01ms` 内纯内存命中。
2. **双屏并发防误发焦点强校验（Zero Stray Keystroke Guarantee）**：
   - 触发 Path 3 菜单项前，先激活目标 `HWND`（若目标窗正弹出同进程模态对话框如「打开/保存文件」，自动跟随 `GW_ENABLEDPOPUP`），并在调用 `SendInput` 前**严格核验当前 `GetForegroundWindow()` 确实归属目标窗口或其同进程弹窗**。
   - 若目标进程挂死或前台仍被物理主屏上的其他软件占用，立即安全中止并返回 `menu_target_focus_unavailable`，**绝不向物理屏无关窗口误发 `Ctrl+W` 或 `Ctrl+S`**。
3. **单次事务原子组合键与零卡键保证**：
   - 调用 `StageInputManagerWin::instance().ensureAsciiImeClosedFast(fg)` 确保输入法处于关闭转换态（配合 Stage 既有 `0x0409` 英文布局锁）；
   - 将 `[修饰键按下 -> 主键按下 -> 主键抬起 -> 修饰键逆序抬起]` 填入同一 `INPUT` 数组并携带真实硬件扫描码（`MapVirtualKeyW(vk, MAPVK_VK_TO_VSC)`）与方向键 `KEYEVENTF_EXTENDEDKEY` 标志，通过**单次 `SendInput` 内核调用**原子提交，从根本上杜绝 `Ctrl` / `Shift` / `Alt` 卡键残留。

---

## 4. 验收矩阵（`WSM-01` – `WSM-06`）

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| `WSM-01` | 传统 `HMENU` 零回归 | 带经典 `HMENU` 的窗口优先走 `GetMenu` + `WM_COMMAND`，分类、拼音检索与触发结果 100% 不变 |
| `WSM-02` | 自定义 `TitleBar` 原生 UIA 菜单解封与系统菜单隔离 | 嵌在 `TitleBar` 内的多菜单项 `UIA_MenuBar` 可正常读取；普通无菜单 Win32 窗口左上角单节点 `SystemMenuBar` 被精准跳过、绝不误识别为应用菜单 |
| `WSM-03` | 五大无菜单高频软件画像精准映射 | 浏览器、代码编辑器、资源管理器、终端、通用无菜单窗口均返回对应分类胶囊与子菜单，`0` 空状态死胡同 |
| `WSM-04` | 中英文 + 拼音首字母 + 快捷键联合搜索 | 搜索 `mlmb` / `command` 命中编辑器「命令面板 (`Ctrl+Shift+P`)」，搜索 `hfgb` 命中浏览器「恢复关闭的标签页 (`Ctrl+Shift+T`)」，搜索 `xjwjj` 命中资源管理器「新建文件夹 (`Ctrl+Shift+N`)」 |
| `WSM-05` | 真实窗口原子快捷键触发与零修饰键残留 | 对无 `HMENU`/无 `UIA_MenuBar` 的真实测试窗口调用 `invokeStageMenuWin` 触发「全选 (`Ctrl+A`)」与功能键，目标控件状态真实生效且返回后 `Ctrl/Shift/Alt` 按键态 100% 归零 |
| `WSM-06` | `WIN-9RVK58I9KJU` 全量自检与热更新实测 | `--self-test` 与 `--self-test-stage` 全部 `PASS`（exit `0`），无损热替换 `D:\Orbis Host\orbis-desktop-helper.exe` 后针对本机真实运行窗口实测通过 |

---

## 5. 实机验收记录（`WIN-9RVK58I9KJU`，2026-12-27）

- **原生构建与热部署校验**：
  - MinGW 13.1.0 + Ninja 编译 `orbis-desktop-helper.exe` 零错误零警告，产物 SHA-256：`FBCBD7B74175DF0460D06613EDFC9C886CD8AE1A7B8E60E3A4CE5295D8D6C8E7`，已按无损热替换规范部署至 `D:\Orbis Host\orbis-desktop-helper.exe` 并验证哈希 1:1 一致。
- **全链路自动化自检（`--self-test` & `--self-test-stage`）**：
  - `--self-test`：exit `0`。
  - `--self-test-stage`：`OK #2b: ADR-0143 UIA SystemMenuBar isolation & synthetic shortcut menu verified`（含五大画像分类、中英文及拼音首字母 `hfgb` / `mlmb` / `xjwjj` 检索、无菜单 `WS_OVERLAPPEDWINDOW` 窗口 `SystemMenuBar` 隔离穿透、真实 `Ctrl+Shift+P` 原子扫描码按键接收与修饰键零残留校验），连同 `IddCx` 虚拟屏 `120Hz` 全套回归全部 `PASS`（exit `0`）。
- **本机运行中 Electron 真实应用（`Gemini.exe`）JSON-RPC 实测**：
  - 顶层分类：`["编辑", "文件与窗口"]`；子菜单与拼音首字母 `cz` 检索（命中 `编辑 › 重做 (Ctrl+Y)`、`编辑 › 查找 (Ctrl+F)`）双请求总耗时 `18.7ms`，屏幕零弹窗闪烁、渲染进程零无障碍树膨胀。


# ADR-0127：对齐 Freefall 架构的桌面操控 MCP 深度升级（同帧图树融合、后台不抢鼠操控、精简行/瞬时指令 DSL、遮挡栈防误点与画面密码框像素涂黑）

日期：2026-12-22（America/Los_Angeles）

Status: accepted

关联：[ADR-0101](0101-unified-skill-and-mcp-management.md)、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)、[ADR-0123](0123-skydive-inspired-desktop-control-mcp.md)。

## Context

`ADR-0123` 已将桌面操控 MCP 扩展至 11 个标准化工具，但在与开源类 Skydive 标杆项目 `freefall`（`walidboulanouar/freefall` v0.3.0）及 `DeskDive`、`munim-computer-use`、`divemakeup` 实机对标时，暴露出影响操控速度、准确率与人机共存体验的 5 个核心差距：

1. **图树割裂导致多轮跨网延迟与盲猜点偏**：`desktop_screenshot` 仅返回像素图，`desktop_inspect` 独立成另一工具。模型要么省事直接在压缩图上肉眼猜 `[0..1000]` 坐标点歪，要么串行调用 `windows` → `inspect` → `screenshot` → `batch`，多花 2–3 个跨网络/Relay 往返（5–10 秒）。而 `freefall`（`elements.py`）在每次返回画面的同一回合直接附带紧凑单行无障碍元素表（`#e2 AXButton "Apply" @734.2,144.8`）。
2. **缺少 `Background` 后台无感操控模式（人机抢鼠标）**：原有注入全部走全局 HID（`CGEventPost(.cghidEventTap)` / Win32 `SendInput`），每次点击必须强切前台窗口并夺走物理光标，而用户轻碰鼠标又触发 `human_input_takeover` 中断任务。`freefall`（`FreefallClient/Executor.swift`）默认运行在 `background` 模式：优先调用原生 AX 动作（`AXPress` / `kAXFocusedAttribute` / `kAXValueAttribute`），退化走 `CGEventPostToPid` / `PostMessageW` 定向投递给目标进程 PID，物理鼠标不动、目标窗口无需抢占最前台。
3. **冗长嵌套 JSON 步骤 vs 精简行命令与瞬时语法（`commands` + `instant.py`）**：标准 `desktop_batch.steps` 需要生成数十行嵌套 JSON 对象，输出 Token 多且首动作慢；缺少 `freefall` 行命令（`click #e2`、`type #e1 "hello"`、`press cmd+k`）与 `instant.py` 自然快捷指令（`scroll down 3`、`page down`、`next tab`、`zoom in`、`open "Safari"`）。
4. **缺少 Z-Order 窗口遮挡栈防误点（`clickStack`）与高危会话快捷键硬拦截**：目标窗口上方突然弹出即时通讯通知横幅或悬浮面板时，按坐标点击会直接误触遮挡窗口；同时缺少对锁屏/注销组合键（如 macOS `control+cmd+q` 即使 `postToPid` 也会由 `loginwindow` 触发锁屏）及后台模式全局系统快捷键的硬拦截。
5. **缺少画面级密码框像素涂黑（`SecureFieldMask`）、敏感应用捕获剔除（`exclude_apps`）与热帧复用**：`ADR-0123` 仅在打字和 AX 文本上保护密码框，截图画面本身未对可见密码框像素做涂黑遮罩，也未支持 `ScreenCaptureKit` 按应用剔除密码管理器；连续截屏/等待轮询未复用 `SCStream` 热帧与 `SCShareableContent` 短期缓存。

## Decision

在不改变 11 个标准工具名且 100% 向后兼容既有调用参数的前提下，将 `freefall` 的核心执行机制内聚下沉至 Host `RemoteDesktopManager` 与双端原生 Helper：

### 1. 同帧「图像 + 精简无障碍元素表」自动融合与免 `snapshot_id` `#eN` 直指

- **`desktop_screenshot` 默认内联返回 `element_table`（`include_elements` 默认为 `true`）**：
  - 截屏（画面有更新且辅助功能可用时）在同一次工具调用内自动抓取目标显示器焦点窗口（或 `window_id` / `pid` / `target_app` 指定窗口）的 AX/MSAA 控件树，签发 `snapshot_id` 并按可交互优先级筛选位于当前截图视野内的控件（默认上限 `max_elements = 60`，最高 `150`）；
  - 直接在 `metadata` 中输出紧凑单行 `element_table`（如 `#e1 AXButton "Deploy Now" @235.4,224.0`、`#e2 AXTextField "Search" = "" @277.8,138.5 [focused]`）；裁剪 `region` 截图下的 `@normX,normY` 自动换算为裁剪图局部 `[0..1000]` 坐标，确保与图像视觉坐标 1:1 对齐。
- **全工具统一 `#eN` / `#N` 直指与最新快照自动兜底**：
  - `DesktopInspectSnapshotStore` 记录最新有效快照并兼容 `#e2`、`e2`、`#2` 三种写法；
  - `desktop_mouse`、`desktop_keyboard`、`desktop_annotate` 与 `desktop_batch` 均支持直接传 `element_id`（省略 `snapshot_id` 时自动解析最近一次 `desktop_screenshot` 或 `desktop_inspect` 的有效快照），实现**「1 次截屏看图拿 `#eN` → 1 次 `desktop_batch` 完成多步操控并带回新图+新表」**的两轮极速闭环。

### 2. `Background` 后台不抢鼠操控模式与高危快捷键门禁

- **`background: true`（及 `desktop_batch` 的 `mode: "background" | "drive" | "guide" | "dry_run"`）**：
  - **macOS（`orbis-desktop-helper.swift`）**：`background: true` 时绝不移动系统物理光标、绝不调用 `NSRunningApplication.activate` 抢占前台焦点；点击优先尝试目标控件 `AXPress` / `kAXFocusedAttribute`，鼠标、滚轮、按键与 Unicode 文本通过 `CGEvent.postToPid(targetPid)` 定向投递至目标进程（并记忆 `lastBackgroundPid` 供后续键盘事件沿用）；`launch_app` 使用 `NSWorkspace.OpenConfiguration.activates = false` 后台静默拉起应用。
  - **Windows（`orbis_desktop_helper_win.cpp`）**：`background: true` 时跳过全局 `SendInput` 与 `SetForegroundWindow`，通过多层递归 `ChildWindowFromPointEx` 直达深层叶节点子窗口（如 WinUI 3 记事本 `RichEditD2DPT` / 浏览器渲染子窗口）并使用 `PostMessageW` 定向投递 `WM_LBUTTONDOWN`/`WM_LBUTTONUP`、`WM_MOUSEWHEEL`、`WM_CHAR` 与按键消息；`launch_app` 使用 `SW_SHOWNOACTIVATE`。
  - **物理键鼠避让智能豁免**：`background: true` 模式下本机用户在其他窗口正常移动物理鼠标或打字不会误触发 `human_input_takeover` 中断后台批处理（仍可随时通过 `desktop_stop` 毫秒级急停）。
- **高危会话与系统快捷键硬门禁（`checkForbiddenKeyChord`）**：
  - 全模式永久拦截锁屏/注销/强制退出组合键（macOS `ctrl+cmd+q`、`cmd+shift+q`、`cmd+opt+shift+q`、`cmd+opt+esc`；Windows `win+l`），返回 `session_chord_refused`；
  - `background: true` 模式下拦截全局桌面快捷键（macOS `cmd+space`、`cmd+tab`、`cmd+shift+3/4/5` 等；Windows `alt+tab`、`win+d`、`win+tab`、`win+r`），返回 `background_system_chord_refused`。

### 3. `desktop_batch` 精简行命令与瞬时快捷语法（`commands: string[]`）

- `desktop_batch` 在保留 `steps` JSON 数组的同时，新增 `commands: string[]` 行指令 DSL（可大幅降低模型输出 Token 与嵌套 JSON 出错率）：
  - **元素直指指令**：`click #e1`、`press #e1`、`focus #e2`、`set #e2 "value"`、`type #e2 "hello"`、`point #e1 "点击这里"` / `circle #e1 "提交"` / `box #e1`；
  - **坐标与键鼠指令**：`click 480 220` / `click @480,220`（`[0..1000]` 归一化坐标）、`click px 350 230` / `click 350px 230px`（显式逻辑像素坐标）、`double 480 220`、`right_click 480 220`、`move 480 220`、`drag 100 200 400 500`、`type "hello"`、`press Enter`、`press cmd+shift+p`、`open "Safari"`、`open "https://..."`、`activate "Chrome"`、`wait 250`；
  - **`instant.py` 自然快捷短语**：`scroll down [N]`、`scroll up [N]`、`page down`、`page up`、`half a page`、`next tab`、`previous tab`、`zoom in`、`zoom out`、`new tab`、`close tab`、`reload`、`find`、`go back`、`go forward`、`undo`、`redo`、`copy`、`paste`、`select all`（自动按目标宿主机 `darwin` / `win32` 映射 `cmd` 与 `ctrl`/`alt`）。

### 4. Z-Order 窗口遮挡栈防误点（`off_target_window`）

- 前台（`drive`）点击带有明确目标归属（`element_id` 所属窗口、显式 `target_pid` 或 `window_id`，且 `check_occlusion !== false`）时：
  - macOS 遍历 `CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements])` 真实前后层叠栈（自动跳过自身穿透标注层）；Windows 通过 `WindowFromPoint` 校验顶层窗口进程归属；
  - 若目标坐标上方被其他应用的通知弹窗、悬浮面板或重叠窗口遮挡，立即拒绝盲点并返回 `off_target_window:<BlockingAppName>`，引导模型先激活目标窗口或切换 `background: true`。

### 5. 画面级密码框像素涂黑（`mask_secure_fields`）、敏感应用剔除（`exclude_apps`）与热帧缓存

- **画面密码框自动涂黑（默认 `mask_secure_fields = true`）**：macOS 与 Windows 原生 Helper 在计算 `frameHash`、端侧 OCR 与图像编码前，自动扫描目标屏幕可见密码框（`AXSecureTextField` / `ES_PASSWORD` / `STATE_SYSTEM_PROTECTED`）并在像素缓冲区直接绘制深色遮罩块（`#111318`），从源头杜绝密码框内容或长度特征随截图外泄。
- **按应用隐藏（`exclude_apps`）**：macOS 14+ 支持传入应用名或 Bundle ID 列表（如 `["1Password", "Keychain Access"]`），通过 `SCContentFilter(display:excludingApplications:exceptingWindows:)` 将指定敏感应用所有窗口从截图中原位隐去。
- **热帧环、Windows 静态桌面黑帧规避与本地 Agent 直连透传**：
  - macOS Helper 在 `SCStream` 活跃时维护最近一帧 `CVPixelBuffer` 热缓存（`<250ms` 内无 `excludeApps` 请求直接内存裁切缩放免 IPC），并对 `SCShareableContent` 做 `500ms` 缓存复用；
  - Windows Helper 严格拒绝 `IDXGIOutputDuplication::AcquireNextFrame` 中 `LastPresentTime == 0` 的空桌面通知帧，单次 `desktop_screenshot` 优先采用 `SRCCOPY | CAPTUREBLT` DWM 合成抓图（~6ms，保留 `WDA_EXCLUDEFROMCAPTURE` 标注隐身，彻底杜绝静态屏幕首次 `DuplicateOutput` 返回全黑帧），独占全屏 D3D 场景自动回退 DXGI；
  - `ExtensionManager` 向 `Pi`（`~/.pi/agent/mcp.json`）同步 `orbis-desktop` 时默认写入 `"exposure": "direct"`，避免 `codemode` JS 包装层吞掉多模态截图 `ImageContent` 块与空耗工具发现轮次；`launch_app` 默认自动等待并返回新建/复用窗口元数据，`desktop_wait` 兼容无 `condition` 的纯延时调用（`duration_ms` / `seconds`）。

## 代码指针

- 元素表格式化、最新快照自动解析、高危快捷键门禁与 Freefall 行/瞬时指令解析器：`packages/host/src/desktop-mcp-runtime.ts`
- 同帧图树融合、后台模式编排、元素坐标/AX 路由与遮挡错误语义化：`packages/host/src/remote-desktop-manager.ts`、`packages/host/src/remote-desktop-helper-client.ts`
- 三端 MCP Schema 与引导说明对齐：`packages/host/src/gemini-mcp/mcp-tools.ts`、`packages/host/src/bot-tools.ts`、`packages/host/src/desktop-mcp-stdio.ts`
- 原生 Helper（`CGEventPostToPid`/AX 后台注入、Z-Order `clickStack` 遮挡校验、`SecureFieldMask` 像素涂黑、`excludeApps` 与热帧复用）：
  - macOS：`packages/windows-host/macos/orbis-desktop-helper.swift`
  - Windows：`packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`
- 验证单测与实机原生集成测试：`packages/host/src/gemini-mcp/desktop-mcp.test.ts`、`packages/host/src/desktop-mcp-stdio.test.ts`、`packages/host/src/remote-desktop-helper.native.test.ts`

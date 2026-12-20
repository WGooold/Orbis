# ADR-0123：面向类 Skydive 交互体验的桌面操控 MCP 架构（无障碍树、穿透视觉标注、多步连招观察与物理抢占安全）

日期：2026-12-20（America/Los_Angeles）

Status: accepted（已在 `feat/desktop-mcp` 实现并通过 Host / Gemini MCP / Orbis Bot Foreman 单测、macOS `swiftc` 原生 Helper 实机 IPC 集成测试及 Windows `mingw1310_64` 硬件编码自检验证）

关联：[ADR-0101](0101-unified-skill-and-mcp-management.md)、[ADR-0107](0107-proactive-foreman-orbis-bot.md)、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)、[ADR-0122](0122-foreground-p2p-kcp-session-transport.md)。

## Context

`ADR-0120 §6` 已建立基础的 5 个桌面 MCP 工具（`desktop_list_displays`、`desktop_screenshot`、`desktop_mouse`、`desktop_keyboard`、`desktop_clipboard`），但在对标 OpenAI Skydive 及本地 `/Volumes/WD1TB/Projects/` 中的开源类 Skydive / Computer-Use 引擎（`DeskDive`、`freefall`、`divemakeup`、`open-skydive`、`munim-computer-use`、`stormrider-mcp`、`crossdesk`、`nndesk`、`remote-control`）时，纯像素原子点击循环存在以下痛点：

1. **多轮往返延迟高**：每次单一鼠标或按键调用都不带状态演进感知，完成一次「激活窗口 → 点击输入框 → 输入内容 → 回车 → 等待渲染并查看」需消耗 4–5 个模型轮次，且极易在 UI 动画尚未稳定时截到旧画面。
2. **缺少窗口与无障碍结构化感知**：纯像素截图无法获知后台被遮挡窗口，也无法直接读取与触发原生控件（macOS `AXUIElement` / Windows `IAccessible`）；裁剪区域（`region`）截图还要求模型手动心算全屏偏移公式，极易点偏。
3. **缺少类 Skydive 的「视觉导师（Guide / Annotate）」穿透标注**：无法在不接管用户鼠标的前提下，在真实桌面上用鼠标穿透且截屏自动隐身（Capture-Excluded）的圆圈、方框、箭头与气泡标注指引用户操作。
4. **物理键鼠抢占、Windows UIPI 静默丢包与密码框防护缺口**：
   - Windows 默认桌面下普通完整性进程向高完整性管理员窗口或 `uiAccess=true` 窗口执行 `SendInput` 时，内核返回 `sent > 0` 但静默丢弃事件；
   - 多步执行期间若本机用户移动物理鼠标或需要紧急中止，缺少毫秒级抢占急停与全量挂起按键/修饰键释放租约；
   - 缺少对当前焦点密码框（`AXSecureTextField` / `STATE_SYSTEM_PROTECTED` / `ES_PASSWORD`）的默认明文输入拦截。

## Decision

在保持 `ADR-0120` 原有 5 个工具完全向后兼容的基础上，将桌面 MCP 升级为 **11 个标准化工具**（在 `packages/host/src/gemini-mcp/mcp-tools.ts` 与 `packages/host/src/bot-tools.ts` 双端严格对齐 Schema）：

### 1. 观测令牌（`observation_id`）、零 Token 帧差跳过、高清放大（`zoom`）与端侧 OCR

- **`DesktopObservationStore`（参考 `divemakeup` `ObserveFirstGuard`、`DeskDive` `since_observation_id` 与 `crossdesk`）**：
  - `desktop_screenshot` 每次生成绑定显示器几何与 64-bit FNV-1a `frame_hash` 的 `observation_id`（有界 64 条，`30s` TTL）；
  - 支持 `since_observation_id`：画面未变化时直接返回 `{ unchanged: true }` 文本元数据并省略 Base64 图像块，节省重复视觉 Token；
  - 支持 `zoom: true`（最高 `4096px` PNG 物理像素直出，参考 `munim-computer-use`）与 `include_ocr: true`（macOS 原生 `Vision.VNRecognizeTextRequest` 中英双语端侧 OCR / Windows 可见控件文本提取，输出 `[0..1000]` 与逻辑坐标框）；
  - `desktop_mouse`、`desktop_annotate`、`desktop_wait` 与 `desktop_batch` 传入裁剪截图返回的 `observation_id` 时，Host 自动将裁剪图局部 `[0..1000]` 归一化坐标投射回整屏坐标，彻底消除心算偏移错误。
- **Windows 截图实时光标合成**：`orbis_desktop_helper_win.cpp` 新增 `compositeWin32CursorIntoBgra`（`GetCursorInfo` + `DrawIconEx`），与 macOS `SCScreenshotManager` 对齐悬停光标可见性。

### 2. 窗口管理（`desktop_windows`）与原生无障碍控件树（`desktop_inspect`）

- **`desktop_windows`（参考 `munim-computer-use` 与 `crossdesk_desktop`）**：
  - `action: "list"`（`view_only` 可用）：枚举非遮蔽/非 DWM Cloaked 的应用窗口（`windowId`、`pid`、`appName`、`bundleId`/`exePath`、`title`、`displayId`、逻辑 `bounds`、`isFocused`、`isMinimized`）；
  - `activate` / `minimize` / `restore` / `close` / `move_resize` / `open_url`（强制校验 `http://` 或 `https://`） / `launch_app`（均受 `full_control` 门禁保护）。
- **`desktop_inspect`（参考 `munim-computer-use` `get_app_state` 与 `stormrider-mcp` `reflex_tree`）**：
  - macOS 自动向目标进程写入 `AXManualAccessibility = true` 按需解锁 Electron / Chromium 无障碍树，并在检测到顶层模态 `AXSheet` / `AXDialog` 时自动收敛作用域（Dialog-First Pruning）；Windows 动态加载 `oleacc.dll` 遍历 `IAccessible` 树（零新增静态链接依赖）；
  - 所有密码框（`AXSecureTextField` / `STATE_SYSTEM_PROTECTED`）统一脱敏为 `"[REDACTED_SECURE]"` 并标记 `isSecure: true`，严禁 `set_value` 覆写；
  - 返回 `30s` 有效的 `snapshot_id` 与紧凑元素 ID `e1..eN`（含角色、标题、逻辑坐标与 `[0..1000]` 中心点）；`press` / `focus` / `set_value` 执行前严格复核 `expectedRole` 与 `expectedTitle` 防止过期误点，并支持 `fallback_click: true` 自动退化为中心坐标点击。

### 3. 类 Skydive 穿透式截屏隐身视觉标注（`desktop_annotate`）

- 在 macOS（无边框透明 `NSWindow`，`ignoresMouseEvents = true`、`sharingType = .none`）与 Windows（独立 GUI 线程分层窗口 `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_NOACTIVATE` + `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`）实现鼠标穿透的桌面高亮层；
- 支持 `circle`、`box`、`arrow`、`label` 与 `clear`（支持直接绑定 `snapshot_id + element_id` 圈出指定控件），默认 `4000ms` 自动淡出；
- **允许在 `mcpMode = "view_only"` 下调用**，实现与 OpenAI Skydive / `divemakeup` 一致的「只读视觉导师（圈出哪里该点，绝不抢鼠标）」模式，且因开启系统级 Capture Exclusion，标注层绝不污染后续 `desktop_screenshot` 或远程桌面视频流。

### 4. 单轮多步连招观察（`desktop_batch`）、条件等待（`desktop_wait`）与抢占安全（`desktop_stop`）

- **`desktop_wait`**：基于帧哈希轮询等待区域像素 `changed` / `stable`（动画静止满 `stable_ms`），或基于无障碍树/窗口列表等待指定 `text` / `role` 出现（`ui_present`）或消失（`ui_absent`），完成后可直接附带最新截图块返回。
- **`desktop_batch`**：单次调用顺序执行 1–16 步（`mouse` / `keyboard` / `window` / `inspect_action` / `annotate` / `wait`）：
  - 执行前全量静态校验（先验失败零副作用），支持 `dry_run: true` 预演（参考 `open-skydive` / `DeskDive`）；
  - 支持 `wait_after` + `observe_after: true`，一次工具往返走完连招并带回稳定后的新截图；
  - **物理输入抢占避让（Physical Takeover Yield）**：Helper 为自身注入事件打上 `"ORBS"`（`0x4F524253`）标记并对比系统物理 HID 空闲时长（`lastPhysicalInputAgeMs`）；多步执行中途一旦检测到本机用户在 `< 1.2s` 内动了物理键鼠，立即中止剩余步骤（`stopped_reason: "human_input_takeover"`）并自动释放挂起输入。
- **`desktop_stop` 与输入安全硬化**：
  - `DesktopPreemptiveStopController`（参考 `divemakeup` 与 `DeskDive`）支持 `< 15ms` 带外抢占取消正在等待的 `desktop_batch` / `desktop_wait`，立即调用 `input.release` 释放全部挂起鼠标键、键盘修饰键（含 `15s` 超时租约兜底）并清空桌面标注；
  - Windows `orbis_desktop_helper_win.cpp` 新增双路 `UipiTargetProbe`（`WindowFromPoint` + `GetForegroundWindow` 进程完整性级别与 `TokenUIAccess` 5 秒缓存探针，参考 `nndesk` `win_sendinput_uipi.rs`），遇到高权限窗口立即明确报错 `"uipi_permission_denied"`；双端默认拒绝向焦点密码框注入明文（`"secure_field_refused"`）；平滑拖拽支持 `duration_ms` / `steps` 多步插值。

### 5. 免域名本地 Agent 专用 `stdio` / Loopback HTTP MCP 服务（`orbis-desktop-mcp`）

为让本机运行的编码与桌面 Agent（`Codex`、`Claude Code`、`Cursor`、`OpenCode`、`AGY`、`Pi`、`Kimi Code`、`Hermes`、`DeepSeek`、`OpenClaw`）无需配置域名、TLS 证书或 OAuth 即可开箱即用：

- **纯桌面 11 工具独立暴露（`packages/host/src/desktop-mcp-stdio.ts` + `desktop-mcp-bin.ts`）**：默认仅暴露 11 个 `desktop_*` 工具，避免与本地 Agent 自带的 Shell / 文件编辑工具发生重名冲突（可通过 `--include-workspace-tools` 按需全开）。
- **双帧格式自适应 `stdio` 与严格 `127.0.0.1` Loopback HTTP**：
  - `orbis desktop-mcp` / `orbis-desktop-mcp` 默认启动 `stdio` JSON-RPC 2.0 服务，自动识别标准换行帧（Newline-Delimited）与 LSP `Content-Length:` 头帧，支持 `notifications/cancelled` 按请求取消以及磁盘 `remote-desktop-policy.json` 权限热重载，并在 `stdin` EOF / `SIGINT` / `SIGTERM` 时自动调用 `desktop_stop` 释放全部挂起按键与屏幕标注；
  - 可选 `--http [127.0.0.1:]<port> [--token <secret>]` 提供本机回环 Streamable HTTP `/mcp` 端点。
- **自包含启动器与 `ExtensionManager` 一键分发**：
  - `DesktopRuntime` 启动（或运行 `orbis desktop-mcp install`）时自动生成绑定内置 Node 与原生 Helper 路径的 `~/.orbis/bin/orbis-desktop-mcp`（Windows 为 `%USERPROFILE%\.orbis\bin\orbis-desktop-mcp.cmd`），并以 `orbis-desktop` ID 注册进 `ExtensionManager`，支持在 Orbis 扩展面板或通过 `orbis desktop-mcp install --targets codex,claude,...` / `--all-installed` 一键注入各本地 Agent 配置文件。

## 代码指针

- Skydive 观测存储、无障碍快照存储、区域坐标投射与抢占急停控制器：`packages/host/src/desktop-mcp-runtime.ts`
- 免域名本地 Agent `stdio` / Loopback HTTP MCP 服务与启动器生成：`packages/host/src/desktop-mcp-stdio.ts`、`packages/host/src/desktop-mcp-bin.ts`
- Host 桌面控制编排：`packages/host/src/remote-desktop-manager.ts`、`packages/host/src/remote-desktop-helper-client.ts`
- Gemini MCP 与 Orbis Bot Foreman 双端工具暴露：`packages/host/src/gemini-mcp/mcp-tools.ts`、`packages/host/src/bot-tools.ts`、`packages/host/src/bot-engine.ts`、`packages/host/src/bot-manager.ts`
- 原生 Helper（OCR、窗口、AX/MSAA 无障碍树、穿透隐身标注层、UIPI 探针、密码框保护、挂起键租约）：
  - macOS：`packages/windows-host/macos/orbis-desktop-helper.swift`
  - Windows：`packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`
- 验证单测与实机集成测试：`packages/host/src/desktop-mcp-stdio.test.ts`、`packages/host/src/gemini-mcp/desktop-mcp.test.ts`、`packages/host/src/remote-desktop-helper.native.test.ts`

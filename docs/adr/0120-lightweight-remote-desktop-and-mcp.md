# ADR-0117：跨平台轻量远程桌面与桌面操控 MCP

日期：2026-12-18（America/Los_Angeles）

Status: accepted（实施中）

关联：[ADR-0005](0005-receiver-owned-range-downloads.md)、[ADR-0011](0011-outbound-channel-multiplexing.md)、[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0050](0050-authenticated-lan-transport.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)、[ADR-0107](0107-proactive-foreman-orbis-bot.md)。

## Context

Orbis 已提供对本机 Coding Agent 会话、工具审批、共享工作区与资源监控的端到端远程协同，但桌面 GUI 交互仍是闭环缺口：浏览器 OAuth 回调、IDE/系统授权弹窗、可视化实验窗口（如 Qt / PsychoPy / 图表预览）以及长任务桌面状态核验，既需要手机端随时接入查看与操作，也需要授权后的 MCP 客户端（Gemini MCP 与 Orbis Bot Foreman）按需截屏与模拟键鼠。

直接嵌入 Chromium Remoting / WebRTC 或重型跨平台远控框架会引入庞大的二进制体积、TURN 基础设施依赖或 AGPL 许可证冲突；纯逐帧 JPEG 轮询则在常规交互下占用过高带宽且文字边缘模糊。因此，Orbis 采用「系统原生零 B 帧 H.264 硬编硬解 + 按需拉起原生 Helper + 复用既有 E2EE（UDP P2P 直连可选加速、LAN/Relay 无缝承载）+ 共享 MCP 桌面原语」的轻量全功能架构。

## Decision

### 1. 能力协商与向后兼容（ADR-0064）

- 保持 `PROTOCOL_VERSION = 19` 及协议 18 永久最低互通基线不变，不改动外层 Envelope、握手或既有 `ArtifactChunkFrame` 结构。
- 新增可选能力标识 `HOST_FEATURE_REMOTE_DESKTOP = "host.desktop.v1"`：
  - Host 在 `device.ready.hostFeatures` 中宣告 `host.desktop.v1`；
  - 支持远程桌面的 Android / iOS 客户端在 `device.features` 中回传 `host.desktop.v1`，Host 在 `device.ready.deviceFeatures` 确认后才接受 `host.desktop.*` 请求与推送帧；
  - 未声明该能力的旧版客户端与旧版 Host 互不发送任何 `host.desktop.*` 消息，既有会话、下载与资源监控完全不受影响。

### 2. 按需拉起的独立原生子进程（`orbis-desktop-helper`）

所有屏幕采集、硬件编码、多屏枚举、键鼠/Unicode 注入与剪贴板读写统一由独立原生可执行文件 `orbis-desktop-helper` 承担，平时不常驻（0 内存开销），仅在活跃远控会话或 MCP 桌面工具调用时按需拉起，空闲超时后自动退出：

- **进程间通信**：Host Node 运行时通过标准输入/输出长度前缀二进制帧（控制 JSON + 裸编码帧载荷）或本机管道与 Helper 通信；Helper 崩溃或权限受阻时独立报错退出，绝不影响 Host 主进程。
- **macOS 实现（Swift / Objective-C++ 原生，随 `OrbisHost.app/Contents/MacOS/orbis-desktop-helper` 打包签名）**：
  - 采集：`ScreenCaptureKit`（`SCShareableContent` / `SCStream`）事件驱动脏帧采集，兼顾 `CGDisplayCreateImage` 单张快照兜底；静止画面不产帧；
  - 编码：`VideoToolbox` `VTCompressionSession` H.264 硬件编码，强制 `kVTCompressionPropertyKey_RealTime = true`、`kVTCompressionPropertyKey_AllowFrameReordering = false`（0 B 帧）、关闭固定短周期关键帧，改为超长 GOP + 显式 `RequestIDR` 按需关键帧，输出 Annex-B（SPS/PPS + IDR/P NALU）或 JPEG 降级帧；
  - 输入与剪贴板：`CGEvent` 鼠标移动/按键/滚轮、物理虚拟键码、直接 `CGEventKeyboardSetUnicodeString` Unicode 文本注入（完整支持中文及多语言输入）以及 `NSPasteboard` 读写；
  - 权限探针：`CGPreflightScreenCaptureAccess` 与 `AXIsProcessTrusted` 实时回报屏幕录制与辅助功能权限状态。
- **Windows 实现（Win32 C++ 原生，随 `OrbisHost` 同目录编译打包 `orbis-desktop-helper.exe`）**：
  - 采集：`DXGI Desktop Duplication`（`IDXGIOutputDuplication`）脏帧驱动采集，GDI `BitBlt` 兼容兜底（RDP / 无 DXGI 环境）；
  - 编码：Windows `Media Foundation` H.264 MFT（`CODECAPI_AVLowLatencyMode = TRUE`、`CODECAPI_AVEncMPVDefaultBPictureCount = 0`、按需 IDR），无硬编环境自动回退低延迟 JPEG 增量帧；
  - 输入与剪贴板：`SendInput`（含 `MOUSEEVENTF_VIRTUALDESK` 多屏归一化坐标、`KEYEVENTF_UNICODE` 整句文本直通）与 Win32 Clipboard API；
  - Secure Desktop / UAC / 锁屏可选支持：支持在 `LocalSystem` 服务令牌下通过 `WTSGetActiveConsoleSessionId`、`OpenInputDesktop` 与 `SetThreadDesktop` 切入 `WinSta0\Winlogon` 桌面采集与注入，无需内核驱动签名。

### 3. 编码效率与传输层流控（UDP P2P 直连 + LAN/Relay E2EE 承载）

- **封帧与通道隔离**：
  - 控制消息（会话开关、显示器切换、键鼠输入、光标位置/形状同步、剪贴板、`RequestIDR`、RTT/解码反馈）走高优先级 `ctl` 通道 JSON 消息；
  - 媒体帧复用 `ArtifactChunkFrame` 二进制信封（`runtimeId = "host:desktop"`，`transferId = sessionId`，载荷带紧凑 16 字节 `ORBD` 媒体头：编码格式 `h264 | jpeg`、帧标志 `keyframe | delta`、帧序号、采集时间戳、宽高），在 E2EE `bulk` 通道传输，自动享受既有 `piece.ts` 8 KiB 写入层切片，绝不阻塞 `ctl` / `msg` 会话交互。
- **可选认证 UDP P2P 直连加速**：
  - 会话建立时 Host 与客户端可在加密 `ctl` 信令内交换本机/STUN 候选 UDP 端点与一次性派生会话密钥（ChaCha20-Poly1305 / AES-256-GCM，独立于 WebSocket nonce 空间）；
  - 直连探测成功时媒体帧优先经 UDP P2P 投递以消除 TCP 队头阻塞并节省 Relay 带宽；探测超时或网络切换时零中断回退至既有 LAN / Relay E2EE 通道。
- **封帧前丢帧与接收端信用/反馈自适应（Zero-Queue-Bloat）**：
  - 严格遵循 `outbound-mux.ts` 封帧前准入原则：Host 为每个远控会话只保留 **1 帧最新待编码/待发缓冲**；
  - 当客户端尚未确认上一窗口信用（最多 2 帧在途）或 `DeviceLink` `bulk` 水位满时，Host 在封帧前直接丢弃旧 P 帧，标记 `needsKeyframe = true`，待链路排空后直接编码最新画面 IDR 帧；
  - 自适应档位：`auto` 模式下 LAN / UDP P2P 默认 `1080p @ 24fps / 1.2 Mbps`，Relay 路径自动降为 `960p @ 12fps / 450 kbps`；同时提供 `sharp`（清晰优先）与 `fluency`（省流流畅）手动档位。

### 4. 移动端原生交互体验（Android & iOS）

- **入口与布局**：在已连接电脑的顶栏/状态页提供简洁「远程桌面」入口（遵循 ADR-0051 视觉冻结规范与零冗余解释文案原则）。
- **硬解与渲染**：
  - Android：`MediaCodec`（`video/avc` 低延迟模式）直出 `SurfaceView` / 位图双路径（兼容 JPEG 降级帧与单元测试）；
  - iOS：`VideoToolbox` `VTDecompressionSession` / `AVSampleBufferDisplayLayer` 硬解与 `CGImage` 双路径。
- **触控与键盘设计**：
  - 双指捏合无级缩放与平移；
  - **触控板模式（默认）**与**直点模式**一键切换：触控板模式下相对移动本地高精度光标，单指轻点左键、双指轻点/长按右键、双指滑动滚轮、双击拖拽；
  - 底部紧凑快捷栏：多显示器切换、只读/操控锁、系统输入法唤起（整句中文 Unicode 直发）、剪贴板同步，以及 `Esc`、`Tab`、`Enter`、`⌫`、`Ctrl`、`Alt/Opt`、`Cmd/Win`、方向键与常用组合键（复制/粘贴/撤销/切窗口）；
  - App 退后台、锁屏或退出页面时立即发送 `host.desktop.stop` 终止采集推流。

### 5. MCP 桌面操控工具集（Gemini MCP & Orbis Bot Foreman）

复用同一 `DesktopControlManager` 与 `orbis-desktop-helper`，同时在 `packages/host/src/gemini-mcp/mcp-tools.ts` 与 `packages/host/src/bot-tools.ts` 暴露 5 个标准化桌面工具（遵循 `MAX_IMAGE_OUTPUT_BYTES = 2.5 MiB` 与默认 `1568px` 长边限制）：

1. `desktop_list_displays`：返回各显示器 `id`、名称、物理像素宽高、逻辑点宽高、DPI `scaleFactor`、`originX/Y` 与 `isPrimary`。
2. `desktop_screenshot`：截取指定显示器或逻辑矩形区域，自动缩放编码为 JPEG/PNG MCP `image` 内容块，同时在元数据中返回精确逻辑坐标基准与 `0..1000` 归一化坐标映射说明。
3. `desktop_mouse`：支持 `move`、`click`、`double_click`、`down`、`up`、`drag`、`scroll`，同时支持逻辑像素坐标 `(x, y)` 与归一化坐标 `(normX, normY ∈ [0, 1000])`，由 Host 自动按目标显示器 `origin` 与 `scaleFactor` 精确换算，杜绝 Retina / Windows HiDPI 点击偏移。
4. `desktop_keyboard`：支持 `type`（任意 Unicode 中英文字符串直输）、`press`（单键/功能键）与 `hotkey`（修饰键组合如 `["cmd", "c"]`、`["ctrl", "shift", "p"]`）。
5. `desktop_clipboard`：支持 `read` 与 `write` 本机系统剪贴板文本。

### 6. 安全与隐私边界

- **独立授权开关**：Host 设置持久区分 `remoteDesktopEnabled`（手机远控开关）与 `remoteDesktopAllowInput`（允许键鼠与剪贴板写入），以及 `mcpDesktopControlEnabled`（允许 MCP 截图/操控，分 `off | view_only | full_control`）。
- **默认最小权限与即时可见性**：手机端首次打开默认处于「仅查看」态，需用户显式点按解锁操控；任一远控会话或 MCP 活跃期间，Host 桌面概览、设置页与系统托盘菜单实时显示活跃状态与「立即断开全部远控」操作。

## 代码指针

- 协议契约与二进制媒体帧编解码：`packages/protocol/src/remote-desktop.ts`、`packages/protocol/src/index.ts`
- Host 桌面会话、流控、UDP P2P 直连与 Helper 调度：`packages/host/src/remote-desktop-manager.ts`、`packages/host/src/remote-desktop-helper-client.ts`、`packages/host/src/remote-desktop-udp.ts`、`packages/host/src/host-service.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`
- 原生采集与注入 Helper：
  - macOS：`packages/windows-host/macos/orbis-desktop-helper.swift`
  - Windows：`packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`
  - Host Qt 桌面控制与托盘状态：`packages/windows-host/CMakeLists.txt`、`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/TrayResourceMenu.cpp`、`packages/windows-host/src/qml/Main.qml`
- MCP 桌面工具接入：`packages/host/src/gemini-mcp/mcp-tools.ts`、`packages/host/src/bot-tools.ts`、`packages/host/src/bot-manager.ts`
- Android 客户端：`android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteDesktopScreen.kt`、`android/app/src/main/java/com/orbising/orbis/AgentFeatureNegotiation.kt`、`android/app/src/main/java/com/orbising/orbis/HostConnection.kt`、`android/app/src/main/java/com/orbising/orbis/MainActivity.kt`
- iOS 客户端：`ios/Orbis/Orbis/RemoteDesktop.swift`、`ios/Orbis/Orbis/RemoteDesktopView.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/ContentView.swift`、`ios/Orbis/Orbis/StatusViews.swift`
- 多语言资源：`localization/mobile.json`

## Verification

- 协议 schema、媒体帧编解码、18/19 向后兼容：`packages/protocol/src/remote-desktop.test.ts`、`packages/host/src/host-protocol-compatibility.test.ts`
- Host 会话流控、封帧前丢帧、按需 IDR、UDP P2P 直连与 E2EE 回退、权限门禁：`packages/host/src/remote-desktop-manager.test.ts`
- MCP 桌面工具（Gemini MCP & Orbis Bot）：`packages/host/src/gemini-mcp/desktop-mcp.test.ts`
- macOS 原生 Helper 真实编译与多屏/编码/权限集成测试：`packages/host/src/remote-desktop-helper.native.test.ts`
- Android 单元测试与构建校验：`android/app/src/test/java/com/orbising/orbis/RemoteDesktopTest.kt`
- iOS Swift 单元测试与构建校验：`ios/Orbis/Tests/RemoteDesktopTests.swift`

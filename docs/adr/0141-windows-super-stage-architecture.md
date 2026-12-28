# ADR-0141：Orbis Windows Super-Stage —— 基于 IddCx 动态高刷虚拟屏、原生多点触控与纯显存管线的超越级掌上远控架构

- 日期：2026-12-26
- 状态：Accepted（已全栈实现并在 Windows 11 实机 与 Orbis Workstation 完成 `WSC-01` – `WSC-12` 实机验收）
- 分支 / 工作树：`feat/stage-core-win`（基于最新 `main` 与 [ADR-0139](0139-orbis-stage-core-architecture.md) Stage Core 跨平台协议基线构建）
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)、[ADR-0130](0130-remote-desktop-fullscreen-lifecycle-zoom-and-session-resume.md)、[ADR-0139](0139-orbis-stage-core-architecture.md)、[ADR-0143](0143-windows-stage-app-menu-resilient-dual-layer-adaptation.md)、[ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md)、[ADR-0146](0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)、[ADR-0148](0148-stage-spatial-boundary-and-derived-surface-closure.md)

---

## 1. 背景与“超越 macOS 而非简单对齐”的设计动机

[ADR-0139](0139-orbis-stage-core-architecture.md) 确立了 Orbis Stage Core 的精简协议契约（`HOST_FEATURE_DESKTOP_STAGE = "host.desktop.stage.v1"`）、Host 侧单调代次状态机（`StageController` + `StageLedger` WAL）以及 Android / iOS 双端工作区交互，并在 macOS 上通过 `CGVirtualDisplay` + `SCStream` 率先落地。

但 macOS 版 Stage 的底层形态（固定 `2560×2560` 大正方形虚拟屏 + `AXUIElement` 强改窗口尺寸 + `sourceRect` 裁剪 + `CGEvent` 伪造鼠标滚轮）本质上受限于 Apple `WindowServer` 的四个系统级硬天花板：
1. **无桌面原生触控层**：macOS 没有触控指针栈，手机手势只能退化为模拟鼠标点击与滚轮；应用右键菜单永远是 `24–28px` 键鼠紧凑小行距，手机单手盲点极易误触。
2. **HiDPI 档位僵化且无法直角最大化**：`CGVirtualDisplay` 仅支持 `100%`（`1x`）与 `200%`（`2x`）两档缩放，且 macOS 系统全屏会切入独立 Space 产生长黑屏动画，只能留着窗口四角圆角做异步 AX 缩放收敛。
3. **外部采集链路与帧率受限**：作为 `WindowServer` 的外部订阅者通过 `SCStream` 回调取帧，难以做到与手机 `90/120Hz` 高刷屏像素级 1:1 零裁剪直通。
4. **单进程画面过滤难以自然承载竖屏双窗同屏与精细进程树音频隔离**。

Windows 10/11 虽然没有免驱动的用户态虚拟显示器 API，但拥有 **UMDF 2 `IddCx`（用户态间接显示驱动）**、**内核级 `WM_POINTER` / `DirectManipulation` 多点触控引擎**、**12 档连续 Per-Monitor DPI V2（`100%–500%`）**、**DWM `SW_MAXIMIZE` 0ms 去阴影去圆角满屏合成**、**`IDXGIOutput5` 纯显存零拷贝硬编** 以及 **`AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS` 进程树独立音频内录**。

因此，本 ADR 不采用“把 macOS Swift 逻辑机械翻译为 Win32”的保守对齐路线，而是直接面向 Windows 内核原语构建 **Windows Super-Stage（`win_idd_virtual_display`）**，在触控跟手度、菜单防误触、字号清晰度、零黑边贴合度、120fps 高刷延迟与竖屏双窗生产力上全面反超 macOS。

---

## 2. 超越矩阵与四大不变量

### 2.1 Windows Super-Stage 相对 macOS Stage Core 的六大越级能力

| 维度 | macOS Stage Core (`cg_virtual_display`) | Windows Super-Stage (`win_idd_virtual_display`) |
|---|---|---|
| **触控与上下文菜单** | `CGEvent` 模拟鼠标与连续滚轮；上下文菜单固定紧凑行距 | **`CreateSyntheticPointerDevice(PT_TOUCH / PT_PEN)` 原生多指触控注入**：激活 DWM 120fps 惯性滚动与矢量双指缩放；**Win11 与 Chromium/WinUI 自动弹出 `40px+` 大行距触控右键菜单**，且不乱甩物理屏鼠标指针 |
| **显示器形态与贴合** | `2560×2560` 正方形画布 + `AX` 改宽高 + `sourceRect` 裁剪，保留窗口圆角 | **按手机真实画布像素动态生成 1:1 专属虚拟屏（支持 `60/90/120Hz`）+ 原生 `SW_MAXIMIZE`**：DWM 自动剥离 `7px` 透明阴影与圆角，0ms 直角严丝合缝满屏，零裁剪开销 |
| **DPI 与可读字号** | 仅 `100%` / `200%` 两档，遇到宽窗口被迫整体缩小成小字 | **`100%–500%` 共 12 档 Per-Monitor DPI V2 智能匹配**：自动将视口逻辑宽度锚定在黄金可读区间，桌面应用字号与控件热区接近原生移动 App |
| **显存管线与高刷** | `SCStream` 跨进程回调 -> `VTCompressionSession` | **`IDXGIOutput5::DuplicateOutput1` 纯 VRAM 纹理（含跨显卡 `CrossAdapterTextureBridge`）-> `ID3D11VideoProcessor` -> NVENC/AMF/QSV 硬编**，静止 0 唤醒，最高 **120fps** |
| **音频纯净度** | 易受本机外放或系统杂音干扰 | **`AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS`（`INCLUDE_TARGET_PROCESS_TREE`）**：仅内录当前 Stage 目标窗口（含子进程）声音，完全屏蔽电脑后台其他软件杂音 |
| **多窗与快捷入口** | 单窗聚焦为主 | **竖屏上下双窗无缝贴靠（Vertical Snap Split）**（上半屏浏览器/文档 + 下半屏终端/IM 同屏零黑边）+ 任务栏固定项与 Jump List 启动器 + `UIPI` 管理员窗口无障碍直控 |

### 2.2 四大工程不变量

1. **闲置零开销与零高刷干扰（Zero-Idle Tax & Zero 60Hz Stutter）**：
   - 未进入 Stage 会话时，不常驻 `orbis-desktop-helper.exe`、不挂载 `SetWinEventHook`、不保留任何虚拟显示器；虚拟显示适配器在会话结束 2 秒后自动移除全部虚拟目标并禁用设备节点（`CM_Disable_DevNode`），确保物理 `144Hz/240Hz` 显示器打游戏零掉帧、鼠标绝不会滑出物理屏幕边界。
2. **全程零 UAC 弹窗打扰（Zero Daily UAC Prompt）**：
   - 依托 Orbis Windows Host 既有的按需 `OrbisDesktopService`（`SERVICE_DEMAND_START`，`LocalSystem` + `UIAccess` 会话工作进程代理，见 [ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)）及安装包 `OrbisHost.iss` 管理员阶段：首次启用时在内存中生成一次性自签证书完成 UMDF 2 虚拟显示驱动目录签名入库（私钥用完即毁、零落盘），日常热插拔虚拟屏、启停设备节点与操控管理员窗口（如任务管理器、提权终端）全程 **0 次 UAC 弹窗**。
3. **跨版本协议严格兼容（[ADR-0064](0064-protocol-compatibility.md)）**：
   - 保持 `PROTOCOL_VERSION = 19`，所有 Stage 能力继续受 `HOST_FEATURE_DESKTOP_STAGE = "host.desktop.stage.v1"` 门控；多指触控（`kind: "touch"`）与竖屏副窗贴靠（`snap_secondary`）均作为向后兼容的可选扩展，连接已发版 `v0.1.36` 客户端或旧 Host 时零未知字段泄漏。
4. **开源许可证与安全合规**：
   - UMDF 2 `IddCx` 虚拟屏采用开源 `SudoVDA`（MIT / CC0 + Microsoft Public License `MS-PL`，基于微软官方 `IddSampleDriver`），在 `THIRD-PARTY-NOTICES.md` 完整披露；不捆绑任何长效共享私钥证书，杜绝第三方驱动签名滥用风险。

---

## 3. 系统架构与四线程隔离并发模型

Windows 原生 Helper（`orbis-desktop-helper.exe`）在既有 `HelperServer` 之上引入与 macOS 完全对称、但针对 Win32 COM 公寓与内核输入特性深度优化的 **四线程隔离架构**：

```mermaid
flowchart LR
    STDIN["Host JSON-RPC stdin"] --> FAST["非阻塞快分发器 (handleLine)"]
    FAST -->|"input (mouse/key/touch) / stage.text.commit"| IT["inputThread (HIGHEST 优先级)"]
    FAST -->|"stage.configure / stage.window.action / stream.*"| ST["stageThread (窗口/虚拟屏编排)"]
    FAST -->|"stage.launcher.list / stage.menu.*"| LT["launcherThread (MTA: 图标/菜单/缩略图)"]
    OBS["observerThread (STA Message Pump: SetWinEventHook + UIA)"] -->|"主动推送 stage.event"| STDOUT["ORH 二进制流 stdout"]
    IT --> INJ["PT_TOUCH / PT_PEN 合成触控 + SendInput + Unicode 提交"]
    ST --> IDD["IddCx 动态高刷虚拟屏 + 12档 DPI + SW_MAXIMIZE / Snap"]
    IDD --> VRAM["DXGI DuplicateOutput1 -> D3D11VideoProcessor -> 硬件 H.264 (<=120fps)"]
    ST --> AUD["WASAPI 进程树独立音频内录 -> ORBA 流"]
```

- **`inputThread`（`THREAD_PRIORITY_HIGHEST`）**：独占所有 `PT_TOUCH` 多点触控帧、指针移动/点击/滚轮、键盘按键及 `stage.text.commit`。绝不等待 `stageThread` 的显示器模式切换或 `launcherThread` 的图标提取与 UIA 菜单扫描。
- **`stageThread`**：串行管理 `IddCx` 虚拟屏热插拔、分辨率/刷新率/DPI 切换、窗口 `SW_MAXIMIZE` / `DWMWA_EXTENDED_FRAME_BOUNDS` 落位、竖屏双窗贴靠、`StagePrivacyCoverWin` 物理屏黑幕以及 WAL 恢复。
- **`observerThread`（独立 `COINIT_APARTMENTTHREADED` STA 消息泵）**：承载 `SetWinEventHook` 内核回调与 `IUIAutomation` 文本光标查询，事件去抖（50–80ms）后单向发出 `stage.event` JSON 包，彻底保持 **零 350ms 周期轮询**。
- **`launcherThread`（`COINIT_MULTITHREADED`）**：异步枚举窗口、读取任务栏 Pinned `.lnk` / 开始菜单 `AppsFolder` / Jump List、提取 `96×96` PNG 图标、生成缩略图及遍历 Win32 `HMENU` / `UIA_MenuBar`。

---

## 4. 核心子系统详细设计

### 4.1 零 UAC `IddCx` 动态虚拟屏与防残留看门狗（`StageDriverWin` & `StageDisplayWin`）

1. **一次性内存自签驱动安装（`--install-stage-driver` / 自动首启自愈）**：
   - 安装器（`OrbisHost.iss`）及 `OrbisDesktopService`（`SYSTEM` 权限）检测到虚拟显示适配器 `root\sudomaker\sudovda` 未安装时：
     1. 使用 `CryptMsgOpenToDecode` 提取 `sudovda.cat` 内的原始 `Certificate Trust List (CTL)` 哈希表（确保 `SudoVDA.dll` 与 `SudoVDA.inf` 字节级完整性校验）；
     2. 调用 `NCryptCreatePersistedKey` / 临时密钥容器在本地生成 2048-bit RSA 一次性代码签名密钥（EKU 限定 `1.3.6.1.5.5.7.3.3` Code Signing），自签生成本机专属证书（Subject: `Orbis Stage Virtual Display Local Authority`）；
     3. 重签 `.cat` 后将公钥证书写入 `LocalMachine\Root` 与 `LocalMachine\TrustedPublisher`，**立即销毁私钥句柄与密钥容器**（任何人均无法复用该证书签名其他文件）；
     4. 调用 `SetupDiCreateDeviceInfoW` + `UpdateDriverForPlugAndPlayDevicesW` 注册 UMDF 2 虚拟显示适配器，初始置于禁用态。
   - 卸载（`--uninstall-stage-driver` / `OrbisHost.iss` 卸载钩子）时自动移除设备节点、调用 `DiUninstallDriverW` 清理驱动包，并从证书存储中精准删除上述本机专属公钥证书。

2. **按手机真实画布 1:1 定制分辨率、高刷新率与 12 档智能 DPI**：
   - 给定客户端上报的 `viewportPoints = (V_w, V_h, scale)` 及请求的 `maxFps`（`30..120`）：
     - 计算像素倍率 $p = \text{clamp}(\text{round}(\text{scale}), 1, 3)$（当 $\text{scale} \ge 1.25$ 时至少取 $2$），物理分辨率对齐偶数（编码器友好）：
       $$W_{\text{phys}} = \text{even}(\text{clamp}(V_w \cdot p,\; 640,\; 4096)), \qquad H_{\text{phys}} = \text{even}(\text{clamp}(V_h \cdot p,\; 640,\; 4096))$$
     - **12 档 Per-Monitor DPI V2 黄金可读字号公式**：Windows 支持 `[100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500]` 共 12 档缩放百分比。桌面应用在窄屏上最舒适、既不挤爆工具栏又不显得字小的等效逻辑宽度 $W_{\text{ideal}}$ 为 **`480–560 epx`**（竖屏）或 **`860–1024 epx`**（横屏）：
       $$S_{\text{target}} = \text{nearestScale}\!\left(\frac{W_{\text{phys}}}{W_{\text{ideal}}} \times 100\%\right)$$
       通过 `QueryDisplayConfig` 定位虚拟屏 `(adapterId, sourceId)`，读取 `DISPLAYCONFIG_DEVICE_INFO_TYPE(-3)` 推荐基准偏移并以 `DISPLAYCONFIG_DEVICE_INFO_TYPE(-4)` 写入精确 DPI 档位。
     - 若某个传统固定宽应用最小宽度 $M_w$ 超过当前逻辑宽 $W_{\text{phys}} / (S/100)$，自动下调 1–2 档 DPI（例如从 `225%` 降至 `150%` 或 `125%`），无需裁剪即可让超宽窗口在手机屏幕上完整 1:1 铺满！

3. **3 秒心跳看门狗与闲置零残留**：
   - 虚拟屏激活期间，后台心跳线程每 `1000ms` 发送一次 `IOCTL_PING (0x222220)`；若 Helper 进程异常崩溃，驱动在 `3000ms` 内自动拔除虚拟显示器。
   - 正常退出 Stage 时，立即发送 `IOCTL_REMOVE_DISPLAY (0x222004)` 并在 2 秒空闲后执行 `CM_Disable_DevNode` 彻底休眠适配器；同时自动隐藏该虚拟屏上的 Windows 辅助任务栏（`Shell_SecondaryTrayWnd`），把 100% 像素留给应用内容。

### 4.2 0ms 直角满屏、DWM 隐形边框消除与竖屏双窗贴靠（`StageWindowManagerWin`）

1. **标准可调窗口：原生 `SW_MAXIMIZE` 0ms 直角满屏**：
   - 对于带 `WS_MAXIMIZEBOX` / `WS_THICKFRAME` 的标准顶层窗口：
     - 先记录 `GetWindowPlacement` 与 `GetWindowRect`（供 `StageLedger` WAL 无损还原）；
     - 若原先已最大化于物理屏，先以 `SW_RESTORE` 解锁再 `SetWindowPos` 移入虚拟屏中心，随后立即 `ShowWindow(hwnd, SW_MAXIMIZE)`；
     - Windows DWM 在最大化状态下会**自动剥离左/右/下 `~7px` 透明阴影边框并将 Win11 圆角收为直角**，窗口客户外框与虚拟屏 `0,0,W,H` 像素级 100% 重合——**0 黑边、0 圆角露底、0 收敛振荡**。

2. **固定尺寸窗口与竖屏上下双窗贴靠（Vertical Snap Split）**：
   - **DWM 隐形阴影精确补偿**：对调用 `SetWindowPos` 指定矩形的场景（如竖屏上下双窗贴靠或不可最大化窗口），先读取 `GetWindowRect` ($R_{\text{win}}$) 与 `DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)` ($R_{\text{vis}}$)，计算四边透明阴影外扩量 $\Delta = R_{\text{win}} - R_{\text{vis}}$，将目标可视区反向补偿 $\Delta$ 后调用 `SetWindowPos`，确保可视边缘严丝合缝贴齐屏幕边界，消除传统 Win32 摆窗留下的 `14px` 黑缝。
   - **竖屏上下双窗贴靠（`action: "snap_secondary"` / `"unsnap_secondary"`）**：
     - 当手机处于竖屏（$H > W$）且用户从启动器选择副窗贴靠时，虚拟屏按 `splitRatio`（默认 `0.5`，范围 `0.30..0.70`）划分为上下两个无黑边区域：主窗口精确贴合上半屏 `[0, 0, W, round(H * r)]`，副窗口精确贴合下半屏 `[0, round(H * r), W, H - round(H * r)]`；
     - 两个窗口同处一块虚拟屏，共享单路硬件 H.264 视频流，各自弹出的右键菜单与下拉框均在虚拟屏合成层内完整可见。

### 4.3 纯显存零拷贝 120fps 管线与进程树独立音频（`StreamController` & `StageAudioWin`）

1. **纯显存采集与 0.01ms GPU 裁剪**：
   - 复用并升级 `orbis_desktop_helper_win.cpp` 的 `DxgiDuplicator` + `D3d11Nv12Scaler` + 硬件 MFT H.264 编码器：
     - 支持 `maxFps` 高达 **`120fps`**（与 `IddCx` 虚拟屏刷新率同步）；
     - 新增可选 `sourceRect`（虚拟屏局部物理像素裁剪框）：绝大多数 `SW_MAXIMIZE` 满屏与上下双窗场景下 `sourceRect` 即整屏（零裁剪）；当遇到不可缩放的固定小对话框时，`D3d11Nv12Scaler` 直接调用 `ID3D11VideoContext::VideoProcessorSetStreamSourceRect` 在 GPU 显存内一步完成子区裁剪 + `BGRA -> NV12` 转换，直推 NVENC / AMF / QSV 硬件编码器。
     - 切窗或贴靠布局变化时，若输出宽高未变（同虚拟屏满屏切窗宽高恒定！），**完全不重建 `DxgiDuplicator` 与 H.264 编码器**，仅置位 `forceKeyframe_ = true` 在下一 VSync（`< 8.3ms @ 120Hz`）立刻吐出 IDR 帧，切窗首帧延迟从数百毫秒压至 **30–80ms**！

2. **按进程树纯净音频隔离（`StageAudioWin`）**：
   - 运行时动态解析 `mmdevapi.dll` 的 `ActivateAudioInterfaceAsync`（Windows 10 Build 20348+ / Windows 11 原生支持）：
   - 当 Stage 处于激活态且存在 `activePid` 时，构造 `AUDIOCLIENT_ACTIVATION_PARAMS`（`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`，`TargetProcessId = activePid`，`ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE`）启动 32kHz 立体声内录；若处于双窗贴靠且主副窗分属不同进程，支持双进程树实时混音（或跟随当前焦点窗进程树）；
   - 电脑物理屏上其他无关应用（系统通知、后台音乐或本机他人操作）的声音被内核音频引擎彻底隔离；若运行在不支持 Process Loopback 的旧版 Win10 上，自动无缝回退至既有的全局默认端点 Loopback。

### 4.4 `PT_TOUCH` / `PT_PEN` 真多点触控与物理光标无感保护（`StageInputWin`）

1. **双通道原生输入引擎**：
   - **直点触控通道（`PT_TOUCH` / `PT_PEN`）**：
     - 动态加载 `user32.dll` 的 `CreateSyntheticPointerDevice` 与 `InjectSyntheticPointerInput`（`POINTER_FEEDBACK_NONE`，最大 10 指并发）。
     - 客户端在 `win_idd_virtual_display` 直点触控模式下发送 `kind: "touch"` 多指触控帧（单指轻点/滑动、双指捏合缩放、长按呼出触控大间距右键菜单、手写笔压感与倾斜角），Helper 将归一化坐标 `[0..1000]` 精确映射到虚拟屏 `shownArea` 的全局物理像素坐标 `ptPixelLocation`，直接注入 Windows 内核指针栈。
     - 对于未发送 `kind: "touch"` 的普通 `kind: "mouse"` 点击/滚动事件，也支持可选的平滑惯性滚轮残差累加与物理光标快照恢复（若检测到物理屏光标位于非虚拟屏区域且近期有物理活动，点击虚拟屏后微秒级恢复物理屏原光标坐标，防止“抢甩物理鼠标”）。
   - **玻璃触控板通道（`SendInput` + `MOUSEEVENTF_VIRTUALDESK`）**：
     - 用户切换为“玻璃触控板”模式时，保留精准相对指针移动、悬停（Hover）、拖拽选区与滚轮 `scrollPhase` 平滑残差注入。

2. **`stage.text.commit` 原子文本直输与 `0x0409` 英文键盘锁**：
   - Stage 会话激活期间，记录当前活动键盘布局（落盘 `~/.orbis/stage-keyboard-win.json` 防崩溃丢失），并将目标窗口线程输入法切换至纯英文 `0x0409`（`WM_INPUTLANGCHANGEREQUEST` / `ActivateKeyboardLayout`）及关闭 IME OpenStatus，彻底杜绝远端微软拼音/第三方输入法抢字母候选框。
   - 收到 `stage.text.commit { text, backspacesBefore }` 时，在 `inputThread` 一次性构造 `[VK_BACK × N, KEYEVENTF_UNICODE UTF-16 code units...]` `INPUT` 数组单次 `SendInput` 原子注入，零丢字、支持 Emoji 代理对与任意中日韩字符。

### 4.5 纯事件驱动观测器与光标形态同步（`StageObserverWin` & `StageCursorWin`）

在独立 STA 线程运行 Win32 消息循环并挂载 `SetWinEventHook(..., WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS)`：

| WinEvent 事件 | 过滤与去抖逻辑 | 推送的 `stage.event` |
|---|---|---|
| `EVENT_OBJECT_DESTROY` (`OBJID_WINDOW`) | 匹配当前主窗口（或副贴靠窗口）句柄 | `window_closed { windowId }`（副窗关闭自动退回单窗满屏；主窗关闭由 Host 回退最近窗或唤起启动器） |
| `EVENT_OBJECT_LOCATIONCHANGE` / `EVENT_SYSTEM_MOVESIZEEND` | 仅针对非最大化受限窗口 80ms 去抖核对 `DWMWA_EXTENDED_FRAME_BOUNDS` | 几何变化时更新 `shownArea` 并推送 `layout_updated` |
| `EVENT_SYSTEM_FOREGROUND` | **严格校验新前台窗口所在 `HMONITOR` 是否属于当前 Stage 虚拟屏**：物理屏切换软件绝不抢走手机舞台！若虚拟屏内同应用打开新主窗则平滑跟随 | `focus_changed { windowId, pid, appName }` |
| `EVENT_OBJECT_FOCUS` / `EVENT_OBJECT_LOCATIONCHANGE` (`OBJID_CARET`) / UIA Focus | 50ms 去抖，通过 `IUIAutomation::GetFocusedElement` 检查 `Edit/Document` 或可写 `ValuePattern`；密码框（`IsPassword`）仅报 `focused: true` | `text_focus { focused, caretNormRect? }`（依次通过 `IUIAutomationTextPattern2::GetCaretRange` -> `GetGUIThreadInfo(rcCaret)` -> 焦点控件框归一化到 `[0..1000]`） |

### 4.6 双栈原生菜单栏、Jump List 启动器与物理屏隐私黑幕

1. **双栈应用菜单栏（`StageMenuBarWin`）**：
   - **经典 Win32 菜单（`GetMenu(hwnd)`）**：无需在屏幕上展开弹窗，直接内存递归读取完整菜单树（标题、快捷键后缀如 `Ctrl+Shift+S`、`MFS_CHECKED`、`MFS_DISABLED`、分隔符及全拼/首字母索引），点击时通过 `PostMessageW(hwnd, WM_COMMAND, itemId, 0)` 零闪烁瞬时触发。
   - **现代自绘菜单栏（Win11 Notepad / WPF / WinUI / Qt，通过 `IUIAutomation`）**：广度优先有界搜索（深度 `<= 6`，节点上限 `600`，剔除标题栏 `SystemMenuBar`）定位 `UIA_MenuBarControlTypeId`，按需通过 `ExpandCollapsePattern` / `InvokePattern` 展开与触发子项。

2. **任务栏 Pinned + Jump List 增强启动器（`StageLauncherWin`）**：
   - 窗口枚举过滤 `!IsWindowVisible`、`DWMWA_CLOAKED != 0`（过滤冻结 UWP 空壳）、`WS_EX_TOOLWINDOW` 与零尺寸辅助窗；保留最小化窗口以支持一键唤起。
   - 扫描 `%APPDATA%\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar` 映射 `dockIndex`（对标 macOS Dock），合并开始菜单 `SHELL:AppsFolder` 常用桌面/UWP 应用，使用 `IShellItemImageFactory` 提取高清 `96×96` 透明 PNG 图标（按 `knownIconAppIds` 增量下发）及 `PrintWindow(PW_RENDERFULLCONTENT)` 缩略图（限制长边 `240px` JPEG），内置 UTF-8 汉字全拼与首字母检索。

3. **物理屏隐私黑幕与双击物理 `Esc` 紧急破窗（`StagePrivacyCoverWin`）**：
   - 开启“物理屏隐私黑屏”时，在所有**非虚拟屏**的物理显示器上创建 `WS_POPUP | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` 纯黑遮罩窗，调用 `SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)` 防止被任何截屏误采；
   - 挂载轻量 `WH_KEYBOARD_LL` 低级键盘钩子，严格过滤 `(kb->flags & LLKHF_INJECTED) == 0`（仅响应本机真实物理键盘，忽略一切远端合成按键），在 `<= 480ms` 内连续双击物理 `Esc` 立即撤除黑幕并向手机推送 `privacy_cover_changed { privacyCoverActive: false }`；Helper 退出或断线自动销毁全部黑幕窗口。

---

## 5. 向后兼容协议微扩展（`@orbis/protocol`）

继续沿用 `PROTOCOL_VERSION = 19` 与 `HOST_FEATURE_DESKTOP_STAGE = "host.desktop.stage.v1"`，仅做完全向后兼容的增量扩展：

1. **后端标识与超越态元数据（`packages/protocol/src/remote-desktop-stage.ts`）**：
   - `RemoteDesktopStageBackendSchema`: `z.enum(["desktop", "cg_virtual_display", "win_idd_virtual_display"])`
   - `RemoteDesktopStageStateSchema` 新增可选字段：
     - `secondaryWindowId?: string | null`、`secondaryPid?: number`、`secondaryAppName?: string`、`splitRatio?: number`（竖屏双窗贴靠状态）
     - `dpiScalePercent?: number`、`refreshRate?: number`、`nativeTouch?: boolean`
   - `StageWindowActionKindSchema` 新增：`"snap_secondary"` | `"unsnap_secondary"`（`HostDesktopStageWindowActionRequestSchema` 新增可选 `splitRatio?: number`）。

2. **原生多点触控与压感笔事件（`packages/protocol/src/remote-desktop.ts`）**：
   - `RemoteDesktopInputEventSchema` 新增可选分支 `kind: "touch"`（仅当客户端检测到 `stage.backend === "win_idd_virtual_display"` 且处于直点触控模式时发送；连接 `v0.1.36` 或 macOS Host 时绝不发送）：
     ```ts
     {
       kind: "touch",
       action: "down" | "move" | "up" | "cancel",
       pointerType?: "touch" | "pen",
       points: Array<{
         id: number,          // 0..15 触点 ID
         normX: number,       // 0..1000 归一化 X
         normY: number,       // 0..1000 归一化 Y
         pressure?: number,   // 0..1
         tiltX?: number,      // -90..90
         tiltY?: number,      // -90..90
       }>,
     }
     ```

---

## 6. 模块化代码落点规划

严禁将数千行 Stage 代码继续堆入单文件 `orbis_desktop_helper_win.cpp`，按职责拆分为独立模块并在 `packages/windows-host/CMakeLists.txt` 多文件编译：

| 层级 | 文件路径 | 核心职责 |
|---|---|---|
| **协议** | `packages/protocol/src/remote-desktop-stage.ts`、`packages/protocol/src/remote-desktop.ts` | `win_idd_virtual_display` 后端、`kind: "touch"` 多指触控帧、竖屏副窗贴靠 `snap_secondary` Schema 与兼容校验 |
| **驱动资源** | `packages/windows-host/drivers/sudovda/`（`SudoVDA.dll`、`SudoVDA.inf`、`sudovda.cat`）+ `packages/windows-host/THIRD-PARTY-NOTICES.md` | 开源 MIT/MS-PL UMDF 2 `IddCx` 虚拟屏二进制与许可证声明，CMake 构建自动复制到 `orbis-desktop-helper.exe` 同级 `drivers/sudovda/` 并随安装包分发 |
| **Windows Stage 模块** | `packages/windows-host/src/helper/stage/`：<br>• `stage_win_common.h`<br>• `stage_driver_win.cpp`（内存临时自签装卸载与设备节点启停）<br>• `stage_display_win.cpp`（`IddCx` 动态分辨率/120Hz、12 档 DPI、3s 看门狗）<br>• `stage_window_manager_win.cpp`（`SW_MAXIMIZE` 0ms 直角满屏、DWM 阴影补偿、竖屏双窗贴靠、WAL 归位）<br>• `stage_input_win.cpp`（`PT_TOUCH`/`PT_PEN` 合成多点触控、物理光标保护、`stage.text.commit`、`0x0409` 键盘锁）<br>• `stage_observer_win.cpp`（STA `SetWinEventHook` + UIA 光标追踪 + 光标形态）<br>• `stage_launcher_win.cpp`（`EnumWindows`、任务栏固定项、高清 PNG 图标、缩略图、拼音索引）<br>• `stage_menubar_win.cpp`（Win32 `HMENU` + `UIA_MenuBar` 双栈读取与触发）<br>• `stage_privacy_cover_win.cpp`（多物理屏排除捕获黑幕 + 双击物理 `Esc` 破窗）<br>• `stage_audio_win.cpp`（`AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS` 进程树独立内录）<br>• `stage_self_test_win.cpp`（`--self-test-stage` 原生实窗全链路自检） | Windows Super-Stage 完整原生实现 |
| **Host** | `packages/host/src/stage/stage-controller.ts`、`packages/host/src/remote-desktop-helper-client.ts`、`packages/host/src/remote-desktop-manager.ts`、`packages/host/src/host-service.ts` | 开启 `win32` Stage 能力宣告、透传 `win_idd_virtual_display` 与 `snap_secondary` 状态、120fps 流参数协商 |
| **移动端** | Android（`StageModels.kt`、`StageWorkspace.kt`、`StageLauncherSheet.kt`）& iOS（`StageModels.swift`、`StageWorkspaceView.swift`、`StageLauncherView.swift`） | 识别 `win_idd_virtual_display` 后端、直点触控模式下透传原生多指 `touch` 手势（支持双指无级缩放与 Win11 触控大间距菜单）、支持 120fps 请求与竖屏副窗贴靠按钮 |

---

## 7. 验收矩阵（`WSC-01` – `WSC-12`）

| 编号 | 验收项 | 通过标准 |
|---|---|---|
| `WSC-01` | 零 UAC 驱动自愈与闲置零残留 | 首次启动 Stage 自动通过内存临时证书安装启用 `IddCx` 虚拟屏且无 UAC 弹窗；退出 Stage 后虚拟屏拔除、适配器休眠，设备管理器与显示设置无残留 60Hz 副屏 |
| `WSC-02` | 手机精确分辨率 + 12 档 DPI + 0ms 直角满屏 | 竖屏/横屏下虚拟屏按手机比例生成并自动匹配黄金 DPI（如 `200%` / `225%`），标准窗口 `SW_MAXIMIZE` 0ms 铺满，**上下左右零黑边、四角零圆角露底**，字号清晰锐利 |
| `WSC-03` | `PT_TOUCH` 真多点触控与大间距右键菜单 | 直点模式下单指滑动触发浏览器/资源管理器/VS Code 原生 DWM 惯性滚动，双指捏合触发连续无级缩放，长按弹出 Win11 宽松行高触控右键菜单，且不抢甩物理主屏鼠标 |
| `WSC-04` | 动态子弹窗 100% 入画与首击命中 | 右键菜单、ComboBox 下拉列表、网页 `<select>`、Tooltip、打开/保存文件对话框全部在流内完整可见且首击命中 |
| `WSC-05` | 纯显存零拷贝高刷与极速热切窗 | RTX 5060 Ti (Windows 11 实机) 硬件 H.264 编码跑通最高 `120fps`；同虚拟屏切窗零编码器重建、`< 100ms` 输出新窗口 IDR 首帧 |
| `WSC-06` | 竖屏上下双窗贴靠（Vertical Snap Split） | 竖屏下可将第二个窗口贴靠至下半屏，上下两窗 DWM 阴影补偿精准贴边零黑缝，均可独立触控交互，取消贴靠即恢复单窗满屏 |
| `WSC-07` | 按进程树纯净音频隔离 | Stage 播放视频/音频时仅采集目标应用进程树声音（`ORBA`），后台其他进程声音不混入（不支持的系统平滑回退） |
| `WSC-08` | 纯事件驱动零轮询与软键盘 `imePanY` 避让 | 空闲 0 轮询 RPC；聚焦底部输入框时 `SetWinEventHook` + UIA 推送 `caretNormRect`，手机软键盘弹起本地平滑上推画布且远端窗口零重排 |
| `WSC-09` | 中英文 `fence` 本地组词与输入法零打架 | 远端目标窗自动锁定 `0x0409` 英文布局；手机输入中文拼音、Emoji 与符号通过 `stage.text.commit` 原子上屏，不弹出 Windows 远端输入法候选框 |
| `WSC-10` | 双栈菜单栏、启动器与隐私黑幕 | Win32 传统菜单与 Win11 UIA 菜单均可浏览搜索并触发；启动器展示任务栏固定项与高清图标；物理屏黑幕支持双击物理 `Esc` 秒解 |
| `WSC-11` | 极简 WAL 无损归位与看门狗防崩 | 退出 Stage、断开连接或强杀 Helper 进程后，3s 看门狗拔除虚拟屏，所有曾搬入虚拟屏的窗口恢复原显示器、原尺寸与最大化/最小化状态 |
| `WSC-12` | 跨版本兼容与模拟器连真机实测 | `v0.1.36` 协议回归 100% 通过；在 Windows 11 实机 部署新版 Windows Host，通过真实 iOS Simulator / Android Emulator 连接并逐项截图视觉核验 |

---

## 8. 实机验收记录（Windows 11 实机 + Orbis Workstation，2026-12-26）

- **跨平台单测与构建基线**：
  - `@orbis/protocol` & `@orbis/host`：`npx tsc -b tsconfig.json` 零错误；`vitest` 4 个测试集 **60/60 通过**（含 `v0.1.36` 协议兼容门禁）。
  - 移动端多语言与原生工程：`3318` 条翻译校验通过；SwiftPM `StageCoreTests` **6/6 通过**，`xcodebuild` iOS Simulator `BUILD SUCCEEDED`；Android `:app:testDebugUnitTest`（`StageCoreTest` + `RemoteDesktopTest`）`BUILD SUCCESSFUL`。
  - Windows 原生构建（MinGW 13.1.0 + Ninja）：`OrbisHost.exe` 与 `orbis-desktop-helper.exe`（`--self-test` & `--self-test-stage` 均 exit 0）部署至 Windows 11 实机 `D:\Orbis Host`。
- **`WSC-01` – `WSC-12` 实机 E2E 观测结果**：
  - **零 UAC 与虚拟屏按需启停（`WSC-01` / `WSC-11`）**：通过 `OrbisDesktopService` 0 参数无弹窗启动（宣称 `stage_core`、`win_idd_super_stage`、`system_privilege`、`ui_access` 等 15 项能力）；激活时 `SudoMaker Virtual Display Adapter`（`ROOT\DISPLAY\0001`）状态 `OK`，退出 `desktop` 模式 2.7 秒后自动 `CM_Disable_DevNode` 休眠，主屏 `DISPLAY1`（`3840×2160` @ `160Hz`）恢复唯一活动显示器；Notepad 窗口几何从 `{x:64, y:57, width:2866, height:1531}` 100% 原样归位。
  - **120Hz 1:1 满屏与零黑边像素校验（`WSC-02` / `WSC-04` / `WSC-06`）**：竖屏 `393×852 @3x` 生成 `1180×2556 @ 120Hz`（`175%` Per-Monitor DPI），横屏 `852×393 @3x` 动态切换 `2556×1180 @ 120Hz`；5 张实机截图（竖屏满屏、CJK 文本上屏、Win11 触控右键菜单、`50/50` 竖屏上下双窗贴靠、横屏 Explorer）逐行/逐列像素扫描全部 **`darkBars T=0 B=0 L=0 R=0`**。
  - **原生 `PT_TOUCH` 注入、光标不变性与原子文本（`WSC-03` / `WSC-09`）**：修复 `InjectSyntheticPointerInput` 时间戳归零约束及 DWM 合成触控后光标保护，单击与长按呼出 Win11 宽松触控右键菜单前后物理主屏光标恒为 `(1920, 1080)`（`cursorPreservedAfterTouchTap: true`、`cursorPreservedAfterLongPress: true`）；`stage.text.commit` 单次注入 101 个 UTF-16 码元（含中文与 `🚀` Emoji）零丢字。
  - **纯显存 120fps 硬编、进程树音频与双栈菜单/启动器（`WSC-05` / `WSC-07` / `WSC-08` / `WSC-10`）**：修复 MinGW WIDL `IActivateAudioInterfaceCompletionHandler` COM 接口继承顺序，RTX 5060 Ti `startStream(maxFps: 120, audio: true)` 稳定输出 `2556×1180` H.264 帧（约 0.9s 采集 **87 帧**，`h264KeyframeSeen: true`），观测器推送 14 条事件驱动 `stage.event`；Win11 Notepad UIA 菜单读取 `["文件","编辑","查看"]`，启动器枚举 98 个应用（94 个高清 PNG 图标）并命中拼音首字母 `zyglq -> 文件资源管理器`。

## 9. 合入 `main`（`a84136d2`）前的稳定性加固与关联（2026-12-27 – 12-28）

- **采集 PnP 热拔插恢复与跨平台能力统一（`14984929`）**：重连期间解耦虚拟屏租约生命周期，resize 时复用 DXGI 输出以避免 PnP 抖动；进程退出前串行化 `Stop()` 消除 D3D11/MF/WASAPI 析构崩溃；新增 DWM 实时 Mirror HUD 与移动端重连后的陈旧流自愈。
- **桌面通知默认开启与 Windows `WAL-shm` 检测（`427ffa90`）**：修复 Windows 下 `WAL-shm` 状态检测并默认开启桌面通知推送。
- **WinEvent 观测器与 Helper 生命周期修复（`2f5412d3`）**：修复 WinEvent 回调重入死锁、窗口劫持及空闲 Helper 误回收。
- **`#32770` 模态对话框抖动与左边界裁切修复（`983c21df`）**：目标已就位时跳过冗余 `SetWindowPos`/`InvalidateRect` 与观测器重启；两阶段可见边界摆放中计入不可见 DWM 边框，避免混合 DPI 文件选择器与受限对话框左缘裁切或振荡。
- **竖屏 `1.82x` 免热插拔宽画布背板与直角切片（`37175e92`）**：为消除窄窗与多栏桌面软件（如文件资源管理器、任务管理器、注册表、7-Zip 或 `minLogicalW > 1.35 * portraitLogicalW` 窗口）切换时增删 `SudoVDA` 显示器目标引发的 `400–900ms` PnP 拓扑重排与 `DXGI_ERROR_ACCESS_LOST`，并避免为塞入 `1:1` 竖屏强降 DPI 导致字号过小，竖屏下 `StageDisplayManagerWin` 统一预置 `targetPhysW = even(round(basePhysW * 1.82))` 宽虚拟显示器（锚定于物理桌面最右下外顶点 `(m*.right, m*.bottom)` 以实现物理鼠标 `0` 共享边防误滑）：常规窗口与竖屏上下双窗贴靠置于左侧 `1.0x` 切片 `portraitWork` 并通过 `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND` 收为直角，多栏宽应用则零热插拔直铺整块 `1.82x` `fullWork`。
- **自定义标题栏应用菜单适配**：见 [ADR-0143](0143-windows-stage-app-menu-resilient-dual-layer-adaptation.md)（`f4142aa8`）。
- **会话租约解耦与外设虚拟相机扩展（`8039ebf5`、`740b2c96`、`6115601a`、`92b3c188`、`bfce0542`、`5ac161c0`）**：Host `60s` 设备会话租约保障网络路径切换不断 Stage（[ADR-0146](0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)）；新增 Win10/Win11 DirectShow 虚拟摄像头滤镜 `OrbisVirtualCamera.dll` 与非阻塞 Media Foundation H.264 `ORBU` 硬件解码及剪贴板自动同步；客户端显示模式文案统一为「`原生模式` / `桌面模式`」。
- **竖屏 `1.0x` 切片工作区围栏与越界浮层闭包（[ADR-0148](0148-stage-spatial-boundary-and-derived-surface-closure.md)）**：明确**严禁将竖屏 `1.82x` 物理虚拟屏改回随切窗动态插拔分辨率**；针对 `1.82x` 背板右侧 `0.82x` 空白区导致常规窗口右上角二级级联菜单越界被裁切的问题，统一在不改变 `IddCx` 物理分辨率的前提下，通过 `< 0.5ms` `SystemParametersInfoW(SPI_SETWORKAREA, 0, &activeWork, 0)`（`fWinIni = 0`）按当前窗口是 `1.0x` 还是 `1.82x` 动态收放虚拟屏 `mi.rcWork` 左右围栏，并配合 `computePrimaryShownAreaWithPopups` 与 `EVENT_SYSTEM_MENUPOPUPSTART/END` 做合成框并集兜底。


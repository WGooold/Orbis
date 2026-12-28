# ADR-0139：Orbis Stage Core —— 轻量、事件驱动的掌上单窗远控重构架构

- 日期：2026-12-26
- 状态：Accepted（已合入本地 `main` @ `a84136d2`；部署、自动验证与用户验收分别记录）
- 分支 / 工作树：`feat/stage-core`（基于 `main` 全新重构；旧原型 `feat/orbis-stage` 仅作只读参考）
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)、[ADR-0130](0130-remote-desktop-fullscreen-lifecycle-zoom-and-session-resume.md)、[ADR-0141](0141-windows-super-stage-architecture.md)、[ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md)、[ADR-0146](0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)、[ADR-0148](0148-stage-spatial-boundary-and-derived-surface-closure.md)

---

## 1. 背景与重构动机

Orbis 已有跨平台低延迟远程桌面传输（UDP P2P / E2EE、硬件 H.264 编码、系统音频、全屏手势与断线恢复）。但在手机上操作 16:9 / 4K 桌面时，直接缩放整屏会导致字号与热区过小、反复双指缩放。

Orbis Stage 的目标是对标 Pinnace 的单窗体验：**手机仅展示当前正在使用的一个应用，远端窗口按手机画布比例重排并 1:1 等比完整呈现；切换应用时再唤起原生启动器与 Dock**。

第一代原型（`feat/orbis-stage`）暴露了五个结构性根因，无法靠局部补丁修复，因此决定基于最新 `main` 从零重构：

1. **单队列串行阻塞 + 高频轮询风暴**：离散鼠标点击、按键与窗口编排、350ms 周期的 `text.poll` / `auth.inspect` / `window.observe` 全部挤在单条 `commandQueue` 上串行执行，导致点击粘滞、丢手势。
2. **同步死等与重建流**：切窗过程包含多轮 `Thread.sleep` 同步等待布局收敛，并在每次换窗时销毁重建 `SCStream` 与 H.264 编码器，耗时 1–3 秒且遇 AX 抖动即整路失败。
3. **过严的静态白名单误杀动态弹窗**：因兼顾后台平行屏防串窗，前台点击也按静态 `panelIDs` 拦截并逐次扫全局窗口栈，导致应用弹出的下拉菜单、右键菜单、Popover 与 `<select>` 浮层被当作 `off_target_window` 拒收。
4. **键盘避让与重排矛盾**：软键盘弹起时若缩小远端窗口会触发频繁重排与黑屏；若直接悬浮覆盖又会遮挡下半屏输入框。
5. **范围失控与巨型单文件**：原型一次性引入 16 个子系统，单个 Helper / Manager 文件膨胀至 6,600–11,000 行，耦合极高。

---

## 2. 产品边界与范围矩阵

### 2.1 v1 黄金内核（本次重构范围）

覆盖端：**macOS Host + Android + iOS**（Windows / Linux 保持既有全屏远控，不引入未验证的虚拟屏回退分支）。

| 核心能力 | 设计目标 |
|---|---|
| **macOS 常驻虚拟屏 + 乐观落位** | `CGVirtualDisplay` 正方形 HiDPI 虚拟屏承载目标窗口；按画布比例等比计算尺寸，先落位出画面再由事件微调。 |
| **`SCStream` 热切换与按应用捕获** | 切窗复用活跃 `SCStream`，按目标应用（`SCRunningApplication`）过滤虚拟屏，天然捕获该应用的弹出菜单、Popover 与 Sheet。 |
| **零阻塞独立输入通道** | 所有指针、滚动、拖动与按键走独立高优输入队列，不与窗口管理或 AX 查询排队；取消静态 `panelIDs` 误杀。 |
| **OS 事件驱动观测** | 使用 `NSWorkspace` 通知与 `AXObserver` 推送窗口关闭、焦点与尺寸变化，取消 350ms 周期轮询。 |
| **精简原生启动器与 Dock** | 底栏轻拉露最近窗口与 Dock，拉满进按应用分组的完整启动器与拼音搜索；图标强缓存，切窗大图标平滑过渡。 |
| **本地画布避让软键盘 + `fence` 组词** | 键盘弹起不改远端窗口尺寸，由客户端本地平滑平移画布避让输入框，配单行修饰键条与本地 `fence` 防越界组词直输。 |
| **极简 WAL 无损归位** | 仅持久化 `originalFrame` / `wasMinimized` / `wasFullScreen`，退出或崩溃重启静默恢复原状。 |

### 2.2 明确剔除与延后项

- **永久剔除 / 不进入 Stage Core**：Shadow Agent 平行虚拟屏（`shadow_agent`）、画面圈选委托（`spatialDelegate`）、活墨引导覆盖层（`guideOverlay`）、聊天流预览瞬移卡（`teleport`）、移动端四态分屏连续体、无线相机/麦克风外设（`captureWanted`）、公网无线调试桥（`devBridge`）、远程生物识别鉴权轮询（`authPrompt`/`unlock`）、伪 Touch Bar、模拟快捷键字号缩放回滚（`zoom_in/out`）、数位笔压感（`pencil`）、折叠屏半折与平板双栏姿态状态机。
- **延后至 v2（待核心链路上线验收后再按需独立扩展）**：原生应用菜单栏树（`AXMenuBar`）、物理屏隐私黑屏遮罩与本机静音/自动锁屏、跨端文件直投流控、1fps 后台画中画、Windows IDD 虚拟屏后端。

### 2.3 四大不变量

1. **闲置零开销（Zero-Idle Tax）**：未启动 Stage 会话时，不常驻 Helper、不创建虚拟屏、不注册 `AXObserver`，资源占用为 0。
2. **与 Agent 对话零挤压**：Orbis 默认首页仍为 Agent 工作台；进入 Stage 后桌面占满工作区，与对话页之间为整页独立切换，互不挤压或抢占手势。
3. **协议与发布兼容（[ADR-0064](0064-protocol-compatibility.md)）**：保持 `PROTOCOL_VERSION = 19`（兼容 `18/19`）与已发版基线 `v0.1.36` 互通，Stage 能力严格受能力位 `HOST_FEATURE_DESKTOP_STAGE = "host.desktop.stage.v1"` 门控，不保留未发版过渡兼容层。
4. **开源与商店合规**：纯 MIT 自研实现；macOS 私有符号（`CGVirtualDisplay`）仅封装在签名 Helper 内运行时动态解析，缺失时平滑降级为完整桌面模式；移动端仅使用公开系统框架。

---

## 3. 系统架构与并发模型

### 3.1 macOS Helper 四线隔离并发模型

彻底拆解旧版单 `commandQueue` 串行瓶颈，Helper 内部严格划分为四条隔离执行线：

```mermaid
flowchart LR
    STDIN["Host JSON-RPC stdin"] --> DISPATCH["轻量行分发器 (非阻塞)"]
    DISPATCH -->|"input / stage.text.commit"| IQ["inputQueue (userInteractive)"]
    DISPATCH -->|"stage.configure / window.action / stream.*"| SQ["stageQueue (userInitiated)"]
    DISPATCH -->|"stage.launcher.list"| LQ["launcherQueue (utility)"]
    OBS["NSWorkspace + AXObserver (Main RunLoop / observerQueue)"] -->|"主动推送 stage.event"| STDOUT["Host JSON-RPC stdout"]
    IQ --> CG["CGEvent 注入 / Unicode 提交"]
    SQ --> VD["CGVirtualDisplay + AX 搬窗 + SCStream 热切换"]
    LQ --> CAT["窗口/Dock/图标缓存快照"]
    VD --> MEDIA["VideoToolbox H.264 -> ORBD/ORBA 二进制流"]
```

- **`inputQueue`（`userInteractive`）**：独占所有鼠标移动、点击、拖动、滚轮、键盘与 `stage.text.commit`。高优先级直通，永不等待 `stageQueue` 的窗口摆位或 `launcherQueue` 的截图编码。移动事件合并最新帧；点击/拖动/滚轮/按键严格保序。
- **`stageQueue`（`userInitiated`）**：串行处理虚拟屏创建、窗口落位、恢复与 `SCStream` 热切换；与旧版不同，禁止在 `stageQueue` 内执行多轮长 `Thread.sleep`。
- **`observerQueue` + 主 RunLoop**：监听 `NSWorkspace` 通知与目标进程 `AXObserver`，事件去抖（~50ms）后单向推送 `stage.event` 给 Host，零周期轮询。
- **`launcherQueue`（`utility`）**：异步扫描窗口列表、Dock 固定项、应用目录与缩略图编码，对实时交互零干扰。

### 3.2 Host 编排模型

Host 侧新增独立的 `StageController`（位于 `packages/host/src/stage/`），职责单一：
- 维护会话级 `stageGeneration`（单调递增代次），新切窗请求立即作废未完成的旧切窗流程，防止迟到结果覆盖当前窗口。
- 维护轻量 WAL 账本（`StageLedger`），确保窗口首次进入虚拟屏前原位已落盘，正常退出或 Helper 异常退出后自动还原。
- 收到 Helper 推送的 `stage.event` 后直接转发或触发单次有界更新，不启动任何定时轮询。
- `remote-desktop-manager.ts` 仅做能力协商、消息路由与媒体流参数桥接，不再内联数千行 Stage 状态机。

---

## 4. 核心子系统设计

### 4.1 虚拟屏与乐观窗口落位

1. **虚拟屏规格（`StageDisplay`）**：
   - 运行时通过 `NSClassFromString` / `objc_msgSend` 动态创建 `CGVirtualDisplay`，使用 `1...4` 固定序列号循环复用以避免 ColorSync 配置膨胀。
   - 逻辑尺寸选用 **`2560×2560`（`@2x` HiDPI 时物理 `5120×5120`，客户端缩放比 `< 1.25` 时降为 `1x`）**；若硬件上限仅支持 `4096×4096` 物理像素，则自动回落至 `2048×2048 @2x`。增大逻辑边长后，20:9 全面屏遇到 `1000pt` 最小宽度窗口（需 `1000×2160`）也能完整等比铺满而不触发高度封顶。
   - 会话期间虚拟屏常驻复用，切窗或横竖屏切换仅更新窗口尺寸与裁剪区 `shownArea`，不重建显示器。

2. **等比适配公式**：
   - 给定客户端可用画布逻辑尺寸 $V = (V_w, V_h)$、虚拟屏可用工作区 $D = (D_w, D_h)$（扣除系统菜单栏与底部 32pt Dock 防误触隔离带），以及窗口实际最小包围尺寸 $M = (M_w, M_h)$：
     $$k_{\text{need}} = \max\!\left(1,\; \frac{M_w}{V_w},\; \frac{M_h}{V_h}\right), \qquad k_{\text{cap}} = \min\!\left(\frac{D_w}{V_w},\; \frac{D_h}{V_h}\right), \qquad k = \min(k_{\text{need}}, k_{\text{cap}})$$
     目标窗口尺寸为 $\text{round}(V_w \cdot k) \times \text{round}(V_h \cdot k)$。
   - 若应用拒绝缩放或被 $k_{\text{cap}}$ 封顶，以实际回读边界提交 `shownArea`，手机端完整等比展示全部四边，不裁切隐藏边缘控件。

3. **乐观落位（告别多轮死等）**：
   - **进入/切换**：若目标窗口隐藏、最小化或处于系统全屏，执行一次恢复；写入目标位置与尺寸，单次短等待（上限 120ms，窗口坐标进入虚拟屏且可读即放行）→ 立即激活目标窗并提交 `shownArea` 推流，同时立即返回响应让手机切入画面。
   - **异步收敛**：落位后若应用因为最小尺寸限制或打开子面板（如保存对话框）实际边界与目标不符，`AXObserver` 的 `kAXResizedNotification` / `kAXMovedNotification` 会在 80ms 去抖后触发一次二次重算（单次目标最多修正 2 次，相同受限尺寸即收敛停止，杜绝振荡）。

### 4.2 `SCStream` 热切换与虚拟屏采集过滤

1. **虚拟屏采集过滤演进（从单 PID 过滤演进为整块虚拟屏表面采集 + `sourceRect` 裁剪）**：
   - 初版设计采用按目标应用过滤 `SCContentFilter(display: virtualScreen, including: [targetApp], exceptingWindows: [])`；在合入 `main` 的最终实现（`orbis-desktop-helper.swift` `buildSCFilterAndConfigLocked`）中，演进为**整块专属虚拟屏采集 `SCContentFilter(display: scDisplay, excludingWindows: [])` 配合 `config.sourceRect = localShownArea`**：
     - 跨进程系统配套面板（如 `openAndSavePanelService` 打开/保存面板、`SafariPlatformSupport.Helper` 自动填充、系统分享面板、QuickLook 与输入法候选框）**100% 天然入画**，不再被单进程 PID 过滤剔除；
     - 同虚拟屏切窗完全省去 `~200ms` 的 `SCShareableContent` 枚举与 `updateContentFilter` IPC 开销，仅需原地 `stream.updateConfiguration(config)`（旧窗口在切窗期先停靠至 `(2512, 2512)` 视野外隔离区随后立即归位回物理屏，防止毛玻璃侧边栏透底）。
   - `config.sourceRect` 对齐当前可见区 `shownArea`（当 `AXSheet` 或同进程独立 `CGWindow` 级联子菜单/Popover 超出主窗口矩形时，按 [ADR-0148](0148-stage-spatial-boundary-and-derived-surface-closure.md) 合并可见浮层包围盒并仅扩 `shownArea` 而不强拉主窗口 `AXSize`）；开启 `showsCursor = false`（客户端本地合成低延迟光标）。

2. **热切换不销毁流与编码器**：
   - 同一虚拟屏内切换窗口或更新 `shownArea` 时：
     - 调用 `stream.updateContentFilter(nextFilter)` 与 `stream.updateConfiguration(nextConfig)` 原地切换，**不调用 `stopCapture` / `startCapture`，不中断系统音频**。
     - 仅当输出编码宽高（偶数对齐后的像素尺寸）变化时重建 `VTCompressionSession`，否则直接沿用现有编码器并置位 `forceKeyframePending = true` 立刻输出 IDR 帧。
   - 仅在 `desktop ↔ stage` 模式切换或底层流发生异常错误时才重建 `SCStream`。

### 4.3 零阻塞输入与虚拟屏信任边界

1. **路径隔离**：
   - Host 收到 `host.desktop.input` 后直接转发给 Helper，Helper 分发器识别到 `input` 直接派发至 `inputQueue`，**完全绕过 `stageQueue` 与任何 AX 慢查询**。
   - 指针移动（`move`）与持续滚动（`scroll`）继续走无 ACK 快路径；点击、按下、抬起、按键在 `inputQueue` 上顺序执行，不因等待回执阻塞后续事件。

2. **虚拟屏前台信任边界（根治点击误杀）**：
   - 废除旧版每次点击前的全局 `CGWindowListCopyWindowInfo` 遮挡扫描和静态 `panelIDs` 匹配检查。
   - 在 `stage` 模式下，点击/滚轮坐标统一由客户端归一化坐标 `[0..1000]` 映射到当前 `shownArea` 对应的虚拟屏全局坐标：
     - 若目标应用已非前台，仅在离散手势起点（`down`/`click`/`double_click`/`scroll began`）发起一次轻量置前（`AXRaise` + `activate`），不阻塞死等 450ms；
     - 允许指针直接命中虚拟屏上当前应用的主窗及其所有动态弹出菜单、下拉框、系统 `<select>` 与子弹窗，不再因为窗口 ID 不在白名单中返回 `off_target_window`。
   - 保留 `kOrbisEventUserData` 标记与松键保护（断线/切窗时自动释放按住的鼠标键与修饰键）。

### 4.4 OS 事件驱动观测器（`StageObserver`）

废除 Host 侧 350ms 周期轮询循环，全部由 macOS Helper 原生事件驱动并向 Host 推送单向 `stage.event` 通知：

| 观测来源 | 触发事件 | 上报的 `stage.event` |
|---|---|---|
| `AXObserver` (`kAXUIElementDestroyedNotification`) | 当前目标窗口关闭 | `window_closed { windowId }` → Host 回退到最近可用窗口或通知客户端打开启动器 |
| `AXObserver` (`kAXMovedNotification` / `kAXResizedNotification`) | 窗口自行改尺寸或附属面板展开/收起 | 80ms 去抖后比对几何，变化时内部重算并上报 `layout_updated { shownArea }` |
| `NSWorkspace` (`didActivateApplicationNotification`) + `AXObserver` (`kAXFocusedWindowChangedNotification`) | 虚拟屏内切换了前台窗口 | 仅当新前台窗口位于虚拟屏内且属于常规应用时上报 `focus_changed { windowId, pid, appName }`；实体屏操作绝不抢走手机舞台 |
| `AXObserver` (`kAXFocusedUIElementChangedNotification` / `kAXSelectedTextChangedNotification`) | 文本输入框获得/失去焦点或光标移动 | 50ms 去抖后上报 `text_focus { focused, caretNormRect? }`，供客户端软键盘画布自动避让（密码框仅上报 `focused: true` 且不读取文本内容） |

### 4.5 精简启动器、Dock 与图标缓存（`StageLauncher`）

- **两段式载荷**：
  - `stage.launcher.list` 请求携带 `knownIconAppIds` 与 `includeThumbnails`。
  - Helper 在独立 `launcherQueue` 上返回：打开的标准窗口（过滤隐藏幽灵窗、菜单栏小窗与空尺寸窗，保留最小化/隐藏窗口）、Dock 顺序索引、常规应用列表（含全拼/首字母索引）、以及仅针对客户端缺失图标的 `96×96` 透明 PNG（优先原生应用图标）。
  - 窗口缩略图限制长边 `240px` JPEG，最多单次 16 张，不阻塞视频与输入。
- **语义明确的启动动作**：
  - 点击应用/Dock 图标发 `open_app { bundleId, appName }`：Host 按应用身份查找已有标准窗口，有则直接落位聚焦；无则拉起应用并监听新标准窗口出现（利用 `AXObserver` + 有界超时 8s，可被下一次选择即时取消）。
  - 点击具体窗口卡片发 `focus { windowId, pid }`：严格按 `(windowId, pid)` 落位；若窗口已消失则刷新列表并给出轻提示。

### 4.6 软键盘本地画布避让与 `fence` 组词

1. **零重排键盘避让**：
   - 客户端在 `stage` 模式下，**上报给 Host 的 `viewportPoints` 始终为不含软键盘的完整画布尺寸**。键盘弹起与收起零 RPC、零远端窗口形变、零视频流重启。
   - 键盘弹起时，客户端在本地计算一个平滑的垂直平移偏移 `imePanY`：
     - 优先依据最近收到的 `text_focus.caretNormRect`（若无则回退至用户最后点击点 `lastTapNormY`），将光标/点击行平滑上推至键盘上方安全留白处（约留 48pt 呼吸区）。
     - 键盘开启期间，支持用户单指在非滚动区微调或双指拖动查看被遮挡区域；键盘收起时 `imePanY` 弹簧归零。
     - 视频渲染、触摸命中与本地光标共用同一套 `(scale, panX, panY + imePanY)` 变换矩阵，确保坐标 100% 精确对齐。

2. **输入法解耦与 `fence` 本地组词**：
   - Stage 激活期间，macOS Helper 自动将系统输入源切为纯英文 ASCII（并持久化原输入源 ID，退出或崩溃重启恢复），避免双候选框打架。
   - 移动端复用轻量化 `StageTextComposition`：未确认的拼音/注音/假名留在本地 `marked` 态；确认上屏或听写纠错通过 `stage.text.commit { text, backspacesBefore }` 走 `inputQueue` 原子提交；输入回车或 `Tab` 自动推进 `fence` 水位线，防止语音回改误删已发送内容。
   - 键盘上方常驻一行紧凑修饰键条：`Esc`、`Tab`、`Ctrl`、`Opt`、`Cmd`、`Shift`（轻点单次生效、长按锁定）与四方向键。

### 4.7 极简 WAL 无损归位（`StageLedger`）

- 账本文件 `~/.orbis/stage-ledger.json`，仅保存最小必要字段：
  `{ windowId, pid, bundleId, originalFrame, wasMinimized, wasFullScreen, stagedAt }`。
- 首次移动任意窗口进虚拟屏前原子落盘；同一窗口在会话内重复切换不覆盖原始记录。
- 用户退出 Stage、切回 `desktop` 模式、会话断开或 Host 下次冷启动发现遗留账本时，按 `(windowId, pid)` 核对后将窗口静默搬回原屏幕、原尺寸及原最小化状态，随后清理条目。

---

## 5. 精简协议契约（`@orbis/protocol`）

保持 `PROTOCOL_VERSION = 19`，通过现有 `device.features` 握手协商新增能力位：
- `HOST_FEATURE_DESKTOP_STAGE = "host.desktop.stage.v1"`

所有新增字段与消息均严格收口为以下 **6 组**：

| 方向 | 消息类型 | 精简字段说明 |
|---|---|---|
| Client → Host | `host.desktop.start` / `host.desktop.configure` | 新增可选：`stageMode?: "desktop" \| "stage"`、`viewportPoints?: { width, height, scale }`、`targetWindowId?: string \| null` |
| Host → Client | `host.desktop.state` | 新增可选：`stage?: { mode: "desktop" \| "stage", backend: "desktop" \| "cg_virtual_display", activeWindowId: string \| null, activePid?: number, activeAppName?: string, shownArea?: { x, y, width, height } }` |
| Client ↔ Host | `host.desktop.stage.launcher.list` / `host.desktop.stage.launcher.state` | 请求：`{ requestId, sessionId, query?, includeThumbnails?, knownIconAppIds? }`；响应：`{ requestId, sessionId, windows, apps }` |
| Client ↔ Host | `host.desktop.stage.window.action` / `...result` | `action: "focus" \| "open_app" \| "new_window" \| "close"`，携带目标 `windowId`/`pid`/`bundleId`/`appName` |
| Client ↔ Host | `host.desktop.stage.text.commit` / `...result` | `{ requestId, sessionId, text, backspacesBefore? }`，支持局部回删替换与纯文本直输 |
| Host → Client | `host.desktop.stage.event` | 事件推送：`{ sessionId, eventKind: "window_closed" \| "focus_changed" \| "layout_updated" \| "text_focus", ...payload }` |

**跨版本兼容边界（对照已发版 `v0.1.36`）**：
- 新客户端连接 `v0.1.36` 旧 Host：未协商 `host.desktop.stage.v1`，不发送任何 Stage 字段与消息，完全保留既有普通远控界面。
- `v0.1.36` 旧客户端连接新 Host：不传 `stageMode`，Host 走原整屏路径，且不向未协商能力位的设备推送 `stage` 字段与 `stage.event`。

---

## 6. 移动端工作区与交互规范（Android & iOS 统一）

采用与 Orbis 主工作台一致的 **活瓷与磨砂玉（Tactile Porcelain & Frosted Jade）** 空间语法（遵循 `docs/design/orbis-design-system.md` v1.5、`ADR-0125` `VITALITY-01`–`05`、`ADR-0109` 机械门栓开关与 `CAPSULE-OPTICAL-01` 同心胶囊几何），**统一使用单一瓷白雾蓝材质的浅色 / 深色双态（`light` / `dark`），跟随应用主题切换，取消独立深黑锁死皮肤与多材质四套色板约束**，仅聚焦直板手机竖屏与横屏，基准交互稿见 `docs/design/orbis-stage-core-prototype.html`：

```text
直板竖屏（瓷材画布床 + 磨砂玉底栏）          底栏轻拉（半开快切）                  完整启动器（实心瓷面板）
╭──────────────────────╮            ╭──────────────────────╮            窗口（当前窗凹陷 + 绿点）
│  ╭────────────────╮  │            │   上方保留当前画面    │            [图标] 应用名  2     [+]
│  │ 远端应用 1:1   │  │            ╰──────────────────────╯            [凹陷当前卡] [凸起卡]
│  │   无虚假窗框   │  │                       ━  (凹槽把手)            程序坞（凹陷瓷托盘）
│  ╰────────────────╯  │            最近窗口 [缩略] [缩略] →             [标][标][标][标] [+]
╰──────────────────────╯            程序坞托盘 [标][标][标][标] →        全部应用（4 列网格）
           ━                                                            [⌕ 凹陷搜索槽（拼音/首字母）]
[图标 应用名 ⌃] [≡] [⌨] [📎] [🎙] [•••]
```

- **直板竖屏**：
  - 根底板为 `surface-base`（叠加静态素瓷微噪点），远端 1:1 窗口嵌入 `inset-sm` 瓷材画布床（约 `18–20pt/dp` 同心圆角裁切，无虚假桌面标题栏），上下预留系统安全区与底栏高度；Windows Super-Stage 纵向双窗分屏时在底栏显式露出「退出分屏」圆钮。
  - 底部悬浮控制栏采用 `VITALITY-05` **磨砂玉材质**（`surface-top @ 0.78` / 深色 `0.82` + 背景模糊 + `1px` 顶边高光釉边 + 外轮廓挖空投影），上方居中放置 `inset-sm` 凹陷上拉把手；内部依次为瓷材应用身份胶囊（`[图标 应用名 ⌃]`，按 `CAPSULE-OPTICAL-01` 做图文边距补偿）、条件显示的「退出分屏」、原生「应用菜单」、软键盘、「图片/文件输入」、「按住说话语音输入」、条件显示的「虚拟麦克风激活关闭钮」及「更多」圆钮。
  - 语音实时听写草稿居中悬浮于画布上方，以轻磨砂玉胶囊承托（取消上滑态切换 `danger` 墨色），确保在亮色与暗色桌面窗口上均清晰可读。
- **直板横屏**：远端画布居中铺满并预留右侧悬浮磨砂玉单列控制轨空间（应用启动器、应用菜单、键盘、图片/文件输入、按住语音、条件虚拟麦克风、触控/触控板切换、收起控制轨、更多）；收起后画布释放右侧空间，边缘仅留磨砂玉窄拉耳。
- **三态上拉启动器（`Hidden ↔ QuickPeek ↔ Full`）**：实心 `surface-base` 底部面板（上方两角 `radius-xl: 32`，带色 `scrim` 遮罩）+ `inset-sm` 凹陷把手 + 磨砂玉档位提示胶囊。半开露出单行最近窗口卡与 `inset-sm` 凹陷程序坞托盘；全开按应用分组展示窗口缩略卡（当前活跃窗下沉 `inset-md` + `accent` 标题 + `success` 点，其余 `raised-md`，卡角分屏/关闭小钮为磨砂玉圆钮）、可编辑自定义程序坞（`+` 新增/移除/重置）、4 列全部应用网格与底部拇指区 `inset-md` 拼音搜索槽。半开与全开共享内存缓存与已解码图标，零重复拉取。
- **原生应用菜单浮层（`StageAppMenuSheet`）**：实心 `surface-base` 瓷材面板；顶栏由应用图标、应用名与 `surface-lift`「应用菜单」徽标构成（不使用 `·` 分隔符）；下方为 `inset-md` 拼音搜索槽、横向瓷材顶层菜单胶囊（选中下沉 `inset-sm` + `accent` 墨色）与面包屑返回胶囊；菜单行装入平置 `surface-lift` 分组卡，`hairline` 细分隔，勾选态 `accent`、禁用项 `ink-faint`、快捷键等宽 `ink-muted`。
- **切窗与连接过渡**：采用半透磨砂白瓷遮罩，居中展示凸起瓷座内的目标应用大图标、`StatusDot` 有机绕行弧与 `ink-muted` 短状态文案，底栏同步更新目标应用身份；收到新窗口首帧后直接切入画面，避免旧窗口残帧闪烁或黑屏跳变。
- **更多控制面板（`StageMoreSheet`）**：实心 `surface-base` 瓷材面板；「显示模式（`一窗一屏` / `完整桌面`）」「指针模式（`直点触控` / `玻璃触控板`）」「画面质量（`自动` / `清晰` / `流畅`）」采用 `VITALITY-02` 共享凹槽滑移分段控件；「电脑声音」「物理屏隐私黑屏」「虚拟麦克风」置于平置 `surface-lift` 分组卡并统一使用 **ADR-0109 机械门栓胶囊开关**（`NeumorphSwitch` / `NeuCompactToggleStyle`）；操作行包含「退出分屏（分屏态）」「剪贴板」「切到对话」；底部「关闭会话 / 断开」采用瓷材按钮 + `danger` 墨色文字图标，严禁红色背景填充块。
- **软键盘瓷键帽修饰键条与切回桌面胶囊**：系统软键盘上方常驻 `surface-base` 瓷键帽条（单次预备下沉 `inset-sm` + `accent`、长按锁定加深 `inset-md` + 底部 `accent` 锁定条、组词预览用磨砂玉胶囊）；切回对话页期间，主界面边缘悬浮磨砂玉「切回桌面」胶囊（`StatusDot` + 当前应用图标 + `ink` 短文案），一键返回而不中断视频流。
- **无额外解释性文案**：遵循仓库 UI 规范，界面不堆砌说明文字、不使用 `·` 分隔符；轻提示以磨砂玉胶囊悬浮在底栏上方 2 秒后自动退场。

---

## 7. 模块化代码落点规划

严格控制单文件体量，按职责拆分模块：

| 层级 | 模块落点 | 职责 |
|---|---|---|
| **协议** | `packages/protocol/src/remote-desktop.ts`（扩展）及 `packages/protocol/src/remote-desktop-stage.ts`（新建） | Stage 精简 Schema、能力位常量与编解码校验 |
| **macOS Helper** | `packages/windows-host/macos/stage/`：`StageDisplay.swift`、`StageWindowManager.swift`、`StageObserver.swift`、`StageLauncher.swift`、`StageInput.swift`；同步更新 `packages/windows-host/CMakeLists.txt` 多文件编译 | 虚拟屏、乐观落位与热切换、事件驱动观测、异步启动器、独立输入队列与 ASCII 键盘管理 |
| **Host** | `packages/host/src/stage/stage-controller.ts`、`packages/host/src/stage/stage-ledger.ts`；轻量接入 `remote-desktop-manager.ts` 与 `remote-desktop-helper-client.ts` | 代次编排、WAL 账本、事件转发、流参数桥接 |
| **Android** | `android/app/src/main/java/com/orbising/orbis/`：`StageModels.kt`、`StageTextComposition.kt`、`StageWorkspace.kt`、`StageLauncherSheet.kt`；接入 `RemoteDesktop.kt` / `RemoteDesktopScreen.kt` | 协议状态、本地组词、直板横竖屏工作区、两段上拉启动器、本地画布键盘避让 |
| **iOS** | `ios/Orbis/Orbis/`：`StageModels.swift`、`StageTextComposition.swift`、`StageWorkspaceView.swift`、`StageLauncherView.swift`；接入 `RemoteDesktop.swift` / `RemoteDesktopView.swift` | 与 Android 对齐的完整交互、手势、键盘避让与图标缓存 |

---

## 8. 验收场景与测试矩阵

| 场景 ID | 验收内容与通过标准 |
|---|---|
| `SC-01` 虚拟屏乐观落位 | 竖屏/横屏下标准可调窗口按比例无裁切完整铺满；最小宽大于手机宽（如 360×800 遇最小宽 720）时自动排为 720×1600 等比展示；固定尺寸窗四边完整可见、有限次收敛不振荡。 |
| `SC-02` 热切窗延迟与不中断 | 同虚拟屏切窗复用 `SCStream`，不触发流重启与音频断流；从发出切窗到输出新窗口首帧在局域网常规应用下收敛至 300ms 级别，连点切窗时旧请求被代次作废不回写。 |
| `SC-03` 独立输入与弹窗可点 | 离散点击/滚动/按键不与启动器或窗口状态变更排队阻塞；目标应用在虚拟屏内弹出的右键菜单、下拉列表、Popover、网页 `<select>` 与保存 Sheet 全部可见且首击命中，不报 `off_target_window`。 |
| `SC-04` 事件驱动与零轮询 | 会话空闲期间无 350ms 周期轮询 RPC；关窗自动回退最近窗口或打开启动器；实体屏上切换其他应用绝不抢走手机端 Stage 目标。 |
| `SC-05` 启动器与缓存 | 底栏轻拉半开与全拉完整启动器共享目录与解码图标，重复打开不重发已知图标；支持中文拼音全拼/首字母搜索；点击 Dock 图标打开或拉起对应应用，点击窗口卡片直达指定窗。 |
| `SC-06` 软键盘避让与输入法 | 键盘展开/收起不向 Host 发送新 `viewportPoints`、不触发重排；画布本地平滑平移使下半屏输入框与光标保持可见；中文拼音本地组词、`fence` 防越界听写纠错正常，不与 Mac 输入法冲突。 |
| `SC-07` 极简无损归位 | 退出 Stage、切回完整桌面或 Helper 异常崩溃重启后，所有曾搬入虚拟屏的窗口按 WAL 账本恢复原位置、原尺寸与原最小化状态，系统输入源恢复原键盘布局。 |
| `SC-08` 闲置零开销与整页切对话 | 未开 Stage 时无虚拟屏与后台常驻 Helper；在 Stage 与 Orbis 聊天页间往返切换保留桌面流与输入草稿，视频面不销毁重连。 |
| `SC-09` 兼容与降级 | 与已发版 `v0.1.36` 交叉连接无协议错误；Windows/Linux Host 及无虚拟屏环境平滑保持既有完整桌面模式。 |
| `SC-10` 端到端真机实测 | 使用本机 `macos-dev-sign.py` 单证书签名覆盖安装 `/Applications/OrbisHost.app`，在真实手机上对 Finder、Safari/Chrome、终端、VS Code/Electron 与备忘录完成切窗、滚动、点击下拉菜单、中英文打字与退出复原验收。 |

验证分层：
1. **自动化单元测试**：协议 Schema 与 `v0.1.36` 兼容回归（Vitest）、`StageController` + `StageLedger` 状态机测试（Vitest）、Android `StageTextComposition` / `StageModels` / 键盘避让单测（Gradle）、iOS `StageModels` / `StageTextComposition` 单测（SwiftPM）。
2. **macOS 原生实窗探针**：编译多文件 `orbis-desktop-helper`，使用隔离测试窗验证虚拟屏落位、热切换、动态弹窗命中与 WAL 归位。
3. **部署与真机验收**：覆盖安装本机 Host（遵循 `macos-dev-sign.py` 签名）、安装移动测试包并在真实桌面应用上完成用户验收。

---

## 9. 分阶段实施计划

1. **Phase 1 — 协议与多文件构建骨架**：新增 `@orbis/protocol` Stage Core Schema 与能力位，更新 `CMakeLists.txt` 支持 `macos/stage/*.swift` 多文件编译并跑通编译与协议兼容单测。
2. **Phase 2 — macOS Helper + Host 核心引擎**：落地 5 个 Swift 模块（`StageDisplay`、`StageWindowManager`、`StageObserver`、`StageLauncher`、`StageInput`）与 Host `StageController` / `StageLedger`，完成热切换、独立输入与事件驱动闭环并通过 Vitest + 原生实窗回归。
3. **Phase 3 — Android & iOS 移动端同步实现**：双端同步落地 `StageModels`、`StageTextComposition`、直板横竖屏 `StageWorkspace`（含本地画布键盘避让与修饰键条）及两段上拉 `StageLauncher`，跑通双端单测与构建。
4. **Phase 4 — 覆盖安装与真机联调验收**：本机签名覆盖安装 `OrbisHost.app` 并完成多款真实桌面应用（Finder / Chrome / 终端 / Electron IDE / 备忘录）的端到端真机验收。

---

## 10. 实施、验证、部署与验收记录（2026-12-26）

| 层级 | 状态 | 证据与边界 |
|---|---|---|
| **实现** | 已完成 | 分支 `feat/stage-core`。落地 `@orbis/protocol` Stage Core 与菜单/隐私遮罩协议、macOS Helper 八模块多文件编译（`StageDisplay`、`StageWindowManager` 含首进自动接管最前标准窗口、`StageObserver`、`StageLauncher`、`StageInput`、`StageMenuBar` 原生菜单栏浮层、`StageCursor` 零轮询光标形状同步、`StagePrivacyCover` 物理屏隐私黑屏 + 双击物理 `Esc` 本地破窗）、Host `StageController`/`StageLedger`（含 UDP P2P `stage.text.commit` 快车道修复）、Android & iOS 双端 `StageWorkspace` / `StageAppMenuSheet` / `StageLauncher` / `StageTextComposition` 与本地化生成。 |
| **自动验证** | 已通过 | `generate-mobile-localizations.py --check`（3,294 条）通过；`npx tsc -b tsconfig.json` 零错误；Vitest 套件全部通过（含 `remote-desktop-stage` 协议、`stage-ledger`、`stage-controller`、`host-protocol-compatibility` `v0.1.36` 回归与 `remote-desktop-helper.native.test.ts` 多文件编译、`--self-test-stage` #1–#10、`--self-test-encode` 和 ORH IPC 集成）；Android Gradle `:app:testDebugUnitTest --tests 'com.orbising.orbis.StageCoreTest'` 通过；iOS SwiftPM `StageCoreTests|RemoteDesktopTests` **21/21** 通过且 `xcodebuild` iOS Simulator 编译通过。 |
| **部署与模拟器实机联调验收** | 已通过 | 已通过 `macos-dev-sign.py` 完成 140/140 代码对象开发者证书签名，覆盖安装至 `/Applications/OrbisHost.app`（`codesign --verify --deep --strict` 通过）；在 `Orbis iOS Standard 2` 模拟器直连本机真实 `Finder`（宽最小宽度桌面应用）与 `TextEdit` 完成端到端截图目视验收（`.artifacts/stage-core/live-sim-shots/01..10.png`）：竖屏/横屏四边零黑边零灰边、首进自动接管最前标准窗口、原生菜单栏浮层（顶栏胶囊、`✓` 勾选态、`⌃⌥⇧⌘` 快捷键角标、`xinjian`/`baocun` 拼音检索）、`NSCursor` `ibeam` 光标形状同步、物理屏隐私黑屏开关及断开后 WAL 无损归位均通过验证。 |
| **用户验收** | 待验收 | 尚待安装新构建的 Android / iOS 客户端后，在真实手机上对 Finder、Safari/Chrome、终端、VS Code 与备忘录完成 `SC-01`–`SC-10` 端到端手感验收（切窗速度、动态下拉/右键菜单可点性、软键盘本地避让、中英文输入与退出无损归位）。 |

### 2026-12-27 活瓷与磨砂玉 UI 统一（单材质明暗双态）

| 层级 | 状态 | 证据与边界 |
|---|---|---|
| **实现** | 已完成 | 移除「雾蓝 + 灰绿 = 四套颜色」强制规范，收敛为单一瓷白雾蓝明暗双态（`docs/design/orbis-design-system.md` v1.5、`docs/design/orbis-stage-core-prototype.html`、`ADR-0125`、`ADR-0139` §6）。iOS（`OrbisApp.swift`、`ContentView.swift`、`StageWorkspaceView.swift`、`StageLauncherView.swift`）与 Android（`MainActivity.kt`、`StageWorkspace.kt`、`StageLauncherSheet.kt`）统一移除深黑锁死与 Material3/原生默认开关，落地瓷材画布床、磨砂玉底栏/侧轨/浮层、三态上拉启动器（凹陷活跃窗卡、凹陷程序坞托盘、凹陷搜索槽）、`VITALITY-02` 滑移凹槽分段器、`ADR-0109` 机械门栓开关、无 `·` 分隔应用菜单分组卡、瓷键帽修饰键条及磨砂玉「切回桌面」胶囊。 |
| **自动验证** | 已通过 | 静态校验确认 Stage Core 四核心文件零硬编码深黑锁死、零 Material3 `Switch`、零菜单 `·` 分隔符且全部无障碍/测试标识完整保留；iOS SwiftPM `StageCoreTests\|RemoteDesktopTests` **25/25** 通过（`.artifacts/stage-porcelain/swift-tests.log/`）；iOS Simulator Debug `xcodebuild` 编译通过且本轮改动文件零错误零告警（`.artifacts/stage-porcelain/ios-sim-build.log/`）；Android Gradle `:app:testDebugUnitTest --tests 'com.orbising.orbis.StageCoreTest'` 编译与 **16/16** 单测通过（`.artifacts/stage-porcelain/android-tests-clean/`）。（`generate-mobile-localizations.py --check` 未新增缺译键；分支既有未提交改动中 `RemoteDesktopView.swift` 含待补翻译键 `'拍照上传'`。） |
| **部署** | 未执行 | 本轮仅更新移动端 UI 与设计文档，未重新打包或覆盖安装真机 App / Host。 |
| **用户验收** | 待验收 | 待安装新构建的 Android / iOS 客户端后，在真实手机浅色与深色模式下完成 Stage Core 画布承托、磨砂玉底栏/横屏侧轨、三态启动器、更多面板滑移分段与门栓开关、应用菜单及键盘瓷键帽的视觉与手感验收。 |

### 2026-12-28 合入 `main`（`a84136d2`）前的关键演进

| 提交 | 架构/交互演进摘要 |
|---|---|
| `e1ca8357` | 支持后台应用识别、`quit_app` 动作与 `open_app` 时的托盘原位唤醒。 |
| `37175e92` | 新增 Fit-Height 宽窗画布与跨轴单指平移/滚动。 |
| `f34aabae` | 将 Workspace Hub 集成至 Stage 菜单栏，并支持 `activeDocumentPath` 快速定位。 |
| `ddfd13ac` | 重构活瓷 `StageMoreSheet` 层级并修复磁贴裁切。 |
| `1e493374` | 将启动器简化为单面 1:1 三段（3-detent）Sheet。 |
| `04550241` | 硬化后台保活与前台恢复（`idrWatchdog` 与遥测轮询门控于 `!backgroundSuspended`、前台自动启动门控于 `isStageForegroundVisible` / `stageActiveVisible`、保留 `desiredStagePrivacyCover` 与 `targetWindowId`、缓存 last-IDR 重放及 `0ms` 前台 UDP 唤醒，详见 [ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md)）。 |
| `d0b46299` | 修复 macOS 零长度 AX 光标边界并移除过高的容器回退逻辑。 |
| `42c249ae` | 统一 macOS 竖屏落位与 Android/iOS `fitBoth` 等比全屏构图；测量未裁切的叶控件内容包络（避免 `AXScrollArea` 高水位棘轮）并在分栏收起时自动缩窗；跨屏 `kAXPositionAttribute` 移动后让出 `18ms` 并重设高度；支持 `<1.0x` 总览缩放与 `1.2s` 自动隐藏 `remote-desktop-wide-overview-pill`。 |
| `a84136d2` | 将 `feat/stage-core`（含 [ADR-0141](0141-windows-super-stage-architecture.md) 与 [ADR-0143](0143-windows-stage-app-menu-resilient-dual-layer-adaptation.md)）合入本地 `main`。 |

### 2026-12-28 合入 `main` 后的增量演进与架构约束补充

| 提交 / ADR | 架构与交互演进摘要 |
|---|---|
| `8039ebf5` ([ADR-0146](0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)) | 解耦 `60s` Host 设备会话租约与单条物理传输路径重握手，新鲜入站证明优先选路，移动端单调时钟分级零阻塞前台恢复，杜绝辅助路径重连误杀保活中的 Stage 会话。 |
| `bfce0542` (`9266f392` / `92b3c188`) | 集成手机无线外设工作台：支持手机摄像头经硬件 H.264 `ORBU` UDP 上行驱动 macOS CoreMediaIO 虚拟相机（`StageVirtualCamera` / `OrbisVirtualCameraExtension`）与 CoreAudio 虚拟麦克风、剪贴板自动同步，以及 `scripts/macos-dev-sign.py` 单开发证书分层签名持久化 TCC 授权。 |
| `5ac161c0` & 多形态视口适配 | 用户态显示模式文案统一收敛为「`原生模式` / `桌面模式`」（替代原 `一窗一屏` / `完整桌面` 表述）；横屏悬浮控制轨支持左/右贴边切换与极坐标轮盘扇区镜像；`stageInitialExpandedSplitSeedWidth` 仅对 `< 640pt` 的窄竖屏启用 `1.54x` 双栏初始保宽种子，折叠屏展开态与平板竖屏（`>= 640pt`）保持原生 `1:1` 点缩放。 |
| [ADR-0148](0148-stage-spatial-boundary-and-derived-surface-closure.md) | 确立 **`2560×2560` 常驻虚拟屏物理底座不可回退约束**（严禁切窗调用 `CGVirtualDisplay.applySettings:` 缩成小屏幕，以防锁死 `42c249ae` 跨屏拉高与分栏自伸缩、触发 `WindowServer` 全局重配及丢失 `(2512, 2512)` 旧窗停靠区），并通过 `CGWindowList` 合成树越界浮层并集、`AXMenuOpened/Closed` 事件驱动与 `layer 0/3/8` 获焦辅助面板入 `modalParentStack` 闭合越界二级菜单及派生子窗盲区。 |

# ADR 0156：Stage 原生模式独立三键长按、物理滚轮搓动与多键组合（Chording）交互架构

- **状态**：Accepted（2026-12-30）
- **关联 ADR**：
  - [ADR 0064：从协议 18 起维持兼容](./0064-protocol-compatibility.md)
  - [ADR 0109：统一机械锁扣开关规范](./0109-unified-latch-switch-spec.md)
  - [ADR 0120：轻量远程桌面与桌面控制 MCP](./0120-lightweight-remote-desktop-and-mcp.md)
  - [ADR 0125：触感白瓷与活墨灵动设计规范](./0125-tactile-porcelain-and-living-ink-vitality.md)
  - [ADR 0139：Orbis Stage Core（一窗一屏 + 远端唤起器）架构](./0139-orbis-stage-core-architecture.md)
  - [ADR 0149：Stage 多设备姿态矩阵与多场景仲裁](./0149-stage-multidevice-posture-matrix-and-scene-arbitration.md)

## 1. 背景与第一性原理分析

`host.desktop.input` 鼠标协议与双端原生 Helper 早已支持 `left / middle / right` 的独立 `down / move / up` 事件与断连自动释放（`heldMouseButtons`），但 Stage（原生模式）此前采用单一互斥槽位 `armedMouseButton: String?`，且仅在手势抬起时瞬发一次 `action: "click"`，存在三处根模型缺陷：

1. **缺乏真实按压生命周期（`down -> hold/move* -> up`）**：
   - 预置右键或中键后，单指滑动被 Stage 单指滚轮（`isOneFingerStageScroll`）抢占，长按拖动又硬编码发送 `button: "left"`；原地按住直到抬手才瞬发 0ms 的 `click`，远端应用无法感知持续按压。
   - 画布双指/三指手势超过 `320ms` 未抬起即被直接丢弃；C-Deck 半屏微笔记本触控板底栏的 `[左键 | 中键 | 右键]` 与键盘 `[右键]` 键帽绑死 `onClick`，无法按住或配合触控板滑动。
2. **单槽位替身模型无法表达多键并发组合（Chording）与物理中键滚轮合一语义**：
   - 物理鼠标的本质是 **3 个彼此独立的布尔微动开关（`heldButtons ⊆ {left, middle, right}`）+ 1 个与中键合一的机械滚轮（`scroll`）+ 1 个共享二维指针**。在 Fusion 360、Blender、CAD（CATIA / SolidWorks）、Unreal 等桌面专业软件中，既存在高频双键组合操作（例如「**中键（或右键）按住不动，再去点按或拖拽左键**」「**左键拖拽物体中途按下/松开中键吸附坐标轴**」），也存在「**光标悬停靶点搓动滚轮精准缩放**」「**右键按住 + 搓滚轮调节飞行速度**」「**`Ctrl / Shift / Alt` + 滚轮**」以及放大画布（`scale > 1.02`）下的单手连续滚轮需求。旧版 Stage 仅在未放大直触态提供单指页面滚动，放大后或触控板/按住鼠键期间无法单手操作滚轮，且 Android 滚轮包未附带当前粘滞修饰键。
3. **直触坐标瞬移与双端 Helper 多键并发细节**：
   - 电脑仅有一个系统光标。当非左键（如中键/右键）已在锚点 `(X0, Y0)` 处于物理 `DOWN` 状态时，若后续画布触摸仍按直触绝对坐标直接跳至新落点，会在已按住的鼠键上产生跨屏瞬移拖拽（导致 3D 视角瞬间飞跳）。
   - macOS Helper 在离散 `down / click` 前无论是否已有按住键都会注入 `clickState: 0` 的裸 `.mouseMoved` 预脉冲，且存在 `15s` 无输入自动释放租约（`kHeldInputLeaseMs`）；Windows Helper 在 `down` 包末尾立即 `KEYUP` 释放修饰键，打断 `Shift / Alt + 中键/右键` 组合拖拽。

## 2. 核心架构与交互不变量（零协议破坏，100% 兼容已发布 `v0.1.37` Host）

### 2.1 独立三键客户端状态机（`RemoteDesktopController`）

客户端控制器直接对齐物理鼠标与 Host `heldMouseButtons`，维护单一权威的实时按压集合与三态控制语义：

- **`heldMouseButtons: Set<MouseButton>`**（`left / middle / right`）：记录当前已向远端发出 `down` 且尚未发出 `up` 的全部物理按压鼠键（取代旧版仅支持左键的布尔 `dragLocked`；`dragLocked` 作为 `latchedMouseButtons.contains(.left)` 的派生只读属性保留既有调用兼容）。
- **`latchedSources: Map<MouseButton, Set<PressSource>>`**（按输入源 `capsule / deckBar` 独立归属的按死驻留，派生 `latchedMouseButtons`）：切换进入时立即向远端发送 `mouse(action: "down", button)` 并锁定按住；对按键显式解锁时释放该键全部驻留源并发送 `mouse(action: "up", button)`，而点击悬浮微动条 `[✕]`（`closeStageMouseCapsule`）仅释放 `capsule` 源驻留，绝不误放 C-Deck 底栏 `deckBar` 锁定的鼠键。
- **`momentaryMouseButtons: Set<MouseButton>`**（按输入源 `capsule / deckBar / deckKeycap` 独立引用计数的微动键实时按压）：手指按住虚拟微动条或 C-Deck 实体键期间保持 `down`，滑出键面或抬手（且无其他输入源与 `latched` 持有时）立即发送 `up`。
- **`armedOneShotButton: MouseButton?`**（单次替按预置）与 **`wheelLocked: Bool`**（全画布单指滚轮锁定）：`armedOneShotButton` 仅适用于 `middle / right`，下一次画布单指有效触摸按该键执行 `down -> (静止长按 | 滑动拖拽) -> up`，抬手自动清零；`wheelLocked` 开启时画布单指滑动在任意缩放倍率与指针模式下均映射为带惯性的鼠标滚轮（与 `armedOneShotButton` 互斥切换，但与 `latched / momentary` 后台按压完全兼容，支持「右键锁定 + 画布单指滚轮」）。对已按住鼠键再次触发离散单击时自动折算为配对 `up` 解除锁定，保持客户端与已发布 `v0.1.37` Host `heldMouseButtons` 严格一致。
- **物理鼠标直觉的 `0ms` 瞬发单击与长按/滚轮期间粘滞修饰键保持**：
  - 画布轻点、C-Deck 触控板轻点与微动条 `[左键]` 轻点均遵循真实物理鼠标语义，**`0ms` 立即向远端发出 `click(left)`**，绝不为等待双击而引入待决缓冲定时器拖慢日常单击手感；双击时间窗内第二击分别立即发出 `double_click(left)`（画布/触控板）或直接进入 `Latched`（微动条三键统一 `<= 300ms` 双击按死）。
  - 双端滚轮发送（iOS `sendTrackpadScroll` 与 Android `sendWheelScroll`）统一附带当前激活的 `stickyModifiers` 且不提前消费单次修饰键，使 `Ctrl / Shift / Alt + 滚轮` 全程连续生效；只要 `heldMouseButtons` 非空（例如按住 `Shift + 中键` 组合操作左键或输入文本），离散单击与文本提交同样保持当前粘滞修饰键不消费，仅在最后一个按住鼠键释放（`heldMouseButtons` 归零）或无鼠键按住时消费单次粘滞修饰键。
- **单在途（1-in-flight）停等 FIFO 可靠 UDP 控制队列与发送线程因果栅栏**：
  - 由于已发布 `v0.1.37` Host 的 `ORBU` `kind = 6` 直连控制通道仅按 `seq` 去重而不做乱序重排，双端 `RemoteDesktopUdpClient` 对所有 `requiresAck = true` 的离散输入实行 **1-in-flight 停等 FIFO 队列**：仅在前一包收到 `CONTROL_ACK`（`kind = 7`）后才编码发送下一包；若 3 次重传耗尽或 UDP 失活，按严格 FIFO 顺序将 `[inFlight] + queue` 全部排空回退至可靠 E2EE 信令通道（重试超时开启 `2s` 冷却窗防抖），严禁出现 `down` 重传晚于 `up` 到达导致远端按键卡死；Android 控制发送线程同样以离散 `Ordered` 事件为因果栅栏，仅在最后一个栅栏之后就地合并 `mouse_move / touch_move`。
- **5 秒经确认可靠通道保活与主动/被动目标切换全生命周期幂等释放**：控制器仅在可靠 E2EE 发送成功或收到 UDP `CONTROL_ACK` 时更新按压态续期时间戳（不被本地静止触摸或非可靠 UDP `move` 冲掉）；当 `heldMouseButtons` 非空且距上次确认续期满 `5s` 时，直接经可靠 E2EE 控制通道在当前 `(localCursorNormX, localCursorNormY)` 发送一次零位移保活 `move`，确保在已发布 `v0.1.37` macOS Helper 的 `15s` `kHeldInputLeaseMs` 租约窗内稳定续期（客户端断连或崩溃时仍由 Host 与 Helper 在租约到期后自动释放）；在关闭 `controlEnabled`、断开会话、退后台、切换指针模式（全量释放三键驻留与临时按压）、主动切换 Stage 窗口/模式，以及收到远端被动 `window_closed`、`focus_changed`（目标窗口变更）或权威 `host.desktop.state` 窗口/模式变更时，控制器按 `[left, right, middle]` 顺序幂等补发配对 `up`。

### 2.2 三层正交交互通道

1. **画布双指 / 三指停顿长按（零菜单直达）**：
   - 双指/三指按下后 `< 260ms` 内静止抬起维持原有右键/中键单击；立即同向滑动或双指张合维持双指滚轮与捏合缩放。
   - 双指（右键）或三指（中键）按下后在移动死区内**原地停顿满 `260ms`**：触发确认触觉并**立即发送 `down(right | middle)`**；继续静止即原地长按（`8pt/dp` 死区内冻结坐标过滤电容屏微抖动），多指同步平移即实时流式发送 `move` 执行右键/中键拖拽，全部抬起或取消时配对发送 `up`。
2. **可拖移「瓷感虚拟鼠标微动与滚轮条 `[左键 | 中键↕ | 右键 | 滚轮 | ✕]`」（按需唤出，零常驻遮挡）**：
   - 从 `[⌨]` 极坐标扇盘划向 `右键` 或 `中键`：扇盘短划松手**不呼出顶部微动条**（直触模式下静默设为单次预置 `Armed` 并给出轻提示，下次点按画布即在该处触发右键/中键；触控板模式下保持光标处瞬发单击），唯有手指在扇区内**原地静止悬停满 `>= 750ms`**（移动 `>= 5pt/dp` 自动重置悬停计时）才唤出微动条并将该键置为按死驻留 `Latched`；长按控制栏指针模式切换键 `直点触控 / 玻璃触控板` 可在任意模式下无点击副作用地直接唤出/收起微动条。微动条开启期间直触画布同步显示实时目标光标并支持拖移停靠。
   - 微动条上三颗鼠键统一遵循 `ADR-0109` 三态语法，且 **`[中键↕]` 还原真实鼠标“中键即滚轮”物理构造**：
     - **轻点**：切换单次预置 `Armed`（左键轻点为光标处左键单击；已处于 `Latched` 的按键轻点则释放 `up` 解除锁定）；
     - **原地按住不放（`>= 220ms`）**：进入实时微动 `Momentary`（按下即发 `down`、抬手即发 `up`，支持左手拇指按住中键/右键的同时右手在画布拖左键，或右手画布拖左键中途左手按下中键锁轴）；
     - **双击（`<= 300ms`）或单手原地长按（`>= 600ms` 且画布无并发触摸）**：切换物理按死 `Latched`（深凹瓷感 + 底部亮条，当场发 `down` 保持按住不动）；
     - **在 `[中键↕]` 上直接上下/左右搓动（`Momentary` 生效前纵向 `>= 7pt/dp` 或横向 `>= 10pt/dp`）**：立即取消中键点击/长按计时并进入**物理滚轮搓动模式**——手指滑出 `28pt/dp` 键高后仍可跨全屏连续顺滑搓动与惯性甩动，始终锚定当前光标 `(localCursorNormX, localCursorNormY)` 零位移精准缩放/滚动，每滚过一格触发机械刻度触觉反馈，并支持「另一指按住/锁定 `[右键]` + 搓 `[中键↕]`」组合。
   - **`[滚轮]` 全画布单指滚轮锁定键**：点亮后画布单指任意滑动（含 `scale > 1.02` 放大态与触控板模式）直接驱动惯性鼠标滚轮；当处于触控板模式或已有任何鼠键处于按住状态（`heldMouseButtons` 非空）时，滚轮严格锚定当前光标而不瞬移指针。
3. **C-Deck 半屏 / 折叠屏微笔记本实体按键与中键滚轮**：
   - 触控板底栏 `[左键 | 中键↕ | 右键]` 与 C-Deck 键盘 `[右键]` 键帽统一接入同一实时按压生命周期：按下即凹陷并发 `down`，松手恢复凸起并发 `up`，触控板底栏三键同时支持双击切换 `Latched` 按死驻留；底栏 `[中键↕]` 同样支持直接上下/左右搓动触发刻度触觉物理滚轮（短按 `< 90ms` 触发中键单击，原地按住 `>= 90ms` 或并发滑动触控板立即进入中键 `Momentary` 按住），且 C-Deck 双指触控板滚动与画布统一采用 macOS（`36px/格`）/ Windows（`120 WHEEL_DELTA/格`）平台标定增益。

### 2.3 多键组合（Chording）与防视角跳变几何法则

1. **单次替按（`armedOneShotButton != nil` 且无后台驻留键）的 `40ms` 双指防误触窗**：
   - 第一指触碰画布开启 `40ms` 观察窗：若 `40ms` 内第二指落下（双指捏合缩放/滚轮），在发出任何 `down` 前静默让位给双指手势，杜绝预置中键缩放时误关标签；若单指在 `40ms` 内越过滑动阈值、快速抬起（瞬发单击）或满 `40ms` 仍为单指，立即发出 `down` 进入实时长按/拖拽。
2. **后台有非左键按住时的「锚点相对位移 + 画布左键直拖」法则**：
   - 只要 `heldMouseButtons` 中含有 `middle` 或 `right`（无论是 `Latched` 按死还是另一只手按住微动条 `Momentary`）：
     - 画布强制显示实时光标与按压光环，且哪怕当前处于直触模式（`DirectTouch`），画布单指输入也**严格以当前光标 `(localCursorNormX, localCursorNormY)` 为起点按相对位移 `(Δx, Δy)` 推进**，严禁将光标瞬移至新落点。
     - 此时画布单指完全服务于**左键**：单指轻点在当前光标处触发 `left click`；单指在直触模式下直接滑动（或在触控板模式下双击按住滑动 / 长按滑动，及微动条 `Latched` 态直触滑动）直接发送 `left down -> relative move* -> left up`，全程保持后台 `middle / right` 不松开，单手即可零跳变完成「中键按住不动，再去拖左键」。

### 2.4 双端原生 Helper 多键与修饰键并发收敛

- **macOS Helper（`packages/windows-host/macos/orbis-desktop-helper.swift`、`packages/windows-host/macos/stage/StageInput.swift`）**：显式为中键事件写入 `.mouseEventButtonNumber = 2`，维护实时 `heldMouseModifiers`（兼容显式空数组 `"modifiers": []` 实时解绑与 MCP 省略字段保活），且当 `heldButtons` 非空时，后续离散 `down / click / double_click / drag` 与 `scroll` 均跳过 `clickState: 0` 的裸 `.mouseMoved` 预脉冲（位置变化时发当前按住键对应的 `*MouseDragged`），保证 `NSEvent.pressedMouseButtons` 多键位掩码（如 `LMB | MMB = 0x5`、`RMB + Scroll`）与修饰键态全程连续。
- **Windows Helper（`packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`）**：建立统一的 `gSystemModifiers` 集合对账器（对 `gHeldMouseModifiers ∪ gHeldKeyModifiers ∪ gHeldKeyChordModifiers` 统一求并差分），横跨鼠标与键盘事件统一调度修饰键按下/抬起，并在 `gHeldMouseButtonsMask` 归零（或 `releaseHeldMouseButtons`）时自动收敛释放，使 `Shift / Alt / Ctrl + 中键/右键 + 左键`（含拖拽中途开关修饰键或穿插快捷键如 `Ctrl+Z`）全链路零脉冲一致生效。

## 3. 代码指针

- 协议与双端 Helper：`packages/windows-host/macos/orbis-desktop-helper.swift`、`packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`
- iOS：`ios/Orbis/Orbis/StageModels.swift`、`ios/Orbis/Orbis/RemoteDesktop.swift`、`ios/Orbis/Orbis/RemoteDesktopView.swift`、`ios/Orbis/Orbis/StageWorkspaceView.swift`、`ios/Orbis/Tests/StageCoreTests.swift`
- Android：`android/app/src/main/java/com/orbising/orbis/StageModels.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteDesktopScreen.kt`、`android/app/src/main/java/com/orbising/orbis/StageWorkspace.kt`、`android/app/src/test/java/com/orbising/orbis/StageCoreTest.kt`

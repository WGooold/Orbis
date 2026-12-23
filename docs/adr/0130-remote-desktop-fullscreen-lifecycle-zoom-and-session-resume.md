# ADR-0130：远程桌面全屏前后台切换手势自愈、有限值缩放几何契约与会话恢复对齐

- 日期：2026-12-23
- 状态：Implemented（已合入 `main` @ `3b7a6586`，通过 Android / iOS 单元测试及 Android 模拟器真实硬解画布、iOS 模拟器 XCUITest 全链路回归验证）
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)（UI 稳定性基线）、[ADR-0058](0058-shared-interaction-motion.md)（共用交互与手势边界）、[ADR-0064](0064-protocol-compatibility.md)（v18/v19 协议兼容）、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)（跨平台轻量远程桌面）、[ADR-0125](0125-tactile-porcelain-and-living-ink-vitality.md)（远程桌面居中视区与边缘触控分域）

## 背景与问题归因

在手机端开启远程桌面全屏（沉浸横屏）后，通过系统底部上滑手势或应用切换器切到后台再切回前台，会出现双指捏合放大（Pinch-to-Zoom）失效、或切回后会话画面与「重置缩放」胶囊卡死的问题；用户此前只能手动点击「退出全屏（切回竖屏）→ 全屏（切回横屏）」才能恢复双指放大。

之所以「切竖屏再切回横屏」能临时绕过故障，是因为 `RemoteDesktopScreen` 在沉浸全屏（`isImmersive == true`）与竖屏（`isImmersive == false`）之间采用两个独立的组合分支挂载 `RemoteDesktopViewport`：手动切换横竖屏会销毁并重建全屏分支的整个子组合（Subcomposition），连同卡死的指针协程与被污染的 `remember` 状态一并丢弃；而单纯「切后台 → 回前台」保持 `isImmersive == true` 不变，原组合实例一直留存。逐层排查与双端实机模拟器回归共定位出 5 个根因：

1. **Android 长生命周期 `pointerInput(Unit)` 协程僵死与 `Offset.Unspecified`（`NaN`）状态污染**：
   - `RemoteDesktopViewport` 底层的 `TextureView` 已按 `key(controller, ui.surfaceEpoch)` 在后台恢复时重建 `SurfaceTexture`，但外层多指手势修饰符原先固定写成 `.pointerInput(Unit)`，跨 `ON_STOP -> ON_START` 从不重启手势状态机。用户在全屏下用系统手势（如底部上滑回桌面）打断触控时，未完结的指针跟踪可能滞留在旧手势循环中。
   - 更致命的是，多指手势被系统手势抢占或抬指交接瞬间，Compose `PointerEvent.calculateCentroid(useCurrent = true)` 可能返回 `Offset.Unspecified`（内部坐标为 `Float.NaN`）。原先直接计算 `(panX - (centroid.x - cx)) * ratio + (centroid.x - cx) + panChange.x` 会产生 `Float.NaN`，而 Kotlin 标准库 `Float.NaN.coerceIn(-maxX, maxX)` 仍返回 `Float.NaN`——一旦 `panX` / `panY` 或 `zoomScale` 混入 `NaN`，`graphicsLayer` 变换矩阵即被永久污染，后续任何双指捏合均无法恢复，直至切换 `isImmersive` 销毁该组合节点。
2. **Android 全屏方向锁与沉浸式系统栏在后台回前台后失步**：
   - 手机系统桌面与最近任务列表运行在竖屏，从后台直接切回横屏全屏 `MainActivity`（`ON_RESUME`）时，`DisposableEffect(hostActivity, hostView, isImmersive)` 因键值均未改变不会重新执行，导致部分 ROM / 窗口管理器未重申 `SCREEN_ORIENTATION_SENSOR_LANDSCAPE`（方屏折叠屏为 `SCREEN_ORIENTATION_UNSPECIFIED`）与 `WindowInsetsControllerCompat.hide(systemBars())`，系统栏 insets 与多指触控区域失步。
3. **Android 后台 `WindowRecomposer` 暂停引发的快速重连漏触发竞态**：
   - `MainActivity` 处于后台 `STOPPED` 期间 Compose 帧时钟暂停；若底层连接在后台断开并在切回前台前后瞬间重连（`connected: true -> false -> true`），`ON_START` 回调执行 `onScreenStarted()` 时握手尚未就绪（`isReady() == false`），而恢复重组后 `LaunchedEffect(connected, supported, controller)` 看到的三个键值与入后台前完全相同 `(true, true, controller)`，不会再次调用 `controller.onConnectionReady()`，导致 `ui.sessionId` 停留在 `null` 无法自动拉起远控流。
4. **iOS 退后台未清理进行中 `UIGestureRecognizer` 且 `RemoteDesktopCanvasRepresentable` 存在值类型快照陈旧捕获**：
   - `RemoteDesktopCanvasUIView` 原先仅监听 `willEnterForegroundNotification` 恢复 `AVSampleBufferDisplayLayer`，未在 `willResignActive` / `didEnterBackground` 时取消处于 `.began` / `.changed` 的捏合与拖拽识别器、惯性滚轮任务及边缘自动平移定时器，也未在 `scenePhase == .active` 时重申 iPhone 全屏横屏方向与多点触控开关。
   - `RemoteDesktopCanvasRepresentable.makeUIView` 闭包直接捕获了初始结构体快照中的 `self.zoomScale`（恒为初始 `1.0`）：当用户放大至 `2.4x` 后点击「重置缩放」胶囊（触发 `resetZoom` 回调 `onZoomChanged?(1.0)`）时，`abs(zoomScale - nextZoom) > 0.01` 实际计算的是 `abs(1.0 - 1.0) > 0.01`（恒为 `false`），导致 SwiftUI 侧 `zoomScale` 卡在 `2.4x`、「重置缩放」胶囊无法消失。
5. **iOS 外层容器 `.accessibilityIdentifier` 覆盖子控件无障碍树**：
   - `remote-desktop-view`、`remote-desktop-canvas` 与 `remote-desktop-floating-mini-window` 外层容器直接附加 `.accessibilityIdentifier(...)` 而未声明 `.accessibilityElement(children: .contain)`，导致 UIKit / SwiftUI 将整个容器折叠为单一无障碍元素，吞掉内部「重置缩放」胶囊（`remote-desktop-zoom-reset`）与悬浮小窗关闭按钮的子节点语义。

## 决策摘要

双端统一建立「有限值缩放几何不变量 + 前后台纪元（Epoch）手势状态机自愈 + 全屏窗口/方向重申 + 暂停重组安全重连」五项行为契约，零线协议变更：

| 契约 ID | 行为契约 |
| --- | --- |
| RD-LIFECYCLE-01 | **有限值缩放与平移几何不变量**：Android（`clampDesktopZoom`、`clampDesktopPan`、`stepDesktopPinchZoomPan` 与 `graphicsLayer` 兜底）及 iOS（`RemoteDesktopInputGeometry.clampViewportTranslation` 与 `handlePinch`）对所有输入与状态分量强制执行 `isFinite` 净化；遇到 `Offset.Unspecified`、非正或非有限 `zoomChange` / `recognizer.scale` 或未完成测量的视口尺寸时，确定性回退至双指中点 / 视口中心、`1.0x` 倍率与 `0` 位移增量，从数学上杜绝 `NaN` / `±Inf` 污染留存状态。 |
| RD-LIFECYCLE-02 | **生命周期纪元驱动的手势状态机自愈（保留有效缩放视野）**：Android 引入 `foregroundResumeEpoch`（每次 `Lifecycle.Event.ON_START` 递增）并与 `ui.surfaceEpoch` 共同作为 `RemoteDesktopViewport` 的 `.pointerInput(ui.surfaceEpoch, gestureResetEpoch)` 与清理 `LaunchedEffect` 键值；iOS 在 `willResignActive` / `didEnterBackground` 翻转重置进行中的 `UIGestureRecognizer` 并停止惯性滚轮与边缘平移，在 `willEnterForeground` / `didBecomeActive` 执行 `recoverAfterForegroundResume()` 恢复多指触控、显示层与边界夹紧。**前后台切换保留用户已有的有限 `zoomScale`（`1.0x..5.0x`）与夹紧后的平移视野**，仅清理瞬态手势锁存状态。 |
| RD-LIFECYCLE-03 | **全屏方向锁与沉浸式窗口状态在前台激活时重申**：Android 在 `Lifecycle.Event.ON_RESUME` 按当前 `isImmersive` 与设备形态（手机 / 平板 / 方屏折叠屏）重申 `requestedOrientation` 并调用 `applyImmersiveWindowState()` 重新隐藏系统栏；iOS 在 `scenePhase == .active` 且处于 iPhone 全屏模式时同步及下一主线程 Tick 双重重申 `requestOrientation(.landscape)`，消除从竖屏系统桌面切回时的几何抖动。 |
| RD-LIFECYCLE-04 | **跨后台暂停重组的会话自动恢复（Android）**：远程桌面自动拉起副作用键控扩展为 `LaunchedEffect(connected, supported, controller, foregroundResumeEpoch, ui.sessionId, ui.endedReason)`，确保后台断连且在 `WindowRecomposer` 暂停窗口内完成快速重连时，切回前台必重新评估并在 `ui.sessionId == null && ui.endedReason == null` 时调用 `controller.onConnectionReady()`。 |
| RD-LIFECYCLE-05 | **iOS `Coordinator` 双向缩放同步与容器子节点无障碍保留**：`RemoteDesktopCanvasRepresentable` 通过 `Coordinator` 动态持有最新父视图绑定（`context.coordinator.parent = self`），点击「重置缩放」胶囊时同步置 `zoomScale = 1.0` 并递增 `resetZoomToken`；外层容器统一先声明 `.accessibilityElement(children: .contain)` 再绑定 `.accessibilityIdentifier`，确保无障碍服务与自动化回归完整可见所有子交互控件。 |

## 详细设计

### 1. Android 统一捏合步进函数与双纪元手势重启（`RD-LIFECYCLE-01` / `02` / `03` / `04`）

1. **纯函数化捏合步进（`stepDesktopPinchZoomPan`）**：
   - 将原先分散在 `RemoteDesktopViewport` 三处双指分支（已锁存捏合、首次跨越 `pinchSlopPx` 锁存捏合、三指及以上降级双指捏合）的内联矩阵代数统一收敛至 `RemoteDesktop.kt` 的纯函数 `stepDesktopPinchZoomPan`。
   - 当 `centroid.x` / `centroid.y` 非有限（如 `Offset.Unspecified`）时，优先回退至当前两枚按下触点的算术中点 `(p0 + p1) * 0.5f`，再兜底至视口中心 `(vw / 2f, vh / 2f)`；`clampDesktopZoom` 与 `clampDesktopPan` 对所有非有限输入先归一化再执行 `coerceIn`，消除 Kotlin `NaN.coerceIn(...) == NaN` 陷阱。
2. **双纪元（`ui.surfaceEpoch` + `foregroundResumeEpoch`）协同**：
   - `RemoteDesktopController.onScreenStarted()` 在恢复流时递增 `surfaceEpoch`，而 `RemoteDesktopScreen` 的生命周期观察器在每次 `ON_START` 无条件递增 `foregroundResumeEpoch`（即使离线或尚未重连也生效），并在 `ON_STOP`（非配置变更）时复位 `wheelModeLocked = false`。
   - 全屏与竖屏两处 `RemoteDesktopViewport` 均接收 `gestureResetEpoch = foregroundResumeEpoch`。当任一纪元递增时：
     - `.pointerInput(ui.surfaceEpoch, gestureResetEpoch)` 自动取消旧手势协程并启动全新 `awaitEachGesture` 循环，彻底根除后台打断遗留的僵尸指针状态；
     - `LaunchedEffect(ui.surfaceEpoch, gestureResetEpoch)` 取消残余 `scrollFlingJob`、复位 `isGestureDragging` / `directDragTouchPos`，并对既有 `zoomScale`、`panX`、`panY` 执行一次有限值校验与当前视口夹紧。

### 2. iOS 生命周期手势净化、`Coordinator` 绑定与无障碍树保真（`RD-LIFECYCLE-01` / `02` / `03` / `05`）

1. **四阶段应用生命周期闭环（`RemoteDesktopCanvasUIView`）**：
   - 注册 `willResignActiveNotification` 与 `didEnterBackgroundNotification` 统一调用 `cancelInFlightGesturesOnDeactivate()`：取消 `scrollFlingTask`、停止 `stopDirectEdgeAutoPan()`、清空瞬态标志位（`isPinching`、`isDragging`、`dragMode`、`longPressDragging`、待发滚轮累计值），并对所有处于 `.began` 或 `.changed` 的 `UIGestureRecognizer` 执行 `isEnabled = false -> true` 强制走系统 `.cancelled` 状态复位。
   - 注册 `willEnterForegroundNotification` 与 `didBecomeActiveNotification` 统一调用 `recoverAfterForegroundResume()`：重新确保 `isMultipleTouchEnabled = true`、`isUserInteractionEnabled = true` 及全部手势识别器处于启用态，净化任何非有限 `scale` / `translation`，调用 `recoverDisplayLayerIfNeeded()` 自愈 `AVSampleBufferDisplayLayer`，重新夹紧变换并回调 `onZoomChanged?(scale)` 与 SwiftUI 顶栏/胶囊对账。
2. **`Coordinator` 消除值类型绑定陈旧快照**：
   - `RemoteDesktopCanvasRepresentable` 新增 `Coordinator` 并在每次 `updateUIView` 更新 `context.coordinator.parent = self`，`makeUIView` 调用 `seedInitialZoomState` 对齐初始倍率与 `resetZoomToken`；`onZoomChanged` 始终对比 `coordinator.parent.zoomScale`（阈值 `0.005`），保证无论从 `2.4x` 捏合缩回 `1.0x` 还是点击「重置缩放」胶囊，SwiftUI 状态与 UIKit 画布严格一致。
3. **预览传输确定性测试帧支持（`--preview-rd-live-frames`）**：
   - 在 `PreviewSupport.swift` 的 `PreviewTransport` 中支持启动参数 `--preview-rd-live-frames`：仅在 UI 自动化测试显式传入该参数时，收到 `host.desktop.start` 后通过 `_artifact.chunk` 注入一帧带中心红色靶标（`640x360` 深蓝底 + 居中 `80x80` 红块）的标准 `ORBD` 关键帧，使模拟器 XCUITest 能直接通过截图像素采样定量断言切后台前后的真实画面放大倍率与复位精度，不影响任何生产或常规预览路径。

## 协议与兼容性影响（ADR-0064）

- **线协议与桌面端零变更**：不涉及 `packages/protocol`、`packages/host`、`packages/relay` 或 `orbis-desktop-helper`，与已发布 `v0.1.36` 及更早版本 Host / Relay 100% 互通。

## 代码指针

- Android 有限值缩放/平移几何与纯函数捏合步进：`android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt`（`clampDesktopZoom`、`clampDesktopPan`、`stepDesktopPinchZoomPan`、`surfaceEpoch`）
- Android 前后台生命周期重申、暂停重组重连守卫与双纪元 `pointerInput`：`android/app/src/main/java/com/orbising/orbis/RemoteDesktopScreen.kt`
- iOS 有限值平移夹紧几何：`ios/Orbis/Orbis/RemoteDesktop.swift`（`RemoteDesktopInputGeometry.clampViewportTranslation`）
- iOS 前后台手势自愈、`Coordinator` 缩放同步与容器无障碍树保留：`ios/Orbis/Orbis/RemoteDesktopView.swift`、`ios/Orbis/Orbis/PreviewSupport.swift`
- 单元测试与双端真机级 UI 回归测试：
  - Android 单测：`android/app/src/test/java/com/orbising/orbis/RemoteDesktopTest.kt`（`pinchZoomPanGuardsUnspecifiedCentroidAndIncrementsSurfaceEpochAcrossBackgroundResume`）
  - Android 模拟器仪器化端到端回归：`android/app/src/androidTest/java/com/orbising/orbis/RemoteDesktopFullscreenZoomInstrumentedTest.kt`
  - iOS 单测：`ios/Orbis/Tests/RemoteDesktopTests.swift`（`clampViewportTranslationSanitizesNonFiniteValues`）
  - iOS 模拟器 XCUITest 端到端回归：`ios/Orbis/UITests/OrbisUITests.swift`（`testRemoteDesktopFullscreenBackgroundResumeZoomAndControls`）

## 验证记录

- **Android 单元测试**：`./gradlew :app:testDebugUnitTest` 全量通过（含 `Offset.Unspecified` / `NaN` 质心与非有限倍率净化及 `onScreenStopped -> onScreenStarted` `surfaceEpoch` 递增断言）。
- **iOS 单元测试**：`swift test --package-path ios/Orbis --filter "PageTransitionWorkTests|ChatScreenModelTests|RemoteDesktopTests"` `43/43` 全量通过（`RemoteDesktopTests` `16/16` 通过）。
- **Android 模拟器实机级 UI 回归（`Orbis_UI_Polish_35`，API 35）**：`RemoteDesktopFullscreenZoomInstrumentedTest` 通过——验证真实 H.264 `MediaCodec` -> `TextureView` 出图、悬浮聊天小窗关闭、切后台前双指放大（中心靶标红色像素占比 `> 2x` 基线且出现「重置缩放」胶囊）、上滑手势中断 + `KEYCODE_HOME` 切后台断连 + 回前台自动重连、**不切竖屏直接继续双指放大**（红色像素占比继续显著增长）、点击「重置缩放」恢复 `1.0x` 后再次双指放大、单指触控板移动与点击上报（`host.desktop.input` `"move"` / `"click"`）、以及 HUD 展开后的横竖屏往返切换。
- **iOS 模拟器实机级 UI 回归（`Orbis iOS Standard 2`）**：`testRemoteDesktopFullscreenBackgroundResumeZoomAndControls` 通过——验证从对话页进入全屏远程桌面、关闭悬浮小窗、切后台前双指放大、退回竖屏 SpringBoard 再唤回横屏前台（确认窗口 `width > height`）、**不切竖屏直接继续双指放大**、点击「重置缩放」回 `1.0x` 且胶囊消失后再次捏合放大至 `2.2x`。

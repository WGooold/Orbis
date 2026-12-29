# ADR 0149：Stage 多设备第一性原理 1:1 视口管线、iPhone Duo 姿态×方向状态矩阵与多屏 Scene 仲裁

- **状态**：已接受并落地（2026-12-29）
- **关联 ADR**：
  - [ADR 0139：Orbis Stage Core（一窗一屏 + 远端唤起器）架构](./0139-orbis-stage-core-architecture.md)
  - [ADR 0141：Windows 超级一窗一屏架构](./0141-windows-super-stage-architecture.md)
  - [ADR 0147：Stage 点击驱动自动软键盘与密码框 ASCII 安全态](./0147-stage-tap-driven-auto-keyboard.md)
  - [ADR 0148：Stage 空间边界锚定与衍生表面完整呈现收敛架构](./0148-stage-spatial-boundary-and-derived-surface-closure.md)

---

## 1. 背景与第一性原理审视

在将 Orbis Stage（原生模式 / 一窗一屏）从传统直板手机扩展到平板（iPad Pro 11/13、Android Tablet）及双屏折叠设备（iOS 27.1 `iPhone Duo`、Android `TYPE_HINGE_ANGLE` 折叠屏）时，早期实现曾出现「无论切到平板还是折叠屏内屏，远端窗口依旧维持竖屏手机窄条形态或字号失真」的问题。

从第一性原理回溯根源，问题并不在 **`1 client pt/dp = 1 desktop logical pt`** 这一坐标契约本身——操作系统的逻辑点（iOS `pt` / Android `dp`）天生就是跨手机（`~393pt`）、折叠外屏（`466pt`）、折叠内屏（`669×951pt`）与平板（`834..1376pt`）经过人眼角分辨率标定的物理视觉单位，该管线已在直板手机上验证了极佳的清晰度与操控流畅度。真正导致大屏与折叠态退化为手机窄条形态的，是以下四个边界缺陷：

1. **冷启动回退与旋转冻结**：Stage 会话在真实画布几何尚未完成首次测量前即发送 `host.desktop.start`，回退到硬编码 `390×844` 手机视口；同时软键盘激活期间的旋转冻结（`guard !keyboardActive`）及窗口动作前未冲刷防抖视口，导致切换横竖屏或开合铰链后的真实画布尺寸未能及时送达 Host。
2. **双屏多 `UIWindowScene` 竞争与进程级后台误判**：`iPhone Duo` 同时挂载外屏（`--display=1`，`466×678 pt @3x`）与内屏（`--display=3`，`669×951 pt @3x`）两个独立 `UIWindowScene`。任何单 Scene 的 `.background` 转换若直接触发断流宽限，或非活跃屏的 `GeometryReader` 继续上报视口，就会在开合盖瞬间把远端窗口锁死在旧屏尺寸甚至误断连接。
3. **Host 侧手机硬夹紧与历史高水位缓存污染**：
   - Windows `chooseOptimalDpiScalePercent` 曾将横竖屏理想逻辑宽度硬编码在 `480 / 920 epx`，把大屏平板和展开态折叠屏强行放大回手机布局；
   - macOS `StageWindowManager` 曾跨姿态缓存 `settledSizes[(windowId, Vw, Vh)]`，一旦某次折叠/旋转过渡态、分栏展开或临时弹层产生过较大尺寸，后续切回紧凑屏（如 `466×678` 外屏或 `663×368` 悬停上半屏）便永久跳过 `1:1` `trialViewportRect` 探测，导致字号过小或无法回缩。
4. **iOS 27.1 原生侧边栏环境作用域与遮挡区查询**：`@Environment(\.toolbarVerticalEdge)` 必须在 `NavigationStack` 内部子视图读取才能感知系统级右侧/左侧 Liquid Glass 纵向工具栏；外屏右下角物理打孔（`ReservedRegion(.occlusion)`）与半折铰链折痕（`ReservedRegion(.division)`）需统一转换至容器局部坐标进行几何让位。

---

## 2. 核心架构决策（零补丁根源方案）

### 2.1 坚守纯 `1:1` 系统逻辑点映射（剔除魔法阈值补丁）

- **废除一切人为密度断崖与像素面积猜测**：不引入任何 `560pt / 1500px` 假 `@2x` 缩放阶跃、`pixelArea < maxArea * 0.85` 屏幕面积猜测或 `Task.sleep` 延时猜后台。
- **全端统一契约**：iOS（`StageWorkspaceView`）与 Android（`StageWorkspace.kt`）始终将当前前台活跃画布扣除本地交互壳层（系统纵向工具栏、底部悬浮栏或半屏键盘 C-Deck）后的真实逻辑尺寸 `(canvasWidthPt, canvasHeightPt, displayScale)` 原样作为 `viewportPoints` 上报。
- **视口就绪启动、投递确认与重连同步冲刷**：
  - 采用同步 `.onGeometryChange(for: CGSize.self)` 测量画布；Stage 模式下仅在 `lastStageViewport != nil` 后才发出 `host.desktop.start`，彻底消灭 `390×844` 冷启动假尺寸。
  - 移除旋转时的 `!keyboardActive` 视口上报锁；在 `focusStageWindow`、`openStageApp`、`openNewStageWindow` 发出前强制调用 `flushPendingStageViewportIfNeeded()` 冲刷 120ms 防抖队列。
  - **严格发送确认与重连补发（iOS & Android）**：`deviceAgentFeatures` 在握手首帧直接声明 `host.desktop.stage.v1`；`updateStageViewport` 与 `flushPendingStageViewportIfNeeded` 仅在底层 `send(...) == true` 时才提交 `lastSentStageViewport` 水位。当折叠屏开合切换 Scene 或网络瞬断恢复（`handleConnectionNegotiated` / `onTransportVerified` / `resumeFromBackground` / `onConnectionReady`）时，自动补发任何尚未确认送达的最新 `viewportPoints`，杜绝因瞬时断流把新视口误标为已发送而滞留在旧比例产生白边。
- **角部摄像头打孔（Corner Punch-Hole）与全高纵向系统栏（Full Vertical Bar）几何分离**：
  - `resolveStageAdaptiveLayout` 对 `ReservedRegion(.occlusion)` 严格区分角部小尺寸打孔（同时贴近顶/底与左/右边且宽高均 `<= min(W, H) * 0.18`）与全高纵向系统栏（`height >= H * 0.28 || height >= width * 2.2`）。角部镜头打孔仅在无纵向栏且位于顶部时做局部顶边避让，绝不向 `1:1` 画布切出整列 `54–64pt` 的伪侧边白条；同时将四周边距收紧至 `2pt` 瓷感窄边（悬浮底栏压缩至 `54pt`）。

### 2.2 多屏 `UIWindowScene` 活跃令牌仲裁与进程级前后台生命周期

1. **`StageOverlayPresentation.shared` 活跃 Scene 令牌（`activeSceneId: ObjectIdentifier?`）**：
   - `StageHostingSceneProbeUIView` 监听 `UIScene.didActivateNotification` / `didMoveToWindow`（仅当 `windowScene.activationState == .foregroundActive` 时认领 `claimActiveScene`）以及 `didEnterBackgroundNotification` / `didDisconnectNotification`（释放 `relinquishActiveScene`）。
   - `ownsActiveStageViewport` 严格要求 `isForegroundVisible && scenePhase == .active && windowScene.activationState == .foregroundActive && activeSceneId == ObjectIdentifier(windowScene)`。外屏与内屏在开合切换时精确交接唯一视口上报权，对外接 4K 显示器与 iPad 台前调度多窗口同样天然自洽。
2. **进程级后台通知**：
   - `OrbisStore` 与 `RemoteDesktopController` 的后台宽限挂起/恢复统一绑定至 `UIApplication.didEnterBackgroundNotification` 与 `UIApplication.willEnterForegroundNotification`，彻底消除双屏设备单屏休眠时的误挂起与定时器竞态。

### 2.3 `iPhone Duo` 姿态 × 方向（`Posture × Orientation`）二维状态与转换矩阵

`iPhone Duo` 的状态不是孤立的三个折叠角，而是 **`3 种铰链姿态 × 2 种物理握持方向 = 6 个稳态单元`** 及任意单元间的双向转换闭环：

| 铰链姿态（`HingeStatus`） | 物理屏幕与握持方向 | 容器尺寸 (`pt @3x`) | 系统纵向栏 / 折痕 (`ReservedRegion`) | `StageChromeMode` 交互壳层 | 上报画布 `viewportPoints` 与实测窗口尺寸 (`pt`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Closed（合盖外屏）** | 外屏竖屏 (`Portrait`) | `466 × 678` | 右侧原生纵向 `.toolbar` + 角部打孔 `occlusion` 非整列分类 | `.systemVerticalToolbar(.trailing)` | 画布 `378 × 644` → 窗口按 `minWidth` 等比满屏 `500 × 852`（比例 `0.5869`，零白边） |
| **Closed（合盖外屏）** | 外屏横屏 (`Landscape`) | `678 × 466` | 右侧原生纵向 `.toolbar` + 角部打孔 `occlusion` 零侧边裁切 | `.systemVerticalToolbar(.trailing)`（支持一键切半屏键盘） | 画布 `590 × 432` → 窗口 `590 × 432`（`1:1` 原生全出血横屏，零左右白边） |
| **Partially Open（半折悬停）** | 横向折痕（笔记本悬停 `Tabletop`） | `669 × 951` | 水平 `division` 折痕将内屏分为上下两半；自动隐藏纵向 `.toolbar` | `.tabletopDeck`（上半屏全宽显示器 + 下半屏 6 行白瓷 ANSI 键盘/触控板 C-Deck） | 画布 `665 × 369` → 窗口按 `375pt` `minHeight` 等比满屏 `675 × 375`（`1.80:1` 全出血） |
| **Partially Open（半折悬停）** | 纵向折痕（书本微折 `Book`） | `951 × 669` | 垂直 `division` 折痕 + 右侧原生纵向 `.toolbar` | `.systemVerticalToolbar(.trailing)`（唤起器自动锚定右半叶 `.trailingLeaf`） | 画布 `863 × 635` → 窗口 `863 × 635`（`1:1` 跨折痕完整桌面画布） |
| **Fully Open（完全展开）** | 内屏横屏 (`Open Landscape`) | `951 × 669` | 右侧原生纵向 `.toolbar` | `.systemVerticalToolbar(.trailing)`（含 `[💻]` 手动半屏 C-Deck 开关） | 画布 `863 × 635` → 窗口 `863 × 635`（`1:1` 原生全出血桌面） |
| **Fully Open（完全展开）** | 内屏竖屏 (`Open Portrait`) | `669 × 951` | `toolbarVerticalEdge == nil` | `.bottomBar`（`54pt` 紧凑居中悬浮底栏，含 `[💻]` 手动半屏 C-Deck 开关） | 画布 `665 × 772` → 窗口 `665 × 772`（`>= 640pt` 免分栏膨胀，`1:1` 原生双栏桌面） |

**状态转换矩阵不变量（Transition Invariants）**：
1. **`Partially Open (Clamshell)` → 旋转 90° → `Partially Open (Book)`（以及反向旋转）**：`foldDivision` 从 `.horizontal` 切换至 `.vertical` 时自动重置 `tabletopDeckCollapsed = false`，`.orbisSystemNavigationBarChrome(visible: showToolbarActions)` 动态恢复系统右侧纵向 `.toolbar`，视口从 `663×368` 无缝重排至 `861×631`。
2. **任意姿态下手动开启半屏键盘（`manualHalfScreenDeck = true`）→ 合盖进入 `Closed Portrait (466×678)`**：`canToggleHalfScreenDeck` 变为 `false` 时自动收起 `manualHalfScreenDeck`，防止半屏键盘遮挡外屏竖屏。
3. **`Closed (466×678 / 678×466)` ↔ `Fully Open (669×951 / 951×669)` ↔ `Partially Open` 任意开合与横竖屏连跳**：外屏与内屏 `UIWindowScene` 通过 `activeSceneId` 原子交接，WebSocket/P2P 会话零重连，远端窗口实时重排。

### 2.4 Host 侧同设备会话继承、无状态 `1:1` 实时探测与右边界扩宽防夹紧

1. **Host `StageController` 同设备新会话无缝继承（`stage-controller.ts`）**：
   - 当同一 `deviceId` 因双屏开合或进程快速恢复发起携带新 `sessionId` 的 `configureStage(stageMode: "stage", viewportPoints)` 时，`isSameDeviceStageOwner` 直接继承当前已挂载的 `activeWindowId` 并立即按新 `viewportPoints` 重排，避免回退至重新枚举前台窗口或遗留上一姿态的 `shownArea` 裁剪框。
2. **macOS `StageWindowManager`**：
   - **移除 `settledSizes` 历史高水位缓存**：每次 `viewport` 变化均直接向目标 `AXWindow` 试探 `1:1` `trialViewportRect`，仅当目标窗口自身 `NSWindow.minSize` 或实时未裁剪控件包络（`stageEffectiveWindowGeometry`）大于视口时，在同一放置周期（`< 1ms` AX IPC）内按 ADR-0139 §4.1 公式等比满屏放大（`factor = max(1, Mw/Vw, Mh/Vh)`），彻底杜绝跨姿态缩不回去的高水位锁定。
   - **重排前静默 `StageObserver` 消除旧视口回写竞态**：`handleConfigure` 在执行 `placeWindowOptimistically` 前先调用 `observer.stop(preservingAxSessionForPid:)` 排空后台 `observerQueue` 的旧视口漂移修正任务，待新视口放置稳定后再重新挂载观察器。
   - **虚拟屏右边界左移预置位与扩宽重试（`movingLeftBeforeGrow`）**：当窗口贴靠 `Orbis Stage` 虚拟屏右缘由窄变宽（例如 `Closed Portrait 500×852` 旋转为 `Closed Landscape 590×432`）时，若在旧 `X` 原地执行 `kAXSizeAttribute`，Chromium / AppKit 会因触碰屏幕右边界直接把宽度硬截断在旧 `500pt`（造成两侧各 `45pt` 竖白边）。`setWindowFrame` 先将窗口左移至 `max(usable.minX, rect.minX - 64)` 并轮询确认位置生效（`<= 45ms` + `8ms` 窗口服务同步），再写入目标 `kAXSizeAttribute`（必要时 `12ms` 后补发一次）并精确吸附至 `rect.origin`，同时在 `stageMeasureUnclippedContentMinWidth` 中过滤 Chromium 异步子树坐标平移滞后产生的伪溢出包络。
   - **窄竖屏分栏保护阈值（`< 640pt`）**：`stageInitialExpandedSplitSeedWidth` 仅对 `< 640pt` 的窄竖屏（直板手机与 `iPhone Duo` 合盖外屏竖屏）做 `1.54×` 双栏保持种子；展开内屏竖屏（`669pt`）与 `iPad` 竖屏（`834pt+`）直接以 `1:1` 原生点数承载多栏。
   - **自捕获防护**：`discoverFrontmostStandardWindow()` 将本机 `com.apple.iphonesimulator` 与 `com.apple.dt.Devices`（`Device Hub`）降为最低回退优先级，避免本机模拟器联调时发生递归镜面自捕获。
3. **Windows `stage_display_win.cpp`**：
   - `chooseOptimalDpiScalePercent` 直接由客户端系统标定倍率推导 `desiredPercent = clamp(clientScale * 100%, 100%, 350%)`（仅对 `isPortrait && rawLogicalW < 480` 的窄屏手机竖屏施加 `~480 epx` 最小对话框宽度保护），使折叠内屏与大屏平板在虚拟屏上获得精确匹配的 `1:1` 逻辑像素空间。

---

## 3. 验证记录

- **单元测试**：
  - macOS Helper 自检：`orbis-desktop-helper --self-test-stage` 覆盖 `466×678`、`951×669`、`945×318`、`834×1194` 视口拟合及 `< 640pt` 分栏种子边界，全部通过。
  - iOS `StageCoreTests`：覆盖 `iPhone Duo` 全部 6 个 `Posture × Orientation` 矩阵单元及跨姿态/跨方向转换序列，全部通过。
  - Android `StageCoreTest`：覆盖 `1:1 dp` 视口上报、`TYPE_HINGE_ANGLE` 半屏悬停与 `flushPendingStageViewportIfNeeded`，全部通过。
- **真机模拟器逐帧像素级审计**：
  - 在 `Orbis iPhone Duo`（iOS 27.1 双屏模拟器，`--display=1` 外屏 + `--display=3` 内屏）与 `Orbis iPad Pro 11` 上连接本机 `OrbisHost.app`，逐态截图检验全部 6 个稳态与横竖屏/开合转换帧，所有姿态均实现 100% 满屏无黑边/白边原生比例显示、清晰 `1:1` 字号、iOS 27.1 原生右侧 Liquid Glass 纵向工具栏及悬停下半屏 6 行白瓷键盘/触控板切换。

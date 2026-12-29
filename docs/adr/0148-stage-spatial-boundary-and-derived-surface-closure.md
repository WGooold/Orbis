# ADR-0148：Stage 空间边界同一律与派生表面拓扑闭包架构（零虚拟屏底座回退方案）

- 日期：2026-12-28
- 状态：Accepted（已于 `fix/stage-spatial-closure` 实现并通过双端原生自检；严守既有虚拟屏物理底座与已验收演进不回退）
- 关联：[ADR-0064](0064-protocol-compatibility.md)、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)、[ADR-0130](0130-remote-desktop-fullscreen-lifecycle-zoom-and-session-resume.md)、[ADR-0139](0139-orbis-stage-core-architecture.md)、[ADR-0141](0141-windows-super-stage-architecture.md)、[ADR-0143](0143-windows-stage-app-menu-resilient-dual-layer-adaptation.md)、[ADR-0146](0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)
- 演进关系：在**完整保留** [ADR-0139](0139-orbis-stage-core-architecture.md) macOS 常驻 `2560×2560` `CGVirtualDisplay`（及 `42c249ae` 跨屏高度解锁与分栏自伸缩）和 [ADR-0141](0141-windows-super-stage-architecture.md) Windows 竖屏常驻 `1.82x` `IddCx` 免热插拔宽背板（`14984929`、`37175e92`、`983c21df`）的前提下，从第一性原理闭合**越界瞬态浮层（二级级联菜单 / 右键菜单 / Popover）**与**同应用派生辅助窗 / 新建窗口**的可见性与可交互性缺口。

---

## 1. Context：从第一性原理审视“一窗一屏（原生模式）”为何会出现不可见派生界面

在真实物理显示器上，任何桌面操作系统与任何第三方 GUI 软件无需专门适配，用户点开任何菜单、二级历史面板、检查器或子窗口都绝不会“打开了却看不见”。这一保证源自桌面图形系统的**两条底层公理**：

1. **公理一：空间边界同一律（`OS 屏幕工作区边界 == 视频采集视口 == 指针输入映射空间`）**
   - 所有桌面 GUI 框架（macOS AppKit `NSMenu`/`NSPopover`、Windows Win32 `TrackPopupMenuEx`、Chromium `views::MenuController`、Electron、Qt、WPF/WinUI、SwiftUI）在弹出菜单、级联子菜单、下拉列表或工具栏气泡时，都会查询当前显示器工作区（macOS `NSScreen.visibleFrame`、Windows `MONITORINFO.rcWork`）作为**硬物理边界**。
   - 一旦浮层向右或向下越过工作区边界，GUI 框架会自动执行**向内翻转（向左/向上展开）或双边夹逼叠放**，确保 100% 像素留在屏幕工作区内。

2. **公理二：派生表面拓扑闭包律（同一交互意图派生的 4 类表面均须可观测、可触达）**
   - 用户在当前窗口触发任意功能入口，在操作系统窗口树中只会演化为 **4 种完备拓扑**：① 页内路由或窗内分栏变化；② 瞬态附属浮层（菜单、二级子菜单、Popover、补全框、扩展气泡）；③ 可交互辅助面板/浮动工具窗（独立历史/书签面板、属性检查器、`window.open` 独立弹窗、无红绿灯自定义对话框）；④ 新建顶层标准窗口（前台抢焦或后台新开）。

### 1.1 双端现网架构的几何盲区拆解

当前 macOS 与 Windows 竖屏 Stage 为了解决性能与多栏布局问题，均采用了**“大虚拟屏物理背板 + 局部 `shownArea`（`sourceRect`）裁剪”**结构，从而在未做工作区围栏或合成树浮层并集时打破了上述两条公理：

- **macOS（`cg_virtual_display`）**：
  1. `StageDisplay` 常驻为 **`2560×2560`**（`@2x` 物理 `5120×5120`），常规竖屏窗口（如 `500×937`）落位于左上角 `(0, topBar)`，`SCStreamConfiguration.sourceRect` 与 `StageInput.mapNormalizedPoint` 严格锁定在 `localShownArea (0, 30, 500, 937)`。
  2. 对手机用户而言，`x = 500` 即屏幕右缘；**但对 macOS 与所有应用而言，`NSScreen.visibleFrame` 右侧仍有 `2060pt`、下方仍有 `1560pt` 的“幽灵空白屏幕”**。当用户在靠近窗口右缘（如 `x ≈ 477` 菜单按钮）展开一级菜单再点开二级级联子菜单（如浏览器「历史记录 ▸」浮层，宽约 `320pt`）时，应用判定 `495 + 320 = 815 << 2560` 未撞屏幕右墙，直接向右渲染在 `x = 495..815` 的 `sourceRect` 裁剪盲区外——**界面已在虚拟屏显存内打开，但既被视频流裁切，又超出 `[0..1000]` 触控映射边界**。
  3. 同时，`StageWindowManager.attachedPanelRect` 仅检查 `AXWindow.AXChildren` / `AXWindows` 中的 `AXSheet` 与 `AXDrawer`，对作为独立 `CGWindow` 存在的弹出菜单（`layer = 101`）、Popover（`layer = 3`）及无边框气泡（`layer = 0`）完全失明；`stageIsStageablePrimaryWindow` 硬编码排除了 `AXFloatingWindow`、`AXSystemFloatingWindow`、`AXUnknown` 与 `< 240×180` 无标准按钮辅助窗；`StageObserver` 对 `kAXWindowCreatedNotification` 仅做 `+45ms` 单拍检查，且当新窗出生在物理屏而物理桌面鼠标存在微颤（`physIdleMs < 600`）时会被防抢焦条件误拦在物理屏上。

- **Windows 竖屏（`win_idd_virtual_display`）**：
  1. 横屏下 `targetPhysW == basePhysW`（`1:1` 满屏），不存在右侧盲区。
  2. **竖屏下**（自 `37175e92` 起），`stage_display_win.cpp` 默认创建 **`1.82 × basePhysW`** 宽的 `IddCx` 虚拟屏，并在 `hideVirtualDisplaySecondaryTaskbars` 中调用 `SystemParametersInfoW(SPI_SETWORKAREA, 0, &fullMon, 0)` 将 `mi.rcWork` 设为整块 `1.82x` 屏幕；而普通窗口仅摆放在左侧 `1.0x` 的 `portraitWork` 切片内，GPU `sourceRect` 也只裁剪左侧 `1.0x`。
  3. 此外，`stage_window_manager_win.cpp` 的 `resolveCanonicalPrimaryShownArea` 在检测到主窗口 `curVis` 与 `portraitWork` 误差 `<= 4px` 时**直接提前返回 `evenWork`**，跳过了 `computePrimaryShownAreaWithPopups`。导致普通窗口在竖屏下遇到右上角二级级联菜单时，应用读取 `mi.rcWork.right`（`1.82x`）同样认为右侧尚有 `0.82x` 空白屏幕而向右展开进裁剪盲区。

---

## 2. 禁止回退的历史演进约束（Hard Non-Regression Guardrails）

**严禁通过“将虚拟屏物理分辨率简单改回 `1:1`”或“每次切窗动态修改 `CGVirtualDisplay` / `IddCx` 物理分辨率”来修补上述盲区**。以下历史提交解决的系统级约束必须作为硬不变量 100% 保留：

| 平台与关联提交 | 既有架构设计 | 若粗暴改回 `1:1` / 动态改物理分辨率将引发的严重回归 |
|---|---|---|
| **Windows `14984929`**<br>采集 PnP 稳态与 DXGI 复用 | 虚拟屏激活期间保持恒定物理分辨率，避免频繁增删 `SudoVDA` 显示器目标 | `SudoVDA` 改物理分辨率需执行 `kIoctlAddDisplay(nextGuid)` + `kIoctlRemoveDisplay(prevGuid)` 硬件级 PnP 热插拔，引发 `400–900ms` 全局 `WM_DISPLAYCHANGE` 拓扑闪烁与 `DXGI_ERROR_ACCESS_LOST` 重建 |
| **Windows `37175e92`**<br>竖屏 `1.82x` 等高宽画布 | 竖屏预置 `1.82x` 物理宽 + `DWMWCP_DONOTROUND` 直角切片，窄窗用左侧 `1.0x`，多栏宽应用零热插拔直铺 `1.82x` | 若锁死 `1:1` 竖屏并靠强降 Per-Monitor DPI（如 `250% -> 125%`）硬塞资源管理器/任务管理器等多栏软件，文字与热区会急剧缩小成不可读的“蚂蚁字” |
| **Windows `983c21df`**<br>`#32770` 模态框零抖动精修 | 已就位模态框跳过冗余 `SetWindowPos`/`InvalidateRect`，两拍补偿 `DWMWA_EXTENDED_FRAME_BOUNDS` 透明边框 | 任何破坏稳态短路或高频改分辨率重排的逻辑都会重新引出混合 DPI 文件选择器抖动与左缘裁切 |
| **macOS `42c249ae`**<br>跨屏拉高解锁与分栏自伸缩 | `2560×2560` 常驻大屏 + 跨屏 `18ms` RunLoop 让出后重设高度 + 叶控件包络测宽 + `AXSplitGroup` 展开/收起自伸缩 + `< 640pt` 窄竖屏分栏种子门控 | AppKit `NSWindow` 会将允许设置的窗口最大宽高钳制在所属 `NSScreen.visibleFrame` 内；若将虚拟屏缩为 `~540×1012` 小屏，会反向锁死跨屏全高拉伸与窗内侧边栏展开，造成“屏小卡死窗、窗小测不出屏宽”的死锁（注：右上锚定在 `2560×2560` 大屏内须配合 `setWindowFrame` 先入屏/移位再设尺寸及 `minWidth` 右对齐修正，确保大最小宽窗口不越出右缘） |
| **macOS `ADR-0139 SC-02`**<br>`< 300ms` 无感热切窗 | 同虚拟屏切窗零显示器重配、零 `SCShareableContent` IPC（整屏 `SCContentFilter` + `updateConfiguration`） | 切窗调用 `CGVirtualDisplay.applySettings:` 会触发 `150–350ms` `WindowServer` 全局显示器重配，向物理主屏所有应用广播 `NSApplicationDidChangeScreenParametersNotification` |
| **macOS `be3ec4d8`**<br>旧窗视野外停靠与跨进程面板 | 切窗期旧窗暂存至虚拟屏视野外隔离角（右上锚定后迁至左下 `(16, 2512)`）防止毛玻璃侧栏透底；整屏捕获天然包含 `openAndSavePanelService` 与 `AutoFill` | 缩为 `1:1` 小屏会丢失屏内视野外停靠区，导致毛玻璃透底或旧窗闪回物理屏 |

---

## 3. Decision：零底座回退的双端空间边界与派生表面全闭包

在不触碰 macOS `2560×2560` 与 Windows 竖屏 `1.82x` 虚拟屏物理底座的前提下，分三层彻底闭合空间边界与派生表面拓扑：

### 3.1 Windows 竖屏：`< 0.5ms` `SPI_SETWORKAREA` 动态工作区围栏 + 弹窗并集解锁

1. **按当前活跃布局动态收放虚拟屏 `mi.rcWork`（零 PnP、零全局广播）**：
   - 保持 `IddCx` 虚拟屏物理分辨率常驻 `1.82x` 不变。
   - 在 `StageDisplayManagerWin` / `executeLayoutUnlocked` 中引入幂等的 `syncVirtualDisplayWorkArea(HMONITOR virtualMon, const StageRect& activeWork)`：
     - 当处于常规单窗（`workNow == portraitWork`）或竖屏上下双窗贴靠（`splitWork == portraitWork`）时，目标工作区设为左侧 `1.0x` 的 `portraitWork`；
     - 当处于宽画布窗口（`workNow == fullWork`）时，目标工作区放开为整块 `1.82x` 的 `fullWork`；
     - 先通过 `GetMonitorInfoW(virtualMon, &mi)` 比对当前 `mi.rcWork`，**仅当任一边偏差 `> 2px` 时**调用 `SystemParametersInfoW(SPI_SETWORKAREA, 0, &targetRc, 0)`（**`fWinIni = 0`，严禁传 `SPIF_SENDCHANGE`**，仅微秒级更新该虚拟 `HMONITOR` 内核 `rcWork`，不向物理主屏广播 `WM_SETTINGCHANGE`，耗时 `< 0.5ms`）。
   - **几何闭包效果**：Chromium（`display.work_area()`）、Win32 原生菜单（`TrackPopupMenuEx`）、Qt（`QScreen::availableGeometry()`）、WPF/WinUI（`WorkArea`）均以 `mi.rcWork` 左右双墙约束所有浮层。即便 `一级菜单宽 (280) + 二级菜单宽 (320) > 1.0x 切片宽 (500)`，撞击 `rcWork.right` 向左翻转后再遇 `rcWork.left`，系统也会自动将二级菜单向内夹逼叠放在 `portraitWork` 内部，100% 可见且可点，画面缩放比 **0 抖动**。

2. **解除 `resolveCanonicalPrimaryShownArea` 弹窗盲跳并补齐菜单事件驱动**：
   - 修正 `stage_window_manager_win.cpp` 中 `resolveCanonicalPrimaryShownArea`：当 `effWork.width < fullMon.width - 4`（即当前仅截取 `1.0x` 子切片而右侧仍有 `0.82x` 物理显存）时，**不得因 `curVis ≈ effWork` 而提前跳过 `computePrimaryShownAreaWithPopups`**；若遇到极少数无视 `rcWork` 只读 `rcMonitor` 的自绘浮层越过 `portraitWork.right`，自动通过 `computePrimaryShownAreaWithPopups` 将 `physShownArea` 临时并入该可见浮层。
   - 在 `stage_observer_win.cpp` 的 STA `SetWinEventHook` 中监听 `EVENT_SYSTEM_MENUPOPUPSTART` 与 `EVENT_SYSTEM_MENUPOPUPEND`（以及既有的同进程 `EVENT_OBJECT_SHOW` / `EVENT_OBJECT_HIDE`），在菜单收起当刻（`40ms` 去抖）触发一次轻量 `shownArea` 复核，确保任何临时扩框在菜单关闭后立即无残留缩回 `portraitWork`。

### 3.2 macOS：右上真墙锚定 + `CGWindowList` 合成树实时越界浮层微并集 + 菜单/交互事件驱动收放

1. **右上真墙锚定（`x = usable.maxX - width, y = usable.minY`）+ 左下停靠区迁移**：
   - 保持 `StageDisplay` 常驻 `2560×2560` 不变，将 `stageFitFrame` 与 `stageFitPortraitWideAwareFrame` 的默认水平落位从左上 `usable.minX` 调整为**右上对齐 `usable.maxX - width`**（若附着 `AXSheet` 存在右侧探出，则按 `rightOverhang` 向左平移以完整容纳在 `usable` 内）。
   - **第一性原理几何收益**：在 LTR 桌面界面中，左侧菜单本身向右（窗内）展开，而最易越界的右上角工具栏菜单（如浏览器 `⋮`、扩展气泡、右侧右键菜单）直接紧贴 `NSScreen.visibleFrame.maxX == 2560` 真实系统屏幕右墙，AppKit / Chromium / Electron 原生自动将其**向左翻转进窗口内部**，90% 以上菜单开闭 `shownArea` 变化为 **0 像素、0 缩放跳变**；即便在 `500pt` 极窄竖屏窗上展开宽达 `~600pt` 的二级级联菜单（如 `⋮ → 历史记录 ▸`），左侧微溢出也仅约 `80–120pt`（视口仅温和微扩 `~15%`，彻底消除左上落位时 `500 -> 815pt` 猛缩画面 `39%` 的突兀感）。
   - **防回归细节**：
     - `setWindowFrame` 跨屏移入时先落位至虚拟屏内安全起点完成 `18ms` `NSScreen` 高度解锁，再设置 `AXSize`，并在应用强制更大 `minWidth` 时按 `usable.maxX - actualWidth` 即时右对齐 `AXPosition`，杜绝大最小宽窗口（`>= 800pt`）因半身探出右缘导致 `stageIsWindowOnVirtualDisplay` 误判；同屏增宽时先左移 `AXPosition` 再扩 `AXSize`，避免中间态撞右墙被截断。
     - 将切窗期 `parkedPrevWindow` 视野外停靠角从右下 `(maxX - 48, maxY - 48)` 迁移至**左下 `(minX + 16, maxY - 48)`**，避免高比例右对齐长窗口（高度 `> 2200pt`）与停靠旧窗发生任何毛玻璃重叠。

2. **分离结构化 `AXSheet` 与瞬态 `CGWindowList` 越界浮层微并集**：
   - 保留 `attachedPanelRect` 对结构化 `AXSheet` / `AXDrawer` 的窗口位置适配，并新增内核共享内存级 **`stageTransientPopupUnionRect`（`CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)`）** 扫描（耗时 `~0.12ms`，常态无跨进程 AX IPC 阻塞）。
   - **严格 Z 序与归属过滤谓词（杜绝幽灵窗与停靠窗误扩框）**：
     1. 按 `CGWindowList` 从前向后（Top-to-Bottom Z-order）遍历，**一旦遇到 `windowNumber == identity.id`（当前主窗口本身）即停止向下扫描 `layer <= 0` 层，绝不把压在主窗口下方的背景窗或历史残窗并入 `shownArea`**；
     2. 窗口归属必须满足：`ownerPID == identity.pid`，或属于正在虚拟屏上服务当前交互的系统配套 UI 进程（`com.apple.appkit.xpc.openAndSavePanelService`、`com.apple.SafariPlatformSupport.Helper`、`com.apple.QuickLookUIService`）；对于 `layer == 0` 的同进程前景窗口，排除已作为独立顶层 `AXStandardWindow` / `AXDialog` 存在的窗口（交由观察器接管切窗而非拼入浮层）；
     3. 可见性与有效尺寸：`alpha > 0.01`，宽高均 `>= 24pt`，且至少 `50%` 宽度落在虚拟屏 `bounds` 内（彻底隔离紧邻 `x = 1920` 交界线的物理屏窗口）；
     4. 排除项：
        - 排除 macOS 为每块显示器生成的顶部菜单栏底条缓冲窗（`rect.minY <= displayBounds.minY + 4 && (rect.maxY <= usable.minY + 6 || rect.width >= displayBounds.width * 0.80)`）；
        - 排除 `layer < 0` 的桌面壁纸/背板层及 `1×1` 占位窗；
        - 排除虚拟屏左下与右下 `parkedPrevWindow` 停靠隔离区；
     5. 空间邻近性：窗口矩形必须与 `activeWindowFrame.insetBy(dx: -640, dy: -480)` 相交。
   - **瞬态浮层零改窗不变量（Zero-Resize & Zero-Jitter Invariant）**：
     - 当菜单或气泡完全落在主窗口 `frame` 内部时，`frame.union(popup) == frame`，`localShownArea` **变化为 0 像素**，不触发 `SCStream.updateConfiguration`、不重建编码器。
     - 当二级级联菜单或底部菜单实际溢出 `frame` 时，**仅扩大 `localShownArea`（`SCStreamConfiguration.sourceRect` 与归一化指针映射区），严禁在瞬态浮层打开期间调用 `setWindowFrame` 缩放/移动底层主窗口或污染 `settledSizes` 缓存**，确保打开中的菜单绝不会因主窗口尺寸变动而失焦自动关闭；菜单收起后 `localShownArea` 立即无残留回弹至 `geom.visible`。

3. **`StageObserver` 增补菜单开闭通知、点击与悬停停顿合成层快检**：
   - 在 `StageObserver.appNotificationNames` 中新增 `kAXMenuOpenedNotification` 与 `kAXMenuClosedNotification`，收到后以 `25ms` 短去抖触发 `scheduleLayoutReflow(delayMs: 25)`。
   - 针对不发标准 `AXMenuOpened` 的自绘浮层（如 Chromium Views 二级子菜单 / Electron / Qt 自定义 Popup），在 `StageObserver.schedulePostInteractionChecks()` 增加 `+65ms` 与 `+220ms` 的轻量 `CGWindowList` 越界核对，并在远端指针悬停移动停止 `+240ms` 后执行一次越界核对（覆盖鼠标悬停展开二级子菜单场景）：仅当越界浮层矩形实际变化时才派发 `stageQueue` 更新 `localShownArea`，完全空闲期保持 **0 轮询**。

### 3.3 双端统一：派生窗口拓扑闭包（辅助浮动面板入栈与新建窗口防漏检）

1. **严格按窗口层级二分「原位浮层」与「接管切窗」**：
   - **瞬态浮层（绝不接管为 `activeWindowId`）**：
     - macOS `CGWindowLayer >= 20`（如 `NSPopUpMenuWindowLevel = 101`、`NSStatusWindowLevel = 25`、`NSToolTip = 103`、输入法候选框）及无焦点的轻量气泡；
     - Windows `#32768` 菜单类、`tooltips_class32`、`IME` 以及带 `WS_EX_NOACTIVATE` 的瞬态下拉层。
     - 此类表面一律保持当前 `activeWindowId` 不变，完全由 §3.1 / §3.2 在同一画面内呈现并直接接收归一化指针命中。
   - **可交互派生辅助窗 / 浮动面板（压入 `modalParentStack` 接管上台）**：
     - macOS：当 `pid == target.pid` 且处于远端交互因果窗口期（`hasRecentRemoteInteraction(withinMs: 6_000)`）时，放宽 `checkFocusChangeInsideVirtualDisplay` 对非标准子角色的硬拦截——只要新获焦窗口属于 `CGWindowLayer ∈ {0, 3, 8}`、可见（`alpha > 0.05`）、尺寸 `>= 160×100`（涵盖 `AXFloatingWindow`、属性检查器如 Finder `显示简介`、独立历史/书签小窗、`window.open` 独立弹窗、无红绿灯自定义设置框），即允许压入 `modalParentStack` 并通过 `adoptFocusedWindowOnStage` 搬上虚拟屏展示；用户关闭该辅助窗后自动从 `modalParentStack` 弹栈恢复原主窗。
     - Windows：保持并对齐同一语义——属于 `primaryPid`（或 `GW_OWNER` / `GA_ROOTOWNER == primaryHwnd`）且实际获取前台焦点、非 `WS_EX_NOACTIVATE` 瞬态工具条的可交互对话框/辅助窗自动入栈接管，关闭后弹回父窗。

2. **新建窗口多拍收敛与物理桌面鼠标微颤免疫**：
   - macOS 将 `kAXWindowCreatedNotification` 的单次 `+45ms` 检查升级为 **`45ms / 180ms / 480ms` 有界三拍收敛**（一旦已接管或确认非目标窗即提前终止），覆盖慢初始化窗口（先创建空壳再填充 `AXSubrole` 与 `CGWindowBounds`）。
   - 修正 `StageObserver.checkFocusChangeInsideVirtualDisplay` 的物理鼠标微颤误拦：当 **`isSameStagedApp && hasRecentRemoteInteraction(withinMs: 3_000)`** 且该窗口为**本次交互后新创建的窗口**（不在交互前已知 `windowIds` 集合内）时，不再因为物理桌面鼠标存在微小的静止震动（`physIdleMs < 600 && !cursorOnVirtual`）而拒绝接管，确保手机端点击“在新窗口打开”或快捷键新建窗口 100% 上台，绝不静默遗落在物理主屏。
   - 若同应用在后台新建了**未抢夺焦点**的标准窗口（如中键/右键“在后台新窗口打开”），保持当前阅读窗口不被强行打断，但立即失效 `StageLauncher` 运行窗口缓存，使底栏应用胶囊与上拉启动器实时反映最新窗口列表。

---

## 4. 协议兼容性（[ADR-0064](0064-protocol-compatibility.md)）

- **`PROTOCOL_VERSION = 19` 与握手能力位零变更**：全部空间边界围栏、越界浮层 `shownArea` 动态收放与派生子窗 `focus_changed` / `layout_updated` 均完全复用既有 `host.desktop.stage.v1` 消息字段（`shownArea`、`activeWindowId`、`eventKind: "layout_updated" | "focus_changed"`）。
- **Android / iOS 零协议改动即可生效**：双端客户端现有的归一化坐标映射（`[0..1000]` ↔ `shownArea`）与 `fitBoth` / `<1.0x` 总览缩放管线在收到更新后的 `shownArea` 与视频帧尺寸后天然对齐，与已发版 `v0.1.36` 及任意新旧端组合 100% 互通。

---

## 5. 模块化代码落点规划

| 平台 / 模块 | 文件路径 | 核心改动职责 |
|---|---|---|
| **Windows 虚拟屏工作区** | `packages/windows-host/src/helper/stage/stage_display_win.cpp`<br>`packages/windows-host/src/helper/stage/stage_win_common.h` | 新增幂等 `syncVirtualDisplayWorkArea(virtualMon, activeWork)`（`SPI_SETWORKAREA`, `fWinIni = 0`），按 `portraitWork (1.0x)` 与 `fullWork (1.82x)` 动态切换 `mi.rcWork`，保持 `1.82x` 物理屏零热插拔 |
| **Windows 窗口与观测器** | `packages/windows-host/src/helper/stage/stage_window_manager_win.cpp`<br>`packages/windows-host/src/helper/stage/stage_observer_win.cpp` | `executeLayoutUnlocked` 同步 `activeWork`；解除 `resolveCanonicalPrimaryShownArea` 在子切片模式下的 `<= 4px` 弹窗并集跳过；`SetWinEventHook` 补充 `EVENT_SYSTEM_MENUPOPUPSTART/END` 收起回弹复核 |
| **macOS 虚拟屏与浮层合成** | `packages/windows-host/macos/stage/StageDisplay.swift`<br>`packages/windows-host/macos/stage/StageWindowManager.swift` | `stageFitFrame` / `stageFitPortraitWideAwareFrame` 右上真墙对齐（`x = usable.maxX - width`）与左下 `parkedPrevWindow`；新增 `stageTransientPopupUnionRect` 前景浮层微并集（仅扩 `localShownArea` 不改主窗 `AXSize`）；放开远端交互期内 `layer 0/3/8` 获焦辅助窗入 `modalParentStack` |
| **macOS 事件观测器** | `packages/windows-host/macos/stage/StageObserver.swift`<br>`packages/windows-host/macos/orbis-desktop-helper.swift` | 注册 `kAXMenuOpenedNotification` / `kAXMenuClosedNotification`；`schedulePostInteractionChecks` 增加 `+65ms/+220ms` 与悬停停顿 `+240ms` 越界快检；`kAXWindowCreated` 升级为 `45/180/480ms` 三拍确认并免疫新窗创建时的物理鼠标微颤 |

---

## 6. Verification（验收与防回归测试矩阵）

| 编号 | 验收场景 | 通过标准 |
|---|---|---|
| `SBC-01` | 右缘二级级联菜单可见可点（macOS & Windows 竖屏） | 竖屏窄窗（如 Chrome `500pt` / `1.0x` 切片）点击右上角 `⋮ → 历史记录 ▸` 等多级子菜单：Windows 下二级菜单受 `mi.rcWork` 右墙约束自动向内翻转/叠放在 `1.0x` 画面内；macOS 下越界二级菜单即时并入 `shownArea` 完整入画且首击精准命中，关闭菜单后立即恢复原视口且主窗口未发生失焦关闭 |
| `SBC-02` | 常态窗内一级菜单零抖动 | 点击未越出主窗口边界的一级下拉菜单、网页内 `<select>` 或居中右键菜单时，macOS 与 Windows 的 `shownArea` 及编码分辨率变化为 **0 像素**，画面无任何缩放闪烁 |
| `SBC-03` | 派生浮动面板 / 检查器入栈闭环 | 在远端交互中打开 `AXFloatingWindow` / 属性检查器（如 Finder `⌘I` 简介）或独立无红绿灯小弹窗时，自动搬上 Stage 接管；关闭后自动从 `modalParentStack` 弹回原主窗 |
| `SBC-04` | 新建窗口多拍接管与防物理屏遗落 | 应用通过菜单、快捷键或链接新建顶层窗口（含慢初始化及桌面鼠标存在微颤场景）在 `<= 500ms` 内稳定接管至 Stage；物理主屏人工操作其他软件仍绝不抢走手机舞台 |
| `SBC-05` | **防回归**：macOS `42c249ae` 跨屏拉高与分栏自伸缩 | Finder 等应用从 `1080p` 物理屏切入竖屏 Stage 仍能完整拉伸至全屏比例高度（`> 1080pt`）；窗内 `AXSplitGroup` 侧栏展开自动撑宽、收起自动缩回；折叠屏/平板（`>= 640pt`）保持 1:1 不误膨胀 |
| `SBC-06` | **防回归**：macOS `< 300ms` 热切窗与停靠防透底 | 常规切窗全程 **0 次** `CGVirtualDisplay.applySettings:` 调用；左下角 `(16, 2512)` 停靠旧窗绝不与右对齐活跃窗重叠，亦绝不被 `CGWindowList` 误并入 `shownArea` |
| `SBC-07` | **防回归**：Windows 零 PnP 热插拔、宽画布与 `#32770` 稳态 | 竖屏在普通窄窗（Chrome/记事本）与宽画布软件（资源管理器）间往返切换 **0 次** `SudoVDA` 显示器插拔、**0 次** `DXGI_ERROR_ACCESS_LOST`；`#32770` 文件打开对话框无抖动、无左缘裁切 |
| `SBC-08` | 原生自检与单测全绿 | macOS `orbis-desktop-helper --self-test-stage`、Windows `orbis-desktop-helper.exe --self-test-stage`、Host `stage-controller.test.ts` 及 `v0.1.36` 协议兼容测试全部通过 |

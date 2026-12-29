# ADR-0147：Stage 单指轻点因果驱动的极简自动软键盘（Tap-Driven Auto Soft Keyboard）

- 日期：2026-12-28
- 状态：Accepted
- 关联：[ADR-0064](0064-protocol-compatibility.md)、[ADR-0139](0139-orbis-stage-core-architecture.md)、[ADR-0141](0141-windows-super-stage-architecture.md)
- 演进关系：在保留 [ADR-0139](0139-orbis-stage-core-architecture.md) §4.6 与 [ADR-0141](0141-windows-super-stage-architecture.md) 零重排本地画布避让（`computeStageImePanY`）及 `fence` 本地组词的基础上，将 `text_focus` 演进为**单指轻点因果驱动的软键盘自动展开/收起与密码框无痕 ASCII 键盘联动**。

---

## Context

在 [ADR-0139](0139-orbis-stage-core-architecture.md) 与 [ADR-0141](0141-windows-super-stage-architecture.md) 落地后，macOS 与 Windows Host 已支持零轮询推送 `host.desktop.stage.event(eventKind: "text_focus")`，Android 与 iOS 客户端也已具备零重排画布垂直避让（`computeStageImePanY`）与 `fence` 本地输入法组词，但移动端软键盘仍需手动点击底栏/侧栏 `[⌨]` 按钮开启。

从第一性原理审视“为什么远程桌面的自动弹键盘极易打扰用户”，根源在于**桌面操作系统与移动操作系统的焦点语义完全倒置**：
- 手机原生应用中，“输入框持有焦点”几乎等价于“用户刚刚点进了输入框”；
- 桌面窗口中，**“窗口几乎永远默认挂着一个输入焦点”**（切换到浏览器默认聚焦地址栏、切换到 IDE 默认聚焦代码区、切换到即时通讯软件默认聚焦底部聊天框、切换联系人在后台自动把焦点塞进右下角输入框）。

若将手机软键盘开关直接绑定到后台 `text_focus.focused` 电平或异步时间窗状态机，会立即引发四类体验破坏：

1. **被动焦点风暴与幽灵重弹**：切换窗口、启动应用或应用内部自动聚焦时，用户仅想浏览画面却被突然弹出的半屏软键盘遮挡；用户手动点 `[⌨⌄]` 收起键盘阅读全屏时，因远端光标仍停留在原输入框内（`focused == true`），后台光标移动或自动补全会诱发键盘反复重弹；反之，因 Host 侧 `lastTextFocusSignature` 去重，收起键盘后用户**再次点击同一个已聚焦输入框**时焦点未变化，不会触发新事件，导致该弹不弹。
2. **Host 侧只读文本误判漏洞**：
   - Windows `stage_observer_win.cpp` 对 `UIA_EditControlTypeId` 与 `UIA_DocumentControlTypeId` 未前置校验只读状态；而 Chromium / Edge / WebView2 的整个只读网页根文档均为 `UIA_DocumentControlTypeId`，点击网页任意段落阅读都会误报 `focused = true`；
   - macOS `StageObserver.swift` 对 `AXTextField` / `AXTextArea` 未校验 `AXEditable` 或 `kAXValueAttribute` / `kAXSelectedTextAttribute` 可写性，点击只读日志框或可选中静态文本也会误报 `focused = true`。
3. **跨区自动聚焦与内嵌按钮误判**：
   - 现代 AI / 即时通讯大输入框（圆角容器内嵌 `[+]`、`[模型]`、`[发送]` 按钮）中，点击内嵌按钮时坐标虽落在大框附近且未夺走输入框焦点，但用户并非要唤起键盘；
   - 点击微信/Slack 左侧会话列表行看消息时，桌面端自动将焦点移入右下角输入框，点击位置与实际聚焦框完全分离；
   - VS Code（Monaco）、在线 Canvas 文档、Web 终端使用 `1×1` 像素隐藏 `<textarea>` 承接输入法，单纯计算聚焦控件矩形无法命中画布点击。
4. **桌面密码框与手机中文组词冲突**：点击桌面密码框时，手机隐藏输入代理维持常规输入类型，导致手机中文/预测输入法弹出拼音候选框拦截密码字符并可能污染用户本地词库。

---

## Decision

确立一条第一性原理公理：**手机软键盘不是“桌面焦点监听器”，而是「用户单指轻点画布这一动作的直接结果」**。后台焦点事件流只负责键盘打开期间的光标高度跟随，软键盘的自动开合**仅由画布上的干净左键轻点结算驱动**，客户端不引入任何防抖定时器、意图时间窗或焦点锁存状态机。

### 1. 事件职责分离：被动光标跟随 vs. 轻点因果结算

1. **被动 `text_focus` 事件（`tapTriggered` 缺省或 `false`）**：
   - 由 `AXObserver` / `WinEventHook` 在焦点或光标选区变化时按既有 `50ms` 去抖触发，保留 `lastTextFocusSignature` 去重。
   - 移动端仅用其更新 `stageTextFocus`（驱动键盘已开启时的换行/光标移动 `imePanY` 实时避让与 `secure` 键盘态切换），**绝不触发软键盘展开或收起**。

2. **轻点结算 `text_focus` 事件（`tapTriggered: true`）**：
   - 仅当 Host 在 `stage` 模式下收到并注入客户端发来的**干净左键点击**（`kind === "mouse"`，`action === "click" || action === "double_click"`，`(button ?? "left") === "left"`；天然排除单指滑动滚动、双指缩放、长按拖拽选词、右键/中键、启动器与菜单操作）后，延迟 `~55ms`（连续快速点击自动合并取最后一次落点）对目标窗口执行一次确定性焦点与落点评估。
   - `tapTriggered: true` 结算事件**不受 `lastTextFocusSignature` 去重抑制**，每次干净轻点必向客户端回传一次明确结算，从根源上消除“手动收起键盘后再点同一已聚焦输入框不弹”的死角。

### 2. Host 侧：前置可写性严审与三步框内命中（`< 1ms`，零应用白名单）

#### 2.1 前置可写性严审（`focused` 与 `secure`）

- **macOS（`StageObserver.swift` & `StageInput.swift`）**：
  0. **基于能力探测与结构探针的惰性语义树托管（`StageAxSessionManager`，零 Bundle ID 白名单）**：优先探测 `AXManualAccessibility` 可写性（Electron 系引擎轻量激活）；若不支持（`-25205`），对当前 Stage 窗口内容区做结构探针——仅当检测到未展开的惰性视口容器（如 Chromium `RenderWidgetHostViewCocoa` 的 `0` 子节点 `AXScrollArea` 或 Gecko 仅含标题栏按钮的 `AXWindow`，绝不触碰已就绪的原生 AppKit 应用）时，按 `(pid, p_starttime)` 进程身份账本（崩溃安全持久化于 `~/.orbis/tmp/stage-ax-sessions.json`）置位一次 `AXEnhancedUserInterface = true`，并在切离该进程、退出 Stage 或异常重启恢复时对称归还 `false`。
  1. **容器焦点递归解包（`stageUnwrapFocusedLeafElement`）**：当 `app.kAXFocusedUIElement` 返回外层 `AXWebArea`（Safari / WKWebView / 嵌套 `<iframe>`）时，沿内部 `kAXFocusedUIElement` 与 `AXSelectedTextMarkerRange` → `AXUIElementForTextMarker` 递归下钻（上限 4 层）至真实叶节点。
  2. 若 `isAxElementOrAncestorSecure(elem) == true`：判定 `focused = true, secure = true`（严禁读取 `kAXValueAttribute` 文本内容）；对已判定可编辑的目标，若前台进程触发系统级 `IsSecureEventInputEnabled() == true`（覆盖网页密码框、终端 `sudo`/`ssh` 密码与自绘安全框），同步升级 `secure = true`。
  3. 若显式暴露 `AXEditable == false` 或 `AXEnabled == false`：直接判定只读（`focused = false`）；
  4. 若显式暴露 `AXEditable == true`，或持有非空 WebKit/Blink 富文本祖先 `AXHighestEditableAncestor` / `AXEditableAncestor`（覆盖不暴露 `"AXEditable"` 的 `<div contenteditable>` 富文本与 DOM 输入框）：判定可写（`focused = true`），并以 `AXHighestEditableAncestor` 作为框内命中包络、以 `AXSelectedTextMarkerRange` → `AXBoundsForTextMarkerRange`（过滤离线假坐标）提取精确光标高度；同时 `StageInput` 对 DOM 节点跳过异步 IPC 读回的 `AXValue` 拼接、直走 HID Unicode 键入以避免重字；
  5. 对标准文本角色（`AXTextField`、`AXTextArea`、`AXSearchField`、`AXComboBox`）：须满足 `AXUIElementIsAttributeSettable(elem, kAXValueAttribute)` 或 `AXUIElementIsAttributeSettable(elem, kAXSelectedTextAttribute)` 为真（彻底排除只读 `NSTextView` 日志框），或为挂载活跃控制伪终端（`pty` 子进程 `e_tdev != NODEV`）的原生 `AXTextArea` / GPU 自绘终端画布视图；
  6. **有界轻点因果事务（Bounded Tap Transaction）**：单次干净左键轻点建立有界因果窗口（热态 `260ms` + 首次惰性树冷唤醒尾帧复核，任何后续点击/滚动/按键立即作废），`+55ms` 命中即刻弹起；跨进程渲染器异步到达的 `kAXFocusedUIElementChanged` 仍须拿当时的 `clickGlobalPoint` 通过三步框内命中校验方可补发 `tapTriggered: true`，零被动乱弹。

- **Windows（`stage_observer_win.cpp`）**：
  1. 若 `IUIAutomationElement::CurrentIsPassword == TRUE`：判定 `focused = true, secure = true`；
  2. **前置只读否决**：查询 `IUIAutomationValuePattern::CurrentIsReadOnly`（若为 `TRUE` 直接否决）及关联原生 `HWND` 的 `ES_READONLY` 样式位（若置位且属经典 `Edit`/`RichEdit` 直接否决）；
  3. `UIA_EditControlTypeId`：通过前置只读否决后判定可写；
  4. `UIA_DocumentControlTypeId`：**严禁无条件判定可写**；仅当同时满足以下至少一项可编辑证据时判定可写，从而彻底排除 Chromium / Edge / WebView2 的只读网页根文档：
     - 持有 `ValuePattern` 且 `CurrentIsReadOnly == FALSE`；
     - 实现 `IUIAutomationTextEditPattern`（`UIA_TextEditPatternId`）；
     - `IUIAutomationTextPattern2::GetCaretRange(&isActive, ...)` 返回 `isActive == TRUE` 且具有有效光标包围盒；
     - 目标线程 `GetGUIThreadInfo` 存在非只读窗口的活跃 `hwndCaret`（或目标窗口属于拥有活跃控制台会话的终端宿主）。

#### 2.2 三步框内命中（`tapHitEditable`）

仅当 `focused == true` 时，对本次点击落点 `clickPt`（及其注入瞬间采样的鼠标光标形状 `cursorAtClickIsIBeam`）按顺序执行三步判定：

1. **第 1 步：脚下非文本交互控件一票否决（Hit-Test）**
   调用 `AXUIElementCopyElementAtPosition`（macOS）或 `IUIAutomation::ElementFromPoint`（Windows）检查 `clickPt` 最顶层命中节点（及其近邻按钮祖先）：若该节点不是当前聚焦文本元素自身，且属于显式非文本交互控件（`Button`、`PopUpButton`、`MenuButton`、`MenuItem`、`TabItem`、`CheckBox`、`RadioButton`、`ScrollBar`、`Slider`、`SplitButton`、`Hyperlink`、`TreeItem`），直接返回 `tapHitEditable = false`。此步确保点击聊天大框内嵌的 `[+]`、`[发送]`、`[模型]` 按钮或侧边栏树节点时绝不误弹。

2. **第 2 步：常规尺寸输入框（`focusBounds` 宽高均 `> 8pt`）直接比对矩形**
   若当前聚焦文本元素具有正常几何尺寸（且并非整窗级纯伪终端宿主回退），直接检查 `clickPt` 是否落在外扩 `8pt`（Windows 按屏幕物理 DPI 等比换算）手指容差的 `focusBounds` 内：在框内则 `tapHitEditable = true`，在框外则 `tapHitEditable = false`（拦截“点击微信左侧联系人看消息、焦点却自动跳到右下角聊天框”的跨区误弹）。

3. **第 3 步：微缩隐藏代理框 / 伪终端画布（`focusBounds` 缺失或宽高 `<= 8pt`，如 VS Code Monaco、飞书/Google 在线文档、Web 终端的 `1×1` 隐藏 `<textarea>`，以及伪终端视图）**
   因真实编辑画布由自绘层承载，改验点击位置的诚实视觉/插入点信号：若点击位置采样到的系统光标为 **`I` 字文本光标（`ibeam` / `IDC_IBEAM`）**（Windows 在 `preservePhysCursor` 恢复物理屏光标前即时采样 `GetCursorInfo` / 窗口类光标），或文本插入点 `caretRect` 落在 `clickPt` 邻域内（或目标为通过第 1 步按钮否决后的伪终端内容区），则判定 `tapHitEditable = true`，否则为 `false`。

### 3. 精简协议契约（`@orbis/protocol`）

保持 `PROTOCOL_VERSION = 19` 与 `HOST_FEATURE_DESKTOP_STAGE = "host.desktop.stage.v1"` 不变，不新增任何消息类型，仅在既有 `HostDesktopStageEventMessageSchema`（`eventKind: "text_focus"`）上新增 3 个可选布尔字段，并由 `StageController` 原样透传：

```ts
focused: z.boolean().optional(),
caretNormRect: RemoteDesktopStageNormRectSchema.optional(),
secure: z.boolean().optional(),
tapTriggered: z.boolean().optional(),
tapHitEditable: z.boolean().optional(),
```

**兼容性核验（[ADR-0064](0064-protocol-compatibility.md)）**：
- 已发版 `v0.1.36` 未协商 `host.desktop.stage.v1`，Host 不向其发送任何 `host.desktop.stage.event`；
- 未携带 `tapTriggered` 的被动事件或旧实现报文在客户端按 `tapTriggered = false` 处理，完全兼容不报错。

### 4. 移动端（Android & iOS）：单布尔值极简控制与无痕密码键盘联动

1. **单布尔值状态模型（`manualKeyboardOpen: Bool`）**：
   - 用户点击底栏/侧栏 `[⌨]` 按钮展开键盘时，置 `manualKeyboardOpen = true`；
   - 用户点击收起键 `[⌨⌄]`、系统返回手势/下滑收起键盘、打开启动器/菜单/更多面板或切离 Stage 页时，置 `manualKeyboardOpen = false`。

2. **收到 `tapTriggered == true` 的 `text_focus` 结算（仅在 Stage 前台可见、`controlEnabled == true` 且启动器与浮层均关闭时生效）**：
   - **`tapHitEditable == true`**：自动展开软键盘（若此前未开启则 `manualKeyboardOpen = false`；若当前画布处于宽窗 `< 1.0x` 整窗总览缩放态，同步复位至 `1:1` 缩放以看清输入焦点），`imePanY` 零重排同频平滑避让；
   - **`focused == false && !manualKeyboardOpen`**：点击后远端已无可写输入框聚焦，自动平滑收起自动弹出的软键盘（用户手点 `[⌨]` 强开的 `manualKeyboardOpen == true` 键盘永不自动关闭，保留给纯自绘场景或快捷键盲打兜底）；
   - **`focused == true && tapHitEditable == false`**：保持现状不动（例如聊天打字后点框外「发送」按钮，焦点仍留在输入框内，已开启的键盘保持不收、可连续发送下一句；反之若键盘原本关闭，点左侧会话列表导致焦点自动跳入底部输入框，键盘保持不弹）。

3. **桌面密码框自动切换手机无痕纯 ASCII 键盘（`secure == true`）**：
   - 当 `stageTextFocus.secure == true` 时：
     - **iOS（`StageDirectImeProxy`）**：切换 `keyboardType = .asciiCapable`、`autocorrectionType = .no`，清空本地 `StageTextComposition` 缓冲并调用 `reloadInputViews()` 原地刷新键盘布局，零收起弹跳；
     - **Android（`StageDirectImeView`）**：`EditorInfo.inputType` 切换为 `TYPE_CLASS_TEXT | TYPE_TEXT_VARIATION_VISIBLE_PASSWORD | TYPE_TEXT_FLAG_NO_SUGGESTIONS`（关闭拼音候选与词库记忆且不触发系统录屏黑屏标志），清空本地组词缓冲并通过 `InputMethodManager.restartInput` 原地刷新；
   - 当焦点离开密码框（`secure == false`）时，原地平滑恢复常规多语种输入法。

---

## 交互真值表

| 用户动作 | `focused` | `tapHitEditable` | 软键盘响应 |
| --- | --- | --- | --- |
| 启动器切窗 / 打开 Chrome / 弹窗自动出现 | `true`（被动） | —（`tapTriggered=false`） | **不动**（零被动乱弹） |
| 单指滑动滚网页、双指缩放、长按选词、右键点击 | 任意 | —（非左键轻点） | **不动** |
| 轻点只读网页正文 / Finder 只读信息框 | `false`（只读过滤） | `false` | **不弹**（若原本为自动弹出则**自动收起**） |
| 轻点微信左侧联系人行看消息（应用自动聚焦右下角输入框） | `true` | `false`（坐标不在右下角框内） | **不弹** |
| 轻点聊天框内嵌的 `[+]` / `[发送]` 按钮 | `true` | `false`（第 1 步按钮否决） | 原本关则**不弹**；原本开则**保持开启**继续聊 |
| 轻点搜索框 / 聊天输入框 / VS Code 代码画布 / 终端画布 | `true` | `true` | **立即展开** + `imePanY` 零重排同频避让 |
| 轻点系统或网页密码输入框 | `true` (`secure=true`) | `true` | **立即展开纯英文无候选键盘**（零拼音抢词） |
| 点 `[⌨⌄]` 手动收起后浏览代码，随后**再次轻点同一输入框** | `true` | `true`（`tapTriggered` 不被去重吞没） | 收起期间**绝不重弹**；再点**立即重开** |
| 自动展开后轻点网页空白处 / 切换浏览器标签页 | `false` | `false` | **自动收起**，归还全屏视野 |
| 手点 `[⌨]` 按钮强开键盘后，在画布任意位置点击 | `false` | `false` | **保持开启**（`manualKeyboardOpen` 豁免） |

---

## 代码指针（实施范围）

- **协议契约**：`packages/protocol/src/remote-desktop-stage.ts`、`packages/protocol/src/remote-desktop.test.ts`
- **Host 事件透传**：`packages/host/src/stage/stage-controller.ts`、`packages/host/src/stage/stage-controller.test.ts`
- **macOS Helper**：`packages/windows-host/macos/orbis-desktop-helper.swift`、`packages/windows-host/macos/stage/StageObserver.swift`、`packages/windows-host/macos/stage/StageCursor.swift`、`scripts/test_macos_stage_host.py`
- **Windows Helper**：`packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`、`packages/windows-host/src/helper/stage/stage_win_common.h`、`packages/windows-host/src/helper/stage/stage_observer_win.cpp`
- **iOS 客户端**：`ios/Orbis/Orbis/StageModels.swift`、`ios/Orbis/Orbis/RemoteDesktop.swift`、`ios/Orbis/Orbis/StageTextComposition.swift`、`ios/Orbis/Orbis/StageWorkspaceView.swift`、`ios/Orbis/Tests/StageCoreTests.swift`
- **Android 客户端**：`android/app/src/main/java/com/orbising/orbis/StageModels.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt`、`android/app/src/main/java/com/orbising/orbis/StageWorkspace.kt`、`android/app/src/test/java/com/orbising/orbis/StageCoreTest.kt`

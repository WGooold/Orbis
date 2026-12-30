# ADR-0104：桌面端后台常驻内存收敛与托盘资源占用菜单

- 日期：2026-12-02
- 状态：Implemented（已实现并通过本机自动验证；未部署；待用户验收与 Windows / Linux 实机验证）
- 关联：[ADR-0042](0042-bounded-shadow-bitmaps.md)（柔影角块图集缓存）、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)（UI 视觉与动效基线）、[ADR-0064](0064-protocol-compatibility.md)（协议兼容与能力边界）、[ADR-0069](0069-session-catalog-and-bounded-history-loading.md)（会话目录与有界历史加载）、[ADR-0075](0075-host-confirmed-exit-and-update.md)（Host 确认退出与收尾）、[ADR-0078](0078-linux-desktop-host.md)（Linux 桌面 Host 适配）、[ADR-0091](0091-opencode-shared-service-integration.md)（OpenCode 共享服务接入）、[ADR-0096](0096-codex-desktop-launcher-supervision.md)（Codex 桌面端附着监管）、[ADR-0099](0099-antigravity-cli-acp-integration.md)（Antigravity CLI ACP 接入）

## 决策摘要

桌面 Host（macOS / Windows / Linux）作为长期后台常驻进程，通过四层协同机制收敛空闲与高负载运行时的内存占用，并在系统托盘右键菜单内提供零窗口开销的资源占用概览与直达入口：

1. **窗口按需驻留**：隐藏至系统托盘时销毁 `QQuickWindow` 与 SceneGraph 渲染树，释放离屏纹理、QML 组件缓存与分配器空闲页；重新唤起时按屏幕可见域、最大化状态、当前页签与进行中模态状态无损重建。
2. **渲染纹理有界化**：桌面 `NeuSurface` 改为与控件尺寸解耦的柔影九宫格规范图集缓存，QML 矢量图标限定像素栅格尺寸且移除逐实例 `Canvas` 帧缓冲。
3. **Node 核心堆隔离与流式解析**：桥接子进程通过进程级命令行参数设置合理 V8 老生代上限，绝不污染传给业务子进程的 `NODE_OPTIONS`；Claude / Pi / Codex 会话目录与转录文件改为定长缓冲流式读取与元数据缓存，超长单行跳过时保留消息父子锚点链。
4. **托盘资源菜单（`TrayResourceMenu`）**：主窗口卸载期间仍可通过托盘悬停提示与右键子菜单查看受管总计、Host 三段拆分、Agent 会话与服务、终端与孤儿进程、系统内存及活跃工作区排行，并支持一键刷新或直达「资源」管理页。

## 场景与架构契约

| 场景 ID | 行为契约 |
| --- | --- |
| HOST-MEM-01 | 具备系统托盘且未处于退出 / 更新收尾（`ADR-0075`）期间，关闭主窗口进入托盘时保存当前几何位置、最大化状态与页签索引，延迟一个事件循环销毁根 `QQuickWindow`，回收 QML 组件缓存、JS 堆、`NeuSurface` 柔影缓存与平台分配器空闲页；唤起时重建窗口并恢复完整界面与模态上下文。 |
| HOST-MEM-02 | `NeuSurface` 按材质参数生成最小规范圆角柔影图集并九宫格拼贴，全局 LRU 上限 64 项；`ActionButton`、`AgentLatch`、`StatusDot` 移除逐实例 `Canvas` 离屏纹理；`AgentMark` 与 `SymbolIcon` 按逻辑尺寸 × DPR 限定解码栅格，同时保持 `source` 常驻绑定以确保未曝光组件与页签切换不闪烁、不置空。 |
| HOST-MEM-03 | `HostController` 仅在环境变量 `NODE_OPTIONS` 未显式指定 `--max-old-space-size` 或 `--max_old_space_size` 时，向自身桥接 Node 进程参数传入 `--max-old-space-size=2048`（适配多后端、Orbis Bot、Gemini MCP/Web 与用量索引同驻的单进程边界），不注入可继承环境变量；桥接连续崩溃熔断计数 `m_crashes` 仅拦截短周期连续崩溃循环，桥接核心持续健康就绪满 `60s` 后自动归零以恢复跨天自愈能力；`ClaudeTranscriptReader` 在原始 UTF-8 字节层执行 `0x0A` 分帧与 `128 MiB` 严格字节上限，跳过超长单行时不构造整行字符串，通过共用轻量级 $O(N)$ 顶层标量流式扫描器（`OversizedJsonObjectScanner`）校验括号闭合与结构合法性并提取 `uuid -> parentUuid` 锚点。 |
| HOST-MEM-04 | `@orbis/protocol` 工具摘要生成强制物化独立 UTF-8 字符串（`ignoreBOM: true` 保留应用层合法开头 `U+FEFF`）并在源解析层保留真实 `originalBytes` / `omitted` 元数据，彻底切断 V8 `SlicedString` 对巨型原始 JSONL 行的父串引用；`ClaudeTranscriptProjection` 内存中仅保留有界标量工具入参（优先摘要键 `1 KiB` UTF-8 + 原始字节数记录、普通标量键 `256` 字符）与 `2 KiB` 结果预览（完整载荷由 `ClaudeSessionHistory` 按需流式读盘）；`AgyDesktopTranscriptReader` 在原始字节流上维护 `64 MiB` 单行预算、$O(1)$ 首尾 `8 KiB` 边界锚点增量校验（保证常规尾部追加为 $O(\Delta)$ 零历史重读）、一致的字节 0 文件级 UTF-8 BOM 解码契约、原子投影提交事务、共用 `OversizedJsonObjectScanner` 超长步骤结构占位及每条步骤的精确磁盘字节区间 `(byteOffset, byteLength, trailingDelimiter, lineSha256)`（按需读取单行校验不匹配时触发 `markPrefixDirty` 全量重扫自愈），移动端按需读取工具详情时先经双槽代次合并（`active + next-gen`）且强校验同步成败的来源新鲜度屏障对账文件变更，再按已提交字节区间 $O(1)$ 定位读取、全链路校验步骤修订号与文件身份，对同修订并发首次展开实行带消费者引用计数、区分取消因果（用户取消 vs 版本替代重试 vs 会话停止）与总在途预算约束的单飞填充共享，未提交水合退出时按 `(locator, contentEpoch)` 原子回滚 `ToolContentStore` 暂存分片（`ToolContentStore.discard`），并按 `(requestId, revisionToken)` 隔离内部版本切换重试幂等键；`claude-catalog`、`sessions`（Pi 头缓存上限 1024）与 `codex-runtime`（rollout 摘要缓存上限 2048）统一采用定长暂存缓冲与 `(mtimeMs, ctimeMs, size)` 校验缓存；补齐 `Codex Desktop` 代理、`OpenCode` 与 `Antigravity ACP` 的进程 PID 归因。 |
| HOST-TRAY-RES-01 | 托盘菜单在「打开 Orbis」下方挂载「资源占用」子菜单并同步更新托盘悬停提示；仅在菜单展开期间按 `2000ms` 节流刷新快照，收起后零后台轮询；兼容 macOS `NSStatusItem`、Windows Win32 托盘菜单与 Linux `StatusNotifierItem` / `DBusMenu`。 |

### 1. 托盘隐藏时卸载主窗口与跨平台恢复守护（HOST-MEM-01）

1. **卸载与内存归还流水线**：
   - 当 `Main.qml` 触发 `hideToTrayRequested`（且 `exitBusy` / `exitReady` 为假）时，`main.cpp` 记录 `WindowGeometry`、`WindowMaximized` 与 `currentPage`，随后在下一轮事件循环销毁 `QQuickWindow`（释放 Metal / D3D11 / OpenGL 交换链、深度模板缓冲与 SceneGraph 纹理图集）。
   - 紧接执行 `engine.trimComponentCache()`、`engine.clearComponentCache()`、`engine.collectGarbage()` 与 `NeuSurface::clearCaches()`。
   - 按平台归还分配器空闲页：macOS 调用 `macReleaseFreeMemory()`（`malloc_zone_pressure_relief(nullptr, 0)`）；Linux（glibc）调用 `malloc_trim(0)`；Windows 依托 `QQuickWindow` 销毁释放 D3D11 渲染目标与工作集页面。
2. **多显示器与窗口状态恢复守护**：
   - **拔屏离屏防护（`ensureVisibleGeometry`）**：窗口隐藏在托盘期间若外接显示器被拔除或分辨率改变，重建时校验保存的矩形与当前任一 `QGuiApplication::screens()` 的 `availableGeometry` 至少存在 `120×80` 像素交集；若不满足则自动居中回落至主屏幕可用区并限制宽高不越界，杜绝窗口重建到屏幕外导致用户无法操作。
   - **最大化与无闪烁恢复**：持久化并恢复 `showMaximized()` 状态；通过初始属性传入 `initialPage` 与 `restoringState: true`，跳过首次启动时的入场平移动效。
   - **进行中模态状态对账（`syncModalHostState`）**：窗口在 `Component.onCompleted` 时立即同步 `HostController` 的 `pairingPayload` 与 `exitBusy` / `exitFailureMessage`，若后台存在未结束的配对二维码或退出收尾提示，重建窗口后自动恢复对应 `SoftDialog`。
   - **macOS Dock 重开线程安全**：`macInstallReopenHandler` 处理 `kAEReopenApplication` 事件时通过 `QTimer::singleShot(0, qApp, ...)` 排队回 Qt 主事件循环，避免在 AppleEvent 回调栈内重入创建 QML 引擎对象。

### 2. 新拟物柔影九宫格图集与 QML 离屏纹理有界化（HOST-MEM-02）

1. **桌面 `NeuSurface` 九宫格规范图集（对齐移动端 `ADR-0042`）**：
   - 高斯柔影对直边具有平移不变性。当控件宽高均不小于圆角与模糊外扩跨度加中心区（`kMinNinePatchCenterPx = 8`）时，`NeuSurface` 不再为每个卡片的实际像素尺寸分配全幅离屏 `QImage` 与 `QSGTexture`，而是按 `(radius, offset, sigma, color, opacity, inset, dpr)` 生成最小规范圆角方块阴影图集，存入进程级线程安全 LRU 缓存（`kMaxCachedCanonicalShadows = 64`），并在 SceneGraph 中以九宫格 `QSGImageNode` 拼贴四角与四边。
   - 超小圆点或异常超大尺寸（单图超过 `8M` 像素守护上限）安全回退或裁剪，视觉与 `ADR-0051` 新拟物柔影保持一致；隐藏至托盘时通过 `NeuSurface::clearCaches()` 主动清空静态图集缓存。
2. **QML 矢量与控件纹理收敛**：
   - `ActionButton.qml`、`AgentLatch.qml` 与 `StatusDot.qml` 将原先每个按钮 / 状态点实例独立持有的 `Canvas`（各自占用 GPU FBO / CPU 后备位图）替换为轻量级矢量符号与基础图元组合。
   - `AgentMark.qml` 与 `SymbolIcon.qml` 将 `sourceSize` 绑定至控件逻辑尺寸 × `Screen.devicePixelRatio`（下限 `16px`），消除大尺寸 SVG 默认栅格化开销；同时保持 `source` URL 无条件常驻绑定（不在 `visible: false` 时清空 URL），避免未挂载窗口 / 离屏测试态陷入 `Image.Null` 以及页签切换时的异步重解码闪烁。
   - `Main.qml` 与 `ExtensionsPane.qml` 对非当前可见页签 / 分栏的动态列表 `Repeater` 按可见性门控，避免后台预实例化隐藏卡片树。

### 3. Node 核心堆边界隔离与流式会话读取（HOST-MEM-03 / HOST-MEM-04）

1. **桥接进程专属堆上限、零子进程环境污染与连续崩溃熔断归零**：
   - `HostController::configureBridge()` 仅在宿主环境 `NODE_OPTIONS` 未包含 `--max-old-space-size` 与 `--max_old_space_size` 时，通过 `m_bridge.setArguments({ "--max-old-space-size=2048", entry })` 为桌面桥接 Node 进程单独设定 `2048 MiB` 老生代上限，匹配多编码后端、Orbis Bot、Gemini MCP/Web 与 SQLite 用量索引同进程常驻的工作集边界。
   - 严禁向 `QProcessEnvironment` 写入 `NODE_OPTIONS`，确保由 `ProcessSpawner`、`AcpClient`、终端及各编码 Agent（Claude Code、Pi、Codex、MCP Server、用户前端构建与测试进程）派生的子 Node 进程保持原生默认堆空间，避免子进程因继承自定义堆上限而发生异常。
   - `m_crashes` 定位为短周期连续崩溃熔断器（`<= 3` 次指数退避重启）：当桥接进程完成 `initialize` 并持续健康运行满 `60s`（`kBridgeHealthyResetTicks = 60`）后自动重置 `m_crashes = 0`，防止跨天长跑中的偶发单次退出永久耗尽自愈额度。
2. **V8 `SlicedString` 父串解耦与有界内存投影（对齐 `ADR-0045`）**：
   - `@orbis/protocol` 的 `utf8Prefix` 使用 `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })` 对所有摘要文本（含未达字节上限的子串切片）统一经 UTF-8 编解码物化为独立 V8 `SeqString`（无损保留应用层开头 `U+FEFF`），杜绝 `.slice()` 产生的 `SlicedString` / `ConsString` 在老生代中隐式钉死数十 MiB 的原始工具输出或 JSONL 行；同时 `toolSummaryText` 与 `createToolSummary` 支持在适配器解析源头一次性固定真实 `originalBytes` 与 `omitted` 标量事实，无需驻留完整原文即可保证移动端省略提示精确一致。
   - `ClaudeTranscriptReader` 在 `256 KiB` 原始字节流上按 `0x0A` 分帧并强制执行 `128 MiB` 真实 UTF-8 单行字节预算（统一约束单块完整行与跨块行），跨块行在读取各 `256 KiB` 分块时增量推进共用轻量级 $O(N)$ 顶层标量扫描器 `OversizedJsonObjectScanner`（无越界同步回放），超限时绝不构造完整字符串或进入 `JSON.parse`，且仅在根 JSON 对象括号平衡完整闭合且无尾部垃圾字节时提取并桥接 `uuid -> parentUuid` 锚点；`ClaudeTranscriptProjection` 内存条目将工具入参压缩为有界标量字段（优先摘要键 `1 KiB` UTF-8 前缀并记录原始字节数、普通标量键 `256` 字符）、`toolResult` 预览收敛至 `2 KiB` 独立字符串（`!` 终端 `bashExecution` 输出保留 `64 KiB` 独立字符串上限），完整入参和输出继续由 `ClaudeSessionHistory` 从磁盘流式读取。
   - `AgyDesktopTranscriptReader` 在 `256 KiB` 原始字节流上执行 `0x0A` 分帧与 `64 MiB` 单行字节预算（跨块复用 `OversizedJsonObjectScanner`，在投影、扫描与按需 Span 重读三处共享统一的字节 0 文件级 UTF-8 BOM 与 RFC 8259 外层空白剥离契约，仅对完整闭合的合法 JSON 对象按数值 `step_index` 或顺序索引建立 `oversizedSkipped` 结构占位，确保后续 `GENERIC` 工具结果绝不错位配对且残缺损坏行绝不覆盖已有合法步骤），在文件增量推进时通过 $O(1)$ 首尾 `8 KiB` 边界锚点（最多 `16 KiB` 定点读取，零历史前缀重扫）识别 `O_TRUNC` 覆写并以原子提交单元推进文件游标与缓存投影，同时为每条已提交步骤记录精确磁盘区间 `(dev, ino, byteOffset, byteLength, trailingDelimiter, lineSha256)`；移动端按需查看工具详情时，`AgyDesktopRuntime.#readToolContent` 先经双槽代次合并（`active + queued` 两代定界、背景轮询按会话非阻塞跳过在途同步）且显式返回同步确认布尔值的 `#syncTranscript` 新鲜度屏障对齐最新磁盘状态（同步失败立即返回 `content_unavailable`，绝不降级返回热缓存旧版本），再由 `readAgyDesktopToolPartFromTranscript` 按字节区间 $O(1)$ 直达读取并校验定界符与 `lineSha256`（若单行哈希失配立即触发 `markPrefixDirty()` 全量重扫自愈），在读盘、写入 `ToolContentStore` 与分页返回全过程强校验当前步骤修订号（内部版本切换自动重试使用 `(requestId, revisionToken)` 派生 Store 幂等键并还原外部 `requestId`），同时对同修订并发首次读取采用带消费者引用计数（末位消费者取消即联动终止后台水合，新修订水合替代旧任务时标记 `superseded` 使在途旧首页读者平滑重试切入新修订单飞任务，取消或异常退出时通过 `ToolContentStore.discard(locator, contentEpoch)` 原子回滚未提交分片配额）及总在途并发 / 字节上限（`2` 路 / `64 MiB`）约束的单飞填充共享，且在回合 `Stop` 后若仍存在未换行尾部字节（`hasPendingTail`）继续跟进直至尾行落盘。
3. **历史与目录扫描定长化及服务 PID 归因**：
   - `claude-session-history.ts` 改为 `createReadStream`（`highWaterMark = 64 KiB`，单文件守护上限 `64 MiB`）逐行流式扫描工具结果，不再整文件读入内存。
   - `claude-catalog.ts`、`sessions.ts`（Pi 会话头缓存 `MAX_HEADER_CACHE_ENTRIES = 1024`）与 `codex-runtime.ts`（Codex rollout 摘要缓存 `MAX_ROLLOUT_SUMMARY_CACHE = 2048`）复用定长首尾读取缓冲并按 `(mtimeMs, ctimeMs, size)` 命中内存摘要，消除周期性目录刷新产生的大块临时 Buffer 抖动。
   - `CodexTransport` / `CodexAppServer`（含 `Codex Desktop` 本地代理进程）、`OpenCode` 连接身份与 `AgyRuntime`（新增 `service:agy` 服务项）统一暴露底层进程 `pid`，使 `HostResourceManager` 能完整归因附着型与共享型服务的资源占用。

### 4. 托盘右键资源占用子菜单与三端桌面适配（HOST-TRAY-RES-01）

1. **交互结构与展示口径**：
   - `TrayResourceMenu` 挂载在系统托盘右键菜单「打开 Orbis」正下方，标题实时显示 `资源占用：<受管内存> / CPU <百分比>`（未就绪时显示 `资源占用：采样中…` 或 `资源占用：核心未运行`），同时将三行紧凑摘要写入 `QSystemTrayIcon::setToolTip()`。
   - 子菜单采用不可选中的只读信息项展示分层明细（数字固定小数位）：
     - `受管总计`：按平台展示主口径标签（macOS 为 `Footprint` `phys_footprint`，Windows 为 `Working Set` 工作集，Linux 为 `RSS` 常驻集）及总 CPU 百分比；
     - `Orbis Host`：合并 UI 进程、Node 核心与辅助子进程，并在括号内拆分 `界面 / 核心 [ / 辅助]`；
     - `Agent 会话与服务`：汇总活跃运行时与后台服务占用；
     - `终端与孤儿进程`：汇总受管终端与残留孤儿进程占用，存在孤儿进程时显式标注数量；
     - `系统内存`：显示本机 `可用 / 总计`，Windows 下若采集到 `committedBytes` 同步附带 `已提交` 指标；
     - `活跃工作区与服务 Top 4`：按受管内存降序展示最多 4 个非零占用的工作区或独立服务条目；
     - 底部提供 `刷新资源占用`（触发 `HostController::refreshResources(true)` 立即重采）与 `打开资源管理`（调用 `showPage(5)` 重建或激活主窗口并直达「资源」页）。
2. **零空闲开销与三端平台兼容**：
   - **按需采样**：`2000ms` 轮询定时器仅在托盘主菜单或「资源占用」子菜单触发 `aboutToShow` 时启动，菜单全部 `aboutToHide` 后立即停止；窗口最小化在托盘且未点开菜单时不产生额外 `ps` / `/proc` / Win32 进程扫描开销。
   - **Linux（AppIndicator / `StatusNotifierItem` / `DBusMenu`）**：子菜单所有明细行与 4 个动态工作区槽位均在初始化阶段预分配固定 `QAction` 实例，数据刷新仅原位调用 `setText()` 与 `setVisible()`，绝不在 `aboutToShow` 回调中销毁重建菜单项（规避 KDE Plasma / GNOME AppIndicator 异步读取 DBusMenu 树时的空菜单或过期项问题）；同时在 Linux 窗口隐藏入托盘时执行一次快照预热，保证首次悬停或右键即可直接呈现最新数值。
   - **Windows 与 macOS**：Windows 原生托盘右键菜单直接渲染子菜单并映射 `Working Set` 与 `committedBytes`；macOS 兼容菜单栏浅色 / 深色外观并透传 `phys_footprint`。

## 协议与向后兼容（ADR-0064）

- 本次变更完全收敛于桌面端（`packages/windows-host`）与本机 Host 运行时（`packages/host`），`PROTOCOL_VERSION = 19` 及 Host↔App 线协议消息保持不变，复用既有 `host.resources.v1`（`HostResourceSnapshot`）数据结构，不影响任何已发布 iOS / Android 客户端或 Relay 互通。

## 代码指针

- Host 核心、协议摘要与流式解析：`packages/protocol/src/tool-activity.ts`、`packages/protocol/src/tool-message-projection.ts`、`packages/runtime-bridge/src/tool-content-store.ts`、`packages/host/src/jsonl-oversized-scanner.ts`、`packages/host/src/claude-transcript.ts`、`packages/host/src/claude-transcript.test.ts`、`packages/host/src/agy-desktop-transcript.ts`、`packages/host/src/agy-desktop-runtime.ts`、`packages/host/src/agy-desktop.test.ts`、`packages/host/src/claude-session-history.ts`、`packages/host/src/claude-catalog.ts`、`packages/host/src/sessions.ts`、`packages/host/src/codex-runtime.ts`、`packages/host/src/codex-daemon.ts`、`packages/host/src/acp-client.ts`、`packages/host/src/agy-runtime.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/host-service.ts`
- 桌面端窗口生命周期与桥接参数：`packages/windows-host/src/main.cpp`、`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/HostRendering.h`、`packages/windows-host/src/HostRendering.mm`、`packages/windows-host/src/qml/Main.qml`
- 桌面端柔影图集与 QML 纹理收敛：`packages/windows-host/src/NeuSurface.h`、`packages/windows-host/src/NeuSurface.cpp`、`packages/windows-host/src/qml/ActionButton.qml`、`packages/windows-host/src/qml/AgentLatch.qml`、`packages/windows-host/src/qml/AgentMark.qml`、`packages/windows-host/src/qml/SymbolIcon.qml`、`packages/windows-host/src/qml/StatusDot.qml`、`packages/windows-host/src/qml/ExtensionsPane.qml`
- 托盘资源占用菜单与测试：`packages/windows-host/CMakeLists.txt`、`packages/windows-host/src/TrayResourceMenu.h`、`packages/windows-host/src/TrayResourceMenu.cpp`、`packages/windows-host/src/tests/TrayResourceMenuTest.cpp`、`packages/windows-host/src/tests/NeuSurfaceTest.cpp`

## 验证与交付状态

- **实现状态**：已在 `host-memory-footprint` 实现并合入 `main`。
- **本机自动验证（已通过）**：
  - TypeScript 全量构建：`npm run build` 通过（exit 0）。
  - Host 单元测试：`npx vitest run packages/host/src/sessions.test.ts packages/host/src/claude-transcript.test.ts packages/host/src/resource-manager.test.ts`（34 项全通，覆盖 `256 KiB` 跨分块多字节 UTF-8 边界、超长单行跳过后的 `parentUuid` 锚点连续性、会话头缓存及资源快照聚合）。
  - 桌面端 Qt 6.8.3 原生编译与 CTest：`OrbisHost`、`tray-resource-menu`（覆盖空态 / 运行中分层明细 / 平台口径标签与菜单展开按需轮询生命周期）、`neu-surface`（覆盖九宫格规范图集复用与 `clearCaches`）、`action-button`（覆盖深浅外观下 `AgentMark` 离屏同步就绪）、`overview-row-hover` 及 `host-exit` 通过（exit 0）。
- **部署与真机验收状态**：尚未发布新版桌面安装包；Windows（D3D11 / Win32 托盘）与 Linux（`StatusNotifierItem` / `DBusMenu`）桌面实机交互及用户最终验收待完成。

# ADR 0151：中继模式下 Stage 传输通道解耦、虚拟屏物理隔离、短暂重握手租约连续性与 Windows 源采集几何收敛

- **状态**：Accepted（2026-12-29）
- **关联 ADR**：
  - [ADR 0010：写入层切片](./0010-write-layer-slicing.md)
  - [ADR 0040：入站帧按协议通道优先消费与有界预算](./0040-bounded-priority-inbound-lanes.md)
  - [ADR 0064：协议与发布兼容不变量](./0064-protocol-compatibility.md)
  - [ADR 0139：Orbis Stage Core（一窗一屏 + 远端唤起器）架构](./0139-orbis-stage-core-architecture.md)
  - [ADR 0141：Windows 超级一窗一屏架构](./0141-windows-super-stage-architecture.md)
  - [ADR 0146：会话租约与物理路径解耦、新鲜入站优先选路及零阻塞前台恢复架构](./0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)

## 1. 问题现象与第一性原理因果链

在公网中继（Relay）模式下，用户开启或切换至「原生模式（Stage）」时出现一条确定性的三段连锁故障：
1. **切原生即闪断**：进入 Stage 时客户端虽未打开启动器抽屉，却自动预拉 `host.desktop.stage.launcher.list(includeThumbnails: true)`。Host 将最多 256 个应用 PNG 图标与 16 张窗口 JPEG 缩略图（单包 `1.4 MiB – 6.5 MiB`）落入默认 `"ctl"` 控制通道：超过 `4 MiB` 时 `DeviceLink.#rejectQueueAdmission` 在尚未调用 `seal()` 的前提下直接调用 `resetSession()` 主动炸毁 E2EE 会话（触发 `hs_reset`）；未超 `4 MiB` 时几 MB 数据绕过 `64 KiB` 水位阻塞单条 Relay WebSocket 数秒，导致心跳与控制超时重握手。
2. **重握手弹回桌面模式并卡在 `1600×1600` 虚拟屏**：Stage 建屏期间，Helper `enumerateDisplays()` 将 `2560×2560` 的私有 Stage 虚拟屏混入公开 `displays[]`，Host 又将虚拟屏 ID 作为 `activeDisplayId` 下发，污染了客户端物理屏记忆 `selectedDisplayId`。紧接着步骤 1 的 `hs_reset` 到达，客户端此前一遇重握手便调用 `handleDisconnect()` 销毁当前 Stage 会话并重开桌面模式，结果切回桌面工具栏却仍在采集 `2560×2560` 虚拟屏（按中继默认 `maxDimension = 1600` 等比缩放后恰为 `1600×1600` 无任务栏正方形壁纸）。
3. **Windows 左上角 `~55%` 纯黑矩形且点击失灵**：当 Windows 虚拟屏采集落入 GDI 抓屏或 H.264 CPU 回读路径时，Stage 将目标窗口置于虚拟屏左上角（宽约占 `55%`），而 GDI 回退路径既漏传 `CAPTUREBLT`（使分层合成窗口被抓成 `#000000` 纯黑块），又漏裁 `shownArea`（`MfH264Encoder` 的 CPU NV12 回读分支同样漏传 `srcCrop`），把整幅 `1600×1600` 虚拟屏连同左上角黑块发给客户端，导致画面与输入归一化坐标彻底错位。

## 2. 核心设计不变量（零协议变更，严守 ADR-0064）

### 2.1 控制信令与资产数据静态分流 + Pre-Seal 拒收零自毁 + 按需加载启动器
1. **静态通道映射（`host-service.ts`）**：`channelForDeviceMessage()` 按消息语义静态唯一归类，不在出口按运行时字节体积动态改道：
   - 图像资产响应（`host.desktop.stage.launcher.state`、`file.thumbnail.result`）归入 **`"bulk"`**，由 `OutboundChannelMux` 按 `8 KiB` 切片并在 `64 KiB` 水位下受控发送，`"ctl"` 心跳与交互信令在任意切片间隙零阻塞优先发出；
   - 结构化菜单与剪贴板响应（`host.desktop.stage.menu.state`、`host.desktop.clipboard.result`）归入 **`"msg"`**。
2. **封帧前准入边界（`device-link.ts`）**：`#rejectQueueAdmission` 发生在 `seal()` 之前，未消耗任何 AEAD Nonce 与发送序号。仅当有序增量事件流 `"msg"` 发生队列积压溢出（`requestedBytes <= queueLimitBytes`）时重置会话以触发快照重同步；对单帧结构性超限或 `"ctl"`/`"bulk"` 单帧准入拒绝仅丢弃该单包（`sessionReset: false`），**绝不调用 `resetSession()` 自毁健康会话**。
3. **启动器纯按需请求（Android & iOS）**：由于中继 WebSocket 下的实时桌面视频帧同样共享 FIFO `"bulk"` 队列并受 `2 MiB` 背压门控，进入或切换 Stage 时不在后台自动预拉 `launcher.list`；仅当用户实际打开启动器抽屉（或抽屉处于打开态且发生窗口变更）时才发起请求，确保切入 Stage 首帧视频零排队秒出。

### 2.2 物理显示器与 Stage 离屏沙盒源头隔离 + Helper 生命周期串行化
1. **Helper 源头物理屏隔离（macOS & Windows）**：
   - macOS `enumerateDisplays(allowCached:includeStageVirtual:)` 与 Windows `enumerateDisplays(includeStageVirtual)` 默认 `includeStageVirtual = false`，公开 `probe` 与物理显示器缓存严格剔除 `CGDisplayVendorNumber == 0x4F52` 与 `SudoVDA` Stage 虚拟屏；仅 Stage 内部排版与虚拟屏流绑定显式传入 `includeStageVirtual = true`。
   - Windows `StageDisplayManagerWin::ensureDisplay` 在锁内提交快照、**释放非递归锁 `st.mu` 后**再触发 `invalidateDisplayCache()`。
2. **Host 物理屏状态契约与串行 Stage 生命周期（`StageController` & `RemoteDesktopManager`）**：
   - `RemoteDesktopManager` 中 `displays[]`、`activeDisplayId` 与会话的 `desktopDisplayId` 始终只表达真实物理显示器；Stage 虚拟屏 ID 仅作为内部 Helper 流采集目标，且 Stage 流按 `(deviceId, sessionId)` 独占订阅（物理屏流保持多设备同屏共享）。
   - `StageController` 通过单一 FIFO 异步串行队列 `#enqueueLifecycle` 顺序执行所有跨 IPC 建屏、切换与回收还原操作，每步 IPC 返回后如实提交 Helper 真实状态，消除建屏/拆屏并发交错。

### 2.3 可达性驱动的 L1 即时松键与 60s 离线租约 + 客户端单请求重握手续流
1. **控制可达性与会话驻留解耦（`DeviceLink` & `HostService`）**：
   - `DeviceLink` 仅在收到通过密码学验证的入站帧时清除 `#absentPeers`，并暴露 `hasReachablePath`（存在至少一条 `ready` 且未标记 `isPeerAbsent` 的路径；缺席路径在 `canSendDesktopBinary` 中同步停发实时视频帧）。
   - 当 `hasReachablePath` 变为 `false`（含单路径 Relay 收到 `device_offline` 标记 `markPeerAbsent("relay")`），`HostService` 立即通知 `RemoteDesktopManager` 释放按住的鼠标按键并指令 Helper 取消悬停合成触控 / Windows `PT_PEN` 笔接触，同时启动 60s 离线租约定时器。
2. **客户端短暂重握手单请求续租（Android & iOS）**：
   - 短暂传输重握手（`hs_reset` / 非终态重连）期间，客户端不调用销毁会话的断连重置，原地保留 `activeSessionId`、Stage 模式与硬件解码器，仅复位本地拖拽/修饰键瞬态。
   - 待传输重新握手就绪且应用处于前台时，客户端将待补发 Stage 视口（若有）合并进**单条** `host.desktop.configure(sessionId, requestKeyframe: true)` 请求续流：若 Host 租约仍在则直接下发状态与 IDR 关键帧无缝恢复；若该续流回包确认原会话已失效（`activeSessionId != sessionId`），则在前台执行单次冷启动（后台宽限期内仅静默回收本地失效会话，待回前台再启动）。

### 2.4 Windows 单一源采集几何贯通与 `CAPTUREBLT` 分层窗口兜底
唯一纯函数 `resolveStreamCaptureGeometry(disp, stageActive, stageCropRect, maxDimension)` 产出的源裁剪框 `srcCrop` 统一驱动 DXGI VRAM 裁剪、`MfH264Encoder::encodeTexture` 的 CPU NV12 `readbackScaledBgra(..., srcCrop)` 回读、JPEG 回读、光标归一化与 GDI `SRCCOPY | CAPTUREBLT` 回退路径，确保所有采集与编码分支输出一致的窗口裁剪几何与触控坐标映射。

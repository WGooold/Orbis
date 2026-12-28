# ADR-0146：会话租约与物理路径解耦、新鲜入站优先选路及零阻塞前台恢复架构

- 日期：2026-12-28
- 状态：Accepted（已完成 Host / Android / iOS 三端实现、两轮全链路代码审查及跨平台单元/集成回归验收）
- 关联：[ADR-0050](0050-fixed-lan-relay-routing.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)、[ADR-0122](0122-foreground-p2p-kcp-session-transport.md)、[ADR-0130](0130-remote-desktop-fullscreen-lifecycle-zoom-and-session-resume.md)、[ADR-0139](0139-orbis-stage-core-architecture.md)、[ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md)
- 演进关系：在保留 [ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md) 短时后台音视频/UI 保活门控与 [ADR-0050](0050-fixed-lan-relay-routing.md) / [ADR-0122](0122-foreground-p2p-kcp-session-transport.md) `lan > p2p > relay` 稳态优先级的基础上，**取代** `ADR-0144 §2` 的 `3.5s` 串行前台探活与 `ADR-0050` 无新鲜度校验的静态死链选路。

---

## Context

在合入 [ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md)（`bf7eb8c4`、`04550241`）后，真机实测暴露出一个反直觉现象：**App 切入后台再切回前台的重连恢复耗时（常达 `4–9s`），反而显著慢于直接划掉进程重新打开（冷启动仅需 `~250–350ms`）**。

从第一性原理审视移动端网络与操作系统挂起机制，根源在于：**TCP 连接不是一根两端通断同步的物理电线，而是手机与电脑内核各自独立维护的本地状态机**。当移动端进入后台（Android cgroup Cached App Freezer / Doze 冻结、NAT 映射老化、锁屏断 Wi-Fi 或 Wi-Fi ↔ 蜂窝切网、iOS 后台挂起）时，系统通常**静默冻结或丢弃连接而不发送 `FIN` / `RST`**；此时任意一端调用 `ws.send()` 仅将字节写入本机内核缓冲区并立即返回 `true`，靠内核 TCP 重传超时发现死链需 `30–120s`。

冷启动之所以极快，是因为它具备 **零陈旧信念（Zero Stale Belief）**：旧进程退出时内核主动发 `FIN/RST`，新进程在 `t = 0ms` 直接并发发起新连接，Relay（`4001 replaced`）与 Host `HostLanServer`（同 `deviceId` 新连接顶替旧连接）由新入站握手瞬间清理旧状态。而「后台切回」之所以反复陷入“改一处坏一处”的拉扯，是因为现有架构把**应用层会话生命期**绑死在了**易碎的移动端 Socket 生命期**上，并在全链路形成 4 个叠加阻塞：

1. **客户端悲观串行探活 + 旧 Socket 退场串行等待（保底损失 `3.5s–5.5s`）**：
   - **协程时钟休眠漂移**：Android `delay(30_000)` 与 iOS `Task.sleep` 在后台进程被系统 cgroup 冻结期间会暂停计时；即使后台实际已挂起数分钟，切回前台时定时器仍未触发，App 误判仍在宽限期内，对大概率已死的半开连接一律执行 `3,500ms` 串行探活（`FOREGROUND_SOCKET_PROBE_TIMEOUT_MS = 3_500L`）。
   - **旧 Socket `retired.join()` 阻塞新连接**：Android `RelayClient.openRelay()` 与 iOS `RelayTransport.openSocket()` 均强制等待旧 Socket 彻底完成关闭回调（`cancelAndJoin()` / `await retired?.value`）才允许发起新连接；且 Android Relay `OkHttpClient` 未显式收紧 `connectTimeout`，半握手连接（`!bootstrapReady`）切回前台同样要死等 `3.5s`。
   - **历史 `lanEndpoints` 误导直连存活判定**：`RelayClient.kt` 在 `relayDown` 中以 `lanEndpoints.isNotEmpty()`（而非 `lan?.isReady == true`）判断是否存在直连路径；只要设备曾在局域网配对过，即便当前处于外部 5G 网络，非 `foreground_` 断线也会误入后台 `delay(2_000)` + `retired?.join()` 慢重连分支。

2. **Host 侧 LAN 零死链检测 + 静态优先级选路黑洞（叠加再卡 `5.0s`）**：
   - `HostLanServer`（`packages/host/src/lan-server.ts`）无 WebSocket `ping/pong` 死链剔除；`DeviceLink`（`packages/host/src/device-link.ts`）每 `2s` 的加密探针在 `30s` 超时后仅删除 `#pending` 记录，**从不 `detach("lan")`**。
   - 当手机在后台断开局域网（如切至 5G 或 Wi-Fi 休眠重连）并在前台通过 **Relay** `~200ms` 率先完成重握手时：Host 的 `PathSelector`（`packages/host/src/path.ts`）因旧 `"lan"` 仍标为 `available`，继续维持 `active === "lan"`。
   - `HostService.#handleSessionReady` 虽用 `#sendToDeviceOn(..., "relay")` 发出了首帧未协商 `device.ready`，但紧接着向手机宣告 `device.path = "lan"`；更致命的是，当手机回传 `device.features` 后，Host 在 `host-service.ts` 处理 `device.features` 时调用普通 `#sendToDevice(...)`（走 `PathSelector.active`），**把协商后的正式 `device.ready` 及后续同步数据全部灌进已死的 LAN 内核缓冲区**。手机被迫卡在 `filteredReady` 的 **`5,000ms` 兜底定时器**上，`negotiatingDeviceFeatures` 全程锁死 Stage 与远程桌面。

3. **Host 把「单条路径重握手」当成「整台设备断线重置」（误杀保活中的 Stage 会话）**：
   - `HostService.#handleSessionReady` 中除 `kind === "p2p"` 外，只要 `kind === "relay"` 或 `kind === "lan"` 完成一次重握手，就无条件执行 `this.#deviceFeatures.delete(deviceId)` 与 `this.#remoteDesktopManager.handleDeviceDisconnected(deviceId)`。
   - 多路径本应互为热备，结果任意一条辅助路径在后台抖动重连，都会当场清空已协商能力并强杀正在保活的 Stage / 远程桌面会话，迫使客户端重走完整的 `device.ready -> device.features -> device.ready -> desktop.session.start -> 首帧 IDR` 冷启动重协商链路。

4. **客户端恢复指令早产（`t = 0ms` 落入未验证的半开通道）**：
   - 前台 `ON_START` 时，`RemoteDesktop` 与状态同步立即向 `activePath` 发送 `host.desktop.configure(requestKeyframe = true)` 等恢复帧；若此时 `activePath` 指向后台刚唤醒、尚未收到任何入站回包的僵尸 LAN/Relay Socket，恢复帧将静默丢失，直到探活超时重建后才二次补救。

---

## Decision

Orbis 确立「**会话租约与物理路径解耦 + 新鲜入站证明优先选路 + 单调时钟分级零阻塞前台恢复**」三端统一架构。严守 [ADR-0064](0064-protocol-compatibility.md) 协议 `18 / 19` 互通契约：**不新增破坏性握手字段、不修改 `EnvelopeV2` 密文结构与每路径独立 `HS1..HS3` 密钥不变量**。

### 1. Host 侧：设备会话租约（Device Session Lease）与物理传输路径解耦

1. **按 `deviceId` 维护单调会话租约（`DEVICE_SESSION_LEASE_MS = 60_000ms`）**：
   - Host 为每个已配对 `deviceId` 记录最近一次收到任意路径合法认证帧（`HS3` 确认、`data`、`bin`、`ping`）的单调时间戳 `lastVerifiedInboundAt`。
   - 当满足以下任一条件时，判定该设备处于**有效会话租约期内（Lease Active）**：
     1. 该设备当前至少还有另一条已认证且新鲜存活的传输路径；或
     2. 距该设备最近一次合法入站帧不超过 `60_000ms`（覆盖移动端 `28–30s` 后台保活宽限 + 前台重连余量）。

2. **租约期内路径重握手零破坏（无损保活 Stage / 远程桌面会话，且严守 `ADR-0064` 零未协商能力泄露）**：
   - 在租约期内，当设备通过 `lan` 或 `relay` 重新完成 `HS1..HS3` 握手时（`p2p` 仍直接保留已确认会话），`#handleSessionReady` 先清空尚未在新连接上重申的 `this.#deviceFeatures`（确保首帧未协商 `device.ready` 严格遵循 [ADR-0064](0064-protocol-compatibility.md) `OPENCLAW-02` 回滚能力隔离，绝不向可能刚降级安装的旧版 App 泄露受门控能力），但将此前已协商的桌面能力暂存至 `this.#desktopLeaseFeatures`（`host.desktop.v1` / `host.desktop.stage.v1`），**不再调用 `remoteDesktopManager.handleDeviceDisconnected(deviceId)`**，而是统一调用 `remoteDesktopManager.handleDevicePathChanged(deviceId, active)` 无损切换媒体/控制承载路径。
   - **双路径并发握手与单路径瞬断保护**：`#handleSessionReady` 同时检查 `existingFeatures` 与 `#desktopLeaseFeatures`，确保并发/连续双路径握手（如 `relay` 先完成 `HS3`、`lan` 紧随完成 `HS3` 而 `device.features` 尚在途中）不会误清空桌面租约，且 `5,000ms` 确认定时器（`#desktopLeaseTimers`）不因连续握手无限续期；在 `5,000ms` 重确认窗口内，`#hasEffectiveDesktopFeature` 允许桌面媒体帧（`publishBinary`）、`host.desktop.*` / `host.desktop.stage.*` 状态通知及早期 `configure(requestKeyframe: true)` 正常通行。当单路径设备短暂失联导致 `change.to === undefined` 且仍在 `60,000ms` 租约期内时，`#deviceOfflineLeaseTimers` 按剩余租约保留虚拟显示器/Stage 会话，超时未重连则确定性回收。
   - **降级安全护栏（[ADR-0064](0064-protocol-compatibility.md) 兼容保障）**：现代客户端在收到首帧 `device.ready` 后立即原路回传 `device.features`，Host 通过 `#sendToDeviceOn(deviceId, path, ...)` 原路秒回正式 `device.ready` 并清除确认定时器；若新握手后 `5,000ms` 内未收到包含 `host.desktop.v1` 的 `device.features`（或客户端显式撤回 `host.desktop.v1` / `host.desktop.stage.v1`），Host 立即调用 `handleDeviceDisconnected` / `handleDeviceStageWithdrawn` 安全回收桌面会话。
   - **Stage / 远程桌面会话终止边界**：Host 仅在以下明确条件终止设备的远程桌面 / Stage 会话：
     1. 客户端显式发送 `host.desktop.session.stop`（包括移动端后台 `28s/30s` 宽限到期主动关闭或用户退出）；
     2. 客户端发来的 `device.features` 显式撤回 `host.desktop.v1`（或新握手后 `5,000ms` 内未重新确认 `host.desktop.v1`）；
     3. 设备所有路径均离线且超出 `60,000ms` 会话租约期（或设备被 `revokeDevice` 撤销配对）。

### 2. Host + 客户端：新鲜入站证明优先选路（Freshness-First Routing）与 LAN 死链主动剔除

1. **带新鲜度门控的优先级选路（演进 [ADR-0050](0050-fixed-lan-relay-routing.md) / [ADR-0122](0122-foreground-p2p-kcp-session-transport.md) `PathSelector`）**：
   - `DeviceLink` 按路径记录单调入站活跃时间戳 `lastInboundAt[kind]`（任何成功验密或完成握手的入站帧均刷新）。
   - 静态优先级 `lan > p2p > relay` **仅在已验证新鲜（Fresh）的路径集合内生效**。
   - **低优路径新鲜入站抢占怀疑死链（Suspect Demotion）**：当设备在较低优先级路径（如 `relay`）完成新握手或发来认证控制帧，而当前选中的高优先级路径（如 `lan` 或 `p2p`）距上次收到入站帧已超过 `STALE_PATH_SUSPECT_MS = 2_500ms` 时：
     1. `PathSelector` 将该高优路径标记为 `suspect`（暂时移出候选 `active`），**`0ms` 立即将刚证明可达的 `relay` 提升为 `active`** 并向客户端宣告 `device.path = "relay"`，彻底杜绝回包灌入死 LAN 黑洞；
     2. `DeviceLink` 立即在 `suspect` 路径上发出一帧加密 `ping`（`PROBE_TAG_HOST`），设严格截止期 `SUSPECT_PROBE_DEADLINE_MS = 1_200ms`：
        - 若 `1,200ms` 内收到该路径的加密回声（或任何合法入站帧），立即解除 `suspect` 并按 `lan > p2p > relay` 平滑切回高优路径；
        - 若超时未回，立即对该路径执行 `detach(kind)`（若为 `lan` 同步通知 `HostLanServer` 强制销毁对应底层 TCP Socket）。

2. **`HostLanServer` 常驻死链回收**：
   - `HostLanServer` 对已建连 LAN WebSocket 启用底层心跳（每 `10s` 发送 WS `ping`，若前一次 `ping` 未收到 `pong` 即 `socket.terminate()` 触发 `onDeviceOffline -> detach("lan")`）。
   - `DeviceLink` 连续 `2` 次周期加密探针（共 `4s`）未收到 `lan` 入站帧时，主动标记 `suspect` 并在探测失败后 `detach("lan")`，不再无限期悬挂死路径。

3. **控制协商帧「原路应答亲和性（Inbound-Path Reply Affinity）」**：
   - Host 处理请求-应答型握手与协商控制帧（至少包含 `device.features`、`host.lan.request`）时，其直接响应（协商后的 `device.ready`、`host.lan`）**必须优先通过收到该请求的同一条 `inboundPath`（`#sendToDeviceOn(deviceId, inboundPath, ...)`）原路送回**，绝不允许出现“从活的 Relay 收请求、往半死的 LAN 发应答”。

### 3. 移动端（Android & iOS）：单调时钟分级恢复与零阻塞 Socket 切换

1. **单调物理时钟核算后台真实停留时长**：
   - Android 使用 `SystemClock.elapsedRealtime()`，iOS 使用 `ProcessInfo.processInfo.systemUptime` 记录进入后台时刻 `backgroundedAt`。
   - 切回前台时以 `elapsed = nowMonotonic - backgroundedAt` 结合后台任务到期标志判定宽限是否过期（Android `>= 30_000ms`，iOS `>= 28.0s`），彻底免疫后台进程被系统 cgroup 冻结导致的协程 `delay` / `Task.sleep` 停表假象。

2. **两级前台恢复策略（确保任何场景耗时 `<= 冷启动`）**：
   - **第一级：超期切回（`elapsed >= 宽限期`）或半握手未就绪（`!bootstrapReady` / `channel == null`）—— `0ms` 直接重连**：
     - 严禁对后台挂起超过宽限期或尚未完成业务引导的旧 Socket 做慢探活。
     - 切回前台 `t = 0ms` 立即作废旧 Relay / LAN Socket、清空底层 HTTP/TCP 空闲连接池（Android `http.connectionPool.evictAll()`），清理本地已超期的后台挂起 Stage 状态，并并发拨号全新 Relay + LAN 连接，建立链路与冷启动完全等价（`~200–350ms`）。
   - **第二级：短时切回（`elapsed < 宽限期` 且已就绪）—— 窄窗口快探 + 出站选路保护**：
     - `t = 0ms` 立即向现有 Relay 与 LAN 发出存活性探针（Android `0x44` 加密 `ping`；iOS WS `sendPing`），并将未收到切回后首帧入站包的路径置为 `probing` 态。
     - 将探活超时从 `3,500ms` 大幅收紧为：
       - **LAN 探活上限 `350ms`**（局域网正常 RTT `< 15ms`，`350ms` 足以覆盖 Wi-Fi DTIM 省电唤醒）；
       - **Relay 探活上限 `750ms`**（公网正常 RTT `20–180ms`；超时未收到任何入站帧立即丢弃旧连接、清理连接池并 `0ms` 重拨新连接）。
     - **探活期间出站防黑洞选路**：当 `activePath` 为 `"lan"` 或 `"p2p"` 且处于 `probing` 未证实态，而 `"relay"` 已率先收到入站帧证实存活（或率先完成重连）时，客户端出站控制帧（`ctl`）立即临时回落走已证实存活的 `"relay"`，绝不向未证实存活的旧直连缓冲区盲写。

3. **废除旧 Socket 退场串行等待（Non-Blocking Retirement）**：
   - Android `RelayClient`（`openRelay` / `relayDown`）与 iOS `RelayTransport`（`openSocket`）移除对 `retired.join()` / `await retired?.value` 的前置等待；旧 Socket 调用 `cancel()` 后在后台独立异步收尾，依赖既有的实例身份守卫（`isCurrent(ws)` / `self.socket === task`）天然隔离陈旧回调。
   - Android `RelayClient` 默认 `OkHttpClient` 显式配置 `connectTimeout(5, TimeUnit.SECONDS)`，防止弱网或切网黑洞把单次 TCP 握手卡死 10s 以上。
   - 修正 `RelayClient.kt` `relayDown` 直连存活判据：仅当 **`lan?.isReady == true || p2p?.isReady == true`**（真正持有活跃直连通道）时才在后台静默重连 Relay；若仅存在历史 `lanEndpoints` 而当前直连并未就绪，Relay 断开必须立即更新连接状态并走快速重连调度。

### 4. Stage / 远程桌面前台恢复时序协同

- **短后台（未超期）切回**：
  1. `t = 0ms` 先用本地缓存的 `last-IDR` 重放帧点亮重建后的解码 Surface（零黑屏等待），并并发唤醒 UDP 候选探测；
  2. 若当前已有任意一条传输路径处于「切回后已证实存活（Verified）」状态，立即发出 `host.desktop.configure(requestKeyframe = true, udpCandidates)`；
  3. 若所有路径均处于 `probing` 或重连握手中，置位 `pendingForegroundResume = true`，在**第一条路径确认存活或 `onConnectionReady()` 到达的当刻（`0ms`）**立即补发 `configure(requestKeyframe = true)`（若 Host 回报会话已过期则无缝衔接 `startOrResumeSession()`），避免恢复请求在 `t = 0ms` 掉进半死连接黑洞。
- **长后台（已超期）切回**：
  - `t = 0ms` 本地直接收拢过期的挂起会话态，随第一级 `0ms` 全新连接建立后（因 Host 会话租约或 `0-RTT` 流水线 `device.features` 免去了二次协商阻塞），在首个 `device.ready` 到达当刻直接拉起 `host.desktop.session.start`。

---

## 时序对比（最坏半开死链场景）

| 场景 | 旧架构（ADR-0144）耗时分解 | 新架构（ADR-0146）耗时分解 |
| --- | --- | --- |
| **短切后台 `< 30s`，Socket 仍存活** | `~20–80ms`（探针通过 + IDR 重放） | **`~20–80ms`**（保持零闪烁秒回） |
| **短切后台 `< 30s`，Wi-Fi/TCP 已静默半死** | `3,500ms` 探活超时 + `retired.join()` + 若 Host 残留死 LAN 再卡 `5,000ms` `filteredReady` = **`4.0s – 9.0s+`** | LAN `350ms` / Relay `750ms` 快探切新连接 + Host 新鲜路径直通 + 租约内 `0-RTT` 免重协商 = **`0.6s – 1.0s`** |
| **长切后台 `>= 30s`（系统已冻结进程）后切回** | 协程停表误判未超期 → 仍先死等 `3,500ms` 探活 + 退场 + 全量重协商 = **`4.0s – 9.0s+`** | 单调时钟识别超期 → **`0ms` 直接废弃旧连接重拨**（与冷启动同速） = **`0.25s – 0.40s`** |

---

## 代码指针（实施范围）

- **Host（`@orbis/host`）**：
  - `packages/host/src/path.ts`：`PathSelector` 增加路径新鲜度（`suspect` 降级与恢复）选路语义；
  - `packages/host/src/device-link.ts`：记录每路径 `lastInboundAt`，实现低优路径新鲜入站触发高优老旧路径 `suspect` + `1.2s` 快速探针取证/剔除，以及 `2` 拍无应答 LAN 自动摘除；
  - `packages/host/src/lan-server.ts`：增加 `10s` WS `ping/pong` 死连接终止与主动踢除接口；
  - `packages/host/src/host-service.ts`：维护 `deviceId` `60s` 会话租约（`#lastDeviceSeenAt`、`#desktopLeaseFeatures`、`#desktopLeaseTimers` `5s` 重确认护栏及 `#deviceOfflineLeaseTimers` 剩余租约回收），并将 `device.features` / `host.lan.request` 改为 `#sendToDeviceOn` / `#sendJsonToDeviceOn` 原路应答。
- **Android（`android/app`）**：
  - `HostConnection.kt`：`SystemClock.elapsedRealtime()` 单调后台计时、超期先 `forceReconnect` 再本地无网络写清理挂起桌面态（`expireBackgroundSuspensionLocally`）；
  - `RelayClient.kt`、`LanTransport.kt`：调用线程同步置位 `750ms` / `350ms` 窄窗口探活与 `relayForceReconnectPending`、移除 `retired.join()` 阻塞、`connectTimeout(5s)`、`connectionPool.evictAll()`、`probing` 态出站防黑洞回落及 `hasVerifiedForegroundChannel()` 路由一致性对齐、修正 `lan?.isReady == true` 直连存活判定（无活跃直连时 `400ms` 快重连）；
  - `RemoteDesktop.kt`：单调后台宽限校核与 `pendingForegroundResumeSid` 待路径证实后精确补发关键帧。
- **iOS（`ios/Orbis`）**：
  - `OrbisHub.swift`、`OrbisStore.swift`、`RemoteDesktopView.swift`：`ProcessInfo.processInfo.systemUptime` 单调后台计时、子视图 `scenePhase` 统一先经幂等 `store.activateForeground()` 触发传输探活/强重连再恢复桌面会话；
  - `WebSocketTransport.swift`、`RelaySocket.swift`：`0.75s` / `0.35s` 窄窗口探活、`10s` 请求超时上限、移除 `retirementPending` / `retirement?.value` 串行阻塞、`probing` 态出站选路保护及无活跃直连 `400ms` 快重连；
  - `RemoteDesktop.swift`：超期唤醒 `flushBackgroundStop(sendStop: false)` 本地清理与 `pendingForegroundResumeSid` 前台路径证实后关键帧恢复。

---

## Verification（验收与回归矩阵）

1. **Host 多路径死链与会话租约单测（`packages/host/src/device-link.test.ts`、`host-service.test.ts`）**：
   - 模拟 `lan` 静默黑洞（不发 `close`，吞掉所有出站帧）后手机从 `relay` 重握手：断言 Host `0ms` 切换 `active = "relay"`、`device.features` 原路在 `relay` 收到响应、`1.2s` 后自动 `detach("lan")`，零丢包、零 `5s` 挂起；
   - 断言 `60s` 租约期内 `relay` 或 `lan` 单独重握手时，活跃的 Stage / 远程桌面会话不中断、首帧 `device.ready` 完整保留 `deviceFeatures`；
   - 断言模拟旧版无 `device.features` 客户端在租约期内重连且 `5s` 未发 `device.features` 时，Host 安全回退至未协商视图（满足 [ADR-0064](0064-protocol-compatibility.md)）。
2. **Android & iOS 单元测试（`RemoteDesktopTest.kt`、`RelaySwitchTest.kt`、`RemoteDesktopTests.swift`、`StoreTests.swift`）**：
   - 模拟系统休眠时钟跳变（协程未唤醒但单调时钟已过 `30s/28s`）：断言切回前台 `0ms` 直接重连、绝不等待探针超时；
   - 模拟旧 Socket `cancelAndJoin` 挂起不返回：断言新前台连接在 `0ms` 立即发出 `device.authenticate` + `HS1`，不被旧连接退场卡住；
   - 模拟历史配对含 `lanEndpoints` 但当前在 5G（`lan.isReady == false`）下 Relay 断线：断言无 `2,000ms` 伪直连等待。
3. **标准化 P2P 多网络矩阵与双端模拟器/真机 E2E 回归**：
   - 跑通标准 P2P 打洞回归套件（`session-p2p-network-matrix.test.ts`、`remote-desktop-campus-nat.test.ts`）确认 `suspect` 探针不会误伤正常 P2P / LAN 升级；
   - 真机 / 模拟器实测「短切后台 `< 30s`（连接存活 / 连接被杀）」、「长切后台 `> 30s`」、「Wi-Fi 切 5G 后台切回」四象限恢复延迟，验证所有路径重连耗时均 `<= 1.0s`（长后台切回 `<= 400ms`）。

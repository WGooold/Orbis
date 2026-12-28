# ADR-0144：移动端短时后台保活宽限与前台 0ms 唤醒探针

- 日期：2026-12-28
- 状态：Accepted（已合入本地 `main`：`bf7eb8c4`、`04550241`；其中 §2 的 `3.5s` 串行探活与跨路径重握手恢复架构由 [ADR-0146](0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md) 演进取代）
- 关联：[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)、[ADR-0122](0122-foreground-p2p-kcp-session-transport.md)、[ADR-0130](0130-remote-desktop-fullscreen-lifecycle-zoom-and-session-resume.md)、[ADR-0139](0139-orbis-stage-core-architecture.md)、[ADR-0146](0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)

## Context

此前移动端在 App 切入后台（含 iOS `.inactive` 瞬态、系统控制中心下拉或短时切回微信/浏览器复制内容）时，会立即发出 `host.p2p.close` 并销毁 UDP 套接字与视频解码会话。这导致短时切换回来经常触发重新打洞、重连退避卡顿、黑屏闪帧或半开 WebSocket 静默假死；同时在远程桌面/Stage 模式下，若退后台未门控看门狗与遥测轮询，又会引发约 `3.5 Hz` 的 PLI 关键帧风暴与误判 UDP 黑洞。

## Decision

1. **有界后台保活宽限（取代 `ADR-0122` 原“退后台立即销毁”策略）**：
   - Android 保持 `30s`、iOS 保持 `28s`（配合 `UIApplication.beginBackgroundTask`）的后台保活宽限窗口，期间维持 Relay/LAN WebSocket、Session P2P（`host.p2p.v1`）与远程桌面 / Stage 会话存活。
   - 修复 iOS `.inactive` 瞬态误拆 Session P2P，以及 `.background -> .inactive -> .active` 路径下漏触发前台恢复的问题。
   - 切入后台后立即静音音频、释放拖拽/修饰键/麦克风、挂起硬件 H.264 解码并保留后台通知可见性；宽限到期后再真正释放连接。

2. **前台 `0ms` 唤醒与 `3.5s` 半开连接探针**：
   - 回到前台时抢占正在休眠的重连退避定时器（`0ms` 立即唤醒），并触发 `3.5s` 死连接存活性探针：Android 使用 `0x44` 加密 ping，iOS 使用 RFC 6455 `sendPing`，以快速发现并重建半开 Socket。

3. **Stage 与视频管线门控加固（`04550241`）**：
   - 双端将 `idrWatchdog` 与遥测状态轮询门控于 `!backgroundSuspended`，消除后台宽限期间的 `~3.5 Hz` PLI 风暴与误判 UDP 黑洞惩罚。
   - 将前台会话自动启动门控于 `isStageForegroundVisible` / `stageActiveVisible`，并卸载已过期的挂起覆盖层，避免切回 Chat 页后误启动 Stage 或残留旧胶囊。
   - 跨后台宽限到期、存活性探针重连与非权威桌面状态快照时保留 `desiredStagePrivacyCover` 与 `targetWindowId`。
   - 前台恢复时执行 `0ms` UDP 唤醒探测，并支持缓存的 `last-IDR` 重放（带 `isReplay` / `suppressErrorAck` 门控），消除重建 Surface 时的黑屏闪烁与 `frame_ack` 序号回退。

## 代码指针

- Android：`HostConnection.kt`、`LanTransport.kt`、`MainActivity.kt`、`RelayClient.kt`、`RelaySocket.kt`、`RemoteDesktop.kt`、`RemoteDesktopScreen.kt`、`RemoteViewModel.kt`、`SessionP2pTransport.kt`
- iOS：`ContentView.swift`、`OrbisHub.swift`、`OrbisStore.swift`、`RelaySocket.swift`、`RemoteDesktop.swift`、`RemoteDesktopView.swift`、`WebSocketTransport.swift`
- 测试：`android/app/src/test/java/com/orbising/orbis/RemoteDesktopTest.kt`、`ios/Orbis/Tests/RemoteDesktopTests.swift`

## Consequences

- 短时切出 App（<= 28–30s）切回可秒级恢复会话与 Stage 画面，无重新打洞与黑闪；超过宽限窗口仍会彻底释放后台连接与视频管线，兼顾省电与可靠性。

# ADR-0122：常规会话跨网前台按需 P2P 直连（ORBU AES-256-GCM + 标准 KCP 可靠流与无感中继回退）

日期：2026-12-20（America/Los_Angeles）

Status: accepted（设计定稿并在独立工作树 `feat/session-p2p` 实施协议 / Host / iOS / Android 三端栈与丢包乱序验证）

关联：[ADR-0005](0005-receiver-driven-range-download.md)、[ADR-0010](0010-write-layer-slicing.md)、[ADR-0011](0011-nonce-slot-and-high-watermark.md)、[ADR-0037](0037-session-sync-transaction-contract.md)、[ADR-0050](0050-fixed-lan-relay-routing.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0065](0065-native-quic-relay-transport.md)、[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md)。

## Context

[ADR-0120](0120-lightweight-remote-desktop-and-mcp.md) 已为远程桌面构建并实网验证了面向国内运营商与高校校园网（CERNET / CERNET2）的通用零硬编码 UDP P2P 打洞底座（内核路由表零包探测绑定物理网卡绕过 Clash / Mihomo / Sing-box TUN、国内外并发 DoH Fake-IP 免疫解析、两级防代理污染 STUN 级联与生产 `orbis-154` `34780/34781` 双端口 STUN、CERNET2 ↔ 5G 原生全球单播 IPv6 SPI 防火墙三拍微突发双向穿墙、子路由 UPnP IGD / NAT-PMP 自动全锥形升级、零多套接字端口喷射）。

将这套 P2P 直连能力延伸至常规 Coding Agent 会话（对话流、工具审批、`session.sync` 历史快照同步、`artifact.read` / `file.upload` 大文件传输与预览）具有明确收益：跨子网 / 校园网跨楼栋 / 手机 5G 蜂窝网访问实验室或家中电脑时，可彻底绕开生产 Relay（`orbis-154` `30 Mbps` 出口与 `2 MB/s` 共享 `bulk` 配额），获得百兆级文件与快照吞吐及个位数/十几毫秒交互 RTT。但直接移植裸 UDP 或照搬重型原生 QUIC 均存在根本性障碍：

1. **裸 UDP 与现有会话加密/分片契约冲突**：
   - [ADR-0011](0011-nonce-slot-and-high-watermark.md) 要求每条逻辑通道（`ctl` / `msg` / `bulk`）满足严格单调高水位防重放判据（`n > last`，任何 `n <= last` 的乱序迟到帧均被静默判定为重放丢弃）；
   - [ADR-0010](0010-write-layer-slicing.md) 的 `piece.ts` 将最高 `12 MiB` 的 `session.sync` 快照切分为上千个 `8 KiB` 分片，任一分片丢失即导致整条消息重组失败并触发 [ADR-0037](0037-session-sync-transaction-contract.md) 分布式事务租约重试；裸 UDP 缺乏拥塞窗口与真实发送积压水位（`backlog`），大快照突发极易灌爆路由器队列引发尾丢包雪崩。
2. **五端原生标准 QUIC 性价比失衡**：
   - 历史实践（`native/relayquic`，已于 `4927f40e` 移除）表明：Host Node ↔ Go 子进程管道（`hostipc`）引入双层排队掩盖真实拥塞水位，Android `gomobile` 引入重型 GC 运行时，而 iOS `Network.framework`（`NWProtocolQUIC`）不仅流控行为异构，且**不支持接管已完成 STUN 打洞的 POSIX UDP 套接字（`fd`）**；
   - 标准 QUIC 绝大部分复杂度位于 TLS 1.3 X.509 握手与多流优先级调度，而 Orbis 已具备端到端 `HS1..HS3` 认证加密、`"ORBU"` AES-256-GCM 会话防伪加密以及 `OutboundChannelMux` 的 `64 KiB` 低水位插队调度（`DEFAULT_BULK_LOW_WATER_BYTES = 64 KiB`、`DEFAULT_MSG_LOW_WATER_BYTES = 64 KiB`）。
3. **移动端后台挂起与蜂窝基带功耗约束**：
   - 运营商 NAT4 / IPv6 SPI 有状态防火墙 UDP 映射寿命通常仅 `20–30s`；若常规会话在手机锁屏或退后台后仍试图用高频心跳强行保活 UDP 洞口，既会频繁唤醒蜂窝射频耗电，也会在系统冻结后台进程后必然断流。

因此，Orbis 采用「**`ORBU` AES-256-GCM 防伪反特征外壳 + 三端纯原生字节级一致的标准 24 字节 `ikcp`（KCP 流模式 ARQ + AIMD 拥塞控制）+ `OutboundChannelMux` `64 KiB` 精确水位耦合 + 前台按需打洞升级、退后台零耗电主动回落常驻 Relay**」的常规会话 P2P 架构。

## Decision

### 1. 能力协商、路径优先级扩展与向后兼容（ADR-0064 / ADR-0050 演进）

- **协议基线保持不变**：维持 `PROTOCOL_VERSION = 19` 及协议 `18` 永久互通基线不变，不修改 `EnvelopeV2`、`piece` 分片格式或 `HS1..HS3` 密码学握手原语。
- **双向可选能力门禁 `HOST_FEATURE_SESSION_P2P = "host.p2p.v1"`**：
  - Host 在 `device.ready.hostFeatures` 中宣告 `"host.p2p.v1"`；
  - 支持会话 P2P 的 Android / iOS 客户端在 `device.features` 中上报 `"host.p2p.v1"`；
  - 未声明该能力的已发版客户端或旧版 Host 绝不发送 `host.p2p.*` 控制帧，也绝不会建立 `"p2p"` 路径（旧端收到的 `device.path` 仍严格仅为 `"lan"` 或 `"relay"`）。
- **三级固定选路规则（`lan > p2p > relay`）**：
  - `PathKind` 扩展为 `"lan" | "p2p" | "relay"`，`PathSelector` 按 **`lan`（同局域网 TCP WebSocket 直连） > `p2p`（跨网 `ORBU + KCP` 可靠直连） > `relay`（常驻中继兜底）** 固定优先级选路；
  - 当同局域网 TCP `lan`（`:42130/v1/lan`）已握手就绪时，直接使用零 UDP 保活开销的内核 TCP WebSocket，移动端自动关闭或跳过 UDP P2P 打洞；
  - 严守 `DeviceLink` 核心安全不变量：**`"p2p"` 路径拥有独立于 `"lan"` 与 `"relay"` 的全新 `HS1..HS3` 会话密钥对（`k_h2d` / `k_d2h`）、独立序号高水位线、独立 `EnvelopeReassembler` 与独立 `OutboundChannelMux`**，绝不跨路径混用密钥或序号。

### 2. 控制面信令契约（仅承载于已认证 E2EE `ctl` 通道）

所有 P2P 协商信令均在已建立的 E2EE `ctl` 通道（通常为常驻 `Relay`）内端到端加密传输，Relay 服务器不可见任何候选 IP、端口或会话密钥：

1. **`host.p2p.open`（设备 → Host）**：当前台活跃、双方已协商 `"host.p2p.v1"` 且 `lan` 未就绪时，移动端绑定本地双栈防 TUN 劫持 UDP 套接字、完成首轮快速 STUN 收敛（最长 `140ms`）后发送：
   - 字段：`type: "host.p2p.open"`、`requestId`、`sessionId`（前缀固定 `"orbis-p2p:"`）、`candidates`（最多 `16` 个双栈候选）、可选 `natKind` 与 `portDelta`。
2. **`host.p2p.offer`（Host → 设备）**：Host 为该设备创建（或平滑替换旧代次）双栈 UDP + KCP 会话，生成随机 32 字节 `sessionKey`（base64url）、鉴权 `token` 与非零 32 位 KCP 会话标识 `conv`，并行启动两级防污染 STUN 与后台 UPnP IGD / NAT-PMP 映射后立即返回：
   - 字段：`type: "host.p2p.offer"`、可选 `requestId`、`sessionId`、`conv`（`1..0xffffffff`）、`sessionKey`、`token`、`candidates`、可选 `natKind` 与 `portDelta`。
3. **`host.p2p.candidates`（双向增量候选更新）**：当 Tier 1 非 3478 STUN（如 `orbis-154` `34780/34781`）或路由器 UPnP / NAT-PMP 映射在后台异步完成时，向对端增量推送更新后的 `candidates`、`natKind`、`portDelta` 并触发新一轮三拍微突发打洞。
4. **`host.p2p.close`（双向优雅摘除）**：当移动端切入后台/锁屏（`reason: "background"`）、同局域网 `lan` 就绪接管（`reason: "lan_ready"`）或主动断开（`reason: "disconnect" | "replaced"`）时发送；对端收到后**立即执行 `deviceLink.detach("p2p")` 并释放 UDP 套接字与 UPnP 映射**，无需等待心跳超时，业务流量 `0ms` 无缝回落至已在线的 `relay` 或 `lan` 路径。

### 3. 数据面两层协议栈：`ORBU` AES-256-GCM（`kind = 8`）+ 标准 `ikcp` 可靠字节流

#### 3.1 外层防伪与反特征加密数据报（`ORBU`，MTU 安全上限 `1200 B`）

复用 [ADR-0120](0120-lightweight-remote-desktop-and-mcp.md) §3.3 / §4 的 `"ORBU"` 认证数据报体系与双栈打洞引擎：

- **`kind = 1` (`PING`) / `kind = 2` (`PONG`)**：负责三拍微突发（`0ms / +65ms / +160ms`）双向打洞、`0.5-RTT` 对称路径锁定、最优等级路径升级（`Loopback < LAN IPv4 < Global IPv6 < Tailscale < WAN IPv4`）及周期 RTT 探活；
- **`kind = 8` (`KCP`)**：承载一个或多个聚合后的标准 KCP 段：

| 字节偏移 | 字段 | 长度 | 说明 |
| --- | --- | --- | --- |
| `0..3` | `magic` | `4 B` | 固定 `"ORBU"`（`0x4f 0x52 0x42 0x55`），作为 AES-GCM AAD |
| `4` | `kind` | `1 B` | `8`（`REMOTE_DESKTOP_UDP_KIND_KCP`），参与 AAD |
| `5..7` | `reserved` | `3 B` | `0x00 0x00 0x00`，参与 AAD |
| `8..19` | `nonce` | `12 B` | 密码学安全随机 Nonce |
| `20..N-17` | `ciphertext` | `24..1164 B` | `AES-256-GCM` 加密后的复合 KCP 段字节（`KCP MTU = 1164 B`） |
| `N-16..N-1` | `authTag` | `16 B` | GCM 完整性校验标签 |

该外层封装同时达成两项工程目标：
1. **反伪造注入**：任何未持有一次性 `sessionKey` 的扫描或伪造报文在进入 KCP 解析器前即被 AEAD 校验丢弃；
2. **反运营商 QoS 限速**：标准明文 KCP 因固定 24 字节头部特征明显，易在国内跨网/晚高峰遭运营商针对性限速；包裹于随机 Nonce 的 `AES-256-GCM` 密文后在线路上呈现高熵随机载荷特征。

#### 3.2 内层标准 24 字节 `ikcp` 流式 ARQ 与拥塞控制（TS / Kotlin / Swift 字节级互通）

Host（TypeScript）、Android（Kotlin）与 iOS（Swift）内置字节级严格一致的标准 `skywind3000/kcp` 协议实现（**流模式 `stream = true`**，小端序 Little-Endian 24 字节段头，`MSS = 1164 - 24 = 1140 B`）：

| 字节偏移 | 字段 | 类型 | 语义 |
| --- | --- | --- | --- |
| `0..3` | `conv` | `uint32 LE` | 会话唯一标识（由 `host.p2p.offer.conv` 指定） |
| `4` | `cmd` | `uint8` | `81 = PUSH`（数据），`82 = ACK`（精确确认），`83 = WASK`（探窗），`84 = WINS`（告窗） |
| `5` | `frg` | `uint8` | 流模式下恒为 `0`（突破消息模式单包 `255` 片限制，支持小帧合并） |
| `6..7` | `wnd` | `uint16 LE` | 本端当前可用接收窗口余量（单位：段） |
| `8..11` | `ts` | `uint32 LE` | 发送侧单调时钟毫秒低 32 位 |
| `12..15` | `sn` | `uint32 LE` | 数据段递增序号（或 ACK 确认的目标序号） |
| `16..19` | `una` | `uint32 LE` | 本端待接收最小序号（隐式累计确认所有 `< una` 的段） |
| `20..23` | `len` | `uint32 LE` | 紧随其后的段载荷字节数（`0..1140`） |

核心传输与拥塞参数固定如下：

- **极速重传与平滑 RTO**：`nodelay = 1`，内部刷新粒度 `interval = 10ms`（**按需事件驱动定时器：当待发队列、在途未确认段与待回 ACK 均为空时自动停表休眠，空闲 CPU 开销为 0**），`fastresend = 2`（收到 2 个跨越某序号的后续 ACK 立即快速重传，无需等待 RTO 到期），`minRto = 30ms`（RTO 超时按 `1.5x` 温和退避，上限 `2,000ms`）；
- **强制启用无线抗损拥塞窗口（`nc = 0`，NewReno + RACK-lite + 8-RTT BDP 保底）**：会话 P2P 协商窗口 `SESSION_P2P_KCP_WND = 1024`（`~1.11 MiB` 线上 BDP，同时保留底层 `KcpSession` 缺省 `256` 段并按 `min(sndWnd, rmtWnd)` 自动兼容旧端 `256` 告窗）；`input()` 按复合 ACK 包实际确认段数推进慢启动与拥塞避免（队列排队延迟超过 `1.25x minRtt + 4ms` 时平滑退出指数慢启动），结合 NewReno 单恢复窗单次退避、高在途（`inflight > 8`）RACK 微乱序宽限窗、8-RTT 滑动最大交付率 BDP 快恢复保底（`0.85x BDP`，连续未确认 RTO 时按半衰回落）以及单次 `flush` 速率比例微突发上限（`12..64` 段 + `2ms` `needsBurstPacing` 微节拍），既杜绝盲目喷包灌爆路由器队列，又彻底消除 Wi-Fi AMPDU / 5G HARQ 微乱序与随机丢包导致的 `cwnd` 塌缩；
- **同包段聚合与跨分片流式拼包（Segment & Stream Coalescing）**：同一 `flush` 周期内产生的多条 `24 B` `ACK` 段与小 `PUSH` 段自动拼装进同一个 `<= 1164 B` 明文缓冲后执行一次 `ORBU` AES-GCM 封包发送；`msg` / `bulk` 多分片同步写入经微任务合并成完整 `1140 B` 满 MSS 段后再冲刷（`hs` / `ctl` 维持 0 延迟立即冲刷），显著降低数据包速率（PPS）与系统调用开销；iOS 客户端将 KCP 收包、`ACK` 冲刷与节拍定时器下沉至独立后台队列，避免 `@MainActor` UI 渲染阻塞放大有效 RTT。

#### 3.3 `v2.frame` 长度前缀定界与 `OutboundChannelMux` `64 KiB` 待进窗水位联动

- **流内帧定界**：KCP 有序字节流上直接承载 `uint32BE(frameByteLength)`（硬护栏上限 `4 MiB`）+ `UTF-8 JSON`（`{ type: "v2.frame", protocolVersion, envelope }`），与 `HostLanServer` WebSocket 文本帧完全同构。UDP 打洞双向锁定（收到对端 `PING`/`PONG`）后，客户端立即在 KCP 流内发出 `HS1`，走完标准 `HS1 → HS2 → HS3` 握手后该 `"p2p"` 路径正式激活。
- **与 `OutboundChannelMux` 的待进窗队列解耦背压耦合**：
  - Host `PathSink.backlog()` 返回 `kcp.unsentBytes`（仅统计 `#sndQueue` 中尚未进入发送窗口的待发排队字节，而 `kcp.pendingBytes` 继续统计未发 + 在途未确认总字节用于 `2,400ms` 断流黑洞检测）；
  - `OutboundChannelMux` 对 `msg` 与 `bulk` 施加的 `64 KiB` 低水位闸门（`DEFAULT_BULK_LOW_WATER_BYTES = 64 KiB`）仅约束 KCP 待进窗队头积压，允许 `#sndBuf` 在途窗口按实测链路 BDP 自由扩展至百兆级吞吐；
  - 高优先级 `ctl` 帧（工具审批、中断执行、路径控制）绕过 `64 KiB` 水位直接写入 KCP 流并同步立即冲刷，前面最多仅排 `<= 64 KiB` 未进窗字节，实现**跨网高 BDP 大文件满速下载与控制面亚 RTT 抢占响应兼得**。

### 4. 前台按需生命周期、断流快切与 UI 状态呈现

- **短时后台保活宽限、到期休眠与前台 0ms 唤醒（2026-12-28 修订，`bf7eb8c4` / `04550241`，详见 [ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md)）**：
  - 移动端仅在 **App 处于前台活跃态 + Host 与客户端均支持 `"host.p2p.v1"` + `lan` 未就绪** 时启动 `P2pSessionTransport`；
  - *原策略（退后台立即发送 `host.p2p.close` 并销毁 UDP 套接字）已由 `bf7eb8c4` 取代*：App 切入后台后进入有界保活宽限窗口（Android `30s`；iOS `28s` + `UIApplication.beginBackgroundTask`），期间保持 Relay/LAN WebSocket 与 Session P2P 存活、修复 iOS `.inactive` 误拆 P2P 的问题，同时在远控/Stage 侧暂停音频、释放拖拽/修饰键/麦克风并挂起 H.264 硬解；宽限超时后再发送 `host.p2p.close` 并销毁本地 UDP 套接字；
  - 切回前台时抢占休眠重连退避定时器（`0ms` 唤醒）并触发 `3.5s` 死连接探针（Android `0x44` 加密 ping、iOS RFC 6455 `sendPing`），以及 `0ms` 前台 UDP 唤醒探测。
- **黑洞快切与业务连续性**：
  - 当 KCP 单段重传次数达到 `deadLink = 20`，或有在途未确认数据且连续 `2,400ms` 无入站进展（空闲期 `6,000ms` `PING/PONG` 超时），本端立即判定 `"p2p"` 路径失效并执行 `detach("p2p")`；直连路径（`lan` / `p2p`）在已认证会话内切换时保留已协商的 `"host.p2p.v1"` 能力标记，确保手机在 Wi-Fi 边缘瞬断闪切时能立即重打洞升回 `"p2p"`；
  - `PathSelector` 立即回落至一直保持长连接的 `"relay"` 路径，Host 自动触发 `#scheduleBootstrapReplay` 补发状态，正在进行的 `session.sync`（[ADR-0037](0037-session-sync-transaction-contract.md)）与文件分片读写（[ADR-0005](0005-receiver-driven-range-download.md)）按既有幂等事务机制自动续传，用户会话无感知不断线。
- **UI 状态标识（遵循 ADR-0051）**：
  - `activePath == "p2p"` 时，移动端顶栏连接胶囊与设置连接详情页展示 `"P2P"`（与局域网一致采用成功绿点色调，协议显示 `KCP` 及实测 `RTT ms`），胶囊预留等宽占位避免路径切换抖动。

## 代码指针

- 协议常量、`PathKind`（`"lan" | "p2p" | "relay"`）、`host.p2p.*` 信令 Schema 与标准 24 字节 `KcpSession` 状态机：`packages/protocol/src/session-p2p.ts`、`packages/protocol/src/index.ts`
- Host 双栈 `ORBU kind=8` 加密封装、会话级 P2P KCP 传输协调器与 `DeviceLink` / `PathSelector` / `HostService` 集成：`packages/host/src/remote-desktop-udp.ts`、`packages/host/src/session-p2p-manager.ts`、`packages/host/src/path.ts`、`packages/host/src/host-service.ts`
- Android 客户端 KCP 引擎、双栈打洞 `P2pSessionTransport`、前后台生命周期与状态展示：`android/app/src/main/java/com/orbising/orbis/SessionP2pTransport.kt`、`android/app/src/main/java/com/orbising/orbis/RelayClient.kt`、`android/app/src/main/java/com/orbising/orbis/HostConnection.kt`、`android/app/src/main/java/com/orbising/orbis/AgentFeatureNegotiation.kt`、`android/app/src/main/java/com/orbising/orbis/MainActivity.kt`
- iOS 客户端 KCP 引擎、POSIX 双栈打洞 `P2PSessionTransport`、前后台生命周期与状态展示：`ios/Orbis/Orbis/SessionP2PTransport.swift`、`ios/Orbis/Orbis/WebSocketTransport.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/ContentView.swift`、`ios/Orbis/Orbis/StatusViews.swift`

## Verification

- 标准 KCP 24 字节协议编解码、乱序重组、跨越 ACK 快速重传、RTO 退避、拥塞窗口（`nc=0`）、流内 `uint32BE` 帧定界及 `host.p2p.*` Schema 单测：`packages/protocol/src/session-p2p.test.ts`
- Host ↔ 客户端真实 UDP 双套接字端到端集成测试（`host.p2p.open/offer` → 打洞 → KCP `HS1..HS3` → `PathSelector` `lan > p2p > relay` 升降级 → 模拟丢包/乱序下多 MB `session.sync` 与 `bulk` + `ctl` 并发插队 → `host.p2p.close` 退后台 `0ms` 回落 Relay → 黑洞断流自动回落及 v18/未协商客户端兼容隔离）：`packages/host/src/session-p2p-manager.test.ts`、`packages/host/src/host-protocol-compatibility.test.ts`
- Android JUnit 单测（KCP 互通测试向量、丢包乱序恢复、`RelayClient` P2P 选路与退后台回落）：`android/app/src/test/java/com/orbising/orbis/SessionP2pTransportTest.kt`
- iOS Swift Testing 单测（KCP 互通测试向量、丢包乱序恢复、`P2PSessionTransport` 握手与回落）：`ios/Orbis/Tests/SessionP2PTransportTests.swift`

## 2026-12-24 – 12-28 架构修订记录

- **主动回退 DPLPMTUD 与 DSCP CS4（`172f0569`，2026-12-24）**：移除此前试验性的 RFC 8899 DPLPMTUD 动态探测与 DSCP CS4 标记，解决公网运营商对 CS4 的 QoS 限速以及 DPLPMTUD 黑洞循环问题，统一回归 **`1200 B` MTU 安全基线**（KCP `MSS = 1140 B`），并补充标准化多网络 NAT 与模拟器回归矩阵。
- **KCP BDP/RACK 吞吐与失效切换续传优化（`c024eb33`，2026-12-26）**：解耦 `KcpSession.unsentBytes` 与 `pendingBytes` 供 `OutboundChannelMux` `64 KiB` 背压闸门使用（`ctl` 抢占 `<120ms`）；将 `SESSION_P2P_KCP_WND` 升至 `1024`（线协议兼容 `v0.1.36` `wnd=256`）；修复聚合 ACK 下 `cwnd` 增长并补齐 NewReno / RACK / `2ms` 微突发节拍（iOS 移出 `@MainActor`）；`HostDownloadService` 缓存只读 `FileHandle`（5s 空闲释放），并在 `p2p/lan -> relay` 切换时按原 `commandId` 幂等重放队列与在途 `PullScheduler` 分片；同时优化私有/校园三层/Tailscale Relay 上的同机 IPv4 STUN 优先级与 `hard_sym -> easy_sym` `<=16` 端口线性预测。
- **后台保活宽限与前台 `0ms` 唤醒（`bf7eb8c4`、`04550241`，2026-12-28）**：详见上文 §4 与 [ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md)。

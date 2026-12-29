# ADR-0150：校园网 NAT3 × 5G 多板卡 CGNAT 非对称生日碰撞打洞、短跳数防 `nf_conntrack` 污染与全端物理网卡直绑架构

- **日期**：2026-12-29
- **状态**：Accepted（已完成 Protocol / Host / Android / iOS 四端落地、自动化 NAT 矩阵单测与校园网 `218.194.32.101` × 中国移动 5G `39.144.137.197` 双端开启代理下 `100%` 实网直连验收）
- **关联 ADR**：
  - [ADR-0050：固定 LAN / Relay 路由优先级](./0050-fixed-lan-relay-routing.md)
  - [ADR-0120：轻量级低延迟远程桌面与 P2P UDP 媒体传输](./0120-lightweight-remote-desktop-and-mcp.md)
  - [ADR-0122：前台按需 P2P KCP 会话直连传输](./0122-foreground-p2p-kcp-session-transport.md)
  - [ADR-0146：会话租约与物理路径解耦、新鲜入站优先选路及零阻塞前台恢复架构](./0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)

---

## 1. 背景与实网根因剖析

在国内典型跨网移动办公场景中，桌面端往往位于**高校校园网或家庭路由器后**（纯 IPv4 出口，如 `192.168.1.x -> TL-XDR3010 UPnP -> 校园网边界状态防火墙 218.194.32.1 -> 218.194.32.101`，属于 `NAT3: EIM + APDF`），移动端位于**三大运营商 5G 蜂窝网 CGNAT 后**（如中国移动 5G `10.7.x.x -> 39.144.137.197`，属于 `NAT4: APDM + APDF`），且手机与电脑两端常态化同时开启用户态 TUN 代理（Clash Meta / Mihomo / Sing-box / Shadowrocket）以访问海外中继或开发服务。

当校园网侧不具备公网 IPv6 可达性时，传统基于单套接字候选对（或固定步长 `delta` 线性预测）的 ICE 打洞在 `NAT3 × 5G 多板卡 NAT4` 组合下完全失效。通过实网逐包追踪与双网卡对照实验，我们定位并验证了阻碍直连的 **5 个底层机制性根因**：

1. **5G 运营商多板卡并行 64 端口 PBA（Port Block Allocation）架构与 `-1 mod 64` 相位漂移**：
   - 实网连续采样中国移动 5G CGNAT（华为/中兴 NetEngine 多 SPU 板卡集群）表明：上游 UPF 按流哈希将流量分发至 **8 块以上独立 SPU 板卡**；每块板卡内部按 **`64` 端口对齐的 PBA 块（`[64k .. 64k + 63]`）** 顺序分配端口，块满后跳跃 `+6..+17` 个块。
   - 单套接字仅靠 2–4 个 STUN 样本只能观测到部分板卡；而早期采用 `stride = 63` 的扫描晶格因 `63 ≡ -1 (mod 64)`，每跨一个硬件 PBA 块相位漂移 `-1`，无法形成对齐硬件块边界的确定性抽屉覆盖。

2. **校园网/Linux 状态防火墙的 `UNREPLIED` `nf_conntrack` 入站抢占污染（0% 死锁）**：
   - 实网双路径对照实验证实：即使内层路由器（`TL-XDR3010`）已开启 UPnP，上游第 2 跳校园网边界防火墙（`218.194.32.1`）及标准 Linux `nf_conntrack` 依然执行严格 `APDF` 状态跟踪。
   - 一旦外网对端（无论是 5G 侧提前发出的全跳数 `TTL = 64` 生日开洞包，还是旧版客户端在 `host.desktop.start` 未携带 `udpCandidates` 时提前向 Host 公网 `srflx` 发出的探测包）**先于 Host 本机出站包**抵达 `218.194.32.1:hostPort`，防火墙会在 `PREROUTING` 建立一条持续 `30s` 的 **`UNREPLIED` 入站 `conntrack` 表项**。
   - 随后当 Host 从本机 `hostPort` 向该对端五元组发出真正的打洞/扫描包时，防火墙/NAT 因原端口已被未应答入站表项占用，**将 Host 出站包强制 SNAT 改写至随机源端口 `P_random != hostPort`**，导致对端 `APDF` NAT 直接丢弃，双向永远无法锁死。

3. **Android NIO `DatagramChannel.socket()`（`DatagramSocketAdaptor`）在 VPN 环境下的静默漏绑**：
   - 在 Android `libcore` + ART（`targetSdk = 35`）中，原生 `java.net.DatagramSocket(0)` 持有 `PlainDatagramSocketImpl.fd`，调用官方 `ConnectivityManager` `Network.bindSocket(DatagramSocket)` 可 `100%` 绑定至物理 5G `rmnet_data` 网卡穿透本机 VPN。
   - 但 `java.nio.channels.DatagramChannel.open(INET).socket()` 返回的是 `sun.nio.ch.DatagramSocketAdaptor`（其父类 `DatagramSocket.impl` 为 `null`），导致 `Network.bindSocket(DatagramSocket)` 与 `ParcelFileDescriptor.fromDatagramSocket` 失败，同时 Android 10+ ART `hiddenapi` 黑名单禁止反射访问 `DatagramChannelImpl.fd` / `getFD()`。结果在手机开启 VPN 时，96 个 NIO 辅助通道全部静默回落进本机代理 TUN 隧道，物理 5G CGNAT 上实际开洞数为 `0`。

4. **Android 96 路建洞循环内的 `ConnectivityManager` / `getifaddrs` 同步阻塞与 TOCTOU 误关**：
   - 在 96 次循环内逐次调用 `hasActiveVpnTransport` 会触发 96–192 次跨进程 Binder IPC 与 `NetworkInterface.getNetworkInterfaces()` 全网卡 `ioctl` 扫描，在真机上耗时高达 `5.2–6.2s`（拖到对端扫描濒临结束）；
   - 同时异步 `probeJob` / 迟到 STUN 回调若在 `orbis-udp-bday-rx` 刚刚提名胜出辅助套接字后触发 `teardownBirthdayState(keepSocket = null)`，存在将已激活胜出套接字误关闭的 TOCTOU 竞态。

5. **用户态代理扩展 Fake-IP 网段（`28.0.0.0/8`）劫持 STUN DNS 与单样本 `unknown` 僵死**：
   - 移动端 Clash/Mihomo 除 RFC 2544 `198.18.0.0/15` 外广泛使用 `28.0.0.0/8`（原美国国防部闲置公网段）作为 Fake-IP 池；若未识别该段并切换并发 DoH（`223.5.5.5` / `1.1.1.1`），STUN 请求会被发往本地虚拟网关超时，或仅回单样本停留在 `natKind = "unknown"` 而不触发非对称打洞。

---

## 2. 核心架构决策

### 2.1 `64` 端口 PBA 硬件对齐非对称生日碰撞（`1,008 × 64` 双相抽屉晶格 + 多板卡基址螺旋）

当一端为 `cone`（`EIM`）、另一端为 `hard_sym`（或已具备公网 IPv4 `srflx` 但仅回单样本的延迟 `unknown`）且两端均非 `hard_sym × hard_sym` 时，双向对称激活 **Asymmetric Birthday Collision**：

1. **零相位漂移的 `64` 端口对齐晶格（`buildBirthdayScanPorts` / `buildMobileBirthdayScanPorts`）**：
   - 将全端口空间 `1024..65535`（显式剔除 IPSec NAT-T `4500`）精确划分为 **`1,008` 个 `64` 端口硬件对齐桶**（`bucketBase = 1024 + b * 64 = 64 * (b + 16)`，`stride = 64`）。
   - 由区间覆盖恒等式 $[r..63] \cup [0..\min(63, 31+r)] = [0..63]$（对任意块内起始偏移 $r \in [0..63]$ 恒成立），`hard_sym` 侧连续分配 96 个 PBA 端口必完整跨越至少一个 `64` 端口区间，而 `cone` 侧执行 **Pass 1（随机相位 `phase1`）+ Pass 2（半周期正交相位 `(phase1 + 32) & 63`）** 遍历全部 `1,008` 个桶，在数学上保证 **`100%` 确定性抽屉碰撞（至少命中 `>= 2` 个精确端口）**，同时对纯随机 64K CGNAT 保持 `2,496` 个互不重复端口的均匀生日覆盖（理论单轮命中率 `> 97.6%`）。
2. **多板卡 STUN 基址邻域优先扫描（`<= 6` 基址 + `±24` PBA 块螺旋）**：
   - 提取同一公网 IP 下最多 **`6` 个已观测 STUN 端口**作为 `validBases`（覆盖主套接字在 `host.p2p.open` / `host.p2p.candidates` trickle 阶段陆续汇聚的多板卡样本；在 `hard_sym` 下额外并发探测 Tier-1 Relay STUN `34780/34781`，仅纳入公网 IP 与 Tier-0 一致的样本以严格剔除代理出口 IP）。
   - 扫描器启动前若收到新 trickle 候选自动无损富集 `basePorts`；启动后优先螺旋扫描已观测 PBA 块及其 `±24` 个相邻 `64` 端口块，使同板卡分配与 `+6..+17` 块跳跃在 `< 0.9s` 内快速命中，随后无缝切入全局 Fisher-Yates 洗牌的 Pass 1 / Pass 2 / Pass 3 晶格。
3. **校园网 IDS 安全限速与双通道错峰调度**：
   - `cone` 侧严格复用**唯一主 `srflx` 套接字**按 **`400 pps`（每 `10ms` 发 `4` 包，总预算 `2,496` 包 ≈ `6.24s`）** 平滑探测，不额外占用本机端口；
   - `RemoteDesktop`（`340ms`）与 `SessionP2P`（`520ms`）采用错峰启动延迟，避免并发扫描冲击家用路由器 `conntrack` 表；`SessionP2P` 握手截止期设为移动端 `9.6s` / Host `10.8s`；
   - **双 `hard_sym × hard_sym` 硬熔断**：两端均为随机对称 NAT 时严禁开启辅助套接字或端口扫描，零无效发包直接走 E2EE Relay。

### 2.2 防 `nf_conntrack` 反向污染协议（Short-TTL `IP_TTL = 5` 开洞 + `RemoteDesktop` 两阶段引导与换口自愈）

1. **Short-TTL（`IP_TTL = 5`）短跳数 CGNAT 开洞与命中即恢复 `TTL = 64`（Protocol / Host / Android / iOS 全端对齐）**：
   - `hard_sym` 侧 96 个辅助套接字面向公网目标建洞时：
     - **Wave 1**（`20ms` 延迟后按 `4 个 / 5ms` 平滑开启，避免蜂窝空口突发丢包）、**Wave 2**（`+180ms` 空口 HARQ 丢包双敲补发）以及 **Refresh #1、#2**（`1.6s` 周期刷新）统一设置单播 **`IP_TTL = 5`**；
     - 数据包穿过手机 5G UPF（第 1 跳）及运营商 5G CGNAT（第 2–3 跳）将 96 个 `APDF` 映射与回包针孔全部建立后，在第 5 跳运营商骨干网内自然耗尽 TTL 消亡，**绝不提前抵达第 10–12 跳的校园网/家用防火墙产生 `UNREPLIED` 污染**；
     - 当 `cone` 侧扫描包保住原始公网端口顺利穿入任一辅助针孔的**同一微秒**，胜出套接字在发回确认包与 KCP `HS1` 前同步恢复 **`IP_TTL = 64`** 并扩容至 `4 MiB / 1 MiB` 收发缓冲（同时关闭其余 95 个辅助套接字）；第 3–5 轮兜底刷新亦自动切回 `IP_TTL = 64` 以兼容 `<= 4` 跳同城近邻或纯 Full-Cone 路由器。
2. **`RemoteDesktop` 两阶段公网 `srflx` 暴露（`1.2s` 兜底）与超时污染换口自愈（兼容旧版空候选启动客户端）**：
   - **Two-Stage Bootstrap Offer（`remote-desktop-manager.ts`，`REMOTE_DESKTOP_UDP_BOOTSTRAP_RELEASE_MS = 1_200`）**：当 `host.desktop.start` 尚未携带客户端公网 IPv4 `udpCandidates`（如线上旧版 TestFlight iPad）且 Host 拥有局域网/Tailscale/IPv6 候选时，`Offer #1` 仅下发私网/Overlay/IPv6 候选（保持局域网与 IPv6 `< 25ms` 秒通，同时唤醒客户端绑定本地 UDP 套接字并发起 STUN，防止未完成 STUN 的客户端提前盲打污染 Host 公网端口）；待 `host.desktop.configure` 上报客户端公网 `srflx`（或 `1.2s` 兜底到期，含异步 UPnP / 迟到 STUN 动态补挂定时器保护）后，Host **先按 `0ms + 12ms` 双包连发出站打洞包抢占本机 `218.194.32.1` `nf_conntrack` 出站所有权**，再立即推送携带完整公网 `srflx`（保持同一 `sessionKey` 与 `token`，确保客户端复用原绑定端口不重绑）的 `Offer #2`。
   - **Fresh-Port Rebind Recovery（`remote-desktop-udp.ts` `rebindPrimaryIpv4Port`）**：若极端弱网下客户端 STUN 耗时超过 `1.2s` 才回传 `configure`（导致 `1.2s` 兜底先触发使原端口 `P1` 被对端抢先入站污染为 `UNREPLIED`），Host 在收到延迟公网 `configure` 时自动绑定全新本地/公网端口 `P2`（先绑 `P2` 再关 `P1` 防端口复用）、抑制中间态通知刷新 STUN 后先行从 `P2` 出站双包开墙，再下发保持同一 `sessionKey` 与 `token` 的 `Offer #3` 完成自愈。

### 2.3 移动端物理蜂窝网卡直绑、单线程 `Os.poll` 多路复用与 Fake-IP 防护

1. **Android `MulticastSocket(0)` + 单线程 `android.system.Os.poll`（`RemoteDesktop.kt`）**：
   - 彻底移除辅助通道对 NIO `DatagramChannel` 的依赖，统一采用持有真实 `PlainDatagramSocketImpl`（`sock.channel == null`）的 `java.net.MulticastSocket(0)`：既原生支持 `timeToLive`（辅以 `Os.setsockoptInt(..., IP_TTL)` 双保险），又与主套接字 100% 走同一官方 `Network.bindSocket(DatagramSocket)` 物理 5G 网卡直绑路径，彻底穿透本机 Clash/Sing-box VPN。
   - 通过官方公开 API `ParcelFileDescriptor.fromDatagramSocket` + `android.system.Os.poll(StructPollfd[], 18)` 在**单条 `orbis-udp-bday-rx` 守护线程**内完成 96 路非阻塞轮询；一旦提名胜出套接字，立即释放其余 95 个套接字及全部 `dup` PFD，并在同一线程无缝切换为阻塞式内核 `receive()` 承载 60fps 视频与 KCP 数据流（无线程切换空窗；桌面 JVM 单测环境下自动切换轻量回退读线程）。
   - **1.5s 单调时钟物理网络快照缓存（`resolveCachedPhysicalNetworkSnapshot`）**：将 96 路建洞期间的 `ConnectivityManager` / `getifaddrs` 检查收敛为最多 1 次（耗时从 `5.5s` 降至 `< 120ms`），并在 `teardownBirthdayState` 中内置 `effectiveKeepSocket` TOCTOU 保护锁。
2. **iOS `IP_BOUND_IF` + GCD `DispatchSourceRead` + `IP_TTL`（`RemoteDesktop.swift`）**：
   - 96 路 POSIX `AF_INET` 辅助套接字直接继承物理蜂窝接口 `IP_BOUND_IF` 索引穿透 `utun` 代理，配合 `setsockopt(fd, IPPROTO_IP, IP_TTL, ...)` 执行相同的 `TTL = 5 -> 64` 生命周期与 `startSession` 预热。
3. **全端 Fake-IP（`198.18.0.0/15` + `28.0.0.0/8`）拦截与并发 JSON DoH**：
   - Host、Android、iOS 统一将 `28.0.0.0/8` 纳入代理 Fake-IP 拒绝集；当系统 DNS 返回 Fake-IP 时并发竞速国内（`223.5.5.5`、`223.6.6.6`）与海外（`1.1.1.1`）HTTPS JSON DoH 并缓存 `10min`。

---

## 3. 代码指针

- `@orbis/protocol`：`packages/protocol/src/remote-desktop.ts`（`buildBirthdayScanPorts` 64 端口对齐 `1,008` 桶晶格、`<= 6` 多基址、Short-TTL 与错峰常量、Fake-IP `28.0.0.0/8` 分类）
- `@orbis/host`：
  - `packages/host/src/remote-desktop-udp.ts`（双向生日碰撞状态机、Short-TTL 开洞、`rebindPrimaryIpv4Port`、多基址 trickle 富集、DoH 缓存与 Tier-1 代理出口隔离）
  - `packages/host/src/remote-desktop-manager.ts`（两阶段公网 `srflx` 引导 Offer 与出站先行打洞）
  - `packages/host/src/session-p2p-manager.ts`、`host-service.ts`、`device-link.ts`（`520ms` 错峰扫描、`10.8s` 握手窗口、早期 trickle 候选在线冲刷、启动期 STUN DoH 预热与 `session.p2p` 结构化诊断落盘）
- `Android`：`android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt`、`SessionP2pTransport.kt`（96 路 `MulticastSocket(0)` 物理网络直绑、单线程 `Os.poll` 多路复用、`TTL = 5 -> 64`、`1.5s` 物理网络快照缓存、TOCTOU 胜出套接字保护）
- `iOS`：`ios/Orbis/Orbis/RemoteDesktop.swift`、`SessionP2PTransport.swift`、`OrbisStore.swift`（`IP_BOUND_IF` 96 路辅助 FD、`TTL = 5 -> 64`、64 端口 PBA 扫描器、冷启动 UDP 预热）

---

## 4. 验证记录

1. **跨平台自动化测试套件**：
   - `packages/protocol/src/remote-desktop.test.ts`、`packages/host/src/remote-desktop-campus-nat.test.ts`（17 项校园网/运营商 NAT 矩阵）、`packages/host/src/remote-desktop-manager.test.ts`（含 `UNREPLIED` `nf_conntrack` 污染仿真与两阶段引导恢复）、`packages/host/src/session-p2p-manager.test.ts` 全部通过。
   - Android `RemoteDesktopTest.kt`（含 64 端口 PBA 最大间隙 `<= 34` 抽屉覆盖断言、200 轮随机 CGNAT 蒙特卡洛碰撞率断言、`MulticastSocket` `sock.channel == null` 物理网卡直绑防回退断言及端到端媒体/KCP 晋升测试）全部通过。
   - iOS `RemoteDesktopTests.swift` 全部通过。
2. **校园网 × 中国移动 5G（双端开启 Clash TUN 代理）实网连续验收**：
   - 环境：Windows Host `Orbis WIN 9RVK58I9KJU`（`192.168.1.109 -> TL-XDR3010 -> 校园网边界防火墙 218.194.32.1 -> 218.194.32.101`，开启 Clash Meta TUN）× Android 真机（中国移动 5G `10.7.154.71 -> 39.144.137.197`，开启 Clash VPN `28.0.0.0/8` Fake-IP TUN，无端到端 IPv6）。
   - 结果：从修复前连续 `0 / 23`（`0%`）提升至修复后 **`5 / 5 = 100%` 连续一把直连命中**（`SessionP2P` 激活耗时 **`1.77s` / `2.77s`**，KCP 握手 `+3~5ms` 完成；`RemoteDesktop` P2P 视频流直连激活耗时 **`2.82s` / `2.84s` / `4.36s`**，跨 5 个不同 CGNAT 板卡端口 `7864`、`32422`、`60692`、`49511`、`23491` 稳定保活流式传输；切回 Wi‑Fi `171.213.189.185` 耗时 **`220ms`**）。

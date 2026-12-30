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

### 2.2 防 `nf_conntrack` 反向污染协议（阶梯式 Short-TTL `3 -> 5 -> 7 -> 64` + `RemoteDesktop` 两阶段引导与换口自愈）

1. **阶梯式自适应 Short-TTL（`IP_TTL = 3 -> 5 -> 7 -> 64`）CGNAT 开洞与命中即恢复 `TTL = 64`（Protocol / Host / Android / iOS 全端对齐）**：
   - 针对静态 `TTL = 5` 在 `<= 4` 跳同城同运营商近邻下可能穿达对端防火墙、以及在 `>= 6` 跳深层酒店/宿舍嵌套路由下前 `4.8s` 无法触达最外层 CGNAT 的双向盲区，`hard_sym` 侧 96 个辅助套接字采用**阶梯递增跳数（`birthdayOpenerTtlForStage`）**：
     - **Wave 1**（`+20ms` 后按 `4 个 / 5ms` 平滑开启）：单播 **`IP_TTL = 3`**，穿过手机 5G UPF（第 1 跳）及 2–3 跳运营商 CGNAT 建立 96 个回包针孔后即刻消亡，**对 4 跳同城近邻的 `nf_conntrack` 防火墙亦完全隐身（`0` `UNREPLIED` 污染）**；
     - **Wave 2**（`+180ms` 空口 HARQ 丢包双敲补发）：单播 **`IP_TTL = 5`**，在远端扫描器（`340ms / 520ms`）发包前打通 4–5 跳双层路由 + CGNAT；
     - **Refresh #1**（`+1.6s`）：单播 **`IP_TTL = 7`**，覆盖 6–7 跳深层政企/酒店/校园嵌套 CGNAT，同时仍在抵达 10–14 跳跨网防火墙前自然消亡；
     - **Refresh #2..#5**（`+3.2s..+8.0s`）及**命中提名瞬间**：一旦任一辅助针孔收到对端扫描包，胜出套接字在发回确认包与 KCP `HS1` 前同步恢复 **`IP_TTL = 64`** 并扩容至 `4 MiB / 1 MiB` 收发缓冲（同时关闭其余 95 个辅助套接字）；后续兜底刷新亦自动切回 `IP_TTL = 64`。
2. **`RemoteDesktop` 两阶段公网 `srflx` 暴露（`1.2s` 兜底）与超时污染换口自愈（兼容旧版空候选启动客户端）**：
   - **Two-Stage Bootstrap Offer（`remote-desktop-manager.ts`，`REMOTE_DESKTOP_UDP_BOOTSTRAP_RELEASE_MS = 1_200`）**：当 `host.desktop.start` 尚未携带客户端公网 IPv4 `udpCandidates`（如线上旧版 TestFlight iPad）且 Host 拥有局域网/Tailscale/IPv6 候选时，`Offer #1` 仅下发私网/Overlay/IPv6 候选（保持局域网与 IPv6 `< 25ms` 秒通，同时唤醒客户端绑定本地 UDP 套接字并发起 STUN，防止未完成 STUN 的客户端提前盲打污染 Host 公网端口）；待 `host.desktop.configure` 上报客户端公网 `srflx`（或 `1.2s` 兜底到期，含异步 UPnP / 迟到 STUN 动态补挂定时器保护）后，Host **先按 `0ms + 12ms` 双包连发出站打洞包抢占本机 `218.194.32.1` `nf_conntrack` 出站所有权**，再立即推送携带完整公网 `srflx`（保持同一 `sessionKey` 与 `token`，确保客户端复用原绑定端口不重绑）的 `Offer #2`。
   - **Fresh-Port Rebind Recovery（`remote-desktop-udp.ts` `rebindPrimaryIpv4Port`）**：若极端弱网下客户端 STUN 耗时超过 `1.2s` 才回传 `configure`（导致 `1.2s` 兜底先触发使原端口 `P1` 被对端抢先入站污染为 `UNREPLIED`），Host 在收到延迟公网 `configure` 时自动绑定全新本地/公网端口 `P2`（先绑 `P2` 再关 `P1` 防端口复用）、抑制中间态通知刷新 STUN 后先行从 `P2` 出站双包开墙，再下发保持同一 `sessionKey` 与 `token` 的 `Offer #3` 完成自愈。

### 2.3 移动端物理蜂窝网卡直绑、单线程 `Os.poll` 多路复用与 Fake-IP 防护

1. **Android `MulticastSocket(0)` + 单线程 `android.system.Os.poll`（`RemoteDesktop.kt`）**：
   - 彻底移除辅助通道对 NIO `DatagramChannel` 的依赖，统一采用持有真实 `PlainDatagramSocketImpl`（`sock.channel == null`）的 `java.net.MulticastSocket(0)`：既原生支持 `timeToLive`（辅以 `Os.setsockoptInt(..., IP_TTL)` 双保险），又与主套接字 100% 走同一官方 `Network.bindSocket(DatagramSocket)` 物理 5G 网卡直绑路径，彻底穿透本机 Clash/Sing-box VPN。
   - 通过官方公开 API `ParcelFileDescriptor.fromDatagramSocket` + `android.system.Os.poll(StructPollfd[], 18)` 在**单条 `orbis-udp-bday-rx` 守护线程**内完成 96 路非阻塞轮询；一旦提名胜出套接字，立即释放其余 95 个套接字及全部 `dup` PFD，并在同一线程无缝切换为阻塞式内核 `receive()` 承载 60fps 视频与 KCP 数据流（无线程切换空窗；桌面 JVM 单测环境下自动切换轻量回退读线程）。
   - **1.5s 单调时钟物理网络快照缓存（`resolveCachedPhysicalNetworkSnapshot`）**：将 96 路建洞期间的 `ConnectivityManager` / `getifaddrs` 检查收敛为最多 1 次（耗时从 `5.5s` 降至 `< 120ms`），并在 `teardownBirthdayState` 中内置 `effectiveKeepSocket` TOCTOU 保护锁。
2. **iOS `IP_BOUND_IF` + GCD `DispatchSourceRead` + `IP_TTL`（`RemoteDesktop.swift`）**：
   - 96 路 POSIX `AF_INET` 辅助套接字直接继承物理蜂窝接口 `IP_BOUND_IF` 索引穿透 `utun` 代理，配合 `setsockopt(fd, IPPROTO_IP, IP_TTL, ...)` 执行相同的阶梯 `TTL = 3 -> 5 -> 7 -> 64` 生命周期与 `startSession` 预热。
3. **全端 Fake-IP（`198.18.0.0/15` + `28.0.0.0/8`）拦截与并发 JSON DoH**：
   - Host、Android、iOS 统一将 `28.0.0.0/8` 纳入代理 Fake-IP 拒绝集；当系统 DNS 返回 Fake-IP 时并发竞速国内（`223.5.5.5`、`223.6.6.6`）与海外（`1.1.1.1`）HTTPS JSON DoH 并缓存 `10min`。

### 2.4 全拓扑边界收口：`ADM` 同主机双端口识别、双 `Easy-Sym` 对角线对齐、`940B` PMTU 黑洞缩包自愈与同出口校园网防 Hairpin 直连

1. **同主机双端口 STUN（`34780 / 34781`）区分 RFC 4787 `ADM` 与真 `APDM` + 双端 `Easy-Sym × Easy-Sym` 对角线对齐**：
   - 政企防火墙（FortiGate、华为 USG）常实现 **Address-Dependent Mapping（`ADM`：换目标 IP 才换端口，对同一目标 IP 的不同端口保持恒定源端口）**。传统异 IP 双 STUN 会因 `|p1 - p0| > 16` 将其误判为 `hard_sym`，与 5G 对端相遇时误触发 `hard_sym × hard_sym` 熔断。
   - 四端统一在 Tier-0 初判为 `hard_sym` 时并发探测同一 Relay 主机上的双端口 Tier-1 STUN（`34780` 与 `34781`，严格按 `ip in provenWanIps` 过滤剔除代理出口）：若同一主机不同端口返回**相同公网映射端口**，则精确归类为 `natKind = "easy_sym", portDelta = 0`（证明对单一对端 IP 具备恒定端口，解除 `ADM × ADM` 与 `ADM × hard_sym` 误熔断，允许其作为恒定源端口扫描端或开洞目标）；反之如中国移动 5G CGNAT（实测 `34780 -> 27005`、`34781 -> 27006` 端口不同）则保持 `hard_sym`。
   - 当本端为顺序步进 `easy_sym`（`portDelta != 0`）时，`baseTargets` 自动剔除同一公网 IP 下较早的旧 STUN 历史端口、仅保留最新公网端口，防止旧 STUN 端口白白消耗本机顺序 NAT 步长，从而使 `Easy-Sym × Easy-Sym` 双端 `k = 1..16` 线性预测严格落在 $(P_A + k\cdot\Delta_A) \leftrightarrow (P_B + k\cdot\Delta_B)$ 对角线上同步碰撞。
2. **隧道 Path MTU 黑洞动态缩包自愈（`1200B -> 940B`，`REMOTE_DESKTOP_UDP_SAFE_MTU_DATAGRAM_BYTES`）**：
   - 在校园 IPSec/GRE、PPPoE 叠加 WireGuard/VPN 或政企 5G 切片网络中，真实 Path MTU 可能低至 `1050~1180B`，导致 `60B` `ORBU` 握手激活 P2P 后 `1200B` 视频分片全部被静默丢弃。
   - `RemoteDesktopUdpTransport.checkLiveness()` 在首次未证明媒体 MTU（`!hasProvenMediaMtu`）且 `60B` 控制包仍存活（非断网）的情况下，到达 `52%` 黑洞阈值（`~780ms`）时**不再直接放弃 P2P 退回 `2.5 Mbps` 中继**，而是自动将最大 UDP 媒体报文从 `1200B` 下调至 **`940B`（`900B` 载荷分片）**，清空未确认旧大包并回调 `onMtuClamped` 立即触发编码器重发 `<= 940B` 分片的 IDR 关键帧，保住 `30+ Mbps` 满血 UDP P2P 直连；若缩包至 `940B` 后仍被丢弃（真全大包封锁），再正常回退 E2EE Relay。
3. **同公网出口校园网/园区网“无 Hairpin 回环”跨子网穿透与 `100.64.0.0/10` 双路并发**：
   - 当检测到本端与对端拥有**相同的公网 IPv4 `srflx`**（如寝室子路由后的电脑与图书馆校园 Wi‑Fi 上的手机/iPad 共享校园总出口 `218.194.32.101`，而校园边界网关丢弃 NAT Hairpin 回环包）且对端携带私网/园区网候选（`10.x`、`172.16..31.x`、`192.168.x`、`100.64..127.x`）时：
     - 自动抑制针对共享公网 IP `218.194.32.101` 的无效 `2,496` 包自回环生日扫描；
     - 将相邻端口预测（`+1..+6, -1, -2` 或 `delta * k`）直接切换至对端**校园大内网 / 子路由私网 IPv4 候选**，并在 `100.64.0.0/10`（RFC 6598 校园网 IPoE / CGNAT 与 Tailscale 重叠段）上同时从 Tailscale Overlay 套接字与物理网卡主套接字并发 Happy-Eyeballs 发包，实现 `1~2ms` 校园大内网 L3 直连。

### 2.5 四项第一性原理协议不变量（First-Principles Protocol Invariants）

为彻底消除多路径切换、通道复用、内核句柄所有权与多出口 NAT 采样下的边缘耦合缺陷，协议栈在四端强制维持以下 4 条不变量：

1. **Invariant 1 — `PathEpoch` 路径作用域大包可达证明、黑洞惩罚统一门禁与通道正交性**：
   - Path MTU 与黑洞惩罚均绑定**特定 `(localSocket, remoteIp, remotePort)` 物理路径纪元（`PathEpoch`）**而非会话全局布尔值：每次切换活跃对端五元组均开启全新 `PathEpoch` 并重置 MTU 证明与 `1200B` 初始分片探针；`#isPeerPenalized` 媒体黑洞惩罚对 `v2` 与旧版全部入站激活入口统一生效。未协商 `host.p2p.v2` 的 `v0.1.37` 旧端会话在当前路径 `1.2s` 鲜活窗口内仅允许严格更高优先级（`<`）的探测包抢占（同级 `<=` 流包仅用于旧端单路漫游接管）；协商 `host.p2p.v2` 后则严格移交 `§2.6` 单端显式提名控制。
   - **通道正交性与额度解耦**：仅当本纪元内**整帧发完且最大分片 `> 940B` 的活跃路径 UDP 帧自身收到精确 `frame.ack`** 时，才认定当前 `PathEpoch` 已证明全尺寸 MTU；E2EE 救援关键帧、`clearMediaExpected()`、小帧（`<= 940B`）累计 ACK 及 `< 940B` 尾分片 `NACK` 均无权清零或伪造大包可达证明。回退 E2EE 后，旧版客户端经受罚 UDP 路径送达的认证 `frame.ack` 仅允许释放 E2EE 在途帧窗口额度（`creditOnly`），绝不证明 UDP 存活或重置 PLI 计数。触发 `940B` 缩包时同步清空 `#chunkCache` 历史 `1200B` 分片缓存。
2. **Invariant 2 — `(socket, pfd)` 同生命周期句柄与单调 `PROBING -> NOMINATED -> CLOSED` 状态机 + 有界开洞池**：
   - 在 Android API 26–28 上 `ParcelFileDescriptor.fromDatagramSocket` 共享底层 `fd` 所有权，因此 `BirthdayAuxEntry` 的 `(socket, pfd)` 强制绑定同生共死（严禁在保留 `socket` 时提前关闭 `pfd`），并在 `birthdayLock` 互斥锁内原子迁移至 `NOMINATED` 且通过存活 `pfd` 恢复单播 `IP_TTL = 64`，从根源阻断后台 `Wave 2 / Refresh` 协程将已晋升套接字的 `IP_TTL` 回写为短跳数 `5 / 7`。
   - 96 路生日辅助套接字池严格遵循有界生命周期：完成 5 轮保活刷新后宽限 `2.5s`（总计约 `10.5s`）若仍未命中，四端自动回收全部 96 个辅助套接字及轮询线程/事件源，并记录 `exhaustedBirthdaySignature`；常规 Relay `state.read` 遥测轮询在本地网卡候选未变化时绝不清除耗尽签名，仅在真实网卡变更、前台唤醒或新会话时重置。
3. **Invariant 3 — 证伪优先（Falsification-First）NAT 分类层级（不做有状态上游端口计数猜测）**：
   - STUN 样本按物理套接字真实发包顺序排序，并严格按证伪顺序判定：`任意样本公网 IP 不一致（Multi-WAN 出口池轮询） -> hard_sym` $\rightarrow$ `全样本端口恒定 -> cone` $\rightarrow$ `同主机异端口（34780/34781）端口恒定且跨主机变端口 -> easy_sym (delta = 0, ADM)` $\rightarrow$ `全部非零相邻步长同号且 |step| <= 16 -> easy_sym (portDelta)` $\rightarrow$ `hard_sym`，防止多出口 CGNAT `[IP_A:30000, IP_B:46000, IP_A:30001]` 被误判为 `easy_sym` 拆毁生日辅助池。
   - 顺序 `easy_sym` 预测严格保持**无状态 16 端口有界窗口**（已知双方 `easy_sym` 时首轮优先发预测端口），显式放弃在终端猜测上游路由器不可见的跨阶段 NAT 端口消耗计数；极端双端线性对称 NAT 异步乱序错位直接交由 `1.5s` E2EE / KCP P2P 兜底。
4. **Invariant 4 — 单一地址空间本体论（`28.0.0.0/8` 全栈 Fake-IP 封禁 + 接口归属的 `100.64.0.0/10` 双路并发）**：
   - `28.0.0.0/8` 与 `198.18.0.0/15` 在四端候选分类器、网卡嗅探器与两阶段引导 `hasPublicIpv4UdpCandidate` 判定中统一定义为不可路由代理 Fake-IP，防止客户端 `28.0.0.1` 虚拟网卡伪装成公网候选提前释放 Host `srflx`。
   - `100.64.0.0/10`（RFC 6598）按**所属网卡类型**（物理网卡 = 校园网 IPoE / 运营商 CGNAT，含次级物理网卡 STUN；虚拟隧道网卡 = Tailscale / WireGuard，含 iOS 分流 VPN `IP_BOUND_IF` + `overlaySock4`）绑定本地候选端口，并在发包选路时先于单网卡 `/24` 快路径执行物理主套接字 + Overlay 套接字双路 Happy-Eyeballs 探测。

### 2.6 `host.p2p.v2`：单调候选代次、Controlling/Controlled 显式提名与连接实例级能力恢复

1. **能力门控与控制面/数据面降级解耦（`HOST_FEATURE_P2P_V2 = "host.p2p.v2"`）**：
   - Host 在 `device.ready.hostFeatures` 公告 `host.p2p.v2`，移动端见到公告后声明并在封包出口按当前 Relay 握手状态过滤扩展 JSON 字段（Android `forRelayP2pVersion`、iOS `relayPayload`），保证重握手前排队的旧请求发往降级 `v0.1.37` Host 时 100% 满足 `z.strictObject`。
   - Relay 临时断线（`relayHostSupportsP2pV2 = null`）仅立即停发 Relay 扩展 JSON，**不撤销**既有已认证 UDP Offer 的显式提名资格；仅在收到新 `device.ready` 明确确认对端不支持 `v2` 后，才降回 `v0.1.37` 零标志 `PING`。
2. **单调候选代次（`candidateGeneration`）与显式 IPv4 绑定动态对账（`reconcileRemoteCandidates`）**：
   - 彻底移除 Host `#latestRemotePortsByIp` 旁路累加表；`candidateGeneration` 从 `1` 单调递增，仅在本地端口重绑或物理网卡候选集合变化时升代。同代 Trickle 取并集，新代原子替换旧候选，乱序旧代直接丢弃；缺省代次视作 `v0.1.37` 的 `0` 代并在同一纯函数内保留 Cone 同公网 IPv4 换口淘汰旧端口；生日 opener 签名仅取当前代次候选中该 IP 的有序去重端口（`birthdayOpenerSignature`）。
   - Host 物理网卡增删时按 IPv4 地址对账显式绑定套接字：存续网卡直接复用原 socket 端口与 STUN 样本（主次顺序切换不重绑）；活动网卡退役时升代重探已知远端候选并抑制 `interface_removed` 误销毁，移动端对新代先发非破坏性 `CHECK` 验证通过后再显式提名切路，保持原 `SessionP2P` KCP `conv` 不断流迁移。
3. **ICE Controlling（App）与 Controlled（Host）显式 `CHECK` / `NOMINATE` 分离（`decidePathNomination`）**：
   - **App（Controlling）**：普通 `CHECK`（`ORBU` `KIND_PING` `header[5] = 0x00`）仅测量连通性与 RTT；选定胜出路径立即及保活期发送带提名标志的 `PING`（`header[5] = 0x01`：`REMOTE_DESKTOP_UDP_PING_FLAG_NOMINATE` / `ORBU_PROBE_FLAG_NOMINATE` / `orbuProbeFlagNominate`，纳入 AES-256-GCM AAD 防篡改）；活跃路径下行静默 `>= 250ms` 时下一探测 tick 自动递增 `clientSeq` 重新提名，无需等超时即穿透透明 NAT 端口重绑。
   - **Host（Controlled）**：`CHECK` 绝不切换 `#peer` 或刷新 `#lastVerifiedAt`；`NOMINATE` 按 RFC-1982 `uint32` 环序单调接受更新序号（超过 `1200ms` 保鲜窗亦绝不回退旧序号，重复同序号仅在 `sameTuple` 续命）；无序号 `stream` 包（KCP/媒体/控制/NACK）仅允许冷启动首条路径（`highest == 0 && ageMs === undefined`）或刷新 `sameTuple`，彻底消除跨元组流包越权抢路。
4. **绑定真实认证连接实例的 `device.features` 原路应答与三端共享黄金向量**：
   - 因 Host `#deviceFeatures` 按 `deviceId` 全局维护且在任意非 P2P 握手时清空（`host-service.ts`），移动端收到未确认 `device.ready` 时必须按**解密该帧的真实认证连接实例引用**（`FeatureRoute`：Relay/LAN 绑定具体 `E2eChannel` 实例，P2P 绑定具体 `SessionP2pTransport` 实例，禁止走优先命中旧 KCP 的普通业务 `send()`，亦禁止仅按 `"lan"` / `"relay"` 路径名字符串跨代去重）原路回传 `device.features`，并保留待确认快照直至收到完整确认 `device.ready`（连接退役仅使旧发送凭据失效，切路时自动补发）；Host 对已生效的重复声明幂等原路重确认并补发最新候选（`publishCandidates`）。
   - `shared/p2p-state-machine-vectors.json` 作为跨端唯一事实源，直接驱动 TypeScript、Kotlin、Swift 三端生产地址分类、STUN 证伪、代次候选对账与路径提名转移测试。

---

## 3. 代码指针

- `shared/`：`shared/p2p-state-machine-vectors.json`（三端共享的地址分类、STUN 证伪、候选代次对账与 `CHECK/NOMINATE/stream` 提名状态机黄金向量）
- `@orbis/protocol`：
  - `packages/protocol/src/remote-desktop.ts`（`CandidateGenerationSchema`、`buildBirthdayScanPorts` 64 端口对齐 `1,008` 桶晶格、`<= 6` 多基址、阶梯 Short-TTL `3 -> 5 -> 7 -> 64`、Fake-IP `28.0.0.0/8` 分类）
  - `packages/protocol/src/session-p2p.ts`（`HOST_FEATURE_P2P_V2 = "host.p2p.v2"`、`candidateGeneration` 与 `supportsExplicitNomination` 严格 Schema 扩展）
- `@orbis/host`：
  - `packages/host/src/remote-desktop-udp.ts`（`reconcileRemoteCandidates`、`decidePathNomination`、`birthdayOpenerSignature`、`REMOTE_DESKTOP_UDP_PING_FLAG_NOMINATE`、显式 IPv4 网卡绑定动态对账、双向生日碰撞状态机、阶梯 Short-TTL 开洞、`rebindPrimaryIpv4Port`、`940B` PMTU 缩包与 `#isPeerPenalized` 门禁）
  - `packages/host/src/remote-desktop-manager.ts`（`updateDesktopUdp` 代次合并、两阶段公网 `srflx` 引导 Offer 与受罚路径 `creditOnly` `frame.ack` 解耦）
  - `packages/host/src/session-p2p-manager.ts`、`host-service.ts`、`device-link.ts`（`host.p2p.v2` 协商与幂等重确认、`publishCandidates` / `refreshCandidates` 退役网卡热迁移、`520ms` 错峰扫描与 `10.8s` 握手窗口）
- `Android`：
  - `android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt`、`SessionP2pTransport.kt`（`decidePathNomination`、`ORBU_PROBE_FLAG_NOMINATE`、`>= 250ms` 静默重提名、`(socket, pfd)` 同生命周期 `BirthdayAuxEntry` + 单线程 `Os.poll` 多路复用、阶梯 `TTL = 3 -> 5 -> 7 -> 64`、`~10.5s` 96-FD 自动回收）
  - `android/app/src/main/java/com/orbising/orbis/RelayClient.kt`、`LanTransport.kt`、`HostConnection.kt`（基于真实连接实例引用 `===` 的 `FeatureRoute` 原路 `device.features` 应答、断连失效重协商与封包期 `forRelayP2pVersion` 过滤）
- `iOS`：
  - `ios/Orbis/Orbis/RemoteDesktop.swift`、`SessionP2PTransport.swift`（`decidePathNomination`、`orbuProbeFlagNominate`、代次候选对账、`IP_BOUND_IF` + `overlaySock4` 双路并发、阶梯 `TTL = 3 -> 5 -> 7 -> 64` 与 96-FD 有界回收）
  - `ios/Orbis/Orbis/WebSocketTransport.swift`、`OrbisStore.swift`（携带连接代次的 `FeatureRoute` 原路能力协商与封包期 `relayPayload` 过滤）

---

## 4. 验证记录

1. **跨平台自动化测试套件与回归门禁**：
   - 统一回归门禁：`scripts/test-p2p-matrix.mjs`（`npm run test:p2p`，覆盖 TS / Swift / Android 多网络矩阵）与 `scripts/test-p2p-ios-simulator.mjs`（`npm run test:p2p:sim`，真实 iOS 模拟器双 Host NAT 重绑、黑洞回退 Relay、前台重打洞与 LAN 接管 `9/9` 全绿）。
   - `packages/protocol/src/remote-desktop.test.ts`、`packages/protocol/src/session-p2p.test.ts`、`packages/host/src/remote-desktop-campus-nat.test.ts`（含 `shared/p2p-state-machine-vectors.json` 黄金向量、显式 IPv4 网卡增删对账、`CHECK/NOMINATE` `uint32` 环序、同主机双端口 `ADM` vs 5G `APDM`、`TTL = 3->5->7->64`、`940B` PMTU 缩包及同出口校园网 `100.64.0.0/10` 穿透）、`packages/host/src/remote-desktop-manager.test.ts`、`packages/host/src/session-p2p-manager.test.ts` 及跨端生产信令联测夹具 `packages/host/src/session-p2p-rehandshake.fixture.mjs`、`session-p2p-roaming.fixture.mjs`（含与 `v0.1.37` 四象限严格 Schema / UDP 交叉互通）全部通过。
   - Android `RemoteDesktopTest.kt`、`SessionP2pTransportTest.kt`、`LanConnectionTest.kt`（含黄金向量、真实 `RelayClient + HostService` 退役网卡原 KCP 恢复与无 Relay 下 LAN 原地重连能力重声明）全部通过。
   - iOS `RemoteDesktopTests.swift`、`SessionP2PTransportTests.swift`、`StoreTests.swift`（含黄金向量与真实 `RelayTransport + OrbisStore` 退役网卡原 KCP 恢复）全部通过。
2. **校园网 × 中国移动 5G（双端开启 Clash TUN 代理）与线上 TestFlight iPad 实网连续验收**：
   - 环境 A（`NAT3 × 5G 多板卡 NAT4`）：Windows Host `Orbis WIN 9RVK58I9KJU`（`192.168.1.109 -> TL-XDR3010 -> 校园网边界防火墙 218.194.32.1 -> 218.194.32.101`，开启 Clash Meta TUN）× Android 真机（中国移动 5G `10.7.154.71 -> 39.144.137.197`，开启 Clash VPN `28.0.0.0/8` Fake-IP TUN，无端到端 IPv6）。从修复前连续 `0 / 23`（`0%`）提升至修复后 **`7 / 7 = 100%` 连续一把直连命中**（`SessionP2P` `1.77s ~ 3.85s` + `+3~14ms` KCP 握手；`RemoteDesktop` `2.82s ~ 4.36s`，跨 `7864`、`32422`、`60692`、`49511`、`23491`、`65152`、`35389` 等不同 CGNAT 板卡端口稳定传输）。
   - 环境 B（未升级的线上 TestFlight 版 iPad `v0.1.3 Build 24`，空候选 `start`）：外网 `171.213.189.185:40910` 连入校园网 `218.194.32.101:57917`，经两阶段引导 + 先行出站双包开墙后，从 `UDP ready` 到 **`RemoteDesktop UDP P2P activated` 全程仅 `85ms`**（收到 iPad 公网候选后 **`+15ms`** 1-RTT 锁死），`SessionP2P` **`235ms`** 直连成功。

---

## 5. 全拓扑演进路线图与物理边界（Phase-2 Roadmap）

除上述已落地机制外，针对移动弱网切换、严格封锁 UDP 的政企/酒店网络、晚高峰跨省 UDP QoS 限速及极端双随机 CGNAT 场景，规划以下两项演进扩展与一项物理边界准则：

### 5.1 弱网劣化前瞻双网卡预热迁移（Proactive Dual-Interface Pre-Warming）

- **已落地协议底座**：同一会话下不拆旧路径的候选升代（`candidateGeneration`）、备用候选对非破坏性探测（`CHECK`）及单序号原子切路（`NOMINATE`）已在 `§2.6`（`host.p2p.v2`）落地，消除了默认路由切换后因新旧候选混淆或流包误抢占造成的断流。
- **后续移动端增强目标**：手机走出室内（`Wi‑Fi -> 5G`）在系统默认路由真正切换前往往存在 `1~2s` 的 Wi‑Fi 边缘弱信号丢包期。后续可在移动端 `NWPathMonitor`（iOS）与 `ConnectivityManager.NetworkCallback`（Android）监测到 Wi‑Fi RSSI/RTT 劣化且蜂窝接口已就绪时，**先于 OS 默认路由切换**提前拉起蜂窝接口备用套接字并发起新代 `CHECK` 预打洞，在帧边界提前发出 `NOMINATE` 完成 `0` 丢帧热切。

### 5.2 封 UDP 网络与晚高峰跨省 UDP QoS 惩罚下的传输扩展（友好 UDP 端口、公网 TLS/TCP P2P 与 USB 有线直连）

- **目标场景**：
  1. 酒店、医院、机场或政企访客 Wi‑Fi 防火墙封禁 `1024..65535` 随机高端口 UDP（仅放行 `UDP 443` QUIC / `UDP 3478` 或仅放行 `TCP 80/443`）；
  2. 部分运营商晚高峰对跨省高码率 UDP 流量实施严苛 QoS 限速/随机丢包（而对 TCP 流不限速）；
  3. 飞机、高铁隧道或完全隔离的内网机房无可用无线网络。
- **规划设计**：
  1. **友好 UDP 端口兼听（`UDP 3478 / 8443 / 443`）**：桌面 Host 在高端口主套接字之外可选尝试兼听低阻断率友好 UDP 端口（如 `3478`、`8443`，具备权限且未冲突时可选 `443`），作为受限 Wi‑Fi 下的优先直连锚点。
  2. **公网 IPv6 / UPnP / 锥形 NAT 下的 E2EE TLS/TCP P2P 直连**：当检测到双端具备公网 IPv6、单侧 UPnP/NAT-PMP TCP 映射成功，或 UDP 因防火墙封禁/QoS 持续高丢包降级时，复用 Orbis 现成的高吞吐 `lan` E2EE TCP 二进制帧通道（支持 `SO_REUSEADDR` / `SO_REUSEPORT` TCP Simultaneous Open 双向 `SYN` 交叉打洞），在不经过云端中继的前提下跑满 `30~50 Mbps` 抗 UDP-QoS 直连流。
  3. **USB-C / Lightning 有线零网络直连（`usbmuxd` / `adb forward` / USB NCM）**：桌面 Host 自动探测本机 USB 连接的 iOS/iPadOS 设备（通过 macOS/Windows `usbmuxd` 本地套接字）与 Android 设备（通过 USB NCM / `adb` 本地回环隧道），作为 `rank = 0` 最高优先级物理路径提供 `< 0.5ms` 延迟、`4K 120fps` 零抖动有线投屏与 Stage 操控。

### 5.3 物理硬边界：双端纯随机多板卡 `APDM × APDM`（且无 IPv6）

- 当两端同时处于**纯随机多板卡对称 CGNAT（真 `APDM × APDM`）**且任一侧无公网 IPv6（例如电脑连接手机 A 的纯 IPv4 5G 热点，同时手机 B 通过纯 IPv4 5G 蜂窝网连入）时，双方每次改变目标端口均在多板卡 `64K` 空间内重新分配端口，双盲生日碰撞需双端同时维持数百个套接字并突发上万探测包，极易耗尽热点/移动网关 `conntrack` 表并触发运营商风控。
- **架构准则**：对此类真 `APDM × APDM` 组合，**坚持保持零发包硬熔断**；后续若需进一步压低该长尾场景的媒体延迟，应在境内低成本多线边缘节点部署**零密钥、零解密的无状态 `ORBU` UDP 转发器（Stateless Encrypted UDP Relay）**，仅按会话路由令牌透明转发端到端 AES-256-GCM 加密 UDP 报文，彻底消除跨洋 TCP/WebSocket 中继的队头阻塞。

# ADR-0120：跨平台轻量远程桌面、低延迟系统音频、国内/校园网 P2P 打洞与桌面操控 MCP

日期：2026-12-20（America/Los_Angeles）

Status: accepted（已实现并通过协议/Host/Relay/iOS/Android 单测、11 拓扑校园网 NAT 矩阵实验室、真实 OS 内核双 NAT 基准、Orbis MCC 实机与生产 Relay 双端口 STUN 部署验证）

关联：[ADR-0005](0005-receiver-driven-range-download.md)、[ADR-0010](0010-write-layer-slicing.md)、[ADR-0011](0011-nonce-slot-and-high-watermark.md)、[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0040](0040-bounded-inbound-delivery.md)、[ADR-0050](0050-fixed-lan-relay-routing.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0065](0065-native-quic-relay-transport.md)、[ADR-0104](0104-host-memory-footprint-and-tray-resources.md)、[ADR-0107](0107-proactive-foreman-orbis-bot.md)。

## Context

Orbis 已提供对本机 Coding Agent 会话、工具审批、共享工作区与资源监控的端到端远程协同，但桌面 GUI 实时交互与复杂网络穿透仍需完整闭环：

1. **桌面 GUI 闭环缺口**：浏览器 OAuth 回调、IDE/操作系统授权弹窗、可视化实验窗口（如 Qt / PsychoPy / X-Plane 数据面板）以及长耗时任务的音画状态核验，既需要手机端随时低延迟接入查看、听取系统声音与键鼠操控，也需要授权后的 MCP 客户端（Gemini MCP 与 Orbis Bot Foreman）按需截屏与模拟键鼠。
2. **轻量与许可证约束**：直接嵌入 Chromium Remoting / WebRTC 或重型第三方远控框架会引入庞大二进制体积、重量级 TURN 运维负担或 AGPL 许可证冲突；纯逐帧 JPEG 轮询在常规交互下带宽占用高且高分屏文字边缘模糊。
3. **Windows 显存编码与中继稳态帧率挑战**：部分 Windows 显卡桌面合成表面输出 `DXGI_FORMAT_B8G8R8A8_UNORM_SRGB` / `B8G8R8X8_UNORM_SRGB` 格式，且桌面静止或偶发脏帧时若编码器停顿或瞬时关键帧（IDR）冲高，极易打满 Relay / 代理 TCP 发送队列并引发「丢帧 → 请求 IDR → 再次拥塞」的 ~3 FPS 恶性循环。
4. **国内运营商与高校校园网（CERNET / CERNET2）复杂 NAT 环境**：
   - 实验室/宿舍普遍存在「子路由 `192.168.x.0/24` + 校园网出口 NAT / 多出口公网 IP 池（Multi-WAN）」的双层 NAT 结构；
   - 部分高校防火墙直接封禁标准 STUN `UDP 3478` 端口，且深信服（Sangfor）/ 锐捷（Ruijie）行为审计与 IDS 会对多套接字端口扫描（Birthday Spray）直接封禁内网终端；
   - 手机 5G 蜂窝网侧 IPv4 普遍处于运营商对称型 CGNAT（`hard_sym`）后，但同时具备与校园网 CERNET2（`2001:da8::/32`、`2001:250::/32`、`240c::/24`）及三大运营商（`240e::`、`2408::`、`2409::`）互通的原生全球单播 IPv6（`2000::/3`），仅受本端有状态 IPv6 SPI 防火墙入站拦截；
   - 开发机常驻 Clash / Mihomo / Sing-box TUN 透明代理：虚拟网卡劫持 `198.18.0.0/15`（Fake-IPv4）与 `fc00::/7`（Fake-IPv6 ULA，如 `fdfe:dcba:9876::1`），且若同时探测国内与海外 STUN，海外探测包经代理出口返回代理节点 IP，会与国内直连真实公网 IP 冲突，误触发 Multi-WAN `hard_sym` 判定并污染 `srflx` 候选地址。

因此，Orbis 采用「系统原生零 B 帧 H.264 纯显存硬编硬解 + 低延迟 `ORBA` IMA ADPCM 系统音频 + 按需拉起 `orbis-desktop-helper` + BDP 自适应流控（直连 60fps / 强制中继稳态 30fps）+ 面向国内与校园网的两级防代理污染 STUN、双栈 IPv6 SPI 穿墙、选择性分片 NACK、`360ms` 快速无感切换与 `ICE Restart` + 共享 MCP 桌面原语」的统一架构。

## Decision

### 1. 能力协商与向后兼容（ADR-0064）

- 保持 `PROTOCOL_VERSION = 19` 及协议 `18` 永久最低互通基线不变，不改动外层 WebSocket / QUIC Envelope、E2EE 握手或既有 `ArtifactChunkFrame` 二进制外层结构。
- 新增可选能力标识 `HOST_FEATURE_REMOTE_DESKTOP = "host.desktop.v1"`：
  - Host 在 `device.ready.hostFeatures` 中宣告 `"host.desktop.v1"`；
  - 支持远程桌面的 Android / iOS 客户端在 `device.features` 中回传 `"host.desktop.v1"`，Host 在 `device.ready.deviceFeatures` 确认后才接受 `host.desktop.*` 请求与推送音视频帧；
  - 未声明该能力的旧版客户端与旧版 Host 互不发送任何 `host.desktop.*` 消息。
- 控制面消息统一在加密 `ctl` 通道承载，所有新增网络与音频字段（`audioEnabled`、`natKind`、`portDelta`、`udpNatKind`、`udpPortDelta`）均为可选字段（`optional`），确保新旧构建完全兼容：
  - 设备 → Host：`host.desktop.state.read`、`host.desktop.start`、`host.desktop.configure`、`host.desktop.stop`、`host.desktop.frame.ack`、`host.desktop.input`、`host.desktop.clipboard`；
  - Host → 设备：`host.desktop.state`、`host.desktop.ended`、`host.desktop.cursor`、`host.desktop.clipboard.result`。

### 2. 按需拉起的独立原生子进程（`orbis-desktop-helper`）

所有屏幕采集、硬件 H.264 编码、系统环回音频采集、多屏枚举、键鼠/Unicode 注入与剪贴板读写统一由独立原生可执行文件 `orbis-desktop-helper` 承担，空闲时不常驻（0 常驻内存开销），仅在活跃远控会话或 MCP 桌面工具调用时按需拉起，会话结束且空闲超时后自动退出：

- **进程间通信与故障隔离**：Host Node 运行时通过标准输入/输出长度前缀帧（控制 JSON + `"ORBD"` 视频帧 + `"ORBA"` 音频包）与 Helper 通信；Helper 崩溃或系统权限受阻时独立退出并上报 `helper_error` / `permission_denied`，绝不影响 Host 主进程与 Coding Agent 会话。
- **macOS 实现（`packages/windows-host/macos/orbis-desktop-helper.swift`，随 `OrbisHost.app/Contents/MacOS/orbis-desktop-helper` 打包签名）**：
  - 视频采集与编码：`ScreenCaptureKit`（`SCShareableContent` / `SCStream`）低开销采集 + `CGDisplayCreateImage` 单张截图兜底；`VideoToolbox` `VTCompressionSession` H.264 硬件编码，强制 `kVTCompressionPropertyKey_RealTime = true`、`kVTCompressionPropertyKey_AllowFrameReordering = false`（0 B 帧），超长 GOP + 按需 `RequestIDR` 输出 Annex-B H.264（或 JPEG 降级帧）；
  - 系统音频采集：复用同一 `SCStream` 开启 `capturesAudio = true`、`excludesCurrentProcessAudio = true`，按 `24 kHz` 双声道采集系统混音，每 `20ms`（480 frames/ch）封装编码为 IMA ADPCM `"ORBA"` 帧；
  - 输入、剪贴板与权限：`CGEvent` 鼠标移动/按键/滚轮、虚拟键码、`CGEventKeyboardSetUnicodeString` Unicode 直通、`NSPasteboard` 读写，以及 `CGPreflightScreenCaptureAccess` / `AXIsProcessTrusted` 实时权限探针。
- **Windows 实现（`packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`，随 `OrbisHost` 同目录编译打包 `orbis-desktop-helper.exe`）**：
  - 视频采集与自动恢复：`DXGI Desktop Duplication`（`IDXGIOutputDuplication`）同时接受 `DXGI_FORMAT_B8G8R8A8_UNORM`、`B8G8R8X8_UNORM` 及 `_SRGB` 桌面纹理格式；遇分辨率切换、`ACCESS_LOST` 或锁屏切换时按 `600ms` 节流自动重建复制会话，并在 RDP / 无 DXGI 环境下自动回退 GDI `BitBlt`；
  - 纯显存零回读硬编与恒定节拍保帧（Constant-Cadence VRAM Pacing）：共享同一硬件 `ID3D11Device`（`D3D11_CREATE_DEVICE_VIDEO_SUPPORT`），GPU 纹理在显存内经 `ID3D11VideoProcessor` 直接色彩空间转换与缩放至 NV12 `IMFSample`，直喂 `Media Foundation` 硬件/同步 H.264 MFT（`CODECAPI_AVLowLatencyMode = TRUE`、`CODECAPI_AVEncMPVDefaultBPictureCount = 0`、紧凑 VBV 缓冲 `meanBps / 28` 抑制 IDR 尖峰）；当桌面未产生新脏帧时，按目标帧率节拍直接复送上一次显存 NV12 表面，由硬件编码器生成仅约数百字节的 `P_SKIP` 帧，消除帧率断崖跌落；
  - 系统音频采集：独立线程运行 WASAPI Loopback（`AUDCLNT_STREAMFLAGS_LOOPBACK | AUTOCONVERTPCM`，`32 kHz` 双声道 16-bit PCM），每 `20ms`（640 frames/ch）编码为 `648 B` IMA ADPCM `"ORBA"` 音频包（约 `128 kbps`）；桌面静音或无音频流输出时自动停发（0 空闲带宽）；
  - 输入、剪贴板与安全桌面：`SendInput`（含 `MOUSEEVENTF_VIRTUALDESK` 多屏虚拟桌面映射、`KEYEVENTF_UNICODE` 整句中文直通）、Win32 Clipboard API，以及 `LocalSystem` 服务令牌下可选 `WTSGetActiveConsoleSessionId` + `OpenInputDesktop("Winlogon")` 安全桌面切换。

### 3. 二进制媒体封帧（`ORBD` / `ORBA` / `ORBU`）与零队头阻塞流控

#### 3.1 视频帧头（`ORBD`，20 字节，最大载荷 `960 KiB`）

| 字节偏移 | 字段 | 类型 | 语义 |
| --- | --- | --- | --- |
| `0..3` | `magic` | `ASCII[4]` | 固定 `"ORBD"`（`0x4f 0x52 0x42 0x44`） |
| `4` | `codec` | `uint8` | `1 = h264`（Annex-B SPS/PPS/IDR/P），`2 = jpeg` |
| `5` | `flags` | `uint8` | `bit 0 = keyframe`（IDR 或完整 JPEG） |
| `6..7` | `width` | `uint16 BE` | 编码帧像素宽度（`1..65535`） |
| `8..9` | `height` | `uint16 BE` | 编码帧像素高度（`1..65535`） |
| `10..11` | `scalePercent` | `uint16 BE` | 显示器逻辑缩放百分比（如 `200` 表示 `2.0x` Retina/HiDPI） |
| `12..15` | `seq` | `uint32 BE` | 单调递增视频帧序号 |
| `16..19` | `timestampMs` | `uint32 BE` | 采集端单调时钟毫秒低 32 位 |
| `20..N` | `data` | `uint8[]` | 编码视频帧字节流 |

#### 3.2 系统音频包头（`ORBA`，16 字节，最大载荷 `16 KiB`）

| 字节偏移 | 字段 | 类型 | 语义 |
| --- | --- | --- | --- |
| `0..3` | `magic` | `ASCII[4]` | 固定 `"ORBA"`（`0x4f 0x52 0x42 0x41`） |
| `4` | `codec` | `uint8` | `1 = adpcm_ima`（4:1 低延迟有损压缩），`2 = pcm16le` |
| `5` | `channels` | `uint8` | 声道数（`1` 单声道或 `2` 立体声，IMA ADPCM 帧首含每声道 `4B` 预测器状态头） |
| `6..7` | `sampleRateDiv100` | `uint16 BE` | 采样率除以 `100`（如 `240 = 24 kHz`，`320 = 32 kHz`，`480 = 48 kHz`） |
| `8..9` | `sampleFrames` | `uint16 BE` | 每声道采样帧数（如 `20ms @ 32 kHz` 为 `640`） |
| `10..11` | `seq` | `uint16 BE` | 循环递增音频包序号 |
| `12..15` | `timestampMs` | `uint32 BE` | 采集端单调时钟毫秒低 32 位 |
| `16..N` | `data` | `uint8[]` | 编码音频载荷 |

#### 3.3 认证 UDP P2P 数据报（`ORBU`，MTU 安全上限 `1200 B`）

每个远控会话由 Host 生成独立的一次性 32 字节会话密钥 `sessionKey`（base64url）与鉴权令牌 `token`，经 E2EE `host.desktop.state.udpOffer` 下发。所有 `"ORBU"` 数据报均采用 **AES-256-GCM**（明文头部作为 AAD 参与完整性校验 + `12B` 随机 Nonce + 密文 + `16B` Auth Tag）：

| `kind` | 名称 | 明文头部（AAD） | 加密载荷（Plaintext） | 用途 |
| --- | --- | --- | --- | --- |
| `1` | `PING` | `8B`：`"ORBU"` + `1` + `0x00*3` | `token` + 可选 `4B uint32BE` 探测毫秒戳 | 双向打洞探测、对端鉴权锁定与主动 RTT 测量 |
| `2` | `PONG` | `8B`：`"ORBU"` + `2` + `0x00*3` | `token` + 回显 `4B uint32BE` 探测毫秒戳 | 确认双向可达、回算 UDP RTT 并触发最优路径提名 |
| `3` | `MEDIA` | `12B`：`"ORBU"` + `3` + `chunkIdxLo(u8)` + `chunkCountLo(u8)` + `((chunkIdxHi<<4)\|chunkCountHi)(u8)` + `frameSeq(u32BE)` | 单分片 `<= 1160 B` 的 `"ORBD"` 切片（整包 `<= 1200 B`，12-bit 分片上限 `4095` 片，`<=255` 片时第 7 字节恒为 `0x00` 向后兼容） | 免 IP 分片的 4K 原生大帧零队头阻塞视频传输 + 大帧 `1ms` 微步 Pacer |
| `4` | `AUDIO` | `8B`：`"ORBU"` + `4` + `0x00*3` | 单个完整 `"ORBA"` 音频包 | 独立于视频帧重组的原子低延迟音频投递 |
| `5` | `NACK` | `8B`：`"ORBU"` + `5` + `count(u8, 1..16)` + `flags(0x00=u8\|0x01=u16BE)` + `0x00` | `token` + `count * (frameSeq(u32BE) + chunkIndex(u8\|u16BE))` | 客户端向 Host 请求精确重传缺失的视频分片（自适应 8-bit/16-bit 索引） |

#### 3.4 双通道隔离与 BDP 自适应滑动窗口

- **E2EE 承载与客户端入站双车道（Inbound Dual Lanes）**：当走 LAN WebSocket 或 Relay E2EE 通道时，`"ORBD"` 与 `"ORBA"` 封装于 `ArtifactChunkFrame`（`runtimeId = "host:desktop"`，`transferId = sessionId`），复用 `outbound-mux.ts` `bulk` 通道与 `piece.ts` `8 KiB` 写入切片（ADR-0010）。Android（`InboundFrameLanes.kt`）与 iOS（`WebSocketTransport.swift`）在底层将二进制桌面媒体帧分流至独立的专用队列解密与解码，绝不阻塞 `ctl` / `msg` JSON 信令与 `frame.ack` 回传。
- **BDP 自适应在途窗口、全档位抗抖动 ABR 与 `IdleHold` 静帧冻结**：
  - 在途帧上限：E2EE `48` 帧（`REMOTE_DESKTOP_E2EE_MAX_IN_FLIGHT = 48`，字节窗口封顶 `1 MiB` 防止 TCP 缓冲膨胀）、UDP P2P `96` 帧（`REMOTE_DESKTOP_UDP_MAX_IN_FLIGHT = 96`，字节窗口 `max(2.5 MiB, targetBitrate * 0.35s)`，上限 `8 MiB`，超时陈旧帧 `2400ms` 自动清理）；
  - 全档位（`auto` / `sharp` / `fluency`）统一运行基于持续排队延迟（`queueDelayMs = rtt - baselineMinRtt`，直连抗 Wi-Fi AWDL 抖动门限 `<= 50ms`）与在途水位（E2EE `65%` / UDP `72%`）的软拥塞降码率保护，并在连续静止保活帧达 `2s` 时进入 `IdleHold` 冻结盲目上探；仅在窗口 `100%` 耗尽或底层 `canSendBulk` 水位满时才在封帧前丢弃新 P 帧并置 `needsKeyframe = true`（关键帧最小间隔 `180ms`）。
- **画质与帧率档位矩阵（客户端通过 `clientMaxFps` 上报 ProMotion / Android 90–120Hz 高刷能力，Host 结合显示器 `refreshHz` 在直连下自动协商 `60..120 fps`）**：

| 档位（`quality`） | 直连路径（LAN / Tailscale / UDP P2P） | 中继路径（Relay E2EE） | 适用场景 |
| --- | --- | --- | --- |
| `auto`（默认） | **`3840px`（原生 4K/Retina）@ `60..120fps` / `32..40 Mbps`** | `1600px @ 30fps / 2.5 Mbps` | 默认自动：打洞直连不砍 4K 分辨率并对齐高刷屏，中继稳态满 `30/30 fps` |
| `sharp`（清晰） | **`3840px`（原生 4K/Retina）@ `60..120fps` / `48..60 Mbps`** | `1920px @ 30fps / 3.8 Mbps` | 代码精读、高分屏细小文字核对与双指无损放大 |
| `fluency`（流畅） | **`2560px` @ `60..120fps` / `18..22.5 Mbps`** | `1280px @ 30fps / 1.5 Mbps` | 跨运营商广域网 P2P 高刷操控或弱网蜂窝移动环境 |

### 4. 国内与高校校园网（CERNET / CERNET2）P2P 打洞、快速切换与双端口 STUN 架构

#### 4.1 独立双栈套接字、物理网卡显式绑定绕过代理 TUN 与候选地址清洗排序

- **独立 `udp4` + `udp6`（`ipv6Only: true`）双栈与物理网卡防 TUN 劫持绑定**：
  - Host、Android 与 iOS 均分别建立独立 IPv4 与纯 IPv6（`IPV6_V6ONLY = 1`）未连接 UDP 套接字，规避双栈映射套接字在多网卡下 `::ffff:` 端口不一致问题，并统一配置 `4 MiB` 发送/接收缓冲吸收 4K/120fps 大帧突发分片；
  - **内核路由表零包探测 + 多网卡/双路径自适应防 TUN 劫持绑定（零机器特化）**：为兼容无 VPN 普通用户、多网卡主机（如同时存在内网专线网卡、外网 Wi-Fi、VMware `VMnet*`、VirtualBox Host-Only）、全流量代理 TUN（Clash / Mihomo / Sing-box / Surge `gvisor`）以及真实三层组网 VPN（Tailscale、WireGuard、ZeroTier、企业 OpenVPN/AnyConnect）：
    1. **Host（Node `dgram`）**：先通过零报文 UDP `connect()` 查询操作系统内核路由表（FIB）确定真实默认网关所在的物理网卡 IPv4（天然避开 VMware/VirtualBox 虚拟桥接网卡或无外网的次级内网卡排序陷阱）；仅当默认路由被用户态代理 TUN（`198.18.0.0/15`、Sing-box `172.19.0.1/30`、`Meta`/`Mihomo`/`Clash`/`Sing-box`）劫持时回退绑定最高优先级物理网卡，并为其余物理网卡及三层组网 VPN（`Tailscale`、`WireGuard`、`ZeroTier`、企业 `utun`/`tun`）各自绑定独立辅助 `udp4` 套接字；所有物理套接字并行参与 STUN 探测，入站握手自动记录接收套接字（`rxSocket`）对称回包；
    2. **Android（`ConnectivityManager`）**：声明 `ACCESS_NETWORK_STATE`；当系统无活跃 `TRANSPORT_VPN` 时完全采用原生单 `DatagramSocket` 交由系统多路径路由，零额外句柄开销；仅当检测到活跃 VPN 时，将主 `DatagramSocket` 绑定至 `NET_CAPABILITY_NOT_VPN + NET_CAPABILITY_INTERNET` 物理网络绕过代理 TUN 打洞，同时保留未绑定辅助 `overlaySocket` 在探测阶段对 RFC1918 / CGNAT 候选执行物理 + VPN 双路径并发 Happy-Eyeballs 探测；
    3. **iOS / macOS（POSIX `connect()` FIB 探测 + `IP_BOUND_IF`）**：先通过内核 UDP `connect()` 检查默认路由是否落在隧道接口上；无隧道劫持时使用原生单套接字路由，仅在默认路由被 `utun*`/`ipsec*`/`ppp*` 接管时对主套接字设置 `IP_BOUND_IF` 绑定物理 `en*` / `pdp_ip*` 接口，并配合未绑定 `overlaySock4` 对私网/组网地址执行双路径并发探测与 `verifiedSockFd` 锁定；
    4. **国内外并发 DoH Fake-IP 免疫解析**：优先调用系统原生 DNS（普通网络零 DoH 请求）；仅当系统 DNS 被 `any:53` 劫持返回 Fake-IP 或解析失败时，并发竞速国内（`223.5.5.5`）与海外全球（`1.1.1.1`）TLS:443 JSON DoH，兼顾国内校园网与海外自建用户。
- **冷启动并发信令无损缓冲与 0.5-RTT 双向对称锁定**：
  - 移动端在发送 `host.desktop.start` 前执行最长 `140ms` 的首轮 STUN 快速收敛（国内通常 `~25ms` 完成），并在收到新 `udpOffer` 时重同步本端 `srflx`；Host 在 `orbis-desktop-helper` 冷启动拉起期间对同 `sessionId` 的早期 `host.desktop.configure` 入队缓冲并立即触发 `punchCandidates`，杜绝冷启动竞态丢弃客户端公网候选；
  - 客户端收到 Host 打洞 `PONG`（`seq == 0`）或新 `prflx` 端点时立即在同套接字回发认证 `PING`，Host 同时接受认证 `PING` 与 `PONG` 完成路径提名，确保单侧 NAT3 端口受限锥形洞口一经敲开即在 `0.5 RTT` 内完成双向锁定。
- **代理虚拟网卡与不可路由地址清洗**：严禁通告 Clash / Mihomo / Surge / Sing-box Fake-IPv4（`198.18.0.0/15`）、非 Tailscale 的 Fake-IPv6 ULA（`fc00::/7`，仅白名单放行 Tailscale `fd7a:115c:a1e0::/48`）、Windows Teredo 隧道（`2001:0::/32`）、APIPA（`169.254.0.0/16`）、链路本地（`fe80::/10`）及多播地址。
- **候选地址优先级排序（Rank 越小越优先）**：
  1. `Rank 1..2`：物理网卡内网 IPv4（`192.168.0.0/16`、`10.0.0.0/8`、`172.16.0.0/12`，含同校跨楼栋三层路由直达）；
  2. `Rank 2`：原生全球单播 IPv6（`2000::/3`，涵盖 CERNET2 与国内三大运营商 5G IPv6，绕过运营商对称 IPv4 CGNAT，仅需双向 `PING` 敲开本端有状态 IPv6 SPI 防火墙）；
  3. `Rank 3`：Tailscale / WireGuard 虚拟直连地址（`100.64.0.0/10` 与 `fd7a:115c:a1e0::/48`）；
  4. `Rank 4`：容器/虚拟机桥接网卡（`vEthernet`、`docker`、`vmnet`、`wsl`）；
  5. `Rank 5`：公网 IPv4（同套接字 STUN `srflx` 反射地址与子路由 `NAT-PMP` 映射地址）。

#### 4.2 两级防代理污染 STUN 级联（Two-Tier Anti-Proxy-Pollution STUN Cascade）与生产双端口 STUN

- **问题根因**：在开启 Clash / Mihomo TUN 模式的终端上，国内 STUN 命中 `GEOIP,CN,DIRECT` 返回真实校园网/家宽出口 IP，而海外 Relay 域名/IP 命中代理规则经代理出口发包；若并发探测两类服务器，同一套接字会收到两个截然不同的公网出口 IP，被误判为 Multi-WAN `hard_sym` 并把海外代理节点 IP 混入候选列表。
- **两级串行级联策略（Host / iOS / Android 三端一致）**：
  - **Tier 0（国内直连级，首包 `160–180ms` 内联预算）**：在媒体 `udp4` 套接字上优先并发探测国内低延迟公网 STUN（`stun.miwifi.com:3478`、`stun.chat.bilibili.com:3478`、`stun.hitv.com:3478`）；若拿到 `>= 2` 个有效响应（足以完成双样本 NAT 分类），**立即采信并跳过 Tier 1**，零海外绕行、零代理污染；
  - **Tier 1（自建非 3478 穿透级，后台非阻塞按需级联）**：仅当 Tier 0 返回 `< 2` 个样本时（例如高校防火墙封禁 `UDP 3478` 端口，或终端位于海外网络），自动在后台向当前配置的 Orbis Relay 主机双非标端口（默认 `UDP 34780` 与 `UDP 34781`）发起第二级探测，且**仅在单级样本内部**独立计算 `classifyDualStunSamples`，探测完成后通过 `onCandidatesUpdated` 增量推送 `host.desktop.state`（Host 侧）或 `host.desktop.configure`（客户端侧），绝不阻塞首帧 E2EE 画面出图。
- **Relay 双端口无状态 STUN 服务与生产隔离部署**：
  - `@orbis/relay` 内置零依赖 RFC 5389 `Binding Request -> XOR-MAPPED-ADDRESS` 双端口响应器（`packages/relay/src/stun-responder.ts`，环境变量 `ORBIS_RELAY_STUN_PORTS`，单 IP `60 req/s` 速率限制）；
  - 生产服务器 `orbis-154` 采用宿主机级常驻服务 `orbis-stun.service`（`/opt/orbis/stun/orbis-stun.py`，`User=orbis-quic` 低权限沙箱，监听 `0.0.0.0:34780` 与 `0.0.0.0:34781`，常驻内存约 `8.8 MB`），并在 `/opt/orbis/shared/relay.env` 设置 `ORBIS_RELAY_STUN_PORTS=off`，使 STUN 端口与 Docker `orbis-relay` 蓝绿滚动重启彻底解耦、零丢包冲突。

#### 4.3 双样本 NAT 类型识别、校园网 IDS 安全红线与协同打洞

- **双样本 NAT 行为分类（`classifyDualStunSamples`）**：
  - 同一套接字向两个不同 STUN 端点发包，若返回的反射公网 IP 不一致（校园网/企业网 Multi-WAN 出口池），直接归类为 `hard_sym`；
  - 公网 IP 一致且映射端口差 `Δ = 0` 归类为 `cone`（Full / Restricted / Port-Restricted Cone）；
  - 公网 IP 一致且 `1 <= |Δ| <= 16` 归类为 `easy_sym`（规律递增对称型 NAT，记录有符号步长 `portDelta`）；
  - `|Δ| > 16` 归类为 `hard_sym`（随机端口对称型 CGNAT）。
- **校园网 IDS 防封禁红线与打洞矩阵**：
  - **严禁多套接字端口喷射（0 Multi-Socket Birthday Spray）**，全程仅使用单个媒体套接字发包，杜绝触发深信服/锐捷 IDS 扫描封禁；
  - `cone ↔ cone` 或 `cone ↔ hard_sym`（如校园网 `cone` 对手机 5G `hard_sym`）：双方对基础候选地址发送同步脉冲，`cone` 端发出的出站探测在本地 NAT 打通指向对端的锥形洞口，对端 `hard_sym` 发出的包命中该公网端口后由 `recvfrom` 动态学习真实源端口（`prflx`）完成反向锁定；
  - `easy_sym` 参与且对端非 `hard_sym`：仅在单套接字上按步长 `portDelta` 线性外推最多 `REMOTE_DESKTOP_CAMPUS_MAX_PREDICT_PACKETS = 16` 个相邻端口；
  - `hard_sym ↔ hard_sym` 且无可用全球 IPv6 / Tailscale 候选：直接保持 Relay E2EE 稳态传输，不做无效盲猜。
- **三拍同步微突发（3-Tick Micro-Burst：`0ms / +65ms / +160ms`）**：每次收到或更新远端候选列表时，立即在 `0ms`、`+65ms`、`+160ms` 连续发送三拍 `"ORBU" kind=1` 握手脉冲，确保在双方信令到达存在几十毫秒时差时，第二/三拍必能穿过双方刚建立的 IPv6 SPI / NAT3 有状态防火墙映射表（此后退回常规周期保活）。
- **后台非阻塞 `UPnP IGD`（`SSDP 1900`）+ RFC 6886 `NAT-PMP`（`UDP 5351`）双协议自动端口映射**：当本机位于私有网段（`192.168.x.x` / `10.x.x.x` / `172.16–31.x.x`）时，后台并行向网关发起 `UPnP IGD`（`WANIPConnection:1/2`、`WANPPPConnection:1`，绑定本机物理网卡地址绕过代理 TUN，自动回收本机陈旧 `OrbisRD` 映射并在会话结束时执行 `DeletePortMapping`）与 `NAT-PMP` 端口映射。国内绝大多数家用/实验室路由器（如 TP-LINK、小米、华为、华硕）默认开启 UPnP，`AddPortMapping(NewRemoteHost="")` 可将路由器从 `NAT3`（端口受限锥形）直接升级为 `NAT1`（Full Cone 全锥形），配合 Windows 安装器注册的 `edge=yes`（`EdgeTraversalPolicy = Allow`）防火墙规则，使手机 4G/5G 流量 `NAT4`（随机硬对称 CGNAT）的首包未知源端口也能在 `0.5 RTT` 内无阻穿透。
- **最优等级路径提名（Best-Rank Path Nomination）与 iOS POSIX 双栈 `prflx`**：
  - Host、Android 与 iOS 均按 `candidatePathPriorityRank`（`Loopback < LAN IPv4 < Global IPv6 < Tailscale < WAN IPv4`）对已验证连通的 UDP 路径打分：若公网 WAN 候选先一步返回 `PONG`，随后更低延迟的 LAN 或 CERNET2 IPv6 候选打通，传输层自动无感升级至更高优先级直连路径，同等级路径则保持锁定不抖动；
  - iOS 客户端采用未连接 POSIX `PF_INET` + `PF_INET6`（`IPV6_V6ONLY`）双套接字配合 `DispatchSource.makeReadSource` 与 `recvfrom`/`sendto`，支持任意非对称返回源端口的 `prflx` 锁定与底层 `ECN` / 缓冲调优。

#### 4.4 选择性分片重传（Selective NACK）、`360ms` 快速无感回退与 `ICE Restart`

- **2048 分片环形重传缓存、大帧 `1ms` 微步 Pacer 与 16-bit 选择性 NACK（`"ORBU" kind=5`）**：
  - Host 维护最近 `2048` 个已加密 `"ORBU" kind=3` 视频分片（约 `2.3 MiB`）的环形缓存，并对超过 `48` 分片的 4K IDR / 全屏滚动大帧按每 `1ms` `64` 片的微步 Pacer 平滑发出（新帧到达前自动冲刷前帧尾批，杜绝帧间乱序与浅路由突发丢包）；
  - 客户端重组器检测到帧内分片乱序空洞或新帧到达且旧帧缺失在可恢复窗口内（小帧 `<= 12` 片，大帧最高 `128` 片）时，立即发送 `kind=5` NACK（每片最多重传 `3` 次，`chunkIndex > 255` 时自动置 `flags = 0x01` 启用 16-bit 宽索引）；分片补齐即无损送入硬解器，避免微丢包触发高代价 4K IDR 重编；超出可恢复窗口则通过 `frame.ack(requestKeyframe=true)` 请求新 IDR（连续 `>= 2` 次 PLI 未恢复时自动借道无损 E2EE 救援单帧 IDR）。
- **双计时器快速故障回退（Sub-400ms Active-Stream Stall Failover）**：
  - 活跃推流期：当 UDP 路径连续积压 `>= 4` 帧未获客户端 `frame.ack` 且距上次确认已超 `360ms`（如 Wi-Fi 突然断流或 NAT 映射失效），Host 无需苦等数秒心跳超时，立即在 `< 400ms` 内无感切回 E2EE（LAN / Relay）通道并强制编码一帧新 IDR；客户端同样设有 `900ms` 活跃媒体看门狗主动发 `PING` 探测；
  - 画面静止空闲期：维持 `4000ms` 宽松保活超时，零误切。
- **网络切换与断流自愈 `ICE Restart`**：
  - 客户端监听系统网络路径变化（iOS `NWPathMonitor`、Android `ConnectivityManager.NetworkCallback`）以及 UDP 看门狗超时事件；一旦 Wi-Fi ↔ 5G 切换或 UDP 回退，立即在后台销毁旧 UDP 套接字、重新绑定新端口并执行两级 STUN 探测，通过 `host.desktop.configure(udpCandidates, udpNatKind, udpPortDelta)` 触发 Host 侧同步重建 UDP 会话重新打洞，期间 E2EE 视频与音频持续不断流。

### 5. 移动端原生交互、低延迟音频与双帧率路径 HUD（Android & iOS）

- **硬解渲染与有界音频抖动缓冲**：
  - 视频：Android `MediaCodec`（`video/avc` 低延迟）与 iOS `VideoToolbox` `VTDecompressionSession` 硬解（兼容 JPEG 降级帧）；
  - 音频：Android `AudioTrack`（`PERFORMANCE_MODE_LOW_LATENCY`）与 iOS `AVAudioEngine` / `AVAudioPlayerNode` 实时解码播放 `"ORBA"` IMA ADPCM / PCM16LE，内置 `6` 包（约 `120ms`）有界队列，超水位自动丢弃最旧音频包追平实时进度，零累积音画不同步；顶栏提供一键静音/开启系统声音开关（偏好持久化并实时下发 `host.desktop.configure(audioEnabled)`）。
- **双帧率与传输路径 HUD（遵循 ADR-0051）**：
  - 顶栏紧凑胶囊实时展示 `路径 · 分辨率 · 实测/目标 fps · RTT`（例如 `直连 · 2560×1440 · 60/60 fps · 5ms` 或 `中继 · 1600×900 · 30/30 fps · 42ms`；首帧到达前显示 `--/30 fps`），直连与中继状态、是否掉帧一目了然。
- **触控与全键盘输入**：
  - 支持双指无级缩放平移、**触控板模式（默认，本地高精度虚拟光标 + 单指左键/双指右键/双指滚轮/双击拖拽）**与**直点模式**一键切换；
  - 底部紧凑快捷栏提供多显示器切换、只读/操控锁、系统输入法整句中文 Unicode 直输、剪贴板读写，以及 `Esc`、`Tab`、`Enter`、`⌫`、`Ctrl`、`Alt/Opt`、`Cmd/Win`、方向键与常用组合键；App 退后台或离开页面立即发送 `host.desktop.stop`。

### 6. MCP 桌面操控工具集（Gemini MCP & Orbis Bot Foreman）

复用同一 `RemoteDesktopManager` 与 `orbis-desktop-helper`，在 `packages/host/src/gemini-mcp/mcp-tools.ts` 与 `packages/host/src/bot-tools.ts` 同步暴露 5 个标准化桌面工具（截图严格遵守 `MAX_DESKTOP_MCP_IMAGE_BYTES = 2.5 MiB` 与默认 `1568px` 长边上限）：

1. `desktop_list_displays`：返回各显示器 `id`、名称、逻辑点宽高、物理像素宽高、DPI `scaleFactor`、`originX/Y`、主屏标志及屏幕录制/辅助功能权限状态。
2. `desktop_screenshot`：截取指定显示器或逻辑矩形区域，自动缩放压缩为 JPEG/PNG MCP `image` 内容块，并返回逻辑坐标基准与 `0..1000` 归一化坐标映射元数据。
3. `desktop_mouse`：支持 `move`、`click`、`double_click`、`down`、`up`、`drag`、`scroll`，同时接受归一化坐标 `(norm_x, norm_y ∈ [0, 1000])` 与显示器相对逻辑坐标 `(x, y)`，由 `resolveDisplayCoordinates` 自动结合目标显示器 `originX/Y` 与 `scaleFactor` 精确换算，杜绝 macOS Retina / Windows 多屏异构 HiDPI 点击偏移。
4. `desktop_keyboard`：支持 `type`（任意中英文 Unicode 字符串直输）、`press`（单键/功能键）与 `hotkey`（修饰键组合，如 `["cmd", "c"]`、`["ctrl", "shift", "p"]`）。
5. `desktop_clipboard`：支持 `read` 与 `write` 本机系统剪贴板文本。

### 7. 安全与隐私边界

- **三级独立授权策略（持久化于 `remote-desktop-policy.json`）**：独立控制 `enabled`（是否允许手机开启远程桌面）、`allowInput`（是否允许手机注入键鼠与写入剪贴板）以及 `mcpMode`（`off | view_only | full_control`，控制 Gemini MCP 与 Orbis Bot 的截屏与键鼠权限）。
- **默认最小权限与强可见性**：手机端每次进入远程桌面默认强制处于「仅查看」锁定态（`controlEnabled = false`），必须由用户显式点按解锁操控；任一远控会话或 MCP 活跃期间，Host 桌面主界面、设置页与系统托盘菜单实时展示活跃设备/帧率/路径状态，并提供一键「立即断开全部远控」开关。

## 代码指针

- 协议契约、音视频编解码（`ORBD` / `ORBA`）、RFC 5389 STUN 与 RFC 6886 `NAT-PMP` 编解码：`packages/protocol/src/remote-desktop.ts`、`packages/protocol/src/index.ts`
- Relay 双端口无状态非 3478 STUN 响应器：`packages/relay/src/stun-responder.ts`、`packages/relay/src/index.ts`、`packages/relay/src/main.ts`
- Host 桌面会话、BDP 流控、国内/校园网双栈 UDP P2P 打洞、选择性 NACK 与 Helper 调度：`packages/host/src/remote-desktop-manager.ts`、`packages/host/src/remote-desktop-udp.ts`、`packages/host/src/remote-desktop-helper-client.ts`、`packages/host/src/device-link.ts`、`packages/host/src/host-service.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/desktop-bridge.ts`
- 原生采集、硬编、系统音频与键鼠注入 Helper：
  - macOS：`packages/windows-host/macos/orbis-desktop-helper.swift`
  - Windows：`packages/windows-host/src/helper/orbis_desktop_helper_win.cpp`
  - Host Qt 桌面控制与托盘状态：`packages/windows-host/CMakeLists.txt`、`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/TrayResourceMenu.cpp`、`packages/windows-host/src/qml/Main.qml`
- MCP 桌面工具接入：`packages/host/src/gemini-mcp/mcp-tools.ts`、`packages/host/src/bot-tools.ts`、`packages/host/src/bot-manager.ts`
- Android 客户端（硬解、低延迟音频、双车道分流、双栈 P2P / 两级 STUN / NACK / `ICE Restart`）：`android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt`、`android/app/src/main/java/com/orbising/orbis/RemoteDesktopScreen.kt`、`android/app/src/main/java/com/orbising/orbis/InboundFrameLanes.kt`、`android/app/src/main/java/com/orbising/orbis/AgentFeatureNegotiation.kt`、`android/app/src/main/java/com/orbising/orbis/HostConnection.kt`、`android/app/src/main/java/com/orbising/orbis/MainActivity.kt`
- iOS 客户端（硬解、低延迟音频、双车道分流、POSIX 双栈 `prflx` P2P / 两级 STUN / NACK / `ICE Restart`）：`ios/Orbis/Orbis/RemoteDesktop.swift`、`ios/Orbis/Orbis/RemoteDesktopView.swift`、`ios/Orbis/Orbis/WebSocketTransport.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/ContentView.swift`、`ios/Orbis/Orbis/StatusViews.swift`
- 多语言资源：`localization/mobile.json`

## Verification

- 协议 Schema、`ORBD`/`ORBA` 编解码、STUN 双样本分类（含 Multi-WAN 出口池检测）、`NAT-PMP` 报文与 18/19 兼容性：`packages/protocol/src/remote-desktop.test.ts`、`packages/host/src/host-protocol-compatibility.test.ts`
- Relay 双端口非 3478 STUN 响应器与限流单测：`packages/relay/src/stun-responder.test.ts`
- Host 会话 BDP 流控、软降码率、按需 IDR、`360ms` 断流快切、选择性分片 NACK 与权限门禁：`packages/host/src/remote-desktop-manager.test.ts`
- 国内与高校校园网 11 种典型 NAT/防火墙拓扑矩阵实验室（同校三层直连、CERNET2 ↔ 5G IPv6 SPI 双向穿墙、Clash Fake-IPv4/Fake-IPv6 ULA/Teredo 过滤、封禁 3478 自动级联 Relay `34780/34781`、子路由 `NAT-PMP`、Multi-WAN 出口池防喷射、`easy_sym` 16 端口上限预测、双 `hard_sym` 秒级保持中继、最优路径升级）：`packages/host/src/remote-desktop-campus-nat.test.ts`
- 真实操作系统内核 UDP 双 NAT 端到端基准测试（`Cone ↔ 5G Hard-Sym` 4% 随机丢包下 NACK 100% 帧交付、`NAT3 ↔ Easy-Sym` 封禁 3478 + 首拍丢包下微突发穿透、内核 `ipv6Only` 真 IPv6 直连、推流中途 Wi-Fi 黑洞 `< 400ms` 无感切 Relay + `ICE Restart` 毫秒级重回 P2P）：`scripts/perf/campus-nat-kernel-benchmark.mjs`
- MCP 桌面工具与 macOS 原生 Helper 集成测试：`packages/host/src/gemini-mcp/desktop-mcp.test.ts`、`packages/host/src/remote-desktop-helper.native.test.ts`
- Android JUnit 单测与 arm64 正式签名包构建：`android/app/src/test/java/com/orbising/orbis/RemoteDesktopTest.kt`、`android/app/src/test/java/com/orbising/orbis/InboundFrameLanesTest.kt`
- iOS Swift Testing 单测与构建校验：`ios/Orbis/Tests/RemoteDesktopTests.swift`、`ios/Orbis/Tests/InboundTransportTests.swift`

## 2026-12-24 – 12-28 修订记录

- **主动移除 `png_tile` 无损叠层、DPLPMTUD 与 DSCP CS4（`172f0569`，2026-12-24）**：删除此前叠加在远程桌面视频流上的 `png_tile` 无损补丁层以及试验性 DPLPMTUD / DSCP CS4 路径，收敛传输与渲染复杂度，统一回到 `1200 B` MTU 安全 UDP 基线并强化 NAT 打洞与多网络模拟器回归。
- **macOS 4K >60Hz `VTCompression` 与零拆建 `SCStream` resize（`70bc7016`，2026-12-27）**：修复 macOS 4K 高刷新率下 `VTCompression -12902` 冻结、实现 `SCStream` 零拆建尺寸变更，并消除 `0-FPS` PLI 死锁。
- **后台保活宽限与 IDR 缓存恢复（`bf7eb8c4`、`04550241`，2026-12-28）**：详见 [ADR-0144](0144-mobile-background-keepalive-grace-and-wake-probe.md)。

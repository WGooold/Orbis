# ADR 0157：macOS Stage 原生模式高速滑动端到端闭环根治架构（离散均匀编码时钟、闭环 UDP BWE、硬件 HEVC 协商与 Host 原生 120 Hz 惯性动力学）

- **状态**：Accepted（2026-12-31）
- **关联 ADR**：
  - [ADR 0064：协议与发布兼容不变量](./0064-protocol-compatibility.md)
  - [ADR 0120：轻量远程桌面与桌面控制 MCP](./0120-lightweight-remote-desktop-and-mcp.md)
  - [ADR 0139：Orbis Stage Core（一窗一屏 + 远端唤起器）架构](./0139-orbis-stage-core-architecture.md)
  - [ADR 0146：解耦会话租约与鲜活度优先的前台恢复架构](./0146-decoupled-session-lease-and-freshness-first-foreground-recovery.md)
  - [ADR 0148：Stage 空间边界同一律与派生表面拓扑闭包架构](./0148-stage-spatial-boundary-and-derived-surface-closure.md)
  - [ADR 0150：校园网 NAT3 × 5G CGNAT 生日碰撞打洞与 conntrack 卫生](./0150-campus-5g-cgnat-birthday-p2p-and-conntrack-hygiene.md)
  - [ADR 0151：中继模式下 Stage 传输通道解耦、虚拟屏物理隔离、短暂重握手租约连续性与 Windows 源采集几何收敛](./0151-stage-transport-ontology-display-isolation-and-lease-continuity.md)

## 1. 背景与第一性原理根因

在 macOS 上使用 Stage 原生模式（一窗一屏）时，快速滑动终端、代码或网页列表会出现文字宏块模糊，在跨网 / 5G 蜂窝 UDP P2P 下还伴随周期性掉帧卡顿。从「触控采样 $\to$ 滚动物理积分 $\to$ 屏幕采集/硬件编码时钟 $\to$ UDP 信道容量与丢包反馈 $\to$ 客户端硬件解码」完整端到端控制回路拆解，结构性根因来自四处开环断裂（而非依赖 IP 段硬编码猜带宽或铺黑底遮壁纸所能修补）：

1. **UDP 传输层带宽估计（BWE）开环失明与步调器新帧泄洪**：
   - `RemoteDesktopManager.#adaptQualityOnAck` 原先仅观察本地预发丢包、`decodeMs > 50 ms` 与 `queueDelayMs > 95 ms`。真实家庭宽带上行限速器、校园网边界与 5G UPF 采用浅令牌桶（`32–64 KB`），尾丢包发生时排队时延常 `< 15 ms`。客户端虽通过 `ORBU kind=5 NACK` 逐片上报丢包，Host 码控却对 NACK 丢包率与有效交付吞吐（Goodput）完全失明，盲目将目标码率 `* 1.2` 上探直至单帧丢失 `> 16` 片击穿 GOP、触发 TCP/KCP `rescueKeyframeViaE2ee` 阻塞与码率坍缩。
   - 同时，`RemoteDesktopUdpTransport` 微步调器在下一帧 P 帧到达时曾直接调用 `#flushPendingPacedChunks()` 在 `0 µs` 内同步倾泻积压分片，瞬间冲垮路由器浅队列；客户端单轮 NACK 亦仅截取前 `16` 片，突发丢包恢复能力受限。
2. **异步脏帧采集时间戳直接耦合硬件 VBV 编码时钟**：
   - macOS `SCStream` 仅在画面脏区变化时异步回调。将变步长墙钟间隔 $\Delta t$ 直接喂给 VideoToolbox `PTS/duration` 时，硬件 VBV 速率估计器在「静止阅读数秒 $\to$ 突然快滑」阶跃处发生瞬态过冲与强制量化跳变；且旧编码器开启了 `EnableLowLatencyRateControl`（按 Apple `VTCompressionProperties.h` 规范强制禁用文字笔画保护 `SpatialAdaptiveQPLevel`），并将良性码控跳帧（`VTEncodeInfoFlags.frameDropped`）误判为会话故障销毁重建。
3. **高熵双速度场滚动仅使用 2003 年代 `16×16` 宏块 H.264**：
   - Stage 窗口铺满 `100%` 移动端视口且常含原生毛玻璃 / 半透明背景（如 `78%` 半透明 `Terminal.app` 叠加彩色壁纸）。H.264 固定 `16×16` 宏块缺少大尺寸变换块与屏幕内容自适应划分，相同无线信道容量下文字边缘量化失真显著高于同芯片原生支持的硬件 HEVC（H.265，`64×64` CTU）。
4. **惯性滚动（Fling Momentum）物理循环在手机端跨无线网 `16 ms` 轮询驱动**：
   - Android 与 iOS 客户端不仅将拖拽期滚动节流在 `16 ms`（`60 Hz`），更在抬手后由手机端 `delay(16 ms)` 循环逐包跨网发送 `"scrollPhase": "momentum"`。5G / Wi-Fi 上行任意 `10–25 ms` 无线调度抖动都会直接造成 macOS 端连空 2–3 个 VSync 后再单帧暴跳双倍位移，产生肉眼可见的「一顿一顿」物理抖动。

## 2. 决策：四支柱端到端闭环架构（严守 ADR-0064 `v0.1.37` 兼容边界）

彻底移除基于 IP 前缀猜带宽（`isFastLanUdpPeerAddress` 档位分叉）、虚拟屏黑底遮罩窗（`StageCanvasBackdrop`）及墙钟 `PTS` 截断等启发式补丁，建立四个正交闭环机制：

### 2.1 支柱一：基于 NACK 丢包率 + 有效吞吐（Goodput）+ 时延梯度的闭环 UDP BWE 与连续令牌桶步调
1. **连续 FIFO 漏桶步调（`RemoteDesktopUdpTransport`）**：
   - 所有 UDP 媒体流统一接入与目标码率联动的单调时钟 FIFO 漏桶步调器（步调速率 `clamp(1.35 * targetBitrate, 6 Mbps, 160 Mbps)`）。新 P 帧到达且队列非空时**严禁同步泄洪**，严格按 `(frameSeq, chunkIndex)` 追加排空；仅在新 IDR 关键帧到达时清空已过期的陈旧 P 帧分片。
2. **闭环信道容量追踪（`RemoteDesktopUdpTransport` $\to$ `RemoteDesktopManager`）**：
   - `RemoteDesktopUdpTransport` 实时统计滑动窗口内的已发分片数、收到客户端 NACK 的首次丢失分片数（区分真实信道丢包与重复 NACK）及交付字节率，在丢包越过阈值时立即回调通知 `RemoteDesktopManager`，并在每次 ACK 时更新有效交付吞吐（Goodput）与排队时延梯度 $Q(t) = \text{RTT} - \text{RTT}_{\min}$。
   - **安全起跑、退避稳态保持与帧率迟滞**：UDP P2P 会话在零丢包、低排队时延时按步进上探至物理上限；一旦监测到早期 NACK 丢包率越界，在 `0.5 RTT` 内立即按 $\max(\text{floor}, \min(B_{\text{cut}}, 0.92 \cdot \text{Goodput}))$ 主动退避（`< 24 Mbps` 时同步收敛至 `60 fps` 以倍增单帧比特预算）。退避后进入 `1.2 s` 稳态保持期并在实测瓶颈天花板附近切换为 `+6% / 650 ms` 温和探测，同时在 `< 26 Mbps` 区间锁定 `60 fps` 迟滞上限，消除跨网/5G 限速链路上的周期性冲顶丢包与 `60 <-> 70 fps` 锯齿震荡。
   - **UDP 优先关键帧自愈与客户端多包 NACK**：客户端单轮 NACK 扫描上限扩展至 `48` 片并按每包 `<= 16` 片（`ORBU_MAX_NACK_ENTRIES = 16`）分片发出（100% 兼容 `v0.1.37` Host 校验器，抗突发丢包能力提升 `3` 倍）；UDP 存活时前 `2` 次 PLI 仅走步调后的 UDP 紧凑 IDR，仅当连续 `>= 3` 次 PLI 仍未恢复时才启用 `rescueKeyframeViaE2ee` 双路兜底，消除瞬时丢包下的 TCP 队头阻塞。

### 2.2 支柱二：`SCStream` O(1) 采集信箱解耦与离散均匀编码时钟 + 静止渐进收敛休眠
1. **采集与编码时钟彻底解耦及结构态迟滞去重（`orbis-desktop-helper.swift`）**：
   - `SCStream` 在独立高优 `captureQueue` 上以 `O(1)` 覆写最新 `CVPixelBuffer` 与递增代数 `captureGeneration`，立即归还旧 `IOSurface`；通过窄带迟滞锁存器（`<= 3.8 Mbps` 进入视口限幅、`>= 6.5 Mbps` 退出至 `1:1`）确保整个 UDP P2P 工作频段（`5–72 Mbps`）恒定保持 Stage `1:1` 源物理像素直采，杜绝动态 BWE 波动在滑动中途重建 `VTCompressionSession` 或触发自激 IDR 尖峰。
   - 对 `SCStreamConfiguration` 实施采集档位迟滞（高刷 UDP P2P 期间固定 `120 Hz` 生产者信箱，由进程内 `encodeTickTimer` 精确节流编码帧率）与 `AppliedSCStreamConfig` 严格相等性去重，根除 ABR 调参期间对 `replayd` 与 `CMAudioDeviceClockCreate` 的高频冗余 XPC 重配。
2. **对齐 Windows Helper 的离散均匀时间基 + 6 拍渐进收敛尾帧**：
   - 编码器（`H264AnnexBEncoder`）在活跃窗口内严格按均匀离散时间基推进：`pts = frameIndex * tickDuration`、`duration = tickDuration`（`tickDuration = 1_000_000 / maxFps µs`），配合标准实时 VBV、`AllowFrameReordering = false`、`SpatialAdaptiveQPLevel = Default`、双窗口 `DataRateLimits`、良性 `.frameDropped` 隔离及 `960 KiB` 瞬态退避自恢复。
   - 当 `SCStream` 无新脏帧时，编码定时器继续对静止画面编码最多 `6` 拍收敛帧（VideoToolbox 产出极小 `P_SKIP` / 渐进降 QP 修补块，一旦连续产出 `<= 2048 B` 立即提前收敛），随后自动挂起高频编码定时器进入 **0% GPU / 0 带宽空闲休眠**（仅保留 `1 Hz` 保活心跳）；下一帧脏画面到达的瞬间零延迟唤醒第 `0` 拍并恢复均匀节拍，彻底根除静止唤醒时的 VBV 瞬态崩塌与停手糊屏。

### 2.3 支柱三：双向能力门控的端到端硬件 HEVC（H.265）编解码与休眠重连因果连续性（`host.desktop.hevc.v1`）
- 新增协议能力 `HOST_FEATURE_DESKTOP_HEVC = "host.desktop.hevc.v1"`，`ORBD` 媒体帧头 `Byte 4` 新增 `codecCode = 3`（`hevc` Annex-B，关键帧内联 `VPS(32) + SPS(33) + PPS(34) + IDR/CRA(16..21)`）：
  - **macOS Helper**：启动/探测时实测硬件 `kCMVideoCodecType_HEVC` 会话可用性，支持时上报 `supportedCodecs: ["hevc", "h264", "jpeg"]`。
  - **Android & iOS 客户端**：Android 检测硬件 `video/hevc` 解码器并以单 `csd-0`（`VPS+SPS+PPS`）+ 低延迟扩展配置 `MediaCodec`；iOS 通过 `CMVideoFormatDescriptionCreateFromHEVCParameterSets` 构建 `HVCC` `CMSampleBuffer` 交由 `VTDecompressionSession` 与 `AVSampleBufferDisplayLayer` 零拷贝渲染。
  - **休眠唤醒重连因果序与租约对称保留**：后台超 `30s` 唤醒强制重连期间，`RelayClient.hasE2eChannel()` 与 `isRelayVerifiedReady()` 同步排除 `relayForceReconnectPending` 待废弃旧连接；`HostConnection` 对 `onE2eStateChanged` 按因果 FIFO 串行调度并在断链时归零 `negotiatedDesktopGeneration`，`"device.ready"` 在等待前置状态屏障并在 `relayStateLock` 下原子提交桌面特性；瞬时 E2EE 重握手期间客户端与 Host `#desktopLeaseFeatures`（`60s` 租约）对称保留 `hevc` / `momentum` 能力，终态断连或旧端 `"device.ready"` 时立即清零。
  - **严格 `ADR-0064` 跨版本兼容**：新客户端**仅**在 `device.ready` 双向确认 `host.desktop.hevc.v1` 且本机具备硬件 HEVC 解码时才发送 `preferredCodecs: ["hevc", "h264"]`（长度保持 `<= 2`）；连接 `v0.1.37` 旧 Host 时退回 `["h264", "jpeg"]`。新 Host 对未协商 `host.desktop.hevc.v1` 的旧客户端在 `host.desktop.state` 中自动过滤 `"hevc"`（投影为 `["h264", "jpeg"]`），多设备共享流时取全员交集（任一观察者不支持 HEVC 即自动降级 H.264）。

### 2.4 支柱四：`8 ms` 高刷拖拽合并与 Host 原生 `120 Hz` 惯性动力学移交（`host.desktop.momentum.v1`）
- **拖拽期 `120 Hz` 采样对齐**：Android 与 iOS 触控拖拽滚动发包合并周期从 `16 ms` 降至 `8 ms`，对齐旗舰手机 `120 Hz` 触控采样与虚拟屏高刷节拍。
- **抬手速度矢量移交与 macOS 本地 `120 Hz` 惯性积分**：
  - 新增协议能力 `HOST_FEATURE_DESKTOP_MOMENTUM = "host.desktop.momentum.v1"`（由支持原生惯性引擎的 macOS Host 公告）。
  - 双向协商生效后，客户端在手指抬起触发 Fling 时，直接将手机本地 `120 Hz` 触控速度跟踪器测得的精确初速度 `velocityX` / `velocityY`（逻辑点/秒，零网络抖动污染）随 `scrollPhase: "ended"` 一次性移交 Host，不再跨网循环发送 `"momentum"` 包；macOS `StageInput.swift` 在本地 `inputQueue` 启动 `120 Hz`（`8 ms`）单调时钟惯性定时器，按原生阻尼衰减生成连续 `CGEvent`（`scrollWheelEventMomentumPhase: 1(began) -> 2(changed) -> 3(ended)`），并在收到任意新触控按下、`scrollPhase: "began" | "cancelled"`、鼠标点击/拖拽或键盘输入时在 `< 1 ms` 内立即终止惯性（补发 `momentumPhase = 3`）。
  - 连接 `v0.1.37` 旧 Host 或未公告该能力的平台时，客户端绝不附带 `velocityX/Y` 字段（100% 兼容旧端 `z.strictObject`），无缝回退至客户端原有惯性循环。

## 3. Apple Silicon 硬件实测基线与代码指针

Mac mini（Apple Silicon）硬件编解码实测：模拟手机竖屏 Stage `Terminal.app`（`860×1864` `1:1` 视网膜像素，`78%` 半透明终端**保留真实高频彩色桌面壁纸、无任何黑底遮罩**，以 `6,700–13,200 px/s` 高速滚动）：

| 编码时钟与协议配置（真实彩色壁纸透底 `860×1864 @ 60fps`） | 实际平均线速率 | 单帧编码耗时 | 高速滚动段平均 PSNR | 停手 `3` 拍收敛后 PSNR |
| --- | --- | --- | --- | --- |
| 旧变步长墙钟 `PTS` + H.264（静止唤醒后快滑） | 瞬态越限 / 随后塌缩 | `5.1 ms` | `21.41 dB`（文字宏块糊化） | `20.43 dB`（静止锁死） |
| 离散均匀时钟 + H.264（`8 / 12 / 16 Mbps`） | `7.9 / 11.8 / 15.7 Mbps` | `4.7–5.1 ms` | `35.15 / 37.27 / 38.46 dB` | `43.5+ dB` |
| **离散均匀时钟 + 硬件 HEVC（`8 / 12 / 16 Mbps`，彩图壁纸透底）** | **`7.8 / 11.7 / 15.6 Mbps`** | **`4.8–5.3 ms`** | **`36.97 / 39.25 / 40.82 dB`** | **`45.1+ dB`（随后 `0 bps` 休眠）** |
| **离散均匀时钟 + 硬件 HEVC（标准不透明代码/网页，`13,200 px/s`）** | **`3.70–4.81 Mbps`** | **`4.1–4.6 ms`** | **`45.13–45.51 dB`** | **`46.0+ dB`（随后 `0 bps` 休眠）** |

- **协议契约与能力常量**：[remote-desktop.ts](../../packages/protocol/src/remote-desktop.ts)、[AgentFeatureNegotiation.kt](../../android/app/src/main/java/com/orbising/orbis/AgentFeatureNegotiation.kt)、[StageModels.swift](../../ios/Orbis/Orbis/StageModels.swift)
- **Host 能力协商、闭环 UDP BWE 与连续步调器**：[host-service.ts](../../packages/host/src/host-service.ts)、[remote-desktop-udp.ts](../../packages/host/src/remote-desktop-udp.ts)、[remote-desktop-manager.ts](../../packages/host/src/remote-desktop-manager.ts)、[remote-desktop-helper-client.ts](../../packages/host/src/remote-desktop-helper-client.ts)
- **macOS 采集信箱、均匀编码时钟、HEVC 编码与 120 Hz 原生惯性**：[orbis-desktop-helper.swift](../../packages/windows-host/macos/orbis-desktop-helper.swift)、[StageInput.swift](../../packages/windows-host/macos/stage/StageInput.swift)
- **Android / iOS 硬件 HEVC 解码、多包 NACK、重连因果协商与高刷惯性移交**：[RelayClient.kt](../../android/app/src/main/java/com/orbising/orbis/RelayClient.kt)、[HostConnection.kt](../../android/app/src/main/java/com/orbising/orbis/HostConnection.kt)、[RemoteDesktop.kt](../../android/app/src/main/java/com/orbising/orbis/RemoteDesktop.kt)、[RemoteDesktopScreen.kt](../../android/app/src/main/java/com/orbising/orbis/RemoteDesktopScreen.kt)、[OrbisStore.swift](../../ios/Orbis/Orbis/OrbisStore.swift)、[RemoteDesktop.swift](../../ios/Orbis/Orbis/RemoteDesktop.swift)、[RemoteDesktopView.swift](../../ios/Orbis/Orbis/RemoteDesktopView.swift)

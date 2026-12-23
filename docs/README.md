# Documentation Guide

- [ADR-0064](adr/0064-protocol-compatibility.md)：协议18起的兼容策略；Relay已部署、Host18/19适配已合并未部署，旧App连接专项通过，完整门禁未验收。

This directory is organized by authority and maintenance horizon. The root `README.md` remains the product and usage overview; `CONTEXT.md` is the domain vocabulary.

## Current references

- [ADR-0135](adr/0135-gemini-web-agent-chrome-bridge-and-mcp-correlation.md)：Gemini Web Agent（`geminiWeb`）本机自动配对 Chrome MV3 桥接、发送前基线增量流式提取、三层会话账本解耦、`GeminiMcpService` 真实工具执行卡片关联与旧端零泄漏特性协商（`GWEB-01`–`05`）。
- [ADR-0134](adr/0134-gemini-mcp-rich-document-reading-and-binary-guard.md)：Gemini MCP 多格式复杂文档只读工具（`read_document`）与 `read_file` 二进制防乱码守卫（`DOC-MCP-01`–`08`）；零新增 npm 依赖（`0 KiB` 运行时包增量）开箱覆盖 6 大类 21 种复杂格式——PDF、现代与传统 Office（DOCX/DOC/XLSX/XLS/PPTX/PPT/RTF）、开放文档（ODT/ODS/ODP）、Apple iWork（Pages/Numbers/Keynote）、EPUB、IPYNB 与 HTML/MHTML/EML/CSV/TSV，深度保留修订批注、表格公式与日期格式、PPT 图表数值缓存与备注，并通过 `orbis-desktop-helper --pdf-op`（macOS `PDFKit` + `Vision`）与 Windows 内置 WinRT `Windows.Data.Pdf` + `Windows.Media.Ocr` 实现无 Poppler/LibreOffice 依赖的原生视觉分页渲染、端侧 OCR、Relay `2.4 MiB`/`3.75 MiB` 双层负载预算与 `AdminWorker` 提权隔离，已合入 `main` 并通过全量单测与 macOS 原生 PDFKit/Vision OCR 实测。
- [ADR-0130](adr/0130-remote-desktop-fullscreen-lifecycle-zoom-and-session-resume.md)：远程桌面全屏前后台切换手势自愈、有限值缩放几何契约与会话恢复对齐（`RD-LIFECYCLE-01`–`05`）；Android `stepDesktopPinchZoomPan` `Offset.Unspecified`/`NaN` 有限值净化、`surfaceEpoch + foregroundResumeEpoch` 双纪元 `pointerInput` 重启、`ON_RESUME` 沉浸横屏重申与后台暂停重组快重连守卫，以及 iOS 退后台 `UIGestureRecognizer` 复位、`Coordinator` 缩放绑定同步与容器 `.accessibilityElement(children: .contain)` 子节点保留，双端已合入 `main` 并通过模拟器实机级 UI 回归。
- [ADR-0128](adr/0128-host-package-footprint-and-self-verifying-pruning.md)：Host 发行包体积无损收敛与自检裁剪守卫（`HOST-SLIM-01`–`04`）；第三方 `node_modules` 编译期死重过滤（完整保留上游许可与 `@orbis/*` `.js.map` / `claude-mod` `.ts` / 内置 `npm`）、带 QML 源码守卫与 Mach-O `otool -L` / PE 导入表自检的 Qt 冗余样式与孤立模块裁剪、以及 QuickJS Release Sync 单变体直连，macOS Release `OrbisHost.app` 实测从 `520.13 MiB`（`23,777` 文件 / `137` Mach-O）降至 `340.03 MiB`（`9,330` 文件 / `86` Mach-O，`-34.6%`）。
- [ADR-0127](adr/0127-freefall-aligned-desktop-control-mcp.md)：对齐 Freefall 的同轮次 AX 无障碍树融合、后台窗口 PID 模式、`line`/`instant` 轨迹 DSL、遮挡守卫与密码框像素脱敏。
- [ADR-0126](adr/0126-multi-account-automatic-subscription-switching.md)：跨 7 类订阅 Agent 家族的 Host 多账号自动轮换引擎、分池冷却自愈、Orbis Bot 派单前预故障转移与桌面端自动切号控制。
- [ADR-0125](adr/0125-tactile-porcelain-and-living-ink-vitality.md)：活瓷与灵墨——新拟物灵动化五项材质与物理动效规范（`VITALITY-01`–`05`，规范见[设计规范 v1.4](design/orbis-design-system.md)与[交互实验场](design/orbis-motion-lab.html)）；涵盖 1px 同心釉面微倒角与指针追光、轨道共享凹槽滑移与键帽微过冲弹簧（`k=420, ζ=0.74`）、Agent 活跃凹槽内壁呼吸渗墨与语音实时声压凹陷、18ms 琴键微错峰与 40% 磁吸上膛、以及根底板置顶素瓷微噪点与外轮廓挖空投影的半透磨砂玉瞬态浮层；三端已合入并通过模拟器自动验证，待用户安装验收。
- [ADR-0124](adr/0124-unified-voice-input-workspace-alignment-and-optional-cloud-asr.md)：统一双模语音交互、Host 工作区脱敏代码符号对齐（`voice.workspace.v1`）与完全独立的可选云语音 BYOK 通道（`VOICE-V2`）。
- [ADR-0123](adr/0123-skydive-inspired-desktop-control-mcp.md)：Skydive 风格跨平台桌面控制与无遮挡视觉批注 MCP。
- [ADR-0122](adr/0122-foreground-p2p-kcp-session-transport.md)：前台会话流 `ORBU + KCP` P2P 直连加速；复用远程桌面打洞 UDP Socket 承载前台会话 RPC / 事件流，无感降级回 WebSocket 并对齐跨网切换特性保留。
- [ADR-0121](adr/0121-antigravity-desktop-plugin-bridge-and-twin-integration.md)：Antigravity Desktop 原生全局插件（`Sidecar + Hooks`）桥接与对称双生会话 `agyDesktop` 接入；对齐 `codexDesktop` 的目录发现、实时轨迹投影、Steer 插话、忙时排队、远程停止、工具权限审批、`ask_question` 交互问卷、子代理库存与只退视图语义。
- [ADR-0120](adr/0120-lightweight-remote-desktop-and-mcp.md)：轻量级远程桌面与桌面控制 MCP；硬件 H.264 编码、校园网 / IPv6 P2P 打洞、`ORBU` 亚 200ms 防卡死自愈（异步 MFT + WAN IDR 步进 + 尾包 NACK / PLI）、独立分辨率与帧率档位（`720P`–`4K` / `30`–`120fps`）及会话页不透明震动小窗。
- [ADR-0119](adr/0119-bot-multi-worker-guidance-dispatch-pool-and-ux.md)：Orbis Bot 多 Worker 并发调度池、指导词注入与工作台状态展示对齐。
- [ADR-0104](adr/0104-host-memory-footprint-and-tray-resources.md)：桌面端后台常驻内存收敛与托盘资源占用菜单（HOST-MEM-01–04、HOST-TRAY-RES-01）；托盘隐藏卸载 `QQuickWindow` 与跨屏恢复守护、`NeuSurface` 九宫格柔影图集、Node 桥接进程级堆上限与 Claude 超长行锚点保护、以及三端兼容的托盘右键资源子菜单已合入并通过本机自动验证，未部署，待用户验收。
- [ADR-0114](adr/0114-bot-autonomous-control-and-workbench-decoupling.md)：Orbis Bot 自主掌控原则与极简基建架构；拆除封闭式 Grant / Delivery / TaskContract 状态机，工作台展示与结项/合入解耦，失效会话自主恢复，保留目录边界、审批委托与无重复执行防线。
- [ADR-0113](adr/0113-release-critical-path-and-build-isolation.md)：发版关键路径与构建隔离（CI-PERF-11–21）；同提交复用、动态分片、制品续传、Relay 裁剪、原生编译缓存、发布计时及回退。
- [ADR-0100](adr/0100-ci-release-pipeline-acceleration.md)：CI 与发版流水线加速（CI-PERF-04–10）；Host 下载增量分片并发上传、同提交检查复用、CMake 共用库与 sccache、PR 原生门禁、macOS 分层并发签名及移动端缓存改造已在独立工作树实现并通过本地验证，未部署，待线上运行与用户验收。
- [ADR-0099](adr/0099-antigravity-cli-acp-integration.md)：Antigravity CLI 通过本机 ACP 接入 App；复用可恢复启动、交互与历史，不共享个人订阅或桌面会话。
- [ADR-0097](adr/0097-shared-backend-session-close-alignment.md)：按 Codex Desktop 的真实附着路径定义四个共享 Agent 的退出视图和重新上线；区分手机重连、原生传输恢复、显式重开与电脑开始新工作。
- [ADR-0095](adr/0095-codex-unified-catalog-and-launch-modes.md)：App 使用一个 Codex 会话目录，桌面／终端只作为启动方式；Host 与 iOS／Android 实现及定向自动验证已完成，真实旧版本互通、部署与用户验收待完成。
- [ADR-0094](adr/0094-host-agent-enablement.md)：Host 保存 Agent 启用状态，桌面与配对 App 均可修改并以 Host 结果对账；定义逐来源默认、设置、生命周期、显示及升级语义。桌面、iOS、Android 和十种来源的生命周期已接入；待设备验收。
- [ADR-0093](adr/0093-on-demand-chat-browser-preview.md)：App 聊天气泡内按需预览 HTML / SVG；选中文件走有界 `bulk` 范围下载；首版已接入，未部署，待用户验收。
- [ADR-0086](adr/0086-kimi-code-native-web-integration.md)：通过已开启的本机原生 Web 服务接入 Kimi Code；原生探针已完成，Orbis 适配未实施。
- [ADR-0077](adr/0077-cli-host-and-headless-validation.md)：CLI Host 产品化与无头运行调研；现有入口、逐后端缺口、Linux 有限证据及分阶段验证方案，提案未实现、未发布。
- [ADR-0078](adr/0078-linux-desktop-host.md)：Linux 桌面 Host 适配；凭据、终端 / 浏览器、桌面集成、打包更新与验证门槛，提案未实现、未构建。
- [ADR-0079](adr/0079-codex-vscode-integration.md)：Codex VS Code 独立来源与 app-server 接入边界；包装器为候选方案，dev-only 设置和 transport 尚待原型验证，未实现。
- [ADR-0080](adr/0080-mobile-math-rendering.md)：移动端通用数学公式渲染；共用离线引擎、LaTeX / AMS 覆盖、原文回退、资源边界及验证证据，待用户验证。
- [ADR-0081](adr/0081-host-startup-blocking-and-feedback.md)：Host 启动阻塞与界面反馈；终端 Codex 服务端包、Claude 插件登记、DSH 预启动与本地路由移出连接关键路径，桥命令分道（暂停可越过在途连接），钥匙串读取移出 UI 线程，统一的进行中说明、检测中三态与 DSH 重启阶段，并记录对首轮提交的审查。
- [ADR-0082](adr/0082-ios-chat-screen-state-and-scheduling.md)：iOS 会话页状态模型与界面调度；`@Observable` 页面模型与区域状态、会话动作面、页面阶段、视口控制器，以及阅读锚点诊断与按测量开启的调度项（IOS-CHAT-06–15）；07–11 及 13 的原生迁移已实施，自动回归与真机验收分开记录，06 的真机流式测量及用户验收待完成，未部署。
- [ADR-0083](adr/0083-feedback-levels-and-stale-replies.md)：错误与提示分级（F0–F5，规范见[设计规范](design/orbis-design-system.md)§8）；SC91 迟到回包静默，以及 SC92–SC95 的底部短反馈、顶部横幅、连接状态、对象原位错误和菜单读取归属迁移。两端实施与定向自动验证完成，作为 r59 候选，未部署，待用户验证。
- [ADR-0084](adr/0084-host-normalized-message-content-rendering.md)：Host 统一解析来源特有的消息内容，各 App 对已支持类型原生渲染，对暂不支持的用户可见内容就地显示安全占位符；文件引用、旧端兼容、流式解析与回归边界，尚待实现。
- [ADR-0087](adr/0087-hermes-agent-gateway-integration.md)：Hermes Agent Gateway 接入提案与 HERMES-01–06 分票；transport、bootstrap、AgentBackend 与工具／交互／模型映射已有隔离验证；Host 与客户端入口已接通，发版源码兼容对照通过；真实 Gateway 联动、原生打包及用户验收待完成。
- [ADR-0092](adr/0092-zcode-cli-integration.md)：ZCode 独立 CLI 接入；V4 stdio 协议、Orbis-owned session DB 与 Desktop 隔离、设备 feature gate，按 ZCODE-02–05 实现与验证。
- [ADR-0091](adr/0091-opencode-shared-service-integration.md)：OpenCode 共享服务接入；Host 只读发现已运行服务、经官方 API 映射 Agent state、不启动或停止 OpenCode，按 OPENCODE-02–06 实现与验证。

- [ADR-0062](adr/0062-claude-background-agents-and-session-activity.md)：Claude 主回合与后台子任务库存独立，双端活动展示、任务区和关闭能力；r44 / S26 / R61，已接入，设备与真实原生联动待验证。
- [ADR-0089](adr/0089-openclaw-gateway-integration.md)：OpenClaw Gateway 的可选接入、会话路由、旧端投影与双端入口；未部署，待用户验证。
- [ADR-0068](adr/0068-unified-subagent-inventory-and-app-hints.md)：Host 跨 Agent 子代理库存、精简显示字段与 App 统一提示；S33 / SC52，已实现，未部署，设备与用户验收待完成。
- [ADR-0065](adr/0065-native-quic-relay-transport.md)（已废弃）：历史原生 QUIC 传输设计记录，当前已完全移除 QUIC 模式，统一使用 WebSocket。

- [供应商管理与订阅配额](adr/0019-host-provider-management.md)：Host、iOS 和 Android 的配置切换与 5 小时 / 周配额查询。
- `docs/adr/`: current architecture decisions and constraints with lasting value. Replaced or duplicate material is removed after useful constraints and references are merged into the current decision. Retired numbers are not reused; Git retains deleted history.
- [ADR-0051](adr/0051-ui-style-motion-and-visual-stability-freeze.md)：`2026-11-08/r50` UI 基线与稳定 feature 标识。
- [ADR-0070](adr/0070-unified-design-and-interaction.md)：四主题、首句草稿、双圈供应商、三组设置、目录树与共用动效；[交互稿](design/Orbis%20交互稿.html)和[设计规范](design/orbis-design-system.md)为本轮对照来源。自动验证与用户验收分开记录。
- [ADR-0066](adr/0066-unified-chat-card-presentation.md)：各后端共用内容步骤分卡、折叠工具组及显示片段锚点；S31 / SC50，双端已实现并通过定向自动验证，设备视觉与用户验收待完成。
- [ADR-0067](adr/0067-host-app-field-transport-rules.md)：Host↔App 的 19 条传输规则、完整字段归类及分组回归门槛。
- [ADR-0050](adr/0050-fixed-lan-relay-routing.md): LAN / Relay only with fixed LAN-first routing; configurable priorities are removed. Merged into main and locally verified; release validation pending.
- [ADR-0052](adr/0052-turn-file-changes-and-on-demand-diff.md)：Host 保存轮次前后版本、先同步文件元数据，双端按需查看差异并带动画切换文件。
- [ADR-0046](adr/0046-mobile-ui-stability-and-material.md)：阅读锚点、材质、流式呈现、列表稳定及设置 / 外观；整页导航见 ADR-0054，刷新与下载反馈见 ADR-0058，验收状态单独记录。
- [ADR-0054](adr/0054-shared-full-page-navigation.md)：所有下一级整页默认共用滑入、交互式右滑、取消回弹与逐层返回；覆盖添加电脑和离线历史，明确根页、模态及抽屉边界，保留来源页面状态。
- [ADR-0057](adr/0057-chat-latest-question-reminder.md)：主动上翻阅读时覆盖提醒最近提问，点击定位原消息，保持阅读锚点与通知优先。
- [ADR-0061](adr/0061-codex-selection-and-native-settings-reconciliation.md)：Codex 下一轮模型 / effort 与原生完整设置快照分开对账，保留首次输入前选型，并避免权限更新重置选择。
- [ADR-0058](adr/0058-shared-interaction-motion.md)：共用交互及代码入口。
- `docs/deployment.md`: production Relay deployment and release checks.
- `docs/mail-server.md`: QQ verification mail configuration.
- `docs/deepseek-harness.md`: DeepSeek Harness installation, configuration and supported behavior.
- [ADR-0031](adr/0031-host-permission-management.md): session permission management and approval behavior.
- `android/docs/agent-icons.md`: bundled agent icon sources and notices.
- `android/docs/markdown-smoke.md`: manual Markdown rendering fixture.
- `scripts/windows/history-client-reload-probe.ps1`: opt-in history reload E2E scripts, device safety, evidence and verdicts.

## Agent documentation

- `docs/agents/domain.md`: required domain-context entry point.
- `docs/agents/issue-tracker.md`: issue-writing rules and privacy boundary.
- `docs/agents/triage-labels.md`: tracker label mapping.

## 测试入口

- [根部约束](../AGENTS.md#测试)；[Android 测试](../android/app/src/)；[iOS 测试](../ios/Orbis/Tests/) / [UI 测试](../ios/Orbis/UITests/)；[Host / 协议测试](../packages/)；[测试工具](../scripts/)；[原始证据](../.artifacts/)。

# Orbis 开发指南

根目录 `AGENTS.md` 为仓库级规范唯一事实源（`CLAUDE.md` 为指向本文件的软链）。本机路径、覆盖安装与共享设备池规则见本地忽略的 `AGENTS.override.md`（若存在须同步遵守）。测试规则集中在本指南，测试细节以源码为准；ADR 保留决策和代码指针。

## 工作树

- 所有修复（fix）和新功能（feat）都必须先为该任务创建独立的 Git worktree，再在其中实施和验证，不得直接在主工作树中修改。

## 产品基线

- 当前 UI 基线：[ADR-0051](docs/adr/0051-ui-style-motion-and-visual-stability-freeze.md) `2026-11-11/r58`。界面与交互修改先定位 feature、复用共用组件；基线按授权需求演进。
- 交互见 [ADR-0058](docs/adr/0058-shared-interaction-motion.md)，新拟物灵动化材质与物理动效（`VITALITY-01`–`05`）见 [ADR-0125](docs/adr/0125-tactile-porcelain-and-living-ink-vitality.md)，输入生命周期见 [ADR-0055](docs/adr/0055-agent-input-lifecycle-and-state-coverage.md)，乐观操作见 [ADR-0049](docs/adr/0049-optimistic-send-and-source-reconciliation.md)，原生设置对账见 [ADR-0061](docs/adr/0061-codex-selection-and-native-settings-reconciliation.md)。
- Orbis Bot 提示词、上下文组装与记忆体系严格遵守 [ADR-0116](docs/adr/0116-bot-prompt-assembly-and-targeted-memory-architecture.md)：System Prompt 仅保留核心身份、硬边界与底座适配，工具细则下沉至 Tool description；上下文严格按静态核心 -> `SOUL.md`/`MEMORY.md`/索引 -> 动态现场排序以保前缀缓存，未命中条件的规则（如后台静默、配额告警、未启用引擎特例）不注入；记忆与专题索引采用高指向性触发描述与 `When X -> Do Y` 具体事实，禁止泛化原则堆砌、跨层重复（`SOUL.md`/`skills/`/`MEMORY.md`）或重启无变更重灌。
- 性能优化保持既有体验与同步语义，见 [ADR-0060](docs/adr/0060-mobile-relay-history-performance.md)；业务结果未确认时先核对。
- 兼容性仅以已发版 Git tag（已有用户运行的版本）为边界，覆盖已发布 Host、Relay、App 与 Pi／Claude 等适配器的交叉版本组合及回退，见 [ADR-0064](docs/adr/0064-protocol-compatibility.md)。尚未进入任何已发版 tag 的提交直接按目标形态修改或替换，不保留过渡兼容层；已发版契约新增字段与能力按对端实际解析规则协商，注册帧与后续更新统一适配，可选字段和相同协议号仍须验证已发版旧端能否接收。
- **UI 零解释性文字与强主次层级（硬性红线）**：
  - **严禁解释性文案**：APP 与操控台/插件 UI 严禁出现说明书式、教学式或自夸式文字（如“免中键 3D 视口导航”、“按住倾斜手机或划动”、“旋转拨盘微调”等解释标题、副标题、横幅或括号快捷键赘述）；只保留高辨识度图标或最精炼的 2～4 字标准领域原词。确需提供低频说明时，仅允许通过不显眼的 info 图标点击后按需展示。
  - **强视觉层级与按钮克制**：严禁将多个分区或几十个同权重按钮平铺堆砌成杂乱长列表；操控面板须通过顶层轻量页签保持单屏单层聚焦，每层以 **1 个核心交互主控件**（如触控板、精密拨盘、主滑块）为视觉重心，辅以至多 **1 行（3～4 个）高频操作胶囊**，果断砍除低频凑数按钮。
- **路径与文件名中间省略保后缀（`S09`）**：单行或受限宽度展示目录路径、文件路径与文件名时，严禁直接对整串做尾部截断（`TextOverflow.Ellipsis` / `.truncationMode(.tail)` / `Text.ElideRight`）吃掉末级目录或扩展名。纯目录路径从中间省略并保留末级目录名（Android `MiddleEllipsizedText`、iOS `.truncationMode(.middle)`、Qt `Text.ElideMiddle`）；文件名及带文件名的路径必须**省略主名中间、完整保留扩展名**（含 `.tar.gz`、`.d.ts` 等复合扩展名，形如 `主名前缀…主名末尾.扩展名`，无扩展名或 `.DS_Store` 等点文件直接对全名中间省略），同时在读屏语义（`contentDescription` / `accessibilityLabel`）与桌面悬停提示中保留未省略全名。各端统一复用 `FileNameText` / `MiddleEllipsizedText` 等共用组件，禁止在工作区、附件、下载、变更清单等视图裸写尾部省略文本。
- 新 feature / 场景使用新 ID，行为变化同步简述、实现及相关测试。
- 跨端共享目录与资产统一在 `shared/` 维护唯一事实源并由脚本生成，禁止手改各端生成产物或分散硬编码：Agent 目录改 `shared/agent-catalog.json` 后运行 `python3 scripts/generate-agent-catalog.py`；Bot 头像与固定入口图标改 `shared/bot-avatar-catalog.json`、`shared/bot-avatars/` 及 `localization/mobile.json` 后运行 `python3 scripts/generate-bot-avatar-catalog.py` 与 `python3 scripts/generate-mobile-localizations.py`（CI 通过 `--check` 校验一致）。

## 代码实现与审查收敛

- **第一性原理与公共架构正本清源**：改动紧扣原始目标；若现实高频或实质性缺陷的根源位于公共架构／共享底座，直接从底层扶正根模型，禁止在上层贴 `if` 特判、抑制旗标或补偿补丁绕行。
- **严禁拿冷门理论极限立项与堆砌防御性代码**：实现与代码审查必须守住「现实触发率 × 后果严重度」门槛——凡现实操作或常规弱网几乎不触发且无崩溃／丢数据／越权／永久锁死后果的冷门理论极限（如亚毫秒手势与焦点切换巧合、罕见多重单向丢包叠加、极窄锁交接窗口且下次交互即自愈），审查侧直接过滤不报，执行侧坚决驳回，严禁为此跨层传代次号（`generation`）、挂多级待决缓冲队列或堆砌冗余防御代码。
- **高频主路径零退化与防雪球熔断**：严禁为兜住低频边缘情况给日常高频主路径增加感知延迟、削弱既有低延迟直连快车道或违背物理直觉；多轮审查应在 1–2 轮内收敛核心问题，若第 3 轮起出现为衍生防御状态机继续叠队列／加锁的膨胀迹象，立即熔断并做减法砍回干净根实现。

## 测试

- 测试用途写在代码注释，具体判定以测试源码为准；文档保留代码与证据指针。
- 兼容验证以最近已发版 Git tag 为对照（未进入已发版 tag 的变更不做旧提交兼容），使用真实已发版实现核对新旧互通、重连与回退，并保留同版正对照。
- Host / Relay 联动测试默认采用隔离环境和合成会话；真实环境操作限定于明确授权范围。结果与边界保存在本任务 `.artifacts/`，文档保留证据指针。
- 测试入口：Node `npx vitest run <文件>`；Swift `swift test --package-path ios/Orbis --filter <选择器>`；Android 在构建租约内运行 `:app:testDebugUnitTest --tests '<选择器>'`。设备测试统一使用本机共享入口（见 `AGENTS.override.md`）。
- **P2P 打洞与多网络环境强制回归门禁**：凡涉及 P2P 打洞（`ORBU` UDP / `KCP` / STUN / NAT 类型判定与端口预测 / IPv4·IPv6 双栈选路 / VPN·TUN 物理网卡绑定 / 多主机前后台路径切换）的重大更新或协议改动，合入与交付前必须完整运行跨端标准多网络矩阵 `npm run test:p2p`（覆盖 Cone、顺序对称 NAT4 预测、双栈 IPv6 SPI 救援、UDP 3478 封锁回落、Clash/Shadowrocket Fake-IP/Fake-IPv6 过滤、校园网 L3/AP 隔离、PPPoE/TUN 严格 1200B MTU 边界与多网卡 16 候选 STUN 选路、15% 丢包乱序、Wi-Fi/5G 漫游重绑及双 Host 并发）以及真实模拟器打洞交互回归 `npm run test:p2p:sim`（证据落盘 `.artifacts/p2p-regression/`），全部通过后方可签收。

## CI/CD

- 按实际依赖限定触发、构建和缓存失效范围，避免重复检查、编译和传输。
- 用端到端耗时定位关键路径，独立任务并行，按历史耗时均衡分片。
- 仅复用同一提交完整通过的检查和来源、哈希均已核验的制品；存疑时重新验证，保留发布门禁与回滚能力。见 [ADR-0113](docs/adr/0113-release-critical-path-and-build-isolation.md)。
- **macOS 本地构建单证书签名**：本地打包或覆盖安装 macOS `OrbisHost.app` 时，严禁使用 ad-hoc 签名（`codesign --sign -`），必须运行 `python3 scripts/macos-dev-sign.py --app <OrbisHost.app>`，使用本机唯一固定开发证书（通过 `~/.orbis/dev-sign-identity` 或 `ORBIS_DEV_SIGN_IDENTITY` 锁定）完成由内到外分层签名与非 `cdhash` 校验，确保屏幕录制、系统音频与辅助功能（TCC）授权跨构建持久保留。

## 本地热更新与覆盖安装

- **全量工作区构建与运行时完整性**：热更新桌面端 Node 运行时前，必须先执行 `npx tsc -b tsconfig.json` 并通过 `scripts/package-host-runtime.mjs` 完整归集所有 `@orbis/*` 工作区包与第三方依赖（跨平台更新已有 Windows 运行时可传 `bundleNode: false` 保留目标平台 `runtime/node/node.exe`），再用目标 `node` 实测动态 `import` 主入口模块；严禁只单拷某个子包的 `dist` 导致协议与主服务版本错位。
- **macOS 暂存签名、`LC_RPATH` 校验与脱离父进程原子切换**：严禁原地修改在用 `/Applications/OrbisHost.app`（破坏密封签名）或使用裸 `codesign --deep`（丢失 `node.entitlements`）。先在临时目录暂存完整 `.app`，替换 CMake 编译产物后核验 `Contents/MacOS/Orbis Host` 的 `LC_RPATH` 仅保留 `@executable_path/../Frameworks`（剔除本机 Qt SDK 路径，防止签名后 `dyld` 因 Team ID 不一致启动崩溃），在 GUI Aqua 会话内执行 `python3 scripts/macos-dev-sign.py --app <暂存.app>` 并跑通 helper 自检；最后通过**脱离当前 `Orbis Host` 进程树的独立一次性 `gui/<uid>` LaunchAgent** 按序执行「彻底停止旧 `"Orbis Host"` 父进程（注意进程名含空格）与 `orbis-desktop-helper` 并确认旧 PID 完全退出 -> 原子替换 `/Applications/OrbisHost.app` -> 重新拉起并核验新 PID」，严禁在旧父进程存活时重命名或删除旧 `.app`（否则 `tccd` 的 `responsible_path` 悬空指向已删路径，导致截屏与辅助功能报 `-25211` 失效）。
- **Windows 整树重配、锁定二进制改名替换、系统服务/虚拟屏驱动幂等注册与 `Session 1` 拉起**：同步 `packages/windows-host` 全目录（勿用 macOS `openrsync` 直写 SMB 挂载盘以免报错或混入 `._*` 文件，优先经 `tar` 流或 `scp` 传输）后，先重跑 `cmake <build-dir>` 刷新构建规则再编译 `OrbisHost`、`orbis-desktop-helper` 与虚拟外设目标。替换运行目录时，先将锁定的在用 `.exe` / `.dll` 重命名为 `.old` 并拷入新二进制，停止 `OrbisDesktopService`、`orbis-desktop-helper`、`OrbisHost` 及所属 `node.exe` 子进程，整目录替换 `runtime` 下的 `packages` 与 `node_modules`；**随后必须在管理员上下文幂等执行与安装包 `OrbisHost.iss` 对齐的三项系统级注册**：`orbis-desktop-helper.exe --install-service`（注册或刷新 `LocalSystem` 系统服务路径与普通用户按需拉起权限）、`orbis-desktop-helper.exe --install-stage-driver --quiet`（确保 `SudoVDA` 虚拟显示器驱动已注册就绪，否则普通权限派生的 Helper 无法写 `LocalMachine` 证书库与启用虚拟屏，会导致 Stage 原生模式无法打开）以及 `runtime\node\node.exe` 的 UDP P2P 入站防火墙放行规则；最后通过交互式计划任务（`LogonType Interactive`）在桌面 `Session 1` 拉起 `OrbisHost.exe --tray`（严禁在 SSH `Session 0` 直接启动 GUI 托盘进程），清理 `.old` 并核对 `orbis-desktop-helper.exe --privilege-status`（`effectiveMode="service_system_uiaccess"`）、`SessionId=1` 与文件 SHA-256。
- **Android 真机覆盖升级包（同签名 + 非降级 `versionCode` 且零 Git 污染）**：在共享构建租约下使用既有 `ORBIS_RELEASE_*` 升级签名构建 Release 双包（`arm64-v8a` 主包与 `universal` 兼容包），先核对目标设备已装包的 `versionCode`，若高于仓库开发基线则通过外部临时 Gradle `--init-script`（`androidComponents.finalizeDsl`）注入单调递增的 `versionCode` / `versionName`（不脏改 Git 跟踪的 `android/app/build.gradle.kts`），产包后校验签名证书指纹、ABI、4 字节对齐与零增量 ZIP 空洞。

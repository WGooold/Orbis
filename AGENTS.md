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
- APP UI 避免解释性、补充性文案；确需提供时，须判断并采用低干扰的呈现形式，例如通过不显眼的 info 图标按钮点击后展示提示。
- **路径与文件名中间省略保后缀（`S09`）**：单行或受限宽度展示目录路径、文件路径与文件名时，严禁直接对整串做尾部截断（`TextOverflow.Ellipsis` / `.truncationMode(.tail)` / `Text.ElideRight`）吃掉末级目录或扩展名。纯目录路径从中间省略并保留末级目录名（Android `MiddleEllipsizedText`、iOS `.truncationMode(.middle)`、Qt `Text.ElideMiddle`）；文件名及带文件名的路径必须**省略主名中间、完整保留扩展名**（含 `.tar.gz`、`.d.ts` 等复合扩展名，形如 `主名前缀…主名末尾.扩展名`，无扩展名或 `.DS_Store` 等点文件直接对全名中间省略），同时在读屏语义（`contentDescription` / `accessibilityLabel`）与桌面悬停提示中保留未省略全名。各端统一复用 `FileNameText` / `MiddleEllipsizedText` 等共用组件，禁止在工作区、附件、下载、变更清单等视图裸写尾部省略文本。
- 新 feature / 场景使用新 ID，行为变化同步简述、实现及相关测试。
- 跨端共享目录与资产统一在 `shared/` 维护唯一事实源并由脚本生成，禁止手改各端生成产物或分散硬编码：Agent 目录改 `shared/agent-catalog.json` 后运行 `python3 scripts/generate-agent-catalog.py`；Bot 头像与固定入口图标改 `shared/bot-avatar-catalog.json`、`shared/bot-avatars/` 及 `localization/mobile.json` 后运行 `python3 scripts/generate-bot-avatar-catalog.py` 与 `python3 scripts/generate-mobile-localizations.py`（CI 通过 `--check` 校验一致）。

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

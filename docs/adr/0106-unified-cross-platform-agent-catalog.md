# ADR-0106：跨端 Agent 元数据与界面映射统一配置源架构

- 日期：2026-12-03
- 状态：Accepted（已实现并验证）
- 关联：[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0064](0064-multi-end-compatibility-architecture.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0076](0076-deepseek-harness-desktop.md)、[ADR-0094](0094-host-agent-enablement.md)、[ADR-0101](0101-unified-skills-and-mcp-management.md)、[ADR-0105](0105-provider-lifecycle-curated-presets-and-uiux.md)

## 背景与问题盘点

Orbis 已接入 9 个品牌共 12 个 `AgentKind`（`pi`、`codex`、`codexDesktop`、`dsh`、`dshDesktop`、`claude`、`kimiCode`、`kimiCodeDesktop`、`opencode`、`agy`、`hermes`、`openclaw`），覆盖桌面端（Node Host + Qt6/QML）、Android（Kotlin/Compose）、iOS（SwiftUI + Live Activity Widget）及官网交互演示。

此前除移动端文案词表（`localization/mobile.json` + `scripts/generate-mobile-localizations.py`）已实现单源生成外，Agent 相关的静态元数据、展示映射与协议集合散落在 `@orbis/protocol`、`@orbis/host`、`packages/windows-host/src/qml`、`android` 与 `ios` 五处独立维护，每次新增 Agent 或调整展示细节都需要跨三端手动同步，并已产生多处实际漂移：

1. **变体角标与名称错位**：`dsh` 在运行态与详情页均为 DeepSeek Harness Web（`DeepSeek Web`），但 Host `Main.qml`、Android `AgentDialState.kt`、iOS `ProviderDialGeometry.swift` 及官网交互演示均将其右下角变体小角标硬编码为 `terminal`（CLI）而非 `web`；且 Android 拨盘 `DialAgentBadges` 缺少 `web` 角标渲染分支，漏掉了 `kimiCode` / `kimiCodeDesktop` 的拨盘与草稿页变体图标。
2. **品牌主题色缺失**：Android `AgentBrand.kt` 与 iOS `OrbisDesign.swift` 定义了全部 9 个品牌的深浅色 Hex，而桌面端 `Theme.qml` 仅覆盖前 4 个品牌（`pi`、`codex`、`dsh`、`claude`），其余 5 个品牌（`kimiCode`、`hermes`、`openclaw`、`agy`、`opencode`）在桌面端开关槽位与角标描边全部退化为普通正文色 `ink`。
3. **标识与筛选映射漂移**：桌面端 `OrbisBotPane.qml` 将 `kimiCode` 误写为 `case "kimi":`，导致承载 Agent 选择器回退显示原始字符串；iOS 侧栏 `SessionViews.swift` 的 `filterTitle` 漏掉 `opencode` 与 `agy` 分支，导致筛选标题误退化为 `"Pi"`。
4. **多处重复静态表**：家族与变体归属、桌面窗口独占标记 `ownsComputerWindow`、拨盘供应商分组与提示语、会话关闭影响说明 `closeEffect`、`runtimeId` 前缀解析、Live Activity 支持集合以及 Skill/MCP 扩展目标列表在 TS、QML、Kotlin、Swift 中各自硬编码了完全同构的 `switch`/`when` 表。

## 决策

### 1. 单一事实源与零构建工具链侵入的多端代码生成（`AGENT-CATALOG-01`）

沿用仓库 `localization/mobile.json` + `scripts/generate-mobile-localizations.py` 已验证的**提交期确定性生成 + CI `--check` 门禁**模式，不向 CMake、Gradle 或 Xcode 构建阶段引入外部 Node/Python 运行时依赖：

- **唯一事实源**：`shared/agent-catalog.json`
- **生成器与门禁**：`scripts/generate-agent-catalog.py`（支持 `--check` 校验唯一键、枚举完备性、Hex 颜色格式、`runtimeId` 前缀最长匹配顺序及生成产物字节级一致），纳入 `.github/workflows/core-checks.yml`。
- **四端生成产物**：
  - Protocol / Host TypeScript：`packages/protocol/src/agent-catalog.ts`（由 `@orbis/protocol` 统一导出）
  - Host Qt/QML：`packages/windows-host/src/qml/AgentCatalog.js`（`.pragma library`，同时注册至主模块与独立 QML 测试资源目标）
  - Android Kotlin：`android/app/src/main/java/com/orbising/orbis/AgentCatalog.kt`
  - iOS Swift：`ios/Orbis/Orbis/AgentCatalog.swift`（纯 `Foundation` 零 UIKit/SwiftUI 依赖，同时加入 `Orbis` 主工程、`OrbisLiveActivity` Widget 扩展与 SwiftPM `OrbisCore`）

### 2. 收敛纳入统一目录的六大领域（`AGENT-CATALOG-02` ~ `AGENT-CATALOG-06`）

| 规则编号 | 收敛领域 | 统一字段与语义 |
|---|---|---|
| `AGENT-CATALOG-02` | **Agent 身份、家族变体与标题体系** | 统一 12 个 `AgentKind` 的品牌归属 `brand`、家族主键 `family`、家族变体列表 `variants`、Host 双生联动 `twinKind`、桌面窗口独占位 `ownsComputerWindow`，以及协议启用标签 `wireEnablementLabel`、客户端稳定展示名 `displayLabel`、草稿变体名 `variantTitle` 与侧栏筛选名 `drawerFilterTitle`。 |
| `AGENT-CATALOG-03` | **右下角变体角标规范** | 统一三态变体枚举：`codex -> "terminal"`、`dsh / kimiCode -> "web"`、`codexDesktop / dshDesktop / kimiCodeDesktop -> "desktop"`，其余无双端形态区分的 Agent 为 `null`。修复三端 `dsh` 角标为 `"web"`，补齐 Android 拨盘 `"web"`（`Icons.Rounded.Language`）渲染分支与 Kimi 变体角标。 |
| `AGENT-CATALOG-04` | **品牌深浅色令牌与图标资源映射** | 统一 9 个品牌的浅色/深色 Hex、Android Drawable 标识与着色模式（`accent` / `original` / `preserve`）、iOS Asset 名称与模板渲染标志、Host QML 内联/资源 SVG 路由；补齐 Host `Theme.qml` 全部 9 个品牌的深浅色令牌并修复 `OrbisBotPane.qml` 名称映射。 |
| `AGENT-CATALOG-05` | **拨盘分组、交互提示与原生供应商元数据** | 统一移动端拨盘可调分组 `dialProviderGroups`（`codex`、`claude`、`dsh`、`pi`、`agy`，其中 `codexDesktop -> codex`，`dshDesktop` 按 [ADR-0076](0076-deepseek-harness-desktop.md) 保持只读不入组）、Host 内联供应商分组 `hostProviderGroup`、拨盘状态说明 `infoHints` 与插销松手提示 `pinReleaseHints`，以及原生累加型 Agent 配置文件名与模型默认窗口参数。 |
| `AGENT-CATALOG-06` | **运行态前缀、关闭语义、Live Activity 与扩展目标** | 统一 `runtimeId` 到 `AgentKind` 的前缀解析规则（最长前缀优先）、共享远程视图标记 `usesSharedRemoteView` 与关闭会话影响文案 `closeEffect`、Live Activity `v1` 线协议集合与扩展集合，以及 Skill/MCP 扩展目标的协议枚举顺序与三端一致的 8 个受管目标 UI 顺序。 |

### 3. 多端向后兼容边界（严格遵循 `ADR-0064`）

统一配置源仅消除多端重复维护，**绝不破坏已发版协议线格式**：

1. **线协议枚举顺序冻结**：`AgentKindSchema`（`wireAgentKinds`）、`agentEnablementOrder`、`AgentExtensionTargetSchema` 与 `LIVE_ACTIVITY_V1_WIRE_AGENT_KINDS` 的顺序在 `shared/agent-catalog.json` 中显式锁定并由单测看护。
2. **旧客户端快照标签兼容**：Host 下发的 `agent.enablement` 快照中 `dsh.label` 保持历史线格式 `"DeepSeek CLI"` 不变，以免旧版客户端混淆；新版本 Host QML 与新版本 iOS / Android 拨盘统一通过生成目录映射展示为 `"DeepSeek Web"`，同时保留未知 `futureAgent` 原样透传 Host `row.label` 的向前兼容行为。
3. **不纳入静态目录的边界**：平台专属进程探测、系统钥匙串、动态网络特性协商逻辑与纯平台视觉几何算法仍留在各端各自模块内，避免将 `agent-catalog.json` 膨胀为伪业务逻辑脚本。

## 代码指针

- 唯一事实源与代码生成：`shared/agent-catalog.json`、`scripts/generate-agent-catalog.py`、`scripts/test_generate_agent_catalog.py`、`.github/workflows/core-checks.yml`
- Protocol 与 Host 核心：`packages/protocol/src/agent-catalog.ts`、`packages/protocol/src/agent-kind.ts`、`packages/protocol/src/agent-extensions.ts`、`packages/protocol/src/live-activity.ts`、`packages/protocol/src/agent-catalog.test.ts`、`packages/host/src/agent-enablement.ts`、`packages/host/src/extension-targets.ts`
- 桌面端 Qt/QML：`packages/windows-host/CMakeLists.txt`、`packages/windows-host/src/qml/AgentCatalog.js`、`packages/windows-host/src/qml/Main.qml`、`packages/windows-host/src/qml/Theme.qml`、`packages/windows-host/src/qml/AgentMarks.js`、`packages/windows-host/src/qml/ExtensionsPane.qml`、`packages/windows-host/src/qml/OrbisBotPane.qml`、`packages/windows-host/src/qml/ProviderFlow.js`
- Android 客户端：`android/app/src/main/java/com/orbising/orbis/AgentCatalog.kt`、`android/app/src/main/java/com/orbising/orbis/AgentBrand.kt`、`android/app/src/main/java/com/orbising/orbis/AgentDialState.kt`、`android/app/src/main/java/com/orbising/orbis/ProviderDialScreen.kt`、`android/app/src/main/java/com/orbising/orbis/SessionDraft.kt`、`android/app/src/main/java/com/orbising/orbis/SessionDrawer.kt`、`android/app/src/main/java/com/orbising/orbis/RuntimeClose.kt`、`android/app/src/main/java/com/orbising/orbis/KimiCode.kt`、`android/app/src/main/java/com/orbising/orbis/OpenCodeAvailability.kt`、`android/app/src/main/java/com/orbising/orbis/AgentExtensionsScreen.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisBotViews.kt`
- iOS 客户端与组件：`ios/Orbis/Orbis.xcodeproj/project.pbxproj`、`ios/Orbis/Orbis/AgentCatalog.swift`、`ios/Orbis/Orbis/AgentIdentity.swift`、`ios/Orbis/Orbis/OrbisDesign.swift`、`ios/Orbis/Orbis/ProviderDialGeometry.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/StatusViews.swift`、`ios/Orbis/Orbis/SessionViews.swift`、`ios/Orbis/Orbis/Presentation.swift`、`ios/Orbis/Orbis/Models.swift`、`ios/Orbis/Orbis/HostCatalog.swift`、`ios/Orbis/Orbis/LiveActivityAttributes.swift`、`ios/Orbis/Orbis/OrbisBotViews.swift`
- 官网交互演示：`packages/relay/src/web/design-demo.js`

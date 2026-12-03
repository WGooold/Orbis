# ADR-0105：Host 多 Agent 供应商非阻塞生效架构、大厂家族预设与桌面交互重构

- 日期：2026-12-03
- 状态：Accepted（已实现并验证）
- 关联：[ADR-0019](0019-host-provider-management.md)、[ADR-0022](0022-codex-desktop-shared-conversations.md)、[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0070](0070-unified-design-and-interaction.md)、[ADR-0076](0076-deepseek-harness-desktop.md)

## 背景与调研结论

在 [ADR-0019](0019-host-provider-management.md) 建立 Host 侧供应商管理基础后，随着 Orbis 接入的编码 Agent 扩展至 9 类（Codex CLI / Desktop、Claude Code、DeepSeek Harness Web / Desktop、Pi、OpenCode、OpenClaw、Hermes Agent、Kimi Code Web / Desktop、Antigravity CLI），原有供应商链路在**后台进程耦合、Host 表单/路由缺陷、预设列表噪音**以及**桌面端 UI/UX** 四个维度暴露出阻碍日常正常使用的系统性问题。

### 1. 各 Agent 原生配置归属与运行时生效机制调研

结合各 Agent 官方文档、源码行为及 [CC Switch](https://github.com/farion1231/cc-switch)（MIT）的工程实践，各 Agent 对磁盘配置文件的读取时机、凭据优先级及进程热加载语义截然不同，**不存在也不应当存在「保存或切换配置前必须关闭后台进程」的统一强制前提**：

| Agent | 组织模式 | 原生配置文件与关键字段 | 凭据与路由优先级 | 运行中进程生效机制（官方行为与实测） |
|---|---|---|---|---|
| **Codex CLI & Desktop** (`codex` / `codexDesktop`) | 独占切换 (`exclusive`) | `~/.codex/config.toml`（`model_provider`、`model_providers.<id>`、`model`、`model_catalog_json`）、`~/.codex/auth.json`、`~/.codex/orbis-model-catalog.json` | 托管/本地 `auth.json` / `experimental_bearer_token` / `env_key`；本地代理开启时 `config.toml` 投影指向 `127.0.0.1` 路由节点（[Codex Third-Party Models](https://www.codex-docs.com/en/docs/third-party-models)） | `app-server` 每次请求重读 `config.toml` 路由字段，但模型目录 `model_catalog_json` 与文件登录在 `app-server` / Desktop 启动时缓存（[openai/codex#3860](https://github.com/openai/codex/issues/3860)）。原子写盘**绝不会破坏**运行中的 CLI、托管守护进程或 Desktop；本地代理接管下上游热切立即对新请求生效，非代理下新开进程或空闲重启守护进程后更新模型目录。 |
| **Claude Code** (`claude`) | 独占切换 (`exclusive`) | `~/.claude/settings.json`（`env`、`model` 等供应商字段；保留 `hooks`、`permissions`、`mcpServers`、`enabledPlugins`） | 云平台开关（Bedrock / Vertex / Foundry）→ `ANTHROPIC_AUTH_TOKEN` → `ANTHROPIC_API_KEY` → `apiKeyHelper` → 官方订阅 OAuth（[Claude Authentication](https://code.claude.com/docs/en/authentication)、[Environment variables](https://code.claude.com/docs/en/env-vars)、[Settings](https://code.claude.com/docs/en/settings-reference)） | 运行中会话自动监听 `settings.json` 并热应用新增/修改的 `env` 键值；被移除的旧环境变量或云协议切换开关在新开会话生效。原子写盘**不影响**任何进行中的回合或权限审批。 |
| **DeepSeek Harness** (`dsh` / `dshDesktop`) | 独占切换 (`exclusive`) | `~/.dsh/cordis.patch.yml`（`llm-pi-ai`、`agent-default-model`、`acp`）及 Host 注入环境变量 | `cordis.patch.yml` 内置 `apiKeyEnv` 指向进程环境或热更新 `settings/update` | DSH Web 服务支持在线 RPC `settings/update` 动态更新默认供应商与模型并监听补丁文件；写盘与 RPC 均不会中断进行中的浏览器或手机回合。 |
| **Pi** (`pi`) | 累加共存 (`additive`) | `~/.pi/agent/models.json`（`providers.<id>`）与 `~/.pi/agent/settings.json`（`defaultProvider`） | `models.json` 显式节点优先于环境变量与 `auth.json`（[Pi Custom Model Provider](https://pi.dev/packages/pi-custom-model-provider)） | 纯文件累加节点；新启动的 Pi 自动加载，运行中的 Pi 终端可通过 `/reload` 与 `/model` 即时刷新，无需杀进程。 |
| **OpenCode** (`opencode`) | 累加共存 (`additive`) | `~/.config/opencode/opencode.json(c)`（V1 `provider.<id>` / V2 `providers.<id>`，顶层 `model`） | 配置文件 `options.apiKey` 与 `auth.json` 合并（[OpenCode Migrate V1](https://opencode.ai/docs/migrate-v1/)） | 共享 `opencode serve` 在启动时缓存供应商目录（[anomalyco/opencode#6719](https://github.com/anomalyco/opencode/issues/6719)）；原子修改 JSON/JSONC 安全无损，新开或重启共享服务后加载新节点。 |
| **OpenClaw** (`openclaw`) | 累加共存 (`additive`) | `~/.openclaw/openclaw.json`（JSON5：`models.providers.<id>`、`agents.defaults.model.primary`） | 节点 `apiKey` / Secret 引用对象 | 纯 JSON5 节点级原位写盘；Gateway 重载或新会话读取新配置，不影响当前连接。 |
| **Hermes Agent** (`hermes`) | 累加共存 (`additive`) | `~/.hermes/config.yaml`（YAML 1.1：`custom_providers` 列表与顶层 `model`） | `custom_providers[].api_key`；内置 `providers` 只读展示 | 原位替换 `custom_providers` 段并保留其余 YAML 注释，下次运行即时生效。 |
| **Kimi Code** (`kimiCode` / `kimiCodeDesktop`) | 累加共存 (`additive`) | `~/.kimi-code/config.toml`（`[providers.<id>]`、`[models."<id>/<m>"]`、`default_model`） | 官方 `oauth` 引用或第三方 `api_key` / `api_key_env` | 原子更新对应 TOML 表并守护 `default_model` / `secondary_model` 引用完整性，新会话即时生效。 |
| **Antigravity CLI** (`agy`) | 独立认证卡 | Orbis 系统凭据库 + ACP 认证参数 | Google 个人/企业 OAuth、Gemini API Key、Vertex AI（[ADR-0099](0099-antigravity-cli-acp-integration.md)） | 独立 `agySetupCard` 管理，不经通用多供应商表。 |
| *参考：Gemini CLI* | *切换式（参考）* | `~/.gemini/settings.json` + `~/.gemini/.env`（[Gemini CLI Configuration](https://geminicli.com/docs/reference/configuration/)） | `.env` 首个命中文件生效且不跨级合并 | 供后续扩展参考，当前不在 Orbis Agent 列表中。 |

### 2. Orbis Host 现有供应商链路的核心 Bug 根因清单

经对 `packages/host/src/` 与 `packages/windows-host/src/` 全量逐行排查，定位出导致「强制要求关后台进程」与「多处报错无法正常使用」的 12 项具体根因：

1. **保存未启用卡片、复制、删除、设为默认全部被 `assertProviderSwitchReady` 前置误伤拦截**：`desktop-runtime.ts` 的 `mutateProvider` 将 `save / switch / remove / copy / default` 全部包裹在 `hostService.changeProvider()` 中，而 `host-service.ts:1815` 在进入 `ProviderManager` 判断目标卡片是否启用之前，就无条件对非 DSH Agent 执行 `assertProviderSwitchReady(kind)`。只要后台开着 Codex Desktop、或者 Codex / Claude 有会话在运行，用户连**新建、保存、复制、删除一个未启用的备用供应商卡片**都会直接报错拒绝。
2. **Codex Desktop 在线即彻底锁死 Codex 供应商管理，且切换时强杀 `CodexAppServer`**：
   - `codex-runtime.ts:684` 只要检测到共享的 Codex Desktop 连接（哪怕完全空闲），`assertProviderSwitchReady()` 永远抛错「`Codex Desktop 正在使用共享后端；请先结束 Desktop 连接，再切换供应商`」；且 `host-service.ts:1815` 因 `!desktopReady` 为假，连本地代理热切特例也一并失效。
   - `afterApply` 调用 `codexRuntime.reloadProviderConfiguration()` 直接执行 `old.stop()` 强杀正在运行的 `CodexAppServer`，导致已挂接终端或手机视图被强制断开。
3. **Claude Code 与 DSH 在有会话运行时强制拒绝切换**：`host-service.ts:1786` 在 Claude 有运行中回合时抛错拦截写盘；`dsh-web-runtime.ts:349` 在切换（`!live`）时只要浏览器或手机有任一会话 `running` 即抛错回滚磁盘文件。
4. **Codex 所有 `openai_chat` / `anthropic` 预设（占第三方预设近半数）完全无法启用或保存**：`provider-manager.ts:700` 规定当 `upstreamFormat !== "responses"` 且 `!takeover` 时抛英文错 `"Enable Codex local routing before activating this API format"`，但 `proxyPreferences.enabled` 默认为 `false`，且桌面端 `Main.qml` 与 `HostController.cpp` **根本没有暴露开启 Codex 本地代理路由的开关**，导致硅基流动、腾讯云、百度千帆、千问 Coding、阶跃星辰、NVIDIA 等预设及 `openai-completions` / `anthropic-messages` 格式全部报错死锁。
5. **复制或基于空白官方配置编辑第三方供应商时，API 地址与密钥被静默丢弃**：`provider-form.ts:46` 用**修改前**的 `previous` 判断 `official`（`claudeOfficial(previous)` / `codexOfficial(previous)`）。当用户复制「Claude 官方订阅」或「OpenAI 官方」卡片并填入第三方 `API 地址` 与 `API Key` 保存时，`if (!official)` 分支被直接跳过，输入的 URL 与 Key 被静默丢弃。
6. **网络连通性检测与模型列表拉取未走系统代理，且 Anthropic 鉴权头不全**：`provider-network.ts` 实现了读取 macOS `scutil --proxy` 与 Windows 注册表代理的 `proxyFetch`，但同文件第 277 行 `checkProviderEndpoint` 与第 295 行 `fetchProviderModels` 却直接调用了裸 `fetch()`，导致开启系统代理（Clash / Surge / Mihomo 等未注入 GUI 环境变量场景）时检测海外端点与拉取模型超时失败；同时 `anthropic-messages` 未兼容 `Authorization: Bearer` 令牌且 `redirect: "error"` 拒绝网关常见的规范化重定向。
7. **Claude 非官方供应商分类每次读取被强制改写为 `"custom"`**：`provider-manager.ts:294` 与 `490` 在 `#sync` 和 `save` 时将所有非官方 Claude 卡片的 `category` 覆写为 `"custom"`，丢失原本的 `cn_official`、`cloud_provider`、`aggregator`、`local` 元数据。
8. **OpenCode / OpenClaw / Hermes / Kimi Code 新建自定义供应商必现「至少需要一个模型」报错**：`newNativeProviderConfig` 初始化 `models` 为空对象/空数组，弹窗默认不渲染模型输入行；但保存时 `normalizeModels` / `validateKimi` 强制要求至少包含一个非空模型 ID，且 OpenCode 在只填 `contextWindow` 未填 `maxTokens` 时直接抛错拒绝保存。
9. **Codex 基础表单隐藏预设模型目录并硬编码假默认模型**：`Main.qml:706` 在模型为空时硬编码回填 `"gpt-5.6-sol"`，`Main.qml:716` 将 Codex 的 `providerModels` 置空，导致用户无法在基础表单查看或点选预设自带的 `modelCatalog` 模型；同时 `desktop-runtime.ts:1957` 丢失了 `anthropic` 上游格式映射。
10. **Codex 无密钥本地推理（Ollama / LM Studio / vLLM / llama.cpp）与待填密钥草稿报错**：`provider-codex.ts:88` 对无 API Key 且含 `requires_openai_auth = true` 的配置一律抛错，不支持本机回环免密端点自动置 `requires_openai_auth = false`。
11. **独占型 Agent 新建供应商勾选启用不生效且成功提示误导**：当已有当前供应商时，`provider-manager.ts:493` 忽略新建卡片的 `addToLive`，保存后并不切换，但 `HostController.cpp` 仍提示「已启用配置会同步到 Agent」。
12. **乐观并发校验范围过宽导致误报「配置已被外部修改」**：`#applyTransaction` 对 `#revisions` 中所有读取过但本次并未修改的文件（如仅改 `config.toml` 时的 `auth.json`）也做字节级比对，后台 CLI 正常刷新令牌即引发保存失败。

### 3. 预设列表与桌面 UI/UX 差距分析

- **预设噪音问题**：上游 CC Switch 包含 140+ 条预设及 40+ 家商业推广合作中转站（`isPartner: true`，如 PackyCode、AICodeMirror、88API、DMXAPI、CrazyRouter 等），且同一大厂的不同站点与套餐被平铺成大量独立按钮（如腾讯云 8 个、通义千问 6 个、Kimi 4 个、火山引擎 4 个），在 Orbis 弹窗 `158px` 高的 `Flow` 流式区域内挤压成密密麻麻的按钮墙，还混入了非一线大厂或工具附属中转项（如 `OpenCode Go/Zen`、`Ollama Cloud` 等）。
- **列表与切换体验问题**：
  - 独占型切换每次有会话在线就弹出模态确认框 `agentProviderConfirm`，且行内「切换」按钮仅在鼠标悬停 64px 窄槽时才浮现；
  - 累加型 Agent（OpenCode / OpenClaw / Hermes / Kimi Code / Pi）将「已写入配置文件」与「仅保存在卡片库」混排在同一列表中，缺少直观的分组，且 Pi 无法在界面一键设置 `defaultProvider`。

---

## 决策

### 1. 按 Agent 语义解耦的非阻塞保存与切换架构（Host Core）

1. **彻底移除保存与切换对后台会话/进程的强制前置阻塞**：
   - 废弃在 `changeProvider` 与 `beforeApply` 中因运行中回合、Codex Desktop 在线或启动门控忙碌而抛错拒绝写盘的逻辑。
   - **未启用卡片操作零副作用**：新建未立即启用的卡片、编辑未启用卡片、复制卡片、删除未启用卡片、拖拽排序仅读写 Orbis 自有的 `providers.json`，不触碰任何 Agent 原生文件或运行时。
2. **各 Agent 差异化原子应用与按需静默热加载**：
   - **Codex (`codex` / `codexDesktop`)**：
     - 当目标供应商的上游格式为 `openai_chat` 或 `anthropic`，或者用户主动开启「本地热切换代理路由」时，**自动拉起并投射 `CodexProxy` 本地路由**（无需用户先去隐藏入口手动开启代理），切换同属代理接管的供应商时内存路由即时热切，0 进程重启。
     - 直连模式下原子写入 `config.toml`、`auth.json` 与 `orbis-model-catalog.json`。写盘完成后，仅当 Orbis 自托管的 `CodexRuntime` 处于**完全空闲**（非 Desktop 共享后端、无进行中/排队回合、无待确认审批、无外部终端附着）时，在后台静默重启空闲 `CodexAppServer` 以刷新模型目录；若存在运行中回合或已连接 Codex Desktop，**绝不杀进程、绝不报错**，而是返回精确的生效时机提示（`新请求按最新路由发送；运行中的 Codex Desktop 或终端重开后加载新模型目录`）。
   - **Claude Code (`claude`)**：原子合并写入 `~/.claude/settings.json`（完整保留 Hooks、MCP、权限与插件字段），不拦截任何运行中会话；返回生效提示（`配置已写入；新增环境变量即时生效，新开会话完整应用全部字段`）。
   - **DeepSeek Harness (`dsh` / `dshDesktop`)**：原子写入 `~/.dsh/cordis.patch.yml`，若本机 DSH Web 服务在线则以 `live = true` 非阻塞调用 `applyDshWebProvider` 同步默认模型与供应商；即使存在进行中回合或 DSH Web 尚未启动也不回滚文件，进行中回合自然跑完、后续回合与新会话立即采用新配置。
   - **Pi (`pi`)**：原子更新 `~/.pi/agent/models.json` 的 `providers.<id>` 节点；新增 `setDefault("pi", id)` 原子更新 `~/.pi/agent/settings.json` 的 `defaultProvider` 字段，与原生多供应商 Agent 体验完全对齐。
   - **OpenCode / OpenClaw / Hermes / Kimi Code**：保持节点级无损原位写盘（JSON/JSONC、JSON5、YAML 1.1、TOML），完全脱离运行时会话锁；保存或切换后返回针对共享服务或 Gateway 的轻量生效说明。
3. **收敛文件乐观并发检查**：`#applyTransaction` 仅校验本次实际发生内容变更（`after !== before`）的目标文件在事务期间是否被外部改写，未变更文件跳过重写与比对，消除后台 Agent 刷新无关文件引发的假冲突。

### 2. 修复 Host 供应商全链路功能缺陷

1. **自动代理与全中文错误提示**：移除 `provider-proxy-config.ts` 与 `provider-manager.ts` 中的英文硬编码报错；非 `responses` 格式自动启用 `CodexProxy` 接管，并在「Codex 通用配置」弹窗提供显式的「启用本地代理热切换路由」开关。
2. **修复官方卡复制/转第三方丢字段 Bug**：`applyProviderFields` 仅在配置本身为官方模式**且用户未填写第三方 `baseUrl` 与 `apiKey`** 时按官方卡处理；一旦填入自定义 `baseUrl` 或 `apiKey`，自动转为自定义供应商写入路由与凭据。
3. **接入系统代理 `proxyFetch` 与增强模型发现**：`checkProviderEndpoint` 与 `fetchProviderModels` 统一改用 `proxyFetch` 支持 macOS / Windows 系统代理；`anthropic-messages` 模型拉取同时附带 `x-api-key` 与（当使用 `ANTHROPIC_AUTH_TOKEN` 时）`Authorization: Bearer`，并允许安全的同协议/HTTPS 重定向。
4. **预置官方保底卡片与分类保护**：`claude` 与 `codex` 在首次同步且本机尚无官方卡片时自动确保存在「Claude 官方订阅」与「OpenAI 官方」卡片，随时可一键切回官方登录；修复 `#sync` / `save` 覆盖 Claude 卡片 `category` 的问题。
5. **修复本地免密端点与多供应商模型表单**：
   - `prepareCodex` 对 `localhost / 127.0.0.1 / ::1` 免密本地服务（Ollama、LM Studio、vLLM、llama.cpp）自动设置 `requires_openai_auth = false`，并允许保存尚未填写 API Key 的未启用预设草稿；
   - `newNativeProviderConfig` 为累加型自定义草稿默认生成首行模型模板；OpenCode 模型在仅填写 `contextWindow` 或 `maxTokens` 一侧时自动补齐合理默认值（不再抛错强制双填）；
   - 移除 `Main.qml` 硬编码的 `"gpt-5.6-sol"`，支持在 Codex 基础表单直接点选预设自带的模型候选列表；
   - 独占型 Agent 新建供应商开启「保存后立即切换启用」时直接完成激活，并返回准确的保存/切换状态提示。

### 3. 严选知名大厂预设与厂商家族（Vendor Family）聚合规范

1. **准入与剔除标准**：
   - **彻底剔除**：所有商业推广/返利中转站（CC Switch 中全部 `isPartner` 第三方代理商）、个人/小型聚合站、附带推广参数的链接、工具绑定套餐（`OpenCode Go`、`OpenCode Zen`、`Ollama Cloud`）以及认知度较低或重复冗余的子套餐（如腾讯云重复的 6 个 Enterprise Lite/Pro 变体、ModelScope 重复聚合项、StreamLake、LongCat、百灵、Astron 等）。
   - **严格保留四大类真正高知名度大厂与标准本地引擎**：
     - **官方与国际一线模型大厂（`official`）**：Anthropic（Claude 官方）、OpenAI（官方订阅 / 官方 API）、Google Gemini、xAI（Grok）、Mistral AI、Meta Llama、Nous Research（Hermes 官方）。
     - **国内一线大模型厂商（`cn_official`）**：DeepSeek（深度求索）、Kimi / Moonshot AI（月之暗面）、阿里云百炼 / 通义千问（Qwen）、字节跳动火山方舟（豆包 / BytePlus）、智谱清言（GLM / Z.ai）、MiniMax、腾讯云（混元 / TokenHub）、百度智能云千帆、小米 MiMo、阶跃星辰（StepFun）。
     - **主流云平台与头部路由网关（`cloud_provider` / `aggregator`）**：AWS Bedrock、Microsoft Azure OpenAI / AI Foundry、OpenRouter、SiliconFlow（硅基流动）、NVIDIA NIM、Groq、Cloudflare AI Gateway、Vercel AI Gateway。
     - **标准本地推理引擎（`local`）**：Ollama、LM Studio、vLLM、llama.cpp。
2. **厂商家族（Family）折叠模型**：
   - `ProviderPreset` 新增可选元数据 `familyId`、`familyName`、`variantLabel`。同一大厂的多个接入点（例如 Kimi 的「国内 API / 国际 API / Coding 国内 / Coding 国际」、阿里云百炼的「标准 API / Coding 套餐 / 国际站 QwenCloud」、火山方舟的「豆包标准 / Coding 套餐 / BytePlus 国际」、智谱与 MiniMax 及硅基流动的「国内站 / 国际站」、AWS Bedrock 的「API Key / AKSK」）在预设选择器中**折叠为单一厂商卡片**，选中后再通过紧凑的分段控件一键切换线路/套餐变体。

### 4. 桌面端供应商 UI/UX 交互升级（对齐 ADR-0051 新拟物基线与 CC Switch 易用性）

严格遵循 [ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)（复用 `Surface`、`Card`、`ActionButton`、`Theme` 令牌，字号 >= 12，触控命中区 >= 48，无感叹号、无 emoji、无「您」）：

1. **两步式 / 分类家族预设选择体验**：
   - 点击「添加供应商」首先展示清晰的**分类标签栏**（`全部`、`官方与国际`、`国内大厂`、`云与路由`、`本地引擎`）+ 搜索框 + **双列厂商家族网格**（置顶「自定义配置」卡片），告别拥挤平铺按钮墙。
   - 选定厂商后进入配置表单，顶部固定紧凑的**当前预设栏**（显示厂商名、一键打开官网「获取密钥」按钮、「更换预设」按钮；若该大厂存在多线路/套餐变体，同行/次行直接展示分段切换条）。
2. **清晰区分「独占切换」与「累加启用」列表视图**：
   - **独占型 Agent（Codex / Claude / DSH）**：当前生效卡片以主题色描边与柔和底色突出显示「使用中」（或「代理路由中」），未启用卡片右侧常驻清晰的「切换」按钮，**点击即刻无弹窗切换**（移除每次切换弹出的 `agentProviderConfirm` 模态阻断框）。
   - **累加型 Agent（Pi / OpenCode / OpenClaw / Hermes / Kimi Code）**：按 **「已启用」** 与 **「可启用」** 分组展示卡片，默认供应商高亮标识「默认」，支持一键「启用」、「设为默认」（含 Pi）与「移出」。
3. **非阻塞生效状态反馈**：保存或切换后通过顶部/行内轻量提示条告知准确的生效范围（例如直连热写、本地代理即时切换、或运行中桌面端/共享服务重开后更新模型目录），不再阻断用户任何配置操作。

### 5. 八大 Agent 原生常见操作完整性矩阵与真机回归补全

针对本机真实配置（Codex、Claude Code、Pi、DeepSeek Harness、OpenCode、OpenClaw、Hermes、Kimi Code）逐家实测暴露的深层断层，补齐以下六项关键能力：

1. **Codex 完整模型目录交互与 CC Switch 目录自动迁移**：
   - 桌面端基础表单开放完整「模型目录」编辑器，支持在线「获取模型列表」（多选批量导入或单行替换）、手动「添加模型」、填写每模型 `contextWindow`（同步写入 `context_window` 与 `max_context_window`）、勾选「图像输入」（映射 `input_modalities: ["text", "image"]` / `["text"]`）、勾选「推理」（映射 `supported_reasoning_levels`）以及一键「设为默认」（同步顶部 `model`）。
   - `provider-catalog.ts` 新增 `managedCatalogPath`，自动识别并回填本机已有的 `cc-switch-model-catalog.json`，在 Orbis 保存编辑后平滑迁移至 `orbis-model-catalog.json`，外部自定义路径目录则保持原样不动。
2. **放宽大体积原生配置校验上限（48 KB 提升至 1 MB）**：
   - 将 `ProviderManager` 的单配置 JSON 体积上限从 `48 KB` 提升至 `1 MB`（Codex `commonConfig` 提升至 `256 KB`），解决包含大量 `hooks`（如 58.4 KB 的 `~/.claude/settings.json`）或大规模模型列表的真实配置文件读取与切换报错问题。
3. **Claude Code 全槽位模型选择、子代理模型、思考强度与空白官方卡解锁**：
   - 针对历史遗留的空白 `{ env: {} }` 卡片，表单新增「配置自定义兼容 API 地址与凭据」开关，无需删卡重建即可直接填入第三方 URL 与 Key。
   - 补齐 Claude 在线「获取模型列表」（同时携带 `x-api-key` 与 `Bearer` 兼容各类 Anthropic 网关）、一键「同步默认模型到各档」按钮、`Haiku / Sonnet / Opus / 子代理（CLAUDE_CODE_SUBAGENT_MODEL）` 独立选模按钮，以及 `思考强度（effortLevel: low/medium/high/max）` 下拉配置。
4. **多形态环境变量与密钥库引用自动解析（拉取模型免重复填 Key）**：
   - 在线获取模型列表时，自动解析 `{env:VAR}` / `${VAR}`（OpenCode 等）、OpenClaw 的 `orbis-secrets.json` 文件指针（RFC 6901 JSON Pointer）、Kimi Code 的 `api_key_env` / `provider.env` 以及 Codex 的 `env_key`；未在表单重填明文 Key 时，保存配置严格保留原有的环境变量或密钥库引用对象不覆盖。
5. **Kimi Code 最大输出与常驻思考能力无损往返**：
   - `provider-native-form.ts` 与 `ProviderFlow.js` 为 Kimi Code 开放 `最大输出（max_output_size）` 编辑，兼容识别并保留 `"always_thinking"` 与 `"thinking"` 能力标记；当用户显式填入新 API Key 时自动清理互斥的 `api_key_env` 字段。
6. **全 Agent 模型级「默认 / 设为默认」统一闭环**：
   - `NativeLive` 与 `ProviderManager.activeDefaultModel` 直接读取各 Agent 配置文件当前指向的真实默认模型（如 Kimi Code 20 个模型中的 `default_model`、OpenCode 的 `model`、OpenClaw 的 `agents.defaults.model.primary`、Hermes 的 `model.default`、Pi `settings.json` 的 `defaultModel`），并在用户点击模型行「设为默认」保存时原子同步回各 Agent 原生默认模型字段。

| Agent 家族 | API 地址 / 凭据 | 在线获取与选择模型 | 上下文长度 | 最大输出 | 图像输入 | 推理 / 思考档位 | 模型设为默认（落盘目标） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Codex / Desktop** | `base_url` + `auth.json` / `env_key` | 支持（默认单选 + 目录多选） | `context_window` | 原生无每模型项 | `input_modalities` | `model_reasoning_effort` + 目录 `reasoningLevels` | `config.toml` -> `model` |
| **Claude Code** | `ANTHROPIC_BASE_URL` + `AUTH_TOKEN` / `API_KEY` | 支持（主模型 + Haiku/Sonnet/Opus/Subagent） | 原生由模型决定 | 原生由环境变量控制 | 原生由模型决定 | `settings.json` -> `effortLevel` | `ANTHROPIC_MODEL` + 四档槽位同步 |
| **DeepSeek (DSH)** | `baseURL` + `apiKeyEnv` | 支持（默认单选 + 目录多选） | `contextWindow` | `maxTokens` | `input: ["text","image"]` | `reasoningEfforts` 细粒度档位映射 | `agent-default-model.config.model` |
| **Pi** | `baseUrl` + `apiKey` | 支持（目录多选 + 单行替换） | `contextWindow` | `maxTokens` | `input: ["text","image"]` | `reasoning` + `thinkingLevelMap` | `settings.json` -> `defaultProvider` + `defaultModel` |
| **OpenCode** | `options.baseURL` + `apiKey` / `{env:VAR}` | 支持（自动解析 `{env:VAR}`） | `limit.context` | `limit.output` | `modalities.input` | `reasoning` 布尔开关 | `opencode.json` -> `model` (`<id>/<model>`) |
| **OpenClaw** | `baseUrl` + `apiKey` / `orbis-secrets.json` | 支持（自动解析 `orbis-secrets.json`） | `contextWindow` | `maxTokens` | `input`（保留音视频模态） | `reasoning` 布尔开关 | `agents.defaults.model.primary` + 白名单 |
| **Hermes** | `base_url` + `api_key` | 支持（`custom_providers` 可编辑、`providers` 只读保护） | `context_length` | 原生无每模型项 | `supports_vision` | 原生按模型推断 | `model.provider` + `model.default` + 节点 `model` |
| **Kimi Code** | `base_url` + `api_key` / `api_key_env` | 支持（自动解析 `api_key_env`） | `max_context_size` | `max_output_size` | `capabilities: image_in` | `thinking` / 保留 `always_thinking` | `config.toml` -> `default_model` |

## 代码指针

- 预设生成与大厂目录：`scripts/curated-presets.mjs`、`packages/host/src/provider-presets.ts`、`packages/host/src/claude-provider-presets.ts`、`packages/host/src/provider-native-presets.ts`
- Host 供应商核心：`packages/host/src/provider-manager.ts`、`packages/host/src/provider-form.ts`、`packages/host/src/provider-native-form.ts`、`packages/host/src/provider-native.ts`、`packages/host/src/provider-catalog.ts`、`packages/host/src/provider-codex.ts`、`packages/host/src/provider-claude.ts`、`packages/host/src/provider-proxy-config.ts`、`packages/host/src/provider-network.ts`、`packages/host/src/provider-messages.ts`
- Host 运行时与桥接：`packages/host/src/host-service.ts`、`packages/host/src/desktop-runtime.ts`、`packages/host/src/codex-runtime.ts`、`packages/host/src/dsh-web-runtime.ts`
- 桌面端 UI 与控制器：`packages/windows-host/src/HostController.h`、`packages/windows-host/src/HostController.cpp`、`packages/windows-host/src/qml/Main.qml`、`packages/windows-host/src/qml/ProviderFlow.js`

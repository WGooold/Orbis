# ADR-0117: Orbis Bot 工作软件与邮箱连接器架构（Orca 模型与国内零公网长连接适配）

- 状态：Implemented
- 日期：2026-12-18
- 关联：ADR-0064（协议兼容边界）、ADR-0107（Orbis Bot 常驻总管）、ADR-0111（项目范围多 Bot）、ADR-0114（Bot 自主掌控与极简基建）、ADR-0115（统一会话内核与 SessionProfile）、ADR-0116（提示词分层组装与条件注入规范）

---

## 背景

Orbis Bot 已具备多总管隔离（`BotFleetManager`）、多引擎统一托管（`ManagedSessionCore` / AGY / Codex / Claude / Pi / OrbisCore）、项目目录边界（`projectDirs`）、异步决策卡（`BotAsyncDecision`）与电源感知后台调度（`BotBackgroundScheduler` + `bot-power.ts`）。但入口与办公协同触点此前仅限于 Orbis 移动端与桌面端 App：

1. **缺少日常办公 IM 直达入口**：用户与团队日常高频驻留在企业微信、飞书/Lark、钉钉或 Slack 中，无法直接在单聊或群聊 `@bot` 派发编码/排查任务并在原会话线程接收进度、结果与产出附件。
2. **缺少邮箱与外部事件感知闭环**：新邮件摘要、拟写回信草稿、飞书云文档读取以及 CI/部署 Webhook 唤醒尚未纳入 Bot 的正交工具与后台事件源。
3. **公网回调与合规门槛**：传统 Webhook 模式要求公网 IP、域名备案、TLS 证书与回调加解密；个人微信非官方协议/Hook 则存在高封号与合规风险。与此同时，外部群消息、邮件与 Webhook 载荷携带他人不可信文本，若直接拼入总管提示词极易造成提示词注入、越权审批或污染长期记忆。

参考 Orca Bot Connectors（`Ask` 对话入口、`Automation Triggers` 事件触发、`Act in Apps` 应用工具三段式职责，以及 `Who can ask` / Owner 审批 / 不可信信息标记模型），结合国内主流办公平台已全面支持的反向 WebSocket 长连接与通用标准邮件协议，本 ADR 定义 Orbis 原生工作软件与邮箱连接器体系。

---

## 核心产品与安全原则

1. **零公网 IP 本地直连优先**：飞书/Lark（`pbbp2` WebSocket 长连接）、企业微信（智能机器人 `openws` 长连接，可通过企微官方「微信插件」合规互通个人微信，严禁接入任何个人微信非官方抓包/Hook 协议）、钉钉（Stream 模式长连接）、Slack（Socket Mode）与国内外邮箱（`IMAP IDLE` + `SMTP`）全部由 Host 进程主动向外建连，免除公网 IP、域名备案、内网穿透与消息回调加解密负担。
2. **按 Bot 隔离绑定与 Host 独立凭据保险箱（脱离 LLM 工具管辖区）**：每个 Bot 的连接器配置（`connectors.json`）与 `0600` 权限凭据（`connector-secrets.json`）统一存放在独立于 `botHomeDir` 与 `projectDirs` 之外的 Host 专属保险库目录 `~/.orbis/connector-vault/<botId>/`（目录 `0700`，文件 `0600`），并在 `bot-coding-tools` 与出站附件路径校验中硬拒绝访问；任何密钥、Token 与邮箱授权码严禁写入 `orbis-bot.json`、`SOUL.md`、`MEMORY.md` 或随 `HostBotSnapshot` 下发客户端（仅在创建或轮换 Webhook 密钥时通过单次 `HostBotResultMessage.generatedSigningSecret` 返回供 Owner 复制）。
3. **代码层硬执行的权限与安全边界（强化 Orca Security 模型）**：
   - **`Who can ask` 白名单与 Owner 专属拍板**：每个连接器默认仅允许 `ownerIds` 提问；显式加入 `whoCanAsk`（或群组白名单 `allowedChatIds`）的协作者可发起提问并附带 `asked by <sender> via <bot> (<connector>)` 溯源签名，但任何高危权限审批（`BotPendingAction` / `resolve_approval`）、长期记忆写入（`memory_update/forget/demote/retire/undo` 及 `SOUL.md`/`MEMORY.md` 编辑）、订阅账号切换（`switch_subscription_account`）、Skill 安装开关（`install_skill`/`toggle_skill`）、目录边界变更与连接器配置在代码执行层（含 `/v1/bot/mcp` 外部引擎桥接与 `ManagedSessionCore` 排队回合）始终硬锁定 Owner 本人。
   - **不可信外部载荷隔离与符号链接防逃逸**：所有来自外部邮件、Webhook 载荷、平台事件与非 Owner 消息统一封装在显式不可信数据信封内；出站附件在发送前统一经过 `realpath` 规范化、立即读入内存消除 TOCTOU，并拒绝一切指向 `stateDir`/`botHomeDir` 内部配置或越出授权目录/受管工作树的符号链接。
   - **邮箱代码级“默认只建草稿”与 IMAP 协议防注入**：邮箱连接器在代码层默认拒绝直接发送邮件（`allowDirectSend = false`），且即使开启 `allowDirectSend = true` 也仅允许直接 Owner 回合发信；收发件箱名称强制校验拒绝控制字符并自动编码非 ASCII Modified UTF-7（如 `草稿箱` -> `&g0l6P3ux-`），杜绝 IMAP CRLF 命令注入。

---

## 架构决策

### 1. 统一连接器分层契约（`packages/host/src/bot-connectors/`）

连接器运行时按单一职责拆分为正交适配器接口 `BotConnectorAdapter`：

1. **国内办公 IM 长连接适配器**：
   - **飞书 / Lark（`feishu-connector.ts` + `feishu-pbbp2.ts`）**：向 `/callback/ws/endpoint` 换取动态长连接地址与心跳周期；内置零第三方依赖的 `pbbp2.Frame` 二进制 Protobuf 编解码器、多帧分片重组（`message_id` / `sum` / `seq`）、3 秒内 `{ code: 200 }` 帧回执、控制帧 `ping/pong` 保活，以及 OpenAPI v3 `tenant_access_token` 自动续期、消息线程回复、互动卡片发送、附件上传下载与飞书新版云文档（`docx/v1/documents/:id/raw_content`）正文读取。
   - **企业微信智能机器人（`wecom-connector.ts`）**：直连 `wss://openws.work.weixin.qq.com`（支持私有化部署自定义 `wsUrl`）；实现 `aibot_subscribe` 鉴权、30 秒 `ping` 心跳与指数退避重连、`aibot_msg_callback` / `aibot_event_callback` 接收；严格遵循企微长连接 `aibot_respond_msg` 的 `msgtype: "stream"` 全量覆盖式流式/终态回复规范、欢迎语 `aibot_respond_welcome_msg`、模板卡片更新 `aibot_respond_update_msg`、`aibot_send_msg` 主动推送（内置 30 条/分钟、1000 条/小时滑动窗口限流）、入站附件 `AES-256-CBC` 解密落盘（`.orbis-uploads`）与三步分片临时素材上传（`aibot_upload_media_init/chunk/finish`）。
   - **钉钉 Stream 模式（`dingtalk-connector.ts`）**：调用 `/v1.0/gateway/connections/open` 获取一次性 `endpoint` 与 `ticket` 建立 WebSocket；处理 `SYSTEM`（`ping` 原样回传 `opaque`、`disconnect` 优雅重连）、`CALLBACK`（`/v1.0/im/bot/messages/get` 机器人消息与 `/v1.0/card/instances/callback` 卡片点击回执）及 `EVENT` 订阅回执；支持通过 `sessionWebhook` 与 OpenAPI 发送单聊/群聊 Markdown 回复。
2. **国内外通用邮箱适配器（`email-connector.ts` + `imap-smtp-client.ts` + `email-presets.ts`）**：
   - 内置国内高频邮箱与国际邮箱服务器预设：QQ 邮箱（`qq`）、网易 163 / 126（`163` / `126`）、腾讯企业邮（`tencent_exmail`）、阿里企业邮（`aliyun_qiye`）、飞书邮箱（`feishu_mail`）、Gmail（`gmail`）、Outlook（`outlook`）及自定义（`custom`）。
   - 基于 Node 原生 `node:tls` / `node:net` 实现轻量 RFC 3501 `IMAP4rev1` 与 RFC 5321 `SMTP` 客户端（零原生 C++ 依赖，完整兼容 `scripts/package-host-runtime.mjs` 跨平台打包）：自动对网易 163/126 等服务端在认证后发送 RFC 2971 `ID ("name" "Orbis" ...)` 规避 `Unsafe Login` 拒绝；支持 `IMAP IDLE` 实时推送与电源感知增量 `UID` 巡检；内置 RFC 5322 / RFC 2047 UTF-8（Base64 / Quoted-Printable）编解码与 `APPEND` 写草稿箱。
3. **全球协作与通用签名 Webhook 适配器（`slack-connector.ts` + `webhook-connector.ts`）**：
   - **Slack Socket Mode**：通过 App-Level Token（`xapp-...`）调用 `apps.connections.open` 建立免公网 WebSocket，立即回执 `envelope_id`，结合 Bot Token（`xoxb-...`）在 `thread_ts` 线程内回复。
   - **Signed Webhook**：校验 `HMAC-SHA256` 签名（兼容 `X-Orbis-Signature-256` 与 GitHub `X-Hub-Signature-256`）及防重放时间窗，支持一键轮换密钥，供本地 HTTP 触发或经 `packages/relay` 转发唤醒。

### 2. 总管编排与正交 MCP 工具注入

- **入站路由与回传闭环（`connector-runtime.ts`）**：
  - `BotConnectorRuntime` 附着在 `BotManager` 上：收到授权 IM 消息后，将下载的附件落入 Bot 专属上传目录，按发送者身份（Owner vs `whoCanAsk` 协作者）构造带溯源上下文与安全边界的请求调用 `submitForemanPrompt`，并在总管回合完成时将最终正文（及产出的本地文件引用）回传至原 IM 会话线程。
  - 后台新邮件或 Webhook 触发受 `bot-power.ts` 唤醒状态与 `BotBackgroundQueue` 并发队列保护，按静默后台事件唤醒总管整理摘要、拟定草稿或发起 `propose_decision` 异步决策卡。
- **新增正交总管工具（`bot-tools.ts`）**：
  - `list_connectors`：查看当前 Bot 已绑定连接器的在线状态、触发方式（`howToAsk`）与权限策略。
  - `connector_send_message`：向已启用的 IM 连接器（飞书、企微、钉钉、Slack）指定会话/线程发送 Markdown 文本或本地附件，自动附加非 Owner 协作溯源注记。
  - `email_list_messages` / `email_read_message`：按条件列出或读取已启用邮箱连接器的邮件正文与头信息。
  - `email_create_draft`：在邮箱草稿箱创建 UTF-8 MIME 草稿（默认唯一写操作路径）。
  - `email_send_message`：代码层校验 `allowDirectSend === true`，未授权时硬拒绝并引导改用 `email_create_draft` + `propose_decision` 交由用户拍板。
  - `feishu_read_document`：读取飞书/Lark 云文档纯文本内容以支撑需求分析与规格提炼。

### 3. 协议演进与已发版兼容边界（ADR-0064）

已发布 `v0.1.34` 的 `@orbis/protocol` 对 `HostBotSnapshotSchema`、`BotSummarySchema` 与 `HostBotResultMessageSchema` 均使用 `z.strictObject(...)`，且移动端与兼容门禁可能使用旧版严格 schema 校验消息：

1. `PROTOCOL_VERSION = 19` 与 `HOST_FEATURE_BOT = "host.bot.v2"` 保持不变，新增独立能力协商标识 `HOST_FEATURE_BOT_CONNECTORS = "host.bot.connectors.v1"`。
2. Host 在 `device.ready.hostFeatures` 中广播 `HOST_FEATURE_BOT_CONNECTORS`；仅当对端在 `device.features` 中显式声明 `HOST_FEATURE_BOT_CONNECTORS` 时：
   - 开放 `host.bot.connector.upsert`、`host.bot.connector.remove`、`host.bot.connector.test` 请求处理；
   - 在发往该设备的 `HostBotSnapshot` 中保留 `connectors` 摘要列表、在 `BotSummary` 中保留 `connectorCount`、在 `HostBotResultMessage` 中保留 `connectorTest` 与单次 `generatedSigningSecret`。
3. 对未声明 `HOST_FEATURE_BOT_CONNECTORS` 的一切既有客户端（含已发版 `v0.1.34` Host 兼容门禁、Android `0.1.65`、iOS `0.1.3`），`HostService.#visibleTo` 在出口统一剥除 `connectors`、`connectorCount`、`connectorTest` 与 `generatedSigningSecret`，确保既有严格 schema 零报错通过。

---

## 代码指针

- 协议契约：`packages/protocol/src/bot-connectors.ts`、`packages/protocol/src/host-bot.ts`、`packages/protocol/src/index.ts`
- 连接器底座、凭据与安全隔离：`packages/host/src/bot-connectors/types.ts`、`packages/host/src/bot-connectors/secrets.ts`、`packages/host/src/bot-connectors/security.ts`、`packages/host/src/bot-connectors/connector-runtime.ts`
- 国内办公 IM 适配器：
  - 飞书 / Lark：`packages/host/src/bot-connectors/feishu-pbbp2.ts`、`packages/host/src/bot-connectors/feishu-connector.ts`
  - 企业微信智能机器人：`packages/host/src/bot-connectors/wecom-connector.ts`
  - 钉钉 Stream：`packages/host/src/bot-connectors/dingtalk-connector.ts`
- 国内外邮箱与全球适配器：
  - 邮箱（IMAP IDLE / Drafts / SMTP + 国内预设）：`packages/host/src/bot-connectors/email-presets.ts`、`packages/host/src/bot-connectors/imap-smtp-client.ts`、`packages/host/src/bot-connectors/email-connector.ts`
  - Slack Socket Mode & 签名 Webhook：`packages/host/src/bot-connectors/slack-connector.ts`、`packages/host/src/bot-connectors/webhook-connector.ts`
- Host 与总管工具接线：`packages/host/src/bot-tools.ts`、`packages/host/src/bot-manager.ts`、`packages/host/src/bot-fleet.ts`、`packages/host/src/host-service.ts`、`packages/host/src/device-agent-visibility.ts`
- 验证与回归测试：
  - `packages/host/src/bot-connectors/domestic-im.test.ts`
  - `packages/host/src/bot-connectors/email-and-global.test.ts`
  - `packages/host/src/bot-connectors/connector-runtime.test.ts`
  - `packages/host/src/bot-connectors-e2e.test.ts`

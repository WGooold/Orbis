# ADR-0154：Codex 输入提示（Composer Predictions）与跨端按需预测生命周期

- 日期：2026-12-29
- 状态：Accepted
- 关联：[ADR-0032](0032-host-owned-agent-state-model.md)、[ADR-0049](0049-optimistic-send-and-source-reconciliation.md)、[ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md)、[ADR-0055](0055-agent-input-lifecycle-and-state-coverage.md)、[ADR-0060](0060-mobile-relay-history-performance.md)、[ADR-0064](0064-protocol-compatibility.md)、[ADR-0069](0069-session-catalog-and-bounded-history-loading.md)、[ADR-0115](0115-unified-session-core-and-bot-session-profiles.md)

---

## Context

OpenAI Codex（`codex app-server >= 0.164`）为订阅用户推出了 **Composer Predictions（输入框下一句消息预测）** 能力：在助手完成一轮回复（`turn/completed` 且 `status == "completed"`）后，客户端可在不污染会话历史与磁盘 rollout 的前提下，调用 `thread/sample`（携带 `threadSource: "composer_predictions"`、`turnTrigger: "composer_predictions"`、`effort: "low"` 及刚完成的 `expectedTurnId`），在当前会话的轻量内存分叉上预测用户最可能发送的下一句话；若用户开始输入或启动新回合，则通过 `thread/sample/cancel` 取消在途请求。

在 Orbis 移动端（iOS 与 Android）远程操控电脑端 Codex（含终端 `codex`、桌面 `codexDesktop` 及以 Codex 为底座的 Orbis Bot 对话）时，手机软键盘打字成本显著高于桌面物理键盘。把 Composer Predictions 引入 Orbis 输入框可显著降低连续追问、验收与微调的输入成本，但必须同时解决以下四个架构边界问题：

1. **零浪费与防重复采样（Interest-Gated Single-Shot Sampling）**：
   - 官方 ChatGPT Plus / Pro / Business / Enterprise 订阅下 `composer_predictions` 免计会话额度，但开源用户可能将 Codex 连接到自定义 Responses API 网关或按 token 计费的 API Key。
   - 若电脑后台挂着 10 个无人查看的 Codex 会话，绝不能在每个回合结束时盲目触发 `thread/sample`；同一已完成回合（`turnId`）因切后台返回、重连或重复事件也绝不能触发二次采样。
2. **已发版 `v0.1.37` 旧端 100% 协议兼容（ADR-0064）**：
   - 已发版协议 `19` 的 `RuntimeMetadataSchema` 与 `CompactStateModel` 对 `identity` 域采用严格字段集。未协商新能力的旧版手机 App 或旧版 Host 绝不能收到未知字段导致整帧被拒。
3. **跨输入状态与多模态草稿安全（ADR-0055 / PERF-12）**：
   - 预测建议只是**草稿辅助（Draft Assist）**，接受建议只能将文本填入输入框成为可编辑草稿，**严禁自动发送**。
   - 一旦输入框已有非空草稿、正在语音听写、已有排队发送或新回合已开始，幽灵提示必须立即退让，且不能因提示到达或清空引发输入框重挂载、软键盘闪退或 `ChatView` 消息列表无效重排（`PERF-12` / `IOS-CHAT-01`）。
4. **触屏与外接键盘双栖交互**：
   - 手机单手握持时没有物理 `Tab` 键，需支持符合直觉的**输入框右滑接纳**与**右侧轻量填入按钮点按**；平板/桌面外接物理键盘时同步支持在空输入框按 **`Tab`** 一键填入。

---

## Decision

### 1. 协议能力协商与投影隔离（`composer.predictions.v1`）

1. **维持 `PROTOCOL_VERSION = 19` 不变**，新增双向能力标识：
   - `DEVICE_FEATURE_PROMPT_SUGGESTIONS = "composer.predictions.v1"`
2. **元数据承载与旧端剥离（`RuntimeMetadata.promptSuggestion`）**：
   - `RuntimeMetadataSchema` 新增可选字段 `promptSuggestion?: { turnId: string; text: string } | null`（`text` 经裁剪且长度 `1..1000`）。
   - `CompactStateModel` 的 `agent/identity` 白名单同步纳入 `"promptSuggestion"`。
   - `device-message-projection.ts` 新增 `promptSuggestions` 投影开关（`omitRuntimePromptSuggestion`）：Host 在 `device.ready`、`runtime.online`、`runtime.event(runtime.metadata)` 与 `agent.state.snapshot(identity)` 出口按每台设备的 `this.#deviceFeatures.get(deviceId)?.has(DEVICE_FEATURE_PROMPT_SUGGESTIONS)` 精确过滤。未声明 `composer.predictions.v1` 的 `v0.1.37` 及更早客户端收到的字节流与改动前逐字节一致。
3. **客户端按开关动态协商**：
   - iOS（`OrbisChatPreferences.showPromptSuggestions`）与 Android（`AppChatPreferences.showPromptSuggestions`）在「设置 → 对话」新增 **「输入提示」** 开关（默认开启）。
   - 当用户在设置中开启开关时，客户端在 `device.features` 中声明 `"composer.predictions.v1"`；当用户关闭开关时，客户端立即重新发送不含 `"composer.predictions.v1"` 的 `device.features` 并本地隐藏一切幽灵提示，从而让单设备关闭开关即可通知 Host 停止为其生成预测，零后台请求开销。

### 2. Host 侧按需单次预测状态机（`CodexComposerPredictions`）

在 `@orbis/host` 独立封装 `packages/host/src/codex-composer-predictions.ts` 并接入 `CodexRuntime`（同时服务 `codex`、`codexDesktop` 与活跃 Bot 主会话，后台无观察者的 Bot Worker 自动静默）：

1. **可见观察者门控（Viewer Interest Gate）**：
   - `HostService` 将已声明 `composer.predictions.v1` 的设备的可见会话兴趣（`session.history.interest` 指向该 `runtimeId`，或未协商 `session.history.interest.v1` 但声明了 `composer.predictions.v1` 的在线设备）汇总为 `CodexRuntime` 的活跃观察集合。
   - 当 `turn/completed`（且 `status === "completed"`）到达时：
     - 若当前线程有活跃观察者：立即对该 `turnId` 发起**至多一次** `thread/sample`。
     - 若当前线程暂无观察者：仅记录 `unreadTurnId = turnId`，**不发起任何 RPC 或 LLM 调用**；待后续用户切入该会话（观察者变为活跃）且会话仍处于 `idle` 且尚未采样过该 `turnId` 时，再按需补采一次。
2. **`thread/sample` 调用契约与取消闭环**：
   - `CodexAppServer.request` 扩展可选 `onRequestId?: (id: string | number) => void` 回调，在请求帧发出前同步暴露 JSON-RPC `requestId`。
   - 请求参数严格对齐官方 `composer_predictions` 契约：
     - `threadId`、`expectedTurnId: turnId`、`effort: "low"`、`disableMcp: true`
     - `threadSource: "composer_predictions"`、`turnTrigger: "composer_predictions"`
     - `responsesapiClientMetadata: { generation_trigger: "composer_prediction" }`
     - 约束提示词明确禁止调用任何工具或继续执行任务，仅以用户自身语言与语气输出下一句简短直接的跟进消息（`<= 20` 词 / 单句），任务已结束时返回 `NO_PREDICTION`。
   - **即时取消与过期丢弃**：一旦收到 `turn/started`、用户主动入队发送消息（`#enqueueOrStartTurn`）、线程关闭或 `app-server` 退出，立即清空 `promptSuggestion` 并对所有在途采样调用 `thread/sample/cancel({ requestId })`；即使远端延迟返回，只要 `sourceTurnId !== turnId` 或线程不再 `idle`，结果一律丢弃。
   - **结果清洗与容错降级**：过滤空串、`NO_PREDICTION`、超长文本（`> 1000` 字符）、外层引号包裹以及上游偶发返回的 JSON 对象（如 `{"suggestion": ...}` 解析提取或 `{"suggestion": null}` 静默置空）。若旧版 `codex app-server` 返回 `-32601 Method not found`，标记当前连接 `unsupported = true`，本进程生命周期内不再重试；任何预测超时或错误均静默忽略，绝不污染会话错误横幅。

### 3. 移动端低干扰幽灵提示与接纳交互（iOS & Android）

遵循 [ADR-0051](0051-ui-style-motion-and-visual-stability-freeze.md) 与 `AGENTS.md` 低干扰原则，不增加常驻解释文案：

1. **展示前置条件（严格互斥）**：
   - 仅当满足以下**全部**条件时展示幽灵提示：
     1. 设置「输入提示」开启；
     2. 当前输入框草稿为空（`draft.isEmpty`）且无未决的语音听写文本、无待上传附件；
     3. 会话处于空闲可发送态（`runtime.status == "idle"`，无待确认发送 `pendingMessageCommandId`、无排队展开面板）。
2. **视觉呈现（Ghost Overlay）**：
   - 隐藏常规静态 `placeholder`（“发给 Codex，/ 命令”），在输入框同一文本内边距与字号位置渲染浅色幽灵建议文本（折叠/单行至多 2 行省略），并在输入框内部右侧（语音按钮左侧）浮现一枚紧凑的 `»`（双右尖括号）填入图标按钮，确保输入框自身挂载节点稳定、不因建议到达而重建编辑器。
3. **三种零误触接纳方式（只填入草稿，绝不自动发送）**：
   - **点按填入按钮**：点击幽灵提示右侧的 `»` 按钮，触觉轻反馈并将建议文本完整写入当前草稿、光标置于句末并聚焦输入框。
   - **输入框水平右滑手势**：在空输入框上向右滑动超过阈值（`>= 56pt / 56dp`，避开屏幕左边缘 `24pt / 24dp` 系统返回手势区，且垂直偏移 `< 24`），幽灵文本随手指平滑右移并在跨过阈值时给出轻触觉反馈，松手即填入草稿并聚焦。
   - **物理键盘 `Tab` 键**：iPad / Android 平板或外接键盘在输入框为空且有幽灵提示时按下 `Tab`，直接接纳填入草稿（输入框非空或无提示时保留原有焦点切换行为）。

---

## 交互与状态真值表

| 场景 | Host `thread/sample` 行为 | 客户端输入框表现 | 用户动作结果 |
| --- | --- | --- | --- |
| 会话在后台完成回合，无设备正在查看 | 记录 `unreadTurnId`，**0 次请求** | 未打开该会话 | 后续打开该空闲会话时按需补采 1 次 |
| 活跃会话完成回合（`status=completed`） | 单次请求（同 `turnId` 幂等去重） | 草稿为空时淡入幽灵文本 + `»` 按钮 | 右滑 / 点 `»` / 外接键盘 `Tab` → 填入可编辑草稿，不自动发送 |
| 回合被打断或报错（`interrupted` / `failed`） | **不触发**，清空旧提示 | 显示常规占位符 | 正常输入 |
| 预测在途时用户已开始打字或点语音 | 结果到达若仍空闲则缓存，但因草稿非空不遮挡 | 用户一旦输入第 1 个字符，幽灵提示立即隐藏 | 用户清空草稿且仍属同一空闲回合时可再次看到该提示 |
| 预测在途时启动新回合（手机或电脑 TUI 发送） | 立即发 `thread/sample/cancel` 并清空状态 | 立即清除旧回合提示 | 绝不把上一轮的过期建议带入新回合 |
| 设置中关闭「输入提示」 | 客户端撤回 `composer.predictions.v1`，**0 次请求** | 始终仅显示常规占位符 | 无后台 token 或网络开销 |
| 已发版 `v0.1.37` 旧 App 连新 Host | 未声明 `composer.predictions.v1`，剥离 `promptSuggestion` | 旧版原样运行 | 100% 兼容，无 schema 校验拒绝 |

---

## 代码指针（实施范围）

- **共享协议**：`packages/protocol/src/index.ts`、`packages/protocol/src/index.test.ts`
- **Host 预测引擎与投影**：`packages/host/src/codex-composer-predictions.ts`、`packages/host/src/codex-composer-predictions.test.ts`、`packages/host/src/codex-daemon.ts`、`packages/host/src/codex-runtime.ts`、`packages/host/src/compact-state-model.ts`、`packages/host/src/device-message-projection.ts`、`packages/host/src/device-message-projection.test.ts`、`packages/host/src/host-service.ts`、`packages/host/src/host-service.test.ts`
- **多语种词条**：`localization/mobile.json`（经 `scripts/generate-mobile-localizations.py` 同步生成双端目录）
- **iOS 客户端**：`ios/Orbis/Orbis/Models.swift`、`ios/Orbis/Orbis/AgentState.swift`、`ios/Orbis/Orbis/Presentation.swift`、`ios/Orbis/Orbis/OrbisStore.swift`、`ios/Orbis/Orbis/ChatScreenPublications.swift`、`ios/Orbis/Orbis/SessionViews.swift`、`ios/Orbis/Orbis/ChatComposerView.swift`、`ios/Orbis/Orbis/StatusViews.swift`、`ios/Orbis/Tests/`
- **Android 客户端**：`android/app/src/main/java/com/orbising/orbis/RemoteState.kt`、`android/app/src/main/java/com/orbising/orbis/AgentModelProjection.kt`、`android/app/src/main/java/com/orbising/orbis/KimiCode.kt`、`android/app/src/main/java/com/orbising/orbis/AgentFeatureNegotiation.kt`、`android/app/src/main/java/com/orbising/orbis/OrbisTokens.kt`、`android/app/src/main/java/com/orbising/orbis/DesignSettings.kt`、`android/app/src/main/java/com/orbising/orbis/MainActivity.kt`、`android/app/src/test/java/com/orbising/orbis/`

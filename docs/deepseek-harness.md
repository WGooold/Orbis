# DeepSeek Harness 接入

Orbis 的 `dsh` 后端默认接入官方 Web 会话：Host 连接本机 `dsh web`，手机和浏览器通过同一 Session 共享实时事件。旧 ACP 适配仍保留用于兼容测试和旧嵌入入口，不会自动回退。Windows 桌面与 Android 都提供 DeepSeek 入口；Pi、Codex 和 DSH 可以同时启用。

## 已验证版本与资料

2026-12-27 已对照官方 GitHub tag `dsh-v0.4.0-rc.1`（`a27af8b2726eccfcbdbffc1c79b5100248bb81bc`）及 `@deepseek-ai/dsh@0.4.0-rc.1` 完成 Web / Desktop 协议与契约更新，并向下兼容 `0.2.2-rc.2` / `0.3.0-rc.x`（最早基线为 2026-09-24 在 Windows Node.js 22.23.2 上验证的 `@deepseek-ai/dsh@0.1.7-rc.1`）。Orbis Host 从所连 Desktop 的 `app.asar` 按需提取精确匹配的协议闭包，可在 Host 内置 Node.js 22.23.2 下连接 Desktop 自身运行时的后端。

本次适配对照官方 GitHub tag `dsh-v0.1.7-rc.1`（`46a7f68b0922371ce7144b668b90e377d8e799f4`）：

- [ACP 兼容开发文档](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.7-rc.1/packages/acp/acp/README.md)：旧适配层的会话、取消、模型选项、权限与生命周期。
- [CLI 行为参考](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.7-rc.1/apps/cli/reference/README.md)：profile、配置层与启动方式。
- [持久化 API](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.7-rc.1/packages/session/session-persistence-jsonl/README.md)：只读 handle 与版本化日志。
- [官方 ACP 兼容 profile](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.7-rc.1/packages/bundle/acp-app/cordis.patch.yml) 和 [开发环境](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.7-rc.1/docs/development.md)。

## 启用

已有 dsh 时先运行 `dsh --version`。尚未安装时，桌面 Agent 页可安装已验证版本，或在 Windows PowerShell 执行：

```powershell
npm install -g @deepseek-ai/dsh@0.1.7-rc.1
```

Windows 桌面使用步骤：

1. 在 Agent 页重新检测，确认出现 DeepSeek Harness。
2. 可选：在设置中勾选「启动 Host 时预启动 DeepSeek Harness」。不勾选时，App 发起 DeepSeek 新建 / 恢复请求后，Host 会按需启动或接入服务；已接入时直接复用。
3. Android / iOS 连接同一 Host 后，选择「新建会话 → DeepSeek」，选择电脑上的工作目录。只有本机 DSH 已安装且 Host 能调用时，DeepSeek 才会作为可启动选项出现。
4. 若本机 DSH 提供标准 `@deepseek-ai/dsh-agent-preset-registry` 服务（`agentPresets/list`、`agentPresets/select`、`agentPresets/composed`），新建会话卡片的「会话模式」与权限面板会自动列出全部健康模式——包括内置模式（`标准模式`、`聊天模式`、`PTC 模式`、`极简模式`、`创造模式`）、插件市场模式（如 `数据模式`）以及用户在 `$DSH_HOME/cordis.patch.yml` 或创造模式中自行开发的自定义 `@deepseek-ai/dsh-agent-preset` 模式，并在 `session/create` 时直接写入所选 `agentPreset`。会话尚未发出首轮对话（`agentPresetSelectable = true` 且处于空闲）时，也可通过顶栏「会话配置 → 会话模式」、底部「当前会话权限 → 会话模式」或 `/mode` 实时切换并自动刷新该模式挂载的 skills；首轮对话开始后遵循 DSH 原生锁定语义固定当前模式并只读展示。连接未提供 `agentPresets` 的旧版 DSH 时自动降级隐藏模式项。
5. 使用会话的 `/model` 菜单选择模型；当前模型声明推理档位时，再使用 `/thinking` 菜单切换档位。`/quit` 会先中断该会话正在运行的 turn，再关闭手机当前打开的会话连接并保留历史；浏览器在该会话里开始新一轮工作时会重新接入。需要隐藏会话时，在侧边栏会话菜单使用「归档」。

已有 Web 服务自动恢复（2026-11-05，源码已实施 / 设备验证中）：预启动关闭时，桌面与 CLI Host 也会立即探测已有服务，此后每次探测完成后 2 秒再查。Host 重启、网页服务晚启动或认证连接终止后，通过当前有效 descriptor / 手动配置的完整链接重新认证并发现正在工作的会话。后台探测不启动缺席服务、不修改供应商凭据、不重发消息或创建会话；未就绪不会假报在线。暂停 Host 后停止探测并清理在途客户端，网页服务继续由其启动方持有。手动服务仍需配置有效完整链接；失效 token 不自动猜测或扫描其他服务。

CLI Host 在仓库构建后启动：

```powershell
npm run build
# 默认 Host 已支持在 App 请求时按需启动 DeepSeek；--dsh 用于启动时预热：
node packages/host/dist/cli.js host
node packages/host/dist/cli.js host --dsh
# --codex 只预启动 Codex 终端后端；Codex Desktop 独立按需接入：
node packages/host/dist/cli.js host --codex --dsh
```

保持原有 Host 配对、Relay 与凭据配置。每个 Host 身份由一个实例独占。开发配对脚本也接受 `node scripts/host-pair.mjs --dsh`。

Orbis 自动查找 npm 安装的 `@deepseek-ai/dsh/lib/bin.js`，使用 Windows Node 直接运行，不通过 shell 拼接手机参数。自动检测失败时，在桌面设置中填写该 JavaScript 入口的绝对路径，或为 CLI 设置 `ORBIS_DSH_ENTRY`。

## 本机模型配置

DSH 的模型凭据仍由本机 dsh 管理。可以使用已有凭据配置或 Host 进程继承的 `DEEPSEEK_API_KEY`；凭据保存在本机配置或私有环境中。

Harness home 默认是 `~/.dsh`，可用 `DSH_HOME` 覆盖。Orbis 默认连接 `web` profile；已有 Web 服务可在桌面设置中填写完整的 loopback 启动链接（含 `?token=`），否则 Host 会按 descriptor 复用或启动自己的 Web 服务。home 级 `$DSH_HOME/cordis.patch.yml` 会在 profile 后应用；同一行的 `config` 是整体替换，不是字段深合并。供应商切换等待 DSH 原生热更新加载补丁，并通过本机 credentials API 更新凭据。正在运行任务或等待审批时先结束任务；原生只读环境变量覆盖凭据时会拒绝切换并回滚，需自行调整 Web 启动环境。

如果需要给 Web 固定默认模型，可在 `$DSH_HOME/cordis.patch.yml` 或 Web profile 的 patch 中配置已安装 provider 实际支持的模型。桌面供应商表单会写入共享 `agent-default-model`，旧 `acp` 行仅为兼容保留：

```yaml
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-v4-flash
```

桌面「打开 DeepSeek Harness」打开 Host 使用的同一个 `dsh web` 工作台。Orbis 会复用已有的 loopback Web 服务；没有时在 `127.0.0.1` 启动持久服务并保存带 token 的 descriptor。Host 断开不会关闭 Web 服务，浏览器可继续使用；手机需要 Host 恢复在线后才能重新接回同一会话。Web 的模型选择、消息、实时流和队列操作会同步给所有客户端。

在 Host 的 Agent 页更新 DeepSeek 后，安装包验证成功会自动重启 Orbis 启动且仍在运行的 Web 服务，使用新 CLI、原端口和原数据目录，并刷新启动链接，避免旧进程与新版前端插件混用。更新窗口会提前说明网页连接与运行中任务将中断；完成后从 Host 重新打开网页。未运行的服务不会因安装而启动，手动配置的外部 Web 服务需自行重启并更新启动链接。下载失败或提交前取消不会触发重启；安装成功但重启或供应商同步失败时保留已安装版本，并单独显示恢复提示。暂停或退出 Host 仍只断开 Web 连接。

Host 启动时读取原生会话目录，只对 `agentAvailable=true` 且 `running=true` 的普通、未归档会话建立 `session/follow`。空闲实例只出现在侧栏会话目录里，不占 APP 的在线卡片，也不产生逐会话的 follow、skills 与模型目录开销。之后持续处理 DSH 的会话新增、状态、活动和移除通知：某个实例从空闲变为正在工作，或在 APP 中打开该会话时，才建立订阅，因此网页里开始的 Agent 仍无需先在 APP 激活。已经接入的会话跑完变空闲后保持在线，直到 `/quit`（先中断当前 turn）、归档或原生实例移除。重连时先重新核对目录，再恢复仍在线实例的订阅，不通过重放旧订阅唤醒冷历史。APP 打开会话时会补发当前 turn 和已生成的回复前缀，后续消息继续使用同一个 DSH session ID。

Web runtime 不读取本地 sessions 目录作为会话来源；会话目录和历史由 Web RPC（`session/list`、`session/events`［旧版自动回退 `session/page`］、`session/follow`）提供。`$DSH_HOME/sessions` 以及 `ORBIS_DSH_SESSIONS_ROOT` 只供旧 ACP 兼容运行时读取；设置该变量只改变 Orbis 的历史读取位置，不会改写 dsh profile。仍使用 ACP 适配时，Orbis 从所选 CLI 安装位置加载同版本持久化库，并以只读 handle 读取日志。

## 能力与边界

支持会话目录、新建、恢复、独立关闭、文本请求、实时 assistant stream、工具生命周期、共享工具审批、停止、模型与推理档位选择、skills slash 命令，以及 preview/history/catchup 同步。普通消息进入 Web queue，`delivery: "steer"` 会插入当前 turn，`delivery: "followUp"` 会排队；排队消息可撤回。Web runtime 不设置活跃会话数量上限，实际数量受 dsh Web 服务和本机资源限制。归档由侧边栏会话管理执行，`/quit` 会先中断当前 turn 再断开手机，不改变归档状态。

- Host 不拥有 Web 服务的浏览器生命周期，只持有认证连接；多个客户端通过同一个官方 Web 服务读写 Session，不直接写日志。
- Web follow 同时回放 durable event 和 assistant stream，断线后会自动重开订阅并从 Web snapshot 恢复。
- 历史来自 dsh Web 的 durable event/page 数据；会话和 runtime 路由均使用 `dsh:<原始 session ID>`，Entry ID 使用原始事件 `seq`。历史不会用本次读取时间重新生成时间戳。
- 上传附件沿用 Orbis 文件传输，向模型提供电脑上的文件路径；当前不把上传图片自动转换为 dsh Web 图像内容块，历史中的图像/文件块显示提示文本。
- 审批展示工具名及参数，批准只对应一次请求，五分钟未回答自动取消。停止、关闭会话或后端断线会取消待审批请求；不会自动批准工具。
- 支持归档、fork、Steer、Follow-up、队列撤回和 Web skills；未识别的 dsh slash 命令仍会拒绝。审批采用 Orbis 共享 interaction，先响应的客户端获胜。
- 历史与分支页由 durable 事件投影：`/tree` 的选项按原生 `seq` 顺序、带上每条的 `role` 和当前位置，工具、回合边界与设置事件默认收进「细节」。DSH 的原生日志不支持「回到某条消息」，所以跳转就是原生分支：落到用户消息时从它**之前**切（原文交回手机输入框），落到其他记录时从它本身切；`session/fork` 生成新会话，Host 立刻接入新分支并由 APP 打开，原会话不变。树只带最后 2000 条事件，更早的部分在聊天页向上翻、Host 读到后自动补进来。
- 同一活跃会话中的 `messageId` 重试不会重复执行；这份回执不跨 Host 重启。重启后先同步历史确认发送结果，避免盲目重发不确定请求。
- Web transport 的请求超时只结束该 RPC；连接断开后会自动重连并恢复各会话的 follow/snapshot。Host 退出不会关闭 dsh Web 服务，浏览器仍可继续使用，手机需等待 Host 重新连接；`/quit` 会先中断该会话正在运行的 turn，再关闭手机当前的会话连接，不归档指定会话。
- 网页归档和取消归档通过持续的 Workspace 订阅同步到 APP。取消归档只把会话放回目录，不自动接回在线卡片。`/quit` 之后该实例不占在线卡片；浏览器在那个会话里开始新一轮工作（空闲→运行）时重新接入，在 APP 中重新打开会话也重新接入。
- Web 会话目录使用 dsh 返回的 session 元数据与 `workingDirectory` 投影（兼容 v0.4 多目录工作区与 worktree 目录切换）；未激活的会话不会预读完整历史，恢复时通过 `session/follow`（`activate: true`）原位唤醒会话而不调用 `session/create`，消息数会在激活并同步 `session/events`（旧版回退 `session/page`）后准确。归档正在运行的会话时若后端返回 `workspace/session-active`，会自动带 `stopActivity: true` 停止活动并完成归档；Host 不维护独立的历史目录。

## 验证

[测试规则](../AGENTS.md#测试)；[DshIdentityTest.kt](../android/app/src/test/java/com/orbising/orbis/DshIdentityTest.kt)；[HistoryTreeTest.kt](../android/app/src/test/java/com/orbising/orbis/HistoryTreeTest.kt)；[DshInstrumentedTest.kt](../android/app/src/androidTest/java/com/orbising/orbis/DshInstrumentedTest.kt)；[原始证据](../.artifacts/)。

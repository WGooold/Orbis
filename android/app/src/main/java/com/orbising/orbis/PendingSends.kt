package com.orbising.orbis

/**
 * ADR-0049：手机已发出、还没在源端记录里落地的一条消息。只在本机内存中存在，
 * 不写入历史缓存、applied baseline 或分页状态；落地后立即删除，此后由权威记录负责显示。
 */
sealed interface PendingSendState {
    data object Sending : PendingSendState
    data object Accepted : PendingSendState
    data object Queued : PendingSendState
    data class Failed(val reason: String) : PendingSendState
    /** 断线或 Runtime 离线时还没定论：命令可能已经送达，核对前不允许重新发送。 */
    data object Unconfirmed : PendingSendState
    /** ADR-0049 §6.2：已在本机创建，等附件上传或同会话前一条，尚未写入通道。断线不改变它。 */
    data class Waiting(val label: String) : PendingSendState
}

data class PendingSend(
    val messageId: String,
    val commandId: String,
    val sessionId: String,
    val text: String,
    val attachments: List<String>,
    val delivery: String?,
    val createdAt: Long,
    /** 创建时最后一条权威消息；本地行插在它后面，助手流先到时顺序仍是「提问 → 回复」。 */
    val anchorMessageId: String?,
    val state: PendingSendState = PendingSendState.Sending,
    val acceptedAt: Long? = null,
    /** 接受之后观察到 Runtime 忙过，回到 idle 时这一轮已经结束。 */
    val sawBusy: Boolean = false,
    /** 兜底核对开始时的权威状态版本；之后再应用一次权威状态才能下结论。 */
    val settleRevision: Long? = null,
    val needsDeliveryEvidence: Boolean = false,
    val submissionConfirmed: Boolean = false,
    val queueOwned: Boolean = false,
    /** ADR-0049 §6.2：交给这条消息的上传任务；写入通道时换成 Host 路径。 */
    val uploadIds: List<String> = emptyList(),
    /** ADR-0049 §6.1：由 prompt / skill Slash 产生的消息；重新发送时再次执行这个命令。 */
    val slashName: String? = null,
    val slashArgs: String? = null,
    /** Local runtime owner disambiguates equal native thread IDs from separate history stores. */
    val runtimeId: String? = null,
) {
    /** 带 `delivery` 且尚未被接受时，它在队列面板里显示「提交中」。 */
    val showsInQueue: Boolean get() = delivery != null && state == PendingSendState.Sending && !queueOwned
}

internal const val PENDING_SEND_ACCEPTED_IDLE_GRACE_MS = 15_000L

internal fun Map<String, PendingSend>.chatRows(sessionId: String?, runtimeId: String? = null): List<PendingSend> =
    values.filter { it.sessionId == sessionId && (runtimeId == null || it.runtimeId == runtimeId) && !it.showsInQueue && !it.queueOwned }
        .sortedBy(PendingSend::createdAt)

internal fun Map<String, PendingSend>.queueRows(sessionId: String?, runtimeId: String? = null): List<PendingSend> =
    values.filter { it.sessionId == sessionId && (runtimeId == null || it.runtimeId == runtimeId) && it.showsInQueue }
        .sortedBy(PendingSend::createdAt)

/** 聊天里的本地行已经代表这条消息，Host 队列里的同一项不再重复显示。 */
internal fun Map<String, PendingSend>.hidesQueueItem(queueId: String): Boolean =
    get(queueId)?.let { !it.showsInQueue && !it.queueOwned } == true

/** `cancelled` 由客户端在断线时合成，或表示回合被取消：都不能证明消息没有送达。 */
internal fun Map<String, PendingSend>.withCommandResult(commandId: String, result: CommandResult, now: Long): Map<String, PendingSend> {
    val item = values.firstOrNull { it.commandId == commandId } ?: return this
    val next = when {
        result.status == "unconfirmed" -> item.copy(state = PendingSendState.Unconfirmed, needsDeliveryEvidence = true, queueOwned = false, settleRevision = null)
        result.ok && result.status == "pending" && item.needsDeliveryEvidence -> item
        result.ok -> item.copy(state = PendingSendState.Accepted, acceptedAt = item.acceptedAt ?: now,
            sawBusy = if (item.state == PendingSendState.Accepted) item.sawBusy else false, settleRevision = null,
            submissionConfirmed = item.submissionConfirmed || result.status != "pending",
            needsDeliveryEvidence = if (result.status == "pending") item.needsDeliveryEvidence else false)
        result.status == "cancelled" -> if (item.state == PendingSendState.Sending || item.state == PendingSendState.Accepted || item.state == PendingSendState.Queued)
            item.copy(state = PendingSendState.Unconfirmed, needsDeliveryEvidence = true, queueOwned = false, settleRevision = null) else item
        else -> item.copy(state = PendingSendState.Failed(pendingSendFailureText(result.status, result.error)))
    }
    return if (next == item) this else this + (item.messageId to next)
}

/** 传输断开：还没有回执的命令可能已经送达；已被 Host 接受的不受影响。 */
internal fun Map<String, PendingSend>.connectionLost(): Map<String, PendingSend> = mapValues { (_, item) ->
    if (item.state == PendingSendState.Sending) item.copy(state = PendingSendState.Unconfirmed, needsDeliveryEvidence = true, settleRevision = null) else item
}

/** Runtime 离线：即使 Host 已接受，消息也可能没有进入 agent。 */
internal fun Map<String, PendingSend>.runtimeLost(runtimeId: String, sessionId: String?): Map<String, PendingSend> = mapValues { (_, item) ->
    if (item.runtimeId == runtimeId && item.sessionId == sessionId &&
        (item.state == PendingSendState.Sending || item.state == PendingSendState.Accepted || item.state == PendingSendState.Queued))
        item.copy(state = PendingSendState.Unconfirmed, needsDeliveryEvidence = true, queueOwned = false, settleRevision = null) else item
}

/** One Session's view of source facts; `status` is null when no Runtime serves the Session. */
internal data class PendingSendScope(val runtimeId: String?, val sessionId: String)

internal data class PendingSendObservation(
    val status: String?,
    val queue: Map<String, QueuedMessage>,
    val revision: Long,
    val connected: Boolean,
    val isMaterialized: (String) -> Boolean,
)

/**
 * 用源端事实核对本地行。返回新的集合，以及需要补读权威状态的精确 Runtime。
 * 对账只认 `messageId` / `clientMessageId` / Host alias，不按正文猜。
 */
internal fun Map<String, PendingSend>.reconcile(
    now: Long,
    retainUntilMaterialized: (String) -> Boolean = { false },
    observe: (scope: PendingSendScope) -> PendingSendObservation,
): Pair<Map<String, PendingSend>, Set<String>> {
    if (isEmpty()) return this to emptySet()
    val scopes = values.map { PendingSendScope(it.runtimeId, it.sessionId) }.distinct()
    val observations = scopes.associateWith(observe)
    val needsSync = mutableSetOf<String>()
    val next = LinkedHashMap<String, PendingSend>()
    for (original in values) {
        val scope = PendingSendScope(original.runtimeId, original.sessionId)
        val seen = observations.getValue(scope)
        if (seen.isMaterialized(original.messageId)) continue
        val host = seen.queue[original.messageId]
        if (host != null && host.state != "delivered") {
            if (host.state == "cancelled") continue
            val retained = original.copy(queueOwned = original.delivery != null && host.state == "accepted")
            next[original.messageId] = when {
                host.state == "unconfirmed" -> retained.copy(state = PendingSendState.Unconfirmed, needsDeliveryEvidence = true, settleRevision = null)
                host.state == "rejected" -> retained.copy(settleRevision = null,
                    state = PendingSendState.Failed(host.error ?: L10n.tr("电脑端拒绝了这条消息")))
                host.state == "accepted" || host.state == "not_cancelable" ->
                    retained.copy(state = PendingSendState.Queued, acceptedAt = original.acceptedAt ?: now, settleRevision = null)
                else -> retained.copy(settleRevision = null)
            }
            continue
        }
        var item = when {
            host?.state == "delivered" -> original.copy(state = PendingSendState.Accepted, submissionConfirmed = true, queueOwned = false)
            original.state == PendingSendState.Queued -> original.copy(state = PendingSendState.Unconfirmed, needsDeliveryEvidence = true, queueOwned = false)
            else -> original.copy(queueOwned = false)
        }
        val waiting = item.state == PendingSendState.Accepted || item.state == PendingSendState.Unconfirmed
        if (seen.status != null && seen.status != "idle" && waiting) item = item.copy(sawBusy = true)
        val idle = seen.connected && seen.status == "idle"
        val eligible = when (item.state) {
            PendingSendState.Accepted -> item.submissionConfirmed && idle && (item.sawBusy || now - (item.acceptedAt ?: now) >= PENDING_SEND_ACCEPTED_IDLE_GRACE_MS)
            PendingSendState.Unconfirmed -> idle
            else -> false
        }
        val started = item.settleRevision
        when {
            !eligible -> next[item.messageId] = item.copy(settleRevision = null)
            started == null -> {
                next[item.messageId] = item.copy(settleRevision = seen.revision)
                item.runtimeId?.let(needsSync::add)
            }
            seen.revision <= started -> next[item.messageId] = item
            // 源端为准：已接受但无法对应的行退场；未确认的行变为可重发的失败。
            item.state == PendingSendState.Accepted -> if (retainUntilMaterialized(item.messageId)) {
                next[item.messageId] = item.copy(state = PendingSendState.Unconfirmed, needsDeliveryEvidence = true)
            }
            item.needsDeliveryEvidence -> next[item.messageId] = item
            else -> next[item.messageId] = item.copy(state = PendingSendState.Failed(L10n.tr("未能确认送达，可以重新发送")), settleRevision = null)
        }
    }
    return (if (next == this) this else next) to needsSync
}

/** 本地行插在锚点之后；锚点已不在列表里时放在末尾。 */
internal fun mergePendingSends(messages: List<ChatMessage>, pending: List<PendingSend>): List<ChatMessage> {
    if (pending.isEmpty()) return messages
    val result = messages.toMutableList()
    val insertedAfter = mutableMapOf<String, Int>()
    for (send in pending) {
        val row = ChatMessage(send.messageId, "user", listOf(RemoteContent("text", send.text)), send.createdAt)
        val anchor = send.anchorMessageId
        val index = anchor?.let { id -> insertedAfter[id] ?: result.indexOfFirst { it.messageId == id }.takeIf { it >= 0 } }
        if (anchor != null && index != null) {
            result.add(index + 1, row)
            for ((key, value) in insertedAfter.toMap()) if (key != anchor && value > index) insertedAfter[key] = value + 1
            insertedAfter[anchor] = index + 1
        } else {
            result += row
        }
    }
    return result
}

internal fun geminiWebErrorText(code: String?): String? = when (code) {
    "composer_unavailable" -> L10n.tr("未能定位 Gemini 网页输入框，请检查电脑端 Chrome 中的 Gemini 页面")
    "gemini_web_extension_offline" -> L10n.tr("Gemini Web Chrome 扩展尚未连接，请在电脑端 Chrome 加载扩展")
    "session_expired" -> L10n.tr("电脑端 Chrome 中的 Google 登录已过期，请重新登录 Gemini")
    "captcha" -> L10n.tr("Gemini 网页触发了人机验证，请在电脑端浏览器完成验证")
    "rate_limited" -> L10n.tr("Gemini 网页当前额度或频率受限，请稍后再试")
    "mcp_confirmation_required" -> L10n.tr("Gemini 网页正在等待确认 MCP 工具调用，请在浏览器点击允许或切换任务模式")
    "generation_timeout", "task_timeout" -> L10n.tr("等待 Gemini 网页响应超时，请检查电脑端浏览器页面")
    "chat_unavailable", "gemini_tab_open_failed" -> L10n.tr("无法在电脑端 Chrome 打开 Gemini 标签页")
    "page_busy" -> L10n.tr("电脑端 Gemini 标签页正忙，请等待当前任务完成")
    "gemini_web_task_failed", "gemini_web_failed", "gemini_web_blocked", "generation_failed", "extension_error" ->
        L10n.tr("电脑端 Gemini 网页未能完成请求，请重试")
    else -> null
}

internal fun pendingSendFailureText(status: String?, error: String?): String = when {
    status == "message_id_conflict" -> L10n.tr("消息身份冲突，请重新发送")
    error == "runtime_busy" -> L10n.tr("会话正在运行，请选择插入或完成后发送")
    error == "权限设置尚未确认，请稍后重试" -> L10n.tr("权限设置尚未确认，请稍后重试")
    error == "权限设置正在保存，请稍后重试" -> L10n.tr("权限设置正在保存，请稍后重试")
    error == "claude_steer_unsupported" -> L10n.tr("Claude Code 不支持插入当前任务")
    geminiWebErrorText(error) != null -> geminiWebErrorText(error)!!
    !error.isNullOrEmpty() -> error
    else -> L10n.tr("电脑端没有接受这条消息")
}

/**
 * 用当前 [RemoteState] 的源端事实核对本地行。返回新状态，以及兜底核对需要同步的 Runtime。
 * Session 当前没有在线 Runtime 时只能等待它重新上线。
 */
internal fun RemoteState.reconcilePendingSends(now: Long, retainUntilMaterialized: (String) -> Boolean = { false }): Pair<RemoteState, Set<String>> {
    if (pendingSends.isEmpty()) return this to emptySet()
    val connected = e2eReady && connection == RelayConnection.ONLINE
    val (next, runtimeIds) = pendingSends.reconcile(now, retainUntilMaterialized = retainUntilMaterialized) { scope ->
        val runtimeId = scope.runtimeId ?: runtimes.entries.singleOrNull { it.value.sessionId == scope.sessionId }?.key
        val runtime = runtimeId?.let(runtimes::get)?.takeIf { it.sessionId == scope.sessionId }
        val conversation = runtimeId?.let(conversations::get)
        val storage = runtime?.directorySessionId ?: scope.sessionId
        PendingSendObservation(
            status = runtimeId?.let { runtimes[it]?.status },
            queue = conversation?.queuedMessages.orEmpty(),
            revision = sessionRevisions[storage] ?: 0L,
            connected = connected,
            isMaterialized = { id -> conversation?.messages?.any { it.materializesClientMessage(id) } == true },
        )
    }
    return (if (next === pendingSends) this else copy(pendingSends = next)) to runtimeIds
}

/** A recovered first sentence is only overlaid on its exact Runtime, never placed on the send ledger. */
internal fun RemoteState.reconcileConfiguredFirstMessages(messages: Collection<ConfiguredFirstMessage>): Pair<RemoteState, Set<String>> {
    if (messages.isEmpty()) return this to emptySet()
    val sends = pendingSends.toMutableMap()
    val materialized = mutableSetOf<String>()
    for (message in messages) {
        val runtime = runtimes.values.singleOrNull(message::matches) ?: continue
        val existing = sends[message.messageId]
        if (conversations[runtime.runtimeId]?.messages?.any { it.materializesClientMessage(message.messageId) } == true) {
            sends.remove(message.messageId)
            materialized += message.messageId
        } else if (existing == null) {
            sends[message.messageId] = message.pending(runtime)
        } else if (existing.sessionId == message.sessionId && existing.runtimeId == message.runtimeId && existing.runtimeId != runtime.runtimeId) {
            sends[message.messageId] = existing.copy(runtimeId = runtime.runtimeId)
        }
    }
    return (if (sends == pendingSends) this else copy(pendingSends = sends)) to materialized
}

/** 队列面板：Host 队列项，加上带 `delivery` 且仍在提交中的本地行。 */
internal fun RemoteState.queuePanelItems(runtimeId: String): List<QueuedMessage> {
    // ADR-0049 §6.3：撤回已写入、等待回执的队列项先退场。
    val cancelling = OperationKinds.cancellingQueueIds(ledger, runtimeId)
    val host = conversations[runtimeId]?.queuedMessages.orEmpty().values
        // `cancelled`：撤回已完成，不再显示（ADR-0049 §6.3）。
        .filterNot { pendingSends.hidesQueueItem(it.queueId) || it.queueId in cancelling || it.state == "cancelled" }
    val local = pendingSends.queueRows(runtimes[runtimeId]?.sessionId, runtimeId)
        .filter { send -> host.none { it.queueId == send.messageId } }
        .map { QueuedMessage(it.messageId, it.text, it.delivery ?: "followUp", "submitting") }
    return host + local
}

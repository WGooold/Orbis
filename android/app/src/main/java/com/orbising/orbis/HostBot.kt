package com.orbising.orbis

import kotlinx.serialization.json.*
import java.util.UUID

data class BotDispatchItemUi(
    val id: String,
    val title: String,
    val repoPath: String,
    val cwd: String,
    val branch: String? = null,
    val agentKind: String,
    val sessionId: String? = null,
    val runtimeId: String? = null,
    val status: String,
    val summary: String? = null,
    val pendingPrompt: String? = null,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

data class HostBotSnapshotUi(
    val revision: Int = 0,
    val enabled: Boolean = true,
    val allowApprovalDelegation: Boolean = false,
    val autoTidyUp: Boolean = true,
    val lookAroundEnabled: Boolean = false,
    val lookAroundIntervalMinutes: Int = 120,
    val name: String = "Orbis Bot",
    val agentKind: String? = null,
    val availableAgents: List<String> = emptyList(),
    val spawnMode: String = "auto",
    val homeDir: String = "",
    val worktreeRoot: String? = null,
    val sessionId: String? = null,
    val runtimeId: String? = null,
    val status: String = "idle",
    val soul: String = "",
    val memory: String = "",
    val runningCount: Int = 0,
    val needsYouCount: Int = 0,
    val items: List<BotDispatchItemUi> = emptyList(),
    val managedRuntimeIds: Set<String> = emptySet(),
    val managedSessionIds: Set<String> = emptySet(),
)

internal fun parseHostBotSnapshot(obj: JsonObject): HostBotSnapshotUi? {
    val revision = obj["revision"]?.jsonPrimitive?.intOrNull ?: return null
    val enabled = obj["enabled"]?.jsonPrimitive?.booleanOrNull ?: return null
    val name = obj["name"]?.jsonPrimitive?.contentOrNull ?: return null
    val spawnMode = obj["spawnMode"]?.jsonPrimitive?.contentOrNull ?: "auto"
    val homeDir = obj["homeDir"]?.jsonPrimitive?.contentOrNull ?: ""
    val status = obj["status"]?.jsonPrimitive?.contentOrNull ?: "idle"
    val sessionId = obj["sessionId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull
    val runtimeId = obj["runtimeId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull
    val items = (obj["items"] as? JsonArray).orEmpty().mapNotNull { el ->
        val row = el as? JsonObject ?: return@mapNotNull null
        val id = row["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val title = row["title"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val repoPath = row["repoPath"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val cwd = row["cwd"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val agentKind = row["agentKind"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val st = row["status"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        BotDispatchItemUi(
            id = id, title = title, repoPath = repoPath, cwd = cwd,
            branch = row["branch"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            agentKind = agentKind,
            sessionId = row["sessionId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            runtimeId = row["runtimeId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            status = st,
            summary = row["summary"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            pendingPrompt = row["pendingPrompt"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            createdAt = row["createdAt"]?.jsonPrimitive?.longOrNull ?: 0L,
            updatedAt = row["updatedAt"]?.jsonPrimitive?.longOrNull ?: 0L,
        )
    }
    val managedRuntimes = buildSet {
        runtimeId?.takeIf(String::isNotBlank)?.let(::add)
        (obj["managedRuntimeIds"] as? JsonArray).orEmpty().forEach { el ->
            el.jsonPrimitive.takeIf { it.isString }?.contentOrNull?.takeIf(String::isNotBlank)?.let(::add)
        }
        items.forEach { it.runtimeId?.takeIf(String::isNotBlank)?.let(::add) }
    }
    val managedSessions = buildSet {
        sessionId?.takeIf(String::isNotBlank)?.let(::add)
        (obj["managedSessionIds"] as? JsonArray).orEmpty().forEach { el ->
            el.jsonPrimitive.takeIf { it.isString }?.contentOrNull?.takeIf(String::isNotBlank)?.let(::add)
        }
        items.forEach { it.sessionId?.takeIf(String::isNotBlank)?.let(::add) }
    }
    return HostBotSnapshotUi(
        revision = revision, enabled = enabled,
        allowApprovalDelegation = obj["allowApprovalDelegation"]?.jsonPrimitive?.booleanOrNull ?: false,
        autoTidyUp = obj["autoTidyUp"]?.jsonPrimitive?.booleanOrNull ?: true,
        lookAroundEnabled = obj["lookAroundEnabled"]?.jsonPrimitive?.booleanOrNull ?: false,
        lookAroundIntervalMinutes = obj["lookAroundIntervalMinutes"]?.jsonPrimitive?.intOrNull ?: 120,
        name = name,
        agentKind = obj["agentKind"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        availableAgents = (obj["availableAgents"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull },
        spawnMode = spawnMode, homeDir = homeDir,
        worktreeRoot = obj["worktreeRoot"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        sessionId = sessionId,
        runtimeId = runtimeId,
        status = status, soul = obj["soul"]?.jsonPrimitive?.contentOrNull ?: "",
        memory = obj["memory"]?.jsonPrimitive?.contentOrNull ?: "",
        runningCount = obj["runningCount"]?.jsonPrimitive?.intOrNull ?: 0,
        needsYouCount = obj["needsYouCount"]?.jsonPrimitive?.intOrNull ?: 0,
        items = items,
        managedRuntimeIds = managedRuntimes,
        managedSessionIds = managedSessions,
    )
}

internal fun isBotHomePath(path: String?, homeDir: String?): Boolean {
    val normHome = homeDir?.trim()?.trimEnd('/', '\\').orEmpty()
    if (normHome.isEmpty()) return false
    val normPath = path?.trim()?.trimEnd('/', '\\').orEmpty()
    if (normPath.isEmpty()) return false
    return normPath == normHome || normPath.startsWith("$normHome/") || normPath.startsWith("$normHome\\")
}

private fun hasAuthoritativeBotIdentity(snap: HostBotSnapshotUi): Boolean =
    !snap.runtimeId.isNullOrBlank() || !snap.sessionId.isNullOrBlank() ||
        snap.managedRuntimeIds.isNotEmpty() || snap.managedSessionIds.isNotEmpty()

internal fun isBotMainRuntime(runtime: RuntimeSummary, snap: HostBotSnapshotUi?): Boolean {
    if (snap == null || !snap.enabled) return false
    if (!snap.runtimeId.isNullOrBlank() && runtime.runtimeId == snap.runtimeId) return true
    if (!snap.sessionId.isNullOrBlank() && runtime.sessionId == snap.sessionId) return true
    if (!hasAuthoritativeBotIdentity(snap) &&
        (snap.agentKind == null || runtime.agentKind == snap.agentKind) &&
        isBotHomePath(runtime.cwd, snap.homeDir)
    ) return true
    return false
}

internal fun isBotOwnedRuntime(runtime: RuntimeSummary, snap: HostBotSnapshotUi?): Boolean {
    if (snap == null) return false
    if (runtime.runtimeId == snap.runtimeId || runtime.runtimeId in snap.managedRuntimeIds) return true
    val sid = runtime.sessionId
    val dirSid = runtime.directorySessionId
    if (!sid.isNullOrBlank() && (sid == snap.sessionId || sid in snap.managedSessionIds)) return true
    if (!dirSid.isNullOrBlank() && (dirSid == snap.sessionId || dirSid in snap.managedSessionIds)) return true
    if (snap.items.any { item ->
            item.runtimeId == runtime.runtimeId ||
                (!sid.isNullOrBlank() && item.sessionId == sid) ||
                (!dirSid.isNullOrBlank() && item.sessionId == dirSid)
        }
    ) return true
    return !hasAuthoritativeBotIdentity(snap) &&
        (snap.agentKind == null || runtime.agentKind == snap.agentKind) &&
        isBotHomePath(runtime.cwd, snap.homeDir)
}

internal fun isBotOwnedSession(sessionId: String?, cwd: String?, snap: HostBotSnapshotUi?): Boolean {
    if (snap == null) return false
    if (!sessionId.isNullOrBlank()) {
        if (sessionId == snap.sessionId || sessionId in snap.managedSessionIds) return true
        val rawTail = sessionId.substringAfter("codex-history:", sessionId)
        if (rawTail != sessionId && (rawTail == snap.sessionId || rawTail in snap.managedSessionIds)) return true
        if (snap.items.any { it.sessionId == sessionId || (rawTail != sessionId && it.sessionId == rawTail) }) return true
    }
    return !hasAuthoritativeBotIdentity(snap) && isBotHomePath(cwd, snap.homeDir)
}

internal fun botTabBadgeTone(snap: HostBotSnapshotUi?): String? {
    if (snap == null || !snap.enabled) return null
    if (snap.needsYouCount > 0 || snap.status == "needs_you") return "warning"
    if (snap.runningCount > 0 || snap.status == "running") return "running"
    return null
}

internal fun buildHostBotReadPayload(v: Int, reqId: String = "bot-${UUID.randomUUID()}"): JsonObject =
    buildJsonObject { put("type", "host.bot.read"); put("protocolVersion", v); put("requestId", reqId) }
internal fun buildHostBotOpenPayload(v: Int, reqId: String = "bot-open-${UUID.randomUUID()}", prompt: String? = null): JsonObject =
    buildJsonObject { put("type", "host.bot.open"); put("protocolVersion", v); put("requestId", reqId); if (!prompt.isNullOrBlank()) put("prompt", prompt) }
internal fun buildHostBotConfigurePayload(v: Int, rev: Int, reqId: String, agentKind: String?, soul: String?, memory: String?, allowApprovalDelegation: Boolean? = null, autoTidyUp: Boolean? = null, lookAroundEnabled: Boolean? = null, lookAroundIntervalMinutes: Int? = null): JsonObject =
    buildJsonObject { put("type", "host.bot.configure"); put("protocolVersion", v); put("requestId", reqId); put("expectedRevision", rev); if (agentKind != null) put("agentKind", agentKind); if (soul != null) put("soul", soul); if (memory != null) put("memory", memory); if (allowApprovalDelegation != null) put("allowApprovalDelegation", allowApprovalDelegation); if (autoTidyUp != null) put("autoTidyUp", autoTidyUp); if (lookAroundEnabled != null) put("lookAroundEnabled", lookAroundEnabled); if (lookAroundIntervalMinutes != null) put("lookAroundIntervalMinutes", lookAroundIntervalMinutes) }
internal fun buildHostBotResetPayload(v: Int, reqId: String = "bot-rst-${UUID.randomUUID()}"): JsonObject =
    buildJsonObject { put("type", "host.bot.reset"); put("protocolVersion", v); put("requestId", reqId) }
internal fun buildHostBotDismissPayload(
    v: Int,
    reqId: String = "bot-dis-${UUID.randomUUID()}",
    itemId: String? = null,
    clearCompleted: Boolean? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.item.dismiss")
    put("protocolVersion", v)
    put("requestId", reqId)
    if (!itemId.isNullOrBlank()) put("itemId", itemId)
    if (clearCompleted != null) put("clearCompleted", clearCompleted)
}

internal data class BotTabSelectionAction(
    val selectRuntimeId: String?,
    val applyRuntimeSelection: Boolean,
    val clearOfflineSession: Boolean,
)

internal fun isSelectedBotMainRuntime(
    selectedRuntimeId: String?,
    activeBotRuntimeId: String?,
    runtimes: Map<String, RuntimeSummary> = emptyMap(),
    botSnapshot: HostBotSnapshotUi? = null,
): Boolean {
    if (selectedRuntimeId.isNullOrBlank()) return false
    if (selectedRuntimeId == activeBotRuntimeId) return true
    val rt = runtimes[selectedRuntimeId] ?: return false
    return isBotMainRuntime(rt, botSnapshot)
}

internal fun shouldPresentChatOverlay(
    selectedRuntimeId: String?,
    isEmbeddedBotChat: Boolean,
    activeBotRuntimeId: String?,
    runtimes: Map<String, RuntimeSummary>,
    botSnapshot: HostBotSnapshotUi?,
): Boolean {
    if (selectedRuntimeId == null || isEmbeddedBotChat) return false
    if (isSelectedBotMainRuntime(selectedRuntimeId, activeBotRuntimeId, runtimes, botSnapshot)) return false
    return true
}

internal fun resolveBotTabRuntimeSelection(
    isBotTab: Boolean,
    explicitTabSwitch: Boolean,
    activeBotRuntimeId: String?,
    selectedRuntimeId: String?,
    selectedOfflineSessionId: String?,
    viewingBotWorkerOverlay: Boolean,
    hasBlockingOverlay: Boolean,
    isSelectedBotMain: Boolean = selectedRuntimeId != null && selectedRuntimeId == activeBotRuntimeId,
): BotTabSelectionAction {
    if (!isBotTab) {
        if (isSelectedBotMain) {
            return BotTabSelectionAction(selectRuntimeId = null, applyRuntimeSelection = true, clearOfflineSession = false)
        }
        return BotTabSelectionAction(selectRuntimeId = null, applyRuntimeSelection = false, clearOfflineSession = false)
    }
    if (hasBlockingOverlay) {
        return BotTabSelectionAction(selectRuntimeId = null, applyRuntimeSelection = false, clearOfflineSession = false)
    }
    if (explicitTabSwitch) {
        return BotTabSelectionAction(
            selectRuntimeId = activeBotRuntimeId,
            applyRuntimeSelection = selectedRuntimeId != activeBotRuntimeId,
            clearOfflineSession = selectedOfflineSessionId != null,
        )
    }
    if (viewingBotWorkerOverlay) {
        return BotTabSelectionAction(selectRuntimeId = null, applyRuntimeSelection = false, clearOfflineSession = false)
    }
    if (activeBotRuntimeId != null && (selectedRuntimeId != activeBotRuntimeId || selectedOfflineSessionId != null)) {
        return BotTabSelectionAction(
            selectRuntimeId = activeBotRuntimeId,
            applyRuntimeSelection = selectedRuntimeId != activeBotRuntimeId,
            clearOfflineSession = selectedOfflineSessionId != null,
        )
    }
    return BotTabSelectionAction(selectRuntimeId = null, applyRuntimeSelection = false, clearOfflineSession = false)
}

internal fun nextBotAutoWokenSessionKey(
    currentKey: String?,
    e2eReady: Boolean,
    enabled: Boolean,
    sessionId: String?,
    activeBotRuntimeId: String?,
    botBusy: Boolean,
): Pair<String?, Boolean> {
    if (!e2eReady || sessionId.isNullOrBlank()) return null to false
    if (enabled && activeBotRuntimeId == null && !botBusy && currentKey != sessionId) {
        return sessionId to true
    }
    return currentKey to false
}

internal data class HostBotWireReduction(
    val nextState: RemoteState,
    val nextPendingReqId: String?,
    val selectRuntimeId: String?,
    val deselectOldBot: Boolean,
)

/**
 * `@orbis/protocol` defines `host.bot.snapshot` and `host.bot.result` (`HostBotUpdateSchema`)
 * as strict objects without a `protocolVersion` field (matching `agent.enablement.*` and
 * `agent.extensions.*`). Accept envelopes that omit `protocolVersion` while still rejecting
 * any explicit unsupported version literal.
 */
internal fun reduceHostBotWireMessage(
    current: RemoteState,
    incomingMessage: JsonObject,
    pendingReqId: String?,
    defaultWakeError: String,
): HostBotWireReduction? {
    if (incomingMessage.hasUnsupportedProtocolVersion()) return null
    return when ((incomingMessage["type"] as? JsonPrimitive)?.contentOrNull) {
        "host.bot.snapshot" -> {
            val parsed = (incomingMessage["snapshot"] as? JsonObject)?.let(::parseHostBotSnapshot)
            HostBotWireReduction(
                nextState = if (parsed != null) current.copy(botSnapshot = parsed) else current,
                nextPendingReqId = pendingReqId,
                selectRuntimeId = null,
                deselectOldBot = false,
            )
        }
        "host.bot.result" -> {
            val reqId = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull
            val nextPending = if (reqId != null && pendingReqId == reqId) null else if (pendingReqId != null && reqId == null) null else pendingReqId
            val status = (incomingMessage["status"] as? JsonPrimitive)?.contentOrNull
            val errMessage = (incomingMessage["message"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            val b = (incomingMessage["snapshot"] as? JsonObject)?.let(::parseHostBotSnapshot)
            val actObj = incomingMessage["activated"] as? JsonObject
            val rt = actObj?.get("runtimeId")?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull
            val nextBotError = if (status == "error") (errMessage?.takeIf(String::isNotBlank) ?: defaultWakeError) else null
            val prevSnap = current.botSnapshot
            val selectedRt = current.selectedRuntimeId?.let(current.runtimes::get)
            val shouldDeselectOldBot = actObj == null && b != null && b.runtimeId == null &&
                current.selectedRuntimeId != null &&
                (current.selectedRuntimeId == prevSnap?.runtimeId || (selectedRt != null && isBotMainRuntime(selectedRt, prevSnap)))
            val nextRuntimes = if (rt != null && rt !in current.runtimes) {
                current.runtimes + (rt to RuntimeSummary(
                    runtimeId = rt,
                    name = b?.name ?: "Bot",
                    cwd = actObj["cwd"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull ?: b?.homeDir.orEmpty(),
                    status = b?.status ?: "idle",
                    sessionId = actObj["sessionId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull ?: b?.sessionId,
                    agentKind = actObj["agentKind"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull ?: b?.agentKind,
                ))
            } else current.runtimes
            HostBotWireReduction(
                nextState = current.copy(
                    botBusy = false,
                    botError = nextBotError,
                    botSnapshot = b ?: current.botSnapshot,
                    runtimes = nextRuntimes,
                ),
                nextPendingReqId = nextPending,
                selectRuntimeId = rt,
                deselectOldBot = shouldDeselectOldBot,
            )
        }
        else -> null
    }
}


package com.orbising.orbis

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.*
import java.util.UUID

enum class OrbisAppMode(val rawValue: String) {
    Bot("bot"),
    Classic("classic");

    companion object {
        const val PREFS_NAME = "orbis_app_prefs"
        const val STORAGE_KEY = "orbis.appMode"
        val DEFAULT: OrbisAppMode = Classic
        fun fromRaw(raw: String?): OrbisAppMode = if (raw == Bot.rawValue) Bot else DEFAULT
    }
}

object OrbisAppModeState {
    var current by mutableStateOf(OrbisAppMode.DEFAULT)
        private set
    private var initialized = false

    fun ensureLoaded(context: Context) {
        if (initialized) return
        initialized = true
        val raw = context.getSharedPreferences(OrbisAppMode.PREFS_NAME, Context.MODE_PRIVATE)
            .getString(OrbisAppMode.STORAGE_KEY, OrbisAppMode.DEFAULT.rawValue)
        current = OrbisAppMode.fromRaw(raw)
    }

    fun select(context: Context, mode: OrbisAppMode) {
        current = mode
        context.getSharedPreferences(OrbisAppMode.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(OrbisAppMode.STORAGE_KEY, mode.rawValue)
            .apply()
    }
}

internal fun resolveEffectiveBotMode(
    appMode: OrbisAppMode,
    supportsHostBot: Boolean,
    botSnapshot: HostBotSnapshotUi?,
    capabilitiesKnown: Boolean = true,
    lastConfirmedBotAvailability: Boolean? = null,
): Boolean = when {
    appMode != OrbisAppMode.Bot -> false
    !capabilitiesKnown -> lastConfirmedBotAvailability ?: (botSnapshot?.enabled != false)
    !supportsHostBot -> false
    // An admitted directory alone cannot undo a previously confirmed fallback.
    else -> botSnapshot?.enabled ?: lastConfirmedBotAvailability ?: true
}

internal fun RemoteState.prefersBotHome(mode: OrbisAppMode) = resolveEffectiveBotMode(
    mode, supportsHostBot, botSnapshot, homeDirectoryReceived, lastConfirmedBotAvailability,
)

// Launch routing depends only on local persisted state so offline/slow hosts
// never trap the app behind a full-screen blocker.
internal enum class AppStartupDestination { Loading, Pairing, Classic, Bot }

internal fun resolveAppStartupDestination(
    paired: Boolean?, mode: OrbisAppMode, capabilitiesKnown: Boolean = false, supportsHostBot: Boolean = false,
    botSnapshot: HostBotSnapshotUi? = null, botContentReady: Boolean = false, classicRestorePending: Boolean = false,
): AppStartupDestination = when {
    paired == null -> AppStartupDestination.Loading
    !paired -> AppStartupDestination.Pairing
    mode != OrbisAppMode.Bot -> AppStartupDestination.Classic
    capabilitiesKnown && (!supportsHostBot || botSnapshot?.enabled == false) -> AppStartupDestination.Classic
    else -> AppStartupDestination.Bot
}

// Never interpret a worker's previous empty projection as a confirmed empty page.
internal fun botFirstPageReady(hasRows: Boolean, hasUnprojectedContent: Boolean, confirmed: Boolean, failed: Boolean) =
    hasRows || failed || (confirmed && !hasUnprojectedContent)

internal enum class BotChatPresentationPhase {
    ActiveChat,
    Disconnected,
    Loading,
    Error,
    ColdEmpty,
}

/**
 * Prevents the Bot page from flashing the default welcome/cold shell while
 * connecting, fetching the initial snapshot, waking an existing session, or
 * binding the active Bot runtime to ChatScreen. Surfaces [BotChatPresentationPhase.Disconnected]
 * directly when the host is offline instead of spinning indefinitely.
 */
internal fun resolveBotChatPresentationPhase(
    hasReadyChat: Boolean,
    hasActiveRuntime: Boolean,
    connected: Boolean,
    supportsHostBot: Boolean,
    botSnapshot: HostBotSnapshotUi?,
    botBusy: Boolean,
    botError: String?,
    disconnected: Boolean = false,
): BotChatPresentationPhase {
    if (hasReadyChat) return BotChatPresentationPhase.ActiveChat
    if (disconnected && !connected) return BotChatPresentationPhase.Disconnected
    if (hasActiveRuntime) return BotChatPresentationPhase.Loading
    if (botBusy) return BotChatPresentationPhase.Loading
    if (!botError.isNullOrBlank()) return BotChatPresentationPhase.Error
    if (!connected || !supportsHostBot || botSnapshot?.enabled != true) return BotChatPresentationPhase.Loading
    if (!botSnapshot.sessionId.isNullOrBlank() || !botSnapshot.runtimeId.isNullOrBlank()) {
        return BotChatPresentationPhase.Loading
    }
    return BotChatPresentationPhase.ColdEmpty
}

data class BotPendingActionOptionUi(
    val id: String,
    val label: String,
    val description: String? = null,
    val tone: String? = null,
)

data class BotPendingActionUi(
    val requestId: String,
    val kind: String,
    val title: String,
    val prompt: String = "",
    val commandPreview: String? = null,
    val options: List<BotPendingActionOptionUi> = emptyList(),
    val allowsFreeform: Boolean = false,
    val createdAt: Long = 0L,
)

data class BotAsyncDecisionOptionUi(
    val id: String,
    val label: String,
    val description: String? = null,
    val recommended: Boolean = false,
    val tone: String? = null,
)

data class BotAsyncDecisionUi(
    val decisionId: String,
    val title: String,
    val prompt: String = "",
    val options: List<BotAsyncDecisionOptionUi> = emptyList(),
    val selectionMode: String = "single",
    val allowCustomInput: Boolean = true,
    val defaultHint: String? = null,
    val relatedItemId: String? = null,
    val replaceKey: String? = null,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val expiresAt: Long? = null,
) {
    val isMultiSelect: Boolean get() = selectionMode == "multi"
}

data class BotDeskSessionUi(
    val runtimeId: String,
    val sessionId: String? = null,
    val agentKind: String,
    val title: String,
    val cwd: String,
    val status: String,
    val watched: Boolean = false,
    val updatedAt: Long = 0L,
)

data class BotDeskWorkspaceUi(
    val repoPath: String,
    val name: String,
    val branch: String? = null,
    val dirtyCount: Int? = null,
    val lastActiveAt: Long = 0L,
    val agents: List<String> = emptyList(),
)

data class BotDeskDigestUi(
    val generatedAt: Long = 0L,
    val gitReady: Boolean = true,
    val externalSessions: List<BotDeskSessionUi> = emptyList(),
    val recentWorkspaces: List<BotDeskWorkspaceUi> = emptyList(),
)

data class BotSettledRecordUi(
    val id: String,
    val origin: String = "dispatched",
    val title: String,
    val summary: String = "",
    val settledAt: Long = 0L,
    val worktreeCleaned: Boolean = false,
)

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
    val origin: String = "dispatched",
    val pipelineGroupId: String? = null,
    val round: Int = 1,
    val worktreeCleaned: Boolean = false,
    val activityLog: List<String> = emptyList(),
    val activitySummary: String? = null,
    val changedFilesCount: Int? = null,
    val diffAdditions: Int? = null,
    val diffDeletions: Int? = null,
    val pendingAction: BotPendingActionUi? = null,
    val orchestrator: String? = null,
) {
    val isWatched: Boolean get() = origin == "watched"
    val isGeminiMcp: Boolean get() = orchestrator == "gemini_mcp"
}

data class BotCollabArtifactUi(
    val id: String,
    val nodeId: String,
    val kind: String,
    val summary: String,
    val files: List<String> = emptyList(),
    val verdict: String? = null,
    val createdAt: Long = 0L,
)

data class BotCollabNodeUi(
    val nodeId: String,
    val itemId: String? = null,
    val title: String,
    val role: String,
    val agentKind: String,
    val status: String,
    val layer: Int = 0,
    val dependsOn: List<String> = emptyList(),
    val joinMode: String = "all",
    val branch: String? = null,
    val cwd: String? = null,
    val round: Int = 1,
    val activityLog: List<String> = emptyList(),
    val activitySummary: String? = null,
    val summary: String? = null,
    val diffAdditions: Int? = null,
    val diffDeletions: Int? = null,
    val verdict: String? = null,
    val workspaceFrom: String? = null,
    val readOnly: Boolean = false,
    val reworkTargetNodeId: String? = null,
    val reworkMaxRounds: Int? = null,
    val selectedUpstreamId: String? = null,
    val updatedAt: Long = 0L,
)

internal enum class BotFormationPreset(
    val id: String,
    val label: String,
    val tagPrefix: String?,
    val subtitle: String,
) {
    Auto("auto", "自动", null, "总管按复杂度自行判断"),
    Review("review", "写 + 审", "[协作：写+审]", "一人编码，另一模型只读把关"),
    Compare("compare", "双模型比稿", "[协作：双模型比稿]", "两套模型隔离工作树平行求解择优"),
    Decompose("decompose", "拆解并行", "[协作：拆解并行]", "先生成分模块草案确认后再开跑");
}

internal fun applyBotFormationPrefix(preset: BotFormationPreset, rawInput: String): String {
    val prefix = preset.tagPrefix ?: return rawInput
    val trimmed = rawInput.trim()
    if (trimmed.isEmpty() || trimmed.startsWith("/") || trimmed.startsWith("[协作：")) return rawInput
    return "$prefix $trimmed"
}

data class BotCollabEdgeUi(
    val fromNodeId: String,
    val toNodeId: String,
    val kind: String,
    val label: String? = null,
    val active: Boolean = false,
)

data class BotCollabGroupUi(
    val groupId: String,
    val title: String,
    val mode: String,
    val status: String,
    val repoPath: String = "",
    val maxRounds: Int = 3,
    val currentRound: Int = 1,
    val winnerNodeId: String? = null,
    val nodes: List<BotCollabNodeUi> = emptyList(),
    val edges: List<BotCollabEdgeUi> = emptyList(),
    val sharedArtifacts: List<BotCollabArtifactUi> = emptyList(),
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

data class BotTemplateUi(
    val id: String,
    val name: String,
    val description: String,
    val avatarColor: String,
    val avatarId: String? = null,
    val defaultSoul: String,
)

private fun decisionModeOf(obj: JsonObject): String? =
    (obj["decisionMode"] as? JsonPrimitive)?.contentOrNull?.takeIf { it in setOf("manual", "smart", "full") }

data class BotEngineOptionUi(
    val kind: String,
    val label: String,
    val ready: Boolean,
    val reason: String? = null,
)

internal val DEFAULT_BOT_ENGINE_OPTIONS: List<BotEngineOptionUi> = listOf(
    BotEngineOptionUi(kind = "orbis", label = "Orbis Bot", ready = true, reason = null),
)

fun botEngineDisplayName(kind: String): String = when (kind) {
    "orbis" -> "Orbis Bot"
    "claude" -> "Claude Code"
    "codex" -> "Codex"
    "agy" -> "Antigravity"
    "pi" -> "Pi"
    else -> kind.ifBlank { "Orbis Bot" }
}

private fun normalizeBotEngineKind(raw: String?): String =
    raw?.trim()?.takeIf { it.isNotEmpty() } ?: "orbis"

data class BotSummaryUi(
    val id: String,
    val name: String,
    val specialty: String? = null,
    val avatarColor: String? = null,
    val avatarId: String? = null,
    val enabled: Boolean = true,
    val status: String = "idle",
    val runtimeId: String = "orbis-bot",
    val sessionId: String? = null,
    val homeDir: String? = null,
    val runningCount: Int = 0,
    val needsYouCount: Int = 0,
    val asyncDecisionCount: Int = 0,
    val isDefault: Boolean = false,
    val decisionMode: String? = null,
    val projectDirs: List<String> = emptyList(),
    val engineKind: String = "orbis",
    val connectorCount: Int = 0,
)

data class BotConnectorAccessPolicyUi(
    val ownerIds: List<String> = emptyList(),
    val whoCanAsk: List<String> = emptyList(),
    val allowedChatIds: List<String> = emptyList(),
    val nonOwnerDecisionMode: String = "manual",
)

data class BotConnectorSummaryUi(
    val id: String,
    val kind: String,
    val label: String,
    val enabled: Boolean = true,
    val status: String = "idle",
    val statusMessage: String? = null,
    val howToAsk: String? = null,
    val hasSecrets: Boolean = false,
    val configuredSecretKeys: List<String> = emptyList(),
    val config: JsonObject = JsonObject(emptyMap()),
    val access: BotConnectorAccessPolicyUi = BotConnectorAccessPolicyUi(),
)

data class BotConnectorTestResultUi(
    val connectorId: String? = null,
    val kind: String,
    val ok: Boolean,
    val latencyMs: Int = 0,
    val detail: String = "",
)

data class HostBotMemoryTopicUi(
    val topic: String,
    val content: String,
)

data class HostBotMemoryTopicPatch(
    val topic: String,
    val content: String?,
)

data class BotScheduleRunUi(
    val runId: String,
    val trigger: String = "scheduled",
    val status: String,
    val scheduledFor: Long = 0L,
    val startedAt: Long = 0L,
    val finishedAt: Long? = null,
    val summary: String? = null,
    val itemId: String? = null,
    val sessionId: String? = null,
    val exitCode: Int? = null,
)

data class BotScheduleUi(
    val id: String,
    val name: String,
    val enabled: Boolean = true,
    val triggerKind: String = "recurring",
    val expression: String? = null,
    val onceAt: Long? = null,
    val timezone: String = java.util.TimeZone.getDefault().id,
    val preset: String = "daily",
    val hour: Int? = null,
    val minute: Int? = null,
    val dayOfWeek: Int? = null,
    val deleteAfterRun: Boolean = false,
    val actionKind: String = "foreman",
    val prompt: String? = null,
    val command: String? = null,
    val cwd: String? = null,
    val agentKind: String? = null,
    val model: String? = null,
    val thinking: String? = null,
    val worktreeMode: String? = null,
    val readOnly: Boolean = false,
    val timeoutSeconds: Int? = null,
    val notifyOnFailure: Boolean = true,
    val precheckCommand: String? = null,
    val precheckCwd: String? = null,
    val precheckTimeoutSeconds: Int? = null,
    val missedRunGraceMinutes: Int? = null,
    val nextRunAt: Long? = null,
    val lastRunAt: Long? = null,
    val lastRunStatus: String? = null,
    val consecutiveFailures: Int = 0,
    val autoDisabledReason: String? = null,
    val recentRuns: List<BotScheduleRunUi> = emptyList(),
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

data class BotScheduleUpsertDraft(
    val id: String? = null,
    val name: String,
    val enabled: Boolean? = null,
    val triggerKind: String = "recurring",
    val expression: String? = null,
    val onceAt: Long? = null,
    val timezone: String? = java.util.TimeZone.getDefault().id,
    val preset: String? = null,
    val hour: Int? = null,
    val minute: Int? = null,
    val dayOfWeek: Int? = null,
    val deleteAfterRun: Boolean? = null,
    val actionKind: String = "foreman",
    val prompt: String? = null,
    val command: String? = null,
    val cwd: String? = null,
    val agentKind: String? = null,
    val model: String? = null,
    val thinking: String? = null,
    val worktreeMode: String? = null,
    val readOnly: Boolean? = null,
    val timeoutSeconds: Int? = null,
    val notifyOnFailure: Boolean? = null,
    val precheckCommand: String? = null,
    val precheckCwd: String? = null,
    val precheckTimeoutSeconds: Int? = null,
    val missedRunGraceMinutes: Int? = null,
)

data class HostBotSnapshotUi(
    val revision: Int = 0,
    val enabled: Boolean = true,
    val allowApprovalDelegation: Boolean = false,
    val autoTidyUp: Boolean = true,
    val lookAroundEnabled: Boolean = false,
    val lookAroundIntervalMinutes: Int = 120,
    val name: String = "Orbis Bot",
    val availableAgents: List<String> = emptyList(),
    val homeDir: String = "",
    val worktreeRoot: String? = null,
    val sessionId: String? = null,
    val runtimeId: String? = null,
    val status: String = "idle",
    val soul: String = "",
    val memory: String = "",
    val memoryTopics: List<HostBotMemoryTopicUi> = emptyList(),
    val runningCount: Int = 0,
    val needsYouCount: Int = 0,
    val items: List<BotDispatchItemUi> = emptyList(),
    val managedRuntimeIds: Set<String> = emptySet(),
    val managedSessionIds: Set<String> = emptySet(),
    val modelLabel: String? = null,
    val modelReady: Boolean = true,
    val thinkingLevel: String = "medium",
    val deskDigest: BotDeskDigestUi? = null,
    val settledRecords: List<BotSettledRecordUi> = emptyList(),
    val collabGroups: List<BotCollabGroupUi> = emptyList(),
    val asyncDecisions: List<BotAsyncDecisionUi> = emptyList(),
    val schedules: List<BotScheduleUi> = emptyList(),
    val botId: String = "default",
    val specialty: String? = null,
    val avatarColor: String? = null,
    val avatarId: String? = null,
    val isDefault: Boolean = true,
    val bots: List<BotSummaryUi> = emptyList(),
    val templates: List<BotTemplateUi> = emptyList(),
    val decisionMode: String? = null,
    val projectDirs: List<String> = emptyList(),
    val hasProjectDirs: Boolean = false,
    val knownDirectories: List<String> = emptyList(),
    val modelId: String? = null,
    val availableModels: List<BotModelOptionUi> = emptyList(),
    val codexWorkerPermissionSettings: List<RuntimePermissionSetting> = emptyList(),
    val dispatchPool: BotDispatchPoolSnapshotUi? = null,
    val engineKind: String = "orbis",
    val availableEngines: List<BotEngineOptionUi> = emptyList(),
    val connectors: List<BotConnectorSummaryUi> = emptyList(),
) {
    val codexWorkerPermissions: Map<String, String> get() = codexWorkerPermissionSettings
        .associate { it.id to it.currentValue.orEmpty() }
}

data class BotDispatchDefaultWorkerUi(
    val agentKind: String,
    val model: String? = null,
    val thinking: String? = null,
)

data class BotDispatchPoolModelItemUi(
    val id: String,
    val label: String,
    val family: String,
    val thinkingLevels: List<String> = emptyList(),
)

data class BotDispatchPoolConfigUi(
    val enabledAgents: List<String>? = null,
    val allowedModels: Map<String, List<String>>? = null,
    val defaultWorker: BotDispatchDefaultWorkerUi? = null,
)

data class BotDispatchPoolCatalogAgentUi(
    val agentKind: String,
    val enabled: Boolean,
    val nativeReadOnlySandbox: Boolean = false,
    val livePermissionChange: Boolean = false,
    val liveModelChange: Boolean = false,
    val models: List<BotDispatchPoolModelItemUi> = emptyList(),
)

data class BotDispatchPoolSnapshotUi(
    val config: BotDispatchPoolConfigUi,
    val agents: List<BotDispatchPoolCatalogAgentUi>,
)

internal fun HostBotSnapshotUi?.resolvedAvailableEngines(): List<BotEngineOptionUi> =
    this?.availableEngines?.takeIf { it.isNotEmpty() } ?: DEFAULT_BOT_ENGINE_OPTIONS

internal fun HostBotSnapshotUi.activeEngineOption(): BotEngineOptionUi? =
    availableEngines.firstOrNull { it.kind == engineKind }

internal fun HostBotSnapshotUi.externalEngineUnavailableReason(): String? {
    if (engineKind == "orbis") return null
    val option = activeEngineOption() ?: return null
    if (option.ready) return null
    return option.reason?.takeIf(String::isNotBlank)
}

internal const val BOT_MODEL_AUTO_SENTINEL = "__auto__"
internal const val BOT_POOL_REFRESH_PREFIX = "host-bot-pool:"

data class BotModelOptionUi(
    val id: String,
    val provider: String,
    val providerLabel: String,
    val modelId: String,
    val label: String,
)

private fun parseBotPendingAction(obj: JsonObject?): BotPendingActionUi? {
    if (obj == null) return null
    val requestId = obj["requestId"]?.jsonPrimitive?.contentOrNull ?: return null
    val kind = obj["kind"]?.jsonPrimitive?.contentOrNull ?: return null
    val title = obj["title"]?.jsonPrimitive?.contentOrNull ?: return null
    val options = (obj["options"] as? JsonArray).orEmpty().mapNotNull { el ->
        val opt = el as? JsonObject ?: return@mapNotNull null
        val id = opt["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val label = opt["label"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        BotPendingActionOptionUi(
            id = id,
            label = label,
            description = opt["description"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            tone = opt["tone"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        )
    }
    return BotPendingActionUi(
        requestId = requestId,
        kind = kind,
        title = title,
        prompt = obj["prompt"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        commandPreview = obj["commandPreview"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        options = options,
        allowsFreeform = obj["allowsFreeform"]?.jsonPrimitive?.booleanOrNull ?: false,
        createdAt = obj["createdAt"]?.jsonPrimitive?.longOrNull ?: 0L,
    )
}

private fun parseBotDeskDigest(obj: JsonObject?): BotDeskDigestUi? {
    if (obj == null) return null
    val sessions = (obj["externalSessions"] as? JsonArray).orEmpty().mapNotNull { el ->
        val s = el as? JsonObject ?: return@mapNotNull null
        val runtimeId = s["runtimeId"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val agentKind = s["agentKind"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val title = s["title"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val cwd = s["cwd"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val status = s["status"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        BotDeskSessionUi(
            runtimeId = runtimeId,
            sessionId = s["sessionId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            agentKind = agentKind,
            title = title,
            cwd = cwd,
            status = status,
            watched = s["watched"]?.jsonPrimitive?.booleanOrNull ?: false,
            updatedAt = s["updatedAt"]?.jsonPrimitive?.longOrNull ?: 0L,
        )
    }
    val workspaces = (obj["recentWorkspaces"] as? JsonArray).orEmpty().mapNotNull { el ->
        val w = el as? JsonObject ?: return@mapNotNull null
        val repoPath = w["repoPath"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val name = w["name"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        BotDeskWorkspaceUi(
            repoPath = repoPath,
            name = name,
            branch = w["branch"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            dirtyCount = w["dirtyCount"]?.jsonPrimitive?.intOrNull,
            lastActiveAt = w["lastActiveAt"]?.jsonPrimitive?.longOrNull ?: 0L,
            agents = (w["agents"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull },
        )
    }
    return BotDeskDigestUi(
        generatedAt = obj["generatedAt"]?.jsonPrimitive?.longOrNull ?: 0L,
        gitReady = obj["gitReady"]?.jsonPrimitive?.booleanOrNull ?: true,
        externalSessions = sessions,
        recentWorkspaces = workspaces,
    )
}

internal fun parseHostBotSnapshot(obj: JsonObject): HostBotSnapshotUi? {
    val revision = obj["revision"]?.jsonPrimitive?.intOrNull ?: return null
    val explicitBotId = (obj["botId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }
    val rawDirs = obj["projectDirs"] as? JsonArray
    val dirs = rawDirs.orEmpty().mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) }
    val enabled = obj["enabled"]?.jsonPrimitive?.booleanOrNull ?: return null
    val name = obj["name"]?.jsonPrimitive?.contentOrNull ?: return null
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
        val origin = if (row["origin"]?.jsonPrimitive?.contentOrNull == "watched") "watched" else "dispatched"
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
            origin = origin,
            pipelineGroupId = row["pipelineGroupId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            round = row["round"]?.jsonPrimitive?.intOrNull ?: 1,
            worktreeCleaned = row["worktreeCleaned"]?.jsonPrimitive?.booleanOrNull ?: false,
            activityLog = parseBotActivity(row),
            activitySummary = row["activitySummary"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            changedFilesCount = row["changedFilesCount"]?.jsonPrimitive?.intOrNull,
            diffAdditions = row["diffAdditions"]?.jsonPrimitive?.intOrNull,
            diffDeletions = row["diffDeletions"]?.jsonPrimitive?.intOrNull,
            pendingAction = parseBotPendingAction(row["pendingAction"] as? JsonObject),
            orchestrator = row["orchestrator"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        )
    }
    val managedRuntimes = buildSet {
        runtimeId?.takeIf(String::isNotBlank)?.let(::add)
        (obj["managedRuntimeIds"] as? JsonArray).orEmpty().forEach { el ->
            el.jsonPrimitive.takeIf { it.isString }?.contentOrNull?.takeIf(String::isNotBlank)?.let(::add)
        }
        items.filterNot { it.isWatched }.forEach { it.runtimeId?.takeIf(String::isNotBlank)?.let(::add) }
    }
    val managedSessions = buildSet {
        sessionId?.takeIf(String::isNotBlank)?.let(::add)
        (obj["managedSessionIds"] as? JsonArray).orEmpty().forEach { el ->
            el.jsonPrimitive.takeIf { it.isString }?.contentOrNull?.takeIf(String::isNotBlank)?.let(::add)
        }
        items.filterNot { it.isWatched }.forEach { it.sessionId?.takeIf(String::isNotBlank)?.let(::add) }
    }
    val settled = (obj["settledRecords"] as? JsonArray).orEmpty().mapNotNull { el ->
        val rec = el as? JsonObject ?: return@mapNotNull null
        val id = rec["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val title = rec["title"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        BotSettledRecordUi(
            id = id,
            origin = if (rec["origin"]?.jsonPrimitive?.contentOrNull == "watched") "watched" else "dispatched",
            title = title,
            summary = rec["summary"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            settledAt = rec["settledAt"]?.jsonPrimitive?.longOrNull ?: 0L,
            worktreeCleaned = rec["worktreeCleaned"]?.jsonPrimitive?.booleanOrNull ?: false,
        )
    }
    val memoryTopics = (obj["memoryTopics"] as? JsonArray).orEmpty().mapNotNull { el ->
        val row = el as? JsonObject ?: return@mapNotNull null
        val topic = row["topic"]?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotBlank) ?: return@mapNotNull null
        HostBotMemoryTopicUi(
            topic = topic,
            content = row["content"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        )
    }
    return HostBotSnapshotUi(
        revision = revision, enabled = enabled,
        allowApprovalDelegation = obj["allowApprovalDelegation"]?.jsonPrimitive?.booleanOrNull ?: false,
        autoTidyUp = obj["autoTidyUp"]?.jsonPrimitive?.booleanOrNull ?: true,
        lookAroundEnabled = obj["lookAroundEnabled"]?.jsonPrimitive?.booleanOrNull ?: false,
        lookAroundIntervalMinutes = obj["lookAroundIntervalMinutes"]?.jsonPrimitive?.intOrNull ?: 120,
        name = name,
        availableAgents = (obj["availableAgents"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull },
        homeDir = homeDir,
        worktreeRoot = obj["worktreeRoot"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        sessionId = sessionId,
        runtimeId = runtimeId,
        status = status, soul = obj["soul"]?.jsonPrimitive?.contentOrNull ?: "",
        memory = obj["memory"]?.jsonPrimitive?.contentOrNull ?: "",
        memoryTopics = memoryTopics,
        runningCount = obj["runningCount"]?.jsonPrimitive?.intOrNull ?: 0,
        needsYouCount = obj["needsYouCount"]?.jsonPrimitive?.intOrNull ?: 0,
        items = items,
        managedRuntimeIds = managedRuntimes,
        managedSessionIds = managedSessions,
        modelLabel = obj["modelLabel"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        modelReady = obj["modelReady"]?.jsonPrimitive?.booleanOrNull ?: true,
        thinkingLevel = obj["thinkingLevel"]?.jsonPrimitive?.contentOrNull ?: "medium",
        deskDigest = parseBotDeskDigest(obj["deskDigest"] as? JsonObject),
        settledRecords = settled,
        collabGroups = parseBotCollabGroups(obj["collabGroups"] as? JsonArray),
        asyncDecisions = parseBotAsyncDecisions(obj["asyncDecisions"] as? JsonArray),
        connectors = parseBotConnectors(obj["connectors"] as? JsonArray),
        schedules = parseBotSchedules(obj["schedules"] as? JsonArray),
        botId = explicitBotId ?: "default",
        specialty = obj["specialty"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        avatarColor = obj["avatarColor"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        avatarId = obj["avatarId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        isDefault = obj["isDefault"]?.jsonPrimitive?.booleanOrNull ?: ((explicitBotId ?: "default") == "default"),
        bots = parseBotSummaries(obj["bots"] as? JsonArray),
        templates = parseBotTemplates(obj["templates"] as? JsonArray),
        decisionMode = decisionModeOf(obj),
        projectDirs = dirs,
        hasProjectDirs = explicitBotId != null && rawDirs?.size == dirs.size,
        knownDirectories = (obj["knownDirectories"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.takeIf { p -> p.isString }?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) },
        modelId = obj["modelId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() },
        availableModels = parseBotModelOptions(obj["availableModels"] as? JsonArray),
        codexWorkerPermissionSettings = (obj["codexWorkerPermissionSettings"] as? JsonArray)?.let {
            runCatching { Json.decodeFromJsonElement<List<RuntimePermissionSetting>>(it) }.getOrNull()
        }.orEmpty(),
        dispatchPool = parseBotDispatchPoolSnapshot(obj["dispatchPool"] as? JsonObject),
        engineKind = normalizeBotEngineKind((obj["engineKind"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull),
        availableEngines = parseBotEngineOptions(obj["availableEngines"] as? JsonArray),
    )
}

internal fun parseBotDispatchPoolSnapshot(obj: JsonObject?): BotDispatchPoolSnapshotUi? {
    if (obj == null) return null
    val cfg = obj["config"] as? JsonObject
    val enabledAgents = (cfg?.get("enabledAgents") as? JsonArray)?.mapNotNull {
        (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
    }
    val allowedModels = (cfg?.get("allowedModels") as? JsonObject)?.entries?.mapNotNull { (k, v) ->
        val arr = (v as? JsonArray)?.mapNotNull {
            (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
        } ?: return@mapNotNull null
        k to arr
    }?.toMap()?.takeIf { it.isNotEmpty() }
    val dwObj = cfg?.get("defaultWorker") as? JsonObject
    val defaultWorker = dwObj?.let { dw ->
        val kind = (dw["agentKind"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
            ?: return@let null
        val model = (dw["model"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
        val thinking = (dw["thinking"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
        BotDispatchDefaultWorkerUi(agentKind = kind, model = model, thinking = thinking)
    }
    val agents = (obj["agents"] as? JsonArray).orEmpty().mapNotNull { el ->
        val row = el as? JsonObject ?: return@mapNotNull null
        val kind = (row["agentKind"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
            ?: return@mapNotNull null
        val models = (row["models"] as? JsonArray).orEmpty().mapNotNull { mEl ->
            val m = mEl as? JsonObject ?: return@mapNotNull null
            val id = (m["id"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
                ?: return@mapNotNull null
            val label = (m["label"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) ?: id
            val family = (m["family"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) ?: "other"
            val levels = (m["thinkingLevels"] as? JsonArray).orEmpty().mapNotNull {
                (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
            }
            BotDispatchPoolModelItemUi(id = id, label = label, family = family, thinkingLevels = levels)
        }
        BotDispatchPoolCatalogAgentUi(
            agentKind = kind,
            enabled = (row["enabled"] as? JsonPrimitive)?.booleanOrNull ?: true,
            nativeReadOnlySandbox = (row["nativeReadOnlySandbox"] as? JsonPrimitive)?.booleanOrNull ?: false,
            livePermissionChange = (row["livePermissionChange"] as? JsonPrimitive)?.booleanOrNull ?: false,
            liveModelChange = (row["liveModelChange"] as? JsonPrimitive)?.booleanOrNull ?: false,
            models = models,
        )
    }
    return BotDispatchPoolSnapshotUi(
        config = BotDispatchPoolConfigUi(enabledAgents = enabledAgents, allowedModels = allowedModels, defaultWorker = defaultWorker),
        agents = agents,
    )
}

internal fun parseBotScheduleRuns(arr: JsonArray?): List<BotScheduleRunUi> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { el ->
        val row = el as? JsonObject ?: return@mapNotNull null
        val runId = (row["runId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: return@mapNotNull null
        val status = (row["status"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it in setOf("running", "succeeded", "failed", "skipped_precheck", "missed") }
            ?: return@mapNotNull null
        val trigger = if ((row["trigger"] as? JsonPrimitive)?.contentOrNull == "manual") "manual" else "scheduled"
        BotScheduleRunUi(
            runId = runId,
            trigger = trigger,
            status = status,
            scheduledFor = (row["scheduledFor"] as? JsonPrimitive)?.longOrNull ?: 0L,
            startedAt = (row["startedAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
            finishedAt = (row["finishedAt"] as? JsonPrimitive)?.longOrNull,
            summary = (row["summary"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            itemId = (row["itemId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            sessionId = (row["sessionId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            exitCode = (row["exitCode"] as? JsonPrimitive)?.intOrNull,
        )
    }
}

internal fun parseBotSchedules(arr: JsonArray?): List<BotScheduleUi> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { el ->
        val row = el as? JsonObject ?: return@mapNotNull null
        val id = (row["id"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: return@mapNotNull null
        val name = (row["name"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: return@mapNotNull null
        val triggerKind = (row["triggerKind"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it == "once" || it == "recurring" }
            ?: "recurring"
        val preset = (row["preset"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf {
            it in setOf("hourly", "daily", "weekdays", "weekly", "once", "custom")
        } ?: if (triggerKind == "once") "once" else "custom"
        val actionKind = (row["actionKind"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf {
            it in setOf("foreman", "worker", "command")
        } ?: "foreman"
        BotScheduleUi(
            id = id,
            name = name,
            enabled = (row["enabled"] as? JsonPrimitive)?.booleanOrNull ?: true,
            triggerKind = triggerKind,
            expression = (row["expression"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            onceAt = (row["onceAt"] as? JsonPrimitive)?.longOrNull,
            timezone = (row["timezone"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                ?: java.util.TimeZone.getDefault().id,
            preset = preset,
            hour = (row["hour"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..23 },
            minute = (row["minute"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..59 },
            dayOfWeek = (row["dayOfWeek"] as? JsonPrimitive)?.intOrNull?.takeIf { it in 0..6 },
            deleteAfterRun = (row["deleteAfterRun"] as? JsonPrimitive)?.booleanOrNull ?: false,
            actionKind = actionKind,
            prompt = (row["prompt"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            command = (row["command"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            cwd = (row["cwd"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            agentKind = (row["agentKind"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            model = (row["model"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            thinking = (row["thinking"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            worktreeMode = (row["worktreeMode"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it == "isolated" || it == "existing" },
            readOnly = (row["readOnly"] as? JsonPrimitive)?.booleanOrNull ?: false,
            timeoutSeconds = (row["timeoutSeconds"] as? JsonPrimitive)?.intOrNull,
            notifyOnFailure = (row["notifyOnFailure"] as? JsonPrimitive)?.booleanOrNull ?: true,
            precheckCommand = (row["precheckCommand"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            precheckCwd = (row["precheckCwd"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            precheckTimeoutSeconds = (row["precheckTimeoutSeconds"] as? JsonPrimitive)?.intOrNull,
            missedRunGraceMinutes = (row["missedRunGraceMinutes"] as? JsonPrimitive)?.intOrNull,
            nextRunAt = (row["nextRunAt"] as? JsonPrimitive)?.longOrNull,
            lastRunAt = (row["lastRunAt"] as? JsonPrimitive)?.longOrNull,
            lastRunStatus = (row["lastRunStatus"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf {
                it in setOf("running", "succeeded", "failed", "skipped_precheck", "missed")
            },
            consecutiveFailures = (row["consecutiveFailures"] as? JsonPrimitive)?.intOrNull ?: 0,
            autoDisabledReason = (row["autoDisabledReason"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            recentRuns = parseBotScheduleRuns(row["recentRuns"] as? JsonArray),
            createdAt = (row["createdAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
            updatedAt = (row["updatedAt"] as? JsonPrimitive)?.longOrNull ?: 0L,
        )
    }
}

private fun resolveScheduleZoneId(timezone: String?): java.time.ZoneId =
    runCatching { timezone?.trim()?.takeIf { it.isNotEmpty() }?.let(java.time.ZoneId::of) }.getOrNull()
        ?: java.time.ZoneId.systemDefault()

internal fun formatBotScheduleTimestamp(
    epochMs: Long,
    timezone: String? = null,
    nowMs: Long = System.currentTimeMillis(),
): String {
    val zone = resolveScheduleZoneId(timezone)
    val target = java.time.Instant.ofEpochMilli(epochMs).atZone(zone)
    val now = java.time.Instant.ofEpochMilli(nowMs).atZone(zone)
    val pattern = if (target.year == now.year) "MM-dd HH:mm" else "yyyy-MM-dd HH:mm"
    return java.time.format.DateTimeFormatter.ofPattern(pattern, java.util.Locale.US).format(target)
}

internal fun formatBotScheduleCadence(
    schedule: BotScheduleUi,
    nowMs: Long = System.currentTimeMillis(),
): String {
    val hh = (schedule.hour ?: 9).coerceIn(0, 23)
    val mm = (schedule.minute ?: 0).coerceIn(0, 59)
    val hhmm = String.format(java.util.Locale.US, "%02d:%02d", hh, mm)
    val mmStr = String.format(java.util.Locale.US, "%02d", mm)
    if (schedule.triggerKind == "once" || schedule.preset == "once") {
        val ts = schedule.onceAt?.takeIf { it > 0L }?.let { formatBotScheduleTimestamp(it, schedule.timezone, nowMs) }
        return if (ts != null) L10n.tr("单次 {0}", ts) else L10n.tr("单次")
    }
    return when (schedule.preset) {
        "hourly" -> L10n.tr("每小时 :{0}", mmStr)
        "daily" -> L10n.tr("每天 {0}", hhmm)
        "weekdays" -> L10n.tr("工作日 {0}", hhmm)
        "weekly" -> when ((schedule.dayOfWeek ?: 1).coerceIn(0, 6)) {
            0 -> L10n.tr("每周日 {0}", hhmm)
            1 -> L10n.tr("每周一 {0}", hhmm)
            2 -> L10n.tr("每周二 {0}", hhmm)
            3 -> L10n.tr("每周三 {0}", hhmm)
            4 -> L10n.tr("每周四 {0}", hhmm)
            5 -> L10n.tr("每周五 {0}", hhmm)
            else -> L10n.tr("每周六 {0}", hhmm)
        }
        else -> schedule.expression?.replace("·", " ")?.trim()?.takeIf { it.isNotEmpty() } ?: L10n.tr("自定义 Cron")
    }
}

internal fun formatBotScheduleSummary(
    schedule: BotScheduleUi,
    nowMs: Long = System.currentTimeMillis(),
): String {
    val cadence = formatBotScheduleCadence(schedule, nowMs)
    val trailing = when {
        !schedule.enabled -> if (!schedule.autoDisabledReason.isNullOrBlank()) {
            L10n.tr("连续失败已自动暂停")
        } else {
            L10n.tr("已暂停")
        }
        schedule.nextRunAt != null && schedule.nextRunAt > 0L ->
            L10n.tr("下次运行 {0}", formatBotScheduleTimestamp(schedule.nextRunAt, schedule.timezone, nowMs))
        schedule.lastRunAt != null && schedule.lastRunAt > 0L ->
            L10n.tr("上次运行 {0}", formatBotScheduleTimestamp(schedule.lastRunAt, schedule.timezone, nowMs))
        else -> null
    }
    return listOfNotNull(cadence, trailing).joinToString("  ").replace("·", " ")
}

internal fun botScheduleStatusLabel(
    status: String?,
    enabled: Boolean = true,
    autoDisabledReason: String? = null,
): String? {
    if (!enabled && !autoDisabledReason.isNullOrBlank()) {
        return L10n.tr("连续失败已自动暂停")
    }
    return when (status) {
        "running" -> L10n.tr("运行中")
        "succeeded" -> L10n.tr("执行成功")
        "failed" -> L10n.tr("执行失败")
        "skipped_precheck" -> L10n.tr("前置跳过")
        "missed" -> L10n.tr("休眠错过")
        else -> null
    }
}

internal fun botSchedulePresetCronExpression(
    preset: String,
    hour: Int,
    minute: Int,
    dayOfWeek: Int = 1,
): String? {
    val h = hour.coerceIn(0, 23)
    val m = minute.coerceIn(0, 59)
    val dow = dayOfWeek.coerceIn(0, 6)
    return when (preset) {
        "hourly" -> "$m * * * *"
        "daily" -> "$m $h * * *"
        "weekdays" -> "$m $h * * 1-5"
        "weekly" -> "$m $h * * $dow"
        else -> null
    }
}

internal fun parseBotEngineOptions(arr: JsonArray?): List<BotEngineOptionUi> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        val kind = (o["kind"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: return@mapNotNull null
        val label = (o["label"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: botEngineDisplayName(kind)
        val ready = (o["ready"] as? JsonPrimitive)?.booleanOrNull ?: false
        val reason = (o["reason"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        BotEngineOptionUi(
            kind = kind,
            label = label,
            ready = ready,
            reason = reason,
        )
    }
}

private fun parseBotModelOptions(arr: JsonArray?): List<BotModelOptionUi> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        val id = o["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val provider = o["provider"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val modelId = o["modelId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val label = o["label"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: modelId
        val providerLabel = o["providerLabel"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: provider
        BotModelOptionUi(
            id = id,
            provider = provider,
            providerLabel = providerLabel,
            modelId = modelId,
            label = label,
        )
    }
}

private fun parseBotTemplates(arr: JsonArray?): List<BotTemplateUi> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        val id = o["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val name = o["name"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        BotTemplateUi(
            id = id,
            name = name,
            description = o["description"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            avatarColor = o["avatarColor"]?.jsonPrimitive?.contentOrNull ?: "#0F766E",
            avatarId = o["avatarId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            defaultSoul = o["defaultSoul"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        )
    }
}

internal fun parseBotAsyncDecisions(arr: JsonArray?): List<BotAsyncDecisionUi> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { el ->
        val row = el as? JsonObject ?: return@mapNotNull null
        val decisionId = row["decisionId"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: return@mapNotNull null
        val title = row["title"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            ?: return@mapNotNull null
        val options = (row["options"] as? JsonArray).orEmpty().mapNotNull { optEl ->
            val opt = optEl as? JsonObject ?: return@mapNotNull null
            val id = opt["id"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                ?: return@mapNotNull null
            val label = opt["label"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                ?: return@mapNotNull null
            BotAsyncDecisionOptionUi(
                id = id,
                label = label,
                description = opt["description"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
                recommended = opt["recommended"]?.jsonPrimitive?.booleanOrNull ?: false,
                tone = opt["tone"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            )
        }
        if (options.isEmpty()) return@mapNotNull null
        val mode = if (row["selectionMode"]?.jsonPrimitive?.contentOrNull == "multi") "multi" else "single"
        BotAsyncDecisionUi(
            decisionId = decisionId,
            title = title,
            prompt = row["prompt"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull?.trim().orEmpty(),
            options = options,
            selectionMode = mode,
            allowCustomInput = row["allowCustomInput"]?.jsonPrimitive?.booleanOrNull ?: true,
            defaultHint = row["defaultHint"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            relatedItemId = row["relatedItemId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            replaceKey = row["replaceKey"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() },
            createdAt = row["createdAt"]?.jsonPrimitive?.longOrNull ?: 0L,
            updatedAt = row["updatedAt"]?.jsonPrimitive?.longOrNull ?: 0L,
            expiresAt = row["expiresAt"]?.jsonPrimitive?.longOrNull,
        )
    }
}

internal fun parseBotSummaries(arr: JsonArray?): List<BotSummaryUi> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        val id = o["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val name = o["name"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        BotSummaryUi(
            id = id,
            name = name,
            specialty = o["specialty"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            avatarColor = o["avatarColor"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            avatarId = o["avatarId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            enabled = o["enabled"]?.jsonPrimitive?.booleanOrNull ?: true,
            status = o["status"]?.jsonPrimitive?.contentOrNull ?: "idle",
            runtimeId = o["runtimeId"]?.jsonPrimitive?.contentOrNull ?: (if (id == "default") "orbis-bot" else "orbis-bot:$id"),
            sessionId = o["sessionId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            homeDir = o["homeDir"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            runningCount = o["runningCount"]?.jsonPrimitive?.intOrNull ?: 0,
            needsYouCount = o["needsYouCount"]?.jsonPrimitive?.intOrNull ?: 0,
            asyncDecisionCount = o["asyncDecisionCount"]?.jsonPrimitive?.intOrNull ?: 0,
            isDefault = o["isDefault"]?.jsonPrimitive?.booleanOrNull ?: (id == "default"),
            decisionMode = decisionModeOf(o),
            projectDirs = (o["projectDirs"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.takeIf { p -> p.isString }?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) },
            engineKind = normalizeBotEngineKind((o["engineKind"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull),
            connectorCount = o["connectorCount"]?.jsonPrimitive?.intOrNull ?: 0,
        )
    }
}

internal fun parseBotConnectors(arr: JsonArray?): List<BotConnectorSummaryUi> {
    if (arr == null) return emptyList()
    return arr.mapNotNull { el ->
        val o = el as? JsonObject ?: return@mapNotNull null
        val id = o["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val kind = o["kind"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val accObj = o["access"] as? JsonObject
        fun strList(parent: JsonObject?, key: String): List<String> =
            (parent?.get(key) as? JsonArray).orEmpty().mapNotNull {
                (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
            }
        BotConnectorSummaryUi(
            id = id,
            kind = kind,
            label = o["label"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: kind,
            enabled = o["enabled"]?.jsonPrimitive?.booleanOrNull ?: true,
            status = o["status"]?.jsonPrimitive?.contentOrNull ?: "idle",
            statusMessage = o["statusMessage"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            howToAsk = o["howToAsk"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            hasSecrets = o["hasSecrets"]?.jsonPrimitive?.booleanOrNull ?: false,
            configuredSecretKeys = strList(o, "configuredSecretKeys"),
            config = (o["config"] as? JsonObject) ?: JsonObject(emptyMap()),
            access = BotConnectorAccessPolicyUi(
                ownerIds = strList(accObj, "ownerIds"),
                whoCanAsk = strList(accObj, "whoCanAsk"),
                allowedChatIds = strList(accObj, "allowedChatIds"),
                nonOwnerDecisionMode = accObj?.get("nonOwnerDecisionMode")?.jsonPrimitive?.contentOrNull ?: "manual",
            ),
        )
    }
}

internal fun parseBotConnectorTestResult(obj: JsonObject?): BotConnectorTestResultUi? {
    if (obj == null) return null
    val kind = obj["kind"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return null
    val ok = obj["ok"]?.jsonPrimitive?.booleanOrNull ?: return null
    return BotConnectorTestResultUi(
        connectorId = obj["connectorId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        kind = kind,
        ok = ok,
        latencyMs = obj["latencyMs"]?.jsonPrimitive?.intOrNull ?: 0,
        detail = obj["detail"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull.orEmpty(),
    )
}

internal fun isBotHomePath(path: String?, homeDir: String?): Boolean {
    val normHome = homeDir?.trim()?.trimEnd('/', '\\').orEmpty()
    if (normHome.isEmpty()) return false
    val normPath = path?.trim()?.trimEnd('/', '\\').orEmpty()
    if (normPath.isEmpty()) return false
    if (isWindowsWorkspacePath(normHome) && isWindowsWorkspacePath(normPath)) {
        val homeKey = workspaceDirectoryGroupKey(normHome)
        val pathKey = workspaceDirectoryGroupKey(normPath)
        val prefix = if (homeKey.endsWith("\\")) homeKey else "$homeKey\\"
        return pathKey == homeKey || pathKey.startsWith(prefix)
    }
    return normPath == normHome || normPath.startsWith("$normHome/") || normPath.startsWith("$normHome\\")
}

private fun hasAuthoritativeBotIdentity(snap: HostBotSnapshotUi): Boolean =
    !snap.runtimeId.isNullOrBlank() || !snap.sessionId.isNullOrBlank() ||
        snap.managedRuntimeIds.isNotEmpty() || snap.managedSessionIds.isNotEmpty()

internal fun isBotSummaryRuntime(runtime: RuntimeSummary, bot: BotSummaryUi): Boolean {
    if (runtime.runtimeId == "orbis-bot" || runtime.runtimeId.startsWith("orbis-bot:")) {
        return runtime.runtimeId == bot.runtimeId
    }
    if (!bot.runtimeId.startsWith("orbis-bot") && bot.runtimeId.isNotBlank() && runtime.runtimeId == bot.runtimeId) return true
    if (!bot.sessionId.isNullOrBlank() && runtime.sessionId == bot.sessionId) return true
    return false
}

internal fun canonicalBotRuntimeId(botId: String?): String {
    val normalized = botId?.trim().orEmpty()
    return if (normalized.isEmpty() || normalized == "default") "orbis-bot" else "orbis-bot:$normalized"
}

internal fun resolveEffectiveBotRuntime(
    runtimes: Map<String, RuntimeSummary>,
    snap: HostBotSnapshotUi?,
): RuntimeSummary? {
    if (snap == null || !snap.enabled) return null
    runtimes.values.firstOrNull { isBotMainRuntime(it, snap) }?.let { return it }
    val resolvedRid = snap.runtimeId?.takeIf(String::isNotBlank) ?: canonicalBotRuntimeId(snap.botId)
    val resolvedSid = snap.sessionId?.takeIf(String::isNotBlank) ?: resolvedRid
    return RuntimeSummary(
        runtimeId = resolvedRid,
        name = snap.name,
        cwd = snap.homeDir,
        status = snap.status,
        botRole = "foreman",
        sessionId = resolvedSid,
        agentKind = "pi",
        steerSupported = true,
        currentTurnConfigurationSupported = false,
        sessionGraphSync = true,
    )
}

internal const val BOT_OPEN_PREFIX = "host-bot-open:"
internal const val BOT_SCHEDULE_REQUEST_PREFIX = "bot-sched-"

private fun String.isTrackedBotRequest() = startsWith(BOT_OPEN_PREFIX) || startsWith("host-bot:")

internal fun JsonObject.isTrackedBotError(): Boolean {
    if ((this["type"] as? JsonPrimitive)?.contentOrNull != "protocol.error") return false
    val reqId = (this["requestId"] as? JsonPrimitive)?.contentOrNull ?: return false
    return reqId.isTrackedBotRequest() || reqId.startsWith(BOT_SCHEDULE_REQUEST_PREFIX) || reqId.startsWith(BOT_CONNECTOR_TEST_PREFIX)
}

// One receipt per submission. A null failure is reserved for a matching positive acknowledgement.
class BotConnectorSave internal constructor(val requestId: String) {
    private val failure = CompletableDeferred<String?>()
    internal suspend fun awaitFailure(): String? = failure.await()
    internal fun settle(error: String?) { failure.complete(error) }
}

// Mutate only inside HostConnection.updateState, alongside the corresponding busy/error change.
internal class HostBotRequests {
    var pendingId: String? = null
        private set
    private var opening: BotOpening? = null
    private var connectorSave: BotConnectorSave? = null
    // A read cannot take ownership of an open/configuration request or its busy flag.
    private var initialReadId: String? = null

    fun beginInitialRead(id: String): Boolean {
        if (initialReadId != null) return false
        initialReadId = id
        return true
    }

    fun cancelInitialRead() { initialReadId = null }

    fun failInitialRead(state: RemoteState, id: String, error: String): RemoteState {
        if (id != initialReadId) return state
        cancelInitialRead()
        return if (state.botSnapshot == null) state.copy(botError = error) else state
    }

    fun beginConnectorSave(state: RemoteState, save: BotConnectorSave): RemoteState {
        val next = begin(state, save.requestId)
        connectorSave = save
        return next
    }

    fun begin(state: RemoteState, id: String, wake: BotOpening? = null): RemoteState {
        clearOperation()
        pendingId = id
        opening = wake
        return state.copy(botBusy = true, botError = null)
    }

    fun reset() {
        cancelInitialRead()
        clearOperation()
    }

    private fun clearOperation(error: String? = null) {
        connectorSave?.settle(error ?: L10n.tr("操作未完成，请稍后重试"))
        connectorSave = null
        pendingId = null
        opening = null
    }

    fun finish(state: RemoteState, id: String, error: String? = null): RemoteState {
        if (id != pendingId) return state
        clearOperation(error)
        return state.copy(botBusy = false, botError = error)
    }

    fun select(state: RemoteState, target: String): OptimisticBotSelection {
        // Invalidate the request itself. Comparing only botId on receipt fails for A → B → A.
        val abandoned = opening?.takeIf { it.botId != target }
        val base = if (abandoned == null) state else finish(state, abandoned.requestId)
        return projectOptimisticBotSelection(base, target)
    }

    fun receive(
        state: RemoteState, message: JsonObject, selectedBotId: String, defaultError: String,
        onOpenResult: (BotOpening) -> Unit,
    ): HostBotWireReduction? {
        if (initialReadId != null && message.isTrackedBotError() && !message.hasUnsupportedProtocolVersion()) {
            val id = message.getValue("requestId").jsonPrimitive.content
            if (id == initialReadId) {
                val error = (message["message"] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank) ?: defaultError
                return HostBotWireReduction(failInitialRead(state, id, error), pendingId, null, false)
            }
        }
        val step = reduceHostBotWireMessage(state, message, pendingId, defaultError, selectedBotId) ?: return null
        if (step.nextState.botSnapshot != null) cancelInitialRead()
        val wake = opening
        if (wake != null && step.nextSelectedBotId != null && step.nextSelectedBotId != wake.botId) {
            // A fleet snapshot can also replace a Bot that no longer exists.
            return step.copy(nextState = finish(step.nextState, wake.requestId), nextPendingReqId = null)
        }
        if (pendingId != null && step.nextPendingReqId == null) {
            val save = connectorSave
            if (save != null && message["requestId"]?.jsonPrimitive?.contentOrNull == save.requestId) {
                val status = message["status"]?.jsonPrimitive?.contentOrNull
                val saved = message["type"]?.jsonPrimitive?.contentOrNull == "host.bot.result" &&
                    (status == "applied" || status == "unchanged")
                save.settle(if (saved) null else step.nextState.botError ?: L10n.tr("保存 Bot 设置失败"))
                connectorSave = null
            }
            clearOperation()
            if (wake != null && wake.botId == selectedBotId && !message.isTrackedBotError()) onOpenResult(wake)
        }
        return step
    }
}

internal data class BotOpening(val requestId: String, val botId: String, val draft: String?) {
    fun accepts(result: JsonObject, current: String): Boolean {
        if (draft == null || draft != current || (result["requestId"] as? JsonPrimitive)?.contentOrNull != requestId ||
            (result["status"] as? JsonPrimitive)?.contentOrNull != "applied") return false
        val snapshot = result["snapshot"] as? JsonObject ?: return false
        val activated = result["activated"] as? JsonObject ?: return false
        val id = (snapshot["botId"] as? JsonPrimitive)?.contentOrNull ?: "default"
        val runtimeId = (snapshot["runtimeId"] as? JsonPrimitive)?.contentOrNull ?: canonicalBotRuntimeId(id)
        return botId == id && (activated["runtimeId"] as? JsonPrimitive)?.contentOrNull == runtimeId
    }
}

// host.bot can install a provisional foreman without runtime.online. Re-read
// after an engine change even though the Bot keeps both routing identifiers.
internal fun RemoteState.botControlsRefreshTarget(previous: RemoteState): String? {
    val snap = botSnapshot?.takeIf { it.enabled } ?: return null
    val id = snap.runtimeId?.takeIf(String::isNotBlank) ?: canonicalBotRuntimeId(snap.botId)
    val session = snap.sessionId?.takeIf(String::isNotBlank) ?: id
    if (runtimes[id]?.sessionId != session) return null
    val old = previous.botSnapshot
    return id.takeIf { old == null || !old.enabled || old.botId != snap.botId || old.engineKind != snap.engineKind ||
        previous.runtimes[id]?.sessionId != session || old.runtimeId != snap.runtimeId || old.sessionId != snap.sessionId }
}

/** Only the selected Bot's own runtime may dispatch commands from the embedded composer. */
internal fun RemoteState.ownsBotComposer(runtimeId: String, sessionId: String?): Boolean {
    val actual = runtimes[runtimeId] ?: return false
    return supportsHostBot && sessionId != null && selectedRuntimeId == runtimeId && actual.sessionId == sessionId &&
        isBotMainRuntime(actual, botSnapshot)
}

// Bot engine switches keep both routing IDs. Key the editor and its delayed
// callback by the same immutable permission snapshot, not just the composer.
internal data class BotPermissionTarget(
    val hostId: String,
    val botId: String,
    val runtimeId: String,
    val sessionId: String,
    val engineKind: String,
    val modelEpoch: String?,
    val revision: Long?,
    val management: RuntimePermissionManagement,
)

internal fun RemoteState.botPermissionTarget(runtimeId: String, sessionId: String?): BotPermissionTarget? {
    if (sessionId == null || !ownsBotComposer(runtimeId, sessionId)) return null
    val snapshot = botSnapshot ?: return null
    val runtime = runtimes[runtimeId] ?: return null
    if (runtime.domainAvailability["permissions"] != "ready") return null
    val permissions = agentStateSnapshots["agent|${runtime.agentKind.orEmpty()}|$sessionId"]?.domains?.get("permissions")
    return BotPermissionTarget(hostId ?: return null, snapshot.botId, runtimeId, sessionId, snapshot.engineKind,
        permissions?.modelEpoch, permissions?.revision, runtime.permissionManagement ?: return null)
}

internal fun RemoteState.canApplyBotPermissions(target: BotPermissionTarget): Boolean =
    e2eReady && !botBusy && botPermissionTarget(target.runtimeId, target.sessionId) == target

internal fun isBotMainRuntime(runtime: RuntimeSummary, snap: HostBotSnapshotUi?): Boolean {
    if (snap == null || !snap.enabled) return false
    val expectedRid = snap.runtimeId?.takeIf(String::isNotBlank) ?: canonicalBotRuntimeId(snap.botId)
    if (runtime.runtimeId == expectedRid) return true
    if (!snap.sessionId.isNullOrBlank() && runtime.sessionId == snap.sessionId) return true
    return false
}

internal fun isAnyBotMainRuntime(runtime: RuntimeSummary, snap: HostBotSnapshotUi?): Boolean {
    if (runtime.botRole == "foreman") return true
    if (runtime.runtimeId == "orbis-bot" || runtime.runtimeId.startsWith("orbis-bot:")) return true
    if (isBotMainRuntime(runtime, snap)) return true
    if (snap != null && snap.bots.any { bot ->
            (bot.runtimeId.isNotBlank() && runtime.runtimeId == bot.runtimeId) ||
                (!bot.sessionId.isNullOrBlank() && runtime.sessionId == bot.sessionId)
        }
    ) return true
    return false
}

private fun isExposedExternalMcpWorker(runtime: RuntimeSummary, snap: HostBotSnapshotUi?): Boolean {
    if (snap == null || snap.enabled) return false
    val sid = runtime.sessionId
    val dirSid = runtime.directorySessionId
    return snap.items.any { item ->
        item.isGeminiMcp && !item.isWatched && (
            item.runtimeId == runtime.runtimeId ||
                (!sid.isNullOrBlank() && item.sessionId == sid) ||
                (!dirSid.isNullOrBlank() && item.sessionId == dirSid)
        )
    }
}

private fun isExposedExternalMcpSession(sessionId: String?, snap: HostBotSnapshotUi?): Boolean {
    if (snap == null || snap.enabled || sessionId.isNullOrBlank()) return false
    val rawTail = sessionId.substringAfter("codex-history:", sessionId)
    return snap.items.any { item ->
        item.isGeminiMcp && !item.isWatched && (
            item.sessionId == sessionId ||
                (rawTail != sessionId && item.sessionId == rawTail)
        )
    }
}

internal fun isBotOwnedRuntime(runtime: RuntimeSummary, snap: HostBotSnapshotUi?): Boolean {
    if (runtime.botRole == "foreman") return true
    if (isExposedExternalMcpWorker(runtime, snap)) return false
    if (runtime.botRole == "worker") return true
    if (runtime.botRole == "user") return false
    if (isAnyBotMainRuntime(runtime, snap)) return true
    if (snap == null) return false
    if (runtime.runtimeId == snap.runtimeId || runtime.runtimeId in snap.managedRuntimeIds) return true
    val sid = runtime.sessionId
    val dirSid = runtime.directorySessionId
    if (!sid.isNullOrBlank() && (sid == snap.sessionId || sid in snap.managedSessionIds)) return true
    if (!dirSid.isNullOrBlank() && (dirSid == snap.sessionId || dirSid in snap.managedSessionIds)) return true
    if (snap.bots.any { bot ->
            (bot.runtimeId.isNotBlank() && runtime.runtimeId == bot.runtimeId) ||
                (!sid.isNullOrBlank() && sid == bot.sessionId) ||
                (!dirSid.isNullOrBlank() && dirSid == bot.sessionId)
        }
    ) return true
    if (snap.items.any { item ->
            !item.isWatched && (
                item.runtimeId == runtime.runtimeId ||
                    (!sid.isNullOrBlank() && item.sessionId == sid) ||
                    (!dirSid.isNullOrBlank() && item.sessionId == dirSid)
            )
        }
    ) return true
    return false
}

internal fun isBotOwnedSession(sessionId: String?, cwd: String?, snap: HostBotSnapshotUi?): Boolean {
    @Suppress("UNUSED_PARAMETER") val ignoredCwd = cwd
    if (!sessionId.isNullOrBlank() && (sessionId == "orbis-bot" || sessionId.startsWith("orbis-bot:"))) return true
    if (isExposedExternalMcpSession(sessionId, snap)) return false
    if (snap == null) return false
    if (!sessionId.isNullOrBlank()) {
        if (sessionId == snap.sessionId || sessionId in snap.managedSessionIds) return true
        if (snap.bots.any { it.sessionId == sessionId || it.runtimeId == sessionId }) return true
        val rawTail = sessionId.substringAfter("codex-history:", sessionId)
        if (rawTail != sessionId && (rawTail == snap.sessionId || rawTail in snap.managedSessionIds || snap.bots.any { it.sessionId == rawTail })) return true
        if (snap.items.any { !it.isWatched && (it.sessionId == sessionId || (rawTail != sessionId && it.sessionId == rawTail)) }) return true
    }
    return false
}

internal fun botTabBadgeTone(snap: HostBotSnapshotUi?): String? {
    if (snap == null || !snap.enabled) return null
    val board = snap.workbench
    if (board.personalCount > 0 || (board.needsYouCount == 0 && (snap.needsYouCount > 0 || snap.status == "needs_you"))) return "warning"
    if (snap.runningCount > 0 || snap.status == "running") return "running"
    return null
}

internal fun buildHostBotReadPayload(v: Int, reqId: String = "bot-${UUID.randomUUID()}", botId: String? = null): JsonObject =
    buildJsonObject { put("type", "host.bot.read"); put("protocolVersion", v); put("requestId", reqId); if (!botId.isNullOrBlank()) put("botId", botId) }
internal fun buildHostBotCreatePayload(
    v: Int,
    reqId: String = "bot-create-${UUID.randomUUID()}",
    name: String? = null,
    templateId: String? = null,
    soul: String? = null,
    avatarColor: String? = null,
    avatarId: String? = null,
    projectDirs: List<String>? = null,
    engineKind: String? = null,
): JsonObject =
    buildJsonObject {
        put("type", "host.bot.create"); put("protocolVersion", v); put("requestId", reqId)
        if (!name.isNullOrBlank()) put("name", name.trim())
        if (!templateId.isNullOrBlank()) put("templateId", templateId.trim())
        if (!soul.isNullOrBlank()) put("soul", soul)
        if (!avatarColor.isNullOrBlank()) put("avatarColor", avatarColor.trim())
        if (!avatarId.isNullOrBlank()) put("avatarId", avatarId.trim())
        if (!engineKind.isNullOrBlank()) put("engineKind", engineKind.trim())
        if (projectDirs != null) {
            val cleaned = projectDirs.map { it.trim() }.filter { it.isNotEmpty() }
            if (cleaned.isNotEmpty()) put("projectDirs", JsonArray(cleaned.map(::JsonPrimitive)))
        }
    }
internal fun buildHostBotDeletePayload(v: Int, reqId: String = "bot-del-${UUID.randomUUID()}", botId: String): JsonObject =
    buildJsonObject { put("type", "host.bot.delete"); put("protocolVersion", v); put("requestId", reqId); put("botId", botId) }
internal fun buildHostBotOpenPayload(v: Int, reqId: String = "bot-open-${UUID.randomUUID()}", prompt: String? = null, botId: String? = null): JsonObject =
    buildJsonObject { put("type", "host.bot.open"); put("protocolVersion", v); put("requestId", reqId); if (!botId.isNullOrBlank()) put("botId", botId); if (!prompt.isNullOrBlank()) put("prompt", prompt) }
internal fun buildHostBotConfigurePayload(
    v: Int, rev: Int, reqId: String,
    soul: String? = null, memory: String? = null,
    allowApprovalDelegation: Boolean? = null, autoTidyUp: Boolean? = null,
    lookAroundEnabled: Boolean? = null, lookAroundIntervalMinutes: Int? = null,
    modelId: String? = null, thinkingLevel: String? = null, avatarId: String? = null,
    projectDirs: List<String>? = null, botId: String? = null,
    codexWorkerPermissions: Map<String, String>? = null,
    decisionMode: String? = null,
    memoryTopics: List<HostBotMemoryTopicPatch>? = null,
    engineKind: String? = null,
    dispatchPool: BotDispatchPoolConfigUi? = null,
): JsonObject = buildJsonObject {
    if (!botId.isNullOrBlank()) put("botId", botId)
    if (codexWorkerPermissions != null) put("codexWorkerPermissions", buildJsonObject {
        codexWorkerPermissions.forEach { (id, value) -> if (value.isNotEmpty()) put(id, value) }
    })
    put("type", "host.bot.configure"); put("protocolVersion", v); put("requestId", reqId); put("expectedRevision", rev)
    if (soul != null) put("soul", soul)
    if (memory != null) put("memory", memory)
    if (!memoryTopics.isNullOrEmpty()) {
        put("memoryTopics", JsonArray(memoryTopics.map { patch ->
            buildJsonObject {
                put("topic", patch.topic)
                if (patch.content == null) put("content", JsonNull) else put("content", patch.content)
            }
        }))
    }
    if (decisionMode in setOf("manual", "smart", "full")) put("decisionMode", decisionMode)
    if (allowApprovalDelegation != null) put("allowApprovalDelegation", allowApprovalDelegation)
    if (autoTidyUp != null) put("autoTidyUp", autoTidyUp)
    if (lookAroundEnabled != null) put("lookAroundEnabled", lookAroundEnabled)
    if (lookAroundIntervalMinutes != null) put("lookAroundIntervalMinutes", lookAroundIntervalMinutes)
    if (modelId == BOT_MODEL_AUTO_SENTINEL) put("modelId", JsonNull)
    else if (!modelId.isNullOrBlank()) put("modelId", modelId)
    if (!engineKind.isNullOrBlank()) put("engineKind", engineKind.trim())
    if (thinkingLevel != null) put("thinkingLevel", thinkingLevel)
    if (!avatarId.isNullOrBlank()) put("avatarId", avatarId)
    if (projectDirs != null) {
        val cleaned = projectDirs.map { it.trim() }.filter { it.isNotEmpty() }
        put("projectDirs", JsonArray(cleaned.map(::JsonPrimitive)))
    }
    if (dispatchPool != null) {
        put("dispatchPool", buildJsonObject {
            if (dispatchPool.enabledAgents != null) {
                put("enabledAgents", JsonArray(dispatchPool.enabledAgents.map(::JsonPrimitive)))
            } else {
                put("enabledAgents", JsonNull)
            }
            if (!dispatchPool.allowedModels.isNullOrEmpty()) {
                put("allowedModels", buildJsonObject {
                    dispatchPool.allowedModels.forEach { (k, list) ->
                        put(k, JsonArray(list.map(::JsonPrimitive)))
                    }
                })
            } else {
                put("allowedModels", JsonNull)
            }
            val dw = dispatchPool.defaultWorker
            if (dw != null && dw.agentKind.isNotBlank()) {
                put("defaultWorker", buildJsonObject {
                    put("agentKind", dw.agentKind)
                    if (!dw.model.isNullOrBlank()) put("model", dw.model)
                    if (!dw.thinking.isNullOrBlank()) put("thinking", dw.thinking)
                })
            } else {
                put("defaultWorker", JsonNull)
            }
        })
    }
}
internal fun buildHostBotResetPayload(v: Int, reqId: String = "bot-rst-${UUID.randomUUID()}", botId: String? = null): JsonObject =
    buildJsonObject { put("type", "host.bot.reset"); put("protocolVersion", v); put("requestId", reqId); if (!botId.isNullOrBlank()) put("botId", botId) }
internal fun buildHostBotDismissPayload(
    v: Int,
    reqId: String = "bot-dis-${UUID.randomUUID()}",
    itemId: String? = null,
    clearCompleted: Boolean? = null,
    botId: String? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.item.dismiss")
    if (!botId.isNullOrBlank()) put("botId", botId)
    put("protocolVersion", v)
    put("requestId", reqId)
    if (!itemId.isNullOrBlank()) put("itemId", itemId)
    if (clearCompleted != null) put("clearCompleted", clearCompleted)
}

internal fun buildHostBotWatchPayload(v: Int, reqId: String, runtimeId: String, watch: Boolean, botId: String? = null): JsonObject =
    buildJsonObject {
        put("type", "host.bot.watch")
        if (!botId.isNullOrBlank()) put("botId", botId)
        put("protocolVersion", v)
        put("requestId", reqId)
        put("runtimeId", runtimeId)
        put("watch", watch)
    }

internal fun buildHostBotRespondPayload(
    v: Int, reqId: String, itemId: String, actionRequestId: String,
    decision: String, optionId: String? = null, note: String? = null,
    botId: String? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.respond")
    if (!botId.isNullOrBlank()) put("botId", botId)
    put("protocolVersion", v)
    put("requestId", reqId)
    put("itemId", itemId)
    put("actionRequestId", actionRequestId)
    put("decision", decision)
    if (!optionId.isNullOrBlank()) put("optionId", optionId)
    if (!note.isNullOrBlank()) put("note", note)
}

internal fun buildHostBotDecisionRespondPayload(
    v: Int,
    reqId: String,
    decisionId: String,
    action: String,
    optionIds: List<String>? = null,
    note: String? = null,
    botId: String? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.decision.respond")
    if (!botId.isNullOrBlank()) put("botId", botId)
    put("protocolVersion", v)
    put("requestId", reqId)
    put("decisionId", decisionId)
    put("action", action)
    val cleanedIds = optionIds?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty()
    if (cleanedIds.isNotEmpty()) put("optionIds", JsonArray(cleanedIds.map(::JsonPrimitive)))
    val trimmedNote = note?.trim().orEmpty()
    if (trimmedNote.isNotEmpty()) put("note", trimmedNote)
}

internal fun buildHostBotControlPayload(
    v: Int, reqId: String, action: String,
    itemId: String? = null, groupId: String? = null, nodeId: String? = null,
    memoryEntry: String? = null, force: Boolean? = null,
    botId: String? = null, agentKind: String? = null,
    targets: Set<WorkbenchCloseTarget>? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.control")
    if (!botId.isNullOrBlank()) put("botId", botId)
    put("protocolVersion", v)
    put("requestId", reqId)
    put("action", action)
    if (!itemId.isNullOrBlank()) put("itemId", itemId)
    if (!groupId.isNullOrBlank()) put("groupId", groupId)
    if (!nodeId.isNullOrBlank()) put("nodeId", nodeId)
    if (!agentKind.isNullOrBlank()) put("agentKind", agentKind)
    if (!memoryEntry.isNullOrBlank()) put("memoryEntry", memoryEntry)
    if (force != null) put("force", force)
    if (targets != null) putJsonArray("targets") {
        for (target in targets) addJsonObject {
            put("itemId", target.itemId)
            put("kind", target.kind.name.lowercase())
            target.runtimeId?.let { put("runtimeId", it) }
            target.sessionId?.let { put("sessionId", it) }
        }
    }
}

internal fun RemoteState.clearConnectorTest() = copy(connectorTestRequestId = null, connectorTestResult = null)

internal fun RemoteState.failConnectorTest(id: String, detail: String): RemoteState =
    if (connectorTestRequestId != id) this else copy(
        connectorTestRequestId = null,
        connectorTestResult = BotConnectorTestResultUi(kind = "unknown", ok = false, latencyMs = 0, detail = detail),
    )

internal const val BOT_CONNECTOR_TEST_PREFIX = "host-bot-conn-test:"

internal fun buildHostBotConnectorUpsertPayload(
    v: Int,
    reqId: String,
    expectedRevision: Int,
    config: JsonObject,
    connectorId: String? = null,
    label: String? = null,
    enabled: Boolean? = null,
    access: BotConnectorAccessPolicyUi? = null,
    secrets: Map<String, String?>? = null,
    rotateSigningSecret: Boolean = false,
    botId: String? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.connector.upsert")
    put("protocolVersion", v)
    put("requestId", reqId)
    if (!botId.isNullOrBlank()) put("botId", botId)
    put("expectedRevision", expectedRevision)
    if (!connectorId.isNullOrBlank()) put("connectorId", connectorId)
    if (!label.isNullOrBlank()) put("label", label.trim())
    if (enabled != null) put("enabled", enabled)
    put("config", config)
    if (access != null) {
        putJsonObject("access") {
            if (access.ownerIds.isNotEmpty()) put("ownerIds", JsonArray(access.ownerIds.map(::JsonPrimitive)))
            if (access.whoCanAsk.isNotEmpty()) put("whoCanAsk", JsonArray(access.whoCanAsk.map(::JsonPrimitive)))
            if (access.allowedChatIds.isNotEmpty()) put("allowedChatIds", JsonArray(access.allowedChatIds.map(::JsonPrimitive)))
            put("nonOwnerDecisionMode", access.nonOwnerDecisionMode)
        }
    }
    val nonEmptySecrets = secrets?.filterValues { it == null || it.isNotBlank() }.orEmpty()
    if (nonEmptySecrets.isNotEmpty()) {
        putJsonObject("secrets") {
            for ((k, value) in nonEmptySecrets) {
                if (value == null) put(k, JsonNull) else put(k, value)
            }
        }
    }
    if (rotateSigningSecret) put("rotateSigningSecret", true)
}

internal fun buildHostBotConnectorRemovePayload(
    v: Int,
    reqId: String,
    expectedRevision: Int,
    connectorId: String,
    botId: String? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.connector.remove")
    put("protocolVersion", v)
    put("requestId", reqId)
    if (!botId.isNullOrBlank()) put("botId", botId)
    put("expectedRevision", expectedRevision)
    put("connectorId", connectorId)
}

internal fun buildHostBotConnectorTestPayload(
    v: Int,
    reqId: String,
    connectorId: String? = null,
    config: JsonObject? = null,
    secrets: Map<String, String?>? = null,
    botId: String? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.connector.test")
    put("protocolVersion", v)
    put("requestId", reqId)
    if (!botId.isNullOrBlank()) put("botId", botId)
    if (!connectorId.isNullOrBlank()) put("connectorId", connectorId)
    if (config != null) put("config", config)
    val nonEmptySecrets = secrets?.filterValues { it == null || it.isNotBlank() }.orEmpty()
    if (nonEmptySecrets.isNotEmpty()) {
        putJsonObject("secrets") {
            for ((k, value) in nonEmptySecrets) {
                if (value == null) put(k, JsonNull) else put(k, value)
            }
        }
    }
}

internal fun buildBotScheduleUpsertJson(draft: BotScheduleUpsertDraft): JsonObject = buildJsonObject {
    fun JsonObjectBuilder.putNullableText(key: String, raw: String?) {
        if (raw == null) return
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) put(key, JsonNull) else put(key, trimmed)
    }
    draft.id?.trim()?.takeIf { it.isNotEmpty() }?.let { put("id", it) }
    put("name", draft.name.trim().take(128))
    draft.enabled?.let { put("enabled", it) }
    val normalizedTrigger = if (draft.triggerKind == "once") "once" else "recurring"
    put("triggerKind", normalizedTrigger)
    if (normalizedTrigger == "once") {
        if (draft.expression != null || draft.id != null) put("expression", JsonNull)
        if (draft.onceAt != null) put("onceAt", draft.onceAt)
    } else {
        putNullableText("expression", draft.expression)
        if (draft.onceAt != null) put("onceAt", draft.onceAt)
        else if (draft.id != null) put("onceAt", JsonNull)
    }
    draft.timezone?.trim()?.takeIf { it.isNotEmpty() }?.let { put("timezone", it.take(64)) }
    draft.preset?.trim()?.takeIf { it in setOf("hourly", "daily", "weekdays", "weekly", "once", "custom") }?.let { put("preset", it) }
    draft.hour?.takeIf { it in 0..23 }?.let { put("hour", it) }
    draft.minute?.takeIf { it in 0..59 }?.let { put("minute", it) }
    draft.dayOfWeek?.takeIf { it in 0..6 }?.let { put("dayOfWeek", it) }
    draft.deleteAfterRun?.let { put("deleteAfterRun", it) }
    val normalizedAction = draft.actionKind.takeIf { it in setOf("foreman", "worker", "command") } ?: "foreman"
    put("actionKind", normalizedAction)
    putNullableText("prompt", draft.prompt)
    putNullableText("command", draft.command)
    putNullableText("cwd", draft.cwd)
    putNullableText("agentKind", draft.agentKind)
    putNullableText("model", draft.model)
    putNullableText("thinking", draft.thinking)
    draft.worktreeMode?.takeIf { it == "isolated" || it == "existing" }?.let { put("worktreeMode", it) }
    draft.readOnly?.let { put("readOnly", it) }
    draft.timeoutSeconds?.takeIf { it in 5..3600 }?.let { put("timeoutSeconds", it) }
    draft.notifyOnFailure?.let { put("notifyOnFailure", it) }
    putNullableText("precheckCommand", draft.precheckCommand)
    putNullableText("precheckCwd", draft.precheckCwd)
    draft.precheckTimeoutSeconds?.takeIf { it in 5..300 }?.let { put("precheckTimeoutSeconds", it) }
    draft.missedRunGraceMinutes?.takeIf { it in 5..1440 }?.let { put("missedRunGraceMinutes", it) }
}

internal fun buildBotScheduleControlPayload(
    v: Int = PROTOCOL_VERSION,
    reqId: String = "$BOT_SCHEDULE_REQUEST_PREFIX${UUID.randomUUID()}",
    action: String,
    botId: String? = null,
    scheduleId: String? = null,
    enabled: Boolean? = null,
    schedule: BotScheduleUpsertDraft? = null,
): JsonObject = buildJsonObject {
    put("type", "host.bot.control")
    if (!botId.isNullOrBlank()) put("botId", botId.trim())
    put("protocolVersion", v)
    put("requestId", reqId)
    put("action", action)
    when (action) {
        "upsert_schedule" -> {
            val target = requireNotNull(schedule) { "upsert_schedule requires schedule draft" }
            put("schedule", buildBotScheduleUpsertJson(target))
        }
        "toggle_schedule" -> {
            val id = requireNotNull(scheduleId?.trim()?.takeIf { it.isNotEmpty() }) { "toggle_schedule requires scheduleId" }
            val nextEnabled = requireNotNull(enabled) { "toggle_schedule requires enabled" }
            put("scheduleId", id)
            put("enabled", nextEnabled)
        }
        "delete_schedule", "run_schedule_now" -> {
            val id = requireNotNull(scheduleId?.trim()?.takeIf { it.isNotEmpty() }) { "$action requires scheduleId" }
            put("scheduleId", id)
        }
        else -> throw IllegalArgumentException("Unsupported bot schedule control action: $action")
    }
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

internal fun isSelectedAnyBotMainRuntime(
    selectedRuntimeId: String?,
    activeBotRuntimeId: String?,
    runtimes: Map<String, RuntimeSummary> = emptyMap(),
    botSnapshot: HostBotSnapshotUi? = null,
): Boolean {
    if (selectedRuntimeId.isNullOrBlank()) return false
    if (selectedRuntimeId == activeBotRuntimeId) return true
    if (selectedRuntimeId == "orbis-bot" || selectedRuntimeId.startsWith("orbis-bot:")) return true
    if (botSnapshot?.bots?.any { !it.runtimeId.startsWith("orbis-bot") && it.runtimeId == selectedRuntimeId } == true) return true
    val rt = runtimes[selectedRuntimeId] ?: return false
    return isAnyBotMainRuntime(rt, botSnapshot)
}

internal fun shouldPresentChatOverlay(
    selectedRuntimeId: String?,
    isEmbeddedBotChat: Boolean,
    activeBotRuntimeId: String?,
    runtimes: Map<String, RuntimeSummary>,
    botSnapshot: HostBotSnapshotUi?,
): Boolean {
    if (selectedRuntimeId == null || isEmbeddedBotChat) return false
    if (isSelectedAnyBotMainRuntime(selectedRuntimeId, activeBotRuntimeId, runtimes, botSnapshot)) return false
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
    isSelectedAnyBotMain: Boolean = isSelectedBotMain,
): BotTabSelectionAction {
    if (!isBotTab) {
        if (isSelectedAnyBotMain) {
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
    if (activeBotRuntimeId == null && (isSelectedAnyBotMain || selectedOfflineSessionId != null)) {
        return BotTabSelectionAction(
            selectRuntimeId = null,
            applyRuntimeSelection = isSelectedAnyBotMain,
            clearOfflineSession = selectedOfflineSessionId != null,
        )
    }
    return BotTabSelectionAction(selectRuntimeId = null, applyRuntimeSelection = false, clearOfflineSession = false)
}

internal fun shouldRetainBotWorkerOverlay(
    viewingBotWorkerOverlay: Boolean,
    isBotTab: Boolean,
    activeBotRuntimeId: String?,
    selectedRuntimeId: String?,
    selectedOfflineSessionId: String?,
    hasPendingSessionActivation: Boolean = false,
): Boolean {
    if (!viewingBotWorkerOverlay || !isBotTab) return false
    if (hasPendingSessionActivation) return true
    if (selectedRuntimeId == null && selectedOfflineSessionId == null) return false
    if (selectedRuntimeId != null && selectedRuntimeId == activeBotRuntimeId) return false
    return true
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

internal data class OptimisticBotSelection(
    val nextState: RemoteState,
    val targetRuntimeId: String?,
)

/**
 * Projects an immediate 0ms optimistic HostBotSnapshotUi + provisional runtime when switching bots,
 * preventing ChatScreen teardown -> coldShell flash -> bounce-back while host.bot.read is in flight.
 */
internal fun projectOptimisticBotSelection(
    current: RemoteState,
    targetBotId: String,
): OptimisticBotSelection {
    val target = targetBotId.trim().ifEmpty { "default" }
    val curSnap = current.botSnapshot ?: return OptimisticBotSelection(current, null)
    val targetSummary = curSnap.bots.firstOrNull { it.id == target }
    val cached = current.botSnapshotsById[target]
    if (targetSummary == null && cached == null) {
        return OptimisticBotSelection(current, null)
    }

    val defaultRid = if (target == "default") "orbis-bot" else "orbis-bot:$target"
    val resolvedRid = targetSummary?.runtimeId?.takeIf { it.isNotBlank() }
        ?: cached?.runtimeId?.takeIf { it.isNotBlank() }
        ?: defaultRid
    val resolvedSid = targetSummary?.sessionId?.takeIf { it.isNotBlank() }
        ?: cached?.sessionId?.takeIf { it.isNotBlank() }
        ?: resolvedRid
    val base = cached ?: curSnap.copy(
        revision = 0,
        soul = "",
        memory = "",
        memoryTopics = emptyList(),
        modelId = null,
        modelLabel = null,
        modelReady = true,
        thinkingLevel = "medium",
        codexWorkerPermissionSettings = emptyList(),
        dispatchPool = null,
        items = emptyList(),
        settledRecords = emptyList(),
        collabGroups = emptyList(),
        asyncDecisions = emptyList(),
        connectors = emptyList(),
        schedules = emptyList(),
        deskDigest = null,
    )
    val optimisticSnap = base.copy(
        botId = target,
        isDefault = targetSummary?.isDefault ?: (target == "default"),
        name = targetSummary?.name?.takeIf { it.isNotBlank() } ?: cached?.name ?: curSnap.name,
        specialty = targetSummary?.specialty ?: cached?.specialty,
        avatarColor = targetSummary?.avatarColor ?: cached?.avatarColor,
        avatarId = targetSummary?.avatarId ?: cached?.avatarId,
        enabled = targetSummary?.enabled ?: cached?.enabled ?: true,
        status = targetSummary?.status ?: cached?.status ?: "idle",
        runtimeId = resolvedRid,
        sessionId = resolvedSid,
        homeDir = targetSummary?.homeDir?.takeIf { it.isNotBlank() } ?: cached?.homeDir ?: curSnap.homeDir,
        runningCount = targetSummary?.runningCount ?: cached?.runningCount ?: 0,
        needsYouCount = targetSummary?.needsYouCount ?: cached?.needsYouCount ?: 0,
        bots = curSnap.bots,
        templates = if (curSnap.templates.isNotEmpty()) curSnap.templates else base.templates,
        hasProjectDirs = false, // Wait for the actual snapshot/revision, not the optimistic summary.
        decisionMode = targetSummary?.decisionMode ?: cached?.decisionMode,
        projectDirs = targetSummary?.projectDirs ?: cached?.projectDirs.orEmpty(),
        knownDirectories = if (curSnap.knownDirectories.isNotEmpty()) curSnap.knownDirectories else base.knownDirectories,
        availableModels = if (curSnap.availableModels.isNotEmpty()) curSnap.availableModels else base.availableModels,
        engineKind = targetSummary?.engineKind ?: cached?.engineKind ?: "orbis",
        availableEngines = if (curSnap.availableEngines.isNotEmpty()) curSnap.availableEngines else base.availableEngines,
        managedRuntimeIds = curSnap.managedRuntimeIds + resolvedRid,
        managedSessionIds = curSnap.managedSessionIds + resolvedSid,
    )

    val existingRt = current.runtimes.values.firstOrNull { isBotMainRuntime(it, optimisticSnap) }
    val nextRuntimes = if (existingRt == null && optimisticSnap.enabled && resolvedRid.isNotBlank()) {
        current.runtimes + (resolvedRid to RuntimeSummary(
            runtimeId = resolvedRid,
            name = optimisticSnap.name,
            cwd = optimisticSnap.homeDir,
            status = optimisticSnap.status,
            botRole = "foreman",
            sessionId = resolvedSid,
            agentKind = "pi",
            steerSupported = true,
            currentTurnConfigurationSupported = false,
            sessionGraphSync = true,
        ))
    } else current.runtimes

    val targetRtId = if (optimisticSnap.enabled) (existingRt?.runtimeId ?: resolvedRid) else null
    val nextSnapshots = current.botSnapshotsById + (target to optimisticSnap)
    return OptimisticBotSelection(
        nextState = current.copy(
            botSnapshot = optimisticSnap,
            botSnapshotsById = nextSnapshots,
            runtimes = nextRuntimes,
            botError = null,
        ),
        targetRuntimeId = targetRtId,
    )
}

internal data class HostBotWireReduction(
    val nextState: RemoteState,
    val nextPendingReqId: String?,
    val selectRuntimeId: String?,
    val deselectOldBot: Boolean,
    val nextSelectedBotId: String? = null,
)

internal fun reduceHostBotWireMessage(
    current: RemoteState,
    incomingMessage: JsonObject,
    pendingReqId: String?,
    defaultWakeError: String,
    selectedBotId: String = current.botSnapshot?.botId ?: "default",
): HostBotWireReduction? {
    if (incomingMessage.hasUnsupportedProtocolVersion()) return null
    return when ((incomingMessage["type"] as? JsonPrimitive)?.contentOrNull) {
        "host.bot.snapshot" -> {
            val parsed = (incomingMessage["snapshot"] as? JsonObject)?.let(::parseHostBotSnapshot)
                ?: return HostBotWireReduction(current, pendingReqId, null, false, selectedBotId)
            val curSnap = current.botSnapshot
            val prevCached = current.botSnapshotsById[parsed.botId]
            val fleetEngines = parsed.availableEngines.ifEmpty {
                curSnap?.availableEngines?.takeIf { it.isNotEmpty() }
                    ?: prevCached?.availableEngines.orEmpty()
            }
            val parsedWithFleet = if (parsed.availableEngines.isEmpty() && fleetEngines.isNotEmpty()) {
                parsed.copy(availableEngines = fleetEngines)
            } else parsed
            val cachedEntry = if (prevCached != null && parsedWithFleet.revision < prevCached.revision && prevCached.revision > 0) prevCached else parsedWithFleet
            if (parsedWithFleet.botId == selectedBotId && cachedEntry !== parsedWithFleet) {
                return HostBotWireReduction(current, pendingReqId, null, false, selectedBotId)
            }
            val updatedCache = current.botSnapshotsById + (parsedWithFleet.botId to cachedEntry)

            // Push broadcast, background fleet prefetch, or out-of-order read response for a non-selected bot:
            // cache its snapshot and merge fleet metadata without snapping UI back to the old bot.
            val fleetKnowsSelection = parsedWithFleet.bots.any { it.id == selectedBotId } || (curSnap?.bots?.any { it.id == selectedBotId } == true)
            if (curSnap != null && parsedWithFleet.botId != selectedBotId && fleetKnowsSelection) {
                val mergedSnap = curSnap.copy(
                    schedules = curSnap.schedules,
                    bots = if (parsedWithFleet.bots.isNotEmpty()) parsedWithFleet.bots else curSnap.bots,
                    templates = if (parsedWithFleet.templates.isNotEmpty()) parsedWithFleet.templates else curSnap.templates,
                    knownDirectories = if (parsedWithFleet.knownDirectories.isNotEmpty()) parsedWithFleet.knownDirectories else curSnap.knownDirectories,
                    availableModels = if (parsedWithFleet.availableModels.isNotEmpty()) parsedWithFleet.availableModels else curSnap.availableModels,
                    availableEngines = if (parsedWithFleet.availableEngines.isNotEmpty()) parsedWithFleet.availableEngines else curSnap.availableEngines,
                    modelReady = if (curSnap.engineKind == "orbis" && parsedWithFleet.engineKind == "orbis" && curSnap.modelId == null) parsedWithFleet.modelReady else curSnap.modelReady,
                    modelLabel = if (curSnap.engineKind == "orbis" && parsedWithFleet.engineKind == "orbis" && curSnap.modelId == null && parsedWithFleet.modelId == null) parsedWithFleet.modelLabel else curSnap.modelLabel,
                    managedRuntimeIds = curSnap.managedRuntimeIds + parsedWithFleet.managedRuntimeIds,
                    managedSessionIds = curSnap.managedSessionIds + parsedWithFleet.managedSessionIds,
                )
                return HostBotWireReduction(
                    nextState = current.copy(
                        botSnapshot = mergedSnap,
                        botSnapshotsById = updatedCache + (mergedSnap.botId to mergedSnap),
                    ),
                    nextPendingReqId = pendingReqId,
                    selectRuntimeId = null,
                    deselectOldBot = false,
                    nextSelectedBotId = selectedBotId,
                )
            }
            val matchedRt = current.runtimes.values.firstOrNull { isBotMainRuntime(it, parsedWithFleet) }
            val fallbackRid = parsedWithFleet.runtimeId?.takeIf(String::isNotBlank) ?: canonicalBotRuntimeId(parsedWithFleet.botId)
            val nextRuntimes = if (matchedRt == null && parsedWithFleet.enabled && fallbackRid.isNotBlank()) {
                current.runtimes + (fallbackRid to RuntimeSummary(
                    runtimeId = fallbackRid,
                    name = parsedWithFleet.name,
                    cwd = parsedWithFleet.homeDir,
                    status = parsedWithFleet.status,
                    botRole = "foreman",
                    sessionId = parsedWithFleet.sessionId ?: fallbackRid,
                    agentKind = "pi",
                    steerSupported = true,
                    currentTurnConfigurationSupported = false,
                    sessionGraphSync = true,
                ))
            } else current.runtimes
            val newActiveRt = nextRuntimes.values.firstOrNull { isBotMainRuntime(it, parsedWithFleet) }
            val wasViewingAnyBot = isSelectedAnyBotMainRuntime(current.selectedRuntimeId, curSnap?.runtimeId, nextRuntimes, parsedWithFleet) ||
                isSelectedAnyBotMainRuntime(current.selectedRuntimeId, curSnap?.runtimeId, nextRuntimes, curSnap)
            val nextSelectRt = if (newActiveRt != null && wasViewingAnyBot && current.selectedRuntimeId != newActiveRt.runtimeId) {
                newActiveRt.runtimeId
            } else null
            val shouldDeselect = newActiveRt == null && !parsedWithFleet.enabled && current.selectedRuntimeId != null && wasViewingAnyBot
            HostBotWireReduction(
                nextState = current.copy(
                    botSnapshot = parsedWithFleet,
                    lastConfirmedBotAvailability = parsedWithFleet.enabled,
                    botError = if (current.botSnapshot == null) null else current.botError,
                    botSnapshotsById = updatedCache,
                    runtimes = nextRuntimes,
                ),
                nextPendingReqId = pendingReqId,
                selectRuntimeId = nextSelectRt,
                deselectOldBot = shouldDeselect,
                nextSelectedBotId = parsedWithFleet.botId,
            )
        }
        "protocol.error" -> {
            if (!incomingMessage.isTrackedBotError()) return null
            val id = incomingMessage.getValue("requestId").jsonPrimitive.content
            val detail = (incomingMessage["message"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            if (id.startsWith(BOT_CONNECTOR_TEST_PREFIX)) {
                val failure = detail?.takeIf(String::isNotBlank) ?: L10n.tr("连接测试失败")
                return HostBotWireReduction(current.failConnectorTest(id, failure), pendingReqId, null, false, selectedBotId)
            }
            if (id.startsWith(BOT_SCHEDULE_REQUEST_PREFIX)) {
                return HostBotWireReduction(
                    current.copy(
                        botError = detail?.takeIf(String::isNotBlank) ?: L10n.tr("保存 Bot 设置失败"),
                        botLastResultStatus = "error",
                        botResultSequence = current.botResultSequence + 1,
                    ),
                    pendingReqId, null, false, selectedBotId,
                )
            }
            if (id != pendingReqId) return HostBotWireReduction(current, pendingReqId, null, false, selectedBotId)
            HostBotWireReduction(current.copy(botBusy = false, botError = detail?.takeIf(String::isNotBlank) ?: defaultWakeError),
                null, null, false, selectedBotId)
        }
        "host.bot.result" -> {
            fun ignore() = HostBotWireReduction(current, pendingReqId, null, false, selectedBotId)
            val reqId = (incomingMessage["requestId"] as? JsonPrimitive)?.contentOrNull ?: return ignore()
            val status = (incomingMessage["status"] as? JsonPrimitive)?.contentOrNull
            val errMessage = (incomingMessage["message"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            val b = (incomingMessage["snapshot"] as? JsonObject)?.let(::parseHostBotSnapshot)
            if (reqId.startsWith(WORKBENCH_CLOSE_PREFIX)) {
                val next = current.finishWorkbenchClose(reqId, selectedBotId, status, b)
                return HostBotWireReduction(next, pendingReqId, null, false, selectedBotId)
            }
            if (reqId.startsWith(BOT_FOLDER_REQUEST_PREFIX)) {
                val next = current.finishBotFolderSave(reqId, selectedBotId, status, b, errMessage)
                return HostBotWireReduction(next, pendingReqId, null, false, selectedBotId)
            }
            if (reqId.startsWith(BOT_POOL_REFRESH_PREFIX)) {
                val prev = current.botSnapshot
                val merged = b?.let { snap ->
                    if (snap.availableEngines.isEmpty() && prev != null && prev.availableEngines.isNotEmpty()) {
                        snap.copy(availableEngines = prev.availableEngines)
                    } else snap
                } ?: return ignore()
                val nextCache = current.botSnapshotsById + (merged.botId to merged)
                val nextSnap = if (merged.botId == selectedBotId && (prev == null || merged.revision >= prev.revision)) merged else prev
                return HostBotWireReduction(
                    nextState = current.copy(
                        botSnapshot = nextSnap,
                        botSnapshotsById = nextCache,
                        botPoolRefreshSequence = current.botPoolRefreshSequence + 1,
                    ),
                    nextPendingReqId = pendingReqId,
                    selectRuntimeId = null,
                    deselectOldBot = false,
                    nextSelectedBotId = selectedBotId,
                )
            }
            if (reqId.startsWith(BOT_CONNECTOR_TEST_PREFIX)) {
                if (reqId != current.connectorTestRequestId) return ignore()
                val parsedTest = parseBotConnectorTestResult(incomingMessage["connectorTest"] as? JsonObject)
                    ?: BotConnectorTestResultUi(
                        kind = "unknown",
                        ok = status == "applied",
                        latencyMs = 0,
                        detail = errMessage.orEmpty(),
                    )
                // A successful probe can race a save or a newer push. Check both projections.
                val fresh = b?.takeIf { snap ->
                    val cached = current.botSnapshotsById[snap.botId]
                    val visible = current.botSnapshot?.takeIf { it.botId == snap.botId }
                    snap.revision >= maxOf(cached?.revision ?: -1, visible?.revision ?: -1)
                }
                return HostBotWireReduction(
                    nextState = current.copy(
                        connectorTestRequestId = null,
                        connectorTestResult = parsedTest,
                        botSnapshot = fresh?.takeIf { it.botId == selectedBotId } ?: current.botSnapshot,
                        botSnapshotsById = if (fresh == null) current.botSnapshotsById else current.botSnapshotsById + (fresh.botId to fresh),
                    ),
                    nextPendingReqId = pendingReqId,
                    selectRuntimeId = null,
                    deselectOldBot = false,
                    nextSelectedBotId = selectedBotId,
                )
            }
            if (reqId.startsWith(BOT_SCHEDULE_REQUEST_PREFIX)) {
                val nextBotError = when (status) {
                    "error" -> errMessage?.takeIf(String::isNotBlank) ?: L10n.tr("保存 Bot 设置失败")
                    "conflict" -> errMessage?.takeIf(String::isNotBlank) ?: L10n.tr("Bot 配置已在其他端更新，请重试")
                    else -> null
                }
                val prevSnap = current.botSnapshot
                val mergedResultSnap = b?.let { snap ->
                    val cachedPrev = current.botSnapshotsById[snap.botId] ?: prevSnap?.takeIf { it.botId == snap.botId }
                    if (snap.availableEngines.isEmpty() && cachedPrev != null && cachedPrev.availableEngines.isNotEmpty()) {
                        snap.copy(availableEngines = cachedPrev.availableEngines)
                    } else snap
                }
                val updatedCache = if (mergedResultSnap != null) {
                    current.botSnapshotsById + (mergedResultSnap.botId to mergedResultSnap)
                } else current.botSnapshotsById
                val nextActiveSnap = when {
                    mergedResultSnap == null -> prevSnap
                    mergedResultSnap.botId == selectedBotId -> mergedResultSnap
                    else -> prevSnap
                }
                return HostBotWireReduction(
                    nextState = current.copy(
                        botBusy = if (pendingReqId != null) current.botBusy else false,
                        botError = nextBotError,
                        botLastResultStatus = status,
                        botResultSequence = current.botResultSequence + 1,
                        botSnapshot = nextActiveSnap,
                        lastConfirmedBotAvailability = nextActiveSnap?.enabled ?: current.lastConfirmedBotAvailability,
                        botSnapshotsById = updatedCache,
                    ),
                    nextPendingReqId = pendingReqId,
                    selectRuntimeId = null,
                    deselectOldBot = false,
                    nextSelectedBotId = selectedBotId,
                )
            }
            // A separate watch/dismiss cannot settle the foreground request. Discard expired
            // opens even when the user has already switched back to the same Bot.
            if (reqId != pendingReqId && (pendingReqId != null || reqId.isTrackedBotRequest())) return ignore()
            if (pendingReqId == null && b != null && b.botId != selectedBotId) return ignore()
            val actObj = incomingMessage["activated"] as? JsonObject
            val rt = (actObj?.get("runtimeId") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            if (reqId.startsWith(BOT_OPEN_PREFIX)) {
                if (b?.botId != selectedBotId) return ignore()
                if (rt != null && rt != (b.runtimeId ?: canonicalBotRuntimeId(b.botId))) return ignore()
            }
            val nextBotError = when (status) {
                "error" -> errMessage?.takeIf(String::isNotBlank) ?: defaultWakeError
                "conflict" -> errMessage?.takeIf(String::isNotBlank) ?: L10n.tr("Bot 配置已在其他端更新，请重试")
                else -> null
            }
            val prevSnap = current.botSnapshot
            val mergedResultSnap = b?.let { snap ->
                if (snap.availableEngines.isEmpty() && prevSnap != null && prevSnap.availableEngines.isNotEmpty()) {
                    snap.copy(availableEngines = prevSnap.availableEngines)
                } else snap
            }
            val effectiveRtId = rt ?: mergedResultSnap?.let { snap ->
                if (snap.enabled) (snap.runtimeId?.takeIf(String::isNotBlank) ?: canonicalBotRuntimeId(snap.botId)) else null
            }
            val nextRuntimes = if (effectiveRtId != null && effectiveRtId !in current.runtimes) {
                current.runtimes + (effectiveRtId to RuntimeSummary(
                    runtimeId = effectiveRtId,
                    name = mergedResultSnap?.name ?: "Orbis Bot",
                    cwd = actObj?.get("cwd")?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull ?: mergedResultSnap?.homeDir.orEmpty(),
                    status = mergedResultSnap?.status ?: "idle",
                    botRole = "foreman",
                    sessionId = actObj?.get("sessionId")?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull ?: mergedResultSnap?.sessionId ?: effectiveRtId,
                    agentKind = "pi",
                    steerSupported = true,
                    currentTurnConfigurationSupported = false,
                    sessionGraphSync = true,
                ))
            } else current.runtimes
            val effectiveSnap = mergedResultSnap ?: prevSnap
            val updatedCache = if (mergedResultSnap != null) current.botSnapshotsById + (mergedResultSnap.botId to mergedResultSnap) else current.botSnapshotsById
            val newActiveRt = rt ?: effectiveSnap?.let { s -> nextRuntimes.values.firstOrNull { isBotMainRuntime(it, s) }?.runtimeId }
            val wasViewingAnyBot = isSelectedAnyBotMainRuntime(current.selectedRuntimeId, prevSnap?.runtimeId, nextRuntimes, effectiveSnap) ||
                isSelectedAnyBotMainRuntime(current.selectedRuntimeId, prevSnap?.runtimeId, nextRuntimes, prevSnap)
            val resolvedSelectRt = rt ?: (if (newActiveRt != null && wasViewingAnyBot && current.selectedRuntimeId != newActiveRt) newActiveRt else null)
            val shouldDeselectOldBot = resolvedSelectRt == null && newActiveRt == null && effectiveSnap?.enabled != true && current.selectedRuntimeId != null && wasViewingAnyBot
            val resolvedBotId = if (status != "error" && b != null) b.botId else selectedBotId
            val generatedSecret = (incomingMessage["generatedSigningSecret"] as? JsonPrimitive)
                ?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotBlank() }
            HostBotWireReduction(
                nextState = current.copy(
                    botBusy = false,
                    botError = nextBotError,
                    botLastResultStatus = status,
                    botResultSequence = current.botResultSequence + 1,
                    botSnapshot = effectiveSnap,
                    lastConfirmedBotAvailability = effectiveSnap?.enabled ?: current.lastConfirmedBotAvailability,
                    botSnapshotsById = updatedCache,
                    runtimes = nextRuntimes,
                    generatedWebhookSecret = generatedSecret ?: current.generatedWebhookSecret,
                ),
                nextPendingReqId = null,
                selectRuntimeId = resolvedSelectRt,
                deselectOldBot = shouldDeselectOldBot,
                nextSelectedBotId = resolvedBotId,
            )
        }
        else -> null
    }
}

internal data class BotChatIdentity(
    val name: String,
    val avatarId: String,
)

internal fun resolveBotChatIdentity(
    runtimeId: String?,
    runtime: RuntimeSummary?,
    snap: HostBotSnapshotUi?,
    forceBot: Boolean = false,
): BotChatIdentity? {
    val matchedBot = snap?.bots?.firstOrNull { bot ->
        (runtime != null && isBotSummaryRuntime(runtime, bot)) ||
            (!runtimeId.isNullOrBlank() && bot.runtimeId == runtimeId)
    }
    val isBot = forceBot ||
        matchedBot != null ||
        (runtime != null && isAnyBotMainRuntime(runtime, snap)) ||
        (!runtimeId.isNullOrBlank() && (runtimeId == "orbis-bot" || runtimeId.startsWith("orbis-bot:")))
    if (!isBot) return null
    val resolvedName = matchedBot?.name?.takeIf { it.isNotBlank() }
        ?: snap?.name?.takeIf { it.isNotBlank() }
        ?: "Orbis Bot"
    val resolvedAvatar = resolvedBotAvatarId(matchedBot?.avatarId ?: snap?.avatarId)
    return BotChatIdentity(name = resolvedName, avatarId = resolvedAvatar)
}

internal fun botPathBasename(path: String): String {
    val trimmed = path.trim().trim('/', '\\')
    if (trimmed.isEmpty()) return "project"
    return trimmed.split('/', '\\').lastOrNull { it.isNotEmpty() } ?: trimmed
}

internal fun formatBotProjectScope(dirs: List<String>): String? {
    val cleaned = dirs.map { it.trim() }.filter { it.isNotEmpty() }
    if (cleaned.isEmpty()) return null
    if (cleaned.size == 1) return botPathBasename(cleaned[0])
    if (cleaned.size == 2) return "${botPathBasename(cleaned[0])} · ${botPathBasename(cleaned[1])}"
    return L10n.tr("{0} · {1} 等 {2} 个目录", botPathBasename(cleaned[0]), botPathBasename(cleaned[1]), cleaned.size.toString())
}

// Compare paths in the Host's namespace, without interpreting them as Android files.
private val windowsDrive = Regex("^[A-Za-z]:[\\\\/]")
// A leading // alone is ambiguous: on Unix it is an ordinary absolute path.
private fun windowsAbsolute(path: String) = path.startsWith("\\\\") || windowsDrive.containsMatchIn(path)

data class BotFolderTarget(
    val hostId: String,
    val runtimeId: String,
    val botId: String,
    val name: String,
    val revision: Int,
    val dirs: List<String>,
    val currentPath: String,
    private val windowsHost: Boolean,
) {
    internal fun pathKey(path: String): String? {
        if (path.isEmpty() || path.length > 4096 || path != path.trim() || '\u0000' in path) return null
        val unc = path.startsWith("\\\\") || (windowsHost && path.startsWith("//"))
        val windows = unc || windowsDrive.containsMatchIn(path)
        if (!windows && !path.startsWith('/')) return null
        val value = if (windows) path.replace('\\', '/').lowercase() else path
        val parts = value.split('/').filter { it.isNotEmpty() }
        if (parts.any { it == "." || it == ".." }) return null
        if (unc && (parts.size < 2 || value.startsWith("///") || parts.first() == "?")) return null
        return (if (unc) "unc:" else if (windows) "win:" else "/") + parts.joinToString("/")
    }

    fun disabledReason(path: String): String? {
        val key = pathKey(path) ?: return L10n.tr("目录不可读")
        if (dirs.any { pathKey(it) == key }) return L10n.tr("已是负责目录")
        if (dirs.size >= 16) return L10n.tr("负责目录已达 16 个")
        return null
    }
}

internal const val BOT_FOLDER_REQUEST_PREFIX = "host-bot:scope:"

data class BotFolderSave(
    val target: BotFolderTarget,
    val path: String,
    val id: String = BOT_FOLDER_REQUEST_PREFIX + UUID.randomUUID(),
    val feedback: String? = null,
) {
    val pending get() = feedback == null
    val dirs get() = target.dirs + path

    // Windows resolves slash spelling and adds a trailing separator to UNC roots.
    // Compare each position, but keep the Host's original strings in the snapshot.
    fun matchesScope(actual: List<String>): Boolean {
        val expected = dirs
        return expected.size == actual.size && expected.indices.all {
            val key = target.pathKey(expected[it])
            key != null && key == target.pathKey(actual[it])
        }
    }

    val confirmation: String get() {
        val note = if (target.dirs.isEmpty()) L10n.tr("当前负责全部工作区。添加后，负责范围将缩小为仅此目录。")
            else L10n.tr("将保留已有负责目录，并加入以下目录。")
        return "${target.name} (${target.botId})\n\n$note\n\n$path"
    }
}

internal fun RemoteState.botFolderTarget(runtimeId: String?): BotFolderTarget? {
    val snap = botSnapshot ?: return null
    val host = hostId?.takeIf { it.isNotBlank() } ?: return null
    if (connection != RelayConnection.ONLINE || !e2eReady || !supportsHostBot || !supportsSharedWorkspace ||
        botBusy || botFolderSave?.pending == true ||
        sharedWorkspaceLoading || sharedWorkspaceMutating || sharedWorkspaceError != null ||
        listedWorkspacePath != sharedWorkspaceCurrentPath ||
        !snap.enabled || !snap.hasProjectDirs || snap.botId.isBlank() || snap.isDefault != (snap.botId == "default") ||
        runtimeId == null || runtimeId != canonicalBotRuntimeId(snap.botId) ||
        (snap.runtimeId != null && snap.runtimeId != runtimeId)) return null
    return BotFolderTarget(host, runtimeId, snap.botId, snap.name, snap.revision, snap.projectDirs,
        sharedWorkspaceCurrentPath, windowsAbsolute(snap.homeDir) || windowsAbsolute(sharedWorkspaceCurrentPath))
        .takeIf { it.pathKey(sharedWorkspaceCurrentPath) != null }
}

internal fun RemoteState.botFolderPayload(save: BotFolderSave, selectedBotId: String): JsonObject? {
    val target = save.target
    if (!save.pending || target.botId != selectedBotId || botFolderTarget(target.runtimeId) != target ||
        target.disabledReason(save.path) != null || (save.path != sharedWorkspaceCurrentPath &&
            sharedWorkspaceEntries.none { it.isDirectory && it.path == save.path })) return null
    return buildHostBotConfigurePayload(PROTOCOL_VERSION, target.revision, save.id, projectDirs = save.dirs, botId = target.botId)
}

// A folder receipt updates the original Bot, never the user's current runtime or an unrelated request.
internal fun RemoteState.finishBotFolderSave(
    id: String, selectedBotId: String, status: String? = null, snapshot: HostBotSnapshotUi? = null, error: String? = null,
): RemoteState {
    val save = botFolderSave?.takeIf { it.pending && it.id == id } ?: return this
    val target = save.target
    // A broadcast/read can arrive ahead of the receipt. Never roll back or claim a stale save.
    val latest = maxOf(botSnapshotsById[target.botId]?.revision ?: 0,
        botSnapshot?.takeIf { it.botId == target.botId }?.revision ?: 0)
    val result = snapshot?.takeIf {
        it.botId == target.botId && it.hasProjectDirs && it.revision > target.revision && it.revision >= latest
    }
    val success = (status == "applied" || status == "unchanged") && result != null && save.matchesScope(result.projectDirs)
    val feedback = if (success) L10n.tr("已添加到此 Bot 的负责目录")
        else error?.takeIf { it.isNotBlank() } ?: L10n.tr("负责目录保存失败，请重试")
    val next = copy(botFolderSave = save.copy(feedback = feedback))
    if (result == null) return next
    val mergedResult = if (result.availableEngines.isEmpty() && botSnapshot?.availableEngines?.isNotEmpty() == true) {
        result.copy(availableEngines = botSnapshot.availableEngines)
    } else result
    val active = when {
        selectedBotId == target.botId -> mergedResult
        mergedResult.bots.isNotEmpty() -> botSnapshot?.copy(
            bots = mergedResult.bots,
            availableEngines = if (mergedResult.availableEngines.isNotEmpty()) mergedResult.availableEngines else botSnapshot.availableEngines,
        )
        else -> botSnapshot
    }
    return next.copy(botSnapshot = active, botSnapshotsById = botSnapshotsById + (target.botId to mergedResult))
}

internal fun parseBotActivity(row: JsonObject): List<String> =
    (row["activityLog"] as? JsonArray)?.takeLast(12)?.mapNotNull {
        (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.contentOrNull
    }.orEmpty()

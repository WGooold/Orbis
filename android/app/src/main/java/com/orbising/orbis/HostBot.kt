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
)

internal fun parseHostBotSnapshot(obj: JsonObject): HostBotSnapshotUi? {
    val revision = obj["revision"]?.jsonPrimitive?.intOrNull ?: return null
    val enabled = obj["enabled"]?.jsonPrimitive?.booleanOrNull ?: return null
    val name = obj["name"]?.jsonPrimitive?.contentOrNull ?: return null
    val spawnMode = obj["spawnMode"]?.jsonPrimitive?.contentOrNull ?: "auto"
    val homeDir = obj["homeDir"]?.jsonPrimitive?.contentOrNull ?: ""
    val status = obj["status"]?.jsonPrimitive?.contentOrNull ?: "idle"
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
    return HostBotSnapshotUi(
        revision = revision, enabled = enabled,
        allowApprovalDelegation = obj["allowApprovalDelegation"]?.jsonPrimitive?.booleanOrNull ?: false,
        name = name,
        agentKind = obj["agentKind"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        availableAgents = (obj["availableAgents"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull },
        spawnMode = spawnMode, homeDir = homeDir,
        worktreeRoot = obj["worktreeRoot"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        sessionId = obj["sessionId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        runtimeId = obj["runtimeId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        status = status, soul = obj["soul"]?.jsonPrimitive?.contentOrNull ?: "",
        memory = obj["memory"]?.jsonPrimitive?.contentOrNull ?: "",
        runningCount = obj["runningCount"]?.jsonPrimitive?.intOrNull ?: 0,
        needsYouCount = obj["needsYouCount"]?.jsonPrimitive?.intOrNull ?: 0, items = items,
    )
}
internal fun buildHostBotReadPayload(v: Int, reqId: String = "bot-${UUID.randomUUID()}"): JsonObject =
    buildJsonObject { put("type", "host.bot.read"); put("protocolVersion", v); put("requestId", reqId) }
internal fun buildHostBotOpenPayload(v: Int, reqId: String = "bot-open-${UUID.randomUUID()}", prompt: String? = null): JsonObject =
    buildJsonObject { put("type", "host.bot.open"); put("protocolVersion", v); put("requestId", reqId); if (!prompt.isNullOrBlank()) put("prompt", prompt) }
internal fun buildHostBotConfigurePayload(v: Int, rev: Int, reqId: String, agentKind: String?, soul: String?, memory: String?, allowApprovalDelegation: Boolean? = null): JsonObject =
    buildJsonObject { put("type", "host.bot.configure"); put("protocolVersion", v); put("requestId", reqId); put("expectedRevision", rev); if (agentKind != null) put("agentKind", agentKind); if (soul != null) put("soul", soul); if (memory != null) put("memory", memory); if (allowApprovalDelegation != null) put("allowApprovalDelegation", allowApprovalDelegation) }
internal fun buildHostBotResetPayload(v: Int, reqId: String = "bot-rst-${UUID.randomUUID()}"): JsonObject =
    buildJsonObject { put("type", "host.bot.reset"); put("protocolVersion", v); put("requestId", reqId) }

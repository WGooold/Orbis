package com.orbising.orbis

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

internal const val AGENT_ENABLEMENT_FEATURE = "agent.enablement.v1"
internal const val HOST_FEATURE_RESOURCES = "host.resources.v1"
internal const val HOST_FEATURE_SHARED_WORKSPACE = "host.workspace.v1"
internal const val HOST_FEATURE_REMOTE_DESKTOP = "host.desktop.v1"
internal const val HOST_FEATURE_DESKTOP_STAGE = "host.desktop.stage.v1"
internal const val HOST_FEATURE_DESKTOP_STAGE_PLUGINS = "host.desktop.stage.plugins.v1"
internal const val HOST_FEATURE_DESKTOP_NOTIFICATIONS = "host.desktop.notifications.v1"
internal const val HOST_FEATURE_DESKTOP_HEVC = "host.desktop.hevc.v1"
internal const val HOST_FEATURE_DESKTOP_MOMENTUM = "host.desktop.momentum.v1"
internal const val HOST_FEATURE_P2P_V2 = "host.p2p.v2"
internal const val HOST_FEATURE_SESSION_P2P = "host.p2p.v1"
internal const val HOST_FEATURE_BOT = "host.bot.v2"
internal const val HOST_FEATURE_BOT_DISPATCH_POOL = "host.bot.dispatch-pool.v1"
internal const val HOST_FEATURE_BOT_CONNECTORS = "host.bot.connectors.v1"
internal const val HOST_FEATURE_BOT_SCHEDULES = "host.bot.schedules.v1"
internal const val AGENT_EXTENSIONS_FEATURE = "agent.extensions.v1"
/** ADR-0101: 移动端保留扩展管理代码但不挂载生产入口，默认不参与特性协商。 */
internal val mobileAgentExtensionsEnabled: Boolean = false
internal const val CODEX_UNIFIED_HISTORY = "codex.history-unified.v1"
internal const val AGY_KIND = "agy"
internal const val AGY_FEATURE = "agent.agy"
internal const val AGY_DESKTOP_KIND = "agyDesktop"
internal const val AGY_DESKTOP_FEATURE = "agent.agyDesktop"
internal const val AGY_DESKTOP_ARCHIVE_FEATURE = "agent.agyDesktop.archive"
internal const val GEMINI_WEB_KIND = "geminiWeb"
internal const val GEMINI_WEB_FEATURE = "agent.geminiWeb"
internal const val EXT_AGENTS_FEATURE = "agent.ext.v1"
private const val KIMI_CODE_FEATURE = "agent.kimiCode"
private const val KIMI_CODE_DESKTOP_FEATURE = "agent.kimiCodeDesktop"
internal fun readyAdmitsCodexHistory(ready: JsonObject): Boolean =
    CODEX_UNIFIED_HISTORY in ready.features("hostFeatures") && CODEX_UNIFIED_HISTORY in ready.features("deviceFeatures")
internal fun readyAdmitsAgentEnablement(ready: JsonObject): Boolean =
    AGENT_ENABLEMENT_FEATURE in ready.features("hostFeatures") && AGENT_ENABLEMENT_FEATURE in ready.features("deviceFeatures")
internal fun readyAdmitsAgentExtensions(ready: JsonObject): Boolean =
    AGENT_EXTENSIONS_FEATURE in ready.features("hostFeatures") && AGENT_EXTENSIONS_FEATURE in ready.features("deviceFeatures")
internal fun readyAdmitsAgentDialReview(ready: JsonObject): Boolean = readyAdmitsAgentEnablement(ready) &&
    AGENT_DIAL_REVIEW_FEATURE in ready.features("hostFeatures") && AGENT_DIAL_REVIEW_FEATURE in ready.features("deviceFeatures")
internal fun readyAdmitsHostResources(ready: JsonObject): Boolean =
    HOST_FEATURE_RESOURCES in ready.features("hostFeatures")
internal fun readyAdmitsSharedWorkspace(ready: JsonObject): Boolean =
    HOST_FEATURE_SHARED_WORKSPACE in ready.features("hostFeatures")
internal fun readyAdmitsRemoteDesktop(ready: JsonObject): Boolean =
    HOST_FEATURE_REMOTE_DESKTOP in ready.features("hostFeatures") && HOST_FEATURE_REMOTE_DESKTOP in ready.features("deviceFeatures")
internal fun readyAdmitsRemoteDesktopStage(ready: JsonObject): Boolean =
    readyAdmitsRemoteDesktop(ready) &&
        HOST_FEATURE_DESKTOP_STAGE in ready.features("hostFeatures") &&
        HOST_FEATURE_DESKTOP_STAGE in ready.features("deviceFeatures")
internal fun readyAdmitsRemoteDesktopStagePlugins(ready: JsonObject): Boolean =
    readyAdmitsRemoteDesktopStage(ready) &&
        HOST_FEATURE_DESKTOP_STAGE_PLUGINS in ready.features("hostFeatures") &&
        HOST_FEATURE_DESKTOP_STAGE_PLUGINS in ready.features("deviceFeatures")
internal fun readyAdmitsDesktopNotifications(ready: JsonObject): Boolean =
    readyAdmitsRemoteDesktop(ready) &&
        HOST_FEATURE_DESKTOP_NOTIFICATIONS in ready.features("hostFeatures") &&
        HOST_FEATURE_DESKTOP_NOTIFICATIONS in ready.features("deviceFeatures")
internal fun readyAdmitsDesktopHevc(ready: JsonObject): Boolean =
    readyAdmitsRemoteDesktop(ready) &&
        HOST_FEATURE_DESKTOP_HEVC in ready.features("hostFeatures") &&
        HOST_FEATURE_DESKTOP_HEVC in ready.features("deviceFeatures")
internal fun readyAdmitsDesktopMomentum(ready: JsonObject): Boolean =
    readyAdmitsRemoteDesktop(ready) &&
        HOST_FEATURE_DESKTOP_MOMENTUM in ready.features("hostFeatures") &&
        HOST_FEATURE_DESKTOP_MOMENTUM in ready.features("deviceFeatures")
internal fun readyAdmitsSessionP2p(ready: JsonObject): Boolean =
    HOST_FEATURE_SESSION_P2P in ready.features("hostFeatures") && HOST_FEATURE_SESSION_P2P in ready.features("deviceFeatures")
internal fun readyAdmitsHostBot(ready: JsonObject): Boolean =
    HOST_FEATURE_BOT in ready.features("hostFeatures") && HOST_FEATURE_BOT in ready.features("deviceFeatures")
internal fun readyAdmitsHostBotDispatchPool(ready: JsonObject): Boolean =
    HOST_FEATURE_BOT_DISPATCH_POOL in ready.features("hostFeatures") &&
        HOST_FEATURE_BOT_DISPATCH_POOL in ready.features("deviceFeatures")
internal fun readyAdmitsHostBotConnectors(ready: JsonObject): Boolean =
    HOST_FEATURE_BOT_CONNECTORS in ready.features("hostFeatures") && HOST_FEATURE_BOT_CONNECTORS in ready.features("deviceFeatures")
internal fun readyAdmitsHostBotSchedules(ready: JsonObject): Boolean =
    HOST_FEATURE_BOT_SCHEDULES in ready.features("hostFeatures") && HOST_FEATURE_BOT_SCHEDULES in ready.features("deviceFeatures")
internal fun readyAdmitsRuntimeClose(ready: JsonObject): Boolean =
    RUNTIME_CLOSE_FEATURE in ready.features("hostFeatures") && RUNTIME_CLOSE_FEATURE in ready.features("deviceFeatures")
internal fun readyAdmitsRuntimeViewClose(ready: JsonObject): Boolean =
    readyAdmitsRuntimeClose(ready) &&
        RUNTIME_VIEW_CLOSE_FEATURE in ready.features("hostFeatures") &&
        RUNTIME_VIEW_CLOSE_FEATURE in ready.features("deviceFeatures")

private fun JsonObject.features(key: String): List<String> = (get(key) as? JsonArray).orEmpty()
    .mapNotNull { (it as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull }

internal fun readyAdmitsAgy(ready: JsonObject): Boolean =
    AGY_FEATURE in ready.features("hostFeatures") && AGY_FEATURE in ready.features("deviceFeatures")

internal fun readyAdmitsAgyDesktop(ready: JsonObject): Boolean =
    AGY_DESKTOP_FEATURE in ready.features("hostFeatures") && AGY_DESKTOP_FEATURE in ready.features("deviceFeatures")

internal fun readyAdmitsAgyDesktopArchive(ready: JsonObject): Boolean =
    readyAdmitsAgyDesktop(ready) &&
        AGY_DESKTOP_ARCHIVE_FEATURE in ready.features("hostFeatures") &&
        AGY_DESKTOP_ARCHIVE_FEATURE in ready.features("deviceFeatures")

internal fun readyAdmitsGeminiWeb(ready: JsonObject): Boolean =
    GEMINI_WEB_FEATURE in ready.features("hostFeatures") && GEMINI_WEB_FEATURE in ready.features("deviceFeatures")

internal fun readyAdmitsExtAgents(ready: JsonObject): Boolean =
    EXT_AGENTS_FEATURE in ready.features("hostFeatures") && EXT_AGENTS_FEATURE in ready.features("deviceFeatures")

internal fun parseCustomAgentSpecs(raw: JsonElement?): List<CustomAgentSpec> {
    val list = raw as? JsonArray ?: return emptyList()
    return list.mapNotNull { entry ->
        val obj = entry as? JsonObject ?: return@mapNotNull null
        val kind = (obj["kind"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull ?: return@mapNotNull null
        if (!AgentCatalog.isExtKind(kind)) return@mapNotNull null
        val slug = (obj["slug"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull ?: return@mapNotNull null
        val title = (obj["title"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.takeIf(String::isNotBlank) ?: return@mapNotNull null
        val shortTitle = (obj["shortTitle"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.takeIf(String::isNotBlank)
            ?: title.take(32)
        val lightArgb = AgentCatalog.parseHexArgb((obj["lightHex"] as? JsonPrimitive)?.contentOrNull, 0xFF2B5B84)
        val darkArgb = AgentCatalog.parseHexArgb((obj["darkHex"] as? JsonPrimitive)?.contentOrNull, 0xFF8CC4F7)
        val monogram = (obj["monogram"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull
            ?.takeIf(String::isNotBlank)?.uppercase()?.take(3) ?: (AgentCatalog.monogram(kind) ?: "EX")
        val variantBadge = (obj["variantBadge"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull
        val transport = (obj["transport"] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull ?: "acp-ws"
        val viewOnlyClose = (obj["viewOnlyClose"] as? JsonPrimitive)?.booleanOrNull ?: false
        CustomAgentSpec(
            kind = kind,
            slug = slug,
            title = title,
            shortTitle = shortTitle,
            lightArgb = lightArgb,
            darkArgb = darkArgb,
            monogram = monogram,
            variantBadge = variantBadge,
            transport = transport,
            viewOnlyClose = viewOnlyClose,
        )
    }
}

internal fun readyAdmitsOpenClaw(ready: JsonObject): Boolean =
    "agent.openclaw" in ready.features("hostFeatures") && "agent.openclaw" in ready.features("deviceFeatures")

internal fun readyAdmitsPromptSuggestions(ready: JsonObject): Boolean =
    DEVICE_FEATURE_PROMPT_SUGGESTIONS in ready.features("hostFeatures") &&
        DEVICE_FEATURE_PROMPT_SUGGESTIONS in ready.features("deviceFeatures")

/** Called only on authenticated control frames; an offline Gateway can still negotiate. */
internal fun requestedAgentFeatures(
    ready: JsonObject,
    enableAgentExtensions: Boolean = mobileAgentExtensionsEnabled,
    enablePromptSuggestions: Boolean = AppChatPreferences.showPromptSuggestions,
): List<String> {
    val features = ready.features("hostFeatures")
    if ("device.features" !in features) return emptyList()
    val hostSupportsOpenClaw = "agent.openclaw" in features
    if ("dshDesktop" in ready && (!hostSupportsOpenClaw || readyAdmitsOpenClaw(ready)) &&
        (AGENT_ENABLEMENT_FEATURE !in features || readyAdmitsAgentEnablement(ready)) &&
        (!enableAgentExtensions || AGENT_EXTENSIONS_FEATURE !in features || readyAdmitsAgentExtensions(ready)) &&
        (DEVICE_FEATURE_PROMPT_SUGGESTIONS !in features || enablePromptSuggestions == readyAdmitsPromptSuggestions(ready)) &&
        (AGENT_DIAL_REVIEW_FEATURE !in features || readyAdmitsAgentDialReview(ready)) &&
        (AGY_FEATURE !in features || readyAdmitsAgy(ready)) &&
        (AGY_DESKTOP_FEATURE !in features || readyAdmitsAgyDesktop(ready)) &&
        (AGY_DESKTOP_ARCHIVE_FEATURE !in features || readyAdmitsAgyDesktopArchive(ready)) &&
        (GEMINI_WEB_FEATURE !in features || readyAdmitsGeminiWeb(ready)) &&
        (EXT_AGENTS_FEATURE !in features || readyAdmitsExtAgents(ready)) &&
        (KIMI_CODE_FEATURE !in features || KIMI_CODE_FEATURE in ready.features("deviceFeatures")) &&
        (KIMI_CODE_DESKTOP_FEATURE !in features || KIMI_CODE_DESKTOP_FEATURE in ready.features("deviceFeatures")) &&
        (CODEX_UNIFIED_HISTORY !in features || readyAdmitsCodexHistory(ready)) &&
        (RUNTIME_CLOSE_FEATURE !in features || readyAdmitsRuntimeClose(ready)) &&
        (RUNTIME_VIEW_CLOSE_FEATURE !in features || readyAdmitsRuntimeViewClose(ready)) &&
        (HOST_FEATURE_RESOURCES !in features || HOST_FEATURE_RESOURCES in ready.features("deviceFeatures")) &&
        (HOST_FEATURE_SHARED_WORKSPACE !in features || HOST_FEATURE_SHARED_WORKSPACE in ready.features("deviceFeatures")) &&
        (HOST_FEATURE_REMOTE_DESKTOP !in features || readyAdmitsRemoteDesktop(ready)) &&
        (HOST_FEATURE_DESKTOP_STAGE !in features || readyAdmitsRemoteDesktopStage(ready)) &&
        (HOST_FEATURE_DESKTOP_STAGE_PLUGINS !in features || readyAdmitsRemoteDesktopStagePlugins(ready)) &&
        (HOST_FEATURE_DESKTOP_NOTIFICATIONS !in features || readyAdmitsDesktopNotifications(ready)) &&
        (HOST_FEATURE_DESKTOP_HEVC !in features || readyAdmitsDesktopHevc(ready)) &&
        (HOST_FEATURE_DESKTOP_MOMENTUM !in features || readyAdmitsDesktopMomentum(ready)) &&
        (HOST_FEATURE_P2P_V2 !in features || HOST_FEATURE_P2P_V2 in ready.features("deviceFeatures")) &&
        (HOST_FEATURE_SESSION_P2P !in features || readyAdmitsSessionP2p(ready)) &&
        (HOST_FEATURE_BOT !in features || readyAdmitsHostBot(ready)) &&
        (HOST_FEATURE_BOT_DISPATCH_POOL !in features || readyAdmitsHostBotDispatchPool(ready)) &&
        (HOST_FEATURE_BOT_CONNECTORS !in features || readyAdmitsHostBotConnectors(ready)) &&
        (HOST_FEATURE_BOT_SCHEDULES !in features || readyAdmitsHostBotSchedules(ready))) return emptyList()
    val base = deviceAgentFeatures(ready, enableAgentExtensions, enablePromptSuggestions)
    return if (HOST_FEATURE_DESKTOP_STAGE in features && HOST_FEATURE_DESKTOP_STAGE !in base) {
        base + HOST_FEATURE_DESKTOP_STAGE
    } else {
        base
    }
}

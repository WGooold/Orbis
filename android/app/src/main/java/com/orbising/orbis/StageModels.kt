package com.orbising.orbis

import android.content.Context
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.util.Locale

internal enum class RemoteDesktopStageMode(val wireValue: String) {
    Desktop("desktop"),
    Stage("stage");

    companion object {
        fun fromWire(raw: String?): RemoteDesktopStageMode? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

internal enum class RemoteDesktopStageBackend(val wireValue: String) {
    Desktop("desktop"),
    CgVirtualDisplay("cg_virtual_display"),
    WinIddVirtualDisplay("win_idd_virtual_display");

    companion object {
        fun fromWire(raw: String?): RemoteDesktopStageBackend =
            entries.firstOrNull { it.wireValue == raw } ?: Desktop
    }
}

internal enum class StageWindowActionKind(val wireValue: String) {
    Focus("focus"),
    OpenApp("open_app"),
    NewWindow("new_window"),
    Close("close"),
    QuitApp("quit_app"),
    SnapSecondary("snap_secondary"),
    UnsnapSecondary("unsnap_secondary");

    companion object {
        fun fromWire(raw: String?): StageWindowActionKind? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

internal data class RemoteDesktopTouchPoint(
    val id: Int,
    val normX: Double,
    val normY: Double,
    val pressure: Double? = null,
    val tiltX: Int? = null,
    val tiltY: Int? = null,
    val pointerType: String? = null,
) {
    fun toJsonObject(includePointerType: Boolean = false): JsonObject = buildJsonObject {
        put("id", id.coerceIn(0, 15))
        put("normX", normX.coerceIn(0.0, 1000.0))
        put("normY", normY.coerceIn(0.0, 1000.0))
        pressure?.takeIf { it.isFinite() }?.let { put("pressure", it.coerceIn(0.0, 1.0)) }
        tiltX?.let { put("tiltX", it.coerceIn(-90, 90)) }
        tiltY?.let { put("tiltY", it.coerceIn(-90, 90)) }
        if (includePointerType) {
            pointerType?.takeIf { it == "touch" || it == "pen" }?.let { put("pointerType", it) }
        }
    }
}

internal enum class StageEventKind(val wireValue: String) {
    WindowClosed("window_closed"),
    FocusChanged("focus_changed"),
    LayoutUpdated("layout_updated"),
    TextFocus("text_focus"),
    PrivacyCoverChanged("privacy_cover_changed");

    companion object {
        fun fromWire(raw: String?): StageEventKind? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

internal data class RemoteDesktopStageViewport(
    val width: Double,
    val height: Double,
    val scale: Double,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("width", width.coerceIn(1.0, 8192.0))
        put("height", height.coerceIn(1.0, 8192.0))
        put("scale", scale.coerceIn(1.0, 4.0))
    }

    fun isEquivalentTo(other: RemoteDesktopStageViewport?): Boolean {
        if (other == null) return false
        return kotlin.math.abs(width - other.width) < 1.5 &&
            kotlin.math.abs(height - other.height) < 1.5 &&
            kotlin.math.abs(scale - other.scale) < 0.05
    }
}

internal data class RemoteDesktopStageRect(
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
)

internal data class RemoteDesktopStageNormRect(
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
) {
    val centerYNorm: Float
        get() = ((y + height * 0.5).toFloat()).coerceIn(0f, 1000f)
}

internal data class RemoteDesktopStageStateUi(
    val mode: RemoteDesktopStageMode,
    val backend: RemoteDesktopStageBackend,
    val activeWindowId: String? = null,
    val activePid: Int? = null,
    val activeAppName: String? = null,
    val activeBundleId: String? = null,
    val activeDocumentPath: String? = null,
    val shownArea: RemoteDesktopStageRect? = null,
    val privacyCoverActive: Boolean? = null,
    val secondaryWindowId: String? = null,
    val secondaryPid: Int? = null,
    val secondaryAppName: String? = null,
    val splitRatio: Double? = null,
    val dpiScalePercent: Int? = null,
    val refreshRate: Int? = null,
    val nativeTouch: Boolean? = null,
)

internal data class StageMenuItemUi(
    val title: String,
    val menuPath: List<Int>,
    val enabled: Boolean,
    val hasSubmenu: Boolean,
    val isSeparator: Boolean = false,
    val checked: Boolean = false,
    val shortcut: String? = null,
    val breadcrumb: String? = null,
    val pinyinFull: String? = null,
    val pinyinInitials: String? = null,
) {
    val pathKey: String
        get() = menuPath.joinToString(".")
}

internal data class StageMenuStateUi(
    val topItems: List<StageMenuItemUi> = emptyList(),
    val childrenByPathKey: Map<String, List<StageMenuItemUi>> = emptyMap(),
    val searchItems: List<StageMenuItemUi> = emptyList(),
    val loading: Boolean = false,
    val cachedPid: Int? = null,
)

internal data class HostDesktopStageMenuStateMessageUi(
    val requestId: String,
    val sessionId: String,
    val pid: Int? = null,
    val appName: String? = null,
    val parentPath: List<Int>? = null,
    val items: List<StageMenuItemUi>,
    val error: String? = null,
)

internal data class HostDesktopStageMenuInvokeResultUi(
    val requestId: String,
    val sessionId: String,
    val ok: Boolean,
    val triggeredTitle: String? = null,
    val error: String? = null,
)

internal data class StageLauncherWindowUi(
    val windowId: String,
    val pid: Int,
    val appName: String,
    val bundleId: String? = null,
    val title: String,
    val displayId: String? = null,
    val bounds: RemoteDesktopStageRect,
    val isFocused: Boolean,
    val isMinimized: Boolean,
    val isHidden: Boolean = false,
    val pinyinFull: String? = null,
    val pinyinInitials: String? = null,
    val iconPngBase64: String? = null,
    val thumbnailJpegBase64: String? = null,
) {
    val appIdentityKey: String
        get() = bundleId?.takeIf { it.isNotBlank() } ?: appName.ifBlank { "pid:$pid" }
}

internal data class StageLauncherAppUi(
    val appId: String,
    val appName: String,
    val bundleId: String? = null,
    val pid: Int? = null,
    val isRunning: Boolean,
    val windowCount: Int,
    val dockIndex: Int? = null,
    val pinyinFull: String? = null,
    val pinyinInitials: String? = null,
    val iconPngBase64: String? = null,
) {
    val appIdentityKey: String
        get() = bundleId?.takeIf { it.isNotBlank() } ?: appName.ifBlank { appId }
}

internal data class StageLauncherStateUi(
    val windows: List<StageLauncherWindowUi> = emptyList(),
    val apps: List<StageLauncherAppUi> = emptyList(),
    val loading: Boolean = false,
    val error: String? = null,
    val updatedAtMs: Long = 0L,
)

internal data class StageTextFocusUi(
    val focused: Boolean = false,
    val caretNormRect: RemoteDesktopStageNormRect? = null,
)

internal data class StageSwitchingTargetUi(
    val appId: String? = null,
    val bundleId: String? = null,
    val appName: String,
    val windowId: String? = null,
    val iconPngBase64: String? = null,
    val startedAtMs: Long = 0L,
)

internal data class HostDesktopStageLauncherStateMessageUi(
    val requestId: String,
    val sessionId: String,
    val windows: List<StageLauncherWindowUi>,
    val apps: List<StageLauncherAppUi>,
    val error: String? = null,
)

internal data class HostDesktopStageWindowActionResultUi(
    val requestId: String,
    val sessionId: String,
    val ok: Boolean,
    val action: StageWindowActionKind,
    val windowId: String? = null,
    val pid: Int? = null,
    val error: String? = null,
)

internal data class HostDesktopStageTextCommitResultUi(
    val requestId: String,
    val sessionId: String,
    val ok: Boolean,
    val insertedUtf16: Int? = null,
    val backspaces: Int? = null,
    val error: String? = null,
)

internal data class HostDesktopStageEventUi(
    val sessionId: String,
    val eventKind: StageEventKind,
    val windowId: String? = null,
    val pid: Int? = null,
    val appName: String? = null,
    val bundleId: String? = null,
    val activeDocumentPath: String? = null,
    val hasActiveDocumentPath: Boolean = false,
    val shownArea: RemoteDesktopStageRect? = null,
    val focused: Boolean? = null,
    val caretNormRect: RemoteDesktopStageNormRect? = null,
    val privacyCoverActive: Boolean? = null,
)

// ── Outbound JSON Builders (ADR-0139) ──

internal fun buildHostDesktopStageLauncherListPayload(
    sessionId: String,
    requestId: String = connectionRequestId(),
    query: String? = null,
    includeThumbnails: Boolean? = null,
    knownIconAppIds: List<String>? = null,
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.stage.launcher.list")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("sessionId", sessionId)
    query?.takeIf { it.isNotBlank() }?.let { put("query", it.take(128)) }
    includeThumbnails?.let { put("includeThumbnails", it) }
    val cleanIds = knownIconAppIds.orEmpty().filter { it.isNotBlank() }.distinct().take(512)
    if (cleanIds.isNotEmpty()) {
        put("knownIconAppIds", buildJsonArray { cleanIds.forEach { add(JsonPrimitive(it.take(256))) } })
    }
}

internal fun buildHostDesktopStageWindowActionPayload(
    sessionId: String,
    action: StageWindowActionKind,
    requestId: String = connectionRequestId(),
    windowId: String? = null,
    pid: Int? = null,
    bundleId: String? = null,
    appId: String? = null,
    appName: String? = null,
    splitRatio: Double? = null,
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.stage.window.action")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("sessionId", sessionId)
    put("action", action.wireValue)
    windowId?.takeIf { it.isNotBlank() }?.let { put("windowId", it.take(128)) }
    pid?.takeIf { it > 0 }?.let { put("pid", it) }
    bundleId?.takeIf { it.isNotBlank() }?.let { put("bundleId", it.take(256)) }
    appId?.takeIf { it.isNotBlank() }?.let { put("appId", it.take(256)) }
    appName?.takeIf { it.isNotBlank() }?.let { put("appName", it.take(256)) }
    splitRatio?.takeIf { it.isFinite() }?.let { put("splitRatio", it.coerceIn(0.2, 0.8)) }
}

internal fun buildHostDesktopStageTextCommitPayload(
    sessionId: String,
    text: String,
    backspacesBefore: Int? = null,
    requestId: String = connectionRequestId(),
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.stage.text.commit")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("sessionId", sessionId)
    put("text", text.take(65_536))
    backspacesBefore?.takeIf { it > 0 }?.let { put("backspacesBefore", it.coerceAtMost(4096)) }
}

internal fun buildHostDesktopStageMenuListPayload(
    sessionId: String,
    requestId: String = connectionRequestId(),
    pid: Int? = null,
    parentPath: List<Int>? = null,
    query: String? = null,
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.stage.menu.list")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("sessionId", sessionId)
    pid?.takeIf { it > 0 }?.let { put("pid", it) }
    val cleanPath = parentPath.orEmpty().take(5).map { it.coerceIn(0, 255) }
    if (cleanPath.isNotEmpty()) {
        put("parentPath", buildJsonArray { cleanPath.forEach { add(JsonPrimitive(it)) } })
    }
    query?.trim()?.takeIf { it.isNotEmpty() }?.let { put("query", it.take(128)) }
}

internal fun buildHostDesktopStageMenuInvokePayload(
    sessionId: String,
    menuPath: List<Int>,
    requestId: String = connectionRequestId(),
    pid: Int? = null,
    protocolVersion: Int = PROTOCOL_VERSION,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.stage.menu.invoke")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("sessionId", sessionId)
    pid?.takeIf { it > 0 }?.let { put("pid", it) }
    val cleanPath = menuPath.take(6).map { it.coerceIn(0, 255) }
    put("menuPath", buildJsonArray { cleanPath.forEach { add(JsonPrimitive(it)) } })
}

internal fun stageActiveDocumentDisplayName(rawPath: String?): String? {
    val trimmed = rawPath?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    if (trimmed == "/") return "/"
    if (trimmed.length in 2..3 && trimmed[0].isLetter() && trimmed[1] == ':' &&
        (trimmed.length == 2 || trimmed[2] == '\\' || trimmed[2] == '/')
    ) {
        return "${trimmed[0].uppercaseChar()}:\\"
    }
    val cleaned = trimmed.trimEnd('/', '\\')
    if (cleaned.isEmpty()) return "/"
    val lastSep = maxOf(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
    return if (lastSep >= 0 && lastSep + 1 < cleaned.length) {
        cleaned.substring(lastSep + 1)
    } else {
        cleaned
    }
}

// ── Inbound JSON Parsers (ADR-0139) ──

private fun JsonObject.stageStr(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private fun JsonObject.stageInt(key: String): Int? =
    (this[key] as? JsonPrimitive)?.intOrNull

private fun JsonObject.stageDouble(key: String): Double? =
    (this[key] as? JsonPrimitive)?.doubleOrNull?.takeIf { it.isFinite() }

private fun JsonObject.stageBool(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.booleanOrNull

internal fun parseRemoteDesktopStageRect(obj: JsonObject?): RemoteDesktopStageRect? {
    if (obj == null) return null
    val x = obj.stageDouble("x") ?: return null
    val y = obj.stageDouble("y") ?: return null
    val width = obj.stageDouble("width")?.takeIf { it > 0.0 } ?: return null
    val height = obj.stageDouble("height")?.takeIf { it > 0.0 } ?: return null
    return RemoteDesktopStageRect(x = x, y = y, width = width, height = height)
}

internal fun parseRemoteDesktopStageNormRect(obj: JsonObject?): RemoteDesktopStageNormRect? {
    if (obj == null) return null
    val x = obj.stageDouble("x")?.coerceIn(0.0, 1000.0) ?: return null
    val y = obj.stageDouble("y")?.coerceIn(0.0, 1000.0) ?: return null
    val width = obj.stageDouble("width")?.coerceIn(0.0, 1000.0) ?: return null
    val height = obj.stageDouble("height")?.coerceIn(0.0, 1000.0) ?: return null
    return RemoteDesktopStageNormRect(x = x, y = y, width = width, height = height)
}

internal fun parseRemoteDesktopStageState(obj: JsonObject?): RemoteDesktopStageStateUi? {
    if (obj == null) return null
    val mode = RemoteDesktopStageMode.fromWire(obj.stageStr("mode")) ?: return null
    val backend = RemoteDesktopStageBackend.fromWire(obj.stageStr("backend"))
    return RemoteDesktopStageStateUi(
        mode = mode,
        backend = backend,
        activeWindowId = obj.stageStr("activeWindowId")?.takeIf { it.isNotBlank() },
        activePid = obj.stageInt("activePid")?.takeIf { it > 0 },
        activeAppName = obj.stageStr("activeAppName")?.takeIf { it.isNotBlank() },
        activeBundleId = obj.stageStr("activeBundleId")?.takeIf { it.isNotBlank() },
        activeDocumentPath = obj.stageStr("activeDocumentPath")?.trim()?.takeIf { it.isNotEmpty() },
        shownArea = parseRemoteDesktopStageRect(obj["shownArea"] as? JsonObject),
        privacyCoverActive = obj.stageBool("privacyCoverActive"),
        secondaryWindowId = obj.stageStr("secondaryWindowId")?.takeIf { it.isNotBlank() },
        secondaryPid = obj.stageInt("secondaryPid")?.takeIf { it > 0 },
        secondaryAppName = obj.stageStr("secondaryAppName")?.takeIf { it.isNotBlank() },
        splitRatio = obj.stageDouble("splitRatio")?.takeIf { it in 0.2..0.8 },
        dpiScalePercent = obj.stageInt("dpiScalePercent")?.takeIf { it in 100..500 },
        refreshRate = obj.stageInt("refreshRate")?.takeIf { it in 30..240 },
        nativeTouch = obj.stageBool("nativeTouch"),
    )
}

internal fun parseStageLauncherWindow(obj: JsonObject): StageLauncherWindowUi? {
    val windowId = obj.stageStr("windowId")?.takeIf { it.isNotBlank() } ?: return null
    val pid = obj.stageInt("pid")?.takeIf { it > 0 } ?: return null
    val bounds = parseRemoteDesktopStageRect(obj["bounds"] as? JsonObject) ?: return null
    return StageLauncherWindowUi(
        windowId = windowId,
        pid = pid,
        appName = obj.stageStr("appName").orEmpty(),
        bundleId = obj.stageStr("bundleId")?.takeIf { it.isNotBlank() },
        title = obj.stageStr("title").orEmpty(),
        displayId = obj.stageStr("displayId")?.takeIf { it.isNotBlank() },
        bounds = bounds,
        isFocused = obj.stageBool("isFocused") ?: false,
        isMinimized = obj.stageBool("isMinimized") ?: false,
        isHidden = obj.stageBool("isHidden") ?: false,
        pinyinFull = obj.stageStr("pinyinFull")?.takeIf { it.isNotBlank() },
        pinyinInitials = obj.stageStr("pinyinInitials")?.takeIf { it.isNotBlank() },
        iconPngBase64 = obj.stageStr("iconPngBase64")?.takeIf { it.isNotBlank() },
        thumbnailJpegBase64 = obj.stageStr("thumbnailJpegBase64")?.takeIf { it.isNotBlank() },
    )
}

internal fun parseStageLauncherApp(obj: JsonObject): StageLauncherAppUi? {
    val appId = obj.stageStr("appId")?.takeIf { it.isNotBlank() } ?: return null
    val appName = obj.stageStr("appName").orEmpty()
    return StageLauncherAppUi(
        appId = appId,
        appName = appName,
        bundleId = obj.stageStr("bundleId")?.takeIf { it.isNotBlank() },
        pid = obj.stageInt("pid")?.takeIf { it > 0 },
        isRunning = obj.stageBool("isRunning") ?: false,
        windowCount = (obj.stageInt("windowCount") ?: 0).coerceAtLeast(0),
        dockIndex = obj.stageInt("dockIndex")?.takeIf { it >= 0 },
        pinyinFull = obj.stageStr("pinyinFull")?.takeIf { it.isNotBlank() },
        pinyinInitials = obj.stageStr("pinyinInitials")?.takeIf { it.isNotBlank() },
        iconPngBase64 = obj.stageStr("iconPngBase64")?.takeIf { it.isNotBlank() },
    )
}

internal fun parseHostDesktopStageLauncherState(obj: JsonObject): HostDesktopStageLauncherStateMessageUi? {
    val requestId = obj.stageStr("requestId")?.takeIf { it.isNotBlank() } ?: return null
    val sessionId = obj.stageStr("sessionId")?.takeIf { it.isNotBlank() } ?: return null
    val windows = (obj["windows"] as? JsonArray).orEmpty().mapNotNull { el ->
        (el as? JsonObject)?.let(::parseStageLauncherWindow)
    }
    val apps = (obj["apps"] as? JsonArray).orEmpty().mapNotNull { el ->
        (el as? JsonObject)?.let(::parseStageLauncherApp)
    }
    return HostDesktopStageLauncherStateMessageUi(
        requestId = requestId,
        sessionId = sessionId,
        windows = windows,
        apps = apps,
        error = obj.stageStr("error")?.takeIf { it.isNotBlank() },
    )
}

internal fun parseHostDesktopStageWindowActionResult(obj: JsonObject): HostDesktopStageWindowActionResultUi? {
    val requestId = obj.stageStr("requestId")?.takeIf { it.isNotBlank() } ?: return null
    val sessionId = obj.stageStr("sessionId")?.takeIf { it.isNotBlank() } ?: return null
    val action = StageWindowActionKind.fromWire(obj.stageStr("action")) ?: return null
    return HostDesktopStageWindowActionResultUi(
        requestId = requestId,
        sessionId = sessionId,
        ok = obj.stageBool("ok") ?: false,
        action = action,
        windowId = obj.stageStr("windowId")?.takeIf { it.isNotBlank() },
        pid = obj.stageInt("pid")?.takeIf { it > 0 },
        error = obj.stageStr("error")?.takeIf { it.isNotBlank() },
    )
}

internal fun parseHostDesktopStageTextCommitResult(obj: JsonObject): HostDesktopStageTextCommitResultUi? {
    val requestId = obj.stageStr("requestId")?.takeIf { it.isNotBlank() } ?: return null
    val sessionId = obj.stageStr("sessionId")?.takeIf { it.isNotBlank() } ?: return null
    return HostDesktopStageTextCommitResultUi(
        requestId = requestId,
        sessionId = sessionId,
        ok = obj.stageBool("ok") ?: false,
        insertedUtf16 = obj.stageInt("insertedUtf16"),
        backspaces = obj.stageInt("backspaces"),
        error = obj.stageStr("error")?.takeIf { it.isNotBlank() },
    )
}

internal fun parseHostDesktopStageMenuState(obj: JsonObject): HostDesktopStageMenuStateMessageUi? {
    val requestId = obj.stageStr("requestId")?.takeIf { it.isNotBlank() } ?: return null
    val sessionId = obj.stageStr("sessionId")?.takeIf { it.isNotBlank() } ?: return null
    val parentPath = (obj["parentPath"] as? JsonArray)
        ?.mapNotNull { (it as? JsonPrimitive)?.intOrNull?.takeIf { n -> n in 0..255 } }
        ?.takeIf { it.isNotEmpty() }
    val items = (obj["items"] as? JsonArray)?.mapNotNull { el ->
        val itemObj = el as? JsonObject ?: return@mapNotNull null
        val path = (itemObj["menuPath"] as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.intOrNull?.takeIf { n -> n in 0..255 } }
            ?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
        StageMenuItemUi(
            title = itemObj.stageStr("title").orEmpty(),
            menuPath = path,
            enabled = itemObj.stageBool("enabled") ?: true,
            hasSubmenu = itemObj.stageBool("hasSubmenu") ?: false,
            isSeparator = itemObj.stageBool("isSeparator") ?: false,
            checked = itemObj.stageBool("checked") ?: false,
            shortcut = itemObj.stageStr("shortcut")?.takeIf { it.isNotBlank() },
            breadcrumb = itemObj.stageStr("breadcrumb")?.takeIf { it.isNotBlank() },
            pinyinFull = itemObj.stageStr("pinyinFull")?.takeIf { it.isNotBlank() },
            pinyinInitials = itemObj.stageStr("pinyinInitials")?.takeIf { it.isNotBlank() },
        )
    }.orEmpty()
    return HostDesktopStageMenuStateMessageUi(
        requestId = requestId,
        sessionId = sessionId,
        pid = obj.stageInt("pid")?.takeIf { it > 0 },
        appName = obj.stageStr("appName")?.takeIf { it.isNotBlank() },
        parentPath = parentPath,
        items = items,
        error = obj.stageStr("error")?.takeIf { it.isNotBlank() },
    )
}

internal fun parseHostDesktopStageMenuInvokeResult(obj: JsonObject): HostDesktopStageMenuInvokeResultUi? {
    val requestId = obj.stageStr("requestId")?.takeIf { it.isNotBlank() } ?: return null
    val sessionId = obj.stageStr("sessionId")?.takeIf { it.isNotBlank() } ?: return null
    return HostDesktopStageMenuInvokeResultUi(
        requestId = requestId,
        sessionId = sessionId,
        ok = obj.stageBool("ok") ?: false,
        triggeredTitle = obj.stageStr("triggeredTitle")?.takeIf { it.isNotBlank() },
        error = obj.stageStr("error")?.takeIf { it.isNotBlank() },
    )
}

internal fun parseHostDesktopStageEvent(obj: JsonObject): HostDesktopStageEventUi? {
    val sessionId = obj.stageStr("sessionId")?.takeIf { it.isNotBlank() } ?: return null
    val eventKind = StageEventKind.fromWire(obj.stageStr("eventKind")) ?: return null
    return HostDesktopStageEventUi(
        sessionId = sessionId,
        eventKind = eventKind,
        windowId = obj.stageStr("windowId")?.takeIf { it.isNotBlank() },
        pid = obj.stageInt("pid")?.takeIf { it > 0 },
        appName = obj.stageStr("appName")?.takeIf { it.isNotBlank() },
        bundleId = obj.stageStr("bundleId")?.takeIf { it.isNotBlank() },
        activeDocumentPath = obj.stageStr("activeDocumentPath")?.trim()?.takeIf { it.isNotEmpty() },
        hasActiveDocumentPath = obj.containsKey("activeDocumentPath"),
        shownArea = parseRemoteDesktopStageRect(obj["shownArea"] as? JsonObject),
        focused = obj.stageBool("focused"),
        caretNormRect = parseRemoteDesktopStageNormRect(obj["caretNormRect"] as? JsonObject),
        privacyCoverActive = obj.stageBool("privacyCoverActive"),
    )
}

// ── Launcher Search, Grouping & Dock Helpers ──

internal data class StageLauncherWindowGroup(
    val groupKey: String,
    val appName: String,
    val bundleId: String?,
    val appId: String?,
    val pid: Int?,
    val iconPngBase64: String?,
    val windows: List<StageLauncherWindowUi>,
)

private val STAGE_PROTECTED_SHELL_BUNDLES = setOf(
    "com.apple.finder",
    "com.apple.dock",
    "com.apple.systemuiserver",
    "com.apple.controlcenter",
    "com.apple.loginwindow",
    "com.apple.windowserver",
)

private val STAGE_PROTECTED_SHELL_STEMS = setOf(
    "explorer",
    "file explorer",
    "finder",
    "orbishost",
    "orbis host",
    "orbis-desktop-helper",
    "tailscale",
    "tailscale-ipn",
    "tailscaled",
    "applicationframehost",
    "dwm",
)

private val STAGE_PROTECTED_SHELL_NAMES = setOf(
    "finder",
    "访达",
    "file explorer",
    "文件资源管理器",
    "orbis host",
    "orbishost",
    "tailscale",
)

private fun extractStageSpecStemLower(raw: String?): String {
    val clean = raw?.trim()?.replace('/', '\\')?.lowercase(Locale.ROOT).orEmpty()
    if (clean.isEmpty()) return ""
    val base = clean.substringAfterLast('\\')
    return when {
        base.endsWith(".exe") -> base.removeSuffix(".exe")
        base.endsWith(".lnk") -> base.removeSuffix(".lnk")
        base.endsWith(".app") -> base.removeSuffix(".app")
        else -> base
    }
}

internal fun isStageProtectedShellApp(
    bundleId: String?,
    appId: String? = null,
    appName: String? = null,
): Boolean {
    for (spec in listOf(bundleId, appId)) {
        val lower = spec?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (lower.isEmpty()) continue
        if (lower in STAGE_PROTECTED_SHELL_BUNDLES) return true
        if (lower.startsWith("com.orbis.host") || lower.startsWith("io.tailscale.")) return true
        val stem = extractStageSpecStemLower(spec)
        if (stem in STAGE_PROTECTED_SHELL_STEMS) return true
    }
    val lowerName = appName?.trim()?.lowercase(Locale.ROOT).orEmpty()
    if (lowerName.isNotEmpty() && lowerName in STAGE_PROTECTED_SHELL_NAMES) {
        return true
    }
    return false
}

internal fun stageBackgroundRunningApps(
    apps: List<StageLauncherAppUi>,
    windows: List<StageLauncherWindowUi> = emptyList(),
    query: String = "",
): List<StageLauncherAppUi> {
    if (apps.isEmpty()) return emptyList()
    val windowedPids = windows.map { it.pid }.filter { it > 0 }.toHashSet()
    val windowedBundles = windows.mapNotNull { w ->
        w.bundleId?.trim()?.lowercase(Locale.ROOT)?.takeIf { it.isNotEmpty() }
    }.toHashSet()

    return apps.filter { app ->
        if (!app.isRunning || app.windowCount > 0) return@filter false
        if (isStageProtectedShellApp(app.bundleId, app.appId, app.appName)) return@filter false
        if (app.pid != null && app.pid in windowedPids) return@filter false
        val appBundleLower = app.bundleId?.trim()?.lowercase(Locale.ROOT)
        if (!appBundleLower.isNullOrEmpty() && appBundleLower in windowedBundles) return@filter false
        if (query.isBlank()) {
            true
        } else {
            matchesStageSearch(query, app.appName, app.bundleId, app.pinyinFull, app.pinyinInitials)
        }
    }.sortedWith(
        compareBy<StageLauncherAppUi> { it.dockIndex == null }
            .thenBy { it.dockIndex ?: Int.MAX_VALUE }
            .thenBy { it.appName.lowercase(Locale.ROOT) },
    )
}

internal fun matchesStageSearch(query: String, vararg fields: String?): Boolean {
    val normalized = query.trim().lowercase(Locale.ROOT)
    if (normalized.isEmpty()) return true
    val tokens = normalized.split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (tokens.isEmpty()) return true
    val candidates = fields.mapNotNull { it?.trim()?.lowercase(Locale.ROOT)?.takeIf { s -> s.isNotEmpty() } }
    if (candidates.isEmpty()) return false
    return tokens.all { token -> candidates.any { it.contains(token) } }
}

internal fun filterStageLauncherWindows(
    windows: List<StageLauncherWindowUi>,
    query: String,
): List<StageLauncherWindowUi> {
    if (query.isBlank()) return windows
    return windows.filter { w ->
        matchesStageSearch(query, w.appName, w.title, w.bundleId, w.pinyinFull, w.pinyinInitials)
    }
}

internal fun filterStageLauncherApps(
    apps: List<StageLauncherAppUi>,
    query: String,
): List<StageLauncherAppUi> {
    if (query.isBlank()) return apps
    return apps.filter { a ->
        matchesStageSearch(query, a.appName, a.bundleId, a.pinyinFull, a.pinyinInitials)
    }
}

internal data class StageDockCustomState(
    val pinnedAppIds: List<String> = emptyList(),
    val hiddenAppIds: Set<String> = emptySet(),
) {
    val isCustomized: Boolean
        get() = pinnedAppIds.isNotEmpty() || hiddenAppIds.isNotEmpty()
}

internal fun isAppInStageDock(
    app: StageLauncherAppUi,
    custom: StageDockCustomState = StageDockCustomState(),
): Boolean {
    if (app.appId in custom.hiddenAppIds) return false
    return app.dockIndex != null || app.appId in custom.pinnedAppIds
}

internal fun toggleStageDockApp(
    app: StageLauncherAppUi,
    custom: StageDockCustomState,
): Pair<StageDockCustomState, Boolean> {
    val id = app.appId.trim()
    if (id.isEmpty()) return custom to false
    val currentlyInDock = isAppInStageDock(app, custom)
    return if (currentlyInDock) {
        val nextPinned = custom.pinnedAppIds.filterNot { it == id }
        val nextHidden = if (app.dockIndex != null) {
            (custom.hiddenAppIds + id).take(64).toSet()
        } else {
            custom.hiddenAppIds - id
        }
        StageDockCustomState(pinnedAppIds = nextPinned, hiddenAppIds = nextHidden) to false
    } else {
        val nextHidden = custom.hiddenAppIds - id
        val nextPinned = if (app.dockIndex == null) {
            if (id in custom.pinnedAppIds) {
                custom.pinnedAppIds
            } else {
                (custom.pinnedAppIds + id).take(64)
            }
        } else {
            custom.pinnedAppIds.filterNot { it == id }
        }
        StageDockCustomState(pinnedAppIds = nextPinned, hiddenAppIds = nextHidden) to true
    }
}

internal fun encodeStageDockCustomState(state: StageDockCustomState): String = buildJsonObject {
    put("pinned", buildJsonArray {
        state.pinnedAppIds.map(String::trim).filter(String::isNotEmpty).distinct().take(64).forEach {
            add(JsonPrimitive(it))
        }
    })
    put("hidden", buildJsonArray {
        state.hiddenAppIds.map(String::trim).filter(String::isNotEmpty).distinct().take(64).forEach {
            add(JsonPrimitive(it))
        }
    })
}.toString()

internal fun decodeStageDockCustomState(raw: String?): StageDockCustomState {
    if (raw.isNullOrBlank()) return StageDockCustomState()
    return runCatching {
        val obj = Json.parseToJsonElement(raw) as? JsonObject ?: return@runCatching StageDockCustomState()
        val pinned = (obj["pinned"] as? JsonArray).orEmpty()
            .mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) }
            .distinct()
            .take(64)
        val hidden = (obj["hidden"] as? JsonArray).orEmpty()
            .mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) }
            .distinct()
            .take(64)
            .toSet()
        StageDockCustomState(pinnedAppIds = pinned, hiddenAppIds = hidden)
    }.getOrDefault(StageDockCustomState())
}

internal object StageDockStore {
    private const val PREFS_NAME = "orbis_stage_dock"

    private fun key(hostId: String?): String =
        "dock:${hostId?.trim()?.takeIf(String::isNotEmpty) ?: "default"}"

    fun load(context: Context, hostId: String?): StageDockCustomState {
        val raw = context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(key(hostId), null)
        return decodeStageDockCustomState(raw)
    }

    fun save(context: Context, hostId: String?, state: StageDockCustomState) {
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(key(hostId), encodeStageDockCustomState(state))
            .apply()
    }

    fun toggle(context: Context, hostId: String?, app: StageLauncherAppUi): Pair<StageDockCustomState, Boolean> {
        val current = load(context, hostId)
        val (next, added) = toggleStageDockApp(app, current)
        save(context, hostId, next)
        return next to added
    }

    fun reset(context: Context, hostId: String?): StageDockCustomState {
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(key(hostId))
            .apply()
        return StageDockCustomState()
    }
}

internal fun stageDockApps(
    apps: List<StageLauncherAppUi>,
    custom: StageDockCustomState = StageDockCustomState(),
): List<StageLauncherAppUi> {
    val byId = apps.associateBy { it.appId }
    val seen = HashSet<String>()
    val result = ArrayList<StageLauncherAppUi>()

    val hostDocked = apps
        .filter { it.dockIndex != null && it.appId !in custom.hiddenAppIds }
        .sortedBy { it.dockIndex }
    for (app in hostDocked) {
        if (seen.add(app.appId)) {
            result.add(app)
        }
    }
    for (id in custom.pinnedAppIds) {
        if (id in custom.hiddenAppIds) continue
        val app = byId[id] ?: continue
        if (seen.add(app.appId)) {
            result.add(app)
        }
    }
    if (result.isNotEmpty()) return result
    return if (!custom.isCustomized) apps.filter { it.isRunning } else emptyList()
}

internal fun groupStageWindowsByApp(
    windows: List<StageLauncherWindowUi>,
    apps: List<StageLauncherAppUi>,
    activeWindowId: String? = null,
): List<StageLauncherWindowGroup> {
    if (windows.isEmpty()) return emptyList()
    val appByBundle = apps.mapNotNull { a -> a.bundleId?.let { it to a } }.toMap()
    val appByName = apps.associateBy { it.appName.lowercase(Locale.ROOT) }
    val grouped = LinkedHashMap<String, MutableList<StageLauncherWindowUi>>()
    for (win in windows) {
        val key = win.appIdentityKey
        grouped.getOrPut(key) { ArrayList() }.add(win)
    }
    return grouped.entries.map { (key, list) ->
        val sortedWindows = list.sortedWith(
            compareByDescending<StageLauncherWindowUi> { it.windowId == activeWindowId }
                .thenByDescending { it.isFocused }
                .thenBy { it.isMinimized },
        )
        val first = sortedWindows.first()
        val matchedApp = first.bundleId?.let(appByBundle::get)
            ?: appByName[first.appName.lowercase(Locale.ROOT)]
        StageLauncherWindowGroup(
            groupKey = key,
            appName = first.appName.ifBlank { matchedApp?.appName ?: key },
            bundleId = first.bundleId ?: matchedApp?.bundleId,
            appId = matchedApp?.appId ?: first.bundleId ?: first.appName,
            pid = first.pid.takeIf { it > 0 } ?: matchedApp?.pid,
            iconPngBase64 = first.iconPngBase64 ?: matchedApp?.iconPngBase64,
            windows = sortedWindows,
        )
    }.sortedWith(
        compareByDescending<StageLauncherWindowGroup> { group ->
            group.windows.any { it.windowId == activeWindowId }
        }.thenByDescending { group ->
            group.windows.any { it.isFocused }
        },
    )
}

// ── Zero-Reflow Local Keyboard Avoidance (ADR-0139 §4.6) ──

/**
 * Computes the local vertical canvas pan offset (`<= 0`) to keep the focused or tapped line cleanly
 * above the floating modifier key bar and soft keyboard without changing remote `viewportPoints`.
 *
 * Returns `0f` whenever the keyboard is closed, `focusNormY` is unknown, or the focused line already
 * sits above the occlusion threshold (`canvasHeightPx - imeBottomPx - keyRowHeightPx - breathingMarginPx`).
 */
internal fun computeStageImePanY(
    canvasHeightPx: Float,
    imeBottomPx: Float,
    keyRowHeightPx: Float,
    focusNormY: Float?,
    breathingMarginPx: Float = 96f,
): Float {
    if (!canvasHeightPx.isFinite() || canvasHeightPx <= 1f) return 0f
    if (!imeBottomPx.isFinite() || imeBottomPx <= 0f) return 0f
    if (focusNormY == null || !focusNormY.isFinite()) return 0f

    val safeKeyRow = if (keyRowHeightPx.isFinite()) keyRowHeightPx.coerceAtLeast(0f) else 0f
    val safeMargin = if (breathingMarginPx.isFinite()) breathingMarginPx.coerceAtLeast(0f) else 0f
    val clampedNormY = focusNormY.coerceIn(0f, 1000f)
    val focusY = (clampedNormY / 1000f) * canvasHeightPx
    val occlusionTopY = (canvasHeightPx - imeBottomPx - safeKeyRow).coerceAtLeast(0f)
    val targetMaxFocusY = (occlusionTopY - safeMargin).coerceAtLeast(0f)
    if (focusY <= targetMaxFocusY) return 0f

    val desiredShift = targetMaxFocusY - focusY // negative
    val maxUpwardShift = (imeBottomPx + safeKeyRow)
        .coerceAtMost(canvasHeightPx * 0.82f)
        .coerceAtLeast(0f)
    return desiredShift.coerceIn(-maxUpwardShift, 0f)
}

// ── Tactile Porcelain Polar Radial Dial on [⌨] (Hold & Slide Point-in-Sector Gesture) ──

internal const val STAGE_RADIAL_DEAD_ZONE_DP = 36f
internal const val STAGE_RADIAL_INNER_MAX_DP = 122f
internal const val STAGE_RADIAL_OUTER_MIN_DP = 126f
internal const val STAGE_RADIAL_OUTER_MAX_DP = 174f
internal const val STAGE_RADIAL_OUTER_CONE_HALF_DEG = 35f

internal enum class StageRadialFanAction {
    Undo,
    CopySync,
    Paste,
    PasteFromPhone,
    RightClick,
    MiddleClick,
}

internal data class StageRadialSectorSpec(
    val action: StageRadialFanAction,
    val startDeg: Float,
    val sweepDeg: Float,
    val innerRadiusDp: Float,
    val outerRadiusDp: Float,
) {
    val midDeg: Float get() = startDeg + sweepDeg * 0.5f
}

internal data class StageRadialFanHit(
    val action: StageRadialFanAction?,
    val inDeadZone: Boolean,
    val isOutside: Boolean,
    val distanceDp: Float,
    val angleDeg: Float,
)

internal fun stageRadialInnerSectors(isLandscape: Boolean): List<StageRadialSectorSpec> {
    val r0 = STAGE_RADIAL_DEAD_ZONE_DP
    val r1 = STAGE_RADIAL_INNER_MAX_DP
    return if (!isLandscape) {
        listOf(
            StageRadialSectorSpec(StageRadialFanAction.Undo, -165f, 30f, r0, r1),
            StageRadialSectorSpec(StageRadialFanAction.CopySync, -135f, 30f, r0, r1),
            StageRadialSectorSpec(StageRadialFanAction.Paste, -105f, 30f, r0, r1),
            StageRadialSectorSpec(StageRadialFanAction.RightClick, -75f, 30f, r0, r1),
            StageRadialSectorSpec(StageRadialFanAction.MiddleClick, -45f, 30f, r0, r1),
        )
    } else {
        listOf(
            StageRadialSectorSpec(StageRadialFanAction.Undo, 225f, 30f, r0, r1),
            StageRadialSectorSpec(StageRadialFanAction.CopySync, 195f, 30f, r0, r1),
            StageRadialSectorSpec(StageRadialFanAction.Paste, 165f, 30f, r0, r1),
            StageRadialSectorSpec(StageRadialFanAction.RightClick, 135f, 30f, r0, r1),
            StageRadialSectorSpec(StageRadialFanAction.MiddleClick, 105f, 30f, r0, r1),
        )
    }
}

internal fun stageRadialOuterPasteSector(isLandscape: Boolean): StageRadialSectorSpec {
    val r0 = STAGE_RADIAL_OUTER_MIN_DP
    val r1 = STAGE_RADIAL_OUTER_MAX_DP
    val start = if (!isLandscape) -125f else 145f
    return StageRadialSectorSpec(
        action = StageRadialFanAction.PasteFromPhone,
        startDeg = start,
        sweepDeg = 70f,
        innerRadiusDp = r0,
        outerRadiusDp = r1,
    )
}

private fun normalizeStageSignedDeg(deg: Float): Float {
    var d = deg % 360f
    if (d > 180f) d -= 360f
    if (d < -180f) d += 360f
    return d
}

/**
 * Clamps the visual center `(anchorXDp, anchorYDp)` of the radial dial inside `(viewportWidthDp, viewportHeightDp)`
 * so outer porcelain wedges and Frosted Jade chassis never clip off narrow phone edges.
 */
internal fun clampStageRadialFanCenter(
    anchorXDp: Float,
    anchorYDp: Float,
    viewportWidthDp: Float,
    viewportHeightDp: Float,
    isLandscape: Boolean,
): Pair<Float, Float> {
    if (viewportWidthDp <= 0f || viewportHeightDp <= 0f) {
        return anchorXDp to anchorYDp
    }
    return if (!isLandscape) {
        val minX = minOf(viewportWidthDp * 0.5f, 140f)
        val maxX = maxOf(viewportWidthDp * 0.5f, viewportWidthDp - 140f)
        val minY = minOf(viewportHeightDp * 0.5f, 192f)
        val maxY = maxOf(viewportHeightDp * 0.5f, viewportHeightDp - 42f)
        anchorXDp.coerceIn(minX, maxX) to anchorYDp.coerceIn(minY, maxY)
    } else {
        val minX = minOf(viewportWidthDp * 0.5f, 192f)
        val maxX = maxOf(viewportWidthDp * 0.5f, viewportWidthDp - 42f)
        val minY = minOf(viewportHeightDp * 0.5f, 140f)
        val maxY = maxOf(viewportHeightDp * 0.5f, viewportHeightDp - 140f)
        anchorXDp.coerceIn(minX, maxX) to anchorYDp.coerceIn(minY, maxY)
    }
}

/**
 * Strict bounded point-in-sector hit-test relative to the clamped visual dial center `(dxDp, dyDp)`.
 *
 * - Inside center well (`< 36dp`): `inDeadZone = true`, `action = null` (cancel).
 * - Outside angular span (`|slotOffsetDeg| > 75°`): `isOutside = true`, `action = null` (cancel).
 * - Beyond outer boundary (`> 122dp` outside `±35°`, or `> 174dp` inside `±35°`):
 *   `isOutside = true`, `action = null` (cancel — NO infinite ray-line projection!).
 */
internal fun resolveStageRadialFanHit(
    dxDp: Float,
    dyDp: Float,
    isLandscape: Boolean,
): StageRadialFanHit {
    if (!dxDp.isFinite() || !dyDp.isFinite()) {
        return StageRadialFanHit(
            action = null,
            inDeadZone = true,
            isOutside = false,
            distanceDp = 0f,
            angleDeg = 0f,
        )
    }
    val dist = kotlin.math.hypot(dxDp, dyDp)
    val rawDeg = Math.toDegrees(kotlin.math.atan2(dyDp.toDouble(), dxDp.toDouble())).toFloat()
    if (dist < STAGE_RADIAL_DEAD_ZONE_DP) {
        return StageRadialFanHit(
            action = null,
            inDeadZone = true,
            isOutside = false,
            distanceDp = dist,
            angleDeg = rawDeg,
        )
    }
    val slotOffsetDeg = if (!isLandscape) {
        normalizeStageSignedDeg(rawDeg + 90f)
    } else {
        normalizeStageSignedDeg(180f - rawDeg)
    }
    if (kotlin.math.abs(slotOffsetDeg) > 75f) {
        return StageRadialFanHit(
            action = null,
            inDeadZone = false,
            isOutside = true,
            distanceDp = dist,
            angleDeg = rawDeg,
        )
    }
    val inOuterCone = kotlin.math.abs(slotOffsetDeg) <= STAGE_RADIAL_OUTER_CONE_HALF_DEG
    val seamMidDp = (STAGE_RADIAL_INNER_MAX_DP + STAGE_RADIAL_OUTER_MIN_DP) * 0.5f
    if (inOuterCone && dist > seamMidDp) {
        if (dist > STAGE_RADIAL_OUTER_MAX_DP) {
            return StageRadialFanHit(
                action = null,
                inDeadZone = false,
                isOutside = true,
                distanceDp = dist,
                angleDeg = rawDeg,
            )
        }
        return StageRadialFanHit(
            action = StageRadialFanAction.PasteFromPhone,
            inDeadZone = false,
            isOutside = false,
            distanceDp = dist,
            angleDeg = rawDeg,
        )
    }
    if (dist > STAGE_RADIAL_INNER_MAX_DP) {
        return StageRadialFanHit(
            action = null,
            inDeadZone = false,
            isOutside = true,
            distanceDp = dist,
            angleDeg = rawDeg,
        )
    }
    val clamped = slotOffsetDeg.coerceIn(-74.99f, 74.99f)
    val idx = ((clamped + 75f) / 30f).toInt().coerceIn(0, 4)
    val action = when (idx) {
        0 -> StageRadialFanAction.Undo
        1 -> StageRadialFanAction.CopySync
        2 -> StageRadialFanAction.Paste
        3 -> StageRadialFanAction.RightClick
        else -> StageRadialFanAction.MiddleClick
    }
    return StageRadialFanHit(
        action = action,
        inDeadZone = false,
        isOutside = false,
        distanceDp = dist,
        angleDeg = rawDeg,
    )
}

/**
 * Resolves a live workspace-coordinate touch point `(fingerXDp, fingerYDp)` against the clamped visual dial center.
 */
internal fun resolveStageRadialFanTouchHit(
    anchorXDp: Float,
    anchorYDp: Float,
    fingerXDp: Float,
    fingerYDp: Float,
    viewportWidthDp: Float,
    viewportHeightDp: Float,
    isLandscape: Boolean,
): StageRadialFanHit {
    val (cx, cy) = clampStageRadialFanCenter(
        anchorXDp = anchorXDp,
        anchorYDp = anchorYDp,
        viewportWidthDp = viewportWidthDp,
        viewportHeightDp = viewportHeightDp,
        isLandscape = isLandscape,
    )
    return resolveStageRadialFanHit(
        dxDp = fingerXDp - cx,
        dyDp = fingerYDp - cy,
        isLandscape = isLandscape,
    )
}

// ── Continuous 3-Detent Stage Launcher Kinematics & Cross-Stage Morphing ──

internal data class StageLauncherMorphProgress(
    val peekProgress: Float,
    val fullProgress: Float,
    val peekContentAlpha: Float,
    val fullContentAlpha: Float,
    val peekTranslateYFactor: Float,
    val fullTranslateYFactor: Float,
    val scrimAlpha: Float,
) {
    val showQuickPeekLayer: Boolean
        get() = peekContentAlpha > 0.004f

    val showFullLayer: Boolean
        get() = fullContentAlpha > 0.004f

    val fullLayerInteractive: Boolean
        get() = fullProgress >= 0.52f
}

private fun stageSmoothstep01(x: Float): Float {
    val t = x.coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
}

/**
 * C¹-continuous thumb-pull -> sheet-height curve (`Hidden` -> `QuickPeek` -> `Full`) with smooth
 * asymptotic rubber-band resistance above `fullPx` (zero slope kinks at detent thresholds).
 */
internal fun mapStageBottomBarPullToHeight(
    rawPullUpPx: Float,
    peekPx: Float,
    fullPx: Float,
    peekPullPx: Float,
    fullPullPx: Float,
): Float {
    if (!rawPullUpPx.isFinite() || rawPullUpPx <= 0f) return 0f
    val safePeek = peekPx.coerceAtLeast(180f)
    val safeFull = fullPx.coerceAtLeast(safePeek + 120f)
    val u1 = peekPullPx.coerceAtLeast(36f)
    val u2 = fullPullPx.coerceAtLeast(u1 + 72f)
    val span = (safeFull - safePeek).coerceAtLeast(1f)
    val du = (u2 - u1).coerceAtLeast(1f)
    val s1 = (safePeek / u1).coerceAtLeast(1f)
    val s2 = (span / du).coerceAtLeast(0.4f)
    // Shared junction slope keeps C¹ continuity while staying monotonic across both segments.
    val k1 = minOf(s1, s2, (2f * s1 + s2) / 3f)
    val k2 = (0.65f * s2).coerceAtMost(1.8f * s2)

    return when {
        rawPullUpPx <= u1 -> {
            val t = (rawPullUpPx / u1).coerceIn(0f, 1f)
            val m0 = u1 * (1.28f * s1).coerceAtLeast(k1)
            val m1 = u1 * k1
            val h10 = t * t * t - 2f * t * t + t
            val h01 = -2f * t * t * t + 3f * t * t
            val h11 = t * t * t - t * t
            (h10 * m0 + h01 * safePeek + h11 * m1).coerceIn(0f, safePeek)
        }
        rawPullUpPx <= u2 -> {
            val t = ((rawPullUpPx - u1) / du).coerceIn(0f, 1f)
            val m0 = du * k1
            val m1 = du * k2
            val h00 = 2f * t * t * t - 3f * t * t + 1f
            val h10 = t * t * t - 2f * t * t + t
            val h01 = -2f * t * t * t + 3f * t * t
            val h11 = t * t * t - t * t
            val delta = h00 * 0f + h10 * m0 + h01 * span + h11 * m1
            (safePeek + delta).coerceIn(safePeek, safeFull)
        }
        else -> {
            val over = rawPullUpPx - u2
            val maxRubber = minOf(safeFull * 0.035f, 36f).coerceAtLeast(6f)
            val slope = k2.coerceAtLeast(0.25f)
            val stretch = maxRubber * (1f - 1f / (1f + (over * slope) / maxRubber))
            safeFull + stretch
        }
    }
}

/**
 * Applies smooth asymptotic rubber-band resistance above `fullPx` when dragging an already-open sheet.
 */
internal fun clampStageOpenSheetHeight(
    unclampedHeightPx: Float,
    fullPx: Float,
): Float {
    if (!unclampedHeightPx.isFinite() || unclampedHeightPx <= 0f) return 0f
    val safeFull = fullPx.coerceAtLeast(300f)
    if (unclampedHeightPx <= safeFull) return unclampedHeightPx
    val over = unclampedHeightPx - safeFull
    val maxRubber = minOf(safeFull * 0.035f, 36f).coerceAtLeast(6f)
    val stretch = maxRubber * (1f - 1f / (1f + (over * 0.45f) / maxRubber))
    return safeFull + stretch
}

/**
 * Computes continuous, zero-pop cross-stage morphing weights between `QuickPeek` and `Full`
 * directly from live sheet height `heightPx`.
 */
internal fun computeStageLauncherMorphProgress(
    heightPx: Float,
    peekPx: Float,
    fullPx: Float,
): StageLauncherMorphProgress {
    val safePeek = peekPx.coerceAtLeast(180f)
    val safeFull = fullPx.coerceAtLeast(safePeek + 120f)
    val h = if (heightPx.isFinite()) heightPx.coerceAtLeast(0f) else 0f
    val peekProgress = (h / safePeek).coerceIn(0f, 1f)
    val span = (safeFull - safePeek).coerceAtLeast(1f)
    val fullLinear = ((h - safePeek) / span).coerceIn(0f, 1f)
    val fullProgress = stageSmoothstep01(fullLinear)

    // Overlapping smoothstep crossfade window centered symmetrically at fullLinear = 0.46
    // so combined opacity stays ~1.0 throughout the cross-stage morph (zero blank dip or pop).
    val peekFadeOut = stageSmoothstep01((fullLinear - 0.14f) / 0.64f)
    val peekAppear = stageSmoothstep01((peekProgress - 0.04f) / 0.34f)
    val peekContentAlpha = ((1f - peekFadeOut) * peekAppear).coerceIn(0f, 1f)
    val fullContentAlpha = stageSmoothstep01((fullLinear - 0.14f) / 0.64f).coerceIn(0f, 1f)

    // Subtle opposing vertical parallax (-1..+1 scaled by 18-24dp in UI) so QuickPeek recedes
    // upward while Full Launcher rises into place inside the same expanding porcelain surface.
    val peekTranslateYFactor = -fullProgress
    val fullTranslateYFactor = 1f - fullProgress
    val scrimAlpha = (0.28f * peekProgress + 0.14f * fullProgress).coerceIn(0f, 0.42f)

    return StageLauncherMorphProgress(
        peekProgress = peekProgress,
        fullProgress = fullProgress,
        peekContentAlpha = peekContentAlpha,
        fullContentAlpha = fullContentAlpha,
        peekTranslateYFactor = peekTranslateYFactor,
        fullTranslateYFactor = fullTranslateYFactor,
        scrimAlpha = scrimAlpha,
    )
}


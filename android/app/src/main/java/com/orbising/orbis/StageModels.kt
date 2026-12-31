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
    val secure: Boolean = false,
)

internal data class StageTapFocusSettlementUi(
    val seq: Int,
    val focused: Boolean,
    val tapHitEditable: Boolean,
    val secure: Boolean = false,
)

internal enum class StageTapKeyboardAction {
    None,
    OpenAuto,
    DismissAuto,
}

internal fun resolveStageTapKeyboardAction(
    tapTriggered: Boolean,
    focused: Boolean,
    tapHitEditable: Boolean,
    manualKeyboardOpen: Boolean,
): StageTapKeyboardAction {
    if (!tapTriggered) return StageTapKeyboardAction.None
    if (tapHitEditable) return StageTapKeyboardAction.OpenAuto
    if (!focused && !manualKeyboardOpen) return StageTapKeyboardAction.DismissAuto
    return StageTapKeyboardAction.None
}

internal data class StageSwitchingTargetUi(
    val appId: String? = null,
    val bundleId: String? = null,
    val appName: String,
    val windowId: String? = null,
    val originWindowId: String? = null,
    val iconPngBase64: String? = null,
    val startedAtMs: Long = 0L,
)

private fun normalizeConcreteStageBundleIdentity(raw: String?): String? {
    val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val norm = trimmed.replace('\\', '/').lowercase(Locale.ROOT)
    if (norm.endsWith(".lnk") || norm.endsWith(".url") || "://" in norm) {
        return null
    }
    if (norm == "ms-settings:" || norm.startsWith("shell:appsfolder/") || norm.endsWith(".exe") || norm.endsWith(".app")) {
        return norm
    }
    if ('/' !in norm && ':' !in norm && '.' in norm) {
        return norm
    }
    return null
}

private fun hasExplicitStageBundleConflict(targetBundleId: String?, activeBundleId: String?): Boolean {
    val targetSpec = normalizeConcreteStageBundleIdentity(targetBundleId) ?: return false
    val activeSpec = normalizeConcreteStageBundleIdentity(activeBundleId) ?: return false
    if (targetSpec == activeSpec) return false
    if (targetSpec.startsWith("shell:appsfolder/") && "/windowsapps/" in activeSpec) {
        val aumid = targetSpec.removePrefix("shell:appsfolder/")
        val bang = aumid.indexOf('!')
        if (bang > 2) {
            val family = aumid.substring(0, bang)
            val us = family.lastIndexOf('_')
            if (us > 0) {
                val pkgName = family.substring(0, us)
                if ("/windowsapps/${pkgName}_" in activeSpec) return false
            }
        }
    }
    if (targetSpec.endsWith(".exe") && activeSpec.endsWith(".exe")) {
        fun installRoot(path: String): String? {
            val slash = path.lastIndexOf('/')
            if (slash <= 2) return null
            var dir = path.substring(0, slash + 1)
            if (dir.endsWith("/bin/") && dir.length > 6) {
                dir = dir.dropLast(4)
            }
            if (dir.length <= 4 || ":/windows/" in dir || dir.endsWith("/windowsapps/") ||
                dir.endsWith(":/program files/") || dir.endsWith(":/program files (x86)/") || dir.endsWith(":/users/")
            ) {
                return null
            }
            return dir
        }
        val tDir = installRoot(targetSpec)
        if (tDir != null && tDir == installRoot(activeSpec)) return false
    }
    return true
}

internal fun shouldConfirmStageSwitch(
    target: StageSwitchingTargetUi,
    activeWindowId: String?,
    activeBundleId: String? = null,
): Boolean {
    val wid = activeWindowId?.takeIf { it.isNotEmpty() } ?: return false
    val expectedWindowId = target.windowId?.takeIf { it.isNotEmpty() }
    if (expectedWindowId != null) {
        return wid == expectedWindowId
    }
    if (wid == target.originWindowId) {
        return false
    }
    return !hasExplicitStageBundleConflict(target.bundleId, activeBundleId)
}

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
    val secure: Boolean? = null,
    val tapTriggered: Boolean? = null,
    val tapHitEditable: Boolean? = null,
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
        secure = obj.stageBool("secure"),
        tapTriggered = obj.stageBool("tapTriggered"),
        tapHitEditable = obj.stageBool("tapHitEditable"),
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

/**
 * Returns apps for the unified All Apps grid. When browsing without a search query,
 * background-running tray apps (which have no card in the Windows carousel) surface first,
 * followed by other running apps, then inactive apps, preserving relative order inside each group.
 */
internal fun stageAllAppsForDisplay(
    apps: List<StageLauncherAppUi>,
    windows: List<StageLauncherWindowUi> = emptyList(),
    query: String = "",
): List<StageLauncherAppUi> {
    val filtered = filterStageLauncherApps(apps, query)
    if (query.isNotBlank() || filtered.size <= 1) return filtered
    val bgIds = stageBackgroundRunningApps(filtered, windows).map { it.appId }.toHashSet()
    val background = ArrayList<StageLauncherAppUi>()
    val running = ArrayList<StageLauncherAppUi>()
    val inactive = ArrayList<StageLauncherAppUi>()
    for (app in filtered) {
        when {
            app.appId in bgIds -> background.add(app)
            app.isRunning -> running.add(app)
            else -> inactive.add(app)
        }
    }
    return buildList(filtered.size) {
        addAll(background)
        addAll(running)
        addAll(inactive)
    }
}

/**
 * Computes the compact QuickPeek sheet height (in dp) so the sheet cleanly frames Open Windows
 * and the Dock strip without half-clipping the All Apps section below the fold.
 */
internal fun computeStageLauncherPeekHeightDp(
    hasWindows: Boolean,
    showDock: Boolean,
    isWideCard: Boolean = false,
    navBottomDp: Float = 0f,
): Float {
    val basePeek = when {
        hasWindows && showDock -> if (isWideCard) 310f else 286f
        showDock -> 256f
        hasWindows -> if (isWideCard) 226f else 202f
        else -> 220f
    }
    val safeNav = if (navBottomDp.isFinite()) navBottomDp.coerceAtLeast(0f) else 0f
    val extraNav = (safeNav - 16f).coerceIn(0f, 18f)
    return basePeek + extraNav
}

internal data class StageThumbnailTrimInsets(
    val left: Int = 0,
    val top: Int = 0,
    val right: Int = 0,
    val bottom: Int = 0,
) {
    val isEmpty: Boolean get() = left == 0 && top == 0 && right == 0 && bottom == 0
}

/**
 * Detects symmetrical neutral white/gray window drop-shadow framing (e.g. legacy macOS
 * `CGWindowListCreateImage` without `.boundsIgnoreFraming` flattened onto white in JPEG)
 * while strictly leaving flush screenshots, blank white windows, and asymmetric layouts untouched.
 */
internal fun computeStageThumbnailTrimInsets(
    width: Int,
    height: Int,
    rgbAt: (x: Int, y: Int) -> Int,
): StageThumbnailTrimInsets {
    if (width < 32 || height < 32) return StageThumbnailTrimInsets()
    val sampleCount = 24
    val lumas = IntArray(sampleCount)

    fun lumaOf(c: Int): Int {
        val r = (c ushr 16) and 0xFF
        val g = (c ushr 8) and 0xFF
        val b = c and 0xFF
        return (r * 77 + g * 150 + b * 29) ushr 8
    }

    fun chromaOf(c: Int): Int {
        val r = (c ushr 16) and 0xFF
        val g = (c ushr 8) and 0xFF
        val b = c and 0xFF
        return maxOf(r, g, b) - minOf(r, g, b)
    }

    val yStart = (height * 0.14f).toInt().coerceIn(0, height - 1)
    val yEnd = (height * 0.86f).toInt().coerceIn(yStart, height - 1)

    fun isWhiteOuterCol(x: Int): Boolean {
        var hits = 0
        for (i in 0 until sampleCount) {
            val y = yStart + ((yEnd - yStart) * i) / (sampleCount - 1)
            val c = rgbAt(x, y)
            if (chromaOf(c) <= 14 && lumaOf(c) >= 240) hits++
        }
        return hits >= sampleCount - 2
    }

    fun isHaloCol(x: Int): Boolean {
        var hits = 0
        for (i in 0 until sampleCount) {
            val y = yStart + ((yEnd - yStart) * i) / (sampleCount - 1)
            val c = rgbAt(x, y)
            val l = lumaOf(c)
            lumas[i] = l
            if (chromaOf(c) <= 18 && l >= 175) hits++
        }
        if (hits < sampleCount - 2) return false
        lumas.sort()
        return (lumas[sampleCount - 3] - lumas[2]) <= 26
    }

    if (!isWhiteOuterCol(0) || !isWhiteOuterCol(width - 1)) {
        return StageThumbnailTrimInsets()
    }

    val maxTrimX = (width * 0.26f).toInt().coerceAtLeast(4)
    var left = 0
    while (left < maxTrimX && isHaloCol(left)) left++
    var right = 0
    while (right < maxTrimX && isHaloCol(width - 1 - right)) right++

    if (left < 2 || right < 2 || left >= maxTrimX || right >= maxTrimX) {
        return StageThumbnailTrimInsets()
    }
    val maxAsymmetry = maxOf(4, width / 16)
    if (kotlin.math.abs(left - right) > maxAsymmetry) {
        return StageThumbnailTrimInsets()
    }

    val trimL = (left + 1).coerceAtMost(maxTrimX)
    val trimR = (right + 1).coerceAtMost(maxTrimX)
    val innerXStart = (trimL + 2).coerceIn(0, width - 1)
    val innerXEnd = (width - 1 - trimR - 2).coerceIn(innerXStart, width - 1)

    fun isWhiteOuterRow(y: Int): Boolean {
        var hits = 0
        for (i in 0 until sampleCount) {
            val x = innerXStart + ((innerXEnd - innerXStart) * i) / (sampleCount - 1)
            val c = rgbAt(x, y)
            if (chromaOf(c) <= 14 && lumaOf(c) >= 240) hits++
        }
        return hits >= sampleCount - 2
    }

    fun isHaloRow(y: Int): Boolean {
        var hits = 0
        for (i in 0 until sampleCount) {
            val x = innerXStart + ((innerXEnd - innerXStart) * i) / (sampleCount - 1)
            val c = rgbAt(x, y)
            val l = lumaOf(c)
            lumas[i] = l
            if (chromaOf(c) <= 18 && l >= 175) hits++
        }
        if (hits < sampleCount - 2) return false
        lumas.sort()
        return (lumas[sampleCount - 3] - lumas[2]) <= 26
    }

    val maxTrimTop = minOf((height * 0.22f).toInt(), maxOf(6, (trimL * 1.4f).toInt()))
    val maxTrimBottom = minOf((height * 0.28f).toInt(), maxOf(8, (trimL * 2.0f).toInt()))

    var trimT = 0
    if (maxTrimTop > 1 && isWhiteOuterRow(0)) {
        var t = 0
        while (t < maxTrimTop && isHaloRow(t)) t++
        if (t in 1 until maxTrimTop) {
            trimT = (t + 1).coerceAtMost(maxTrimTop)
        }
    }

    var trimB = 0
    if (maxTrimBottom > 1 && isWhiteOuterRow(height - 1)) {
        var b = 0
        while (b < maxTrimBottom && isHaloRow(height - 1 - b)) b++
        if (b in 1 until maxTrimBottom) {
            trimB = (b + 1).coerceAtMost(maxTrimBottom)
        }
    }

    if (width - trimL - trimR < (width * 0.50f).toInt() ||
        height - trimT - trimB < (height * 0.50f).toInt()
    ) {
        return StageThumbnailTrimInsets()
    }
    return StageThumbnailTrimInsets(left = trimL, top = trimT, right = trimR, bottom = trimB)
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
internal const val STAGE_RADIAL_LATCH_DWELL_MS = 750L
internal const val STAGE_RADIAL_LATCH_STILL_SLOP_DP = 5f
internal const val STAGE_CAPSULE_MOMENTARY_HOLD_MS = 220L
internal const val STAGE_CAPSULE_SHORT_TAP_MAX_MS = 360L
internal const val STAGE_CAPSULE_LATCH_HOLD_MS = 600L

enum class RemoteDesktopMouseButton(val wireName: String) {
    Left("left"),
    Middle("middle"),
    Right("right"),
    ;

    companion object {
        val pressOrder: List<RemoteDesktopMouseButton> = listOf(Middle, Right, Left)
        val releaseOrder: List<RemoteDesktopMouseButton> = listOf(Left, Right, Middle)

        fun fromWireName(raw: String): RemoteDesktopMouseButton? = when (raw.lowercase()) {
            "left" -> Left
            "middle" -> Middle
            "right" -> Right
            else -> null
        }
    }
}

enum class StageMousePressSource {
    Capsule,
    DeckBar,
    DeckKeycap,
}

enum class StagePointerTouchSurface {
    Canvas,
    DeckTrackpad,
    WheelScrub,
}

data class StageMouseSwitchState(
    val capsuleVisible: Boolean = false,
    val wheelLocked: Boolean = false,
    val armedOneShot: RemoteDesktopMouseButton? = null,
    val latchedSources: Map<RemoteDesktopMouseButton, Set<StageMousePressSource>> = emptyMap(),
    val momentarySources: Map<RemoteDesktopMouseButton, Set<StageMousePressSource>> = emptyMap(),
    val canvasHeld: Set<RemoteDesktopMouseButton> = emptySet(),
    val canvasTouchSources: Set<StagePointerTouchSurface> = emptySet(),
    val canvasTouchGeneration: Int = 0,
) {
    val canvasTouchActive: Boolean
        get() = canvasTouchSources.isNotEmpty()

    val latched: Set<RemoteDesktopMouseButton>
        get() = latchedSources.entries
            .mapNotNull { (btn, sources) -> btn.takeIf { sources.isNotEmpty() } }
            .toSet()

    val momentary: Set<RemoteDesktopMouseButton>
        get() = momentarySources.entries
            .mapNotNull { (btn, sources) -> btn.takeIf { sources.isNotEmpty() } }
            .toSet()

    val heldButtons: Set<RemoteDesktopMouseButton>
        get() = latched + momentary + canvasHeld

    val backgroundHeldButtons: Set<RemoteDesktopMouseButton>
        get() = latched + momentary

    val hasBackgroundHeldLeftButton: Boolean
        get() = RemoteDesktopMouseButton.Left in backgroundHeldButtons

    val hasHeldNonLeftButton: Boolean
        get() {
            val bg = backgroundHeldButtons
            return RemoteDesktopMouseButton.Middle in bg || RemoteDesktopMouseButton.Right in bg
        }

    val dragLocked: Boolean
        get() = isLatched(RemoteDesktopMouseButton.Left)

    fun isLatched(button: RemoteDesktopMouseButton): Boolean =
        latchedSources[button]?.isNotEmpty() == true

    fun isMomentary(button: RemoteDesktopMouseButton): Boolean =
        momentarySources[button]?.isNotEmpty() == true

    fun isDepressed(button: RemoteDesktopMouseButton): Boolean = button in heldButtons

    fun isArmed(button: RemoteDesktopMouseButton): Boolean =
        armedOneShot == button && !isDepressed(button)

    fun withLatched(
        button: RemoteDesktopMouseButton,
        locked: Boolean,
        source: StageMousePressSource = StageMousePressSource.Capsule,
    ): StageMouseSwitchState {
        return if (locked) {
            val nextSet = latchedSources[button].orEmpty() + source
            copy(
                latchedSources = latchedSources + (button to nextSet),
                armedOneShot = if (armedOneShot == button) null else armedOneShot,
            )
        } else {
            if (button !in latchedSources) this else copy(latchedSources = latchedSources - button)
        }
    }

    fun withoutLatchedSource(source: StageMousePressSource): StageMouseSwitchState {
        if (latchedSources.isEmpty()) return this
        val nextMap = buildMap<RemoteDesktopMouseButton, Set<StageMousePressSource>> {
            for ((btn, set) in latchedSources) {
                val pruned = set - source
                if (pruned.isNotEmpty()) {
                    put(btn, pruned)
                }
            }
        }
        return if (nextMap == latchedSources) this else copy(latchedSources = nextMap)
    }

    fun withMomentary(
        button: RemoteDesktopMouseButton,
        source: StageMousePressSource,
        pressed: Boolean,
    ): StageMouseSwitchState {
        val prevSet = momentarySources[button].orEmpty()
        val nextSet = if (pressed) prevSet + source else prevSet - source
        val nextMap = if (nextSet.isEmpty()) {
            momentarySources - button
        } else {
            momentarySources + (button to nextSet)
        }
        return copy(
            momentarySources = nextMap,
            armedOneShot = if (pressed && armedOneShot == button) null else armedOneShot,
        )
    }

    fun withoutMomentarySource(source: StageMousePressSource): StageMouseSwitchState {
        if (momentarySources.isEmpty()) return this
        val nextMap = buildMap<RemoteDesktopMouseButton, Set<StageMousePressSource>> {
            for ((btn, set) in momentarySources) {
                val pruned = set - source
                if (pruned.isNotEmpty()) {
                    put(btn, pruned)
                }
            }
        }
        return if (nextMap == momentarySources) this else copy(momentarySources = nextMap)
    }
}

internal fun stageMouseWheelNotchUnits(isMacHost: Boolean): Double =
    if (isMacHost) 36.0 else 120.0

internal fun stageMouseWheelGainY(
    isMacHost: Boolean,
    notchSpan: Double = 18.0,
): Double = stageMouseWheelNotchUnits(isMacHost) / notchSpan.coerceAtLeast(1.0)

internal fun stageMouseWheelGainX(
    isMacHost: Boolean,
    notchSpan: Double = 18.0,
    horizontalBoost: Double = 2.5,
): Double {
    val base = if (isMacHost) 36.0 else -120.0
    return (base * horizontalBoost) / notchSpan.coerceAtLeast(1.0)
}

internal fun shouldActivateMiddleButtonWheelScrub(
    totalDx: Float,
    totalDy: Float,
    activateX: Float = 10f,
    activateY: Float = 7f,
): Boolean {
    if (!totalDx.isFinite() || !totalDy.isFinite()) return false
    return kotlin.math.abs(totalDy) >= activateY.coerceAtLeast(1f) ||
        kotlin.math.abs(totalDx) >= activateX.coerceAtLeast(1f)
}

internal enum class StageRadialFanAction {
    Undo,
    CopySync,
    Paste,
    PasteFromPhone,
    RightClick,
    MiddleClick,
    ;

    val mouseSwitchButton: RemoteDesktopMouseButton?
        get() = when (this) {
            RightClick -> RemoteDesktopMouseButton.Right
            MiddleClick -> RemoteDesktopMouseButton.Middle
            else -> null
        }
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

// ── Unified Single-Surface 3-Detent Stage Launcher Kinematics ──

internal enum class StageLauncherPresentation {
    Hidden,
    QuickPeek,
    Full,
}

/**
 * Pure 1:1 linear sheet height tracking in `[0, fullPx]` with gentle rubber-band resistance above `fullPx`.
 */
internal fun clampStageSheetHeight(
    unclampedHeightPx: Float,
    fullPx: Float,
): Float {
    if (!unclampedHeightPx.isFinite() || unclampedHeightPx <= 0f) return 0f
    val safeFull = fullPx.coerceAtLeast(240f)
    if (unclampedHeightPx <= safeFull) return unclampedHeightPx
    val over = unclampedHeightPx - safeFull
    val maxRubber = minOf(safeFull * 0.035f, 28f).coerceAtLeast(6f)
    val stretch = maxRubber * (1f - 1f / (1f + (over * 0.35f) / maxRubber))
    return safeFull + stretch
}

/**
 * Monotonic backdrop scrim opacity proportional to live sheet height (`0 -> 0.28` at `peekPx`, `-> 0.42` at `fullPx`).
 */
internal fun computeStageLauncherScrimAlpha(
    heightPx: Float,
    peekPx: Float,
    fullPx: Float,
): Float {
    val safePeek = peekPx.coerceAtLeast(180f)
    val safeFull = fullPx.coerceAtLeast(safePeek + 120f)
    val h = if (heightPx.isFinite()) heightPx.coerceAtLeast(0f) else 0f
    val peekProgress = (h / safePeek).coerceIn(0f, 1f)
    val fullProgress = ((h - safePeek) / (safeFull - safePeek).coerceAtLeast(1f)).coerceIn(0f, 1f)
    return (0.28f * peekProgress + 0.14f * fullProgress).coerceIn(0f, 0.42f)
}

/**
 * Resolves the release target detent (`Hidden` / `QuickPeek` / `Full`) from live sheet height and upward velocity.
 */
internal fun resolveStageLauncherDetent(
    heightPx: Float,
    velocityUpPxPerSec: Float,
    peekPx: Float,
    fullPx: Float,
    origin: StageLauncherPresentation,
    stepFlingVelocityPxPerSec: Float,
    fastFlingVelocityPxPerSec: Float,
    minFlingPullPx: Float,
): StageLauncherPresentation {
    val safePeek = peekPx.coerceAtLeast(180f)
    val safeFull = fullPx.coerceAtLeast(safePeek + 120f)
    val h = if (heightPx.isFinite()) heightPx.coerceAtLeast(0f) else 0f
    val vUp = if (velocityUpPxPerSec.isFinite()) velocityUpPxPerSec else 0f
    val stepV = stepFlingVelocityPxPerSec.coerceAtLeast(1f)
    val fastV = fastFlingVelocityPxPerSec.coerceAtLeast(stepV * 1.5f)

    if (vUp >= fastV && h >= minFlingPullPx) {
        return StageLauncherPresentation.Full
    }
    if (vUp <= -fastV) {
        return StageLauncherPresentation.Hidden
    }
    if (vUp >= stepV && h >= minFlingPullPx) {
        return if (origin == StageLauncherPresentation.Hidden && h < safePeek * 0.85f) {
            StageLauncherPresentation.QuickPeek
        } else {
            StageLauncherPresentation.Full
        }
    }
    if (vUp <= -stepV) {
        return if (origin == StageLauncherPresentation.Full && h > safePeek * 0.85f) {
            StageLauncherPresentation.QuickPeek
        } else {
            StageLauncherPresentation.Hidden
        }
    }

    val span = (safeFull - safePeek).coerceAtLeast(1f)
    val lowThreshold = when (origin) {
        StageLauncherPresentation.Hidden -> safePeek * 0.32f
        StageLauncherPresentation.QuickPeek -> safePeek * 0.65f
        StageLauncherPresentation.Full -> safePeek * 0.55f
    }
    val highThreshold = when (origin) {
        StageLauncherPresentation.Hidden -> (safePeek + safeFull) * 0.5f
        StageLauncherPresentation.QuickPeek -> safePeek + span * 0.32f
        StageLauncherPresentation.Full -> safeFull - span * 0.25f
    }
    return when {
        h < lowThreshold -> StageLauncherPresentation.Hidden
        h < highThreshold -> StageLauncherPresentation.QuickPeek
        else -> StageLauncherPresentation.Full
    }
}

/**
 * Per-`hostId` persistent 512-entry LRU Stage Launcher icon cache (ADR-0153).
 * Isolates `knownIconAppIds` and PNG payloads strictly per paired computer, performs lock-free
 * background warm-loads with zero UI-thread filesystem access, and orders all atomic snapshots
 * and unpair deletions through a single FIFO disk executor with a pure-memory generation fence.
 */
internal class StageHostIconDiskStore private constructor(
    private val rootDirProvider: (() -> java.io.File?)?,
    private val namespaceKey: String,
    hostId: String,
    private val onWarmLoaded: (() -> Unit)?,
) {
    constructor(
        rootDir: java.io.File?,
        hostId: String,
        onWarmLoaded: (() -> Unit)? = null,
    ) : this(
        rootDirProvider = if (rootDir == null) null else ({ rootDir }),
        namespaceKey = rootDir?.path ?: "",
        hostId = hostId,
        onWarmLoaded = onWarmLoaded,
    )

    companion object {
        const val MAX_ENTRIES = 512
        const val MAX_ICON_BASE64_BYTES = 262_144
        private const val APP_CACHE_NAMESPACE = "orbis_app_stage_icons"

        private val diskExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "orbis-stage-icon-disk").apply { isDaemon = true }
        }
        private val fileGenerations =
            java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.atomic.AtomicLong>()

        private fun currentGeneration(fileKey: String): Long =
            fileGenerations[fileKey]?.get() ?: 0L

        private fun bumpGeneration(fileKey: String): Long =
            fileGenerations
                .computeIfAbsent(fileKey) { java.util.concurrent.atomic.AtomicLong(0L) }
                .incrementAndGet()

        fun defaultRootDir(context: Context): java.io.File =
            java.io.File(context.applicationContext.cacheDir, "orbis_stage_icons")

        fun appRootDirProvider(context: Context): () -> java.io.File {
            val appCtx = context.applicationContext
            return { java.io.File(appCtx.cacheDir, "orbis_stage_icons") }
        }

        fun forAppProvider(
            rootProvider: (() -> java.io.File?)?,
            explicitRootDir: java.io.File?,
            hostId: String,
            onWarmLoaded: (() -> Unit)? = null,
        ): StageHostIconDiskStore = when {
            explicitRootDir != null -> StageHostIconDiskStore(
                rootDir = explicitRootDir,
                hostId = hostId,
                onWarmLoaded = onWarmLoaded,
            )
            rootProvider != null -> StageHostIconDiskStore(
                rootDirProvider = rootProvider,
                namespaceKey = APP_CACHE_NAMESPACE,
                hostId = hostId,
                onWarmLoaded = onWarmLoaded,
            )
            else -> StageHostIconDiskStore(
                rootDir = null,
                hostId = hostId,
                onWarmLoaded = onWarmLoaded,
            )
        }

        fun hostFileName(hostId: String): String {
            val digest = java.security.MessageDigest.getInstance("SHA-256")
                .digest(hostId.trim().toByteArray(Charsets.UTF_8))
            val sb = StringBuilder(37)
            for (i in 0 until 16) {
                sb.append(String.format(Locale.ROOT, "%02x", digest[i].toInt() and 0xff))
            }
            sb.append(".json")
            return sb.toString()
        }

        private fun normalizeLookupKey(raw: String): String =
            raw.trim().replace('\\', '/').lowercase(Locale.ROOT)

        fun purgeAppHost(context: Context, hostId: String) {
            val cleanHost = hostId.trim()
            if (cleanHost.isEmpty()) return
            val appCtx = context.applicationContext
            val fileName = hostFileName(cleanHost)
            bumpGeneration("$APP_CACHE_NAMESPACE#$fileName")
            diskExecutor.execute {
                runCatching { java.io.File(defaultRootDir(appCtx), fileName).delete() }
            }
        }

        fun purgeHost(rootDir: java.io.File?, hostId: String) {
            val cleanHost = hostId.trim()
            if (rootDir == null || cleanHost.isEmpty()) return
            val fileName = hostFileName(cleanHost)
            bumpGeneration("${rootDir.path}#$fileName")
            diskExecutor.execute {
                runCatching { java.io.File(rootDir, fileName).delete() }
            }
        }

        fun flushDiskIoForTesting() {
            diskExecutor.submit {}.get()
        }
    }

    private val cleanHostId = hostId.trim()
    private val fileName: String? = if (rootDirProvider != null && cleanHostId.isNotEmpty()) hostFileName(cleanHostId) else null
    private val fileKey: String? = if (fileName != null) "$namespaceKey#$fileName" else null

    private val lock = Any()
    private var purged = false
    private var loaded: Boolean
    private var dirtyBeforeLoad = false
    private val lruIcons = object : LinkedHashMap<String, String>(64, 0.75f, true) {}
    private val iconsByNormalizedKey = HashMap<String, String>()

    init {
        val fKey = fileKey
        val fName = fileName
        val provider = rootDirProvider
        if (fKey == null || fName == null || provider == null) {
            loaded = true
        } else {
            loaded = false
            val expectedGen = currentGeneration(fKey)
            diskExecutor.execute {
                performWarmLoad(provider, fName, fKey, expectedGen)
            }
        }
    }

    private fun rebuildNormalizedIndexLocked() {
        iconsByNormalizedKey.clear()
        for ((k, v) in lruIcons) {
            iconsByNormalizedKey[normalizeLookupKey(k)] = v
        }
    }

    private fun trimOverflowLocked(): Boolean {
        if (lruIcons.size <= MAX_ENTRIES) return false
        val iter = lruIcons.entries.iterator()
        while (lruIcons.size > MAX_ENTRIES && iter.hasNext()) {
            iter.next()
            iter.remove()
        }
        rebuildNormalizedIndexLocked()
        return true
    }

    private fun lookupLocked(appId: String?, bundleId: String?): String? {
        for (cand in listOf(appId, bundleId)) {
            val k = cand?.trim()?.takeIf(String::isNotEmpty) ?: continue
            lruIcons[k]?.let { return it }
            iconsByNormalizedKey[normalizeLookupKey(k)]?.let { return it }
        }
        return null
    }

    private fun performWarmLoad(
        provider: () -> java.io.File?,
        fName: String,
        fKey: String,
        expectedGen: Long,
    ) {
        val root = runCatching { provider() }.getOrNull()
        val destFile = if (root != null) java.io.File(root, fName) else null
        val loadedEntries = ArrayList<Pair<String, String>>()

        if (destFile != null && currentGeneration(fKey) == expectedGen && destFile.isFile) {
            runCatching {
                val raw = destFile.readText(Charsets.UTF_8)
                val rootObj = Json.parseToJsonElement(raw) as? JsonObject ?: return@runCatching
                val arr = rootObj["entries"] as? JsonArray ?: return@runCatching
                for (el in arr) {
                    val obj = el as? JsonObject ?: continue
                    val k = (obj["key"] as? JsonPrimitive)?.contentOrNull?.trim()?.take(256) ?: continue
                    val b64 = (obj["base64"] as? JsonPrimitive)?.contentOrNull?.trim() ?: continue
                    if (k.isEmpty() || b64.isEmpty() || b64.length > MAX_ICON_BASE64_BYTES) continue
                    loadedEntries.add(k to b64)
                }
            }
        }

        var mergedSnapshot: List<Pair<String, String>>? = null
        var didHydrateFromDisk = false

        synchronized(lock) {
            if (purged || loaded) return
            val genValid = currentGeneration(fKey) == expectedGen
            if (genValid && loadedEntries.isNotEmpty()) {
                val liveSnapshot = lruIcons.entries.map { it.key to it.value }
                val liveKeySet = liveSnapshot.mapTo(HashSet(liveSnapshot.size * 2 + 1)) { it.first }
                lruIcons.clear()
                iconsByNormalizedKey.clear()
                for ((k, b64) in loadedEntries) {
                    if (k !in liveKeySet) {
                        lruIcons[k] = b64
                        iconsByNormalizedKey[normalizeLookupKey(k)] = b64
                        didHydrateFromDisk = true
                    }
                }
                for ((k, b64) in liveSnapshot) {
                    lruIcons[k] = b64
                    iconsByNormalizedKey[normalizeLookupKey(k)] = b64
                }
                if (trimOverflowLocked()) {
                    dirtyBeforeLoad = true
                }
            }
            loaded = true
            if (dirtyBeforeLoad && genValid && destFile != null) {
                mergedSnapshot = lruIcons.entries.map { it.key to it.value }
            }
            dirtyBeforeLoad = false
        }

        if (mergedSnapshot != null && destFile != null) {
            persistSnapshotOnDiskThread(
                destFile = destFile,
                fileKey = fKey,
                expectedGen = expectedGen,
                entries = mergedSnapshot,
            )
        }
        if (didHydrateFromDisk) {
            onWarmLoaded?.invoke()
        }
    }

    /** Non-blocking `O(1)` in-memory lookup; never performs disk I/O. */
    fun lookup(appId: String?, bundleId: String?): String? = synchronized(lock) {
        if (purged) null else lookupLocked(appId, bundleId)
    }

    /** Non-blocking `O(1)` read of currently cached icon keys in memory; never performs disk I/O. */
    fun knownAppIds(): List<String> = synchronized(lock) {
        if (purged) emptyList() else lruIcons.keys.toList().takeLast(MAX_ENTRIES)
    }

    fun purge() {
        val fKey = fileKey
        val fName = fileName
        val provider = rootDirProvider
        synchronized(lock) {
            purged = true
            loaded = true
            dirtyBeforeLoad = false
            lruIcons.clear()
            iconsByNormalizedKey.clear()
            if (fKey != null) {
                bumpGeneration(fKey)
            }
        }
        if (provider != null && fName != null) {
            diskExecutor.execute {
                runCatching {
                    val root = provider() ?: return@runCatching
                    java.io.File(root, fName).delete()
                }
            }
        }
    }

    fun ingestAndHydrate(
        apps: List<StageLauncherAppUi>,
        windows: List<StageLauncherWindowUi>,
    ): Pair<List<StageLauncherAppUi>, List<StageLauncherWindowUi>> {
        var snapshotTask: (() -> Unit)? = null
        val hydratedApps: List<StageLauncherAppUi>
        val hydratedWindows: List<StageLauncherWindowUi>

        synchronized(lock) {
            if (purged) {
                return apps to windows
            }
            var dirty = false

            fun touchExisting(rawKey: String?) {
                val k = rawKey?.trim()?.takeIf(String::isNotEmpty) ?: return
                lruIcons[k]
            }

            fun putIcon(rawKey: String?, rawBase64: String?) {
                val b64 = rawBase64?.trim()?.takeIf { it.isNotEmpty() && it.length <= MAX_ICON_BASE64_BYTES } ?: return
                val k = rawKey?.trim()?.takeIf(String::isNotEmpty)?.take(256) ?: return
                val prev = lruIcons.put(k, b64)
                if (prev != b64) {
                    dirty = true
                }
                iconsByNormalizedKey[normalizeLookupKey(k)] = b64
            }

            for (app in apps) {
                if (!app.iconPngBase64.isNullOrBlank()) {
                    putIcon(app.appId, app.iconPngBase64)
                    if (!app.bundleId.isNullOrBlank() && app.bundleId != app.appId) {
                        putIcon(app.bundleId, app.iconPngBase64)
                    }
                } else {
                    touchExisting(app.appId)
                    if (app.bundleId != app.appId) touchExisting(app.bundleId)
                }
            }

            for (win in windows) {
                if (!win.iconPngBase64.isNullOrBlank()) {
                    putIcon(win.bundleId, win.iconPngBase64)
                } else {
                    touchExisting(win.bundleId)
                }
            }

            if (trimOverflowLocked()) {
                dirty = true
            }

            hydratedApps = apps.map { app ->
                if (!app.iconPngBase64.isNullOrBlank()) app
                else app.copy(iconPngBase64 = lookupLocked(app.appId, app.bundleId))
            }
            hydratedWindows = windows.map { win ->
                if (!win.iconPngBase64.isNullOrBlank()) win
                else win.copy(iconPngBase64 = lookupLocked(win.bundleId, win.bundleId))
            }

            val fKey = fileKey
            val fName = fileName
            val provider = rootDirProvider
            if (dirty && fKey != null && fName != null && provider != null) {
                if (loaded) {
                    val expectedGen = currentGeneration(fKey)
                    val entries = lruIcons.entries.map { it.key to it.value }
                    snapshotTask = {
                        val root = runCatching { provider() }.getOrNull()
                        if (root != null) {
                            persistSnapshotOnDiskThread(
                                destFile = java.io.File(root, fName),
                                fileKey = fKey,
                                expectedGen = expectedGen,
                                entries = entries,
                            )
                        }
                    }
                } else {
                    dirtyBeforeLoad = true
                }
            }
        }

        if (snapshotTask != null) {
            diskExecutor.execute(snapshotTask)
        }

        return hydratedApps to hydratedWindows
    }

    private fun persistSnapshotOnDiskThread(
        destFile: java.io.File,
        fileKey: String,
        expectedGen: Long,
        entries: List<Pair<String, String>>,
    ) {
        if (purged || currentGeneration(fileKey) != expectedGen) return
        runCatching {
            val parent = destFile.parentFile ?: return
            if (!parent.exists()) parent.mkdirs()
            val jsonText = buildJsonObject {
                put("version", 1)
                put("entries", buildJsonArray {
                    for ((k, b64) in entries) {
                        add(buildJsonObject {
                            put("key", k)
                            put("base64", b64)
                        })
                    }
                })
            }.toString()
            val tmp = java.io.File(parent, "${destFile.name}.${java.util.UUID.randomUUID()}.tmp")
            tmp.writeText(jsonText, Charsets.UTF_8)
            if (purged || currentGeneration(fileKey) != expectedGen || !tmp.renameTo(destFile)) {
                tmp.delete()
            }
        }
    }
}

// ── Stage Bidirectional Plugin Surface & Stateful Porcelain Primitives (ADR-0158) ──

internal fun stagePluginLocalizedText(
    primary: String,
    english: String?,
    language: AppLanguage = AppLocalization.language,
): String = if (language == AppLanguage.English && !english.isNullOrBlank()) english else primary

internal enum class StagePluginButtonBehavior(val wireName: String) {
    Tap("tap"),
    Hold("hold"),
    Toggle("toggle"),
    ;

    companion object {
        fun fromWire(raw: String?): StagePluginButtonBehavior =
            entries.firstOrNull { it.wireName == raw } ?: Tap
    }
}

internal enum class StagePluginTone(val wireName: String) {
    Default("default"),
    Accent("accent"),
    Danger("danger"),
    ;

    companion object {
        fun fromWire(raw: String?): StagePluginTone =
            entries.firstOrNull { it.wireName == raw } ?: Default
    }
}

internal enum class StagePluginStatusTone(val wireName: String) {
    Neutral("neutral"),
    Accent("accent"),
    Live("live"),
    Warning("warning"),
    ;

    companion object {
        fun fromWire(raw: String?): StagePluginStatusTone =
            entries.firstOrNull { it.wireName == raw } ?: Neutral
    }
}

internal data class StagePluginSegmentOptionUi(
    val id: String,
    val label: String,
    val labelEn: String? = null,
    val icon: String? = null,
) {
    val displayLabel: String
        get() = stagePluginLocalizedText(label, labelEn)
}

internal sealed interface StagePluginControlUi {
    val id: String

    data class Button(
        override val id: String,
        val label: String,
        val labelEn: String? = null,
        val icon: String? = null,
        val behavior: StagePluginButtonBehavior = StagePluginButtonBehavior.Tap,
        val tone: StagePluginTone = StagePluginTone.Default,
        val wide: Boolean = false,
    ) : StagePluginControlUi {
        val displayLabel: String
            get() = stagePluginLocalizedText(label, labelEn)
    }

    data class Segmented(
        override val id: String,
        val label: String? = null,
        val labelEn: String? = null,
        val options: List<StagePluginSegmentOptionUi>,
    ) : StagePluginControlUi {
        val displayLabel: String?
            get() = label?.let { stagePluginLocalizedText(it, labelEn) }
    }

    data class Slider(
        override val id: String,
        val label: String,
        val labelEn: String? = null,
        val icon: String? = null,
        val min: Double,
        val max: Double,
        val step: Double,
        val unit: String? = null,
        val precision: Int = 0,
    ) : StagePluginControlUi {
        val displayLabel: String
            get() = stagePluginLocalizedText(label, labelEn)

        fun formattedValue(raw: Double): String {
            val clamped = raw.coerceIn(min, max)
            val numText = if (precision <= 0) {
                kotlin.math.round(clamped).toLong().toString()
            } else {
                String.format(Locale.ROOT, "%.${precision.coerceIn(1, 2)}f", clamped)
            }
            val u = unit?.takeIf { it.isNotEmpty() } ?: return numText
            if (u == "f/") return "f/$numText"
            return if (u == "°" || u == "%") "$numText$u" else "$numText $u"
        }
    }

    data class Scrub(
        override val id: String,
        val label: String,
        val labelEn: String? = null,
        val icon: String? = null,
        val unit: String? = null,
    ) : StagePluginControlUi {
        val displayLabel: String
            get() = stagePluginLocalizedText(label, labelEn)
    }

    data class Dial(
        override val id: String,
        val label: String,
        val labelEn: String? = null,
        val icon: String? = null,
        val unit: String? = null,
        val shuttle: Boolean = false,
        val stepLabel: String? = null,
        val stepLabelEn: String? = null,
    ) : StagePluginControlUi {
        val displayLabel: String
            get() = stagePluginLocalizedText(label, labelEn)
        val displayStepLabel: String?
            get() = stepLabel?.let { stagePluginLocalizedText(it, stepLabelEn) }
    }

    data class Imu(
        override val id: String,
        val label: String,
        val labelEn: String? = null,
        val icon: String? = null,
        val tone: StagePluginTone = StagePluginTone.Default,
        val wide: Boolean = true,
        val hint: String? = null,
        val hintEn: String? = null,
    ) : StagePluginControlUi {
        val displayLabel: String
            get() = stagePluginLocalizedText(label, labelEn)
        val displayHint: String?
            get() = hint?.let { stagePluginLocalizedText(it, hintEn) }
    }
}

internal data class StagePluginStatusBarUi(
    val id: String,
    val actionId: String? = null,
    val actionLabel: String? = null,
    val actionLabelEn: String? = null,
    val actionIcon: String? = null,
) {
    val displayActionLabel: String?
        get() = actionLabel?.let { stagePluginLocalizedText(it, actionLabelEn) }
}

internal data class StagePluginSectionUi(
    val id: String,
    val title: String? = null,
    val titleEn: String? = null,
    val controls: List<StagePluginControlUi>,
) {
    val displayTitle: String?
        get() = title?.let { stagePluginLocalizedText(it, titleEn) }
}

internal data class StagePluginSurfaceUi(
    val pluginId: String,
    val title: String,
    val titleEn: String? = null,
    val shortTitle: String,
    val shortTitleEn: String? = null,
    val icon: String? = null,
    val status: StagePluginStatusBarUi? = null,
    val sections: List<StagePluginSectionUi>,
    val pinnedIds: List<String> = emptyList(),
) {
    val displayTitle: String
        get() = stagePluginLocalizedText(title, titleEn)
    val displayShortTitle: String
        get() = stagePluginLocalizedText(shortTitle, shortTitleEn)

    val pinnedControls: List<StagePluginControlUi>
        get() {
            if (pinnedIds.isEmpty()) return emptyList()
            val byId = HashMap<String, StagePluginControlUi>()
            for (sec in sections) {
                for (ctrl in sec.controls) {
                    byId[ctrl.id] = ctrl
                }
            }
            return pinnedIds.mapNotNull { byId[it] }
        }
}

internal data class StagePluginStatusValueUi(
    val text: String,
    val textEn: String? = null,
    val tone: StagePluginStatusTone = StagePluginStatusTone.Neutral,
    val progress: Double? = null,
    val actionLabel: String? = null,
    val actionLabelEn: String? = null,
    val actionIcon: String? = null,
) {
    val displayText: String
        get() = stagePluginLocalizedText(text, textEn)
    val displayActionLabel: String?
        get() = actionLabel?.let { stagePluginLocalizedText(it, actionLabelEn) }
}

internal sealed interface StagePluginValueUi {
    data class BoolVal(val value: Boolean) : StagePluginValueUi
    data class NumberVal(val value: Double) : StagePluginValueUi
    data class StringVal(val value: String) : StagePluginValueUi
    data class StatusVal(val value: StagePluginStatusValueUi) : StagePluginValueUi

    val boolOrNull: Boolean?
        get() = (this as? BoolVal)?.value
    val numberOrNull: Double?
        get() = (this as? NumberVal)?.value
    val stringOrNull: String?
        get() = (this as? StringVal)?.value
    val statusOrNull: StagePluginStatusValueUi?
        get() = (this as? StatusVal)?.value
}

internal data class StagePluginImuSampleUi(
    val pitch: Double,
    val yaw: Double,
    val roll: Double,
)

internal enum class StagePluginActionEvent(val wireName: String) {
    Tap("tap"),
    Down("down"),
    Up("up"),
    Change("change"),
    Shuttle("shuttle"),
    Imu("imu"),
}

internal data class StagePluginSurfaceEnvelopeUi(
    val sessionId: String,
    val revision: Int,
    val surface: StagePluginSurfaceUi?,
    val state: Map<String, StagePluginValueUi>,
)

internal data class StagePluginStatePatchEnvelopeUi(
    val sessionId: String,
    val pluginId: String,
    val revision: Int,
    val patch: Map<String, StagePluginValueUi>,
    val notice: String? = null,
    val noticeEn: String? = null,
) {
    val displayNotice: String?
        get() = notice?.takeIf { it.isNotBlank() }?.let { stagePluginLocalizedText(it, noticeEn) }
}

internal data class StageDialTickStep(
    val ticks: Int,
    val remainingRad: Double,
)

internal fun computeStageDialAngleDeltaTicks(
    prevAngleRad: Double,
    nextAngleRad: Double,
    accumulatedRad: Double,
    radiansPerTick: Double = Math.PI / 12.0,
): StageDialTickStep {
    if (!prevAngleRad.isFinite() || !nextAngleRad.isFinite() || radiansPerTick <= 0.001) {
        return StageDialTickStep(0, 0.0)
    }
    var delta = nextAngleRad - prevAngleRad
    while (delta > Math.PI) delta -= 2.0 * Math.PI
    while (delta < -Math.PI) delta += 2.0 * Math.PI
    val total = accumulatedRad + delta
    val ticks = (total / radiansPerTick).toInt()
    val rem = total - ticks.toDouble() * radiansPerTick
    return StageDialTickStep(ticks, rem)
}

internal fun computeStageRelativeImuDegrees(
    anchorW: Double,
    anchorX: Double,
    anchorY: Double,
    anchorZ: Double,
    currentW: Double,
    currentX: Double,
    currentY: Double,
    currentZ: Double,
): StagePluginImuSampleUi {
    val n0 = kotlin.math.sqrt(anchorW * anchorW + anchorX * anchorX + anchorY * anchorY + anchorZ * anchorZ)
    val nt = kotlin.math.sqrt(currentW * currentW + currentX * currentX + currentY * currentY + currentZ * currentZ)
    if (n0 <= 1e-6 || nt <= 1e-6) return StagePluginImuSampleUi(0.0, 0.0, 0.0)

    val w0 = anchorW / n0; val x0 = anchorX / n0; val y0 = anchorY / n0; val z0 = anchorZ / n0
    val wt = currentW / nt; val xt = currentX / nt; val yt = currentY / nt; val zt = currentZ / nt

    var wr = w0 * wt + x0 * xt + y0 * yt + z0 * zt
    var xr = w0 * xt - x0 * wt - y0 * zt + z0 * yt
    var yr = w0 * yt + x0 * zt - y0 * wt - z0 * xt
    var zr = w0 * zt - x0 * yt + y0 * xt - z0 * wt
    if (wr < 0.0) {
        wr = -wr; xr = -xr; yr = -yr; zr = -zr
    }

    val sinp = (2.0 * (wr * xr - yr * zr)).coerceIn(-1.0, 1.0)
    val pitchDeg = kotlin.math.asin(sinp) * 180.0 / Math.PI
    val yawDeg = kotlin.math.atan2(2.0 * (wr * yr + xr * zr), 1.0 - 2.0 * (xr * xr + yr * yr)) * 180.0 / Math.PI
    val rollDeg = kotlin.math.atan2(2.0 * (wr * zr + xr * yr), 1.0 - 2.0 * (xr * xr + zr * zr)) * 180.0 / Math.PI

    fun cleanDeg(v: Double): Double =
        if (!v.isFinite()) 0.0 else kotlin.math.round(v.coerceIn(-180.0, 180.0) * 100.0) / 100.0

    return StagePluginImuSampleUi(
        pitch = cleanDeg(pitchDeg),
        yaw = cleanDeg(yawDeg),
        roll = cleanDeg(rollDeg),
    )
}

private fun parseStagePluginValueElement(el: kotlinx.serialization.json.JsonElement?): StagePluginValueUi? {
    if (el == null) return null
    if (el is JsonPrimitive) {
        if (el.isString) return StagePluginValueUi.StringVal(el.content)
        val raw = el.contentOrNull ?: return null
        if (raw == "true") return StagePluginValueUi.BoolVal(true)
        if (raw == "false") return StagePluginValueUi.BoolVal(false)
        val num = raw.toDoubleOrNull()
        if (num != null && num.isFinite()) return StagePluginValueUi.NumberVal(num)
        return null
    }
    if (el is JsonObject) {
        val text = (el["text"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return null
        val tone = StagePluginStatusTone.fromWire((el["tone"] as? JsonPrimitive)?.contentOrNull)
        val progress = (el["progress"] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()
            ?.takeIf { it.isFinite() }?.coerceIn(0.0, 1.0)
        return StagePluginValueUi.StatusVal(
            StagePluginStatusValueUi(
                text = text,
                textEn = (el["textEn"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
                tone = tone,
                progress = progress,
                actionLabel = (el["actionLabel"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
                actionLabelEn = (el["actionLabelEn"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
                actionIcon = (el["actionIcon"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            ),
        )
    }
    return null
}

private fun parseStagePluginStateMap(obj: JsonObject?): Map<String, StagePluginValueUi> {
    if (obj == null) return emptyMap()
    val out = LinkedHashMap<String, StagePluginValueUi>()
    for ((k, v) in obj) {
        if (k.isEmpty()) continue
        parseStagePluginValueElement(v)?.let { out[k] = it }
    }
    return out
}

private fun parseStagePluginControlJson(obj: JsonObject): StagePluginControlUi? {
    val kind = (obj["kind"] as? JsonPrimitive)?.contentOrNull ?: return null
    val id = (obj["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
    return when (kind) {
        "button" -> {
            val label = (obj["label"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
            StagePluginControlUi.Button(
                id = id,
                label = label,
                labelEn = (obj["labelEn"] as? JsonPrimitive)?.contentOrNull,
                icon = (obj["icon"] as? JsonPrimitive)?.contentOrNull,
                behavior = StagePluginButtonBehavior.fromWire((obj["behavior"] as? JsonPrimitive)?.contentOrNull),
                tone = StagePluginTone.fromWire((obj["tone"] as? JsonPrimitive)?.contentOrNull),
                wide = (obj["wide"] as? JsonPrimitive)?.contentOrNull == "true",
            )
        }
        "segmented" -> {
            val rawOpts = obj["options"] as? JsonArray ?: return null
            val opts = rawOpts.mapNotNull { item ->
                val o = item as? JsonObject ?: return@mapNotNull null
                val oid = (o["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
                val olabel = (o["label"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
                StagePluginSegmentOptionUi(
                    id = oid,
                    label = olabel,
                    labelEn = (o["labelEn"] as? JsonPrimitive)?.contentOrNull,
                    icon = (o["icon"] as? JsonPrimitive)?.contentOrNull,
                )
            }
            if (opts.size < 2) return null
            StagePluginControlUi.Segmented(
                id = id,
                label = (obj["label"] as? JsonPrimitive)?.contentOrNull,
                labelEn = (obj["labelEn"] as? JsonPrimitive)?.contentOrNull,
                options = opts,
            )
        }
        "slider" -> {
            val label = (obj["label"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
            val minV = (obj["min"] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()?.takeIf { it.isFinite() } ?: return null
            val maxV = (obj["max"] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()?.takeIf { it.isFinite() } ?: return null
            val stepV = (obj["step"] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()?.takeIf { it.isFinite() && it > 0.0 } ?: return null
            if (maxV < minV) return null
            val prec = (obj["precision"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull()?.coerceIn(0, 2) ?: 0
            StagePluginControlUi.Slider(
                id = id,
                label = label,
                labelEn = (obj["labelEn"] as? JsonPrimitive)?.contentOrNull,
                icon = (obj["icon"] as? JsonPrimitive)?.contentOrNull,
                min = minV,
                max = maxV,
                step = stepV,
                unit = (obj["unit"] as? JsonPrimitive)?.contentOrNull,
                precision = prec,
            )
        }
        "scrub" -> {
            val label = (obj["label"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
            StagePluginControlUi.Scrub(
                id = id,
                label = label,
                labelEn = (obj["labelEn"] as? JsonPrimitive)?.contentOrNull,
                icon = (obj["icon"] as? JsonPrimitive)?.contentOrNull,
                unit = (obj["unit"] as? JsonPrimitive)?.contentOrNull,
            )
        }
        "dial" -> {
            val label = (obj["label"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
            StagePluginControlUi.Dial(
                id = id,
                label = label,
                labelEn = (obj["labelEn"] as? JsonPrimitive)?.contentOrNull,
                icon = (obj["icon"] as? JsonPrimitive)?.contentOrNull,
                unit = (obj["unit"] as? JsonPrimitive)?.contentOrNull,
                shuttle = (obj["shuttle"] as? JsonPrimitive)?.contentOrNull == "true",
                stepLabel = (obj["stepLabel"] as? JsonPrimitive)?.contentOrNull,
                stepLabelEn = (obj["stepLabelEn"] as? JsonPrimitive)?.contentOrNull,
            )
        }
        "imu" -> {
            val label = (obj["label"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
            StagePluginControlUi.Imu(
                id = id,
                label = label,
                labelEn = (obj["labelEn"] as? JsonPrimitive)?.contentOrNull,
                icon = (obj["icon"] as? JsonPrimitive)?.contentOrNull,
                tone = StagePluginTone.fromWire((obj["tone"] as? JsonPrimitive)?.contentOrNull),
                wide = (obj["wide"] as? JsonPrimitive)?.contentOrNull?.let { it == "true" } ?: true,
                hint = (obj["hint"] as? JsonPrimitive)?.contentOrNull,
                hintEn = (obj["hintEn"] as? JsonPrimitive)?.contentOrNull,
            )
        }
        else -> null
    }
}

internal fun parseStagePluginSurfaceJson(obj: JsonObject): StagePluginSurfaceUi? {
    val pluginId = (obj["pluginId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
    val title = (obj["title"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
    val shortTitle = (obj["shortTitle"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
    val rawSections = obj["sections"] as? JsonArray ?: return null
    val sections = rawSections.mapNotNull { item ->
        val sec = item as? JsonObject ?: return@mapNotNull null
        val sid = (sec["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
        val rawCtrls = sec["controls"] as? JsonArray ?: return@mapNotNull null
        val ctrls = rawCtrls.mapNotNull { (it as? JsonObject)?.let(::parseStagePluginControlJson) }
        if (ctrls.isEmpty()) return@mapNotNull null
        StagePluginSectionUi(
            id = sid,
            title = (sec["title"] as? JsonPrimitive)?.contentOrNull,
            titleEn = (sec["titleEn"] as? JsonPrimitive)?.contentOrNull,
            controls = ctrls,
        )
    }
    if (sections.isEmpty()) return null

    val statusObj = obj["status"] as? JsonObject
    val statusBar = statusObj?.let { st ->
        val stId = (st["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return@let null
        StagePluginStatusBarUi(
            id = stId,
            actionId = (st["actionId"] as? JsonPrimitive)?.contentOrNull,
            actionLabel = (st["actionLabel"] as? JsonPrimitive)?.contentOrNull,
            actionLabelEn = (st["actionLabelEn"] as? JsonPrimitive)?.contentOrNull,
            actionIcon = (st["actionIcon"] as? JsonPrimitive)?.contentOrNull,
        )
    }
    val pinned = (obj["pinnedIds"] as? JsonArray).orEmpty()
        .mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotEmpty) }
        .take(5)

    return StagePluginSurfaceUi(
        pluginId = pluginId,
        title = title,
        titleEn = (obj["titleEn"] as? JsonPrimitive)?.contentOrNull,
        shortTitle = shortTitle,
        shortTitleEn = (obj["shortTitleEn"] as? JsonPrimitive)?.contentOrNull,
        icon = (obj["icon"] as? JsonPrimitive)?.contentOrNull,
        status = statusBar,
        sections = sections,
        pinnedIds = pinned,
    )
}

internal fun parseHostDesktopStagePluginSurfaceMessage(obj: JsonObject): StagePluginSurfaceEnvelopeUi? {
    val type = (obj["type"] as? JsonPrimitive)?.contentOrNull ?: "host.desktop.stage.plugin.surface"
    if (type != "host.desktop.stage.plugin.surface") return null
    val sessionId = (obj["sessionId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
    val revision = (obj["revision"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull()?.coerceAtLeast(0) ?: 0
    val surfEl = obj["surface"]
    val surface = when {
        surfEl == null || surfEl is kotlinx.serialization.json.JsonNull -> null
        surfEl is JsonObject -> parseStagePluginSurfaceJson(surfEl) ?: return null
        else -> return null
    }
    return StagePluginSurfaceEnvelopeUi(
        sessionId = sessionId,
        revision = revision,
        surface = surface,
        state = parseStagePluginStateMap(obj["state"] as? JsonObject),
    )
}

internal fun parseHostDesktopStagePluginStateMessage(obj: JsonObject): StagePluginStatePatchEnvelopeUi? {
    val type = (obj["type"] as? JsonPrimitive)?.contentOrNull ?: "host.desktop.stage.plugin.state"
    if (type != "host.desktop.stage.plugin.state") return null
    val sessionId = (obj["sessionId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
    val pluginId = (obj["pluginId"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
    val revision = (obj["revision"] as? JsonPrimitive)?.contentOrNull?.toIntOrNull()?.coerceAtLeast(0) ?: 0
    return StagePluginStatePatchEnvelopeUi(
        sessionId = sessionId,
        pluginId = pluginId,
        revision = revision,
        patch = parseStagePluginStateMap(obj["patch"] as? JsonObject),
        notice = (obj["notice"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
        noticeEn = (obj["noticeEn"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
    )
}

internal fun buildHostDesktopStagePluginActionPayload(
    requestId: String,
    sessionId: String,
    pluginId: String,
    controlId: String,
    event: StagePluginActionEvent,
    value: StagePluginValueUi? = null,
    imu: StagePluginImuSampleUi? = null,
): JsonObject = buildJsonObject {
    put("type", "host.desktop.stage.plugin.action")
    put("protocolVersion", PROTOCOL_VERSION)
    put("requestId", requestId)
    put("sessionId", sessionId)
    put("pluginId", pluginId)
    put("controlId", controlId)
    put("event", event.wireName)
    when (value) {
        is StagePluginValueUi.BoolVal -> put("value", value.value)
        is StagePluginValueUi.NumberVal -> put("value", value.value)
        is StagePluginValueUi.StringVal -> put("value", value.value)
        is StagePluginValueUi.StatusVal, null -> Unit
    }
    if (imu != null) {
        put("imu", buildJsonObject {
            put("pitch", imu.pitch)
            put("yaw", imu.yaw)
            put("roll", imu.roll)
        })
    }
}

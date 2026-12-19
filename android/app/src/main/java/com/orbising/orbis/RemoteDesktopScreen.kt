package com.orbising.orbis

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.SurfaceTexture
import android.os.SystemClock
import android.view.Surface
import android.view.TextureView
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardReturn
import androidx.compose.material.icons.rounded.Backspace
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.KeyboardHide
import androidx.compose.material.icons.rounded.LockOpen
import androidx.compose.material.icons.rounded.Mouse
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.util.Locale
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun RemoteDesktopScreen(
    state: RemoteState,
    controller: RemoteDesktopController?,
    onBack: () -> Unit,
    onFeedback: ((String) -> Unit)? = null,
) {
    val ui by (controller?.uiState?.collectAsState() ?: remember { mutableStateOf(RemoteDesktopUiState()) })
    val remoteCursor by (controller?.cursorState?.collectAsState() ?: remember { mutableStateOf(null) })
    val jpegBitmap by (controller?.jpegFrame?.collectAsState() ?: remember { mutableStateOf(null) })

    val connected = state.e2eReady && (state.connection == RelayConnection.ONLINE || state.path == "lan")
    val supported = state.supportsRemoteDesktop
    val palette = LocalOrbisPalette.current
    val context = LocalContext.current
    val view = LocalView.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val haptic = LocalHapticFeedback.current

    var displaySheetOpen by remember { mutableStateOf(false) }
    var qualitySheetOpen by remember { mutableStateOf(false) }
    var clipboardSheetOpen by remember { mutableStateOf(false) }
    var imeBarOpen by remember { mutableStateOf(false) }
    var imeText by remember { mutableStateOf("") }
    var inlineBanner by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(ui.clipboardNotice) {
        val notice = ui.clipboardNotice ?: return@LaunchedEffect
        inlineBanner = notice
        onFeedback?.invoke(notice)
        controller?.clearClipboardNotice()
    }

    LaunchedEffect(ui.controlEnabled) {
        if (!ui.controlEnabled) {
            imeBarOpen = false
        }
    }

    // Lifecycle safety: immediately stop stream on background / screen lock, resume cleanly on foreground.
    DisposableEffect(lifecycleOwner, controller) {
        val activeController = controller
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> activeController?.onScreenStarted()
                Lifecycle.Event.ON_STOP -> activeController?.onScreenStopped()
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            activeController?.onScreenStopped()
        }
    }

    // Keep screen awake while actively viewing remote desktop.
    DisposableEffect(view, ui.streaming) {
        val prevKeepScreenOn = view.keepScreenOn
        if (ui.streaming) view.keepScreenOn = true
        onDispose { view.keepScreenOn = prevKeepScreenOn }
    }

    LaunchedEffect(connected, supported, controller) {
        if (connected && supported && lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            if (ui.sessionId == null && ui.endedReason == null) {
                controller?.onConnectionReady()
            }
        }
    }

    val hostState = ui.hostState
    val displays = hostState?.displays.orEmpty()
    val activeDisplay = ui.activeDisplay
    val isMacHost = hostState?.platform == "darwin"

    val pathLabel = when {
        ui.isUdpTransport -> "P2P"
        state.path == "lan" -> "LAN"
        else -> "Relay"
    }
    val badgeText = if (ui.streaming || ui.connecting) {
        "$pathLabel · ${ui.effectiveCodecLabel}"
    } else {
        pathLabel
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.surface,
        topBar = {
            RemoteDesktopTopBar(
                hostName = state.hostName ?: L10n.tr("电脑"),
                activeDisplay = activeDisplay,
                displayCount = displays.size,
                badgeText = badgeText,
                streaming = ui.streaming,
                connecting = ui.connecting,
                connected = connected && supported,
                controlEnabled = ui.controlEnabled,
                quality = ui.quality,
                onBack = onBack,
                onOpenDisplayPicker = { if (displays.size > 1) displaySheetOpen = true },
                onToggleControl = {
                    val c = controller ?: return@RemoteDesktopTopBar
                    val next = !ui.controlEnabled
                    val ok = c.setControlEnabled(next)
                    if (ok) {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        if (next && hostState?.permissions?.accessibility == "denied") {
                            inlineBanner = L10n.tr("需要在电脑系统设置中授予辅助功能权限")
                        } else {
                            inlineBanner = null
                        }
                    }
                },
                onOpenQualityPicker = { qualitySheetOpen = true },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .imePadding()
                .testTag("remote-desktop-screen"),
        ) {
            val notice = inlineBanner
            if (!notice.isNullOrBlank()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(palette.warning.copy(alpha = 0.14f))
                        .clickable { inlineBanner = null }
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        OrbisSymbols.Warning,
                        contentDescription = null,
                        tint = palette.warning,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        notice,
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Icon(
                        OrbisSymbols.Close,
                        contentDescription = L10n.tr("关闭"),
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 6.dp),
            ) {
                val emptyState = resolveRemoteDesktopBlocker(
                    connected = connected,
                    supported = supported,
                    ui = ui,
                )
                if (emptyState != null) {
                    RemoteDesktopEmptyCard(
                        blocker = emptyState,
                        onRetry = {
                            inlineBanner = null
                            controller?.startOrResumeSession()
                        },
                    )
                } else {
                    RemoteDesktopViewport(
                        ui = ui,
                        remoteCursor = remoteCursor,
                        jpegBitmap = jpegBitmap,
                        controller = controller,
                    )
                }
            }

            AnimatedVisibility(
                visible = ui.controlEnabled && connected && supported,
                enter = fadeIn() + expandVertically(),
                exit = fadeOut() + shrinkVertically(),
            ) {
                RemoteDesktopControlDock(
                    ui = ui,
                    isMacHost = isMacHost,
                    imeBarOpen = imeBarOpen,
                    imeText = imeText,
                    onImeTextChange = { imeText = it },
                    onToggleImeBar = { imeBarOpen = !imeBarOpen },
                    onSendImeText = {
                        if (imeText.isNotEmpty()) {
                            controller?.sendUnicodeText(imeText)
                            imeText = ""
                        }
                    },
                    onOpenClipboard = { clipboardSheetOpen = true },
                    onSelectPointerMode = { mode ->
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        controller?.setPointerMode(mode)
                    },
                    onToggleModifier = { mod ->
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        controller?.toggleStickyModifier(mod)
                    },
                    onPressKey = { key, extraMods, consumeSticky ->
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        controller?.sendKeyPress(key, extraMods, consumeSticky)
                    },
                )
            }
        }
    }

    if (displaySheetOpen && displays.isNotEmpty()) {
        OrbisChoiceSheet(
            title = L10n.tr("选择显示器"),
            onDismiss = { displaySheetOpen = false },
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                displays.forEach { disp ->
                    val resolution = "${disp.width}×${disp.height}"
                    val subtitle = if (disp.isPrimary) "$resolution · ${L10n.tr("主屏幕")}" else resolution
                    ChoiceRow(
                        title = disp.name,
                        sub = subtitle,
                        selected = disp.id == activeDisplay?.id,
                        tag = "remote-desktop-display-${disp.id}",
                        dismissOnSelect = true,
                    ) {
                        controller?.selectDisplay(disp.id)
                        displaySheetOpen = false
                    }
                }
            }
        }
    }

    if (qualitySheetOpen) {
        OrbisChoiceSheet(
            title = L10n.tr("画质档位"),
            onDismiss = { qualitySheetOpen = false },
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                listOf(
                    RemoteDesktopQualityPreset.Auto to L10n.tr("自动"),
                    RemoteDesktopQualityPreset.Sharp to L10n.tr("清晰"),
                    RemoteDesktopQualityPreset.Fluency to L10n.tr("流畅"),
                ).forEach { (preset, title) ->
                    ChoiceRow(
                        title = title,
                        sub = "",
                        selected = ui.quality == preset,
                        tag = "remote-desktop-quality-${preset.wireValue}",
                        dismissOnSelect = true,
                    ) {
                        controller?.selectQuality(preset)
                        qualitySheetOpen = false
                    }
                }
            }
        }
    }

    if (clipboardSheetOpen) {
        OrbisChoiceSheet(
            title = L10n.tr("剪贴板同步"),
            onDismiss = { clipboardSheetOpen = false },
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                NeumorphActionButton(
                    text = L10n.tr("读取电脑剪贴板"),
                    icon = OrbisSymbols.ContentCopy,
                    enabled = !ui.clipboardBusy && ui.sessionId != null,
                    modifier = Modifier.fillMaxWidth().testTag("remote-desktop-clipboard-read"),
                    onClick = {
                        clipboardSheetOpen = false
                        controller?.readRemoteClipboard { result ->
                            result.onSuccess { text ->
                                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                cm?.setPrimaryClip(ClipData.newPlainText("Orbis Desktop", text))
                                val msg = L10n.tr("已复制到手机剪贴板")
                                inlineBanner = null
                                onFeedback?.invoke(msg)
                            }.onFailure { err ->
                                inlineBanner = err.message ?: L10n.tr("读取电脑剪贴板失败")
                            }
                        }
                    },
                )
                NeumorphActionButton(
                    text = L10n.tr("发送手机剪贴板"),
                    icon = Icons.Rounded.ContentPaste,
                    enabled = !ui.clipboardBusy && ui.sessionId != null && ui.controlEnabled,
                    modifier = Modifier.fillMaxWidth().testTag("remote-desktop-clipboard-write"),
                    onClick = {
                        clipboardSheetOpen = false
                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        val clipText = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                            ?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                        if (clipText.isEmpty()) {
                            inlineBanner = L10n.tr("手机剪贴板为空")
                        } else {
                            controller?.writeRemoteClipboard(clipText) { result ->
                                result.onSuccess {
                                    inlineBanner = null
                                    onFeedback?.invoke(L10n.tr("已发送到电脑剪贴板"))
                                }.onFailure { err ->
                                    inlineBanner = err.message ?: L10n.tr("写入电脑剪贴板失败")
                                }
                            }
                        }
                    },
                )
            }
        }
    }
}

@Composable
private fun RemoteDesktopTopBar(
    hostName: String,
    activeDisplay: RemoteDesktopDisplayUi?,
    displayCount: Int,
    badgeText: String,
    streaming: Boolean,
    connecting: Boolean,
    connected: Boolean,
    controlEnabled: Boolean,
    quality: RemoteDesktopQualityPreset,
    onBack: () -> Unit,
    onOpenDisplayPicker: () -> Unit,
    onToggleControl: () -> Unit,
    onOpenQualityPicker: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val qualityLabel = when (quality) {
        RemoteDesktopQualityPreset.Auto -> L10n.tr("自动")
        RemoteDesktopQualityPreset.Sharp -> L10n.tr("清晰")
        RemoteDesktopQualityPreset.Fluency -> L10n.tr("流畅")
    }
    val displayLabel = when {
        activeDisplay != null && displayCount > 1 -> activeDisplay.name
        else -> hostName
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .heightIn(min = 56.dp)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        NeumorphIconButton(
            onClick = onBack,
            icon = OrbisSymbols.ArrowBack,
            contentDescription = L10n.tr("返回"),
            compact = true,
        )

        // Computer / Display selector pill
        Box(
            modifier = Modifier
                .weight(1f)
                .heightIn(min = RemoteUi.TouchTarget)
                .testTag("remote-desktop-display-pill")
                .then(
                    if (displayCount > 1) {
                        Modifier.clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.Button,
                            onClick = onOpenDisplayPicker,
                        )
                    } else Modifier,
                ),
            contentAlignment = Alignment.CenterStart,
        ) {
            NeumorphSurface(
                shape = CircleShape,
                shadowScale = 0.4f,
            ) {
                Row(
                    modifier = Modifier
                        .heightIn(min = 36.dp)
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        OrbisSymbols.Computer,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(15.dp),
                    )
                    Text(
                        displayLabel,
                        modifier = Modifier.weight(1f, fill = false),
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (displayCount > 1) {
                        Icon(
                            OrbisSymbols.KeyboardArrowDown,
                            contentDescription = L10n.tr("选择显示器"),
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }

        // Live transport & codec status pill
        NeumorphSurface(
            shape = CircleShape,
            shadowScale = 0.4f,
            modifier = Modifier.testTag("remote-desktop-transport-badge"),
        ) {
            val dotColor = when {
                !connected -> palette.danger
                streaming -> palette.success
                else -> palette.warning
            }
            Row(
                modifier = Modifier
                    .heightIn(min = 32.dp)
                    .padding(horizontal = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                NeumorphStatusDot(dotColor, connecting && connected)
                Text(
                    badgeText,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }

        // View-Only / Control latch pill
        CompactTopPillButton(
            text = if (controlEnabled) L10n.tr("操控中") else L10n.tr("仅查看"),
            icon = if (controlEnabled) Icons.Rounded.LockOpen else OrbisSymbols.Lock,
            active = controlEnabled,
            enabled = connected,
            tag = "remote-desktop-control-toggle",
            onClick = onToggleControl,
        )

        // Quality preset pill
        CompactTopPillButton(
            text = qualityLabel,
            icon = OrbisSymbols.Tune,
            active = quality != RemoteDesktopQualityPreset.Auto,
            enabled = connected,
            tag = "remote-desktop-quality-button",
            onClick = onOpenQualityPicker,
        )
    }
}

@Composable
private fun CompactTopPillButton(
    text: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    active: Boolean,
    enabled: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    val contentColor = when {
        !enabled -> LocalOrbisPalette.current.faint
        active -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurface
    }
    Box(
        modifier = Modifier
            .heightIn(min = RemoteUi.TouchTarget)
            .testTag(tag)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                enabled = enabled,
                role = Role.Button,
                onClick = onClick,
            ),
        contentAlignment = Alignment.Center,
    ) {
        NeumorphSurface(
            shape = CircleShape,
            style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = 0.4f,
            enabled = enabled,
        ) {
            Row(
                modifier = Modifier
                    .heightIn(min = 36.dp)
                    .padding(horizontal = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Icon(
                    icon,
                    contentDescription = null,
                    tint = contentColor,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text,
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = contentColor,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
    }
}

private data class RemoteDesktopBlocker(
    val title: String,
    val detail: String? = null,
    val canRetry: Boolean = false,
)

private fun resolveRemoteDesktopBlocker(
    connected: Boolean,
    supported: Boolean,
    ui: RemoteDesktopUiState,
): RemoteDesktopBlocker? {
    if (!connected) {
        return RemoteDesktopBlocker(title = L10n.tr("电脑未连接"))
    }
    if (!supported) {
        return RemoteDesktopBlocker(title = L10n.tr("请更新电脑端 Orbis Host"))
    }
    val hostState = ui.hostState
    if (hostState?.policy?.enabled == false || ui.endedReason == "disabled") {
        return RemoteDesktopBlocker(
            title = L10n.tr("电脑端未开启远程桌面"),
            canRetry = true,
        )
    }
    if (hostState?.permissions?.screenRecording == "denied" || ui.endedReason == "permission_denied") {
        return RemoteDesktopBlocker(
            title = L10n.tr("需要在电脑系统设置中授予屏幕录制权限"),
            canRetry = true,
        )
    }
    if (!ui.streaming && !ui.connecting && (ui.endedReason != null || ui.error != null)) {
        val reasonTitle = when (ui.endedReason) {
            "replaced" -> L10n.tr("远程桌面已在其他设备打开")
            "helper_error" -> L10n.tr("桌面画面采集异常")
            "disconnected" -> L10n.tr("远程桌面已断开")
            else -> ui.error ?: L10n.tr("远程桌面已停止")
        }
        return RemoteDesktopBlocker(
            title = reasonTitle,
            detail = ui.error?.takeIf { it != reasonTitle },
            canRetry = true,
        )
    }
    return null
}

@Composable
private fun RemoteDesktopEmptyCard(
    blocker: RemoteDesktopBlocker,
    onRetry: () -> Unit,
) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        NeumorphSurface(
            modifier = Modifier
                .widthIn(max = 360.dp)
                .fillMaxWidth()
                .padding(horizontal = 20.dp),
            shape = RoundedCornerShape(24.dp),
            contentPadding = 24.dp,
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Icon(
                    OrbisSymbols.Computer,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(28.dp),
                )
                Text(
                    blocker.title,
                    style = MaterialTheme.typography.titleMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
                if (!blocker.detail.isNullOrBlank()) {
                    Text(
                        blocker.detail,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (blocker.canRetry) {
                    NeumorphTextButton(
                        text = L10n.tr("重新连接"),
                        icon = OrbisSymbols.Refresh,
                        filled = true,
                        onClick = onRetry,
                        modifier = Modifier.testTag("remote-desktop-retry"),
                    )
                }
            }
        }
    }
}

@Composable
private fun RemoteDesktopViewport(
    ui: RemoteDesktopUiState,
    remoteCursor: RemoteDesktopCursorStateUi?,
    jpegBitmap: androidx.compose.ui.graphics.ImageBitmap?,
    controller: RemoteDesktopController?,
) {
    val density = LocalDensity.current
    val haptic = LocalHapticFeedback.current

    var viewportSize by remember { mutableStateOf(IntSize.Zero) }
    var zoomScale by remember(ui.selectedDisplayId) { mutableFloatStateOf(1f) }
    var panX by remember(ui.selectedDisplayId) { mutableFloatStateOf(0f) }
    var panY by remember(ui.selectedDisplayId) { mutableFloatStateOf(0f) }

    var localNormX by remember { mutableFloatStateOf(500f) }
    var localNormY by remember { mutableFloatStateOf(500f) }
    var cursorShape by remember { mutableStateOf("arrow") }
    var cursorVisible by remember { mutableStateOf(true) }
    var lastLocalTrackpadMoveMs by remember { mutableLongStateOf(0L) }

    // Sync local cursor with Host cursor updates when finger is not actively moving trackpad.
    LaunchedEffect(remoteCursor, ui.activeDisplay?.id) {
        val c = remoteCursor ?: return@LaunchedEffect
        if (!cursorMatchesActiveDisplay(c, ui.activeDisplay?.id)) return@LaunchedEffect
        cursorShape = c.shape
        cursorVisible = c.visible
        if (SystemClock.uptimeMillis() - lastLocalTrackpadMoveMs > 180L) {
            localNormX = c.normX.coerceIn(0f, 1000f)
            localNormY = c.normY.coerceIn(0f, 1000f)
        }
    }

    val fitRect = remember(viewportSize, ui.effectiveWidth, ui.effectiveHeight) {
        computeFittedDesktopRect(
            viewportWidth = viewportSize.width.toFloat().coerceAtLeast(1f),
            viewportHeight = viewportSize.height.toFloat().coerceAtLeast(1f),
            contentWidth = ui.effectiveWidth,
            contentHeight = ui.effectiveHeight,
        )
    }

    val currentUi by rememberUpdatedState(ui)
    val currentFitRect by rememberUpdatedState(fitRect)
    val currentViewportSize by rememberUpdatedState(viewportSize)
    val currentController by rememberUpdatedState(controller)
    val doubleTapRadiusPx = with(density) { 36.dp.toPx() }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .clip(RoundedCornerShape(20.dp))
            .background(Color(0xFF101318))
            .border(1.dp, LocalOrbisPalette.current.hairline.copy(alpha = 0.5f), RoundedCornerShape(20.dp))
            .clipToBounds()
            .contentOwnsHorizontalDrag(enabled = true)
            .onSizeChanged { nextSize ->
                viewportSize = nextSize
                val clamped = clampDesktopPan(
                    panX = panX,
                    panY = panY,
                    viewportWidth = nextSize.width.toFloat(),
                    viewportHeight = nextSize.height.toFloat(),
                    fitRect = computeFittedDesktopRect(
                        nextSize.width.toFloat().coerceAtLeast(1f),
                        nextSize.height.toFloat().coerceAtLeast(1f),
                        currentUi.effectiveWidth,
                        currentUi.effectiveHeight,
                    ),
                    scale = zoomScale,
                )
                panX = clamped.first
                panY = clamped.second
            }
            .pointerInput(Unit) {
                var lastSingleTapUpMs = 0L
                var lastSingleTapPos = Offset.Zero

                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    val downTimeMs = SystemClock.uptimeMillis()
                    val startPos = down.position
                    val isSecondTapCandidate = (downTimeMs - lastSingleTapUpMs) <= 280L &&
                        hypot(startPos.x - lastSingleTapPos.x, startPos.y - lastSingleTapPos.y) <= doubleTapRadiusPx

                    val touchSlop = viewConfiguration.touchSlop
                    var multiTouch = false
                    var movedPastSlop = false
                    var upBeforeTimeout = false

                    // Pre-slop / long-press detection window (480ms):
                    val preSlopResult = withTimeoutOrNull(480L) {
                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) {
                                upBeforeTimeout = true
                                break
                            }
                            if (pressed.size >= 2) {
                                multiTouch = true
                                break
                            }
                            val p = pressed.first()
                            val dist = hypot(p.position.x - startPos.x, p.position.y - startPos.y)
                            if (dist > touchSlop) {
                                movedPastSlop = true
                                p.consume()
                                break
                            }
                        }
                        Unit
                    }

                    val snapshotUi = currentUi
                    val activeCtrl = currentController
                    val vw = currentViewportSize.width.toFloat().coerceAtLeast(1f)
                    val vh = currentViewportSize.height.toFloat().coerceAtLeast(1f)
                    val rect = currentFitRect
                    val displayId = snapshotUi.activeDisplay?.id
                    val stickyMods = snapshotUi.stickyModifiers.map { it.wireName }

                    // Case 1: Long-press (1 finger stationary >= 480ms)
                    if (preSlopResult == null && !isSecondTapCandidate) {
                        if (snapshotUi.controlEnabled && activeCtrl != null) {
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            val (tx, ty) = if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                                mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, rect, zoomScale, panX, panY).also {
                                    localNormX = it.first
                                    localNormY = it.second
                                }
                            } else {
                                localNormX to localNormY
                            }
                            activeCtrl.sendInputEvents(
                                listOf(
                                    RemoteDesktopInputEvent.Mouse(
                                        action = "click",
                                        button = "right",
                                        displayId = displayId,
                                        normX = tx.toDouble(),
                                        normY = ty.toDouble(),
                                        modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                    ),
                                ),
                                clearStickyAfter = true,
                            )
                        }
                        // Wait until finger lifts
                        while (true) {
                            val ev = awaitPointerEvent()
                            ev.changes.forEach { it.consume() }
                            if (ev.changes.none { it.pressed }) break
                        }
                        lastSingleTapUpMs = 0L
                        return@awaitEachGesture
                    }

                    // Case 2: Quick single-finger tap / double-tap (lifted before slop & timeout)
                    if (upBeforeTimeout && !multiTouch && !movedPastSlop) {
                        if (snapshotUi.controlEnabled && activeCtrl != null) {
                            val (tx, ty) = if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                                mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, rect, zoomScale, panX, panY).also {
                                    localNormX = it.first
                                    localNormY = it.second
                                }
                            } else {
                                localNormX to localNormY
                            }
                            if (isSecondTapCandidate) {
                                lastSingleTapUpMs = 0L
                                activeCtrl.sendInputEvents(
                                    listOf(
                                        RemoteDesktopInputEvent.Mouse(
                                            action = "double_click",
                                            button = "left",
                                            displayId = displayId,
                                            normX = tx.toDouble(),
                                            normY = ty.toDouble(),
                                            modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                        ),
                                    ),
                                    clearStickyAfter = true,
                                )
                            } else {
                                lastSingleTapUpMs = SystemClock.uptimeMillis()
                                lastSingleTapPos = startPos
                                activeCtrl.sendInputEvents(
                                    listOf(
                                        RemoteDesktopInputEvent.Mouse(
                                            action = "click",
                                            button = "left",
                                            displayId = displayId,
                                            normX = tx.toDouble(),
                                            normY = ty.toDouble(),
                                            modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                        ),
                                    ),
                                    clearStickyAfter = true,
                                )
                            }
                        } else {
                            lastSingleTapUpMs = 0L
                        }
                        return@awaitEachGesture
                    }

                    // Case 3: Multi-touch (2-finger tap = right click, pinch = zoom/pan, parallel 2-finger drag = scroll wheel)
                    if (multiTouch) {
                        lastSingleTapUpMs = 0L
                        val multiStartMs = SystemClock.uptimeMillis()
                        var multiMoved = false
                        var cumulativeZoom = 1f
                        var cumulativePanDist = 0f
                        var pinchLatched = !snapshotUi.controlEnabled
                        var lastScrollSentMs = 0L
                        var pendingScrollX = 0.0
                        var pendingScrollY = 0.0

                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) break
                            if (pressed.size >= 2) {
                                val zoomChange = event.calculateZoom()
                                val panChange = event.calculatePan()
                                val centroid = event.calculateCentroid(useCurrent = true)
                                cumulativeZoom *= zoomChange
                                cumulativePanDist += hypot(panChange.x, panChange.y)
                                if (cumulativePanDist > touchSlop || abs(cumulativeZoom - 1f) > 0.03f) {
                                    multiMoved = true
                                }
                                if (abs(cumulativeZoom - 1f) > 0.055f) {
                                    pinchLatched = true
                                }
                                if (pinchLatched) {
                                    val prevScale = zoomScale
                                    val nextScale = clampDesktopZoom(prevScale * zoomChange)
                                    val ratio = nextScale / prevScale
                                    val cx = vw / 2f
                                    val cy = vh / 2f
                                    val nextPanX = (panX - (centroid.x - cx)) * ratio + (centroid.x - cx) + panChange.x
                                    val nextPanY = (panY - (centroid.y - cy)) * ratio + (centroid.y - cy) + panChange.y
                                    val clamped = clampDesktopPan(nextPanX, nextPanY, vw, vh, currentFitRect, nextScale)
                                    zoomScale = nextScale
                                    panX = clamped.first
                                    panY = clamped.second
                                } else if (multiMoved && snapshotUi.controlEnabled && activeCtrl != null) {
                                    pendingScrollX += panChange.x * 0.55
                                    pendingScrollY += panChange.y * 0.55
                                    val now = SystemClock.uptimeMillis()
                                    if (now - lastScrollSentMs >= 20L && (abs(pendingScrollX) >= 0.5 || abs(pendingScrollY) >= 0.5)) {
                                        val (sx, sy) = if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                                            mapViewportPointToNormalized(centroid.x, centroid.y, vw, vh, currentFitRect, zoomScale, panX, panY)
                                        } else {
                                            localNormX to localNormY
                                        }
                                        activeCtrl.sendInputEvents(
                                            listOf(
                                                RemoteDesktopInputEvent.Mouse(
                                                    action = "scroll",
                                                    displayId = displayId,
                                                    normX = sx.toDouble(),
                                                    normY = sy.toDouble(),
                                                    scrollX = pendingScrollX,
                                                    scrollY = pendingScrollY,
                                                ),
                                            ),
                                        )
                                        pendingScrollX = 0.0
                                        pendingScrollY = 0.0
                                        lastScrollSentMs = now
                                    }
                                }
                                event.changes.forEach { it.consume() }
                            }
                        }

                        if (!multiMoved && SystemClock.uptimeMillis() - multiStartMs <= 280L && snapshotUi.controlEnabled && activeCtrl != null) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            activeCtrl.sendInputEvents(
                                listOf(
                                    RemoteDesktopInputEvent.Mouse(
                                        action = "click",
                                        button = "right",
                                        displayId = displayId,
                                        normX = localNormX.toDouble(),
                                        normY = localNormY.toDouble(),
                                        modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                    ),
                                ),
                                clearStickyAfter = true,
                            )
                        }
                        return@awaitEachGesture
                    }

                    // Case 4: Single-finger drag (or double-tap-drag!)
                    lastSingleTapUpMs = 0L
                    val isRemoteDragHold = snapshotUi.controlEnabled && activeCtrl != null && (
                        isSecondTapCandidate ||
                            (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && zoomScale <= 1.02f)
                        )

                    if (isRemoteDragHold) {
                        val (downNormX, downNormY) = if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                            mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, rect, zoomScale, panX, panY).also {
                                localNormX = it.first
                                localNormY = it.second
                            }
                        } else {
                            localNormX to localNormY
                        }
                        activeCtrl.sendInputEvents(
                            listOf(
                                RemoteDesktopInputEvent.Mouse(
                                    action = "down",
                                    button = "left",
                                    displayId = displayId,
                                    normX = downNormX.toDouble(),
                                    normY = downNormY.toDouble(),
                                    modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                ),
                            ),
                        )
                    }

                    var lastMoveSentMs = 0L
                    var accDeltaX = 0.0
                    var accDeltaY = 0.0
                    var pendingMove = false

                    try {
                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) break

                            // Seamlessly upgrade to pinch-zoom if a 2nd finger joins when not holding remote mouse down
                            if (pressed.size >= 2 && !isRemoteDragHold) {
                                val zoomChange = event.calculateZoom()
                                val panChange = event.calculatePan()
                                val centroid = event.calculateCentroid(useCurrent = true)
                                val prevScale = zoomScale
                                val nextScale = clampDesktopZoom(prevScale * zoomChange)
                                val ratio = nextScale / prevScale
                                val cx = vw / 2f
                                val cy = vh / 2f
                                val nextPanX = (panX - (centroid.x - cx)) * ratio + (centroid.x - cx) + panChange.x
                                val nextPanY = (panY - (centroid.y - cy)) * ratio + (centroid.y - cy) + panChange.y
                                val clamped = clampDesktopPan(nextPanX, nextPanY, vw, vh, currentFitRect, nextScale)
                                zoomScale = nextScale
                                panX = clamped.first
                                panY = clamped.second
                                event.changes.forEach { it.consume() }
                                continue
                            }

                            val change = pressed.first()
                            val delta = change.positionChange()
                            change.consume()
                            if (delta == Offset.Zero) continue

                            val liveUi = currentUi
                            if (!liveUi.controlEnabled || (liveUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !isRemoteDragHold && zoomScale > 1.02f)) {
                                // Pan zoomed viewport
                                val clamped = clampDesktopPan(panX + delta.x, panY + delta.y, vw, vh, currentFitRect, zoomScale)
                                panX = clamped.first
                                panY = clamped.second
                            } else if (liveUi.pointerMode == RemoteDesktopPointerMode.Trackpad) {
                                val dispW = liveUi.activeDisplay?.width ?: liveUi.effectiveWidth
                                val dispH = liveUi.activeDisplay?.height ?: liveUi.effectiveHeight
                                val step = stepTrackpadCursor(
                                    currentNormX = localNormX,
                                    currentNormY = localNormY,
                                    dragDxPx = delta.x,
                                    dragDyPx = delta.y,
                                    fitRect = currentFitRect,
                                    scale = zoomScale,
                                    displayLogicalWidth = dispW,
                                    displayLogicalHeight = dispH,
                                )
                                localNormX = step.normX
                                localNormY = step.normY
                                lastLocalTrackpadMoveMs = SystemClock.uptimeMillis()
                                accDeltaX += step.deltaX
                                accDeltaY += step.deltaY
                                pendingMove = true
                                val now = lastLocalTrackpadMoveMs
                                if (now - lastMoveSentMs >= 16L && activeCtrl != null) {
                                    activeCtrl.sendInputEvents(
                                        listOf(
                                            RemoteDesktopInputEvent.Mouse(
                                                action = "move",
                                                displayId = displayId,
                                                normX = localNormX.toDouble(),
                                                normY = localNormY.toDouble(),
                                                deltaX = accDeltaX,
                                                deltaY = accDeltaY,
                                            ),
                                        ),
                                    )
                                    accDeltaX = 0.0
                                    accDeltaY = 0.0
                                    pendingMove = false
                                    lastMoveSentMs = now
                                }
                            } else if (isRemoteDragHold) {
                                val (nx, ny) = mapViewportPointToNormalized(
                                    change.position.x,
                                    change.position.y,
                                    vw,
                                    vh,
                                    currentFitRect,
                                    zoomScale,
                                    panX,
                                    panY,
                                )
                                localNormX = nx
                                localNormY = ny
                                val now = SystemClock.uptimeMillis()
                                if (now - lastMoveSentMs >= 16L) {
                                    activeCtrl.sendInputEvents(
                                        listOf(
                                            RemoteDesktopInputEvent.Mouse(
                                                action = "move",
                                                displayId = displayId,
                                                normX = nx.toDouble(),
                                                normY = ny.toDouble(),
                                            ),
                                        ),
                                    )
                                    lastMoveSentMs = now
                                }
                            }
                        }
                    } finally {
                        if (pendingMove && activeCtrl != null) {
                            activeCtrl.sendInputEvents(
                                listOf(
                                    RemoteDesktopInputEvent.Mouse(
                                        action = "move",
                                        displayId = displayId,
                                        normX = localNormX.toDouble(),
                                        normY = localNormY.toDouble(),
                                        deltaX = accDeltaX,
                                        deltaY = accDeltaY,
                                    ),
                                ),
                            )
                        }
                        if (isRemoteDragHold) {
                            activeCtrl.sendInputEvents(
                                listOf(
                                    RemoteDesktopInputEvent.Mouse(
                                        action = "up",
                                        button = "left",
                                        displayId = displayId,
                                        normX = localNormX.toDouble(),
                                        normY = localNormY.toDouble(),
                                    ),
                                ),
                                clearStickyAfter = true,
                            )
                        }
                    }
                }
            }
            .testTag("remote-desktop-viewport"),
    ) {
        // Scaled & panned fitted desktop surface (Hardware H.264 TextureView + JPEG Bitmap Canvas)
        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    scaleX = zoomScale
                    scaleY = zoomScale
                    translationX = panX
                    translationY = panY
                },
        ) {
            if (viewportSize.width > 0 && viewportSize.height > 0) {
                val leftDp = with(density) { fitRect.left.toDp() }
                val topDp = with(density) { fitRect.top.toDp() }
                val widthDp = with(density) { fitRect.width.toDp() }
                val heightDp = with(density) { fitRect.height.toDp() }

                Box(
                    modifier = Modifier
                        .offset(x = leftDp, y = topDp)
                        .size(width = widthDp, height = heightDp),
                ) {
                    key(controller) {
                        AndroidView(
                            modifier = Modifier.fillMaxSize(),
                            factory = { ctx ->
                                TextureView(ctx).apply {
                                    isOpaque = false
                                    surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                                        private var attachedSurface: Surface? = null

                                        override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
                                            val s = Surface(st)
                                            attachedSurface = s
                                            controller?.attachSurface(s)
                                        }

                                        override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) = Unit

                                        override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                                            controller?.attachSurface(null)
                                            attachedSurface?.release()
                                            attachedSurface = null
                                            return true
                                        }

                                        override fun onSurfaceTextureUpdated(st: SurfaceTexture) = Unit
                                    }
                                }
                            },
                            onRelease = {
                                controller?.attachSurface(null)
                            },
                        )
                    }

                    val bmp = jpegBitmap
                    if (bmp != null) {
                        Canvas(Modifier.fillMaxSize()) {
                            drawImage(
                                image = bmp,
                                dstOffset = IntOffset.Zero,
                                dstSize = IntSize(size.width.roundToInt().coerceAtLeast(1), size.height.roundToInt().coerceAtLeast(1)),
                            )
                        }
                    }
                }
            }
        }

        // Crisp local cursor overlay in Trackpad mode (drawn at screen resolution so it never blurs under 5x zoom!)
        val showCursor = (ui.controlEnabled && ui.pointerMode == RemoteDesktopPointerMode.Trackpad) ||
            (!ui.controlEnabled && remoteCursor?.visible == true && ui.streaming)
        if (showCursor && cursorVisible && viewportSize.width > 0 && viewportSize.height > 0) {
            Canvas(Modifier.fillMaxSize()) {
                val (cx, cy) = mapNormalizedToViewportPoint(
                    normX = localNormX,
                    normY = localNormY,
                    viewportWidth = size.width,
                    viewportHeight = size.height,
                    fitRect = fitRect,
                    scale = zoomScale,
                    panX = panX,
                    panY = panY,
                )
                drawRemoteCursorGlyph(
                    x = cx,
                    y = cy,
                    shape = cursorShape,
                )
            }
        }

        // Connecting indicator overlay before first frame arrives
        if (ui.connecting && !ui.streaming) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(
                    modifier = Modifier.size(28.dp),
                    strokeWidth = 2.5.dp,
                    color = Color.White.copy(alpha = 0.78f),
                )
            }
        }

        // Floating zoom indicator pill (tap to reset to 1.0x)
        if (zoomScale > 1.02f) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(10.dp)
                    .clip(CircleShape)
                    .background(Color(0xCC1B2028))
                    .border(1.dp, Color.White.copy(alpha = 0.18f), CircleShape)
                    .clickable {
                        zoomScale = 1f
                        panX = 0f
                        panY = 0f
                    }
                    .padding(horizontal = 10.dp, vertical = 5.dp)
                    .testTag("remote-desktop-zoom-reset"),
            ) {
                Text(
                    String.format(Locale.US, "%.1f×", zoomScale),
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = Color.White,
                )
            }
        }
    }
}

private fun DrawScope.drawRemoteCursorGlyph(
    x: Float,
    y: Float,
    shape: String,
) {
    val u = 1.dp.toPx()
    when (shape) {
        "ibeam" -> {
            val h = 16f * u
            val bar = 4f * u
            val dark = Color(0xDD0C0E12)
            drawLine(dark, Offset(x, y - h / 2f), Offset(x, y + h / 2f), strokeWidth = 3f * u, cap = StrokeCap.Round)
            drawLine(dark, Offset(x - bar, y - h / 2f), Offset(x + bar, y - h / 2f), strokeWidth = 3f * u, cap = StrokeCap.Round)
            drawLine(dark, Offset(x - bar, y + h / 2f), Offset(x + bar, y + h / 2f), strokeWidth = 3f * u, cap = StrokeCap.Round)
            drawLine(Color.White, Offset(x, y - h / 2f), Offset(x, y + h / 2f), strokeWidth = 1.4f * u, cap = StrokeCap.Round)
            drawLine(Color.White, Offset(x - bar, y - h / 2f), Offset(x + bar, y - h / 2f), strokeWidth = 1.4f * u, cap = StrokeCap.Round)
            drawLine(Color.White, Offset(x - bar, y + h / 2f), Offset(x + bar, y + h / 2f), strokeWidth = 1.4f * u, cap = StrokeCap.Round)
        }
        "crosshair" -> {
            val r = 8f * u
            val dark = Color(0xDD0C0E12)
            drawLine(dark, Offset(x - r, y), Offset(x + r, y), strokeWidth = 3f * u, cap = StrokeCap.Round)
            drawLine(dark, Offset(x, y - r), Offset(x, y + r), strokeWidth = 3f * u, cap = StrokeCap.Round)
            drawLine(Color.White, Offset(x - r, y), Offset(x + r, y), strokeWidth = 1.5f * u, cap = StrokeCap.Round)
            drawLine(Color.White, Offset(x, y - r), Offset(x, y + r), strokeWidth = 1.5f * u, cap = StrokeCap.Round)
        }
        else -> {
            // Classic crisp desktop pointer arrow anchored at (x, y)
            val path = Path().apply {
                moveTo(x, y)
                lineTo(x, y + 17.5f * u)
                lineTo(x + 4.4f * u, y + 13.6f * u)
                lineTo(x + 7.6f * u, y + 20.2f * u)
                lineTo(x + 10.2f * u, y + 18.9f * u)
                lineTo(x + 7.0f * u, y + 12.4f * u)
                lineTo(x + 12.5f * u, y + 12.4f * u)
                close()
            }
            drawPath(
                path = path,
                color = Color(0xEE0B0E14),
                style = Stroke(width = 2.4f * u, join = StrokeJoin.Round),
            )
            drawPath(
                path = path,
                color = Color.White,
            )
            if (shape == "pointing") {
                drawCircle(
                    color = Color(0xFF3B82F6),
                    radius = 2.4f * u,
                    center = Offset(x + 2.5f * u, y + 2.5f * u),
                )
            }
        }
    }
}

@Composable
private fun RemoteDesktopControlDock(
    ui: RemoteDesktopUiState,
    isMacHost: Boolean,
    imeBarOpen: Boolean,
    imeText: String,
    onImeTextChange: (String) -> Unit,
    onToggleImeBar: () -> Unit,
    onSendImeText: () -> Unit,
    onOpenClipboard: () -> Unit,
    onSelectPointerMode: (RemoteDesktopPointerMode) -> Unit,
    onToggleModifier: (RemoteDesktopModifier) -> Unit,
    onPressKey: (key: String, extraModifiers: List<RemoteDesktopModifier>, consumeSticky: Boolean) -> Unit,
) {
    val focusRequester = remember { FocusRequester() }
    val keyboardController = LocalSoftwareKeyboardController.current

    LaunchedEffect(imeBarOpen) {
        if (imeBarOpen) {
            runCatching { focusRequester.requestFocus() }
            keyboardController?.show()
        } else {
            keyboardController?.hide()
        }
    }

    val primaryShortcutModifier = if (isMacHost) RemoteDesktopModifier.Meta else RemoteDesktopModifier.Ctrl
    val switchWindowModifier = if (isMacHost) RemoteDesktopModifier.Meta else RemoteDesktopModifier.Alt

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .navigationBarsPadding()
            .padding(horizontal = 12.dp, vertical = 6.dp)
            .testTag("remote-desktop-control-dock"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Inline Unicode / Chinese-English IME Bar
        AnimatedVisibility(
            visible = imeBarOpen,
            enter = fadeIn() + expandVertically(),
            exit = fadeOut() + shrinkVertically(),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                NeumorphTextField(
                    value = imeText,
                    onValueChange = onImeTextChange,
                    modifier = Modifier
                        .weight(1f)
                        .focusRequester(focusRequester)
                        .onPreviewKeyEvent { ev ->
                            if (ev.type == KeyEventType.KeyDown && ev.key == Key.Backspace && imeText.isEmpty()) {
                                onPressKey("Backspace", emptyList(), true)
                                true
                            } else {
                                false
                            }
                        }
                        .testTag("remote-desktop-ime-input"),
                    placeholder = { Text(L10n.tr("输入文字…"), style = MaterialTheme.typography.bodyMedium) },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(
                        onSend = {
                            if (imeText.isNotEmpty()) onSendImeText()
                            else onPressKey("Enter", emptyList(), true)
                        },
                    ),
                )
                DockKeyCap(
                    label = "⌫",
                    contentDescription = L10n.tr("退格"),
                    onClick = {
                        if (imeText.isNotEmpty()) {
                            val end = Character.offsetByCodePoints(imeText, imeText.length, -1)
                            onImeTextChange(imeText.substring(0, end))
                        } else {
                            onPressKey("Backspace", emptyList(), true)
                        }
                    },
                )
                DockKeyCap(
                    label = L10n.tr("发送"),
                    active = imeText.isNotEmpty(),
                    onClick = {
                        if (imeText.isNotEmpty()) onSendImeText()
                        else onPressKey("Enter", emptyList(), true)
                    },
                )
            }
        }

        // Mode & Tool Row: Trackpad / Direct Touch toggle + Keyboard IME + Clipboard
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // Pointer mode segmented pill
            NeumorphSurface(
                shape = RoundedCornerShape(16.dp),
                style = NeumorphStyle.Pressed,
                shadowScale = 0.4f,
                contentPadding = 3.dp,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    PointerModeChip(
                        label = L10n.tr("触控板"),
                        icon = Icons.Rounded.Mouse,
                        selected = ui.pointerMode == RemoteDesktopPointerMode.Trackpad,
                        tag = "remote-desktop-mode-trackpad",
                        onClick = { onSelectPointerMode(RemoteDesktopPointerMode.Trackpad) },
                    )
                    PointerModeChip(
                        label = L10n.tr("直点"),
                        icon = Icons.Rounded.TouchApp,
                        selected = ui.pointerMode == RemoteDesktopPointerMode.DirectTouch,
                        tag = "remote-desktop-mode-direct",
                        onClick = { onSelectPointerMode(RemoteDesktopPointerMode.DirectTouch) },
                    )
                }
            }

            Spacer(Modifier.weight(1f))

            DockToolButton(
                label = L10n.tr("键盘"),
                icon = if (imeBarOpen) Icons.Rounded.KeyboardHide else Icons.Rounded.Keyboard,
                active = imeBarOpen,
                tag = "remote-desktop-ime-toggle",
                onClick = onToggleImeBar,
            )

            DockToolButton(
                label = L10n.tr("剪贴板"),
                icon = OrbisSymbols.ContentCopy,
                active = false,
                tag = "remote-desktop-clipboard-button",
                onClick = onOpenClipboard,
            )
        }

        // Horizontally scrollable tactile modifier & shortcut key strip
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .contentOwnsHorizontalDrag(enabled = true)
                .horizontalScroll(rememberScrollState())
                .testTag("remote-desktop-key-strip"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            // Sticky modifier latches
            DockKeyCap(
                label = "Ctrl",
                active = RemoteDesktopModifier.Ctrl in ui.stickyModifiers,
                tag = "remote-desktop-mod-ctrl",
                onClick = { onToggleModifier(RemoteDesktopModifier.Ctrl) },
            )
            DockKeyCap(
                label = if (isMacHost) "Opt" else "Alt",
                active = RemoteDesktopModifier.Alt in ui.stickyModifiers,
                tag = "remote-desktop-mod-alt",
                onClick = { onToggleModifier(RemoteDesktopModifier.Alt) },
            )
            DockKeyCap(
                label = if (isMacHost) "Cmd" else "Win",
                active = RemoteDesktopModifier.Meta in ui.stickyModifiers,
                tag = "remote-desktop-mod-meta",
                onClick = { onToggleModifier(RemoteDesktopModifier.Meta) },
            )
            DockKeyCap(
                label = "Shift",
                active = RemoteDesktopModifier.Shift in ui.stickyModifiers,
                tag = "remote-desktop-mod-shift",
                onClick = { onToggleModifier(RemoteDesktopModifier.Shift) },
            )

            KeyStripDivider()

            // Special keys & navigation
            DockKeyCap(label = "Esc", onClick = { onPressKey("Escape", emptyList(), true) })
            DockKeyCap(label = "Tab", onClick = { onPressKey("Tab", emptyList(), true) })
            DockKeyCap(
                label = "⌫",
                contentDescription = L10n.tr("退格"),
                onClick = { onPressKey("Backspace", emptyList(), true) },
            )
            DockKeyCap(
                label = "Enter",
                icon = Icons.AutoMirrored.Rounded.KeyboardReturn,
                onClick = { onPressKey("Enter", emptyList(), true) },
            )
            DockKeyCap(label = "←", onClick = { onPressKey("ArrowLeft", emptyList(), true) })
            DockKeyCap(label = "↑", onClick = { onPressKey("ArrowUp", emptyList(), true) })
            DockKeyCap(label = "↓", onClick = { onPressKey("ArrowDown", emptyList(), true) })
            DockKeyCap(label = "→", onClick = { onPressKey("ArrowRight", emptyList(), true) })

            KeyStripDivider()

            // One-tap combos
            DockKeyCap(
                label = L10n.tr("复制"),
                onClick = { onPressKey("c", listOf(primaryShortcutModifier), false) },
            )
            DockKeyCap(
                label = L10n.tr("粘贴"),
                onClick = { onPressKey("v", listOf(primaryShortcutModifier), false) },
            )
            DockKeyCap(
                label = L10n.tr("全选"),
                onClick = { onPressKey("a", listOf(primaryShortcutModifier), false) },
            )
            DockKeyCap(
                label = L10n.tr("撤销"),
                onClick = { onPressKey("z", listOf(primaryShortcutModifier), false) },
            )
            DockKeyCap(
                label = L10n.tr("切窗口"),
                onClick = { onPressKey("Tab", listOf(switchWindowModifier), false) },
            )
        }
    }
}

@Composable
private fun KeyStripDivider() {
    Box(
        modifier = Modifier
            .padding(horizontal = 2.dp)
            .width(1.dp)
            .height(22.dp)
            .background(LocalOrbisPalette.current.hairline.copy(alpha = 0.7f)),
    )
}

@Composable
private fun PointerModeChip(
    label: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    selected: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    val contentColor = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
    NeumorphSurface(
        modifier = Modifier
            .heightIn(min = 38.dp)
            .testTag(tag),
        shape = RoundedCornerShape(13.dp),
        style = if (selected) NeumorphStyle.Raised else NeumorphStyle.Pressed,
        flat = !selected,
        shadowScale = 0.4f,
        onClick = onClick,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 38.dp)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Icon(icon, contentDescription = null, tint = contentColor, modifier = Modifier.size(15.dp))
            Text(
                label,
                style = MaterialTheme.typography.labelMedium.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = contentColor,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

@Composable
private fun DockToolButton(
    label: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    active: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    val contentColor = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
    NeumorphSurface(
        modifier = Modifier
            .heightIn(min = 42.dp)
            .testTag(tag),
        shape = RoundedCornerShape(14.dp),
        style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.4f,
        onClick = onClick,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 42.dp)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(icon, contentDescription = null, tint = contentColor, modifier = Modifier.size(16.dp))
            Text(
                label,
                style = MaterialTheme.typography.labelMedium.copy(
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = contentColor,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

@Composable
private fun DockKeyCap(
    label: String,
    active: Boolean = false,
    icon: androidx.compose.ui.graphics.vector.ImageVector? = null,
    contentDescription: String? = null,
    tag: String? = null,
    onClick: () -> Unit,
) {
    val contentColor = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
    NeumorphSurface(
        modifier = Modifier
            .widthIn(min = 44.dp)
            .heightIn(min = 42.dp)
            .then(if (tag != null) Modifier.testTag(tag) else Modifier),
        shape = RoundedCornerShape(12.dp),
        style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.4f,
        onClick = onClick,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 42.dp)
                .padding(horizontal = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
        ) {
            if (icon != null) {
                Icon(icon, contentDescription = contentDescription, tint = contentColor, modifier = Modifier.size(15.dp))
                Spacer(Modifier.width(4.dp))
            }
            Text(
                label,
                style = MaterialTheme.typography.labelMedium.copy(
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = contentColor,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

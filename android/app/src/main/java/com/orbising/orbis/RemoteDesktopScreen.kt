package com.orbising.orbis

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.SurfaceTexture
import android.os.Build
import android.os.SystemClock
import android.text.InputType
import android.view.KeyEvent as AndroidKeyEvent
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardReturn
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.automirrored.rounded.VolumeOff
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Backspace
import androidx.compose.material.icons.rounded.ChatBubbleOutline
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Fullscreen
import androidx.compose.material.icons.rounded.FullscreenExit
import androidx.compose.material.icons.rounded.GridView
import androidx.compose.material.icons.rounded.HelpOutline
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.KeyboardHide
import androidx.compose.material.icons.rounded.LockOpen
import androidx.compose.material.icons.rounded.Mouse
import androidx.compose.material.icons.rounded.OpenWith
import androidx.compose.material.icons.rounded.SwapVert
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material.icons.rounded.Tune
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
import androidx.compose.ui.graphics.SolidColor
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
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

private object RemoteDesktopTokens {
    val StageBackground = Color(0xFF0D1016)
    val HudGlassFill = Color(0xE012161F)
    val HudDockFill = Color(0xE812161F)
    val HudGrabberFill = Color(0xC812161F)
    val HudGuideFill = Color(0xEE12161F)
    val HudGlassBorder = Color.White.copy(alpha = 0.16f)
    val HudButtonFill = Color.White.copy(alpha = 0.12f)
    val HudButtonActiveFill = Color.White.copy(alpha = 0.24f)
    val HudOnDark = Color.White
    val HudOnDarkMuted = Color.White.copy(alpha = 0.84f)
}

private enum class RemoteDesktopInputPanel {
    None,
    PcKeyboard,
    Shortcuts,
    SystemIme,
}

private tailrec fun Context.findHostActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findHostActivity()
    else -> null
}

/**
 * Stateless Android InputConnection proxy view that streams soft-keyboard & hardware-keyboard
 * input directly onto the remote screen in real time (no intermediate app text box or Send button),
 * while preserving full CJK/Pinyin IME composition and blocking fullscreen extract UI in landscape.
 */
private class RemoteDesktopDirectImeView(context: Context) : View(context) {
    var onCommitText: ((String) -> Unit)? = null
    var onSpecialKey: ((key: String, extraMods: List<RemoteDesktopModifier>) -> Unit)? = null
    var onComposingChanged: ((String) -> Unit)? = null
    var shouldInterceptAsciiShortcut: (() -> Boolean)? = null

    private var composingBuffer: String = ""

    init {
        isFocusable = true
        isFocusableInTouchMode = true
    }

    override fun onCheckIsTextEditor(): Boolean = true

    fun resetComposing() {
        if (composingBuffer.isNotEmpty()) {
            composingBuffer = ""
            onComposingChanged?.invoke("")
        }
    }

    fun showKeyboard(activity: Activity?) {
        requestFocus()
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        post {
            requestFocus()
            imm?.showSoftInput(this, InputMethodManager.SHOW_IMPLICIT)
            activity?.window?.let { win ->
                WindowCompat.getInsetsController(win, this).show(WindowInsetsCompat.Type.ime())
            }
        }
    }

    fun hideKeyboard(activity: Activity?) {
        resetComposing()
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(windowToken, 0)
        activity?.window?.let { win ->
            WindowCompat.getInsetsController(win, this).hide(WindowInsetsCompat.Type.ime())
        }
        // Immediately release focus so touch/mouse events return to the viewport with zero delay.
        if (hasFocus()) {
            clearFocus()
        }
    }

    private fun updateComposing(next: String) {
        composingBuffer = next
        onComposingChanged?.invoke(next)
    }

    private fun flushComposingAsCommitted() {
        val pending = composingBuffer
        if (pending.isNotEmpty()) {
            updateComposing("")
            onCommitText?.invoke(pending)
        }
    }

    private fun dropLastCodePoint(src: String): String {
        if (src.isEmpty()) return ""
        val end = runCatching { Character.offsetByCodePoints(src, src.length, -1) }.getOrDefault(src.length - 1)
        return src.substring(0, end.coerceAtLeast(0))
    }

    private fun handleAndroidKeyDown(event: AndroidKeyEvent): Boolean {
        val extraMods = buildList {
            if (event.isCtrlPressed) add(RemoteDesktopModifier.Ctrl)
            if (event.isAltPressed) add(RemoteDesktopModifier.Alt)
            if (event.isMetaPressed) add(RemoteDesktopModifier.Meta)
            if (event.isShiftPressed) add(RemoteDesktopModifier.Shift)
        }
        when (event.keyCode) {
            AndroidKeyEvent.KEYCODE_DEL -> {
                if (composingBuffer.isNotEmpty()) {
                    updateComposing(dropLastCodePoint(composingBuffer))
                } else {
                    onSpecialKey?.invoke("Backspace", extraMods)
                }
                return true
            }
            AndroidKeyEvent.KEYCODE_FORWARD_DEL -> {
                resetComposing()
                onSpecialKey?.invoke("Delete", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_ENTER, AndroidKeyEvent.KEYCODE_NUMPAD_ENTER -> {
                flushComposingAsCommitted()
                onSpecialKey?.invoke("Enter", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_TAB -> {
                flushComposingAsCommitted()
                onSpecialKey?.invoke("Tab", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_ESCAPE -> {
                resetComposing()
                onSpecialKey?.invoke("Escape", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_DPAD_LEFT -> {
                flushComposingAsCommitted()
                onSpecialKey?.invoke("ArrowLeft", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_DPAD_RIGHT -> {
                flushComposingAsCommitted()
                onSpecialKey?.invoke("ArrowRight", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_DPAD_UP -> {
                flushComposingAsCommitted()
                onSpecialKey?.invoke("ArrowUp", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_DPAD_DOWN -> {
                flushComposingAsCommitted()
                onSpecialKey?.invoke("ArrowDown", extraMods)
                return true
            }
        }

        if ((event.isCtrlPressed || event.isAltPressed || event.isMetaPressed) &&
            event.keyCode in AndroidKeyEvent.KEYCODE_A..AndroidKeyEvent.KEYCODE_Z
        ) {
            flushComposingAsCommitted()
            val letter = ('a'.code + (event.keyCode - AndroidKeyEvent.KEYCODE_A)).toChar().toString()
            onSpecialKey?.invoke(letter, extraMods)
            return true
        }
        val unicode = event.unicodeChar
        if (unicode > 0 && (unicode and android.view.KeyCharacterMap.COMBINING_ACCENT) == 0) {
            flushComposingAsCommitted()
            onCommitText?.invoke(String(Character.toChars(unicode)))
            return true
        }
        return false
    }

    override fun onKeyDown(keyCode: Int, event: AndroidKeyEvent): Boolean {
        if (handleAndroidKeyDown(event)) return true
        return super.onKeyDown(keyCode, event)
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_FULLSCREEN or
            EditorInfo.IME_ACTION_NONE
        outAttrs.initialSelStart = 1
        outAttrs.initialSelEnd = 1
        return object : BaseInputConnection(this, false) {
            override fun getTextBeforeCursor(length: Int, flags: Int): CharSequence {
                if (length <= 0) return ""
                if (composingBuffer.isNotEmpty()) {
                    return composingBuffer.takeLast(length)
                }
                // Keep a 1-character virtual sentinel before cursor so Chinese/OEM IMEs (Gboard, Sogou,
                // WeChat, Baidu, Samsung) never skip deleteSurroundingText(1, 0) on Backspace taps.
                return " "
            }

            override fun getTextAfterCursor(length: Int, flags: Int): CharSequence = ""

            override fun getSelectedText(flags: Int): CharSequence? = null

            override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
                val next = text?.toString().orEmpty()
                if (
                    next.length == 1 &&
                    next[0].code in 0x21..0x7E &&
                    shouldInterceptAsciiShortcut?.invoke() == true
                ) {
                    updateComposing("")
                    val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                    imm?.restartInput(this@RemoteDesktopDirectImeView)
                    onCommitText?.invoke(next)
                    return true
                }
                updateComposing(next)
                return true
            }

            override fun finishComposingText(): Boolean {
                flushComposingAsCommitted()
                return true
            }

            override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
                updateComposing("")
                val committed = text?.toString().orEmpty()
                if (committed.isNotEmpty()) {
                    onCommitText?.invoke(committed)
                }
                return true
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                if (composingBuffer.isNotEmpty() && beforeLength > 0) {
                    var next = composingBuffer
                    repeat(beforeLength.coerceAtMost(32)) { next = dropLastCodePoint(next) }
                    updateComposing(next)
                    return true
                }
                repeat(beforeLength.coerceIn(0, 16)) { onSpecialKey?.invoke("Backspace", emptyList()) }
                repeat(afterLength.coerceIn(0, 16)) { onSpecialKey?.invoke("Delete", emptyList()) }
                return true
            }

            override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean =
                deleteSurroundingText(beforeLength, afterLength)

            override fun performEditorAction(actionCode: Int): Boolean {
                flushComposingAsCommitted()
                onSpecialKey?.invoke("Enter", emptyList())
                return true
            }

            override fun sendKeyEvent(event: AndroidKeyEvent): Boolean {
                if (event.action == AndroidKeyEvent.ACTION_DOWN && handleAndroidKeyDown(event)) {
                    return true
                }
                return super.sendKeyEvent(event)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun RemoteDesktopScreen(
    state: RemoteState,
    controller: RemoteDesktopController?,
    onBack: () -> Unit,
    onFeedback: ((String) -> Unit)? = null,
    onSelectChatRuntime: ((String) -> Unit)? = null,
    onSendChatMessage: ((String) -> Unit)? = null,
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

    var settingsSheetOpen by remember { mutableStateOf(false) }
    var clipboardSheetOpen by remember { mutableStateOf(false) }
    var gestureGuideOpen by remember { mutableStateOf(false) }
    var miniChatOpen by rememberSaveable { mutableStateOf(false) }
    var miniChatIsBot by rememberSaveable { mutableStateOf(false) }
    var immersiveRequested by rememberSaveable { mutableStateOf(true) }
    var autoControlApplied by rememberSaveable { mutableStateOf(false) }
    var hudVisible by remember { mutableStateOf(true) }
    var wheelModeLocked by remember { mutableStateOf(false) }
    var inputPanel by remember { mutableStateOf(RemoteDesktopInputPanel.None) }
    var imeRequested by remember { mutableStateOf(false) }
    var composingPreview by remember { mutableStateOf("") }
    var directImeView by remember { mutableStateOf<RemoteDesktopDirectImeView?>(null) }
    var inlineBanner by remember { mutableStateOf<String?>(null) }

    val systemImeVisible = WindowInsets.isImeVisible
    var hadSystemImeVisible by remember { mutableStateOf(false) }
    LaunchedEffect(systemImeVisible, miniChatOpen) {
        if (systemImeVisible) {
            // Only treat IME as the remote-desktop phone IME when the proxy view holds focus.
            if (directImeView?.hasFocus() == true) {
                hadSystemImeVisible = true
                imeRequested = true
                if (inputPanel != RemoteDesktopInputPanel.SystemIme) {
                    inputPanel = RemoteDesktopInputPanel.SystemIme
                }
            }
        } else if (hadSystemImeVisible) {
            hadSystemImeVisible = false
            imeRequested = false
            composingPreview = ""
            directImeView?.resetComposing()
            directImeView?.clearFocus()
            if (inputPanel == RemoteDesktopInputPanel.SystemIme) {
                inputPanel = RemoteDesktopInputPanel.None
            }
        }
    }
    val imeActive = (systemImeVisible && directImeView?.hasFocus() == true) || imeRequested
    val panelOpen = inputPanel != RemoteDesktopInputPanel.None || imeActive

    val configuration = LocalConfiguration.current
    val isLandscape = configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
    val isImmersive = isLandscape || immersiveRequested
    val hostActivity = remember(context) { context.findHostActivity() }

    // Open directly in interactive mode when Host policy allows input.
    LaunchedEffect(controller, connected, supported, ui.hostState?.policy?.allowInput, autoControlApplied) {
        if (!autoControlApplied && controller != null && connected && supported) {
            val allowInput = ui.hostState?.policy?.allowInput
            if (allowInput != false) {
                autoControlApplied = true
                if (!ui.controlEnabled) {
                    controller.setControlEnabled(true)
                }
            }
        }
    }

    LaunchedEffect(hostActivity, immersiveRequested) {
        if (immersiveRequested) {
            hostActivity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }
    }

    // Prevent the phone soft keyboard from resizing/squishing the remote desktop viewport.
    DisposableEffect(hostActivity) {
        val window = hostActivity?.window
        val previousSoftInputMode = window?.attributes?.softInputMode
        window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING)
        onDispose {
            if (window != null && previousSoftInputMode != null && hostActivity?.isChangingConfigurations != true) {
                window.setSoftInputMode(previousSoftInputMode)
            }
            if (hostActivity != null && !hostActivity.isChangingConfigurations) {
                hostActivity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
        }
    }

    LaunchedEffect(isImmersive, hudVisible, panelOpen, settingsSheetOpen, gestureGuideOpen, miniChatOpen) {
        if (isImmersive && hudVisible && !panelOpen && !settingsSheetOpen && !gestureGuideOpen && !miniChatOpen) {
            delay(4500L)
            hudVisible = false
        }
    }

    val selectInputPanel: (RemoteDesktopInputPanel) -> Unit = { target ->
        if (ui.controlEnabled || target == RemoteDesktopInputPanel.None) {
            if (target != RemoteDesktopInputPanel.None) {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            }
            if (target == RemoteDesktopInputPanel.SystemIme) {
                inputPanel = RemoteDesktopInputPanel.SystemIme
                imeRequested = true
                directImeView?.showKeyboard(hostActivity)
            } else {
                // Switch panel state FIRST so the delayed systemImeVisible=false callback
                // never wipes out PcKeyboard/Shortcuts when leaving SystemIme.
                inputPanel = target
                imeRequested = false
                hadSystemImeVisible = false
                composingPreview = ""
                directImeView?.hideKeyboard(hostActivity)
            }
        }
    }

    val toggleImmersive: () -> Unit = {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (isImmersive) {
            immersiveRequested = false
            hudVisible = true
            hostActivity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        } else {
            immersiveRequested = true
            hudVisible = true
            hostActivity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }
    }

    val leaveRemoteDesktop: () -> Unit = {
        immersiveRequested = false
        inputPanel = RemoteDesktopInputPanel.None
        directImeView?.hideKeyboard(hostActivity)
        hostActivity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        onBack()
    }

    BackHandler(enabled = isImmersive || (inputPanel != RemoteDesktopInputPanel.None && !systemImeVisible)) {
        if (inputPanel != RemoteDesktopInputPanel.None && !systemImeVisible) {
            selectInputPanel(RemoteDesktopInputPanel.None)
        } else if (isImmersive) {
            toggleImmersive()
        }
    }

    val toggleControl: () -> Unit = {
        val c = controller
        if (c != null) {
            val next = !ui.controlEnabled
            val ok = c.setControlEnabled(next)
            if (ok) {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                if (next && ui.hostState?.permissions?.accessibility == "denied") {
                    inlineBanner = L10n.tr("需要在电脑系统设置中授予辅助功能权限")
                } else {
                    inlineBanner = null
                }
            }
        }
    }

    val toggleKeyboardPanel: () -> Unit = {
        if (ui.controlEnabled) {
            val next = if (inputPanel == RemoteDesktopInputPanel.PcKeyboard || inputPanel == RemoteDesktopInputPanel.SystemIme || imeActive) {
                RemoteDesktopInputPanel.None
            } else {
                // Default to phone IME first for faster typing.
                RemoteDesktopInputPanel.SystemIme
            }
            selectInputPanel(next)
        }
    }

    val toggleShortcutsPanel: () -> Unit = {
        if (ui.controlEnabled) {
            val next = if (inputPanel == RemoteDesktopInputPanel.Shortcuts) {
                RemoteDesktopInputPanel.None
            } else {
                RemoteDesktopInputPanel.Shortcuts
            }
            selectInputPanel(next)
        }
    }

    val toggleDragLock: () -> Unit = {
        val c = controller
        if (c != null && ui.controlEnabled) {
            wheelModeLocked = false
            val nextLocked = !ui.dragLocked
            if (c.setDragLocked(nextLocked, ui.activeDisplay?.id)) {
                haptic.performHapticFeedback(if (nextLocked) HapticFeedbackType.LongPress else HapticFeedbackType.TextHandleMove)
            }
        }
    }

    val toggleWheelMode: () -> Unit = {
        if (ui.controlEnabled) {
            if (ui.dragLocked) {
                controller?.setDragLocked(false, ui.activeDisplay?.id)
            }
            wheelModeLocked = !wheelModeLocked
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        }
    }

    val sendRightClick: () -> Unit = {
        val c = controller
        if (c != null && ui.controlEnabled) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            val normX = c.localCursorNormX.toDouble()
            val normY = c.localCursorNormY.toDouble()
            c.sendInputEvents(
                listOf(
                    RemoteDesktopInputEvent.Mouse(
                        action = "click",
                        button = "right",
                        displayId = ui.activeDisplay?.id,
                        normX = normX,
                        normY = normY,
                    ),
                ),
                clearStickyAfter = true,
            )
        }
    }

    LaunchedEffect(ui.clipboardNotice) {
        val notice = ui.clipboardNotice ?: return@LaunchedEffect
        inlineBanner = notice
        onFeedback?.invoke(notice)
        controller?.clearClipboardNotice()
    }

    LaunchedEffect(ui.controlEnabled) {
        if (!ui.controlEnabled) {
            wheelModeLocked = false
            inputPanel = RemoteDesktopInputPanel.None
            imeRequested = false
            composingPreview = ""
            directImeView?.hideKeyboard(hostActivity)
        }
    }

    // Lifecycle safety: immediately stop stream on background / screen lock, resume cleanly on foreground.
    DisposableEffect(lifecycleOwner, controller, hostActivity) {
        val activeController = controller
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> activeController?.onScreenStarted()
                Lifecycle.Event.ON_STOP -> {
                    if (hostActivity?.isChangingConfigurations != true) {
                        activeController?.onScreenStopped()
                    }
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            if (hostActivity?.isChangingConfigurations != true) {
                activeController?.onScreenStopped()
            }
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
        "$pathLabel ${ui.effectiveCodecLabel}"
    } else {
        pathLabel
    }

    val hostView = LocalView.current
    DisposableEffect(hostActivity, hostView, isImmersive) {
        val window = hostActivity?.window
        val defaultDecorFits = Build.VERSION.SDK_INT < 35
        val prevCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && window != null) {
            window.attributes.layoutInDisplayCutoutMode
        } else {
            0
        }
        if (window != null) {
            val insetsController = WindowCompat.getInsetsController(window, hostView)
            if (isImmersive) {
                WindowCompat.setDecorFitsSystemWindows(window, false)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    val lp = window.attributes
                    if (lp.layoutInDisplayCutoutMode != WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES) {
                        lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                        window.attributes = lp
                    }
                }
                insetsController.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                insetsController.hide(WindowInsetsCompat.Type.systemBars())
            } else {
                WindowCompat.setDecorFitsSystemWindows(window, defaultDecorFits)
                insetsController.show(WindowInsetsCompat.Type.systemBars())
            }
        }
        onDispose {
            if (hostActivity != null && !hostActivity.isChangingConfigurations) {
                hostActivity.window?.let { win ->
                    WindowCompat.setDecorFitsSystemWindows(win, defaultDecorFits)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        val lp = win.attributes
                        if (lp.layoutInDisplayCutoutMode != prevCutoutMode) {
                            lp.layoutInDisplayCutoutMode = prevCutoutMode
                            win.attributes = lp
                        }
                    }
                    WindowCompat.getInsetsController(win, hostView).show(WindowInsetsCompat.Type.systemBars())
                }
            }
        }
    }

    Box(Modifier.fillMaxSize()) {
    val currentControllerForIme by rememberUpdatedState(controller)
    val currentUiForIme by rememberUpdatedState(ui)
    if (ui.controlEnabled && connected && supported) {
        AndroidView(
            modifier = Modifier
                .size(1.dp)
                .graphicsLayer { alpha = 0.01f }
                .testTag("remote-desktop-direct-ime-proxy"),
            factory = { ctx ->
                RemoteDesktopDirectImeView(ctx).also { v ->
                    v.onCommitText = { text -> currentControllerForIme?.handleDirectKeyboardText(text) }
                    v.onSpecialKey = { key, extraMods -> currentControllerForIme?.sendKeyPress(key, extraMods, consumeSticky = true) }
                    v.onComposingChanged = { composing -> composingPreview = composing }
                    v.shouldInterceptAsciiShortcut = {
                        currentUiForIme.stickyModifiers.any { it != RemoteDesktopModifier.Shift }
                    }
                    directImeView = v
                }
            },
            update = { v ->
                v.onCommitText = { text -> currentControllerForIme?.handleDirectKeyboardText(text) }
                v.onSpecialKey = { key, extraMods -> currentControllerForIme?.sendKeyPress(key, extraMods, consumeSticky = true) }
                v.onComposingChanged = { composing -> composingPreview = composing }
                v.shouldInterceptAsciiShortcut = {
                    currentUiForIme.stickyModifiers.any { it != RemoteDesktopModifier.Shift }
                }
                directImeView = v
            },
            onRelease = { v ->
                v.hideKeyboard(hostActivity)
                if (directImeView === v) directImeView = null
            },
        )
    }

    if (isImmersive) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(RemoteDesktopTokens.StageBackground)
                .contentOwnsHorizontalDrag(enabled = true)
                .testTag("remote-desktop-screen"),
        ) {
            Box(
                modifier = Modifier.fillMaxSize(),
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
                        isDirectPath = ui.isUdpTransport || state.path == "lan",
                        remoteCursor = remoteCursor,
                        jpegBitmap = jpegBitmap,
                        controller = controller,
                        isImmersive = true,
                        isMacHost = isMacHost,
                        wheelModeLocked = wheelModeLocked,
                        onReleaseWheelMode = { wheelModeLocked = false },
                        composingPreview = composingPreview,
                        gestureGuideOpen = gestureGuideOpen,
                        onToggleGestureGuide = { gestureGuideOpen = !gestureGuideOpen },
                    )
                }

                // Floating translucent top HUD or minimal restore grabber
                Box(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .statusBarsPadding()
                        .displayCutoutPadding()
                        .padding(top = 6.dp, start = 12.dp, end = 12.dp),
                ) {
                    if (hudVisible) {
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(RemoteDesktopTokens.HudGlassFill)
                                .border(1.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                                .horizontalScroll(rememberScrollState())
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            ImmersiveHudIconButton(
                                icon = OrbisSymbols.ArrowBack,
                                contentDescription = L10n.tr("返回"),
                                onClick = leaveRemoteDesktop,
                            )
                            Box(
                                modifier = Modifier
                                    .heightIn(min = RemoteUi.TouchTarget)
                                    .clickable(role = Role.Button) { settingsSheetOpen = true }
                                    .semantics(mergeDescendants = true) {
                                        contentDescription = "${L10n.tr("远程桌面设置")} $badgeText"
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .background(RemoteDesktopTokens.HudButtonFill)
                                        .padding(horizontal = 10.dp, vertical = 7.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    NeumorphStatusDot(if (ui.streaming) palette.success else palette.warning, ui.connecting)
                                    Text(
                                        badgeText,
                                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                        color = RemoteDesktopTokens.HudOnDark,
                                        maxLines = 1,
                                    )
                                }
                            }
                            Box(
                                modifier = Modifier
                                    .heightIn(min = RemoteUi.TouchTarget)
                                    .clickable(enabled = connected && supported, role = Role.Switch, onClick = toggleControl)
                                    .semantics(mergeDescendants = true) {
                                        selected = ui.controlEnabled
                                        stateDescription = if (ui.controlEnabled) L10n.tr("操控中") else L10n.tr("仅查看")
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .background(if (ui.controlEnabled) MaterialTheme.colorScheme.primary else RemoteDesktopTokens.HudButtonFill)
                                        .padding(horizontal = 10.dp, vertical = 7.dp),
                                ) {
                                    Text(
                                        if (ui.controlEnabled) L10n.tr("操控中") else L10n.tr("仅查看"),
                                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                        color = if (ui.controlEnabled) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDarkMuted,
                                        maxLines = 1,
                                    )
                                }
                            }
                            ImmersiveHudIconButton(
                                icon = if (ui.audioEnabled) Icons.AutoMirrored.Rounded.VolumeUp else Icons.AutoMirrored.Rounded.VolumeOff,
                                contentDescription = if (ui.audioEnabled) L10n.tr("静音电脑声音") else L10n.tr("开启电脑声音"),
                                active = ui.audioEnabled,
                                onClick = {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    controller?.toggleAudio()
                                },
                            )
                            if (ui.controlEnabled) {
                                ImmersiveHudIconButton(
                                    icon = if (ui.pointerMode == RemoteDesktopPointerMode.Trackpad) Icons.Rounded.Mouse else Icons.Rounded.TouchApp,
                                    contentDescription = if (ui.pointerMode == RemoteDesktopPointerMode.Trackpad) L10n.tr("触控板") else L10n.tr("直点"),
                                    onClick = {
                                        val next = if (ui.pointerMode == RemoteDesktopPointerMode.Trackpad) {
                                            RemoteDesktopPointerMode.DirectTouch
                                        } else {
                                            RemoteDesktopPointerMode.Trackpad
                                        }
                                        controller?.setPointerMode(next)
                                    },
                                )
                                ImmersiveHudIconButton(
                                    icon = Icons.Rounded.OpenWith,
                                    contentDescription = L10n.tr("拖拽"),
                                    active = ui.dragLocked,
                                    onClick = toggleDragLock,
                                )
                                ImmersiveHudIconButton(
                                    icon = Icons.Rounded.SwapVert,
                                    contentDescription = L10n.tr("滚轮"),
                                    active = wheelModeLocked,
                                    onClick = toggleWheelMode,
                                )
                                ImmersiveHudIconButton(
                                    icon = Icons.Rounded.Mouse,
                                    contentDescription = L10n.tr("右键"),
                                    onClick = sendRightClick,
                                )
                                val keyboardHudActive = inputPanel == RemoteDesktopInputPanel.PcKeyboard ||
                                    inputPanel == RemoteDesktopInputPanel.SystemIme ||
                                    imeActive
                                ImmersiveHudIconButton(
                                    icon = if (keyboardHudActive) Icons.Rounded.KeyboardHide else Icons.Rounded.Keyboard,
                                    contentDescription = L10n.tr("键盘"),
                                    active = keyboardHudActive,
                                    onClick = toggleKeyboardPanel,
                                )
                                ImmersiveHudIconButton(
                                    icon = Icons.Rounded.GridView,
                                    contentDescription = L10n.tr("组合键"),
                                    active = inputPanel == RemoteDesktopInputPanel.Shortcuts,
                                    onClick = toggleShortcutsPanel,
                                )
                                ImmersiveHudIconButton(
                                    icon = if (gestureGuideOpen) OrbisSymbols.Close else Icons.Rounded.HelpOutline,
                                    contentDescription = L10n.tr("手势说明"),
                                    active = gestureGuideOpen,
                                    onClick = { gestureGuideOpen = !gestureGuideOpen },
                                )
                            }
                            ImmersiveHudIconButton(
                                icon = Icons.Rounded.FullscreenExit,
                                contentDescription = L10n.tr("退出全屏"),
                                onClick = toggleImmersive,
                            )
                            ImmersiveHudIconButton(
                                icon = Icons.Rounded.KeyboardArrowUp,
                                contentDescription = L10n.tr("收起工具栏"),
                                onClick = { hudVisible = false },
                            )
                        }
                    } else {
                        Box(
                            modifier = Modifier
                                .sizeIn(minWidth = 64.dp, minHeight = RemoteUi.TouchTarget)
                                .clickable(role = Role.Button) { hudVisible = true }
                                .semantics { contentDescription = L10n.tr("显示工具栏") },
                            contentAlignment = Alignment.Center,
                        ) {
                            Row(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(RemoteDesktopTokens.HudGrabberFill)
                                    .border(1.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                                    .padding(horizontal = 14.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                NeumorphStatusDot(if (ui.streaming) palette.success else palette.warning, false)
                                Box(
                                    Modifier
                                        .size(width = 24.dp, height = 3.dp)
                                        .clip(CircleShape)
                                        .background(Color.White.copy(alpha = 0.65f)),
                                )
                            }
                        }
                    }
                }
            }

            // Persistent top-level floating quick actions (Keyboard + Chat Mini-Window)
            // Always accessible regardless of top HUD auto-hide state.
            if (!panelOpen && connected && supported) {
                Row(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .navigationBarsPadding()
                        .displayCutoutPadding()
                        .padding(end = 12.dp, bottom = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (onSendChatMessage != null) {
                        Box(
                            modifier = Modifier
                                .size(44.dp)
                                .clip(CircleShape)
                                .background(
                                    if (miniChatOpen) MaterialTheme.colorScheme.primary.copy(alpha = 0.92f)
                                    else RemoteDesktopTokens.HudGlassFill,
                                )
                                .border(
                                    1.dp,
                                    if (miniChatOpen) MaterialTheme.colorScheme.primary
                                    else RemoteDesktopTokens.HudGlassBorder,
                                    CircleShape,
                                )
                                .clickable(role = Role.Button) {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    miniChatOpen = !miniChatOpen
                                }
                                .testTag("remote-desktop-fab-chat")
                                .semantics { contentDescription = if (miniChatOpen) L10n.tr("收起聊天小窗") else L10n.tr("打开聊天小窗") },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = if (miniChatIsBot) Icons.Rounded.AutoAwesome else Icons.Rounded.ChatBubbleOutline,
                                contentDescription = null,
                                tint = if (miniChatOpen) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDark,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                    if (ui.controlEnabled) {
                        Box(
                            modifier = Modifier
                                .size(44.dp)
                                .clip(CircleShape)
                                .background(RemoteDesktopTokens.HudGlassFill)
                                .border(1.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                                .clickable(role = Role.Button) {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    selectInputPanel(RemoteDesktopInputPanel.SystemIme)
                                }
                                .testTag("remote-desktop-fab-keyboard")
                                .semantics { contentDescription = L10n.tr("打开键盘") },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Keyboard,
                                contentDescription = null,
                                tint = RemoteDesktopTokens.HudOnDark,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }
            }

            if (miniChatOpen && onSendChatMessage != null) {
                RemoteDesktopMiniChatWindow(
                    state = state,
                    isBotMode = miniChatIsBot,
                    onSwitchMode = { wantBot ->
                        miniChatIsBot = wantBot
                        val targetId = resolveMiniChatRuntimeId(state, wantBot)
                        if (targetId != null) {
                            onSelectChatRuntime?.invoke(targetId)
                        }
                    },
                    onSendMessage = { text ->
                        val targetId = resolveMiniChatRuntimeId(state, miniChatIsBot)
                        if (targetId != null && state.selectedRuntimeId != targetId) {
                            onSelectChatRuntime?.invoke(targetId)
                        }
                        onSendChatMessage(text)
                    },
                    onClose = { miniChatOpen = false },
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .statusBarsPadding()
                        .displayCutoutPadding()
                        .padding(top = 56.dp, start = 12.dp),
                )
            }

            if (ui.controlEnabled && panelOpen && connected && supported) {
                val effectivePanel = if (inputPanel == RemoteDesktopInputPanel.None && imeActive) {
                    RemoteDesktopInputPanel.SystemIme
                } else {
                    inputPanel
                }
                val isImeOnlyBar = effectivePanel == RemoteDesktopInputPanel.SystemIme
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .then(if (isImeOnlyBar) Modifier.imePadding() else Modifier.navigationBarsPadding())
                        .displayCutoutPadding()
                        .padding(horizontal = 8.dp, vertical = 4.dp)
                        .clip(RoundedCornerShape(16.dp))
                        .background(RemoteDesktopTokens.HudDockFill)
                        .border(1.dp, RemoteDesktopTokens.HudGlassBorder, RoundedCornerShape(16.dp)),
                ) {
                    RemoteDesktopControlDock(
                        ui = ui,
                        isMacHost = isMacHost,
                        inputPanel = effectivePanel,
                        imeActive = imeActive,
                        wheelModeLocked = wheelModeLocked,
                        isCompactHeight = true,
                        darkGlass = true,
                        onSelectInputPanel = selectInputPanel,
                        onToggleKeyboard = toggleKeyboardPanel,
                        onToggleShortcuts = toggleShortcutsPanel,
                        onToggleDragLock = toggleDragLock,
                        onToggleWheelMode = toggleWheelMode,
                        onRightClick = sendRightClick,
                        onToggleLandscape = toggleImmersive,
                        onOpenClipboard = { clipboardSheetOpen = true },
                        onSelectPointerMode = { mode ->
                            wheelModeLocked = false
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.setPointerMode(mode)
                        },
                        onToggleModifier = { mod ->
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.toggleStickyModifier(mod)
                        },
                        onLockModifier = { mod ->
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            controller?.toggleLockModifier(mod)
                        },
                        onClearModifiers = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.clearAllModifiers()
                        },
                        onPressKey = { key, extraMods, consumeSticky ->
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.sendKeyPress(key, extraMods, consumeSticky)
                        },
                        onTriggerShortcut = { shortcut ->
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.sendShortcut(shortcut)
                        },
                    )
                }
            }
        }
    } else {
        Scaffold(
            containerColor = MaterialTheme.colorScheme.surface,
            topBar = {
                RemoteDesktopTopBar(
                    hostName = state.hostName ?: L10n.tr("电脑"),
                    activeDisplay = activeDisplay,
                    displayCount = displays.size,
                    badgeText = pathLabel,
                    streaming = ui.streaming,
                    connecting = ui.connecting,
                    connected = connected && supported,
                    controlEnabled = ui.controlEnabled,
                    audioEnabled = ui.audioEnabled,
                    onBack = leaveRemoteDesktop,
                    onOpenSettings = { settingsSheetOpen = true },
                    onToggleControl = toggleControl,
                    onToggleAudio = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        controller?.toggleAudio()
                    },
                    onToggleFullscreen = toggleImmersive,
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
                            isDirectPath = ui.isUdpTransport || state.path == "lan",
                            remoteCursor = remoteCursor,
                            jpegBitmap = jpegBitmap,
                            controller = controller,
                            isImmersive = false,
                            isMacHost = isMacHost,
                            wheelModeLocked = wheelModeLocked,
                            onReleaseWheelMode = { wheelModeLocked = false },
                            composingPreview = composingPreview,
                            gestureGuideOpen = gestureGuideOpen,
                            onToggleGestureGuide = { gestureGuideOpen = !gestureGuideOpen },
                        )
                    }
                }

                AnimatedVisibility(
                    visible = ui.controlEnabled && connected && supported,
                    enter = fadeIn(tween(InteractionMotion.duration(200))) + expandVertically(tween(InteractionMotion.duration(220))),
                    exit = fadeOut(tween(InteractionMotion.duration(180))) + shrinkVertically(tween(InteractionMotion.duration(200))),
                ) {
                    RemoteDesktopControlDock(
                        ui = ui,
                        isMacHost = isMacHost,
                        inputPanel = if (inputPanel == RemoteDesktopInputPanel.None && imeActive) {
                            RemoteDesktopInputPanel.SystemIme
                        } else {
                            inputPanel
                        },
                        imeActive = imeActive,
                        wheelModeLocked = wheelModeLocked,
                        isCompactHeight = false,
                        onSelectInputPanel = selectInputPanel,
                        onToggleKeyboard = toggleKeyboardPanel,
                        onToggleShortcuts = toggleShortcutsPanel,
                        onToggleDragLock = toggleDragLock,
                        onToggleWheelMode = toggleWheelMode,
                        onRightClick = sendRightClick,
                        onToggleLandscape = toggleImmersive,
                        onOpenClipboard = { clipboardSheetOpen = true },
                        onSelectPointerMode = { mode ->
                            wheelModeLocked = false
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.setPointerMode(mode)
                        },
                        onToggleModifier = { mod ->
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.toggleStickyModifier(mod)
                        },
                        onLockModifier = { mod ->
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            controller?.toggleLockModifier(mod)
                        },
                        onClearModifiers = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.clearAllModifiers()
                        },
                        onPressKey = { key, extraMods, consumeSticky ->
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.sendKeyPress(key, extraMods, consumeSticky)
                        },
                        onTriggerShortcut = { shortcut ->
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            controller?.sendShortcut(shortcut)
                        },
                    )
                }
            }
        }
    }

    if (settingsSheetOpen) {
        OrbisChoiceSheet(
            title = L10n.tr("远程桌面设置"),
            onDismiss = { settingsSheetOpen = false },
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (displays.isNotEmpty()) {
                    Text(
                        L10n.tr("选择显示器"),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    displays.forEachIndexed { index, disp ->
                        val resolution = "${disp.width}×${disp.height}"
                        val subtitle = if (disp.isPrimary) "$resolution (${L10n.tr("主屏幕")})" else resolution
                        ChoiceRow(
                            title = "${index + 1} ${disp.name}",
                            sub = subtitle,
                            selected = disp.id == activeDisplay?.id,
                            tag = "remote-desktop-display-${disp.id}",
                            dismissOnSelect = false,
                        ) {
                            controller?.selectDisplay(disp.id)
                        }
                    }
                }

                Text(
                    L10n.tr("画质档位"),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    listOf(
                        RemoteDesktopQualityPreset.Auto to L10n.tr("自动"),
                        RemoteDesktopQualityPreset.Sharp to L10n.tr("清晰"),
                        RemoteDesktopQualityPreset.Fluency to L10n.tr("流畅"),
                    ).forEach { (preset, title) ->
                        val selected = ui.quality == preset
                        NeumorphSurface(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = RemoteUi.TouchTarget)
                                .semantics { this.selected = selected }
                                .testTag("remote-desktop-quality-${preset.wireValue}"),
                            shape = RoundedCornerShape(13.dp),
                            style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            shadowScale = 0.4f,
                            onClick = { controller?.selectQuality(preset) },
                        ) {
                            Box(
                                modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    title,
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }

                Text(
                    L10n.tr("传输方式"),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                NeumorphSurface(
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Pressed,
                    shadowScale = 0.4f,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            badgeText,
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = MaterialTheme.colorScheme.onSurface,
                        )
                        NeumorphActionButton(
                            text = L10n.tr("重新连接"),
                            icon = OrbisSymbols.Refresh,
                            enabled = connected && supported,
                            modifier = Modifier.testTag("remote-desktop-settings-reconnect"),
                            onClick = {
                                settingsSheetOpen = false
                                controller?.startOrResumeSession()
                            },
                        )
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
}

@Composable
private fun ImmersiveHudIconButton(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    contentDescription: String,
    active: Boolean = false,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .sizeIn(minWidth = RemoteUi.TouchTarget, minHeight = RemoteUi.TouchTarget)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics {
                this.contentDescription = contentDescription
                if (active) this.selected = true
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(CircleShape)
                .background(if (active) MaterialTheme.colorScheme.primary else RemoteDesktopTokens.HudButtonFill),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = null,
                tint = if (active) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDark,
                modifier = Modifier.size(16.dp),
            )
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
    audioEnabled: Boolean,
    onBack: () -> Unit,
    onOpenSettings: () -> Unit,
    onToggleControl: () -> Unit,
    onToggleAudio: () -> Unit,
    onToggleFullscreen: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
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

        // Unified Host / Display & Live Transport Pill
        Box(
            modifier = Modifier
                .weight(1f)
                .heightIn(min = RemoteUi.TouchTarget)
                .testTag("remote-desktop-display-pill")
                .semantics(mergeDescendants = true) {
                    contentDescription = "${L10n.tr("远程桌面设置")} $displayLabel $badgeText"
                }
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    role = Role.Button,
                    onClick = onOpenSettings,
                ),
            contentAlignment = Alignment.CenterStart,
        ) {
            NeumorphSurface(
                shape = CircleShape,
                shadowScale = 0.4f,
            ) {
                val dotColor = when {
                    !connected -> palette.danger
                    streaming -> palette.success
                    else -> palette.warning
                }
                Row(
                    modifier = Modifier
                        .heightIn(min = 38.dp)
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    NeumorphStatusDot(dotColor, connecting && connected)
                    Text(
                        displayLabel,
                        modifier = Modifier.weight(1f, fill = false),
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        badgeText,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        softWrap = false,
                        modifier = Modifier.testTag("remote-desktop-transport-badge"),
                    )
                    Icon(
                        OrbisSymbols.KeyboardArrowDown,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(16.dp),
                    )
                }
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

        NeumorphIconButton(
            onClick = onToggleAudio,
            icon = if (audioEnabled) Icons.AutoMirrored.Rounded.VolumeUp else Icons.AutoMirrored.Rounded.VolumeOff,
            contentDescription = if (audioEnabled) L10n.tr("静音电脑声音") else L10n.tr("开启电脑声音"),
            compact = true,
            modifier = Modifier.testTag("remote-desktop-audio-button"),
        )

        NeumorphIconButton(
            onClick = onToggleFullscreen,
            icon = Icons.Rounded.Fullscreen,
            contentDescription = L10n.tr("全屏"),
            compact = true,
            modifier = Modifier.testTag("remote-desktop-fullscreen-button"),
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
            .semantics(mergeDescendants = true) {
                selected = active
                stateDescription = text
            }
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                enabled = enabled,
                role = Role.Switch,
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
    isDirectPath: Boolean = false,
    remoteCursor: RemoteDesktopCursorStateUi?,
    jpegBitmap: androidx.compose.ui.graphics.ImageBitmap?,
    controller: RemoteDesktopController?,
    isImmersive: Boolean,
    isMacHost: Boolean = false,
    wheelModeLocked: Boolean = false,
    onReleaseWheelMode: () -> Unit = {},
    composingPreview: String = "",
    gestureGuideOpen: Boolean,
    onToggleGestureGuide: () -> Unit,
) {
    val density = LocalDensity.current
    val haptic = LocalHapticFeedback.current
    val viewportScope = rememberCoroutineScope()

    var viewportSize by remember { mutableStateOf(IntSize.Zero) }
    var zoomScale by remember(ui.selectedDisplayId) { mutableFloatStateOf(1f) }
    var panX by remember(ui.selectedDisplayId) { mutableFloatStateOf(0f) }
    var panY by remember(ui.selectedDisplayId) { mutableFloatStateOf(0f) }
    var isGestureDragging by remember { mutableStateOf(false) }
    var scrollFlingJob by remember { mutableStateOf<Job?>(null) }

    DisposableEffect(Unit) {
        onDispose { scrollFlingJob?.cancel() }
    }

    var localNormX by remember(controller) { mutableFloatStateOf(controller?.localCursorNormX ?: 500f) }
    var localNormY by remember(controller) { mutableFloatStateOf(controller?.localCursorNormY ?: 500f) }
    var cursorShape by remember { mutableStateOf("arrow") }
    var cursorVisible by remember { mutableStateOf(true) }
    var lastLocalPointerMs by remember { mutableLongStateOf(0L) }

    // Sync local cursor with Host cursor updates only when user is not actively moving/clicking locally.
    LaunchedEffect(remoteCursor, ui.activeDisplay?.id) {
        val c = remoteCursor ?: return@LaunchedEffect
        if (!cursorMatchesActiveDisplay(c, ui.activeDisplay?.id)) return@LaunchedEffect
        cursorShape = c.shape
        cursorVisible = c.visible
        val allowPositionSync = lastLocalPointerMs == 0L ||
            (SystemClock.uptimeMillis() - lastLocalPointerMs > REMOTE_DESKTOP_CURSOR_ECHO_SUPPRESS_MS &&
                (controller?.shouldAcceptRemoteCursorPosition() ?: true))
        if (allowPositionSync) {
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
    val currentIsMacHost by rememberUpdatedState(isMacHost)
    val currentWheelModeLocked by rememberUpdatedState(wheelModeLocked)
    val currentOnReleaseWheelMode by rememberUpdatedState(onReleaseWheelMode)
    val doubleTapRadiusPx = with(density) { 36.dp.toPx() }
    val trackpadMoveSlopPx = with(density) { 4.5.dp.toPx() }
    val pinchSlopPx = with(density) { 14.dp.toPx() }
    val scrollLatchPx = with(density) { 7.dp.toPx() }
    val oneWheelNotchPx = with(density) { 18.dp.toPx() }.coerceAtLeast(1f)
    val minFlingSpeedPxPerMs = with(density) { 0.38.dp.toPx() }
    val cursorFollowMarginPx = with(density) { 48.dp.toPx() }
    val edgeDragZonePx = with(density) { 42.dp.toPx() }
    val edgeDragMaxStepPx = with(density) { 11.dp.toPx() }
    var directDragTouchPos by remember { mutableStateOf<Offset?>(null) }

    val followCursorIfZoomed: (Float, Float) -> Unit = { nx, ny ->
        val sz = currentViewportSize
        if (zoomScale > 1.001f && sz.width > 0 && sz.height > 0) {
            val nextPan = followDesktopPanToCursor(
                normX = nx,
                normY = ny,
                panX = panX,
                panY = panY,
                viewportWidth = sz.width.toFloat(),
                viewportHeight = sz.height.toFloat(),
                fitRect = currentFitRect,
                scale = zoomScale,
                edgeMarginPx = cursorFollowMarginPx,
            )
            panX = nextPan.first
            panY = nextPan.second
        }
    }

    LaunchedEffect(directDragTouchPos != null, zoomScale > 1.02f, ui.controlEnabled, ui.pointerMode) {
        if (!ui.controlEnabled || ui.pointerMode != RemoteDesktopPointerMode.DirectTouch || zoomScale <= 1.02f) {
            return@LaunchedEffect
        }
        while (isActive) {
            val touch = directDragTouchPos ?: break
            val sz = currentViewportSize
            if (sz.width > 0 && sz.height > 0) {
                val step = stepDirectTouchEdgeAutoPan(
                    touchX = touch.x,
                    touchY = touch.y,
                    panX = panX,
                    panY = panY,
                    viewportWidth = sz.width.toFloat(),
                    viewportHeight = sz.height.toFloat(),
                    fitRect = currentFitRect,
                    scale = zoomScale,
                    edgeZonePx = edgeDragZonePx,
                    maxStepPx = edgeDragMaxStepPx,
                )
                if (step.moved) {
                    panX = step.panX
                    panY = step.panY
                    localNormX = step.normX
                    localNormY = step.normY
                    lastLocalPointerMs = SystemClock.uptimeMillis()
                    currentController?.queueMouseMove(
                        displayId = currentUi.activeDisplay?.id,
                        normX = step.normX,
                        normY = step.normY,
                    )
                }
            }
            delay(16L)
        }
    }

    val startScrollInertia: (
        displayId: String?,
        anchorNormX: Float,
        anchorNormY: Float,
        velX: Float,
        velY: Float,
        gainX: Double,
        gainY: Double,
    ) -> Unit = { displayId, anchorNormX, anchorNormY, velX, velY, gainX, gainY ->
        scrollFlingJob?.cancel()
        if (hypot(velX, velY) >= minFlingSpeedPxPerMs) {
            scrollFlingJob = viewportScope.launch {
                var vx = velX
                var vy = velY
                var remX = 0.0
                var remY = 0.0
                while (isActive && hypot(vx, vy) >= minFlingSpeedPxPerMs * 0.16f && currentUi.controlEnabled) {
                    delay(16L)
                    remX += vx * 16.0 * gainX
                    remY += vy * 16.0 * gainY
                    val sendX = remX.roundToInt()
                    val sendY = remY.roundToInt()
                    if (sendX != 0 || sendY != 0) {
                        remX -= sendX
                        remY -= sendY
                        currentController?.sendInputEvents(
                            listOf(
                                RemoteDesktopInputEvent.Mouse(
                                    action = "scroll",
                                    displayId = displayId,
                                    normX = anchorNormX.toDouble(),
                                    normY = anchorNormY.toDouble(),
                                    scrollX = sendX.toDouble(),
                                    scrollY = sendY.toDouble(),
                                ),
                            ),
                        )
                    }
                    vx *= 0.88f
                    vy *= 0.88f
                }
            }
        }
    }

    val updateLocalPointer: (Float, Float) -> Unit = { nx, ny ->
        val clampedX = nx.coerceIn(0f, 1000f)
        val clampedY = ny.coerceIn(0f, 1000f)
        localNormX = clampedX
        localNormY = clampedY
        lastLocalPointerMs = SystemClock.uptimeMillis()
        currentController?.noteLocalCursorActivity(clampedX, clampedY)
    }

    val viewportShape = if (isImmersive) RoundedCornerShape(0.dp) else RoundedCornerShape(20.dp)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .clip(viewportShape)
            .background(Color(0xFF101318))
            .then(
                if (isImmersive) Modifier
                else Modifier.border(1.dp, LocalOrbisPalette.current.hairline.copy(alpha = 0.5f), viewportShape),
            )
            .clipToBounds()
            .contentOwnsHorizontalDrag(enabled = true)
            .onSizeChanged { nextSize ->
                viewportSize = nextSize
                val nextFit = computeFittedDesktopRect(
                    nextSize.width.toFloat().coerceAtLeast(1f),
                    nextSize.height.toFloat().coerceAtLeast(1f),
                    currentUi.effectiveWidth,
                    currentUi.effectiveHeight,
                )
                val clamped = clampDesktopPan(
                    panX = panX,
                    panY = panY,
                    viewportWidth = nextSize.width.toFloat(),
                    viewportHeight = nextSize.height.toFloat(),
                    fitRect = nextFit,
                    scale = zoomScale,
                )
                if (currentUi.controlEnabled && zoomScale > 1.001f && nextSize.width > 0 && nextSize.height > 0) {
                    val followed = followDesktopPanToCursor(
                        normX = localNormX,
                        normY = localNormY,
                        panX = clamped.first,
                        panY = clamped.second,
                        viewportWidth = nextSize.width.toFloat(),
                        viewportHeight = nextSize.height.toFloat(),
                        fitRect = nextFit,
                        scale = zoomScale,
                        edgeMarginPx = cursorFollowMarginPx,
                    )
                    panX = followed.first
                    panY = followed.second
                } else {
                    panX = clamped.first
                    panY = clamped.second
                }
            }
            .pointerInput(Unit) {
                var lastSingleTapUpMs = 0L
                var lastSingleTapPos = Offset.Zero

                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    scrollFlingJob?.cancel()
                    scrollFlingJob = null
                    val downTimeMs = SystemClock.uptimeMillis()
                    val startPos = down.position
                    val initialUi = currentUi
                    val isSecondTapCandidate = !initialUi.dragLocked &&
                        !currentWheelModeLocked &&
                        (downTimeMs - lastSingleTapUpMs) <= 380L &&
                        hypot(startPos.x - lastSingleTapPos.x, startPos.y - lastSingleTapPos.y) <= doubleTapRadiusPx

                    val touchSlop = viewConfiguration.touchSlop
                    val vw = currentViewportSize.width.toFloat().coerceAtLeast(1f)
                    val vh = currentViewportSize.height.toFloat().coerceAtLeast(1f)
                    val wheelGainY = (if (currentIsMacHost) 36.0 else 120.0) / oneWheelNotchPx
                    val wheelGainX = (if (currentIsMacHost) 36.0 else -120.0) / oneWheelNotchPx

                    // Dedicated 1-finger Wheel Scroll mode ("滚轮" toggle) for effortless one-handed scrolling
                    if (currentWheelModeLocked && initialUi.controlEnabled && currentController != null) {
                        lastSingleTapUpMs = 0L
                        val activeCtrl = currentController!!
                        val displayId = initialUi.activeDisplay?.id
                        val (anchorX, anchorY) = if (initialUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                            mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, currentFitRect, zoomScale, panX, panY)
                        } else {
                            localNormX to localNormY
                        }
                        var pendingScrollX = 0.0
                        var pendingScrollY = 0.0
                        var lastScrollSentMs = 0L
                        var lastSampleMs = downTimeMs
                        var velX = 0f
                        var velY = 0f
                        var moved = false

                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) break
                            if (pressed.size >= 2) {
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
                            if (!moved && hypot(change.position.x - startPos.x, change.position.y - startPos.y) < trackpadMoveSlopPx) {
                                continue
                            }
                            moved = true
                            val now = SystemClock.uptimeMillis()
                            val dt = (now - lastSampleMs).coerceIn(1L, 80L).toFloat()
                            lastSampleMs = now
                            val instVx = delta.x / dt
                            val instVy = delta.y / dt
                            velX = if (velX == 0f) instVx else (velX * 0.45f + instVx * 0.55f)
                            velY = if (velY == 0f) instVy else (velY * 0.45f + instVy * 0.55f)

                            pendingScrollX += delta.x * wheelGainX
                            pendingScrollY += delta.y * wheelGainY
                            if (now - lastScrollSentMs >= 16L) {
                                val sendX = pendingScrollX.roundToInt()
                                val sendY = pendingScrollY.roundToInt()
                                if (sendX != 0 || sendY != 0) {
                                    pendingScrollX -= sendX
                                    pendingScrollY -= sendY
                                    activeCtrl.sendInputEvents(
                                        listOf(
                                            RemoteDesktopInputEvent.Mouse(
                                                action = "scroll",
                                                displayId = displayId,
                                                normX = anchorX.toDouble(),
                                                normY = anchorY.toDouble(),
                                                scrollX = sendX.toDouble(),
                                                scrollY = sendY.toDouble(),
                                            ),
                                        ),
                                    )
                                    lastScrollSentMs = now
                                }
                            }
                        }

                        if (moved) {
                            val tailX = pendingScrollX.roundToInt()
                            val tailY = pendingScrollY.roundToInt()
                            if (tailX != 0 || tailY != 0) {
                                activeCtrl.sendInputEvents(
                                    listOf(
                                        RemoteDesktopInputEvent.Mouse(
                                            action = "scroll",
                                            displayId = displayId,
                                            normX = anchorX.toDouble(),
                                            normY = anchorY.toDouble(),
                                            scrollX = tailX.toDouble(),
                                            scrollY = tailY.toDouble(),
                                        ),
                                    ),
                                )
                            }
                            if (SystemClock.uptimeMillis() - lastSampleMs <= 65L) {
                                startScrollInertia(displayId, anchorX, anchorY, velX, velY, wheelGainX, wheelGainY)
                            }
                        }
                        return@awaitEachGesture
                    }

                    val preMoveSlop = if (
                        initialUi.controlEnabled &&
                        (initialUi.pointerMode == RemoteDesktopPointerMode.Trackpad || isSecondTapCandidate || initialUi.dragLocked)
                    ) {
                        minOf(touchSlop, trackpadMoveSlopPx)
                    } else {
                        touchSlop
                    }
                    var multiTouch = false
                    var movedPastSlop = false
                    var upBeforeMove = false
                    var holdDragArmed = false
                    var rightClickArmed = false
                    var initialMoveDelta = Offset.Zero
                    var initialMovePosition = startPos

                    // Stage 1 (260ms): distinguish quick tap / immediate cursor glide / multi-touch vs press-hold-drag
                    val stage1Done = withTimeoutOrNull(260L) {
                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) {
                                upBeforeMove = true
                                break
                            }
                            if (pressed.size >= 2) {
                                multiTouch = true
                                break
                            }
                            val p = pressed.first()
                            val dx = p.position.x - startPos.x
                            val dy = p.position.y - startPos.y
                            if (hypot(dx, dy) > preMoveSlop) {
                                movedPastSlop = true
                                initialMoveDelta = Offset(dx, dy)
                                initialMovePosition = p.position
                                p.consume()
                                break
                            }
                        }
                        Unit
                    }

                    // Stage 2: finger held stationary >= 260ms -> arm Left-Button Drag on slide, or Right-Click on stationary lift >= 480ms
                    if (stage1Done == null && !isSecondTapCandidate && !initialUi.dragLocked) {
                        if (currentUi.controlEnabled && currentController != null) {
                            holdDragArmed = true
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        }
                        val stage2Done = withTimeoutOrNull(220L) {
                            while (true) {
                                val event = awaitPointerEvent()
                                val pressed = event.changes.filter { it.pressed }
                                if (pressed.isEmpty()) {
                                    upBeforeMove = true
                                    break
                                }
                                if (pressed.size >= 2) {
                                    multiTouch = true
                                    break
                                }
                                val p = pressed.first()
                                val dx = p.position.x - startPos.x
                                val dy = p.position.y - startPos.y
                                if (hypot(dx, dy) > preMoveSlop) {
                                    movedPastSlop = true
                                    initialMoveDelta = Offset(dx, dy)
                                    initialMovePosition = p.position
                                    p.consume()
                                    break
                                }
                            }
                            Unit
                        }
                        if (stage2Done == null) {
                            if (currentUi.controlEnabled && currentController != null) {
                                rightClickArmed = true
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            }
                            while (true) {
                                val event = awaitPointerEvent()
                                val pressed = event.changes.filter { it.pressed }
                                if (pressed.isEmpty()) {
                                    upBeforeMove = true
                                    break
                                }
                                if (pressed.size >= 2) {
                                    multiTouch = true
                                    break
                                }
                                val p = pressed.first()
                                val dx = p.position.x - startPos.x
                                val dy = p.position.y - startPos.y
                                if (hypot(dx, dy) > preMoveSlop) {
                                    movedPastSlop = true
                                    initialMoveDelta = Offset(dx, dy)
                                    initialMovePosition = p.position
                                    p.consume()
                                    break
                                }
                            }
                        }
                    }

                    val snapshotUi = currentUi
                    val activeCtrl = currentController
                    val rect = currentFitRect
                    val displayId = snapshotUi.activeDisplay?.id
                    val stickyMods = snapshotUi.stickyModifiers.map { it.wireName }

                    // Case 1: Stationary single-finger lift (quick tap, double-tap, drag-lock release, or >= 480ms stationary right-click)
                    if (upBeforeMove && !multiTouch && !movedPastSlop) {
                        if (snapshotUi.controlEnabled && activeCtrl != null) {
                            if (snapshotUi.dragLocked) {
                                lastSingleTapUpMs = 0L
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                activeCtrl.setDragLocked(false, displayId)
                                return@awaitEachGesture
                            }
                            val (tx, ty) = if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                                mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, rect, zoomScale, panX, panY).also {
                                    updateLocalPointer(it.first, it.second)
                                }
                            } else {
                                updateLocalPointer(localNormX, localNormY)
                                localNormX to localNormY
                            }
                            if (rightClickArmed) {
                                lastSingleTapUpMs = 0L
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
                            } else if (isSecondTapCandidate) {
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

                    // Case 2: Multi-touch (2-finger tap = right click, pinch = zoom/pan, parallel 2-finger drag = inertial wheel scroll)
                    if (multiTouch) {
                        lastSingleTapUpMs = 0L
                        val multiStartMs = SystemClock.uptimeMillis()
                        var multiMoved = false
                        var initialSpanPx = -1f
                        var cumulativePanDist = 0f
                        var pinchLatched = !snapshotUi.controlEnabled
                        var scrollLatched = false
                        var lastScrollSentMs = 0L
                        var lastSampleMs = multiStartMs
                        var velX = 0f
                        var velY = 0f
                        var pendingScrollX = 0.0
                        var pendingScrollY = 0.0
                        var anchorNormX = localNormX
                        var anchorNormY = localNormY

                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) break
                            if (pressed.size >= 2) {
                                val p0 = pressed[0].position
                                val p1 = pressed[1].position
                                val spanPx = hypot(p0.x - p1.x, p0.y - p1.y)
                                if (initialSpanPx < 0f) {
                                    initialSpanPx = spanPx
                                    val c0 = event.calculateCentroid(useCurrent = true)
                                    if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                                        val mapped = mapViewportPointToNormalized(c0.x, c0.y, vw, vh, currentFitRect, zoomScale, panX, panY)
                                        anchorNormX = mapped.first
                                        anchorNormY = mapped.second
                                    } else {
                                        anchorNormX = localNormX
                                        anchorNormY = localNormY
                                    }
                                }
                                val spanDeltaPx = abs(spanPx - initialSpanPx)
                                val zoomChange = event.calculateZoom()
                                val panChange = event.calculatePan()
                                val centroid = event.calculateCentroid(useCurrent = true)
                                cumulativePanDist += hypot(panChange.x, panChange.y)

                                if (!pinchLatched && !scrollLatched) {
                                    if (spanDeltaPx > pinchSlopPx && spanDeltaPx > cumulativePanDist * 0.85f) {
                                        pinchLatched = true
                                        multiMoved = true
                                    } else if (cumulativePanDist > scrollLatchPx && cumulativePanDist >= spanDeltaPx * 1.1f) {
                                        scrollLatched = true
                                        multiMoved = true
                                    }
                                }
                                if (cumulativePanDist > touchSlop || spanDeltaPx > pinchSlopPx) {
                                    multiMoved = true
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
                                } else if (scrollLatched && snapshotUi.controlEnabled && activeCtrl != null) {
                                    val now = SystemClock.uptimeMillis()
                                    val dt = (now - lastSampleMs).coerceIn(1L, 80L).toFloat()
                                    lastSampleMs = now
                                    val instVx = panChange.x / dt
                                    val instVy = panChange.y / dt
                                    velX = if (velX == 0f) instVx else (velX * 0.45f + instVx * 0.55f)
                                    velY = if (velY == 0f) instVy else (velY * 0.45f + instVy * 0.55f)

                                    if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                                        val mapped = mapViewportPointToNormalized(centroid.x, centroid.y, vw, vh, currentFitRect, zoomScale, panX, panY)
                                        anchorNormX = mapped.first
                                        anchorNormY = mapped.second
                                    } else {
                                        anchorNormX = localNormX
                                        anchorNormY = localNormY
                                    }

                                    pendingScrollX += panChange.x * wheelGainX
                                    pendingScrollY += panChange.y * wheelGainY
                                    if (now - lastScrollSentMs >= 16L) {
                                        val sendX = pendingScrollX.roundToInt()
                                        val sendY = pendingScrollY.roundToInt()
                                        if (sendX != 0 || sendY != 0) {
                                            pendingScrollX -= sendX
                                            pendingScrollY -= sendY
                                            activeCtrl.sendInputEvents(
                                                listOf(
                                                    RemoteDesktopInputEvent.Mouse(
                                                        action = "scroll",
                                                        displayId = displayId,
                                                        normX = anchorNormX.toDouble(),
                                                        normY = anchorNormY.toDouble(),
                                                        scrollX = sendX.toDouble(),
                                                        scrollY = sendY.toDouble(),
                                                    ),
                                                ),
                                            )
                                            lastScrollSentMs = now
                                        }
                                    }
                                }
                                event.changes.forEach { it.consume() }
                            }
                        }

                        if (scrollLatched && snapshotUi.controlEnabled && activeCtrl != null) {
                            val tailX = pendingScrollX.roundToInt()
                            val tailY = pendingScrollY.roundToInt()
                            if (tailX != 0 || tailY != 0) {
                                activeCtrl.sendInputEvents(
                                    listOf(
                                        RemoteDesktopInputEvent.Mouse(
                                            action = "scroll",
                                            displayId = displayId,
                                            normX = anchorNormX.toDouble(),
                                            normY = anchorNormY.toDouble(),
                                            scrollX = tailX.toDouble(),
                                            scrollY = tailY.toDouble(),
                                        ),
                                    ),
                                )
                            }
                            if (SystemClock.uptimeMillis() - lastSampleMs <= 65L) {
                                startScrollInertia(displayId, anchorNormX, anchorNormY, velX, velY, wheelGainX, wheelGainY)
                            }
                        } else if (!multiMoved && SystemClock.uptimeMillis() - multiStartMs <= 300L && snapshotUi.controlEnabled && activeCtrl != null) {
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

                    // Case 3: Single-finger move or Left-Button Drag (press-hold-drag, double-tap-drag, Drag Lock, or DirectTouch drag)
                    lastSingleTapUpMs = 0L
                    val isTransientRemoteDrag = snapshotUi.controlEnabled && activeCtrl != null && !snapshotUi.dragLocked && (
                        holdDragArmed ||
                            isSecondTapCandidate ||
                            (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && zoomScale <= 1.02f)
                        )
                    val isRemoteDragActive = isTransientRemoteDrag ||
                        (snapshotUi.controlEnabled && activeCtrl != null && snapshotUi.dragLocked)

                    if (isTransientRemoteDrag) {
                        isGestureDragging = true
                        val (downNormX, downNormY) = if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                            mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, rect, zoomScale, panX, panY).also {
                                updateLocalPointer(it.first, it.second)
                            }
                        } else {
                            updateLocalPointer(localNormX, localNormY)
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

                    // Apply the initial pre-slop movement immediately so small strokes never lose their first delta.
                    if (initialMoveDelta != Offset.Zero) {
                        if (!snapshotUi.controlEnabled || (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !isRemoteDragActive && zoomScale > 1.02f)) {
                            val clamped = clampDesktopPan(panX + initialMoveDelta.x, panY + initialMoveDelta.y, vw, vh, currentFitRect, zoomScale)
                            panX = clamped.first
                            panY = clamped.second
                        } else if (snapshotUi.pointerMode == RemoteDesktopPointerMode.Trackpad) {
                            val dispW = snapshotUi.activeDisplay?.width ?: snapshotUi.effectiveWidth
                            val dispH = snapshotUi.activeDisplay?.height ?: snapshotUi.effectiveHeight
                            val step = stepTrackpadCursor(
                                currentNormX = localNormX,
                                currentNormY = localNormY,
                                dragDxPx = initialMoveDelta.x,
                                dragDyPx = initialMoveDelta.y,
                                fitRect = currentFitRect,
                                scale = zoomScale,
                                displayLogicalWidth = dispW,
                                displayLogicalHeight = dispH,
                            )
                            updateLocalPointer(step.normX, step.normY)
                            followCursorIfZoomed(step.normX, step.normY)
                            activeCtrl?.queueMouseMove(
                                displayId = displayId,
                                normX = step.normX,
                                normY = step.normY,
                                deltaX = step.deltaX,
                                deltaY = step.deltaY,
                            )
                        } else if (isRemoteDragActive) {
                            directDragTouchPos = initialMovePosition
                            val (nx, ny) = mapViewportPointToNormalized(
                                initialMovePosition.x,
                                initialMovePosition.y,
                                vw,
                                vh,
                                currentFitRect,
                                zoomScale,
                                panX,
                                panY,
                            )
                            updateLocalPointer(nx, ny)
                            activeCtrl?.queueMouseMove(
                                displayId = displayId,
                                normX = nx,
                                normY = ny,
                            )
                        }
                    }

                    try {
                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) break

                            // Seamlessly upgrade to pinch-zoom if a 2nd finger joins when not actively holding a transient drag
                            if (pressed.size >= 2 && !isTransientRemoteDrag) {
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
                            val liveDragActive = isTransientRemoteDrag || (liveUi.controlEnabled && activeCtrl != null && liveUi.dragLocked)
                            if (!liveUi.controlEnabled || (liveUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !liveDragActive && zoomScale > 1.02f)) {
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
                                updateLocalPointer(step.normX, step.normY)
                                followCursorIfZoomed(step.normX, step.normY)
                                activeCtrl?.queueMouseMove(
                                    displayId = displayId,
                                    normX = step.normX,
                                    normY = step.normY,
                                    deltaX = step.deltaX,
                                    deltaY = step.deltaY,
                                )
                            } else if (liveDragActive) {
                                directDragTouchPos = change.position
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
                                updateLocalPointer(nx, ny)
                                activeCtrl?.queueMouseMove(
                                    displayId = displayId,
                                    normX = nx,
                                    normY = ny,
                                )
                            }
                        }
                    } finally {
                        directDragTouchPos = null
                        isGestureDragging = false
                        if (isTransientRemoteDrag) {
                            activeCtrl.flushPendingMouseMove()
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
                        } else {
                            activeCtrl?.flushPendingMouseMove()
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
            val activeDragging = ui.dragLocked || isGestureDragging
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
                    dragging = activeDragging,
                )
            }
        }

        // Subtle floating Pinyin/CJK composition preview or mode pill without taking over screen input
        val modeHint = when {
            composingPreview.isNotBlank() -> composingPreview
            ui.dragLocked -> L10n.tr("拖拽锁定中 · 滑动拖拽 / 轻点释放")
            wheelModeLocked -> L10n.tr("单指滚轮中 · 单指上下滑动滚动")
            else -> null
        }
        if (modeHint != null) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = if (isImmersive) 54.dp else 10.dp)
                    .clip(CircleShape)
                    .background(RemoteDesktopTokens.HudGlassFill)
                    .border(1.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                    .padding(horizontal = 12.dp, vertical = 5.dp)
                    .testTag("remote-desktop-mode-pill"),
            ) {
                Text(
                    modeHint,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = RemoteDesktopTokens.HudOnDark,
                    maxLines = 1,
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

        // Floating live telemetry badge (Option 2: 直连/中继 · resolution · 实测/目标 fps · latency)
        val routeLabel = if (isDirectPath) L10n.tr("直连") else L10n.tr("中继")
        val targetFps = ui.hostState?.targetFps ?: if (isDirectPath) 60 else 30
        val telemetryText = if (ui.streaming || ui.connecting) {
            formatRemoteDesktopTelemetryLabel(
                width = ui.effectiveWidth,
                height = ui.effectiveHeight,
                fps = ui.fps,
                rttMs = ui.rttMs,
                targetFps = targetFps,
                routeLabel = routeLabel,
            )
        } else {
            null
        }
        if (telemetryText != null) {
            val latencyDotColor = when {
                ui.rttMs == null -> Color.White.copy(alpha = 0.55f)
                ui.rttMs < 40 -> Color(0xFF4ADE80)
                ui.rttMs <= 100 -> Color(0xFFFBBF24)
                else -> Color(0xFFF87171)
            }
            Row(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(horizontal = 8.dp, vertical = 8.dp)
                    .clip(CircleShape)
                    .background(RemoteDesktopTokens.HudGlassFill.copy(alpha = 0.78f))
                    .border(0.75.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                    .padding(horizontal = 8.dp, vertical = 4.dp)
                    .testTag("remote-desktop-stats-pill"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(latencyDotColor),
                )
                Text(
                    telemetryText,
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Medium,
                        fontFeatureSettings = "tnum",
                    ),
                    color = RemoteDesktopTokens.HudOnDark.copy(alpha = 0.92f),
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }

        // Floating gesture guide button (when controlling in portrait)
        if (!isImmersive && ui.controlEnabled) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(4.dp)
                    .sizeIn(minWidth = RemoteUi.TouchTarget, minHeight = RemoteUi.TouchTarget)
                    .clickable(role = Role.Button, onClick = onToggleGestureGuide)
                    .semantics {
                        contentDescription = L10n.tr("手势说明")
                        selected = gestureGuideOpen
                    }
                    .testTag("remote-desktop-gesture-guide-toggle"),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(RemoteDesktopTokens.HudGlassFill)
                        .border(1.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (gestureGuideOpen) OrbisSymbols.Close else Icons.Rounded.HelpOutline,
                        contentDescription = null,
                        tint = RemoteDesktopTokens.HudOnDark,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }

        if (gestureGuideOpen) {
            Column(
                modifier = Modifier
                    .align(Alignment.Center)
                    .padding(16.dp)
                    .widthIn(max = 310.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(RemoteDesktopTokens.HudGuideFill)
                    .border(1.dp, RemoteDesktopTokens.HudGlassBorder, RoundedCornerShape(16.dp))
                    .clickable(onClick = onToggleGestureGuide)
                    .padding(14.dp)
                    .testTag("remote-desktop-gesture-guide"),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    L10n.tr("手势说明"),
                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = RemoteDesktopTokens.HudOnDark,
                )
                Text(L10n.tr("单指滑动移动光标，轻点左键"), style = MaterialTheme.typography.bodySmall, color = RemoteDesktopTokens.HudOnDarkMuted)
                Text(L10n.tr("按住滑动、双击滑动或点「拖拽」可拖拽窗口/框选"), style = MaterialTheme.typography.bodySmall, color = RemoteDesktopTokens.HudOnDarkMuted)
                Text(L10n.tr("双指滑动或点「滚轮」单指惯性滚动，捏合缩放"), style = MaterialTheme.typography.bodySmall, color = RemoteDesktopTokens.HudOnDarkMuted)
                Text(L10n.tr("放大后画面自动跟随光标移动"), style = MaterialTheme.typography.bodySmall, color = RemoteDesktopTokens.HudOnDarkMuted)
                Text(L10n.tr("双指轻点或原地长按抬起触发右键"), style = MaterialTheme.typography.bodySmall, color = RemoteDesktopTokens.HudOnDarkMuted)
                Text(L10n.tr("点「键盘」或「组合键」可使用电脑全键盘、组合快捷键与手机输入法（长按修饰键可锁定连按）"), style = MaterialTheme.typography.bodySmall, color = RemoteDesktopTokens.HudOnDarkMuted)
            }
        }

        // Floating zoom indicator pill (tap to reset to 1.0x)
        if (zoomScale > 1.02f) {
            val zoomLabel = String.format(Locale.US, "%.1f×", zoomScale)
            Box(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(4.dp)
                    .sizeIn(minWidth = RemoteUi.TouchTarget, minHeight = RemoteUi.TouchTarget)
                    .clickable(role = Role.Button) {
                        zoomScale = 1f
                        panX = 0f
                        panY = 0f
                    }
                    .semantics { contentDescription = "${L10n.tr("重置缩放")} $zoomLabel" }
                    .testTag("remote-desktop-zoom-reset"),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(RemoteDesktopTokens.HudGlassFill)
                        .border(1.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                ) {
                    Text(
                        zoomLabel,
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = RemoteDesktopTokens.HudOnDark,
                    )
                }
            }
        }
    }
}

private fun DrawScope.drawRemoteCursorGlyph(
    x: Float,
    y: Float,
    shape: String,
    dragging: Boolean = false,
) {
    val u = 1.dp.toPx()
    if (dragging) {
        drawCircle(
            color = Color(0x553B82F6),
            radius = 11f * u,
            center = Offset(x + 2f * u, y + 3f * u),
        )
        drawCircle(
            color = Color(0xCC60A5FA),
            radius = 11f * u,
            center = Offset(x + 2f * u, y + 3f * u),
            style = Stroke(width = 1.4f * u),
        )
    }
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
    inputPanel: RemoteDesktopInputPanel,
    imeActive: Boolean,
    wheelModeLocked: Boolean,
    isCompactHeight: Boolean,
    darkGlass: Boolean = false,
    onSelectInputPanel: (RemoteDesktopInputPanel) -> Unit,
    onToggleKeyboard: () -> Unit,
    onToggleShortcuts: () -> Unit,
    onToggleDragLock: () -> Unit,
    onToggleWheelMode: () -> Unit,
    onRightClick: () -> Unit,
    onToggleLandscape: () -> Unit,
    onOpenClipboard: () -> Unit,
    onSelectPointerMode: (RemoteDesktopPointerMode) -> Unit,
    onToggleModifier: (RemoteDesktopModifier) -> Unit,
    onLockModifier: (RemoteDesktopModifier) -> Unit,
    onClearModifiers: () -> Unit,
    onPressKey: (key: String, extraModifiers: List<RemoteDesktopModifier>, consumeSticky: Boolean) -> Unit,
    onTriggerShortcut: (RemoteDesktopShortcutItem) -> Unit,
) {
    val allShortcuts = remember(isMacHost) { remoteDesktopShortcuts(isMacHost) }
    val quickStripShortcuts = remember(allShortcuts) {
        val quickIds = listOf(
            "copy", "paste", "cut", "save", "undo", "redo", "select_all", "find",
            "switch_window", "close_tab", "task_manager", "force_quit", "show_desktop", "command_palette",
        )
        quickIds.mapNotNull { id -> allShortcuts.firstOrNull { it.id == id } }
    }
    val keyboardActive = inputPanel == RemoteDesktopInputPanel.PcKeyboard ||
        inputPanel == RemoteDesktopInputPanel.SystemIme ||
        imeActive

    val dockContent: @Composable () -> Unit = {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .testTag("remote-desktop-control-dock"),
            verticalArrangement = Arrangement.spacedBy(if (isCompactHeight) 5.dp else 7.dp),
        ) {
            if (!darkGlass) {
                // Mode & Tool Row (horizontally scrollable on narrow screens; Keyboard & Shortcuts placed upfront)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .contentOwnsHorizontalDrag(enabled = true)
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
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

                    KeyStripDivider(darkGlass = false)

                    DockToolButton(
                        label = L10n.tr("键盘"),
                        icon = if (keyboardActive) Icons.Rounded.KeyboardHide else Icons.Rounded.Keyboard,
                        active = keyboardActive,
                        tag = "remote-desktop-ime-toggle",
                        onClick = onToggleKeyboard,
                    )

                    DockToolButton(
                        label = L10n.tr("组合键"),
                        icon = Icons.Rounded.GridView,
                        active = inputPanel == RemoteDesktopInputPanel.Shortcuts,
                        tag = "remote-desktop-shortcuts-toggle",
                        onClick = onToggleShortcuts,
                    )

                    DockToolButton(
                        label = L10n.tr("拖拽"),
                        icon = Icons.Rounded.OpenWith,
                        active = ui.dragLocked,
                        tag = "remote-desktop-drag-lock",
                        onClick = onToggleDragLock,
                    )

                    DockToolButton(
                        label = L10n.tr("滚轮"),
                        icon = Icons.Rounded.SwapVert,
                        active = wheelModeLocked,
                        tag = "remote-desktop-wheel-mode",
                        onClick = onToggleWheelMode,
                    )

                    DockToolButton(
                        label = L10n.tr("右键"),
                        icon = Icons.Rounded.Mouse,
                        active = false,
                        tag = "remote-desktop-right-click",
                        onClick = onRightClick,
                    )

                    DockToolButton(
                        label = L10n.tr("剪贴板"),
                        icon = OrbisSymbols.ContentCopy,
                        active = false,
                        tag = "remote-desktop-clipboard-button",
                        onClick = onOpenClipboard,
                    )

                    DockToolButton(
                        label = L10n.tr("横屏"),
                        icon = Icons.Rounded.Fullscreen,
                        active = false,
                        tag = "remote-desktop-landscape-button",
                        onClick = onToggleLandscape,
                    )
                }
            }

            if (inputPanel != RemoteDesktopInputPanel.None) {
                RemoteDesktopInputModeHeader(
                    activePanel = inputPanel,
                    stickyModifiers = ui.stickyModifiers,
                    lockedModifiers = ui.lockedModifiers,
                    isMacHost = isMacHost,
                    darkGlass = darkGlass,
                    onSelectPanel = onSelectInputPanel,
                    onClearModifiers = onClearModifiers,
                )
            }

            when (inputPanel) {
                RemoteDesktopInputPanel.PcKeyboard -> {
                    RemoteDesktopPcKeyboardPanel(
                        isMacHost = isMacHost,
                        stickyModifiers = ui.stickyModifiers,
                        lockedModifiers = ui.lockedModifiers,
                        isCompactHeight = isCompactHeight,
                        darkGlass = darkGlass,
                        onToggleModifier = onToggleModifier,
                        onLockModifier = onLockModifier,
                        onPressKey = { key -> onPressKey(key, emptyList(), true) },
                    )
                }
                RemoteDesktopInputPanel.Shortcuts -> {
                    RemoteDesktopShortcutsPanel(
                        shortcuts = allShortcuts,
                        isCompactHeight = isCompactHeight,
                        darkGlass = darkGlass,
                        onTriggerShortcut = onTriggerShortcut,
                    )
                }
                RemoteDesktopInputPanel.None, RemoteDesktopInputPanel.SystemIme -> {
                    // Horizontally scrollable tactile modifier, special key & quick shortcut strip
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .contentOwnsHorizontalDrag(enabled = true)
                            .horizontalScroll(rememberScrollState())
                            .testTag("remote-desktop-key-strip"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        DockKeyCap(
                            label = "Ctrl",
                            active = RemoteDesktopModifier.Ctrl in ui.stickyModifiers,
                            locked = RemoteDesktopModifier.Ctrl in ui.lockedModifiers,
                            darkGlass = darkGlass,
                            tag = "remote-desktop-mod-ctrl",
                            onClick = { onToggleModifier(RemoteDesktopModifier.Ctrl) },
                            onLongClick = { onLockModifier(RemoteDesktopModifier.Ctrl) },
                        )
                        DockKeyCap(
                            label = if (isMacHost) "Opt" else "Alt",
                            active = RemoteDesktopModifier.Alt in ui.stickyModifiers,
                            locked = RemoteDesktopModifier.Alt in ui.lockedModifiers,
                            darkGlass = darkGlass,
                            tag = "remote-desktop-mod-alt",
                            onClick = { onToggleModifier(RemoteDesktopModifier.Alt) },
                            onLongClick = { onLockModifier(RemoteDesktopModifier.Alt) },
                        )
                        DockKeyCap(
                            label = if (isMacHost) "Cmd" else "Win",
                            active = RemoteDesktopModifier.Meta in ui.stickyModifiers,
                            locked = RemoteDesktopModifier.Meta in ui.lockedModifiers,
                            darkGlass = darkGlass,
                            tag = "remote-desktop-mod-meta",
                            onClick = { onToggleModifier(RemoteDesktopModifier.Meta) },
                            onLongClick = { onLockModifier(RemoteDesktopModifier.Meta) },
                        )
                        DockKeyCap(
                            label = "Shift",
                            active = RemoteDesktopModifier.Shift in ui.stickyModifiers,
                            locked = RemoteDesktopModifier.Shift in ui.lockedModifiers,
                            darkGlass = darkGlass,
                            tag = "remote-desktop-mod-shift",
                            onClick = { onToggleModifier(RemoteDesktopModifier.Shift) },
                            onLongClick = { onLockModifier(RemoteDesktopModifier.Shift) },
                        )

                        KeyStripDivider(darkGlass = darkGlass)

                        DockKeyCap(label = "Esc", darkGlass = darkGlass, onClick = { onPressKey("Escape", emptyList(), true) })
                        DockKeyCap(label = "Tab", darkGlass = darkGlass, onClick = { onPressKey("Tab", emptyList(), true) })
                        DockKeyCap(
                            label = "Del",
                            contentDescription = L10n.tr("向前删除"),
                            darkGlass = darkGlass,
                            repeatable = true,
                            onClick = { onPressKey("Delete", emptyList(), true) },
                        )
                        DockKeyCap(
                            label = "⌫",
                            contentDescription = L10n.tr("退格"),
                            darkGlass = darkGlass,
                            repeatable = true,
                            onClick = { onPressKey("Backspace", emptyList(), true) },
                        )
                        DockKeyCap(
                            label = "Enter",
                            icon = Icons.AutoMirrored.Rounded.KeyboardReturn,
                            darkGlass = darkGlass,
                            onClick = { onPressKey("Enter", emptyList(), true) },
                        )
                        DockKeyCap(label = "←", contentDescription = "Arrow Left", darkGlass = darkGlass, repeatable = true, onClick = { onPressKey("ArrowLeft", emptyList(), true) })
                        DockKeyCap(label = "↑", contentDescription = "Arrow Up", darkGlass = darkGlass, repeatable = true, onClick = { onPressKey("ArrowUp", emptyList(), true) })
                        DockKeyCap(label = "↓", contentDescription = "Arrow Down", darkGlass = darkGlass, repeatable = true, onClick = { onPressKey("ArrowDown", emptyList(), true) })
                        DockKeyCap(label = "→", contentDescription = "Arrow Right", darkGlass = darkGlass, repeatable = true, onClick = { onPressKey("ArrowRight", emptyList(), true) })

                        KeyStripDivider(darkGlass = darkGlass)

                        quickStripShortcuts.forEach { shortcut ->
                            DockKeyCap(
                                label = L10n.tr(shortcut.titleZh),
                                darkGlass = darkGlass,
                                onClick = { onTriggerShortcut(shortcut) },
                            )
                        }
                    }
                }
            }
        }
    }

    if (darkGlass) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 8.dp, vertical = 6.dp),
        ) {
            dockContent()
        }
    } else {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 10.dp, vertical = 5.dp),
        ) {
            NeumorphSurface(
                shape = RoundedCornerShape(18.dp),
                shadowScale = 0.4f,
                contentPadding = 8.dp,
            ) {
                dockContent()
            }
        }
    }
}

@Composable
private fun RemoteDesktopInputModeHeader(
    activePanel: RemoteDesktopInputPanel,
    stickyModifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    isMacHost: Boolean,
    darkGlass: Boolean,
    onSelectPanel: (RemoteDesktopInputPanel) -> Unit,
    onClearModifiers: () -> Unit,
) {
    val activeBadge = remember(stickyModifiers, lockedModifiers, isMacHost) {
        formatActiveModifiersBadge(stickyModifiers, lockedModifiers, isMacHost)
    }

    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val inlineBadge = maxWidth >= 520.dp
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .contentOwnsHorizontalDrag(enabled = true),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf(
                        RemoteDesktopInputPanel.PcKeyboard to L10n.tr("电脑键盘"),
                        RemoteDesktopInputPanel.Shortcuts to L10n.tr("组合键"),
                        RemoteDesktopInputPanel.SystemIme to L10n.tr("手机输入法"),
                    ).forEach { (panel, title) ->
                        val selected = activePanel == panel
                        ModeHeaderTabPill(
                            label = title,
                            selected = selected,
                            darkGlass = darkGlass,
                            tag = "remote-desktop-tab-${panel.name.lowercase()}",
                            onClick = { onSelectPanel(panel) },
                        )
                    }

                    if (inlineBadge && activeBadge.isNotEmpty()) {
                        ActiveModifiersClearPill(
                            activeBadge = activeBadge,
                            darkGlass = darkGlass,
                            onClearModifiers = onClearModifiers,
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .sizeIn(minWidth = 36.dp, minHeight = 32.dp)
                        .clip(RoundedCornerShape(9.dp))
                        .background(if (darkGlass) RemoteDesktopTokens.HudButtonFill else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f))
                        .clickable(role = Role.Button) { onSelectPanel(RemoteDesktopInputPanel.None) }
                        .semantics { contentDescription = L10n.tr("收起键盘") }
                        .padding(horizontal = 8.dp, vertical = 4.dp)
                        .testTag("remote-desktop-collapse-panel"),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Rounded.KeyboardArrowDown,
                        contentDescription = null,
                        tint = if (darkGlass) RemoteDesktopTokens.HudOnDark else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            if (!inlineBadge && activeBadge.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    ActiveModifiersClearPill(
                        activeBadge = activeBadge,
                        darkGlass = darkGlass,
                        onClearModifiers = onClearModifiers,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        L10n.tr("长按修饰键可锁定"),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (darkGlass) RemoteDesktopTokens.HudOnDarkMuted else MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}

@Composable
private fun ActiveModifiersClearPill(
    activeBadge: String,
    darkGlass: Boolean,
    onClearModifiers: () -> Unit,
) {
    val badgeBg = MaterialTheme.colorScheme.primary.copy(alpha = if (darkGlass) 0.30f else 0.15f)
    val badgeFg = if (darkGlass) Color.White else MaterialTheme.colorScheme.primary
    Row(
        modifier = Modifier
            .clip(CircleShape)
            .background(badgeBg)
            .clickable(role = Role.Button, onClick = onClearModifiers)
            .semantics { contentDescription = "${L10n.tr("清除修饰键")} $activeBadge" }
            .padding(horizontal = 10.dp, vertical = 5.dp)
            .testTag("remote-desktop-active-modifiers-pill"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(
            activeBadge,
            style = MaterialTheme.typography.labelSmall.copy(
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
            ),
            color = badgeFg,
            maxLines = 1,
        )
        Icon(
            OrbisSymbols.Close,
            contentDescription = null,
            tint = badgeFg,
            modifier = Modifier.size(12.dp),
        )
    }
}

@Composable
private fun ModeHeaderTabPill(
    label: String,
    selected: Boolean,
    darkGlass: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    if (darkGlass) {
        val bg = if (selected) MaterialTheme.colorScheme.primary else RemoteDesktopTokens.HudButtonFill
        val fg = if (selected) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDarkMuted
        Box(
            modifier = Modifier
                .heightIn(min = 32.dp)
                .clip(RoundedCornerShape(9.dp))
                .background(bg)
                .clickable(role = Role.Tab, onClick = onClick)
                .semantics { this.selected = selected }
                .padding(horizontal = 11.dp, vertical = 5.dp)
                .testTag(tag),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                label,
                style = MaterialTheme.typography.labelSmall.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = fg,
                maxLines = 1,
            )
        }
    } else {
        val fg = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
        NeumorphSurface(
            modifier = Modifier
                .heightIn(min = 32.dp)
                .semantics { this.selected = selected }
                .testTag(tag),
            shape = RoundedCornerShape(9.dp),
            style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            flat = !selected,
            selectionSelected = selected,
            shadowScale = 0.35f,
            onClick = onClick,
        ) {
            Box(
                modifier = Modifier
                    .heightIn(min = 32.dp)
                    .padding(horizontal = 11.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    label,
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = fg,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun RemoteDesktopPcKeyboardPanel(
    isMacHost: Boolean,
    stickyModifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    isCompactHeight: Boolean,
    darkGlass: Boolean,
    onToggleModifier: (RemoteDesktopModifier) -> Unit,
    onLockModifier: (RemoteDesktopModifier) -> Unit,
    onPressKey: (String) -> Unit,
) {
    var symbolLayer by remember { mutableStateOf(false) }
    val shiftActive = RemoteDesktopModifier.Shift in stickyModifiers
    val fnStrip = remember(isMacHost) { remoteDesktopPcFunctionStripKeys(isMacHost) }
    val mainRows = remember(isMacHost, symbolLayer) { remoteDesktopPcMainRows(isMacHost, symbolLayer) }
    val rowHeight = if (isCompactHeight) 28.dp else 37.dp
    val fnRowHeight = if (isCompactHeight) 26.dp else 32.dp
    val rowGap = if (isCompactHeight) 3.dp else 4.dp

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("remote-desktop-pc-keyboard"),
        verticalArrangement = Arrangement.spacedBy(rowGap),
    ) {
        // Scrollable top Function & Navigation strip: Esc, Tab, Del, Home, End, PgUp, PgDn, Ins, PrtSc, F1..F12
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .contentOwnsHorizontalDrag(enabled = true)
                .horizontalScroll(rememberScrollState())
                .testTag("remote-desktop-pc-fn-strip"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            fnStrip.forEach { spec ->
                val sendKey = (spec.action as? RemoteDesktopPcKeyAction.SendKey)?.wireKey ?: return@forEach
                PcVirtualKeyCap(
                    modifier = Modifier
                        .height(fnRowHeight)
                        .widthIn(min = if (isCompactHeight) 38.dp else 42.dp),
                    primaryLabel = spec.label,
                    secondaryLabel = null,
                    active = false,
                    locked = false,
                    darkGlass = darkGlass,
                    compact = isCompactHeight,
                    repeatable = spec.repeatable,
                    horizontalPadding = 8.dp,
                    contentDescription = spec.spokenZh?.let(L10n::tr) ?: spec.label,
                    tag = "remote-desktop-pckey-${spec.id}",
                    onPress = { onPressKey(sendKey) },
                    onLongPress = null,
                )
            }
        }

        // 5 full-width weighted PC Keyboard rows
        mainRows.forEach { rowSpecs ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(if (isCompactHeight) 3.dp else 3.5.dp),
            ) {
                rowSpecs.forEach { spec ->
                    val mod = (spec.action as? RemoteDesktopPcKeyAction.Modifier)?.modifier
                    val isModActive = if (mod != null) {
                        mod in stickyModifiers
                    } else {
                        spec.action is RemoteDesktopPcKeyAction.ToggleSymbols && symbolLayer
                    }
                    val isModLocked = mod != null && mod in lockedModifiers
                    val isLetter = spec.label.length == 1 && spec.label[0] in 'a'..'z'
                    val displayPrimary = when {
                        spec.action is RemoteDesktopPcKeyAction.ToggleSymbols ->
                            if (symbolLayer) "ABC" else L10n.tr("符号")
                        spec.id == "space" -> L10n.tr("空格")
                        isLetter -> if (shiftActive) spec.label.uppercase() else spec.label
                        shiftActive && spec.shiftLabel != null -> spec.shiftLabel
                        else -> spec.label
                    }
                    val displaySecondary = when {
                        isLetter || spec.shiftLabel == null -> null
                        shiftActive -> spec.label
                        else -> spec.shiftLabel
                    }

                    PcVirtualKeyCap(
                        modifier = Modifier
                            .weight(spec.weight)
                            .height(rowHeight),
                        primaryLabel = displayPrimary,
                        secondaryLabel = displaySecondary,
                        active = isModActive,
                        locked = isModLocked,
                        darkGlass = darkGlass,
                        compact = isCompactHeight,
                        repeatable = spec.repeatable,
                        contentDescription = spec.spokenZh?.let(L10n::tr) ?: displayPrimary,
                        tag = "remote-desktop-pckey-${spec.id}",
                        onPress = {
                            when (val act = spec.action) {
                                is RemoteDesktopPcKeyAction.Modifier -> onToggleModifier(act.modifier)
                                is RemoteDesktopPcKeyAction.ToggleSymbols -> symbolLayer = !symbolLayer
                                is RemoteDesktopPcKeyAction.SendKey -> onPressKey(act.wireKey)
                            }
                        },
                        onLongPress = if (mod != null) {
                            { onLockModifier(mod) }
                        } else {
                            null
                        },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun PcVirtualKeyCap(
    modifier: Modifier,
    primaryLabel: String,
    secondaryLabel: String?,
    active: Boolean,
    locked: Boolean,
    darkGlass: Boolean,
    compact: Boolean,
    repeatable: Boolean,
    horizontalPadding: androidx.compose.ui.unit.Dp = 2.dp,
    contentDescription: String? = null,
    tag: String? = null,
    onPress: () -> Unit,
    onLongPress: (() -> Unit)?,
) {
    val currentOnPress by rememberUpdatedState(onPress)
    val currentOnLongPress by rememberUpdatedState(onLongPress)
    val scope = rememberCoroutineScope()
    var isPressedDown by remember { mutableStateOf(false) }

    val shape = RoundedCornerShape(if (compact) 7.dp else 8.dp)
    val bg = when {
        darkGlass && active -> MaterialTheme.colorScheme.primary
        darkGlass && isPressedDown -> RemoteDesktopTokens.HudButtonActiveFill
        darkGlass -> RemoteDesktopTokens.HudButtonFill
        active -> MaterialTheme.colorScheme.primary.copy(alpha = 0.16f)
        isPressedDown -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.85f)
        else -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.48f)
    }
    val borderColor = when {
        active -> MaterialTheme.colorScheme.primary.copy(alpha = if (darkGlass) 0.9f else 0.55f)
        darkGlass -> RemoteDesktopTokens.HudGlassBorder
        else -> LocalOrbisPalette.current.hairline.copy(alpha = 0.65f)
    }
    val fg = when {
        darkGlass && active -> MaterialTheme.colorScheme.onPrimary
        darkGlass -> RemoteDesktopTokens.HudOnDark
        active -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurface
    }
    val secondaryFg = fg.copy(alpha = 0.56f)

    val interactionModifier = if (repeatable) {
        Modifier.pointerInput(repeatable) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                down.consume()
                isPressedDown = true
                currentOnPress()
                val repeatJob = scope.launch {
                    delay(400L)
                    while (isActive) {
                        currentOnPress()
                        delay(45L)
                    }
                }
                try {
                    while (true) {
                        val ev = awaitPointerEvent()
                        if (ev.changes.none { it.pressed }) break
                        ev.changes.forEach { it.consume() }
                    }
                } finally {
                    repeatJob.cancel()
                    isPressedDown = false
                }
            }
        }
    } else {
        Modifier.combinedClickable(
            role = Role.Button,
            onClick = { currentOnPress() },
            onLongClick = currentOnLongPress?.let { cb -> { cb() } },
        )
    }

    Box(
        modifier = modifier
            .clip(shape)
            .background(bg)
            .border(0.8.dp, borderColor, shape)
            .then(interactionModifier)
            .semantics(mergeDescendants = true) {
                if (contentDescription != null) this.contentDescription = contentDescription
                if (active) this.selected = true
                if (locked) this.stateDescription = L10n.tr("已锁定")
            }
            .then(if (tag != null) Modifier.testTag(tag) else Modifier)
            .padding(horizontal = horizontalPadding),
        contentAlignment = Alignment.Center,
    ) {
        if (secondaryLabel != null && !compact) {
            Text(
                secondaryLabel,
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 1.dp, end = 3.dp),
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = 8.5.sp,
                    lineHeight = 9.sp,
                    fontWeight = FontWeight.Medium,
                ),
                color = secondaryFg,
                maxLines = 1,
            )
        }
        Text(
            primaryLabel,
            style = MaterialTheme.typography.labelMedium.copy(
                fontSize = if (compact) 11.5.sp else 13.sp,
                fontWeight = if (active) FontWeight.Bold else FontWeight.SemiBold,
            ),
            color = fg,
            maxLines = 1,
            softWrap = false,
            textAlign = TextAlign.Center,
        )
        if (locked) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = 2.dp)
                    .size(width = 12.dp, height = 2.5.dp)
                    .clip(CircleShape)
                    .background(fg),
            )
        }
    }
}

@Composable
private fun RemoteDesktopShortcutsPanel(
    shortcuts: List<RemoteDesktopShortcutItem>,
    isCompactHeight: Boolean,
    darkGlass: Boolean,
    onTriggerShortcut: (RemoteDesktopShortcutItem) -> Unit,
) {
    var selectedCategory by remember { mutableStateOf<RemoteDesktopShortcutCategory?>(null) }
    val filtered = remember(shortcuts, selectedCategory) {
        if (selectedCategory == null) shortcuts else shortcuts.filter { it.category == selectedCategory }
    }
    val columns = if (isCompactHeight) 5 else 4
    val rows = remember(filtered, columns) { filtered.chunked(columns) }
    val maxGridHeight = if (isCompactHeight) 116.dp else 184.dp

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("remote-desktop-shortcuts-panel"),
        verticalArrangement = Arrangement.spacedBy(if (isCompactHeight) 4.dp else 6.dp),
    ) {
        // Category filter row
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .contentOwnsHorizontalDrag(enabled = true)
                .horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            val categories: List<Pair<RemoteDesktopShortcutCategory?, String>> = buildList {
                add(null to L10n.tr("全部"))
                RemoteDesktopShortcutCategory.entries.forEach { cat ->
                    add(cat to L10n.tr(cat.titleZh))
                }
            }
            categories.forEach { (cat, label) ->
                val active = selectedCategory == cat
                val chipBg = when {
                    darkGlass && active -> RemoteDesktopTokens.HudButtonActiveFill
                    darkGlass -> RemoteDesktopTokens.HudButtonFill.copy(alpha = 0.08f)
                    active -> MaterialTheme.colorScheme.primary.copy(alpha = 0.14f)
                    else -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.42f)
                }
                val chipFg = when {
                    darkGlass && active -> Color.White
                    darkGlass -> RemoteDesktopTokens.HudOnDarkMuted
                    active -> MaterialTheme.colorScheme.primary
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                }
                Box(
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(chipBg)
                        .clickable(role = Role.Tab) { selectedCategory = cat }
                        .semantics { selected = active }
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        label,
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                        ),
                        color = chipFg,
                        maxLines = 1,
                    )
                }
            }
        }

        // Scrollable shortcut grid
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = maxGridHeight)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(if (isCompactHeight) 4.dp else 5.dp),
        ) {
            rows.forEach { rowItems ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(if (isCompactHeight) 4.dp else 5.dp),
                ) {
                    rowItems.forEach { item ->
                        ShortcutActionTile(
                            modifier = Modifier.weight(1f),
                            title = L10n.tr(item.titleZh),
                            chord = item.chordLabel,
                            compact = isCompactHeight,
                            darkGlass = darkGlass,
                            tag = "remote-desktop-shortcut-${item.id}",
                            onClick = { onTriggerShortcut(item) },
                        )
                    }
                    repeat(columns - rowItems.size) {
                        Spacer(Modifier.weight(1f))
                    }
                }
            }
        }
    }
}

@Composable
private fun ShortcutActionTile(
    modifier: Modifier,
    title: String,
    chord: String,
    compact: Boolean,
    darkGlass: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(9.dp)
    val bg = if (darkGlass) {
        RemoteDesktopTokens.HudButtonFill
    } else {
        MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.48f)
    }
    val border = if (darkGlass) {
        RemoteDesktopTokens.HudGlassBorder
    } else {
        LocalOrbisPalette.current.hairline.copy(alpha = 0.65f)
    }
    val titleColor = if (darkGlass) RemoteDesktopTokens.HudOnDark else MaterialTheme.colorScheme.onSurface
    val chordColor = if (darkGlass) RemoteDesktopTokens.HudOnDarkMuted.copy(alpha = 0.72f) else MaterialTheme.colorScheme.onSurfaceVariant

    Column(
        modifier = modifier
            .heightIn(min = if (compact) 38.dp else 44.dp)
            .clip(shape)
            .background(bg)
            .border(0.8.dp, border, shape)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 5.dp, vertical = if (compact) 4.dp else 5.dp)
            .testTag(tag),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            title,
            style = MaterialTheme.typography.labelSmall.copy(
                fontSize = if (compact) 11.sp else 11.5.sp,
                fontWeight = FontWeight.SemiBold,
            ),
            color = titleColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            chord,
            style = MaterialTheme.typography.labelSmall.copy(
                fontSize = if (compact) 9.sp else 9.5.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Medium,
            ),
            color = chordColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun KeyStripDivider(darkGlass: Boolean = false) {
    Box(
        modifier = Modifier
            .padding(horizontal = 2.dp)
            .width(1.dp)
            .height(22.dp)
            .background(if (darkGlass) RemoteDesktopTokens.HudGlassBorder else LocalOrbisPalette.current.hairline.copy(alpha = 0.7f)),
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
            .heightIn(min = RemoteUi.TouchTarget)
            .semantics { this.selected = selected }
            .testTag(tag),
        shape = RoundedCornerShape(10.dp),
        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        flat = !selected,
        selectionSelected = selected,
        shadowScale = 0.4f,
        onClick = onClick,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = RemoteUi.TouchTarget)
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
            .heightIn(min = RemoteUi.TouchTarget)
            .semantics { if (active) this.selected = true }
            .testTag(tag),
        shape = RoundedCornerShape(10.dp),
        style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        flat = !active,
        selectionSelected = if (active) true else null,
        shadowScale = 0.4f,
        onClick = onClick,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = RemoteUi.TouchTarget)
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

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun DockKeyCap(
    label: String,
    active: Boolean = false,
    locked: Boolean = false,
    repeatable: Boolean = false,
    darkGlass: Boolean = false,
    icon: androidx.compose.ui.graphics.vector.ImageVector? = null,
    contentDescription: String? = null,
    tag: String? = null,
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    val currentOnClick by rememberUpdatedState(onClick)
    val scope = rememberCoroutineScope()

    val repeatModifier = if (repeatable) {
        Modifier.pointerInput(repeatable) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                down.consume()
                currentOnClick()
                val job = scope.launch {
                    delay(400L)
                    while (isActive) {
                        currentOnClick()
                        delay(45L)
                    }
                }
                try {
                    while (true) {
                        val ev = awaitPointerEvent()
                        if (ev.changes.none { it.pressed }) break
                        ev.changes.forEach { it.consume() }
                    }
                } finally {
                    job.cancel()
                }
            }
        }
    } else {
        Modifier.combinedClickable(
            role = Role.Button,
            onClick = onClick,
            onLongClick = onLongClick,
        )
    }

    if (darkGlass) {
        val fg = if (active) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDark
        val bg = if (active) MaterialTheme.colorScheme.primary else RemoteDesktopTokens.HudButtonFill
        Box(
            modifier = Modifier
                .sizeIn(minWidth = RemoteUi.TouchTarget, minHeight = RemoteUi.TouchTarget)
                .clip(RoundedCornerShape(10.dp))
                .background(bg)
                .then(repeatModifier)
                .semantics(mergeDescendants = true) {
                    if (contentDescription != null) this.contentDescription = contentDescription
                    if (active) this.selected = true
                    if (locked) this.stateDescription = L10n.tr("已锁定")
                }
                .then(if (tag != null) Modifier.testTag(tag) else Modifier)
                .padding(horizontal = 11.dp),
            contentAlignment = Alignment.Center,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                if (icon != null) {
                    Icon(icon, contentDescription = null, tint = fg, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(4.dp))
                }
                Text(
                    label,
                    style = MaterialTheme.typography.labelMedium.copy(
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = fg,
                    maxLines = 1,
                    softWrap = false,
                )
            }
            if (locked) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 3.dp)
                        .size(width = 12.dp, height = 2.5.dp)
                        .clip(CircleShape)
                        .background(fg),
                )
            }
        }
    } else {
        val contentColor = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
        NeumorphSurface(
            modifier = Modifier
                .widthIn(min = RemoteUi.TouchTarget)
                .heightIn(min = RemoteUi.TouchTarget)
                .then(repeatModifier)
                .semantics(mergeDescendants = true) {
                    if (contentDescription != null) this.contentDescription = contentDescription
                    if (active) this.selected = true
                    if (locked) this.stateDescription = L10n.tr("已锁定")
                }
                .then(if (tag != null) Modifier.testTag(tag) else Modifier),
            shape = RoundedCornerShape(10.dp),
            style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            flat = !active,
            selectionSelected = if (active) true else null,
            shadowScale = 0.4f,
            onClick = null,
        ) {
            Box(contentAlignment = Alignment.Center) {
                Row(
                    modifier = Modifier
                        .heightIn(min = RemoteUi.TouchTarget)
                        .padding(horizontal = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.Center,
                ) {
                    if (icon != null) {
                        Icon(icon, contentDescription = null, tint = contentColor, modifier = Modifier.size(15.dp))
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
                if (locked) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .padding(bottom = 3.dp)
                            .size(width = 12.dp, height = 2.5.dp)
                            .clip(CircleShape)
                            .background(contentColor),
                    )
                }
            }
        }
    }
}

private fun resolveMiniChatRuntimeId(state: RemoteState, isBotMode: Boolean): String? {
    val botRuntimeId = resolveEffectiveBotRuntime(state.runtimes, state.botSnapshot)?.runtimeId
    if (isBotMode) {
        return botRuntimeId
    }
    val selected = state.selectedRuntimeId
    if (selected != null && selected != botRuntimeId && state.runtimes.containsKey(selected)) {
        return selected
    }
    return state.runtimes.values
        .filter { it.runtimeId != botRuntimeId }
        .maxByOrNull { state.conversations[it.runtimeId]?.messages?.lastOrNull()?.timestamp ?: 0L }
        ?.runtimeId
        ?: state.runtimes.keys.firstOrNull { it != botRuntimeId }
}

private fun extractMiniChatMessageText(message: ChatMessage): String =
    message.content
        .mapNotNull { it.text?.takeIf(String::isNotBlank) }
        .joinToString("\n")
        .trim()

@Composable
private fun RemoteDesktopMiniChatWindow(
    state: RemoteState,
    isBotMode: Boolean,
    onSwitchMode: (Boolean) -> Unit,
    onSendMessage: (String) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    val configuration = LocalConfiguration.current
    var offsetX by remember { mutableStateOf(0f) }
    var offsetY by remember { mutableStateOf(0f) }
    var draft by remember { mutableStateOf("") }

    val maxDragX = with(density) { (configuration.screenWidthDp.dp - 320.dp).coerceAtLeast(0.dp).toPx() }
    val maxDragY = with(density) { (configuration.screenHeightDp.dp - 260.dp).coerceAtLeast(0.dp).toPx() }

    val runtimeId = remember(state.runtimes, state.botSnapshot, state.selectedRuntimeId, isBotMode) {
        resolveMiniChatRuntimeId(state, isBotMode)
    }
    val runtime = runtimeId?.let(state.runtimes::get)
    val messages = remember(runtimeId, state.conversations) {
        if (runtimeId == null) {
            emptyList()
        } else {
            state.conversations[runtimeId]?.messages
                .orEmpty()
                .filter { it.role == "user" || it.role == "assistant" }
                .mapNotNull { msg ->
                    val text = extractMiniChatMessageText(msg)
                    if (text.isEmpty()) null else Triple(msg.messageId, msg.role, text)
                }
                .takeLast(30)
        }
    }
    val listState = rememberLazyListState()
    LaunchedEffect(messages.size, messages.lastOrNull()?.third?.length) {
        if (messages.isNotEmpty()) {
            listState.scrollToItem(messages.lastIndex)
        }
    }

    val sendDraft = {
        val text = draft.trim()
        if (text.isNotEmpty() && runtimeId != null) {
            onSendMessage(text)
            draft = ""
        }
    }

    Column(
        modifier = modifier
            .offset { IntOffset(offsetX.toInt(), offsetY.toInt()) }
            .width(304.dp)
            .height(228.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(Color(0xE8121418))
            .border(1.dp, RemoteDesktopTokens.HudGlassBorder, RoundedCornerShape(16.dp))
            .testTag("remote-desktop-mini-chat"),
    ) {
        // Draggable header with Agent / BOT switcher
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(Color.White.copy(alpha = 0.06f))
                .pointerInput(maxDragX, maxDragY) {
                    detectDragGestures { change, dragAmount ->
                        change.consume()
                        offsetX = (offsetX + dragAmount.x).coerceIn(0f, maxDragX)
                        offsetY = (offsetY + dragAmount.y).coerceIn(0f, maxDragY)
                    }
                }
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .clip(CircleShape)
                    .background(Color.White.copy(alpha = 0.09f))
                    .padding(2.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                listOf(false to L10n.tr("聊天"), true to "BOT").forEach { (botTab, label) ->
                    val active = isBotMode == botTab
                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(if (active) MaterialTheme.colorScheme.primary else Color.Transparent)
                            .clickable(role = Role.Tab) { onSwitchMode(botTab) }
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            label,
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                            ),
                            color = if (active) MaterialTheme.colorScheme.onPrimary else Color.White.copy(alpha = 0.78f),
                            maxLines = 1,
                        )
                    }
                }
            }
            Text(
                text = runtime?.sessionName?.takeIf(String::isNotBlank)
                    ?: runtime?.name?.takeIf(String::isNotBlank)
                    ?: if (isBotMode) "Orbis Bot" else L10n.tr("未选择会话"),
                style = MaterialTheme.typography.labelSmall,
                color = Color.White.copy(alpha = 0.65f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button, onClick = onClose),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = OrbisSymbols.Close,
                    contentDescription = L10n.tr("关闭聊天小窗"),
                    tint = Color.White.copy(alpha = 0.85f),
                    modifier = Modifier.size(16.dp),
                )
            }
        }

        // Messages
        LazyColumn(
            state = listState,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (messages.isEmpty()) {
                item {
                    Text(
                        text = if (runtimeId == null) {
                            if (isBotMode) L10n.tr("当前未启用 BOT 会话") else L10n.tr("暂无进行中的 Agent 会话")
                        } else {
                            L10n.tr("直接在这里边看屏幕边对话")
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = Color.White.copy(alpha = 0.55f),
                        modifier = Modifier.padding(vertical = 12.dp),
                    )
                }
            } else {
                items(messages, key = { it.first }) { (_, role, text) ->
                    val isUser = role == "user"
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
                    ) {
                        Box(
                            modifier = Modifier
                                .widthIn(max = 236.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(
                                    if (isUser) MaterialTheme.colorScheme.primary.copy(alpha = 0.88f)
                                    else Color.White.copy(alpha = 0.12f),
                                )
                                .padding(horizontal = 8.dp, vertical = 5.dp),
                        ) {
                            Text(
                                text = text,
                                style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.sp),
                                color = if (isUser) MaterialTheme.colorScheme.onPrimary else Color.White.copy(alpha = 0.94f),
                                maxLines = 8,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }

        // Input row
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 8.dp, end = 6.dp, top = 4.dp, bottom = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(34.dp)
                    .clip(CircleShape)
                    .background(Color.White.copy(alpha = 0.10f))
                    .border(1.dp, Color.White.copy(alpha = 0.16f), CircleShape)
                    .padding(horizontal = 12.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (draft.isEmpty()) {
                    Text(
                        text = if (isBotMode) L10n.tr("发给 BOT…") else L10n.tr("发给 Agent…"),
                        style = MaterialTheme.typography.bodySmall,
                        color = Color.White.copy(alpha = 0.45f),
                        maxLines = 1,
                    )
                }
                BasicTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    singleLine = true,
                    enabled = runtimeId != null,
                    textStyle = MaterialTheme.typography.bodySmall.copy(color = Color.White),
                    cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { sendDraft() }),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Box(
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(
                        if (draft.isNotBlank() && runtimeId != null) MaterialTheme.colorScheme.primary
                        else Color.White.copy(alpha = 0.10f),
                    )
                    .clickable(enabled = draft.isNotBlank() && runtimeId != null, role = Role.Button) { sendDraft() },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.Send,
                    contentDescription = L10n.tr("发送"),
                    tint = Color.White,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    }
}

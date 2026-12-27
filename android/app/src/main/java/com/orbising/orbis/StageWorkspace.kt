package com.orbising.orbis

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Configuration
import android.text.InputType
import android.view.KeyEvent as AndroidKeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutLinearInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutoutPadding
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.VolumeOff
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.KeyboardHide
import androidx.compose.material.icons.rounded.Mouse
import androidx.compose.material.icons.rounded.PowerSettingsNew
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.sqrt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private object StageWorkspaceTokens {
    val CanvasBlack = Color(0xFF050506)
    val GlassFill = Color(0xEB101218)
    val GlassBorder = Color.White.copy(alpha = 0.14f)
    val KeyFill = Color.White.copy(alpha = 0.10f)
    val KeyArmedFill = Color(0xFF3B82F6)
    val KeyLockedFill = Color(0xFF2563EB)
    val TextPrimary = Color.White
    val TextMuted = Color.White.copy(alpha = 0.72f)
    val Handle = Color.White.copy(alpha = 0.28f)
    val SwitchScrim = Color(0xD2050506)
}

/**
 * Local `fence`-protected Android InputConnection proxy for Stage Core (ADR-0139 §4.6).
 * Keeps CJK/Pinyin marked composition strictly local and dispatches atomic commits via
 * `host.desktop.stage.text.commit`, advancing the fence on Return/Tab.
 */
private class StageDirectImeView(context: Context) : View(context) {
    var onMarkedChanged: ((String) -> Unit)? = null
    var onCommitDelta: ((StageTextCommitDelta) -> Unit)? = null
    var onSpecialKey: ((key: String, extraMods: List<RemoteDesktopModifier>) -> Unit)? = null
    var onShortcutChar: ((Char) -> Boolean)? = null
    var onImeDismissRequested: (() -> Unit)? = null
    var onFocusStateChanged: ((Boolean) -> Unit)? = null

    private var composition = StageTextComposition()
    private var editor: StageImeEditor? = null

    init {
        isFocusable = true
        isFocusableInTouchMode = true
    }

    override fun onCheckIsTextEditor(): Boolean = true

    override fun onFocusChanged(gainFocus: Boolean, direction: Int, previouslyFocusedRect: android.graphics.Rect?) {
        super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
        onFocusStateChanged?.invoke(gainFocus)
    }

    /**
     * Resets the local post-commit `fence` mirror and discards uncommitted marked Pinyin
     * WITHOUT permanently closing [editor] (because Android InputMethodManager reuses the same
     * InputConnection across hide -> show and across remote canvas taps whenever `mServedView` stays `this`).
     */
    fun resetFenceAndMarked(restartImeIfActive: Boolean = true) {
        val activeEditor = editor
        val hadMarked = activeEditor?.marked?.isNotEmpty() == true
        val hadCommitted = composition.committedBuffer.isNotEmpty()
        val editorDead = activeEditor == null || activeEditor.closed
        activeEditor?.discardMarked()
        composition = StageTextComposition()
        onMarkedChanged?.invoke("")
        if (restartImeIfActive && (hadMarked || hadCommitted || editorDead)) {
            val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            if (imm?.isActive(this) == true) {
                imm.restartInput(this)
            }
        }
    }

    fun showKeyboard(activity: Activity?) {
        resetFenceAndMarked(restartImeIfActive = false)
        requestFocus()
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        post {
            requestFocus()
            if (imm?.isActive(this) == true) {
                imm.restartInput(this)
            }
            imm?.showSoftInput(this, 0)
            activity?.window?.let { win ->
                WindowCompat.getInsetsController(win, this).show(WindowInsetsCompat.Type.ime())
            }
        }
    }

    fun hideKeyboard(activity: Activity?) {
        resetFenceAndMarked(restartImeIfActive = true)
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(windowToken, 0)
        activity?.window?.let { win ->
            WindowCompat.getInsetsController(win, this).hide(WindowInsetsCompat.Type.ime())
        }
        if (hasFocus()) {
            clearFocus()
        }
    }

    private fun dispatchCommittedText(raw: String): Boolean {
        if (raw.isEmpty()) return true
        if (raw.length == 1 && onShortcutChar?.invoke(raw[0]) == true) {
            composition = StageTextComposition()
            return true
        }
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        for (segment in stageImeSegments(normalized)) {
            when (segment) {
                "\n" -> {
                    val (next, _) = composition.commitSpecialKey(StageTextSpecialKey.ReturnKey)
                    composition = next
                    onSpecialKey?.invoke("Enter", emptyList())
                }
                "\t" -> {
                    val (next, _) = composition.commitSpecialKey(StageTextSpecialKey.TabKey)
                    composition = next
                    onSpecialKey?.invoke("Tab", emptyList())
                }
                else -> {
                    val (next, delta) = composition.commitText(segment)
                    composition = next
                    if (delta != null) {
                        onCommitDelta?.invoke(delta)
                    }
                }
            }
        }
        return true
    }

    private fun dispatchSpecialKey(key: String, extraMods: List<RemoteDesktopModifier>) {
        val special = StageTextSpecialKey.fromWireKey(key)
        if (special != null) {
            val (next, _) = composition.commitSpecialKey(special)
            composition = next
        } else if (key == "Escape" || key.startsWith("Arrow") || key == "Delete") {
            composition = StageTextComposition()
        }
        onSpecialKey?.invoke(key, extraMods)
    }

    private fun handleHardwareKeyDown(event: AndroidKeyEvent): Boolean {
        val extraMods = buildList {
            if (event.isCtrlPressed) add(RemoteDesktopModifier.Ctrl)
            if (event.isAltPressed) add(RemoteDesktopModifier.Alt)
            if (event.isMetaPressed) add(RemoteDesktopModifier.Meta)
            if (event.isShiftPressed) add(RemoteDesktopModifier.Shift)
        }
        when (event.keyCode) {
            AndroidKeyEvent.KEYCODE_DEL -> {
                val activeEditor = editor
                if (activeEditor != null && activeEditor.marked.isNotEmpty()) {
                    activeEditor.deleteMarked(1, codePoints = true)
                } else {
                    val (next, absorbed) = composition.deleteBeforeCursor(1)
                    composition = next
                    if (absorbed > 0 && extraMods.isEmpty()) {
                        onCommitDelta?.invoke(StageTextCommitDelta(backspacesBefore = absorbed, text = ""))
                    } else {
                        onSpecialKey?.invoke("Backspace", extraMods)
                    }
                }
                return true
            }
            AndroidKeyEvent.KEYCODE_FORWARD_DEL -> {
                editor?.compose("")
                dispatchSpecialKey("Delete", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_ENTER, AndroidKeyEvent.KEYCODE_NUMPAD_ENTER -> {
                editor?.commit()
                dispatchSpecialKey("Enter", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_TAB -> {
                editor?.commit()
                dispatchSpecialKey("Tab", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_ESCAPE -> {
                editor?.compose("")
                dispatchSpecialKey("Escape", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_DPAD_LEFT -> {
                editor?.commit()
                dispatchSpecialKey("ArrowLeft", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_DPAD_RIGHT -> {
                editor?.commit()
                dispatchSpecialKey("ArrowRight", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_DPAD_UP -> {
                editor?.commit()
                dispatchSpecialKey("ArrowUp", extraMods)
                return true
            }
            AndroidKeyEvent.KEYCODE_DPAD_DOWN -> {
                editor?.commit()
                dispatchSpecialKey("ArrowDown", extraMods)
                return true
            }
        }
        if ((event.isCtrlPressed || event.isAltPressed || event.isMetaPressed) &&
            event.keyCode in AndroidKeyEvent.KEYCODE_A..AndroidKeyEvent.KEYCODE_Z
        ) {
            editor?.commit()
            val letter = ('a'.code + (event.keyCode - AndroidKeyEvent.KEYCODE_A)).toChar().toString()
            onSpecialKey?.invoke(letter, extraMods)
            return true
        }
        val unicode = event.unicodeChar
        if (unicode > 0 && (unicode and android.view.KeyCharacterMap.COMBINING_ACCENT) == 0) {
            editor?.commit()
            dispatchCommittedText(String(Character.toChars(unicode)))
            return true
        }
        return false
    }

    override fun onKeyPreIme(keyCode: Int, event: AndroidKeyEvent): Boolean {
        if (keyCode == AndroidKeyEvent.KEYCODE_BACK && event.action == AndroidKeyEvent.ACTION_UP) {
            resetFenceAndMarked()
            if (hasFocus()) clearFocus()
            onImeDismissRequested?.invoke()
        }
        return super.onKeyPreIme(keyCode, event)
    }

    override fun onKeyDown(keyCode: Int, event: AndroidKeyEvent): Boolean {
        if (handleHardwareKeyDown(event)) return true
        return super.onKeyDown(keyCode, event)
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_FULLSCREEN or
            EditorInfo.IME_ACTION_SEND
        outAttrs.initialSelStart = 1
        outAttrs.initialSelEnd = 1

        editor?.close()
        val connEditor = StageImeEditor(
            onMarked = { marked ->
                composition = composition.withMarkedText(marked)
                onMarkedChanged?.invoke(marked)
            },
            onCommit = { text -> dispatchCommittedText(text) },
        )
        editor = connEditor

        return object : BaseInputConnection(this, false) {
            override fun getTextBeforeCursor(length: Int, flags: Int): CharSequence {
                if (length <= 0) return ""
                val preview = composition.editablePreviewText
                if (preview.isNotEmpty()) {
                    var start = (preview.length - length).coerceAtLeast(0)
                    if (start > 0 && start < preview.length &&
                        preview[start].isLowSurrogate() && preview[start - 1].isHighSurrogate()
                    ) {
                        start -= 1
                    }
                    return preview.substring(start)
                }
                return " "
            }

            override fun getTextAfterCursor(length: Int, flags: Int): CharSequence = ""

            override fun getSelectedText(flags: Int): CharSequence? = null

            override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
                val next = text?.toString().orEmpty()
                if (next.length == 1 && next[0].code in 0x21..0x7E && onShortcutChar?.invoke(next[0]) == true) {
                    connEditor.compose("")
                    composition = StageTextComposition()
                    val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                    imm?.restartInput(this@StageDirectImeView)
                    return true
                }
                connEditor.compose(next)
                return true
            }

            override fun finishComposingText(): Boolean {
                connEditor.commit()
                return true
            }

            override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
                connEditor.commit(text?.toString().orEmpty())
                return true
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                if (beforeLength > 0) {
                    if (connEditor.marked.isNotEmpty()) {
                        connEditor.deleteMarked(beforeLength.coerceAtMost(32), codePoints = false)
                        return true
                    }
                    val count = beforeLength.coerceIn(0, 32)
                    val (next, absorbed, remaining) = composition.deleteUtf16BeforeCursor(count)
                    composition = next
                    if (absorbed > 0) {
                        onCommitDelta?.invoke(StageTextCommitDelta(backspacesBefore = absorbed, text = ""))
                    }
                    repeat(remaining) { onSpecialKey?.invoke("Backspace", emptyList()) }
                }
                repeat(afterLength.coerceIn(0, 16)) { onSpecialKey?.invoke("Delete", emptyList()) }
                return true
            }

            override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
                if (beforeLength > 0) {
                    if (connEditor.marked.isNotEmpty()) {
                        connEditor.deleteMarked(beforeLength.coerceAtMost(32), codePoints = true)
                        return true
                    }
                    val count = beforeLength.coerceIn(0, 32)
                    val (next, absorbed, remaining) = composition.deleteCodePointsBeforeCursor(count)
                    composition = next
                    if (absorbed > 0) {
                        onCommitDelta?.invoke(StageTextCommitDelta(backspacesBefore = absorbed, text = ""))
                    }
                    repeat(remaining) { onSpecialKey?.invoke("Backspace", emptyList()) }
                }
                repeat(afterLength.coerceIn(0, 16)) { onSpecialKey?.invoke("Delete", emptyList()) }
                return true
            }

            override fun performEditorAction(actionCode: Int): Boolean {
                connEditor.commit()
                dispatchSpecialKey("Enter", emptyList())
                return true
            }

            override fun sendKeyEvent(event: AndroidKeyEvent): Boolean {
                if (event.action == AndroidKeyEvent.ACTION_DOWN && handleHardwareKeyDown(event)) {
                    return true
                }
                return super.sendKeyEvent(event)
            }

            override fun closeConnection() {
                if (editor === connEditor) {
                    connEditor.discardMarked()
                } else {
                    connEditor.close()
                }
                super.closeConnection()
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalFoundationApi::class)
@Composable
internal fun StageWorkspace(
    state: RemoteState,
    ui: RemoteDesktopUiState,
    remoteCursor: RemoteDesktopCursorStateUi?,
    jpegBitmap: ImageBitmap?,
    controller: RemoteDesktopController?,
    connected: Boolean,
    supported: Boolean,
    negotiating: Boolean,
    foregroundResumeEpoch: Int,
    stageActiveVisible: Boolean,
    onSwitchToChat: (() -> Unit)?,
    onDisconnect: () -> Unit,
    onOpenClipboard: () -> Unit,
    onOpenFileInput: () -> Unit,
    voiceActive: Boolean,
    voiceLiveText: String,
    voiceHoldCancelArmed: Boolean,
    voiceFinalizing: Boolean,
    onBuildVoiceCallbacks: (RemoteDesktopVoiceAnchor) -> RemoteDesktopVoiceGestureCallbacks,
    onCancelVoice: () -> Unit,
    onToggleVirtualMic: () -> Unit = {},
    onFeedback: ((String) -> Unit)?,
) {
    val configuration = LocalConfiguration.current
    val isLandscape = configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
    val density = LocalDensity.current
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val focusManager = LocalFocusManager.current
    val softwareKeyboard = LocalSoftwareKeyboardController.current
    val view = LocalView.current
    val hostActivity = remember(context) { context.findHostActivity() }
    val launcherScope = rememberCoroutineScope()
    val launcherSheetController = remember(launcherScope) {
        StageLauncherSheetController(launcherScope)
    }

    var launcherPresentation by remember { mutableStateOf(StageLauncherPresentation.Hidden) }
    var dockCustomState by remember(state.hostId) {
        mutableStateOf(StageDockStore.load(context, state.hostId))
    }
    var moreSheetOpen by remember { mutableStateOf(false) }
    var menuSheetOpen by remember { mutableStateOf(false) }
    var landscapeRailHidden by remember { mutableStateOf(false) }
    var stageImeView by remember { mutableStateOf<StageDirectImeView?>(null) }
    var imeViewFocused by remember { mutableStateOf(false) }
    var imeRequested by remember { mutableStateOf(false) }
    var markedPreview by remember { mutableStateOf("") }
    var lastTapNormY by remember { mutableStateOf<Float?>(null) }
    var canvasSize by remember { mutableStateOf(IntSize.Zero) }
    var transientNotice by remember { mutableStateOf<String?>(null) }

    val systemImeVisible = WindowInsets.isImeVisible
    val imeBottomPx = WindowInsets.ime.getBottom(density).toFloat()
    val imeOpen = systemImeVisible && (imeViewFocused || imeRequested)

    // Dismiss keyboard when Stage becomes hidden (e.g. switched to Chat)
    LaunchedEffect(stageActiveVisible) {
        if (!stageActiveVisible) {
            imeRequested = false
            markedPreview = ""
            moreSheetOpen = false
            menuSheetOpen = false
            onCancelVoice()
            focusManager.clearFocus(force = true)
            softwareKeyboard?.hide()
            stageImeView?.hideKeyboard(hostActivity)
        }
    }

    // Sync system IME dismissal (including OEM keyboard down-chevron & floating IME modes)
    var hadSystemIme by remember { mutableStateOf(false) }
    LaunchedEffect(systemImeVisible, imeViewFocused) {
        if (systemImeVisible && (imeViewFocused || imeRequested)) {
            hadSystemIme = true
            imeRequested = true
        } else if (!systemImeVisible && hadSystemIme) {
            hadSystemIme = false
            imeRequested = false
            markedPreview = ""
            stageImeView?.resetFenceAndMarked(restartImeIfActive = true)
            stageImeView?.clearFocus()
        }
    }

    // Reset local text composition fence when active window changes
    LaunchedEffect(ui.activeStageWindowId) {
        stageImeView?.resetFenceAndMarked()
        markedPreview = ""
    }

    // Auto-open launcher if Host notifies active window closed with no replacement
    LaunchedEffect(ui.stageLauncherRequestedOpen) {
        if (ui.stageLauncherRequestedOpen && stageActiveVisible) {
            launcherPresentation = StageLauncherPresentation.Full
            controller?.clearStageLauncherRequestedOpen()
        }
    }

    // Surface controller notices for 2 seconds
    LaunchedEffect(ui.stageNotice) {
        val msg = ui.stageNotice ?: return@LaunchedEffect
        transientNotice = msg
        controller?.clearStageNotice()
    }
    LaunchedEffect(transientNotice) {
        if (transientNotice != null) {
            delay(2_000L)
            transientNotice = null
        }
    }

    // Prefetch launcher metadata once session streams so bottom pill icon & quick-peek are instant
    LaunchedEffect(ui.sessionId, ui.streaming, ui.stageNegotiated) {
        if (ui.sessionId != null && ui.streaming && ui.stageNegotiated && ui.stageLauncher.updatedAtMs == 0L) {
            controller?.requestStageLauncher(includeThumbnails = true)
        }
    }

    val openLauncher: (StageLauncherPresentation) -> Unit = { target ->
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (imeOpen || imeRequested) {
            imeRequested = false
            stageImeView?.hideKeyboard(hostActivity)
        }
        launcherPresentation = target
        controller?.requestStageLauncher(includeThumbnails = true)
    }

    val toggleKeyboard: () -> Unit = {
        if (ui.controlEnabled && connected && supported) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            if (imeOpen) {
                imeRequested = false
                hadSystemIme = false
                markedPreview = ""
                focusManager.clearFocus(force = true)
                softwareKeyboard?.hide()
                stageImeView?.hideKeyboard(hostActivity)
            } else {
                launcherPresentation = StageLauncherPresentation.Hidden
                moreSheetOpen = false
                menuSheetOpen = false
                focusManager.clearFocus(force = true)
                imeRequested = true
                stageImeView?.showKeyboard(hostActivity)
            }
        }
    }

    BackHandler(enabled = stageActiveVisible && (menuSheetOpen || moreSheetOpen || launcherPresentation != StageLauncherPresentation.Hidden || imeOpen)) {
        when {
            menuSheetOpen -> menuSheetOpen = false
            moreSheetOpen -> moreSheetOpen = false
            launcherPresentation != StageLauncherPresentation.Hidden -> launcherPresentation = StageLauncherPresentation.Hidden
            imeOpen -> {
                imeRequested = false
                stageImeView?.hideKeyboard(hostActivity)
            }
        }
    }

    // Zero-reflow local keyboard avoidance offset (never changes remote viewportPoints)
    val keyRowHeightPx = if (imeOpen) with(density) { 44.dp.toPx() } else 0f
    val focusNormY = ui.stageTextFocus.caretNormRect?.centerYNorm ?: lastTapNormY
    val targetImePanY = computeStageImePanY(
        canvasHeightPx = canvasSize.height.toFloat(),
        imeBottomPx = imeBottomPx,
        keyRowHeightPx = keyRowHeightPx,
        focusNormY = focusNormY,
        breathingMarginPx = with(density) { 48.dp.toPx() },
    )
    val animatedImePanY by animateFloatAsState(
        targetValue = targetImePanY,
        animationSpec = spring(
            stiffness = Spring.StiffnessMediumLow,
            dampingRatio = Spring.DampingRatioNoBouncy,
        ),
        label = "stageImePanY",
    )

    val currentController by rememberUpdatedState(controller)
    val currentUi by rememberUpdatedState(ui)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(StageWorkspaceTokens.CanvasBlack)
            .contentOwnsHorizontalDrag(enabled = true)
            .testTag("stage-workspace"),
    ) {
        // Hidden Android InputConnection proxy for Stage Core local fence composition
        if (ui.controlEnabled && connected && supported) {
            AndroidView(
                modifier = Modifier
                    .size(1.dp)
                    .graphicsLayer { alpha = 0.01f }
                    .testTag("stage-direct-ime-proxy"),
                factory = { ctx ->
                    StageDirectImeView(ctx).also { v ->
                        v.onMarkedChanged = { marked -> markedPreview = marked }
                        v.onCommitDelta = { delta ->
                            currentController?.commitStageText(delta.text, delta.backspacesBefore)
                        }
                        v.onSpecialKey = { key, extraMods ->
                            currentController?.sendKeyPress(key, extraMods, consumeSticky = true)
                        }
                        v.onShortcutChar = { ch ->
                            val mods = currentUi.stickyModifiers
                            if (mods.isNotEmpty() && ch.code in 0x21..0x7E) {
                                val nonShift = mods.any { it != RemoteDesktopModifier.Shift }
                                if (nonShift || ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9') {
                                    currentController?.sendKeyPress(ch.lowercaseChar().toString(), consumeSticky = true)
                                    true
                                } else {
                                    false
                                }
                            } else {
                                false
                            }
                        }
                        v.onImeDismissRequested = {
                            hadSystemIme = false
                            imeRequested = false
                            markedPreview = ""
                        }
                        v.onFocusStateChanged = { focused -> imeViewFocused = focused }
                        stageImeView = v
                    }
                },
                update = { v ->
                    v.onMarkedChanged = { marked -> markedPreview = marked }
                    v.onFocusStateChanged = { focused -> imeViewFocused = focused }
                    v.onCommitDelta = { delta ->
                        currentController?.commitStageText(delta.text, delta.backspacesBefore)
                    }
                    v.onSpecialKey = { key, extraMods ->
                        currentController?.sendKeyPress(key, extraMods, consumeSticky = true)
                    }
                    v.onShortcutChar = { ch ->
                        val mods = currentUi.stickyModifiers
                        if (mods.isNotEmpty() && ch.code in 0x21..0x7E) {
                            val nonShift = mods.any { it != RemoteDesktopModifier.Shift }
                            if (nonShift || ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9') {
                                currentController?.sendKeyPress(ch.lowercaseChar().toString(), consumeSticky = true)
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    }
                    stageImeView = v
                },
                onRelease = { v ->
                    v.hideKeyboard(hostActivity)
                    if (stageImeView === v) stageImeView = null
                },
            )
        }

        // Main layout: Portrait (full-bleed canvas + bottom floating glass bar) vs Landscape (full-bleed canvas + compact right vertical rail)
        val bottomBarReserve = if (!isLandscape) 66.dp else 0.dp
        val rightRailReserve = if (isLandscape && !landscapeRailHidden) 56.dp else 0.dp

        // Full-bleed video canvas container (NEVER applies imePadding -> zero remote reflow!)
        Box(
            modifier = Modifier
                .fillMaxSize()
                .then(
                    if (!isLandscape) {
                        Modifier
                            .statusBarsPadding()
                            .navigationBarsPadding()
                            .padding(bottom = bottomBarReserve)
                    } else {
                        Modifier
                            .displayCutoutPadding()
                            .padding(end = rightRailReserve)
                    },
                )
                .onSizeChanged { nextSize ->
                    canvasSize = nextSize
                    if (nextSize.width > 0 && nextSize.height > 0) {
                        val widthDp = nextSize.width / density.density
                        val heightDp = nextSize.height / density.density
                        controller?.updateStageViewport(widthDp, heightDp, density.density)
                    }
                },
        ) {
            val blocker = resolveRemoteDesktopBlocker(
                connected = connected,
                supported = supported,
                negotiating = negotiating,
                ui = ui,
            )
            if (blocker != null) {
                RemoteDesktopEmptyCard(
                    blocker = blocker,
                    onRetry = { controller?.startOrResumeSession() },
                )
            } else {
                RemoteDesktopViewport(
                    ui = ui,
                    forceConnectingIndicator = negotiating,
                    isDirectPath = ui.isUdpTransport || state.path == "lan",
                    remoteCursor = remoteCursor,
                    jpegBitmap = jpegBitmap,
                    controller = controller,
                    isImmersive = true,
                    isMacHost = ui.hostState?.platform == "darwin",
                    hudVisible = false,
                    showTelemetry = false,
                    wheelModeLocked = false,
                    composingPreview = markedPreview,
                    transientToast = null,
                    gestureGuideOpen = false,
                    onToggleGestureGuide = {},
                    gestureResetEpoch = foregroundResumeEpoch,
                    stageMode = true,
                    extraPanY = animatedImePanY,
                    onTapNormPosition = { _, ny ->
                        lastTapNormY = ny
                        stageImeView?.resetFenceAndMarked()
                    },
                )
            }

            // Switching overlay: debounced by 220ms so fast window hot-switches cut cleanly without a dark flash
            val switching = ui.stageSwitchingTarget
            AnimatedVisibility(
                visible = switching != null && ui.stageSwitchingOverlayVisible,
                enter = fadeIn(),
                exit = fadeOut(),
            ) {
                if (switching != null) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(StageWorkspaceTokens.SwitchScrim)
                            .testTag("stage-switching-overlay"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            StageAppIcon(
                                appKey = switching.appId ?: switching.bundleId ?: switching.appName,
                                appName = switching.appName,
                                iconPngBase64 = switching.iconPngBase64,
                                size = 72.dp,
                            )
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = Color.White.copy(alpha = 0.80f),
                                )
                                Text(
                                    text = if (switching.appName.isNotBlank()) {
                                        L10n.tr("正在打开 {0}…", switching.appName)
                                    } else {
                                        L10n.tr("正在切换…")
                                    },
                                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                    color = StageWorkspaceTokens.TextPrimary.copy(alpha = 0.90f),
                                )
                            }
                        }
                    }
                }
            }
        }

        // Portrait bottom floating glass bar (hidden while IME is open)
        if (!isLandscape && !imeOpen) {
            val barFade = (1f - (launcherSheetController.currentFractionToPeek * 1.45f)).coerceIn(0f, 1f)
            val barLiftPx = -minOf(
                with(density) { 18.dp.toPx() },
                launcherSheetController.heightPx.value * 0.14f,
            )
            StagePortraitBottomBar(
                appKey = ui.activeStageAppId,
                appName = ui.activeStageDisplayTitle ?: ui.activeStageAppName ?: L10n.tr("应用与窗口"),
                iconPngBase64 = ui.activeStageIconBase64,
                controlEnabled = ui.controlEnabled,
                hasSecondarySplit = ui.hasStageSecondaryWindow,
                fileInputBusy = ui.fileInputBusy,
                voiceActive = voiceActive,
                virtualMicEnabled = ui.micEnabled,
                virtualMicLevel = ui.micLevel,
                sheetController = launcherSheetController,
                onPrefetchLauncher = {
                    if (imeOpen || imeRequested) {
                        imeRequested = false
                        stageImeView?.hideKeyboard(hostActivity)
                    }
                    controller?.requestStageLauncher(includeThumbnails = true)
                },
                onCommitLauncherPresentation = { target ->
                    launcherPresentation = target
                    if (target != StageLauncherPresentation.Hidden) {
                        controller?.requestStageLauncher(includeThumbnails = true)
                    }
                },
                onOpenFullLauncher = {
                    performStageHapticTick(view, strong = true)
                    openLauncher(StageLauncherPresentation.Full)
                },
                onUnsnapSecondary = {
                    performStageHapticTick(view, strong = true)
                    controller?.performStageWindowAction(action = StageWindowActionKind.UnsnapSecondary)
                },
                onOpenMenu = {
                    performStageHapticTick(view, strong = false)
                    controller?.requestStageMenu()
                    menuSheetOpen = true
                },
                onToggleKeyboard = toggleKeyboard,
                onOpenFileInput = {
                    performStageHapticTick(view, strong = false)
                    onOpenFileInput()
                },
                voiceCallbacks = onBuildVoiceCallbacks(RemoteDesktopVoiceAnchor.BottomDock),
                onToggleVirtualMic = onToggleVirtualMic,
                onOpenMore = {
                    performStageHapticTick(view, strong = false)
                    moreSheetOpen = true
                },
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .padding(horizontal = 12.dp, vertical = 6.dp)
                    .graphicsLayer {
                        alpha = barFade
                        translationY = barLiftPx
                    },
            )
        }

        // Landscape compact right vertical rail (or edge reveal handle when hidden, both swipeable)
        if (isLandscape && !imeOpen) {
            if (landscapeRailHidden) {
                var revealDragLeftPx by remember { mutableFloatStateOf(0f) }
                var revealTicked by remember { mutableStateOf(false) }
                val revealThresholdPx = with(density) { 22.dp.toPx() }
                Box(
                    modifier = Modifier
                        .align(Alignment.CenterEnd)
                        .displayCutoutPadding()
                        .padding(end = 6.dp)
                        .graphicsLayer {
                            translationX = -minOf(revealDragLeftPx * 0.65f, revealThresholdPx * 1.4f)
                        }
                        .width(26.dp)
                        .height(68.dp)
                        .clip(CircleShape)
                        .background(StageWorkspaceTokens.GlassFill)
                        .border(0.8.dp, StageWorkspaceTokens.GlassBorder, CircleShape)
                        .pointerInput(Unit) {
                            detectHorizontalDragGestures(
                                onDragStart = {
                                    revealDragLeftPx = 0f
                                    revealTicked = false
                                },
                                onHorizontalDrag = { change, dragAmount ->
                                    change.consume()
                                    revealDragLeftPx = (revealDragLeftPx - dragAmount).coerceAtLeast(0f)
                                    if (!revealTicked && revealDragLeftPx >= revealThresholdPx) {
                                        revealTicked = true
                                        performStageHapticTick(view, strong = false)
                                    }
                                },
                                onDragEnd = {
                                    if (revealDragLeftPx >= revealThresholdPx) {
                                        landscapeRailHidden = false
                                    }
                                    revealDragLeftPx = 0f
                                    revealTicked = false
                                },
                                onDragCancel = {
                                    revealDragLeftPx = 0f
                                    revealTicked = false
                                },
                            )
                        }
                        .clickable(role = Role.Button) {
                            performStageHapticTick(view, strong = false)
                            landscapeRailHidden = false
                        }
                        .testTag("stage-landscape-rail-reveal"),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .width(3.5.dp)
                            .height(26.dp)
                            .clip(CircleShape)
                            .background(
                                if (revealTicked) Color.White.copy(alpha = 0.85f) else StageWorkspaceTokens.Handle,
                            ),
                    )
                }
            } else {
                var hideDragRightPx by remember { mutableFloatStateOf(0f) }
                var hideTicked by remember { mutableStateOf(false) }
                val hideThresholdPx = with(density) { 26.dp.toPx() }
                StageLandscapeRightRail(
                    appKey = ui.activeStageAppId,
                    appName = ui.activeStageAppName ?: L10n.tr("应用与窗口"),
                    iconPngBase64 = ui.activeStageIconBase64,
                    pointerMode = ui.pointerMode,
                    controlEnabled = ui.controlEnabled,
                    fileInputBusy = ui.fileInputBusy,
                    voiceActive = voiceActive,
                    virtualMicEnabled = ui.micEnabled,
                    virtualMicLevel = ui.micLevel,
                    onOpenLauncher = { openLauncher(StageLauncherPresentation.Full) },
                    onOpenMenu = {
                        performStageHapticTick(view, strong = false)
                        controller?.requestStageMenu()
                        menuSheetOpen = true
                    },
                    onToggleKeyboard = toggleKeyboard,
                    onOpenFileInput = {
                        performStageHapticTick(view, strong = false)
                        onOpenFileInput()
                    },
                    voiceCallbacks = onBuildVoiceCallbacks(RemoteDesktopVoiceAnchor.RightEdge),
                    onToggleVirtualMic = onToggleVirtualMic,
                    onTogglePointerMode = {
                        performStageHapticTick(view, strong = false)
                        val next = if (ui.pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                            RemoteDesktopPointerMode.Trackpad
                        } else {
                            RemoteDesktopPointerMode.DirectTouch
                        }
                        controller?.setPointerMode(next)
                        transientNotice = if (next == RemoteDesktopPointerMode.DirectTouch) {
                            L10n.tr("直点触控")
                        } else {
                            L10n.tr("玻璃触控板")
                        }
                    },
                    onOpenClipboard = {
                        performStageHapticTick(view, strong = false)
                        onOpenClipboard()
                    },
                    onHideRail = {
                        performStageHapticTick(view, strong = false)
                        landscapeRailHidden = true
                    },
                    onOpenMore = {
                        performStageHapticTick(view, strong = false)
                        moreSheetOpen = true
                    },
                    modifier = Modifier
                        .align(Alignment.CenterEnd)
                        .displayCutoutPadding()
                        .padding(end = 6.dp)
                        .graphicsLayer {
                            translationX = hideDragRightPx
                            alpha = (1f - hideDragRightPx / (hideThresholdPx * 2.4f)).coerceIn(0.35f, 1f)
                        }
                        .pointerInput(Unit) {
                            detectHorizontalDragGestures(
                                onDragStart = {
                                    hideDragRightPx = 0f
                                    hideTicked = false
                                },
                                onHorizontalDrag = { change, dragAmount ->
                                    change.consume()
                                    hideDragRightPx = (hideDragRightPx + dragAmount).coerceAtLeast(0f)
                                    if (!hideTicked && hideDragRightPx >= hideThresholdPx) {
                                        hideTicked = true
                                        performStageHapticTick(view, strong = false)
                                    }
                                },
                                onDragEnd = {
                                    if (hideDragRightPx >= hideThresholdPx) {
                                        landscapeRailHidden = true
                                    }
                                    hideDragRightPx = 0f
                                    hideTicked = false
                                },
                                onDragCancel = {
                                    hideDragRightPx = 0f
                                    hideTicked = false
                                },
                            )
                        },
                )
            }
        }

        // Compact single-row modifier/arrow bar floating directly above the live soft keyboard
        if (imeOpen && ui.controlEnabled) {
            StageImeModifierBar(
                stickyModifiers = ui.stickyModifiers,
                lockedModifiers = ui.lockedModifiers,
                onToggleModifier = { mod ->
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    controller?.toggleStickyModifier(mod)
                },
                onLockModifier = { mod ->
                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    controller?.toggleLockModifier(mod)
                },
                onSendKey = { key ->
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    controller?.sendKeyPress(key, consumeSticky = true)
                },
                onHideKeyboard = {
                    imeRequested = false
                    hadSystemIme = false
                    markedPreview = ""
                    stageImeView?.hideKeyboard(hostActivity)
                },
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .imePadding(),
            )
        }

        // Plain center-screen live voice draft (zero decoration, zero extra buttons; gesture cancel preserved)
        if (voiceActive) {
            val draftText = when {
                voiceHoldCancelArmed -> L10n.tr("松手取消")
                voiceLiveText.isNotBlank() -> voiceLiveText
                voiceFinalizing -> L10n.tr("正在整理语音")
                else -> L10n.tr("正在聆听…")
            }
            Box(
                modifier = Modifier
                    .align(Alignment.Center)
                    .padding(horizontal = 28.dp)
                    .testTag("stage-voice-draft"),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = draftText,
                    style = MaterialTheme.typography.titleMedium.copy(
                        fontWeight = FontWeight.Medium,
                        shadow = Shadow(
                            color = Color.Black.copy(alpha = 0.72f),
                            offset = Offset(0f, 1.5f),
                            blurRadius = 8f,
                        ),
                    ),
                    color = if (voiceHoldCancelArmed) Color(0xFFFF6B6B) else Color.White,
                    textAlign = TextAlign.Center,
                    maxLines = 6,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        // Transient 2-second notice pill avoiding the bottom bar (also shows active file upload progress)
        val effectiveNotice = transientNotice?.takeIf { it.isNotBlank() } ?: if (ui.fileInputBusy) {
            val pct = ((ui.fileInputProgress ?: 0f) * 100f).toInt().coerceIn(0, 100)
            L10n.tr("正在输入 {0}…", ui.fileInputLabel ?: L10n.tr("文件")) + " ($pct%)"
        } else {
            null
        }
        if (!effectiveNotice.isNullOrBlank() && launcherPresentation == StageLauncherPresentation.Hidden) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .padding(bottom = if (imeOpen) 56.dp else if (!isLandscape) 82.dp else 16.dp)
                    .clip(CircleShape)
                    .background(StageWorkspaceTokens.GlassFill)
                    .border(0.8.dp, StageWorkspaceTokens.GlassBorder, CircleShape)
                    .padding(horizontal = 14.dp, vertical = 7.dp)
                    .testTag("stage-notice-pill"),
            ) {
                Text(
                    text = effectiveNotice,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                    color = StageWorkspaceTokens.TextPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        // Unified 3-detent continuous interactive Stage Launcher (Hidden <-> QuickPeek <-> Full)
        StageInteractiveLauncherOverlay(
            presentation = launcherPresentation,
            sheetController = launcherSheetController,
            launcher = ui.stageLauncher,
            activeWindowId = ui.activeStageWindowId,
            secondaryWindowId = ui.hostState?.stage?.secondaryWindowId,
            canSnapSecondary = ui.supportsStageSnapSplit && ui.activeStageWindowId != null && ui.controlEnabled,
            dockCustomState = dockCustomState,
            onPresentationChange = { next ->
                launcherPresentation = next
                if (next != StageLauncherPresentation.Hidden) {
                    controller?.requestStageLauncher(includeThumbnails = true)
                }
            },
            onSelectWindow = { win ->
                launcherPresentation = StageLauncherPresentation.Hidden
                controller?.performStageWindowAction(
                    action = StageWindowActionKind.Focus,
                    windowId = win.windowId,
                    pid = win.pid,
                    bundleId = win.bundleId,
                    appName = win.appName,
                )
            },
            onSnapSecondaryWindow = { win ->
                launcherPresentation = StageLauncherPresentation.Hidden
                controller?.performStageWindowAction(
                    action = StageWindowActionKind.SnapSecondary,
                    windowId = win.windowId,
                    pid = win.pid,
                    bundleId = win.bundleId,
                    appName = win.appName,
                    splitRatio = 0.5,
                )
            },
            onCloseWindow = { win ->
                controller?.performStageWindowAction(
                    action = StageWindowActionKind.Close,
                    windowId = win.windowId,
                    pid = win.pid,
                    bundleId = win.bundleId,
                    appName = win.appName,
                )
            },
            onNewWindowForApp = { bundleId, appId, appName ->
                launcherPresentation = StageLauncherPresentation.Hidden
                controller?.performStageWindowAction(
                    action = StageWindowActionKind.NewWindow,
                    bundleId = bundleId,
                    appId = appId,
                    appName = appName,
                )
            },
            onOpenApp = { app ->
                launcherPresentation = StageLauncherPresentation.Hidden
                controller?.performStageWindowAction(
                    action = StageWindowActionKind.OpenApp,
                    pid = app.pid,
                    bundleId = app.bundleId,
                    appId = app.appId,
                    appName = app.appName,
                )
            },
            onToggleDockApp = { app ->
                val (next, added) = StageDockStore.toggle(context, state.hostId, app)
                dockCustomState = next
                val label = if (added) L10n.tr("已添加到程序坞") else L10n.tr("已从程序坞移除")
                onFeedback?.invoke(label)
            },
            onResetDock = {
                dockCustomState = StageDockStore.reset(context, state.hostId)
            },
            onRefresh = { controller?.requestStageLauncher(includeThumbnails = true) },
        )

        // Minimal Stage More sheet (ONLY Display mode, Pointer mode, Audio, Quality, Clipboard, Disconnect)
        if (moreSheetOpen) {
            StageMoreSheet(
                ui = ui,
                onSelectDisplayMode = { mode ->
                    moreSheetOpen = false
                    controller?.setStageMode(mode)
                },
                onSelectPointerMode = { mode ->
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    controller?.setPointerMode(mode)
                },
                onToggleAudio = {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    controller?.toggleAudio()
                },
                onToggleVirtualMic = onToggleVirtualMic,
                onTogglePrivacyCover = { next ->
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    controller?.setStagePrivacyCover(next)
                },
                onUnsnapSecondary = if (ui.hasStageSecondaryWindow && ui.controlEnabled) {
                    {
                        moreSheetOpen = false
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        controller?.performStageWindowAction(action = StageWindowActionKind.UnsnapSecondary)
                    }
                } else {
                    null
                },
                onSelectQuality = { preset ->
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    controller?.selectQuality(preset)
                },
                onOpenClipboard = {
                    moreSheetOpen = false
                    onOpenClipboard()
                },
                onQuickPasteClipboard = {
                    moreSheetOpen = false
                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    val text = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                        ?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                    if (text.isNotEmpty()) {
                        controller?.writeRemoteClipboard(text) { res ->
                            res.onSuccess {
                                onFeedback?.invoke(L10n.tr("已发送到电脑剪贴板"))
                            }.onFailure { err ->
                                transientNotice = err.message ?: L10n.tr("写入电脑剪贴板失败")
                            }
                        }
                    } else {
                        onOpenClipboard()
                    }
                },
                onSwitchToChat = onSwitchToChat?.let { switchChat ->
                    {
                        moreSheetOpen = false
                        performStageHapticTick(view, strong = false)
                        switchChat()
                    }
                },
                onDisconnect = {
                    moreSheetOpen = false
                    onDisconnect()
                },
                onDismiss = { moreSheetOpen = false },
            )
        }

        if (menuSheetOpen) {
            StageAppMenuSheet(
                ui = ui,
                onRequestSubmenu = { parentPath -> controller?.requestStageMenu(parentPath = parentPath) },
                onSearchQuery = { q -> controller?.requestStageMenu(query = q) },
                onInvokeItem = { item ->
                    menuSheetOpen = false
                    controller?.invokeStageMenuItem(item)
                },
                onDismiss = { menuSheetOpen = false },
            )
        }
    }
}

@Composable
private fun StagePortraitBottomBar(
    appKey: String?,
    appName: String,
    iconPngBase64: String?,
    controlEnabled: Boolean,
    hasSecondarySplit: Boolean = false,
    fileInputBusy: Boolean = false,
    voiceActive: Boolean = false,
    virtualMicEnabled: Boolean = false,
    virtualMicLevel: Float = 0f,
    sheetController: StageLauncherSheetController,
    onPrefetchLauncher: () -> Unit,
    onCommitLauncherPresentation: (StageLauncherPresentation) -> Unit,
    onOpenFullLauncher: () -> Unit,
    onUnsnapSecondary: (() -> Unit)? = null,
    onOpenMenu: () -> Unit,
    onToggleKeyboard: () -> Unit,
    onOpenFileInput: () -> Unit,
    voiceCallbacks: RemoteDesktopVoiceGestureCallbacks,
    onToggleVirtualMic: () -> Unit = {},
    onOpenMore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    val view = LocalView.current
    val halfTriggerPx = with(density) { 54.dp.toPx() }
    val fullTriggerPx = with(density) { 172.dp.toPx() }
    val maxThumbPullPx = with(density) { 300.dp.toPx() }
    val quickFlingVy = -with(density) { 420.dp.toPx() }
    val fullFlingVy = -with(density) { 1380.dp.toPx() }
    val minFlingPullPx = with(density) { 24.dp.toPx() }

    val currentOnPrefetch by rememberUpdatedState(onPrefetchLauncher)
    val currentOnCommit by rememberUpdatedState(onCommitLauncherPresentation)
    var dragUpPx by remember { mutableFloatStateOf(0f) }
    val handleActive = sheetController.isDragging
    val handleWidth by animateDpAsState(
        targetValue = if (handleActive) 44.dp else 34.dp,
        animationSpec = spring(stiffness = Spring.StiffnessMedium),
        label = "bottomBarHandleWidth",
    )

    Column(
        modifier = modifier
            .fillMaxWidth()
            .pointerInput(sheetController) {
                val velocityTracker = VelocityTracker()
                detectVerticalDragGestures(
                    onDragStart = {
                        dragUpPx = 0f
                        velocityTracker.resetTracking()
                        sheetController.beginBottomBarPull(currentOnPrefetch)
                    },
                    onVerticalDrag = { change, dragAmount ->
                        if (dragAmount < 0f || dragUpPx > 0f) {
                            change.consume()
                            velocityTracker.addPosition(change.uptimeMillis, change.position)
                            dragUpPx = (dragUpPx - dragAmount).coerceAtLeast(0f)
                            sheetController.updateBottomBarPull(
                                rawPullUpPx = dragUpPx,
                                halfTriggerPx = halfTriggerPx,
                                fullTriggerPx = fullTriggerPx,
                                maxThumbPullPx = maxThumbPullPx,
                                view = view,
                            )
                        }
                    },
                    onDragEnd = {
                        val vy = velocityTracker.calculateVelocity().y
                        sheetController.endBottomBarPull(
                            rawPullUpPx = dragUpPx,
                            velocityYPxPerSec = vy,
                            quickFlingVy = quickFlingVy,
                            fullFlingVy = fullFlingVy,
                            minFlingPullPx = minFlingPullPx,
                            onCommit = currentOnCommit,
                        )
                        dragUpPx = 0f
                    },
                    onDragCancel = {
                        dragUpPx = 0f
                        sheetController.cancelDrag(StageLauncherPresentation.Hidden)
                    },
                )
            },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        // Tactile drag handle (also tappable to peek Windows & Dock!)
        Box(
            modifier = Modifier
                .clip(CircleShape)
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                ) {
                    performStageHapticTick(view, strong = false)
                    currentOnCommit(StageLauncherPresentation.QuickPeek)
                    sheetController.animateToTarget(StageLauncherPresentation.QuickPeek)
                }
                .padding(horizontal = 16.dp, vertical = 2.dp),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .width(handleWidth)
                    .height(4.dp)
                    .clip(CircleShape)
                    .background(
                        if (handleActive) Color.White.copy(alpha = 0.86f) else StageWorkspaceTokens.Handle,
                    ),
            )
        }

        // Single clean floating glass capsule
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(48.dp)
                .clip(CircleShape)
                .background(StageWorkspaceTokens.GlassFill)
                .border(0.85.dp, StageWorkspaceTokens.GlassBorder, CircleShape)
                .padding(horizontal = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            // [AppIcon AppName ⌃]
            Row(
                modifier = Modifier
                    .weight(1f)
                    .height(38.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button, onClick = onOpenFullLauncher)
                    .padding(horizontal = 8.dp)
                    .testTag("stage-bottom-app-pill"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                StageAppIcon(
                    appKey = appKey,
                    appName = appName,
                    iconPngBase64 = iconPngBase64,
                    size = 24.dp,
                )
                Text(
                    text = appName,
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                    color = StageWorkspaceTokens.TextPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Icon(
                    imageVector = Icons.Rounded.KeyboardArrowUp,
                    contentDescription = null,
                    tint = StageWorkspaceTokens.TextMuted,
                    modifier = Modifier.size(16.dp),
                )
            }

            if (controlEnabled && hasSecondarySplit && onUnsnapSecondary != null) {
                StageBarIconButton(
                    icon = Icons.Rounded.KeyboardArrowDown,
                    contentDescription = L10n.tr("退出分屏"),
                    onClick = onUnsnapSecondary,
                    modifier = Modifier.testTag("stage-bottom-unsnap"),
                )
            }

            if (controlEnabled) {
                StageBarIconButton(
                    icon = OrbisSymbols.Menu,
                    contentDescription = L10n.tr("应用菜单"),
                    onClick = onOpenMenu,
                    modifier = Modifier.testTag("stage-bottom-menu"),
                )
                StageBarIconButton(
                    icon = OrbisSymbols.Keyboard,
                    contentDescription = L10n.tr("键盘"),
                    onClick = onToggleKeyboard,
                    modifier = Modifier.testTag("stage-bottom-keyboard"),
                )
                StageBarIconButton(
                    icon = Icons.Rounded.AttachFile,
                    contentDescription = L10n.tr("输入图片或文件"),
                    enabled = !fileInputBusy,
                    onClick = onOpenFileInput,
                    modifier = Modifier.testTag("stage-bottom-file-input"),
                )
                StageBarVoiceHoldButton(
                    active = voiceActive,
                    callbacks = voiceCallbacks,
                    modifier = Modifier.testTag("stage-bottom-voice"),
                )
                if (virtualMicEnabled) {
                    StageVirtualMicActiveButton(
                        level = virtualMicLevel,
                        onClick = onToggleVirtualMic,
                        modifier = Modifier.testTag("stage-bottom-virtual-mic"),
                    )
                }
            }
            StageBarIconButton(
                icon = OrbisSymbols.MoreHoriz,
                contentDescription = L10n.tr("更多"),
                onClick = onOpenMore,
                modifier = Modifier.testTag("stage-bottom-more"),
            )
        }
    }
}

@Composable
private fun StageLandscapeRightRail(
    appKey: String?,
    appName: String,
    iconPngBase64: String?,
    pointerMode: RemoteDesktopPointerMode,
    controlEnabled: Boolean,
    fileInputBusy: Boolean = false,
    voiceActive: Boolean = false,
    virtualMicEnabled: Boolean = false,
    virtualMicLevel: Float = 0f,
    onOpenLauncher: () -> Unit,
    onOpenMenu: () -> Unit,
    onToggleKeyboard: () -> Unit,
    onOpenFileInput: () -> Unit,
    voiceCallbacks: RemoteDesktopVoiceGestureCallbacks,
    onToggleVirtualMic: () -> Unit = {},
    onTogglePointerMode: () -> Unit,
    onOpenClipboard: () -> Unit,
    onHideRail: () -> Unit,
    onOpenMore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .width(46.dp)
            .clip(RoundedCornerShape(23.dp))
            .background(StageWorkspaceTokens.GlassFill)
            .border(0.85.dp, StageWorkspaceTokens.GlassBorder, RoundedCornerShape(23.dp))
            .padding(vertical = 6.dp)
            .testTag("stage-landscape-rail"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box(
            modifier = Modifier
                .size(38.dp)
                .clip(CircleShape)
                .clickable(role = Role.Button, onClick = onOpenLauncher)
                .semantics { contentDescription = L10n.tr("应用与窗口") },
            contentAlignment = Alignment.Center,
        ) {
            StageAppIcon(
                appKey = appKey,
                appName = appName,
                iconPngBase64 = iconPngBase64,
                size = 24.dp,
            )
        }
        if (controlEnabled) {
            StageBarIconButton(
                icon = OrbisSymbols.Menu,
                contentDescription = L10n.tr("应用菜单"),
                onClick = onOpenMenu,
            )
            StageBarIconButton(
                icon = OrbisSymbols.Keyboard,
                contentDescription = L10n.tr("键盘"),
                onClick = onToggleKeyboard,
            )
            StageBarIconButton(
                icon = Icons.Rounded.AttachFile,
                contentDescription = L10n.tr("输入图片或文件"),
                enabled = !fileInputBusy,
                onClick = onOpenFileInput,
                modifier = Modifier.testTag("stage-rail-file-input"),
            )
            StageBarVoiceHoldButton(
                active = voiceActive,
                callbacks = voiceCallbacks,
                modifier = Modifier.testTag("stage-rail-voice"),
            )
            if (virtualMicEnabled) {
                StageVirtualMicActiveButton(
                    level = virtualMicLevel,
                    onClick = onToggleVirtualMic,
                    modifier = Modifier.testTag("stage-rail-virtual-mic"),
                )
            }
            StageBarIconButton(
                icon = if (pointerMode == RemoteDesktopPointerMode.DirectTouch) Icons.Rounded.TouchApp else Icons.Rounded.Mouse,
                contentDescription = if (pointerMode == RemoteDesktopPointerMode.DirectTouch) L10n.tr("直点触控") else L10n.tr("玻璃触控板"),
                onClick = onTogglePointerMode,
            )
            StageBarIconButton(
                icon = Icons.Rounded.ContentPaste,
                contentDescription = L10n.tr("剪贴板"),
                onClick = onOpenClipboard,
            )
        }
        StageBarIconButton(
            icon = Icons.Rounded.VisibilityOff,
            contentDescription = L10n.tr("隐藏"),
            onClick = onHideRail,
        )
        StageBarIconButton(
            icon = OrbisSymbols.MoreHoriz,
            contentDescription = L10n.tr("更多"),
            onClick = onOpenMore,
        )
    }
}

@Composable
private fun StageBarIconButton(
    icon: ImageVector,
    contentDescription: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .size(36.dp)
            .clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { this.contentDescription = contentDescription },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = StageWorkspaceTokens.TextPrimary.copy(alpha = if (enabled) 0.90f else 0.35f),
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun StageVirtualMicActiveButton(
    level: Float,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val fillAlpha = (0.24f + level.coerceIn(0f, 1f) * 0.34f).coerceIn(0.24f, 0.58f)
    Box(
        modifier = modifier
            .size(36.dp)
            .clip(CircleShape)
            .background(Color(0xFF10B981).copy(alpha = fillAlpha))
            .border(1.dp, Color(0xFF34D399).copy(alpha = 0.85f), CircleShape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics {
                this.contentDescription = L10n.tr("关闭电脑麦克风")
                this.selected = true
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = RemoteDesktopSymbols.VirtualMic,
            contentDescription = null,
            tint = Color(0xFF6EE7B7),
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun StageBarVoiceHoldButton(
    active: Boolean,
    callbacks: RemoteDesktopVoiceGestureCallbacks,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .size(36.dp)
            .clip(CircleShape)
            .background(if (active) Color(0xFFE5484D) else Color.Transparent)
            .remoteDesktopVoiceGesture(callbacks)
            .semantics {
                this.contentDescription = L10n.tr("按住语音输入")
                if (active) this.selected = true
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = RemoteDesktopSymbols.VoiceMic,
            contentDescription = null,
            tint = if (active) Color.White else StageWorkspaceTokens.TextPrimary.copy(alpha = 0.90f),
            modifier = Modifier.size(18.dp),
        )
    }
}

/**
 * Compact single-row modifier + arrow key bar floated directly above the live soft keyboard.
 * Modifiers support tap-arm (sticky once) and long-press-lock.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageImeModifierBar(
    stickyModifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    onToggleModifier: (RemoteDesktopModifier) -> Unit,
    onLockModifier: (RemoteDesktopModifier) -> Unit,
    onSendKey: (String) -> Unit,
    onHideKeyboard: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .height(44.dp)
            .background(StageWorkspaceTokens.GlassFill)
            .border(0.6.dp, StageWorkspaceTokens.GlassBorder)
            .padding(horizontal = 6.dp)
            .testTag("stage-ime-modifier-bar"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            StageKeyCap(label = "Esc", onClick = { onSendKey("Escape") })
            StageKeyCap(label = "Tab", onClick = { onSendKey("Tab") })
            StageModifierCap(
                label = "Ctrl",
                armed = RemoteDesktopModifier.Ctrl in stickyModifiers,
                locked = RemoteDesktopModifier.Ctrl in lockedModifiers,
                onTap = { onToggleModifier(RemoteDesktopModifier.Ctrl) },
                onLongPress = { onLockModifier(RemoteDesktopModifier.Ctrl) },
            )
            StageModifierCap(
                label = "Opt",
                armed = RemoteDesktopModifier.Alt in stickyModifiers,
                locked = RemoteDesktopModifier.Alt in lockedModifiers,
                onTap = { onToggleModifier(RemoteDesktopModifier.Alt) },
                onLongPress = { onLockModifier(RemoteDesktopModifier.Alt) },
            )
            StageModifierCap(
                label = "Cmd",
                armed = RemoteDesktopModifier.Meta in stickyModifiers,
                locked = RemoteDesktopModifier.Meta in lockedModifiers,
                onTap = { onToggleModifier(RemoteDesktopModifier.Meta) },
                onLongPress = { onLockModifier(RemoteDesktopModifier.Meta) },
            )
            StageModifierCap(
                label = "Shift",
                armed = RemoteDesktopModifier.Shift in stickyModifiers,
                locked = RemoteDesktopModifier.Shift in lockedModifiers,
                onTap = { onToggleModifier(RemoteDesktopModifier.Shift) },
                onLongPress = { onLockModifier(RemoteDesktopModifier.Shift) },
            )
            StageArrowCap(
                icon = Icons.Rounded.KeyboardArrowLeft,
                contentDescription = L10n.tr("左方向键"),
                onClick = { onSendKey("ArrowLeft") },
            )
            StageArrowCap(
                icon = Icons.Rounded.KeyboardArrowUp,
                contentDescription = L10n.tr("上方向键"),
                onClick = { onSendKey("ArrowUp") },
            )
            StageArrowCap(
                icon = Icons.Rounded.KeyboardArrowDown,
                contentDescription = L10n.tr("下方向键"),
                onClick = { onSendKey("ArrowDown") },
            )
            StageArrowCap(
                icon = Icons.Rounded.KeyboardArrowRight,
                contentDescription = L10n.tr("右方向键"),
                onClick = { onSendKey("ArrowRight") },
            )
        }
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(StageWorkspaceTokens.KeyFill)
                .clickable(role = Role.Button, onClick = onHideKeyboard)
                .semantics { contentDescription = L10n.tr("隐藏键盘") },
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.Rounded.KeyboardHide,
                contentDescription = null,
                tint = StageWorkspaceTokens.TextPrimary,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun StageKeyCap(
    label: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .height(32.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(StageWorkspaceTokens.KeyFill)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.5.sp, fontWeight = FontWeight.Medium),
            color = StageWorkspaceTokens.TextPrimary,
            maxLines = 1,
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageModifierCap(
    label: String,
    armed: Boolean,
    locked: Boolean,
    onTap: () -> Unit,
    onLongPress: () -> Unit,
) {
    val bg = when {
        locked -> StageWorkspaceTokens.KeyLockedFill
        armed -> StageWorkspaceTokens.KeyArmedFill
        else -> StageWorkspaceTokens.KeyFill
    }
    Box(
        modifier = Modifier
            .height(32.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(bg)
            .then(
                if (locked) Modifier.border(1.dp, Color.White.copy(alpha = 0.7f), RoundedCornerShape(8.dp))
                else Modifier,
            )
            .combinedClickable(
                role = Role.Button,
                onClick = onTap,
                onLongClick = onLongPress,
            )
            .semantics { selected = armed || locked }
            .padding(horizontal = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = if (locked) "$label·" else label,
            style = MaterialTheme.typography.labelSmall.copy(
                fontSize = 11.5.sp,
                fontWeight = if (armed || locked) FontWeight.SemiBold else FontWeight.Medium,
            ),
            color = StageWorkspaceTokens.TextPrimary,
            maxLines = 1,
        )
    }
}

@Composable
private fun StageArrowCap(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(32.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(StageWorkspaceTokens.KeyFill)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { this.contentDescription = contentDescription },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = StageWorkspaceTokens.TextPrimary,
            modifier = Modifier.size(18.dp),
        )
    }
}

/**
 * Minimal Stage More sheet strictly limited to ADR-0139 §6 controls:
 * Display mode, Pointer mode, Audio toggle, Quality preset, Clipboard, and Disconnect.
 */
@Composable
private fun StageMoreSheet(
    ui: RemoteDesktopUiState,
    onSelectDisplayMode: (RemoteDesktopStageMode) -> Unit,
    onSelectPointerMode: (RemoteDesktopPointerMode) -> Unit,
    onToggleAudio: () -> Unit,
    onToggleVirtualMic: () -> Unit = {},
    onTogglePrivacyCover: (Boolean) -> Unit,
    onUnsnapSecondary: (() -> Unit)? = null,
    onSelectQuality: (RemoteDesktopQualityPreset) -> Unit,
    onOpenClipboard: () -> Unit,
    onQuickPasteClipboard: () -> Unit,
    onSwitchToChat: (() -> Unit)? = null,
    onDisconnect: () -> Unit,
    onDismiss: () -> Unit,
) {
    val density = LocalDensity.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val enterProgress = remember { Animatable(0f) }
    val dragOffsetY = remember { Animatable(0f) }
    var isDragging by remember { mutableStateOf(false) }
    var crossedDismiss by remember { mutableStateOf(false) }
    var closing by remember { mutableStateOf(false) }
    val currentOnDismiss by rememberUpdatedState(onDismiss)
    val dismissThresholdPx = with(density) { 72.dp.toPx() }
    val flingDismissVy = with(density) { 780.dp.toPx() }

    LaunchedEffect(Unit) {
        enterProgress.animateTo(
            targetValue = 1f,
            animationSpec = spring(dampingRatio = 0.86f, stiffness = 460f),
        )
    }

    fun animateDismiss() {
        if (closing) return
        closing = true
        scope.launch {
            enterProgress.animateTo(
                targetValue = 0f,
                animationSpec = tween(durationMillis = 170, easing = FastOutLinearInEasing),
            )
            currentOnDismiss()
        }
    }

    BackHandler(onBack = ::animateDismiss)

    val handleWidth by animateDpAsState(
        targetValue = when {
            crossedDismiss -> 48.dp
            isDragging -> 42.dp
            else -> 36.dp
        },
        animationSpec = spring(stiffness = Spring.StiffnessMedium),
        label = "moreSheetHandleWidth",
    )

    val dragProgress = (dragOffsetY.value.coerceAtLeast(0f) / (dismissThresholdPx * 3.2f)).coerceIn(0f, 1f)
    val scrimAlpha = (0.54f * enterProgress.value * (1f - dragProgress * 0.75f)).coerceIn(0f, 0.54f)
    val slideDistancePx = with(density) { 360.dp.toPx() }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .testTag("stage-more-sheet"),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = scrimAlpha }
                .background(Color.Black)
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = ::animateDismiss,
                ),
        )
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .graphicsLayer {
                    val entranceY = (1f - enterProgress.value) * slideDistancePx
                    val dragY = if (dragOffsetY.value >= 0f) {
                        dragOffsetY.value
                    } else {
                        -sqrt(-dragOffsetY.value) * 3.2f
                    }
                    translationY = entranceY + dragY
                    alpha = enterProgress.value
                }
                .clip(RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp))
                .background(Color(0xF7111319))
                .border(
                    width = 0.8.dp,
                    color = StageWorkspaceTokens.GlassBorder,
                    shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
                )
                .pointerInput(Unit) {
                    val velocityTracker = VelocityTracker()
                    detectVerticalDragGestures(
                        onDragStart = {
                            if (closing) return@detectVerticalDragGestures
                            velocityTracker.resetTracking()
                            isDragging = true
                            crossedDismiss = false
                        },
                        onVerticalDrag = { change, dragAmount ->
                            if (closing) return@detectVerticalDragGestures
                            change.consume()
                            velocityTracker.addPosition(change.uptimeMillis, change.position)
                            val next = dragOffsetY.value + dragAmount
                            val nowCrossed = next >= dismissThresholdPx
                            if (nowCrossed != crossedDismiss) {
                                crossedDismiss = nowCrossed
                                performStageHapticTick(view, strong = false)
                            }
                            scope.launch { dragOffsetY.snapTo(next) }
                        },
                        onDragEnd = {
                            isDragging = false
                            val vy = velocityTracker.calculateVelocity().y
                            if (dragOffsetY.value >= dismissThresholdPx || vy >= flingDismissVy) {
                                animateDismiss()
                            } else {
                                crossedDismiss = false
                                scope.launch {
                                    dragOffsetY.animateTo(
                                        targetValue = 0f,
                                        animationSpec = spring(dampingRatio = 0.82f, stiffness = 500f),
                                    )
                                }
                            }
                        },
                        onDragCancel = {
                            isDragging = false
                            crossedDismiss = false
                            scope.launch {
                                dragOffsetY.animateTo(
                                    targetValue = 0f,
                                    animationSpec = spring(dampingRatio = 0.85f, stiffness = 500f),
                                )
                            }
                        },
                    )
                }
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = {},
                )
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(
                modifier = Modifier
                    .align(Alignment.CenterHorizontally)
                    .width(handleWidth)
                    .height(4.5.dp)
                    .clip(CircleShape)
                    .background(
                        if (isDragging) Color.White.copy(alpha = 0.88f) else StageWorkspaceTokens.Handle,
                    ),
            )

            // 1. Display mode
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = L10n.tr("显示模式"),
                    style = MaterialTheme.typography.labelSmall,
                    color = StageWorkspaceTokens.TextMuted,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    StageSegmentChip(
                        label = L10n.tr("一窗一屏"),
                        selected = ui.stageMode == RemoteDesktopStageMode.Stage,
                        onClick = { onSelectDisplayMode(RemoteDesktopStageMode.Stage) },
                        modifier = Modifier.weight(1f).testTag("stage-mode-single"),
                    )
                    StageSegmentChip(
                        label = L10n.tr("完整桌面"),
                        selected = ui.stageMode == RemoteDesktopStageMode.Desktop,
                        onClick = { onSelectDisplayMode(RemoteDesktopStageMode.Desktop) },
                        modifier = Modifier.weight(1f).testTag("stage-mode-desktop"),
                    )
                }
            }

            // 2. Pointer mode
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StageSegmentChip(
                    label = L10n.tr("直点触控"),
                    selected = ui.pointerMode == RemoteDesktopPointerMode.DirectTouch,
                    onClick = { onSelectPointerMode(RemoteDesktopPointerMode.DirectTouch) },
                    modifier = Modifier.weight(1f),
                )
                StageSegmentChip(
                    label = L10n.tr("玻璃触控板"),
                    selected = ui.pointerMode == RemoteDesktopPointerMode.Trackpad,
                    onClick = { onSelectPointerMode(RemoteDesktopPointerMode.Trackpad) },
                    modifier = Modifier.weight(1f),
                )
            }

            // 3. Quality preset
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StageSegmentChip(
                    label = L10n.tr("自动"),
                    selected = ui.quality == RemoteDesktopQualityPreset.Auto,
                    onClick = { onSelectQuality(RemoteDesktopQualityPreset.Auto) },
                    modifier = Modifier.weight(1f),
                )
                StageSegmentChip(
                    label = L10n.tr("清晰"),
                    selected = ui.quality == RemoteDesktopQualityPreset.Sharp,
                    onClick = { onSelectQuality(RemoteDesktopQualityPreset.Sharp) },
                    modifier = Modifier.weight(1f),
                )
                StageSegmentChip(
                    label = L10n.tr("流畅"),
                    selected = ui.quality == RemoteDesktopQualityPreset.Fluency,
                    onClick = { onSelectQuality(RemoteDesktopQualityPreset.Fluency) },
                    modifier = Modifier.weight(1f),
                )
            }

            // 3b. Mac physical screen privacy black curtain toggle
            if (ui.isStageModeActive) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(Color.White.copy(alpha = 0.08f))
                        .clickable { onTogglePrivacyCover(!ui.stagePrivacyCover) }
                        .padding(horizontal = 14.dp, vertical = 8.dp)
                        .testTag("stage-privacy-cover-toggle"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.VisibilityOff,
                        contentDescription = null,
                        tint = StageWorkspaceTokens.TextPrimary.copy(alpha = 0.88f),
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = L10n.tr("物理屏隐私黑屏"),
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                        color = StageWorkspaceTokens.TextPrimary,
                        modifier = Modifier.weight(1f),
                    )
                    Switch(
                        checked = ui.stagePrivacyCover,
                        onCheckedChange = onTogglePrivacyCover,
                    )
                }
            }

            // 3c. Phone as PC Virtual Microphone toggle
            if (ui.controlEnabled || ui.micEnabled) {
                val micSupported = ui.hostState?.micSupported != false
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(
                            if (ui.micEnabled) Color(0xFF10B981).copy(alpha = 0.16f)
                            else Color.White.copy(alpha = 0.08f),
                        )
                        .then(
                            if (ui.micEnabled) {
                                Modifier.border(0.85.dp, Color(0xFF34D399).copy(alpha = 0.55f), RoundedCornerShape(12.dp))
                            } else {
                                Modifier
                            },
                        )
                        .clickable { onToggleVirtualMic() }
                        .padding(horizontal = 14.dp, vertical = 8.dp)
                        .testTag("stage-virtual-mic-toggle"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = RemoteDesktopSymbols.VirtualMic,
                        contentDescription = null,
                        tint = if (ui.micEnabled) Color(0xFF6EE7B7) else StageWorkspaceTokens.TextPrimary.copy(alpha = 0.88f),
                        modifier = Modifier.size(18.dp),
                    )
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(1.dp),
                    ) {
                        Text(
                            text = L10n.tr("手机作为电脑麦克风"),
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                            color = StageWorkspaceTokens.TextPrimary,
                        )
                        val sub = when {
                            !micSupported ->
                                if (ui.hostState?.platform == "darwin") L10n.tr("未检测到虚拟麦克风（推荐 BlackHole 2ch）")
                                else L10n.tr("未检测到虚拟声卡（推荐 VB-Cable）")
                            ui.micEnabled && !ui.micDeviceName.isNullOrBlank() ->
                                L10n.tr("正在实时传声至 {0}", ui.micDeviceName.orEmpty())
                            !ui.micDeviceName.isNullOrBlank() ->
                                ui.micDeviceName.orEmpty()
                            else ->
                                L10n.tr("电脑微信、会议、浏览器可直接收音")
                        }
                        Text(
                            text = sub,
                            style = MaterialTheme.typography.labelSmall,
                            color = if (ui.micEnabled) Color(0xFF6EE7B7) else StageWorkspaceTokens.TextMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Switch(
                        checked = ui.micEnabled,
                        onCheckedChange = { onToggleVirtualMic() },
                    )
                }
            }

            if (onUnsnapSecondary != null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(Color.White.copy(alpha = 0.10f))
                        .clickable(role = Role.Button, onClick = onUnsnapSecondary)
                        .padding(horizontal = 14.dp, vertical = 10.dp)
                        .testTag("stage-more-unsnap"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.Center,
                ) {
                    Text(
                        text = L10n.tr("退出分屏"),
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = StageWorkspaceTokens.TextPrimary,
                    )
                }
            }

            // 4. Audio + Clipboard + Disconnect row
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                StageActionTile(
                    icon = if (ui.audioEnabled) Icons.AutoMirrored.Rounded.VolumeUp else Icons.AutoMirrored.Rounded.VolumeOff,
                    label = if (ui.audioEnabled) L10n.tr("声音开") else L10n.tr("静音"),
                    active = ui.audioEnabled,
                    onClick = onToggleAudio,
                    modifier = Modifier.weight(1f),
                )
                StageActionTile(
                    icon = Icons.Rounded.ContentPaste,
                    label = L10n.tr("剪贴板"),
                    active = false,
                    onClick = onOpenClipboard,
                    onLongClick = onQuickPasteClipboard,
                    modifier = Modifier.weight(1f),
                )
                if (onSwitchToChat != null) {
                    StageActionTile(
                        icon = OrbisSymbols.ChatBubble,
                        label = L10n.tr("切到对话"),
                        active = false,
                        onClick = onSwitchToChat,
                        modifier = Modifier.weight(1f).testTag("stage-more-chat"),
                    )
                }
                StageActionTile(
                    icon = Icons.Rounded.PowerSettingsNew,
                    label = L10n.tr("断开"),
                    active = false,
                    destructive = true,
                    onClick = onDisconnect,
                    modifier = Modifier.weight(1f).testTag("stage-disconnect"),
                )
            }
        }
    }
}

@Composable
private fun StageSegmentChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .height(40.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(if (selected) Color.White.copy(alpha = 0.20f) else Color.White.copy(alpha = 0.07f))
            .border(
                width = if (selected) 1.dp else 0.7.dp,
                color = if (selected) Color.White.copy(alpha = 0.50f) else StageWorkspaceTokens.GlassBorder,
                shape = RoundedCornerShape(12.dp),
            )
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { this.selected = selected },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium.copy(
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            ),
            color = StageWorkspaceTokens.TextPrimary,
            maxLines = 1,
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageActionTile(
    icon: ImageVector,
    label: String,
    active: Boolean,
    destructive: Boolean = false,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val bg = when {
        destructive -> Color(0x33EF4444)
        active -> Color.White.copy(alpha = 0.18f)
        else -> Color.White.copy(alpha = 0.08f)
    }
    val fg = if (destructive) Color(0xFFFCA5A5) else StageWorkspaceTokens.TextPrimary
    Row(
        modifier = modifier
            .height(42.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(bg)
            .combinedClickable(
                role = Role.Button,
                onClick = onClick,
                onLongClick = onLongClick,
            )
            .padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = fg,
            modifier = Modifier.size(16.dp),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
            color = fg,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun StageAppMenuSheet(
    ui: RemoteDesktopUiState,
    onRequestSubmenu: (List<Int>) -> Unit,
    onSearchQuery: (String) -> Unit,
    onInvokeItem: (StageMenuItemUi) -> Unit,
    onDismiss: () -> Unit,
) {
    val density = LocalDensity.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val currentOnDismiss by rememberUpdatedState(onDismiss)
    var expanded by remember { mutableStateOf(false) }
    var isDragging by remember { mutableStateOf(false) }
    var closing by remember { mutableStateOf(false) }
    var detentNotch by remember { mutableStateOf(0) }
    val enterProgress = remember { Animatable(0f) }
    val dragDismissOffsetY = remember { Animatable(0f) }
    val listScrollState = rememberScrollState()

    LaunchedEffect(Unit) {
        enterProgress.animateTo(
            targetValue = 1f,
            animationSpec = spring(dampingRatio = 0.86f, stiffness = 460f),
        )
    }

    fun animateDismiss() {
        if (closing) return
        closing = true
        scope.launch {
            enterProgress.animateTo(
                targetValue = 0f,
                animationSpec = tween(durationMillis = 170, easing = FastOutLinearInEasing),
            )
            currentOnDismiss()
        }
    }

    BackHandler(onBack = ::animateDismiss)
    var searchQuery by remember { mutableStateOf("") }
    var selectedRootPath by remember { mutableStateOf<List<Int>?>(null) }
    var drillStack by remember { mutableStateOf<List<Pair<String, List<Int>>>>(emptyList()) }

    val activeRootPath = selectedRootPath ?: ui.stageMenu.topItems.firstOrNull()?.menuPath
    val activeParentPath = drillStack.lastOrNull()?.second ?: activeRootPath
    val trimmedQuery = searchQuery.trim()
    val displayedItems = remember(trimmedQuery, activeParentPath, ui.stageMenu) {
        if (trimmedQuery.isNotEmpty()) {
            ui.stageMenu.searchItems
        } else {
            val key = activeParentPath?.joinToString(".")
            if (key != null) ui.stageMenu.childrenByPathKey[key].orEmpty() else emptyList()
        }
    }

    LaunchedEffect(activeRootPath) {
        val path = activeRootPath ?: return@LaunchedEffect
        val key = path.joinToString(".")
        if (!ui.stageMenu.childrenByPathKey.containsKey(key)) {
            onRequestSubmenu(path)
        }
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .testTag("stage-app-menu-sheet"),
    ) {
        val maxContainerPx = with(density) { maxHeight.toPx() }.coerceAtLeast(420f)
        val compactPx = (maxContainerPx * 0.56f).coerceAtLeast(with(density) { 320.dp.toPx() })
        val expandedPx = (maxContainerPx * 0.88f).coerceAtLeast(compactPx + 120f)
        val sheetHeightPx = remember { Animatable(compactPx) }
        val expandThresholdPx = with(density) { 54.dp.toPx() }
        val dismissThresholdPx = with(density) { 68.dp.toPx() }
        val flingVyThreshold = with(density) { 760.dp.toPx() }

        LaunchedEffect(expanded, compactPx, expandedPx) {
            if (!isDragging) {
                val target = if (expanded) expandedPx else compactPx
                sheetHeightPx.animateTo(
                    targetValue = target,
                    animationSpec = spring(dampingRatio = 0.85f, stiffness = 440f),
                )
            }
        }

        fun applyMenuDragDelta(dyPx: Float) {
            if (closing) return
            if (dragDismissOffsetY.value > 0f) {
                val nextDown = dragDismissOffsetY.value + dyPx
                if (nextDown >= 0f) {
                    val nextNotch = if (nextDown >= dismissThresholdPx) -2 else 0
                    if (nextNotch != detentNotch) {
                        detentNotch = nextNotch
                        performStageHapticTick(view, strong = false)
                    }
                    scope.launch { dragDismissOffsetY.snapTo(nextDown) }
                } else {
                    scope.launch {
                        dragDismissOffsetY.snapTo(0f)
                        sheetHeightPx.snapTo((compactPx - nextDown).coerceIn(compactPx, expandedPx))
                    }
                }
            } else {
                val candidateH = sheetHeightPx.value - dyPx
                if (candidateH < compactPx) {
                    val overflowDown = compactPx - candidateH
                    val nextNotch = if (overflowDown >= dismissThresholdPx) -2 else 0
                    if (nextNotch != detentNotch) {
                        detentNotch = nextNotch
                        performStageHapticTick(view, strong = false)
                    }
                    scope.launch {
                        sheetHeightPx.snapTo(compactPx)
                        dragDismissOffsetY.snapTo(overflowDown)
                    }
                } else {
                    val clampedH = candidateH.coerceAtMost(expandedPx * 1.02f)
                    val nextNotch = when {
                        !expanded && clampedH >= compactPx + expandThresholdPx -> 1
                        expanded && clampedH <= expandedPx - expandThresholdPx -> -1
                        else -> 0
                    }
                    if (nextNotch != detentNotch) {
                        detentNotch = nextNotch
                        performStageHapticTick(view, strong = nextNotch == 1)
                    }
                    scope.launch { sheetHeightPx.snapTo(clampedH) }
                }
            }
        }

        fun finishMenuDrag(vyPxPerSec: Float) {
            isDragging = false
            val notch = detentNotch
            detentNotch = 0
            if (dragDismissOffsetY.value >= dismissThresholdPx || (!expanded && vyPxPerSec >= flingVyThreshold)) {
                animateDismiss()
                return
            }
            scope.launch {
                dragDismissOffsetY.animateTo(
                    targetValue = 0f,
                    animationSpec = spring(dampingRatio = 0.85f, stiffness = 480f),
                )
            }
            val nextExpanded = when {
                notch == 1 || vyPxPerSec <= -flingVyThreshold -> true
                notch == -1 || (expanded && vyPxPerSec >= flingVyThreshold) -> false
                else -> sheetHeightPx.value >= (compactPx + expandedPx) * 0.5f
            }
            expanded = nextExpanded
            val targetPx = if (nextExpanded) expandedPx else compactPx
            scope.launch {
                sheetHeightPx.animateTo(
                    targetValue = targetPx,
                    animationSpec = spring(dampingRatio = 0.85f, stiffness = 440f),
                )
            }
        }

        val headerDragModifier = Modifier.pointerInput(Unit) {
            val velocityTracker = VelocityTracker()
            detectVerticalDragGestures(
                onDragStart = {
                    if (closing) return@detectVerticalDragGestures
                    velocityTracker.resetTracking()
                    detentNotch = 0
                    isDragging = true
                },
                onVerticalDrag = { change, dragAmount ->
                    change.consume()
                    velocityTracker.addPosition(change.uptimeMillis, change.position)
                    applyMenuDragDelta(dragAmount)
                },
                onDragEnd = {
                    finishMenuDrag(velocityTracker.calculateVelocity().y)
                },
                onDragCancel = {
                    isDragging = false
                    detentNotch = 0
                    scope.launch {
                        dragDismissOffsetY.animateTo(0f, spring(stiffness = 480f))
                        sheetHeightPx.animateTo(if (expanded) expandedPx else compactPx, spring(stiffness = 440f))
                    }
                },
            )
        }

        val menuNestedScroll = remember(listScrollState) {
            object : NestedScrollConnection {
                override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                    if (source != NestedScrollSource.UserInput) return Offset.Zero
                    val atTop = listScrollState.value == 0
                    val draggingSheet = dragDismissOffsetY.value > 0.5f ||
                        (!expanded && available.y < 0f && sheetHeightPx.value < expandedPx - 1f)
                    if ((atTop && available.y > 0f) || draggingSheet) {
                        if (!isDragging) {
                            detentNotch = 0
                            isDragging = true
                        }
                        applyMenuDragDelta(available.y)
                        return Offset(0f, available.y)
                    }
                    return Offset.Zero
                }

                override suspend fun onPreFling(available: Velocity): Velocity {
                    if (isDragging) {
                        finishMenuDrag(available.y)
                        return available
                    }
                    return Velocity.Zero
                }
            }
        }

        val handleWidth by animateDpAsState(
            targetValue = when {
                detentNotch != 0 -> 48.dp
                isDragging -> 42.dp
                else -> 36.dp
            },
            animationSpec = spring(stiffness = Spring.StiffnessMedium),
            label = "menuSheetHandleWidth",
        )
        val dragFade = (dragDismissOffsetY.value / (dismissThresholdPx * 3.0f)).coerceIn(0f, 1f)
        val scrimAlpha = (0.54f * enterProgress.value * (1f - dragFade * 0.75f)).coerceIn(0f, 0.54f)

        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = scrimAlpha }
                .background(Color.Black)
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = ::animateDismiss,
                ),
        )

        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .height(with(density) { sheetHeightPx.value.toDp() })
                .graphicsLayer {
                    val entranceY = (1f - enterProgress.value) * compactPx
                    translationY = entranceY + dragDismissOffsetY.value
                    alpha = enterProgress.value
                }
                .clip(RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp))
                .background(Color(0xF7111319))
                .border(
                    width = 0.8.dp,
                    color = StageWorkspaceTokens.GlassBorder,
                    shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
                )
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = {},
                )
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(headerDragModifier)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                    ) {
                        performStageHapticTick(view, strong = !expanded)
                        expanded = !expanded
                    }
                    .padding(vertical = 4.dp),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .width(handleWidth)
                        .height(4.5.dp)
                        .clip(CircleShape)
                        .background(
                            if (isDragging) Color.White.copy(alpha = 0.88f) else StageWorkspaceTokens.Handle,
                        ),
                )
            }

            // Header
            Row(
                modifier = Modifier.then(headerDragModifier),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                StageAppIcon(
                    appKey = ui.activeStageAppId,
                    appName = ui.activeStageAppName ?: L10n.tr("应用与窗口"),
                    iconPngBase64 = ui.activeStageIconBase64,
                    size = 24.dp,
                )
                Text(
                    text = (ui.activeStageAppName ?: L10n.tr("应用与窗口")) + " · " + L10n.tr("应用菜单"),
                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = StageWorkspaceTokens.TextPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (ui.stageMenu.loading) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(15.dp),
                        strokeWidth = 2.dp,
                        color = Color.White.copy(alpha = 0.75f),
                    )
                }
            }

            // Search box
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(38.dp)
                    .clip(RoundedCornerShape(11.dp))
                    .background(Color.White.copy(alpha = 0.09f))
                    .padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = OrbisSymbols.Search,
                    contentDescription = null,
                    tint = Color.White.copy(alpha = 0.50f),
                    modifier = Modifier.size(15.dp),
                )
                Box(modifier = Modifier.weight(1f)) {
                    if (searchQuery.isEmpty()) {
                        Text(
                            text = L10n.tr("搜索菜单命令"),
                            style = MaterialTheme.typography.bodySmall,
                            color = Color.White.copy(alpha = 0.45f),
                        )
                    }
                    BasicTextField(
                        value = searchQuery,
                        onValueChange = { next ->
                            searchQuery = next
                            val q = next.trim()
                            if (q.isNotEmpty()) {
                                onSearchQuery(q)
                            }
                        },
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodySmall.copy(color = Color.White),
                        cursorBrush = SolidColor(Color.White),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (searchQuery.isNotEmpty()) {
                    Icon(
                        imageVector = OrbisSymbols.Close,
                        contentDescription = null,
                        tint = Color.White.copy(alpha = 0.50f),
                        modifier = Modifier
                            .size(16.dp)
                            .clickable { searchQuery = "" },
                    )
                }
            }

            // Top-level menu pills & drill-back button
            if (trimmedQuery.isEmpty()) {
                if (ui.stageMenu.topItems.isNotEmpty()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        ui.stageMenu.topItems.forEach { root ->
                            val selected = activeRootPath == root.menuPath
                            Box(
                                modifier = Modifier
                                    .height(32.dp)
                                    .clip(CircleShape)
                                    .background(if (selected) Color.White else Color.White.copy(alpha = 0.09f))
                                    .clickable {
                                        selectedRootPath = root.menuPath
                                        drillStack = emptyList()
                                        if (!ui.stageMenu.childrenByPathKey.containsKey(root.pathKey)) {
                                            onRequestSubmenu(root.menuPath)
                                        }
                                    }
                                    .padding(horizontal = 12.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = root.title,
                                    style = MaterialTheme.typography.labelMedium.copy(
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                    ),
                                    color = if (selected) Color.Black else Color.White.copy(alpha = 0.88f),
                                )
                            }
                        }
                    }
                }
                if (drillStack.isNotEmpty()) {
                    Row(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(Color.White.copy(alpha = 0.09f))
                            .clickable { drillStack = drillStack.dropLast(1) }
                            .padding(horizontal = 10.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = OrbisSymbols.ArrowBack,
                            contentDescription = null,
                            tint = Color.White.copy(alpha = 0.85f),
                            modifier = Modifier.size(13.dp),
                        )
                        Text(
                            text = drillStack.last().first,
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = Color.White.copy(alpha = 0.85f),
                        )
                    }
                }
            }

            // Items list
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .nestedScroll(menuNestedScroll)
                    .verticalScroll(listScrollState),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                if (displayedItems.isEmpty() && !ui.stageMenu.loading) {
                    Text(
                        text = if (trimmedQuery.isEmpty()) L10n.tr("当前应用暂无可用菜单") else L10n.tr("未找到匹配的菜单项"),
                        style = MaterialTheme.typography.bodySmall,
                        color = Color.White.copy(alpha = 0.50f),
                        modifier = Modifier
                            .align(Alignment.CenterHorizontally)
                            .padding(vertical = 28.dp),
                    )
                } else {
                    displayedItems.forEach { item ->
                        if (item.isSeparator) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 8.dp, vertical = 4.dp)
                                    .height(0.7.dp)
                                    .background(Color.White.copy(alpha = 0.10f)),
                            )
                        } else {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Color.White.copy(alpha = 0.05f))
                                    .clickable(enabled = item.enabled) {
                                        if (item.hasSubmenu) {
                                            drillStack = drillStack + (item.title to item.menuPath)
                                            if (!ui.stageMenu.childrenByPathKey.containsKey(item.pathKey)) {
                                                onRequestSubmenu(item.menuPath)
                                            }
                                        } else {
                                            onInvokeItem(item)
                                        }
                                    }
                                    .padding(horizontal = 10.dp, vertical = 9.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(modifier = Modifier.width(14.dp), contentAlignment = Alignment.Center) {
                                    if (item.checked) {
                                        Icon(
                                            imageVector = OrbisSymbols.Check,
                                            contentDescription = null,
                                            tint = Color.White,
                                            modifier = Modifier.size(13.dp),
                                        )
                                    }
                                }
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = item.title,
                                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                        color = Color.White.copy(alpha = if (item.enabled) 0.94f else 0.35f),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (trimmedQuery.isNotEmpty() && !item.breadcrumb.isNullOrBlank()) {
                                        Text(
                                            text = item.breadcrumb,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = Color.White.copy(alpha = 0.45f),
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                if (item.hasSubmenu) {
                                    Icon(
                                        imageVector = OrbisSymbols.ChevronRight,
                                        contentDescription = null,
                                        tint = Color.White.copy(alpha = if (item.enabled) 0.55f else 0.25f),
                                        modifier = Modifier.size(14.dp),
                                    )
                                } else if (!item.shortcut.isNullOrBlank()) {
                                    Text(
                                        text = item.shortcut,
                                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                                        color = Color.White.copy(alpha = if (item.enabled) 0.52f else 0.25f),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

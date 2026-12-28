package com.orbising.orbis

import android.animation.ValueAnimator
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Configuration
import android.graphics.BlurMaskFilter
import android.graphics.Paint as AndroidPaint
import android.os.Build
import android.os.SystemClock
import android.text.InputType
import android.view.KeyEvent as AndroidKeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutLinearInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.IntrinsicSize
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
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.VolumeOff
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Cameraswitch
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Draw
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowLeft
import androidx.compose.material.icons.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.KeyboardHide
import androidx.compose.material.icons.rounded.Mouse
import androidx.compose.material.icons.rounded.PhotoCamera
import androidx.compose.material.icons.rounded.PowerSettingsNew
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material.icons.rounded.Videocam
import androidx.compose.material.icons.rounded.VideocamOff
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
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
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.PathOperation
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asAndroidPath
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.positionInRoot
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Shared recessed porcelain grip handle used by bottom bar, launcher sheets, and control sheets.
 */
@Composable
internal fun StageRecessedGrip(
    width: Dp,
    height: Dp = 5.dp,
    emphasized: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = modifier
                .size(width = width, height = height)
                .then(
                    if (emphasized) {
                        Modifier.border(0.75.dp, palette.accent.copy(alpha = 0.55f), CircleShape)
                    } else {
                        Modifier
                    },
                ),
            shape = CircleShape,
            style = NeumorphStyle.Pressed,
            shadowScale = 0.40f,
        ) {
            if (emphasized) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .background(palette.accent.copy(alpha = 0.24f)),
                )
            }
        }
    }
}

private data class StageSegmentOption<T>(
    val value: T,
    val label: String,
    val testTag: String? = null,
)

/**
 * VITALITY-02 sliding-recess porcelain segmented control: a single `inset-sm` recess travels
 * smoothly along the porcelain track using `InteractionMotion.keycapSpring()` (no solid white/blue fill).
 */
@Composable
private fun <T> StageSlidingSegmentedBar(
    options: List<StageSegmentOption<T>>,
    selectedValue: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    trackCorner: Dp = 14.dp,
    slotCorner: Dp = 10.5.dp,
    slotHeight: Dp = 36.dp,
) {
    val palette = LocalOrbisPalette.current
    val motionEnabled = ValueAnimator.areAnimatorsEnabled()
    val selectedIndex = options.indexOfFirst { it.value == selectedValue }.coerceAtLeast(0)
    val animatedIndex by animateFloatAsState(
        targetValue = selectedIndex.toFloat(),
        animationSpec = if (motionEnabled) InteractionMotion.keycapSpring() else tween(0),
        label = "stage-sliding-recess",
    )

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = modifier.fillMaxWidth(),
            shape = RoundedCornerShape(trackCorner),
            style = NeumorphStyle.Raised,
            shadowScale = 0.38f,
            contentPadding = 3.5.dp,
        ) {
            BoxWithConstraints(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(slotHeight),
            ) {
                val count = options.size.coerceAtLeast(1)
                val slotWidth = maxWidth / count
                CompositionLocalProvider(LocalOrbisSurface provides null) {
                    NeumorphSurface(
                        modifier = Modifier
                            .offset(x = slotWidth * animatedIndex)
                            .width(slotWidth)
                            .fillMaxHeight(),
                        shape = RoundedCornerShape(slotCorner),
                        style = NeumorphStyle.Pressed,
                        shadowScale = 0.42f,
                    ) {}
                }
                Row(modifier = Modifier.fillMaxSize()) {
                    options.forEach { option ->
                        val isSelected = option.value == selectedValue
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxHeight()
                                .clip(RoundedCornerShape(slotCorner))
                                .clickable(
                                    interactionSource = remember { MutableInteractionSource() },
                                    indication = null,
                                    role = Role.Button,
                                ) {
                                    if (!isSelected) onSelect(option.value)
                                }
                                .semantics { this.selected = isSelected }
                                .then(if (option.testTag != null) Modifier.testTag(option.testTag) else Modifier),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = option.label,
                                style = MaterialTheme.typography.labelMedium.copy(
                                    fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                                ),
                                color = if (isSelected) palette.accent else palette.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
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
    private var secureTarget: Boolean = false

    init {
        isFocusable = true
        isFocusableInTouchMode = true
    }

    fun setSecureTextTarget(secure: Boolean) {
        if (secureTarget == secure) return
        secureTarget = secure
        val activeEditor = editor
        activeEditor?.discardMarked()
        composition = StageTextComposition()
        onMarkedChanged?.invoke("")
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        if (imm?.isActive(this) == true) {
            imm.restartInput(this)
        }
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
        outAttrs.inputType = if (secureTarget) {
            InputType.TYPE_CLASS_TEXT or
                InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
                InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        } else {
            InputType.TYPE_CLASS_TEXT
        }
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
    supportsSharedWorkspace: Boolean = false,
    sharedWorkspaceOpen: Boolean = false,
    onOpenSharedWorkspace: (() -> Unit)? = null,
    voiceActive: Boolean,
    voiceLiveText: String,
    voiceHoldCancelArmed: Boolean,
    voiceFinalizing: Boolean,
    onBuildVoiceCallbacks: (RemoteDesktopVoiceAnchor) -> RemoteDesktopVoiceGestureCallbacks,
    onCancelVoice: () -> Unit,
    onToggleVirtualMic: () -> Unit = {},
    onToggleVirtualCamera: () -> Unit = {},
    onSwitchCameraFacing: () -> Unit = {},
    onOpenBarcodeScanner: () -> Unit = {},
    onOpenSignaturePad: () -> Unit = {},
    onFeedback: ((String) -> Unit)?,
) {
    val dark = LocalOrbisDarkTheme.current
    val stagePalette = remember(dark) { orbisPalette(dark = dark, appearance = OrbisMaterial.Mist) }
    val stageColorScheme = orbisMaterialColorScheme(MaterialTheme.colorScheme, dark, OrbisMaterial.Mist)

    CompositionLocalProvider(
        LocalOrbisPalette provides stagePalette,
        LocalNeumorphColors provides stagePalette.material,
        LocalOrbisSurface provides null,
        LocalContentColor provides stagePalette.ink,
    ) {
        MaterialTheme(colorScheme = stageColorScheme) {
            StageWorkspaceContent(
                state = state,
                ui = ui,
                remoteCursor = remoteCursor,
                jpegBitmap = jpegBitmap,
                controller = controller,
                connected = connected,
                supported = supported,
                negotiating = negotiating,
                foregroundResumeEpoch = foregroundResumeEpoch,
                stageActiveVisible = stageActiveVisible,
                onSwitchToChat = onSwitchToChat,
                onDisconnect = onDisconnect,
                onOpenClipboard = onOpenClipboard,
                onOpenFileInput = onOpenFileInput,
                supportsSharedWorkspace = supportsSharedWorkspace,
                sharedWorkspaceOpen = sharedWorkspaceOpen,
                onOpenSharedWorkspace = onOpenSharedWorkspace,
                voiceActive = voiceActive,
                voiceLiveText = voiceLiveText,
                voiceHoldCancelArmed = voiceHoldCancelArmed,
                voiceFinalizing = voiceFinalizing,
                onBuildVoiceCallbacks = onBuildVoiceCallbacks,
                onCancelVoice = onCancelVoice,
                onToggleVirtualMic = onToggleVirtualMic,
                onToggleVirtualCamera = onToggleVirtualCamera,
                onSwitchCameraFacing = onSwitchCameraFacing,
                onOpenBarcodeScanner = onOpenBarcodeScanner,
                onOpenSignaturePad = onOpenSignaturePad,
                onFeedback = onFeedback,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalFoundationApi::class)
@Composable
private fun StageWorkspaceContent(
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
    supportsSharedWorkspace: Boolean,
    sharedWorkspaceOpen: Boolean,
    onOpenSharedWorkspace: (() -> Unit)?,
    voiceActive: Boolean,
    voiceLiveText: String,
    voiceHoldCancelArmed: Boolean,
    voiceFinalizing: Boolean,
    onBuildVoiceCallbacks: (RemoteDesktopVoiceAnchor) -> RemoteDesktopVoiceGestureCallbacks,
    onCancelVoice: () -> Unit,
    onToggleVirtualMic: () -> Unit,
    onToggleVirtualCamera: () -> Unit,
    onSwitchCameraFacing: () -> Unit,
    onOpenBarcodeScanner: () -> Unit,
    onOpenSignaturePad: () -> Unit,
    onFeedback: ((String) -> Unit)?,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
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
    var manualKeyboardOpen by remember { mutableStateOf(false) }
    var exitWideOverviewToken by remember { mutableStateOf(0) }
    var markedPreview by remember { mutableStateOf("") }
    var lastTapNormY by remember { mutableStateOf<Float?>(null) }
    var canvasSize by remember { mutableStateOf(IntSize.Zero) }
    var transientNotice by remember { mutableStateOf<String?>(null) }
    var armedMouseButton by remember { mutableStateOf<String?>(null) }
    var radialFanOpen by remember { mutableStateOf(false) }
    var radialAnchorInRootPx by remember { mutableStateOf(Offset.Zero) }
    var radialEverEngaged by remember { mutableStateOf(false) }
    var radialHit by remember {
        mutableStateOf(
            StageRadialFanHit(
                action = null,
                inDeadZone = true,
                isOutside = false,
                distanceDp = 0f,
                angleDeg = 0f,
            ),
        )
    }
    var workspaceOriginInRootPx by remember { mutableStateOf(Offset.Zero) }
    var workspaceSizePx by remember { mutableStateOf(IntSize.Zero) }

    val systemImeVisible = WindowInsets.isImeVisible
    val imeBottomPx = WindowInsets.ime.getBottom(density).toFloat()
    val imeOpen = systemImeVisible && (imeViewFocused || imeRequested)

    LaunchedEffect(ui.controlEnabled) {
        if (!ui.controlEnabled) {
            manualKeyboardOpen = false
            imeRequested = false
            stageImeView?.hideKeyboard(hostActivity)
            armedMouseButton = null
            radialFanOpen = false
            radialEverEngaged = false
        }
    }

    // Dismiss keyboard when Stage becomes hidden (e.g. switched to Chat)
    LaunchedEffect(stageActiveVisible) {
        if (!stageActiveVisible) {
            manualKeyboardOpen = false
            imeRequested = false
            markedPreview = ""
            moreSheetOpen = false
            menuSheetOpen = false
            armedMouseButton = null
            radialFanOpen = false
            radialEverEngaged = false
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
            manualKeyboardOpen = false
            imeRequested = false
            markedPreview = ""
            stageImeView?.resetFenceAndMarked(restartImeIfActive = true)
            stageImeView?.clearFocus()
        }
    }

    // Sync password / secure field ASCII keyboard mode on Android IME proxy (ADR-0147 §4.3)
    LaunchedEffect(ui.stageTextFocus.secure, stageImeView) {
        stageImeView?.setSecureTextTarget(ui.stageTextFocus.secure)
    }

    // Tap-driven auto keyboard expand/dismiss settlement (ADR-0147 §4.2)
    LaunchedEffect(ui.stageTapFocusSettlement?.seq) {
        val settlement = ui.stageTapFocusSettlement ?: return@LaunchedEffect
        if (!stageActiveVisible ||
            !ui.controlEnabled ||
            !connected ||
            !supported ||
            launcherPresentation != StageLauncherPresentation.Hidden ||
            moreSheetOpen ||
            menuSheetOpen
        ) {
            return@LaunchedEffect
        }
        val action = resolveStageTapKeyboardAction(
            tapTriggered = true,
            focused = settlement.focused,
            tapHitEditable = settlement.tapHitEditable,
            manualKeyboardOpen = manualKeyboardOpen,
        )
        when (action) {
            StageTapKeyboardAction.OpenAuto -> {
                exitWideOverviewToken += 1
                if (!imeOpen && !imeRequested) {
                    manualKeyboardOpen = false
                }
                if (!imeOpen) {
                    focusManager.clearFocus(force = true)
                    imeRequested = true
                    stageImeView?.showKeyboard(hostActivity)
                }
            }
            StageTapKeyboardAction.DismissAuto -> {
                if (imeOpen || imeRequested) {
                    manualKeyboardOpen = false
                    imeRequested = false
                    hadSystemIme = false
                    markedPreview = ""
                    focusManager.clearFocus(force = true)
                    softwareKeyboard?.hide()
                    stageImeView?.hideKeyboard(hostActivity)
                }
            }
            StageTapKeyboardAction.None -> Unit
        }
    }

    // Reset local text composition fence when active window changes (and dismiss leftover auto keyboard across window jumps)
    var lastObservedWindowId by remember { mutableStateOf(ui.activeStageWindowId) }
    LaunchedEffect(ui.activeStageWindowId) {
        val prevId = lastObservedWindowId
        val nextId = ui.activeStageWindowId
        lastObservedWindowId = nextId
        stageImeView?.resetFenceAndMarked()
        markedPreview = ""
        if (prevId != null && prevId != nextId && (imeOpen || imeRequested) && !manualKeyboardOpen) {
            imeRequested = false
            hadSystemIme = false
            focusManager.clearFocus(force = true)
            softwareKeyboard?.hide()
            stageImeView?.hideKeyboard(hostActivity)
        }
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
            manualKeyboardOpen = false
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
                manualKeyboardOpen = false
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
                manualKeyboardOpen = true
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
                manualKeyboardOpen = false
                imeRequested = false
                stageImeView?.hideKeyboard(hostActivity)
            }
        }
    }

    // Porcelain-framed Stage bed reserve (shared by layout padding and IME avoidance offset math)
    val bottomBarReserve = if (!isLandscape) 78.dp else 0.dp

    // Zero-reflow local keyboard avoidance offset (never changes remote viewportPoints).
    // Subtract the Stage bed's own bottom inset (navigationBars + bottomBarReserve) so we don't
    // double-count it against WindowInsets.ime and push the remote frame up above the modifier bar.
    val navBarBottomPx = if (!isLandscape) WindowInsets.navigationBars.getBottom(density).toFloat() else 0f
    val bottomBarReservePx = with(density) { bottomBarReserve.toPx() }
    val effectiveImeOverlapPx = (imeBottomPx - navBarBottomPx - bottomBarReservePx).coerceAtLeast(0f)
    val keyRowHeightPx = if (imeOpen) with(density) { 47.dp.toPx() } else 0f
    val focusNormY = ui.stageTextFocus.caretNormRect?.centerYNorm ?: lastTapNormY
    val targetImePanY = computeStageImePanY(
        canvasHeightPx = canvasSize.height.toFloat(),
        imeBottomPx = effectiveImeOverlapPx,
        keyRowHeightPx = keyRowHeightPx,
        focusNormY = focusNormY,
        // Keep enough clearance below the caret so multi-line composers with a bottom action row
        // (e.g. +, folder, mic) stay completely visible above the floating modifier bar.
        breathingMarginPx = with(density) { 88.dp.toPx() },
    )
    val animatedImePanY by animateFloatAsState(
        targetValue = targetImePanY,
        animationSpec = if (ValueAnimator.areAnimatorsEnabled()) {
            spring(
                stiffness = Spring.StiffnessMediumLow,
                dampingRatio = Spring.DampingRatioNoBouncy,
            )
        } else {
            tween(0)
        },
        label = "stageImePanY",
    )

    val currentController by rememberUpdatedState(controller)
    val currentUi by rememberUpdatedState(ui)
    val isMacHost = ui.hostState?.platform == "darwin"

    val triggerRadialFanAction: (StageRadialFanAction) -> Unit = { action ->
        val ctrl = currentController
        val snapUi = currentUi
        if (ctrl != null && snapUi.controlEnabled) {
            val primaryMod = listOf(ctrl.primaryShortcutModifier())
            when (action) {
                StageRadialFanAction.Undo -> {
                    performStageHapticTick(view, strong = false)
                    ctrl.sendKeyPress(key = "z", extraModifiers = primaryMod, consumeSticky = false)
                    transientNotice = L10n.tr("已发送撤销")
                }
                StageRadialFanAction.CopySync -> {
                    performStageHapticTick(view, strong = false)
                    ctrl.copyRemoteSelectionAndRead { res ->
                        val copied = res.getOrNull().orEmpty()
                        if (copied.isNotEmpty()) {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            cm?.setPrimaryClip(ClipData.newPlainText("Orbis", copied))
                            transientNotice = L10n.tr("已复制并同步到手机")
                        } else if (res.isSuccess) {
                            transientNotice = L10n.tr("已发送复制")
                        }
                    }
                }
                StageRadialFanAction.Paste -> {
                    performStageHapticTick(view, strong = false)
                    ctrl.sendKeyPress(key = "v", extraModifiers = primaryMod, consumeSticky = false)
                    transientNotice = L10n.tr("已发送粘贴")
                }
                StageRadialFanAction.PasteFromPhone -> {
                    performStageHapticTick(view, strong = true)
                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    val clipText = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                        ?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                    if (clipText.isNotEmpty()) {
                        ctrl.writeRemoteClipboardAndPaste(clipText) { res ->
                            res.onSuccess {
                                transientNotice = L10n.tr("已粘入手机剪贴板")
                            }.onFailure { err ->
                                transientNotice = err.message ?: L10n.tr("写入电脑剪贴板失败")
                            }
                        }
                    } else {
                        transientNotice = L10n.tr("手机剪贴板为空")
                    }
                }
                StageRadialFanAction.RightClick -> {
                    performStageHapticTick(view, strong = false)
                    if (snapUi.pointerMode == RemoteDesktopPointerMode.Trackpad) {
                        val stickyMods = snapUi.stickyModifiers.sortedBy { it.ordinal }.map { it.wireName }
                        ctrl.sendInputEvents(
                            listOf(
                                RemoteDesktopInputEvent.Mouse(
                                    action = "click",
                                    button = "right",
                                    displayId = snapUi.activeDisplay?.id,
                                    normX = ctrl.localCursorNormX.toDouble(),
                                    normY = ctrl.localCursorNormY.toDouble(),
                                    modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                ),
                            ),
                            clearStickyAfter = true,
                        )
                        transientNotice = L10n.tr("已发送右键")
                    } else {
                        armedMouseButton = if (armedMouseButton == "right") null else "right"
                    }
                }
                StageRadialFanAction.MiddleClick -> {
                    performStageHapticTick(view, strong = false)
                    if (snapUi.pointerMode == RemoteDesktopPointerMode.Trackpad) {
                        val stickyMods = snapUi.stickyModifiers.sortedBy { it.ordinal }.map { it.wireName }
                        ctrl.sendInputEvents(
                            listOf(
                                RemoteDesktopInputEvent.Mouse(
                                    action = "click",
                                    button = "middle",
                                    displayId = snapUi.activeDisplay?.id,
                                    normX = ctrl.localCursorNormX.toDouble(),
                                    normY = ctrl.localCursorNormY.toDouble(),
                                    modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                ),
                            ),
                            clearStickyAfter = true,
                        )
                        transientNotice = L10n.tr("已发送中键")
                    } else {
                        armedMouseButton = if (armedMouseButton == "middle") null else "middle"
                    }
                }
            }
        }
    }

    fun resolveRadialHitFromRoot(
        anchorInRootPx: Offset,
        fingerInRootPx: Offset,
    ): StageRadialFanHit {
        val d = density.density.coerceAtLeast(1f)
        val localAnchorPx = anchorInRootPx - workspaceOriginInRootPx
        val localFingerPx = fingerInRootPx - workspaceOriginInRootPx
        return resolveStageRadialFanTouchHit(
            anchorXDp = localAnchorPx.x / d,
            anchorYDp = localAnchorPx.y / d,
            fingerXDp = localFingerPx.x / d,
            fingerYDp = localFingerPx.y / d,
            viewportWidthDp = workspaceSizePx.width / d,
            viewportHeightDp = workspaceSizePx.height / d,
            isLandscape = isLandscape,
        )
    }

    val keyboardRadialCallbacks = StageKeyboardRadialCallbacks(
        onShortTap = toggleKeyboard,
        onFanOpen = { anchorInRoot, fingerInRoot ->
            radialAnchorInRootPx = anchorInRoot
            val initialHit = resolveRadialHitFromRoot(anchorInRoot, fingerInRoot)
            radialEverEngaged = initialHit.action != null || !initialHit.inDeadZone
            radialHit = initialHit
            radialFanOpen = true
            performStageHapticTick(
                view,
                strong = initialHit.action == StageRadialFanAction.PasteFromPhone,
            )
        },
        onFanDrag = { fingerInRoot ->
            val nextHit = resolveRadialHitFromRoot(radialAnchorInRootPx, fingerInRoot)
            if (nextHit.action != null || !nextHit.inDeadZone) {
                radialEverEngaged = true
            }
            if (nextHit.action != radialHit.action) {
                performStageHapticTick(
                    view,
                    strong = nextHit.action == StageRadialFanAction.PasteFromPhone,
                )
            }
            radialHit = nextHit
        },
        onFanRelease = { fingerInRoot ->
            val finalHit = resolveRadialHitFromRoot(radialAnchorInRootPx, fingerInRoot)
            radialFanOpen = false
            radialEverEngaged = false
            finalHit.action?.let(triggerRadialFanAction)
        },
        onFanCancel = {
            radialFanOpen = false
            radialEverEngaged = false
        },
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.material.base)
            .onGloballyPositioned { coords ->
                workspaceOriginInRootPx = coords.positionInRoot()
                workspaceSizePx = coords.size
            }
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
                            manualKeyboardOpen = false
                            imeRequested = false
                            markedPreview = ""
                        }
                        v.onFocusStateChanged = { focused -> imeViewFocused = focused }
                        v.setSecureTextTarget(ui.stageTextFocus.secure)
                        stageImeView = v
                    }
                },
                update = { v ->
                    v.setSecureTextTarget(ui.stageTextFocus.secure)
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

        // Porcelain-framed Stage bed (NEVER applies imePadding -> zero remote reflow!)
        val rightRailReserve = if (isLandscape && !landscapeRailHidden) 56.dp else 0.dp
        val bedCorner = if (isLandscape) 8.dp else 12.dp
        val bedShape = RoundedCornerShape(bedCorner)
        val bedBaseColor = palette.material.base
        val bedHairlineColor = palette.hairline.copy(alpha = if (dark) 0.58f else 0.78f)

        Box(
            modifier = Modifier
                .fillMaxSize()
                .then(
                    if (!isLandscape) {
                        Modifier
                            .statusBarsPadding()
                            .navigationBarsPadding()
                            .padding(start = 3.dp, end = 3.dp, top = 2.dp, bottom = bottomBarReserve)
                    } else {
                        Modifier
                            .displayCutoutPadding()
                            .padding(start = 3.dp, top = 3.dp, bottom = 3.dp, end = rightRailReserve + 3.dp)
                    },
                )
                .clip(bedShape)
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
                    exitWideOverviewToken = exitWideOverviewToken,
                    stageMode = true,
                    extraPanY = animatedImePanY,
                    onTapNormPosition = { _, ny ->
                        lastTapNormY = ny
                        stageImeView?.resetFenceAndMarked()
                    },
                    armedMouseButton = armedMouseButton,
                    onConsumeArmedMouseButton = { armedMouseButton = null },
                )
            }

            // Opaque porcelain curtain: covers unresized/transitioning frames immediately (0ms enter)
            // until the target Stage layout & frame geometry have settled, showing the app badge only on slower switches.
            val switching = ui.stageSwitchingTarget
            val holdStageCurtain = blocker == null && (
                switching != null ||
                    ui.stageLayoutSettling ||
                    ui.videoWidth <= 0 ||
                    ui.videoHeight <= 0 ||
                    ui.hostState?.stage?.mode != RemoteDesktopStageMode.Stage
                )
            AnimatedVisibility(
                visible = holdStageCurtain,
                enter = EnterTransition.None,
                exit = fadeOut(tween(durationMillis = 150)),
            ) {
                val showSwitchingBadge = switching != null && ui.stageSwitchingOverlayVisible
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(palette.material.base)
                        .then(
                            if (showSwitchingBadge) {
                                Modifier.testTag("stage-switching-overlay")
                            } else {
                                Modifier.testTag("stage-layout-curtain")
                            },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    if (switching != null && ui.stageSwitchingOverlayVisible) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            CompositionLocalProvider(LocalOrbisSurface provides null) {
                                NeumorphSurface(
                                    shape = RoundedCornerShape(26.dp),
                                    style = NeumorphStyle.Raised,
                                    shadowScale = 0.65f,
                                    contentPadding = 10.dp,
                                ) {
                                    StageAppIcon(
                                        appKey = switching.appId ?: switching.bundleId ?: switching.appName,
                                        appName = switching.appName,
                                        iconPngBase64 = switching.iconPngBase64,
                                        size = 72.dp,
                                    )
                                }
                            }
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                NeumorphStatusDot(
                                    tint = palette.accent,
                                    pulsing = true,
                                )
                                Text(
                                    text = if (switching.appName.isNotBlank()) {
                                        L10n.tr("正在打开 {0}…", switching.appName)
                                    } else {
                                        L10n.tr("正在切换…")
                                    },
                                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                    color = palette.muted,
                                )
                            }
                        }
                    } else if (ui.videoWidth <= 0 || ui.connecting || negotiating) {
                        NeumorphStatusDot(
                            tint = palette.accent,
                            pulsing = true,
                        )
                    }
                }
            }

            // Top-layer porcelain corner mask + continuous uniform hairline border drawn ABOVE
            // the TextureView AndroidView so remote window 1px chrome bleed is cleanly sealed and
            // all 4 rounded corners stay smooth and uninterrupted.
            Canvas(modifier = Modifier.fillMaxSize()) {
                val inset = 1.dp.toPx()
                val innerW = (size.width - inset * 2f).coerceAtLeast(0f)
                val innerH = (size.height - inset * 2f).coerceAtLeast(0f)
                val innerRadius = (bedCorner.toPx() - inset).coerceAtLeast(0f)
                val innerRect = RoundRect(
                    left = inset,
                    top = inset,
                    right = inset + innerW,
                    bottom = inset + innerH,
                    cornerRadius = CornerRadius(innerRadius, innerRadius),
                )
                val maskPath = Path().apply {
                    fillType = PathFillType.EvenOdd
                    addRect(Rect(Offset.Zero, size))
                    addRoundRect(innerRect)
                }
                drawPath(path = maskPath, color = bedBaseColor)
                val strokeW = 0.75.dp.toPx()
                val strokeHalf = strokeW * 0.5f
                val strokeRadius = (innerRadius - strokeHalf).coerceAtLeast(0f)
                drawRoundRect(
                    color = bedHairlineColor,
                    topLeft = Offset(inset + strokeHalf, inset + strokeHalf),
                    size = Size(
                        (innerW - strokeW).coerceAtLeast(0f),
                        (innerH - strokeW).coerceAtLeast(0f),
                    ),
                    cornerRadius = CornerRadius(strokeRadius, strokeRadius),
                    style = Stroke(width = strokeW),
                )
            }
        }

        // Portrait bottom floating Frosted Jade bar (glides out when IME opens, returns as keyboard clears the dock zone)
        val imeEnterMs = InteractionMotion.duration(InteractionMotion.Panel)
        val imeExitMs = InteractionMotion.duration(InteractionMotion.Exit)
        val imeStateMs = InteractionMotion.duration(InteractionMotion.State)
        val imeFadeOutMs = InteractionMotion.duration(InteractionMotion.FadeOut)
        val imeCoveringBottomBar = imeBottomPx > (navBarBottomPx + bottomBarReservePx * 0.45f)
        val showPortraitBottomBar = !isLandscape && !imeOpen && !imeCoveringBottomBar

        AnimatedVisibility(
            visible = showPortraitBottomBar,
            enter = fadeIn(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) +
                slideInVertically(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) { it / 3 } +
                scaleIn(tween(imeEnterMs, easing = InteractionMotion.ReplyEase), initialScale = 0.96f),
            exit = fadeOut(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) +
                slideOutVertically(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) { it / 3 } +
                scaleOut(tween(imeExitMs, easing = InteractionMotion.ReplyEase), targetScale = 0.96f),
            modifier = Modifier.align(Alignment.BottomCenter),
            label = "stagePortraitBottomBarImeVisibility",
        ) {
            val barFade = (1f - (launcherSheetController.currentFractionToPeek * 1.45f)).coerceIn(0f, 1f)
            val barLiftPx = -minOf(
                with(density) { 18.dp.toPx() },
                launcherSheetController.currentHeightPx * 0.14f,
            )
            StagePortraitBottomBar(
                appKey = ui.activeStageAppId,
                appName = ui.activeStageDisplayTitle ?: ui.activeStageAppName ?: L10n.tr("应用与窗口"),
                iconPngBase64 = ui.activeStageIconBase64,
                controlEnabled = ui.controlEnabled,
                hasSecondarySplit = ui.hasStageSecondaryWindow,
                menuOpen = menuSheetOpen,
                moreOpen = moreSheetOpen,
                keyboardOpen = imeOpen,
                fileInputBusy = ui.fileInputBusy,
                supportsSharedWorkspace = supportsSharedWorkspace,
                sharedWorkspaceOpen = sharedWorkspaceOpen,
                voiceActive = voiceActive,
                virtualMicEnabled = ui.micEnabled,
                virtualMicLevel = ui.micLevel,
                sheetController = launcherSheetController,
                onPrefetchLauncher = {
                    if (imeOpen || imeRequested) {
                        manualKeyboardOpen = false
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
                    performStageHapticTick(view, strong = false)
                    openLauncher(StageLauncherPresentation.QuickPeek)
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
                keyboardCallbacks = keyboardRadialCallbacks,
                onOpenFileInput = {
                    performStageHapticTick(view, strong = false)
                    onOpenFileInput()
                },
                onOpenSharedWorkspace = onOpenSharedWorkspace?.let { openWs ->
                    {
                        if (imeOpen || imeRequested) {
                            manualKeyboardOpen = false
                            imeRequested = false
                            stageImeView?.hideKeyboard(hostActivity)
                        }
                        moreSheetOpen = false
                        menuSheetOpen = false
                        launcherPresentation = StageLauncherPresentation.Hidden
                        openWs()
                    }
                },
                voiceCallbacks = onBuildVoiceCallbacks(RemoteDesktopVoiceAnchor.BottomDock),
                onToggleVirtualMic = onToggleVirtualMic,
                onOpenMore = {
                    performStageHapticTick(view, strong = false)
                    moreSheetOpen = true
                },
                modifier = Modifier
                    .navigationBarsPadding()
                    .padding(horizontal = 12.dp, vertical = 6.dp)
                    .graphicsLayer {
                        alpha = barFade
                        translationY = barLiftPx
                    },
            )
        }

        // Landscape compact right vertical Frosted Jade rail (or edge reveal tab when hidden, both swipeable & smoothly animated)
        AnimatedVisibility(
            visible = isLandscape && !imeOpen && landscapeRailHidden,
            enter = fadeIn(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) +
                slideInHorizontally(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) { it },
            exit = fadeOut(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) +
                slideOutHorizontally(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) { it },
            modifier = Modifier.align(Alignment.CenterEnd),
            label = "stageLandscapeRevealTabVisibility",
        ) {
            var revealDragLeftPx by remember { mutableFloatStateOf(0f) }
            var revealTicked by remember { mutableStateOf(false) }
            val revealThresholdPx = with(density) { 22.dp.toPx() }
            OrbisFrostedFloaterSurface(
                modifier = Modifier
                    .displayCutoutPadding()
                    .padding(end = 6.dp)
                    .graphicsLayer {
                        translationX = -minOf(revealDragLeftPx * 0.65f, revealThresholdPx * 1.4f)
                    }
                    .width(26.dp)
                    .height(68.dp),
                shape = CircleShape,
                shadowScale = 0.65f,
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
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
                    StageRecessedGrip(
                        width = 4.dp,
                        height = 26.dp,
                        emphasized = revealTicked,
                    )
                }
            }
        }

        AnimatedVisibility(
            visible = isLandscape && !imeOpen && !landscapeRailHidden,
            enter = fadeIn(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) +
                slideInHorizontally(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) { it / 2 },
            exit = fadeOut(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) +
                slideOutHorizontally(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) { it / 2 },
            modifier = Modifier.align(Alignment.CenterEnd),
            label = "stageLandscapeRightRailVisibility",
        ) {
            var hideDragRightPx by remember { mutableFloatStateOf(0f) }
            var hideTicked by remember { mutableStateOf(false) }
            val hideThresholdPx = with(density) { 26.dp.toPx() }
            StageLandscapeRightRail(
                appKey = ui.activeStageAppId,
                appName = ui.activeStageAppName ?: L10n.tr("应用与窗口"),
                iconPngBase64 = ui.activeStageIconBase64,
                pointerMode = ui.pointerMode,
                controlEnabled = ui.controlEnabled,
                menuOpen = menuSheetOpen,
                moreOpen = moreSheetOpen,
                fileInputBusy = ui.fileInputBusy,
                supportsSharedWorkspace = supportsSharedWorkspace,
                sharedWorkspaceOpen = sharedWorkspaceOpen,
                voiceActive = voiceActive,
                virtualMicEnabled = ui.micEnabled,
                virtualMicLevel = ui.micLevel,
                onOpenLauncher = { openLauncher(StageLauncherPresentation.Full) },
                onOpenMenu = {
                    performStageHapticTick(view, strong = false)
                    controller?.requestStageMenu()
                    menuSheetOpen = true
                },
                keyboardCallbacks = keyboardRadialCallbacks,
                onOpenFileInput = {
                    performStageHapticTick(view, strong = false)
                    onOpenFileInput()
                },
                onOpenSharedWorkspace = onOpenSharedWorkspace?.let { openWs ->
                    {
                        if (imeOpen || imeRequested) {
                            manualKeyboardOpen = false
                            imeRequested = false
                            stageImeView?.hideKeyboard(hostActivity)
                        }
                        moreSheetOpen = false
                        menuSheetOpen = false
                        launcherPresentation = StageLauncherPresentation.Hidden
                        openWs()
                    }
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

        // Compact single-row porcelain keycap modifier/arrow bar floating directly above the live soft keyboard.
        // Kept inside a persistent imePadding() container so enter/exit transitions glide in sync with the IME.
        var renderedMarkedPreview by remember { mutableStateOf("") }
        if (markedPreview.isNotBlank()) {
            renderedMarkedPreview = markedPreview
        }
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .imePadding(),
        ) {
            AnimatedVisibility(
                visible = imeOpen && ui.controlEnabled && markedPreview.isNotBlank(),
                enter = fadeIn(tween(imeStateMs, easing = InteractionMotion.ReplyEase)) +
                    expandVertically(tween(imeStateMs, easing = InteractionMotion.ReplyEase), expandFrom = Alignment.Bottom) +
                    scaleIn(tween(imeStateMs, easing = InteractionMotion.ReplyEase), initialScale = 0.92f),
                exit = fadeOut(tween(imeFadeOutMs, easing = InteractionMotion.ReplyEase)) +
                    shrinkVertically(tween(imeExitMs, easing = InteractionMotion.ReplyEase), shrinkTowards = Alignment.Bottom),
                label = "stageMarkedPreviewVisibility",
            ) {
                OrbisFrostedFloaterSurface(
                    modifier = Modifier.padding(start = 10.dp, bottom = 6.dp),
                    shape = CircleShape,
                    shadowScale = 0.45f,
                ) {
                    Text(
                        text = renderedMarkedPreview,
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = palette.accent,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                    )
                }
            }
            AnimatedVisibility(
                visible = imeOpen && ui.controlEnabled,
                enter = fadeIn(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) +
                    slideInVertically(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) { it / 2 },
                exit = fadeOut(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) +
                    slideOutVertically(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) { it / 2 },
                label = "stageImeModifierBarVisibility",
            ) {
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
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        // Minimal center-screen live voice draft over Frosted Jade pill for Light & Dark legibility
        if (voiceActive) {
            val draftText = when {
                voiceHoldCancelArmed -> L10n.tr("松手取消")
                voiceLiveText.isNotBlank() -> voiceLiveText
                voiceFinalizing -> L10n.tr("正在整理语音")
                else -> L10n.tr("正在聆听…")
            }
            OrbisFrostedFloaterSurface(
                modifier = Modifier
                    .align(Alignment.Center)
                    .padding(horizontal = 28.dp)
                    .testTag("stage-voice-draft"),
                shape = RoundedCornerShape(18.dp),
                shadowScale = 0.75f,
            ) {
                Text(
                    text = draftText,
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Medium),
                    color = if (voiceHoldCancelArmed) palette.danger else palette.ink,
                    textAlign = TextAlign.Center,
                    maxLines = 6,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 12.dp),
                )
            }
        }

        // Single-shot armed Right / Middle click banner (DirectTouch precision override)
        val activeArmedBtn = armedMouseButton
        if (activeArmedBtn != null && ui.controlEnabled && launcherPresentation == StageLauncherPresentation.Hidden) {
            val bannerText = if (activeArmedBtn == "middle") {
                L10n.tr("点画面任意处触发中键")
            } else {
                L10n.tr("点画面任意处触发右键")
            }
            OrbisFrostedFloaterSurface(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .statusBarsPadding()
                    .padding(top = 10.dp)
                    .testTag("stage-armed-mouse-pill"),
                shape = CircleShape,
                shadowScale = 0.72f,
            ) {
                Row(
                    modifier = Modifier.padding(start = 13.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Mouse,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(15.dp),
                    )
                    Text(
                        text = bannerText,
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = palette.ink,
                        maxLines = 1,
                    )
                    CompositionLocalProvider(LocalOrbisSurface provides null) {
                        NeumorphSurface(
                            modifier = Modifier.size(24.dp),
                            shape = CircleShape,
                            style = NeumorphStyle.Raised,
                            shadowScale = 0.32f,
                            onClick = {
                                performStageHapticTick(view, strong = false)
                                armedMouseButton = null
                            },
                        ) {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = L10n.tr("取消"),
                                    tint = palette.muted,
                                    modifier = Modifier.size(13.dp),
                                )
                            }
                        }
                    }
                }
            }
        }

        // Transient 2-second Frosted Jade notice pill smoothly avoiding both bottom bar and IME modifier bar
        val effectiveNotice = transientNotice?.takeIf { it.isNotBlank() } ?: if (ui.fileInputBusy) {
            val pct = ((ui.fileInputProgress ?: 0f) * 100f).toInt().coerceIn(0, 100)
            L10n.tr("正在输入 {0}…", ui.fileInputLabel ?: L10n.tr("文件")) + " ($pct%)"
        } else {
            null
        }
        var renderedNotice by remember { mutableStateOf("") }
        if (!effectiveNotice.isNullOrBlank()) {
            renderedNotice = effectiveNotice
        }
        val noticeBottomPadding by animateDpAsState(
            targetValue = if (imeOpen) 56.dp else if (!isLandscape) 82.dp else 16.dp,
            animationSpec = tween(imeEnterMs, easing = InteractionMotion.ReplyEase),
            label = "stageNoticeBottomPadding",
        )
        AnimatedVisibility(
            visible = !effectiveNotice.isNullOrBlank() && launcherPresentation == StageLauncherPresentation.Hidden,
            enter = fadeIn(tween(imeStateMs, easing = InteractionMotion.ReplyEase)) +
                slideInVertically(tween(imeStateMs, easing = InteractionMotion.ReplyEase)) { it / 3 },
            exit = fadeOut(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) +
                slideOutVertically(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) { it / 3 },
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .windowInsetsPadding(WindowInsets.ime.union(WindowInsets.navigationBars))
                .padding(bottom = noticeBottomPadding),
            label = "stageNoticePillVisibility",
        ) {
            OrbisFrostedFloaterSurface(
                modifier = Modifier.testTag("stage-notice-pill"),
                shape = CircleShape,
                shadowScale = 0.65f,
            ) {
                Text(
                    text = renderedNotice,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                    color = palette.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                )
            }
        }

        // Tactile Porcelain Polar Radial Dial overlay anchored to `[⌨]`
        if (radialFanOpen && ui.controlEnabled) {
            val d = density.density.coerceAtLeast(1f)
            val localAnchorPx = radialAnchorInRootPx - workspaceOriginInRootPx
            val vwDp = workspaceSizePx.width / d
            val vhDp = workspaceSizePx.height / d
            val (centerXDp, centerYDp) = clampStageRadialFanCenter(
                anchorXDp = localAnchorPx.x / d,
                anchorYDp = localAnchorPx.y / d,
                viewportWidthDp = vwDp,
                viewportHeightDp = vhDp,
                isLandscape = isLandscape,
            )
            StageKeyboardRadialFanOverlay(
                centerXDp = centerXDp,
                centerYDp = centerYDp,
                viewportWidthDp = vwDp,
                viewportHeightDp = vhDp,
                hit = radialHit,
                everEngaged = radialEverEngaged,
                isLandscape = isLandscape,
                isMacHost = isMacHost,
            )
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
            onQuitApp = if (ui.controlEnabled) {
                { windowId, pid, bundleId, appId, appName ->
                    performStageHapticTick(view, strong = true)
                    controller?.performStageWindowAction(
                        action = StageWindowActionKind.QuitApp,
                        windowId = windowId,
                        pid = pid,
                        bundleId = bundleId,
                        appId = appId,
                        appName = appName,
                    )
                }
            } else {
                null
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

        // Porcelain Stage More sheet (Sliding-Recess Segmented + ADR-0109 Mechanical Bolt Latch Switches)
        if (moreSheetOpen) {
            val activeStage = ui.hostState?.stage
            val canQuitActiveStageApp = ui.isStageModeActive &&
                ui.controlEnabled &&
                activeStage != null &&
                (activeStage.activePid != null ||
                    !activeStage.activeBundleId.isNullOrBlank() ||
                    !activeStage.activeWindowId.isNullOrBlank()) &&
                !isStageProtectedShellApp(activeStage.activeBundleId, null, activeStage.activeAppName)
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
                onToggleVirtualCamera = onToggleVirtualCamera,
                onSwitchCameraFacing = onSwitchCameraFacing,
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
                onQuitActiveApp = if (canQuitActiveStageApp && activeStage != null) {
                    {
                        moreSheetOpen = false
                        performStageHapticTick(view, strong = true)
                        controller?.performStageWindowAction(
                            action = StageWindowActionKind.QuitApp,
                            windowId = activeStage.activeWindowId,
                            pid = activeStage.activePid,
                            bundleId = activeStage.activeBundleId,
                            appId = activeStage.activeBundleId,
                            appName = activeStage.activeAppName,
                        )
                    }
                } else {
                    null
                },
                onSelectQuality = { preset ->
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    controller?.selectQuality(preset)
                },
                supportsSharedWorkspace = supportsSharedWorkspace,
                activeDocumentPath = ui.activeStageDocumentPath,
                onOpenSharedWorkspace = onOpenSharedWorkspace?.let { openWs ->
                    {
                        moreSheetOpen = false
                        openWs()
                    }
                },
                onOpenBarcodeScanner = {
                    moreSheetOpen = false
                    onOpenBarcodeScanner()
                },
                onOpenSignaturePad = {
                    moreSheetOpen = false
                    onOpenSignaturePad()
                },
                onToggleClipboardSync = { enabled ->
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    controller?.setClipboardSyncEnabled(enabled)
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
    menuOpen: Boolean = false,
    moreOpen: Boolean = false,
    keyboardOpen: Boolean = false,
    fileInputBusy: Boolean = false,
    supportsSharedWorkspace: Boolean = false,
    sharedWorkspaceOpen: Boolean = false,
    voiceActive: Boolean = false,
    virtualMicEnabled: Boolean = false,
    virtualMicLevel: Float = 0f,
    sheetController: StageLauncherSheetController,
    onPrefetchLauncher: () -> Unit,
    onCommitLauncherPresentation: (StageLauncherPresentation) -> Unit,
    onOpenFullLauncher: () -> Unit,
    onUnsnapSecondary: (() -> Unit)? = null,
    onOpenMenu: () -> Unit,
    keyboardCallbacks: StageKeyboardRadialCallbacks,
    onOpenFileInput: () -> Unit,
    onOpenSharedWorkspace: (() -> Unit)? = null,
    voiceCallbacks: RemoteDesktopVoiceGestureCallbacks,
    onToggleVirtualMic: () -> Unit = {},
    onOpenMore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val density = LocalDensity.current
    val view = LocalView.current
    val stepFlingVy = with(density) { 340.dp.toPx() }
    val fastFlingVy = with(density) { 1350.dp.toPx() }
    val minFlingPullPx = with(density) { 18.dp.toPx() }

    val currentOnPrefetch by rememberUpdatedState(onPrefetchLauncher)
    val currentOnCommit by rememberUpdatedState(onCommitLauncherPresentation)
    val handleActive = sheetController.isDragging
    val handleWidth by animateDpAsState(
        targetValue = if (handleActive) 46.dp else 36.dp,
        animationSpec = spring(stiffness = Spring.StiffnessMedium),
        label = "bottomBarHandleWidth",
    )
    val compactBar = hasSecondarySplit || virtualMicEnabled
    val discSize = if (compactBar) 34.dp else 36.dp
    val itemSpacing = if (compactBar) 4.dp else 6.dp

    Column(
        modifier = modifier
            .fillMaxWidth()
            .pointerInput(sheetController) {
                val velocityTracker = VelocityTracker()
                var pullStarted = false
                detectVerticalDragGestures(
                    onDragStart = {
                        pullStarted = false
                        velocityTracker.resetTracking()
                    },
                    onVerticalDrag = { change, dragAmount ->
                        if (dragAmount < 0f || pullStarted) {
                            if (!pullStarted) {
                                pullStarted = true
                                sheetController.beginDrag(
                                    origin = StageLauncherPresentation.Hidden,
                                    onPrefetch = currentOnPrefetch,
                                )
                            }
                            change.consume()
                            velocityTracker.addPosition(change.uptimeMillis, change.position)
                            sheetController.updateDragBy(
                                deltaUpPx = -dragAmount,
                                stepFlingVelocityPxPerSec = stepFlingVy,
                                fastFlingVelocityPxPerSec = fastFlingVy,
                                minFlingPullPx = minFlingPullPx,
                                view = view,
                            )
                        }
                    },
                    onDragEnd = {
                        if (pullStarted) {
                            val vy = velocityTracker.calculateVelocity().y
                            sheetController.endDrag(
                                velocityUpPxPerSec = -vy,
                                stepFlingVelocityPxPerSec = stepFlingVy,
                                fastFlingVelocityPxPerSec = fastFlingVy,
                                minFlingPullPx = minFlingPullPx,
                                onCommit = currentOnCommit,
                            )
                        }
                        pullStarted = false
                    },
                    onDragCancel = {
                        if (pullStarted) {
                            sheetController.cancelDrag(StageLauncherPresentation.Hidden)
                        }
                        pullStarted = false
                    },
                )
            },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(0.dp),
    ) {
        // Generous full-width tactile grab zone above capsule bar (drag-first, tap also peeks Windows & Dock)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(26.dp)
                .pointerInput(sheetController) {
                    detectTapGestures(
                        onTap = {
                            performStageHapticTick(view, strong = false)
                            currentOnCommit(StageLauncherPresentation.QuickPeek)
                            sheetController.animateToTarget(StageLauncherPresentation.QuickPeek)
                        },
                    )
                }
                .padding(bottom = 6.dp),
            contentAlignment = Alignment.BottomCenter,
        ) {
            StageRecessedGrip(
                width = handleWidth,
                height = 4.5.dp,
                emphasized = handleActive && sheetController.activeDetentZone == StageLauncherPresentation.Full,
            )
        }

        // Single Frosted Porcelain Jade capsule bar
        OrbisFrostedFloaterSurface(
            modifier = Modifier.fillMaxWidth(),
            shape = CircleShape,
            shadowScale = 0.85f,
        ) {
            CompositionLocalProvider(LocalOrbisSurface provides null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(50.dp)
                        .padding(horizontal = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(itemSpacing),
                ) {
                    // [AppIcon AppName ⌃] — tactile porcelain capsule (CAPSULE-OPTICAL-01)
                    NeumorphSurface(
                        modifier = Modifier
                            .weight(1f)
                            .height(38.dp)
                            .testTag("stage-bottom-app-pill"),
                        shape = CircleShape,
                        style = NeumorphStyle.Raised,
                        shadowScale = 0.38f,
                        onClick = onOpenFullLauncher,
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(start = 8.dp, end = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                        ) {
                            StageAppIcon(
                                appKey = appKey,
                                appName = appName,
                                iconPngBase64 = iconPngBase64,
                                size = 22.dp,
                            )
                            Text(
                                text = appName,
                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                color = palette.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Icon(
                                imageVector = Icons.Rounded.KeyboardArrowUp,
                                contentDescription = null,
                                tint = palette.muted,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }

                    if (controlEnabled && hasSecondarySplit && onUnsnapSecondary != null) {
                        StageBarIconButton(
                            icon = Icons.Rounded.KeyboardArrowDown,
                            contentDescription = L10n.tr("退出分屏"),
                            active = true,
                            size = discSize,
                            onClick = onUnsnapSecondary,
                            modifier = Modifier.testTag("stage-bottom-unsnap"),
                        )
                    }

                    val hasWorkspace = supportsSharedWorkspace && onOpenSharedWorkspace != null
                    if (controlEnabled) {
                        StageBarIconButton(
                            icon = OrbisSymbols.Menu,
                            contentDescription = L10n.tr("应用菜单"),
                            active = menuOpen,
                            size = discSize,
                            onClick = onOpenMenu,
                            modifier = Modifier.testTag("stage-bottom-menu"),
                        )
                        StageBarKeyboardRadialButton(
                            active = keyboardOpen,
                            size = discSize,
                            callbacks = keyboardCallbacks,
                            modifier = Modifier.testTag("stage-bottom-keyboard"),
                        )
                    }
                    if (controlEnabled || hasWorkspace) {
                        StageBarIconButton(
                            icon = when {
                                sharedWorkspaceOpen -> OrbisSymbols.FolderFill
                                hasWorkspace -> OrbisSymbols.Folder
                                else -> Icons.Rounded.AttachFile
                            },
                            contentDescription = if (hasWorkspace) {
                                L10n.tr("文件与工作区")
                            } else {
                                L10n.tr("输入图片或文件")
                            },
                            active = sharedWorkspaceOpen,
                            enabled = hasWorkspace || (controlEnabled && !fileInputBusy),
                            size = discSize,
                            onClick = if (!controlEnabled && hasWorkspace) {
                                onOpenSharedWorkspace!!
                            } else {
                                onOpenFileInput
                            },
                            onLongClick = if (hasWorkspace) onOpenSharedWorkspace else null,
                            modifier = Modifier.testTag("stage-bottom-file-input"),
                        )
                    }
                    if (controlEnabled) {
                        StageBarVoiceHoldButton(
                            active = voiceActive,
                            size = discSize,
                            callbacks = voiceCallbacks,
                            modifier = Modifier.testTag("stage-bottom-voice"),
                        )
                        if (virtualMicEnabled) {
                            StageVirtualMicActiveButton(
                                level = virtualMicLevel,
                                size = discSize,
                                onClick = onToggleVirtualMic,
                                modifier = Modifier.testTag("stage-bottom-virtual-mic"),
                            )
                        }
                    }
                    StageBarIconButton(
                        icon = OrbisSymbols.MoreHoriz,
                        contentDescription = L10n.tr("更多"),
                        active = moreOpen,
                        size = discSize,
                        onClick = onOpenMore,
                        modifier = Modifier.testTag("stage-bottom-more"),
                    )
                }
            }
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
    menuOpen: Boolean = false,
    moreOpen: Boolean = false,
    fileInputBusy: Boolean = false,
    supportsSharedWorkspace: Boolean = false,
    sharedWorkspaceOpen: Boolean = false,
    voiceActive: Boolean = false,
    virtualMicEnabled: Boolean = false,
    virtualMicLevel: Float = 0f,
    onOpenLauncher: () -> Unit,
    onOpenMenu: () -> Unit,
    keyboardCallbacks: StageKeyboardRadialCallbacks,
    onOpenFileInput: () -> Unit,
    onOpenSharedWorkspace: (() -> Unit)? = null,
    voiceCallbacks: RemoteDesktopVoiceGestureCallbacks,
    onToggleVirtualMic: () -> Unit = {},
    onTogglePointerMode: () -> Unit,
    onOpenClipboard: () -> Unit,
    onHideRail: () -> Unit,
    onOpenMore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    OrbisFrostedFloaterSurface(
        modifier = modifier
            .width(48.dp)
            .testTag("stage-landscape-rail"),
        shape = RoundedCornerShape(24.dp),
        shadowScale = 0.85f,
    ) {
        CompositionLocalProvider(LocalOrbisSurface provides null) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 7.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                NeumorphSurface(
                    modifier = Modifier
                        .size(36.dp)
                        .semantics { contentDescription = L10n.tr("应用与窗口") },
                    shape = CircleShape,
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.38f,
                    onClick = onOpenLauncher,
                ) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        StageAppIcon(
                            appKey = appKey,
                            appName = appName,
                            iconPngBase64 = iconPngBase64,
                            size = 22.dp,
                        )
                    }
                }
                val hasWorkspace = supportsSharedWorkspace && onOpenSharedWorkspace != null
                if (controlEnabled) {
                    StageBarIconButton(
                        icon = OrbisSymbols.Menu,
                        contentDescription = L10n.tr("应用菜单"),
                        active = menuOpen,
                        size = 34.dp,
                        onClick = onOpenMenu,
                    )
                    StageBarKeyboardRadialButton(
                        active = false,
                        size = 34.dp,
                        callbacks = keyboardCallbacks,
                        modifier = Modifier.testTag("stage-rail-keyboard"),
                    )
                }
                if (controlEnabled || hasWorkspace) {
                    StageBarIconButton(
                        icon = when {
                            sharedWorkspaceOpen -> OrbisSymbols.FolderFill
                            hasWorkspace -> OrbisSymbols.Folder
                            else -> Icons.Rounded.AttachFile
                        },
                        contentDescription = if (hasWorkspace) {
                            L10n.tr("文件与工作区")
                        } else {
                            L10n.tr("输入图片或文件")
                        },
                        active = sharedWorkspaceOpen,
                        enabled = hasWorkspace || (controlEnabled && !fileInputBusy),
                        size = 34.dp,
                        onClick = if (!controlEnabled && hasWorkspace) {
                            onOpenSharedWorkspace!!
                        } else {
                            onOpenFileInput
                        },
                        onLongClick = if (hasWorkspace) onOpenSharedWorkspace else null,
                        modifier = Modifier.testTag("stage-rail-file-input"),
                    )
                }
                if (controlEnabled) {
                    StageBarVoiceHoldButton(
                        active = voiceActive,
                        size = 34.dp,
                        callbacks = voiceCallbacks,
                        modifier = Modifier.testTag("stage-rail-voice"),
                    )
                    if (virtualMicEnabled) {
                        StageVirtualMicActiveButton(
                            level = virtualMicLevel,
                            size = 34.dp,
                            onClick = onToggleVirtualMic,
                            modifier = Modifier.testTag("stage-rail-virtual-mic"),
                        )
                    }
                    StageBarIconButton(
                        icon = if (pointerMode == RemoteDesktopPointerMode.DirectTouch) Icons.Rounded.TouchApp else Icons.Rounded.Mouse,
                        contentDescription = if (pointerMode == RemoteDesktopPointerMode.DirectTouch) L10n.tr("直点触控") else L10n.tr("玻璃触控板"),
                        active = pointerMode == RemoteDesktopPointerMode.Trackpad,
                        size = 34.dp,
                        onClick = onTogglePointerMode,
                    )
                    StageBarIconButton(
                        icon = Icons.Rounded.ContentPaste,
                        contentDescription = L10n.tr("剪贴板"),
                        size = 34.dp,
                        onClick = onOpenClipboard,
                    )
                }
                StageBarIconButton(
                    icon = Icons.Rounded.VisibilityOff,
                    contentDescription = L10n.tr("隐藏"),
                    size = 34.dp,
                    onClick = onHideRail,
                )
                StageBarIconButton(
                    icon = OrbisSymbols.MoreHoriz,
                    contentDescription = L10n.tr("更多"),
                    active = moreOpen,
                    size = 34.dp,
                    onClick = onOpenMore,
                )
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageBarIconButton(
    icon: ImageVector,
    contentDescription: String,
    active: Boolean = false,
    enabled: Boolean = true,
    size: Dp = 36.dp,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val tint = when {
        !enabled -> palette.faint
        active -> palette.accent
        else -> palette.muted
    }
    NeumorphSurface(
        modifier = modifier
            .size(size)
            .semantics {
                this.contentDescription = contentDescription
                if (active) this.selected = true
            },
        shape = CircleShape,
        style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.38f,
        enabled = enabled,
        onClick = onClick,
        onLongClick = onLongClick,
    ) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(17.dp),
            )
        }
    }
}

@Composable
private fun StageVirtualMicActiveButton(
    level: Float,
    size: Dp = 36.dp,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val ringAlpha = (0.30f + level.coerceIn(0f, 1f) * 0.50f).coerceIn(0.30f, 0.80f)
    NeumorphSurface(
        modifier = modifier
            .size(size)
            .border(1.25.dp, palette.success.copy(alpha = ringAlpha), CircleShape)
            .semantics {
                this.contentDescription = L10n.tr("关闭电脑麦克风")
                this.selected = true
            },
        shape = CircleShape,
        style = NeumorphStyle.Pressed,
        shadowScale = 0.42f,
        onClick = onClick,
    ) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Icon(
                imageVector = RemoteDesktopSymbols.VirtualMic,
                contentDescription = null,
                tint = palette.success,
                modifier = Modifier.size(17.dp),
            )
        }
    }
}

@Composable
private fun StageBarVoiceHoldButton(
    active: Boolean,
    size: Dp = 36.dp,
    callbacks: RemoteDesktopVoiceGestureCallbacks,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    NeumorphSurface(
        modifier = modifier
            .size(size)
            .remoteDesktopVoiceGesture(callbacks)
            .semantics {
                this.contentDescription = L10n.tr("按住语音输入")
                if (active) this.selected = true
            },
        shape = CircleShape,
        style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.38f,
    ) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Icon(
                imageVector = RemoteDesktopSymbols.VoiceMic,
                contentDescription = null,
                tint = if (active) palette.danger else palette.muted,
                modifier = Modifier.size(17.dp),
            )
        }
    }
}

private data class StageKeyboardRadialCallbacks(
    val onShortTap: () -> Unit,
    val onFanOpen: (anchorCenterInRootPx: Offset, fingerInRootPx: Offset) -> Unit,
    val onFanDrag: (fingerInRootPx: Offset) -> Unit,
    val onFanRelease: (fingerInRootPx: Offset) -> Unit,
    val onFanCancel: () -> Unit,
)

@Composable
private fun StageBarKeyboardRadialButton(
    active: Boolean,
    size: Dp = 36.dp,
    callbacks: StageKeyboardRadialCallbacks,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val density = LocalDensity.current.density.coerceAtLeast(1f)
    val gestureScope = rememberCoroutineScope()
    val latestCallbacks by rememberUpdatedState(callbacks)
    var buttonOriginInRootPx by remember { mutableStateOf(Offset.Zero) }
    var buttonCenterInRootPx by remember { mutableStateOf(Offset.Zero) }
    var isPressing by remember { mutableStateOf(false) }
    val motionEnabled = ValueAnimator.areAnimatorsEnabled()
    val pressScale by animateFloatAsState(
        targetValue = if (isPressing && motionEnabled) InteractionMotion.GlyphPressedScale else 1f,
        animationSpec = if (isPressing) {
            tween(
                durationMillis = InteractionMotion.duration(InteractionMotion.GlyphPress),
                easing = InteractionMotion.GlyphEase,
            )
        } else {
            InteractionMotion.keycapSpring()
        },
        label = "stageKeyboardRadialPressScale",
    )

    // Outer unscaled coordinate & pointer box so pressScale (0.94) never distorts root coordinates.
    Box(
        modifier = modifier
            .size(size)
            .onGloballyPositioned { coords ->
                val origin = coords.positionInRoot()
                buttonOriginInRootPx = origin
                buttonCenterInRootPx = Offset(
                    x = origin.x + coords.size.width * 0.5f,
                    y = origin.y + coords.size.height * 0.5f,
                )
            }
            .pointerInput(density) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    down.consume()
                    val downAt = SystemClock.uptimeMillis()
                    val startPos = down.position
                    var fanOpened = false
                    var lastFingerInRootPx = buttonOriginInRootPx + down.position
                    isPressing = true

                    val holdJob: Job = gestureScope.launch {
                        delay(165L)
                        if (!fanOpened) {
                            fanOpened = true
                            latestCallbacks.onFanOpen(buttonCenterInRootPx, lastFingerInRootPx)
                        }
                    }

                    var releasedCleanly = false
                    try {
                        while (true) {
                            val event = awaitPointerEvent()
                            val tracked = event.changes.firstOrNull { it.id == down.id }
                                ?: event.changes.firstOrNull()
                            if (tracked == null || !tracked.pressed) {
                                tracked?.consume()
                                releasedCleanly = true
                                break
                            }
                            lastFingerInRootPx = buttonOriginInRootPx + tracked.position
                            val deltaPx = tracked.position - startPos
                            val distDp = hypot(deltaPx.x / density, deltaPx.y / density)
                            tracked.consume()
                            if (!fanOpened && distDp >= 12f) {
                                holdJob.cancel()
                                fanOpened = true
                                latestCallbacks.onFanOpen(buttonCenterInRootPx, lastFingerInRootPx)
                            } else if (fanOpened) {
                                latestCallbacks.onFanDrag(lastFingerInRootPx)
                            }
                        }
                    } finally {
                        holdJob.cancel()
                        isPressing = false
                        val elapsed = SystemClock.uptimeMillis() - downAt
                        if (releasedCleanly) {
                            if (fanOpened) {
                                latestCallbacks.onFanRelease(lastFingerInRootPx)
                            } else if (elapsed < 300L) {
                                latestCallbacks.onShortTap()
                            }
                        } else if (fanOpened) {
                            latestCallbacks.onFanCancel()
                        }
                    }
                }
            }
            .semantics {
                this.contentDescription = L10n.tr("键盘")
                if (active) this.selected = true
            },
    ) {
        NeumorphSurface(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    scaleX = pressScale
                    scaleY = pressScale
                },
            shape = CircleShape,
            style = if (active || isPressing) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = 0.38f,
        ) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = OrbisSymbols.Keyboard,
                    contentDescription = null,
                    tint = if (active || isPressing) palette.accent else palette.muted,
                    modifier = Modifier.size(17.dp),
                )
            }
        }
    }
}

private val StageUndoKeySymbol: ImageVector by lazy {
    ImageVector.Builder(
        name = "Stage.UndoKey",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply {
        path(
            stroke = SolidColor(Color.Black),
            strokeLineWidth = 1.9f,
            strokeLineCap = StrokeCap.Round,
            strokeLineJoin = StrokeJoin.Round,
        ) {
            moveTo(9.2f, 6.2f)
            lineTo(5.2f, 10.2f)
            lineTo(9.2f, 14.2f)
            moveTo(5.6f, 10.2f)
            horizontalLineTo(14.2f)
            quadTo(19.0f, 10.2f, 19.0f, 14.6f)
            quadTo(19.0f, 19.0f, 14.2f, 19.0f)
            horizontalLineTo(10.0f)
        }
    }.build()
}

private fun stageRadialActionIcon(action: StageRadialFanAction): ImageVector = when (action) {
    StageRadialFanAction.Undo -> StageUndoKeySymbol
    StageRadialFanAction.CopySync -> OrbisSymbols.ContentCopy
    StageRadialFanAction.Paste -> Icons.Rounded.ContentPaste
    StageRadialFanAction.PasteFromPhone -> RemoteDesktopSymbols.ClipboardToPc
    StageRadialFanAction.RightClick -> RemoteDesktopSymbols.RightClick
    StageRadialFanAction.MiddleClick -> RemoteDesktopSymbols.ScrollWheel
}

private fun stageRadialActionTitle(action: StageRadialFanAction): String = when (action) {
    StageRadialFanAction.Undo -> L10n.tr("撤销")
    StageRadialFanAction.CopySync -> L10n.tr("复制")
    StageRadialFanAction.Paste -> L10n.tr("粘贴")
    StageRadialFanAction.PasteFromPhone -> L10n.tr("手机粘入")
    StageRadialFanAction.RightClick -> L10n.tr("右键")
    StageRadialFanAction.MiddleClick -> L10n.tr("中键")
}

private fun stageRadialActionBadge(
    action: StageRadialFanAction,
    isMacHost: Boolean,
): String? {
    val mod = if (isMacHost) "⌘" else "⌃"
    return when (action) {
        StageRadialFanAction.Undo -> "${mod}Z"
        StageRadialFanAction.CopySync -> "${mod}C"
        StageRadialFanAction.Paste -> "${mod}V"
        StageRadialFanAction.PasteFromPhone -> "${mod}V"
        StageRadialFanAction.RightClick -> null
        StageRadialFanAction.MiddleClick -> null
    }
}

private fun buildRoundedAnnularSectorPath(
    cx: Float,
    cy: Float,
    innerRadiusPx: Float,
    outerRadiusPx: Float,
    startDeg: Float,
    sweepDeg: Float,
    cornerRadiusPx: Float,
): Path {
    val rIn = innerRadiusPx.coerceAtLeast(1f)
    val rOut = outerRadiusPx.coerceAtLeast(rIn + 2f)
    val sw = sweepDeg.coerceAtLeast(2f)
    val s0 = startDeg
    val s1 = startDeg + sw
    val swRad = Math.toRadians(sw.toDouble()).toFloat()
    val maxCorner = minOf(
        (rOut - rIn) * 0.28f,
        rIn * swRad * 0.28f,
    ).coerceAtLeast(0f)
    val rc = cornerRadiusPx.coerceIn(0f, maxCorner)
    if (rc < 0.8f) {
        val outerRect = Rect(cx - rOut, cy - rOut, cx + rOut, cy + rOut)
        val innerRect = Rect(cx - rIn, cy - rIn, cx + rIn, cy + rIn)
        return Path().apply {
            arcTo(outerRect, s0, sw, forceMoveTo = true)
            arcTo(innerRect, s1, -sw, forceMoveTo = false)
            close()
        }
    }

    val dOutRad = asin((rc / (rOut - rc)).coerceIn(-0.95f, 0.95f))
    val dInRad = asin((rc / (rIn + rc)).coerceIn(-0.95f, 0.95f))
    val dOutDeg = Math.toDegrees(dOutRad.toDouble()).toFloat()
    val dInDeg = Math.toDegrees(dInRad.toDouble()).toFloat()

    fun arcRect(centerRadius: Float, angleDeg: Float, radius: Float): Rect {
        val rad = Math.toRadians(angleDeg.toDouble())
        val x = cx + (cos(rad) * centerRadius).toFloat()
        val y = cy + (sin(rad) * centerRadius).toFloat()
        return Rect(x - radius, y - radius, x + radius, y + radius)
    }

    val outerRect = Rect(cx - rOut, cy - rOut, cx + rOut, cy + rOut)
    val innerRect = Rect(cx - rIn, cy - rIn, cx + rIn, cy + rIn)
    val cOutStart = arcRect(rOut - rc, s0 + dOutDeg, rc)
    val cOutEnd = arcRect(rOut - rc, s1 - dOutDeg, rc)
    val cInEnd = arcRect(rIn + rc, s1 - dInDeg, rc)
    val cInStart = arcRect(rIn + rc, s0 + dInDeg, rc)

    return Path().apply {
        arcTo(cOutStart, s0 - 90f, 90f + dOutDeg, forceMoveTo = true)
        arcTo(outerRect, s0 + dOutDeg, (sw - 2f * dOutDeg).coerceAtLeast(0.1f), forceMoveTo = false)
        arcTo(cOutEnd, s1 - dOutDeg, 90f + dOutDeg, forceMoveTo = false)
        arcTo(cInEnd, s1 + 90f, 90f - dInDeg, forceMoveTo = false)
        arcTo(innerRect, s1 - dInDeg, -(sw - 2f * dInDeg).coerceAtLeast(0.1f), forceMoveTo = false)
        arcTo(cInStart, s0 + dInDeg + 180f, 90f - dInDeg, forceMoveTo = false)
        close()
    }
}

private class CachedRadialWedgePaths(
    val spec: StageRadialSectorSpec,
    val body: Path,
    val darkInner: Path,
    val lightInner: Path,
)

private class CachedRadialDialGeometry(
    val chassis: Path,
    val innerWedges: List<CachedRadialWedgePaths>,
    val outerWedge: CachedRadialWedgePaths,
)

private class RadialDialShadowPaints(
    colors: NeumorphColors,
    dark: Boolean,
    blurPx: Float,
    chassisBlurPx: Float,
) {
    val useGaussian = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
    val darkPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
        color = colors.darkShadow.copy(alpha = colors.darkShadowOpacity).toArgb()
        if (useGaussian && blurPx > 0.5f) {
            maskFilter = BlurMaskFilter(blurPx, BlurMaskFilter.Blur.NORMAL)
        }
    }
    val lightPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
        val lb = (blurPx * colors.lightShadowBlurScale).coerceAtLeast(0.5f)
        color = colors.lightShadow.copy(alpha = colors.lightShadowOpacity).toArgb()
        if (useGaussian) {
            maskFilter = BlurMaskFilter(lb, BlurMaskFilter.Blur.NORMAL)
        }
    }
    val chassisShadowPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
        color = colors.scrim.copy(alpha = if (dark) 0.42f else 0.18f).toArgb()
        if (useGaussian && chassisBlurPx > 0.5f) {
            maskFilter = BlurMaskFilter(chassisBlurPx, BlurMaskFilter.Blur.NORMAL)
        }
    }
}

@Composable
private fun StageKeyboardRadialFanOverlay(
    centerXDp: Float,
    centerYDp: Float,
    viewportWidthDp: Float,
    viewportHeightDp: Float,
    hit: StageRadialFanHit,
    everEngaged: Boolean,
    isLandscape: Boolean,
    isMacHost: Boolean,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val colors = rememberNeumorphColors()
    val density = LocalDensity.current
    val motionEnabled = ValueAnimator.areAnimatorsEnabled()
    val bloomAnim = remember { Animatable(if (motionEnabled) 0.90f else 1f) }
    LaunchedEffect(motionEnabled) {
        if (motionEnabled) {
            bloomAnim.animateTo(1f, animationSpec = InteractionMotion.keycapSpring())
        } else {
            bloomAnim.snapTo(1f)
        }
    }

    val innerSectors = remember(isLandscape) { stageRadialInnerSectors(isLandscape) }
    val outerPasteSector = remember(isLandscape) { stageRadialOuterPasteSector(isLandscape) }

    val shadowScale = 0.54f
    val offsetPx = with(density) { (4.dp * shadowScale).toPx() }
    val blurPx = with(density) { (4.dp * shadowScale).toPx() }
    val chassisBlurPx = with(density) { 12.dp.toPx() }
    val paints = remember(colors, dark, blurPx, chassisBlurPx) {
        RadialDialShadowPaints(
            colors = colors,
            dark = dark,
            blurPx = blurPx,
            chassisBlurPx = chassisBlurPx,
        )
    }

    val geometry = remember(centerXDp, centerYDp, isLandscape, density.density, offsetPx, blurPx) {
        with(density) {
            val cx = centerXDp.dp.toPx()
            val cy = centerYDp.dp.toPx()
            val gapDeg = 3.2f
            val keyCornerPx = 7.5.dp.toPx()
            val chassisCornerPx = 14.dp.toPx()
            val maxBoundR = (STAGE_RADIAL_OUTER_MAX_DP + 24f).dp.toPx()
            val spread = offsetPx + blurPx * 4f
            val boundRect = Rect(
                cx - maxBoundR - spread,
                cy - maxBoundR - spread,
                cx + maxBoundR + spread,
                cy + maxBoundR + spread,
            )

            fun buildWedge(spec: StageRadialSectorSpec): CachedRadialWedgePaths {
                val body = buildRoundedAnnularSectorPath(
                    cx = cx,
                    cy = cy,
                    innerRadiusPx = spec.innerRadiusDp.dp.toPx(),
                    outerRadiusPx = spec.outerRadiusDp.dp.toPx(),
                    startDeg = spec.startDeg + gapDeg * 0.5f,
                    sweepDeg = (spec.sweepDeg - gapDeg).coerceAtLeast(2f),
                    cornerRadiusPx = keyCornerPx,
                )
                val darkInner = Path().apply {
                    fillType = PathFillType.EvenOdd
                    addRect(boundRect)
                    addPath(body, Offset(offsetPx, offsetPx))
                }
                val lightInner = Path().apply {
                    fillType = PathFillType.EvenOdd
                    addRect(boundRect)
                    addPath(body, Offset(-offsetPx, -offsetPx))
                }
                return CachedRadialWedgePaths(
                    spec = spec,
                    body = body,
                    darkInner = darkInner,
                    lightInner = lightInner,
                )
            }

            val hubR = 35.dp.toPx()
            val hubPath = Path().apply {
                addOval(Rect(cx - hubR, cy - hubR, cx + hubR, cy + hubR))
            }
            val fanStart = if (!isLandscape) -170f else 100f
            val fanBed = buildRoundedAnnularSectorPath(
                cx = cx,
                cy = cy,
                innerRadiusPx = 24.dp.toPx(),
                outerRadiusPx = (STAGE_RADIAL_INNER_MAX_DP + 7f).dp.toPx(),
                startDeg = fanStart,
                sweepDeg = 160f,
                cornerRadiusPx = chassisCornerPx,
            )
            val crownStart = if (!isLandscape) -129f else 141f
            val crownBed = buildRoundedAnnularSectorPath(
                cx = cx,
                cy = cy,
                innerRadiusPx = (STAGE_RADIAL_INNER_MAX_DP - 8f).dp.toPx(),
                outerRadiusPx = (STAGE_RADIAL_OUTER_MAX_DP + 7f).dp.toPx(),
                startDeg = crownStart,
                sweepDeg = 78f,
                cornerRadiusPx = chassisCornerPx,
            )
            val union1 = Path().apply { op(hubPath, fanBed, PathOperation.Union) }
            val chassis = Path().apply { op(union1, crownBed, PathOperation.Union) }

            CachedRadialDialGeometry(
                chassis = chassis,
                innerWedges = innerSectors.map(::buildWedge),
                outerWedge = buildWedge(outerPasteSector),
            )
        }
    }

    val frostedChassisFill = palette.material.top.copy(alpha = if (dark) 0.90f else 0.93f)
    val porcelainBase = palette.material.base
    val scrimColor = palette.material.scrim.copy(alpha = if (dark) 0.30f else 0.13f)
    val pivotX = if (viewportWidthDp > 1f) (centerXDp / viewportWidthDp).coerceIn(0f, 1f) else 0.5f
    val pivotY = if (viewportHeightDp > 1f) (centerYDp / viewportHeightDp).coerceIn(0f, 1f) else 0.85f

    Box(
        modifier = Modifier
            .fillMaxSize()
            .testTag("stage-keyboard-radial-fan"),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(scrimColor),
        )
        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    val s = bloomAnim.value
                    scaleX = s
                    scaleY = s
                    transformOrigin = TransformOrigin(pivotX, pivotY)
                },
        ) {
            Canvas(modifier = Modifier.fillMaxSize()) {
                val cx = centerXDp.dp.toPx()
                val cy = centerYDp.dp.toPx()
                val spanPx = (STAGE_RADIAL_OUTER_MAX_DP + 8f).dp.toPx()

                val chassisRimBrush = Brush.linearGradient(
                    0f to palette.material.lightShadow.copy(alpha = if (dark) 0.46f else 0.78f),
                    0.52f to palette.hairline.copy(alpha = 0.44f),
                    1f to palette.material.darkShadow.copy(alpha = if (dark) 0.32f else 0.22f),
                    start = Offset(cx - spanPx, cy - spanPx),
                    end = Offset(cx + spanPx, cy + spanPx),
                )
                val keycapGlazeRim = Brush.linearGradient(
                    0f to palette.material.lightShadow.copy(alpha = if (dark) 0.36f else 0.72f),
                    0.45f to palette.material.lightShadow.copy(alpha = if (dark) 0.10f else 0.20f),
                    0.65f to Color.Transparent,
                    1f to palette.material.darkShadow.copy(alpha = if (dark) 0.26f else 0.18f),
                    start = Offset(cx - spanPx, cy - spanPx),
                    end = Offset(cx + spanPx, cy + spanPx),
                )

                // 1. Unified Frosted Jade Dial Housing (VITALITY-05)
                drawIntoCanvas { canvas ->
                    canvas.nativeCanvas.save()
                    canvas.nativeCanvas.translate(0f, 5.dp.toPx())
                    canvas.nativeCanvas.drawPath(
                        geometry.chassis.asAndroidPath(),
                        paints.chassisShadowPaint,
                    )
                    canvas.nativeCanvas.restore()
                }
                drawPath(path = geometry.chassis, color = frostedChassisFill)
                drawPath(
                    path = geometry.chassis,
                    brush = chassisRimBrush,
                    style = Stroke(width = 1.dp.toPx()),
                )

                // 2. Sculpted Tactile Porcelain Rounded Sector Keycaps (ADR-0125: "一块底板与「彩色只上墨」")
                fun drawPorcelainSectorKeycap(wedge: CachedRadialWedgePaths, selected: Boolean) {
                    if (!selected) {
                        drawIntoCanvas { canvas ->
                            val androidPath = wedge.body.asAndroidPath()
                            canvas.nativeCanvas.save()
                            canvas.nativeCanvas.translate(offsetPx, offsetPx)
                            canvas.nativeCanvas.drawPath(androidPath, paints.darkPaint)
                            canvas.nativeCanvas.restore()

                            canvas.nativeCanvas.save()
                            canvas.nativeCanvas.translate(-offsetPx, -offsetPx)
                            canvas.nativeCanvas.drawPath(androidPath, paints.lightPaint)
                            canvas.nativeCanvas.restore()
                        }
                        drawPath(path = wedge.body, color = porcelainBase)
                        drawPath(
                            path = wedge.body,
                            brush = keycapGlazeRim,
                            style = Stroke(width = 0.85.dp.toPx()),
                        )
                    } else {
                        drawPath(path = wedge.body, color = porcelainBase)
                        clipPath(wedge.body) {
                            drawIntoCanvas { canvas ->
                                canvas.nativeCanvas.drawPath(
                                    wedge.darkInner.asAndroidPath(),
                                    paints.darkPaint,
                                )
                                canvas.nativeCanvas.drawPath(
                                    wedge.lightInner.asAndroidPath(),
                                    paints.lightPaint,
                                )
                            }
                        }
                        drawPath(
                            path = wedge.body,
                            color = palette.hairline.copy(alpha = if (dark) 0.42f else 0.52f),
                            style = Stroke(width = 0.75.dp.toPx()),
                        )
                    }
                }

                drawPorcelainSectorKeycap(
                    wedge = geometry.outerWedge,
                    selected = hit.action == StageRadialFanAction.PasteFromPhone,
                )
                for (wedge in geometry.innerWedges) {
                    drawPorcelainSectorKeycap(
                        wedge = wedge,
                        selected = hit.action == wedge.spec.action,
                    )
                }
            }

            // 3. Outer 2nd-ring crown keycap label ("手机粘入") — color strictly on ink
            run {
                val midRad = Math.toRadians(outerPasteSector.midDeg.toDouble())
                val labelR = (outerPasteSector.innerRadiusDp + outerPasteSector.outerRadiusDp) * 0.5f
                val lxDp = centerXDp + (cos(midRad) * labelR).toFloat()
                val lyDp = centerYDp + (sin(midRad) * labelR).toFloat()
                val selected = hit.action == StageRadialFanAction.PasteFromPhone
                if (!isLandscape) {
                    Row(
                        modifier = Modifier
                            .offset(x = (lxDp - 42f).dp, y = (lyDp - 11f).dp)
                            .size(width = 84.dp, height = 22.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(3.dp, Alignment.CenterHorizontally),
                    ) {
                        Icon(
                            imageVector = stageRadialActionIcon(StageRadialFanAction.PasteFromPhone),
                            contentDescription = null,
                            tint = if (selected) palette.accent else palette.muted,
                            modifier = Modifier.size(13.5.dp),
                        )
                        Text(
                            text = L10n.tr("手机粘入"),
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontWeight = if (selected) FontWeight.Bold else FontWeight.SemiBold,
                                fontSize = 10.5.sp,
                            ),
                            color = if (selected) palette.accent else palette.ink,
                            maxLines = 1,
                        )
                    }
                } else {
                    Column(
                        modifier = Modifier
                            .offset(x = (lxDp - 20f).dp, y = (lyDp - 24f).dp)
                            .size(width = 40.dp, height = 48.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        Icon(
                            imageVector = stageRadialActionIcon(StageRadialFanAction.PasteFromPhone),
                            contentDescription = null,
                            tint = if (selected) palette.accent else palette.muted,
                            modifier = Modifier.size(13.5.dp),
                        )
                        Spacer(Modifier.height(2.dp))
                        Text(
                            text = L10n.tr("手机粘入"),
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontWeight = if (selected) FontWeight.Bold else FontWeight.SemiBold,
                                fontSize = 9.5.sp,
                                lineHeight = 11.sp,
                            ),
                            color = if (selected) palette.accent else palette.ink,
                            textAlign = TextAlign.Center,
                            maxLines = 2,
                        )
                    }
                }
            }

            // 4. 5 inner sector keycap labels — color strictly on ink
            for (spec in innerSectors) {
                val midRad = Math.toRadians(spec.midDeg.toDouble())
                val labelR = (spec.innerRadiusDp + spec.outerRadiusDp) * 0.5f + 2f
                val lxDp = centerXDp + (cos(midRad) * labelR).toFloat()
                val lyDp = centerYDp + (sin(midRad) * labelR).toFloat()
                val selected = hit.action == spec.action
                val badge = stageRadialActionBadge(spec.action, isMacHost)
                Column(
                    modifier = Modifier
                        .offset(x = (lxDp - 26f).dp, y = (lyDp - 17f).dp)
                        .size(width = 52.dp, height = 34.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(2.5.dp),
                    ) {
                        Icon(
                            imageVector = stageRadialActionIcon(spec.action),
                            contentDescription = null,
                            tint = if (selected) palette.accent else palette.muted,
                            modifier = Modifier.size(13.dp),
                        )
                        if (badge != null) {
                            Text(
                                text = badge,
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = FontWeight.SemiBold,
                                    fontSize = 8.8.sp,
                                ),
                                color = if (selected) palette.accent.copy(alpha = 0.88f) else palette.muted,
                                maxLines = 1,
                            )
                        }
                    }
                    Spacer(Modifier.height(1.5.dp))
                    Text(
                        text = stageRadialActionTitle(spec.action),
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontWeight = if (selected) FontWeight.Bold else FontWeight.SemiBold,
                            fontSize = 11.sp,
                        ),
                        color = if (selected) palette.accent else palette.ink,
                        maxLines = 1,
                    )
                }
            }

            // 5. Center recessed porcelain hub well (⌨ at rest, danger-ink ✕ when cancelled inside/outside)
            val showCancel = everEngaged && hit.action == null
            CompositionLocalProvider(LocalOrbisSurface provides null) {
                NeumorphSurface(
                    modifier = Modifier
                        .offset(x = (centerXDp - 24f).dp, y = (centerYDp - 24f).dp)
                        .size(48.dp),
                    shape = CircleShape,
                    style = NeumorphStyle.Pressed,
                    shadowScale = 0.44f,
                ) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = if (showCancel) Icons.Rounded.Close else OrbisSymbols.Keyboard,
                            contentDescription = null,
                            tint = if (showCancel) palette.danger else palette.muted,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }

        // 6. Floating Frosted Jade status pill outside the dial apex (unobstructed by thumb)
        val calloutText = when {
            hit.action != null -> {
                val title = stageRadialActionTitle(hit.action)
                val badge = stageRadialActionBadge(hit.action, isMacHost)
                if (badge != null) "$title  $badge" else title
            }
            everEngaged -> L10n.tr("松手取消")
            else -> null
        }
        if (calloutText != null) {
            val pillWidthDp = 128f
            val rawPillXDp = if (!isLandscape) {
                centerXDp - pillWidthDp * 0.5f
            } else {
                centerXDp - STAGE_RADIAL_OUTER_MAX_DP - pillWidthDp - 14f
            }
            val rawPillYDp = if (!isLandscape) {
                centerYDp - STAGE_RADIAL_OUTER_MAX_DP - 44f
            } else {
                centerYDp - 16f
            }
            val safePillXDp = rawPillXDp.coerceIn(
                8f,
                (viewportWidthDp - pillWidthDp - 8f).coerceAtLeast(8f),
            )
            val safePillYDp = rawPillYDp.coerceIn(
                12f,
                (viewportHeightDp - 44f).coerceAtLeast(12f),
            )
            Box(
                modifier = Modifier
                    .offset(x = safePillXDp.dp, y = safePillYDp.dp)
                    .width(pillWidthDp.dp),
                contentAlignment = Alignment.Center,
            ) {
                OrbisFrostedFloaterSurface(
                    shape = CircleShape,
                    shadowScale = 0.65f,
                ) {
                    Text(
                        text = calloutText,
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = if (hit.action != null) palette.accent else palette.muted,
                        maxLines = 1,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    )
                }
            }
        }
    }
}

/**
 * Compact single-row sculpted porcelain keycap modifier + arrow bar floated directly above the live soft keyboard.
 * Modifiers support tap-arm (sticky once, recessed + accent) and long-press-lock (deep recess + bottom accent bar).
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
    val palette = LocalOrbisPalette.current
    Column(
        modifier = modifier
            .background(palette.material.base)
            .testTag("stage-ime-modifier-bar"),
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(0.75.dp)
                .background(palette.hairline),
        )
        CompositionLocalProvider(LocalOrbisSurface provides null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(46.dp)
                    .padding(horizontal = 8.dp),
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
                NeumorphSurface(
                    modifier = Modifier
                        .size(width = 38.dp, height = 32.dp)
                        .semantics { contentDescription = L10n.tr("隐藏键盘") },
                    shape = RoundedCornerShape(8.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.38f,
                    onClick = onHideKeyboard,
                ) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.KeyboardHide,
                            contentDescription = null,
                            tint = palette.muted,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun StageKeyCap(
    label: String,
    onClick: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    NeumorphSurface(
        modifier = Modifier.height(32.dp),
        shape = RoundedCornerShape(8.dp),
        style = NeumorphStyle.Raised,
        shadowScale = 0.38f,
        onClick = onClick,
    ) {
        Box(
            modifier = Modifier.padding(horizontal = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall.copy(fontSize = 12.sp, fontWeight = FontWeight.SemiBold),
                color = palette.ink,
                maxLines = 1,
            )
        }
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
    val palette = LocalOrbisPalette.current
    val engaged = armed || locked
    NeumorphSurface(
        modifier = Modifier
            .height(32.dp)
            .semantics { selected = engaged },
        shape = RoundedCornerShape(8.dp),
        style = if (engaged) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = if (locked) 0.58f else 0.40f,
        onClick = onTap,
        onLongClick = onLongPress,
    ) {
        Box(
            modifier = Modifier
                .fillMaxHeight()
                .padding(horizontal = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = 12.sp,
                    fontWeight = if (engaged) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = if (engaged) palette.accent else palette.ink,
                maxLines = 1,
            )
            if (locked) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 2.5.dp)
                        .width(14.dp)
                        .height(2.5.dp)
                        .clip(CircleShape)
                        .background(palette.accent),
                )
            }
        }
    }
}

@Composable
private fun StageArrowCap(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    NeumorphSurface(
        modifier = Modifier
            .size(32.dp)
            .semantics { this.contentDescription = contentDescription },
        shape = RoundedCornerShape(8.dp),
        style = NeumorphStyle.Raised,
        shadowScale = 0.38f,
        onClick = onClick,
    ) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = palette.ink,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

/**
 * Porcelain Stage More sheet (ADR-0139 §6 / ADR-0109 mechanical bolt latch switches / VITALITY-02).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageMoreSheet(
    ui: RemoteDesktopUiState,
    onSelectDisplayMode: (RemoteDesktopStageMode) -> Unit,
    onSelectPointerMode: (RemoteDesktopPointerMode) -> Unit,
    onToggleAudio: () -> Unit,
    onToggleVirtualMic: () -> Unit = {},
    onToggleVirtualCamera: () -> Unit = {},
    onSwitchCameraFacing: () -> Unit = {},
    onTogglePrivacyCover: (Boolean) -> Unit,
    onUnsnapSecondary: (() -> Unit)? = null,
    onQuitActiveApp: (() -> Unit)? = null,
    onSelectQuality: (RemoteDesktopQualityPreset) -> Unit,
    supportsSharedWorkspace: Boolean = false,
    activeDocumentPath: String? = null,
    onOpenSharedWorkspace: (() -> Unit)? = null,
    onOpenBarcodeScanner: () -> Unit = {},
    onOpenSignaturePad: () -> Unit = {},
    onToggleClipboardSync: (Boolean) -> Unit = {},
    onSwitchToChat: (() -> Unit)? = null,
    onDisconnect: () -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val configuration = LocalConfiguration.current
    val density = LocalDensity.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val enterProgress = remember { Animatable(0f) }
    val dragOffsetY = remember { Animatable(0f) }
    val contentScrollState = rememberScrollState()
    var isDragging by remember { mutableStateOf(false) }
    var crossedDismiss by remember { mutableStateOf(false) }
    var closing by remember { mutableStateOf(false) }
    val currentOnDismiss by rememberUpdatedState(onDismiss)
    val dismissThresholdPx = with(density) { 44.dp.toPx() }
    val flingDismissVy = with(density) { 420.dp.toPx() }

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
                animationSpec = tween(durationMillis = 165, easing = FastOutLinearInEasing),
            )
            currentOnDismiss()
        }
    }

    fun applySheetDragDelta(dyPx: Float) {
        if (closing) return
        val next = (dragOffsetY.value + dyPx).coerceAtLeast(-28f)
        val nowCrossed = next >= dismissThresholdPx
        if (nowCrossed != crossedDismiss) {
            crossedDismiss = nowCrossed
            performStageHapticTick(view, strong = false)
        }
        scope.launch { dragOffsetY.snapTo(next) }
    }

    fun finishSheetDrag(vyPxPerSec: Float) {
        isDragging = false
        if (dragOffsetY.value >= dismissThresholdPx || vyPxPerSec >= flingDismissVy) {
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
    }

    fun makeHandleDragModifier(): Modifier = Modifier.pointerInput(Unit) {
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
                applySheetDragDelta(dragAmount)
            },
            onDragEnd = {
                finishSheetDrag(velocityTracker.calculateVelocity().y)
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

    val moreNestedScroll = remember(contentScrollState) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source != NestedScrollSource.UserInput || closing) return Offset.Zero
                val atTop = contentScrollState.value == 0
                if ((atTop && available.y > 0f) || dragOffsetY.value > 0.5f) {
                    if (!isDragging) {
                        isDragging = true
                        crossedDismiss = false
                    }
                    applySheetDragDelta(available.y)
                    return Offset(0f, available.y)
                }
                return Offset.Zero
            }

            override suspend fun onPreFling(available: Velocity): Velocity {
                if (isDragging || dragOffsetY.value > 0.5f) {
                    finishSheetDrag(available.y)
                    return available
                }
                return Velocity.Zero
            }
        }
    }

    BackHandler(onBack = ::animateDismiss)

    val handleWidth by animateDpAsState(
        targetValue = when {
            crossedDismiss -> 50.dp
            isDragging -> 44.dp
            else -> 38.dp
        },
        animationSpec = spring(stiffness = Spring.StiffnessMedium),
        label = "moreSheetHandleWidth",
    )

    val dragProgress = (dragOffsetY.value.coerceAtLeast(0f) / (dismissThresholdPx * 3.0f)).coerceIn(0f, 1f)
    val scrimAlpha = (0.36f * enterProgress.value * (1f - dragProgress * 0.75f)).coerceIn(0f, 0.36f)
    val slideDistancePx = with(density) { 360.dp.toPx() }
    val maxSheetHeight = (configuration.screenHeightDp * 0.92f).coerceAtLeast(320f).dp
    val inlineSegmentWidth = (configuration.screenWidthDp - 156).coerceIn(144, 174).dp
    val sheetShape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)
    val cardShape = RoundedCornerShape(18.dp)
    val cardRimBrush = Brush.verticalGradient(
        listOf(
            palette.material.lightShadow.copy(alpha = if (dark) 0.28f else 0.70f),
            palette.hairline.copy(alpha = if (dark) 0.42f else 0.55f),
        ),
    )

    val focusTitle = if (ui.isStageModeActive) {
        ui.activeStageDisplayTitle ?: ui.activeStageAppName ?: L10n.tr("应用与窗口")
    } else {
        L10n.tr("桌面模式")
    }
    val focusStatusLabel = when {
        !ui.controlEnabled -> L10n.tr("仅查看")
        ui.isStageModeActive && ui.hasStageSecondaryWindow -> L10n.tr("双窗分屏")
        ui.isStageModeActive -> L10n.tr("原生模式")
        else -> L10n.tr("桌面模式")
    }
    val focusDotColor = when {
        !ui.controlEnabled -> palette.muted
        ui.isStageModeActive && ui.hasStageSecondaryWindow -> palette.success
        else -> palette.accent
    }
    val hasWindowSubActions = onUnsnapSecondary != null || onQuitActiveApp != null
    val dualWindowSubActions = onUnsnapSecondary != null && onQuitActiveApp != null

    Box(
        modifier = Modifier
            .fillMaxSize()
            .testTag("stage-more-sheet"),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = scrimAlpha }
                .background(palette.material.scrim)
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
                .heightIn(max = maxSheetHeight)
                .graphicsLayer {
                    val entranceY = (1f - enterProgress.value) * slideDistancePx
                    val dragY = if (dragOffsetY.value >= 0f) {
                        dragOffsetY.value
                    } else {
                        -sqrt(-dragOffsetY.value) * 3.0f
                    }
                    translationY = entranceY + dragY
                    alpha = enterProgress.value
                }
                .clip(sheetShape)
                .background(palette.material.base)
                .border(
                    width = 0.85.dp,
                    brush = Brush.verticalGradient(
                        listOf(
                            palette.material.lightShadow.copy(alpha = if (dark) 0.38f else 0.78f),
                            palette.hairline.copy(alpha = 0.35f),
                        ),
                    ),
                    shape = sheetShape,
                )
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = {},
                )
                .navigationBarsPadding(),
        ) {
            // Dedicated non-scrolling top grab zone (26dp touch height, zero scroll contention)
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(26.dp)
                    .then(makeHandleDragModifier()),
                contentAlignment = Alignment.Center,
            ) {
                StageRecessedGrip(
                    width = handleWidth,
                    height = 4.dp,
                    emphasized = crossedDismiss,
                )
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .nestedScroll(moreNestedScroll)
                    .verticalScroll(contentScrollState)
                    .padding(start = 18.dp, end = 18.dp, top = 0.dp, bottom = 14.dp),
                verticalArrangement = Arrangement.spacedBy(9.dp),
            ) {
                // 1. Open Architectural Header (Directly on Porcelain Base — No Outer Box)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .then(makeHandleDragModifier())
                        .orbisMicroStagger(0),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (ui.isStageModeActive) {
                        StageAppIcon(
                            appKey = ui.activeStageAppId,
                            appName = focusTitle,
                            iconPngBase64 = ui.activeStageIconBase64,
                            size = 36.dp,
                        )
                    } else {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(palette.material.lift)
                                .border(0.7.dp, cardRimBrush, RoundedCornerShape(10.dp)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = OrbisSymbols.Computer,
                                contentDescription = null,
                                tint = palette.accent,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                    }

                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(1.dp),
                    ) {
                        Text(
                            text = focusTitle,
                            style = MaterialTheme.typography.titleMedium.copy(
                                fontWeight = FontWeight.SemiBold,
                            ),
                            color = palette.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Box(
                                Modifier
                                    .size(5.5.dp)
                                    .clip(CircleShape)
                                    .background(focusDotColor),
                            )
                            Text(
                                text = focusStatusLabel,
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontWeight = FontWeight.Medium,
                                ),
                                color = palette.muted,
                                maxLines = 1,
                            )
                        }
                    }

                    if (onSwitchToChat != null) {
                        Row(
                            modifier = Modifier
                                .heightIn(min = 32.dp)
                                .clip(CircleShape)
                                .background(palette.material.lift)
                                .border(0.7.dp, cardRimBrush, CircleShape)
                                .clickable(role = Role.Button, onClick = onSwitchToChat)
                                .padding(horizontal = 12.dp, vertical = 5.dp)
                                .testTag("stage-more-chat"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                imageVector = OrbisSymbols.ChatBubble,
                                contentDescription = null,
                                tint = palette.accent,
                                modifier = Modifier.size(13.5.dp),
                            )
                            Text(
                                text = L10n.tr("切到对话"),
                                style = MaterialTheme.typography.labelMedium.copy(
                                    fontWeight = FontWeight.SemiBold,
                                ),
                                color = palette.ink,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }
                }

                // 2. Hero Display Mode Switcher (Authoritative Sliding Recess Directly on Porcelain)
                Box(modifier = Modifier.fillMaxWidth().orbisMicroStagger(1)) {
                    StageSlidingSegmentedBar(
                        options = listOf(
                            StageSegmentOption(
                                RemoteDesktopStageMode.Stage,
                                L10n.tr("原生模式"),
                                testTag = "stage-mode-single",
                            ),
                            StageSegmentOption(
                                RemoteDesktopStageMode.Desktop,
                                L10n.tr("桌面模式"),
                                testTag = "stage-mode-desktop",
                            ),
                        ),
                        selectedValue = ui.stageMode,
                        onSelect = onSelectDisplayMode,
                        trackCorner = 14.dp,
                        slotCorner = 11.dp,
                        slotHeight = 35.dp,
                    )
                }

                // 3. Hardware Control Tiles (2-Column Sound & Privacy + Full-Width Mic with Live Status)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .orbisMicroStagger(2),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (ui.isStageModeActive) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(9.dp),
                        ) {
                            StageMoreHardwareTile(
                                icon = if (ui.audioEnabled) {
                                    Icons.AutoMirrored.Rounded.VolumeUp
                                } else {
                                    Icons.AutoMirrored.Rounded.VolumeOff
                                },
                                label = L10n.tr("电脑声音"),
                                statusText = if (ui.audioEnabled) L10n.tr("开") else L10n.tr("静音"),
                                checked = ui.audioEnabled,
                                activeTint = palette.accent,
                                rimBrush = cardRimBrush,
                                onToggle = onToggleAudio,
                                modifier = Modifier.weight(1f),
                            )
                            StageMoreHardwareTile(
                                icon = Icons.Rounded.VisibilityOff,
                                label = L10n.tr("隐私黑屏"),
                                statusText = if (ui.stagePrivacyCover) L10n.tr("开") else L10n.tr("关"),
                                checked = ui.stagePrivacyCover,
                                activeTint = palette.accent,
                                rimBrush = cardRimBrush,
                                onToggle = { onTogglePrivacyCover(!ui.stagePrivacyCover) },
                                modifier = Modifier
                                    .weight(1f)
                                    .semantics { contentDescription = L10n.tr("物理屏隐私黑屏") }
                                    .testTag("stage-privacy-cover-toggle"),
                            )
                        }
                    } else {
                        StageMoreWideToggleTile(
                            icon = if (ui.audioEnabled) {
                                Icons.AutoMirrored.Rounded.VolumeUp
                            } else {
                                Icons.AutoMirrored.Rounded.VolumeOff
                            },
                            title = L10n.tr("电脑声音"),
                            subtitle = if (ui.audioEnabled) L10n.tr("开") else L10n.tr("静音"),
                            checked = ui.audioEnabled,
                            activeTint = palette.accent,
                            rimBrush = cardRimBrush,
                            onToggle = onToggleAudio,
                        )
                    }

                    if (ui.controlEnabled || ui.micEnabled || ui.cameraEnabled) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(9.dp),
                        ) {
                            val micSupported = ui.hostState?.micSupported != false
                            StageMoreHardwareTile(
                                icon = RemoteDesktopSymbols.VirtualMic,
                                label = L10n.tr("手机麦克风"),
                                statusText = when {
                                    !micSupported -> L10n.tr("未就绪")
                                    ui.micEnabled -> L10n.tr("收音中")
                                    else -> L10n.tr("关")
                                },
                                checked = ui.micEnabled,
                                activeTint = palette.success,
                                rimBrush = cardRimBrush,
                                onToggle = onToggleVirtualMic,
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("stage-virtual-mic-toggle"),
                            )
                            StageMoreHardwareTile(
                                icon = if (ui.cameraEnabled) Icons.Rounded.Videocam else Icons.Rounded.VideocamOff,
                                label = L10n.tr("手机摄像头"),
                                statusText = when {
                                    ui.cameraEnabled && ui.cameraFacing == "front" -> L10n.tr("前置中")
                                    ui.cameraEnabled -> L10n.tr("后置中")
                                    else -> L10n.tr("关")
                                },
                                checked = ui.cameraEnabled,
                                activeTint = palette.accent,
                                rimBrush = cardRimBrush,
                                onToggle = onToggleVirtualCamera,
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("stage-virtual-camera-toggle"),
                            )
                        }
                        if (ui.cameraEnabled) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(palette.material.lift)
                                    .border(0.7.dp, cardRimBrush, RoundedCornerShape(12.dp))
                                    .padding(horizontal = 12.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Videocam,
                                    contentDescription = null,
                                    tint = palette.accent,
                                    modifier = Modifier.size(15.dp),
                                )
                                Text(
                                    text = if (ui.cameraFacing == "front") {
                                        L10n.tr("前置摄像头实时传画面至电脑")
                                    } else {
                                        L10n.tr("后置摄像头实时传画面至电脑")
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = palette.muted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Row(
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .background(palette.accent.copy(alpha = 0.14f))
                                        .clickable(role = Role.Button, onClick = onSwitchCameraFacing)
                                        .padding(horizontal = 9.dp, vertical = 4.dp)
                                        .testTag("stage-virtual-camera-flip"),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Cameraswitch,
                                        contentDescription = null,
                                        tint = palette.accent,
                                        modifier = Modifier.size(13.dp),
                                    )
                                    Text(
                                        text = L10n.tr("切镜头"),
                                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                        color = palette.accent,
                                        maxLines = 1,
                                        softWrap = false,
                                    )
                                }
                            }
                        }
                    }
                }

                // 4. Precision Inline Controls Card (Label Left, Compact Sliding Pill Right)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .orbisMicroStagger(3)
                        .clip(cardShape)
                        .background(palette.material.lift)
                        .border(0.7.dp, cardRimBrush, cardShape),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 14.dp, end = 9.dp, top = 7.dp, bottom = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = L10n.tr("触控方式"),
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                            color = palette.ink,
                            maxLines = 1,
                            softWrap = false,
                        )
                        Spacer(Modifier.weight(1f))
                        StageSlidingSegmentedBar(
                            options = listOf(
                                StageSegmentOption(RemoteDesktopPointerMode.DirectTouch, L10n.tr("直点")),
                                StageSegmentOption(RemoteDesktopPointerMode.Trackpad, L10n.tr("触控板")),
                            ),
                            selectedValue = ui.pointerMode,
                            onSelect = onSelectPointerMode,
                            modifier = Modifier.width(inlineSegmentWidth),
                            trackCorner = 11.dp,
                            slotCorner = 8.dp,
                            slotHeight = 29.dp,
                        )
                    }

                    Box(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp)
                            .height(0.55.dp)
                            .background(palette.hairline.copy(alpha = 0.55f)),
                    )

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 14.dp, end = 9.dp, top = 7.dp, bottom = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = L10n.tr("画质"),
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                            color = palette.ink,
                            maxLines = 1,
                            softWrap = false,
                        )
                        Spacer(Modifier.weight(1f))
                        StageSlidingSegmentedBar(
                            options = listOf(
                                StageSegmentOption(RemoteDesktopQualityPreset.Auto, L10n.tr("自动")),
                                StageSegmentOption(RemoteDesktopQualityPreset.Sharp, L10n.tr("清晰")),
                                StageSegmentOption(RemoteDesktopQualityPreset.Fluency, L10n.tr("流畅")),
                            ),
                            selectedValue = ui.quality,
                            onSelect = onSelectQuality,
                            modifier = Modifier.width(inlineSegmentWidth),
                            trackCorner = 11.dp,
                            slotCorner = 8.dp,
                            slotHeight = 29.dp,
                        )
                    }
                }

                // 5. Unified Porcelain Tools Card (Workspace + Split Clipboard Actions)
                val showWorkspaceRow = supportsSharedWorkspace && onOpenSharedWorkspace != null
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .orbisMicroStagger(4)
                        .clip(cardShape)
                        .background(palette.material.lift)
                        .border(0.7.dp, cardRimBrush, cardShape),
                ) {
                    if (showWorkspaceRow && onOpenSharedWorkspace != null) {
                        val docName = if (ui.isStageModeActive) {
                            stageActiveDocumentDisplayName(activeDocumentPath)
                        } else {
                            null
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 42.dp)
                                .clickable(role = Role.Button, onClick = onOpenSharedWorkspace)
                                .padding(horizontal = 14.dp, vertical = 8.dp)
                                .testTag("stage-more-workspace"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = OrbisSymbols.Folder,
                                contentDescription = null,
                                tint = palette.accent,
                                modifier = Modifier.size(17.dp),
                            )
                            Text(
                                text = L10n.tr("电脑工作区"),
                                style = MaterialTheme.typography.bodyMedium.copy(
                                    fontWeight = FontWeight.Medium,
                                ),
                                color = palette.ink,
                                maxLines = 1,
                                softWrap = false,
                            )
                            Spacer(Modifier.weight(1f))
                            if (!docName.isNullOrBlank()) {
                                Text(
                                    text = docName,
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontWeight = FontWeight.Medium,
                                    ),
                                    color = palette.accent,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier
                                        .widthIn(max = 124.dp)
                                        .clip(CircleShape)
                                        .background(palette.material.base)
                                        .border(0.6.dp, palette.hairline.copy(alpha = 0.55f), CircleShape)
                                        .padding(horizontal = 8.dp, vertical = 2.5.dp),
                                )
                            }
                            Icon(
                                imageVector = Icons.Rounded.KeyboardArrowRight,
                                contentDescription = null,
                                tint = palette.muted,
                                modifier = Modifier.size(17.dp),
                            )
                        }

                        Box(
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp)
                                .height(0.55.dp)
                                .background(palette.hairline.copy(alpha = 0.55f)),
                        )
                    }

                    if (ui.controlEnabled) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(IntrinsicSize.Min),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 42.dp)
                                    .clickable(role = Role.Button, onClick = onOpenBarcodeScanner)
                                    .padding(horizontal = 10.dp, vertical = 8.dp)
                                    .testTag("stage-more-barcode-input"),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.QrCodeScanner,
                                    contentDescription = null,
                                    tint = palette.accent,
                                    modifier = Modifier.size(15.dp),
                                )
                                Text(
                                    text = L10n.tr("扫码输入"),
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                                    color = palette.ink,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                            }
                            Box(
                                Modifier
                                    .width(0.55.dp)
                                    .fillMaxHeight()
                                    .padding(vertical = 8.dp)
                                    .background(palette.hairline.copy(alpha = 0.55f)),
                            )
                            Row(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 42.dp)
                                    .clickable(role = Role.Button, onClick = onOpenSignaturePad)
                                    .padding(horizontal = 10.dp, vertical = 8.dp)
                                    .testTag("stage-more-signature-input"),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Draw,
                                    contentDescription = null,
                                    tint = palette.accent,
                                    modifier = Modifier.size(15.dp),
                                )
                                Text(
                                    text = L10n.tr("手写签名"),
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                                    color = palette.ink,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                            }
                        }

                        Box(
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp)
                                .height(0.55.dp)
                                .background(palette.hairline.copy(alpha = 0.55f)),
                        )
                    }

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 44.dp)
                            .clickable(
                                role = Role.Switch,
                                onClick = { onToggleClipboardSync(!ui.clipboardSyncEnabled) },
                            )
                            .padding(horizontal = 14.dp, vertical = 8.dp)
                            .testTag("stage-more-clipboard-sync-toggle"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ContentPaste,
                            contentDescription = null,
                            tint = if (ui.clipboardSyncEnabled) palette.accent else palette.muted,
                            modifier = Modifier.size(16.dp),
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(1.dp),
                        ) {
                            Text(
                                text = L10n.tr("同步电脑剪贴板"),
                                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                color = palette.ink,
                                maxLines = 1,
                                softWrap = false,
                            )
                            Text(
                                text = if (ui.clipboardSyncEnabled) {
                                    L10n.tr("电脑复制后自动同步到手机")
                                } else {
                                    L10n.tr("已关闭")
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Text(
                            text = if (ui.clipboardSyncEnabled) L10n.tr("开") else L10n.tr("关"),
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = if (ui.clipboardSyncEnabled) palette.accent else palette.muted,
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(
                                    if (ui.clipboardSyncEnabled) {
                                        palette.accent.copy(alpha = 0.14f)
                                    } else {
                                        palette.material.base
                                    },
                                )
                                .padding(horizontal = 10.dp, vertical = 3.dp),
                        )
                    }
                }

                // 6. Contextual Window & Session Exit Footer (Clear Hierarchy — Zero Duplicate Red Power Bars)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .orbisMicroStagger(5),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val disconnectBg = lerp(palette.material.lift, palette.danger, if (dark) 0.14f else 0.055f)
                    val disconnectBorder = palette.danger.copy(alpha = if (dark) 0.34f else 0.24f)

                    if (onUnsnapSecondary != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(9.dp),
                        ) {
                            StageMoreActionPill(
                                icon = Icons.Rounded.KeyboardArrowDown,
                                label = L10n.tr("退出分屏"),
                                iconTint = palette.accent,
                                textColor = palette.ink,
                                rimBrush = cardRimBrush,
                                onClick = onUnsnapSecondary,
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("stage-more-unsnap"),
                            )
                            if (onQuitActiveApp != null) {
                                StageMoreActionPill(
                                    icon = Icons.Rounded.Close,
                                    label = L10n.tr("结束应用"),
                                    iconTint = palette.muted,
                                    textColor = palette.ink,
                                    rimBrush = cardRimBrush,
                                    onClick = onQuitActiveApp,
                                    modifier = Modifier
                                        .weight(1f)
                                        .semantics {
                                            contentDescription = L10n.tr("结束当前应用与后台")
                                        }
                                        .testTag("stage-more-quit-app"),
                                )
                            }
                        }

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 40.dp)
                                .clip(RoundedCornerShape(14.dp))
                                .background(disconnectBg)
                                .border(0.75.dp, disconnectBorder, RoundedCornerShape(14.dp))
                                .clickable(role = Role.Button, onClick = onDisconnect)
                                .padding(horizontal = 12.dp, vertical = 8.dp)
                                .testTag("stage-disconnect"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.PowerSettingsNew,
                                contentDescription = null,
                                tint = palette.danger,
                                modifier = Modifier.size(15.5.dp),
                            )
                            Text(
                                text = L10n.tr("关闭会话"),
                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                color = palette.danger,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    } else if (onQuitActiveApp != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(9.dp),
                        ) {
                            StageMoreActionPill(
                                icon = Icons.Rounded.Close,
                                label = L10n.tr("结束应用"),
                                iconTint = palette.muted,
                                textColor = palette.ink,
                                rimBrush = cardRimBrush,
                                onClick = onQuitActiveApp,
                                modifier = Modifier
                                    .weight(1f)
                                    .semantics {
                                        contentDescription = L10n.tr("结束当前应用与后台")
                                    }
                                    .testTag("stage-more-quit-app"),
                            )
                            Row(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 40.dp)
                                    .clip(RoundedCornerShape(14.dp))
                                    .background(disconnectBg)
                                    .border(0.75.dp, disconnectBorder, RoundedCornerShape(14.dp))
                                    .clickable(role = Role.Button, onClick = onDisconnect)
                                    .padding(horizontal = 10.dp, vertical = 8.dp)
                                    .testTag("stage-disconnect"),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.PowerSettingsNew,
                                    contentDescription = null,
                                    tint = palette.danger,
                                    modifier = Modifier.size(15.5.dp),
                                )
                                Text(
                                    text = L10n.tr("关闭会话"),
                                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                    color = palette.danger,
                                    maxLines = 1,
                                    softWrap = false,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    } else {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 40.dp)
                                .clip(RoundedCornerShape(14.dp))
                                .background(disconnectBg)
                                .border(0.75.dp, disconnectBorder, RoundedCornerShape(14.dp))
                                .clickable(role = Role.Button, onClick = onDisconnect)
                                .padding(horizontal = 12.dp, vertical = 8.dp)
                                .testTag("stage-disconnect"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.PowerSettingsNew,
                                contentDescription = null,
                                tint = palette.danger,
                                modifier = Modifier.size(15.5.dp),
                            )
                            Text(
                                text = L10n.tr("关闭会话"),
                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                color = palette.danger,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun StageMoreHardwareTile(
    icon: ImageVector,
    label: String,
    statusText: String,
    checked: Boolean,
    activeTint: Color,
    rimBrush: Brush,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val tileShape = RoundedCornerShape(18.dp)
    val bgColor = if (checked) {
        lerp(palette.material.lift, activeTint, if (dark) 0.12f else 0.048f)
    } else {
        palette.material.lift
    }
    val borderMod = if (checked) {
        Modifier.border(0.75.dp, activeTint.copy(alpha = if (dark) 0.34f else 0.20f), tileShape)
    } else {
        Modifier.border(0.7.dp, rimBrush, tileShape)
    }
    val badgeBg = if (checked) {
        activeTint.copy(alpha = if (dark) 0.20f else 0.11f)
    } else {
        palette.material.base
    }

    Column(
        modifier = modifier
            .clip(tileShape)
            .background(bgColor)
            .then(borderMod)
            .clickable(role = Role.Switch, onClick = onToggle)
            .padding(horizontal = 13.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Box(
                modifier = Modifier
                    .size(30.dp)
                    .clip(RoundedCornerShape(9.dp))
                    .background(badgeBg),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = if (checked) activeTint else palette.muted,
                    modifier = Modifier.size(17.dp),
                )
            }
            Box(
                modifier = Modifier.height(28.dp),
                contentAlignment = Alignment.Center,
            ) {
                NeumorphSwitch(
                    checked = checked,
                    onCheckedChange = { onToggle() },
                    tint = activeTint,
                )
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                color = palette.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = statusText,
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                color = if (checked) activeTint else palette.muted,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

@Composable
private fun StageMoreWideToggleTile(
    icon: ImageVector,
    title: String,
    subtitle: String?,
    checked: Boolean,
    activeTint: Color,
    rimBrush: Brush,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val tileShape = RoundedCornerShape(18.dp)
    val bgColor = if (checked) {
        lerp(palette.material.lift, activeTint, if (dark) 0.12f else 0.048f)
    } else {
        palette.material.lift
    }
    val borderMod = if (checked) {
        Modifier.border(0.75.dp, activeTint.copy(alpha = if (dark) 0.34f else 0.20f), tileShape)
    } else {
        Modifier.border(0.7.dp, rimBrush, tileShape)
    }
    val badgeBg = if (checked) {
        activeTint.copy(alpha = if (dark) 0.20f else 0.11f)
    } else {
        palette.material.base
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(tileShape)
            .background(bgColor)
            .then(borderMod)
            .clickable(role = Role.Switch, onClick = onToggle)
            .padding(horizontal = 13.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(11.dp),
    ) {
        Box(
            modifier = Modifier
                .size(32.dp)
                .clip(RoundedCornerShape(9.dp))
                .background(badgeBg),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (checked) activeTint else palette.muted,
                modifier = Modifier.size(17.5.dp),
            )
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(1.5.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                color = palette.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (checked) activeTint else palette.muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Box(
            modifier = Modifier.height(28.dp),
            contentAlignment = Alignment.Center,
        ) {
            NeumorphSwitch(
                checked = checked,
                onCheckedChange = { onToggle() },
                tint = activeTint,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageMoreActionPill(
    icon: ImageVector,
    label: String,
    iconTint: Color,
    textColor: Color,
    rimBrush: Brush,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val shape = RoundedCornerShape(14.dp)
    Row(
        modifier = modifier
            .heightIn(min = 40.dp)
            .clip(shape)
            .background(palette.material.lift)
            .border(0.7.dp, rimBrush, shape)
            .combinedClickable(
                role = Role.Button,
                onClick = onClick,
                onLongClick = onLongClick,
            )
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = iconTint,
            modifier = Modifier.size(15.5.dp),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
            color = textColor,
            maxLines = 1,
            softWrap = false,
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
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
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
    val groupedSections = remember(displayedItems) {
        val sections = mutableListOf<List<StageMenuItemUi>>()
        val current = mutableListOf<StageMenuItemUi>()
        for (item in displayedItems) {
            if (item.isSeparator) {
                if (current.isNotEmpty()) {
                    sections.add(current.toList())
                    current.clear()
                }
            } else {
                current.add(item)
            }
        }
        if (current.isNotEmpty()) {
            sections.add(current.toList())
        }
        sections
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
        val expandThresholdPx = with(density) { 42.dp.toPx() }
        val dismissThresholdPx = with(density) { 52.dp.toPx() }
        val flingVyThreshold = with(density) { 560.dp.toPx() }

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
        val scrimAlpha = (0.36f * enterProgress.value * (1f - dragFade * 0.75f)).coerceIn(0f, 0.36f)
        val sheetShape = RoundedCornerShape(topStart = 32.dp, topEnd = 32.dp)

        Box(
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = scrimAlpha }
                .background(palette.material.scrim)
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
                .clip(sheetShape)
                .background(palette.material.base)
                .border(
                    width = 0.85.dp,
                    brush = Brush.verticalGradient(
                        listOf(
                            palette.material.lightShadow.copy(alpha = if (dark) 0.38f else 0.78f),
                            palette.hairline.copy(alpha = 0.35f),
                        ),
                    ),
                    shape = sheetShape,
                )
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = {},
                )
                .navigationBarsPadding()
                .padding(horizontal = 18.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(34.dp)
                    .then(headerDragModifier)
                    .pointerInput(Unit) {
                        detectTapGestures(
                            onTap = {
                                performStageHapticTick(view, strong = !expanded)
                                expanded = !expanded
                            },
                        )
                    },
                contentAlignment = Alignment.Center,
            ) {
                StageRecessedGrip(
                    width = handleWidth,
                    height = 4.5.dp,
                    emphasized = detentNotch != 0,
                )
            }

            // Header: App icon + App name + surface-lift badge (no dot separator per Orbis copy rule)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(headerDragModifier),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                StageAppIcon(
                    appKey = ui.activeStageAppId,
                    appName = ui.activeStageAppName ?: L10n.tr("应用与窗口"),
                    iconPngBase64 = ui.activeStageIconBase64,
                    size = 24.dp,
                )
                Text(
                    text = ui.activeStageAppName ?: L10n.tr("应用与窗口"),
                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = palette.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Box(
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.material.lift)
                        .border(0.6.dp, palette.hairline.copy(alpha = 0.6f), CircleShape)
                        .padding(horizontal = 9.dp, vertical = 3.dp),
                ) {
                    Text(
                        text = L10n.tr("应用菜单"),
                        style = MaterialTheme.typography.labelSmall,
                        color = palette.muted,
                        maxLines = 1,
                    )
                }
                Spacer(Modifier.weight(1f))
                if (ui.stageMenu.loading) {
                    NeumorphStatusDot(tint = palette.accent, pulsing = true)
                }
            }

            // Recessed porcelain search well
            CompositionLocalProvider(LocalOrbisSurface provides null) {
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(42.dp),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Pressed,
                    shadowScale = 0.58f,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = OrbisSymbols.Search,
                            contentDescription = null,
                            tint = palette.muted,
                            modifier = Modifier.size(16.dp),
                        )
                        Box(modifier = Modifier.weight(1f)) {
                            if (searchQuery.isEmpty()) {
                                Text(
                                    text = L10n.tr("搜索菜单命令"),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = palette.muted.copy(alpha = 0.78f),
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
                                textStyle = MaterialTheme.typography.bodyMedium.copy(color = palette.ink),
                                cursorBrush = SolidColor(palette.accent),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        if (searchQuery.isNotEmpty()) {
                            Icon(
                                imageVector = OrbisSymbols.Close,
                                contentDescription = null,
                                tint = palette.muted,
                                modifier = Modifier
                                    .size(16.dp)
                                    .clickable { searchQuery = "" },
                            )
                        }
                    }
                }
            }

            // Top-level porcelain menu pills & drill-back breadcrumb pill
            if (trimmedQuery.isEmpty()) {
                if (ui.stageMenu.topItems.isNotEmpty()) {
                    CompositionLocalProvider(LocalOrbisSurface provides null) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(vertical = 3.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            ui.stageMenu.topItems.forEach { root ->
                                val selected = activeRootPath == root.menuPath
                                NeumorphSurface(
                                    modifier = Modifier.height(34.dp),
                                    shape = CircleShape,
                                    style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                    shadowScale = 0.40f,
                                    onClick = {
                                        selectedRootPath = root.menuPath
                                        drillStack = emptyList()
                                        if (!ui.stageMenu.childrenByPathKey.containsKey(root.pathKey)) {
                                            onRequestSubmenu(root.menuPath)
                                        }
                                    },
                                ) {
                                    Box(
                                        modifier = Modifier.padding(horizontal = 13.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            text = root.title,
                                            style = MaterialTheme.typography.labelMedium.copy(
                                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                            ),
                                            color = if (selected) palette.accent else palette.ink,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                if (drillStack.isNotEmpty()) {
                    CompositionLocalProvider(LocalOrbisSurface provides null) {
                        NeumorphSurface(
                            shape = CircleShape,
                            style = NeumorphStyle.Raised,
                            shadowScale = 0.38f,
                            onClick = { drillStack = drillStack.dropLast(1) },
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 11.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Icon(
                                    imageVector = OrbisSymbols.ArrowBack,
                                    contentDescription = null,
                                    tint = palette.accent,
                                    modifier = Modifier.size(13.dp),
                                )
                                Text(
                                    text = drillStack.last().first,
                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                    color = palette.accent,
                                )
                            }
                        }
                    }
                }
            }

            // Grouped flat surface-lift menu cards
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .nestedScroll(menuNestedScroll)
                    .verticalScroll(listScrollState),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (groupedSections.isEmpty() && !ui.stageMenu.loading) {
                    Text(
                        text = if (trimmedQuery.isEmpty()) L10n.tr("当前应用暂无可用菜单") else L10n.tr("未找到匹配的菜单项"),
                        style = MaterialTheme.typography.bodySmall,
                        color = palette.muted,
                        modifier = Modifier
                            .align(Alignment.CenterHorizontally)
                            .padding(vertical = 28.dp),
                    )
                } else {
                    val groupShape = RoundedCornerShape(16.dp)
                    groupedSections.forEach { section ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(groupShape)
                                .background(palette.material.lift)
                                .border(0.6.dp, palette.hairline.copy(alpha = 0.65f), groupShape),
                        ) {
                            section.forEachIndexed { idx, item ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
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
                                        .padding(horizontal = 12.dp, vertical = 11.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Box(modifier = Modifier.width(14.dp), contentAlignment = Alignment.Center) {
                                        if (item.checked) {
                                            Icon(
                                                imageVector = OrbisSymbols.Check,
                                                contentDescription = null,
                                                tint = palette.accent,
                                                modifier = Modifier.size(13.dp),
                                            )
                                        }
                                    }
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = item.title,
                                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                            color = if (item.enabled) palette.ink else palette.faint,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        if (trimmedQuery.isNotEmpty() && !item.breadcrumb.isNullOrBlank()) {
                                            Text(
                                                text = item.breadcrumb,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = palette.muted,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                    if (item.hasSubmenu) {
                                        Icon(
                                            imageVector = OrbisSymbols.ChevronRight,
                                            contentDescription = null,
                                            tint = if (item.enabled) palette.muted else palette.faint,
                                            modifier = Modifier.size(14.dp),
                                        )
                                    } else if (!item.shortcut.isNullOrBlank()) {
                                        Text(
                                            text = item.shortcut,
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontWeight = FontWeight.Medium,
                                                fontFamily = FontFamily.Monospace,
                                            ),
                                            color = if (item.enabled) palette.muted else palette.faint,
                                        )
                                    }
                                }
                                if (idx < section.lastIndex) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(start = 36.dp, end = 12.dp)
                                            .height(0.6.dp)
                                            .background(palette.hairline.copy(alpha = 0.6f)),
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

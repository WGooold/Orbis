package com.orbising.orbis

import android.animation.ValueAnimator
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Configuration
import android.graphics.BlurMaskFilter
import android.graphics.Paint as AndroidPaint
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Build
import android.os.SystemClock
import android.text.InputType
import android.view.KeyEvent as AndroidKeyEvent
import android.view.Surface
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
import androidx.compose.foundation.gestures.detectDragGestures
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
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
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
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Mouse
import androidx.compose.material.icons.rounded.OpenInFull
import androidx.compose.material.icons.rounded.PhotoCamera
import androidx.compose.material.icons.rounded.PowerSettingsNew
import androidx.compose.material.icons.rounded.QrCode2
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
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
import kotlinx.coroutines.isActive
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

internal data class StageSegmentOption<T>(
    val value: T,
    val label: String,
    val testTag: String? = null,
)

/**
 * VITALITY-02 sliding-recess porcelain segmented control: a single `inset-sm` recess travels
 * smoothly along the porcelain track using `InteractionMotion.keycapSpring()` (no solid white/blue fill).
 */
@Composable
internal fun <T> StageSlidingSegmentedBar(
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

private enum class StageAndroidCustomInputPanel {
    PcKeyboard,
    Shortcuts,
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
    var onShortcutChar: ((ch: Char, composing: Boolean) -> Boolean)? = null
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

    private fun dispatchCommittedText(raw: String, previousMarked: String = ""): Boolean {
        if (raw.isEmpty()) return true
        if (raw.length == 1 && onShortcutChar?.invoke(raw[0], false) == true) {
            composition = StageTextComposition()
            return true
        }
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        if (previousMarked.isNotEmpty() && '\n' !in previousMarked && normalized == "$previousMarked\n") {
            val (afterWord, delta) = composition.commitText(previousMarked)
            val (afterEnter, _) = afterWord.commitSpecialKey(StageTextSpecialKey.ReturnKey)
            composition = afterEnter
            if (delta != null) {
                onCommitDelta?.invoke(delta)
            }
            onSpecialKey?.invoke("Enter", emptyList())
            return true
        }
        if (normalized.length > 1 && '\n' in normalized) {
            // Multi-character atomic commit carrying '\n' (IME clipboard bar item or multi-line paste):
            // deliver with desktop Paste semantics instead of synthesizing bare Enter keystrokes.
            composition = StageTextComposition()
            onCommitDelta?.invoke(StageTextCommitDelta(backspacesBefore = 0, text = normalized))
            return true
        }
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
            InputType.TYPE_CLASS_TEXT or
                InputType.TYPE_TEXT_FLAG_MULTI_LINE
        }
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_FULLSCREEN or
            if (secureTarget) {
                EditorInfo.IME_ACTION_DONE
            } else {
                EditorInfo.IME_ACTION_NONE or EditorInfo.IME_FLAG_NO_ENTER_ACTION
            }
        outAttrs.initialSelStart = 1
        outAttrs.initialSelEnd = 1

        editor?.close()
        var pendingCommitPriorMarked = ""
        val connEditor = StageImeEditor(
            onMarked = { marked ->
                composition = composition.withMarkedText(marked)
                onMarkedChanged?.invoke(marked)
            },
            onCommit = { text ->
                val priorMarked = pendingCommitPriorMarked
                pendingCommitPriorMarked = ""
                dispatchCommittedText(text, priorMarked)
            },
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
                if (next.length == 1 && next[0].code in 0x21..0x7E && onShortcutChar?.invoke(next[0], true) == true) {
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
                pendingCommitPriorMarked = connEditor.marked
                connEditor.commit(text?.toString().orEmpty())
                pendingCommitPriorMarked = ""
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
                if (!secureTarget && actionCode == EditorInfo.IME_ACTION_NONE) {
                    return false
                }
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
    onScanScreenQr: () -> Unit = {},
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
                onScanScreenQr = onScanScreenQr,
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
    onScanScreenQr: () -> Unit,
    onFeedback: ((String) -> Unit)?,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val configuration = LocalConfiguration.current
    val density = LocalDensity.current
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val focusManager = LocalFocusManager.current
    val softwareKeyboard = LocalSoftwareKeyboardController.current
    val view = LocalView.current
    val hostActivity = remember(context) { context.findHostActivity() }
    val hingeAngleDeg = rememberStageFoldableHingeAngleDeg(context)
    val launcherScope = rememberCoroutineScope()
    val launcherSheetController = remember(launcherScope) {
        StageLauncherSheetController(launcherScope)
    }

    var launcherPresentation by remember { mutableStateOf(StageLauncherPresentation.Hidden) }
    var isPullingBottomBar by remember { mutableStateOf(false) }
    var dockCustomState by remember(state.hostId) {
        mutableStateOf(StageDockStore.load(context, state.hostId))
    }
    var moreSheetOpen by remember { mutableStateOf(false) }
    var menuSheetOpen by remember { mutableStateOf(false) }
    var landscapeRailHidden by remember { mutableStateOf(false) }
    var tabletopDeckCollapsed by remember { mutableStateOf(false) }
    var manualHalfScreenDeck by remember { mutableStateOf(false) }
    var cDeckMode by remember { mutableStateOf(StageAndroidCDeckMode.Keyboard) }
    var pluginSplitConsoleCollapsed by remember { mutableStateOf(false) }
    var pluginMiniPodCollapsed by remember { mutableStateOf(false) }
    var pluginPodOffsetPx by remember { mutableStateOf(Offset.Zero) }
    var pluginSheetOpen by remember { mutableStateOf(false) }
    var lastAutoFocusedPluginId by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(ui.stagePluginSurface?.pluginId) {
        val nextId = ui.stagePluginSurface?.pluginId
        if (nextId != null) {
            if (nextId != lastAutoFocusedPluginId) {
                lastAutoFocusedPluginId = nextId
                pluginSplitConsoleCollapsed = false
                pluginMiniPodCollapsed = false
                cDeckMode = StageAndroidCDeckMode.Plugin
            }
        } else {
            lastAutoFocusedPluginId = null
            pluginSheetOpen = false
            if (cDeckMode == StageAndroidCDeckMode.Plugin) {
                cDeckMode = StageAndroidCDeckMode.Keyboard
            }
        }
    }
    var tabletopCursorSyncEpoch by remember { mutableIntStateOf(0) }
    var stageImeView by remember { mutableStateOf<StageDirectImeView?>(null) }
    var imeViewFocused by remember { mutableStateOf(false) }
    var imeRequested by remember { mutableStateOf(false) }
    var manualKeyboardOpen by remember { mutableStateOf(false) }
    var customInputPanel by remember { mutableStateOf<StageAndroidCustomInputPanel?>(null) }
    var lastManualInputPanel by remember { mutableStateOf<StageAndroidCustomInputPanel?>(null) }
    var stagePcSymbolLayer by remember { mutableStateOf(false) }
    var customDrawerHeightPx by remember { mutableFloatStateOf(0f) }
    var exitWideOverviewToken by remember { mutableStateOf(0) }
    var markedPreview by remember { mutableStateOf("") }
    var lastTapNormY by remember { mutableStateOf<Float?>(null) }
    var canvasSize by remember { mutableStateOf(IntSize.Zero) }
    var transientNotice by remember { mutableStateOf<String?>(null) }
    var mouseCapsuleOffsetPx by remember { mutableStateOf(Offset.Zero) }
    var radialDwellLatched by remember { mutableStateOf(false) }
    var radialDwellAnchorInRootPx by remember { mutableStateOf(Offset.Zero) }
    var radialDwellEpoch by remember { mutableIntStateOf(0) }
    var radialFanOpen by remember { mutableStateOf(false) }
    var radialAnchorInRootPx by remember { mutableStateOf(Offset.Zero) }
    var radialEverEngaged by remember { mutableStateOf(false) }
    var radialIsHorizontalRail by remember { mutableStateOf(false) }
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

    val displayRotation = view.display?.rotation ?: Surface.ROTATION_0
    val isInMultiWindow = hostActivity?.isInMultiWindowMode == true
    val configWidthDp = configuration.screenWidthDp.toFloat().coerceAtLeast(240f)
    val configHeightDp = configuration.screenHeightDp.toFloat().coerceAtLeast(240f)
    val measuredWidthDp = workspaceSizePx.width / density.density.coerceAtLeast(1f)
    val measuredHeightDp = workspaceSizePx.height / density.density.coerceAtLeast(1f)
    val configNearlySquare = kotlin.math.abs(configWidthDp - configHeightDp) <= 48f
    val hasStalePreRotationWorkspaceSize =
        workspaceSizePx.width > 0 &&
        workspaceSizePx.height > 0 &&
        !isInMultiWindow &&
        !configNearlySquare &&
        ((measuredWidthDp >= measuredHeightDp) != (configWidthDp >= configHeightDp))
    val liveWidthDp = if (workspaceSizePx.width > 0 && !hasStalePreRotationWorkspaceSize) {
        measuredWidthDp
    } else {
        configWidthDp
    }
    val liveHeightDp = if (workspaceSizePx.height > 0 && !hasStalePreRotationWorkspaceSize) {
        measuredHeightDp
    } else {
        configHeightDp
    }
    val adaptiveLayout = resolveStageAndroidAdaptiveLayout(
        containerWidthDp = liveWidthDp,
        containerHeightDp = liveHeightDp,
        hingeAngleDeg = hingeAngleDeg,
        displayRotation = displayRotation,
        isInMultiWindow = isInMultiWindow,
        tabletopDeckCollapsed = tabletopDeckCollapsed,
        manualHalfScreenDeck = manualHalfScreenDeck,
    )
    val isLandscape = adaptiveLayout.chromeMode == StageAndroidChromeMode.VerticalRail
    val isTabletopMode = adaptiveLayout.chromeMode == StageAndroidChromeMode.TabletopDeck
    val isBookFold = adaptiveLayout.foldPosture == StageAndroidFoldPosture.BookVertical
    val hasHorizontalFold = adaptiveLayout.foldPosture == StageAndroidFoldPosture.TabletopHorizontal

    LaunchedEffect(stageActiveVisible, canvasSize, density.density, hasStalePreRotationWorkspaceSize) {
        if (stageActiveVisible && !hasStalePreRotationWorkspaceSize && canvasSize.width > 0 && canvasSize.height > 0) {
            val d = density.density.coerceAtLeast(1f)
            controller?.updateStageViewport(
                canvasSize.width / d,
                canvasSize.height / d,
                d,
            )
        }
    }

    LaunchedEffect(adaptiveLayout.canToggleHalfScreenDeck) {
        if (!adaptiveLayout.canToggleHalfScreenDeck && manualHalfScreenDeck) {
            manualHalfScreenDeck = false
        }
    }

    LaunchedEffect(adaptiveLayout.foldPosture) {
        if (adaptiveLayout.foldPosture == StageAndroidFoldPosture.Flat && tabletopDeckCollapsed) {
            tabletopDeckCollapsed = false
        }
    }

    val systemImeVisible = WindowInsets.isImeVisible
    val imeBottomPx = WindowInsets.ime.getBottom(density).toFloat()
    val imeOpen = systemImeVisible && (imeViewFocused || imeRequested)
    val keyboardOverlayOpen = imeOpen || customInputPanel != null
    var hadSystemIme by remember { mutableStateOf(false) }

    val closeAllStageInputPanels: () -> Unit = {
        customInputPanel = null
        customDrawerHeightPx = 0f
        manualKeyboardOpen = false
        imeRequested = false
        hadSystemIme = false
        markedPreview = ""
        focusManager.clearFocus(force = true)
        softwareKeyboard?.hide()
        stageImeView?.hideKeyboard(hostActivity)
    }

    val switchStageToCustomPanel: (StageAndroidCustomInputPanel) -> Unit = { target ->
        lastManualInputPanel = target
        manualKeyboardOpen = true
        customInputPanel = target
        imeRequested = false
        hadSystemIme = false
        markedPreview = ""
        focusManager.clearFocus(force = true)
        softwareKeyboard?.hide()
        stageImeView?.hideKeyboard(hostActivity)
    }

    val switchStageToSystemIme: () -> Unit = {
        lastManualInputPanel = null
        manualKeyboardOpen = true
        customInputPanel = null
        customDrawerHeightPx = 0f
        focusManager.clearFocus(force = true)
        imeRequested = true
        stageImeView?.showKeyboard(hostActivity)
    }

    LaunchedEffect(ui.controlEnabled) {
        if (!ui.controlEnabled) {
            closeAllStageInputPanels()
            radialDwellLatched = false
            radialFanOpen = false
            radialEverEngaged = false
        }
    }

    // Dismiss keyboard & release held mouse switches when Stage becomes hidden (e.g. switched to Chat)
    LaunchedEffect(stageActiveVisible) {
        if (!stageActiveVisible) {
            moreSheetOpen = false
            menuSheetOpen = false
            controller?.releaseAllMouseButtons(sendWireEvents = true)
            radialDwellLatched = false
            radialFanOpen = false
            radialEverEngaged = false
            onCancelVoice()
            closeAllStageInputPanels()
        }
    }

    // Sync system IME dismissal (including OEM keyboard down-chevron & floating IME modes)
    LaunchedEffect(systemImeVisible, imeViewFocused) {
        if (systemImeVisible && (imeViewFocused || imeRequested)) {
            hadSystemIme = true
            imeRequested = true
        } else if (!systemImeVisible && hadSystemIme) {
            hadSystemIme = false
            if (customInputPanel == null) {
                manualKeyboardOpen = false
            }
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
                if (customInputPanel == null) {
                    if (!imeOpen && !imeRequested) {
                        manualKeyboardOpen = false
                    }
                    if (!imeOpen) {
                        focusManager.clearFocus(force = true)
                        imeRequested = true
                        stageImeView?.showKeyboard(hostActivity)
                    }
                }
            }
            StageTapKeyboardAction.DismissAuto -> {
                if (keyboardOverlayOpen || imeRequested) {
                    closeAllStageInputPanels()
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
        if (prevId != null && prevId != nextId && (keyboardOverlayOpen || imeRequested) && !manualKeyboardOpen) {
            closeAllStageInputPanels()
        }
    }

    // Sync Stage Launcher drawer visibility to controller so data loads are strictly visibility-driven (ADR-0151)
    val launcherOpen = stageActiveVisible && (launcherPresentation != StageLauncherPresentation.Hidden || isPullingBottomBar)
    LaunchedEffect(controller, launcherOpen) {
        controller?.setStageLauncherOpen(launcherOpen)
    }
    DisposableEffect(controller) {
        val boundController = controller
        onDispose {
            boundController?.setStageLauncherOpen(false)
            boundController?.releaseAllMouseButtons(sendWireEvents = true)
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

    val openLauncher: (StageLauncherPresentation) -> Unit = { target ->
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (keyboardOverlayOpen || imeRequested) {
            closeAllStageInputPanels()
        }
        isPullingBottomBar = false
        launcherPresentation = target
    }

    val toggleKeyboard: () -> Unit = {
        if (ui.controlEnabled && connected && supported) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            if (keyboardOverlayOpen) {
                closeAllStageInputPanels()
            } else {
                launcherPresentation = StageLauncherPresentation.Hidden
                moreSheetOpen = false
                menuSheetOpen = false
                manualKeyboardOpen = true
                val preferred = lastManualInputPanel
                if (preferred != null) {
                    customInputPanel = preferred
                    imeRequested = false
                    stageImeView?.hideKeyboard(hostActivity)
                } else {
                    customInputPanel = null
                    focusManager.clearFocus(force = true)
                    imeRequested = true
                    stageImeView?.showKeyboard(hostActivity)
                }
            }
        }
    }

    BackHandler(enabled = stageActiveVisible && (menuSheetOpen || moreSheetOpen || launcherPresentation != StageLauncherPresentation.Hidden || keyboardOverlayOpen)) {
        when {
            menuSheetOpen -> menuSheetOpen = false
            moreSheetOpen -> moreSheetOpen = false
            launcherPresentation != StageLauncherPresentation.Hidden -> launcherPresentation = StageLauncherPresentation.Hidden
            keyboardOverlayOpen -> closeAllStageInputPanels()
        }
    }

    // Porcelain-framed Stage bed reserve (shared by layout padding and IME avoidance offset math)
    val bottomBarReserve = when (adaptiveLayout.chromeMode) {
        StageAndroidChromeMode.BottomBar -> 78.dp
        StageAndroidChromeMode.VerticalRail -> 0.dp
        StageAndroidChromeMode.TabletopDeck -> (liveHeightDp * 0.5f).dp
    }

    // Zero-reflow local keyboard avoidance offset (never changes remote viewportPoints).
    // Subtract the Stage bed's own bottom inset (navigationBars + bottomBarReserve) so we don't
    // double-count it against WindowInsets.ime and push the remote frame up above the modifier bar.
    val navBarBottomPx = if (!isLandscape || isInMultiWindow) {
        WindowInsets.navigationBars.getBottom(density).toFloat()
    } else {
        0f
    }
    val bottomBarReservePx = with(density) { bottomBarReserve.toPx() }
    val systemImeOverlapPx = (imeBottomPx - navBarBottomPx - bottomBarReservePx).coerceAtLeast(0f)
    val rawCustomDrawerPx = when (val panel = customInputPanel) {
        null -> 0f
        else -> if (customDrawerHeightPx > 1f) {
            customDrawerHeightPx
        } else {
            val compact = liveHeightDp < 450f
            val fallbackDp = if (panel == StageAndroidCustomInputPanel.Shortcuts) {
                if (compact) 148.dp else 178.dp
            } else {
                if (compact) 204.dp else 268.dp
            }
            with(density) { fallbackDp.toPx() }
        }
    }
    val customDrawerOverlapPx = if (customInputPanel != null) {
        (rawCustomDrawerPx - navBarBottomPx - bottomBarReservePx).coerceAtLeast(0f)
    } else {
        0f
    }
    val effectiveImeOverlapPx = maxOf(systemImeOverlapPx, customDrawerOverlapPx)
    val keyRowHeightPx = if (customInputPanel == null && imeOpen) with(density) { 47.dp.toPx() } else 0f
    val focusNormY = ui.stageTextFocus.caretNormRect?.centerYNorm ?: lastTapNormY
    val targetImePanY = if (effectiveImeOverlapPx <= 1f) {
        0f
    } else {
        computeStageImePanY(
            canvasHeightPx = canvasSize.height.toFloat(),
            imeBottomPx = effectiveImeOverlapPx,
            keyRowHeightPx = keyRowHeightPx,
            focusNormY = focusNormY,
            // Keep enough clearance below the caret so multi-line composers with a bottom action row
            // (e.g. +, folder, mic) stay completely visible above the floating modifier bar.
            breathingMarginPx = with(density) { 88.dp.toPx() },
        )
    }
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

    LaunchedEffect(radialFanOpen, radialHit.action, radialDwellEpoch) {
        radialDwellLatched = false
        val act = radialHit.action
        if (radialFanOpen && act != null && act.mouseSwitchButton != null) {
            delay(STAGE_RADIAL_LATCH_DWELL_MS)
            if (radialFanOpen && radialHit.action == act) {
                radialDwellLatched = true
                performStageHapticTick(view, strong = true)
            }
        }
    }

    val triggerRadialFanAction: (StageRadialFanAction, Boolean) -> Unit = { action, latchByDwell ->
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
                StageRadialFanAction.RightClick,
                StageRadialFanAction.MiddleClick,
                -> {
                    val btn = if (action == StageRadialFanAction.MiddleClick) {
                        RemoteDesktopMouseButton.Middle
                    } else {
                        RemoteDesktopMouseButton.Right
                    }
                    if (latchByDwell) {
                        performStageHapticTick(view, strong = true)
                        ctrl.openStageMouseCapsule(arming = btn, latching = true)
                        transientNotice = L10n.tr(
                            if (btn == RemoteDesktopMouseButton.Middle) "中键已锁定" else "右键已锁定",
                        )
                    } else if (snapUi.pointerMode == RemoteDesktopPointerMode.Trackpad) {
                        performStageHapticTick(view, strong = false)
                        val stickyMods = ctrl.activeStickyModifierWireNames()
                        ctrl.sendInputEvents(
                            listOf(
                                RemoteDesktopInputEvent.Mouse(
                                    action = "click",
                                    button = btn.wireName,
                                    displayId = snapUi.activeDisplay?.id,
                                    normX = ctrl.localCursorNormX.toDouble(),
                                    normY = ctrl.localCursorNormY.toDouble(),
                                    modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                ),
                            ),
                            clearStickyAfter = ctrl.uiState.value.mouseSwitchState.heldButtons.isEmpty(),
                        )
                        transientNotice = L10n.tr(
                            if (btn == RemoteDesktopMouseButton.Middle) "已发送中键" else "已发送右键",
                        )
                    } else {
                        performStageHapticTick(view, strong = false)
                        val wasLatched = snapUi.mouseSwitchState.isLatched(btn)
                        val armed = ctrl.armStageOneShotMouseButton(
                            button = btn,
                            displayId = snapUi.activeDisplay?.id,
                        )
                        if (wasLatched) {
                            transientNotice = L10n.tr("已解除鼠键锁定")
                        } else if (armed != null) {
                            transientNotice = L10n.tr(
                                if (btn == RemoteDesktopMouseButton.Middle) "点画面任意处触发中键" else "点画面任意处触发右键",
                            )
                        }
                    }
                }
            }
        }
    }

    fun resolveRadialHitFromRoot(
        anchorInRootPx: Offset,
        fingerInRootPx: Offset,
        horizontalRail: Boolean,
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
            isLandscape = horizontalRail,
        )
    }

    fun makeKeyboardRadialCallbacks(horizontalRail: Boolean) = StageKeyboardRadialCallbacks(
        onShortTap = toggleKeyboard,
        onFanOpen = { anchorInRoot, fingerInRoot ->
            radialAnchorInRootPx = anchorInRoot
            radialIsHorizontalRail = horizontalRail
            val initialHit = resolveRadialHitFromRoot(anchorInRoot, fingerInRoot, horizontalRail)
            radialEverEngaged = initialHit.action != null || !initialHit.inDeadZone
            radialHit = initialHit
            radialDwellAnchorInRootPx = fingerInRoot
            radialDwellEpoch += 1
            radialFanOpen = true
            performStageHapticTick(
                view,
                strong = initialHit.action == StageRadialFanAction.PasteFromPhone,
            )
        },
        onFanDrag = { fingerInRoot ->
            val nextHit = resolveRadialHitFromRoot(radialAnchorInRootPx, fingerInRoot, radialIsHorizontalRail)
            if (nextHit.action != null || !nextHit.inDeadZone) {
                radialEverEngaged = true
            }
            if (nextHit.action != radialHit.action) {
                radialDwellAnchorInRootPx = fingerInRoot
                radialDwellEpoch += 1
                performStageHapticTick(
                    view,
                    strong = nextHit.action == StageRadialFanAction.PasteFromPhone,
                )
            } else if (!radialDwellLatched && nextHit.action?.mouseSwitchButton != null) {
                val d = density.density.coerceAtLeast(1f)
                val moveDp = hypot(
                    (fingerInRoot.x - radialDwellAnchorInRootPx.x) / d,
                    (fingerInRoot.y - radialDwellAnchorInRootPx.y) / d,
                )
                if (moveDp >= STAGE_RADIAL_LATCH_STILL_SLOP_DP) {
                    radialDwellAnchorInRootPx = fingerInRoot
                    radialDwellEpoch += 1
                }
            }
            radialHit = nextHit
        },
        onFanRelease = { fingerInRoot ->
            val finalHit = resolveRadialHitFromRoot(radialAnchorInRootPx, fingerInRoot, radialIsHorizontalRail)
            val latched = radialDwellLatched && (finalHit.action == radialHit.action)
            radialDwellLatched = false
            radialFanOpen = false
            radialEverEngaged = false
            finalHit.action?.let { triggerRadialFanAction(it, latched) }
        },
        onFanCancel = {
            radialDwellLatched = false
            radialFanOpen = false
            radialEverEngaged = false
        },
    )
    val bottomKeyboardRadialCallbacks = makeKeyboardRadialCallbacks(horizontalRail = false)
    val railKeyboardRadialCallbacks = makeKeyboardRadialCallbacks(horizontalRail = true)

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
            val handleStageShortcutChar: (Char, Boolean) -> Boolean = { ch, composing ->
                val ctrl = currentController
                val mods = ctrl?.uiState?.value?.stickyModifiers.orEmpty()
                val nonShift = mods.any { it != RemoteDesktopModifier.Shift }
                if (mods.isEmpty()) {
                    false
                } else if (composing) {
                    if (nonShift && ch.code in 0x21..0x7E) {
                        ctrl?.sendKeyPress(ch.lowercaseChar().toString(), consumeSticky = true)
                        true
                    } else {
                        false
                    }
                } else if (ch == ' ' && nonShift) {
                    ctrl?.sendKeyPress("Space", consumeSticky = true)
                    true
                } else if (ch.code in 0x21..0x7E &&
                    (nonShift || ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9')
                ) {
                    ctrl?.sendKeyPress(ch.lowercaseChar().toString(), consumeSticky = true)
                    true
                } else {
                    false
                }
            }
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
                        v.onShortcutChar = handleStageShortcutChar
                        v.onImeDismissRequested = {
                            hadSystemIme = false
                            if (customInputPanel == null) {
                                manualKeyboardOpen = false
                            }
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
                    v.onShortcutChar = handleStageShortcutChar
                    stageImeView = v
                },
                onRelease = { v ->
                    v.hideKeyboard(hostActivity)
                    if (stageImeView === v) stageImeView = null
                },
            )
        }

        // Porcelain-framed Stage bed (NEVER applies imePadding -> zero remote reflow!)
        val rightRailReserve = if (isLandscape && !landscapeRailHidden) {
            if (adaptiveLayout.railCompact) 50.dp else 56.dp
        } else {
            0.dp
        }
        val bedCorner = if (isLandscape || isTabletopMode) 10.dp else 12.dp
        val bedShape = RoundedCornerShape(bedCorner)
        val bedBaseColor = palette.material.base
        val bedHairlineColor = palette.hairline.copy(alpha = if (dark) 0.58f else 0.78f)

        @Composable
        fun RenderFramedStageBed(
            bedModifier: Modifier,
            forceShowCursor: Boolean,
        ) {
            Box(
                modifier = bedModifier
                    .clip(bedShape)
                    .onSizeChanged { nextSize ->
                        canvasSize = nextSize
                        if (stageActiveVisible && !hasStalePreRotationWorkspaceSize && nextSize.width > 0 && nextSize.height > 0) {
                            val d = density.density.coerceAtLeast(1f)
                            controller?.updateStageViewport(
                                nextSize.width / d,
                                nextSize.height / d,
                                d,
                            )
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
                        wheelModeLocked = ui.mouseSwitchState.wheelLocked,
                        onReleaseDragLock = { controller?.setDragLocked(false) },
                        onReleaseWheelMode = { controller?.setStageWheelLocked(false) },
                        composingPreview = markedPreview,
                        transientToast = null,
                        gestureGuideOpen = false,
                        onToggleGestureGuide = {},
                        gestureResetEpoch = foregroundResumeEpoch,
                        exitWideOverviewToken = exitWideOverviewToken,
                        stageMode = true,
                        forceShowCursor = forceShowCursor,
                        externalCursorSyncEpoch = tabletopCursorSyncEpoch,
                        extraPanY = animatedImePanY,
                        onTapNormPosition = { _, ny ->
                            lastTapNormY = ny
                            stageImeView?.resetFenceAndMarked()
                        },
                    )
                }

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
        }

        // Portrait bottom floating Frosted Jade bar timings & visibility predicates
        val imeEnterMs = InteractionMotion.duration(InteractionMotion.Panel)
        val imeExitMs = InteractionMotion.duration(InteractionMotion.Exit)
        val imeStateMs = InteractionMotion.duration(InteractionMotion.State)
        val imeFadeOutMs = InteractionMotion.duration(InteractionMotion.FadeOut)
        val imeCoveringBottomBar = imeBottomPx > (navBarBottomPx + bottomBarReservePx * 0.45f)
        val showPortraitBottomBar = adaptiveLayout.chromeMode == StageAndroidChromeMode.BottomBar &&
            !keyboardOverlayOpen &&
            !imeCoveringBottomBar

        if (isTabletopMode) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .displayCutoutPadding(),
            ) {
                RenderFramedStageBed(
                    bedModifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .padding(start = 3.dp, end = 3.dp, top = 2.dp, bottom = 3.dp),
                    forceShowCursor = true,
                )
                Spacer(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(if (hasHorizontalFold) 18.dp else 8.dp)
                        .testTag("stage-fold-division-gutter"),
                )
                StageTabletopControlDeck(
                    appKey = ui.activeStageAppId,
                    appName = ui.activeStageDisplayTitle ?: ui.activeStageAppName ?: L10n.tr("应用与窗口"),
                    iconPngBase64 = ui.activeStageIconBase64,
                    controlEnabled = ui.controlEnabled,
                    isMacHost = isMacHost,
                    stagePluginSurface = ui.stagePluginSurface,
                    stagePluginState = ui.stagePluginState,
                    cDeckMode = cDeckMode,
                    onSelectCDeckMode = { next -> cDeckMode = next },
                    imeOpen = imeOpen,
                    onToggleSystemIme = {
                        if (ui.controlEnabled && connected && supported) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            if (imeOpen) {
                                closeAllStageInputPanels()
                            } else {
                                customInputPanel = null
                                launcherPresentation = StageLauncherPresentation.Hidden
                                moreSheetOpen = false
                                menuSheetOpen = false
                                focusManager.clearFocus(force = true)
                                manualKeyboardOpen = true
                                imeRequested = true
                                stageImeView?.showKeyboard(hostActivity)
                            }
                        }
                    },
                    menuOpen = menuSheetOpen,
                    moreOpen = moreSheetOpen,
                    fileInputBusy = ui.fileInputBusy,
                    supportsSharedWorkspace = supportsSharedWorkspace && onOpenSharedWorkspace != null,
                    sharedWorkspaceOpen = sharedWorkspaceOpen,
                    voiceActive = voiceActive,
                    virtualMicEnabled = ui.micEnabled,
                    virtualMicLevel = ui.micLevel,
                    stickyModifiers = ui.stickyModifiers,
                    lockedModifiers = ui.lockedModifiers,
                    mouseSwitchState = ui.mouseSwitchState,
                    canvasSize = canvasSize,
                    displayWidth = ui.activeDisplay?.width ?: ui.videoWidth,
                    displayHeight = ui.activeDisplay?.height ?: ui.videoHeight,
                    displayId = ui.activeDisplay?.id,
                    controller = controller,
                    onCursorMoved = { tabletopCursorSyncEpoch += 1 },
                    onOpenLauncher = {
                        performStageHapticTick(view, strong = false)
                        openLauncher(StageLauncherPresentation.QuickPeek)
                    },
                    onOpenMenu = {
                        performStageHapticTick(view, strong = false)
                        launcherPresentation = StageLauncherPresentation.Hidden
                        controller?.requestStageMenu()
                        menuSheetOpen = true
                    },
                    keyboardCallbacks = bottomKeyboardRadialCallbacks,
                    onOpenFileInput = {
                        performStageHapticTick(view, strong = false)
                        onOpenFileInput()
                    },
                    onOpenSharedWorkspace = onOpenSharedWorkspace?.let { openWs ->
                        {
                            if (imeOpen || imeRequested) {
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
                    onExpandFullscreen = {
                        performStageHapticTick(view, strong = false)
                        manualHalfScreenDeck = false
                        if (hasHorizontalFold) {
                            tabletopDeckCollapsed = true
                        }
                    },
                    onOpenMore = {
                        performStageHapticTick(view, strong = false)
                        launcherPresentation = StageLauncherPresentation.Hidden
                        moreSheetOpen = true
                    },
                    onShowNotice = { msg -> transientNotice = msg },
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                )
            }
        } else {
            val activePluginSurface = ui.stagePluginSurface
            val showInlineSplitConsole =
                activePluginSurface != null &&
                    !isLandscape &&
                    !pluginSplitConsoleCollapsed &&
                    showPortraitBottomBar &&
                    launcherPresentation == StageLauncherPresentation.Hidden
            if (showInlineSplitConsole && activePluginSurface != null) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .statusBarsPadding()
                        .navigationBarsPadding()
                        .displayCutoutPadding()
                        .padding(bottom = bottomBarReserve),
                ) {
                    RenderFramedStageBed(
                        bedModifier = Modifier
                            .fillMaxWidth()
                            .weight(1f)
                            .padding(start = 3.dp, end = 3.dp, top = 2.dp, bottom = 2.dp),
                        forceShowCursor = ui.mouseSwitchState.capsuleVisible,
                    )
                    val maxConsoleH = (liveHeightDp * 0.42f).coerceIn(205f, 330f).dp
                    StagePluginSplitConsolePanel(
                        surface = activePluginSurface,
                        pluginState = ui.stagePluginState,
                        controlEnabled = ui.controlEnabled,
                        maxHeight = maxConsoleH,
                        controller = controller,
                        onCollapse = { pluginSplitConsoleCollapsed = true },
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                }
            } else {
                RenderFramedStageBed(
                    bedModifier = Modifier
                        .fillMaxSize()
                        .then(
                            if (!isLandscape) {
                                Modifier
                                    .statusBarsPadding()
                                    .navigationBarsPadding()
                                    .displayCutoutPadding()
                                    .padding(start = 3.dp, end = 3.dp, top = 2.dp, bottom = bottomBarReserve)
                            } else {
                                Modifier
                                    .then(
                                        if (isInMultiWindow) {
                                            Modifier
                                                .statusBarsPadding()
                                                .navigationBarsPadding()
                                        } else {
                                            Modifier
                                        },
                                    )
                                    .displayCutoutPadding()
                                    .padding(start = 3.dp, top = 3.dp, bottom = 3.dp, end = rightRailReserve + 3.dp)
                            },
                        ),
                    forceShowCursor = ui.mouseSwitchState.capsuleVisible,
                )
            }
        }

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
                pointerMode = ui.pointerMode,
                showPointerToggle = adaptiveLayout.showBottomBarPointerToggle,
                showHalfScreenToggle = adaptiveLayout.canToggleHalfScreenDeck,
                onEnableHalfScreenDeck = {
                    performStageHapticTick(view, strong = false)
                    closeAllStageInputPanels()
                    tabletopDeckCollapsed = false
                    manualHalfScreenDeck = true
                },
                maxBarWidthDp = adaptiveLayout.bottomBarMaxWidthDp?.dp,
                controlEnabled = ui.controlEnabled,
                hasSecondarySplit = ui.hasStageSecondaryWindow,
                menuOpen = menuSheetOpen,
                moreOpen = moreSheetOpen,
                keyboardOpen = keyboardOverlayOpen,
                fileInputBusy = ui.fileInputBusy,
                supportsSharedWorkspace = supportsSharedWorkspace,
                sharedWorkspaceOpen = sharedWorkspaceOpen,
                voiceActive = voiceActive,
                virtualMicEnabled = ui.micEnabled,
                virtualMicLevel = ui.micLevel,
                sheetController = launcherSheetController,
                onPrefetchLauncher = {
                    closeAllStageInputPanels()
                    isPullingBottomBar = true
                },
                onCommitLauncherPresentation = { target ->
                    isPullingBottomBar = false
                    launcherPresentation = target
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
                    closeAllStageInputPanels()
                    controller?.requestStageMenu()
                    menuSheetOpen = true
                },
                keyboardCallbacks = bottomKeyboardRadialCallbacks,
                onOpenFileInput = {
                    performStageHapticTick(view, strong = false)
                    onOpenFileInput()
                },
                onOpenSharedWorkspace = onOpenSharedWorkspace?.let { openWs ->
                    {
                        closeAllStageInputPanels()
                        moreSheetOpen = false
                        menuSheetOpen = false
                        launcherPresentation = StageLauncherPresentation.Hidden
                        openWs()
                    }
                },
                voiceCallbacks = onBuildVoiceCallbacks(RemoteDesktopVoiceAnchor.BottomDock),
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
                onToggleMouseCapsule = {
                    performStageHapticTick(view, strong = true)
                    controller?.toggleStageMouseCapsule(ui.activeDisplay?.id)
                },
                onOpenMore = {
                    performStageHapticTick(view, strong = false)
                    closeAllStageInputPanels()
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

        if (hasHorizontalFold && tabletopDeckCollapsed && !keyboardOverlayOpen && launcherPresentation == StageLauncherPresentation.Hidden) {
            OrbisFrostedFloaterSurface(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .statusBarsPadding()
                    .displayCutoutPadding()
                    .padding(top = 8.dp, end = rightRailReserve + 12.dp)
                    .testTag("stage-restore-tabletop-pill"),
                shape = CircleShape,
                shadowScale = 0.6f,
            ) {
                Row(
                    modifier = Modifier
                        .clickable(role = Role.Button) {
                            performStageHapticTick(view, strong = false)
                            tabletopDeckCollapsed = false
                        }
                        .padding(horizontal = 11.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(
                        imageVector = OrbisSymbols.Computer,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(13.dp),
                    )
                    Text(
                        text = L10n.tr("折痕操控台"),
                        style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                        color = palette.ink,
                    )
                }
            }
        }

        // Landscape compact right vertical Frosted Jade rail (or edge reveal tab when hidden, both swipeable & smoothly animated)
        AnimatedVisibility(
            visible = isLandscape && !keyboardOverlayOpen && landscapeRailHidden,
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
            visible = isLandscape && !keyboardOverlayOpen && !landscapeRailHidden,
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
                compact = adaptiveLayout.railCompact,
                maxRailHeightDp = adaptiveLayout.availableRailHeightDp.dp,
                controlEnabled = ui.controlEnabled,
                menuOpen = menuSheetOpen,
                moreOpen = moreSheetOpen,
                fileInputBusy = ui.fileInputBusy,
                supportsSharedWorkspace = supportsSharedWorkspace,
                sharedWorkspaceOpen = sharedWorkspaceOpen,
                voiceActive = voiceActive,
                virtualMicEnabled = ui.micEnabled,
                virtualMicLevel = ui.micLevel,
                showHalfScreenToggle = adaptiveLayout.canToggleHalfScreenDeck,
                onEnableHalfScreenDeck = {
                    performStageHapticTick(view, strong = false)
                    closeAllStageInputPanels()
                    tabletopDeckCollapsed = false
                    manualHalfScreenDeck = true
                },
                onOpenLauncher = { openLauncher(StageLauncherPresentation.Full) },
                onOpenMenu = {
                    performStageHapticTick(view, strong = false)
                    closeAllStageInputPanels()
                    controller?.requestStageMenu()
                    menuSheetOpen = true
                },
                keyboardCallbacks = railKeyboardRadialCallbacks,
                onOpenFileInput = {
                    performStageHapticTick(view, strong = false)
                    onOpenFileInput()
                },
                onOpenSharedWorkspace = onOpenSharedWorkspace?.let { openWs ->
                    {
                        closeAllStageInputPanels()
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
                onToggleMouseCapsule = {
                    performStageHapticTick(view, strong = true)
                    controller?.toggleStageMouseCapsule(ui.activeDisplay?.id)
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
                    closeAllStageInputPanels()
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
                visible = customInputPanel == null && imeOpen && ui.controlEnabled,
                enter = fadeIn(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) +
                    slideInVertically(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) { it / 2 },
                exit = fadeOut(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) +
                    slideOutVertically(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) { it / 2 },
                label = "stageImeModifierBarVisibility",
            ) {
                StageImeModifierBar(
                    isMacHost = isMacHost,
                    stickyModifiers = ui.stickyModifiers,
                    lockedModifiers = ui.lockedModifiers,
                    onSwitchToPcKeyboard = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        switchStageToCustomPanel(StageAndroidCustomInputPanel.PcKeyboard)
                    },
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
                    onHideKeyboard = closeAllStageInputPanels,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        AnimatedVisibility(
            visible = customInputPanel != null && ui.controlEnabled && launcherPresentation == StageLauncherPresentation.Hidden,
            enter = fadeIn(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) +
                slideInVertically(tween(imeEnterMs, easing = InteractionMotion.ReplyEase)) { it / 2 },
            exit = fadeOut(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) +
                slideOutVertically(tween(imeExitMs, easing = InteractionMotion.ReplyEase)) { it / 2 },
            modifier = Modifier.align(Alignment.BottomCenter),
            label = "stageCustomPcInputDrawerVisibility",
        ) {
            val activeCustom = customInputPanel
            if (activeCustom != null) {
                StageCleanPcInputDrawer(
                    activePanel = activeCustom,
                    isMacHost = isMacHost,
                    isCompactHeight = liveHeightDp < 450f,
                    stickyModifiers = ui.stickyModifiers,
                    lockedModifiers = ui.lockedModifiers,
                    symbolLayer = stagePcSymbolLayer,
                    onToggleSymbolLayer = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        stagePcSymbolLayer = !stagePcSymbolLayer
                    },
                    onSwitchToSystemIme = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        switchStageToSystemIme()
                    },
                    onToggleShortcuts = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        val next = if (activeCustom == StageAndroidCustomInputPanel.Shortcuts) {
                            StageAndroidCustomInputPanel.PcKeyboard
                        } else {
                            StageAndroidCustomInputPanel.Shortcuts
                        }
                        switchStageToCustomPanel(next)
                    },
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
                    onTriggerShortcut = { item ->
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        if (item.id == "copy") {
                            controller?.copyRemoteSelectionAndRead { res ->
                                val copied = res.getOrNull().orEmpty()
                                if (copied.isNotEmpty()) {
                                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                    cm?.setPrimaryClip(ClipData.newPlainText("Orbis", copied))
                                    transientNotice = L10n.tr("已复制并同步到手机")
                                }
                            }
                        } else {
                            controller?.sendShortcut(item)
                        }
                    },
                    onDismiss = closeAllStageInputPanels,
                    modifier = Modifier
                        .fillMaxWidth()
                        .onSizeChanged { sz ->
                            customDrawerHeightPx = sz.height.toFloat()
                        },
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

        // Floating Mist Porcelain Stage Plugin Mini Pod (collapsed split console or landscape rail mode)
        val floatingPluginSurface = ui.stagePluginSurface
        if (floatingPluginSurface != null &&
            launcherPresentation == StageLauncherPresentation.Hidden &&
            !keyboardOverlayOpen &&
            !imeCoveringBottomBar &&
            !isTabletopMode &&
            (pluginSplitConsoleCollapsed || isLandscape)
        ) {
            val maxDxPx = ((workspaceSizePx.width.toFloat() * 0.5f) - with(density) { 120.dp.toPx() }).coerceAtLeast(0f)
            val maxDyPx = (workspaceSizePx.height.toFloat() - with(density) { 150.dp.toPx() }).coerceAtLeast(0f)
            val clampedDx = pluginPodOffsetPx.x.coerceIn(-maxDxPx, maxDxPx)
            val clampedDy = pluginPodOffsetPx.y.coerceIn(-maxDyPx, 0f)
            StagePluginMiniPod(
                surface = floatingPluginSurface,
                pluginState = ui.stagePluginState,
                controlEnabled = ui.controlEnabled,
                collapsed = pluginMiniPodCollapsed,
                onSetCollapsed = { next -> pluginMiniPodCollapsed = next },
                onExpandConsole = {
                    if (!isLandscape) {
                        pluginSplitConsoleCollapsed = false
                    } else if (adaptiveLayout.canToggleHalfScreenDeck) {
                        cDeckMode = StageAndroidCDeckMode.Plugin
                        tabletopDeckCollapsed = false
                        manualHalfScreenDeck = true
                    } else {
                        pluginSheetOpen = true
                    }
                },
                onDragDelta = { delta ->
                    pluginPodOffsetPx = Offset(
                        (pluginPodOffsetPx.x + delta.x).coerceIn(-maxDxPx, maxDxPx),
                        (pluginPodOffsetPx.y + delta.y).coerceIn(-maxDyPx, 0f),
                    )
                },
                controller = controller,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .padding(bottom = if (!isLandscape) 66.dp else 14.dp)
                    .offset { androidx.compose.ui.unit.IntOffset(clampedDx.roundToInt(), clampedDy.roundToInt()) },
            )
        }

        // Draggable Tactile Porcelain Mouse Microswitch & Scroll-Wheel Capsule (`[左键 | 中键↕ | 右键 | 滚轮 | ✕]`)
        if (ui.mouseSwitchState.capsuleVisible && ui.controlEnabled && launcherPresentation == StageLauncherPresentation.Hidden) {
            val maxDxPx = ((workspaceSizePx.width.toFloat() * 0.5f) - with(density) { 142.dp.toPx() }).coerceAtLeast(0f)
            val maxDyPx = (workspaceSizePx.height.toFloat() - with(density) { 140.dp.toPx() }).coerceAtLeast(0f)
            val clampedDx = mouseCapsuleOffsetPx.x.coerceIn(-maxDxPx, maxDxPx)
            val clampedDy = mouseCapsuleOffsetPx.y.coerceIn(0f, maxDyPx)
            StageAndroidMouseMicroswitchCapsule(
                mouseSwitchState = ui.mouseSwitchState,
                controlEnabled = ui.controlEnabled,
                isMacHost = isMacHost,
                stageNegotiated = ui.stageNegotiated,
                controller = controller,
                displayId = ui.activeDisplay?.id,
                onDragDelta = { delta ->
                    mouseCapsuleOffsetPx = Offset(
                        (mouseCapsuleOffsetPx.x + delta.x).coerceIn(-maxDxPx, maxDxPx),
                        (mouseCapsuleOffsetPx.y + delta.y).coerceIn(0f, maxDyPx),
                    )
                },
                onShowNotice = { msg -> transientNotice = msg },
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .statusBarsPadding()
                    .padding(top = 10.dp)
                    .offset { androidx.compose.ui.unit.IntOffset(clampedDx.roundToInt(), clampedDy.roundToInt()) }
                    .testTag("stage-armed-mouse-pill"),
            )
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
        val bookLeafOffsetX = if (isBookFold) (liveWidthDp * 0.25f).dp else 0.dp
        val customDrawerBottomDp = with(density) {
            rawCustomDrawerPx.toDp()
        }
        val noticeBottomPadding by animateDpAsState(
            targetValue = when {
                customInputPanel != null -> customDrawerBottomDp + 12.dp
                imeOpen -> 56.dp
                isTabletopMode -> (liveHeightDp * 0.5f + 16f).dp
                !isLandscape -> 82.dp
                else -> 16.dp
            },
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
                .offset(x = bookLeafOffsetX)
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
                isLandscape = radialIsHorizontalRail,
            )
            StageKeyboardRadialFanOverlay(
                centerXDp = centerXDp,
                centerYDp = centerYDp,
                viewportWidthDp = vwDp,
                viewportHeightDp = vhDp,
                hit = radialHit,
                everEngaged = radialEverEngaged,
                dwellLatched = radialDwellLatched,
                isLandscape = radialIsHorizontalRail,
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
            bookFoldTrailingLeafOnly = isBookFold,
            onPresentationChange = { next ->
                isPullingBottomBar = false
                launcherPresentation = next
            },
            onSelectWindow = { win ->
                isPullingBottomBar = false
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
                isPullingBottomBar = false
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
            onNewWindowForApp = { pid, bundleId, appId, appName ->
                launcherPresentation = StageLauncherPresentation.Hidden
                controller?.performStageWindowAction(
                    action = StageWindowActionKind.NewWindow,
                    pid = pid,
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
                onScanScreenQr = {
                    moreSheetOpen = false
                    onScanScreenQr()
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
                onOpenPluginConsole = if (ui.stagePluginSurface != null) {
                    {
                        menuSheetOpen = false
                        if (adaptiveLayout.canToggleHalfScreenDeck) {
                            cDeckMode = StageAndroidCDeckMode.Plugin
                            tabletopDeckCollapsed = false
                            manualHalfScreenDeck = true
                        } else if (!isLandscape && liveHeightDp >= 520f) {
                            pluginSplitConsoleCollapsed = false
                        } else {
                            pluginSheetOpen = true
                        }
                    }
                } else {
                    null
                },
                onDismiss = { menuSheetOpen = false },
            )
        }

        val sheetPluginSurface = ui.stagePluginSurface
        if (pluginSheetOpen && sheetPluginSurface != null) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(palette.material.scrim.copy(alpha = 0.36f))
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = { pluginSheetOpen = false },
                    ),
                contentAlignment = Alignment.BottomCenter,
            ) {
                Box(
                    modifier = Modifier
                        .widthIn(max = 560.dp)
                        .fillMaxWidth()
                        .navigationBarsPadding()
                        .padding(horizontal = 12.dp, vertical = 10.dp)
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = {},
                        ),
                ) {
                    StagePluginSplitConsolePanel(
                        surface = sheetPluginSurface,
                        pluginState = ui.stagePluginState,
                        controlEnabled = ui.controlEnabled,
                        maxHeight = (liveHeightDp * 0.78f).coerceIn(260f, 520f).dp,
                        controller = controller,
                        onCollapse = { pluginSheetOpen = false },
                    )
                }
            }
        }
    }
}

@Composable
private fun StagePortraitBottomBar(
    appKey: String?,
    appName: String,
    iconPngBase64: String?,
    pointerMode: RemoteDesktopPointerMode = RemoteDesktopPointerMode.DirectTouch,
    showPointerToggle: Boolean = false,
    showHalfScreenToggle: Boolean = false,
    onEnableHalfScreenDeck: () -> Unit = {},
    maxBarWidthDp: Dp? = null,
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
    onTogglePointerMode: () -> Unit = {},
    onToggleMouseCapsule: (() -> Unit)? = null,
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
            .then(
                if (maxBarWidthDp != null) {
                    Modifier.widthIn(max = maxBarWidthDp).fillMaxWidth()
                } else {
                    Modifier.fillMaxWidth()
                },
            )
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
                        if (showHalfScreenToggle) {
                            StageBarIconButton(
                                icon = OrbisSymbols.Computer,
                                contentDescription = L10n.tr("半屏键盘"),
                                active = false,
                                size = discSize,
                                onClick = onEnableHalfScreenDeck,
                                modifier = Modifier.testTag("stage-bottom-halfscreen-deck"),
                            )
                        }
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
                        if (showPointerToggle) {
                            StageBarIconButton(
                                icon = if (pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                                    Icons.Rounded.TouchApp
                                } else {
                                    Icons.Rounded.Mouse
                                },
                                contentDescription = if (pointerMode == RemoteDesktopPointerMode.DirectTouch) {
                                    L10n.tr("直点触控")
                                } else {
                                    L10n.tr("玻璃触控板")
                                },
                                active = pointerMode == RemoteDesktopPointerMode.Trackpad,
                                size = discSize,
                                onClick = onTogglePointerMode,
                                onLongClick = onToggleMouseCapsule,
                                modifier = Modifier.testTag("stage-bottom-pointer-mode"),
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
    compact: Boolean = false,
    maxRailHeightDp: Dp = 640.dp,
    controlEnabled: Boolean,
    menuOpen: Boolean = false,
    moreOpen: Boolean = false,
    fileInputBusy: Boolean = false,
    supportsSharedWorkspace: Boolean = false,
    sharedWorkspaceOpen: Boolean = false,
    voiceActive: Boolean = false,
    virtualMicEnabled: Boolean = false,
    virtualMicLevel: Float = 0f,
    showHalfScreenToggle: Boolean = false,
    onEnableHalfScreenDeck: () -> Unit = {},
    onOpenLauncher: () -> Unit,
    onOpenMenu: () -> Unit,
    keyboardCallbacks: StageKeyboardRadialCallbacks,
    onOpenFileInput: () -> Unit,
    onOpenSharedWorkspace: (() -> Unit)? = null,
    voiceCallbacks: RemoteDesktopVoiceGestureCallbacks,
    onToggleVirtualMic: () -> Unit = {},
    onTogglePointerMode: () -> Unit,
    onToggleMouseCapsule: (() -> Unit)? = null,
    onOpenClipboard: () -> Unit,
    onHideRail: () -> Unit,
    onOpenMore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val railWidth = if (compact) 44.dp else 48.dp
    val btnSize = if (compact) 30.dp else 34.dp
    val topIconWrapSize = if (compact) 32.dp else 36.dp
    val spacing = if (compact) 4.dp else 5.dp
    OrbisFrostedFloaterSurface(
        modifier = modifier
            .width(railWidth)
            .heightIn(max = maxRailHeightDp)
            .testTag("stage-landscape-rail"),
        shape = RoundedCornerShape(24.dp),
        shadowScale = 0.85f,
    ) {
        CompositionLocalProvider(LocalOrbisSurface provides null) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(vertical = if (compact) 5.dp else 7.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(spacing),
            ) {
                NeumorphSurface(
                    modifier = Modifier
                        .size(topIconWrapSize)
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
                            size = if (compact) 20.dp else 22.dp,
                        )
                    }
                }
                val hasWorkspace = supportsSharedWorkspace && onOpenSharedWorkspace != null
                if (controlEnabled) {
                    if (showHalfScreenToggle) {
                        StageBarIconButton(
                            icon = OrbisSymbols.Computer,
                            contentDescription = L10n.tr("半屏键盘"),
                            active = false,
                            size = btnSize,
                            onClick = onEnableHalfScreenDeck,
                            modifier = Modifier.testTag("stage-rail-halfscreen-deck"),
                        )
                    }
                    StageBarIconButton(
                        icon = OrbisSymbols.Menu,
                        contentDescription = L10n.tr("应用菜单"),
                        active = menuOpen,
                        size = btnSize,
                        onClick = onOpenMenu,
                    )
                    StageBarKeyboardRadialButton(
                        active = false,
                        size = btnSize,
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
                        size = btnSize,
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
                        size = btnSize,
                        callbacks = voiceCallbacks,
                        modifier = Modifier.testTag("stage-rail-voice"),
                    )
                    if (virtualMicEnabled) {
                        StageVirtualMicActiveButton(
                            level = virtualMicLevel,
                            size = btnSize,
                            onClick = onToggleVirtualMic,
                            modifier = Modifier.testTag("stage-rail-virtual-mic"),
                        )
                    }
                    StageBarIconButton(
                        icon = if (pointerMode == RemoteDesktopPointerMode.DirectTouch) Icons.Rounded.TouchApp else Icons.Rounded.Mouse,
                        contentDescription = if (pointerMode == RemoteDesktopPointerMode.DirectTouch) L10n.tr("直点触控") else L10n.tr("玻璃触控板"),
                        active = pointerMode == RemoteDesktopPointerMode.Trackpad,
                        size = btnSize,
                        onClick = onTogglePointerMode,
                        onLongClick = onToggleMouseCapsule,
                    )
                    StageBarIconButton(
                        icon = Icons.Rounded.ContentPaste,
                        contentDescription = L10n.tr("剪贴板"),
                        size = btnSize,
                        onClick = onOpenClipboard,
                    )
                }
                StageBarIconButton(
                    icon = Icons.Rounded.VisibilityOff,
                    contentDescription = L10n.tr("隐藏"),
                    size = btnSize,
                    onClick = onHideRail,
                )
                StageBarIconButton(
                    icon = OrbisSymbols.MoreHoriz,
                    contentDescription = L10n.tr("更多"),
                    active = moreOpen,
                    size = btnSize,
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
    dwellLatched: Boolean = false,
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
                    if (selected && dwellLatched && spec.action.mouseSwitchButton != null) {
                        Spacer(Modifier.height(1.5.dp))
                        Box(
                            modifier = Modifier
                                .width(14.dp)
                                .height(2.5.dp)
                                .clip(CircleShape)
                                .background(palette.accent),
                        )
                    }
                }
            }

            // 5. Center recessed porcelain hub well (⌨ at rest, lock on dwell latch, danger-ink ✕ when cancelled)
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
                            imageVector = when {
                                showCancel -> Icons.Rounded.Close
                                dwellLatched -> Icons.Rounded.Lock
                                else -> OrbisSymbols.Keyboard
                            },
                            contentDescription = null,
                            tint = when {
                                showCancel -> palette.danger
                                dwellLatched -> palette.accent
                                else -> palette.muted
                            },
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
@Composable
private fun StageHeaderIconCap(
    icon: ImageVector,
    active: Boolean = false,
    contentDescription: String,
    tag: String,
    onClick: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val shape = RoundedCornerShape(8.dp)
    if (active) {
        NeumorphSurface(
            modifier = Modifier
                .size(width = 36.dp, height = 31.dp)
                .semantics {
                    this.contentDescription = contentDescription
                    this.selected = true
                }
                .testTag(tag),
            shape = shape,
            style = NeumorphStyle.Pressed,
            shadowScale = 0.45f,
            onClick = onClick,
        ) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = palette.accent,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
    } else {
        Box(
            modifier = Modifier
                .size(width = 36.dp, height = 31.dp)
                .clip(shape)
                .background(palette.material.lift)
                .border(0.65.dp, palette.hairline.copy(alpha = 0.62f), shape)
                .clickable(role = Role.Button, onClick = onClick)
                .semantics { this.contentDescription = contentDescription }
                .testTag(tag),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = palette.muted,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageImeModifierBar(
    isMacHost: Boolean,
    stickyModifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    onSwitchToPcKeyboard: () -> Unit,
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
                    .height(45.dp)
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                StageHeaderIconCap(
                    icon = RemoteDesktopSymbols.PcSwitch,
                    contentDescription = L10n.tr("电脑键盘"),
                    tag = "stage-keyboard-switch-pc",
                    onClick = onSwitchToPcKeyboard,
                )

                Row(
                    modifier = Modifier
                        .weight(1f)
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    StageModifierCap(
                        label = "Ctrl",
                        armed = RemoteDesktopModifier.Ctrl in stickyModifiers,
                        locked = RemoteDesktopModifier.Ctrl in lockedModifiers,
                        onTap = { onToggleModifier(RemoteDesktopModifier.Ctrl) },
                        onLongPress = { onLockModifier(RemoteDesktopModifier.Ctrl) },
                    )
                    StageModifierCap(
                        label = if (isMacHost) "Opt" else "Alt",
                        armed = RemoteDesktopModifier.Alt in stickyModifiers,
                        locked = RemoteDesktopModifier.Alt in lockedModifiers,
                        onTap = { onToggleModifier(RemoteDesktopModifier.Alt) },
                        onLongPress = { onLockModifier(RemoteDesktopModifier.Alt) },
                    )
                    StageModifierCap(
                        label = if (isMacHost) "Cmd" else "Win",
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
                    PcVirtualKeyCap(
                        modifier = Modifier.height(31.dp).widthIn(min = 38.dp),
                        primaryLabel = "Esc",
                        role = RemoteDesktopPcKeyRole.Peripheral,
                        active = false,
                        locked = false,
                        darkGlass = false,
                        compact = false,
                        repeatable = false,
                        horizontalPadding = 8.dp,
                        contentDescription = "Escape",
                        tag = "stage-imekey-esc",
                        onPress = { onSendKey("Escape") },
                        onLongPress = null,
                    )
                    PcVirtualKeyCap(
                        modifier = Modifier.height(31.dp).widthIn(min = 38.dp),
                        primaryLabel = "Tab",
                        role = RemoteDesktopPcKeyRole.Peripheral,
                        active = false,
                        locked = false,
                        darkGlass = false,
                        compact = false,
                        repeatable = false,
                        horizontalPadding = 8.dp,
                        contentDescription = "Tab",
                        tag = "stage-imekey-tab",
                        onPress = { onSendKey("Tab") },
                        onLongPress = null,
                    )
                    PcVirtualKeyCap(
                        modifier = Modifier.height(31.dp).widthIn(min = 38.dp),
                        primaryLabel = "Del",
                        role = RemoteDesktopPcKeyRole.Peripheral,
                        active = false,
                        locked = false,
                        darkGlass = false,
                        compact = false,
                        repeatable = true,
                        horizontalPadding = 8.dp,
                        contentDescription = L10n.tr("向前删除"),
                        tag = "stage-imekey-del",
                        onPress = { onSendKey("Delete") },
                        onLongPress = null,
                    )
                    listOf(
                        Triple(RemoteDesktopPcKeyIcon.ArrowLeft, L10n.tr("左方向键"), "ArrowLeft"),
                        Triple(RemoteDesktopPcKeyIcon.ArrowDown, L10n.tr("下方向键"), "ArrowDown"),
                        Triple(RemoteDesktopPcKeyIcon.ArrowUp, L10n.tr("上方向键"), "ArrowUp"),
                        Triple(RemoteDesktopPcKeyIcon.ArrowRight, L10n.tr("右方向键"), "ArrowRight"),
                    ).forEach { (iconKind, desc, wireKey) ->
                        PcVirtualKeyCap(
                            modifier = Modifier.size(width = 33.dp, height = 31.dp),
                            primaryLabel = "",
                            role = RemoteDesktopPcKeyRole.Peripheral,
                            icon = iconKind,
                            active = false,
                            locked = false,
                            darkGlass = false,
                            compact = false,
                            repeatable = true,
                            horizontalPadding = 4.dp,
                            contentDescription = desc,
                            tag = "stage-imearrow-${wireKey.lowercase()}",
                            onPress = { onSendKey(wireKey) },
                            onLongPress = null,
                        )
                    }
                }
                StageHeaderIconCap(
                    icon = Icons.Rounded.KeyboardHide,
                    contentDescription = L10n.tr("隐藏键盘"),
                    tag = "stage-keyboard-dismiss",
                    onClick = onHideKeyboard,
                )
            }
        }
    }
}

@Composable
private fun StageCleanPcInputDrawer(
    activePanel: StageAndroidCustomInputPanel,
    isMacHost: Boolean,
    isCompactHeight: Boolean,
    stickyModifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    symbolLayer: Boolean,
    onToggleSymbolLayer: () -> Unit,
    onSwitchToSystemIme: () -> Unit,
    onToggleShortcuts: () -> Unit,
    onToggleModifier: (RemoteDesktopModifier) -> Unit,
    onLockModifier: (RemoteDesktopModifier) -> Unit,
    onSendKey: (String) -> Unit,
    onTriggerShortcut: (RemoteDesktopShortcutItem) -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val shortcutsActive = activePanel == StageAndroidCustomInputPanel.Shortcuts
    val shortcuts = remember(isMacHost) { remoteDesktopShortcuts(isMacHost) }

    Column(
        modifier = modifier
            .background(palette.material.base)
            .navigationBarsPadding()
            .displayCutoutPadding()
            .testTag("stage-pc-input-drawer"),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(0.75.dp)
                .background(palette.hairline),
        )
        CompositionLocalProvider(LocalOrbisSurface provides null) {
            Column(
                modifier = Modifier
                    .widthIn(max = 720.dp)
                    .fillMaxWidth()
                    .padding(
                        start = 8.dp,
                        end = 8.dp,
                        top = 5.dp,
                        bottom = if (isCompactHeight) 4.dp else 8.dp,
                    ),
                verticalArrangement = Arrangement.spacedBy(if (isCompactHeight) 4.dp else 6.dp),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(if (isCompactHeight) 34.dp else 38.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    StageHeaderIconCap(
                        icon = RemoteDesktopSymbols.Globe,
                        contentDescription = L10n.tr("手机输入法"),
                        tag = "stage-keyboard-switch-ime",
                        onClick = onSwitchToSystemIme,
                    )
                    StageHeaderIconCap(
                        icon = RemoteDesktopSymbols.Shortcuts,
                        active = shortcutsActive,
                        contentDescription = L10n.tr("组合键"),
                        tag = "stage-keyboard-switch-shortcuts",
                        onClick = onToggleShortcuts,
                    )

                    if (activePanel == StageAndroidCustomInputPanel.PcKeyboard) {
                        OrbisPcFunctionStripRow(
                            isMacHost = isMacHost,
                            isCompactHeight = isCompactHeight,
                            darkGlass = false,
                            idPrefix = "stage-pckey",
                            onPressKey = onSendKey,
                            modifier = Modifier.weight(1f),
                        )
                    } else {
                        Spacer(Modifier.weight(1f))
                    }

                    StageHeaderIconCap(
                        icon = Icons.Rounded.KeyboardHide,
                        contentDescription = L10n.tr("隐藏键盘"),
                        tag = "stage-keyboard-dismiss",
                        onClick = onDismiss,
                    )
                }

                if (activePanel == StageAndroidCustomInputPanel.PcKeyboard) {
                    OrbisCleanPcKeyboardGrid(
                        isMacHost = isMacHost,
                        stickyModifiers = stickyModifiers,
                        lockedModifiers = lockedModifiers,
                        symbolLayer = symbolLayer,
                        onToggleSymbolLayer = onToggleSymbolLayer,
                        isCompactHeight = isCompactHeight,
                        darkGlass = false,
                        idPrefix = "stage-pckey",
                        onToggleModifier = onToggleModifier,
                        onLockModifier = onLockModifier,
                        onPressKey = onSendKey,
                    )
                } else {
                    OrbisCoreShortcutsGrid(
                        shortcuts = shortcuts,
                        isCompactHeight = isCompactHeight,
                        darkGlass = false,
                        idPrefix = "stage-shortcut",
                        onTriggerShortcut = onTriggerShortcut,
                        modifier = Modifier.padding(vertical = if (isCompactHeight) 4.dp else 8.dp),
                    )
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
    onScanScreenQr: () -> Unit = {},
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
                .widthIn(max = 560.dp)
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
                    if (ui.isStageSupported) {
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

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 42.dp)
                            .clickable(role = Role.Button, onClick = onScanScreenQr)
                            .padding(horizontal = 14.dp, vertical = 9.dp)
                            .testTag("stage-more-screen-qr"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.QrCode2,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = L10n.tr("识别屏幕码"),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                            color = palette.ink,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                        )
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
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
    onOpenPluginConsole: (() -> Unit)? = null,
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
                .widthIn(max = 560.dp)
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

            val menuPluginSurface = ui.stagePluginSurface
            if (menuPluginSurface != null && onOpenPluginConsole != null) {
                CompositionLocalProvider(LocalOrbisSurface provides null) {
                    NeumorphSurface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(38.dp)
                            .testTag("stage-menu-open-plugin-console"),
                        shape = RoundedCornerShape(13.dp),
                        style = NeumorphStyle.Raised,
                        shadowScale = 0.46f,
                        onClick = {
                            performStageHapticTick(view, strong = false)
                            onOpenPluginConsole()
                        },
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(horizontal = 13.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = stagePluginIconVector(menuPluginSurface.icon),
                                contentDescription = null,
                                tint = palette.accent,
                                modifier = Modifier.size(15.dp),
                            )
                            Text(
                                text = menuPluginSurface.displayTitle,
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = palette.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = L10n.tr("展开控制台"),
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = palette.accent,
                                maxLines = 1,
                            )
                            Icon(
                                imageVector = OrbisSymbols.ChevronRight,
                                contentDescription = null,
                                tint = palette.accent,
                                modifier = Modifier.size(14.dp),
                            )
                        }
                    }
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

internal enum class StageAndroidFoldPosture {
    Flat,
    TabletopHorizontal,
    BookVertical,
}

internal enum class StageAndroidChromeMode {
    BottomBar,
    VerticalRail,
    TabletopDeck,
}

internal enum class StageAndroidCDeckMode {
    Plugin,
    Keyboard,
    Trackpad,
}

internal sealed interface StageAndroidCDeckKeyAction {
    data class SendKey(val key: String) : StageAndroidCDeckKeyAction
    data class ModifierKey(val modifier: RemoteDesktopModifier) : StageAndroidCDeckKeyAction
    data object ToggleSystemIme : StageAndroidCDeckKeyAction
    data class MouseClick(val button: String) : StageAndroidCDeckKeyAction
    data object ShortcutUndo : StageAndroidCDeckKeyAction
    data object ShortcutCopy : StageAndroidCDeckKeyAction
    data object ShortcutPaste : StageAndroidCDeckKeyAction
}

internal data class StageAndroidCDeckKeySpec(
    val id: String,
    val primary: String,
    val secondary: String? = null,
    val weight: Float = 1.0f,
    val repeatable: Boolean = false,
    val isAccent: Boolean = false,
    val action: StageAndroidCDeckKeyAction,
)

internal fun stageAndroidCDeckFunctionRowSpecs(isMacHost: Boolean): List<StageAndroidCDeckKeySpec> = buildList {
    add(StageAndroidCDeckKeySpec("fn_esc", "Esc", weight = 1.15f, action = StageAndroidCDeckKeyAction.SendKey("Escape")))
    add(StageAndroidCDeckKeySpec("fn_undo", "撤销", weight = 1.15f, action = StageAndroidCDeckKeyAction.ShortcutUndo))
    add(StageAndroidCDeckKeySpec("fn_copy", "复制", weight = 1.15f, action = StageAndroidCDeckKeyAction.ShortcutCopy))
    add(StageAndroidCDeckKeySpec("fn_paste", "粘贴", weight = 1.15f, action = StageAndroidCDeckKeyAction.ShortcutPaste))
    for (f in 1..12) {
        add(StageAndroidCDeckKeySpec("fn_f$f", "F$f", action = StageAndroidCDeckKeyAction.SendKey("F$f")))
    }
    add(StageAndroidCDeckKeySpec("fn_home", "Home", action = StageAndroidCDeckKeyAction.SendKey("Home")))
    add(StageAndroidCDeckKeySpec("fn_end", "End", action = StageAndroidCDeckKeyAction.SendKey("End")))
    add(StageAndroidCDeckKeySpec("fn_pgup", "PgUp", repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("PageUp")))
    add(StageAndroidCDeckKeySpec("fn_pgdn", "PgDn", repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("PageDown")))
    if (!isMacHost) {
        add(StageAndroidCDeckKeySpec("fn_ins", "Ins", action = StageAndroidCDeckKeyAction.SendKey("Insert")))
        add(StageAndroidCDeckKeySpec("fn_del", "Del", repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("Delete")))
    }
}

internal fun stageAndroidCDeckAnsiRows(isMacHost: Boolean): List<List<StageAndroidCDeckKeySpec>> {
    val numberPairs = listOf(
        Triple("grave", "`", "~"),
        Triple("1", "1", "!"),
        Triple("2", "2", "@"),
        Triple("3", "3", "#"),
        Triple("4", "4", "$"),
        Triple("5", "5", "%"),
        Triple("6", "6", "^"),
        Triple("7", "7", "&"),
        Triple("8", "8", "*"),
        Triple("9", "9", "("),
        Triple("0", "0", ")"),
        Triple("minus", "-", "_"),
        Triple("equal", "=", "+"),
    )
    val row1 = buildList {
        for ((id, base, shifted) in numberPairs) {
            add(StageAndroidCDeckKeySpec("r1_$id", base, secondary = shifted, weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey(base)))
        }
        add(StageAndroidCDeckKeySpec("r1_bksp", "⌫", weight = 1.5f, repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("Backspace")))
    }
    val row2 = buildList {
        add(StageAndroidCDeckKeySpec("r2_tab", "Tab", weight = 1.35f, action = StageAndroidCDeckKeyAction.SendKey("Tab")))
        for (ch in "qwertyuiop") {
            val s = ch.toString()
            add(StageAndroidCDeckKeySpec("r2_$s", s.uppercase(), weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey(s)))
        }
        add(StageAndroidCDeckKeySpec("r2_lbrack", "[", secondary = "{", weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey("[")))
        add(StageAndroidCDeckKeySpec("r2_rbrack", "]", secondary = "}", weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey("]")))
        add(StageAndroidCDeckKeySpec("r2_bslash", "\\", secondary = "|", weight = 1.15f, action = StageAndroidCDeckKeyAction.SendKey("\\")))
    }
    val row3 = buildList {
        add(StageAndroidCDeckKeySpec("r3_ime", "中/英", weight = 1.6f, isAccent = true, action = StageAndroidCDeckKeyAction.ToggleSystemIme))
        for (ch in "asdfghjkl") {
            val s = ch.toString()
            add(StageAndroidCDeckKeySpec("r3_$s", s.uppercase(), weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey(s)))
        }
        add(StageAndroidCDeckKeySpec("r3_semi", ";", secondary = ":", weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey(";")))
        add(StageAndroidCDeckKeySpec("r3_quote", "'", secondary = "\"", weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey("'")))
        add(StageAndroidCDeckKeySpec("r3_enter", "↵", weight = 1.9f, isAccent = true, action = StageAndroidCDeckKeyAction.SendKey("Enter")))
    }
    val row4 = buildList {
        add(StageAndroidCDeckKeySpec("r4_shift", "⇧", weight = 2.0f, action = StageAndroidCDeckKeyAction.ModifierKey(RemoteDesktopModifier.Shift)))
        for (ch in "zxcvbnm") {
            val s = ch.toString()
            add(StageAndroidCDeckKeySpec("r4_$s", s.uppercase(), weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey(s)))
        }
        add(StageAndroidCDeckKeySpec("r4_comma", ",", secondary = "<", weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey(",")))
        add(StageAndroidCDeckKeySpec("r4_dot", ".", secondary = ">", weight = 1.0f, action = StageAndroidCDeckKeyAction.SendKey(".")))
        add(StageAndroidCDeckKeySpec("r4_slash", "/", secondary = "?", weight = 1.5f, action = StageAndroidCDeckKeyAction.SendKey("/")))
        add(StageAndroidCDeckKeySpec("r4_up", "↑", weight = 1.0f, repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("ArrowUp")))
        add(StageAndroidCDeckKeySpec("r4_del", "⌦", weight = 1.0f, repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("Delete")))
    }
    val row5 = buildList {
        if (isMacHost) {
            add(StageAndroidCDeckKeySpec("r5_ctrl", "Ctrl", weight = 1.2f, action = StageAndroidCDeckKeyAction.ModifierKey(RemoteDesktopModifier.Ctrl)))
            add(StageAndroidCDeckKeySpec("r5_opt", "Opt", weight = 1.2f, action = StageAndroidCDeckKeyAction.ModifierKey(RemoteDesktopModifier.Alt)))
            add(StageAndroidCDeckKeySpec("r5_cmd", "Cmd", weight = 1.35f, action = StageAndroidCDeckKeyAction.ModifierKey(RemoteDesktopModifier.Meta)))
        } else {
            add(StageAndroidCDeckKeySpec("r5_ctrl", "Ctrl", weight = 1.2f, action = StageAndroidCDeckKeyAction.ModifierKey(RemoteDesktopModifier.Ctrl)))
            add(StageAndroidCDeckKeySpec("r5_win", "Win", weight = 1.2f, action = StageAndroidCDeckKeyAction.ModifierKey(RemoteDesktopModifier.Meta)))
            add(StageAndroidCDeckKeySpec("r5_alt", "Alt", weight = 1.35f, action = StageAndroidCDeckKeyAction.ModifierKey(RemoteDesktopModifier.Alt)))
        }
        add(StageAndroidCDeckKeySpec("r5_space", "空格", weight = 5.35f, action = StageAndroidCDeckKeyAction.SendKey("Space")))
        add(StageAndroidCDeckKeySpec("r5_lclick", "左键", weight = 1.2f, action = StageAndroidCDeckKeyAction.MouseClick("left")))
        add(StageAndroidCDeckKeySpec("r5_rclick", "右键", weight = 1.2f, action = StageAndroidCDeckKeyAction.MouseClick("right")))
        add(StageAndroidCDeckKeySpec("r5_left", "←", weight = 1.0f, repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("ArrowLeft")))
        add(StageAndroidCDeckKeySpec("r5_down", "↓", weight = 1.0f, repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("ArrowDown")))
        add(StageAndroidCDeckKeySpec("r5_right", "→", weight = 1.0f, repeatable = true, action = StageAndroidCDeckKeyAction.SendKey("ArrowRight")))
    }
    return listOf(row1, row2, row3, row4, row5)
}

internal data class StageAndroidAdaptiveLayout(
    val foldPosture: StageAndroidFoldPosture,
    val chromeMode: StageAndroidChromeMode,
    val isLargeFormat: Boolean,
    val canToggleHalfScreenDeck: Boolean,
    val railCompact: Boolean,
    val availableRailHeightDp: Float,
    val bottomBarMaxWidthDp: Float?,
    val showBottomBarPointerToggle: Boolean,
)

internal fun resolveStageAndroidAdaptiveLayout(
    containerWidthDp: Float,
    containerHeightDp: Float,
    hingeAngleDeg: Float? = null,
    displayRotation: Int = Surface.ROTATION_0,
    isInMultiWindow: Boolean = false,
    tabletopDeckCollapsed: Boolean = false,
    manualHalfScreenDeck: Boolean = false,
): StageAndroidAdaptiveLayout {
    val w = if (containerWidthDp.isFinite() && containerWidthDp > 0f) containerWidthDp else 360f
    val h = if (containerHeightDp.isFinite() && containerHeightDp > 0f) containerHeightDp else 780f
    val minSide = minOf(w, h)
    val maxSide = maxOf(w, h)
    val isLargeFormat = minSide >= 560f || maxSide >= 920f
    val canToggleHalfScreenDeck = !isInMultiWindow && w >= 560f && h >= 450f

    val isHalfOpen = !isInMultiWindow &&
        hingeAngleDeg != null &&
        hingeAngleDeg.isFinite() &&
        hingeAngleDeg in 78f..135f

    val foldPosture = when {
        !isHalfOpen -> StageAndroidFoldPosture.Flat
        minSide >= 520f -> {
            val rotatedHorizontal = displayRotation == Surface.ROTATION_90 ||
                displayRotation == Surface.ROTATION_270 ||
                w > h * 1.08f
            if (rotatedHorizontal && h >= 320f) {
                StageAndroidFoldPosture.TabletopHorizontal
            } else {
                StageAndroidFoldPosture.BookVertical
            }
        }
        h > w * 1.35f && h >= 480f -> StageAndroidFoldPosture.TabletopHorizontal
        else -> StageAndroidFoldPosture.Flat
    }

    val chromeMode = when {
        (foldPosture == StageAndroidFoldPosture.TabletopHorizontal && !tabletopDeckCollapsed) ||
            (manualHalfScreenDeck && canToggleHalfScreenDeck) ->
            StageAndroidChromeMode.TabletopDeck
        w > h -> StageAndroidChromeMode.VerticalRail
        else -> StageAndroidChromeMode.BottomBar
    }

    val availableRailH = (h - 24f).coerceAtLeast(140f)
    val railCompact = availableRailH < 460f
    val bottomBarMaxW = if (w >= 580f) 560f else null
    val showPointerToggle = w >= 500f

    return StageAndroidAdaptiveLayout(
        foldPosture = foldPosture,
        chromeMode = chromeMode,
        isLargeFormat = isLargeFormat,
        canToggleHalfScreenDeck = canToggleHalfScreenDeck,
        railCompact = railCompact,
        availableRailHeightDp = availableRailH,
        bottomBarMaxWidthDp = bottomBarMaxW,
        showBottomBarPointerToggle = showPointerToggle,
    )
}

@Composable
private fun rememberStageFoldableHingeAngleDeg(context: Context): Float? {
    var angleDeg by remember { mutableStateOf<Float?>(null) }
    DisposableEffect(context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            onDispose {}
        } else {
            val sm = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
            val hingeSensor = sm?.getDefaultSensor(Sensor.TYPE_HINGE_ANGLE)
            if (sm == null || hingeSensor == null) {
                angleDeg = null
                onDispose {}
            } else {
                val listener = object : SensorEventListener {
                    override fun onSensorChanged(event: SensorEvent?) {
                        val v = event?.values?.firstOrNull()
                        if (v != null && v.isFinite() && v in 0f..360f) {
                            angleDeg = v
                        }
                    }

                    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
                }
                sm.registerListener(listener, hingeSensor, SensorManager.SENSOR_DELAY_UI)
                onDispose {
                    sm.unregisterListener(listener)
                }
            }
        }
    }
    return angleDeg
}

@Composable
private fun StageTabletopControlDeck(
    appKey: String?,
    appName: String,
    iconPngBase64: String?,
    controlEnabled: Boolean,
    isMacHost: Boolean,
    stagePluginSurface: StagePluginSurfaceUi? = null,
    stagePluginState: Map<String, StagePluginValueUi> = emptyMap(),
    cDeckMode: StageAndroidCDeckMode,
    onSelectCDeckMode: (StageAndroidCDeckMode) -> Unit,
    imeOpen: Boolean,
    onToggleSystemIme: () -> Unit,
    menuOpen: Boolean,
    moreOpen: Boolean,
    fileInputBusy: Boolean,
    supportsSharedWorkspace: Boolean,
    sharedWorkspaceOpen: Boolean,
    voiceActive: Boolean,
    virtualMicEnabled: Boolean,
    virtualMicLevel: Float,
    stickyModifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    mouseSwitchState: StageMouseSwitchState,
    canvasSize: IntSize,
    displayWidth: Int,
    displayHeight: Int,
    displayId: String?,
    controller: RemoteDesktopController?,
    onCursorMoved: () -> Unit,
    onOpenLauncher: () -> Unit,
    onOpenMenu: () -> Unit,
    keyboardCallbacks: StageKeyboardRadialCallbacks,
    onOpenFileInput: () -> Unit,
    onOpenSharedWorkspace: (() -> Unit)?,
    voiceCallbacks: RemoteDesktopVoiceGestureCallbacks,
    onToggleVirtualMic: () -> Unit,
    onExpandFullscreen: () -> Unit,
    onOpenMore: () -> Unit,
    onShowNotice: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val context = LocalContext.current
    val view = LocalView.current
    val currentController by rememberUpdatedState(controller)
    val currentDisplayId by rememberUpdatedState(displayId)
    val currentCanvasSize by rememberUpdatedState(canvasSize)
    val currentDispW by rememberUpdatedState(displayWidth)
    val currentDispH by rememberUpdatedState(displayHeight)
    val currentOnCursorMoved by rememberUpdatedState(onCursorMoved)

    Column(
        modifier = modifier.testTag("stage-tabletop-deck"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        CompositionLocalProvider(LocalOrbisSurface provides null) {
            // 1. Top Window Switcher + [ ⌨ 键盘 | 🖱 触控板 ] Mode Toggle + Action Strip
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                NeumorphSurface(
                    modifier = Modifier
                        .widthIn(min = 96.dp, max = 200.dp)
                        .weight(1f, fill = false)
                        .height(34.dp)
                        .testTag("stage-tabletop-app-pill"),
                    shape = CircleShape,
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.40f,
                    onClick = onOpenLauncher,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(start = 8.dp, end = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        StageAppIcon(
                            appKey = appKey,
                            appName = appName,
                            iconPngBase64 = iconPngBase64,
                            size = 20.dp,
                        )
                        Text(
                            text = appName,
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = palette.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Icon(
                            imageVector = Icons.Rounded.KeyboardArrowUp,
                            contentDescription = null,
                            tint = palette.muted,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                }

                val hasPlugin = stagePluginSurface != null
                val cDeckOptions = buildList {
                    if (stagePluginSurface != null) {
                        add(
                            StageSegmentOption(
                                value = StageAndroidCDeckMode.Plugin,
                                label = stagePluginSurface.displayShortTitle,
                                testTag = "stage-cdeck-tab-plugin",
                            ),
                        )
                    }
                    add(
                        StageSegmentOption(
                            value = StageAndroidCDeckMode.Keyboard,
                            label = L10n.tr("键盘"),
                            testTag = "stage-cdeck-tab-keyboard",
                        ),
                    )
                    add(
                        StageSegmentOption(
                            value = StageAndroidCDeckMode.Trackpad,
                            label = L10n.tr("触控板"),
                            testTag = "stage-cdeck-tab-trackpad",
                        ),
                    )
                }
                val effectiveCDeckMode = if (!hasPlugin && cDeckMode == StageAndroidCDeckMode.Plugin) {
                    StageAndroidCDeckMode.Keyboard
                } else {
                    cDeckMode
                }

                StageSlidingSegmentedBar(
                    options = cDeckOptions,
                    selectedValue = effectiveCDeckMode,
                    onSelect = onSelectCDeckMode,
                    modifier = Modifier
                        .width(if (hasPlugin) 198.dp else 136.dp)
                        .testTag("stage-cdeck-mode-toggle"),
                    trackCorner = 12.dp,
                    slotCorner = 9.dp,
                    slotHeight = 27.dp,
                )

                Spacer(Modifier.weight(1f))

                if (controlEnabled) {
                    StageBarIconButton(
                        icon = OrbisSymbols.Menu,
                        contentDescription = L10n.tr("应用菜单"),
                        active = menuOpen,
                        size = 32.dp,
                        onClick = onOpenMenu,
                    )
                    StageBarKeyboardRadialButton(
                        active = imeOpen,
                        size = 32.dp,
                        callbacks = keyboardCallbacks,
                        modifier = Modifier.testTag("stage-tabletop-keyboard"),
                    )
                }
                if (controlEnabled || supportsSharedWorkspace) {
                    StageBarIconButton(
                        icon = when {
                            sharedWorkspaceOpen -> OrbisSymbols.FolderFill
                            supportsSharedWorkspace -> OrbisSymbols.Folder
                            else -> Icons.Rounded.AttachFile
                        },
                        contentDescription = if (supportsSharedWorkspace) {
                            L10n.tr("文件与工作区")
                        } else {
                            L10n.tr("输入图片或文件")
                        },
                        active = sharedWorkspaceOpen,
                        enabled = supportsSharedWorkspace || (controlEnabled && !fileInputBusy),
                        size = 32.dp,
                        onClick = if (!controlEnabled && supportsSharedWorkspace && onOpenSharedWorkspace != null) {
                            onOpenSharedWorkspace
                        } else {
                            onOpenFileInput
                        },
                        onLongClick = onOpenSharedWorkspace,
                    )
                }
                if (controlEnabled) {
                    StageBarVoiceHoldButton(
                        active = voiceActive,
                        size = 32.dp,
                        callbacks = voiceCallbacks,
                    )
                    if (virtualMicEnabled) {
                        StageVirtualMicActiveButton(
                            level = virtualMicLevel,
                            size = 32.dp,
                            onClick = onToggleVirtualMic,
                        )
                    }
                }
                StageBarIconButton(
                    icon = Icons.Rounded.OpenInFull,
                    contentDescription = L10n.tr("铺满全屏"),
                    size = 32.dp,
                    onClick = onExpandFullscreen,
                    modifier = Modifier.testTag("stage-tabletop-expand"),
                )
                StageBarIconButton(
                    icon = OrbisSymbols.MoreHoriz,
                    contentDescription = L10n.tr("更多"),
                    active = moreOpen,
                    size = 32.dp,
                    onClick = onOpenMore,
                )
            }

            if (cDeckMode == StageAndroidCDeckMode.Plugin && stagePluginSurface != null) {
                StagePluginDeckView(
                    surface = stagePluginSurface,
                    pluginState = stagePluginState,
                    controlEnabled = controlEnabled,
                    controller = controller,
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .padding(horizontal = 4.dp)
                        .testTag("stage-cdeck-plugin"),
                )
            } else if (cDeckMode == StageAndroidCDeckMode.Keyboard ||
                (cDeckMode == StageAndroidCDeckMode.Plugin && stagePluginSurface == null)
            ) {
                StageAndroidPorcelainKeyboardDeck(
                    controlEnabled = controlEnabled,
                    isMacHost = isMacHost,
                    imeOpen = imeOpen,
                    stickyModifiers = stickyModifiers,
                    lockedModifiers = lockedModifiers,
                    mouseSwitchState = mouseSwitchState,
                    displayId = displayId,
                    controller = controller,
                    onToggleSystemIme = onToggleSystemIme,
                    onShowNotice = onShowNotice,
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .testTag("stage-cdeck-keyboard"),
                )
            } else {
            // 2. Center Multi-Touch Precision Glass Trackpad + Left / Middle / Right Click Bar
            NeumorphSurface(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .testTag("stage-tabletop-trackpad"),
                shape = RoundedCornerShape(18.dp),
                style = NeumorphStyle.Pressed,
                shadowScale = 0.56f,
            ) {
                Box(modifier = Modifier.fillMaxSize()) {
                    DisposableEffect(controller) {
                        val boundController = controller
                        onDispose {
                            boundController?.noteCanvasTouch(
                                active = false,
                                surface = StagePointerTouchSurface.DeckTrackpad,
                            )
                        }
                    }
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .pointerInput(controlEnabled) {
                                if (!controlEnabled) return@pointerInput
                                var lastTrackpadTapUpMs = 0L
                                awaitEachGesture {
                                    val down = awaitFirstDown(requireUnconsumed = false)
                                    currentController?.noteCanvasTouch(
                                        active = true,
                                        surface = StagePointerTouchSurface.DeckTrackpad,
                                        beganNewTouch = true,
                                    )
                                    try {
                                        val downMs = SystemClock.uptimeMillis()
                                        var prevPrimary = down.position
                                        var prevTwoCentroid: Offset? = null
                                        var maxPointers = 1
                                        var totalMovePx = 0f
                                        var scrollStarted = false
                                        var trackpadCancelled = false

                                        do {
                                            val ev = awaitPointerEvent()
                                            if (ev.changes.any { !it.pressed && it.isConsumed }) {
                                                trackpadCancelled = true
                                                break
                                            }
                                            val pressed = ev.changes.filter { it.pressed }
                                            if (pressed.size > maxPointers) {
                                                maxPointers = pressed.size
                                                currentController?.noteCanvasTouch(
                                                    active = true,
                                                    surface = StagePointerTouchSurface.DeckTrackpad,
                                                    beganNewTouch = true,
                                                )
                                            }
                                            if (pressed.size >= 2) {
                                                val c = Offset(
                                                    (pressed[0].position.x + pressed[1].position.x) * 0.5f,
                                                    (pressed[0].position.y + pressed[1].position.y) * 0.5f,
                                                )
                                                val prevC = prevTwoCentroid
                                                if (prevC != null) {
                                                    val dx = c.x - prevC.x
                                                    val dy = c.y - prevC.y
                                                    totalMovePx += hypot(dx, dy)
                                                    if (hypot(dx, dy) >= 0.8f) {
                                                        val ctrl = currentController
                                                        if (ctrl != null) {
                                                            val notchPx = 18.dp.toPx().coerceAtLeast(1f).toDouble()
                                                            val gainX = stageMouseWheelGainX(isMacHost, notchPx)
                                                            val gainY = stageMouseWheelGainY(isMacHost, notchPx)
                                                            val phase = if (!scrollStarted) {
                                                                scrollStarted = true
                                                                "began"
                                                            } else {
                                                                "changed"
                                                            }
                                                            ctrl.sendWheelScroll(
                                                                deltaX = dx * gainX,
                                                                deltaY = dy * gainY,
                                                                scrollPhase = phase,
                                                                displayId = currentDisplayId,
                                                            )
                                                        }
                                                        pressed.forEach { it.consume() }
                                                    }
                                                }
                                                prevTwoCentroid = c
                                            } else if (pressed.size == 1 && maxPointers == 1) {
                                                val cur = pressed[0].position
                                                val dx = cur.x - prevPrimary.x
                                                val dy = cur.y - prevPrimary.y
                                                prevPrimary = cur
                                                val stepDist = hypot(dx, dy)
                                                totalMovePx += stepDist
                                                if (stepDist >= 0.35f) {
                                                    val ctrl = currentController
                                                    if (ctrl != null) {
                                                        val refW = currentCanvasSize.width.coerceAtLeast(320).toFloat()
                                                        val refH = currentCanvasSize.height.coerceAtLeast(180).toFloat()
                                                        val gain = (1.15f + (stepDist / 24f).coerceIn(0f, 1.35f))
                                                        val nextNormX = (ctrl.localCursorNormX + (dx / refW) * 1000f * gain)
                                                            .coerceIn(0f, 1000f)
                                                        val nextNormY = (ctrl.localCursorNormY + (dy / refH) * 1000f * gain)
                                                            .coerceIn(0f, 1000f)
                                                        val dW = currentDispW.coerceAtLeast(640).toDouble()
                                                        val dH = currentDispH.coerceAtLeast(360).toDouble()
                                                        val logicalDx = ((nextNormX - ctrl.localCursorNormX) / 1000.0) * dW
                                                        val logicalDy = ((nextNormY - ctrl.localCursorNormY) / 1000.0) * dH
                                                        ctrl.queueMouseMove(
                                                            displayId = currentDisplayId,
                                                            normX = nextNormX,
                                                            normY = nextNormY,
                                                            deltaX = logicalDx,
                                                            deltaY = logicalDy,
                                                        )
                                                        currentOnCursorMoved()
                                                    }
                                                    pressed[0].consume()
                                                }
                                            }
                                        } while (ev.changes.any { it.pressed })

                                        if (scrollStarted) {
                                            currentController?.sendWheelScroll(
                                                deltaX = 0.0,
                                                deltaY = 0.0,
                                                scrollPhase = "ended",
                                                displayId = currentDisplayId,
                                            )
                                        } else if (!trackpadCancelled) {
                                            val elapsed = SystemClock.uptimeMillis() - downMs
                                            if (elapsed < 260L && totalMovePx < viewConfiguration.touchSlop * 0.9f) {
                                                val ctrl = currentController
                                                if (ctrl != null) {
                                                    if (maxPointers >= 2) {
                                                        lastTrackpadTapUpMs = 0L
                                                        performStageHapticTick(view, strong = true)
                                                        val mods = ctrl.activeStickyModifierWireNames().takeIf { it.isNotEmpty() }
                                                        ctrl.sendInputEvents(
                                                            listOf(
                                                                RemoteDesktopInputEvent.Mouse(
                                                                    action = "click",
                                                                    button = "right",
                                                                    displayId = currentDisplayId,
                                                                    normX = ctrl.localCursorNormX.toDouble(),
                                                                    normY = ctrl.localCursorNormY.toDouble(),
                                                                    modifiers = mods,
                                                                ),
                                                            ),
                                                            clearStickyAfter = true,
                                                        )
                                                    } else {
                                                        performStageHapticTick(view, strong = false)
                                                        val nowUpMs = SystemClock.uptimeMillis()
                                                        val leftHeld = RemoteDesktopMouseButton.Left in ctrl.uiState.value.mouseSwitchState.heldButtons
                                                        val isDouble = !leftHeld &&
                                                            lastTrackpadTapUpMs > 0L &&
                                                            (nowUpMs - lastTrackpadTapUpMs) <= 300L
                                                        lastTrackpadTapUpMs = if (leftHeld || isDouble) 0L else nowUpMs
                                                        val mods = ctrl.activeStickyModifierWireNames().takeIf { it.isNotEmpty() }
                                                        ctrl.sendInputEvents(
                                                            listOf(
                                                                RemoteDesktopInputEvent.Mouse(
                                                                    action = if (isDouble) "double_click" else "click",
                                                                    button = "left",
                                                                    displayId = currentDisplayId,
                                                                    normX = ctrl.localCursorNormX.toDouble(),
                                                                    normY = ctrl.localCursorNormY.toDouble(),
                                                                    modifiers = mods,
                                                                ),
                                                            ),
                                                            clearStickyAfter = true,
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    } finally {
                                        currentController?.noteCanvasTouch(
                                            active = false,
                                            surface = StagePointerTouchSurface.DeckTrackpad,
                                        )
                                    }
                                }
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(
                            modifier = Modifier.padding(bottom = 28.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.TouchApp,
                                contentDescription = null,
                                tint = palette.muted.copy(alpha = 0.45f),
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = L10n.tr("单指移动点按  双指滚动与右键"),
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.muted.copy(alpha = 0.58f),
                                maxLines = 1,
                            )
                        }
                    }

                    Row(
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        StageAndroidTabletopMouseSwitchButton(
                            label = L10n.tr("左键"),
                            button = RemoteDesktopMouseButton.Left,
                            mouseSwitchState = mouseSwitchState,
                            enabled = controlEnabled,
                            isMacHost = isMacHost,
                            stageNegotiated = controller?.uiState?.value?.stageNegotiated ?: true,
                            controller = currentController,
                            displayId = currentDisplayId,
                            modifier = Modifier.weight(1f).height(28.dp),
                        )
                        StageAndroidTabletopMouseSwitchButton(
                            label = L10n.tr("中键"),
                            button = RemoteDesktopMouseButton.Middle,
                            mouseSwitchState = mouseSwitchState,
                            enabled = controlEnabled,
                            isMacHost = isMacHost,
                            stageNegotiated = controller?.uiState?.value?.stageNegotiated ?: true,
                            controller = currentController,
                            displayId = currentDisplayId,
                            modifier = Modifier.width(88.dp).height(28.dp),
                        )
                        StageAndroidTabletopMouseSwitchButton(
                            label = L10n.tr("右键"),
                            button = RemoteDesktopMouseButton.Right,
                            mouseSwitchState = mouseSwitchState,
                            enabled = controlEnabled,
                            isMacHost = isMacHost,
                            stageNegotiated = controller?.uiState?.value?.stageNegotiated ?: true,
                            controller = currentController,
                            displayId = currentDisplayId,
                            modifier = Modifier.weight(1f).height(28.dp),
                        )
                    }
                }
            }

            // 3. Bottom Tactile Porcelain Modifier & Shortcut Keycap Strip
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val primaryMod = controller?.primaryShortcutModifier() ?: if (isMacHost) {
                    RemoteDesktopModifier.Meta
                } else {
                    RemoteDesktopModifier.Ctrl
                }
                StageKeyCap(label = "Esc", onClick = { controller?.sendKeyPress("Escape") })
                StageKeyCap(label = "Tab", onClick = { controller?.sendKeyPress("Tab") })
                StageModifierCap(
                    label = "Ctrl",
                    armed = RemoteDesktopModifier.Ctrl in stickyModifiers,
                    locked = RemoteDesktopModifier.Ctrl in lockedModifiers,
                    onTap = { controller?.toggleStickyModifier(RemoteDesktopModifier.Ctrl) },
                    onLongPress = { controller?.toggleLockModifier(RemoteDesktopModifier.Ctrl) },
                )
                StageModifierCap(
                    label = if (isMacHost) "Opt" else "Alt",
                    armed = RemoteDesktopModifier.Alt in stickyModifiers,
                    locked = RemoteDesktopModifier.Alt in lockedModifiers,
                    onTap = { controller?.toggleStickyModifier(RemoteDesktopModifier.Alt) },
                    onLongPress = { controller?.toggleLockModifier(RemoteDesktopModifier.Alt) },
                )
                StageModifierCap(
                    label = if (isMacHost) "⌘" else "Win",
                    armed = RemoteDesktopModifier.Meta in stickyModifiers,
                    locked = RemoteDesktopModifier.Meta in lockedModifiers,
                    onTap = { controller?.toggleStickyModifier(RemoteDesktopModifier.Meta) },
                    onLongPress = { controller?.toggleLockModifier(RemoteDesktopModifier.Meta) },
                )
                StageModifierCap(
                    label = "Shift",
                    armed = RemoteDesktopModifier.Shift in stickyModifiers,
                    locked = RemoteDesktopModifier.Shift in lockedModifiers,
                    onTap = { controller?.toggleStickyModifier(RemoteDesktopModifier.Shift) },
                    onLongPress = { controller?.toggleLockModifier(RemoteDesktopModifier.Shift) },
                )
                StageKeyCap(
                    label = L10n.tr("撤销"),
                    onClick = {
                        controller?.sendKeyPress("z", listOf(primaryMod), consumeSticky = false)
                        onShowNotice(L10n.tr("已发送撤销"))
                    },
                )
                StageKeyCap(
                    label = L10n.tr("复制"),
                    onClick = {
                        controller?.copyRemoteSelectionAndRead { res ->
                            val copied = res.getOrNull().orEmpty()
                            if (copied.isNotEmpty()) {
                                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                cm?.setPrimaryClip(ClipData.newPlainText("Orbis", copied))
                                onShowNotice(L10n.tr("已复制并同步到手机"))
                            } else if (res.isSuccess) {
                                onShowNotice(L10n.tr("已发送复制"))
                            }
                        }
                    },
                )
                StageKeyCap(
                    label = L10n.tr("粘贴"),
                    onClick = {
                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        val clipText = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                            ?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                        if (clipText.isNotEmpty()) {
                            controller?.writeRemoteClipboardAndPaste(clipText) { res ->
                                res.onSuccess { onShowNotice(L10n.tr("已粘入手机剪贴板")) }
                            }
                        } else {
                            controller?.sendKeyPress("v", listOf(primaryMod), consumeSticky = false)
                            onShowNotice(L10n.tr("已发送粘贴"))
                        }
                    },
                )
                StageKeyCap(label = "←", onClick = { controller?.sendKeyPress("ArrowLeft") })
                StageKeyCap(label = "↓", onClick = { controller?.sendKeyPress("ArrowDown") })
                StageKeyCap(label = "↑", onClick = { controller?.sendKeyPress("ArrowUp") })
                StageKeyCap(label = "→", onClick = { controller?.sendKeyPress("ArrowRight") })
            }
            }
        }
    }
}

@Composable
private fun StageAndroidPorcelainKeyboardDeck(
    controlEnabled: Boolean,
    isMacHost: Boolean,
    imeOpen: Boolean,
    stickyModifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    mouseSwitchState: StageMouseSwitchState,
    displayId: String?,
    controller: RemoteDesktopController?,
    onToggleSystemIme: () -> Unit,
    onShowNotice: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val context = LocalContext.current
    val view = LocalView.current
    val fnSpecs = remember(isMacHost) { stageAndroidCDeckFunctionRowSpecs(isMacHost) }
    val ansiRows = remember(isMacHost) { stageAndroidCDeckAnsiRows(isMacHost) }
    val shiftActive = RemoteDesktopModifier.Shift in stickyModifiers
    val primaryMod = controller?.primaryShortcutModifier() ?: if (isMacHost) {
        RemoteDesktopModifier.Meta
    } else {
        RemoteDesktopModifier.Ctrl
    }

    fun triggerSpec(spec: StageAndroidCDeckKeySpec) {
        if (!controlEnabled) return
        val ctrl = controller
        when (val act = spec.action) {
            is StageAndroidCDeckKeyAction.SendKey -> {
                ctrl?.sendKeyPress(act.key, consumeSticky = true)
            }
            is StageAndroidCDeckKeyAction.ModifierKey -> {
                ctrl?.toggleStickyModifier(act.modifier)
            }
            StageAndroidCDeckKeyAction.ToggleSystemIme -> {
                onToggleSystemIme()
            }
            is StageAndroidCDeckKeyAction.MouseClick -> {
                if (ctrl != null) {
                    val mods = ctrl.activeStickyModifierWireNames().takeIf { it.isNotEmpty() }
                    ctrl.sendInputEvents(
                        listOf(
                            RemoteDesktopInputEvent.Mouse(
                                action = "click",
                                button = act.button,
                                displayId = displayId,
                                normX = ctrl.localCursorNormX.toDouble(),
                                normY = ctrl.localCursorNormY.toDouble(),
                                modifiers = mods,
                            ),
                        ),
                        clearStickyAfter = true,
                    )
                }
            }
            StageAndroidCDeckKeyAction.ShortcutUndo -> {
                ctrl?.sendKeyPress("z", listOf(primaryMod), consumeSticky = false)
                onShowNotice(L10n.tr("已发送撤销"))
            }
            StageAndroidCDeckKeyAction.ShortcutCopy -> {
                ctrl?.copyRemoteSelectionAndRead { res ->
                    val copied = res.getOrNull().orEmpty()
                    if (copied.isNotEmpty()) {
                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        cm?.setPrimaryClip(ClipData.newPlainText("Orbis", copied))
                        onShowNotice(L10n.tr("已复制并同步到手机"))
                    } else if (res.isSuccess) {
                        onShowNotice(L10n.tr("已发送复制"))
                    }
                }
            }
            StageAndroidCDeckKeyAction.ShortcutPaste -> {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                val clipText = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                    ?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                if (clipText.isNotEmpty()) {
                    ctrl?.writeRemoteClipboardAndPaste(clipText) { res ->
                        res.onSuccess { onShowNotice(L10n.tr("已粘入手机剪贴板")) }
                    }
                } else {
                    ctrl?.sendKeyPress("v", listOf(primaryMod), consumeSticky = false)
                    onShowNotice(L10n.tr("已发送粘贴"))
                }
            }
        }
    }

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = modifier,
            shape = RoundedCornerShape(16.dp),
            style = NeumorphStyle.Pressed,
            shadowScale = 0.50f,
            contentPadding = 6.dp,
        ) {
            BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
                val deckMaxWidth = maxWidth
                val rowGap = if (maxHeight < 210.dp) 3.5.dp else 5.dp
                val keyGap = if (deckMaxWidth < 640.dp) 4.dp else 5.dp
                val unitH = ((maxHeight - rowGap * 5) / 5.76f).coerceAtLeast(22.dp)
                val fnRowH = (unitH * 0.76f).coerceAtLeast(20.dp)
                val compactCaps = unitH < 34.dp

                Column(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(rowGap),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(fnRowH)
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(keyGap),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        for (spec in fnSpecs) {
                            StageAndroidPorcelainKeyCap(
                                spec = spec,
                                compact = true,
                                shiftActive = shiftActive,
                                armed = false,
                                locked = false,
                                enabled = controlEnabled,
                                onTrigger = {
                                    performStageHapticTick(view, strong = false)
                                    triggerSpec(spec)
                                },
                                onLongPress = null,
                                modifier = Modifier
                                    .width((deckMaxWidth / 14.5f) * spec.weight * 0.94f)
                                    .fillMaxHeight(),
                            )
                        }
                    }

                    for (row in ansiRows) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(unitH),
                            horizontalArrangement = Arrangement.spacedBy(keyGap),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            for (spec in row) {
                                val modKey = (spec.action as? StageAndroidCDeckKeyAction.ModifierKey)?.modifier
                                val mouseBtn = (spec.action as? StageAndroidCDeckKeyAction.MouseClick)
                                    ?.button
                                    ?.let(RemoteDesktopMouseButton::fromWireName)
                                val armed = (modKey != null && modKey in stickyModifiers) ||
                                    (spec.action == StageAndroidCDeckKeyAction.ToggleSystemIme && imeOpen) ||
                                    (mouseBtn != null && mouseSwitchState.isDepressed(mouseBtn))
                                val locked = (modKey != null && modKey in lockedModifiers) ||
                                    (mouseBtn != null && mouseSwitchState.isLatched(mouseBtn))
                                StageAndroidPorcelainKeyCap(
                                    spec = spec,
                                    compact = compactCaps,
                                    shiftActive = shiftActive,
                                    armed = armed,
                                    locked = locked,
                                    enabled = controlEnabled,
                                    onTrigger = {
                                        performStageHapticTick(view, strong = false)
                                        triggerSpec(spec)
                                    },
                                    onLongPress = if (modKey != null) {
                                        {
                                            performStageHapticTick(view, strong = true)
                                            controller?.toggleLockModifier(modKey)
                                        }
                                    } else {
                                        null
                                    },
                                    onMomentaryMouseChange = if (mouseBtn != null) {
                                        { pressed ->
                                            if (pressed) performStageHapticTick(view, strong = false)
                                            controller?.setMouseButtonMomentary(
                                                mouseBtn,
                                                pressed = pressed,
                                                source = StageMousePressSource.DeckKeycap,
                                                displayId = displayId,
                                            )
                                        }
                                    } else {
                                        null
                                    },
                                    modifier = Modifier
                                        .weight(spec.weight)
                                        .fillMaxHeight(),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageAndroidPorcelainKeyCap(
    spec: StageAndroidCDeckKeySpec,
    compact: Boolean,
    shiftActive: Boolean,
    armed: Boolean,
    locked: Boolean,
    enabled: Boolean,
    onTrigger: () -> Unit,
    onLongPress: (() -> Unit)?,
    onMomentaryMouseChange: ((Boolean) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val currentOnTrigger by rememberUpdatedState(onTrigger)
    val currentOnLongPress by rememberUpdatedState(onLongPress)
    val currentOnMomentaryMouseChange by rememberUpdatedState(onMomentaryMouseChange)
    val shape = RoundedCornerShape(if (compact) 6.5.dp else 8.5.dp)
    var pressed by remember { mutableStateOf(false) }

    DisposableEffect(Unit) {
        onDispose {
            if (pressed) {
                pressed = false
                currentOnMomentaryMouseChange?.invoke(false)
            }
        }
    }

    LaunchedEffect(pressed, spec.repeatable, enabled) {
        if (!pressed || !spec.repeatable || !enabled) return@LaunchedEffect
        delay(340L)
        while (pressed && enabled) {
            currentOnTrigger()
            delay(65L)
        }
    }

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = modifier
                .pointerInput(enabled, spec.id, onMomentaryMouseChange != null) {
                    if (!enabled) return@pointerInput
                    val mouseHoldCb = currentOnMomentaryMouseChange
                    if (mouseHoldCb != null) {
                        val slopPx = 14.dp.toPx()
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            val ownerId = down.id
                            down.consume()
                            pressed = true
                            mouseHoldCb(true)
                            try {
                                while (true) {
                                    val ev = awaitPointerEvent()
                                    val ownerChange = ev.changes.firstOrNull { it.id == ownerId }
                                    ev.changes.forEach { it.consume() }
                                    if (ownerChange == null || !ownerChange.pressed) break
                                    val pos = ownerChange.position
                                    if (pos.x < -slopPx ||
                                        pos.x > size.width + slopPx ||
                                        pos.y < -slopPx ||
                                        pos.y > size.height + slopPx
                                    ) {
                                        break
                                    }
                                }
                            } finally {
                                if (pressed) {
                                    pressed = false
                                    mouseHoldCb(false)
                                }
                            }
                        }
                    } else {
                        detectTapGestures(
                            onPress = {
                                pressed = true
                                try {
                                    tryAwaitRelease()
                                } finally {
                                    pressed = false
                                }
                            },
                            onTap = {
                                currentOnTrigger()
                            },
                            onLongPress = if (onLongPress != null) {
                                { currentOnLongPress?.invoke() }
                            } else {
                                null
                            },
                        )
                    }
                },
            shape = shape,
            style = if (pressed || armed) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = if (locked) 0.56f else 0.38f,
        ) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                val sec = spec.secondary
                if (sec != null) {
                    if (compact) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = if (shiftActive) sec else spec.primary,
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = if (enabled) palette.ink else palette.faint,
                                maxLines = 1,
                            )
                            Text(
                                text = if (shiftActive) spec.primary else sec,
                                style = MaterialTheme.typography.labelSmall,
                                color = palette.muted.copy(alpha = 0.72f),
                                maxLines = 1,
                            )
                        }
                    } else {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            Text(
                                text = sec,
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontWeight = if (shiftActive) FontWeight.Bold else FontWeight.Medium,
                                ),
                                color = if (shiftActive) palette.accent else palette.muted.copy(alpha = 0.76f),
                                maxLines = 1,
                            )
                            Text(
                                text = spec.primary,
                                style = MaterialTheme.typography.labelMedium.copy(
                                    fontWeight = if (shiftActive) FontWeight.Medium else FontWeight.SemiBold,
                                ),
                                color = if (!enabled) palette.faint else if (shiftActive) palette.muted else palette.ink,
                                maxLines = 1,
                            )
                        }
                    }
                } else {
                    val keyLabel = when {
                        AppLocalization.language == AppLanguage.English && spec.id == "r5_lclick" -> "LMB"
                        AppLocalization.language == AppLanguage.English && spec.id == "r5_rclick" -> "RMB"
                        else -> L10n.tr(spec.primary)
                    }
                    Text(
                        text = keyLabel,
                        style = (if (compact) MaterialTheme.typography.labelSmall else MaterialTheme.typography.labelMedium).copy(
                            fontWeight = if (armed || spec.isAccent) FontWeight.SemiBold else FontWeight.Medium,
                        ),
                        color = when {
                            !enabled -> palette.faint
                            armed -> palette.accent
                            else -> palette.ink
                        },
                        maxLines = 1,
                        softWrap = false,
                    )
                }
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
}

private class StageAndroidMiddleWheelScrubDriver(
    private val scope: kotlinx.coroutines.CoroutineScope,
) {
    var isScrubbing: Boolean = false
        private set

    private var axis: StageSingleFingerAxis = StageSingleFingerAxis.Undecided
    private var pendingX: Double = 0.0
    private var pendingY: Double = 0.0
    private var notchProgressPx: Float = 0f
    private var lastNotchHapticMs: Long = 0L
    private var sentBegan: Boolean = false
    private var momentumOpen: Boolean = false
    private var lastEmitMs: Long = 0L
    private var flingJob: kotlinx.coroutines.Job? = null

    val isFlinging: Boolean
        get() = flingJob != null || momentumOpen

    fun stopFling(
        stageNegotiated: Boolean,
        controller: RemoteDesktopController?,
        displayId: String?,
    ) {
        if (!isFlinging) return
        flingJob?.cancel()
        flingJob = null
        if (momentumOpen) {
            momentumOpen = false
            if (stageNegotiated && controller?.uiState?.value?.controlEnabled == true) {
                controller.sendWheelScroll(
                    deltaX = 0.0,
                    deltaY = 0.0,
                    scrollPhase = "ended",
                    displayId = displayId,
                )
            }
        }
    }

    fun resetForTouchDown(
        stageNegotiated: Boolean,
        controller: RemoteDesktopController?,
        displayId: String?,
    ) {
        flingJob?.cancel()
        flingJob = null
        if (isScrubbing) {
            controller?.noteCanvasTouch(active = false, surface = StagePointerTouchSurface.WheelScrub)
        }
        if (momentumOpen) {
            momentumOpen = false
            if (stageNegotiated && controller?.uiState?.value?.controlEnabled == true) {
                controller.sendWheelScroll(
                    deltaX = 0.0,
                    deltaY = 0.0,
                    scrollPhase = "ended",
                    displayId = displayId,
                )
            }
        }
        isScrubbing = false
        axis = StageSingleFingerAxis.Undecided
        pendingX = 0.0
        pendingY = 0.0
        notchProgressPx = 0f
        sentBegan = false
        lastEmitMs = 0L
    }

    fun handlePanMove(
        totalDxPx: Float,
        totalDyPx: Float,
        stepDxPx: Float,
        stepDyPx: Float,
        activateXPx: Float,
        activateYPx: Float,
        notchSpanPx: Float,
        canActivate: Boolean,
        isMacHost: Boolean,
        stageNegotiated: Boolean,
        view: android.view.View,
        controller: RemoteDesktopController?,
        displayId: String?,
    ): Boolean {
        val ctrl = controller ?: return false
        if (!ctrl.uiState.value.controlEnabled) return false

        var effDx = stepDxPx
        var effDy = stepDyPx
        if (!isScrubbing) {
            if (!canActivate ||
                !shouldActivateMiddleButtonWheelScrub(
                    totalDx = totalDxPx,
                    totalDy = totalDyPx,
                    activateX = activateXPx,
                    activateY = activateYPx,
                )
            ) {
                return false
            }
            isScrubbing = true
            axis = if (kotlin.math.abs(totalDyPx) >= kotlin.math.abs(totalDxPx) * 0.85f) {
                StageSingleFingerAxis.Vertical
            } else {
                StageSingleFingerAxis.Horizontal
            }
            effDx = totalDxPx
            effDy = totalDyPx
            ctrl.noteCanvasTouch(
                active = true,
                surface = StagePointerTouchSurface.WheelScrub,
                beganNewTouch = true,
            )
            performStageHapticTick(view, strong = false)
            lastNotchHapticMs = SystemClock.uptimeMillis()
        }

        val lockedDx = if (axis == StageSingleFingerAxis.Vertical) 0f else effDx
        val lockedDy = if (axis == StageSingleFingerAxis.Horizontal) 0f else effDy
        val activeStep = if (axis == StageSingleFingerAxis.Horizontal) lockedDx else lockedDy
        notchProgressPx += activeStep
        val safeNotch = notchSpanPx.coerceAtLeast(1f)
        val now = SystemClock.uptimeMillis()
        if (kotlin.math.abs(notchProgressPx) >= safeNotch) {
            val notches = (notchProgressPx / safeNotch).toInt()
            notchProgressPx -= notches * safeNotch
            if (now - lastNotchHapticMs >= 28L) {
                lastNotchHapticMs = now
                performStageHapticTick(view, strong = false)
            }
        }

        val gainY = stageMouseWheelGainY(isMacHost, safeNotch.toDouble())
        val gainX = stageMouseWheelGainX(isMacHost, safeNotch.toDouble(), horizontalBoost = 1.8)
        pendingX += lockedDx * gainX
        pendingY += lockedDy * gainY

        if (!sentBegan || now - lastEmitMs >= 16L) {
            val sx = pendingX.roundToInt()
            val sy = pendingY.roundToInt()
            if (sx != 0 || sy != 0) {
                pendingX -= sx
                pendingY -= sy
                lastEmitMs = now
                val phase = if (stageNegotiated) {
                    if (sentBegan) "changed" else "began"
                } else {
                    null
                }
                sentBegan = true
                ctrl.sendWheelScroll(
                    deltaX = sx.toDouble(),
                    deltaY = sy.toDouble(),
                    scrollPhase = phase,
                    displayId = displayId,
                )
            }
        }
        return true
    }

    fun finishTouch(
        cancelled: Boolean,
        velXPxPerMs: Float,
        velYPxPerMs: Float,
        minFlingSpeedPxPerMs: Float,
        notchSpanPx: Float,
        isMacHost: Boolean,
        stageNegotiated: Boolean,
        controller: RemoteDesktopController?,
        displayId: String?,
    ) {
        if (!isScrubbing) return
        isScrubbing = false
        controller?.noteCanvasTouch(active = false, surface = StagePointerTouchSurface.WheelScrub)
        val sx = pendingX.roundToInt()
        val sy = pendingY.roundToInt()
        pendingX = 0.0
        pendingY = 0.0
        val ctrl = controller ?: return

        if (cancelled) {
            if (stageNegotiated && sentBegan) {
                sentBegan = false
                ctrl.sendWheelScroll(
                    deltaX = 0.0,
                    deltaY = 0.0,
                    scrollPhase = "cancelled",
                    displayId = displayId,
                )
            }
            sentBegan = false
            return
        }

        val lockedVx = if (axis == StageSingleFingerAxis.Vertical) 0f else velXPxPerMs
        val lockedVy = if (axis == StageSingleFingerAxis.Horizontal) 0f else velYPxPerMs
        val willStartInertia = ctrl.uiState.value.controlEnabled &&
            hypot(lockedVx, lockedVy) >= minFlingSpeedPxPerMs

        if (sx != 0 || sy != 0) {
            val phase = if (stageNegotiated) {
                when {
                    !sentBegan -> "began"
                    willStartInertia -> "changed"
                    else -> "ended"
                }
            } else {
                null
            }
            sentBegan = true
            ctrl.sendWheelScroll(
                deltaX = sx.toDouble(),
                deltaY = sy.toDouble(),
                scrollPhase = phase,
                displayId = displayId,
            )
        } else if (stageNegotiated && sentBegan && !willStartInertia) {
            ctrl.sendWheelScroll(
                deltaX = 0.0,
                deltaY = 0.0,
                scrollPhase = "ended",
                displayId = displayId,
            )
        }
        val hadSentBegan = sentBegan
        sentBegan = false

        if (!willStartInertia) return
        val safeNotch = notchSpanPx.coerceAtLeast(1f).toDouble()
        val gainY = stageMouseWheelGainY(isMacHost, safeNotch)
        val gainX = stageMouseWheelGainX(isMacHost, safeNotch, horizontalBoost = 1.8)
        flingJob?.cancel()
        flingJob = scope.launch {
            var vx = lockedVx
            var vy = lockedVy
            var remX = 0.0
            var remY = 0.0
            var sentMomentum = false
            while (isActive && hypot(vx, vy) >= minFlingSpeedPxPerMs * 0.16f && ctrl.uiState.value.controlEnabled) {
                delay(16L)
                remX += vx * 16.0 * gainX
                remY += vy * 16.0 * gainY
                val mx = remX.roundToInt()
                val my = remY.roundToInt()
                if (mx != 0 || my != 0) {
                    remX -= mx
                    remY -= my
                    sentMomentum = true
                    momentumOpen = true
                    ctrl.sendWheelScroll(
                        deltaX = mx.toDouble(),
                        deltaY = my.toDouble(),
                        scrollPhase = if (stageNegotiated) "momentum" else null,
                        displayId = displayId,
                    )
                }
                vx *= 0.88f
                vy *= 0.88f
            }
            if (isActive && (sentMomentum || hadSentBegan)) {
                momentumOpen = false
                if (stageNegotiated && ctrl.uiState.value.controlEnabled) {
                    ctrl.sendWheelScroll(
                        deltaX = 0.0,
                        deltaY = 0.0,
                        scrollPhase = "ended",
                        displayId = displayId,
                    )
                }
            }
            flingJob = null
        }
    }

    fun cancelImmediate(
        stageNegotiated: Boolean,
        controller: RemoteDesktopController?,
        displayId: String?,
    ) {
        flingJob?.cancel()
        flingJob = null
        val wasScrubbing = isScrubbing
        val shouldCancel = isScrubbing && sentBegan && stageNegotiated
        val shouldEndMomentum = !shouldCancel && momentumOpen && stageNegotiated
        isScrubbing = false
        sentBegan = false
        momentumOpen = false
        pendingX = 0.0
        pendingY = 0.0
        if (wasScrubbing) {
            controller?.noteCanvasTouch(active = false, surface = StagePointerTouchSurface.WheelScrub)
        }
        if (shouldCancel) {
            controller?.sendWheelScroll(
                deltaX = 0.0,
                deltaY = 0.0,
                scrollPhase = "cancelled",
                displayId = displayId,
            )
        } else if (shouldEndMomentum && controller?.uiState?.value?.controlEnabled == true) {
            controller.sendWheelScroll(
                deltaX = 0.0,
                deltaY = 0.0,
                scrollPhase = "ended",
                displayId = displayId,
            )
        }
    }
}

@Composable
private fun StageAndroidTabletopMouseSwitchButton(
    label: String,
    button: RemoteDesktopMouseButton,
    mouseSwitchState: StageMouseSwitchState,
    enabled: Boolean,
    isMacHost: Boolean,
    stageNegotiated: Boolean,
    controller: RemoteDesktopController?,
    displayId: String?,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val wheelScrub = remember(scope) { StageAndroidMiddleWheelScrubDriver(scope) }
    val currentController by rememberUpdatedState(controller)
    val currentDisplayId by rememberUpdatedState(displayId)
    val currentIsMacHost by rememberUpdatedState(isMacHost)
    val currentStageNegotiated by rememberUpdatedState(stageNegotiated)
    val currentState by rememberUpdatedState(mouseSwitchState)
    val depressed = mouseSwitchState.isDepressed(button)
    val latched = mouseSwitchState.isLatched(button)

    var isTouchDown by remember { mutableStateOf(false) }
    var engagedMomentary by remember { mutableStateOf(false) }
    var pendingMomentaryJob by remember { mutableStateOf<kotlinx.coroutines.Job?>(null) }

    LaunchedEffect(mouseSwitchState.canvasTouchSources) {
        if (button == RemoteDesktopMouseButton.Middle &&
            StagePointerTouchSurface.DeckTrackpad in mouseSwitchState.canvasTouchSources &&
            isTouchDown &&
            !engagedMomentary &&
            !wheelScrub.isScrubbing &&
            !mouseSwitchState.isLatched(RemoteDesktopMouseButton.Middle)
        ) {
            pendingMomentaryJob?.cancel()
            pendingMomentaryJob = null
            engagedMomentary = true
            performStageHapticTick(view, strong = true)
            currentController?.setMouseButtonMomentary(
                RemoteDesktopMouseButton.Middle,
                pressed = true,
                source = StageMousePressSource.DeckBar,
                displayId = currentDisplayId,
            )
        }
    }

    LaunchedEffect(mouseSwitchState.canvasTouchGeneration) {
        if (button == RemoteDesktopMouseButton.Middle && !isTouchDown && wheelScrub.isFlinging) {
            wheelScrub.stopFling(
                stageNegotiated = currentStageNegotiated,
                controller = currentController,
                displayId = currentDisplayId,
            )
        }
    }

    LaunchedEffect(mouseSwitchState.wheelLocked) {
        if (button == RemoteDesktopMouseButton.Middle && !mouseSwitchState.wheelLocked && wheelScrub.isFlinging) {
            wheelScrub.stopFling(
                stageNegotiated = currentStageNegotiated,
                controller = currentController,
                displayId = currentDisplayId,
            )
        }
    }

    DisposableEffect(button) {
        onDispose {
            pendingMomentaryJob?.cancel()
            pendingMomentaryJob = null
            wheelScrub.cancelImmediate(
                stageNegotiated = currentStageNegotiated,
                controller = currentController,
                displayId = currentDisplayId,
            )
            currentController?.setMouseButtonMomentary(
                button,
                pressed = false,
                source = StageMousePressSource.DeckBar,
                displayId = currentDisplayId,
            )
        }
    }

    NeumorphSurface(
        modifier = modifier.pointerInput(enabled, button) {
            if (!enabled) return@pointerInput
            val slopPx = 14.dp.toPx()
            val activateYPx = 7.dp.toPx()
            val activateXPx = 10.dp.toPx()
            val notchSpanPx = 14.dp.toPx().coerceAtLeast(1f)
            val minFlingPxPerMs = 0.36.dp.toPx()
            var lastQualifiedShortTapUpMs = 0L
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                val ownerId = down.id
                val startPos = down.position
                var lastPos = startPos
                down.consume()
                val downMs = SystemClock.uptimeMillis()
                var lastSampleMs = downMs
                var velX = 0f
                var velY = 0f
                val wasLatchedAtDown = currentState.isLatched(button)
                val isDoubleTap = !wasLatchedAtDown &&
                    lastQualifiedShortTapUpMs > 0L &&
                    (downMs - lastQualifiedShortTapUpMs) <= 300L
                wheelScrub.resetForTouchDown(
                    stageNegotiated = currentStageNegotiated,
                    controller = currentController,
                    displayId = currentDisplayId,
                )
                pendingMomentaryJob?.cancel()
                pendingMomentaryJob = null
                isTouchDown = true
                engagedMomentary = false
                var latchedDuringPress = false
                var pendingDoubleTapLatch = false

                if (isDoubleTap && button != RemoteDesktopMouseButton.Middle) {
                    latchedDuringPress = true
                    lastQualifiedShortTapUpMs = 0L
                    performStageHapticTick(view, strong = true)
                    currentController?.setMouseButtonLatched(
                        button = button,
                        locked = true,
                        source = StageMousePressSource.DeckBar,
                        openCapsule = false,
                        displayId = currentDisplayId,
                    )
                    engagedMomentary = true
                    currentController?.setMouseButtonMomentary(
                        button,
                        pressed = true,
                        source = StageMousePressSource.DeckBar,
                        displayId = currentDisplayId,
                    )
                } else if (button != RemoteDesktopMouseButton.Middle) {
                    performStageHapticTick(view, strong = button != RemoteDesktopMouseButton.Left)
                    engagedMomentary = true
                    currentController?.setMouseButtonMomentary(
                        button,
                        pressed = true,
                        source = StageMousePressSource.DeckBar,
                        displayId = currentDisplayId,
                    )
                } else if (!wasLatchedAtDown) {
                    if (isDoubleTap) {
                        lastQualifiedShortTapUpMs = 0L
                        pendingDoubleTapLatch = true
                    }
                    pendingMomentaryJob = scope.launch {
                        delay(90L)
                        if (isTouchDown && !wheelScrub.isScrubbing) {
                            if (pendingDoubleTapLatch) {
                                pendingDoubleTapLatch = false
                                latchedDuringPress = true
                                performStageHapticTick(view, strong = true)
                                currentController?.setMouseButtonLatched(
                                    button = RemoteDesktopMouseButton.Middle,
                                    locked = true,
                                    source = StageMousePressSource.DeckBar,
                                    openCapsule = false,
                                    displayId = currentDisplayId,
                                )
                            } else {
                                performStageHapticTick(view, strong = true)
                            }
                            engagedMomentary = true
                            currentController?.setMouseButtonMomentary(
                                RemoteDesktopMouseButton.Middle,
                                pressed = true,
                                source = StageMousePressSource.DeckBar,
                                displayId = currentDisplayId,
                            )
                        }
                    }
                }

                var cancelled = false
                var slidOut = false
                try {
                    while (true) {
                        val ev = awaitPointerEvent()
                        val ownerChange = ev.changes.firstOrNull { it.id == ownerId }
                        if (ownerChange == null) {
                            cancelled = true
                            break
                        }
                        if (ownerChange.isConsumed && !ownerChange.pressed) {
                            cancelled = true
                        }
                        ev.changes.forEach { it.consume() }
                        if (!ownerChange.pressed) break
                        val pos = ownerChange.position
                        val now = SystemClock.uptimeMillis()
                        val dt = (now - lastSampleMs).coerceIn(1L, 80L).toFloat()
                        lastSampleMs = now
                        val stepDx = pos.x - lastPos.x
                        val stepDy = pos.y - lastPos.y
                        lastPos = pos
                        val instVx = stepDx / dt
                        val instVy = stepDy / dt
                        velX = if (velX == 0f) instVx else (velX * 0.45f + instVx * 0.55f)
                        velY = if (velY == 0f) instVy else (velY * 0.45f + instVy * 0.55f)

                        if (button == RemoteDesktopMouseButton.Middle) {
                            val activeScrub = wheelScrub.handlePanMove(
                                totalDxPx = pos.x - startPos.x,
                                totalDyPx = pos.y - startPos.y,
                                stepDxPx = stepDx,
                                stepDyPx = stepDy,
                                activateXPx = activateXPx,
                                activateYPx = activateYPx,
                                notchSpanPx = notchSpanPx,
                                canActivate = !engagedMomentary && !latchedDuringPress,
                                isMacHost = currentIsMacHost,
                                stageNegotiated = currentStageNegotiated,
                                view = view,
                                controller = currentController,
                                displayId = currentDisplayId,
                            )
                            if (activeScrub) {
                                pendingDoubleTapLatch = false
                                pendingMomentaryJob?.cancel()
                                pendingMomentaryJob = null
                                continue
                            }
                        }

                        if (!wheelScrub.isScrubbing && (
                                pos.x < -slopPx ||
                                    pos.x > size.width + slopPx ||
                                    pos.y < -slopPx ||
                                    pos.y > size.height + slopPx
                            )
                        ) {
                            slidOut = true
                            break
                        }
                    }

                    isTouchDown = false
                    pendingMomentaryJob?.cancel()
                    pendingMomentaryJob = null
                    val upMs = SystemClock.uptimeMillis()
                    val durationMs = upMs - downMs

                    if (button == RemoteDesktopMouseButton.Middle && wheelScrub.isScrubbing) {
                        lastQualifiedShortTapUpMs = 0L
                        val liftRecent = (upMs - lastSampleMs) <= 65L
                        wheelScrub.finishTouch(
                            cancelled = cancelled,
                            velXPxPerMs = if (liftRecent) velX else 0f,
                            velYPxPerMs = if (liftRecent) velY else 0f,
                            minFlingSpeedPxPerMs = minFlingPxPerMs,
                            notchSpanPx = notchSpanPx,
                            isMacHost = currentIsMacHost,
                            stageNegotiated = currentStageNegotiated,
                            controller = currentController,
                            displayId = currentDisplayId,
                        )
                    } else {
                        val hadMomentary = engagedMomentary
                        engagedMomentary = false
                        if (hadMomentary) {
                            currentController?.setMouseButtonMomentary(
                                button,
                                pressed = false,
                                source = StageMousePressSource.DeckBar,
                                displayId = currentDisplayId,
                            )
                        }
                        if (!cancelled && !slidOut) {
                            if (button == RemoteDesktopMouseButton.Middle &&
                                pendingDoubleTapLatch &&
                                !currentState.isLatched(RemoteDesktopMouseButton.Middle)
                            ) {
                                pendingDoubleTapLatch = false
                                lastQualifiedShortTapUpMs = 0L
                                performStageHapticTick(view, strong = true)
                                currentController?.setMouseButtonLatched(
                                    button = RemoteDesktopMouseButton.Middle,
                                    locked = true,
                                    source = StageMousePressSource.DeckBar,
                                    openCapsule = false,
                                    displayId = currentDisplayId,
                                )
                            } else if (wasLatchedAtDown && !latchedDuringPress && durationMs < 280L) {
                                lastQualifiedShortTapUpMs = 0L
                                performStageHapticTick(view, strong = false)
                                currentController?.setMouseButtonLatched(
                                    button = button,
                                    locked = false,
                                    openCapsule = false,
                                    displayId = currentDisplayId,
                                )
                            } else if (button == RemoteDesktopMouseButton.Middle &&
                                !wasLatchedAtDown &&
                                !latchedDuringPress &&
                                !hadMomentary &&
                                durationMs < 280L
                            ) {
                                lastQualifiedShortTapUpMs = upMs
                                performStageHapticTick(view, strong = true)
                                val ctrl = currentController
                                if (ctrl != null) {
                                    val mods = ctrl.activeStickyModifierWireNames().takeIf { it.isNotEmpty() }
                                    ctrl.sendInputEvents(
                                        listOf(
                                            RemoteDesktopInputEvent.Mouse(
                                                action = "click",
                                                button = "middle",
                                                displayId = currentDisplayId,
                                                normX = ctrl.localCursorNormX.toDouble(),
                                                normY = ctrl.localCursorNormY.toDouble(),
                                                modifiers = mods,
                                            ),
                                        ),
                                        clearStickyAfter = true,
                                    )
                                }
                            } else if (!wasLatchedAtDown && !latchedDuringPress && durationMs < 280L) {
                                lastQualifiedShortTapUpMs = upMs
                            } else {
                                lastQualifiedShortTapUpMs = 0L
                            }
                        } else {
                            lastQualifiedShortTapUpMs = 0L
                        }
                    }
                } finally {
                    isTouchDown = false
                    pendingMomentaryJob?.cancel()
                    pendingMomentaryJob = null
                    if (wheelScrub.isScrubbing) {
                        wheelScrub.cancelImmediate(
                            stageNegotiated = currentStageNegotiated,
                            controller = currentController,
                            displayId = currentDisplayId,
                        )
                    }
                    if (engagedMomentary) {
                        engagedMomentary = false
                        currentController?.setMouseButtonMomentary(
                            button,
                            pressed = false,
                            source = StageMousePressSource.DeckBar,
                            displayId = currentDisplayId,
                        )
                    }
                }
            }
        },
        shape = RoundedCornerShape(10.dp),
        style = if (depressed) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = if (latched) 0.56f else 0.42f,
    ) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = if (depressed) palette.accent else palette.ink,
                )
                if (button == RemoteDesktopMouseButton.Middle) {
                    Icon(
                        imageVector = RemoteDesktopSymbols.ScrollWheel,
                        contentDescription = null,
                        tint = if (depressed) palette.accent else palette.muted.copy(alpha = 0.78f),
                        modifier = Modifier.size(11.dp),
                    )
                }
            }
            if (latched) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 2.5.dp)
                        .width(16.dp)
                        .height(2.5.dp)
                        .clip(CircleShape)
                        .background(palette.accent),
                )
            }
        }
    }
}

@Composable
private fun StageAndroidMouseMicroswitchCapsule(
    mouseSwitchState: StageMouseSwitchState,
    controlEnabled: Boolean,
    isMacHost: Boolean,
    stageNegotiated: Boolean,
    controller: RemoteDesktopController?,
    displayId: String?,
    onDragDelta: (Offset) -> Unit,
    onShowNotice: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    val currentOnDragDelta by rememberUpdatedState(onDragDelta)

    OrbisFrostedFloaterSurface(
        modifier = modifier,
        shape = CircleShape,
        shadowScale = 0.72f,
    ) {
        Row(
            modifier = Modifier.padding(start = 7.dp, end = 5.dp, top = 5.dp, bottom = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(width = 22.dp, height = 28.dp)
                    .pointerInput(Unit) {
                        detectDragGestures { change, dragAmount ->
                            change.consume()
                            currentOnDragDelta(dragAmount)
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Rounded.Mouse,
                    contentDescription = null,
                    tint = if (mouseSwitchState.heldButtons.isEmpty() && !mouseSwitchState.wheelLocked) {
                        palette.muted
                    } else {
                        palette.accent
                    },
                    modifier = Modifier.size(15.dp),
                )
            }

            CompositionLocalProvider(LocalOrbisSurface provides null) {
                StageAndroidCapsuleMicroswitchKey(
                    label = L10n.tr("左键"),
                    button = RemoteDesktopMouseButton.Left,
                    mouseSwitchState = mouseSwitchState,
                    enabled = controlEnabled,
                    isMacHost = isMacHost,
                    stageNegotiated = stageNegotiated,
                    controller = controller,
                    displayId = displayId,
                    onShowNotice = onShowNotice,
                )
                StageAndroidCapsuleMicroswitchKey(
                    label = L10n.tr("中键"),
                    button = RemoteDesktopMouseButton.Middle,
                    mouseSwitchState = mouseSwitchState,
                    enabled = controlEnabled,
                    isMacHost = isMacHost,
                    stageNegotiated = stageNegotiated,
                    controller = controller,
                    displayId = displayId,
                    onShowNotice = onShowNotice,
                )
                StageAndroidCapsuleMicroswitchKey(
                    label = L10n.tr("右键"),
                    button = RemoteDesktopMouseButton.Right,
                    mouseSwitchState = mouseSwitchState,
                    enabled = controlEnabled,
                    isMacHost = isMacHost,
                    stageNegotiated = stageNegotiated,
                    controller = controller,
                    displayId = displayId,
                    onShowNotice = onShowNotice,
                )
                StageAndroidCapsuleWheelToggleKey(
                    wheelLocked = mouseSwitchState.wheelLocked,
                    enabled = controlEnabled,
                    controller = controller,
                    onShowNotice = onShowNotice,
                )

                NeumorphSurface(
                    modifier = Modifier.size(24.dp),
                    shape = CircleShape,
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.32f,
                    onClick = {
                        performStageHapticTick(view, strong = false)
                        controller?.closeStageMouseCapsule(displayId)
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

@Composable
private fun StageAndroidCapsuleWheelToggleKey(
    wheelLocked: Boolean,
    enabled: Boolean,
    controller: RemoteDesktopController?,
    onShowNotice: (String) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    NeumorphSurface(
        modifier = Modifier
            .height(28.dp)
            .widthIn(min = 42.dp),
        shape = RoundedCornerShape(9.dp),
        style = if (wheelLocked) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = if (wheelLocked) 0.56f else 0.42f,
        enabled = enabled,
        onClick = {
            if (!enabled) return@NeumorphSurface
            performStageHapticTick(view, strong = false)
            val nextLocked = controller?.toggleStageWheelLocked() ?: false
            onShowNotice(L10n.tr(if (nextLocked) "已开启单指滚轮" else "已关闭单指滚轮"))
        },
    ) {
        Box(
            modifier = Modifier
                .fillMaxHeight()
                .padding(horizontal = 8.dp),
            contentAlignment = Alignment.Center,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                if (wheelLocked) {
                    Box(
                        modifier = Modifier
                            .size(5.dp)
                            .clip(CircleShape)
                            .background(palette.accent),
                    )
                }
                Text(
                    text = L10n.tr("滚轮"),
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontWeight = if (wheelLocked) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = if (wheelLocked) palette.accent else palette.ink,
                    maxLines = 1,
                )
            }
            if (wheelLocked) {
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
private fun StageAndroidCapsuleMicroswitchKey(
    label: String,
    button: RemoteDesktopMouseButton,
    mouseSwitchState: StageMouseSwitchState,
    enabled: Boolean,
    isMacHost: Boolean,
    stageNegotiated: Boolean,
    controller: RemoteDesktopController?,
    displayId: String?,
    onShowNotice: (String) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val wheelScrub = remember(scope) { StageAndroidMiddleWheelScrubDriver(scope) }
    val currentController by rememberUpdatedState(controller)
    val currentDisplayId by rememberUpdatedState(displayId)
    val currentIsMacHost by rememberUpdatedState(isMacHost)
    val currentStageNegotiated by rememberUpdatedState(stageNegotiated)
    val currentState by rememberUpdatedState(mouseSwitchState)
    val currentOnShowNotice by rememberUpdatedState(onShowNotice)

    var pendingLatchOnLift by remember { mutableStateOf(false) }
    var sawConcurrentCanvasStroke by remember { mutableStateOf(false) }
    var pressStartCanvasGeneration by remember { mutableIntStateOf(0) }

    LaunchedEffect(
        mouseSwitchState.canvasHeld,
        mouseSwitchState.canvasTouchActive,
        mouseSwitchState.canvasTouchGeneration,
    ) {
        if (mouseSwitchState.canvasHeld.isNotEmpty() ||
            mouseSwitchState.canvasTouchActive ||
            mouseSwitchState.canvasTouchGeneration != pressStartCanvasGeneration
        ) {
            sawConcurrentCanvasStroke = true
            if (pendingLatchOnLift) {
                pendingLatchOnLift = false
            }
        }
    }

    LaunchedEffect(mouseSwitchState.canvasTouchGeneration) {
        if (button == RemoteDesktopMouseButton.Middle && !wheelScrub.isScrubbing && wheelScrub.isFlinging) {
            wheelScrub.stopFling(
                stageNegotiated = currentStageNegotiated,
                controller = currentController,
                displayId = currentDisplayId,
            )
        }
    }

    LaunchedEffect(mouseSwitchState.wheelLocked) {
        if (button == RemoteDesktopMouseButton.Middle && !mouseSwitchState.wheelLocked && wheelScrub.isFlinging) {
            wheelScrub.stopFling(
                stageNegotiated = currentStageNegotiated,
                controller = currentController,
                displayId = currentDisplayId,
            )
        }
    }

    DisposableEffect(button) {
        onDispose {
            wheelScrub.cancelImmediate(
                stageNegotiated = currentStageNegotiated,
                controller = currentController,
                displayId = currentDisplayId,
            )
            currentController?.setMouseButtonMomentary(
                button,
                pressed = false,
                source = StageMousePressSource.Capsule,
                displayId = currentDisplayId,
            )
        }
    }

    val armed = mouseSwitchState.isArmed(button)
    val depressed = mouseSwitchState.isDepressed(button)
    val latched = mouseSwitchState.isLatched(button) || pendingLatchOnLift
    val lockedToast = when (button) {
        RemoteDesktopMouseButton.Left -> L10n.tr("左键已锁定")
        RemoteDesktopMouseButton.Middle -> L10n.tr("中键已锁定")
        RemoteDesktopMouseButton.Right -> L10n.tr("右键已锁定")
    }

    NeumorphSurface(
        modifier = Modifier
            .height(28.dp)
            .widthIn(min = 42.dp)
            .pointerInput(enabled, button) {
                if (!enabled) return@pointerInput
                val slopPx = 14.dp.toPx()
                val activateYPx = 7.dp.toPx()
                val activateXPx = 10.dp.toPx()
                val notchSpanPx = 14.dp.toPx().coerceAtLeast(1f)
                val minFlingPxPerMs = 0.36.dp.toPx()
                var lastQualifiedShortTapUpMs = 0L
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    val ownerId = down.id
                    val startPos = down.position
                    var lastPos = startPos
                    down.consume()
                    val downMs = SystemClock.uptimeMillis()
                    var lastSampleMs = downMs
                    var velX = 0f
                    var velY = 0f
                    val snap = currentState
                    val wasLatchedAtDown = snap.isLatched(button)
                    val isDoubleTap = !wasLatchedAtDown &&
                        lastQualifiedShortTapUpMs > 0L &&
                        (downMs - lastQualifiedShortTapUpMs) <= 300L
                    wheelScrub.resetForTouchDown(
                        stageNegotiated = currentStageNegotiated,
                        controller = currentController,
                        displayId = currentDisplayId,
                    )
                    pendingLatchOnLift = false
                    pressStartCanvasGeneration = snap.canvasTouchGeneration
                    sawConcurrentCanvasStroke = snap.canvasTouchActive || snap.canvasHeld.isNotEmpty()

                    if (isDoubleTap && button != RemoteDesktopMouseButton.Middle) {
                        lastQualifiedShortTapUpMs = 0L
                        performStageHapticTick(view, strong = true)
                        currentController?.setMouseButtonLatched(
                            button = button,
                            locked = true,
                            source = StageMousePressSource.Capsule,
                            openCapsule = true,
                            displayId = currentDisplayId,
                        )
                        currentOnShowNotice(lockedToast)
                        while (true) {
                            val ev = awaitPointerEvent()
                            val ownerChange = ev.changes.firstOrNull { it.id == ownerId }
                            ev.changes.forEach { it.consume() }
                            if (ownerChange == null || !ownerChange.pressed) break
                        }
                        return@awaitEachGesture
                    }

                    var pendingDoubleTapLatch = isDoubleTap && button == RemoteDesktopMouseButton.Middle
                    if (pendingDoubleTapLatch) {
                        lastQualifiedShortTapUpMs = 0L
                    }
                    var committedDoubleTap = false
                    var engagedMomentary = false
                    val momentaryJob = if (wasLatchedAtDown) {
                        null
                    } else {
                        scope.launch {
                            delay(STAGE_CAPSULE_MOMENTARY_HOLD_MS)
                            if (!wheelScrub.isScrubbing) {
                                if (pendingDoubleTapLatch) {
                                    pendingDoubleTapLatch = false
                                    committedDoubleTap = true
                                    performStageHapticTick(view, strong = true)
                                    currentController?.setMouseButtonLatched(
                                        button = button,
                                        locked = true,
                                        source = StageMousePressSource.Capsule,
                                        openCapsule = true,
                                        displayId = currentDisplayId,
                                    )
                                    currentOnShowNotice(lockedToast)
                                } else {
                                    engagedMomentary = true
                                    performStageHapticTick(view, strong = false)
                                    currentController?.setMouseButtonMomentary(
                                        button,
                                        pressed = true,
                                        source = StageMousePressSource.Capsule,
                                        displayId = currentDisplayId,
                                    )
                                }
                            }
                        }
                    }
                    val latchJob = if (wasLatchedAtDown) {
                        null
                    } else {
                        scope.launch {
                            delay(STAGE_CAPSULE_LATCH_HOLD_MS)
                            if (!wheelScrub.isScrubbing && !committedDoubleTap) {
                                val cur = currentState
                                val concurrent = sawConcurrentCanvasStroke ||
                                    cur.canvasTouchActive ||
                                    cur.canvasTouchGeneration != pressStartCanvasGeneration ||
                                    cur.canvasHeld.isNotEmpty()
                                if (!concurrent && !cur.isLatched(button)) {
                                    pendingLatchOnLift = true
                                    performStageHapticTick(view, strong = true)
                                }
                            }
                        }
                    }

                    var cancelled = false
                    var slidOut = false
                    try {
                        while (true) {
                            val ev = awaitPointerEvent()
                            val ownerChange = ev.changes.firstOrNull { it.id == ownerId }
                            if (ownerChange == null) {
                                cancelled = true
                                break
                            }
                            if (ownerChange.isConsumed && !ownerChange.pressed) {
                                cancelled = true
                            }
                            ev.changes.forEach { it.consume() }
                            if (!ownerChange.pressed) break
                            val pos = ownerChange.position
                            val now = SystemClock.uptimeMillis()
                            val dt = (now - lastSampleMs).coerceIn(1L, 80L).toFloat()
                            lastSampleMs = now
                            val stepDx = pos.x - lastPos.x
                            val stepDy = pos.y - lastPos.y
                            lastPos = pos
                            val instVx = stepDx / dt
                            val instVy = stepDy / dt
                            velX = if (velX == 0f) instVx else (velX * 0.45f + instVx * 0.55f)
                            velY = if (velY == 0f) instVy else (velY * 0.45f + instVy * 0.55f)

                            if (button == RemoteDesktopMouseButton.Middle) {
                                val activeScrub = wheelScrub.handlePanMove(
                                    totalDxPx = pos.x - startPos.x,
                                    totalDyPx = pos.y - startPos.y,
                                    stepDxPx = stepDx,
                                    stepDyPx = stepDy,
                                    activateXPx = activateXPx,
                                    activateYPx = activateYPx,
                                    notchSpanPx = notchSpanPx,
                                    canActivate = !engagedMomentary && !committedDoubleTap,
                                    isMacHost = currentIsMacHost,
                                    stageNegotiated = currentStageNegotiated,
                                    view = view,
                                    controller = currentController,
                                    displayId = currentDisplayId,
                                )
                                if (activeScrub) {
                                    pendingDoubleTapLatch = false
                                    momentaryJob?.cancel()
                                    latchJob?.cancel()
                                    pendingLatchOnLift = false
                                    continue
                                }
                            }

                            if (!wheelScrub.isScrubbing && (
                                    pos.x < -slopPx ||
                                        pos.x > size.width + slopPx ||
                                        pos.y < -slopPx ||
                                        pos.y > size.height + slopPx
                                )
                            ) {
                                slidOut = true
                                break
                            }
                        }

                        momentaryJob?.cancel()
                        latchJob?.cancel()
                        val upMs = SystemClock.uptimeMillis()
                        val durMs = upMs - downMs
                        val cur = currentState
                        val concurrent = sawConcurrentCanvasStroke ||
                            cur.canvasTouchActive ||
                            cur.canvasTouchGeneration != pressStartCanvasGeneration ||
                            cur.canvasHeld.isNotEmpty()
                        val shouldLatch = !cancelled && !slidOut && pendingLatchOnLift && !concurrent
                        val hadMomentary = engagedMomentary
                        engagedMomentary = false
                        pendingLatchOnLift = false
                        sawConcurrentCanvasStroke = false

                        if (button == RemoteDesktopMouseButton.Middle && wheelScrub.isScrubbing) {
                            lastQualifiedShortTapUpMs = 0L
                            val liftRecent = (upMs - lastSampleMs) <= 65L
                            wheelScrub.finishTouch(
                                cancelled = cancelled,
                                velXPxPerMs = if (liftRecent) velX else 0f,
                                velYPxPerMs = if (liftRecent) velY else 0f,
                                minFlingSpeedPxPerMs = minFlingPxPerMs,
                                notchSpanPx = notchSpanPx,
                                isMacHost = currentIsMacHost,
                                stageNegotiated = currentStageNegotiated,
                                controller = currentController,
                                displayId = currentDisplayId,
                            )
                        } else if (committedDoubleTap) {
                            lastQualifiedShortTapUpMs = 0L
                        } else if (button == RemoteDesktopMouseButton.Middle &&
                            !cancelled &&
                            !slidOut &&
                            pendingDoubleTapLatch &&
                            !cur.isLatched(RemoteDesktopMouseButton.Middle)
                        ) {
                            pendingDoubleTapLatch = false
                            lastQualifiedShortTapUpMs = 0L
                            performStageHapticTick(view, strong = true)
                            currentController?.setMouseButtonLatched(
                                button = RemoteDesktopMouseButton.Middle,
                                locked = true,
                                source = StageMousePressSource.Capsule,
                                openCapsule = true,
                                displayId = currentDisplayId,
                            )
                            currentOnShowNotice(lockedToast)
                        } else if (shouldLatch) {
                            lastQualifiedShortTapUpMs = 0L
                            currentController?.setMouseButtonLatched(
                                button = button,
                                locked = true,
                                source = StageMousePressSource.Capsule,
                                openCapsule = true,
                                displayId = currentDisplayId,
                            )
                            if (hadMomentary) {
                                currentController?.setMouseButtonMomentary(
                                    button,
                                    pressed = false,
                                    source = StageMousePressSource.Capsule,
                                    displayId = currentDisplayId,
                                )
                            }
                            currentOnShowNotice(lockedToast)
                        } else {
                            if (hadMomentary) {
                                currentController?.setMouseButtonMomentary(
                                    button,
                                    pressed = false,
                                    source = StageMousePressSource.Capsule,
                                    displayId = currentDisplayId,
                                )
                            }
                            if (!cancelled && !slidOut && durMs < STAGE_CAPSULE_SHORT_TAP_MAX_MS) {
                                if (wasLatchedAtDown) {
                                    lastQualifiedShortTapUpMs = 0L
                                    performStageHapticTick(view, strong = false)
                                    currentController?.setMouseButtonLatched(
                                        button = button,
                                        locked = false,
                                        openCapsule = true,
                                        displayId = currentDisplayId,
                                    )
                                    currentOnShowNotice(L10n.tr("已解除鼠键锁定"))
                                } else if (!hadMomentary) {
                                    performStageHapticTick(view, strong = false)
                                    lastQualifiedShortTapUpMs = upMs
                                    currentController?.tapStageMouseCapsuleButton(
                                        button,
                                        displayId = currentDisplayId,
                                    )
                                } else {
                                    lastQualifiedShortTapUpMs = 0L
                                }
                            } else {
                                lastQualifiedShortTapUpMs = 0L
                            }
                        }
                    } finally {
                        momentaryJob?.cancel()
                        latchJob?.cancel()
                        pendingLatchOnLift = false
                        sawConcurrentCanvasStroke = false
                        if (wheelScrub.isScrubbing) {
                            wheelScrub.cancelImmediate(
                                stageNegotiated = currentStageNegotiated,
                                controller = currentController,
                                displayId = currentDisplayId,
                            )
                        }
                        if (engagedMomentary) {
                            engagedMomentary = false
                            currentController?.setMouseButtonMomentary(
                                button,
                                pressed = false,
                                source = StageMousePressSource.Capsule,
                                displayId = currentDisplayId,
                            )
                        }
                    }
                }
            },
        shape = RoundedCornerShape(9.dp),
        style = if (depressed || armed) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = if (latched) 0.56f else 0.42f,
    ) {
        Box(
            modifier = Modifier
                .fillMaxHeight()
                .padding(horizontal = 8.dp),
            contentAlignment = Alignment.Center,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                if (depressed || armed) {
                    Box(
                        modifier = Modifier
                            .size(5.dp)
                            .clip(CircleShape)
                            .background(palette.accent.copy(alpha = if (depressed) 1f else 0.45f)),
                    )
                }
                Text(
                    text = label,
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontWeight = if (depressed || armed) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = if (depressed || armed) palette.accent else palette.ink,
                    maxLines = 1,
                )
                if (button == RemoteDesktopMouseButton.Middle) {
                    Icon(
                        imageVector = RemoteDesktopSymbols.ScrollWheel,
                        contentDescription = null,
                        tint = if (depressed || armed) palette.accent else palette.muted.copy(alpha = 0.78f),
                        modifier = Modifier.size(11.dp),
                    )
                }
            }
            if (latched) {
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

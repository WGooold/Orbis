package com.orbising.orbis

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.graphics.SurfaceTexture
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.OpenableColumns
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
import android.webkit.MimeTypeMap
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.view.inputmethod.EditorInfoCompat
import androidx.core.view.inputmethod.InputConnectionCompat
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.material.icons.rounded.Check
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
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Fullscreen
import androidx.compose.material.icons.rounded.FullscreenExit
import androidx.compose.material.icons.rounded.HelpOutline
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.KeyboardHide
import androidx.compose.material.icons.rounded.PhotoCamera
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.TransformOrigin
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
import androidx.compose.ui.layout.layout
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
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale
import java.util.UUID
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

private object RemoteDesktopTokens {
    val StageBackground = Color(0xFF0D1016)
    val HudGlassFill = Color(0xE810141C)
    val HudDockFill = Color(0xEE10141C)
    val HudGrabberFill = Color(0xD410141C)
    val HudGuideFill = Color(0xF210141C)
    val HudGlassBorder = Color.White.copy(alpha = 0.16f)
    val HudDivider = Color.White.copy(alpha = 0.15f)
    val HudButtonFill = Color.White.copy(alpha = 0.11f)
    val HudButtonActiveFill = Color.White.copy(alpha = 0.24f)
    val HudOnDark = Color.White
    val HudOnDarkMuted = Color.White.copy(alpha = 0.80f)
}

/**
 * Bespoke, optically balanced 24dp vector icons exclusively for Remote Desktop tools.
 * Every control has a distinct, unambiguous silhouette (zero duplicate icons).
 */
internal object RemoteDesktopSymbols {
    private val Ink = SolidColor(Color.Black)

    private inline fun icon(name: String, block: ImageVector.Builder.() -> Unit): ImageVector =
        ImageVector.Builder(
            name = "RemoteDesktop.$name",
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        ).apply(block).build()

    /** Headset with boom microphone for live PC Virtual Microphone passthrough (distinct from VoiceMic). */
    val VirtualMic: ImageVector by lazy {
        icon("VirtualMic") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(5.2f, 13.0f)
                verticalLineTo(11.0f)
                quadTo(5.2f, 4.2f, 12.0f, 4.2f)
                quadTo(18.8f, 4.2f, 18.8f, 11.0f)
                verticalLineTo(13.5f)
                moveTo(5.2f, 11.4f)
                horizontalLineTo(4.4f)
                quadTo(3.0f, 11.4f, 3.0f, 13.2f)
                verticalLineTo(14.8f)
                quadTo(3.0f, 16.5f, 4.6f, 16.5f)
                horizontalLineTo(5.6f)
                verticalLineTo(11.4f)
                moveTo(18.8f, 11.4f)
                horizontalLineTo(19.6f)
                quadTo(21.0f, 11.4f, 21.0f, 13.2f)
                verticalLineTo(14.8f)
                quadTo(21.0f, 16.5f, 19.4f, 16.5f)
                horizontalLineTo(18.4f)
                verticalLineTo(11.4f)
                moveTo(18.8f, 16.2f)
                quadTo(18.8f, 20.0f, 14.2f, 20.0f)
                horizontalLineTo(11.5f)
            }
            path(fill = Ink) {
                moveTo(11.5f, 18.7f)
                quadTo(12.9f, 18.7f, 12.9f, 20.0f)
                quadTo(12.9f, 21.3f, 11.5f, 21.3f)
                quadTo(10.1f, 21.3f, 10.1f, 20.0f)
                quadTo(10.1f, 18.7f, 11.5f, 18.7f)
                close()
            }
        }
    }

    /** Laptop trackpad surface with bottom split bar and cursor contact dot. */
    val VoiceMic: ImageVector by lazy {
        icon("VoiceMic") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(12f, 3.2f)
                quadTo(14.8f, 3.2f, 14.8f, 6f)
                verticalLineTo(11f)
                quadTo(14.8f, 13.8f, 12f, 13.8f)
                quadTo(9.2f, 13.8f, 9.2f, 11f)
                verticalLineTo(6f)
                quadTo(9.2f, 3.2f, 12f, 3.2f)
                close()
                moveTo(6.2f, 10.6f)
                verticalLineTo(11.2f)
                quadTo(6.2f, 16.8f, 12f, 16.8f)
                quadTo(17.8f, 16.8f, 17.8f, 11.2f)
                verticalLineTo(10.6f)
                moveTo(12f, 16.8f)
                verticalLineTo(20.5f)
                moveTo(8.8f, 20.5f)
                horizontalLineTo(15.2f)
            }
        }
    }

    val VoiceStop: ImageVector by lazy {
        icon("VoiceStop") {
            path(fill = Ink) {
                moveTo(8.2f, 6.5f)
                horizontalLineTo(15.8f)
                quadTo(17.5f, 6.5f, 17.5f, 8.2f)
                verticalLineTo(15.8f)
                quadTo(17.5f, 17.5f, 15.8f, 17.5f)
                horizontalLineTo(8.2f)
                quadTo(6.5f, 17.5f, 6.5f, 15.8f)
                verticalLineTo(8.2f)
                quadTo(6.5f, 6.5f, 8.2f, 6.5f)
                close()
            }
        }
    }

    val Trackpad: ImageVector by lazy {
        icon("Trackpad") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(5f, 4.5f)
                horizontalLineTo(19f)
                quadTo(21.5f, 4.5f, 21.5f, 7f)
                verticalLineTo(17f)
                quadTo(21.5f, 19.5f, 19f, 19.5f)
                horizontalLineTo(5f)
                quadTo(2.5f, 19.5f, 2.5f, 17f)
                verticalLineTo(7f)
                quadTo(2.5f, 4.5f, 5f, 4.5f)
                close()
                moveTo(2.8f, 15.2f)
                horizontalLineTo(21.2f)
                moveTo(12f, 15.2f)
                verticalLineTo(19.3f)
            }
            path(fill = Ink) {
                moveTo(12f, 8.2f)
                arcTo(1.75f, 1.75f, 0f, true, true, 11.99f, 8.2f)
                close()
            }
        }
    }

    /** Direct touch tap target with finger silhouette and ripple arc. */
    val DirectTouch: ImageVector by lazy {
        icon("DirectTouch") {
            path(stroke = Ink, strokeLineWidth = 1.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                // Top ripple arc
                moveTo(7.2f, 8.2f)
                arcTo(4.8f, 4.8f, 0f, false, true, 16.8f, 8.2f)
                // Tapping finger
                moveTo(12f, 13.5f)
                verticalLineTo(7.8f)
                arcTo(1.35f, 1.35f, 0f, false, true, 14.7f, 7.8f)
                verticalLineTo(11.4f)
                lineTo(17.6f, 12.6f)
                quadTo(19.2f, 13.2f, 18.8f, 15.2f)
                lineTo(18f, 18.6f)
                quadTo(17.5f, 20.5f, 15.5f, 20.5f)
                horizontalLineTo(10.8f)
                quadTo(9.2f, 20.5f, 8.2f, 19.1f)
                lineTo(5.8f, 15.7f)
                arcTo(1.35f, 1.35f, 0f, false, true, 8f, 14.1f)
                lineTo(9.6f, 15.5f)
                verticalLineTo(7.8f)
                arcTo(1.35f, 1.35f, 0f, false, true, 12f, 7.8f)
            }
        }
    }

    /** Mouse silhouette with the upper-right button quadrant solidly filled — unmistakable right-click. */
    val RightClick: ImageVector by lazy {
        icon("RightClick") {
            // Solid upper-right button quadrant
            path(fill = Ink) {
                moveTo(12.6f, 3.1f)
                lineTo(13.2f, 3.1f)
                quadTo(17.9f, 3.4f, 18.1f, 8.3f)
                verticalLineTo(10.3f)
                horizontalLineTo(12.6f)
                close()
            }
            // Mouse body outline + button dividers
            path(stroke = Ink, strokeLineWidth = 1.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(12f, 3f)
                quadTo(18.2f, 3f, 18.2f, 8.8f)
                verticalLineTo(14.8f)
                quadTo(18.2f, 21f, 12f, 21f)
                quadTo(5.8f, 21f, 5.8f, 14.8f)
                verticalLineTo(8.8f)
                quadTo(5.8f, 3f, 12f, 3f)
                close()
                moveTo(12f, 3.2f)
                verticalLineTo(10.5f)
                moveTo(6.1f, 10.5f)
                horizontalLineTo(17.9f)
            }
        }
    }

    /** Drag-select / hold-drag icon: framed corner bounds with active cursor arrow. */
    val DragLock: ImageVector by lazy {
        icon("DragLock") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                // Top-left corner
                moveTo(3.5f, 8f)
                verticalLineTo(5.2f)
                quadTo(3.5f, 3.5f, 5.2f, 3.5f)
                horizontalLineTo(8f)
                // Top-right corner
                moveTo(12.5f, 3.5f)
                horizontalLineTo(15.3f)
                quadTo(17f, 3.5f, 17f, 5.2f)
                verticalLineTo(8f)
                // Bottom-left corner
                moveTo(3.5f, 12.5f)
                verticalLineTo(15.3f)
                quadTo(3.5f, 17f, 5.2f, 17f)
                horizontalLineTo(8f)
            }
            // Cursor arrow pulling the bottom-right corner
            path(fill = Ink) {
                moveTo(11.8f, 11.2f)
                lineTo(12.4f, 20.6f)
                lineTo(15.1f, 17.8f)
                lineTo(17.6f, 20.8f)
                lineTo(19.3f, 19.4f)
                lineTo(16.8f, 16.4f)
                lineTo(20.6f, 15.8f)
                close()
            }
        }
    }

    /** Mouse scroll wheel capsule with solid center roller and up/down directional chevrons. */
    val ScrollWheel: ImageVector by lazy {
        icon("ScrollWheel") {
            path(stroke = Ink, strokeLineWidth = 1.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                // Up chevron
                moveTo(9.5f, 4.4f)
                lineTo(12f, 2.2f)
                lineTo(14.5f, 4.4f)
                // Down chevron
                moveTo(9.5f, 19.6f)
                lineTo(12f, 21.8f)
                lineTo(14.5f, 19.6f)
                // Center mouse/wheel capsule
                moveTo(12f, 6.8f)
                quadTo(16.2f, 6.8f, 16.2f, 10.6f)
                verticalLineTo(13.4f)
                quadTo(16.2f, 17.2f, 12f, 17.2f)
                quadTo(7.8f, 17.2f, 7.8f, 13.4f)
                verticalLineTo(10.6f)
                quadTo(7.8f, 6.8f, 12f, 6.8f)
                close()
            }
            // Highlighted scroll wheel roller
            path(stroke = Ink, strokeLineWidth = 2.4f, strokeLineCap = StrokeCap.Round) {
                moveTo(12f, 9.8f)
                verticalLineTo(14.2f)
            }
        }
    }

    /** Universal Command (⌘) glyph for keyboard shortcuts & combos. */
    val Shortcuts: ImageVector by lazy {
        icon("Shortcuts") {
            path(stroke = Ink, strokeLineWidth = 1.9f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                // Central square + four corner loops
                moveTo(9f, 9f)
                horizontalLineTo(15f)
                verticalLineTo(15f)
                horizontalLineTo(9f)
                close()
                // Top-left loop
                moveTo(9f, 9f)
                verticalLineTo(6.5f)
                arcTo(2.5f, 2.5f, 0f, true, false, 6.5f, 9f)
                horizontalLineTo(9f)
                // Top-right loop
                moveTo(15f, 9f)
                horizontalLineTo(17.5f)
                arcTo(2.5f, 2.5f, 0f, true, false, 15f, 6.5f)
                verticalLineTo(9f)
                // Bottom-right loop
                moveTo(15f, 15f)
                verticalLineTo(17.5f)
                arcTo(2.5f, 2.5f, 0f, true, false, 17.5f, 15f)
                horizontalLineTo(15f)
                // Bottom-left loop
                moveTo(9f, 15f)
                horizontalLineTo(6.5f)
                arcTo(2.5f, 2.5f, 0f, true, false, 9f, 17.5f)
                verticalLineTo(15f)
            }
        }
    }

    /** Framed Command square (`command.square`) for switching to PC Keyboard. */
    val PcSwitch: ImageVector by lazy {
        icon("PcSwitch") {
            path(stroke = Ink, strokeLineWidth = 1.7f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(6.5f, 3.5f)
                horizontalLineTo(17.5f)
                quadTo(20.5f, 3.5f, 20.5f, 6.5f)
                verticalLineTo(17.5f)
                quadTo(20.5f, 20.5f, 17.5f, 20.5f)
                horizontalLineTo(6.5f)
                quadTo(3.5f, 20.5f, 3.5f, 17.5f)
                verticalLineTo(6.5f)
                quadTo(3.5f, 3.5f, 6.5f, 3.5f)
                close()
                // Inner ⌘
                moveTo(10.2f, 10.2f)
                horizontalLineTo(13.8f)
                verticalLineTo(13.8f)
                horizontalLineTo(10.2f)
                close()
                moveTo(10.2f, 10.2f)
                verticalLineTo(8.5f)
                arcTo(1.7f, 1.7f, 0f, true, false, 8.5f, 10.2f)
                horizontalLineTo(10.2f)
                moveTo(13.8f, 10.2f)
                horizontalLineTo(15.5f)
                arcTo(1.7f, 1.7f, 0f, true, false, 13.8f, 8.5f)
                verticalLineTo(10.2f)
                moveTo(13.8f, 13.8f)
                verticalLineTo(15.5f)
                arcTo(1.7f, 1.7f, 0f, true, false, 15.5f, 13.8f)
                horizontalLineTo(13.8f)
                moveTo(10.2f, 13.8f)
                horizontalLineTo(8.5f)
                arcTo(1.7f, 1.7f, 0f, true, false, 10.2f, 15.5f)
                verticalLineTo(13.8f)
            }
        }
    }

    /** Clean geometric Globe icon for returning to phone System IME. */
    val Globe: ImageVector by lazy {
        icon("Globe") {
            path(stroke = Ink, strokeLineWidth = 1.75f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(12f, 3.2f)
                arcTo(8.8f, 8.8f, 0f, true, true, 11.99f, 3.2f)
                close()
                moveTo(3.5f, 12f)
                horizontalLineTo(20.5f)
                moveTo(12f, 3.3f)
                quadTo(16.2f, 7.6f, 16.2f, 12f)
                quadTo(16.2f, 16.4f, 12f, 20.7f)
                moveTo(12f, 3.3f)
                quadTo(7.8f, 7.6f, 7.8f, 12f)
                quadTo(7.8f, 16.4f, 12f, 20.7f)
            }
        }
    }

    /** Clean geometric Shift outline arrow. */
    val KeyShift: ImageVector by lazy {
        icon("KeyShift") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(12f, 4.5f)
                lineTo(19.2f, 12.2f)
                horizontalLineTo(15.2f)
                verticalLineTo(18.8f)
                horizontalLineTo(8.8f)
                verticalLineTo(12.2f)
                horizontalLineTo(4.8f)
                close()
            }
        }
    }

    /** Filled Shift arrow when locked. */
    val KeyShiftLocked: ImageVector by lazy {
        icon("KeyShiftLocked") {
            path(fill = Ink) {
                moveTo(12f, 4.2f)
                lineTo(19.5f, 12.3f)
                horizontalLineTo(15.3f)
                verticalLineTo(19.0f)
                horizontalLineTo(8.7f)
                verticalLineTo(12.3f)
                horizontalLineTo(4.5f)
                close()
            }
        }
    }

    /** Clean geometric Backspace (`delete.left`) outline with inner cross. */
    val KeyBackspace: ImageVector by lazy {
        icon("KeyBackspace") {
            path(stroke = Ink, strokeLineWidth = 1.75f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(8.8f, 6.2f)
                horizontalLineTo(18.6f)
                quadTo(20.4f, 6.2f, 20.4f, 8.0f)
                verticalLineTo(16.0f)
                quadTo(20.4f, 17.8f, 18.6f, 17.8f)
                horizontalLineTo(8.8f)
                lineTo(3.6f, 12.0f)
                close()
                moveTo(11.6f, 9.7f)
                lineTo(16.2f, 14.3f)
                moveTo(16.2f, 9.7f)
                lineTo(11.6f, 14.3f)
            }
        }
    }

    /** Clean geometric Return (`↵`) corner arrow. */
    val KeyReturn: ImageVector by lazy {
        icon("KeyReturn") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(18.5f, 6.5f)
                verticalLineTo(12.2f)
                quadTo(18.5f, 14.5f, 16.2f, 14.5f)
                horizontalLineTo(5.5f)
                moveTo(9.2f, 10.8f)
                lineTo(5.2f, 14.5f)
                lineTo(9.2f, 18.2f)
            }
        }
    }

    /** Clean geometric Left Arrow (`←`) matching keyboard icon stroke weight. */
    val KeyArrowLeft: ImageVector by lazy {
        icon("KeyArrowLeft") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(18.2f, 12.0f)
                horizontalLineTo(5.8f)
                moveTo(10.2f, 7.6f)
                lineTo(5.8f, 12.0f)
                lineTo(10.2f, 16.4f)
            }
        }
    }

    /** Clean geometric Right Arrow (`→`) matching keyboard icon stroke weight. */
    val KeyArrowRight: ImageVector by lazy {
        icon("KeyArrowRight") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(5.8f, 12.0f)
                horizontalLineTo(18.2f)
                moveTo(13.8f, 7.6f)
                lineTo(18.2f, 12.0f)
                lineTo(13.8f, 16.4f)
            }
        }
    }

    /** Clean geometric Up Arrow (`↑`) matching keyboard icon stroke weight. */
    val KeyArrowUp: ImageVector by lazy {
        icon("KeyArrowUp") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(12.0f, 18.2f)
                verticalLineTo(5.8f)
                moveTo(7.6f, 10.2f)
                lineTo(12.0f, 5.8f)
                lineTo(16.4f, 10.2f)
            }
        }
    }

    /** Clean geometric Down Arrow (`↓`) matching keyboard icon stroke weight. */
    val KeyArrowDown: ImageVector by lazy {
        icon("KeyArrowDown") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(12.0f, 5.8f)
                verticalLineTo(18.2f)
                moveTo(7.6f, 13.8f)
                lineTo(12.0f, 18.2f)
                lineTo(16.4f, 13.8f)
            }
        }
    }

    /** Interactive control pointer cursor. */
    val ControlActive: ImageVector by lazy {
        icon("ControlActive") {
            path(fill = Ink) {
                moveTo(5.8f, 3.2f)
                lineTo(5.8f, 18.8f)
                lineTo(10.1f, 14.9f)
                lineTo(13.1f, 20.6f)
                lineTo(15.5f, 19.4f)
                lineTo(12.5f, 13.7f)
                lineTo(18.2f, 13.7f)
                close()
            }
        }
    }

    /** View-only open eye outline (consistent with iOS). */
    val ViewOnly: ImageVector by lazy {
        icon("ViewOnly") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(2.4f, 12f)
                quadTo(6.4f, 5.8f, 12f, 5.8f)
                quadTo(17.6f, 5.8f, 21.6f, 12f)
                quadTo(17.6f, 18.2f, 12f, 18.2f)
                quadTo(6.4f, 18.2f, 2.4f, 12f)
                close()
            }
            path(stroke = Ink, strokeLineWidth = 1.85f) {
                moveTo(12f, 9.2f)
                arcTo(2.8f, 2.8f, 0f, true, true, 11.99f, 9.2f)
                close()
            }
        }
    }

    /** Clean clipboard silhouette. */
    val Clipboard: ImageVector by lazy {
        icon("Clipboard") {
            path(stroke = Ink, strokeLineWidth = 1.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(9f, 4.5f)
                horizontalLineTo(6.5f)
                quadTo(5f, 4.5f, 5f, 6f)
                verticalLineTo(19f)
                quadTo(5f, 20.5f, 6.5f, 20.5f)
                horizontalLineTo(17.5f)
                quadTo(19f, 20.5f, 19f, 19f)
                verticalLineTo(6f)
                quadTo(19f, 4.5f, 17.5f, 4.5f)
                horizontalLineTo(15f)
                // Top clip
                moveTo(9.5f, 3f)
                horizontalLineTo(14.5f)
                quadTo(15.5f, 3f, 15.5f, 4f)
                verticalLineTo(5.5f)
                quadTo(15.5f, 6.5f, 14.5f, 6.5f)
                horizontalLineTo(9.5f)
                quadTo(8.5f, 6.5f, 8.5f, 5.5f)
                verticalLineTo(4f)
                quadTo(8.5f, 3f, 9.5f, 3f)
                close()
                // Text lines
                moveTo(8.5f, 11.5f)
                horizontalLineTo(15.5f)
                moveTo(8.5f, 15.5f)
                horizontalLineTo(13.5f)
            }
        }
    }

    /** Read clipboard from PC (downward arrow into clipboard). */
    val ClipboardFromPc: ImageVector by lazy {
        icon("ClipboardFromPc") {
            path(stroke = Ink, strokeLineWidth = 1.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(9f, 4.5f)
                horizontalLineTo(6.5f)
                quadTo(5f, 4.5f, 5f, 6f)
                verticalLineTo(19f)
                quadTo(5f, 20.5f, 6.5f, 20.5f)
                horizontalLineTo(17.5f)
                quadTo(19f, 20.5f, 19f, 19f)
                verticalLineTo(6f)
                quadTo(19f, 4.5f, 17.5f, 4.5f)
                horizontalLineTo(15f)
                moveTo(9.5f, 3f)
                horizontalLineTo(14.5f)
                verticalLineTo(6f)
                horizontalLineTo(9.5f)
                close()
                // Downward arrow
                moveTo(12f, 9.5f)
                verticalLineTo(16.5f)
                moveTo(9.2f, 13.8f)
                lineTo(12f, 16.6f)
                lineTo(14.8f, 13.8f)
            }
        }
    }

    /** Send phone clipboard to PC (upward arrow out of clipboard). */
    val ClipboardToPc: ImageVector by lazy {
        icon("ClipboardToPc") {
            path(stroke = Ink, strokeLineWidth = 1.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(9f, 4.5f)
                horizontalLineTo(6.5f)
                quadTo(5f, 4.5f, 5f, 6f)
                verticalLineTo(19f)
                quadTo(5f, 20.5f, 6.5f, 20.5f)
                horizontalLineTo(17.5f)
                quadTo(19f, 20.5f, 19f, 19f)
                verticalLineTo(6f)
                quadTo(19f, 4.5f, 17.5f, 4.5f)
                horizontalLineTo(15f)
                moveTo(9.5f, 3f)
                horizontalLineTo(14.5f)
                verticalLineTo(6f)
                horizontalLineTo(9.5f)
                close()
                // Upward arrow
                moveTo(12f, 16.5f)
                verticalLineTo(9.5f)
                moveTo(9.2f, 12.2f)
                lineTo(12f, 9.4f)
                lineTo(14.8f, 12.2f)
            }
        }
    }

    /** Subtle viewfinder icon for zoom indicator / gesture guide. */
    val Viewfinder: ImageVector by lazy {
        icon("Viewfinder") {
            path(stroke = Ink, strokeLineWidth = 1.85f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(4f, 8.5f); verticalLineTo(5.5f); quadTo(4f, 4f, 5.5f, 4f); horizontalLineTo(8.5f)
                moveTo(15.5f, 4f); horizontalLineTo(18.5f); quadTo(20f, 4f, 20f, 5.5f); verticalLineTo(8.5f)
                moveTo(20f, 15.5f); verticalLineTo(18.5f); quadTo(20f, 20f, 18.5f, 20f); horizontalLineTo(15.5f)
                moveTo(8.5f, 20f); horizontalLineTo(5.5f); quadTo(4f, 20f, 4f, 18.5f); verticalLineTo(15.5f)
                moveTo(12f, 9.8f); arcTo(2.2f, 2.2f, 0f, true, true, 11.99f, 9.8f); close()
            }
        }
    }
}

private enum class RemoteDesktopInputPanel {
    None,
    PcKeyboard,
    Shortcuts,
    SystemIme,
}

internal tailrec fun Context.findHostActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findHostActivity()
    else -> null
}

/**
 * Stateless Android InputConnection proxy view that streams soft-keyboard & hardware-keyboard
 * input directly onto the remote screen in real time (no intermediate app text box or Send button),
 * while preserving full CJK/Pinyin IME composition and blocking fullscreen extract UI in landscape.
 */
private fun sanitizePickedFileName(raw: String, fallbackExt: String? = null): String {
    val cleaned = raw
        .replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1F]"), "_")
        .trim()
        .trimEnd('.', ' ')
        .ifBlank { "orbis-input" }
    return if (!fallbackExt.isNullOrBlank() && '.' !in cleaned) "$cleaned.$fallbackExt" else cleaned
}

private fun queryPickedDisplayName(context: Context, uri: Uri, mimeType: String?): String {
    val queried = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0 && cursor.moveToFirst()) cursor.getString(idx)?.takeIf { it.isNotBlank() } else null
        }
    }.getOrNull()
    val ext = mimeType?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
    val raw = queried ?: uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "orbis-input"
    return sanitizePickedFileName(raw, ext)
}

private fun hasRemoteDesktopClipboardImage(context: Context): Boolean {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
    val desc = cm.primaryClipDescription ?: return false
    if (desc.hasMimeType("image/*")) return true
    val clip = cm.primaryClip ?: return false
    for (i in 0 until clip.itemCount) {
        val uri = clip.getItemAt(i)?.uri ?: continue
        val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull().orEmpty()
        if (mime.startsWith("image/")) return true
    }
    return false
}

private suspend fun stageUriForRemoteDesktopInput(
    context: Context,
    uri: Uri,
    isWindowsHost: Boolean,
): RemoteDesktopStagedInputFile? = withContext(Dispatchers.IO) {
    runCatching {
        val resolver = context.contentResolver
        val rawMime = resolver.getType(uri)
        val rawName = queryPickedDisplayName(context, uri, rawMime)
        val lowerExt = rawName.substringAfterLast('.', "").lowercase(Locale.ROOT)
        val needsJpegTranscode = isWindowsHost && (
            lowerExt == "heic" || lowerExt == "heif" ||
                rawMime?.equals("image/heic", ignoreCase = true) == true ||
                rawMime?.equals("image/heif", ignoreCase = true) == true
            )

        val stageDir = File(context.cacheDir, "rd-file-inputs").apply { mkdirs() }
        if (needsJpegTranscode) {
            val decoded: Bitmap? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                runCatching {
                    val src = ImageDecoder.createSource(resolver, uri)
                    ImageDecoder.decodeBitmap(src) { decoder, _, _ ->
                        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                    }
                }.getOrNull()
            } else {
                resolver.openInputStream(uri)?.use(BitmapFactory::decodeStream)
            }
            if (decoded != null) {
                val stem = rawName.substringBeforeLast('.', rawName).ifBlank { "photo" }
                val jpegName = sanitizePickedFileName("$stem.jpg")
                val outFile = File(stageDir, "${UUID.randomUUID()}-$jpegName")
                outFile.outputStream().buffered().use { out ->
                    decoded.compress(Bitmap.CompressFormat.JPEG, 90, out)
                }
                decoded.recycle()
                if (outFile.length() > 0L) {
                    return@runCatching RemoteDesktopStagedInputFile(
                        file = outFile,
                        displayName = jpegName,
                        mimeType = "image/jpeg",
                        deleteAfterUpload = true,
                    )
                }
                outFile.delete()
            }
        }

        val outFile = File(stageDir, "${UUID.randomUUID()}-$rawName")
        val copied = resolver.openInputStream(uri)?.use { input ->
            outFile.outputStream().buffered(64 * 1024).use { output ->
                input.copyTo(output, 64 * 1024)
            }
        } ?: 0L
        if (copied <= 0L) {
            outFile.delete()
            return@runCatching null
        }
        RemoteDesktopStagedInputFile(
            file = outFile,
            displayName = rawName,
            mimeType = rawMime,
            deleteAfterUpload = true,
        )
    }.getOrNull()
}

private suspend fun stageClipboardImageForRemoteDesktopInput(
    context: Context,
    isWindowsHost: Boolean,
): RemoteDesktopStagedInputFile? = withContext(Dispatchers.IO) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return@withContext null
    val clip = cm.primaryClip ?: return@withContext null
    for (i in 0 until clip.itemCount) {
        val uri = clip.getItemAt(i)?.uri ?: continue
        val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull().orEmpty()
        if (mime.isEmpty() || mime.startsWith("image/")) {
            val staged = stageUriForRemoteDesktopInput(context, uri, isWindowsHost)
            if (staged != null) return@withContext staged
        }
    }
    null
}

private class RemoteDesktopDirectImeView(context: Context) : View(context) {
    var onCommitText: ((String) -> Unit)? = null
    var onCommitImageUri: ((Uri) -> Unit)? = null
    var onSpecialKey: ((key: String, extraMods: List<RemoteDesktopModifier>) -> Unit)? = null
    var onComposingChanged: ((String) -> Unit)? = null
    var shouldInterceptAsciiShortcut: (() -> Boolean)? = null
    var onImeDismissRequested: (() -> Unit)? = null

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

    override fun onKeyPreIme(keyCode: Int, event: AndroidKeyEvent): Boolean {
        if (keyCode == AndroidKeyEvent.KEYCODE_BACK && event.action == AndroidKeyEvent.ACTION_UP) {
            resetComposing()
            if (hasFocus()) {
                clearFocus()
            }
            onImeDismissRequested?.invoke()
        }
        return super.onKeyPreIme(keyCode, event)
    }

    override fun onKeyDown(keyCode: Int, event: AndroidKeyEvent): Boolean {
        if (handleAndroidKeyDown(event)) return true
        return super.onKeyDown(keyCode, event)
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_FULLSCREEN or
            EditorInfo.IME_ACTION_NONE or
            EditorInfo.IME_FLAG_NO_ENTER_ACTION
        outAttrs.initialSelStart = 1
        outAttrs.initialSelEnd = 1
        EditorInfoCompat.setContentMimeTypes(outAttrs, arrayOf("image/*"))
        val baseConnection = object : BaseInputConnection(this, false) {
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
                val priorComposing = composingBuffer
                updateComposing("")
                val committed = text?.toString().orEmpty()
                if (committed.isNotEmpty()) {
                    val normalized = committed.replace("\r\n", "\n").replace('\r', '\n')
                    if (priorComposing.isNotEmpty() && '\n' !in priorComposing && normalized == "$priorComposing\n") {
                        onCommitText?.invoke(priorComposing)
                        onSpecialKey?.invoke("Enter", emptyList())
                    } else {
                        onCommitText?.invoke(committed)
                    }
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
                if (actionCode == EditorInfo.IME_ACTION_NONE) {
                    return false
                }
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
        return InputConnectionCompat.createWrapper(
            baseConnection,
            outAttrs,
            InputConnectionCompat.OnCommitContentListener { inputContentInfo, flags, _ ->
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1 &&
                    (flags and InputConnectionCompat.INPUT_CONTENT_GRANT_READ_URI_PERMISSION) != 0
                ) {
                    runCatching { inputContentInfo.requestPermission() }.onFailure { return@OnCommitContentListener false }
                }
                val contentUri = inputContentInfo.contentUri
                onCommitImageUri?.invoke(contentUri)
                true
            },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun RemoteDesktopScreen(
    state: RemoteState,
    controller: RemoteDesktopController?,
    onBack: () -> Unit,
    onFeedback: ((String) -> Unit)? = null,
    immersiveOpen: Boolean = true,
    onImmersiveOpenChange: ((Boolean) -> Unit)? = null,
    miniWindowOpen: Boolean = false,
    onMiniWindowOpenChange: ((Boolean) -> Unit)? = null,
    miniWindowContent: (@Composable () -> Unit)? = null,
    stageActiveVisible: Boolean = true,
    onSwitchToChat: (() -> Unit)? = null,
    sharedWorkspaceSheetContent: (
        @Composable (
            activeStageDocumentPath: String?,
            isStageContext: Boolean,
            fullScreen: Boolean,
            onToggleFullScreen: (Boolean) -> Unit,
            onClose: () -> Unit,
        ) -> Unit
    )? = null,
) {
    val ui by (controller?.uiState?.collectAsState() ?: remember { mutableStateOf(RemoteDesktopUiState()) })
    val remoteCursor by (controller?.cursorState?.collectAsState() ?: remember { mutableStateOf(null) })
    val jpegBitmap by (controller?.jpegFrame?.collectAsState() ?: remember { mutableStateOf(null) })

    val connected = state.e2eReady && (state.connection == RelayConnection.ONLINE || state.path == "lan" || state.path == "p2p")
    val supported = state.supportsRemoteDesktop
    val negotiating =
        state.connection == RelayConnection.CONNECTING ||
            state.connection == RelayConnection.RECONNECTING ||
            (state.e2eReady && !state.desktopCapabilitiesConfirmed && state.lastConfirmedRemoteDesktop != false)
    val hasMiniWindow = onMiniWindowOpenChange != null && miniWindowContent != null
    val palette = LocalOrbisPalette.current
    val context = LocalContext.current
    val view = LocalView.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val haptic = LocalHapticFeedback.current
    val focusManager = LocalFocusManager.current
    val softwareKeyboard = LocalSoftwareKeyboardController.current

    var settingsSheetOpen by remember { mutableStateOf(false) }
    var clipboardSheetOpen by remember { mutableStateOf(false) }
    var fileInputSheetOpen by remember { mutableStateOf(false) }
    var barcodeScannerSheetOpen by remember { mutableStateOf(false) }
    var signaturePadSheetOpen by remember { mutableStateOf(false) }
    var screenQrMultiSelect by remember { mutableStateOf<ScreenQrMultiSelectState?>(null) }
    var screenQrResult by remember { mutableStateOf<ScreenQrResultSheetState?>(null) }
    var screenQrScanning by remember { mutableStateOf(false) }
    var pendingCameraPeripheralAction by remember { mutableStateOf<String?>(null) }
    var stageSharedWorkspaceOpen by rememberSaveable { mutableStateOf(false) }
    var stageSharedWorkspaceFullScreen by rememberSaveable { mutableStateOf(false) }
    val canUseSharedWorkspace = connected && state.supportsSharedWorkspace && sharedWorkspaceSheetContent != null
    LaunchedEffect(canUseSharedWorkspace) {
        if (!canUseSharedWorkspace && stageSharedWorkspaceOpen) {
            stageSharedWorkspaceOpen = false
        }
    }
    var pendingFilePasteMode by remember { mutableStateOf("auto") }
    var gestureGuideOpen by remember { mutableStateOf(false) }
    val ioScope = rememberCoroutineScope()
    var miniEdgeDockSide by rememberSaveable { mutableIntStateOf(0) }
    var miniEdgePillYRatio by rememberSaveable { mutableFloatStateOf(0.42f) }
    var localImmersiveRequested by rememberSaveable { mutableStateOf(immersiveOpen) }
    var miniWindowHorizontalSide by rememberSaveable { mutableIntStateOf(1) }
    var hudVisible by remember { mutableStateOf(false) }
    var showImmersiveTelemetry by rememberSaveable { mutableStateOf(false) }
    var hudRailSide by rememberSaveable { mutableIntStateOf(1) }
    var hudRailYRatio by rememberSaveable { mutableFloatStateOf(0.50f) }
    var hudRailInteractionTick by remember { mutableIntStateOf(0) }
    var hudRailDimmed by remember { mutableStateOf(false) }
    var wheelModeLocked by remember { mutableStateOf(false) }
    var inputPanel by remember { mutableStateOf(RemoteDesktopInputPanel.None) }
    var quickTextMode by rememberSaveable { mutableStateOf(false) }
    var quickTextDraft by rememberSaveable { mutableStateOf("") }
    var imeRequested by remember { mutableStateOf(false) }
    var composingPreview by remember { mutableStateOf("") }
    var directImeView by remember { mutableStateOf<RemoteDesktopDirectImeView?>(null) }

    DisposableEffect(controller) {
        val boundController = controller
        onDispose {
            boundController?.releaseAllMouseButtons(sendWireEvents = true)
        }
    }
    var inlineBanner by remember { mutableStateOf<String?>(null) }
    var transientModeToast by remember { mutableStateOf<String?>(null) }
    val voiceController = remember(context) { RemoteDesktopVoiceController(context) }
    var voiceUndoReceipt by remember { mutableStateOf<RemoteDesktopVoiceUndoReceipt?>(null) }
    var voiceReceiptSeq by remember { mutableIntStateOf(0) }
    var voicePressTappedHandsFree by remember { mutableStateOf(false) }
    var voiceHoldBarOpen by rememberSaveable { mutableStateOf(false) }
    val voiceHoldPrefs = remember(context) {
        context.applicationContext.getSharedPreferences("orbis_voice_prefs", Context.MODE_PRIVATE)
    }
    var voiceHoldSide by rememberSaveable {
        mutableIntStateOf(
            voiceHoldPrefs.getInt("orbis.rd.voiceHoldSide", 1).let { if (it < 0) -1 else 1 },
        )
    }
    var voiceHoldBottomDp by rememberSaveable {
        mutableFloatStateOf(
            voiceHoldPrefs.getFloat("orbis.rd.voiceHoldBottomDp", 14f).coerceIn(0f, 220f),
        )
    }
    var voiceHoldFromThumbPad by remember { mutableStateOf(false) }
    val updateVoiceHoldSide: (Int) -> Unit = { next ->
        val normalized = if (next < 0) -1 else 1
        if (voiceHoldSide != normalized) {
            voiceHoldSide = normalized
            runCatching { voiceHoldPrefs.edit().putInt("orbis.rd.voiceHoldSide", normalized).apply() }
        }
    }
    val updateVoiceHoldBottomDp: (Float) -> Unit = { next ->
        val clamped = next.coerceIn(0f, 220f)
        voiceHoldBottomDp = clamped
        runCatching { voiceHoldPrefs.edit().putFloat("orbis.rd.voiceHoldBottomDp", clamped).apply() }
    }
    var handsFreeBackspaceEditingLiveBuffer by remember { mutableStateOf(false) }
    var miniEditBarOpen by rememberSaveable { mutableStateOf(false) }
    var miniEditBarOffsetXDp by rememberSaveable { mutableFloatStateOf(0f) }
    var miniEditBarOffsetYDp by rememberSaveable { mutableFloatStateOf(0f) }
    var foregroundResumeEpoch by remember { mutableIntStateOf(0) }

    DisposableEffect(voiceController) {
        onDispose {
            voiceController.destroy()
            controller?.setVoiceCaptureDucking(false)
        }
    }

    LaunchedEffect(voiceUndoReceipt, voiceReceiptSeq) {
        if (voiceUndoReceipt != null) {
            delay(3600L)
            voiceUndoReceipt = null
        }
    }

    LaunchedEffect(voiceController.errorKey) {
        val err = voiceController.errorKey ?: return@LaunchedEffect
        inlineBanner = L10n.tr(err)
        transientModeToast = L10n.tr(err)
        voiceController.clearError()
    }

    LaunchedEffect(miniWindowOpen) {
        if (miniWindowOpen) {
            miniEdgeDockSide = 0
        }
    }

    LaunchedEffect(transientModeToast) {
        if (transientModeToast != null) {
            delay(1600L)
            transientModeToast = null
        }
    }

    val systemImeVisible = WindowInsets.isImeVisible
    var hadSystemImeVisible by remember { mutableStateOf(false) }
    LaunchedEffect(systemImeVisible, miniWindowOpen, quickTextMode) {
        if (systemImeVisible) {
            if (!miniWindowOpen && (directImeView?.hasFocus() == true || (quickTextMode && inputPanel == RemoteDesktopInputPanel.SystemIme))) {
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
            if (inputPanel == RemoteDesktopInputPanel.SystemIme && !quickTextMode) {
                inputPanel = RemoteDesktopInputPanel.None
            }
        }
    }
    val imeActive = (!miniWindowOpen && systemImeVisible && (directImeView?.hasFocus() == true || (quickTextMode && inputPanel == RemoteDesktopInputPanel.SystemIme))) || imeRequested
    val panelOpen = inputPanel != RemoteDesktopInputPanel.None || imeActive

    val configuration = LocalConfiguration.current
    val isLandscape = configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
    val minScreenSideDp = minOf(configuration.screenWidthDp, configuration.screenHeightDp).coerceAtLeast(1)
    val maxScreenSideDp = maxOf(configuration.screenWidthDp, configuration.screenHeightDp)
    val isLargeScreenDevice = configuration.smallestScreenWidthDp >= 600 || minScreenSideDp >= 580
    val isSquareFoldable = isLargeScreenDevice && (maxScreenSideDp.toFloat() / minScreenSideDp.toFloat()) < 1.38f
    val isImmersive = if (onImmersiveOpenChange != null) immersiveOpen else localImmersiveRequested
    val setImmersive: (Boolean) -> Unit = { want ->
        localImmersiveRequested = want
        onImmersiveOpenChange?.invoke(want)
    }
    val hostActivity = remember(context) { context.findHostActivity() }

    var landscapeSettleTimedOut by remember { mutableStateOf(false) }
    LaunchedEffect(isImmersive, isLandscape, isLargeScreenDevice) {
        if (!isImmersive || isLandscape || isLargeScreenDevice) {
            landscapeSettleTimedOut = false
        } else {
            landscapeSettleTimedOut = false
            delay(240L)
            landscapeSettleTimedOut = true
        }
    }
    val waitingForLandscapeSettle = isImmersive &&
        !isLandscape &&
        !isLargeScreenDevice &&
        hostActivity?.isInMultiWindowMode != true &&
        !landscapeSettleTimedOut

    val dismissMiniWindowKeyboard: () -> Unit = {
        focusManager.clearFocus(force = true)
        softwareKeyboard?.hide()
        hostActivity?.window?.let { win ->
            WindowCompat.getInsetsController(win, view).hide(WindowInsetsCompat.Type.ime())
        }
    }

    LaunchedEffect(isImmersive, miniWindowOpen, miniEdgeDockSide) {
        if (!isImmersive) {
            if (miniEdgeDockSide != 0) miniEdgeDockSide = 0
            if (miniWindowOpen) {
                dismissMiniWindowKeyboard()
                onMiniWindowOpenChange?.invoke(false)
            }
        }
    }

    val toggleMiniWindow: () -> Unit = {
        if (hasMiniWindow && isImmersive) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            val nextOpen = !miniWindowOpen
            if (nextOpen) {
                miniEdgeDockSide = 0
                if (inputPanel != RemoteDesktopInputPanel.None || imeActive) {
                    inputPanel = RemoteDesktopInputPanel.None
                    imeRequested = false
                    hadSystemImeVisible = false
                    composingPreview = ""
                    focusManager.clearFocus(force = true)
                    directImeView?.hideKeyboard(hostActivity)
                }
            } else {
                dismissMiniWindowKeyboard()
            }
            onMiniWindowOpenChange?.invoke(nextOpen)
        }
    }

    val isStageActive = ui.isStageModeActive
    val prefersStageOrientation = ui.prefersStageOrientation
    LaunchedEffect(hostActivity, isImmersive, isLargeScreenDevice, isSquareFoldable, isStageActive, prefersStageOrientation, stageActiveVisible) {
        if (!stageActiveVisible || isStageActive || prefersStageOrientation) {
            hostActivity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        } else if (isImmersive) {
            // Unfolded ~1:1 square foldables enter edge-to-edge fullscreen in the user's current grip
            // without an awkward forced 90° spin; phones and 16:10 widescreen tablets rotate to landscape.
            hostActivity?.requestedOrientation = if (isSquareFoldable) {
                ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            } else {
                ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            }
        } else {
            // Landscape tablets & foldables stay in natural orientation when exiting fullscreen;
            // candybar phones return cleanly to portrait.
            hostActivity?.requestedOrientation = if (isLargeScreenDevice) {
                ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            } else {
                ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            }
        }
    }

    // Always use SOFT_INPUT_ADJUST_RESIZE so WindowInsets.ime reports accurate live keyboard bounds
    // on HyperOS / OneUI / ColorOS / Android 14+ for both the floating Remote Desktop input strip and
    // the floating mini-window, without ever squishing the edge-to-edge desktop video stage.
    DisposableEffect(hostActivity) {
        val window = hostActivity?.window
        val previousSoftInputMode = window?.attributes?.softInputMode
        window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        onDispose {
            if (window != null && previousSoftInputMode != null && hostActivity?.isChangingConfigurations != true) {
                window.setSoftInputMode(previousSoftInputMode)
            }
            if (hostActivity != null && !hostActivity.isChangingConfigurations) {
                hostActivity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            }
        }
    }

    LaunchedEffect(
        isImmersive,
        hudVisible,
        panelOpen,
        settingsSheetOpen,
        clipboardSheetOpen,
        fileInputSheetOpen,
        stageSharedWorkspaceOpen,
        gestureGuideOpen,
    ) {
        if (isImmersive &&
            hudVisible &&
            !panelOpen &&
            !settingsSheetOpen &&
            !clipboardSheetOpen &&
            !fileInputSheetOpen &&
            !stageSharedWorkspaceOpen &&
            !gestureGuideOpen
        ) {
            delay(6000L)
            hudVisible = false
        }
    }

    LaunchedEffect(isImmersive, hudRailInteractionTick, hudVisible, panelOpen) {
        if (isImmersive && !hudVisible && !panelOpen) {
            hudRailDimmed = false
            delay(3500L)
            hudRailDimmed = true
        } else {
            hudRailDimmed = false
        }
    }

    val isWindowsHost = ui.hostState?.platform == "win32"

    val dispatchUrisToRemoteInput: (List<Uri>, String) -> Unit = { uris, pasteMode ->
        if (uris.isNotEmpty() && controller != null) {
            ioScope.launch {
                val staged = uris.take(16).mapNotNull { uri ->
                    stageUriForRemoteDesktopInput(context, uri, isWindowsHost)
                }
                if (staged.isEmpty()) {
                    inlineBanner = L10n.tr("无法读取所选文件")
                    return@launch
                }
                // System PhotoPicker / DocumentsUI pauses & stops MainActivity while open; wait for
                // Activity resume and RemoteDesktop session re-establishment before streaming chunks.
                val resumeDeadline = System.currentTimeMillis() + 12_000L
                while (System.currentTimeMillis() < resumeDeadline) {
                    if (lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                        controller.onScreenStarted()
                    }
                    val snap = controller.uiState.value
                    if (snap.userRequestedViewOnly || snap.hostState?.policy?.allowInput == false) {
                        break
                    }
                    if (snap.sessionId != null && snap.controlEnabled &&
                        (snap.streaming || snap.hostState?.activeSessionId == snap.sessionId)
                    ) {
                        break
                    }
                    delay(120L)
                }
                controller.sendFilesToRemoteInput(staged, pasteMode = pasteMode) { res ->
                    res.onSuccess { paths ->
                        inlineBanner = null
                        val msg = when {
                            !controller.lastFileInputPasted && pasteMode != "clipboard_only" -> L10n.tr("已写入电脑剪贴板")
                            pasteMode == "path_text" -> L10n.tr("已输入文件路径到电脑")
                            paths.size > 1 -> L10n.tr("已输入 {0} 个文件到电脑", paths.size)
                            else -> L10n.tr("已输入到电脑")
                        }
                        transientModeToast = msg
                        onFeedback?.invoke(msg)
                    }.onFailure { err ->
                        inlineBanner = err.message ?: L10n.tr("文件输入失败")
                    }
                }
            }
        }
    }

    val photoInputLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickMultipleVisualMedia(16),
    ) { uris ->
        if (uris.isNotEmpty()) {
            dispatchUrisToRemoteInput(uris, pendingFilePasteMode)
        }
    }

    val fileInputLauncher = rememberLauncherForActivityResult(
        contract = LocalDocumentsPicker(),
    ) { uris ->
        if (uris.isNotEmpty()) {
            dispatchUrisToRemoteInput(uris, pendingFilePasteMode)
        }
    }

    var pendingCameraPhotoUri by remember { mutableStateOf<Uri?>(null) }
    val cameraCaptureLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.TakePicture(),
    ) { taken ->
        val captured = pendingCameraPhotoUri
        pendingCameraPhotoUri = null
        if (taken && captured != null) {
            dispatchUrisToRemoteInput(listOf(captured), "auto")
        }
    }
    val launchCameraPhotoCapture: () -> Unit = {
        runCatching {
            val dir = File(context.cacheDir, "shared").apply { mkdirs() }
            val file = File(dir, "camera_${System.currentTimeMillis()}.jpg")
            FileProvider.getUriForFile(context, "${context.packageName}.downloaded-files", file)
        }.onSuccess { uri ->
            pendingCameraPhotoUri = uri
            cameraCaptureLauncher.launch(uri)
        }.onFailure { err ->
            inlineBanner = err.message ?: L10n.tr("无法启动相机")
        }
    }
    val cameraPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            launchCameraPhotoCapture()
        } else {
            val msg = L10n.tr("请在系统设置中允许相机权限")
            inlineBanner = msg
            transientModeToast = msg
        }
    }
    val triggerCameraPhotoUpload: () -> Unit = {
        if (context.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            launchCameraPhotoCapture()
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    val selectInputPanel: (RemoteDesktopInputPanel) -> Unit = { target ->
        if (ui.controlEnabled || target == RemoteDesktopInputPanel.None) {
            if (target != RemoteDesktopInputPanel.None) {
                miniEditBarOpen = false
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                if (isImmersive && !settingsSheetOpen && !clipboardSheetOpen && !gestureGuideOpen) {
                    hudVisible = false
                }
            }
            if (target == RemoteDesktopInputPanel.SystemIme) {
                inputPanel = RemoteDesktopInputPanel.SystemIme
                imeRequested = true
                if (!quickTextMode) {
                    focusManager.clearFocus(force = true)
                    directImeView?.showKeyboard(hostActivity)
                }
            } else {
                // Switch panel state FIRST so the delayed systemImeVisible=false callback
                // never wipes out PcKeyboard/Shortcuts when leaving SystemIme.
                inputPanel = target
                imeRequested = false
                hadSystemImeVisible = false
                composingPreview = ""
                focusManager.clearFocus(force = true)
                softwareKeyboard?.hide()
                directImeView?.hideKeyboard(hostActivity)
            }
        }
    }

    val toggleQuickTextMode: () -> Unit = {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        val next = !quickTextMode
        quickTextMode = next
        if (inputPanel != RemoteDesktopInputPanel.SystemIme) {
            inputPanel = RemoteDesktopInputPanel.SystemIme
        }
        if (next) {
            composingPreview = ""
            directImeView?.resetComposing()
            directImeView?.clearFocus()
            imeRequested = true
        } else {
            focusManager.clearFocus(force = true)
            imeRequested = true
            directImeView?.showKeyboard(hostActivity)
        }
    }

    val sendQuickTextDraft: (Boolean) -> Unit = { pressEnter ->
        val text = quickTextDraft
        if (text.isNotEmpty() || pressEnter) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            if (text.isNotEmpty()) {
                controller?.handleDirectKeyboardText(text)
                quickTextDraft = ""
            }
            if (pressEnter) {
                controller?.sendKeyPress("Enter", emptyList(), consumeSticky = true)
            }
        }
    }

    val toggleImmersive: () -> Unit = {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (isImmersive) {
            miniEdgeDockSide = 0
            if (miniWindowOpen) {
                dismissMiniWindowKeyboard()
            }
            hudVisible = true
            setImmersive(false)
        } else {
            hudVisible = false
            setImmersive(true)
        }
    }

    val openQuickTextWithDraft: (String, Boolean) -> Unit = { incoming, replaceExisting ->
        miniEditBarOpen = false
        val nextDraft = if (replaceExisting || quickTextDraft.isBlank()) {
            incoming
        } else {
            val sep = if (quickTextDraft.endsWith("\n") || quickTextDraft.endsWith(" ")) "" else " "
            quickTextDraft + sep + incoming
        }
        quickTextDraft = nextDraft
        quickTextMode = true
        inputPanel = RemoteDesktopInputPanel.SystemIme
        composingPreview = ""
        directImeView?.resetComposing()
        directImeView?.clearFocus()
        imeRequested = true
    }

    val handleVoiceCommit: (String, RemoteDesktopVoiceCommitIntent) -> Unit = { text, intent ->
        if (ui.controlEnabled && text.isNotEmpty()) {
            when (intent) {
                RemoteDesktopVoiceCommitIntent.Inject -> {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    if (ui.isStageModeActive) {
                        controller?.commitStageText(text)
                    } else {
                        controller?.handleDirectKeyboardText(text)
                    }
                    voiceUndoReceipt = null
                }
                RemoteDesktopVoiceCommitIntent.InjectAndEnter -> {
                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    if (ui.isStageModeActive) {
                        controller?.commitStageText(text)
                    } else {
                        controller?.handleDirectKeyboardText(text)
                    }
                    controller?.sendKeyPress("Enter", emptyList(), consumeSticky = true)
                    voiceUndoReceipt = null
                }
                RemoteDesktopVoiceCommitIntent.StageInQuickText -> {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    voiceUndoReceipt = null
                    openQuickTextWithDraft(text, false)
                }
                RemoteDesktopVoiceCommitIntent.Cancel -> Unit
            }
        }
    }

    val startVoiceSession: (RemoteDesktopVoiceCaptureMode) -> Unit = { mode ->
        voiceUndoReceipt = null
        inlineBanner = null
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        val wsContext = state.selectedRuntimeId?.let { state.voiceWorkspaceContexts[it] }
            ?: state.aggregateVoiceWorkspaceContext
        val extraHints = buildList {
            state.runtimes.values.forEach { rt ->
                if (rt.cwd.isNotBlank()) add(rt.cwd)
            }
            state.workingBranches.values.forEach { wb ->
                wb.branch?.takeIf(String::isNotBlank)?.let(::add)
            }
        }
        voiceController.start(
            mode = mode,
            workspaceContext = wsContext,
            extraHints = extraHints,
            onAudioDuckingChanged = { active -> controller?.setVoiceCaptureDucking(active) },
            onCommit = handleVoiceCommit,
        )
    }

    val voicePermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            if (ui.controlEnabled && connected && supported && !isStageActive) {
                voiceHoldBarOpen = true
            }
        } else {
            val msg = L10n.tr("请在系统设置中允许麦克风权限")
            inlineBanner = msg
            transientModeToast = msg
        }
    }

    val virtualMicPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            if (ui.controlEnabled && connected && supported) {
                val ok = controller?.setMicEnabled(true) == true
                if (ok) {
                    val dev = ui.micDeviceName
                    val msg = if (!dev.isNullOrBlank()) {
                        L10n.tr("手机已作为电脑麦克风（{0}）", dev)
                    } else {
                        L10n.tr("手机已作为电脑麦克风")
                    }
                    transientModeToast = msg
                    onFeedback?.invoke(msg)
                } else {
                    ui.clipboardNotice?.takeIf { it.isNotBlank() }?.let { err ->
                        inlineBanner = err
                        transientModeToast = err
                    }
                }
            }
        } else {
            val msg = L10n.tr("请在系统设置中允许麦克风权限")
            inlineBanner = msg
            transientModeToast = msg
        }
    }

    val toggleVirtualMic: () -> Unit = {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (ui.micEnabled) {
            controller?.setMicEnabled(false)
            val msg = L10n.tr("已关闭电脑麦克风")
            transientModeToast = msg
        } else if (!connected || !supported) {
            val msg = L10n.tr("电脑尚未连接")
            transientModeToast = msg
        } else if (!ui.controlEnabled) {
            val msg = L10n.tr("仅查看模式下无法开启电脑麦克风")
            inlineBanner = msg
            transientModeToast = msg
        } else if (ui.hostState?.micSupported == false) {
            controller?.setMicEnabled(true)
            ui.clipboardNotice?.takeIf { it.isNotBlank() }?.let { err ->
                inlineBanner = err
                transientModeToast = err
            }
        } else if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            virtualMicPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        } else {
            val ok = controller?.setMicEnabled(true) == true
            if (ok) {
                val dev = ui.micDeviceName
                val msg = if (!dev.isNullOrBlank()) {
                    L10n.tr("手机已作为电脑麦克风（{0}）", dev)
                } else {
                    L10n.tr("手机已作为电脑麦克风")
                }
                transientModeToast = msg
            } else {
                ui.clipboardNotice?.takeIf { it.isNotBlank() }?.let { err ->
                    inlineBanner = err
                    transientModeToast = err
                }
            }
        }
    }

    val peripheralCameraPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val action = pendingCameraPeripheralAction
        pendingCameraPeripheralAction = null
        if (!granted) {
            val msg = L10n.tr("请在系统设置中允许相机权限")
            inlineBanner = msg
            transientModeToast = msg
            return@rememberLauncherForActivityResult
        }
        when (action) {
            "stream" -> {
                if (controller?.setCameraEnabled(true) == true) {
                    transientModeToast = L10n.tr("手机已作为电脑摄像头")
                }
            }
            "barcode" -> {
                barcodeScannerSheetOpen = true
            }
        }
    }

    val toggleVirtualCamera: () -> Unit = {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (ui.cameraEnabled) {
            controller?.setCameraEnabled(false)
            transientModeToast = L10n.tr("已关闭手机摄像头")
        } else if (!connected || !supported) {
            transientModeToast = L10n.tr("电脑尚未连接")
        } else if (!ui.controlEnabled) {
            val msg = L10n.tr("仅查看模式下无法开启手机摄像头")
            inlineBanner = msg
            transientModeToast = msg
        } else if (context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            pendingCameraPeripheralAction = "stream"
            peripheralCameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        } else if (controller?.setCameraEnabled(true) == true) {
            transientModeToast = L10n.tr("手机已作为电脑摄像头")
        }
    }

    val switchCameraFacing: () -> Unit = {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        controller?.switchCameraFacing()
        transientModeToast = if (ui.cameraFacing == "front") {
            L10n.tr("已切换至后置摄像头")
        } else {
            L10n.tr("已切换至前置摄像头")
        }
    }

    val triggerScreenQrScan: () -> Unit = {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (!screenQrScanning) {
            val captured = controller?.captureVisibleViewportBitmap()
            if (captured == null) {
                val msg = L10n.tr("当前尚无远程画面")
                transientModeToast = msg
                onFeedback?.invoke(msg)
            } else {
                screenQrScanning = true
                ioScope.launch {
                    val outcome = try {
                        ScreenQrRecognizer.scan(captured)
                    } finally {
                        screenQrScanning = false
                    }
                    when (outcome) {
                        is ScreenQrScanOutcome.Single -> {
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            screenQrResult = ScreenQrResultSheetState(
                                selectedItem = outcome.item,
                                fallbackPaddedBitmap = null,
                                viewportBitmap = captured,
                                allItems = listOf(outcome.item),
                            )
                        }
                        is ScreenQrScanOutcome.Multiple -> {
                            screenQrMultiSelect = ScreenQrMultiSelectState(
                                viewportBitmap = outcome.viewportBitmap,
                                items = outcome.items,
                            )
                        }
                        is ScreenQrScanOutcome.Fallback -> {
                            screenQrResult = ScreenQrResultSheetState(
                                selectedItem = null,
                                fallbackPaddedBitmap = outcome.paddedBitmap,
                                viewportBitmap = outcome.viewportBitmap,
                                allItems = emptyList(),
                            )
                        }
                    }
                }
            }
        }
    }

    val openBarcodeScanner: () -> Unit = {
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        if (!ui.controlEnabled) {
            transientModeToast = L10n.tr("仅查看模式下无法使用扫码输入")
        } else if (context.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            pendingCameraPeripheralAction = "barcode"
            peripheralCameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        } else {
            if (ui.cameraEnabled) {
                controller?.setCameraEnabled(false)
            }
            barcodeScannerSheetOpen = true
        }
    }

    val buildStageVoiceGestureCallbacks: (RemoteDesktopVoiceAnchor) -> RemoteDesktopVoiceGestureCallbacks = { anchor ->
        RemoteDesktopVoiceGestureCallbacks(
            onPressStart = {
                if (ui.controlEnabled && connected && supported && !voiceController.isActive) {
                    voiceHoldFromThumbPad = false
                    voicePressTappedHandsFree = false
                    if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                        voicePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                    } else {
                        startVoiceSession(RemoteDesktopVoiceCaptureMode.Hold)
                    }
                }
            },
            onPressDrag = { dxDp, dyDp ->
                if (voiceController.updateHoldDrag(dxDp, dyDp, anchor)) {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                }
            },
            onPressRelease = { _, _, dxDp, dyDp ->
                if (voiceController.isActive && voiceController.captureMode == RemoteDesktopVoiceCaptureMode.Hold) {
                    val resolved = resolveRemoteDesktopVoiceHoldIntent(dxDp, dyDp, anchor)
                    voiceController.finish(resolved)
                }
            },
            onPressCancel = {
                if (voiceController.isActive && voiceController.captureMode == RemoteDesktopVoiceCaptureMode.Hold) {
                    voiceController.cancel()
                }
            },
        )
    }

    val holdPedalCallbacks = OrbisVoiceGestureCallbacks(
        onPressStart = {
            hudRailInteractionTick++
            if (ui.controlEnabled && connected && supported && !voiceController.isActive) {
                voiceHoldFromThumbPad = true
                if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    voicePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                } else {
                    startVoiceSession(RemoteDesktopVoiceCaptureMode.Hold)
                }
            }
        },
        onPressDrag = { dxDp, dyDp ->
            hudRailInteractionTick++
            if (voiceController.updateHoldBarDrag(dxDp, dyDp, dockSide = voiceHoldSide)) {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            }
        },
        onPressRelease = { _, _, _, _ ->
            hudRailInteractionTick++
            if (voiceController.isActive && voiceController.captureMode == RemoteDesktopVoiceCaptureMode.Hold) {
                voiceController.finish(voiceController.holdIntent)
            }
        },
        onPressCancel = {
            if (voiceController.isActive && voiceController.captureMode == RemoteDesktopVoiceCaptureMode.Hold) {
                voiceController.cancel()
            }
        },
    )

    val buildVoiceGestureCallbacks: (RemoteDesktopVoiceAnchor) -> RemoteDesktopVoiceGestureCallbacks = { anchor ->
        RemoteDesktopVoiceGestureCallbacks(
            onPressStart = {
                hudRailInteractionTick++
                if (ui.controlEnabled && connected && supported) {
                    voiceHoldFromThumbPad = false
                    if (voiceController.isActive) {
                        voicePressTappedHandsFree = voiceController.captureMode == RemoteDesktopVoiceCaptureMode.HandsFree &&
                            voiceController.phase == VoiceCapturePhase.Listening
                    } else if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                        voicePressTappedHandsFree = false
                        if (anchor == RemoteDesktopVoiceAnchor.LeftEdge) updateVoiceHoldSide(-1)
                        else if (anchor == RemoteDesktopVoiceAnchor.RightEdge) updateVoiceHoldSide(1)
                        voicePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                    } else {
                        voicePressTappedHandsFree = false
                        startVoiceSession(RemoteDesktopVoiceCaptureMode.Hold)
                    }
                }
            },
            onPressDrag = { dxDp, dyDp ->
                hudRailInteractionTick++
                if (!voicePressTappedHandsFree && voiceController.updateHoldDrag(dxDp, dyDp, anchor)) {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                }
            },
            onPressRelease = { elapsedMs, maxDistDp, dxDp, dyDp ->
                hudRailInteractionTick++
                if (voicePressTappedHandsFree) {
                    voicePressTappedHandsFree = false
                    if (maxDistDp < 24f) {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        voiceController.finish(RemoteDesktopVoiceCommitIntent.Inject)
                    }
                } else if (voiceController.isActive && voiceController.captureMode == RemoteDesktopVoiceCaptureMode.Hold) {
                    if (shouldPromoteRemoteDesktopVoiceTapToHandsFree(elapsedMs, maxDistDp) &&
                        voiceController.liveDisplayText.isBlank()
                    ) {
                        // Tapping [🎤] opens the edge-docked thumb Hold-to-Talk pad on the same
                        // side the thumb just tapped from (never stuck in the unreachable bottom-center!).
                        voiceController.cancel()
                        val nextOpen = !voiceHoldBarOpen
                        if (nextOpen) {
                            when (anchor) {
                                RemoteDesktopVoiceAnchor.LeftEdge -> updateVoiceHoldSide(-1)
                                RemoteDesktopVoiceAnchor.RightEdge -> updateVoiceHoldSide(1)
                                else -> {}
                            }
                            if (isImmersive && hudRailYRatio > 0.64f) {
                                hudRailYRatio = 0.42f
                            }
                        }
                        voiceHoldBarOpen = nextOpen
                    } else {
                        val resolved = resolveRemoteDesktopVoiceHoldIntent(dxDp, dyDp, anchor)
                        voiceController.finish(resolved)
                    }
                }
            },
            onPressCancel = {
                voicePressTappedHandsFree = false
                if (voiceController.isActive && voiceController.captureMode == RemoteDesktopVoiceCaptureMode.Hold) {
                    voiceController.cancel()
                }
            },
        )
    }

    val toggleMiniEditBar: () -> Unit = {
        if (ui.controlEnabled && connected && supported) {
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            val nextOpen = !miniEditBarOpen
            if (nextOpen && panelOpen) {
                selectInputPanel(RemoteDesktopInputPanel.None)
            }
            miniEditBarOpen = nextOpen
        }
    }

    val handleHandsFreeBackspaceStart: () -> Unit = {
        handsFreeBackspaceEditingLiveBuffer = voiceController.liveDisplayText.isNotEmpty()
    }

    val handleHandsFreeBackspaceStep: () -> Unit = {
        if (ui.controlEnabled) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            if (handsFreeBackspaceEditingLiveBuffer) {
                voiceController.backspaceLiveTranscript()
            } else {
                controller?.sendKeyPress("Backspace", emptyList(), consumeSticky = true)
            }
        }
    }

    val handleReceiptBackspaceStep: () -> Unit = {
        if (ui.controlEnabled) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            controller?.sendKeyPress("Backspace", emptyList(), consumeSticky = true)
            voiceUndoReceipt = voiceUndoReceipt?.applyingManualBackspace()
            voiceReceiptSeq++
        }
    }

    val handleReceiptBackspaceRelease: () -> Unit = {
        if (voiceUndoReceipt != null) {
            voiceReceiptSeq++
        }
    }

    val leaveRemoteDesktop: () -> Unit = {
        voiceController.cancel()
        controller?.setVoiceCaptureDucking(false)
        voiceUndoReceipt = null
        voiceHoldBarOpen = false
        miniEditBarOpen = false
        dismissMiniWindowKeyboard()
        inputPanel = RemoteDesktopInputPanel.None
        directImeView?.hideKeyboard(hostActivity)
        hostActivity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        onBack()
    }

    BackHandler(enabled = stageActiveVisible && !isStageActive && !miniWindowOpen && (miniEditBarOpen || isImmersive || (inputPanel != RemoteDesktopInputPanel.None && !systemImeVisible))) {
        if (inputPanel != RemoteDesktopInputPanel.None && !systemImeVisible) {
            selectInputPanel(RemoteDesktopInputPanel.None)
        } else if (miniEditBarOpen) {
            miniEditBarOpen = false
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

    LaunchedEffect(ui.stageNotice, isStageActive) {
        if (isStageActive) return@LaunchedEffect
        val notice = ui.stageNotice ?: return@LaunchedEffect
        inlineBanner = notice
        transientModeToast = notice
        onFeedback?.invoke(notice)
        controller?.clearStageNotice()
    }

    LaunchedEffect(ui.lastAutoSyncedClipboardSeq) {
        val text = ui.lastAutoSyncedClipboardText
        if (ui.lastAutoSyncedClipboardSeq > 0L && !text.isNullOrEmpty() && ui.clipboardSyncEnabled) {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("Orbis", text))
            val msg = L10n.tr("已复制到手机剪贴板")
            transientModeToast = msg
            onFeedback?.invoke(msg)
        }
    }

    LaunchedEffect(ui.controlEnabled) {
        if (!ui.controlEnabled) {
            voiceController.cancel()
            controller?.setVoiceCaptureDucking(false)
            voiceUndoReceipt = null
            miniEditBarOpen = false
            wheelModeLocked = false
            inputPanel = RemoteDesktopInputPanel.None
            imeRequested = false
            composingPreview = ""
            directImeView?.hideKeyboard(hostActivity)
        }
    }

    val currentConnected by rememberUpdatedState(connected)
    val currentSupported by rememberUpdatedState(supported)

    val hostView = LocalView.current
    val applyImmersiveWindowState: () -> Unit = {
        val window = hostActivity?.window
        val defaultDecorFits = Build.VERSION.SDK_INT < 35
        if (window != null) {
            val insetsController = WindowCompat.getInsetsController(window, hostView)
            val hideSystemBars = stageActiveVisible && (
                (isStageActive && isLandscape) || (!isStageActive && isImmersive)
                )
            if (hideSystemBars) {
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
    }
    val currentApplyImmersiveWindowState by rememberUpdatedState(applyImmersiveWindowState)
    val currentIsImmersive by rememberUpdatedState(isImmersive)
    val currentIsStageActive by rememberUpdatedState(isStageActive)
    val currentStageActiveVisible by rememberUpdatedState(stageActiveVisible)
    val currentIsLargeScreenDevice by rememberUpdatedState(isLargeScreenDevice)
    val currentIsSquareFoldable by rememberUpdatedState(isSquareFoldable)

    // Lifecycle safety: immediately stop stream on background / screen lock, resume cleanly on foreground,
    // and reset pointer/immersive state so fullscreen pinch-to-zoom never wedges after background -> foreground.
    DisposableEffect(lifecycleOwner, controller, hostActivity) {
        val activeController = controller
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> {
                    foregroundResumeEpoch += 1
                    if (currentStageActiveVisible || activeController?.isBackgroundSuspended() == true) {
                        activeController?.onScreenStarted(allowAutoStart = currentStageActiveVisible)
                    }
                }
                Lifecycle.Event.ON_RESUME -> {
                    if (!currentStageActiveVisible || currentIsStageActive) {
                        hostActivity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                    } else if (currentIsImmersive) {
                        hostActivity?.requestedOrientation = if (currentIsSquareFoldable) {
                            ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                        } else {
                            ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                        }
                    } else {
                        hostActivity?.requestedOrientation = if (currentIsLargeScreenDevice) {
                            ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                        } else {
                            ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                        }
                    }
                    currentApplyImmersiveWindowState()
                }
                Lifecycle.Event.ON_STOP -> {
                    if (hostActivity?.isChangingConfigurations != true) {
                        wheelModeLocked = false
                        voiceController.cancel()
                        activeController?.setVoiceCaptureDucking(false)
                        activeController?.onScreenBackgrounded(BACKGROUND_CONNECTION_GRACE_MS)
                    }
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            if (hostActivity?.isChangingConfigurations != true) {
                activeController?.onScreenExited()
            }
        }
    }

    // Keep screen awake while actively viewing remote desktop.
    DisposableEffect(view, ui.streaming) {
        val prevKeepScreenOn = view.keepScreenOn
        if (ui.streaming) view.keepScreenOn = true
        onDispose { view.keepScreenOn = prevKeepScreenOn }
    }

    LaunchedEffect(connected, supported, controller, foregroundResumeEpoch, ui.sessionId, ui.endedReason, stageActiveVisible) {
        if (stageActiveVisible && connected && supported && lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            if (ui.sessionId == null && ui.endedReason == null) {
                controller?.onConnectionReady()
            }
        }
    }

    val hostState = ui.hostState
    val displays = hostState?.displays.orEmpty()
    val activeDisplay = ui.activeDisplay
    val isMacHost = hostState?.platform == "darwin"

    val pathLabel = resolveRemoteDesktopPathLabel(
        isUdpTransport = ui.isUdpTransport,
        udpPeerIsLan = ui.udpPeerIsLan,
        devicePath = state.path,
    )
    val badgeText = if (ui.streaming || ui.connecting) {
        "$pathLabel ${ui.effectiveCodecLabel}"
    } else {
        pathLabel
    }

    DisposableEffect(hostActivity, hostView, isImmersive, isStageActive, isLandscape, stageActiveVisible) {
        val window = hostActivity?.window
        val defaultDecorFits = Build.VERSION.SDK_INT < 35
        val prevCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && window != null) {
            window.attributes.layoutInDisplayCutoutMode
        } else {
            0
        }
        applyImmersiveWindowState()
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
    if (ui.controlEnabled && connected && supported && !isStageActive) {
        val handleImmediateImeDismiss: () -> Unit = {
            hadSystemImeVisible = false
            imeRequested = false
            composingPreview = ""
            if (inputPanel == RemoteDesktopInputPanel.SystemIme) {
                inputPanel = RemoteDesktopInputPanel.None
            }
        }
        AndroidView(
            modifier = Modifier
                .size(1.dp)
                .graphicsLayer { alpha = 0.01f }
                .testTag("remote-desktop-direct-ime-proxy"),
            factory = { ctx ->
                RemoteDesktopDirectImeView(ctx).also { v ->
                    v.onCommitText = { text -> currentControllerForIme?.handleDirectKeyboardText(text) }
                    v.onCommitImageUri = { uri -> dispatchUrisToRemoteInput(listOf(uri), "auto") }
                    v.onSpecialKey = { key, extraMods -> currentControllerForIme?.sendKeyPress(key, extraMods, consumeSticky = true) }
                    v.onComposingChanged = { composing -> composingPreview = composing }
                    v.shouldInterceptAsciiShortcut = {
                        currentControllerForIme?.uiState?.value?.stickyModifiers?.any { it != RemoteDesktopModifier.Shift } == true
                    }
                    v.onImeDismissRequested = handleImmediateImeDismiss
                    directImeView = v
                }
            },
            update = { v ->
                v.onCommitText = { text -> currentControllerForIme?.handleDirectKeyboardText(text) }
                v.onCommitImageUri = { uri -> dispatchUrisToRemoteInput(listOf(uri), "auto") }
                v.onSpecialKey = { key, extraMods -> currentControllerForIme?.sendKeyPress(key, extraMods, consumeSticky = true) }
                v.onComposingChanged = { composing -> composingPreview = composing }
                v.shouldInterceptAsciiShortcut = {
                    currentControllerForIme?.uiState?.value?.stickyModifiers?.any { it != RemoteDesktopModifier.Shift } == true
                }
                v.onImeDismissRequested = handleImmediateImeDismiss
                directImeView = v
            },
            onRelease = { v ->
                v.hideKeyboard(hostActivity)
                if (directImeView === v) directImeView = null
            },
        )
    }

    PhoneCameraUplinkEffect(
        enabled = ui.cameraEnabled && connected && supported && !barcodeScannerSheetOpen,
        facing = ui.cameraFacing,
        onH264Frame = { annexB, isKey, w, h, rot, facing ->
            controller?.sendCameraH264Frame(annexB, isKey, w, h, rot, facing)
        },
        onError = { msg ->
            controller?.setCameraEnabled(false)
            inlineBanner = msg
            transientModeToast = msg
        },
    )

    if (barcodeScannerSheetOpen) {
        PhoneBarcodeScannerSheet(
            onTypeToCursor = { scanned ->
                controller?.sendUnicodeText(scanned)
                val msg = L10n.tr("已输入扫码结果到电脑")
                transientModeToast = msg
                onFeedback?.invoke(msg)
            },
            onCopyToComputerClipboard = { scanned ->
                controller?.writeRemoteClipboard(scanned) { res ->
                    res.onSuccess {
                        val msg = L10n.tr("已写入电脑剪贴板")
                        transientModeToast = msg
                        onFeedback?.invoke(msg)
                    }.onFailure { err ->
                        inlineBanner = err.message ?: L10n.tr("写入电脑剪贴板失败")
                    }
                }
            },
            onDismiss = { barcodeScannerSheetOpen = false },
        )
    }

    if (signaturePadSheetOpen) {
        PhoneSignaturePadSheet(
            onSendSignatureUri = { uri ->
                dispatchUrisToRemoteInput(listOf(uri), "auto")
            },
            onDismiss = { signaturePadSheetOpen = false },
        )
    }

    screenQrMultiSelect?.let { multiState ->
        ScreenQrMultiSelectDialog(
            state = multiState,
            onSelect = { picked ->
                screenQrMultiSelect = null
                screenQrResult = ScreenQrResultSheetState(
                    selectedItem = picked,
                    fallbackPaddedBitmap = null,
                    viewportBitmap = multiState.viewportBitmap,
                    allItems = multiState.items,
                )
            },
            onDismiss = { screenQrMultiSelect = null },
        )
    }

    screenQrResult?.let { resState ->
        ScreenQrResultBottomSheet(
            state = resState,
            onReselect = if (resState.allItems.size > 1) {
                {
                    val vp = resState.viewportBitmap
                    val all = resState.allItems
                    screenQrResult = null
                    screenQrMultiSelect = ScreenQrMultiSelectState(
                        viewportBitmap = vp,
                        items = all,
                    )
                }
            } else {
                null
            },
            onFeedback = { msg ->
                transientModeToast = msg
                onFeedback?.invoke(msg)
            },
            onDismiss = { screenQrResult = null },
        )
    }

    if (isStageActive) {
        StageWorkspace(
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
            onDisconnect = leaveRemoteDesktop,
            onOpenClipboard = { clipboardSheetOpen = true },
            onOpenFileInput = { fileInputSheetOpen = true },
            supportsSharedWorkspace = canUseSharedWorkspace,
            sharedWorkspaceOpen = stageSharedWorkspaceOpen,
            onOpenSharedWorkspace = if (canUseSharedWorkspace) {
                {
                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    stageSharedWorkspaceFullScreen = false
                    stageSharedWorkspaceOpen = true
                }
            } else {
                null
            },
            voiceActive = voiceController.isActive,
            voiceLiveText = voiceController.liveDisplayText,
            voiceHoldCancelArmed = voiceController.isActive && voiceController.holdIntent == RemoteDesktopVoiceCommitIntent.Cancel,
            voiceFinalizing = voiceController.isActive && voiceController.phase == VoiceCapturePhase.Finishing,
            onBuildVoiceCallbacks = buildStageVoiceGestureCallbacks,
            onCancelVoice = {
                voiceController.cancel()
                controller?.setVoiceCaptureDucking(false)
            },
            onToggleVirtualMic = toggleVirtualMic,
            onToggleVirtualCamera = toggleVirtualCamera,
            onSwitchCameraFacing = switchCameraFacing,
            onOpenBarcodeScanner = openBarcodeScanner,
            onOpenSignaturePad = {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                signaturePadSheetOpen = true
            },
            onScanScreenQr = triggerScreenQrScan,
            onFeedback = onFeedback,
        )
    } else if (isImmersive) {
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
                    negotiating = negotiating,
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
                        forceConnectingIndicator = negotiating,
                        isDirectPath = ui.isUdpTransport || state.path == "lan",
                        remoteCursor = remoteCursor,
                        jpegBitmap = jpegBitmap,
                        controller = controller,
                        isImmersive = true,
                        isMacHost = isMacHost,
                        hudVisible = hudVisible,
                        showTelemetry = hudVisible || showImmersiveTelemetry,
                        wheelModeLocked = wheelModeLocked,
                        onReleaseWheelMode = { wheelModeLocked = false },
                        onReleaseDragLock = { controller?.setDragLocked(false, ui.activeDisplay?.id) },
                        composingPreview = composingPreview,
                        transientToast = transientModeToast,
                        gestureGuideOpen = gestureGuideOpen,
                        onToggleGestureGuide = { gestureGuideOpen = !gestureGuideOpen },
                        gestureResetEpoch = foregroundResumeEpoch,
                    )
                }

                // Secondary translucent top HUD (on-demand only; zero top occlusion when collapsed)
                Box(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .statusBarsPadding()
                        .displayCutoutPadding()
                        .padding(top = 6.dp, start = 12.dp, end = 12.dp),
                ) {
                    AnimatedVisibility(
                        visible = hudVisible,
                        enter = fadeIn(tween(180)) + slideInVertically(tween(200)) { -it / 2 },
                        exit = fadeOut(tween(150)) + slideOutVertically(tween(180)) { -it / 2 },
                    ) {
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(RemoteDesktopTokens.HudGlassFill)
                                .border(0.85.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                                .padding(horizontal = 4.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(0.dp),
                        ) {
                            // Pinned left navigation so Back is always reachable even on narrow widths
                            ImmersiveHudIconButton(
                                icon = OrbisSymbols.ArrowBack,
                                contentDescription = L10n.tr("返回"),
                                onClick = leaveRemoteDesktop,
                            )
                            Row(
                                modifier = Modifier
                                    .weight(1f, fill = false)
                                    .horizontalScroll(rememberScrollState())
                                    .padding(horizontal = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                // Zone 1: Connection Status/Settings & Control Mode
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
                                            .height(34.dp)
                                            .clip(CircleShape)
                                            .background(RemoteDesktopTokens.HudButtonFill)
                                            .padding(horizontal = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        NeumorphStatusDot(if (ui.streaming) palette.success else palette.warning, ui.connecting)
                                        Text(
                                            badgeText,
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontWeight = FontWeight.SemiBold,
                                                fontFamily = FontFamily.Monospace,
                                                fontSize = 11.sp,
                                            ),
                                            color = RemoteDesktopTokens.HudOnDark,
                                            maxLines = 1,
                                        )
                                        Icon(
                                            OrbisSymbols.Tune,
                                            contentDescription = null,
                                            tint = RemoteDesktopTokens.HudOnDarkMuted,
                                            modifier = Modifier.size(13.dp),
                                        )
                                    }
                                }
                                if (!ui.controlEnabled) {
                                    Box(
                                        modifier = Modifier
                                            .heightIn(min = RemoteUi.TouchTarget)
                                            .testTag("remote-desktop-control-toggle")
                                            .clickable(enabled = connected && supported, role = Role.Switch, onClick = toggleControl)
                                            .semantics(mergeDescendants = true) {
                                                selected = false
                                                stateDescription = L10n.tr("仅查看")
                                            },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .height(34.dp)
                                                .clip(CircleShape)
                                                .background(RemoteDesktopTokens.HudButtonFill)
                                                .padding(horizontal = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                        ) {
                                            Icon(
                                                RemoteDesktopSymbols.ViewOnly,
                                                contentDescription = null,
                                                tint = palette.warning,
                                                modifier = Modifier.size(14.dp),
                                            )
                                            Text(
                                                L10n.tr("仅查看"),
                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                color = RemoteDesktopTokens.HudOnDark,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }

                                if (ui.controlEnabled) {
                                    ImmersiveHudDivider()

                                    // Zone 2A: Pointer & Gesture Tools
                                    ImmersiveHudIconButton(
                                        icon = if (ui.pointerMode == RemoteDesktopPointerMode.Trackpad) {
                                            RemoteDesktopSymbols.Trackpad
                                        } else {
                                            RemoteDesktopSymbols.DirectTouch
                                        },
                                        contentDescription = if (ui.pointerMode == RemoteDesktopPointerMode.Trackpad) L10n.tr("触控板") else L10n.tr("直点"),
                                        onClick = {
                                            val next = if (ui.pointerMode == RemoteDesktopPointerMode.Trackpad) {
                                                RemoteDesktopPointerMode.DirectTouch
                                            } else {
                                                RemoteDesktopPointerMode.Trackpad
                                            }
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            wheelModeLocked = false
                                            controller?.setPointerMode(next)
                                            transientModeToast = if (next == RemoteDesktopPointerMode.Trackpad) {
                                                L10n.tr("触控板模式")
                                            } else {
                                                L10n.tr("直点模式")
                                            }
                                        },
                                    )
                                    ImmersiveHudIconButton(
                                        icon = RemoteDesktopSymbols.DragLock,
                                        contentDescription = L10n.tr("拖拽"),
                                        active = ui.dragLocked,
                                        onClick = toggleDragLock,
                                    )
                                    ImmersiveHudIconButton(
                                        icon = RemoteDesktopSymbols.ScrollWheel,
                                        contentDescription = L10n.tr("滚轮"),
                                        active = wheelModeLocked,
                                        onClick = toggleWheelMode,
                                    )
                                    ImmersiveHudIconButton(
                                        icon = RemoteDesktopSymbols.RightClick,
                                        contentDescription = L10n.tr("右键"),
                                        onClick = sendRightClick,
                                    )

                                    ImmersiveHudDivider()

                                    // Zone 2B: Voice, Shortcuts & Clipboard (Voice + Keyboard are also 1st-level on side rail)
                                    ImmersiveHudVoiceButton(
                                        active = voiceController.isActive,
                                        callbacks = buildVoiceGestureCallbacks(RemoteDesktopVoiceAnchor.TopHud),
                                    )
                                    ImmersiveHudIconButton(
                                        icon = RemoteDesktopSymbols.Shortcuts,
                                        contentDescription = L10n.tr("组合键"),
                                        active = inputPanel == RemoteDesktopInputPanel.Shortcuts,
                                        onClick = toggleShortcutsPanel,
                                    )
                                    ImmersiveHudIconButton(
                                        icon = RemoteDesktopSymbols.Clipboard,
                                        contentDescription = L10n.tr("剪贴板"),
                                        active = clipboardSheetOpen,
                                        onClick = {
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            clipboardSheetOpen = true
                                        },
                                    )
                                }

                                if (canUseSharedWorkspace) {
                                    ImmersiveHudDivider()
                                    ImmersiveHudIconButton(
                                        icon = if (stageSharedWorkspaceOpen) {
                                            OrbisSymbols.FolderFill
                                        } else {
                                            OrbisSymbols.Folder
                                        },
                                        contentDescription = L10n.tr("电脑工作区"),
                                        active = stageSharedWorkspaceOpen,
                                        onClick = {
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            stageSharedWorkspaceFullScreen = false
                                            stageSharedWorkspaceOpen = true
                                        },
                                    )
                                }

                                ImmersiveHudDivider()

                                // Zone 3: Audio, Virtual Mic, Help & Window Controls (Chat is 1st-level on side rail)
                                ImmersiveHudIconButton(
                                    icon = if (ui.audioEnabled) Icons.AutoMirrored.Rounded.VolumeUp else Icons.AutoMirrored.Rounded.VolumeOff,
                                    contentDescription = if (ui.audioEnabled) L10n.tr("静音电脑声音") else L10n.tr("开启电脑声音"),
                                    active = ui.audioEnabled,
                                    onClick = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        controller?.toggleAudio()
                                    },
                                )
                                if (ui.controlEnabled && (ui.isMicSupported || ui.micEnabled)) {
                                    ImmersiveHudIconButton(
                                        icon = RemoteDesktopSymbols.VirtualMic,
                                        contentDescription = if (ui.micEnabled) L10n.tr("关闭电脑麦克风") else L10n.tr("手机作为电脑麦克风"),
                                        active = ui.micEnabled,
                                        onClick = toggleVirtualMic,
                                    )
                                }
                                if (ui.controlEnabled) {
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
                            }
                            // Pinned right collapse so hiding the HUD is always 1 tap away
                            ImmersiveHudIconButton(
                                icon = Icons.Rounded.KeyboardArrowUp,
                                contentDescription = L10n.tr("收起工具栏"),
                                onClick = { hudVisible = false },
                            )
                        }
                    }
                }
            }

            // Gutter-smart, draggable 1st-level side rail: Chat + Keyboard + More (secondary HUD).
            // Stays accessible on the opposite edge even when the Chat mini-window is open so Back,
            // Settings, Pointer Mode, and PC Keyboard are never trapped behind the mini-window.
            val showFloatingChatAction = hasMiniWindow
            val showFloatingKeyboardAction = ui.controlEnabled && connected && supported
            if (!panelOpen) {
                val effectiveRailSide = if (miniWindowOpen) -miniWindowHorizontalSide else hudRailSide
                val currentRttMs = ui.rttMs
                val railStatusDotColor = when {
                    !connected || !supported -> palette.warning
                    !ui.streaming -> palette.warning
                    currentRttMs == null -> Color.White.copy(alpha = 0.65f)
                    currentRttMs < 40 -> Color(0xFF4ADE80)
                    currentRttMs <= 100 -> Color(0xFFFBBF24)
                    else -> Color(0xFFF87171)
                }
                val railVoiceAnchor = if (effectiveRailSide < 0) {
                    RemoteDesktopVoiceAnchor.LeftEdge
                } else {
                    RemoteDesktopVoiceAnchor.RightEdge
                }
                ImmersiveEdgeQuickRail(
                    contentWidth = ui.effectiveWidth,
                    contentHeight = ui.effectiveHeight,
                    dockSide = effectiveRailSide,
                    yRatio = hudRailYRatio,
                    dimmed = hudRailDimmed && !voiceController.isActive,
                    hudExpanded = hudVisible,
                    chatActive = miniWindowOpen,
                    voiceActive = voiceController.isActive,
                    miniEditBarActive = miniEditBarOpen,
                    statusDotColor = railStatusDotColor,
                    showChat = showFloatingChatAction,
                    showVoice = showFloatingKeyboardAction,
                    showKeyboard = showFloatingKeyboardAction,
                    voiceCallbacks = buildVoiceGestureCallbacks(railVoiceAnchor),
                    onSideChange = { nextSide ->
                        if (!miniWindowOpen && nextSide != hudRailSide) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            hudRailSide = nextSide
                        }
                        hudRailInteractionTick++
                    },
                    onYRatioChange = { nextRatio ->
                        hudRailYRatio = nextRatio.coerceIn(0.12f, 0.88f)
                        hudRailInteractionTick++
                    },
                    onToggleChat = {
                        hudRailInteractionTick++
                        toggleMiniWindow()
                    },
                    onOpenKeyboard = {
                        hudRailInteractionTick++
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        if (miniWindowOpen) {
                            dismissMiniWindowKeyboard()
                        }
                        selectInputPanel(RemoteDesktopInputPanel.SystemIme)
                    },
                    onToggleMiniEditBar = {
                        hudRailInteractionTick++
                        toggleMiniEditBar()
                    },
                    onToggleMore = {
                        hudRailInteractionTick++
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        hudVisible = !hudVisible
                    },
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
                        .padding(horizontal = 6.dp, vertical = 3.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(RemoteDesktopTokens.HudDockFill)
                        .border(0.9.dp, RemoteDesktopTokens.HudGlassBorder, RoundedCornerShape(14.dp)),
                ) {
                    RemoteDesktopControlDock(
                        ui = ui,
                        isMacHost = isMacHost,
                        inputPanel = effectivePanel,
                        imeActive = imeActive,
                        wheelModeLocked = wheelModeLocked,
                        isCompactHeight = true,
                        darkGlass = true,
                        quickTextMode = quickTextMode,
                        quickTextDraft = quickTextDraft,
                        onQuickTextDraftChange = { quickTextDraft = it },
                        onToggleQuickTextMode = toggleQuickTextMode,
                        onSendQuickTextDraft = sendQuickTextDraft,
                        onPasteToQuickText = {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            val clipText = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                                ?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                            if (clipText.isNotEmpty()) {
                                quickTextDraft += clipText
                            }
                        },
                        onSelectInputPanel = selectInputPanel,
                        onToggleKeyboard = toggleKeyboardPanel,
                        onToggleShortcuts = toggleShortcutsPanel,
                        onToggleDragLock = toggleDragLock,
                        onToggleWheelMode = toggleWheelMode,
                        onRightClick = sendRightClick,
                        onToggleLandscape = toggleImmersive,
                        onOpenClipboard = { clipboardSheetOpen = true },
                        onOpenFileInput = { fileInputSheetOpen = true },
                        onCancelFileInput = { controller?.cancelFileInput(sendCancel = true) },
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
                            if (shortcut.id == "copy") {
                                controller?.copyRemoteSelectionAndRead { res ->
                                    val copied = res.getOrNull().orEmpty()
                                    if (copied.isNotEmpty()) {
                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                        cm?.setPrimaryClip(ClipData.newPlainText("Orbis", copied))
                                        onFeedback?.invoke(L10n.tr("已复制并同步到手机"))
                                    }
                                }
                            } else {
                                controller?.sendShortcut(shortcut)
                            }
                        },
                        voiceActive = voiceController.isActive,
                        voiceCallbacks = buildVoiceGestureCallbacks(RemoteDesktopVoiceAnchor.BottomDock),
                        miniEditBarActive = miniEditBarOpen,
                        onToggleMiniEditBar = toggleMiniEditBar,
                    )
                }
            }

            val showVoiceCapsuleImmersive = voiceController.isActive || voiceUndoReceipt != null
            val showVoiceHoldBarImmersive = voiceHoldBarOpen
            val showMiniEditBarImmersive = miniEditBarOpen && !panelOpen
            if (ui.controlEnabled && connected && supported) {
                // Eye Zone (Center): Live character-streaming draft + 20-bar Living Ink voiceprint
                // floats in the center of the screen where the user's gaze already rests.
                if (showVoiceCapsuleImmersive) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.Center)
                            .displayCutoutPadding()
                            .padding(horizontal = 24.dp, vertical = 16.dp),
                    ) {
                        RemoteDesktopVoiceFloatingCapsule(
                            phase = voiceController.phase,
                            captureMode = voiceController.captureMode,
                            holdIntent = voiceController.holdIntent,
                            language = voiceController.language,
                            audioLevel = voiceController.audioLevel,
                            liveText = voiceController.liveDisplayText,
                            receipt = voiceUndoReceipt,
                            fromThumbPad = voiceHoldFromThumbPad,
                            thumbPadSide = voiceHoldSide,
                            onCycleLanguage = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceController.cycleLanguage()
                            },
                            onHandsFreeCommit = { intent ->
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceController.finish(intent)
                            },
                            onHandsFreeBackspaceStart = handleHandsFreeBackspaceStart,
                            onHandsFreeBackspaceStep = handleHandsFreeBackspaceStep,
                            onUndoReceipt = { receipt ->
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceUndoReceipt = null
                                if (receipt.canBackspaceUndo) {
                                    controller?.sendRepeatedKeyPress("Backspace", receipt.backspaceCount)
                                }
                                openQuickTextWithDraft(receipt.text, true)
                            },
                            onReceiptAppendEnter = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceUndoReceipt = null
                                controller?.sendKeyPress("Enter", emptyList(), consumeSticky = true)
                            },
                            onReceiptCopyToRemote = { receipt ->
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceUndoReceipt = null
                                controller?.writeRemoteClipboard(receipt.text) { res ->
                                    res.onSuccess {
                                        transientModeToast = L10n.tr("已发送到电脑剪贴板")
                                    }.onFailure { err ->
                                        inlineBanner = err.message ?: L10n.tr("剪贴板发送失败")
                                    }
                                }
                            },
                            onReceiptBackspaceStep = handleReceiptBackspaceStep,
                            onReceiptBackspaceRelease = handleReceiptBackspaceRelease,
                            onDismissReceipt = { voiceUndoReceipt = null },
                        )
                    }
                }

                // Thumb Zone (Outer Left/Right Edge): Ergonomic Hold-to-Talk pedal hugged right to
                // the user's holding thumb (never stuck in the unreachable bottom-center!).
                if (showVoiceHoldBarImmersive) {
                    Box(
                        modifier = Modifier
                            .align(if (voiceHoldSide < 0) Alignment.BottomStart else Alignment.BottomEnd)
                            .then(
                                if (panelOpen) Modifier.imePadding().padding(bottom = 58.dp)
                                else Modifier.navigationBarsPadding().padding(bottom = 12.dp),
                            )
                            .displayCutoutPadding()
                            .padding(horizontal = 10.dp),
                    ) {
                        RemoteDesktopThumbHoldPad(
                            phase = voiceController.phase,
                            holdIntent = voiceController.holdIntent,
                            audioLevel = voiceController.audioLevel,
                            language = voiceController.language,
                            dockSide = voiceHoldSide,
                            bottomOffsetDp = voiceHoldBottomDp,
                            holdCallbacks = holdPedalCallbacks,
                            onBottomOffsetChange = updateVoiceHoldBottomDp,
                            onFlipSide = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                updateVoiceHoldSide(-voiceHoldSide)
                            },
                            onCycleLanguage = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceController.cycleLanguage()
                            },
                            onClose = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                voiceController.cancel()
                                voiceHoldBarOpen = false
                            },
                        )
                    }
                }

                if (showMiniEditBarImmersive) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .navigationBarsPadding()
                            .displayCutoutPadding()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                    ) {
                        RemoteDesktopMiniEditBar(
                            offsetXDp = miniEditBarOffsetXDp,
                            offsetYDp = miniEditBarOffsetYDp,
                            onOffsetDeltaDp = { dx, dy ->
                                miniEditBarOffsetXDp = (miniEditBarOffsetXDp + dx).coerceIn(-280f, 280f)
                                miniEditBarOffsetYDp = (miniEditBarOffsetYDp + dy).coerceIn(-260f, 24f)
                            },
                            onStepKey = { key ->
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                controller?.sendKeyPress(key, emptyList(), consumeSticky = true)
                            },
                            onClose = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                miniEditBarOpen = false
                            },
                        )
                    }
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
                    micSupported = ui.isMicSupported,
                    micEnabled = ui.micEnabled,
                    hasMiniWindow = false,
                    miniWindowOpen = false,
                    onBack = leaveRemoteDesktop,
                    onOpenSettings = { settingsSheetOpen = true },
                    onToggleControl = toggleControl,
                    onToggleAudio = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        controller?.toggleAudio()
                    },
                    onToggleMic = toggleVirtualMic,
                    onToggleMiniWindow = null,
                    onToggleFullscreen = toggleImmersive,
                )
            },
        ) { padding ->
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(padding)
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
                        negotiating = negotiating,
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
                            forceConnectingIndicator = negotiating,
                            isDirectPath = ui.isUdpTransport || state.path == "lan",
                            remoteCursor = remoteCursor,
                            jpegBitmap = jpegBitmap,
                            controller = controller,
                            isImmersive = false,
                            isMacHost = isMacHost,
                            wheelModeLocked = wheelModeLocked,
                            onReleaseWheelMode = { wheelModeLocked = false },
                            onReleaseDragLock = { controller?.setDragLocked(false, ui.activeDisplay?.id) },
                            composingPreview = composingPreview,
                            transientToast = transientModeToast,
                            gestureGuideOpen = gestureGuideOpen,
                            onToggleGestureGuide = { gestureGuideOpen = !gestureGuideOpen },
                            gestureResetEpoch = foregroundResumeEpoch,
                        )
                    }

                    val showVoiceCapsulePortrait = voiceController.isActive || voiceUndoReceipt != null
                    val showVoiceHoldBarPortrait = voiceHoldBarOpen
                    val showMiniEditBarPortrait = miniEditBarOpen && !panelOpen
                    if (ui.controlEnabled && connected && supported) {
                        if (showVoiceCapsulePortrait) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.Center)
                                    .padding(horizontal = 12.dp, vertical = 12.dp),
                            ) {
                                RemoteDesktopVoiceFloatingCapsule(
                                    phase = voiceController.phase,
                                    captureMode = voiceController.captureMode,
                                    holdIntent = voiceController.holdIntent,
                                    language = voiceController.language,
                                    audioLevel = voiceController.audioLevel,
                                    liveText = voiceController.liveDisplayText,
                                    receipt = voiceUndoReceipt,
                                    fromThumbPad = voiceHoldFromThumbPad,
                                    thumbPadSide = voiceHoldSide,
                                    onCycleLanguage = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        voiceController.cycleLanguage()
                                    },
                                    onHandsFreeCommit = { intent ->
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        voiceController.finish(intent)
                                    },
                                    onHandsFreeBackspaceStart = handleHandsFreeBackspaceStart,
                                    onHandsFreeBackspaceStep = handleHandsFreeBackspaceStep,
                                    onUndoReceipt = { receipt ->
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        voiceUndoReceipt = null
                                        if (receipt.canBackspaceUndo) {
                                            controller?.sendRepeatedKeyPress("Backspace", receipt.backspaceCount)
                                        }
                                        openQuickTextWithDraft(receipt.text, true)
                                    },
                                    onReceiptAppendEnter = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        voiceUndoReceipt = null
                                        controller?.sendKeyPress("Enter", emptyList(), consumeSticky = true)
                                    },
                                    onReceiptCopyToRemote = { receipt ->
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        voiceUndoReceipt = null
                                        controller?.writeRemoteClipboard(receipt.text) { res ->
                                            res.onSuccess {
                                                transientModeToast = L10n.tr("已发送到电脑剪贴板")
                                            }.onFailure { err ->
                                                inlineBanner = err.message ?: L10n.tr("剪贴板发送失败")
                                            }
                                        }
                                    },
                                    onReceiptBackspaceStep = handleReceiptBackspaceStep,
                                    onReceiptBackspaceRelease = handleReceiptBackspaceRelease,
                                    onDismissReceipt = { voiceUndoReceipt = null },
                                )
                            }
                        }

                        if (showVoiceHoldBarPortrait) {
                            Box(
                                modifier = Modifier
                                    .align(if (voiceHoldSide < 0) Alignment.BottomStart else Alignment.BottomEnd)
                                    .padding(horizontal = 4.dp, vertical = 8.dp),
                            ) {
                                RemoteDesktopThumbHoldPad(
                                    phase = voiceController.phase,
                                    holdIntent = voiceController.holdIntent,
                                    audioLevel = voiceController.audioLevel,
                                    language = voiceController.language,
                                    dockSide = voiceHoldSide,
                                    bottomOffsetDp = voiceHoldBottomDp,
                                    holdCallbacks = holdPedalCallbacks,
                                    onBottomOffsetChange = updateVoiceHoldBottomDp,
                                    onFlipSide = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        updateVoiceHoldSide(-voiceHoldSide)
                                    },
                                    onCycleLanguage = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        voiceController.cycleLanguage()
                                    },
                                    onClose = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        voiceController.cancel()
                                        voiceHoldBarOpen = false
                                    },
                                )
                            }
                        }

                        if (showMiniEditBarPortrait) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.BottomCenter)
                                    .padding(horizontal = 8.dp, vertical = 8.dp),
                            ) {
                                RemoteDesktopMiniEditBar(
                                    offsetXDp = miniEditBarOffsetXDp,
                                    offsetYDp = miniEditBarOffsetYDp,
                                    onOffsetDeltaDp = { dx, dy ->
                                        miniEditBarOffsetXDp = (miniEditBarOffsetXDp + dx).coerceIn(-140f, 140f)
                                        miniEditBarOffsetYDp = (miniEditBarOffsetYDp + dy).coerceIn(-240f, 16f)
                                    },
                                    onStepKey = { key ->
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        controller?.sendKeyPress(key, emptyList(), consumeSticky = true)
                                    },
                                    onClose = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        miniEditBarOpen = false
                                    },
                                )
                            }
                        }
                    }
                }

                AnimatedVisibility(
                    visible = ui.controlEnabled && connected && supported,
                    modifier = if (!miniWindowOpen) Modifier.imePadding() else Modifier,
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
                        quickTextMode = quickTextMode,
                        quickTextDraft = quickTextDraft,
                        onQuickTextDraftChange = { quickTextDraft = it },
                        onToggleQuickTextMode = toggleQuickTextMode,
                        onSendQuickTextDraft = sendQuickTextDraft,
                        onPasteToQuickText = {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            val clipText = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                                ?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                            if (clipText.isNotEmpty()) {
                                quickTextDraft += clipText
                            }
                        },
                        onSelectInputPanel = selectInputPanel,
                        onToggleKeyboard = toggleKeyboardPanel,
                        onToggleShortcuts = toggleShortcutsPanel,
                        onToggleDragLock = toggleDragLock,
                        onToggleWheelMode = toggleWheelMode,
                        onRightClick = sendRightClick,
                        onToggleLandscape = toggleImmersive,
                        onOpenClipboard = { clipboardSheetOpen = true },
                        onOpenFileInput = { fileInputSheetOpen = true },
                        onCancelFileInput = { controller?.cancelFileInput(sendCancel = true) },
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
                            if (shortcut.id == "copy") {
                                controller?.copyRemoteSelectionAndRead { res ->
                                    val copied = res.getOrNull().orEmpty()
                                    if (copied.isNotEmpty()) {
                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                        cm?.setPrimaryClip(ClipData.newPlainText("Orbis", copied))
                                        onFeedback?.invoke(L10n.tr("已复制并同步到手机"))
                                    }
                                }
                            } else {
                                controller?.sendShortcut(shortcut)
                            }
                        },
                        voiceActive = voiceController.isActive,
                        voiceCallbacks = buildVoiceGestureCallbacks(RemoteDesktopVoiceAnchor.BottomDock),
                        miniEditBarActive = miniEditBarOpen,
                        onToggleMiniEditBar = toggleMiniEditBar,
                    )
                }
            }
        }
    }

    if (isImmersive && miniWindowOpen && onMiniWindowOpenChange != null && miniWindowContent != null) {
        // Declared BEFORE OrbisFloatingMiniWindow so inner BackHandlers inside movableWorkspaceTree
        // (ChatScreen -> Sessions, HistoryTreePage, Downloads, Drawer, etc.) execute first.
        BackHandler(enabled = true) {
            dismissMiniWindowKeyboard()
            onMiniWindowOpenChange(false)
        }
        OrbisFloatingMiniWindow(
            isLandscapeStage = isLandscape,
            visualAlpha = if (waitingForLandscapeSettle) 0f else 1f,
            onHorizontalSideChanged = { side ->
                if (miniWindowHorizontalSide != side) {
                    miniWindowHorizontalSide = side
                }
            },
            onClose = {
                dismissMiniWindowKeyboard()
                miniEdgeDockSide = 0
                onMiniWindowOpenChange(false)
            },
            onDockToEdge = { side, yRatio ->
                dismissMiniWindowKeyboard()
                hudRailSide = side
                hudRailYRatio = yRatio.coerceIn(0.12f, 0.88f)
                miniEdgeDockSide = 0
                onMiniWindowOpenChange(false)
            },
            onExpandFullScreen = {
                dismissMiniWindowKeyboard()
                miniEdgeDockSide = 0
                onMiniWindowOpenChange(false)
                leaveRemoteDesktop()
            },
            content = miniWindowContent,
        )
    } else if (!isImmersive && miniWindowOpen && miniWindowContent != null) {
        // Offscreen 0dp mount guard for standalone callers during the 1 frame before miniWindowOpen clears.
        Box(Modifier.size(0.dp).graphicsLayer { alpha = 0f }) {
            miniWindowContent()
        }
    } else if (isImmersive && hasMiniWindow && miniEdgeDockSide != 0) {
        OrbisMiniWindowEdgeCapsule(
            dockSide = miniEdgeDockSide,
            yRatio = miniEdgePillYRatio,
            onYRatioChange = { miniEdgePillYRatio = it.coerceIn(0.10f, 0.88f) },
            onRestore = {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                miniEdgeDockSide = 0
                onMiniWindowOpenChange?.invoke(true)
            },
        )
    }

    if (settingsSheetOpen) {
        OrbisChoiceSheet(
            title = L10n.tr("远程桌面设置"),
            onDismiss = { settingsSheetOpen = false },
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (ui.isStageSupported) {
                    Text(
                        L10n.tr("视图"),
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(
                            RemoteDesktopStageMode.Stage to L10n.tr("原生模式"),
                            RemoteDesktopStageMode.Desktop to L10n.tr("桌面模式"),
                        ).forEach { (mode, label) ->
                            val selected = ui.stageMode == mode
                            NeumorphSurface(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 42.dp)
                                    .semantics { this.selected = selected },
                                shape = RoundedCornerShape(12.dp),
                                style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                shadowScale = 0.4f,
                                onClick = {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    settingsSheetOpen = false
                                    controller?.setStageMode(mode)
                                },
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(vertical = 10.dp, horizontal = 8.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        label,
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                }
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
                    L10n.tr("分辨率"),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf<Pair<Int?, String>>(
                        null to L10n.tr("自动"),
                        1280 to "720P",
                        1920 to "1080P",
                        2560 to "2K",
                        3840 to "4K",
                    ).forEach { (dimOpt, label) ->
                        val selected = ui.selectedMaxDimension == dimOpt
                        NeumorphSurface(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 42.dp)
                                .semantics { this.selected = selected }
                                .testTag("remote-desktop-res-${dimOpt ?: "auto"}"),
                            shape = RoundedCornerShape(12.dp),
                            style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            shadowScale = 0.4f,
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                controller?.selectMaxDimension(dimOpt)
                            },
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 10.dp, horizontal = 4.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    label,
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }

                Text(
                    L10n.tr("帧率"),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf<Pair<Int?, String>>(
                        null to L10n.tr("自动"),
                        30 to "30",
                        60 to "60",
                        90 to "90",
                        120 to "120",
                    ).forEach { (fpsOpt, label) ->
                        val selected = ui.selectedMaxFps == fpsOpt
                        NeumorphSurface(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 42.dp)
                                .semantics { this.selected = selected }
                                .testTag("remote-desktop-fps-${fpsOpt ?: "auto"}"),
                            shape = RoundedCornerShape(12.dp),
                            style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            shadowScale = 0.4f,
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                controller?.selectMaxFps(fpsOpt)
                            },
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 10.dp, horizontal = 4.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    label,
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }

                Text(
                    L10n.tr("操控模式"),
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                val hostBlocksInput = ui.hostState?.policy?.allowInput == false
                val viewOnlyActive = !ui.controlEnabled
                val canToggleViewOnly = connected && supported && !hostBlocksInput
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-settings-view-only"),
                    shape = RoundedCornerShape(14.dp),
                    style = if (viewOnlyActive) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canToggleViewOnly,
                    onClick = if (canToggleViewOnly) toggleControl else null,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            RemoteDesktopSymbols.ViewOnly,
                            contentDescription = null,
                            tint = if (viewOnlyActive) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(18.dp),
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                L10n.tr("仅查看模式"),
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            Text(
                                if (hostBlocksInput) {
                                    L10n.tr("电脑端未开启键鼠操控")
                                } else {
                                    L10n.tr("开启后暂停触控与键盘输入，防止观看时误触")
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        NeumorphSwitch(
                            checked = viewOnlyActive,
                            onCheckedChange = { wantViewOnly ->
                                val c = controller
                                if (c != null && canToggleViewOnly) {
                                    val ok = c.setControlEnabled(!wantViewOnly)
                                    if (ok) {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        if (!wantViewOnly && ui.hostState?.permissions?.accessibility == "denied") {
                                            inlineBanner = L10n.tr("需要在电脑系统设置中授予辅助功能权限")
                                        } else {
                                            inlineBanner = null
                                        }
                                    }
                                }
                            },
                            enabled = canToggleViewOnly,
                        )
                    }
                }

                val canToggleVirtualMic = connected && supported && ui.controlEnabled && !hostBlocksInput && ui.hostState?.micSupported != false
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-settings-virtual-mic"),
                    shape = RoundedCornerShape(14.dp),
                    style = if (ui.micEnabled) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canToggleVirtualMic || ui.micEnabled,
                    onClick = if (canToggleVirtualMic || ui.micEnabled) toggleVirtualMic else null,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            RemoteDesktopSymbols.VirtualMic,
                            contentDescription = null,
                            tint = if (ui.micEnabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(18.dp),
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                L10n.tr("手机作为电脑麦克风"),
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            Text(
                                when {
                                    ui.hostState?.micSupported == false ->
                                        L10n.tr("电脑端内置虚拟麦克风未就绪，点击重新检测")
                                    ui.micEnabled && !ui.micDeviceName.isNullOrBlank() ->
                                        L10n.tr("正在实时传声至 {0}", ui.micDeviceName.orEmpty())
                                    !ui.micDeviceName.isNullOrBlank() ->
                                        L10n.tr("开启后电脑微信/会议/浏览器可直接听见手机麦克风（{0}）", ui.micDeviceName.orEmpty())
                                    else ->
                                        L10n.tr("开启后将手机麦克风实时作为电脑系统输入设备")
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        NeumorphSwitch(
                            checked = ui.micEnabled,
                            onCheckedChange = { toggleVirtualMic() },
                            enabled = canToggleVirtualMic || ui.micEnabled,
                        )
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
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        NeumorphStatusDot(if (ui.streaming) palette.success else palette.warning, ui.connecting)
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                badgeText,
                                style = MaterialTheme.typography.labelMedium.copy(
                                    fontWeight = FontWeight.SemiBold,
                                    fontFamily = FontFamily.Monospace,
                                ),
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            val detailParts = buildList {
                                if (ui.effectiveWidth > 0 && ui.effectiveHeight > 0) add("${ui.effectiveWidth}×${ui.effectiveHeight}")
                                ui.fps?.takeIf { it > 0 }?.let { add("${it}fps") }
                                ui.rttMs?.let { add("${it}ms") }
                            }
                            if (detailParts.isNotEmpty()) {
                                Text(
                                    detailParts.joinToString(" · "),
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontFamily = FontFamily.Monospace,
                                        fontSize = 10.5.sp,
                                    ),
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                )
                            }
                        }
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

                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-settings-telemetry"),
                    shape = RoundedCornerShape(14.dp),
                    style = if (showImmersiveTelemetry) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    onClick = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        showImmersiveTelemetry = !showImmersiveTelemetry
                    },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                L10n.tr("常驻性能浮窗"),
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = MaterialTheme.colorScheme.onSurface,
                            )
                            Text(
                                L10n.tr("全屏时在左下角常驻显示分辨率、帧率与延迟"),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        NeumorphSwitch(
                            checked = showImmersiveTelemetry,
                            onCheckedChange = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                showImmersiveTelemetry = it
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
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                val canScanScreenQr = ui.sessionId != null && !screenQrScanning
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-clipboard-scan-screen-qr"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canScanScreenQr,
                    onClick = {
                        clipboardSheetOpen = false
                        triggerScreenQrScan()
                    },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canScanScreenQr) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Rounded.QrCode2,
                                contentDescription = null,
                                tint = if (canScanScreenQr) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Text(
                            L10n.tr("识别屏幕码"),
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = if (canScanScreenQr) MaterialTheme.colorScheme.onSurface else palette.faint,
                        )
                    }
                }

                val canRead = !ui.clipboardBusy && ui.sessionId != null
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-clipboard-read"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canRead,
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
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canRead) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                RemoteDesktopSymbols.ClipboardFromPc,
                                contentDescription = null,
                                tint = if (canRead) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                L10n.tr("读取电脑剪贴板"),
                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                color = if (canRead) MaterialTheme.colorScheme.onSurface else palette.faint,
                            )
                            Text(
                                L10n.tr("将电脑当前复制的内容同步到手机"),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                val canWrite = !ui.clipboardBusy && ui.sessionId != null && ui.controlEnabled
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-clipboard-write"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canWrite,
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
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canWrite) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                RemoteDesktopSymbols.ClipboardToPc,
                                contentDescription = null,
                                tint = if (canWrite) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                L10n.tr("发送手机剪贴板"),
                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                color = if (canWrite) MaterialTheme.colorScheme.onSurface else palette.faint,
                            )
                            Text(
                                L10n.tr("将手机当前剪贴板写入电脑"),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-clipboard-file-input"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canWrite && !ui.fileInputBusy,
                    onClick = {
                        clipboardSheetOpen = false
                        fileInputSheetOpen = true
                    },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canWrite) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Rounded.AttachFile,
                                contentDescription = null,
                                tint = if (canWrite) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                L10n.tr("输入图片或文件"),
                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                color = if (canWrite) MaterialTheme.colorScheme.onSurface else palette.faint,
                            )
                        }
                    }
                }
            }
        }
    }

    if (fileInputSheetOpen) {
        val canInputFiles = ui.sessionId != null && ui.controlEnabled && !ui.fileInputBusy
        val hasClipImage = remember(fileInputSheetOpen) { hasRemoteDesktopClipboardImage(context) }
        val activeDocName = if (isStageActive) {
            stageActiveDocumentDisplayName(ui.activeStageDocumentPath)
        } else {
            null
        }
        OrbisChoiceSheet(
            title = if (canUseSharedWorkspace) L10n.tr("文件与工作区") else L10n.tr("输入图片或文件"),
            onDismiss = { fileInputSheetOpen = false },
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (canUseSharedWorkspace) {
                    NeumorphSurface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("remote-desktop-open-shared-workspace"),
                        shape = RoundedCornerShape(14.dp),
                        style = if (stageSharedWorkspaceOpen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                        shadowScale = 0.42f,
                        onClick = {
                            fileInputSheetOpen = false
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            stageSharedWorkspaceFullScreen = false
                            stageSharedWorkspaceOpen = true
                        },
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(38.dp)
                                    .clip(CircleShape)
                                    .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.14f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = if (stageSharedWorkspaceOpen) {
                                        OrbisSymbols.FolderFill
                                    } else {
                                        OrbisSymbols.Folder
                                    },
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.size(19.dp),
                                )
                            }
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    L10n.tr("电脑工作区"),
                                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                    color = MaterialTheme.colorScheme.onSurface,
                                )
                                Text(
                                    if (!activeDocName.isNullOrBlank()) {
                                        L10n.tr("当前窗口: {0}", activeDocName)
                                    } else {
                                        L10n.tr("浏览电脑目录、在线预览与下载到手机")
                                    },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = if (!activeDocName.isNullOrBlank()) {
                                        MaterialTheme.colorScheme.primary
                                    } else {
                                        MaterialTheme.colorScheme.onSurfaceVariant
                                    },
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }

                val canScanFileSheetQr = ui.sessionId != null && !screenQrScanning
                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-scan-screen-qr"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canScanFileSheetQr,
                    onClick = {
                        fileInputSheetOpen = false
                        triggerScreenQrScan()
                    },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canScanFileSheetQr) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Rounded.QrCode2,
                                contentDescription = null,
                                tint = if (canScanFileSheetQr) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Text(
                            L10n.tr("识别屏幕码"),
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = if (canScanFileSheetQr) MaterialTheme.colorScheme.onSurface else palette.faint,
                        )
                    }
                }

                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-file-input-camera"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canInputFiles,
                    onClick = {
                        fileInputSheetOpen = false
                        pendingFilePasteMode = "auto"
                        triggerCameraPhotoUpload()
                    },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canInputFiles) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Rounded.PhotoCamera,
                                contentDescription = null,
                                tint = if (canInputFiles) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Text(
                            L10n.tr("拍照上传"),
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = if (canInputFiles) MaterialTheme.colorScheme.onSurface else palette.faint,
                        )
                    }
                }

                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-file-input-photos"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canInputFiles,
                    onClick = {
                        fileInputSheetOpen = false
                        pendingFilePasteMode = "auto"
                        photoInputLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canInputFiles) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Rounded.Image,
                                contentDescription = null,
                                tint = if (canInputFiles) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Text(
                            L10n.tr("相册图片"),
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = if (canInputFiles) MaterialTheme.colorScheme.onSurface else palette.faint,
                        )
                    }
                }

                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-file-input-documents"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canInputFiles,
                    onClick = {
                        fileInputSheetOpen = false
                        pendingFilePasteMode = "auto"
                        fileInputLauncher.launch(arrayOf("*/*"))
                    },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canInputFiles) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Rounded.AttachFile,
                                contentDescription = null,
                                tint = if (canInputFiles) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Text(
                            L10n.tr("选择文件"),
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = if (canInputFiles) MaterialTheme.colorScheme.onSurface else palette.faint,
                        )
                    }
                }

                if (hasClipImage) {
                    NeumorphSurface(
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("remote-desktop-file-input-clipboard-image"),
                        shape = RoundedCornerShape(14.dp),
                        style = NeumorphStyle.Raised,
                        shadowScale = 0.4f,
                        enabled = canInputFiles,
                        onClick = {
                            fileInputSheetOpen = false
                            ioScope.launch {
                                val staged = stageClipboardImageForRemoteDesktopInput(context, isWindowsHost)
                                if (staged == null) {
                                    inlineBanner = L10n.tr("无法读取所选照片")
                                    return@launch
                                }
                                controller?.sendFilesToRemoteInput(listOf(staged), pasteMode = "auto") { res ->
                                    res.onSuccess {
                                        inlineBanner = null
                                        val msg = if (controller.lastFileInputPasted) L10n.tr("已输入到电脑") else L10n.tr("已写入电脑剪贴板")
                                        transientModeToast = msg
                                        onFeedback?.invoke(msg)
                                    }.onFailure { err ->
                                        inlineBanner = err.message ?: L10n.tr("文件输入失败")
                                    }
                                }
                            }
                        },
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(38.dp)
                                    .clip(CircleShape)
                                    .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canInputFiles) 0.12f else 0.05f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    RemoteDesktopSymbols.ClipboardToPc,
                                    contentDescription = null,
                                    tint = if (canInputFiles) MaterialTheme.colorScheme.primary else palette.faint,
                                    modifier = Modifier.size(19.dp),
                                )
                            }
                            Text(
                                L10n.tr("手机剪贴板图片"),
                                style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                                color = if (canInputFiles) MaterialTheme.colorScheme.onSurface else palette.faint,
                            )
                        }
                    }
                }

                NeumorphSurface(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("remote-desktop-file-input-path-only"),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.4f,
                    enabled = canInputFiles,
                    onClick = {
                        fileInputSheetOpen = false
                        pendingFilePasteMode = "path_text"
                        fileInputLauncher.launch(arrayOf("*/*"))
                    },
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.primary.copy(alpha = if (canInputFiles) 0.12f else 0.05f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Rounded.Keyboard,
                                contentDescription = null,
                                tint = if (canInputFiles) MaterialTheme.colorScheme.primary else palette.faint,
                                modifier = Modifier.size(19.dp),
                            )
                        }
                        Text(
                            L10n.tr("仅输入文件路径"),
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = if (canInputFiles) MaterialTheme.colorScheme.onSurface else palette.faint,
                        )
                    }
                }
            }
        }
    }

    if (stageSharedWorkspaceOpen && canUseSharedWorkspace) {
        OrbisBottomSheet(
            onDismissRequest = { stageSharedWorkspaceOpen = false },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            maxHeightFraction = 0.94f,
            collapsedHeightFraction = 0.58f,
            expanded = stageSharedWorkspaceFullScreen,
            onExpandedChange = { stageSharedWorkspaceFullScreen = it },
        ) {
            sharedWorkspaceSheetContent?.invoke(
                if (isStageActive) ui.activeStageDocumentPath else null,
                isStageActive,
                stageSharedWorkspaceFullScreen,
                { stageSharedWorkspaceFullScreen = it },
                { stageSharedWorkspaceOpen = false },
            )
        }
    }
    }
}

@Composable
private fun ImmersiveHudDivider(height: androidx.compose.ui.unit.Dp = 18.dp) {
    Box(
        modifier = Modifier
            .padding(horizontal = 3.dp)
            .width(1.dp)
            .height(height)
            .background(RemoteDesktopTokens.HudDivider),
    )
}

@Composable
private fun ImmersiveHudIconButton(
    icon: ImageVector,
    contentDescription: String,
    active: Boolean = false,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .sizeIn(minWidth = 40.dp, minHeight = RemoteUi.TouchTarget)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics {
                this.contentDescription = contentDescription
                if (active) this.selected = true
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(if (active) MaterialTheme.colorScheme.primary else Color.Transparent),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = null,
                tint = if (active) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDark.copy(alpha = 0.90f),
                modifier = Modifier.size(17.dp),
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
    micSupported: Boolean = false,
    micEnabled: Boolean = false,
    hasMiniWindow: Boolean = false,
    miniWindowOpen: Boolean = false,
    onBack: () -> Unit,
    onOpenSettings: () -> Unit,
    onToggleControl: () -> Unit,
    onToggleAudio: () -> Unit,
    onToggleMic: (() -> Unit)? = null,
    onToggleMiniWindow: (() -> Unit)? = null,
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

        // Only surface View-Only pill when active so normal Control mode is never accidentally tapped into View-Only.
        if (!controlEnabled) {
            CompactTopPillButton(
                text = L10n.tr("仅查看"),
                icon = RemoteDesktopSymbols.ViewOnly,
                active = false,
                enabled = connected,
                tag = "remote-desktop-control-toggle",
                onClick = onToggleControl,
            )
        }

        if (hasMiniWindow && onToggleMiniWindow != null) {
            NeumorphIconButton(
                onClick = onToggleMiniWindow,
                icon = OrbisSymbols.ChatBubble,
                contentDescription = if (miniWindowOpen) L10n.tr("关闭小窗聊天") else L10n.tr("打开小窗聊天"),
                tint = if (miniWindowOpen) MaterialTheme.colorScheme.primary else null,
                style = if (miniWindowOpen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                compact = true,
                modifier = Modifier.testTag("remote-desktop-mini-window-button"),
            )
        }

        if (controlEnabled && (micSupported || micEnabled) && onToggleMic != null) {
            NeumorphIconButton(
                onClick = onToggleMic,
                icon = RemoteDesktopSymbols.VirtualMic,
                contentDescription = if (micEnabled) L10n.tr("关闭电脑麦克风") else L10n.tr("手机作为电脑麦克风"),
                tint = if (micEnabled) MaterialTheme.colorScheme.primary else null,
                style = if (micEnabled) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                compact = true,
                modifier = Modifier.testTag("remote-desktop-mic-button"),
            )
        }

        NeumorphIconButton(
            onClick = onToggleAudio,
            icon = if (audioEnabled) Icons.AutoMirrored.Rounded.VolumeUp else Icons.AutoMirrored.Rounded.VolumeOff,
            contentDescription = if (audioEnabled) L10n.tr("静音电脑声音") else L10n.tr("开启电脑声音"),
            tint = if (audioEnabled) MaterialTheme.colorScheme.primary else null,
            style = if (audioEnabled) NeumorphStyle.Pressed else NeumorphStyle.Raised,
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

internal data class RemoteDesktopBlocker(
    val title: String,
    val detail: String? = null,
    val icon: ImageVector = OrbisSymbols.Computer,
    val canRetry: Boolean = false,
)

internal fun resolveRemoteDesktopBlocker(
    connected: Boolean,
    supported: Boolean,
    negotiating: Boolean = false,
    ui: RemoteDesktopUiState,
): RemoteDesktopBlocker? {
    if (!connected) {
        if (negotiating) return null
        return RemoteDesktopBlocker(
            title = L10n.tr("电脑未连接"),
            icon = OrbisSymbols.Computer,
        )
    }
    if (!supported) {
        if (negotiating || ui.connecting) return null
        return RemoteDesktopBlocker(
            title = L10n.tr("请更新电脑端 Orbis Host"),
            icon = OrbisSymbols.Info,
        )
    }
    val hostState = ui.hostState
    val isWinHost = hostState?.platform == "win32"
    if (hostState?.policy?.enabled == false || ui.endedReason == "disabled") {
        return RemoteDesktopBlocker(
            title = L10n.tr("电脑端未开启远程桌面"),
            icon = OrbisSymbols.Lock,
            canRetry = true,
        )
    }
    if (hostState?.permissions?.screenRecording == "denied" || ui.endedReason == "permission_denied") {
        return RemoteDesktopBlocker(
            title = L10n.tr(if (isWinHost) "电脑处于锁屏或桌面未激活" else "需要在电脑系统设置中授予屏幕录制权限"),
            icon = if (isWinHost) OrbisSymbols.Lock else OrbisSymbols.Shield,
            canRetry = true,
        )
    }
    if (!ui.streaming && !ui.connecting && (ui.endedReason != null || (ui.sessionId == null && ui.error != null))) {
        val rawErr = ui.error?.trim()?.takeIf { it.isNotEmpty() }
        val translatedErr = rawErr?.let { L10n.tr(it) }
        val promoteErrorToTitle = rawErr in setOf(
            "电脑处于锁屏或安全桌面，需以管理员安装系统服务",
            "Windows 系统远程桌面会话已断开，请在电脑解锁恢复",
            "电脑端未检测到可用显示器",
            "虚拟显示器驱动启用受阻，请以管理员身份运行 Orbis Host",
            "电脑处于锁屏或桌面未激活",
        )
        val reasonTitle = when {
            ui.endedReason == "replaced" -> L10n.tr("远程桌面已在其他设备打开")
            ui.endedReason == "helper_error" && promoteErrorToTitle && translatedErr != null -> translatedErr
            ui.endedReason == "helper_error" -> L10n.tr("桌面画面采集异常")
            ui.endedReason == "disconnected" -> L10n.tr("远程桌面已断开")
            else -> translatedErr ?: L10n.tr("远程桌面已停止")
        }
        return RemoteDesktopBlocker(
            title = reasonTitle,
            detail = translatedErr?.takeIf { it != reasonTitle },
            icon = if (ui.endedReason == "helper_error") OrbisSymbols.Warning else OrbisSymbols.Computer,
            canRetry = true,
        )
    }
    return null
}

@Composable
internal fun RemoteDesktopEmptyCard(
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
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(52.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        blocker.icon,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(24.dp),
                    )
                }
                Text(
                    blocker.title,
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurface,
                    textAlign = TextAlign.Center,
                )
                if (!blocker.detail.isNullOrBlank()) {
                    Text(
                        blocker.detail,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                    )
                }
                if (blocker.canRetry) {
                    Spacer(Modifier.height(2.dp))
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

private class RemoteDesktopTextureSurfaceSlot(
    var surface: Surface? = null,
    var texture: SurfaceTexture? = null,
)

internal fun pressedCentroid(
    pressed: List<androidx.compose.ui.input.pointer.PointerInputChange>,
): Offset {
    if (pressed.isEmpty()) return Offset.Zero
    var sx = 0f
    var sy = 0f
    for (ch in pressed) {
        sx += ch.position.x
        sy += ch.position.y
    }
    val n = pressed.size.toFloat()
    return Offset(sx / n, sy / n)
}

internal fun isPointerEventCancelled(
    event: androidx.compose.ui.input.pointer.PointerEvent,
): Boolean = event.changes.isNotEmpty() && event.changes.any { !it.pressed && it.isConsumed }

@Composable
internal fun RemoteDesktopViewport(
    ui: RemoteDesktopUiState,
    forceConnectingIndicator: Boolean = false,
    isDirectPath: Boolean = false,
    remoteCursor: RemoteDesktopCursorStateUi?,
    jpegBitmap: androidx.compose.ui.graphics.ImageBitmap?,
    controller: RemoteDesktopController?,
    isImmersive: Boolean,
    isMacHost: Boolean = false,
    hudVisible: Boolean = false,
    showTelemetry: Boolean = !isImmersive,
    wheelModeLocked: Boolean = false,
    onReleaseWheelMode: () -> Unit = {},
    onReleaseDragLock: () -> Unit = {},
    composingPreview: String = "",
    transientToast: String? = null,
    gestureGuideOpen: Boolean,
    onToggleGestureGuide: () -> Unit,
    gestureResetEpoch: Int = 0,
    exitWideOverviewToken: Int = 0,
    stageMode: Boolean = false,
    forceShowCursor: Boolean = false,
    externalCursorSyncEpoch: Int = 0,
    extraPanY: Float = 0f,
    onTapNormPosition: ((Float, Float) -> Unit)? = null,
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
    var cameraFlingJob by remember { mutableStateOf<Job?>(null) }
    var hostMomentumActiveUntilMs by remember { mutableLongStateOf(0L) }
    var lastFramedStageWindowId by remember { mutableStateOf<String?>(null) }
    var wasBaseHorizontallyPannable by remember { mutableStateOf(false) }
    var activeTextureView by remember { mutableStateOf<TextureView?>(null) }

    DisposableEffect(Unit) {
        onDispose {
            scrollFlingJob?.cancel()
            cameraFlingJob?.cancel()
        }
    }

    var localNormX by remember(controller) { mutableFloatStateOf(controller?.localCursorNormX ?: 500f) }
    var localNormY by remember(controller) { mutableFloatStateOf(controller?.localCursorNormY ?: 500f) }
    var cursorShape by remember { mutableStateOf("arrow") }
    var cursorVisible by remember { mutableStateOf(true) }
    var lastLocalPointerMs by remember { mutableLongStateOf(0L) }

    // Sync local cursor with Host cursor updates only when user is not actively moving/clicking locally.
    LaunchedEffect(remoteCursor, ui.activeDisplay?.id, ui.hostState?.activeDisplayId, ui.isStageModeActive) {
        val c = remoteCursor ?: return@LaunchedEffect
        if (!cursorMatchesActiveDisplay(c, ui.activeDisplay?.id, ui.hostState?.activeDisplayId, ui.isStageModeActive)) return@LaunchedEffect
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

    val stageState = ui.hostState?.stage
    val fitRect = remember(viewportSize, ui.effectiveWidth, ui.effectiveHeight, stageMode, stageState, density.density) {
        computeFittedDesktopRect(
            viewportWidth = viewportSize.width.toFloat().coerceAtLeast(1f),
            viewportHeight = viewportSize.height.toFloat().coerceAtLeast(1f),
            contentWidth = ui.effectiveWidth,
            contentHeight = ui.effectiveHeight,
            stageMode = stageMode,
            stageState = stageState,
            viewportDensity = density.density,
        )
    }

    val qrCaptureTextureView by rememberUpdatedState(activeTextureView)
    val qrCaptureJpegBitmap by rememberUpdatedState(jpegBitmap)
    val qrCaptureActiveCodec by rememberUpdatedState(ui.activeCodec)
    val qrCaptureVideoW by rememberUpdatedState(ui.videoWidth)
    val qrCaptureVideoH by rememberUpdatedState(ui.videoHeight)
    val qrCaptureViewportSize by rememberUpdatedState(viewportSize)
    val qrCaptureFitRect by rememberUpdatedState(fitRect)
    val qrCaptureZoomScale by rememberUpdatedState(zoomScale)
    val qrCapturePanX by rememberUpdatedState(panX)
    val qrCapturePanY by rememberUpdatedState(panY)
    val qrCaptureExtraPanY by rememberUpdatedState(extraPanY)

    DisposableEffect(controller) {
        val ctrl = controller
        val token = UUID.randomUUID()
        ctrl?.registerViewportBitmapCapturer(token) {
            captureRemoteDesktopVisibleBitmap(
                textureView = qrCaptureTextureView,
                jpegBitmap = qrCaptureJpegBitmap,
                activeCodec = qrCaptureActiveCodec,
                streamWidth = qrCaptureVideoW,
                streamHeight = qrCaptureVideoH,
                viewportWidth = qrCaptureViewportSize.width.toFloat(),
                viewportHeight = qrCaptureViewportSize.height.toFloat(),
                fitRect = qrCaptureFitRect,
                zoomScale = qrCaptureZoomScale,
                panX = qrCapturePanX,
                panY = qrCapturePanY,
                extraPanY = qrCaptureExtraPanY,
            )
        }
        onDispose {
            ctrl?.unregisterViewportBitmapCapturer(token)
        }
    }

    LaunchedEffect(exitWideOverviewToken) {
        if (exitWideOverviewToken > 0 && zoomScale < 0.999f) {
            zoomScale = 1f
            val vw = viewportSize.width.toFloat()
            val followed = if (vw > 0f && viewportSize.height > 0 && fitRect.width > vw + 1f) {
                followDesktopPanToCursor(
                    normX = localNormX,
                    normY = localNormY,
                    panX = ((fitRect.width - vw) / 2f).coerceAtLeast(0f),
                    panY = 0f,
                    viewportWidth = vw,
                    viewportHeight = viewportSize.height.toFloat(),
                    fitRect = fitRect,
                    scale = 1f,
                    edgeMarginPx = with(density) { 44.dp.toPx() },
                ).first
            } else {
                0f
            }
            panX = followed
            panY = 0f
        }
    }

    LaunchedEffect(stageMode, stageState?.activeWindowId, fitRect, viewportSize) {
        if (viewportSize.width <= 0 || viewportSize.height <= 0) return@LaunchedEffect
        val vw = viewportSize.width.toFloat()
        val vh = viewportSize.height.toFloat()
        val minZoom = computeMinDesktopZoom(vw, vh, fitRect)
        zoomScale = clampDesktopZoom(zoomScale, minZoom)
        val baseMaxPanX = ((fitRect.width - vw) / 2f).coerceAtLeast(0f)
        val activeWinId = stageState?.activeWindowId
        if (stageMode && baseMaxPanX > 4f) {
            if (zoomScale in 0.96f..1.02f && (!wasBaseHorizontallyPannable || activeWinId != lastFramedStageWindowId)) {
                panX = baseMaxPanX
                panY = 0f
            } else {
                val clamped = clampDesktopPan(panX, panY, vw, vh, fitRect, zoomScale)
                panX = clamped.first
                panY = clamped.second
            }
            wasBaseHorizontallyPannable = true
            lastFramedStageWindowId = activeWinId
        } else {
            wasBaseHorizontallyPannable = false
            lastFramedStageWindowId = activeWinId
            val clamped = clampDesktopPan(panX, panY, vw, vh, fitRect, zoomScale)
            panX = clamped.first
            panY = clamped.second
        }
    }

    val currentUi by rememberUpdatedState(ui)
    val currentFitRect by rememberUpdatedState(fitRect)
    val currentViewportSize by rememberUpdatedState(viewportSize)
    val currentController by rememberUpdatedState(controller)
    val currentIsMacHost by rememberUpdatedState(isMacHost)
    val currentWheelModeLocked by rememberUpdatedState(wheelModeLocked)
    val currentStageMode by rememberUpdatedState(stageMode)
    val currentOnReleaseWheelMode by rememberUpdatedState(onReleaseWheelMode)
    val currentExtraPanY by rememberUpdatedState(if (extraPanY.isFinite()) extraPanY else 0f)
    val currentOnTapNormPosition by rememberUpdatedState(onTapNormPosition)
    val doubleTapRadiusPx = with(density) { 36.dp.toPx() }
    val trackpadMoveSlopPx = with(density) { 4.5.dp.toPx() }
    val stationaryHoldMoveSlopPx = with(density) { 8.dp.toPx() }
    val directHoldSlopPx = with(density) { 14.dp.toPx() }
    val longPressDragSlopPx = with(density) { 12.dp.toPx() }
    val pinchSlopPx = with(density) { 14.dp.toPx() }
    val scrollLatchPx = with(density) { 7.dp.toPx() }
    val axisLockSlopPx = with(density) { 6.dp.toPx() }
    val oneWheelNotchPx = with(density) { 18.dp.toPx() }.coerceAtLeast(1f)
    val minFlingSpeedPxPerMs = with(density) { 0.38.dp.toPx() }
    val cursorFollowMarginPx = with(density) { 48.dp.toPx() }
    val edgeDragZonePx = with(density) { 42.dp.toPx() }
    val edgeDragMaxStepPx = with(density) { 11.dp.toPx() }
    var directDragTouchPos by remember { mutableStateOf<Offset?>(null) }
    var scrollMomentumOpen by remember { mutableStateOf(false) }
    var scrollMomentumAnchorX by remember { mutableFloatStateOf(500f) }
    var scrollMomentumAnchorY by remember { mutableFloatStateOf(500f) }
    var scrollMomentumDisplayId by remember { mutableStateOf<String?>(null) }

    val cancelActiveScrollInertia: (Boolean) -> Unit = { sendEndedIfOpen ->
        scrollFlingJob?.cancel()
        scrollFlingJob = null
        hostMomentumActiveUntilMs = 0L
        if (scrollMomentumOpen) {
            scrollMomentumOpen = false
            if (sendEndedIfOpen && currentUi.stageNegotiated && currentUi.controlEnabled) {
                currentController?.sendWheelScroll(
                    deltaX = 0.0,
                    deltaY = 0.0,
                    scrollPhase = "ended",
                    normX = scrollMomentumAnchorX,
                    normY = scrollMomentumAnchorY,
                    displayId = scrollMomentumDisplayId,
                )
            }
        }
    }

    LaunchedEffect(wheelModeLocked, ui.controlEnabled) {
        if (!wheelModeLocked || !ui.controlEnabled) {
            cancelActiveScrollInertia(ui.controlEnabled)
        }
    }

    DisposableEffect(controller) {
        val boundController = controller
        onDispose {
            cancelActiveScrollInertia(true)
            cameraFlingJob?.cancel()
            boundController?.noteCanvasTouch(active = false, surface = StagePointerTouchSurface.Canvas)
            if (currentStageMode) {
                boundController?.releaseCanvasHeldButtons()
            } else {
                boundController?.releaseAllMouseButtons(sendWireEvents = true)
            }
        }
    }

    LaunchedEffect(ui.surfaceEpoch, gestureResetEpoch) {
        cancelActiveScrollInertia(false)
        cameraFlingJob?.cancel()
        cameraFlingJob = null
        hostMomentumActiveUntilMs = 0L
        isGestureDragging = false
        directDragTouchPos = null
        val sz = currentViewportSize
        val minZoom = if (sz.width > 0 && sz.height > 0) {
            computeMinDesktopZoom(sz.width.toFloat(), sz.height.toFloat(), currentFitRect)
        } else {
            1.0f
        }
        zoomScale = clampDesktopZoom(zoomScale, minZoom)
        if (sz.width > 0 && sz.height > 0) {
            val clamped = clampDesktopPan(
                panX = panX,
                panY = panY,
                viewportWidth = sz.width.toFloat(),
                viewportHeight = sz.height.toFloat(),
                fitRect = currentFitRect,
                scale = zoomScale,
            )
            panX = clamped.first
            panY = clamped.second
        } else {
            if (!panX.isFinite()) panX = 0f
            if (!panY.isFinite()) panY = 0f
        }
    }

    val followCursorIfZoomed: (Float, Float) -> Unit = { nx, ny ->
        val sz = currentViewportSize
        val rect = currentFitRect
        if (sz.width > 0 && sz.height > 0 && (zoomScale > 1.001f || rect.width > sz.width + 1f || rect.height > sz.height + 1f)) {
            val nextPan = followDesktopPanToCursor(
                normX = nx,
                normY = ny,
                panX = panX,
                panY = panY,
                viewportWidth = sz.width.toFloat(),
                viewportHeight = sz.height.toFloat(),
                fitRect = rect,
                scale = zoomScale,
                edgeMarginPx = cursorFollowMarginPx,
            )
            panX = nextPan.first
            panY = nextPan.second
        }
    }

    val canDirectEdgePan = zoomScale > 1.02f || (viewportSize.width > 0 && fitRect.width * zoomScale > viewportSize.width + 2f)
    LaunchedEffect(externalCursorSyncEpoch) {
        if (externalCursorSyncEpoch > 0 && controller != null) {
            localNormX = controller.localCursorNormX.coerceIn(0f, 1000f)
            localNormY = controller.localCursorNormY.coerceIn(0f, 1000f)
            lastLocalPointerMs = SystemClock.uptimeMillis()
            followCursorIfZoomed(localNormX, localNormY)
        }
    }
    LaunchedEffect(directDragTouchPos != null, canDirectEdgePan, ui.controlEnabled, ui.pointerMode) {
        if (!ui.controlEnabled || ui.pointerMode != RemoteDesktopPointerMode.DirectTouch || !canDirectEdgePan) {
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

    val startCameraHorizontalInertia: (Float) -> Unit = { velXPxPerMs ->
        cameraFlingJob?.cancel()
        if (velXPxPerMs.isFinite() && abs(velXPxPerMs) >= minFlingSpeedPxPerMs) {
            cameraFlingJob = viewportScope.launch {
                var vx = velXPxPerMs * 16f
                while (isActive && abs(vx) >= minFlingSpeedPxPerMs * 2.4f) {
                    delay(16L)
                    val sz = currentViewportSize
                    if (sz.width <= 0 || sz.height <= 0) break
                    val step = stepStageHorizontalPanAndScroll(
                        deltaX = vx,
                        panX = panX,
                        panY = panY,
                        viewportWidth = sz.width.toFloat(),
                        viewportHeight = sz.height.toFloat(),
                        fitRect = currentFitRect,
                        scale = zoomScale,
                    )
                    if (abs(step.cameraConsumedDx) <= 0.1f) break
                    panX = step.nextPanX
                    panY = step.nextPanY
                    vx *= 0.90f
                }
            }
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
        cancelActiveScrollInertia(true)
        if (hypot(velX, velY) >= minFlingSpeedPxPerMs) {
            scrollMomentumAnchorX = anchorNormX
            scrollMomentumAnchorY = anchorNormY
            scrollMomentumDisplayId = displayId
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
                        scrollMomentumOpen = true
                        currentController?.sendWheelScroll(
                            deltaX = sendX.toDouble(),
                            deltaY = sendY.toDouble(),
                            scrollPhase = if (currentUi.stageNegotiated) "momentum" else null,
                            normX = anchorNormX,
                            normY = anchorNormY,
                            displayId = displayId,
                        )
                    }
                    vx *= 0.88f
                    vy *= 0.88f
                }
                scrollMomentumOpen = false
                if (currentUi.stageNegotiated && currentUi.controlEnabled) {
                    currentController?.sendWheelScroll(
                        deltaX = 0.0,
                        deltaY = 0.0,
                        scrollPhase = "ended",
                        normX = anchorNormX,
                        normY = anchorNormY,
                        displayId = displayId,
                    )
                }
            }
        }
    }

    fun finishDragScroll(
        ctrl: RemoteDesktopController,
        snapUi: RemoteDesktopUiState,
        displayId: String?,
        normX: Float,
        normY: Float,
        tailX: Int,
        tailY: Int,
        sentBegan: Boolean,
        recentLift: Boolean,
        flingVxPxPerMs: Float,
        flingVyPxPerMs: Float,
        gainX: Double,
        gainY: Double,
    ) {
        val willFling = recentLift && hypot(flingVxPxPerMs, flingVyPxPerMs) >= minFlingSpeedPxPerMs
        if (snapUi.stageNegotiated && snapUi.momentumNegotiated) {
            val vxLogical = if (willFling) flingVxPxPerMs.toDouble() * 1000.0 * gainX else null
            val vyLogical = if (willFling) flingVyPxPerMs.toDouble() * 1000.0 * gainY else null
            if (!sentBegan && (tailX != 0 || tailY != 0 || willFling)) {
                ctrl.sendWheelScroll(
                    deltaX = tailX.toDouble(),
                    deltaY = tailY.toDouble(),
                    scrollPhase = "began",
                    normX = normX,
                    normY = normY,
                    displayId = displayId,
                )
                ctrl.sendWheelScroll(
                    deltaX = 0.0,
                    deltaY = 0.0,
                    scrollPhase = "ended",
                    normX = normX,
                    normY = normY,
                    displayId = displayId,
                    velocityX = vxLogical,
                    velocityY = vyLogical,
                )
            } else if (sentBegan) {
                ctrl.sendWheelScroll(
                    deltaX = tailX.toDouble(),
                    deltaY = tailY.toDouble(),
                    scrollPhase = "ended",
                    normX = normX,
                    normY = normY,
                    displayId = displayId,
                    velocityX = vxLogical,
                    velocityY = vyLogical,
                )
            }
            if (willFling) {
                hostMomentumActiveUntilMs = SystemClock.uptimeMillis() + 2_400L
            }
            return
        }
        if (tailX != 0 || tailY != 0 || (snapUi.stageNegotiated && sentBegan && !willFling)) {
            val phase = if (snapUi.stageNegotiated) {
                when {
                    !sentBegan -> "began"
                    !willFling -> "ended"
                    else -> "changed"
                }
            } else {
                null
            }
            ctrl.sendWheelScroll(
                deltaX = tailX.toDouble(),
                deltaY = tailY.toDouble(),
                scrollPhase = phase,
                normX = normX,
                normY = normY,
                displayId = displayId,
            )
        }
        if (recentLift) {
            startScrollInertia(displayId, normX, normY, flingVxPxPerMs, flingVyPxPerMs, gainX, gainY)
        }
    }

    val updateLocalPointer: (Float, Float) -> Unit = { nx, ny ->
        val clampedX = nx.coerceIn(0f, 1000f)
        val clampedY = ny.coerceIn(0f, 1000f)
        localNormX = clampedX
        localNormY = clampedY
        if (currentUi.controlEnabled) {
            cursorVisible = true
        }
        lastLocalPointerMs = SystemClock.uptimeMillis()
        currentController?.noteLocalCursorActivity(clampedX, clampedY)
    }

    val viewportShape = if (isImmersive) RoundedCornerShape(0.dp) else RoundedCornerShape(20.dp)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .clip(viewportShape)
            .background(if (stageMode) Color.Transparent else Color(0xFF101318))
            .then(
                if (isImmersive) Modifier
                else Modifier.border(1.dp, LocalOrbisPalette.current.hairline.copy(alpha = 0.5f), viewportShape),
            )
            .clipToBounds()
            .contentOwnsHorizontalDrag(enabled = true)
            .onSizeChanged { nextSize ->
                viewportSize = nextSize
                val nextFit = computeFittedDesktopRect(
                    viewportWidth = nextSize.width.toFloat().coerceAtLeast(1f),
                    viewportHeight = nextSize.height.toFloat().coerceAtLeast(1f),
                    contentWidth = currentUi.effectiveWidth,
                    contentHeight = currentUi.effectiveHeight,
                    stageMode = currentStageMode,
                    stageState = currentUi.hostState?.stage,
                    viewportDensity = density.density,
                )
                val clamped = clampDesktopPan(
                    panX = panX,
                    panY = panY,
                    viewportWidth = nextSize.width.toFloat(),
                    viewportHeight = nextSize.height.toFloat(),
                    fitRect = nextFit,
                    scale = zoomScale,
                )
                if (currentUi.controlEnabled &&
                    currentUi.pointerMode == RemoteDesktopPointerMode.Trackpad &&
                    (zoomScale > 1.001f || nextFit.width > nextSize.width + 1f) &&
                    nextSize.width > 0 &&
                    nextSize.height > 0
                ) {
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
            .pointerInput(ui.surfaceEpoch, gestureResetEpoch) {
                var lastSingleTapUpMs = 0L
                var lastSingleTapPos = Offset.Zero

                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    currentController?.noteCanvasTouch(
                        active = true,
                        surface = StagePointerTouchSurface.Canvas,
                        beganNewTouch = true,
                    )
                    try {
                    val wasClientFlingActive = scrollFlingJob?.isActive == true || scrollMomentumOpen
                    scrollFlingJob?.cancel()
                    scrollFlingJob = null
                    scrollMomentumOpen = false
                    cameraFlingJob?.cancel()
                    cameraFlingJob = null
                    val downTimeMs = SystemClock.uptimeMillis()
                    val wasHostMomentumActive = downTimeMs < hostMomentumActiveUntilMs
                    hostMomentumActiveUntilMs = 0L
                    if ((wasClientFlingActive || wasHostMomentumActive) && currentUi.controlEnabled && currentUi.stageNegotiated) {
                        currentController?.sendWheelScroll(
                            deltaX = 0.0,
                            deltaY = 0.0,
                            scrollPhase = "cancelled",
                            normX = localNormX,
                            normY = localNormY,
                            displayId = currentUi.activeDisplay?.id,
                        )
                    }
                    val startPos = down.position
                    val initialUi = currentUi
                    val nearLastSingleTap = hypot(startPos.x - lastSingleTapPos.x, startPos.y - lastSingleTapPos.y) <= doubleTapRadiusPx
                    val isSecondTapCandidate = !initialUi.dragLocked &&
                        !currentWheelModeLocked &&
                        nearLastSingleTap &&
                        (downTimeMs - lastSingleTapUpMs) <= 380L

                    val touchSlop = viewConfiguration.touchSlop
                    val vw = currentViewportSize.width.toFloat().coerceAtLeast(1f)
                    val vh = currentViewportSize.height.toFloat().coerceAtLeast(1f)
                    val wheelGainY = stageMouseWheelGainY(currentIsMacHost, oneWheelNotchPx.toDouble())
                    val wheelGainX = stageMouseWheelGainX(currentIsMacHost, oneWheelNotchPx.toDouble())

                    // Native stylus forwarding for Windows Super-Stage (`win_idd_virtual_display` PT_PEN);
                    // finger touches run through the unified Stage gesture recognizer for reliable scroll, drag-select & right-click.
                    val isStylusDown = down.type == androidx.compose.ui.input.pointer.PointerType.Stylus ||
                        down.type == androidx.compose.ui.input.pointer.PointerType.Eraser
                    if (isStylusDown &&
                        currentStageMode &&
                        initialUi.supportsNativeStageTouch &&
                        initialUi.controlEnabled &&
                        currentController != null &&
                        initialUi.pointerMode == RemoteDesktopPointerMode.DirectTouch &&
                        !currentWheelModeLocked &&
                        !initialUi.dragLocked &&
                        initialUi.mouseSwitchState.armedOneShot == null &&
                        !initialUi.mouseSwitchState.hasHeldNonLeftButton &&
                        zoomScale <= 1.01f
                    ) {
                        val activeCtrl = currentController!!
                        val displayId = initialUi.activeDisplay?.id
                        val slotByPointerId = LinkedHashMap<Long, Int>()
                        val ptDownPosById = HashMap<Long, Offset>()
                        var ptExceededSlop = false
                        var ptThreeFingerIntercepted = false
                        var ptThreeFingerCentroid = startPos
                        fun slotFor(rawId: Long): Int = slotByPointerId.getOrPut(rawId) {
                            (0 until 10).firstOrNull { !slotByPointerId.containsValue(it) } ?: (slotByPointerId.size % 10)
                        }
                        fun toTouchPoint(change: androidx.compose.ui.input.pointer.PointerInputChange, slot: Int): RemoteDesktopTouchPoint {
                            val (nx, ny) = mapViewportPointToNormalized(
                                change.position.x,
                                change.position.y,
                                vw,
                                vh,
                                currentFitRect,
                                zoomScale,
                                panX,
                                panY + currentExtraPanY,
                            )
                            val isPen = change.type == androidx.compose.ui.input.pointer.PointerType.Stylus ||
                                change.type == androidx.compose.ui.input.pointer.PointerType.Eraser
                            return RemoteDesktopTouchPoint(
                                id = slot,
                                normX = nx.toDouble(),
                                normY = ny.toDouble(),
                                pressure = change.pressure.toDouble().takeIf { it.isFinite() && it > 0.0 },
                                pointerType = if (isPen) "pen" else "touch",
                            )
                        }

                        ptDownPosById[down.id.value] = startPos
                        val firstSlot = slotFor(down.id.value)
                        val firstPt = toTouchPoint(down, firstSlot)
                        updateLocalPointer(firstPt.normX.toFloat(), firstPt.normY.toFloat())
                        currentOnTapNormPosition?.invoke(firstPt.normX.toFloat(), firstPt.normY.toFloat())
                        down.consume()
                        activeCtrl.sendTouchInput("down", listOf(firstPt), displayId)

                        var completedCleanly = false
                        try {
                            while (true) {
                                val event = awaitPointerEvent()
                                val activePressed = event.changes.filter { it.pressed }
                                for (ch in activePressed) {
                                    val p0 = ptDownPosById.getOrPut(ch.id.value) { ch.position }
                                    if (hypot(ch.position.x - p0.x, ch.position.y - p0.y) > touchSlop) {
                                        ptExceededSlop = true
                                    }
                                }
                                if (!ptThreeFingerIntercepted &&
                                    !ptExceededSlop &&
                                    activePressed.size >= 3 &&
                                    SystemClock.uptimeMillis() - downTimeMs <= 180L
                                ) {
                                    ptThreeFingerIntercepted = true
                                    val avgX = activePressed.map { it.position.x }.average().toFloat()
                                    val avgY = activePressed.map { it.position.y }.average().toFloat()
                                    ptThreeFingerCentroid = Offset(avgX, avgY)
                                    if (slotByPointerId.isNotEmpty()) {
                                        val cancelPts = slotByPointerId.values.map { slot ->
                                            RemoteDesktopTouchPoint(
                                                id = slot,
                                                normX = localNormX.toDouble(),
                                                normY = localNormY.toDouble(),
                                            )
                                        }
                                        slotByPointerId.clear()
                                        activeCtrl.sendTouchInput("cancel", cancelPts, displayId)
                                    }
                                }
                                if (ptThreeFingerIntercepted) {
                                    val cancelled = isPointerEventCancelled(event)
                                    event.changes.forEach { it.consume() }
                                    if (activePressed.isEmpty()) {
                                        completedCleanly = !cancelled
                                        if (!cancelled && !ptExceededSlop && SystemClock.uptimeMillis() - downTimeMs <= 320L) {
                                            val (mx, my) = mapViewportPointToNormalized(
                                                ptThreeFingerCentroid.x,
                                                ptThreeFingerCentroid.y,
                                                vw,
                                                vh,
                                                currentFitRect,
                                                zoomScale,
                                                panX,
                                                panY + currentExtraPanY,
                                            )
                                            updateLocalPointer(mx, my)
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            val stickyMods = activeCtrl.activeStickyModifierWireNames()
                                            activeCtrl.sendInputEvents(
                                                listOf(
                                                    RemoteDesktopInputEvent.Mouse(
                                                        action = "click",
                                                        button = "middle",
                                                        displayId = displayId,
                                                        normX = mx.toDouble(),
                                                        normY = my.toDouble(),
                                                        modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                                    ),
                                                ),
                                                clearStickyAfter = true,
                                            )
                                        }
                                        break
                                    }
                                    continue
                                }

                                val newlyDown = ArrayList<RemoteDesktopTouchPoint>()
                                val movedOrHeld = ArrayList<RemoteDesktopTouchPoint>()
                                val lifted = ArrayList<RemoteDesktopTouchPoint>()
                                var anyMoved = false

                                for (ch in event.changes) {
                                    val rawId = ch.id.value
                                    if (ch.pressed && !ch.previousPressed) {
                                        val s = slotFor(rawId)
                                        newlyDown.add(toTouchPoint(ch, s))
                                    } else if (ch.pressed) {
                                        val s = slotFor(rawId)
                                        if (ch.positionChange() != Offset.Zero) anyMoved = true
                                        movedOrHeld.add(toTouchPoint(ch, s))
                                    } else if (!ch.pressed && ch.previousPressed) {
                                        val s = slotByPointerId.remove(rawId)
                                        if (s != null) {
                                            lifted.add(toTouchPoint(ch, s))
                                        }
                                    }
                                    ch.consume()
                                }

                                if (newlyDown.isNotEmpty()) {
                                    newlyDown.firstOrNull()?.let { updateLocalPointer(it.normX.toFloat(), it.normY.toFloat()) }
                                    activeCtrl.sendTouchInput("down", newlyDown, displayId)
                                }
                                if (anyMoved && movedOrHeld.isNotEmpty()) {
                                    movedOrHeld.firstOrNull()?.let { updateLocalPointer(it.normX.toFloat(), it.normY.toFloat()) }
                                    activeCtrl.sendTouchInput("move", movedOrHeld, displayId)
                                }
                                if (lifted.isNotEmpty()) {
                                    lifted.firstOrNull()?.let { updateLocalPointer(it.normX.toFloat(), it.normY.toFloat()) }
                                    activeCtrl.sendTouchInput("up", lifted, displayId)
                                }
                                if (slotByPointerId.isEmpty() || event.changes.none { it.pressed }) {
                                    completedCleanly = true
                                    break
                                }
                            }
                        } finally {
                            if (!completedCleanly && slotByPointerId.isNotEmpty()) {
                                val cancelPts = slotByPointerId.values.map { slot ->
                                    RemoteDesktopTouchPoint(id = slot, normX = localNormX.toDouble(), normY = localNormY.toDouble())
                                }
                                slotByPointerId.clear()
                                activeCtrl.sendTouchInput("cancel", cancelPts, displayId)
                            }
                        }
                        return@awaitEachGesture
                    }

                    // Dedicated 1-finger Wheel Scroll mode ("滚轮" toggle) for effortless one-handed scrolling
                    if (currentWheelModeLocked && initialUi.controlEnabled && currentController != null) {
                        cancelActiveScrollInertia(true)
                        cameraFlingJob?.cancel()
                        cameraFlingJob = null
                        lastSingleTapUpMs = 0L
                        val activeCtrl = currentController!!
                        val displayId = initialUi.activeDisplay?.id
                        val anyHeldAtStart = activeCtrl.uiState.value.mouseSwitchState.heldButtons.isNotEmpty()
                        val (anchorX, anchorY) = if (
                            initialUi.pointerMode == RemoteDesktopPointerMode.DirectTouch &&
                            !anyHeldAtStart
                        ) {
                            mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, currentFitRect, zoomScale, panX, panY + currentExtraPanY)
                        } else {
                            activeCtrl.localCursorNormX to activeCtrl.localCursorNormY
                        }
                        var pendingScrollX = 0.0
                        var pendingScrollY = 0.0
                        var lastScrollSentMs = 0L
                        var lastSampleMs = downTimeMs
                        var velX = 0f
                        var velY = 0f
                        var moved = false
                        var sentScrollBegan = false
                        var wheelAxis = StageSingleFingerAxis.Undecided

                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) break
                            if (pressed.size >= 2) {
                                val zoomChange = event.calculateZoom()
                                val panChange = event.calculatePan()
                                val centroid = pressedCentroid(pressed)
                                val stepped = stepDesktopPinchZoomPan(
                                    prevScale = zoomScale,
                                    prevPanX = panX,
                                    prevPanY = panY,
                                    zoomChange = zoomChange,
                                    panChangeX = panChange.x,
                                    panChangeY = panChange.y,
                                    centroidX = centroid.x,
                                    centroidY = centroid.y,
                                    viewportWidth = vw,
                                    viewportHeight = vh,
                                    fitRect = currentFitRect,
                                )
                                zoomScale = stepped.first
                                panX = stepped.second
                                panY = stepped.third
                                event.changes.forEach { it.consume() }
                                continue
                            }
                            val change = pressed.first()
                            val delta = change.positionChange()
                            change.consume()
                            if (delta == Offset.Zero) continue
                            val totalDx = change.position.x - startPos.x
                            val totalDy = change.position.y - startPos.y
                            if (!moved && hypot(totalDx, totalDy) < trackpadMoveSlopPx) {
                                continue
                            }
                            if (!moved &&
                                initialUi.pointerMode == RemoteDesktopPointerMode.DirectTouch &&
                                !anyHeldAtStart
                            ) {
                                updateLocalPointer(anchorX, anchorY)
                            }
                            moved = true
                            wheelAxis = resolveStageSingleFingerAxis(wheelAxis, totalDx, totalDy, axisLockSlopPx)
                            val lockedDx = if (wheelAxis == StageSingleFingerAxis.Vertical) 0f else delta.x
                            val lockedDy = if (wheelAxis == StageSingleFingerAxis.Horizontal) 0f else delta.y
                            val now = SystemClock.uptimeMillis()
                            val dt = (now - lastSampleMs).coerceIn(1L, 80L).toFloat()
                            lastSampleMs = now
                            val instVx = lockedDx / dt
                            val instVy = lockedDy / dt
                            velX = if (velX == 0f) instVx else (velX * 0.45f + instVx * 0.55f)
                            velY = if (velY == 0f) instVy else (velY * 0.45f + instVy * 0.55f)

                            pendingScrollX += lockedDx * wheelGainX
                            pendingScrollY += lockedDy * wheelGainY
                            if (now - lastScrollSentMs >= 8L) {
                                val sendX = pendingScrollX.roundToInt()
                                val sendY = pendingScrollY.roundToInt()
                                if (sendX != 0 || sendY != 0) {
                                    pendingScrollX -= sendX
                                    pendingScrollY -= sendY
                                    val phase = if (initialUi.stageNegotiated) {
                                        if (!sentScrollBegan) {
                                            sentScrollBegan = true
                                            "began"
                                        } else {
                                            "changed"
                                        }
                                    } else {
                                        null
                                    }
                                    activeCtrl.sendWheelScroll(
                                        deltaX = sendX.toDouble(),
                                        deltaY = sendY.toDouble(),
                                        scrollPhase = phase,
                                        normX = anchorX,
                                        normY = anchorY,
                                        displayId = displayId,
                                    )
                                    lastScrollSentMs = now
                                }
                            }
                        }

                        if (moved) {
                            val tailX = pendingScrollX.roundToInt()
                            val tailY = pendingScrollY.roundToInt()
                            val recentLift = SystemClock.uptimeMillis() - lastSampleMs <= 65L
                            val flingVx = if (wheelAxis == StageSingleFingerAxis.Vertical) 0f else velX
                            val flingVy = if (wheelAxis == StageSingleFingerAxis.Horizontal) 0f else velY
                            finishDragScroll(
                                ctrl = activeCtrl,
                                snapUi = initialUi,
                                displayId = displayId,
                                normX = anchorX,
                                normY = anchorY,
                                tailX = tailX,
                                tailY = tailY,
                                sentBegan = sentScrollBegan,
                                recentLift = recentLift,
                                flingVxPxPerMs = flingVx,
                                flingVyPxPerMs = flingVy,
                                gainX = wheelGainX,
                                gainY = wheelGainY,
                            )
                        }
                        return@awaitEachGesture
                    }

                    // Armed One-Shot Right/Middle real-time Hold & Drag with 40ms 2nd-finger preemption (ADR-0156 §2.3.1)
                    var preemptedMultiEvent: androidx.compose.ui.input.pointer.PointerEvent? = null
                    val initialArmedBtn = initialUi.mouseSwitchState.armedOneShot
                    if (initialArmedBtn != null &&
                        initialUi.mouseSwitchState.backgroundHeldButtons.isEmpty() &&
                        initialUi.controlEnabled &&
                        !currentWheelModeLocked &&
                        currentController != null
                    ) {
                        val activeCtrl = currentController!!
                        val displayId = initialUi.activeDisplay?.id
                        val rect = currentFitRect
                        val armedOwnerId = down.id
                        val armedUsesRelative = initialUi.pointerMode == RemoteDesktopPointerMode.Trackpad ||
                            initialUi.mouseSwitchState.heldButtons.isNotEmpty()
                        val (normX0, normY0) = if (!armedUsesRelative) {
                            mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, rect, zoomScale, panX, panY + currentExtraPanY)
                        } else {
                            activeCtrl.localCursorNormX to activeCtrl.localCursorNormY
                        }
                        var quickTapReleased = false
                        var dragBrokenOut = false
                        var armedCancelled = false
                        var latestPos = startPos

                        val preWindowResult = withTimeoutOrNull(40L) {
                            while (true) {
                                val ev = awaitPointerEvent()
                                if (isPointerEventCancelled(ev)) {
                                    armedCancelled = true
                                    break
                                }
                                val pressed = ev.changes.filter { it.pressed }
                                if (pressed.size >= 2) {
                                    preemptedMultiEvent = ev
                                    break
                                }
                                val owner = ev.changes.firstOrNull { it.id == armedOwnerId }
                                if (owner == null || !owner.pressed) {
                                    quickTapReleased = true
                                    break
                                }
                                latestPos = owner.position
                                if (hypot(owner.position.x - startPos.x, owner.position.y - startPos.y) >= stationaryHoldMoveSlopPx) {
                                    dragBrokenOut = true
                                    owner.consume()
                                    break
                                }
                            }
                            Unit
                        }

                        if (armedCancelled) {
                            lastSingleTapUpMs = 0L
                            return@awaitEachGesture
                        }

                        if (preemptedMultiEvent == null) {
                            lastSingleTapUpMs = 0L
                            activeCtrl.consumeArmedOneShotButton()
                            if (!armedUsesRelative) {
                                updateLocalPointer(normX0, normY0)
                            } else {
                                localNormX = activeCtrl.localCursorNormX
                                localNormY = activeCtrl.localCursorNormY
                            }
                            currentOnTapNormPosition?.invoke(localNormX, localNormY)
                            if (quickTapReleased && preWindowResult != null) {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                val stickyMods = activeCtrl.activeStickyModifierWireNames()
                                activeCtrl.sendInputEvents(
                                    listOf(
                                        RemoteDesktopInputEvent.Mouse(
                                            action = "click",
                                            button = initialArmedBtn.wireName,
                                            displayId = displayId,
                                            normX = localNormX.toDouble(),
                                            normY = localNormY.toDouble(),
                                            modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                        ),
                                    ),
                                    clearStickyAfter = true,
                                )
                                activeCtrl.completeOneShotMouseGestureIfIdle()
                                return@awaitEachGesture
                            }

                            isGestureDragging = true
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            activeCtrl.setCanvasHeldButton(
                                button = initialArmedBtn,
                                pressed = true,
                                normX = if (!armedUsesRelative) normX0 else null,
                                normY = if (!armedUsesRelative) normY0 else null,
                                displayId = displayId,
                            )
                            var prevTrackPos = startPos

                            fun dispatchArmedMove(pos: Offset) {
                                val liveUi = currentUi
                                val useRel = armedUsesRelative ||
                                    liveUi.pointerMode == RemoteDesktopPointerMode.Trackpad ||
                                    (liveUi.mouseSwitchState.heldButtons - initialArmedBtn).isNotEmpty()
                                if (useRel) {
                                    val dispW = liveUi.activeDisplay?.width ?: liveUi.effectiveWidth
                                    val dispH = liveUi.activeDisplay?.height ?: liveUi.effectiveHeight
                                    val step = stepTrackpadCursor(
                                        currentNormX = activeCtrl.localCursorNormX,
                                        currentNormY = activeCtrl.localCursorNormY,
                                        dragDxPx = pos.x - prevTrackPos.x,
                                        dragDyPx = pos.y - prevTrackPos.y,
                                        fitRect = currentFitRect,
                                        scale = zoomScale,
                                        displayLogicalWidth = dispW,
                                        displayLogicalHeight = dispH,
                                    )
                                    prevTrackPos = pos
                                    updateLocalPointer(step.normX, step.normY)
                                    followCursorIfZoomed(step.normX, step.normY)
                                    activeCtrl.queueMouseMove(
                                        displayId = displayId,
                                        normX = step.normX,
                                        normY = step.normY,
                                        deltaX = step.deltaX,
                                        deltaY = step.deltaY,
                                    )
                                } else {
                                    prevTrackPos = pos
                                    directDragTouchPos = pos
                                    val (nx, ny) = mapViewportPointToNormalized(
                                        pos.x,
                                        pos.y,
                                        vw,
                                        vh,
                                        currentFitRect,
                                        zoomScale,
                                        panX,
                                        panY + currentExtraPanY,
                                    )
                                    updateLocalPointer(nx, ny)
                                    activeCtrl.queueMouseMove(
                                        displayId = displayId,
                                        normX = nx,
                                        normY = ny,
                                    )
                                }
                            }

                            try {
                                if (dragBrokenOut) {
                                    dispatchArmedMove(latestPos)
                                }
                                while (true) {
                                    val ev = awaitPointerEvent()
                                    val owner = ev.changes.firstOrNull { it.id == armedOwnerId }
                                    if (owner == null || !owner.pressed) {
                                        owner?.consume()
                                        break
                                    }
                                    latestPos = owner.position
                                    owner.consume()
                                    if (!dragBrokenOut &&
                                        hypot(latestPos.x - startPos.x, latestPos.y - startPos.y) >= stationaryHoldMoveSlopPx
                                    ) {
                                        dragBrokenOut = true
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    }
                                    if (dragBrokenOut) {
                                        dispatchArmedMove(latestPos)
                                    }
                                }
                            } finally {
                                directDragTouchPos = null
                                isGestureDragging = false
                                activeCtrl.flushPendingMouseMove()
                                if (dragBrokenOut &&
                                    !armedUsesRelative &&
                                    currentUi.pointerMode == RemoteDesktopPointerMode.DirectTouch
                                ) {
                                    val (endX, endY) = mapViewportPointToNormalized(
                                        latestPos.x,
                                        latestPos.y,
                                        vw,
                                        vh,
                                        currentFitRect,
                                        zoomScale,
                                        panX,
                                        panY + currentExtraPanY,
                                    )
                                    updateLocalPointer(endX, endY)
                                    activeCtrl.setCanvasHeldButton(
                                        button = initialArmedBtn,
                                        pressed = false,
                                        normX = endX,
                                        normY = endY,
                                        displayId = displayId,
                                    )
                                } else {
                                    activeCtrl.setCanvasHeldButton(
                                        button = initialArmedBtn,
                                        pressed = false,
                                        displayId = displayId,
                                    )
                                    localNormX = activeCtrl.localCursorNormX
                                    localNormY = activeCtrl.localCursorNormY
                                }
                                activeCtrl.completeOneShotMouseGestureIfIdle()
                            }
                            return@awaitEachGesture
                        }
                    }

                    val initialChordHeld = initialUi.mouseSwitchState.hasHeldNonLeftButton
                    val preMoveSlop = when {
                        initialUi.controlEnabled && (isSecondTapCandidate || initialUi.dragLocked || initialChordHeld) ->
                            minOf(touchSlop, trackpadMoveSlopPx)
                        initialUi.controlEnabled && initialUi.pointerMode == RemoteDesktopPointerMode.Trackpad ->
                            maxOf(touchSlop, trackpadMoveSlopPx)
                        else ->
                            maxOf(touchSlop, directHoldSlopPx)
                    }
                    val postHoldDragSlop = maxOf(touchSlop, longPressDragSlopPx)
                    var multiTouch = false
                    var initialMultiCentroid = startPos
                    var initialMultiCount = 2
                    var initialMultiPositions: Map<Long, Offset> = mapOf(down.id.value to startPos)
                    var movedPastSlop = false
                    var upBeforeMove = false
                    var singleGestureCancelled = false
                    var holdDragArmed = false
                    var rightClickArmed = false
                    var initialMoveDelta = Offset.Zero
                    var initialMovePosition = startPos

                    val seededMultiEvent = preemptedMultiEvent
                    if (seededMultiEvent != null) {
                        val pressed = seededMultiEvent.changes.filter { it.pressed }
                        multiTouch = true
                        initialMultiCount = pressed.size
                        initialMultiPositions = pressed.associate { it.id.value to it.position }
                        initialMultiCentroid = pressedCentroid(pressed)
                        currentController?.noteCanvasTouch(
                            active = true,
                            surface = StagePointerTouchSurface.Canvas,
                            beganNewTouch = true,
                        )
                    }

                    // Single-tier 300ms hold threshold:
                    // - Move > preMoveSlop before 300ms -> immediate Stage scroll / Trackpad move / chorded LMB drag / double-tap-drag
                    // - Hold >= 300ms (1 crisp haptic): lift within 12dp -> Right-Click; slide > 12dp -> Left-Button Drag / Select
                    val preHoldDone = if (multiTouch) {
                        Unit
                    } else {
                        withTimeoutOrNull(300L) {
                            while (true) {
                                val event = awaitPointerEvent()
                                if (isPointerEventCancelled(event)) {
                                    singleGestureCancelled = true
                                    upBeforeMove = true
                                    break
                                }
                                val pressed = event.changes.filter { it.pressed }
                                if (pressed.isEmpty()) {
                                    upBeforeMove = true
                                    break
                                }
                                if (pressed.size >= 2) {
                                    multiTouch = true
                                    initialMultiCount = pressed.size
                                    initialMultiPositions = pressed.associate { it.id.value to it.position }
                                    initialMultiCentroid = pressedCentroid(pressed)
                                    currentController?.noteCanvasTouch(
                                        active = true,
                                        surface = StagePointerTouchSurface.Canvas,
                                        beganNewTouch = true,
                                    )
                                    break
                                }
                                val p = pressed.firstOrNull { it.id == down.id } ?: pressed.first()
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
                    }

                    if (!multiTouch && !singleGestureCancelled && preHoldDone == null && !isSecondTapCandidate && !initialUi.dragLocked) {
                        if (currentUi.controlEnabled && currentController != null) {
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        }
                        while (true) {
                            val event = awaitPointerEvent()
                            if (isPointerEventCancelled(event)) {
                                singleGestureCancelled = true
                                upBeforeMove = true
                                break
                            }
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) {
                                upBeforeMove = true
                                if (currentUi.controlEnabled && currentController != null) {
                                    rightClickArmed = true
                                }
                                break
                            }
                            if (pressed.size >= 2) {
                                multiTouch = true
                                initialMultiCount = pressed.size
                                initialMultiPositions = pressed.associate { it.id.value to it.position }
                                initialMultiCentroid = pressedCentroid(pressed)
                                currentController?.noteCanvasTouch(
                                    active = true,
                                    surface = StagePointerTouchSurface.Canvas,
                                    beganNewTouch = true,
                                )
                                break
                            }
                            val p = pressed.firstOrNull { it.id == down.id } ?: pressed.first()
                            val dx = p.position.x - startPos.x
                            val dy = p.position.y - startPos.y
                            if (hypot(dx, dy) > postHoldDragSlop) {
                                movedPastSlop = true
                                if (currentUi.controlEnabled && currentController != null) {
                                    holdDragArmed = true
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                }
                                initialMoveDelta = Offset(dx, dy)
                                initialMovePosition = p.position
                                p.consume()
                                break
                            }
                        }
                    }

                    val snapshotUi = currentUi
                    val activeCtrl = currentController
                    val rect = currentFitRect
                    val displayId = snapshotUi.activeDisplay?.id

                    // Case 1: Stationary single-finger lift (quick tap, double-tap, drag-lock release, or >= 300ms stationary right-click)
                    if (upBeforeMove && !multiTouch && !movedPastSlop) {
                        if (singleGestureCancelled) {
                            lastSingleTapUpMs = 0L
                            return@awaitEachGesture
                        }
                        if (snapshotUi.controlEnabled && activeCtrl != null) {
                            if (snapshotUi.dragLocked) {
                                lastSingleTapUpMs = 0L
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                activeCtrl.setDragLocked(false, displayId)
                                return@awaitEachGesture
                            }
                            val chordHeldNow = snapshotUi.mouseSwitchState.hasHeldNonLeftButton
                            val useDirectTapCoords = snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !chordHeldNow
                            val (tx, ty) = if (useDirectTapCoords) {
                                mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, rect, zoomScale, panX, panY + currentExtraPanY).also {
                                    updateLocalPointer(it.first, it.second)
                                }
                            } else {
                                localNormX = activeCtrl.localCursorNormX
                                localNormY = activeCtrl.localCursorNormY
                                localNormX to localNormY
                            }
                            currentOnTapNormPosition?.invoke(tx, ty)
                            val stickyMods = activeCtrl.activeStickyModifierWireNames()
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
                            } else if (RemoteDesktopMouseButton.Left in activeCtrl.uiState.value.mouseSwitchState.heldButtons) {
                                lastSingleTapUpMs = 0L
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

                    // Case 2: Multi-touch (2-finger tap = right click, 3-finger tap = middle click, >=260ms stationary hold = real-time Right/Middle hold & drag, pinch = zoom/pan, parallel 2-finger drag = inertial wheel scroll)
                    if (multiTouch) {
                        lastSingleTapUpMs = 0L
                        val multiStartMs = SystemClock.uptimeMillis()
                        var multiMoved = false
                        var maxPressedCount = maxOf(2, initialMultiCount)
                        var anchorCapturedCount = initialMultiCount
                        val downPosById = HashMap<Long, Offset>(initialMultiPositions)
                        var prevPressedPositions: Map<Long, Offset> = initialMultiPositions
                        var holdEligible = initialMultiCount >= 2
                        var holdCandidateCount = if (initialMultiCount >= 3) 3 else 2
                        var holdCandidateSinceMs = multiStartMs
                        var initialSpanPx = -1f
                        var cumulativePanDist = 0f
                        var pinchLatched = !snapshotUi.controlEnabled
                        var scrollLatched = false
                        var multiHoldButton: RemoteDesktopMouseButton? = null
                        var multiHoldDragBrokenOut = false
                        var multiHoldLastCentroid = initialMultiCentroid
                        var multiHoldVirtualPos = initialMultiCentroid
                        var multiHoldAccumMovement = Offset.Zero
                        var multiHoldUsesRelative = false
                        var lastScrollSentMs = 0L
                        var lastSampleMs = multiStartMs
                        var velX = 0f
                        var velY = 0f
                        var pendingScrollX = 0.0
                        var pendingScrollY = 0.0
                        var sentScrollBegan = false
                        var multiCancelled = seededMultiEvent != null && isPointerEventCancelled(seededMultiEvent)
                        val initialAnyHeldForMulti = snapshotUi.mouseSwitchState.heldButtons.isNotEmpty()
                        var (anchorNormX, anchorNormY) = if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !initialAnyHeldForMulti) {
                            mapViewportPointToNormalized(
                                initialMultiCentroid.x,
                                initialMultiCentroid.y,
                                vw,
                                vh,
                                currentFitRect,
                                zoomScale,
                                panX,
                                panY + currentExtraPanY,
                            )
                        } else {
                            (activeCtrl?.localCursorNormX ?: localNormX) to (activeCtrl?.localCursorNormY ?: localNormY)
                        }

                        fun engageMultiHoldNow(currentCentroid: Offset) {
                            if (multiHoldButton != null ||
                                activeCtrl == null ||
                                !currentUi.controlEnabled ||
                                !holdEligible ||
                                holdCandidateCount < 2 ||
                                prevPressedPositions.size < holdCandidateCount
                            ) {
                                return
                            }
                            val btn = if (holdCandidateCount >= 3) {
                                RemoteDesktopMouseButton.Middle
                            } else {
                                RemoteDesktopMouseButton.Right
                            }
                            val anyHeld = currentUi.mouseSwitchState.heldButtons.isNotEmpty()
                            multiHoldUsesRelative = currentUi.pointerMode == RemoteDesktopPointerMode.Trackpad || anyHeld
                            multiHoldButton = btn
                            multiHoldDragBrokenOut = false
                            multiHoldLastCentroid = currentCentroid
                            multiHoldVirtualPos = currentCentroid
                            multiHoldAccumMovement = Offset.Zero
                            if (!multiHoldUsesRelative) {
                                val mapped = mapViewportPointToNormalized(
                                    currentCentroid.x,
                                    currentCentroid.y,
                                    vw,
                                    vh,
                                    currentFitRect,
                                    zoomScale,
                                    panX,
                                    panY + currentExtraPanY,
                                )
                                anchorNormX = mapped.first
                                anchorNormY = mapped.second
                                isGestureDragging = true
                                updateLocalPointer(anchorNormX, anchorNormY)
                                currentOnTapNormPosition?.invoke(anchorNormX, anchorNormY)
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                activeCtrl.setCanvasHeldButton(
                                    button = btn,
                                    pressed = true,
                                    normX = anchorNormX,
                                    normY = anchorNormY,
                                    displayId = displayId,
                                )
                            } else {
                                anchorNormX = activeCtrl.localCursorNormX
                                anchorNormY = activeCtrl.localCursorNormY
                                localNormX = anchorNormX
                                localNormY = anchorNormY
                                isGestureDragging = true
                                currentOnTapNormPosition?.invoke(anchorNormX, anchorNormY)
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                activeCtrl.setCanvasHeldButton(
                                    button = btn,
                                    pressed = true,
                                    displayId = displayId,
                                )
                            }
                        }

                        try {
                            while (!multiCancelled) {
                                val canAwaitHoldTimer = multiHoldButton == null &&
                                    holdEligible &&
                                    holdCandidateCount >= 2 &&
                                    prevPressedPositions.size >= holdCandidateCount &&
                                    !pinchLatched &&
                                    !scrollLatched &&
                                    !multiMoved &&
                                    snapshotUi.controlEnabled &&
                                    activeCtrl != null &&
                                    !currentWheelModeLocked
                                val elapsedHoldMs = SystemClock.uptimeMillis() - holdCandidateSinceMs
                                if (canAwaitHoldTimer && elapsedHoldMs >= 260L) {
                                    engageMultiHoldNow(multiHoldLastCentroid)
                                }
                                val event = if (canAwaitHoldTimer && multiHoldButton == null) {
                                    val waitMs = (260L - (SystemClock.uptimeMillis() - holdCandidateSinceMs)).coerceAtLeast(1L)
                                    val nextEv = withTimeoutOrNull(waitMs) { awaitPointerEvent() }
                                    if (nextEv == null) {
                                        engageMultiHoldNow(multiHoldLastCentroid)
                                        continue
                                    }
                                    nextEv
                                } else {
                                    awaitPointerEvent()
                                }

                                if (isPointerEventCancelled(event)) {
                                    multiCancelled = true
                                    break
                                }
                                val pressed = event.changes.filter { it.pressed }
                                if (pressed.isEmpty()) break
                                if (pressed.size > prevPressedPositions.size) {
                                    currentController?.noteCanvasTouch(
                                        active = true,
                                        surface = StagePointerTouchSurface.Canvas,
                                        beganNewTouch = true,
                                    )
                                }
                                if (pressed.size > maxPressedCount) {
                                    maxPressedCount = pressed.size
                                }

                                val liveCentroid = pressedCentroid(pressed)

                                if (multiHoldButton != null && activeCtrl != null) {
                                    var sumDx = 0f
                                    var sumDy = 0f
                                    var continuingCount = 0
                                    for (p in pressed) {
                                        val prevP = prevPressedPositions[p.id.value]
                                        if (prevP != null) {
                                            sumDx += (p.position.x - prevP.x)
                                            sumDy += (p.position.y - prevP.y)
                                            continuingCount += 1
                                        }
                                    }
                                    val frameDelta = if (continuingCount > 0) {
                                        Offset(sumDx / continuingCount, sumDy / continuingCount)
                                    } else {
                                        Offset.Zero
                                    }
                                    prevPressedPositions = pressed.associate { it.id.value to it.position }
                                    multiHoldLastCentroid = liveCentroid

                                    if (frameDelta != Offset.Zero) {
                                        multiHoldAccumMovement = Offset(
                                            multiHoldAccumMovement.x + frameDelta.x,
                                            multiHoldAccumMovement.y + frameDelta.y,
                                        )
                                        if (!multiHoldDragBrokenOut &&
                                            hypot(multiHoldAccumMovement.x, multiHoldAccumMovement.y) >= stationaryHoldMoveSlopPx
                                        ) {
                                            multiHoldDragBrokenOut = true
                                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        }
                                        if (multiHoldDragBrokenOut) {
                                            multiHoldVirtualPos = Offset(
                                                multiHoldVirtualPos.x + frameDelta.x,
                                                multiHoldVirtualPos.y + frameDelta.y,
                                            )
                                            if (multiHoldUsesRelative) {
                                                val liveUi = currentUi
                                                val dispW = liveUi.activeDisplay?.width ?: liveUi.effectiveWidth
                                                val dispH = liveUi.activeDisplay?.height ?: liveUi.effectiveHeight
                                                val step = stepTrackpadCursor(
                                                    currentNormX = activeCtrl.localCursorNormX,
                                                    currentNormY = activeCtrl.localCursorNormY,
                                                    dragDxPx = frameDelta.x,
                                                    dragDyPx = frameDelta.y,
                                                    fitRect = currentFitRect,
                                                    scale = zoomScale,
                                                    displayLogicalWidth = dispW,
                                                    displayLogicalHeight = dispH,
                                                )
                                                updateLocalPointer(step.normX, step.normY)
                                                followCursorIfZoomed(step.normX, step.normY)
                                                activeCtrl.queueMouseMove(
                                                    displayId = displayId,
                                                    normX = step.normX,
                                                    normY = step.normY,
                                                    deltaX = step.deltaX,
                                                    deltaY = step.deltaY,
                                                )
                                            } else {
                                                directDragTouchPos = multiHoldVirtualPos
                                                val (nx, ny) = mapViewportPointToNormalized(
                                                    multiHoldVirtualPos.x,
                                                    multiHoldVirtualPos.y,
                                                    vw,
                                                    vh,
                                                    currentFitRect,
                                                    zoomScale,
                                                    panX,
                                                    panY + currentExtraPanY,
                                                )
                                                updateLocalPointer(nx, ny)
                                                activeCtrl.queueMouseMove(
                                                    displayId = displayId,
                                                    normX = nx,
                                                    normY = ny,
                                                )
                                            }
                                        }
                                    }
                                    event.changes.forEach { it.consume() }
                                    continue
                                }

                                val nextCandidateCount = when {
                                    pressed.size >= 3 -> 3
                                    pressed.size == 2 -> 2
                                    else -> 0
                                }
                                if (nextCandidateCount < 2 || nextCandidateCount < holdCandidateCount) {
                                    holdEligible = false
                                    holdCandidateCount = 0
                                } else if (holdEligible && nextCandidateCount > holdCandidateCount) {
                                    holdCandidateCount = nextCandidateCount
                                    holdCandidateSinceMs = SystemClock.uptimeMillis()
                                    for (p in pressed) {
                                        downPosById[p.id.value] = p.position
                                    }
                                }
                                prevPressedPositions = pressed.associate { it.id.value to it.position }
                                multiHoldLastCentroid = liveCentroid
                                for (p in pressed) {
                                    val startP = downPosById.getOrPut(p.id.value) { p.position }
                                    if (hypot(p.position.x - startP.x, p.position.y - startP.y) > touchSlop) {
                                        multiMoved = true
                                    }
                                }
                                if (pressed.size >= 2) {
                                    if (pressed.size > anchorCapturedCount) {
                                        anchorCapturedCount = pressed.size
                                        if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !initialAnyHeldForMulti) {
                                            val mapped = mapViewportPointToNormalized(
                                                liveCentroid.x,
                                                liveCentroid.y,
                                                vw,
                                                vh,
                                                currentFitRect,
                                                zoomScale,
                                                panX,
                                                panY + currentExtraPanY,
                                            )
                                            anchorNormX = mapped.first
                                            anchorNormY = mapped.second
                                        } else {
                                            anchorNormX = activeCtrl?.localCursorNormX ?: localNormX
                                            anchorNormY = activeCtrl?.localCursorNormY ?: localNormY
                                        }
                                    }
                                    if (maxPressedCount == 2 && pressed.size == 2) {
                                        val p0 = pressed[0].position
                                        val p1 = pressed[1].position
                                        val spanPx = hypot(p0.x - p1.x, p0.y - p1.y)
                                        if (initialSpanPx < 0f) {
                                            initialSpanPx = spanPx
                                        }
                                        val spanDeltaPx = abs(spanPx - initialSpanPx)
                                        val zoomChange = event.calculateZoom()
                                        val panChange = event.calculatePan()
                                        val centroidX = liveCentroid.x
                                        val centroidY = liveCentroid.y
                                        val safePanDx = if (panChange.x.isFinite()) panChange.x else 0f
                                        val safePanDy = if (panChange.y.isFinite()) panChange.y else 0f
                                        cumulativePanDist += hypot(safePanDx, safePanDy)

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
                                            val stepped = stepDesktopPinchZoomPan(
                                                prevScale = zoomScale,
                                                prevPanX = panX,
                                                prevPanY = panY,
                                                zoomChange = zoomChange,
                                                panChangeX = safePanDx,
                                                panChangeY = safePanDy,
                                                centroidX = centroidX,
                                                centroidY = centroidY,
                                                viewportWidth = vw,
                                                viewportHeight = vh,
                                                fitRect = currentFitRect,
                                            )
                                            zoomScale = stepped.first
                                            panX = stepped.second
                                            panY = stepped.third
                                        } else if (scrollLatched && snapshotUi.controlEnabled && activeCtrl != null) {
                                            val now = SystemClock.uptimeMillis()
                                            val dt = (now - lastSampleMs).coerceIn(1L, 80L).toFloat()
                                            lastSampleMs = now
                                            val instVx = safePanDx / dt
                                            val instVy = safePanDy / dt
                                            velX = if (velX == 0f) instVx else (velX * 0.45f + instVx * 0.55f)
                                            velY = if (velY == 0f) instVy else (velY * 0.45f + instVy * 0.55f)

                                            if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !initialAnyHeldForMulti) {
                                                val mapped = mapViewportPointToNormalized(
                                                    centroidX,
                                                    centroidY,
                                                    vw,
                                                    vh,
                                                    currentFitRect,
                                                    zoomScale,
                                                    panX,
                                                    panY + currentExtraPanY,
                                                )
                                                anchorNormX = mapped.first
                                                anchorNormY = mapped.second
                                            } else {
                                                anchorNormX = activeCtrl.localCursorNormX
                                                anchorNormY = activeCtrl.localCursorNormY
                                            }

                                            pendingScrollX += safePanDx * wheelGainX
                                            pendingScrollY += safePanDy * wheelGainY
                                            if (now - lastScrollSentMs >= 8L) {
                                                val sendX = pendingScrollX.roundToInt()
                                                val sendY = pendingScrollY.roundToInt()
                                                if (sendX != 0 || sendY != 0) {
                                                    pendingScrollX -= sendX
                                                    pendingScrollY -= sendY
                                                    val phase = if (snapshotUi.stageNegotiated) {
                                                        if (!sentScrollBegan) {
                                                            sentScrollBegan = true
                                                            "began"
                                                        } else {
                                                            "changed"
                                                        }
                                                    } else {
                                                        null
                                                    }
                                                    activeCtrl.sendWheelScroll(
                                                        deltaX = sendX.toDouble(),
                                                        deltaY = sendY.toDouble(),
                                                        scrollPhase = phase,
                                                        normX = anchorNormX,
                                                        normY = anchorNormY,
                                                        displayId = displayId,
                                                    )
                                                    lastScrollSentMs = now
                                                }
                                            }
                                        }
                                    }
                                    event.changes.forEach { it.consume() }
                                }
                            }
                        } finally {
                            directDragTouchPos = null
                            isGestureDragging = false
                            val heldMulti = multiHoldButton
                            if (heldMulti != null && activeCtrl != null) {
                                activeCtrl.flushPendingMouseMove()
                                activeCtrl.setCanvasHeldButton(
                                    button = heldMulti,
                                    pressed = false,
                                    displayId = displayId,
                                )
                                localNormX = activeCtrl.localCursorNormX
                                localNormY = activeCtrl.localCursorNormY
                            }
                        }

                        if (multiHoldButton != null) {
                            return@awaitEachGesture
                        }

                        if (pinchLatched) {
                            val minZoom = computeMinDesktopZoom(vw, vh, currentFitRect)
                            val snapped = snapDesktopZoomAfterPinch(zoomScale, minZoom)
                            if (abs(snapped - zoomScale) > 0.001f) {
                                zoomScale = snapped
                                val clamped = clampDesktopPan(panX, panY, vw, vh, currentFitRect, snapped)
                                panX = clamped.first
                                panY = clamped.second
                            }
                        }

                        if (scrollLatched && snapshotUi.controlEnabled && activeCtrl != null) {
                            if (multiCancelled) {
                                if (snapshotUi.stageNegotiated && sentScrollBegan) {
                                    activeCtrl.sendWheelScroll(
                                        deltaX = 0.0,
                                        deltaY = 0.0,
                                        scrollPhase = "ended",
                                        normX = anchorNormX,
                                        normY = anchorNormY,
                                        displayId = displayId,
                                    )
                                }
                                return@awaitEachGesture
                            }
                            val tailX = pendingScrollX.roundToInt()
                            val tailY = pendingScrollY.roundToInt()
                            val recentLift = SystemClock.uptimeMillis() - lastSampleMs <= 65L
                            finishDragScroll(
                                ctrl = activeCtrl,
                                snapUi = snapshotUi,
                                displayId = displayId,
                                normX = anchorNormX,
                                normY = anchorNormY,
                                tailX = tailX,
                                tailY = tailY,
                                sentBegan = sentScrollBegan,
                                recentLift = recentLift,
                                flingVxPxPerMs = velX,
                                flingVyPxPerMs = velY,
                                gainX = wheelGainX,
                                gainY = wheelGainY,
                            )
                        } else if (!multiCancelled &&
                            !pinchLatched &&
                            !multiMoved &&
                            SystemClock.uptimeMillis() - multiStartMs <= 320L &&
                            snapshotUi.controlEnabled &&
                            activeCtrl != null
                        ) {
                            val tapButton = if (maxPressedCount >= 3) "middle" else "right"
                            val (tapNormX, tapNormY) = if (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !initialAnyHeldForMulti) {
                                updateLocalPointer(anchorNormX, anchorNormY)
                                anchorNormX to anchorNormY
                            } else {
                                localNormX = activeCtrl.localCursorNormX
                                localNormY = activeCtrl.localCursorNormY
                                localNormX to localNormY
                            }
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            val stickyMods = activeCtrl.activeStickyModifierWireNames()
                            activeCtrl.sendInputEvents(
                                listOf(
                                    RemoteDesktopInputEvent.Mouse(
                                        action = "click",
                                        button = tapButton,
                                        displayId = displayId,
                                        normX = tapNormX.toDouble(),
                                        normY = tapNormY.toDouble(),
                                        modifiers = stickyMods.takeIf { it.isNotEmpty() },
                                    ),
                                ),
                                clearStickyAfter = true,
                            )
                        }
                        return@awaitEachGesture
                    }

                    // Case 3: Single-finger move, Stage 1:1 DirectTouch natural scroll, or Left-Button Drag (including chorded relative LMB drag when Middle/Right is held)
                    lastSingleTapUpMs = 0L
                    val chordHeldForDrag = snapshotUi.mouseSwitchState.hasHeldNonLeftButton
                    val switchHeldLeft = snapshotUi.dragLocked || snapshotUi.mouseSwitchState.hasBackgroundHeldLeftButton
                    val isOneFingerStageScroll = currentStageMode &&
                        snapshotUi.controlEnabled &&
                        activeCtrl != null &&
                        !switchHeldLeft &&
                        !chordHeldForDrag &&
                        !holdDragArmed &&
                        !isSecondTapCandidate &&
                        snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch &&
                        zoomScale <= 1.02f

                    if (isOneFingerStageScroll) {
                        val (anchorX, anchorY) = mapViewportPointToNormalized(
                            startPos.x,
                            startPos.y,
                            vw,
                            vh,
                            rect,
                            zoomScale,
                            panX,
                            panY + currentExtraPanY,
                        )
                        updateLocalPointer(anchorX, anchorY)
                        var stageAxis = resolveStageSingleFingerAxis(
                            StageSingleFingerAxis.Undecided,
                            initialMoveDelta.x,
                            initialMoveDelta.y,
                            axisLockSlopPx,
                        )
                        var cameraPanMovedInStroke = false
                        var pendingScrollX = 0.0
                        var pendingScrollY = 0.0
                        if (stageAxis == StageSingleFingerAxis.Vertical ||
                            (stageAxis == StageSingleFingerAxis.Undecided && abs(initialMoveDelta.y) > abs(initialMoveDelta.x))
                        ) {
                            pendingScrollY = initialMoveDelta.y * wheelGainY
                        } else {
                            val firstStep = stepStageHorizontalPanAndScroll(
                                deltaX = initialMoveDelta.x,
                                panX = panX,
                                panY = panY,
                                viewportWidth = vw,
                                viewportHeight = vh,
                                fitRect = currentFitRect,
                                scale = zoomScale,
                            )
                            if (abs(firstStep.cameraConsumedDx) > 0.05f) {
                                cameraPanMovedInStroke = true
                                panX = firstStep.nextPanX
                                panY = firstStep.nextPanY
                            } else if (abs(firstStep.innerScrollDx) > 0.05f) {
                                pendingScrollX = firstStep.innerScrollDx * wheelGainX
                            }
                        }
                        var lastScrollSentMs = 0L
                        var lastSampleMs = SystemClock.uptimeMillis()
                        var velX = 0f
                        var velY = 0f
                        var sentScrollBegan = false
                        val firstSendX = pendingScrollX.roundToInt()
                        val firstSendY = pendingScrollY.roundToInt()
                        if (firstSendX != 0 || firstSendY != 0) {
                            pendingScrollX -= firstSendX
                            pendingScrollY -= firstSendY
                            val phase = if (snapshotUi.stageNegotiated) {
                                sentScrollBegan = true
                                "began"
                            } else {
                                null
                            }
                            activeCtrl!!.sendWheelScroll(
                                deltaX = firstSendX.toDouble(),
                                deltaY = firstSendY.toDouble(),
                                scrollPhase = phase,
                                normX = anchorX,
                                normY = anchorY,
                                displayId = displayId,
                            )
                            lastScrollSentMs = lastSampleMs
                        }

                        while (true) {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.isEmpty()) break
                            if (pressed.size >= 2) {
                                val zoomChange = event.calculateZoom()
                                val panChange = event.calculatePan()
                                val centroid = pressedCentroid(pressed)
                                val stepped = stepDesktopPinchZoomPan(
                                    prevScale = zoomScale,
                                    prevPanX = panX,
                                    prevPanY = panY,
                                    zoomChange = zoomChange,
                                    panChangeX = panChange.x,
                                    panChangeY = panChange.y,
                                    centroidX = centroid.x,
                                    centroidY = centroid.y,
                                    viewportWidth = vw,
                                    viewportHeight = vh,
                                    fitRect = currentFitRect,
                                )
                                zoomScale = stepped.first
                                panX = stepped.second
                                panY = stepped.third
                                event.changes.forEach { it.consume() }
                                continue
                            }
                            val change = pressed.first()
                            val delta = change.positionChange()
                            change.consume()
                            if (delta == Offset.Zero) continue
                            stageAxis = resolveStageSingleFingerAxis(
                                stageAxis,
                                change.position.x - startPos.x,
                                change.position.y - startPos.y,
                                axisLockSlopPx,
                            )
                            val now = SystemClock.uptimeMillis()
                            val dt = (now - lastSampleMs).coerceIn(1L, 80L).toFloat()
                            lastSampleMs = now
                            val lockedDx = if (stageAxis == StageSingleFingerAxis.Vertical) 0f else delta.x
                            val lockedDy = if (stageAxis == StageSingleFingerAxis.Horizontal) 0f else delta.y
                            val instVx = lockedDx / dt
                            val instVy = lockedDy / dt
                            velX = if (velX == 0f) instVx else (velX * 0.45f + instVx * 0.55f)
                            velY = if (velY == 0f) instVy else (velY * 0.45f + instVy * 0.55f)

                            if (stageAxis == StageSingleFingerAxis.Vertical ||
                                (stageAxis == StageSingleFingerAxis.Undecided && abs(lockedDy) > abs(lockedDx))
                            ) {
                                pendingScrollY += lockedDy * wheelGainY
                            } else {
                                val hStep = stepStageHorizontalPanAndScroll(
                                    deltaX = lockedDx,
                                    panX = panX,
                                    panY = panY,
                                    viewportWidth = vw,
                                    viewportHeight = vh,
                                    fitRect = currentFitRect,
                                    scale = zoomScale,
                                )
                                if (abs(hStep.cameraConsumedDx) > 0.05f) {
                                    cameraPanMovedInStroke = true
                                    panX = hStep.nextPanX
                                    panY = hStep.nextPanY
                                }
                                if (!cameraPanMovedInStroke && abs(hStep.innerScrollDx) > 0.05f) {
                                    pendingScrollX += hStep.innerScrollDx * wheelGainX
                                }
                            }
                            if (now - lastScrollSentMs >= 8L) {
                                val sendX = pendingScrollX.roundToInt()
                                val sendY = pendingScrollY.roundToInt()
                                if (sendX != 0 || sendY != 0) {
                                    pendingScrollX -= sendX
                                    pendingScrollY -= sendY
                                    val phase = if (snapshotUi.stageNegotiated) {
                                        if (!sentScrollBegan) {
                                            sentScrollBegan = true
                                            "began"
                                        } else {
                                            "changed"
                                        }
                                    } else {
                                        null
                                    }
                                    activeCtrl!!.sendWheelScroll(
                                        deltaX = sendX.toDouble(),
                                        deltaY = sendY.toDouble(),
                                        scrollPhase = phase,
                                        normX = anchorX,
                                        normY = anchorY,
                                        displayId = displayId,
                                    )
                                    lastScrollSentMs = now
                                }
                            }
                        }

                        val tailX = pendingScrollX.roundToInt()
                        val tailY = pendingScrollY.roundToInt()
                        val recentLift = SystemClock.uptimeMillis() - lastSampleMs <= 65L
                        val willStartCameraInertia = recentLift &&
                            stageAxis == StageSingleFingerAxis.Horizontal &&
                            cameraPanMovedInStroke &&
                            abs(velX) >= minFlingSpeedPxPerMs
                        if (willStartCameraInertia || cameraPanMovedInStroke) {
                            if (tailX != 0 || tailY != 0 || (snapshotUi.stageNegotiated && sentScrollBegan)) {
                                val phase = if (snapshotUi.stageNegotiated) {
                                    if (!sentScrollBegan) "began" else "ended"
                                } else {
                                    null
                                }
                                activeCtrl!!.sendWheelScroll(
                                    deltaX = tailX.toDouble(),
                                    deltaY = tailY.toDouble(),
                                    scrollPhase = phase,
                                    normX = anchorX,
                                    normY = anchorY,
                                    displayId = displayId,
                                )
                            }
                            if (willStartCameraInertia) {
                                startCameraHorizontalInertia(velX)
                            }
                        } else {
                            val flingVx = if (stageAxis == StageSingleFingerAxis.Vertical) 0f else velX
                            val flingVy = if (stageAxis == StageSingleFingerAxis.Horizontal) 0f else velY
                            finishDragScroll(
                                ctrl = activeCtrl!!,
                                snapUi = snapshotUi,
                                displayId = displayId,
                                normX = anchorX,
                                normY = anchorY,
                                tailX = tailX,
                                tailY = tailY,
                                sentBegan = sentScrollBegan,
                                recentLift = recentLift,
                                flingVxPxPerMs = flingVx,
                                flingVyPxPerMs = flingVy,
                                gainX = wheelGainX,
                                gainY = wheelGainY,
                            )
                        }
                        return@awaitEachGesture
                    }

                    val useRelativeChordDrag = chordHeldForDrag && snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch
                    val isTransientRemoteDrag = snapshotUi.controlEnabled && activeCtrl != null && !switchHeldLeft && (
                        holdDragArmed ||
                            isSecondTapCandidate ||
                            useRelativeChordDrag ||
                            (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && zoomScale <= 1.02f && !currentStageMode)
                        )
                    val isRemoteDragActive = isTransientRemoteDrag ||
                        (snapshotUi.controlEnabled && activeCtrl != null && switchHeldLeft)

                    if (isTransientRemoteDrag) {
                        isGestureDragging = true
                        val useDirectDragCoords = snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !useRelativeChordDrag
                        val (downNormX, downNormY) = if (useDirectDragCoords) {
                            mapViewportPointToNormalized(startPos.x, startPos.y, vw, vh, rect, zoomScale, panX, panY + currentExtraPanY).also {
                                updateLocalPointer(it.first, it.second)
                            }
                        } else {
                            localNormX = activeCtrl.localCursorNormX
                            localNormY = activeCtrl.localCursorNormY
                            localNormX to localNormY
                        }
                        currentOnTapNormPosition?.invoke(downNormX, downNormY)
                        activeCtrl.setCanvasHeldButton(
                            button = RemoteDesktopMouseButton.Left,
                            pressed = true,
                            normX = if (useDirectDragCoords) downNormX else null,
                            normY = if (useDirectDragCoords) downNormY else null,
                            displayId = displayId,
                        )
                    }

                    // Apply the initial pre-slop movement immediately so small strokes never lose their first delta.
                    if (initialMoveDelta != Offset.Zero) {
                        val canPanCanvas = zoomScale > 1.02f || currentFitRect.width * zoomScale > vw + 1f
                        if (!snapshotUi.controlEnabled || (snapshotUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !isRemoteDragActive && canPanCanvas)) {
                            val clamped = clampDesktopPan(panX + initialMoveDelta.x, panY + initialMoveDelta.y, vw, vh, currentFitRect, zoomScale)
                            panX = clamped.first
                            panY = clamped.second
                        } else if (snapshotUi.pointerMode == RemoteDesktopPointerMode.Trackpad || useRelativeChordDrag) {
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
                                panY + currentExtraPanY,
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
                                val centroid = pressedCentroid(pressed)
                                val stepped = stepDesktopPinchZoomPan(
                                    prevScale = zoomScale,
                                    prevPanX = panX,
                                    prevPanY = panY,
                                    zoomChange = zoomChange,
                                    panChangeX = panChange.x,
                                    panChangeY = panChange.y,
                                    centroidX = centroid.x,
                                    centroidY = centroid.y,
                                    viewportWidth = vw,
                                    viewportHeight = vh,
                                    fitRect = currentFitRect,
                                )
                                zoomScale = stepped.first
                                panX = stepped.second
                                panY = stepped.third
                                event.changes.forEach { it.consume() }
                                continue
                            }

                            val change = pressed.first()
                            val delta = change.positionChange()
                            change.consume()
                            if (delta == Offset.Zero) continue

                            val liveUi = currentUi
                            val liveSwitchHeldLeft = liveUi.dragLocked || liveUi.mouseSwitchState.hasBackgroundHeldLeftButton
                            val liveDragActive = isTransientRemoteDrag || (liveUi.controlEnabled && activeCtrl != null && liveSwitchHeldLeft)
                            val canPanCanvas = zoomScale > 1.02f || currentFitRect.width * zoomScale > vw + 1f
                            if (!liveUi.controlEnabled || (liveUi.pointerMode == RemoteDesktopPointerMode.DirectTouch && !liveDragActive && canPanCanvas)) {
                                // Pan zoomed or wide Fit-Height viewport
                                val clamped = clampDesktopPan(panX + delta.x, panY + delta.y, vw, vh, currentFitRect, zoomScale)
                                panX = clamped.first
                                panY = clamped.second
                            } else if (liveUi.pointerMode == RemoteDesktopPointerMode.Trackpad || useRelativeChordDrag || (liveUi.mouseSwitchState.hasHeldNonLeftButton && liveDragActive)) {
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
                                    panY + currentExtraPanY,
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
                            val releaseDirectCoords = currentUi.pointerMode == RemoteDesktopPointerMode.DirectTouch &&
                                !useRelativeChordDrag &&
                                !currentUi.mouseSwitchState.hasHeldNonLeftButton
                            activeCtrl.setCanvasHeldButton(
                                button = RemoteDesktopMouseButton.Left,
                                pressed = false,
                                normX = if (releaseDirectCoords) localNormX else null,
                                normY = if (releaseDirectCoords) localNormY else null,
                                displayId = displayId,
                            )
                            localNormX = activeCtrl.localCursorNormX
                            localNormY = activeCtrl.localCursorNormY
                        } else {
                            activeCtrl?.flushPendingMouseMove()
                        }
                    }
                    } finally {
                        currentController?.noteCanvasTouch(
                            active = false,
                            surface = StagePointerTouchSurface.Canvas,
                        )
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
                    val minZoom = if (viewportSize.width > 0 && viewportSize.height > 0) {
                        computeMinDesktopZoom(viewportSize.width.toFloat(), viewportSize.height.toFloat(), fitRect)
                    } else {
                        1.0f
                    }
                    val safeScale = clampDesktopZoom(zoomScale, minZoom)
                    val safeExtraY = if (extraPanY.isFinite()) extraPanY else 0f
                    scaleX = safeScale
                    scaleY = safeScale
                    translationX = if (panX.isFinite()) panX else 0f
                    translationY = (if (panY.isFinite()) panY else 0f) + safeExtraY
                },
        ) {
            if (viewportSize.width > 0 && viewportSize.height > 0) {
                Box(
                    modifier = Modifier.layout { measurable, _ ->
                        val wPx = fitRect.width.roundToInt().coerceAtLeast(1)
                        val hPx = fitRect.height.roundToInt().coerceAtLeast(1)
                        val placeable = measurable.measure(Constraints.fixed(wPx, hPx))
                        layout(viewportSize.width.coerceAtLeast(1), viewportSize.height.coerceAtLeast(1)) {
                            placeable.place(fitRect.left.roundToInt(), fitRect.top.roundToInt())
                        }
                    },
                ) {
                    key(controller, ui.surfaceEpoch) {
                        AndroidView(
                            modifier = Modifier.fillMaxSize(),
                            factory = { ctx ->
                                val slot = RemoteDesktopTextureSurfaceSlot()
                                TextureView(ctx).apply {
                                    activeTextureView = this
                                    tag = slot
                                    isOpaque = false
                                    surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                                        override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
                                            slot.surface?.let { prev ->
                                                currentController?.detachSurface(prev)
                                                runCatching { prev.release() }
                                            }
                                            val s = Surface(st)
                                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                                                val maxHz = display?.supportedModes?.maxOfOrNull { it.refreshRate }
                                                    ?: display?.refreshRate
                                                    ?: 60f
                                                val targetRate = maxHz.coerceIn(60f, 120f)
                                                runCatching { s.setFrameRate(targetRate, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT) }
                                                currentController?.updateClientDisplayRefreshHz(targetRate)
                                            }
                                            slot.surface = s
                                            slot.texture = st
                                            currentController?.attachSurface(s)
                                        }

                                        override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) = Unit

                                        override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                                            val leaving = slot.surface
                                            slot.surface = null
                                            slot.texture = null
                                            if (leaving != null) {
                                                currentController?.detachSurface(leaving)
                                                runCatching { leaving.release() }
                                            }
                                            return true
                                        }

                                        override fun onSurfaceTextureUpdated(st: SurfaceTexture) = Unit
                                    }
                                }
                            },
                            update = { tv ->
                                if (activeTextureView !== tv) {
                                    activeTextureView = tv
                                }
                                val slot = tv.tag as? RemoteDesktopTextureSurfaceSlot ?: return@AndroidView
                                val st = tv.surfaceTexture
                                if (tv.isAvailable && st != null) {
                                    val cur = slot.surface
                                    if (cur == null || !cur.isValid || slot.texture !== st) {
                                        if (cur != null) {
                                            currentController?.detachSurface(cur)
                                            runCatching { cur.release() }
                                        }
                                        val fresh = Surface(st)
                                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                                            val maxHz = tv.display?.supportedModes?.maxOfOrNull { it.refreshRate }
                                                ?: tv.display?.refreshRate
                                                ?: 60f
                                            val targetRate = maxHz.coerceIn(60f, 120f)
                                            runCatching { fresh.setFrameRate(targetRate, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT) }
                                            currentController?.updateClientDisplayRefreshHz(targetRate)
                                        }
                                        slot.surface = fresh
                                        slot.texture = st
                                        currentController?.attachSurface(fresh)
                                    } else {
                                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                                            val maxHz = tv.display?.supportedModes?.maxOfOrNull { it.refreshRate }
                                                ?: tv.display?.refreshRate
                                                ?: 60f
                                            currentController?.updateClientDisplayRefreshHz(maxHz.coerceIn(60f, 120f))
                                        }
                                        currentController?.ensureSurfaceAttached(cur)
                                    }
                                }
                            },
                            onRelease = { tv ->
                                if (activeTextureView === tv) {
                                    activeTextureView = null
                                }
                                val slot = tv.tag as? RemoteDesktopTextureSurfaceSlot
                                val leaving = slot?.surface
                                if (slot != null) {
                                    slot.surface = null
                                    slot.texture = null
                                }
                                if (leaving != null) {
                                    currentController?.detachSurface(leaving)
                                    runCatching { leaving.release() }
                                }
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

        // Crisp local cursor overlay in Trackpad mode or whenever any mouse button is actively held/latched in DirectTouch chording
        val heldButtons = ui.mouseSwitchState.heldButtons
        val showTrackpadCursor = ui.controlEnabled &&
            (ui.pointerMode == RemoteDesktopPointerMode.Trackpad || forceShowCursor || heldButtons.isNotEmpty())
        val showViewOnlyCursor = !ui.controlEnabled && cursorVisible && remoteCursor?.visible == true && ui.streaming
        if ((showTrackpadCursor || showViewOnlyCursor) && viewportSize.width > 0 && viewportSize.height > 0) {
            val activeDragging = ui.dragLocked || isGestureDragging || heldButtons.isNotEmpty()
            val nonLeftHeld = RemoteDesktopMouseButton.Middle in heldButtons || RemoteDesktopMouseButton.Right in heldButtons
            Canvas(Modifier.fillMaxSize()) {
                val (cx, cy) = mapNormalizedToViewportPoint(
                    normX = localNormX,
                    normY = localNormY,
                    viewportWidth = size.width,
                    viewportHeight = size.height,
                    fitRect = fitRect,
                    scale = zoomScale,
                    panX = panX,
                    panY = panY + (if (extraPanY.isFinite()) extraPanY else 0f),
                )
                drawRemoteCursorGlyph(
                    x = cx,
                    y = cy,
                    shape = cursorShape,
                    dragging = activeDragging,
                    nonLeftHeld = nonLeftHeld,
                )
            }
        }

        // Subtle floating Pinyin/CJK composition preview, active mode lock (tappable to release), or transient toast
        val modeHint: String?
        val modeDismissAction: (() -> Unit)?
        when {
            composingPreview.isNotBlank() -> {
                modeHint = composingPreview
                modeDismissAction = null
            }
            ui.dragLocked && (!stageMode || !ui.mouseSwitchState.capsuleVisible) -> {
                modeHint = L10n.tr("拖拽锁定中 · 滑动拖拽 / 轻点释放")
                modeDismissAction = onReleaseDragLock
            }
            wheelModeLocked && (!stageMode || !ui.mouseSwitchState.capsuleVisible) -> {
                modeHint = L10n.tr("单指滚轮中 · 单指上下滑动滚动")
                modeDismissAction = onReleaseWheelMode
            }
            !transientToast.isNullOrBlank() -> {
                modeHint = transientToast
                modeDismissAction = null
            }
            else -> {
                modeHint = null
                modeDismissAction = null
            }
        }
        val wideIndicator = if (viewportSize.width > 0 && viewportSize.height > 0 && ui.streaming) {
            computeStageWideViewportIndicator(
                stageMode = stageMode,
                viewportWidth = viewportSize.width.toFloat(),
                viewportHeight = viewportSize.height.toFloat(),
                fitRect = fitRect,
                scale = zoomScale,
                panX = panX,
            )
        } else {
            null
        }
        var widePillVisible by remember { mutableStateOf(false) }
        val panBucket = (panX / 8f).roundToInt()
        val zoomBucket = (zoomScale * 40f).roundToInt()
        LaunchedEffect(wideIndicator != null, wideIndicator?.isOverview, panBucket, zoomBucket) {
            if (wideIndicator == null) {
                widePillVisible = false
            } else {
                widePillVisible = true
                delay(1_200L)
                widePillVisible = false
            }
        }

        if (modeHint != null) {
            Row(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = if (isImmersive && hudVisible) 58.dp else 10.dp)
                    .clip(CircleShape)
                    .background(RemoteDesktopTokens.HudGlassFill)
                    .border(0.85.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                    .then(
                        if (modeDismissAction != null) {
                            Modifier.clickable(role = Role.Button, onClick = modeDismissAction)
                        } else {
                            Modifier
                        },
                    )
                    .padding(horizontal = 12.dp, vertical = 5.dp)
                    .testTag("remote-desktop-mode-pill"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    modeHint,
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = RemoteDesktopTokens.HudOnDark,
                    maxLines = 1,
                )
                if (modeDismissAction != null) {
                    Icon(
                        OrbisSymbols.Close,
                        contentDescription = L10n.tr("关闭"),
                        tint = RemoteDesktopTokens.HudOnDarkMuted,
                        modifier = Modifier.size(13.dp),
                    )
                }
            }
        } else if (wideIndicator != null) {
            AnimatedVisibility(
                visible = widePillVisible,
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = 6.dp),
                enter = fadeIn(tween(durationMillis = 140)),
                exit = fadeOut(tween(durationMillis = 220)),
            ) {
                val toggleActionLabel = if (wideIndicator.isOverview) L10n.tr("恢复 1:1 视图") else L10n.tr("切换整窗预览")
                Row(
                    modifier = Modifier
                        .heightIn(min = 24.dp)
                        .clip(CircleShape)
                        .background(RemoteDesktopTokens.HudGlassFill.copy(alpha = 0.68f))
                        .border(0.75.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                        .clickable(role = Role.Button) {
                            if (wideIndicator.isOverview) {
                                zoomScale = 1f
                                panX = ((fitRect.width - viewportSize.width.toFloat()) / 2f).coerceAtLeast(0f)
                                panY = 0f
                            } else {
                                zoomScale = wideIndicator.minZoom
                                panX = 0f
                                panY = 0f
                            }
                        }
                        .semantics { contentDescription = toggleActionLabel }
                        .padding(horizontal = 9.dp, vertical = 3.5.dp)
                        .testTag("remote-desktop-wide-overview-pill"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    val trackWidthDp = 28f
                    val spanFrac = (wideIndicator.endFraction - wideIndicator.startFraction).coerceIn(0.16f, 1f)
                    val thumbOffsetDp = (trackWidthDp * wideIndicator.startFraction).coerceIn(0f, trackWidthDp * (1f - spanFrac))
                    val thumbWidthDp = (trackWidthDp * spanFrac).coerceIn(4.5f, trackWidthDp)
                    Box(
                        modifier = Modifier
                            .size(width = trackWidthDp.dp, height = 4.dp)
                            .clip(CircleShape)
                            .background(Color.White.copy(alpha = 0.24f)),
                    ) {
                        Box(
                            modifier = Modifier
                                .offset(x = thumbOffsetDp.dp)
                                .size(width = thumbWidthDp.dp, height = 4.dp)
                                .clip(CircleShape)
                                .background(RemoteDesktopTokens.HudOnDark.copy(alpha = 0.94f)),
                        )
                    }
                    Text(
                        text = if (wideIndicator.isOverview) "1:1" else L10n.tr("整窗"),
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.SemiBold,
                        ),
                        color = RemoteDesktopTokens.HudOnDark,
                        maxLines = 1,
                    )
                }
            }
        }

        // Connecting indicator overlay before first frame arrives
        if ((ui.connecting || forceConnectingIndicator) && !ui.streaming) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(
                    modifier = Modifier.size(28.dp),
                    strokeWidth = 2.5.dp,
                    color = Color.White.copy(alpha = 0.78f),
                )
            }
        }

        // Bottom-left cluster: Zoom reset pill + Live telemetry badge (placed side-by-side so they NEVER overlap)
        val routeLabel = if (isDirectPath) L10n.tr("直连") else L10n.tr("中继")
        val targetFps = ui.hostState?.targetFps ?: ui.selectedMaxFps ?: if (isDirectPath) 60 else 30
        val telemetryText = if (showTelemetry && (ui.streaming || ui.connecting)) {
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
        val showZoomResetBadge = zoomScale > 1.02f || (wideIndicator == null && abs(zoomScale - 1f) > 0.03f)
        if (showZoomResetBadge || telemetryText != null) {
            Row(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .then(if (isImmersive) Modifier.navigationBarsPadding().displayCutoutPadding() else Modifier)
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (showZoomResetBadge) {
                    val zoomLabel = String.format(Locale.US, "%.1f×", zoomScale)
                    Row(
                        modifier = Modifier
                            .heightIn(min = 28.dp)
                            .clip(CircleShape)
                            .background(RemoteDesktopTokens.HudGlassFill)
                            .border(0.85.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape)
                            .clickable(role = Role.Button) {
                                zoomScale = 1f
                                panX = if (stageMode && viewportSize.width > 0) {
                                    ((fitRect.width - viewportSize.width.toFloat()) / 2f).coerceAtLeast(0f)
                                } else {
                                    0f
                                }
                                panY = 0f
                            }
                            .semantics { contentDescription = "${L10n.tr("重置缩放")} $zoomLabel" }
                            .padding(horizontal = 9.dp, vertical = 4.dp)
                            .testTag("remote-desktop-zoom-reset"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            RemoteDesktopSymbols.Viewfinder,
                            contentDescription = null,
                            tint = RemoteDesktopTokens.HudOnDarkMuted,
                            modifier = Modifier.size(12.dp),
                        )
                        Text(
                            zoomLabel,
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontFamily = FontFamily.Monospace,
                                fontSize = 10.5.sp,
                                fontWeight = FontWeight.SemiBold,
                            ),
                            color = RemoteDesktopTokens.HudOnDark,
                        )
                    }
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
                            .clip(CircleShape)
                            .background(RemoteDesktopTokens.HudGlassFill.copy(alpha = 0.80f))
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
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(if (gestureGuideOpen) MaterialTheme.colorScheme.primary else RemoteDesktopTokens.HudGlassFill)
                        .border(0.85.dp, RemoteDesktopTokens.HudGlassBorder, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (gestureGuideOpen) OrbisSymbols.Close else Icons.Rounded.HelpOutline,
                        contentDescription = null,
                        tint = if (gestureGuideOpen) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDark,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }

        if (gestureGuideOpen) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.34f))
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = onToggleGestureGuide,
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    modifier = Modifier
                        .padding(16.dp)
                        .widthIn(max = 336.dp)
                        .clip(RoundedCornerShape(18.dp))
                        .background(RemoteDesktopTokens.HudGuideFill)
                        .border(0.85.dp, RemoteDesktopTokens.HudGlassBorder, RoundedCornerShape(18.dp))
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = {},
                        )
                        .padding(16.dp)
                        .testTag("remote-desktop-gesture-guide"),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            L10n.tr("手势说明"),
                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = RemoteDesktopTokens.HudOnDark,
                        )
                        Box(
                            modifier = Modifier
                                .size(28.dp)
                                .clip(CircleShape)
                                .background(RemoteDesktopTokens.HudButtonFill)
                                .clickable(role = Role.Button, onClick = onToggleGestureGuide),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                OrbisSymbols.Close,
                                contentDescription = L10n.tr("关闭"),
                                tint = RemoteDesktopTokens.HudOnDarkMuted,
                                modifier = Modifier.size(14.dp),
                            )
                        }
                    }
                    GestureGuideRow(RemoteDesktopSymbols.Trackpad, L10n.tr("单指滑动移动光标，轻点左键"))
                    GestureGuideRow(RemoteDesktopSymbols.DragLock, L10n.tr("按住滑动、双击滑动或点「拖拽」可拖拽窗口/框选"))
                    GestureGuideRow(RemoteDesktopSymbols.ScrollWheel, L10n.tr("双指滑动或点「滚轮」单指惯性滚动，捏合缩放"))
                    GestureGuideRow(RemoteDesktopSymbols.Viewfinder, L10n.tr("放大后画面自动跟随光标移动"))
                    GestureGuideRow(RemoteDesktopSymbols.RightClick, L10n.tr("双指轻点或原地长按抬起触发右键"))
                    GestureGuideRow(Icons.Rounded.Keyboard, L10n.tr("点「键盘」或「组合键」可使用电脑全键盘、组合快捷键与手机输入法（长按修饰键可锁定连按）"))
                }
            }
        }
    }
}

@Composable
private fun GestureGuideRow(
    icon: ImageVector,
    text: String,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(26.dp)
                .clip(RoundedCornerShape(7.dp))
                .background(RemoteDesktopTokens.HudButtonFill),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                icon,
                contentDescription = null,
                tint = RemoteDesktopTokens.HudOnDark,
                modifier = Modifier.size(14.dp),
            )
        }
        Text(
            text,
            style = MaterialTheme.typography.bodySmall.copy(lineHeight = 17.sp),
            color = RemoteDesktopTokens.HudOnDarkMuted,
            modifier = Modifier.weight(1f),
        )
    }
}

private fun DrawScope.drawRemoteCursorGlyph(
    x: Float,
    y: Float,
    shape: String,
    dragging: Boolean = false,
    nonLeftHeld: Boolean = false,
) {
    val u = 1.dp.toPx()
    if (dragging) {
        val fillCol = if (nonLeftHeld) Color(0x5CF59E0B) else Color(0x553B82F6)
        val strokeCol = if (nonLeftHeld) Color(0xEBFBBF24) else Color(0xCC60A5FA)
        drawCircle(
            color = fillCol,
            radius = 11f * u,
            center = Offset(x + 2f * u, y + 3f * u),
        )
        drawCircle(
            color = strokeCol,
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
    quickTextMode: Boolean = false,
    quickTextDraft: String = "",
    onQuickTextDraftChange: (String) -> Unit = {},
    onToggleQuickTextMode: () -> Unit = {},
    onSendQuickTextDraft: (Boolean) -> Unit = {},
    onPasteToQuickText: () -> Unit = {},
    onSelectInputPanel: (RemoteDesktopInputPanel) -> Unit,
    onToggleKeyboard: () -> Unit,
    onToggleShortcuts: () -> Unit,
    onToggleDragLock: () -> Unit,
    onToggleWheelMode: () -> Unit,
    onRightClick: () -> Unit,
    onToggleLandscape: () -> Unit,
    onOpenClipboard: () -> Unit,
    onOpenFileInput: () -> Unit = {},
    onCancelFileInput: () -> Unit = {},
    onSelectPointerMode: (RemoteDesktopPointerMode) -> Unit,
    onToggleModifier: (RemoteDesktopModifier) -> Unit,
    onLockModifier: (RemoteDesktopModifier) -> Unit,
    onClearModifiers: () -> Unit,
    onPressKey: (key: String, extraModifiers: List<RemoteDesktopModifier>, consumeSticky: Boolean) -> Unit,
    onTriggerShortcut: (RemoteDesktopShortcutItem) -> Unit,
    voiceActive: Boolean = false,
    voiceCallbacks: RemoteDesktopVoiceGestureCallbacks? = null,
    miniEditBarActive: Boolean = false,
    onToggleMiniEditBar: (() -> Unit)? = null,
) {
    val allShortcuts = remember(isMacHost) { remoteDesktopShortcuts(isMacHost) }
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
                // Mode & Tool Row: Segmented Pointer Switcher + Core Action Tools (redundant Landscape button removed — already in TopBar)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .contentOwnsHorizontalDrag(enabled = true)
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    NeumorphSurface(
                        shape = RoundedCornerShape(12.dp),
                        style = NeumorphStyle.Pressed,
                        shadowScale = 0.35f,
                    ) {
                        Row(
                            modifier = Modifier.padding(3.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            PointerModeChip(
                                label = L10n.tr("触控板"),
                                icon = RemoteDesktopSymbols.Trackpad,
                                selected = ui.pointerMode == RemoteDesktopPointerMode.Trackpad,
                                tag = "remote-desktop-mode-trackpad",
                                onClick = { onSelectPointerMode(RemoteDesktopPointerMode.Trackpad) },
                            )
                            PointerModeChip(
                                label = L10n.tr("直点"),
                                icon = RemoteDesktopSymbols.DirectTouch,
                                selected = ui.pointerMode == RemoteDesktopPointerMode.DirectTouch,
                                tag = "remote-desktop-mode-direct",
                                onClick = { onSelectPointerMode(RemoteDesktopPointerMode.DirectTouch) },
                            )
                        }
                    }

                    KeyStripDivider(darkGlass = false)

                    DockToolButton(
                        label = L10n.tr("键盘"),
                        icon = if (keyboardActive) Icons.Rounded.KeyboardHide else Icons.Rounded.Keyboard,
                        active = keyboardActive || miniEditBarActive,
                        tag = "remote-desktop-ime-toggle",
                        onLongClick = onToggleMiniEditBar,
                        onClick = onToggleKeyboard,
                    )

                    if (voiceCallbacks != null) {
                        DockVoiceToolButton(
                            label = L10n.tr("语音"),
                            active = voiceActive,
                            tag = "remote-desktop-voice-button",
                            callbacks = voiceCallbacks,
                        )
                    }

                    DockToolButton(
                        label = L10n.tr("组合键"),
                        icon = RemoteDesktopSymbols.Shortcuts,
                        active = inputPanel == RemoteDesktopInputPanel.Shortcuts,
                        tag = "remote-desktop-shortcuts-toggle",
                        onClick = onToggleShortcuts,
                    )

                    DockToolButton(
                        label = L10n.tr("拖拽"),
                        icon = RemoteDesktopSymbols.DragLock,
                        active = ui.dragLocked,
                        tag = "remote-desktop-drag-lock",
                        onClick = onToggleDragLock,
                    )

                    DockToolButton(
                        label = L10n.tr("滚轮"),
                        icon = RemoteDesktopSymbols.ScrollWheel,
                        active = wheelModeLocked,
                        tag = "remote-desktop-wheel-mode",
                        onClick = onToggleWheelMode,
                    )

                    DockToolButton(
                        label = L10n.tr("右键"),
                        icon = RemoteDesktopSymbols.RightClick,
                        active = false,
                        tag = "remote-desktop-right-click",
                        onClick = onRightClick,
                    )

                    DockToolButton(
                        label = L10n.tr("剪贴板"),
                        icon = RemoteDesktopSymbols.Clipboard,
                        active = false,
                        tag = "remote-desktop-clipboard-button",
                        onClick = onOpenClipboard,
                    )
                }
            }

            val singleRowSystemIme = darkGlass && inputPanel == RemoteDesktopInputPanel.SystemIme
            if (ui.fileInputBusy) {
                val pct = ((ui.fileInputProgress ?: 0f).coerceIn(0f, 1f) * 100f).roundToInt()
                val labelText = L10n.tr("正在输入 {0}…", ui.fileInputLabel ?: L10n.tr("文件")) + " ($pct%)"
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(9.dp))
                        .background(if (darkGlass) Color.White.copy(alpha = 0.10f) else MaterialTheme.colorScheme.primary.copy(alpha = 0.10f))
                        .padding(horizontal = 10.dp, vertical = 5.dp)
                        .testTag("remote-desktop-file-input-progress"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(
                        progress = { (ui.fileInputProgress ?: 0f).coerceIn(0.04f, 1f) },
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 2.dp,
                        color = if (darkGlass) Color.White else MaterialTheme.colorScheme.primary,
                    )
                    Text(
                        text = labelText,
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (darkGlass) Color.White else MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Icon(
                        imageVector = OrbisSymbols.Close,
                        contentDescription = L10n.tr("取消"),
                        tint = if (darkGlass) RemoteDesktopTokens.HudOnDarkMuted else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier
                            .size(16.dp)
                            .clip(CircleShape)
                            .clickable(role = Role.Button, onClick = onCancelFileInput),
                    )
                }
            }

            if (inputPanel != RemoteDesktopInputPanel.None && !singleRowSystemIme) {
                RemoteDesktopInputModeHeader(
                    activePanel = inputPanel,
                    stickyModifiers = ui.stickyModifiers,
                    lockedModifiers = ui.lockedModifiers,
                    isMacHost = isMacHost,
                    darkGlass = darkGlass,
                    quickTextMode = quickTextMode,
                    fileInputBusy = ui.fileInputBusy,
                    onToggleQuickTextMode = onToggleQuickTextMode,
                    onOpenFileInput = onOpenFileInput,
                    onSelectPanel = onSelectInputPanel,
                    onClearModifiers = onClearModifiers,
                )
            }

            if (quickTextMode && inputPanel == RemoteDesktopInputPanel.SystemIme) {
                RemoteDesktopQuickTextRow(
                    draft = quickTextDraft,
                    onDraftChange = onQuickTextDraftChange,
                    onSend = { onSendQuickTextDraft(false) },
                    onSendWithEnter = { onSendQuickTextDraft(true) },
                    onPaste = onPasteToQuickText,
                    onOpenFileInput = onOpenFileInput,
                    fileInputBusy = ui.fileInputBusy,
                    darkGlass = darkGlass,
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
                    val activeModBadge = remember(ui.stickyModifiers, ui.lockedModifiers, isMacHost) {
                        formatActiveModifiersBadge(ui.stickyModifiers, ui.lockedModifiers, isMacHost)
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .contentOwnsHorizontalDrag(enabled = true),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        // Horizontally scrollable tactile modifier, special key & quick shortcut strip
                        // (In landscape SystemIme, mode tabs merge inline onto this single ultra-slim row so the PC screen stays wide open!)
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .horizontalScroll(rememberScrollState())
                                .testTag("remote-desktop-key-strip"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(if (singleRowSystemIme) 4.dp else 6.dp),
                        ) {
                            if (singleRowSystemIme) {
                                ModeHeaderTabPill(
                                    label = L10n.tr("电脑键盘"),
                                    selected = false,
                                    darkGlass = true,
                                    compact = true,
                                    tag = "remote-desktop-tab-pckeyboard",
                                    onClick = { onSelectInputPanel(RemoteDesktopInputPanel.PcKeyboard) },
                                )
                                ModeHeaderTabPill(
                                    label = L10n.tr("组合键"),
                                    selected = false,
                                    darkGlass = true,
                                    compact = true,
                                    tag = "remote-desktop-tab-shortcuts",
                                    onClick = { onSelectInputPanel(RemoteDesktopInputPanel.Shortcuts) },
                                )
                                ModeHeaderTabPill(
                                    label = L10n.tr("手机输入法"),
                                    selected = !quickTextMode,
                                    darkGlass = true,
                                    compact = true,
                                    tag = "remote-desktop-tab-systemime",
                                    onClick = {
                                        if (quickTextMode) onToggleQuickTextMode()
                                        else onSelectInputPanel(RemoteDesktopInputPanel.SystemIme)
                                    },
                                )
                                ModeHeaderTabPill(
                                    label = L10n.tr("草稿框"),
                                    selected = quickTextMode,
                                    darkGlass = true,
                                    compact = true,
                                    tag = "remote-desktop-quick-text-toggle",
                                    onClick = onToggleQuickTextMode,
                                )
                                ModeHeaderTabPill(
                                    label = L10n.tr("传图/文件"),
                                    selected = ui.fileInputBusy,
                                    darkGlass = true,
                                    compact = true,
                                    tag = "remote-desktop-strip-attach",
                                    onClick = onOpenFileInput,
                                )
                                if (activeModBadge.isNotEmpty()) {
                                    ActiveModifiersClearPill(
                                        activeBadge = activeModBadge,
                                        darkGlass = true,
                                        onClearModifiers = onClearModifiers,
                                    )
                                }
                                KeyStripDivider(darkGlass = true)
                            } else if (inputPanel == RemoteDesktopInputPanel.None) {
                                DockKeyCap(
                                    label = L10n.tr("传图/文件"),
                                    active = ui.fileInputBusy,
                                    darkGlass = darkGlass,
                                    compact = singleRowSystemIme,
                                    tag = "remote-desktop-strip-attach",
                                    onClick = onOpenFileInput,
                                )
                                KeyStripDivider(darkGlass = darkGlass)
                            }

                            DockKeyCap(
                                label = "⌫",
                                contentDescription = L10n.tr("退格"),
                                darkGlass = darkGlass,
                                compact = singleRowSystemIme,
                                repeatable = true,
                                tag = "remote-desktop-key-backspace",
                                onClick = { onPressKey("Backspace", emptyList(), true) },
                            )
                            DockKeyCap(
                                label = "Enter",
                                icon = Icons.AutoMirrored.Rounded.KeyboardReturn,
                                darkGlass = darkGlass,
                                compact = singleRowSystemIme,
                                tag = "remote-desktop-key-enter",
                                onClick = { onPressKey("Enter", emptyList(), true) },
                            )

                            KeyStripDivider(darkGlass = darkGlass)

                            DockKeyCap(
                                label = "Ctrl",
                                active = RemoteDesktopModifier.Ctrl in ui.stickyModifiers,
                                locked = RemoteDesktopModifier.Ctrl in ui.lockedModifiers,
                                darkGlass = darkGlass,
                                compact = singleRowSystemIme,
                                tag = "remote-desktop-mod-ctrl",
                                onClick = { onToggleModifier(RemoteDesktopModifier.Ctrl) },
                                onLongClick = { onLockModifier(RemoteDesktopModifier.Ctrl) },
                            )
                            DockKeyCap(
                                label = if (isMacHost) "Opt" else "Alt",
                                active = RemoteDesktopModifier.Alt in ui.stickyModifiers,
                                locked = RemoteDesktopModifier.Alt in ui.lockedModifiers,
                                darkGlass = darkGlass,
                                compact = singleRowSystemIme,
                                tag = "remote-desktop-mod-alt",
                                onClick = { onToggleModifier(RemoteDesktopModifier.Alt) },
                                onLongClick = { onLockModifier(RemoteDesktopModifier.Alt) },
                            )
                            DockKeyCap(
                                label = if (isMacHost) "Cmd" else "Win",
                                active = RemoteDesktopModifier.Meta in ui.stickyModifiers,
                                locked = RemoteDesktopModifier.Meta in ui.lockedModifiers,
                                darkGlass = darkGlass,
                                compact = singleRowSystemIme,
                                tag = "remote-desktop-mod-meta",
                                onClick = { onToggleModifier(RemoteDesktopModifier.Meta) },
                                onLongClick = { onLockModifier(RemoteDesktopModifier.Meta) },
                            )
                            DockKeyCap(
                                label = "Shift",
                                active = RemoteDesktopModifier.Shift in ui.stickyModifiers,
                                locked = RemoteDesktopModifier.Shift in ui.lockedModifiers,
                                darkGlass = darkGlass,
                                compact = singleRowSystemIme,
                                tag = "remote-desktop-mod-shift",
                                onClick = { onToggleModifier(RemoteDesktopModifier.Shift) },
                                onLongClick = { onLockModifier(RemoteDesktopModifier.Shift) },
                            )

                            KeyStripDivider(darkGlass = darkGlass)

                            DockKeyCap(label = "Esc", darkGlass = darkGlass, compact = singleRowSystemIme, onClick = { onPressKey("Escape", emptyList(), true) })
                            DockKeyCap(label = "Tab", darkGlass = darkGlass, compact = singleRowSystemIme, onClick = { onPressKey("Tab", emptyList(), true) })
                            DockKeyCap(
                                label = "Del",
                                contentDescription = L10n.tr("向前删除"),
                                darkGlass = darkGlass,
                                compact = singleRowSystemIme,
                                repeatable = true,
                                onClick = { onPressKey("Delete", emptyList(), true) },
                            )
                            DockKeyCap(label = "←", contentDescription = "Arrow Left", darkGlass = darkGlass, compact = singleRowSystemIme, repeatable = true, onClick = { onPressKey("ArrowLeft", emptyList(), true) })
                            DockKeyCap(label = "↓", contentDescription = "Arrow Down", darkGlass = darkGlass, compact = singleRowSystemIme, repeatable = true, onClick = { onPressKey("ArrowDown", emptyList(), true) })
                            DockKeyCap(label = "↑", contentDescription = "Arrow Up", darkGlass = darkGlass, compact = singleRowSystemIme, repeatable = true, onClick = { onPressKey("ArrowUp", emptyList(), true) })
                            DockKeyCap(label = "→", contentDescription = "Arrow Right", darkGlass = darkGlass, compact = singleRowSystemIme, repeatable = true, onClick = { onPressKey("ArrowRight", emptyList(), true) })
                        }

                        if (singleRowSystemIme) {
                            Box(
                                modifier = Modifier
                                    .sizeIn(minWidth = 34.dp, minHeight = 32.dp)
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(RemoteDesktopTokens.HudButtonFill)
                                    .clickable(role = Role.Button) { onSelectInputPanel(RemoteDesktopInputPanel.None) }
                                    .semantics { contentDescription = L10n.tr("收起键盘") }
                                    .padding(horizontal = 6.dp, vertical = 4.dp)
                                    .testTag("remote-desktop-collapse-panel"),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    Icons.Rounded.KeyboardArrowDown,
                                    contentDescription = null,
                                    tint = RemoteDesktopTokens.HudOnDark,
                                    modifier = Modifier.size(17.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (darkGlass) {
        val isSingleRowIme = inputPanel == RemoteDesktopInputPanel.SystemIme
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (isSingleRowIme) Modifier else Modifier.navigationBarsPadding())
                .padding(horizontal = 6.dp, vertical = if (isSingleRowIme) 4.dp else 5.dp),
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
private fun RemoteDesktopQuickTextRow(
    draft: String,
    onDraftChange: (String) -> Unit,
    onSend: () -> Unit,
    onSendWithEnter: () -> Unit,
    onPaste: () -> Unit,
    onOpenFileInput: () -> Unit = {},
    fileInputBusy: Boolean = false,
    darkGlass: Boolean,
) {
    val focusRequester = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(Unit) {
        focusRequester.requestFocus()
        keyboard?.show()
    }
    val fieldBg = if (darkGlass) Color.White.copy(alpha = 0.10f) else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.52f)
    val fieldBorder = if (darkGlass) RemoteDesktopTokens.HudGlassBorder else LocalOrbisPalette.current.hairline
    val textColor = if (darkGlass) Color.White else MaterialTheme.colorScheme.onSurface
    val hintColor = if (darkGlass) RemoteDesktopTokens.HudOnDarkMuted.copy(alpha = 0.7f) else MaterialTheme.colorScheme.onSurfaceVariant

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("remote-desktop-quick-text-row"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(9.dp))
                .background(if (darkGlass) RemoteDesktopTokens.HudButtonFill else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f))
                .clickable(enabled = !fileInputBusy, role = Role.Button, onClick = onOpenFileInput)
                .semantics { contentDescription = L10n.tr("输入图片或文件") }
                .testTag("remote-desktop-input-attach"),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.Rounded.Add,
                contentDescription = null,
                tint = if (fileInputBusy) hintColor.copy(alpha = 0.45f) else textColor.copy(alpha = 0.88f),
                modifier = Modifier.size(18.dp),
            )
        }

        Row(
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 36.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(fieldBg)
                .border(0.8.dp, fieldBorder, RoundedCornerShape(10.dp))
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                if (draft.isEmpty()) {
                    Text(
                        text = L10n.tr("输入或语音转文字，发到电脑…"),
                        style = MaterialTheme.typography.bodySmall,
                        color = hintColor,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                BasicTextField(
                    value = draft,
                    onValueChange = onDraftChange,
                    modifier = Modifier
                        .fillMaxWidth()
                        .focusRequester(focusRequester)
                        .testTag("remote-desktop-quick-text-input"),
                    maxLines = 2,
                    textStyle = MaterialTheme.typography.bodySmall.copy(color = textColor),
                    cursorBrush = SolidColor(MaterialTheme.colorScheme.primary),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { onSendWithEnter() }),
                )
            }
            if (draft.isEmpty()) {
                Text(
                    text = L10n.tr("粘贴"),
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = if (darkGlass) Color.White.copy(alpha = 0.85f) else MaterialTheme.colorScheme.primary,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(role = Role.Button, onClick = onPaste)
                        .padding(horizontal = 5.dp, vertical = 2.dp),
                )
            } else {
                Icon(
                    imageVector = OrbisSymbols.Close,
                    contentDescription = L10n.tr("清除"),
                    tint = hintColor,
                    modifier = Modifier
                        .size(16.dp)
                        .clip(CircleShape)
                        .clickable(role = Role.Button) { onDraftChange("") },
                )
            }
        }

        val canSend = draft.isNotEmpty()
        Box(
            modifier = Modifier
                .height(34.dp)
                .clip(RoundedCornerShape(9.dp))
                .background(
                    if (canSend) MaterialTheme.colorScheme.primary.copy(alpha = if (darkGlass) 0.30f else 0.16f)
                    else if (darkGlass) RemoteDesktopTokens.HudButtonFill else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.4f),
                )
                .clickable(enabled = canSend, role = Role.Button, onClick = onSend)
                .padding(horizontal = 9.dp)
                .testTag("remote-desktop-quick-text-send"),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = L10n.tr("发送"),
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                color = if (canSend) (if (darkGlass) Color.White else MaterialTheme.colorScheme.primary) else hintColor.copy(alpha = 0.45f),
                maxLines = 1,
            )
        }

        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(9.dp))
                .background(if (canSend) MaterialTheme.colorScheme.primary else if (darkGlass) RemoteDesktopTokens.HudButtonFill else MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f))
                .clickable(role = Role.Button, onClick = onSendWithEnter)
                .semantics { contentDescription = L10n.tr("发送并回车") }
                .testTag("remote-desktop-quick-text-enter"),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardReturn,
                contentDescription = null,
                tint = if (canSend) MaterialTheme.colorScheme.onPrimary else textColor.copy(alpha = 0.78f),
                modifier = Modifier.size(16.dp),
            )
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
    quickTextMode: Boolean = false,
    fileInputBusy: Boolean = false,
    onToggleQuickTextMode: () -> Unit = {},
    onOpenFileInput: () -> Unit = {},
    onSelectPanel: (RemoteDesktopInputPanel) -> Unit,
    onClearModifiers: () -> Unit,
) {
    val activeBadge = remember(stickyModifiers, lockedModifiers, isMacHost) {
        formatActiveModifiersBadge(stickyModifiers, lockedModifiers, isMacHost)
    }

    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val compactTabs = darkGlass || maxWidth < 430.dp
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .contentOwnsHorizontalDrag(enabled = true),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(if (compactTabs) 4.dp else 6.dp),
            ) {
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(if (compactTabs) 4.dp else 6.dp),
                ) {
                    listOf(
                        RemoteDesktopInputPanel.PcKeyboard to L10n.tr("电脑键盘"),
                        RemoteDesktopInputPanel.Shortcuts to L10n.tr("组合键"),
                        RemoteDesktopInputPanel.SystemIme to L10n.tr("手机输入法"),
                    ).forEach { (panel, title) ->
                        val selected = activePanel == panel && !(panel == RemoteDesktopInputPanel.SystemIme && quickTextMode)
                        ModeHeaderTabPill(
                            label = title,
                            selected = selected,
                            darkGlass = darkGlass,
                            compact = compactTabs,
                            tag = "remote-desktop-tab-${panel.name.lowercase()}",
                            onClick = {
                                if (panel == RemoteDesktopInputPanel.SystemIme && quickTextMode) {
                                    onToggleQuickTextMode()
                                } else {
                                    onSelectPanel(panel)
                                }
                            },
                        )
                    }

                    ModeHeaderTabPill(
                        label = L10n.tr("草稿框"),
                        selected = activePanel == RemoteDesktopInputPanel.SystemIme && quickTextMode,
                        darkGlass = darkGlass,
                        compact = compactTabs,
                        tag = "remote-desktop-quick-text-toggle",
                        onClick = onToggleQuickTextMode,
                    )

                    ModeHeaderTabPill(
                        label = L10n.tr("传图/文件"),
                        selected = fileInputBusy,
                        darkGlass = darkGlass,
                        compact = compactTabs,
                        tag = "remote-desktop-header-attach",
                        onClick = onOpenFileInput,
                    )

                    if (activeBadge.isNotEmpty()) {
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
    compact: Boolean = false,
    tag: String,
    onClick: () -> Unit,
) {
    val minH = if (compact) 29.dp else 32.dp
    val hPad = if (compact) 9.dp else 11.dp
    if (darkGlass) {
        val bg = if (selected) MaterialTheme.colorScheme.primary else RemoteDesktopTokens.HudButtonFill
        val fg = if (selected) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDarkMuted
        Box(
            modifier = Modifier
                .heightIn(min = minH)
                .clip(RoundedCornerShape(8.dp))
                .background(bg)
                .clickable(role = Role.Tab, onClick = onClick)
                .semantics { this.selected = selected }
                .padding(horizontal = hPad, vertical = 4.dp)
                .testTag(tag),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                label,
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = if (compact) 11.sp else 11.5.sp,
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
                .heightIn(min = minH)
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
                    .heightIn(min = minH)
                    .padding(horizontal = hPad),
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
internal fun OrbisPcFunctionStripRow(
    isMacHost: Boolean,
    isCompactHeight: Boolean,
    darkGlass: Boolean,
    idPrefix: String,
    onPressKey: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val fnStrip = remember(isMacHost) { remoteDesktopPcFunctionStripKeys(isMacHost) }
    val fnRowHeight = if (isCompactHeight) 25.dp else 30.dp

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        Row(
            modifier = modifier
                .contentOwnsHorizontalDrag(enabled = true)
                .horizontalScroll(rememberScrollState())
                .padding(vertical = 1.dp)
                .testTag("$idPrefix-fn-strip"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(if (isCompactHeight) 4.dp else 5.dp),
        ) {
            fnStrip.forEach { spec ->
                val sendKey = (spec.action as? RemoteDesktopPcKeyAction.SendKey)?.wireKey ?: return@forEach
                val isArrow = spec.icon != null
                PcVirtualKeyCap(
                    modifier = Modifier
                        .height(fnRowHeight)
                        .widthIn(
                            min = if (isArrow) {
                                if (isCompactHeight) 31.dp else 34.dp
                            } else {
                                if (isCompactHeight) 36.dp else 40.dp
                            },
                        ),
                    primaryLabel = spec.label,
                    role = RemoteDesktopPcKeyRole.Peripheral,
                    icon = spec.icon,
                    active = false,
                    locked = false,
                    darkGlass = darkGlass,
                    compact = isCompactHeight,
                    repeatable = spec.repeatable,
                    horizontalPadding = if (isArrow) 4.dp else 8.dp,
                    contentDescription = spec.spokenZh?.let(L10n::tr) ?: spec.label,
                    tag = "$idPrefix-${spec.id}",
                    onPress = { onPressKey(sendKey) },
                    onLongPress = null,
                )
            }
        }
    }
}

@Composable
internal fun OrbisCleanPcKeyboardGrid(
    isMacHost: Boolean,
    stickyModifiers: Set<RemoteDesktopModifier>,
    lockedModifiers: Set<RemoteDesktopModifier>,
    symbolLayer: Boolean,
    onToggleSymbolLayer: () -> Unit,
    isCompactHeight: Boolean,
    darkGlass: Boolean,
    idPrefix: String,
    onToggleModifier: (RemoteDesktopModifier) -> Unit,
    onLockModifier: (RemoteDesktopModifier) -> Unit,
    onPressKey: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val shiftActive = RemoteDesktopModifier.Shift in stickyModifiers
    val mainRows = remember(isMacHost, symbolLayer) { remoteDesktopPcMainRows(isMacHost, symbolLayer) }
    val rowHeight = if (isCompactHeight) 27.dp else 38.dp
    val rowGap = if (isCompactHeight) 3.5.dp else 4.5.dp

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        Column(
            modifier = modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(rowGap),
        ) {
            mainRows.forEach { rowSpecs ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(rowGap),
                ) {
                    rowSpecs.forEach { spec ->
                        if (spec.role == RemoteDesktopPcKeyRole.Spacer) {
                            Spacer(
                                modifier = Modifier
                                    .weight(spec.weight)
                                    .height(rowHeight),
                            )
                        } else {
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
                                    if (symbolLayer) "ABC" else "#+="
                                isLetter -> if (shiftActive) spec.label.uppercase() else spec.label
                                shiftActive && spec.shiftLabel != null -> spec.shiftLabel
                                else -> spec.label
                            }

                            PcVirtualKeyCap(
                                modifier = Modifier
                                    .weight(spec.weight)
                                    .height(rowHeight),
                                primaryLabel = displayPrimary,
                                role = spec.role,
                                icon = spec.icon,
                                active = isModActive,
                                locked = isModLocked,
                                darkGlass = darkGlass,
                                compact = isCompactHeight,
                                repeatable = spec.repeatable,
                                contentDescription = spec.spokenZh?.let(L10n::tr)
                                    ?: displayPrimary.ifEmpty { "Space" },
                                tag = "$idPrefix-${spec.id}",
                                onPress = {
                                    when (val act = spec.action) {
                                        is RemoteDesktopPcKeyAction.Modifier -> onToggleModifier(act.modifier)
                                        is RemoteDesktopPcKeyAction.ToggleSymbols -> onToggleSymbolLayer()
                                        is RemoteDesktopPcKeyAction.SendKey -> onPressKey(act.wireKey)
                                        is RemoteDesktopPcKeyAction.Spacer -> Unit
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
    val rowGap = if (isCompactHeight) 3.dp else 4.5.dp

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("remote-desktop-pc-keyboard"),
        verticalArrangement = Arrangement.spacedBy(rowGap),
    ) {
        OrbisPcFunctionStripRow(
            isMacHost = isMacHost,
            isCompactHeight = isCompactHeight,
            darkGlass = darkGlass,
            idPrefix = "remote-desktop-pckey",
            onPressKey = onPressKey,
            modifier = Modifier.fillMaxWidth(),
        )

        OrbisCleanPcKeyboardGrid(
            isMacHost = isMacHost,
            stickyModifiers = stickyModifiers,
            lockedModifiers = lockedModifiers,
            symbolLayer = symbolLayer,
            onToggleSymbolLayer = { symbolLayer = !symbolLayer },
            isCompactHeight = isCompactHeight,
            darkGlass = darkGlass,
            idPrefix = "remote-desktop-pckey",
            onToggleModifier = onToggleModifier,
            onLockModifier = onLockModifier,
            onPressKey = onPressKey,
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun PcVirtualKeyCap(
    modifier: Modifier,
    primaryLabel: String,
    role: RemoteDesktopPcKeyRole = RemoteDesktopPcKeyRole.Character,
    icon: RemoteDesktopPcKeyIcon? = null,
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
    val palette = LocalOrbisPalette.current
    val currentOnPress by rememberUpdatedState(onPress)
    val currentOnLongPress by rememberUpdatedState(onLongPress)
    val scope = rememberCoroutineScope()
    var isPressedDown by remember { mutableStateOf(false) }

    val shape = RoundedCornerShape(if (compact) 7.5.dp else 8.5.dp)
    val isCharacter = role == RemoteDesktopPcKeyRole.Character
    val sunken = active || isPressedDown

    val fg = when {
        darkGlass && active -> MaterialTheme.colorScheme.onPrimary
        darkGlass && isCharacter -> RemoteDesktopTokens.HudOnDark
        darkGlass -> RemoteDesktopTokens.HudOnDarkMuted
        active -> palette.accent
        isCharacter -> palette.ink
        else -> palette.muted
    }

    val iconVector: ImageVector? = when (icon) {
        RemoteDesktopPcKeyIcon.Shift ->
            if (locked) RemoteDesktopSymbols.KeyShiftLocked else RemoteDesktopSymbols.KeyShift
        RemoteDesktopPcKeyIcon.Backspace -> RemoteDesktopSymbols.KeyBackspace
        RemoteDesktopPcKeyIcon.Enter -> RemoteDesktopSymbols.KeyReturn
        RemoteDesktopPcKeyIcon.ArrowLeft -> RemoteDesktopSymbols.KeyArrowLeft
        RemoteDesktopPcKeyIcon.ArrowDown -> RemoteDesktopSymbols.KeyArrowDown
        RemoteDesktopPcKeyIcon.ArrowUp -> RemoteDesktopSymbols.KeyArrowUp
        RemoteDesktopPcKeyIcon.ArrowRight -> RemoteDesktopSymbols.KeyArrowRight
        null -> null
    }

    val interactionModifier = if (repeatable) {
        Modifier.pointerInput(repeatable) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                isPressedDown = true
                var repeatStarted = false
                var cancelledByScroll = false
                val slop = viewConfiguration.touchSlop
                val repeatJob = scope.launch {
                    delay(320L)
                    if (!cancelledByScroll) {
                        repeatStarted = true
                        currentOnPress()
                        while (isActive && !cancelledByScroll) {
                            delay(45L)
                            if (!cancelledByScroll) {
                                currentOnPress()
                            }
                        }
                    }
                }
                try {
                    while (true) {
                        val ev = awaitPointerEvent()
                        val change = ev.changes.firstOrNull { it.id == down.id } ?: break
                        if (!repeatStarted &&
                            (change.isConsumed || (change.position - down.position).getDistance() > slop)
                        ) {
                            cancelledByScroll = true
                            repeatJob.cancel()
                            break
                        }
                        if (!change.pressed) {
                            change.consume()
                            break
                        }
                        if (repeatStarted) {
                            change.consume()
                        }
                    }
                    if (!cancelledByScroll && !repeatStarted) {
                        currentOnPress()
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

    val semanticsAndTag = Modifier
        .then(interactionModifier)
        .semantics(mergeDescendants = true) {
            if (contentDescription != null) this.contentDescription = contentDescription
            if (active) this.selected = true
            if (locked) this.stateDescription = L10n.tr("已锁定")
        }
        .then(if (tag != null) Modifier.testTag(tag) else Modifier)

    val innerContent: @Composable BoxScope.() -> Unit = {
        if (iconVector != null) {
            val iconSize = if (compact) 15.dp else 17.dp
            Icon(
                imageVector = iconVector,
                contentDescription = null,
                tint = fg,
                modifier = Modifier.size(iconSize),
            )
        } else if (primaryLabel.isNotEmpty()) {
            Text(
                primaryLabel,
                style = MaterialTheme.typography.labelMedium.copy(
                    fontSize = if (isCharacter) {
                        if (compact) 13.5.sp else 16.sp
                    } else {
                        if (compact) 10.5.sp else 12.sp
                    },
                    fontFamily = if (isCharacter) FontFamily.Default else FontFamily.Monospace,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = fg,
                maxLines = 1,
                softWrap = false,
                textAlign = TextAlign.Center,
            )
        }
        if (locked) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = 2.5.dp)
                    .size(width = 13.dp, height = 2.5.dp)
                    .clip(CircleShape)
                    .background(if (darkGlass) MaterialTheme.colorScheme.onPrimary else palette.accent),
            )
        }
    }

    // Stable outer gesture/semantics container so toggling `sunken` (`isPressedDown`) never
    // unmounts `pointerInput` / `combinedClickable` mid-hold during key auto-repeat.
    Box(
        modifier = modifier.then(semanticsAndTag),
        contentAlignment = Alignment.Center,
    ) {
        if (darkGlass) {
            val bg = when {
                active -> MaterialTheme.colorScheme.primary
                sunken -> RemoteDesktopTokens.HudButtonActiveFill
                isCharacter -> RemoteDesktopTokens.HudButtonFill.copy(alpha = 0.16f)
                else -> RemoteDesktopTokens.HudButtonFill.copy(alpha = 0.09f)
            }
            val borderColor = when {
                active -> MaterialTheme.colorScheme.primary.copy(alpha = 0.9f)
                else -> RemoteDesktopTokens.HudGlassBorder
            }
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .clip(shape)
                    .background(bg)
                    .border(0.75.dp, borderColor, shape)
                    .padding(horizontal = horizontalPadding),
                contentAlignment = Alignment.Center,
                content = innerContent,
            )
        } else if (sunken || isCharacter) {
            NeumorphSurface(
                modifier = Modifier.fillMaxSize(),
                shape = shape,
                style = if (sunken) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                shadowScale = when {
                    sunken && locked -> 0.62f
                    sunken -> 0.44f
                    else -> 0.36f
                },
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = horizontalPadding),
                    contentAlignment = Alignment.Center,
                    content = innerContent,
                )
            }
        } else {
            // Unarmed peripheral/modifier keys sit calmly on flat `surface-lift` so character keys stand out
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .clip(shape)
                    .background(palette.material.lift)
                    .border(0.65.dp, palette.hairline.copy(alpha = 0.62f), shape)
                    .padding(horizontal = horizontalPadding),
                contentAlignment = Alignment.Center,
                content = innerContent,
            )
        }
    }
}

@Composable
internal fun OrbisCoreShortcutsGrid(
    shortcuts: List<RemoteDesktopShortcutItem>,
    isCompactHeight: Boolean,
    darkGlass: Boolean,
    idPrefix: String,
    onTriggerShortcut: (RemoteDesktopShortcutItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    val rows = remember(shortcuts) { shortcuts.chunked(4) }
    val gap = if (isCompactHeight) 5.dp else 6.dp

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        Column(
            modifier = modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(gap),
        ) {
            rows.forEach { rowItems ->
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(gap),
                ) {
                    rowItems.forEach { item ->
                        ShortcutActionTile(
                            modifier = Modifier.weight(1f),
                            title = L10n.tr(item.titleZh),
                            chord = item.chordLabel,
                            compact = isCompactHeight,
                            darkGlass = darkGlass,
                            tag = "$idPrefix-${item.id}",
                            onClick = { onTriggerShortcut(item) },
                        )
                    }
                    repeat(4 - rowItems.size) {
                        Spacer(Modifier.weight(1f))
                    }
                }
            }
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
    OrbisCoreShortcutsGrid(
        shortcuts = shortcuts,
        isCompactHeight = isCompactHeight,
        darkGlass = darkGlass,
        idPrefix = "remote-desktop-shortcut",
        onTriggerShortcut = onTriggerShortcut,
        modifier = Modifier.testTag("remote-desktop-shortcuts-panel"),
    )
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
    val palette = LocalOrbisPalette.current
    val shape = RoundedCornerShape(if (compact) 9.dp else 11.dp)
    val titleColor = if (darkGlass) RemoteDesktopTokens.HudOnDark else palette.ink
    val chordColor = if (darkGlass) RemoteDesktopTokens.HudOnDarkMuted.copy(alpha = 0.72f) else palette.muted

    val tileBody: @Composable () -> Unit = {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = if (compact) 42.dp else 50.dp)
                .padding(horizontal = 5.dp, vertical = if (compact) 4.dp else 6.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text(
                title,
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = if (compact) 11.5.sp else 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                ),
                color = titleColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                chord,
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = if (compact) 9.5.sp else 10.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Medium,
                ),
                color = chordColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }

    if (darkGlass) {
        Box(
            modifier = modifier
                .clip(shape)
                .background(RemoteDesktopTokens.HudButtonFill)
                .border(0.75.dp, RemoteDesktopTokens.HudGlassBorder, shape)
                .clickable(role = Role.Button, onClick = onClick)
                .testTag(tag),
        ) {
            tileBody()
        }
    } else {
        NeumorphSurface(
            modifier = modifier.testTag(tag),
            shape = shape,
            style = NeumorphStyle.Raised,
            shadowScale = 0.34f,
            onClick = onClick,
        ) {
            tileBody()
        }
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
    icon: ImageVector,
    selected: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    val contentColor = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
    val bgColor = if (selected) MaterialTheme.colorScheme.surface else Color.Transparent
    Row(
        modifier = Modifier
            .heightIn(min = 38.dp)
            .clip(RoundedCornerShape(9.dp))
            .background(bgColor)
            .clickable(role = Role.Tab, onClick = onClick)
            .semantics { this.selected = selected }
            .padding(horizontal = 10.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Icon(icon, contentDescription = null, tint = contentColor, modifier = Modifier.size(15.dp))
        Text(
            label,
            style = MaterialTheme.typography.labelSmall.copy(
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            ),
            color = contentColor,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun DockToolButton(
    label: String,
    icon: ImageVector,
    active: Boolean,
    tag: String,
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    val contentColor = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface
    NeumorphSurface(
        modifier = Modifier
            .heightIn(min = 42.dp)
            .semantics { if (active) this.selected = true }
            .testTag(tag),
        shape = RoundedCornerShape(11.dp),
        style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        flat = !active,
        selectionSelected = if (active) true else null,
        shadowScale = 0.38f,
        onLongClick = onLongClick,
        onClick = onClick,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 42.dp)
                .padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Icon(icon, contentDescription = null, tint = contentColor, modifier = Modifier.size(15.dp))
            Text(
                label,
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

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun DockKeyCap(
    label: String,
    active: Boolean = false,
    locked: Boolean = false,
    repeatable: Boolean = false,
    darkGlass: Boolean = false,
    compact: Boolean = false,
    icon: androidx.compose.ui.graphics.vector.ImageVector? = null,
    contentDescription: String? = null,
    tag: String? = null,
    onLongClick: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    val currentOnClick by rememberUpdatedState(onClick)
    val scope = rememberCoroutineScope()
    val minW = if (compact) 34.dp else RemoteUi.TouchTarget
    val minH = if (compact) 31.dp else RemoteUi.TouchTarget
    val hPad = if (compact) 8.dp else 11.dp

    val repeatModifier = if (repeatable) {
        Modifier.pointerInput(repeatable) {
            val slop = viewConfiguration.touchSlop
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                val startPos = down.position
                var repeating = false
                var scrolledAway = false
                val job = scope.launch {
                    val initialDelay = remoteDesktopProgressiveRepeatDelayMs(0L)
                    delay(initialDelay)
                    repeating = true
                    var elapsed = initialDelay
                    currentOnClick()
                    while (isActive) {
                        val stepDelay = remoteDesktopProgressiveRepeatDelayMs(elapsed)
                        delay(stepDelay)
                        elapsed += stepDelay
                        currentOnClick()
                    }
                }
                try {
                    while (true) {
                        val ev = awaitPointerEvent()
                        val tracked = ev.changes.firstOrNull { it.id == down.id } ?: ev.changes.firstOrNull()
                        if (tracked == null || !tracked.pressed) {
                            if (!repeating && !scrolledAway) {
                                tracked?.consume()
                                currentOnClick()
                            }
                            break
                        }
                        if (!repeating) {
                            val dist = (tracked.position - startPos).getDistance()
                            if (dist > slop || tracked.isConsumed) {
                                scrolledAway = true
                                job.cancel()
                                break
                            }
                        } else {
                            tracked.consume()
                        }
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
                .sizeIn(minWidth = minW, minHeight = minH)
                .clip(RoundedCornerShape(if (compact) 8.dp else 10.dp))
                .background(bg)
                .then(repeatModifier)
                .semantics(mergeDescendants = true) {
                    if (contentDescription != null) this.contentDescription = contentDescription
                    if (active) this.selected = true
                    if (locked) this.stateDescription = L10n.tr("已锁定")
                }
                .then(if (tag != null) Modifier.testTag(tag) else Modifier)
                .padding(horizontal = hPad),
            contentAlignment = Alignment.Center,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
                if (icon != null) {
                    Icon(icon, contentDescription = null, tint = fg, modifier = Modifier.size(if (compact) 13.5.dp else 15.dp))
                    Spacer(Modifier.width(3.dp))
                }
                Text(
                    label,
                    style = MaterialTheme.typography.labelMedium.copy(
                        fontSize = if (compact) 11.5.sp else 12.sp,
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

/**
 * HyperOS / Freeform-style Porcelain floating phone mini-window (`小窗`) over the live Remote Desktop stage.
 * Hosts the real Orbis workspace tree (`ChatScreen`, `RuntimeListScreen`, `OrbisBotWorkspaceScreen`,
 * `SessionDraftCard`, drawers, model selector, tool cards, and composer) scaled to a crisp virtual
 * portrait phone width (`388dp` standard / `428dp` wide) with 2D free drag, upward swipe-to-dismiss,
 * left/right push-to-edge capsule docking, corner resize handles, and dynamic soft-keyboard lift.
 */
@Composable
private fun OrbisFloatingMiniWindow(
    isLandscapeStage: Boolean,
    visualAlpha: Float = 1f,
    onHorizontalSideChanged: (Int) -> Unit = {},
    onClose: () -> Unit,
    onDockToEdge: (side: Int, yRatio: Float) -> Unit,
    onExpandFullScreen: () -> Unit,
    content: @Composable () -> Unit,
) {
    val parentDensity = LocalDensity.current
    val parentConfig = LocalConfiguration.current
    val palette = LocalOrbisPalette.current
    val haptic = LocalHapticFeedback.current

    var wideMode by rememberSaveable { mutableStateOf(false) }
    var menuExpanded by remember { mutableStateOf(false) }
    var xRatio by rememberSaveable { mutableFloatStateOf(1f) } // Docked cleanly on right side with breathing margin
    var hasCustomYRatio by rememberSaveable { mutableStateOf(false) }
    var customYRatio by rememberSaveable { mutableFloatStateOf(0.60f) }
    var deltaWidthDp by rememberSaveable { mutableFloatStateOf(0f) }
    var deltaHeightDp by rememberSaveable { mutableFloatStateOf(0f) }

    var isDraggingBar by remember { mutableStateOf(false) }
    var dragDxPx by remember { mutableFloatStateOf(0f) }
    var dragDyPx by remember { mutableFloatStateOf(0f) }
    var thresholdHapticFired by remember { mutableStateOf(false) }

    var isDraggingBottomBar by remember { mutableStateOf(false) }
    var bottomBarDxPx by remember { mutableFloatStateOf(0f) }
    var bottomBarDyPx by remember { mutableFloatStateOf(0f) }
    var bottomBarVelDy by remember { mutableFloatStateOf(0f) }
    var bottomThresholdHapticFired by remember { mutableStateOf(false) }

    val safeInsets = WindowInsets.systemBars.union(WindowInsets.displayCutout)
    val imeInsets = WindowInsets.ime

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .testTag("remote-desktop-mini-window-stage"),
    ) {
        val containerWidthPx = constraints.maxWidth.toFloat().coerceAtLeast(1f)
        val containerHeightPx = constraints.maxHeight.toFloat().coerceAtLeast(1f)
        val containerWidthDp = maxWidth
        val containerHeightDp = maxHeight

        val leftSafePx = safeInsets.getLeft(parentDensity, androidx.compose.ui.unit.LayoutDirection.Ltr).toFloat()
        val rightSafePx = safeInsets.getRight(parentDensity, androidx.compose.ui.unit.LayoutDirection.Ltr).toFloat()
        val topSafePx = safeInsets.getTop(parentDensity).toFloat()
        val bottomSafePx = safeInsets.getBottom(parentDensity).toFloat()
        val imeBottomPx = imeInsets.getBottom(parentDensity).toFloat()
        val imeOpen = imeBottomPx > bottomSafePx + with(parentDensity) { 24.dp.toPx() }

        val outerMarginPx = with(parentDensity) { (if (imeOpen && isLandscapeStage) 4.dp else 8.dp).toPx() }
        val bottomReservedPx = maxOf(bottomSafePx, imeBottomPx) + outerMarginPx
        val topReservedPx = topSafePx + outerMarginPx

        val availWidthDp = with(parentDensity) {
            (containerWidthPx - leftSafePx - rightSafePx - outerMarginPx * 2f).coerceAtLeast(180f).toDp()
        }
        val availHeightDp = with(parentDensity) {
            (containerHeightPx - topReservedPx - bottomReservedPx).coerceAtLeast(128f).toDp()
        }

        // Multi-device adaptive proportions across 4 form factors:
        // 1. Compact Phone / Fold Cover Screen (short side < 370dp)
        // 2. Standard Candybar Phone (sw 370..599dp)
        // 3. Unfolded ~1:1 Square Foldable (sw >= 600dp, aspect < 1.38)
        // 4. Widescreen Tablet / Large Display (sw >= 600dp, aspect >= 1.38)
        val minSideDp = minOf(containerWidthDp, containerHeightDp)
        val maxSideDp = maxOf(containerWidthDp, containerHeightDp)
        val stageAspect = maxSideDp.value / minSideDp.value.coerceAtLeast(1f)
        val isLargeStage = parentConfig.smallestScreenWidthDp >= 600 || minSideDp >= 580.dp
        val isSquareFoldableStage = isLargeStage && stageAspect < 1.38f
        val isTabletStage = isLargeStage && !isSquareFoldableStage
        val isCompactPhoneStage = !isLargeStage && minSideDp < 370.dp
        val isWideViewport = containerWidthDp >= containerHeightDp

        val defaultYRatio = when {
            isSquareFoldableStage -> 0.88f
            isTabletStage -> 0.74f
            isCompactPhoneStage -> 0.54f
            isWideViewport -> 0.60f
            else -> 0.76f
        }
        val effectiveYRatio = if (hasCustomYRatio) customYRatio else defaultYRatio

        val baseWidthDp = when {
            isTabletStage -> if (wideMode) {
                (containerWidthDp * 0.31f).coerceIn(330.dp, 412.dp)
            } else {
                (containerWidthDp * 0.25f).coerceIn(268.dp, 336.dp)
            }
            isSquareFoldableStage -> if (wideMode) {
                (containerWidthDp * (if (isWideViewport) 0.38f else 0.46f)).coerceIn(296.dp, 356.dp)
            } else {
                (containerWidthDp * (if (isWideViewport) 0.31f else 0.38f)).coerceIn(244.dp, 292.dp)
            }
            isCompactPhoneStage -> if (wideMode) {
                (containerWidthDp * 0.31f).coerceIn(236.dp, 272.dp)
            } else {
                (containerWidthDp * 0.25f).coerceIn(196.dp, 224.dp)
            }
            isWideViewport -> if (wideMode) {
                (containerWidthDp * 0.32f).coerceIn(258.dp, 304.dp)
            } else {
                (containerWidthDp * 0.255f).coerceIn(212.dp, 248.dp)
            }
            else -> if (wideMode) {
                (containerWidthDp * 0.70f).coerceIn(258.dp, 304.dp)
            } else {
                (containerWidthDp * 0.58f).coerceIn(214.dp, 252.dp)
            }
        }
        val baseHeightDp = when {
            imeOpen && !isLargeStage && isWideViewport -> availHeightDp
            isTabletStage -> if (imeOpen) {
                (availHeightDp * 0.90f).coerceIn(240.dp, 480.dp).coerceAtMost(availHeightDp)
            } else {
                (availHeightDp * 0.66f).coerceIn(356.dp, 512.dp).coerceAtMost(availHeightDp)
            }
            isSquareFoldableStage -> if (imeOpen) {
                (availHeightDp * 0.88f).coerceIn(220.dp, 420.dp).coerceAtMost(availHeightDp)
            } else {
                (availHeightDp * 0.54f).coerceIn(316.dp, 428.dp).coerceAtMost(availHeightDp)
            }
            isCompactPhoneStage -> (availHeightDp * 0.84f).coerceIn(196.dp, 292.dp).coerceAtMost(availHeightDp)
            isWideViewport -> (availHeightDp * 0.82f).coerceIn(216.dp, 324.dp).coerceAtMost(availHeightDp)
            else -> (containerHeightDp * 0.45f).coerceIn(284.dp, 398.dp).coerceAtMost(availHeightDp)
        }

        val minWidthDp = (when {
            isTabletStage -> 136.dp
            isCompactPhoneStage -> 112.dp
            else -> 116.dp
        }).coerceAtMost(availWidthDp)
        val minHeightDp = (when {
            imeOpen -> 104.dp
            isTabletStage -> 132.dp
            else -> 112.dp
        }).coerceAtMost(availHeightDp)
        val effectiveDeltaHeightDp = if (imeOpen && !isLargeStage && isWideViewport) {
            deltaHeightDp.coerceAtLeast(0f)
        } else {
            deltaHeightDp
        }

        val winWidthDp = (baseWidthDp + deltaWidthDp.dp).coerceIn(minWidthDp, availWidthDp)
        val winHeightDp = (baseHeightDp + effectiveDeltaHeightDp.dp).coerceIn(minHeightDp, availHeightDp)
        val winWidthPx = with(parentDensity) { winWidthDp.toPx() }
        val winHeightPx = with(parentDensity) { winHeightDp.toPx() }

        val minX = leftSafePx + outerMarginPx
        val maxX = (containerWidthPx - rightSafePx - outerMarginPx - winWidthPx).coerceAtLeast(minX)
        val minY = topReservedPx
        val maxY = (containerHeightPx - bottomReservedPx - winHeightPx).coerceAtLeast(minY)

        val baseLeftPx = minX + (maxX - minX) * xRatio.coerceIn(0f, 1f)
        val baseTopPx = minY + (maxY - minY) * effectiveYRatio.coerceIn(0f, 1f)

        val liveLeftPx = if (isDraggingBar) baseLeftPx + dragDxPx else baseLeftPx
        val liveTopPx = if (isDraggingBar) baseTopPx + dragDyPx else baseTopPx

        val currentSide = if (liveLeftPx + winWidthPx * 0.5f < containerWidthPx * 0.5f) -1 else 1
        LaunchedEffect(currentSide) {
            onHorizontalSideChanged(currentSide)
        }

        val dismissPullPx = with(parentDensity) { 42.dp.toPx() }
        val dismissTopLimitPx = topSafePx - with(parentDensity) { 18.dp.toPx() }
        val edgePullPx = with(parentDensity) { 36.dp.toPx() }
        val edgeOvershootPx = with(parentDensity) { 28.dp.toPx() }

        val willDismissUp = isDraggingBar && dragDyPx < -dismissPullPx && liveTopPx < dismissTopLimitPx
        val willDockLeft = !willDismissUp && isDraggingBar && dragDxPx < -edgePullPx && liveLeftPx < (leftSafePx - edgeOvershootPx)
        val willDockRight = !willDismissUp && !willDockLeft && isDraggingBar && dragDxPx > edgePullPx &&
            (liveLeftPx + winWidthPx) > (containerWidthPx - rightSafePx + edgeOvershootPx)
        val inSnapGestureZone = willDismissUp || willDockLeft || willDockRight

        LaunchedEffect(inSnapGestureZone) {
            if (inSnapGestureZone && !thresholdHapticFired) {
                thresholdHapticFired = true
                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            } else if (!inSnapGestureZone) {
                thresholdHapticFired = false
            }
        }

        val bottomCloseDistPx = with(parentDensity) { 44.dp.toPx() }
        val bottomFlickDistPx = with(parentDensity) { 16.dp.toPx() }
        val bottomFlickStepPx = with(parentDensity) { 5.5.dp.toPx() }
        val bottomExpandDistPx = with(parentDensity) { 78.dp.toPx() }
        val bottomPullUpPx = if (isDraggingBottomBar) (-bottomBarDyPx).coerceAtLeast(0f) else 0f
        val bottomPullDownPx = if (isDraggingBottomBar) bottomBarDyPx.coerceAtLeast(0f) else 0f
        val willBottomClose = isDraggingBottomBar && bottomPullUpPx >= bottomCloseDistPx
        val willBottomExpand = !willBottomClose && isDraggingBottomBar && bottomPullDownPx >= bottomExpandDistPx
        val inBottomThresholdZone = willBottomClose || willBottomExpand

        LaunchedEffect(inBottomThresholdZone) {
            if (inBottomThresholdZone && !bottomThresholdHapticFired) {
                bottomThresholdHapticFired = true
                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            } else if (!inBottomThresholdZone) {
                bottomThresholdHapticFired = false
            }
        }

        val grabBarHeightDp = if (imeOpen && !isLargeStage && isWideViewport) 18.dp else 24.dp
        val bottomBarHeightDp = if (imeOpen && !isLargeStage && isWideViewport) 0.dp else 13.dp
        val bodyHeightDp = (winHeightDp - grabBarHeightDp - bottomBarHeightDp).coerceAtLeast(72.dp)
        val targetVirtualWidthDp = when {
            isTabletStage -> if (wideMode) 432f else 396f
            isCompactPhoneStage -> if (wideMode) 412f else 384f
            else -> if (wideMode) 420f else 392f
        }
        val minScaleBound = if (isTabletStage) 0.34f else 0.28f
        val maxScaleBound = if (isTabletStage) 0.92f else if (isSquareFoldableStage) 0.88f else 0.84f
        val miniScale = (winWidthDp.value / targetVirtualWidthDp).coerceIn(minScaleBound, maxScaleBound)
        val miniDensity = remember(parentDensity.density, parentDensity.fontScale, miniScale) {
            Density(
                density = parentDensity.density * miniScale,
                fontScale = (parentDensity.fontScale * 1.05f).coerceAtMost(1.35f),
            )
        }
        val virtualWidthDpInt = (winWidthDp.value / miniScale).roundToInt().coerceAtLeast(340)
        val virtualHeightDpInt = (bodyHeightDp.value / miniScale).roundToInt().coerceAtLeast(176)
        val miniConfig = remember(parentConfig, virtualWidthDpInt, virtualHeightDpInt) {
            Configuration(parentConfig).apply {
                screenWidthDp = virtualWidthDpInt
                screenHeightDp = virtualHeightDpInt
                smallestScreenWidthDp = minOf(virtualWidthDpInt, virtualHeightDpInt)
                orientation = Configuration.ORIENTATION_PORTRAIT
            }
        }

        val currentBaseLeft by rememberUpdatedState(baseLeftPx)
        val currentBaseTop by rememberUpdatedState(baseTopPx)
        val currentBaseWidthDp by rememberUpdatedState(baseWidthDp)
        val currentBaseHeightDp by rememberUpdatedState(baseHeightDp)
        val currentMinWidthDp by rememberUpdatedState(minWidthDp)
        val currentMinHeightDp by rememberUpdatedState(minHeightDp)
        val currentAvailWidthDp by rememberUpdatedState(availWidthDp)
        val currentAvailHeightDp by rememberUpdatedState(availHeightDp)
        val currentMinX by rememberUpdatedState(minX)
        val currentMaxX by rememberUpdatedState(maxX)
        val currentMinY by rememberUpdatedState(minY)
        val currentMaxY by rememberUpdatedState(maxY)
        val currentWinWidthPx by rememberUpdatedState(winWidthPx)
        val currentWinHeightPx by rememberUpdatedState(winHeightPx)

        val windowShape = RoundedCornerShape(20.dp)
        val borderColor = when {
            willBottomClose -> palette.danger.copy(alpha = 0.68f)
            inSnapGestureZone || willBottomExpand -> MaterialTheme.colorScheme.primary.copy(alpha = 0.68f)
            else -> palette.hairline.copy(alpha = 0.88f)
        }

        val pullUpRatio = bottomPullUpPx / winHeightPx.coerceAtLeast(1f)
        val bottomDownProgress = (bottomPullDownPx / bottomExpandDistPx.coerceAtLeast(1f)).coerceIn(0f, 1.15f)
        val bottomFollowOffsetX = if (isDraggingBottomBar) (bottomBarDxPx * 0.18f) else 0f
        val bottomFollowOffsetY = when {
            !isDraggingBottomBar -> 0f
            bottomPullUpPx > 0f -> -bottomPullUpPx * 0.14f
            else -> bottomPullDownPx * 0.22f
        }

        Box(
            modifier = Modifier
                .offset {
                    IntOffset(
                        (liveLeftPx + bottomFollowOffsetX).roundToInt(),
                        (liveTopPx + bottomFollowOffsetY).roundToInt(),
                    )
                }
                .size(width = winWidthDp, height = winHeightDp)
                .graphicsLayer {
                    // Crisp 100% opaque scaling (zero blur/fade during drag or pull-up; haptic feedback indicates thresholds)
                    alpha = visualAlpha
                    when {
                        isDraggingBottomBar && bottomPullUpPx > 0f -> {
                            transformOrigin = TransformOrigin(0.5f, 0.08f)
                            val s = (1f - 0.84f * (pullUpRatio / (1f + 0.25f * pullUpRatio))).coerceIn(0.16f, 1f)
                            scaleX = s
                            scaleY = s
                        }
                        isDraggingBottomBar && bottomPullDownPx > 0f -> {
                            transformOrigin = TransformOrigin(0.5f, 0.15f)
                            val s = (1f + 0.045f * bottomDownProgress).coerceIn(1f, 1.055f)
                            scaleX = s
                            scaleY = s
                        }
                        else -> {
                            transformOrigin = TransformOrigin.Center
                            val s = if (inSnapGestureZone) 0.94f else 1f
                            scaleX = s
                            scaleY = s
                        }
                    }
                }
                .shadow(
                    elevation = if (visualAlpha < 0.05f) 0.dp else 24.dp,
                    shape = windowShape,
                    ambientColor = Color.Black.copy(alpha = 0.36f),
                    spotColor = Color.Black.copy(alpha = 0.48f),
                )
                .clip(windowShape)
                .background(MaterialTheme.colorScheme.surface)
                .border(1.dp, borderColor, windowShape)
                .testTag("remote-desktop-floating-mini-window"),
        ) {
            // Touch shield behind the mini-window content so taps on non-clickable whitespace inside
            // the card never leak through to the Remote Desktop viewport underneath.
            Box(
                modifier = Modifier
                    .matchParentSize()
                    .pointerInput(Unit) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            if (!down.isConsumed) down.consume()
                            do {
                                val event = awaitPointerEvent()
                                event.changes.forEach { ch ->
                                    if (!ch.isConsumed) ch.consume()
                                }
                            } while (event.changes.any { it.pressed })
                        }
                    },
            )

            Column(modifier = Modifier.fillMaxSize()) {
                // HyperOS-style centered three-dot (`• • •`) top grab bar
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(grabBarHeightDp)
                        .background(MaterialTheme.colorScheme.surface)
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.Button,
                        ) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            menuExpanded = !menuExpanded
                        }
                        .pointerInput(containerWidthPx, containerHeightPx, leftSafePx, rightSafePx, topSafePx) {
                            detectDragGestures(
                                onDragStart = {
                                    isDraggingBar = true
                                    dragDxPx = 0f
                                    dragDyPx = 0f
                                    menuExpanded = false
                                },
                                onDragCancel = {
                                    isDraggingBar = false
                                    dragDxPx = 0f
                                    dragDyPx = 0f
                                },
                                onDragEnd = {
                                    val endLeft = currentBaseLeft + dragDxPx
                                    val endTop = currentBaseTop + dragDyPx
                                    val dismissUp = dragDyPx < -dismissPullPx && endTop < dismissTopLimitPx
                                    val dockL = !dismissUp && dragDxPx < -edgePullPx && endLeft < (leftSafePx - edgeOvershootPx)
                                    val dockR = !dismissUp && !dockL && dragDxPx > edgePullPx &&
                                        (endLeft + currentWinWidthPx) > (containerWidthPx - rightSafePx + edgeOvershootPx)
                                    val centerRatioY = ((endTop + currentWinHeightPx * 0.35f) / containerHeightPx).coerceIn(0.10f, 0.88f)

                                    isDraggingBar = false
                                    dragDxPx = 0f
                                    dragDyPx = 0f

                                    when {
                                        dismissUp -> onClose()
                                        dockL -> onDockToEdge(-1, centerRatioY)
                                        dockR -> onDockToEdge(1, centerRatioY)
                                        else -> {
                                            val spanX = (currentMaxX - currentMinX)
                                            val spanY = (currentMaxY - currentMinY)
                                            xRatio = if (spanX > 1f) ((endLeft.coerceIn(currentMinX, currentMaxX) - currentMinX) / spanX) else 1f
                                            customYRatio = if (spanY > 1f) ((endTop.coerceIn(currentMinY, currentMaxY) - currentMinY) / spanY) else 0f
                                            hasCustomYRatio = true
                                        }
                                    }
                                },
                            ) { change, dragAmount ->
                                change.consume()
                                dragDxPx += dragAmount.x
                                dragDyPx += dragAmount.y
                            }
                        }
                        .testTag("remote-desktop-mini-window-grab-bar")
                        .semantics { contentDescription = L10n.tr("拖动或点击小窗控制栏") },
                ) {
                    // Direct 1-tap Dock-to-Edge micro-button on top-left
                    Box(
                        modifier = Modifier
                            .align(Alignment.CenterStart)
                            .padding(start = 6.dp)
                            .size(width = 24.dp, height = grabBarHeightDp)
                            .clickable(role = Role.Button) {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                menuExpanded = false
                                val centerX = currentBaseLeft + currentWinWidthPx * 0.5f
                                val side = if (centerX < containerWidthPx * 0.5f) -1 else 1
                                val pillRatio = ((currentBaseTop + currentWinHeightPx * 0.35f) / containerHeightPx).coerceIn(0.10f, 0.88f)
                                onDockToEdge(side, pillRatio)
                            }
                            .semantics { contentDescription = L10n.tr("贴边") },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(width = 10.dp, height = 2.dp)
                                .clip(CircleShape)
                                .background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.52f)),
                        )
                    }

                    Row(
                        modifier = Modifier.align(Alignment.Center),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val dotColor = if (menuExpanded || isDraggingBar) {
                            MaterialTheme.colorScheme.primary.copy(alpha = 0.85f)
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.42f)
                        }
                        repeat(3) {
                            Box(
                                modifier = Modifier
                                    .size(4.5.dp)
                                    .clip(CircleShape)
                                    .background(dotColor),
                            )
                        }
                    }

                    // Direct 1-tap Close micro-button on top-right
                    Box(
                        modifier = Modifier
                            .align(Alignment.CenterEnd)
                            .padding(end = 6.dp)
                            .size(width = 24.dp, height = grabBarHeightDp)
                            .clickable(role = Role.Button) {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                menuExpanded = false
                                onClose()
                            }
                            .semantics { contentDescription = L10n.tr("关闭") },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = OrbisSymbols.Close,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.58f),
                            modifier = Modifier.size(12.dp),
                        )
                    }
                }

                // Live Orbis workspace hosted inside a virtual portrait-phone viewport
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .clipToBounds()
                        .consumeWindowInsets(
                            WindowInsets.systemBars
                                .union(WindowInsets.displayCutout)
                                .union(WindowInsets.ime),
                        ),
                ) {
                    CompositionLocalProvider(
                        LocalDensity provides miniDensity,
                        LocalConfiguration provides miniConfig,
                    ) {
                        content()
                    }
                }

                // HyperOS bottom horizontal gesture indicator bar (`—`) visual slot (auto-hidden when keyboard is open in landscape)
                if (bottomBarHeightDp > 0.dp) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(bottomBarHeightDp)
                            .background(MaterialTheme.colorScheme.surface),
                        contentAlignment = Alignment.Center,
                    ) {
                        val pillColor = when {
                            willBottomClose -> palette.danger.copy(alpha = 0.88f)
                            willBottomExpand || isDraggingBottomBar -> MaterialTheme.colorScheme.primary.copy(alpha = 0.85f)
                            else -> MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.36f)
                        }
                        val pillWidthDp = if (isDraggingBottomBar) 44.dp else 34.dp
                        Box(
                            modifier = Modifier
                                .width(pillWidthDp)
                                .height(3.5.dp)
                                .clip(CircleShape)
                                .background(pillColor),
                        )
                    }
                }
            }

            // Centered thumb-swipe hitbox over the bottom horizontal bar (keeps 28dp clear on both corners for resize handles):
            // pull UP (`上拉`) to continuously shrink & close the mini-window; pull DOWN (`下拉`) to expand full-screen.
            val bottomBarTouchWidthDp = (winWidthDp - 56.dp).coerceIn(52.dp, 132.dp)
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .width(bottomBarTouchWidthDp)
                    .height(24.dp)
                    .pointerInput(bottomCloseDistPx, bottomFlickDistPx, bottomFlickStepPx, bottomExpandDistPx) {
                        detectDragGestures(
                            onDragStart = {
                                isDraggingBottomBar = true
                                bottomBarDxPx = 0f
                                bottomBarDyPx = 0f
                                bottomBarVelDy = 0f
                                menuExpanded = false
                            },
                            onDragCancel = {
                                isDraggingBottomBar = false
                                bottomBarDxPx = 0f
                                bottomBarDyPx = 0f
                                bottomBarVelDy = 0f
                            },
                            onDragEnd = {
                                val finalUpPx = (-bottomBarDyPx).coerceAtLeast(0f)
                                val finalDownPx = bottomBarDyPx.coerceAtLeast(0f)
                                val fastUpFlick = finalUpPx >= bottomFlickDistPx && bottomBarVelDy <= -bottomFlickStepPx
                                val shouldClose = finalUpPx >= bottomCloseDistPx || fastUpFlick
                                val shouldExpand = !shouldClose && finalDownPx >= bottomExpandDistPx

                                isDraggingBottomBar = false
                                bottomBarDxPx = 0f
                                bottomBarDyPx = 0f
                                bottomBarVelDy = 0f

                                when {
                                    shouldClose -> onClose()
                                    shouldExpand -> onExpandFullScreen()
                                }
                            },
                        ) { change, dragAmount ->
                            change.consume()
                            bottomBarDxPx += dragAmount.x
                            bottomBarDyPx += dragAmount.y
                            bottomBarVelDy = bottomBarVelDy * 0.55f + dragAmount.y * 0.45f
                        }
                    }
                    .testTag("remote-desktop-mini-window-bottom-bar")
                    .semantics { contentDescription = L10n.tr("上拉关闭小窗") },
            )

            // Compact HyperOS quick-control pill strip when tapping `• • •`
            androidx.compose.animation.AnimatedVisibility(
                visible = menuExpanded,
                enter = fadeIn(tween(140)) + expandVertically(tween(160)),
                exit = fadeOut(tween(110)) + shrinkVertically(tween(130)),
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = grabBarHeightDp + 2.dp),
            ) {
                Row(
                    modifier = Modifier
                        .shadow(10.dp, CircleShape, ambientColor = Color.Black.copy(alpha = 0.22f))
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.surface)
                        .border(0.9.dp, palette.hairline, CircleShape)
                        .padding(horizontal = 6.dp, vertical = 4.dp)
                        .testTag("remote-desktop-mini-window-menu"),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    MiniWindowActionChip(
                        label = L10n.tr("贴边"),
                        onClick = {
                            menuExpanded = false
                            val centerX = currentBaseLeft + currentWinWidthPx * 0.5f
                            val side = if (centerX < containerWidthPx * 0.5f) -1 else 1
                            val pillRatio = ((currentBaseTop + currentWinHeightPx * 0.35f) / containerHeightPx).coerceIn(0.10f, 0.88f)
                            onDockToEdge(side, pillRatio)
                        },
                    )
                    MiniWindowActionChip(
                        label = if (wideMode) L10n.tr("标准") else L10n.tr("加宽"),
                        active = wideMode,
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            wideMode = !wideMode
                            deltaWidthDp = 0f
                            menuExpanded = false
                        },
                    )
                    MiniWindowActionChip(
                        label = L10n.tr("全屏"),
                        onClick = {
                            menuExpanded = false
                            onExpandFullScreen()
                        },
                    )
                    MiniWindowActionChip(
                        label = L10n.tr("关闭"),
                        isDanger = true,
                        onClick = {
                            menuExpanded = false
                            onClose()
                        },
                    )
                }
            }

            // Unobtrusive HyperOS corner drag-resize handles (Bottom-Start & Bottom-End)
            // Pins top & opposite horizontal edge so dragging upward moves the corner 1:1 with the finger all the way down to ~116x112dp!
            val handleStrokeColor = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.30f)
            var resizeStartLeftPx by remember { mutableFloatStateOf(0f) }
            var resizeStartRightPx by remember { mutableFloatStateOf(0f) }
            var resizeStartTopPx by remember { mutableFloatStateOf(0f) }
            var resizeStartBottomPx by remember { mutableFloatStateOf(0f) }
            var resizeCumDxPx by remember { mutableFloatStateOf(0f) }
            var resizeCumDyPx by remember { mutableFloatStateOf(0f) }
            var resizeBoundHapticFired by remember { mutableStateOf(false) }

            fun applyPinnedCornerResize(isLeftCorner: Boolean) {
                val minWpx = with(parentDensity) { currentMinWidthDp.toPx() }
                val maxWpx = with(parentDensity) { currentAvailWidthDp.toPx() }.coerceAtLeast(minWpx)
                val minHpx = with(parentDensity) { currentMinHeightDp.toPx() }
                val maxHpx = with(parentDensity) { currentAvailHeightDp.toPx() }.coerceAtLeast(minHpx)
                val rightBoundPx = (containerWidthPx - rightSafePx - outerMarginPx).coerceAtLeast(currentMinX + minWpx)
                val bottomBoundPx = (containerHeightPx - bottomReservedPx).coerceAtLeast(currentMinY + minHpx)

                val nextLeftPx: Float
                val nextWidthPx: Float
                var hitMinBound = false
                if (isLeftCorner) {
                    val rawLeft = resizeStartLeftPx + resizeCumDxPx
                    val minAllowedLeft = maxOf(currentMinX, resizeStartRightPx - maxWpx)
                    val maxAllowedLeft = (resizeStartRightPx - minWpx).coerceAtLeast(minAllowedLeft)
                    if (rawLeft >= maxAllowedLeft) hitMinBound = true
                    nextLeftPx = rawLeft.coerceIn(minAllowedLeft, maxAllowedLeft)
                    nextWidthPx = (resizeStartRightPx - nextLeftPx).coerceIn(minWpx, maxWpx)
                } else {
                    val rawRight = resizeStartRightPx + resizeCumDxPx
                    val minAllowedRight = resizeStartLeftPx + minWpx
                    val maxAllowedRight = minOf(rightBoundPx, resizeStartLeftPx + maxWpx).coerceAtLeast(minAllowedRight)
                    if (rawRight <= minAllowedRight) hitMinBound = true
                    val clampedRight = rawRight.coerceIn(minAllowedRight, maxAllowedRight)
                    nextLeftPx = resizeStartLeftPx
                    nextWidthPx = (clampedRight - resizeStartLeftPx).coerceIn(minWpx, maxWpx)
                }

                val rawBottom = resizeStartBottomPx + resizeCumDyPx
                val minAllowedBottom = resizeStartTopPx + minHpx
                val maxAllowedBottom = minOf(bottomBoundPx, resizeStartTopPx + maxHpx).coerceAtLeast(minAllowedBottom)
                if (rawBottom <= minAllowedBottom) hitMinBound = true
                val clampedBottom = rawBottom.coerceIn(minAllowedBottom, maxAllowedBottom)
                val nextHeightPx = (clampedBottom - resizeStartTopPx).coerceIn(minHpx, maxHpx)

                val nextWidthDpVal = with(parentDensity) { nextWidthPx.toDp().value }
                val nextHeightDpVal = with(parentDensity) { nextHeightPx.toDp().value }
                deltaWidthDp = nextWidthDpVal - currentBaseWidthDp.value
                deltaHeightDp = nextHeightDpVal - currentBaseHeightDp.value

                val nextMaxX = (rightBoundPx - nextWidthPx).coerceAtLeast(currentMinX)
                val nextMaxY = (bottomBoundPx - nextHeightPx).coerceAtLeast(currentMinY)
                xRatio = if (nextMaxX - currentMinX > 1f) {
                    ((nextLeftPx.coerceIn(currentMinX, nextMaxX) - currentMinX) / (nextMaxX - currentMinX))
                } else {
                    1f
                }
                customYRatio = if (nextMaxY - currentMinY > 1f) {
                    ((resizeStartTopPx.coerceIn(currentMinY, nextMaxY) - currentMinY) / (nextMaxY - currentMinY))
                } else {
                    0f
                }
                hasCustomYRatio = true

                if (hitMinBound && !resizeBoundHapticFired) {
                    resizeBoundHapticFired = true
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                } else if (!hitMinBound) {
                    resizeBoundHapticFired = false
                }
            }

            Box(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .size(26.dp)
                    .pointerInput(containerWidthPx, containerHeightPx, leftSafePx, rightSafePx, bottomReservedPx) {
                        detectDragGestures(
                            onDragStart = {
                                menuExpanded = false
                                resizeStartLeftPx = currentBaseLeft
                                resizeStartRightPx = currentBaseLeft + currentWinWidthPx
                                resizeStartTopPx = currentBaseTop
                                resizeStartBottomPx = currentBaseTop + currentWinHeightPx
                                resizeCumDxPx = 0f
                                resizeCumDyPx = 0f
                                resizeBoundHapticFired = false
                            },
                        ) { change, dragAmount ->
                            change.consume()
                            resizeCumDxPx += dragAmount.x
                            resizeCumDyPx += dragAmount.y
                            applyPinnedCornerResize(isLeftCorner = true)
                        }
                    },
            ) {
                Canvas(modifier = Modifier.fillMaxSize().padding(start = 4.dp, bottom = 4.dp, end = 9.dp, top = 9.dp)) {
                    drawArc(
                        color = handleStrokeColor,
                        startAngle = 90f,
                        sweepAngle = 90f,
                        useCenter = false,
                        style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round),
                    )
                }
            }
            Box(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .size(26.dp)
                    .pointerInput(containerWidthPx, containerHeightPx, leftSafePx, rightSafePx, bottomReservedPx) {
                        detectDragGestures(
                            onDragStart = {
                                menuExpanded = false
                                resizeStartLeftPx = currentBaseLeft
                                resizeStartRightPx = currentBaseLeft + currentWinWidthPx
                                resizeStartTopPx = currentBaseTop
                                resizeStartBottomPx = currentBaseTop + currentWinHeightPx
                                resizeCumDxPx = 0f
                                resizeCumDyPx = 0f
                                resizeBoundHapticFired = false
                            },
                        ) { change, dragAmount ->
                            change.consume()
                            resizeCumDxPx += dragAmount.x
                            resizeCumDyPx += dragAmount.y
                            applyPinnedCornerResize(isLeftCorner = false)
                        }
                    },
            ) {
                Canvas(modifier = Modifier.fillMaxSize().padding(end = 4.dp, bottom = 4.dp, start = 9.dp, top = 9.dp)) {
                    drawArc(
                        color = handleStrokeColor,
                        startAngle = 0f,
                        sweepAngle = 90f,
                        useCenter = false,
                        style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round),
                    )
                }
            }
        }
    }
}

@Composable
private fun MiniWindowActionChip(
    label: String,
    active: Boolean = false,
    isDanger: Boolean = false,
    onClick: () -> Unit,
) {
    val bg = when {
        active -> MaterialTheme.colorScheme.primary.copy(alpha = 0.14f)
        isDanger -> LocalOrbisPalette.current.danger.copy(alpha = 0.11f)
        else -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f)
    }
    val fg = when {
        active -> MaterialTheme.colorScheme.primary
        isDanger -> LocalOrbisPalette.current.danger
        else -> MaterialTheme.colorScheme.onSurface
    }
    Box(
        modifier = Modifier
            .clip(CircleShape)
            .background(bg)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 5.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
            color = fg,
            maxLines = 1,
        )
    }
}

@Composable
private fun OrbisMiniWindowEdgeCapsule(
    dockSide: Int,
    yRatio: Float,
    onYRatioChange: (Float) -> Unit,
    onRestore: () -> Unit,
) {
    val density = LocalDensity.current
    val palette = LocalOrbisPalette.current
    val isLeft = dockSide < 0
    val currentRatio by rememberUpdatedState(yRatio)

    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val containerHeightPx = constraints.maxHeight.toFloat().coerceAtLeast(1f)
        val pillHeightDp = 54.dp
        val pillWidthDp = 40.dp
        val pillHeightPx = with(density) { pillHeightDp.toPx() }
        val minY = with(density) { 36.dp.toPx() }
        val maxY = (containerHeightPx - pillHeightPx - minY).coerceAtLeast(minY)
        val topPx = minY + (maxY - minY) * yRatio.coerceIn(0f, 1f)

        val shape = if (isLeft) {
            RoundedCornerShape(topStart = 4.dp, bottomStart = 4.dp, topEnd = 20.dp, bottomEnd = 20.dp)
        } else {
            RoundedCornerShape(topStart = 20.dp, bottomStart = 20.dp, topEnd = 4.dp, bottomEnd = 4.dp)
        }

        Row(
            modifier = Modifier
                .align(if (isLeft) Alignment.TopStart else Alignment.TopEnd)
                .offset { IntOffset(0, topPx.roundToInt()) }
                .size(width = pillWidthDp, height = pillHeightDp)
                .shadow(12.dp, shape, ambientColor = Color.Black.copy(alpha = 0.30f))
                .clip(shape)
                .background(MaterialTheme.colorScheme.surface)
                .border(1.dp, palette.hairline, shape)
                .clickable(role = Role.Button, onClick = onRestore)
                .pointerInput(maxY, minY) {
                    val span = (maxY - minY).coerceAtLeast(1f)
                    detectDragGestures { change, dragAmount ->
                        change.consume()
                        val nextRatio = (currentRatio + dragAmount.y / span).coerceIn(0f, 1f)
                        onYRatioChange(nextRatio)
                    }
                }
                .testTag("remote-desktop-mini-edge-pill")
                .semantics { contentDescription = L10n.tr("展开小窗聊天") },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
        ) {
            if (!isLeft) {
                Box(
                    modifier = Modifier
                        .width(2.5.dp)
                        .height(16.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.45f)),
                )
                Spacer(Modifier.width(4.dp))
            }
            Icon(
                imageVector = OrbisSymbols.ChatBubble,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(18.dp),
            )
            if (isLeft) {
                Spacer(Modifier.width(4.dp))
                Box(
                    modifier = Modifier
                        .width(2.5.dp)
                        .height(16.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primary.copy(alpha = 0.45f)),
                )
            }
        }
    }
}

/**
 * Zero-occlusion 1st-level side rail for immersive Remote Desktop:
 * keeps Chat + Keyboard one-tap accessible while moving all secondary controls behind "More".
 * Automatically centers inside the landscape pillarbox gutter whenever available, supports
 * vertical dragging + horizontal edge flipping, and softly dims when idle.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ImmersiveEdgeQuickRail(
    contentWidth: Int,
    contentHeight: Int,
    dockSide: Int,
    yRatio: Float,
    dimmed: Boolean,
    hudExpanded: Boolean,
    chatActive: Boolean = false,
    voiceActive: Boolean = false,
    miniEditBarActive: Boolean = false,
    statusDotColor: Color,
    showChat: Boolean,
    showVoice: Boolean = false,
    showKeyboard: Boolean,
    voiceCallbacks: RemoteDesktopVoiceGestureCallbacks? = null,
    onSideChange: (Int) -> Unit,
    onYRatioChange: (Float) -> Unit,
    onToggleChat: () -> Unit,
    onOpenKeyboard: () -> Unit,
    onToggleMiniEditBar: (() -> Unit)? = null,
    onToggleMore: () -> Unit,
) {
    val density = LocalDensity.current
    val layoutDirection = androidx.compose.ui.platform.LocalLayoutDirection.current
    val cutoutInsets = WindowInsets.displayCutout
    val currentRatio by rememberUpdatedState(yRatio)
    val currentSide by rememberUpdatedState(dockSide)
    val railAlpha by animateFloatAsState(
        targetValue = if (dimmed) 0.42f else 1f,
        animationSpec = tween(InteractionMotion.duration(if (dimmed) 320 else 120)),
        label = "immersiveQuickRailAlpha",
    )

    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val containerWidthPx = constraints.maxWidth.toFloat().coerceAtLeast(1f)
        val containerHeightPx = constraints.maxHeight.toFloat().coerceAtLeast(1f)
        val fitRect = remember(containerWidthPx, containerHeightPx, contentWidth, contentHeight) {
            computeFittedDesktopRect(
                viewportWidth = containerWidthPx,
                viewportHeight = containerHeightPx,
                contentWidth = contentWidth,
                contentHeight = contentHeight,
            )
        }
        val railWidthDp = 38.dp
        val railWidthPx = with(density) { railWidthDp.toPx() }
        val buttonCount = (if (showChat) 1 else 0) + (if (showVoice) 1 else 0) + (if (showKeyboard) 1 else 0) + 1
        val estimatedRailHeightPx = with(density) { (buttonCount * 38 + 20).dp.toPx() }

        val minY = with(density) { 18.dp.toPx() }
        val maxY = (containerHeightPx - estimatedRailHeightPx - minY).coerceAtLeast(minY)
        val topPx = minY + (maxY - minY) * yRatio.coerceIn(0f, 1f)

        val isLeft = dockSide < 0
        val leftCutoutPx = cutoutInsets.getLeft(density, layoutDirection).toFloat()
        val rightCutoutPx = cutoutInsets.getRight(density, layoutDirection).toFloat()
        val edgePadPx = with(density) { 4.dp.toPx() }
        val leftGutterPx = fitRect.left.coerceAtLeast(0f)
        val rightGutterPx = (containerWidthPx - (fitRect.left + fitRect.width)).coerceAtLeast(0f)

        val xPx = if (isLeft) {
            val usable = leftGutterPx - leftCutoutPx
            if (usable >= railWidthPx + edgePadPx * 2f) {
                leftCutoutPx + (usable - railWidthPx) / 2f
            } else {
                leftCutoutPx + edgePadPx
            }
        } else {
            val usable = rightGutterPx - rightCutoutPx
            val insetFromRight = if (usable >= railWidthPx + edgePadPx * 2f) {
                rightCutoutPx + (usable - railWidthPx) / 2f
            } else {
                rightCutoutPx + edgePadPx
            }
            (containerWidthPx - insetFromRight - railWidthPx).coerceAtLeast(edgePadPx)
        }

        val flipThresholdPx = with(density) { 72.dp.toPx() }

        Column(
            modifier = Modifier
                .align(Alignment.TopStart)
                .offset { IntOffset(xPx.roundToInt(), topPx.roundToInt()) }
                .width(railWidthDp)
                .graphicsLayer { alpha = railAlpha }
                .clip(RoundedCornerShape(19.dp))
                .background(RemoteDesktopTokens.HudGlassFill)
                .border(0.85.dp, RemoteDesktopTokens.HudGlassBorder, RoundedCornerShape(19.dp))
                .pointerInput(maxY, minY) {
                    val span = (maxY - minY).coerceAtLeast(1f)
                    var dragXAccum = 0f
                    detectDragGestures(
                        onDragStart = { dragXAccum = 0f },
                        onDragEnd = { dragXAccum = 0f },
                        onDragCancel = { dragXAccum = 0f },
                    ) { change, dragAmount ->
                        change.consume()
                        val nextRatio = (currentRatio + dragAmount.y / span).coerceIn(0f, 1f)
                        onYRatioChange(nextRatio)
                        dragXAccum += dragAmount.x
                        if (currentSide > 0 && dragXAccum < -flipThresholdPx) {
                            dragXAccum = 0f
                            onSideChange(-1)
                        } else if (currentSide < 0 && dragXAccum > flipThresholdPx) {
                            dragXAccum = 0f
                            onSideChange(1)
                        }
                    }
                }
                .padding(vertical = 5.dp)
                .testTag("remote-desktop-edge-quick-rail"),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            // Subtle drag handle bar
            Box(
                modifier = Modifier
                    .padding(bottom = 2.dp)
                    .size(width = 14.dp, height = 2.5.dp)
                    .clip(CircleShape)
                    .background(Color.White.copy(alpha = 0.36f)),
            )

            if (showChat) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(if (chatActive) MaterialTheme.colorScheme.primary else Color.Transparent)
                        .clickable(role = Role.Button, onClick = onToggleChat)
                        .testTag("remote-desktop-fab-chat")
                        .semantics {
                            contentDescription = if (chatActive) L10n.tr("关闭小窗聊天") else L10n.tr("打开小窗聊天")
                            selected = chatActive
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = OrbisSymbols.ChatBubble,
                        contentDescription = null,
                        tint = if (chatActive) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDark,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Box(
                    modifier = Modifier
                        .size(width = 16.dp, height = 0.8.dp)
                        .background(RemoteDesktopTokens.HudDivider),
                )
            }

            if (showVoice && voiceCallbacks != null) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(if (voiceActive) MaterialTheme.colorScheme.error else Color.Transparent)
                        .remoteDesktopVoiceGesture(voiceCallbacks)
                        .testTag("remote-desktop-fab-voice")
                        .semantics {
                            contentDescription = L10n.tr(if (voiceActive) "结束语音输入" else "开始语音输入")
                            selected = voiceActive
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (voiceActive) RemoteDesktopSymbols.VoiceStop else RemoteDesktopSymbols.VoiceMic,
                        contentDescription = null,
                        tint = if (voiceActive) MaterialTheme.colorScheme.onError else RemoteDesktopTokens.HudOnDark,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Box(
                    modifier = Modifier
                        .size(width = 16.dp, height = 0.8.dp)
                        .background(RemoteDesktopTokens.HudDivider),
                )
            }

            if (showKeyboard) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(if (miniEditBarActive) MaterialTheme.colorScheme.primary else Color.Transparent)
                        .combinedClickable(
                            role = Role.Button,
                            onClick = onOpenKeyboard,
                            onLongClick = onToggleMiniEditBar,
                        )
                        .testTag("remote-desktop-fab-keyboard")
                        .semantics {
                            contentDescription = L10n.tr("打开键盘")
                            selected = miniEditBarActive
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Keyboard,
                        contentDescription = null,
                        tint = if (miniEditBarActive) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDark,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Box(
                    modifier = Modifier
                        .size(width = 16.dp, height = 0.8.dp)
                        .background(RemoteDesktopTokens.HudDivider),
                )
            }

            // Secondary HUD toggle ("More") with live 6dp latency indicator dot
            Box(
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(
                        if (hudExpanded) MaterialTheme.colorScheme.primary else Color.Transparent,
                    )
                    .clickable(role = Role.Button, onClick = onToggleMore)
                    .testTag("remote-desktop-hud-more")
                    .semantics {
                        contentDescription = if (hudExpanded) L10n.tr("收起工具栏") else L10n.tr("更多工具")
                        selected = hudExpanded
                    },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = if (hudExpanded) OrbisSymbols.Close else Icons.Rounded.MoreHoriz,
                    contentDescription = null,
                    tint = if (hudExpanded) MaterialTheme.colorScheme.onPrimary else RemoteDesktopTokens.HudOnDark,
                    modifier = Modifier.size(18.dp),
                )
                if (!hudExpanded) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(top = 4.dp, end = 4.dp)
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(statusDotColor),
                    )
                }
            }
        }
    }
}

// ── RD-VOICE-01: 1st-Level Voice Input Gesture Surfaces & Non-Occluding Floating Capsule ──

internal data class RemoteDesktopVoiceGestureCallbacks(
    val onPressStart: () -> Unit,
    val onPressDrag: (dxDp: Float, dyDp: Float) -> Unit,
    val onPressRelease: (elapsedMs: Long, maxDistDp: Float, dxDp: Float, dyDp: Float) -> Unit,
    val onPressCancel: () -> Unit,
)

@Composable
internal fun Modifier.remoteDesktopVoiceGesture(
    callbacks: RemoteDesktopVoiceGestureCallbacks,
): Modifier {
    val density = LocalDensity.current.density.coerceAtLeast(1f)
    val latestCallbacks by rememberUpdatedState(callbacks)
    return this.pointerInput(density) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            down.consume()
            val downAt = SystemClock.uptimeMillis()
            val startPos = down.position
            var maxDistDp = 0f
            var lastDxDp = 0f
            var lastDyDp = 0f
            latestCallbacks.onPressStart()
            var releasedCleanly = false
            try {
                while (true) {
                    val event = awaitPointerEvent()
                    val tracked = event.changes.firstOrNull { it.id == down.id } ?: event.changes.firstOrNull()
                    if (tracked == null || !tracked.pressed) {
                        tracked?.consume()
                        releasedCleanly = true
                        break
                    }
                    val deltaPx = tracked.position - startPos
                    val dxDp = deltaPx.x / density
                    val dyDp = deltaPx.y / density
                    lastDxDp = dxDp
                    lastDyDp = dyDp
                    val distDp = hypot(dxDp, dyDp)
                    if (distDp > maxDistDp) {
                        maxDistDp = distDp
                    }
                    tracked.consume()
                    latestCallbacks.onPressDrag(dxDp, dyDp)
                }
            } finally {
                val elapsed = (SystemClock.uptimeMillis() - downAt).coerceAtLeast(0L)
                if (releasedCleanly) {
                    latestCallbacks.onPressRelease(elapsed, maxDistDp, lastDxDp, lastDyDp)
                } else {
                    latestCallbacks.onPressCancel()
                }
            }
        }
    }
}

@Composable
private fun ImmersiveHudVoiceButton(
    active: Boolean,
    callbacks: RemoteDesktopVoiceGestureCallbacks,
) {
    Box(
        modifier = Modifier
            .sizeIn(minWidth = 40.dp, minHeight = RemoteUi.TouchTarget)
            .remoteDesktopVoiceGesture(callbacks)
            .testTag("remote-desktop-hud-voice")
            .semantics {
                this.contentDescription = L10n.tr(if (active) "结束语音输入" else "开始语音输入")
                if (active) this.selected = true
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(if (active) MaterialTheme.colorScheme.error else Color.Transparent),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = if (active) RemoteDesktopSymbols.VoiceStop else RemoteDesktopSymbols.VoiceMic,
                contentDescription = null,
                tint = if (active) MaterialTheme.colorScheme.onError else RemoteDesktopTokens.HudOnDark.copy(alpha = 0.90f),
                modifier = Modifier.size(17.dp),
            )
        }
    }
}

@Composable
private fun DockVoiceToolButton(
    label: String,
    active: Boolean,
    tag: String,
    callbacks: RemoteDesktopVoiceGestureCallbacks,
) {
    val contentColor = if (active) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface
    NeumorphSurface(
        modifier = Modifier
            .heightIn(min = 42.dp)
            .remoteDesktopVoiceGesture(callbacks)
            .semantics {
                this.contentDescription = L10n.tr(if (active) "结束语音输入" else "开始语音输入")
                if (active) this.selected = true
            }
            .testTag(tag),
        shape = RoundedCornerShape(11.dp),
        style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        flat = !active,
        selectionSelected = if (active) true else null,
        shadowScale = 0.38f,
    ) {
        Row(
            modifier = Modifier
                .heightIn(min = 42.dp)
                .padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Icon(
                imageVector = if (active) RemoteDesktopSymbols.VoiceStop else RemoteDesktopSymbols.VoiceMic,
                contentDescription = null,
                tint = contentColor,
                modifier = Modifier.size(15.dp),
            )
            Text(
                label,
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

@Composable
private fun Modifier.remoteDesktopDirectProgressiveRepeat(
    onPressStart: (() -> Unit)? = null,
    onRelease: (() -> Unit)? = null,
    onStep: () -> Unit,
): Modifier {
    val latestOnStart by rememberUpdatedState(onPressStart)
    val latestOnRelease by rememberUpdatedState(onRelease)
    val latestOnStep by rememberUpdatedState(onStep)
    val scope = rememberCoroutineScope()
    return this.pointerInput(Unit) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            down.consume()
            latestOnStart?.invoke()
            latestOnStep()
            val job = scope.launch {
                val initialDelay = remoteDesktopProgressiveRepeatDelayMs(0L)
                delay(initialDelay)
                var elapsed = initialDelay
                while (isActive) {
                    latestOnStep()
                    val stepDelay = remoteDesktopProgressiveRepeatDelayMs(elapsed)
                    delay(stepDelay)
                    elapsed += stepDelay
                }
            }
            try {
                while (true) {
                    val ev = awaitPointerEvent()
                    if (ev.changes.none { it.pressed }) {
                        ev.changes.forEach { it.consume() }
                        break
                    }
                    ev.changes.forEach { it.consume() }
                }
            } finally {
                job.cancel()
                latestOnRelease?.invoke()
            }
        }
    }
}

@Composable
@Suppress("UNUSED_PARAMETER")
private fun RemoteDesktopVoiceFloatingCapsule(
    phase: VoiceCapturePhase,
    captureMode: RemoteDesktopVoiceCaptureMode,
    holdIntent: RemoteDesktopVoiceCommitIntent,
    language: OrbisVoiceLanguage,
    audioLevel: Float = 0f,
    liveText: String,
    receipt: RemoteDesktopVoiceUndoReceipt?,
    fromThumbPad: Boolean = true,
    thumbPadSide: Int = 1,
    onCycleLanguage: () -> Unit = {},
    onHandsFreeCommit: (RemoteDesktopVoiceCommitIntent) -> Unit,
    onHandsFreeBackspaceStart: () -> Unit = {},
    onHandsFreeBackspaceStep: () -> Unit = {},
    onUndoReceipt: (RemoteDesktopVoiceUndoReceipt) -> Unit,
    onReceiptAppendEnter: () -> Unit,
    onReceiptCopyToRemote: (RemoteDesktopVoiceUndoReceipt) -> Unit,
    onReceiptBackspaceStep: () -> Unit = {},
    onReceiptBackspaceRelease: () -> Unit = {},
    onDismissReceipt: () -> Unit,
) {
    if (phase == VoiceCapturePhase.Idle) return

    val isHandsFree = captureMode == RemoteDesktopVoiceCaptureMode.HandsFree
    val cancelArmed = !isHandsFree && holdIntent == RemoteDesktopVoiceCommitIntent.Cancel
    val waveColor = when {
        cancelArmed -> Color(0xFFEF4444)
        phase == VoiceCapturePhase.Finishing -> MaterialTheme.colorScheme.primary
        else -> Color(0xFF38BDF8)
    }

    Column(
        modifier = Modifier
            .widthIn(min = 246.dp, max = 360.dp)
            .shadow(16.dp, RoundedCornerShape(24.dp))
            .clip(RoundedCornerShape(24.dp))
            .background(RemoteDesktopTokens.HudDockFill)
            .border(
                1.dp,
                if (cancelArmed) Color(0xFFEF4444).copy(alpha = 0.55f) else RemoteDesktopTokens.HudGlassBorder,
                RoundedCornerShape(24.dp),
            )
            .padding(horizontal = 16.dp, vertical = 12.dp)
            .testTag("remote-desktop-voice-capsule"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (phase == VoiceCapturePhase.Listening || liveText.isNotEmpty()) {
            OrbisLiveVoiceDraftPreview(
                spokenText = liveText,
                placeholderText = L10n.tr("正在聆听，边说边出字…"),
                active = phase == VoiceCapturePhase.Listening,
                textColor = RemoteDesktopTokens.HudOnDark,
                mutedColor = RemoteDesktopTokens.HudOnDarkMuted,
                accentColor = waveColor,
                textStyle = MaterialTheme.typography.bodyMedium,
                maxHeight = 108.dp,
                modifier = Modifier
                    .then(
                        if (isHandsFree && phase == VoiceCapturePhase.Listening && liveText.isNotEmpty()) {
                            Modifier
                                .clip(RoundedCornerShape(10.dp))
                                .clickable(role = Role.Button) {
                                    onHandsFreeCommit(RemoteDesktopVoiceCommitIntent.StageInQuickText)
                                }
                                .padding(horizontal = 6.dp, vertical = 2.dp)
                        } else {
                            Modifier.padding(horizontal = 4.dp)
                        },
                    ),
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (isHandsFree) {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(Color(0xFFEF4444).copy(alpha = 0.20f))
                        .clickable(role = Role.Button) {
                            onHandsFreeCommit(RemoteDesktopVoiceCommitIntent.Cancel)
                        }
                        .testTag("remote-desktop-voice-cancel"),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = OrbisSymbols.Close,
                        contentDescription = L10n.tr("取消"),
                        tint = Color(0xFFF87171),
                        modifier = Modifier.size(16.dp),
                    )
                }
                VoiceCapsuleActionChip(
                    label = language.badge,
                    tag = "remote-desktop-voice-lang",
                    contentDescription = L10n.tr(language.accessibilityKey),
                    onClick = if (phase == VoiceCapturePhase.Listening) onCycleLanguage else null,
                )
                Box(
                    modifier = Modifier.weight(1f),
                    contentAlignment = Alignment.Center,
                ) {
                    if (phase == VoiceCapturePhase.Finishing) {
                        Text(
                            text = L10n.tr("正在整理语音"),
                            style = MaterialTheme.typography.labelSmall,
                            color = RemoteDesktopTokens.HudOnDarkMuted,
                            maxLines = 1,
                        )
                    } else {
                        OrbisLiveVoiceWave(
                            level = audioLevel,
                            color = waveColor,
                            active = true,
                            barCount = 16,
                            height = 24.dp,
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primary)
                        .clickable(role = Role.Button) {
                            onHandsFreeCommit(RemoteDesktopVoiceCommitIntent.Inject)
                        }
                        .testTag("remote-desktop-voice-inject"),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = L10n.tr("完成"),
                        tint = MaterialTheme.colorScheme.onPrimary,
                        modifier = Modifier.size(17.dp),
                    )
                }
            } else {
                val enterArmed = holdIntent == RemoteDesktopVoiceCommitIntent.InjectAndEnter
                val cancelHint = if (fromThumbPad) {
                    L10n.tr(if (cancelArmed) "松开取消" else if (thumbPadSide < 0) "右滑取消" else "左滑取消")
                } else {
                    L10n.tr("松开取消")
                }
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (phase == VoiceCapturePhase.Finishing) {
                        Text(
                            text = L10n.tr("正在整理语音"),
                            style = MaterialTheme.typography.labelSmall,
                            color = RemoteDesktopTokens.HudOnDarkMuted,
                            maxLines = 1,
                        )
                    } else {
                        OrbisLiveVoiceWave(
                            level = if (cancelArmed) audioLevel * 0.22f else audioLevel,
                            color = waveColor,
                            active = true,
                            barCount = 24,
                            height = 26.dp,
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(11.dp))
                                .background(
                                    if (cancelArmed) Color(0xFFEF4444)
                                    else Color.White.copy(alpha = 0.10f),
                                )
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Icon(
                                imageVector = OrbisSymbols.Close,
                                contentDescription = null,
                                tint = if (cancelArmed) Color.White else RemoteDesktopTokens.HudOnDarkMuted,
                                modifier = Modifier.size(12.dp),
                            )
                            Text(
                                text = cancelHint,
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = if (cancelArmed) Color.White else RemoteDesktopTokens.HudOnDarkMuted,
                                maxLines = 1,
                                softWrap = false,
                            )
                        }

                        Text(
                            text = when {
                                cancelArmed -> L10n.tr("松开取消")
                                enterArmed -> L10n.tr("松手并回车")
                                else -> L10n.tr("松手上屏")
                            },
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = when {
                                cancelArmed -> Color(0xFFF87171)
                                enterArmed -> Color(0xFF38BDF8)
                                else -> RemoteDesktopTokens.HudOnDark
                            },
                            maxLines = 1,
                            softWrap = false,
                        )

                        if (fromThumbPad) {
                            Text(
                                text = "↑ " + L10n.tr(if (enterArmed) "松手并回车" else "上滑回车"),
                                modifier = Modifier
                                    .clip(RoundedCornerShape(11.dp))
                                    .background(
                                        if (enterArmed) Color(0xFF38BDF8)
                                        else Color.White.copy(alpha = 0.10f),
                                    )
                                    .padding(horizontal = 8.dp, vertical = 4.dp),
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = if (enterArmed) Color(0xFF082F49) else RemoteDesktopTokens.HudOnDarkMuted,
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
private fun RemoteDesktopThumbHoldPad(
    phase: VoiceCapturePhase,
    holdIntent: RemoteDesktopVoiceCommitIntent,
    language: OrbisVoiceLanguage,
    dockSide: Int,
    bottomOffsetDp: Float,
    holdCallbacks: OrbisVoiceGestureCallbacks,
    onBottomOffsetChange: (Float) -> Unit,
    onFlipSide: () -> Unit,
    onCycleLanguage: () -> Unit,
    onClose: () -> Unit,
    audioLevel: Float = 0f,
) {
    val density = LocalDensity.current.density.coerceAtLeast(1f)
    val latestOffset by rememberUpdatedState(bottomOffsetDp)
    val latestSide by rememberUpdatedState(dockSide)
    val latestOnOffset by rememberUpdatedState(onBottomOffsetChange)
    val latestOnFlip by rememberUpdatedState(onFlipSide)

    val isHolding = phase == VoiceCapturePhase.Listening
    val isCancelling = isHolding && holdIntent == RemoteDesktopVoiceCommitIntent.Cancel
    val isEnterArmed = isHolding && holdIntent == RemoteDesktopVoiceCommitIntent.InjectAndEnter
    val pedalLabel = L10n.tr(
        when {
            phase == VoiceCapturePhase.Finishing -> "正在整理语音"
            isCancelling -> "松开 取消"
            isEnterArmed -> "松手 并回车"
            isHolding -> "松手上屏"
            else -> "按住 说话"
        },
    )

    val dragAndFlipHandle: @Composable () -> Unit = {
        Box(
            modifier = Modifier
                .size(width = 22.dp, height = 40.dp)
                .clip(RoundedCornerShape(11.dp))
                .clickable(
                    enabled = !isHolding,
                    role = Role.Button,
                    onClickLabel = L10n.tr("拖动调高度，点击切换左右手"),
                    onClick = { latestOnFlip() },
                )
                .pointerInput(density) {
                    var accumDxDp = 0f
                    var baseOffsetDp = latestOffset
                    var accumDyDp = 0f
                    detectDragGestures(
                        onDragStart = {
                            accumDxDp = 0f
                            accumDyDp = 0f
                            baseOffsetDp = latestOffset
                        },
                    ) { change, dragAmount ->
                        change.consume()
                        accumDyDp -= dragAmount.y / density
                        latestOnOffset((baseOffsetDp + accumDyDp).coerceIn(0f, 220f))
                        accumDxDp += dragAmount.x / density
                        if (latestSide >= 0 && accumDxDp <= -62f) {
                            accumDxDp = 0f
                            latestOnFlip()
                        } else if (latestSide < 0 && accumDxDp >= 62f) {
                            accumDxDp = 0f
                            latestOnFlip()
                        }
                    }
                }
                .semantics { contentDescription = L10n.tr("拖动调高度，点击切换左右手") },
            contentAlignment = Alignment.Center,
        ) {
            Column(
                verticalArrangement = Arrangement.spacedBy(2.8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                repeat(3) {
                    Box(
                        modifier = Modifier
                            .size(width = 3.5.dp, height = 3.5.dp)
                            .clip(CircleShape)
                            .background(Color.White.copy(alpha = 0.42f)),
                    )
                }
            }
        }
    }

    val closeButton: @Composable () -> Unit = {
        Box(
            modifier = Modifier
                .size(30.dp)
                .clip(CircleShape)
                .background(Color.White.copy(alpha = 0.10f))
                .clickable(enabled = !isHolding, role = Role.Button, onClick = onClose),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = OrbisSymbols.Close,
                contentDescription = L10n.tr("关闭"),
                tint = RemoteDesktopTokens.HudOnDarkMuted,
                modifier = Modifier.size(14.dp),
            )
        }
    }

    val langChip: @Composable () -> Unit = {
        VoiceCapsuleActionChip(
            label = language.badge,
            tag = "remote-desktop-hold-lang",
            contentDescription = L10n.tr(language.accessibilityKey),
            onClick = if (!isHolding) onCycleLanguage else null,
        )
    }

    val holdPedal: @Composable () -> Unit = {
        Box(
            modifier = Modifier
                .widthIn(min = 114.dp)
                .height(44.dp)
                .clip(RoundedCornerShape(22.dp))
                .background(
                    when {
                        isCancelling -> Color(0xFFEF4444).copy(alpha = 0.30f)
                        isEnterArmed -> Color(0xFF38BDF8).copy(alpha = 0.34f)
                        isHolding -> Color(0xFF38BDF8).copy(alpha = 0.24f)
                        else -> Color.White.copy(alpha = 0.15f)
                    },
                )
                .border(
                    1.dp,
                    when {
                        isCancelling -> Color(0xFFEF4444).copy(alpha = 0.62f)
                        isHolding -> Color(0xFF38BDF8).copy(alpha = 0.62f)
                        else -> Color.White.copy(alpha = 0.24f)
                    },
                    RoundedCornerShape(22.dp),
                )
                .padding(horizontal = 14.dp)
                .orbisVoiceGesture(enabled = phase != VoiceCapturePhase.Finishing, callbacks = holdCallbacks),
            contentAlignment = Alignment.Center,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val pedalColor = when {
                    isCancelling -> Color(0xFFF87171)
                    isEnterArmed -> Color(0xFF7DD3FC)
                    else -> RemoteDesktopTokens.HudOnDark
                }
                val pedalWaveLevel = if (isCancelling) audioLevel * 0.22f else audioLevel
                if (isHolding) {
                    OrbisVoiceWaveformBars(
                        level = pedalWaveLevel,
                        color = pedalColor,
                        barWidth = 2.3.dp,
                        barSpacing = 1.9.dp,
                        height = 13.dp,
                    )
                } else {
                    Icon(
                        imageVector = RemoteDesktopSymbols.VoiceMic,
                        contentDescription = null,
                        tint = pedalColor,
                        modifier = Modifier.size(17.dp),
                    )
                }
                Text(
                    text = pedalLabel,
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                    color = pedalColor,
                    maxLines = 1,
                    softWrap = false,
                )
                if (isHolding) {
                    OrbisVoiceWaveformBars(
                        level = pedalWaveLevel,
                        color = pedalColor,
                        barWidth = 2.3.dp,
                        barSpacing = 1.9.dp,
                        height = 13.dp,
                    )
                }
            }
        }
    }

    Row(
        modifier = Modifier
            .offset { IntOffset(0, (-bottomOffsetDp * density).roundToInt()) }
            .shadow(14.dp, RoundedCornerShape(27.dp))
            .clip(RoundedCornerShape(27.dp))
            .background(RemoteDesktopTokens.HudDockFill)
            .border(1.dp, RemoteDesktopTokens.HudGlassBorder, RoundedCornerShape(27.dp))
            .padding(horizontal = 7.dp, vertical = 5.dp)
            .testTag("remote-desktop-voice-hold-bar"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Mirror-order by thumb side so the large [按住 说话] pedal ALWAYS sits on the outer edge
        // directly underneath the resting left/right thumb without reaching across utility buttons!
        if (dockSide < 0) {
            holdPedal()
            langChip()
            closeButton()
            dragAndFlipHandle()
        } else {
            dragAndFlipHandle()
            closeButton()
            langChip()
            holdPedal()
        }
    }
}

@Composable
private fun VoiceCapsuleBackspaceChip(
    tag: String,
    onPressStart: (() -> Unit)? = null,
    onRelease: (() -> Unit)? = null,
    onStep: () -> Unit,
) {
    Box(
        modifier = Modifier
            .sizeIn(minWidth = 38.dp, minHeight = 30.dp)
            .clip(RoundedCornerShape(9.dp))
            .background(RemoteDesktopTokens.HudButtonActiveFill)
            .remoteDesktopDirectProgressiveRepeat(
                onPressStart = onPressStart,
                onRelease = onRelease,
                onStep = onStep,
            )
            .semantics {
                role = Role.Button
                contentDescription = L10n.tr("退格")
            }
            .testTag(tag)
            .padding(horizontal = 10.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = "⌫",
            style = MaterialTheme.typography.labelMedium.copy(
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
            ),
            color = Color.White,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun RemoteDesktopMiniEditBar(
    offsetXDp: Float,
    offsetYDp: Float,
    onOffsetDeltaDp: (dxDp: Float, dyDp: Float) -> Unit,
    onStepKey: (String) -> Unit,
    onClose: () -> Unit,
) {
    val density = LocalDensity.current.density.coerceAtLeast(1f)
    val latestOnDelta by rememberUpdatedState(onOffsetDeltaDp)
    Row(
        modifier = Modifier
            .offset {
                IntOffset(
                    (offsetXDp * density).roundToInt(),
                    (offsetYDp * density).roundToInt(),
                )
            }
            .shadow(12.dp, RoundedCornerShape(18.dp))
            .clip(RoundedCornerShape(18.dp))
            .background(RemoteDesktopTokens.HudDockFill)
            .border(0.9.dp, RemoteDesktopTokens.HudGlassBorder, RoundedCornerShape(18.dp))
            .pointerInput(density) {
                detectDragGestures { change, dragAmount ->
                    change.consume()
                    latestOnDelta(dragAmount.x / density, dragAmount.y / density)
                }
            }
            .padding(horizontal = 8.dp, vertical = 6.dp)
            .semantics { contentDescription = L10n.tr("迷你编辑条") }
            .testTag("remote-desktop-mini-edit-bar"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Tactile drag grip pill
        Box(
            modifier = Modifier
                .size(width = 14.dp, height = 34.dp),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(width = 3.5.dp, height = 16.dp)
                    .clip(CircleShape)
                    .background(Color.White.copy(alpha = 0.34f)),
            )
        }

        MiniEditBarKeyButton(
            label = "←",
            contentDescription = L10n.tr("光标左移"),
            tag = "remote-desktop-mini-left",
            minWidth = 44.dp,
            repeatable = true,
            onStep = { onStepKey("ArrowLeft") },
        )
        MiniEditBarKeyButton(
            label = "→",
            contentDescription = L10n.tr("光标右移"),
            tag = "remote-desktop-mini-right",
            minWidth = 44.dp,
            repeatable = true,
            onStep = { onStepKey("ArrowRight") },
        )
        MiniEditBarKeyButton(
            label = "⌫",
            contentDescription = L10n.tr("退格"),
            tag = "remote-desktop-mini-backspace",
            minWidth = 48.dp,
            repeatable = true,
            highlighted = true,
            onStep = { onStepKey("Backspace") },
        )
        MiniEditBarKeyButton(
            label = "↵",
            contentDescription = L10n.tr("回车"),
            tag = "remote-desktop-mini-enter",
            minWidth = 46.dp,
            repeatable = false,
            accent = true,
            onStep = { onStepKey("Enter") },
        )

        Box(
            modifier = Modifier
                .padding(horizontal = 1.dp)
                .size(width = 1.dp, height = 20.dp)
                .background(RemoteDesktopTokens.HudDivider),
        )

        Box(
            modifier = Modifier
                .size(width = 34.dp, height = 38.dp)
                .clip(RoundedCornerShape(11.dp))
                .clickable(role = Role.Button, onClick = onClose)
                .semantics { contentDescription = L10n.tr("收起编辑条") }
                .testTag("remote-desktop-mini-close"),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = OrbisSymbols.Close,
                contentDescription = null,
                tint = RemoteDesktopTokens.HudOnDarkMuted,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

@Composable
private fun MiniEditBarKeyButton(
    label: String,
    contentDescription: String,
    tag: String,
    minWidth: Dp,
    repeatable: Boolean,
    highlighted: Boolean = false,
    accent: Boolean = false,
    onStep: () -> Unit,
) {
    val bg = when {
        accent -> MaterialTheme.colorScheme.primary
        highlighted -> RemoteDesktopTokens.HudButtonActiveFill
        else -> RemoteDesktopTokens.HudButtonFill
    }
    val fg = when {
        accent -> MaterialTheme.colorScheme.onPrimary
        else -> Color.White
    }
    val gestureMod = if (repeatable) {
        Modifier.remoteDesktopDirectProgressiveRepeat(onStep = onStep)
    } else {
        Modifier.clickable(role = Role.Button, onClick = onStep)
    }
    Box(
        modifier = Modifier
            .sizeIn(minWidth = minWidth, minHeight = 38.dp)
            .clip(RoundedCornerShape(11.dp))
            .background(bg)
            .then(gestureMod)
            .semantics {
                role = Role.Button
                this.contentDescription = contentDescription
            }
            .testTag(tag)
            .padding(horizontal = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge.copy(
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
            ),
            color = fg,
            maxLines = 1,
            softWrap = false,
        )
    }
}

@Composable
private fun VoiceCapsuleActionChip(
    label: String,
    highlighted: Boolean = false,
    accent: Boolean = false,
    danger: Boolean = false,
    tag: String? = null,
    contentDescription: String? = null,
    onClick: (() -> Unit)?,
) {
    val bg = when {
        highlighted && danger -> MaterialTheme.colorScheme.error
        highlighted && accent -> MaterialTheme.colorScheme.primary
        highlighted -> RemoteDesktopTokens.HudButtonActiveFill
        else -> RemoteDesktopTokens.HudButtonFill
    }
    val fg = when {
        highlighted && danger -> MaterialTheme.colorScheme.onError
        highlighted && accent -> MaterialTheme.colorScheme.onPrimary
        highlighted -> Color.White
        danger -> Color(0xFFFCA5A5)
        else -> RemoteDesktopTokens.HudOnDarkMuted
    }
    Box(
        modifier = Modifier
            .heightIn(min = 28.dp)
            .clip(RoundedCornerShape(9.dp))
            .background(bg)
            .then(if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier)
            .then(if (contentDescription != null) Modifier.semantics { this.contentDescription = contentDescription } else Modifier)
            .then(if (tag != null) Modifier.testTag(tag) else Modifier)
            .padding(horizontal = 8.dp, vertical = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall.copy(
                fontWeight = if (highlighted) FontWeight.SemiBold else FontWeight.Medium,
            ),
            color = fg,
            maxLines = 1,
            softWrap = false,
        )
    }
}

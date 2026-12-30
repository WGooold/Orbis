package com.orbising.orbis

import android.graphics.BitmapFactory
import android.os.Build
import android.util.Base64
import android.util.LruCache
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.PowerSettingsNew
import androidx.compose.material.icons.rounded.Splitscreen
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun performStageHapticTick(view: View, strong: Boolean = false) {
    val primary = if (strong) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            HapticFeedbackConstants.CONFIRM
        } else {
            HapticFeedbackConstants.CONTEXT_CLICK
        }
    } else {
        HapticFeedbackConstants.CLOCK_TICK
    }
    if (!view.performHapticFeedback(primary)) {
        val fallback = if (strong) {
            HapticFeedbackConstants.LONG_PRESS
        } else {
            HapticFeedbackConstants.KEYBOARD_TAP
        }
        view.performHapticFeedback(fallback)
    }
}

/**
 * Minimal, zero-race 1:1 gesture & spring controller for the single-surface 3-detent Stage Launcher:
 * 1 height variable (`currentHeightPx`), 1 content layout, 3 snap detents (`Hidden` / `QuickPeek` / `Full`).
 */
@Stable
internal class StageLauncherSheetController(
    private val scope: CoroutineScope,
) {
    var currentHeightPx by mutableFloatStateOf(0f)
        private set
    var peekTargetPx by mutableFloatStateOf(960f)
        private set
    var fullTargetPx by mutableFloatStateOf(2000f)
        private set
    var isDragging by mutableStateOf(false)
        private set
    var dragOrigin by mutableStateOf(StageLauncherPresentation.Hidden)
        private set
    var activeDetentZone by mutableStateOf(StageLauncherPresentation.Hidden)
        private set

    private var dragUnclampedHeightPx = 0f
    private var lastRequestedTarget = StageLauncherPresentation.Hidden
    private var animJob: Job? = null

    val currentFractionToPeek: Float
        get() = (currentHeightPx / peekTargetPx.coerceAtLeast(180f)).coerceIn(0f, 1f)

    val scrimAlpha: Float
        get() = computeStageLauncherScrimAlpha(currentHeightPx, peekTargetPx, fullTargetPx)

    val isFullExpanded: Boolean
        get() = currentHeightPx >= (peekTargetPx + fullTargetPx) * 0.5f

    fun targetHeightFor(target: StageLauncherPresentation): Float = when (target) {
        StageLauncherPresentation.Hidden -> 0f
        StageLauncherPresentation.QuickPeek -> peekTargetPx
        StageLauncherPresentation.Full -> fullTargetPx
    }

    fun updateAnchors(peekPx: Float, fullPx: Float, target: StageLauncherPresentation) {
        val nextFull = fullPx.coerceAtLeast(260f)
        val nextPeek = peekPx.coerceIn(minOf(180f, nextFull), nextFull)
        val changed = abs(peekTargetPx - nextPeek) > 1f || abs(fullTargetPx - nextFull) > 1f
        peekTargetPx = nextPeek
        fullTargetPx = nextFull
        if (changed && !isDragging && target != StageLauncherPresentation.Hidden && animJob?.isActive != true) {
            val dest = targetHeightFor(target)
            if (abs(currentHeightPx - dest) > 1f) {
                animateToTarget(target)
            }
        }
    }

    fun syncPresentation(target: StageLauncherPresentation) {
        if (isDragging) return
        val needsCloseCleanup = target == StageLauncherPresentation.Hidden &&
            currentHeightPx > 0.5f &&
            animJob?.isActive != true
        if (lastRequestedTarget != target || needsCloseCleanup) {
            animateToTarget(target)
        }
    }

    fun animateToTarget(
        target: StageLauncherPresentation,
        initialVelocityPxPerSec: Float = 0f,
    ) {
        lastRequestedTarget = target
        activeDetentZone = target
        val dest = targetHeightFor(target)
        val startH = currentHeightPx
        if (abs(startH - dest) <= 0.5f && abs(initialVelocityPxPerSec) < 10f) {
            animJob?.cancel()
            animJob = null
            currentHeightPx = dest
            return
        }
        val stiffness = if (target == StageLauncherPresentation.Hidden) 480f else 390f
        val damping = if (target == StageLauncherPresentation.Hidden) 0.94f else 0.88f
        val clampedVelocity = if (initialVelocityPxPerSec.isFinite()) {
            initialVelocityPxPerSec.coerceIn(-9_000f, 9_000f)
        } else {
            0f
        }
        animJob?.cancel()
        animJob = scope.launch {
            val anim = Animatable(startH)
            anim.animateTo(
                targetValue = dest,
                initialVelocity = clampedVelocity,
                animationSpec = spring(dampingRatio = damping, stiffness = stiffness),
            ) {
                currentHeightPx = value
            }
            currentHeightPx = dest
        }
    }

    fun beginDrag(origin: StageLauncherPresentation, onPrefetch: (() -> Unit)? = null) {
        animJob?.cancel()
        animJob = null
        dragOrigin = origin
        isDragging = true
        dragUnclampedHeightPx = currentHeightPx.coerceAtLeast(0f)
        activeDetentZone = origin
        onPrefetch?.invoke()
    }

    fun updateDragBy(
        deltaUpPx: Float,
        stepFlingVelocityPxPerSec: Float,
        fastFlingVelocityPxPerSec: Float,
        minFlingPullPx: Float,
        view: View,
    ) {
        if (!deltaUpPx.isFinite()) return
        dragUnclampedHeightPx = (dragUnclampedHeightPx + deltaUpPx).coerceAtLeast(-24f)
        val nextH = clampStageSheetHeight(dragUnclampedHeightPx.coerceAtLeast(0f), fullTargetPx)
        currentHeightPx = nextH
        val zone = resolveStageLauncherDetent(
            heightPx = nextH,
            velocityUpPxPerSec = 0f,
            peekPx = peekTargetPx,
            fullPx = fullTargetPx,
            origin = dragOrigin,
            stepFlingVelocityPxPerSec = stepFlingVelocityPxPerSec,
            fastFlingVelocityPxPerSec = fastFlingVelocityPxPerSec,
            minFlingPullPx = minFlingPullPx,
        )
        if (zone != activeDetentZone) {
            performStageHapticTick(view, strong = zone == StageLauncherPresentation.Full)
            activeDetentZone = zone
        }
    }

    fun endDrag(
        velocityUpPxPerSec: Float,
        stepFlingVelocityPxPerSec: Float,
        fastFlingVelocityPxPerSec: Float,
        minFlingPullPx: Float,
        onCommit: (StageLauncherPresentation) -> Unit,
    ) {
        val releaseH = currentHeightPx
        val origin = dragOrigin
        isDragging = false
        val destination = resolveStageLauncherDetent(
            heightPx = releaseH,
            velocityUpPxPerSec = velocityUpPxPerSec,
            peekPx = peekTargetPx,
            fullPx = fullTargetPx,
            origin = origin,
            stepFlingVelocityPxPerSec = stepFlingVelocityPxPerSec,
            fastFlingVelocityPxPerSec = fastFlingVelocityPxPerSec,
            minFlingPullPx = minFlingPullPx,
        )
        onCommit(destination)
        animateToTarget(destination, initialVelocityPxPerSec = velocityUpPxPerSec)
    }

    fun cancelDrag(fallbackTarget: StageLauncherPresentation) {
        isDragging = false
        animateToTarget(fallbackTarget)
    }
}

/**
 * Content-addressed in-memory LRU bitmap caches for Stage Core app icons and window thumbnails.
 * Both icons and thumbnails are keyed strictly by `(base64.length, fnv1a64(base64))` rather than
 * bare `appId` or `windowId` so switching across paired computers can never cross-contaminate bitmaps.
 */
internal object StageIconCache {
    private val iconCache = object : LruCache<String, ImageBitmap>(192) {}
    private val thumbCache = object : LruCache<String, ImageBitmap>(36) {}

    private fun contentHash64(text: String): ULong {
        var h = 14695981039346656037uL
        for (i in text.indices) {
            h = (h xor text[i].code.toULong()) * 1099511628211uL
        }
        return h
    }

    private fun contentKey(base64: String): String =
        "${base64.length}#${contentHash64(base64).toString(16)}"

    fun getCachedIcon(base64: String?): ImageBitmap? {
        val raw = base64?.takeIf { it.isNotBlank() } ?: return null
        return iconCache.get(contentKey(raw))
    }

    fun getOrDecodeIcon(base64: String?): ImageBitmap? {
        val raw = base64?.takeIf { it.isNotBlank() } ?: return null
        val key = contentKey(raw)
        iconCache.get(key)?.let { return it }
        val decoded = decodeImageBitmap(raw) ?: return null
        iconCache.put(key, decoded)
        return decoded
    }

    fun getCachedThumbnail(base64: String?): ImageBitmap? {
        val raw = base64?.takeIf { it.isNotBlank() } ?: return null
        return thumbCache.get(contentKey(raw))
    }

    fun getOrDecodeThumbnail(base64: String?): ImageBitmap? {
        val raw = base64?.takeIf { it.isNotBlank() } ?: return null
        val key = contentKey(raw)
        thumbCache.get(key)?.let { return it }
        val decoded = decodeImageBitmap(raw) ?: return null
        thumbCache.put(key, decoded)
        return decoded
    }

    private fun decodeImageBitmap(base64: String): ImageBitmap? = runCatching {
        val raw = Base64.decode(base64, Base64.DEFAULT)
        if (raw.isEmpty()) return@runCatching null
        BitmapFactory.decodeByteArray(raw, 0, raw.size)?.asImageBitmap()
    }.getOrNull()
}

@Composable
internal fun StageAppIcon(
    appKey: String?,
    appName: String,
    iconPngBase64: String?,
    size: Dp,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    var bitmap by remember(iconPngBase64) {
        mutableStateOf(StageIconCache.getCachedIcon(iconPngBase64))
    }
    LaunchedEffect(iconPngBase64) {
        if (iconPngBase64.isNullOrBlank()) {
            bitmap = null
        } else if (bitmap == null) {
            bitmap = withContext(Dispatchers.Default) {
                StageIconCache.getOrDecodeIcon(iconPngBase64)
            }
        }
    }

    val shape = RoundedCornerShape((size.value * 0.24f).dp)
    val bmp = bitmap
    if (bmp != null) {
        Image(
            bitmap = bmp,
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = modifier
                .size(size)
                .clip(shape),
        )
    } else {
        val monogram = appName.trim().take(1).uppercase().ifEmpty { "A" }
        Box(
            modifier = modifier
                .size(size)
                .clip(shape)
                .background(palette.material.lift)
                .border(0.75.dp, palette.hairline.copy(alpha = 0.7f), shape),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = monogram,
                style = MaterialTheme.typography.labelLarge.copy(
                    fontSize = (size.value * 0.42f).sp,
                    fontWeight = FontWeight.SemiBold,
                ),
                color = palette.ink,
                maxLines = 1,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageWindowThumbnailCard(
    window: StageLauncherWindowUi,
    isActive: Boolean,
    isSecondary: Boolean = false,
    width: Dp,
    previewHeight: Dp,
    onSelect: () -> Unit,
    onNewWindow: () -> Unit,
    onSnapSecondary: (() -> Unit)? = null,
    onQuit: (() -> Unit)? = null,
    onClose: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val view = LocalView.current
    var menuExpanded by remember { mutableStateOf(false) }

    val thumbBase64 = window.thumbnailJpegBase64?.takeIf { it.isNotBlank() }
    var thumb by remember(thumbBase64) {
        mutableStateOf(StageIconCache.getCachedThumbnail(thumbBase64))
    }
    LaunchedEffect(thumbBase64) {
        if (thumb == null && thumbBase64 != null) {
            val decoded = withContext(Dispatchers.Default) {
                StageIconCache.getOrDecodeThumbnail(thumbBase64)
            }
            if (decoded != null) {
                thumb = decoded
            }
        }
    }

    val outerShape = RoundedCornerShape(16.dp)
    val innerShape = RoundedCornerShape(10.dp)
    val cardContent: @Composable () -> Unit = {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(previewHeight)
                    .clip(innerShape)
                    .background(if (isActive) palette.material.lift else palette.material.base)
                    .border(0.5.dp, palette.hairline.copy(alpha = 0.35f), innerShape),
            ) {
                val bmp = thumb
                if (bmp != null) {
                    Image(
                        bitmap = bmp,
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                } else {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        StageAppIcon(
                            appKey = window.appIdentityKey,
                            appName = window.appName,
                            iconPngBase64 = window.iconPngBase64,
                            size = 32.dp,
                        )
                    }
                }

                // Single quiet corner close button; secondary actions (split / new window / quit) live in long-press menu
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(5.dp)
                        .size(22.dp)
                        .clip(CircleShape)
                        .background(palette.material.top.copy(alpha = if (dark) 0.78f else 0.86f))
                        .border(0.5.dp, palette.hairline.copy(alpha = 0.55f), CircleShape)
                        .clickable(role = Role.Button, onClick = onClose)
                        .semantics { contentDescription = L10n.tr("关闭窗口") }
                        .testTag("stage-window-close-${window.windowId}"),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = OrbisSymbols.Close,
                        contentDescription = null,
                        tint = palette.ink,
                        modifier = Modifier.size(11.dp),
                    )
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                StageAppIcon(
                    appKey = window.appIdentityKey,
                    appName = window.appName,
                    iconPngBase64 = window.iconPngBase64,
                    size = 16.dp,
                )
                Text(
                    text = window.title.ifBlank { window.appName },
                    style = MaterialTheme.typography.labelSmall.copy(
                        fontSize = 12.sp,
                        fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = if (isActive) palette.accent else palette.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (isActive || isSecondary) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(if (isActive) palette.success else palette.accent),
                    )
                }
            }
        }
    }

    Box(modifier = Modifier.width(width)) {
        val cardInteractionModifier = Modifier
            .fillMaxWidth()
            .clip(outerShape)
            .combinedClickable(
                role = Role.Button,
                onClick = onSelect,
                onLongClick = {
                    performStageHapticTick(view, strong = true)
                    menuExpanded = true
                },
            )
            .testTag("stage-window-card-${window.windowId}")

        if (isActive) {
            CompositionLocalProvider(LocalOrbisSurface provides null) {
                NeumorphSurface(
                    modifier = cardInteractionModifier,
                    shape = outerShape,
                    style = NeumorphStyle.Pressed,
                    shadowScale = 0.40f,
                    contentPadding = 6.dp,
                ) {
                    cardContent()
                }
            }
        } else {
            Box(
                modifier = cardInteractionModifier
                    .background(palette.material.lift)
                    .border(0.5.dp, palette.hairline.copy(alpha = 0.30f), outerShape)
                    .padding(6.dp),
            ) {
                cardContent()
            }
        }

        NeumorphMenu(
            expanded = menuExpanded,
            onDismissRequest = { menuExpanded = false },
            preferAbove = true,
        ) {
            NeumorphMenuItem(
                text = { Text(L10n.tr("新建窗口")) },
                leadingIcon = {
                    Icon(
                        imageVector = OrbisSymbols.Add,
                        contentDescription = null,
                        tint = palette.ink,
                        modifier = Modifier.size(18.dp),
                    )
                },
                onClick = {
                    menuExpanded = false
                    onNewWindow()
                },
            )
            if (onSnapSecondary != null && !isActive && !isSecondary) {
                NeumorphMenuItem(
                    text = { Text(L10n.tr("下半屏贴靠")) },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Rounded.Splitscreen,
                            contentDescription = null,
                            tint = palette.ink,
                            modifier = Modifier.size(18.dp),
                        )
                    },
                    modifier = Modifier.testTag("stage-window-snap-${window.windowId}"),
                    onClick = {
                        menuExpanded = false
                        onSnapSecondary()
                    },
                )
            }
            NeumorphMenuItem(
                text = { Text(L10n.tr("关闭窗口")) },
                leadingIcon = {
                    Icon(
                        imageVector = OrbisSymbols.Close,
                        contentDescription = null,
                        tint = palette.ink,
                        modifier = Modifier.size(18.dp),
                    )
                },
                onClick = {
                    menuExpanded = false
                    onClose()
                },
            )
            if (onQuit != null) {
                NeumorphMenuItem(
                    text = { Text(L10n.tr("退出应用"), color = palette.danger) },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Rounded.PowerSettingsNew,
                            contentDescription = null,
                            tint = palette.danger,
                            modifier = Modifier.size(18.dp),
                        )
                    },
                    modifier = Modifier.testTag("stage-window-quit-${window.windowId}"),
                    onClick = {
                        menuExpanded = false
                        onQuit()
                    },
                )
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageDockIconCell(
    app: StageLauncherAppUi,
    editing: Boolean = false,
    onClick: () -> Unit,
    onNewWindow: (() -> Unit)? = null,
    onEditDock: (() -> Unit)? = null,
    onRemove: (() -> Unit)? = null,
    onQuit: (() -> Unit)? = null,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    var menuExpanded by remember { mutableStateOf(false) }
    val hasContextMenu = !editing && (onNewWindow != null || onEditDock != null || onRemove != null || onQuit != null)

    Box {
        Column(
            modifier = Modifier
                .width(52.dp)
                .clip(RoundedCornerShape(12.dp))
                .then(
                    if (editing && onRemove != null) {
                        Modifier.clickable(role = Role.Button, onClick = onRemove)
                    } else if (hasContextMenu) {
                        Modifier.combinedClickable(
                            role = Role.Button,
                            onClick = onClick,
                            onLongClick = {
                                performStageHapticTick(view, strong = true)
                                menuExpanded = true
                            },
                        )
                    } else {
                        Modifier.clickable(role = Role.Button, onClick = onClick)
                    },
                )
                .padding(vertical = 2.dp)
                .semantics { contentDescription = app.appName }
                .testTag("stage-dock-app-${app.appId}"),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Box(modifier = Modifier.size(48.dp), contentAlignment = Alignment.Center) {
                StageAppIcon(
                    appKey = app.appId,
                    appName = app.appName,
                    iconPngBase64 = app.iconPngBase64,
                    size = 46.dp,
                )
                if (editing && onRemove != null) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .size(18.dp)
                            .clip(CircleShape)
                            .background(palette.danger)
                            .border(1.5.dp, palette.material.base, CircleShape)
                            .semantics { contentDescription = L10n.tr("从程序坞移除") },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = OrbisSymbols.Close,
                            contentDescription = null,
                            tint = palette.onAccent,
                            modifier = Modifier.size(10.dp),
                        )
                    }
                }
            }
            Box(
                modifier = Modifier
                    .size(4.dp)
                    .clip(CircleShape)
                    .background(if (app.isRunning) palette.accent else Color.Transparent),
            )
        }

        if (hasContextMenu) {
            NeumorphMenu(
                expanded = menuExpanded,
                onDismissRequest = { menuExpanded = false },
                preferAbove = true,
            ) {
                if (onNewWindow != null) {
                    NeumorphMenuItem(
                        text = { Text(L10n.tr("新建窗口")) },
                        leadingIcon = {
                            Icon(
                                imageVector = OrbisSymbols.Add,
                                contentDescription = null,
                                tint = palette.ink,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        onClick = {
                            menuExpanded = false
                            onNewWindow()
                        },
                    )
                }
                if (onEditDock != null) {
                    NeumorphMenuItem(
                        text = { Text(L10n.tr("编辑")) },
                        leadingIcon = {
                            Icon(
                                imageVector = OrbisSymbols.Edit,
                                contentDescription = null,
                                tint = palette.ink,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        onClick = {
                            menuExpanded = false
                            onEditDock()
                        },
                    )
                }
                if (onRemove != null) {
                    NeumorphMenuItem(
                        text = { Text(L10n.tr("从程序坞移除")) },
                        leadingIcon = {
                            Icon(
                                imageVector = OrbisSymbols.Close,
                                contentDescription = null,
                                tint = palette.ink,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        onClick = {
                            menuExpanded = false
                            onRemove()
                        },
                    )
                }
                if (onQuit != null) {
                    NeumorphMenuItem(
                        text = { Text(L10n.tr("退出应用"), color = palette.danger) },
                        leadingIcon = {
                            Icon(
                                imageVector = Icons.Rounded.PowerSettingsNew,
                                contentDescription = null,
                                tint = palette.danger,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        onClick = {
                            menuExpanded = false
                            onQuit()
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun StageDockAddCell(
    onClick: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val shape = RoundedCornerShape(11.dp)
    Column(
        modifier = Modifier
            .width(52.dp)
            .clip(RoundedCornerShape(12.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(vertical = 2.dp)
            .semantics { contentDescription = L10n.tr("添加到程序坞") }
            .testTag("stage-dock-add-button"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(
            modifier = Modifier.size(48.dp),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(46.dp)
                    .clip(shape)
                    .background(palette.material.lift)
                    .border(0.5.dp, palette.hairline.copy(alpha = 0.40f), shape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = OrbisSymbols.Add,
                    contentDescription = null,
                    tint = palette.muted,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        Spacer(Modifier.size(4.dp))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageAppGridCell(
    app: StageLauncherAppUi,
    inDock: Boolean,
    editingDock: Boolean,
    onOpen: () -> Unit,
    onNewWindow: (() -> Unit)? = null,
    onToggleDock: (() -> Unit)? = null,
    onQuit: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val view = LocalView.current
    var menuExpanded by remember { mutableStateOf(false) }
    val hasContextMenu = !editingDock && (onNewWindow != null || onToggleDock != null || onQuit != null)

    Box(modifier = modifier) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(14.dp))
                .then(
                    if (editingDock && onToggleDock != null) {
                        Modifier.clickable(role = Role.Button) {
                            performStageHapticTick(view, strong = !inDock)
                            onToggleDock()
                        }
                    } else if (hasContextMenu) {
                        Modifier.combinedClickable(
                            role = Role.Button,
                            onClick = onOpen,
                            onLongClick = {
                                performStageHapticTick(view, strong = true)
                                menuExpanded = true
                            },
                        )
                    } else {
                        Modifier.clickable(role = Role.Button, onClick = onOpen)
                    },
                )
                .padding(horizontal = 4.dp, vertical = 6.dp)
                .testTag("stage-all-app-${app.appId}"),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Box(
                modifier = Modifier.size(56.dp),
                contentAlignment = Alignment.Center,
            ) {
                StageAppIcon(
                    appKey = app.appId,
                    appName = app.appName,
                    iconPngBase64 = app.iconPngBase64,
                    size = 52.dp,
                )
                if (editingDock && onToggleDock != null) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .size(19.dp)
                            .clip(CircleShape)
                            .background(if (inDock) palette.accent else palette.material.lift)
                            .border(
                                width = 1.2.dp,
                                color = if (inDock) palette.material.base else palette.hairline,
                                shape = CircleShape,
                            )
                            .semantics {
                                contentDescription = if (inDock) {
                                    L10n.tr("从程序坞移除")
                                } else {
                                    L10n.tr("添加到程序坞")
                                }
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (inDock) OrbisSymbols.Check else OrbisSymbols.Add,
                            contentDescription = null,
                            tint = if (inDock) palette.onAccent else palette.muted,
                            modifier = Modifier.size(11.dp),
                        )
                    }
                }
            }
            Text(
                text = app.appName,
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Normal,
                ),
                color = palette.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
                modifier = Modifier.fillMaxWidth(),
            )
            Box(
                modifier = Modifier
                    .size(4.dp)
                    .clip(CircleShape)
                    .background(if (app.isRunning) palette.accent else Color.Transparent),
            )
        }

        if (hasContextMenu) {
            NeumorphMenu(
                expanded = menuExpanded,
                onDismissRequest = { menuExpanded = false },
                preferAbove = true,
            ) {
                if (onNewWindow != null) {
                    NeumorphMenuItem(
                        text = { Text(L10n.tr("新建窗口")) },
                        leadingIcon = {
                            Icon(
                                imageVector = OrbisSymbols.Add,
                                contentDescription = null,
                                tint = palette.ink,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        onClick = {
                            menuExpanded = false
                            onNewWindow()
                        },
                    )
                }
                if (onToggleDock != null) {
                    NeumorphMenuItem(
                        text = { Text(if (inDock) L10n.tr("从程序坞移除") else L10n.tr("添加到程序坞")) },
                        leadingIcon = {
                            Icon(
                                imageVector = if (inDock) OrbisSymbols.Close else OrbisSymbols.Add,
                                contentDescription = null,
                                tint = palette.ink,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        onClick = {
                            menuExpanded = false
                            onToggleDock()
                        },
                    )
                }
                if (onQuit != null) {
                    NeumorphMenuItem(
                        text = { Text(L10n.tr("退出应用"), color = palette.danger) },
                        leadingIcon = {
                            Icon(
                                imageVector = Icons.Rounded.PowerSettingsNew,
                                contentDescription = null,
                                tint = palette.danger,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        onClick = {
                            menuExpanded = false
                            onQuit()
                        },
                    )
                }
            }
        }
    }
}

/**
 * Single-surface 3-detent Stage Launcher sheet (`Hidden` <-> `QuickPeek` <-> `Full`):
 * One unified porcelain card of height `fullTargetPx` translated vertically 1:1 with finger height.
 * At `QuickPeek`, the top portion cleanly frames Open Windows + the Dock icon strip;
 * pulling higher reveals the unified All Apps grid (running apps prioritized first) and bottom Search well.
 */
internal fun computeStageLauncherGridColumns(containerWidthDp: Float): Int {
    if (!containerWidthDp.isFinite() || containerWidthDp <= 0f) return 4
    return when {
        containerWidthDp >= 620f -> 6
        containerWidthDp >= 480f -> 5
        else -> 4
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun StageInteractiveLauncherOverlay(
    presentation: StageLauncherPresentation,
    sheetController: StageLauncherSheetController,
    launcher: StageLauncherStateUi,
    activeWindowId: String?,
    secondaryWindowId: String? = null,
    canSnapSecondary: Boolean = false,
    dockCustomState: StageDockCustomState = StageDockCustomState(),
    bookFoldTrailingLeafOnly: Boolean = false,
    onPresentationChange: (StageLauncherPresentation) -> Unit,
    onSelectWindow: (StageLauncherWindowUi) -> Unit,
    onSnapSecondaryWindow: ((StageLauncherWindowUi) -> Unit)? = null,
    onCloseWindow: (StageLauncherWindowUi) -> Unit,
    onQuitApp: ((windowId: String?, pid: Int?, bundleId: String?, appId: String?, appName: String) -> Unit)? = null,
    onNewWindowForApp: (bundleId: String?, appId: String?, appName: String) -> Unit,
    onOpenApp: (StageLauncherAppUi) -> Unit,
    onToggleDockApp: ((StageLauncherAppUi) -> Unit)? = null,
    onResetDock: (() -> Unit)? = null,
    onRefresh: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val density = LocalDensity.current
    val view = LocalView.current
    val focusManager = LocalFocusManager.current
    val statusTopDp = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottomDp = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    var editingDock by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var pendingSearchFocus by remember { mutableStateOf(false) }
    val searchFocusRequester = remember { FocusRequester() }
    val listState = rememberLazyListState()

    LaunchedEffect(presentation) {
        sheetController.syncPresentation(presentation)
        if (presentation == StageLauncherPresentation.Hidden) {
            editingDock = false
            pendingSearchFocus = false
            if (query.isNotEmpty()) query = ""
            focusManager.clearFocus(force = false)
            if (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0) {
                listState.scrollToItem(0)
            }
        } else if (presentation == StageLauncherPresentation.QuickPeek) {
            pendingSearchFocus = false
            if (query.isNotEmpty()) query = ""
            focusManager.clearFocus(force = false)
            if (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0) {
                listState.animateScrollToItem(0)
            }
        }
    }

    LaunchedEffect(presentation, pendingSearchFocus) {
        if (presentation == StageLauncherPresentation.Full && pendingSearchFocus) {
            delay(120L)
            runCatching { searchFocusRequester.requestFocus() }
            pendingSearchFocus = false
        }
    }

    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val containerWidthDp = maxWidth.value.coerceAtLeast(240f)
        val containerHeightDp = maxHeight.value.coerceAtLeast(240f)
        val isLargeFormat = minOf(containerWidthDp, containerHeightDp) >= 560f ||
            maxOf(containerWidthDp, containerHeightDp) >= 920f
        val cardMaxWidthDp: Dp? = when {
            bookFoldTrailingLeafOnly -> ((maxWidth - 20.dp) * 0.5f).coerceAtLeast(280.dp)
            containerWidthDp >= 620f -> minOf(maxWidth - 28.dp, 720.dp)
            else -> null
        }
        val effectiveCardWidthDp = cardMaxWidthDp?.value ?: containerWidthDp
        val gridCols = computeStageLauncherGridColumns(effectiveCardWidthDp)
        val isWideCard = effectiveCardWidthDp >= 580f
        val winCardWidth = if (isWideCard) 176.dp else 156.dp
        val winPreviewHeight = if (isWideCard) 104.dp else 92.dp

        val containerHeightPx = with(density) { maxHeight.toPx() }.coerceAtLeast(320f)
        val statusTopPx = with(density) { statusTopDp.toPx() }
        val dockAppsAll = remember(launcher.apps, dockCustomState) {
            stageDockApps(launcher.apps, dockCustomState)
        }
        val showDockSection = dockAppsAll.isNotEmpty() || launcher.apps.isNotEmpty()
        val hasWindows = launcher.windows.isNotEmpty()
        val peekHeightDp = computeStageLauncherPeekHeightDp(
            hasWindows = hasWindows,
            showDock = showDockSection,
            isWideCard = isWideCard,
            navBottomDp = navBottomDp.value,
        )
        val rawFullPx = (containerHeightPx - statusTopPx - with(density) { 8.dp.toPx() })
            .coerceAtLeast(260f)
        val computedFullPx = if (isLargeFormat) {
            minOf(rawFullPx, with(density) { 860.dp.toPx() })
        } else {
            rawFullPx
        }
        val computedPeekPx = with(density) { peekHeightDp.dp.toPx() }
            .coerceAtMost(computedFullPx * 0.68f)
            .coerceAtLeast(minOf(200f, computedFullPx))

        LaunchedEffect(computedPeekPx, computedFullPx) {
            sheetController.updateAnchors(computedPeekPx, computedFullPx, presentation)
        }

        val visibleHeightPx = sheetController.currentHeightPx
        val isOpen = presentation != StageLauncherPresentation.Hidden
        val isVisible = visibleHeightPx > 1f || isOpen || sheetController.isDragging

        if (isVisible) {
            val currentPresentation by rememberUpdatedState(presentation)
            val currentOnPresentationChange by rememberUpdatedState(onPresentationChange)
            val stepFlingVy = with(density) { 340.dp.toPx() }
            val fastFlingVy = with(density) { 1350.dp.toPx() }
            val minFlingPullPx = with(density) { 18.dp.toPx() }

            BackHandler(enabled = isOpen) {
                val prev = if (currentPresentation == StageLauncherPresentation.Full) {
                    StageLauncherPresentation.QuickPeek
                } else {
                    StageLauncherPresentation.Hidden
                }
                performStageHapticTick(view, strong = false)
                currentOnPresentationChange(prev)
                sheetController.animateToTarget(prev)
            }

            val isFullMode = sheetController.isFullExpanded
            val rootTag = if (isFullMode) "stage-launcher-sheet" else "stage-quick-switcher"
            val sheetShape = RoundedCornerShape(topStart = 32.dp, topEnd = 32.dp)
            val scrimInteraction = remember { MutableInteractionSource() }
            val sheetInteraction = remember { MutableInteractionSource() }
            val gripInteraction = remember { MutableInteractionSource() }

            val directSheetDragModifier = Modifier.pointerInput(sheetController) {
                val velocityTracker = VelocityTracker()
                detectVerticalDragGestures(
                    onDragStart = {
                        velocityTracker.resetTracking()
                        val origin = if (currentPresentation == StageLauncherPresentation.Hidden) {
                            StageLauncherPresentation.QuickPeek
                        } else {
                            currentPresentation
                        }
                        focusManager.clearFocus(force = false)
                        sheetController.beginDrag(origin)
                    },
                    onVerticalDrag = { change, dragAmount ->
                        change.consume()
                        velocityTracker.addPosition(change.uptimeMillis, change.position)
                        sheetController.updateDragBy(
                            deltaUpPx = -dragAmount,
                            stepFlingVelocityPxPerSec = stepFlingVy,
                            fastFlingVelocityPxPerSec = fastFlingVy,
                            minFlingPullPx = minFlingPullPx,
                            view = view,
                        )
                    },
                    onDragEnd = {
                        val vy = velocityTracker.calculateVelocity().y
                        sheetController.endDrag(
                            velocityUpPxPerSec = -vy,
                            stepFlingVelocityPxPerSec = stepFlingVy,
                            fastFlingVelocityPxPerSec = fastFlingVy,
                            minFlingPullPx = minFlingPullPx,
                            onCommit = currentOnPresentationChange,
                        )
                    },
                    onDragCancel = {
                        sheetController.cancelDrag(currentPresentation)
                    },
                )
            }

            val nestedPullDownConnection = remember(listState, sheetController) {
                object : NestedScrollConnection {
                    override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                        if (source != NestedScrollSource.UserInput) return Offset.Zero
                        val atTop = listState.firstVisibleItemIndex == 0 &&
                            listState.firstVisibleItemScrollOffset == 0
                        val sheetPulledBelowFull = sheetController.currentHeightPx < sheetController.fullTargetPx - 0.5f
                        if ((atTop && available.y > 0f) || (sheetController.isDragging && sheetPulledBelowFull)) {
                            if (!sheetController.isDragging) {
                                focusManager.clearFocus(force = false)
                                sheetController.beginDrag(StageLauncherPresentation.Full)
                            }
                            sheetController.updateDragBy(
                                deltaUpPx = -available.y,
                                stepFlingVelocityPxPerSec = stepFlingVy,
                                fastFlingVelocityPxPerSec = fastFlingVy,
                                minFlingPullPx = minFlingPullPx,
                                view = view,
                            )
                            return Offset(0f, available.y)
                        }
                        return Offset.Zero
                    }

                    override suspend fun onPreFling(available: Velocity): Velocity {
                        if (sheetController.isDragging) {
                            sheetController.endDrag(
                                velocityUpPxPerSec = -available.y,
                                stepFlingVelocityPxPerSec = stepFlingVy,
                                fastFlingVelocityPxPerSec = fastFlingVy,
                                minFlingPullPx = minFlingPullPx,
                                onCommit = currentOnPresentationChange,
                            )
                            return available
                        }
                        return Velocity.Zero
                    }
                }
            }

            val pointerReleaseSafetyModifier = Modifier.pointerInput(sheetController) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent(PointerEventPass.Final)
                    } while (event.changes.any { it.pressed })
                    if (sheetController.isDragging) {
                        sheetController.scopeReleaseFallback(
                            stepFlingVelocityPxPerSec = stepFlingVy,
                            fastFlingVelocityPxPerSec = fastFlingVy,
                            minFlingPullPx = minFlingPullPx,
                            onCommit = currentOnPresentationChange,
                        )
                    }
                }
            }

            val filteredWindows = remember(launcher.windows, query, activeWindowId) {
                filterStageLauncherWindows(launcher.windows, query).sortedWith(
                    compareByDescending<StageLauncherWindowUi> { it.windowId == activeWindowId }
                        .thenByDescending { it.isFocused }
                        .thenBy { it.isMinimized },
                )
            }
            val displayApps = remember(launcher.apps, launcher.windows, query) {
                stageAllAppsForDisplay(launcher.apps, launcher.windows, query)
            }
            val appRows = remember(displayApps, gridCols) { displayApps.chunked(gridCols) }
            val expandToFullFraction = ((visibleHeightPx - sheetController.peekTargetPx) /
                (sheetController.fullTargetPx - sheetController.peekTargetPx).coerceAtLeast(1f))
                .coerceIn(0f, 1f)

            val handleTargetWidth = when {
                sheetController.isDragging && sheetController.activeDetentZone == StageLauncherPresentation.Full -> 52.dp
                sheetController.isDragging -> 44.dp
                else -> 36.dp
            }
            val animatedHandleWidth by animateDpAsState(
                targetValue = handleTargetWidth,
                animationSpec = spring(stiffness = Spring.StiffnessMedium),
                label = "stageLauncherHandleWidth",
            )

            val cardHeightPx = maxOf(sheetController.fullTargetPx, visibleHeightPx).coerceAtLeast(1f)
            val cardOffsetYPx = (sheetController.fullTargetPx - visibleHeightPx).coerceAtLeast(0f)

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .testTag(rootTag),
            ) {
                // Backdrop scrim: strictly non-interactive when closing/hidden so bottom bar never blocks
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .graphicsLayer { alpha = sheetController.scrimAlpha }
                        .background(palette.material.scrim)
                        .then(
                            if (isOpen) {
                                Modifier.clickable(
                                    interactionSource = scrimInteraction,
                                    indication = null,
                                ) {
                                    focusManager.clearFocus(force = false)
                                    currentOnPresentationChange(StageLauncherPresentation.Hidden)
                                    sheetController.animateToTarget(StageLauncherPresentation.Hidden)
                                }
                            } else {
                                Modifier
                            },
                        ),
                )

                // Single physical porcelain card translated vertically 1:1 with live sheet height
                Column(
                    modifier = Modifier
                        .align(if (bookFoldTrailingLeafOnly) Alignment.BottomEnd else Alignment.BottomCenter)
                        .then(
                            if (cardMaxWidthDp != null) {
                                Modifier
                                    .padding(
                                        start = if (bookFoldTrailingLeafOnly) 0.dp else 14.dp,
                                        end = if (bookFoldTrailingLeafOnly) 6.dp else 14.dp,
                                    )
                                    .widthIn(max = cardMaxWidthDp)
                                    .fillMaxWidth()
                            } else {
                                Modifier.fillMaxWidth()
                            },
                        )
                        .height(with(density) { cardHeightPx.toDp() })
                        .offset { IntOffset(0, cardOffsetYPx.roundToInt()) }
                        .clip(sheetShape)
                        .background(palette.material.base)
                        .border(
                            width = 0.85.dp,
                            brush = Brush.verticalGradient(
                                listOf(
                                    palette.material.lightShadow.copy(alpha = if (dark) 0.36f else 0.78f),
                                    palette.hairline.copy(alpha = 0.35f),
                                ),
                            ),
                            shape = sheetShape,
                        )
                        .then(
                            if (isOpen) {
                                Modifier
                                    .clickable(
                                        interactionSource = sheetInteraction,
                                        indication = null,
                                        onClick = {},
                                    )
                                    .then(directSheetDragModifier)
                                    .then(pointerReleaseSafetyModifier)
                            } else {
                                Modifier
                            },
                        ),
                ) {
                    // Minimal top grip bar: tap toggles QuickPeek <-> Full, drag moves 1:1; quiet search trigger in QuickPeek
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(28.dp)
                            .clickable(
                                interactionSource = gripInteraction,
                                indication = null,
                            ) {
                                val next = if (isFullMode) {
                                    StageLauncherPresentation.QuickPeek
                                } else {
                                    StageLauncherPresentation.Full
                                }
                                performStageHapticTick(view, strong = next == StageLauncherPresentation.Full)
                                currentOnPresentationChange(next)
                                sheetController.animateToTarget(next)
                            },
                    ) {
                        StageRecessedGrip(
                            width = animatedHandleWidth,
                            height = 4.dp,
                            emphasized = sheetController.isDragging &&
                                sheetController.activeDetentZone == StageLauncherPresentation.Full,
                            modifier = Modifier.align(Alignment.Center),
                        )

                        if (launcher.loading) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterEnd)
                                    .padding(end = 18.dp),
                            ) {
                                NeumorphStatusDot(tint = palette.accent, pulsing = true)
                            }
                        } else if (!editingDock && expandToFullFraction < 0.85f) {
                            val searchAlpha = (1f - expandToFullFraction * 1.4f).coerceIn(0f, 1f)
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterEnd)
                                    .padding(end = 12.dp)
                                    .size(32.dp)
                                    .graphicsLayer { alpha = searchAlpha }
                                    .clip(CircleShape)
                                    .clickable(role = Role.Button) {
                                        performStageHapticTick(view, strong = false)
                                        pendingSearchFocus = true
                                        currentOnPresentationChange(StageLauncherPresentation.Full)
                                        sheetController.animateToTarget(StageLauncherPresentation.Full)
                                    }
                                    .semantics { contentDescription = L10n.tr("搜索") }
                                    .testTag("stage-launcher-expand-search"),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = OrbisSymbols.Search,
                                    contentDescription = null,
                                    tint = palette.muted,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }

                    // Contextual Dock Edit controls (shown only while editing Dock)
                    if (editingDock && onToggleDockApp != null) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(32.dp)
                                .padding(horizontal = 20.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            Text(
                                text = L10n.tr("程序坞"),
                                style = MaterialTheme.typography.labelMedium.copy(
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                ),
                                color = palette.muted,
                                modifier = Modifier.weight(1f),
                            )
                            if (dockCustomState.isCustomized && onResetDock != null) {
                                Text(
                                    text = L10n.tr("恢复默认"),
                                    style = MaterialTheme.typography.labelMedium.copy(
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                    ),
                                    color = palette.muted,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable(role = Role.Button) {
                                            performStageHapticTick(view, strong = false)
                                            onResetDock()
                                        }
                                        .padding(horizontal = 6.dp, vertical = 4.dp)
                                        .testTag("stage-dock-reset-button"),
                                )
                            }
                            Text(
                                text = L10n.tr("完成"),
                                style = MaterialTheme.typography.labelLarge.copy(
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                ),
                                color = palette.accent,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable(role = Role.Button) {
                                        editingDock = false
                                        performStageHapticTick(view, strong = false)
                                    }
                                    .padding(horizontal = 6.dp, vertical = 4.dp)
                                    .testTag("stage-dock-edit-button"),
                            )
                        }
                    }

                    // Single unified content list: Open Windows -> Dock Strip -> All Apps (running apps first)
                    val showDockRow = (query.isBlank() || editingDock) && showDockSection
                    LazyColumn(
                        state = listState,
                        userScrollEnabled = presentation == StageLauncherPresentation.Full,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .nestedScroll(nestedPullDownConnection),
                        contentPadding = PaddingValues(top = 2.dp, bottom = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        // 1. Open Windows carousel (hero section; hidden when empty so Dock & Apps float cleanly)
                        if (filteredWindows.isNotEmpty()) {
                            item(key = "section-windows") {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Text(
                                        text = L10n.tr("窗口"),
                                        style = MaterialTheme.typography.labelMedium.copy(
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.Medium,
                                        ),
                                        color = palette.muted,
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                    )
                                    LazyRow(
                                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        items(filteredWindows, key = { it.windowId }) { win ->
                                            StageWindowThumbnailCard(
                                                window = win,
                                                isActive = win.windowId == activeWindowId,
                                                isSecondary = win.windowId == secondaryWindowId,
                                                width = winCardWidth,
                                                previewHeight = winPreviewHeight,
                                                onSelect = { onSelectWindow(win) },
                                                onNewWindow = {
                                                    onNewWindowForApp(win.bundleId, win.bundleId, win.appName)
                                                },
                                                onSnapSecondary = if (canSnapSecondary && onSnapSecondaryWindow != null) {
                                                    { onSnapSecondaryWindow(win) }
                                                } else {
                                                    null
                                                },
                                                onQuit = if (onQuitApp != null && !isStageProtectedShellApp(win.bundleId, null, win.appName)) {
                                                    { onQuitApp(win.windowId, win.pid, win.bundleId, win.bundleId, win.appName) }
                                                } else {
                                                    null
                                                },
                                                onClose = { onCloseWindow(win) },
                                            )
                                        }
                                    }
                                }
                            }
                        }

                        // 2. Clean recessed Porcelain Dock strip (self-evident without section title)
                        if (showDockRow) {
                            item(key = "section-dock") {
                                CompositionLocalProvider(LocalOrbisSurface provides null) {
                                    NeumorphSurface(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 16.dp),
                                        shape = RoundedCornerShape(22.dp),
                                        style = NeumorphStyle.Pressed,
                                        shadowScale = 0.40f,
                                    ) {
                                        if (dockAppsAll.isEmpty() && editingDock) {
                                            Box(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .height(74.dp),
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Icon(
                                                    imageVector = OrbisSymbols.Add,
                                                    contentDescription = L10n.tr("添加到程序坞"),
                                                    tint = palette.muted,
                                                    modifier = Modifier.size(20.dp),
                                                )
                                            }
                                        } else {
                                            LazyRow(
                                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                                                horizontalArrangement = Arrangement.spacedBy(14.dp),
                                            ) {
                                                items(dockAppsAll, key = { "dock-${it.appId}" }) { app ->
                                                    val canQuit = onQuitApp != null &&
                                                        app.isRunning &&
                                                        !isStageProtectedShellApp(app.bundleId, app.appId, app.appName)
                                                    StageDockIconCell(
                                                        app = app,
                                                        editing = editingDock,
                                                        onClick = { onOpenApp(app) },
                                                        onNewWindow = if (app.isRunning) {
                                                            { onNewWindowForApp(app.bundleId, app.appId, app.appName) }
                                                        } else {
                                                            null
                                                        },
                                                        onEditDock = onToggleDockApp?.let {
                                                            {
                                                                editingDock = true
                                                                if (currentPresentation != StageLauncherPresentation.Full) {
                                                                    currentOnPresentationChange(StageLauncherPresentation.Full)
                                                                    sheetController.animateToTarget(StageLauncherPresentation.Full)
                                                                }
                                                            }
                                                        },
                                                        onRemove = onToggleDockApp?.let { toggle ->
                                                            {
                                                                performStageHapticTick(view, strong = false)
                                                                toggle(app)
                                                            }
                                                        },
                                                        onQuit = if (canQuit) {
                                                            { onQuitApp?.invoke(null, app.pid, app.bundleId, app.appId, app.appName) }
                                                        } else {
                                                            null
                                                        },
                                                    )
                                                }
                                                if (!editingDock && onToggleDockApp != null) {
                                                    item(key = "dock-add") {
                                                        StageDockAddCell(
                                                            onClick = {
                                                                performStageHapticTick(view, strong = true)
                                                                editingDock = true
                                                                if (currentPresentation != StageLauncherPresentation.Full) {
                                                                    currentOnPresentationChange(StageLauncherPresentation.Full)
                                                                    sheetController.animateToTarget(StageLauncherPresentation.Full)
                                                                }
                                                            },
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // 3. Unified All Apps grid (running & background tray apps prioritized first; zero extra chip style)
                        if (appRows.isNotEmpty()) {
                            item(key = "header-all-apps") {
                                val needsQuickZoneBreather = filteredWindows.isNotEmpty() || showDockRow
                                Column {
                                    if (needsQuickZoneBreather) {
                                        Spacer(Modifier.height(12.dp))
                                    }
                                    Text(
                                        text = L10n.tr("全部应用"),
                                        style = MaterialTheme.typography.labelMedium.copy(
                                            fontSize = 12.sp,
                                            fontWeight = FontWeight.Medium,
                                        ),
                                        color = palette.muted,
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                    )
                                }
                            }
                            items(appRows, key = { row -> "approw-${row.joinToString(",") { it.appId }}" }) { rowApps ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 12.dp),
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    for (i in 0 until gridCols) {
                                        val app = rowApps.getOrNull(i)
                                        if (app != null) {
                                            val inDock = isAppInStageDock(app, dockCustomState)
                                            val canQuit = onQuitApp != null &&
                                                app.isRunning &&
                                                !isStageProtectedShellApp(app.bundleId, app.appId, app.appName)
                                            StageAppGridCell(
                                                app = app,
                                                inDock = inDock,
                                                editingDock = editingDock,
                                                onOpen = { onOpenApp(app) },
                                                onNewWindow = if (app.isRunning) {
                                                    { onNewWindowForApp(app.bundleId, app.appId, app.appName) }
                                                } else {
                                                    null
                                                },
                                                onToggleDock = onToggleDockApp?.let { toggle -> { toggle(app) } },
                                                onQuit = if (canQuit) {
                                                    { onQuitApp?.invoke(null, app.pid, app.bundleId, app.appId, app.appName) }
                                                } else {
                                                    null
                                                },
                                                modifier = Modifier.weight(1f),
                                            )
                                        } else {
                                            Spacer(Modifier.weight(1f))
                                        }
                                    }
                                }
                            }
                        }

                        // 4. Unified empty state when searching with zero matches
                        if (query.isNotBlank() && filteredWindows.isEmpty() && appRows.isEmpty()) {
                            item(key = "section-empty-search") {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(120.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = L10n.tr("未找到匹配项"),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = palette.muted,
                                    )
                                }
                            }
                        }
                    }

                    // Bottom thumb-zone search bar (naturally off-screen in QuickPeek, arrives cleanly in Full)
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(palette.material.base)
                            .imePadding()
                            .navigationBarsPadding()
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                    ) {
                        CompositionLocalProvider(LocalOrbisSurface provides null) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 44.dp),
                                shape = RoundedCornerShape(16.dp),
                                style = NeumorphStyle.Pressed,
                                shadowScale = 0.52f,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 14.dp, vertical = 10.dp),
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
                                        if (query.isEmpty()) {
                                            Text(
                                                text = L10n.tr("搜索"),
                                                style = MaterialTheme.typography.bodyMedium,
                                                color = palette.muted.copy(alpha = 0.78f),
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                        BasicTextField(
                                            value = query,
                                            onValueChange = { query = it },
                                            singleLine = true,
                                            textStyle = MaterialTheme.typography.bodyMedium.copy(
                                                color = palette.ink,
                                            ),
                                            cursorBrush = SolidColor(palette.accent),
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .focusRequester(searchFocusRequester)
                                                .testTag("stage-launcher-search"),
                                        )
                                    }
                                    if (query.isNotEmpty()) {
                                        Box(
                                            modifier = Modifier
                                                .size(22.dp)
                                                .clip(CircleShape)
                                                .background(palette.material.lift)
                                                .clickable(role = Role.Button) { query = "" },
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Icon(
                                                imageVector = OrbisSymbols.Close,
                                                contentDescription = L10n.tr("清除"),
                                                tint = palette.muted,
                                                modifier = Modifier.size(12.dp),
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
    }
}

private fun StageLauncherSheetController.scopeReleaseFallback(
    stepFlingVelocityPxPerSec: Float,
    fastFlingVelocityPxPerSec: Float,
    minFlingPullPx: Float,
    onCommit: (StageLauncherPresentation) -> Unit,
) {
    // Wait 3 frames so normal NestedScrollConnection.onPreFling runs first with real fling velocity;
    // only settle here if an OS gesture cancellation bypassed onPreFling.
    kotlinx.coroutines.MainScope().launch {
        delay(48L)
        if (isDragging) {
            endDrag(
                velocityUpPxPerSec = 0f,
                stepFlingVelocityPxPerSec = stepFlingVelocityPxPerSec,
                fastFlingVelocityPxPerSec = fastFlingVelocityPxPerSec,
                minFlingPullPx = minFlingPullPx,
                onCommit = onCommit,
            )
        }
    }
}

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
import androidx.compose.ui.text.font.FontFamily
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
 * In-memory LRU bitmap caches for Stage Core app icons and window thumbnails.
 */
internal object StageIconCache {
    private data class CachedEntry(
        val hash: Int,
        val bitmap: ImageBitmap,
    )

    private val iconCache = object : LruCache<String, CachedEntry>(192) {}
    private val thumbCache = object : LruCache<String, CachedEntry>(36) {}

    fun getCachedIcon(appKey: String?): ImageBitmap? {
        val key = appKey?.takeIf { it.isNotBlank() } ?: return null
        return iconCache.get(key)?.bitmap
    }

    fun getOrDecodeIcon(appKey: String?, base64: String?): ImageBitmap? {
        val key = appKey?.takeIf { it.isNotBlank() }
        if (base64.isNullOrBlank()) {
            return if (key != null) iconCache.get(key)?.bitmap else null
        }
        val hash = base64.hashCode()
        if (key != null) {
            val existing = iconCache.get(key)
            if (existing != null && existing.hash == hash) {
                return existing.bitmap
            }
        }
        val decoded = decodeImageBitmap(base64) ?: return key?.let { iconCache.get(it)?.bitmap }
        if (key != null) {
            iconCache.put(key, CachedEntry(hash = hash, bitmap = decoded))
        }
        return decoded
    }

    fun getCachedThumbnail(windowId: String): ImageBitmap? =
        thumbCache.get(windowId)?.bitmap

    fun getOrDecodeThumbnail(windowId: String, base64: String?): ImageBitmap? {
        if (base64.isNullOrBlank()) return thumbCache.get(windowId)?.bitmap
        val hash = base64.hashCode()
        val existing = thumbCache.get(windowId)
        if (existing != null && existing.hash == hash) {
            return existing.bitmap
        }
        val decoded = decodeImageBitmap(base64) ?: return existing?.bitmap
        thumbCache.put(windowId, CachedEntry(hash = hash, bitmap = decoded))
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
    var bitmap by remember(appKey, iconPngBase64) {
        mutableStateOf(StageIconCache.getCachedIcon(appKey))
    }
    LaunchedEffect(appKey, iconPngBase64) {
        if (bitmap == null || !iconPngBase64.isNullOrBlank()) {
            val resolved = withContext(Dispatchers.Default) {
                StageIconCache.getOrDecodeIcon(appKey, iconPngBase64)
            }
            if (resolved != null) {
                bitmap = resolved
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

@Composable
private fun StageWindowThumbnailCard(
    window: StageLauncherWindowUi,
    isActive: Boolean,
    isSecondary: Boolean = false,
    width: Dp,
    previewHeight: Dp,
    onSelect: () -> Unit,
    onSnapSecondary: (() -> Unit)? = null,
    onQuit: (() -> Unit)? = null,
    onClose: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    var thumb by remember(window.windowId) {
        mutableStateOf(StageIconCache.getCachedThumbnail(window.windowId))
    }
    LaunchedEffect(window.windowId, window.thumbnailJpegBase64) {
        if (thumb == null || !window.thumbnailJpegBase64.isNullOrBlank()) {
            val decoded = withContext(Dispatchers.Default) {
                StageIconCache.getOrDecodeThumbnail(window.windowId, window.thumbnailJpegBase64)
            }
            if (decoded != null) {
                thumb = decoded
            }
        }
    }

    val outerShape = RoundedCornerShape(16.dp)
    val innerShape = RoundedCornerShape(11.dp)

    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = Modifier
                .width(width)
                .then(
                    if (isActive) {
                        Modifier.border(1.dp, palette.accent.copy(alpha = 0.42f), outerShape)
                    } else {
                        Modifier
                    },
                )
                .testTag("stage-window-card-${window.windowId}"),
            shape = outerShape,
            style = if (isActive) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = 0.56f,
            onClick = onSelect,
            contentPadding = 5.dp,
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(previewHeight)
                        .clip(innerShape)
                        .background(palette.material.lift)
                        .border(0.6.dp, palette.hairline.copy(alpha = 0.45f), innerShape),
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

                    Row(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(5.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (onSnapSecondary != null && !isActive && !isSecondary) {
                            OrbisFrostedFloaterSurface(
                                modifier = Modifier.size(24.dp),
                                shape = CircleShape,
                                shadowScale = 0.35f,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .clickable(role = Role.Button, onClick = onSnapSecondary)
                                        .semantics { contentDescription = L10n.tr("下半屏贴靠") }
                                        .testTag("stage-window-snap-${window.windowId}"),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "⬓",
                                        style = MaterialTheme.typography.labelSmall.copy(
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.Bold,
                                        ),
                                        color = palette.ink,
                                    )
                                }
                            }
                        }
                        if (onQuit != null) {
                            OrbisFrostedFloaterSurface(
                                modifier = Modifier.size(24.dp),
                                shape = CircleShape,
                                shadowScale = 0.35f,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .clickable(role = Role.Button, onClick = onQuit)
                                        .semantics { contentDescription = L10n.tr("退出并结束后台") }
                                        .testTag("stage-window-quit-${window.windowId}"),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.PowerSettingsNew,
                                        contentDescription = null,
                                        tint = palette.danger,
                                        modifier = Modifier.size(12.dp),
                                    )
                                }
                            }
                        }
                        OrbisFrostedFloaterSurface(
                            modifier = Modifier.size(24.dp),
                            shape = CircleShape,
                            shadowScale = 0.35f,
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .clickable(role = Role.Button, onClick = onClose)
                                    .semantics { contentDescription = L10n.tr("关闭窗口") }
                                    .testTag("stage-window-close-${window.windowId}"),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = OrbisSymbols.Close,
                                    contentDescription = null,
                                    tint = palette.ink,
                                    modifier = Modifier.size(12.dp),
                                )
                            }
                        }
                    }
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 4.dp, vertical = 1.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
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
                            fontSize = 11.5.sp,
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
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun StageDockIconCell(
    app: StageLauncherAppUi,
    editing: Boolean = false,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
    onRemove: (() -> Unit)? = null,
) {
    val palette = LocalOrbisPalette.current
    Column(
        modifier = Modifier
            .width(56.dp)
            .clip(RoundedCornerShape(12.dp))
            .then(
                if (editing && onRemove != null) {
                    Modifier.clickable(role = Role.Button, onClick = onRemove)
                } else if (onLongClick != null) {
                    Modifier.combinedClickable(
                        role = Role.Button,
                        onClick = onClick,
                        onLongClick = onLongClick,
                    )
                } else {
                    Modifier.clickable(role = Role.Button, onClick = onClick)
                },
            )
            .padding(vertical = 4.dp)
            .testTag("stage-dock-app-${app.appId}"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(modifier = Modifier.size(50.dp), contentAlignment = Alignment.Center) {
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
                        .size(19.dp)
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
                .size(4.5.dp)
                .clip(CircleShape)
                .background(if (app.isRunning) palette.accent else Color.Transparent),
        )
    }
}

@Composable
private fun StageDockAddCell(
    onClick: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    Column(
        modifier = Modifier
            .width(56.dp)
            .padding(vertical = 4.dp)
            .semantics { contentDescription = L10n.tr("添加到程序坞") }
            .testTag("stage-dock-add-button"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            modifier = Modifier.size(50.dp),
            contentAlignment = Alignment.Center,
        ) {
            CompositionLocalProvider(LocalOrbisSurface provides null) {
                NeumorphSurface(
                    modifier = Modifier.size(46.dp),
                    shape = RoundedCornerShape(12.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.40f,
                    onClick = onClick,
                ) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = OrbisSymbols.Add,
                            contentDescription = null,
                            tint = palette.muted,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }
        }
        Spacer(Modifier.size(4.5.dp))
    }
}

@Composable
private fun StageBackgroundAppChip(
    app: StageLauncherAppUi,
    onOpen: () -> Unit,
    onQuit: (() -> Unit)?,
) {
    val palette = LocalOrbisPalette.current
    val chipShape = RoundedCornerShape(14.dp)
    CompositionLocalProvider(LocalOrbisSurface provides null) {
        NeumorphSurface(
            modifier = Modifier
                .height(38.dp)
                .testTag("stage-bg-app-${app.appId}"),
            shape = chipShape,
            style = NeumorphStyle.Raised,
            shadowScale = 0.42f,
        ) {
            Row(
                modifier = Modifier.padding(start = 9.dp, end = if (onQuit != null) 5.dp else 11.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(10.dp))
                        .clickable(role = Role.Button, onClick = onOpen)
                        .padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    StageAppIcon(
                        appKey = app.appId,
                        appName = app.appName,
                        iconPngBase64 = app.iconPngBase64,
                        size = 21.dp,
                    )
                    Text(
                        text = app.appName,
                        style = MaterialTheme.typography.labelMedium.copy(
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        ),
                        color = palette.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Box(
                        modifier = Modifier
                            .size(5.dp)
                            .clip(CircleShape)
                            .background(palette.accent),
                    )
                }
                if (onQuit != null) {
                    Box(
                        modifier = Modifier
                            .size(26.dp)
                            .clip(CircleShape)
                            .background(palette.material.lift)
                            .border(0.6.dp, palette.hairline.copy(alpha = 0.55f), CircleShape)
                            .clickable(role = Role.Button, onClick = onQuit)
                            .semantics { contentDescription = L10n.tr("结束后台进程") }
                            .testTag("stage-bg-quit-${app.appId}"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.PowerSettingsNew,
                            contentDescription = null,
                            tint = palette.danger,
                            modifier = Modifier.size(13.dp),
                        )
                    }
                }
            }
        }
    }
}

/**
 * Single-surface 3-detent Stage Launcher sheet (`Hidden` <-> `QuickPeek` <-> `Full`):
 * One unified porcelain card of height `fullTargetPx` translated vertically 1:1 with finger height.
 * At `QuickPeek`, the top portion naturally exposes Windows + Dock; pulling higher reveals Background Running,
 * 4-column All Apps, and the bottom Search bar without any dual-layer crossfade, ghosting, or gesture drop.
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
    val listState = rememberLazyListState()

    LaunchedEffect(presentation) {
        sheetController.syncPresentation(presentation)
        if (presentation == StageLauncherPresentation.Hidden) {
            editingDock = false
            if (query.isNotEmpty()) query = ""
            focusManager.clearFocus(force = false)
            if (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0) {
                listState.scrollToItem(0)
            }
        } else if (presentation == StageLauncherPresentation.QuickPeek) {
            if (query.isNotEmpty()) query = ""
            focusManager.clearFocus(force = false)
            if (listState.firstVisibleItemIndex != 0 || listState.firstVisibleItemScrollOffset != 0) {
                listState.animateScrollToItem(0)
            }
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
        val winCardWidth = if (effectiveCardWidthDp >= 580f) 168.dp else 148.dp
        val winPreviewHeight = if (effectiveCardWidthDp >= 580f) 98.dp else 86.dp

        val containerHeightPx = with(density) { maxHeight.toPx() }.coerceAtLeast(320f)
        val statusTopPx = with(density) { statusTopDp.toPx() }
        val navBottomPx = with(density) { navBottomDp.toPx() }
        val dockAppsAll = remember(launcher.apps, dockCustomState) {
            stageDockApps(launcher.apps, dockCustomState)
        }
        val showDockSection = dockAppsAll.isNotEmpty() || launcher.apps.isNotEmpty()
        val hasWindows = launcher.windows.isNotEmpty()
        val basePeekDp = when {
            showDockSection && hasWindows -> 372.dp
            showDockSection -> 324.dp
            else -> 248.dp
        }
        val rawFullPx = (containerHeightPx - statusTopPx - with(density) { 8.dp.toPx() })
            .coerceAtLeast(260f)
        val computedFullPx = if (isLargeFormat) {
            minOf(rawFullPx, with(density) { 860.dp.toPx() })
        } else {
            rawFullPx
        }
        val computedPeekPx = (with(density) { basePeekDp.toPx() } + navBottomPx)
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
            val sheetShape = RoundedCornerShape(topStart = 30.dp, topEnd = 30.dp)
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
            val filteredApps = remember(launcher.apps, query) {
                filterStageLauncherApps(launcher.apps, query)
            }
            val backgroundAppsFiltered = remember(launcher.apps, launcher.windows, query) {
                stageBackgroundRunningApps(launcher.apps, launcher.windows, query)
            }
            val appRows = remember(filteredApps, gridCols) { filteredApps.chunked(gridCols) }
            val activeWindowForNew = remember(launcher.windows, activeWindowId) {
                launcher.windows.firstOrNull { it.windowId == activeWindowId }
                    ?: launcher.windows.firstOrNull { it.isFocused }
            }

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
                    // Top recessed tactile grip (tap toggles QuickPeek <-> Full, drag moves 1:1)
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(22.dp)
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
                        contentAlignment = Alignment.Center,
                    ) {
                        StageRecessedGrip(
                            width = animatedHandleWidth,
                            height = 4.5.dp,
                            emphasized = sheetController.isDragging &&
                                sheetController.activeDetentZone == StageLauncherPresentation.Full,
                        )
                    }

                    // Single compact header bar (fixed 36dp height across all detents -> zero layout jump)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(36.dp)
                            .padding(start = 18.dp, end = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = L10n.tr("应用与窗口"),
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = palette.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        CompositionLocalProvider(LocalOrbisSurface provides null) {
                            if (launcher.loading) {
                                NeumorphStatusDot(tint = palette.accent, pulsing = true)
                            } else {
                                NeumorphSurface(
                                    modifier = Modifier
                                        .size(30.dp)
                                        .semantics { contentDescription = L10n.tr("刷新") },
                                    shape = CircleShape,
                                    style = NeumorphStyle.Raised,
                                    shadowScale = 0.38f,
                                    onClick = onRefresh,
                                ) {
                                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                        Icon(
                                            imageVector = OrbisSymbols.Refresh,
                                            contentDescription = null,
                                            tint = palette.muted,
                                            modifier = Modifier.size(15.dp),
                                        )
                                    }
                                }
                            }
                            NeumorphSurface(
                                shape = CircleShape,
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.36f,
                                onClick = {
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
                                Text(
                                    text = if (isFullMode) {
                                        L10n.tr("收起") + " ⌄"
                                    } else {
                                        L10n.tr("全部应用") + " ⌃"
                                    },
                                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                    color = if (isFullMode) palette.muted else palette.accent,
                                    modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp),
                                )
                            }
                            NeumorphSurface(
                                modifier = Modifier
                                    .size(30.dp)
                                    .semantics { contentDescription = L10n.tr("关闭") },
                                shape = CircleShape,
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.38f,
                                onClick = {
                                    focusManager.clearFocus(force = false)
                                    currentOnPresentationChange(StageLauncherPresentation.Hidden)
                                    sheetController.animateToTarget(StageLauncherPresentation.Hidden)
                                },
                            ) {
                                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                    Icon(
                                        imageVector = OrbisSymbols.Close,
                                        contentDescription = null,
                                        tint = palette.muted,
                                        modifier = Modifier.size(15.dp),
                                    )
                                }
                            }
                        }
                    }

                    // Single unified content list: Windows -> Dock -> Background Running -> All Apps
                    LazyColumn(
                        state = listState,
                        userScrollEnabled = presentation == StageLauncherPresentation.Full,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .nestedScroll(nestedPullDownConnection),
                        contentPadding = PaddingValues(top = 6.dp, bottom = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        // 1. Open Windows carousel (always visible at top in both QuickPeek & Full)
                        item(key = "section-windows") {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 18.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = L10n.tr("窗口"),
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = palette.muted,
                                    )
                                    if (filteredWindows.isNotEmpty()) {
                                        Text(
                                            text = filteredWindows.size.toString(),
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontSize = 11.sp,
                                                fontFamily = FontFamily.Monospace,
                                            ),
                                            color = palette.muted,
                                        )
                                    }
                                    Spacer(Modifier.weight(1f))
                                    if (activeWindowForNew != null && query.isBlank()) {
                                        CompositionLocalProvider(LocalOrbisSurface provides null) {
                                            NeumorphSurface(
                                                shape = CircleShape,
                                                style = NeumorphStyle.Raised,
                                                shadowScale = 0.34f,
                                                onClick = {
                                                    onNewWindowForApp(
                                                        activeWindowForNew.bundleId,
                                                        activeWindowForNew.bundleId,
                                                        activeWindowForNew.appName,
                                                    )
                                                },
                                            ) {
                                                Row(
                                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                                                ) {
                                                    Icon(
                                                        imageVector = OrbisSymbols.Add,
                                                        contentDescription = null,
                                                        tint = palette.muted,
                                                        modifier = Modifier.size(12.dp),
                                                    )
                                                    Text(
                                                        text = L10n.tr("新建窗口"),
                                                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp),
                                                        color = palette.muted,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }

                                if (filteredWindows.isEmpty()) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(80.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            text = if (query.isNotBlank()) {
                                                L10n.tr("未找到匹配项")
                                            } else {
                                                L10n.tr("暂无打开窗口")
                                            },
                                            style = MaterialTheme.typography.bodySmall,
                                            color = palette.muted,
                                        )
                                    }
                                } else {
                                    LazyRow(
                                        contentPadding = PaddingValues(horizontal = 18.dp, vertical = 4.dp),
                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        items(filteredWindows, key = { it.windowId }) { win ->
                                            StageWindowThumbnailCard(
                                                window = win,
                                                isActive = win.windowId == activeWindowId,
                                                isSecondary = win.windowId == secondaryWindowId,
                                                width = winCardWidth,
                                                previewHeight = winPreviewHeight,
                                                onSelect = { onSelectWindow(win) },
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

                        // 2. Recessed Porcelain Dock tray (visible in QuickPeek & Full)
                        if ((query.isBlank() || editingDock) && showDockSection) {
                            item(key = "section-dock") {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 18.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text(
                                            text = L10n.tr("程序坞"),
                                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                            color = palette.muted,
                                        )
                                        if (onToggleDockApp != null) {
                                            CompositionLocalProvider(LocalOrbisSurface provides null) {
                                                Row(
                                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                ) {
                                                    if (editingDock && dockCustomState.isCustomized && onResetDock != null) {
                                                        NeumorphSurface(
                                                            modifier = Modifier.testTag("stage-dock-reset-button"),
                                                            shape = CircleShape,
                                                            style = NeumorphStyle.Raised,
                                                            shadowScale = 0.36f,
                                                            onClick = {
                                                                performStageHapticTick(view, strong = false)
                                                                onResetDock()
                                                            },
                                                        ) {
                                                            Text(
                                                                text = L10n.tr("恢复默认"),
                                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                                                                color = palette.muted,
                                                                modifier = Modifier.padding(horizontal = 11.dp, vertical = 4.dp),
                                                            )
                                                        }
                                                    }
                                                    NeumorphSurface(
                                                        modifier = Modifier.testTag("stage-dock-edit-button"),
                                                        shape = CircleShape,
                                                        style = if (editingDock) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                                        shadowScale = 0.38f,
                                                        onClick = {
                                                            val nextEditing = !editingDock
                                                            editingDock = nextEditing
                                                            performStageHapticTick(view, strong = nextEditing)
                                                            if (nextEditing && currentPresentation != StageLauncherPresentation.Full) {
                                                                currentOnPresentationChange(StageLauncherPresentation.Full)
                                                                sheetController.animateToTarget(StageLauncherPresentation.Full)
                                                            }
                                                        },
                                                    ) {
                                                        Text(
                                                            text = if (editingDock) L10n.tr("完成") else L10n.tr("编辑"),
                                                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                            color = if (editingDock) palette.accent else palette.ink,
                                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    if (dockAppsAll.isEmpty() && editingDock) {
                                        Text(
                                            text = L10n.tr("点击下方应用添加到程序坞"),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = palette.muted,
                                            modifier = Modifier.padding(horizontal = 18.dp, vertical = 6.dp),
                                        )
                                    } else {
                                        CompositionLocalProvider(LocalOrbisSurface provides null) {
                                            NeumorphSurface(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(horizontal = 16.dp),
                                                shape = RoundedCornerShape(20.dp),
                                                style = NeumorphStyle.Pressed,
                                                shadowScale = 0.45f,
                                            ) {
                                                LazyRow(
                                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                                ) {
                                                    items(dockAppsAll, key = { "dock-${it.appId}" }) { app ->
                                                        StageDockIconCell(
                                                            app = app,
                                                            editing = editingDock,
                                                            onClick = { onOpenApp(app) },
                                                            onLongClick = onToggleDockApp?.let { toggle ->
                                                                {
                                                                    performStageHapticTick(view, strong = true)
                                                                    toggle(app)
                                                                }
                                                            },
                                                            onRemove = onToggleDockApp?.let { toggle ->
                                                                {
                                                                    performStageHapticTick(view, strong = false)
                                                                    toggle(app)
                                                                }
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
                        }

                        // 3. Background Running apps (naturally revealed below the QuickPeek fold)
                        if (backgroundAppsFiltered.isNotEmpty()) {
                            item(key = "section-background-apps") {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 18.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = L10n.tr("后台运行"),
                                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                            color = palette.muted,
                                        )
                                        Text(
                                            text = backgroundAppsFiltered.size.toString(),
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontSize = 11.sp,
                                                fontFamily = FontFamily.Monospace,
                                            ),
                                            color = palette.muted,
                                        )
                                    }
                                    LazyRow(
                                        contentPadding = PaddingValues(horizontal = 18.dp, vertical = 2.dp),
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        items(backgroundAppsFiltered, key = { "bg-${it.appId}" }) { bgApp ->
                                            StageBackgroundAppChip(
                                                app = bgApp,
                                                onOpen = { onOpenApp(bgApp) },
                                                onQuit = onQuitApp?.let { quit ->
                                                    { quit(null, bgApp.pid, bgApp.bundleId, bgApp.appId, bgApp.appName) }
                                                },
                                            )
                                        }
                                    }
                                }
                            }
                        }

                        // 4. All Apps 4-column grid (naturally revealed below Dock / Background Running)
                        if (appRows.isNotEmpty()) {
                            item(key = "header-all-apps") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 18.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = L10n.tr("全部应用"),
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = palette.muted,
                                    )
                                    if (editingDock) {
                                        Text(
                                            text = L10n.tr("点击下方应用添加到程序坞"),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = palette.muted,
                                        )
                                    }
                                }
                            }
                            items(appRows, key = { row -> "approw-${row.joinToString(",") { it.appId }}" }) { rowApps ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 14.dp),
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    for (i in 0 until gridCols) {
                                        val app = rowApps.getOrNull(i)
                                        if (app != null) {
                                            val inDock = isAppInStageDock(app, dockCustomState)
                                            Column(
                                                modifier = Modifier
                                                    .weight(1f)
                                                    .clip(RoundedCornerShape(14.dp))
                                                    .then(
                                                        if (editingDock && onToggleDockApp != null) {
                                                            Modifier.clickable(role = Role.Button) {
                                                                performStageHapticTick(view, strong = !inDock)
                                                                onToggleDockApp(app)
                                                            }
                                                        } else if (onToggleDockApp != null) {
                                                            Modifier.combinedClickable(
                                                                role = Role.Button,
                                                                onClick = { onOpenApp(app) },
                                                                onLongClick = {
                                                                    performStageHapticTick(view, strong = true)
                                                                    onToggleDockApp(app)
                                                                },
                                                            )
                                                        } else {
                                                            Modifier.clickable(role = Role.Button) { onOpenApp(app) }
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
                                                    if (editingDock && onToggleDockApp != null) {
                                                        Box(
                                                            modifier = Modifier
                                                                .align(Alignment.TopEnd)
                                                                .size(20.dp)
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
                                                                modifier = Modifier.size(12.dp),
                                                            )
                                                        }
                                                    }
                                                }
                                                Row(
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                                ) {
                                                    if (app.isRunning) {
                                                        Box(
                                                            modifier = Modifier
                                                                .size(4.5.dp)
                                                                .clip(CircleShape)
                                                                .background(palette.accent),
                                                        )
                                                    }
                                                    Text(
                                                        text = app.appName,
                                                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.5.sp),
                                                        color = palette.ink,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                        textAlign = TextAlign.Center,
                                                    )
                                                }
                                            }
                                        } else {
                                            Spacer(Modifier.weight(1f))
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Bottom thumb-zone search bar (naturally off-screen in QuickPeek, arrives in Full)
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(palette.material.base)
                            .imePadding()
                            .navigationBarsPadding()
                            .padding(horizontal = 18.dp, vertical = 10.dp),
                    ) {
                        CompositionLocalProvider(LocalOrbisSurface provides null) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 46.dp),
                                shape = RoundedCornerShape(16.dp),
                                style = NeumorphStyle.Pressed,
                                shadowScale = 0.60f,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 14.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(9.dp),
                                ) {
                                    Icon(
                                        imageVector = OrbisSymbols.Search,
                                        contentDescription = null,
                                        tint = palette.muted,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Box(modifier = Modifier.weight(1f)) {
                                        if (query.isEmpty()) {
                                            Text(
                                                text = L10n.tr("搜索应用和窗口"),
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

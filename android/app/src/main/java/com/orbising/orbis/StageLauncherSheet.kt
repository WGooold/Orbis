package com.orbising.orbis

import android.graphics.BitmapFactory
import android.os.Build
import android.util.Base64
import android.util.LruCache
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectTapGestures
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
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
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal enum class StageLauncherPresentation {
    Hidden,
    QuickPeek,
    Full,
}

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
 * Shared 120Hz gesture & spring physics state driving the unified 3-detent Stage Launcher sheet:
 * `Hidden (0)` <-> `QuickPeek (窗口与程序坞)` <-> `Full (全部应用与搜索)`.
 */
@Stable
internal class StageLauncherSheetController(
    private val scope: CoroutineScope,
) {
    val heightPx = Animatable(0f)
    var peekTargetPx by mutableFloatStateOf(960f)
    var fullTargetPx by mutableFloatStateOf(2000f)
    var isDragging by mutableStateOf(false)
    var dragStageHint by mutableIntStateOf(0)
    var dragOrigin by mutableStateOf(StageLauncherPresentation.Hidden)

    val morphProgress: StageLauncherMorphProgress
        get() = computeStageLauncherMorphProgress(
            heightPx = heightPx.value,
            peekPx = peekTargetPx,
            fullPx = fullTargetPx,
        )

    val currentFractionToPeek: Float
        get() = morphProgress.peekProgress

    val currentFullBlend: Float
        get() = morphProgress.fullProgress

    fun updateAnchors(peekPx: Float, fullPx: Float, target: StageLauncherPresentation) {
        val nextPeek = peekPx.coerceAtLeast(180f)
        val nextFull = fullPx.coerceAtLeast(nextPeek + 120f)
        val changed = kotlin.math.abs(peekTargetPx - nextPeek) > 1f || kotlin.math.abs(fullTargetPx - nextFull) > 1f
        peekTargetPx = nextPeek
        fullTargetPx = nextFull
        // Only adjust an already-open stationary sheet when layout anchor heights genuinely changed;
        // never race `snapTo` against `animateToTarget(presentation)` on open/close transitions!
        if (changed && !isDragging && target != StageLauncherPresentation.Hidden && heightPx.value > 2f && !heightPx.isRunning) {
            val dest = targetHeightFor(target)
            if (kotlin.math.abs(heightPx.value - dest) > 1f) {
                animateToTarget(target)
            }
        }
    }

    fun targetHeightFor(target: StageLauncherPresentation): Float = when (target) {
        StageLauncherPresentation.Hidden -> 0f
        StageLauncherPresentation.QuickPeek -> peekTargetPx
        StageLauncherPresentation.Full -> fullTargetPx
    }

    fun animateToTarget(
        target: StageLauncherPresentation,
        initialVelocityPxPerSec: Float = 0f,
    ) {
        val dest = targetHeightFor(target)
        val stiffness = if (target == StageLauncherPresentation.Hidden) 480f else 390f
        val damping = if (target == StageLauncherPresentation.Hidden) 0.94f else 0.88f
        val clampedVelocity = if (initialVelocityPxPerSec.isFinite()) {
            initialVelocityPxPerSec.coerceIn(-9_000f, 9_000f)
        } else {
            0f
        }
        scope.launch {
            heightPx.animateTo(
                targetValue = dest,
                initialVelocity = clampedVelocity,
                animationSpec = spring(dampingRatio = damping, stiffness = stiffness),
            )
        }
    }

    fun beginBottomBarPull(onPrefetch: () -> Unit) {
        dragOrigin = StageLauncherPresentation.Hidden
        isDragging = true
        dragStageHint = 0
        onPrefetch()
    }

    fun updateBottomBarPull(
        rawPullUpPx: Float,
        halfTriggerPx: Float,
        fullTriggerPx: Float,
        peekPullPx: Float,
        fullPullPx: Float,
        view: View,
    ) {
        val clamped = rawPullUpPx.coerceAtLeast(0f)
        val mapped = mapStageBottomBarPullToHeight(
            rawPullUpPx = clamped,
            peekPx = peekTargetPx,
            fullPx = fullTargetPx,
            peekPullPx = peekPullPx,
            fullPullPx = fullPullPx,
        )
        val hysteresis = halfTriggerPx * 0.22f
        val nextStage = when (dragStageHint) {
            0 -> when {
                clamped >= fullTriggerPx -> 2
                clamped >= halfTriggerPx -> 1
                else -> 0
            }
            1 -> when {
                clamped >= fullTriggerPx -> 2
                clamped < (halfTriggerPx - hysteresis) -> 0
                else -> 1
            }
            else -> when {
                clamped < (halfTriggerPx - hysteresis) -> 0
                clamped < (fullTriggerPx - hysteresis * 1.4f) -> 1
                else -> 2
            }
        }
        if (nextStage != dragStageHint) {
            performStageHapticTick(view, strong = nextStage == 2)
            dragStageHint = nextStage
        }
        scope.launch { heightPx.snapTo(mapped) }
    }

    fun endBottomBarPull(
        rawPullUpPx: Float,
        velocityYPxPerSec: Float,
        quickFlingVy: Float,
        fullFlingVy: Float,
        minFlingPullPx: Float,
        onCommit: (StageLauncherPresentation) -> Unit,
    ) {
        val stageAtRelease = dragStageHint
        isDragging = false
        dragStageHint = 0
        val destination = when {
            stageAtRelease == 2 -> StageLauncherPresentation.Full
            velocityYPxPerSec <= fullFlingVy && rawPullUpPx >= minFlingPullPx * 1.8f -> {
                StageLauncherPresentation.Full
            }
            stageAtRelease == 1 -> StageLauncherPresentation.QuickPeek
            velocityYPxPerSec <= quickFlingVy && rawPullUpPx >= minFlingPullPx -> {
                StageLauncherPresentation.QuickPeek
            }
            else -> StageLauncherPresentation.Hidden
        }
        // Convert upward thumb velocity (-vy) into sheet-height growth velocity (+vh) with smooth gain
        val sheetVelocity = (-velocityYPxPerSec * 1.85f).coerceIn(-7_500f, 7_500f)
        onCommit(destination)
        animateToTarget(destination, initialVelocityPxPerSec = sheetVelocity)
    }

    fun cancelDrag(currentTarget: StageLauncherPresentation) {
        isDragging = false
        dragStageHint = 0
        animateToTarget(currentTarget)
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
 * Unified 3-detent continuous interactive Porcelain Stage Launcher sheet (`Hidden` <-> `QuickPeek` <-> `Full`).
 * Follows finger 1:1 from pixel 1 when pulling up from bottom bar, expanding from QuickPeek,
 * or collapsing down from Full Launcher (via top header or list-at-top nested overscroll).
 */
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
    val scope = rememberCoroutineScope()
    val statusTopDp = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottomDp = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    var editingDock by remember { mutableStateOf(false) }

    LaunchedEffect(presentation) {
        if (presentation == StageLauncherPresentation.Hidden && editingDock) {
            editingDock = false
        }
    }

    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val containerHeightPx = with(density) { maxHeight.toPx() }.coerceAtLeast(360f)
        val statusTopPx = with(density) { statusTopDp.toPx() }
        val navBottomPx = with(density) { navBottomDp.toPx() }
        val dockAppsAll = remember(launcher.apps, dockCustomState) {
            stageDockApps(launcher.apps, dockCustomState)
        }
        val backgroundAppsQuick = remember(launcher.apps, launcher.windows) {
            stageBackgroundRunningApps(launcher.apps, launcher.windows)
        }
        val showDockSection = dockAppsAll.isNotEmpty() || launcher.apps.isNotEmpty()
        val basePeekDp = when {
            showDockSection && backgroundAppsQuick.isNotEmpty() -> 426.dp
            showDockSection -> 360.dp
            backgroundAppsQuick.isNotEmpty() -> 318.dp
            else -> 248.dp
        }
        val computedPeekPx = (with(density) { basePeekDp.toPx() } + navBottomPx)
            .coerceAtMost(containerHeightPx * 0.64f)
        val computedFullPx = (containerHeightPx - statusTopPx - with(density) { 8.dp.toPx() })
            .coerceAtLeast(computedPeekPx + 140f)

        LaunchedEffect(computedPeekPx, computedFullPx) {
            sheetController.updateAnchors(computedPeekPx, computedFullPx, presentation)
        }
        LaunchedEffect(presentation) {
            if (!sheetController.isDragging) {
                sheetController.animateToTarget(presentation)
            }
        }

        val visibleHeightPx = sheetController.heightPx.value
        val isVisible = visibleHeightPx > 1.5f ||
            sheetController.isDragging ||
            presentation != StageLauncherPresentation.Hidden

        if (isVisible) {
            val currentPresentation by rememberUpdatedState(presentation)
            BackHandler(enabled = presentation != StageLauncherPresentation.Hidden) {
                val prev = if (currentPresentation == StageLauncherPresentation.Full) {
                    StageLauncherPresentation.QuickPeek
                } else {
                    StageLauncherPresentation.Hidden
                }
                performStageHapticTick(view, strong = false)
                onPresentationChange(prev)
                sheetController.animateToTarget(prev)
            }

            val morph = sheetController.morphProgress
            val fullLayerActive = morph.fullLayerInteractive
            val scrimAlpha = morph.scrimAlpha
            val morphParallaxPx = with(density) { 22.dp.toPx() }

            val expandDeltaPx = with(density) { 46.dp.toPx() }
            val dismissDeltaPx = with(density) { 44.dp.toPx() }
            val fullToHalfDeltaPx = with(density) { 52.dp.toPx() }
            val fullToCloseDeltaPx = with(density) { 188.dp.toPx() }
            val flingVyThreshold = with(density) { 540.dp.toPx() }
            val fastCloseVyThreshold = with(density) { 1360.dp.toPx() }

            var sheetDragNotch by remember { mutableIntStateOf(0) }

            fun applyOpenSheetDelta(dyPx: Float) {
                val rawH = sheetController.heightPx.value - dyPx
                val nextH = clampStageOpenSheetHeight(
                    unclampedHeightPx = rawH,
                    fullPx = sheetController.fullTargetPx,
                )
                val origin = sheetController.dragOrigin
                val nextNotch = if (origin == StageLauncherPresentation.QuickPeek) {
                    when {
                        nextH >= sheetController.peekTargetPx + expandDeltaPx -> 1
                        nextH <= sheetController.peekTargetPx - dismissDeltaPx -> -1
                        else -> 0
                    }
                } else {
                    val pulledDown = sheetController.fullTargetPx - nextH
                    when {
                        pulledDown >= fullToCloseDeltaPx -> -2
                        pulledDown >= fullToHalfDeltaPx -> -1
                        else -> 0
                    }
                }
                if (nextNotch != sheetDragNotch) {
                    performStageHapticTick(view, strong = kotlin.math.abs(nextNotch) >= 1 && nextNotch != 0)
                    sheetDragNotch = nextNotch
                }
                scope.launch { sheetController.heightPx.snapTo(nextH) }
            }

            fun finishOpenSheetDrag(vyPxPerSec: Float) {
                val h = sheetController.heightPx.value
                val origin = sheetController.dragOrigin
                val notch = sheetDragNotch
                sheetDragNotch = 0
                sheetController.isDragging = false
                val target = if (origin == StageLauncherPresentation.QuickPeek) {
                    when {
                        notch >= 1 || vyPxPerSec <= -flingVyThreshold -> StageLauncherPresentation.Full
                        notch <= -1 || vyPxPerSec >= flingVyThreshold -> StageLauncherPresentation.Hidden
                        h > (sheetController.peekTargetPx + sheetController.fullTargetPx) * 0.5f -> {
                            StageLauncherPresentation.Full
                        }
                        h < sheetController.peekTargetPx * 0.55f -> StageLauncherPresentation.Hidden
                        else -> StageLauncherPresentation.QuickPeek
                    }
                } else {
                    val pulledDown = sheetController.fullTargetPx - h
                    when {
                        notch <= -2 || vyPxPerSec >= fastCloseVyThreshold -> {
                            StageLauncherPresentation.Hidden
                        }
                        notch == -1 || vyPxPerSec >= flingVyThreshold || pulledDown >= fullToHalfDeltaPx -> {
                            StageLauncherPresentation.QuickPeek
                        }
                        else -> StageLauncherPresentation.Full
                    }
                }
                onPresentationChange(target)
                sheetController.animateToTarget(target, initialVelocityPxPerSec = -vyPxPerSec)
            }

            val directSheetDragModifier = Modifier.pointerInput(Unit) {
                val velocityTracker = VelocityTracker()
                detectVerticalDragGestures(
                    onDragStart = {
                        velocityTracker.resetTracking()
                        sheetDragNotch = 0
                        sheetController.dragOrigin = if (currentPresentation == StageLauncherPresentation.Hidden) {
                            StageLauncherPresentation.QuickPeek
                        } else {
                            currentPresentation
                        }
                        sheetController.isDragging = true
                    },
                    onVerticalDrag = { change, dragAmount ->
                        change.consume()
                        velocityTracker.addPosition(change.uptimeMillis, change.position)
                        applyOpenSheetDelta(dragAmount)
                    },
                    onDragEnd = {
                        val vy = velocityTracker.calculateVelocity().y
                        finishOpenSheetDrag(vy)
                    },
                    onDragCancel = {
                        sheetDragNotch = 0
                        sheetController.cancelDrag(currentPresentation)
                    },
                )
            }

            val fullListState = rememberLazyListState()
            val nestedPullDownConnection = remember(fullListState) {
                object : NestedScrollConnection {
                    override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                        if (source != NestedScrollSource.UserInput) return Offset.Zero
                        val atTop = fullListState.firstVisibleItemIndex == 0 &&
                            fullListState.firstVisibleItemScrollOffset == 0
                        val collapsedFromFull = sheetController.heightPx.value < sheetController.fullTargetPx - 1f
                        if ((atTop && available.y > 0f) || collapsedFromFull) {
                            if (!sheetController.isDragging) {
                                sheetDragNotch = 0
                                sheetController.dragOrigin = StageLauncherPresentation.Full
                                sheetController.isDragging = true
                            }
                            applyOpenSheetDelta(available.y)
                            return Offset(0f, available.y)
                        }
                        return Offset.Zero
                    }

                    override suspend fun onPreFling(available: Velocity): Velocity {
                        if (sheetController.isDragging) {
                            finishOpenSheetDrag(available.y)
                            return available
                        }
                        return Velocity.Zero
                    }
                }
            }

            var query by remember { mutableStateOf("") }
            LaunchedEffect(presentation) {
                if (presentation != StageLauncherPresentation.Full && query.isNotEmpty()) {
                    query = ""
                }
            }

            val orderedWindows = remember(launcher.windows, activeWindowId) {
                launcher.windows.sortedWith(
                    compareByDescending<StageLauncherWindowUi> { it.windowId == activeWindowId }
                        .thenByDescending { it.isFocused }
                        .thenBy { it.isMinimized },
                )
            }
            val filteredWindows = remember(launcher.windows, query) {
                filterStageLauncherWindows(launcher.windows, query)
            }
            val filteredApps = remember(launcher.apps, query) {
                filterStageLauncherApps(launcher.apps, query)
            }
            val backgroundAppsFiltered = remember(launcher.apps, launcher.windows, query) {
                stageBackgroundRunningApps(launcher.apps, launcher.windows, query)
            }
            val windowGroups = remember(filteredWindows, launcher.apps, activeWindowId) {
                groupStageWindowsByApp(filteredWindows, launcher.apps, activeWindowId)
            }
            val appRows = remember(filteredApps) { filteredApps.chunked(4) }

            val strongDetent = sheetController.dragStageHint == 2 || sheetDragNotch == 1
            val handleTargetWidth = when {
                sheetController.isDragging && strongDetent -> 54.dp
                sheetController.isDragging && (sheetController.dragStageHint == 1 || sheetDragNotch != 0) -> 44.dp
                else -> 36.dp
            }
            val animatedHandleWidth by animateDpAsState(
                targetValue = handleTargetWidth,
                animationSpec = spring(stiffness = Spring.StiffnessMedium),
                label = "stageLauncherHandleWidth",
            )

            val rootTag = if (fullLayerActive) "stage-launcher-sheet" else "stage-quick-switcher"
            val sheetShape = RoundedCornerShape(topStart = 32.dp, topEnd = 32.dp)

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .testTag(rootTag),
            ) {
                // Live proportional tinted backdrop scrim
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .graphicsLayer { alpha = scrimAlpha }
                        .background(palette.material.scrim)
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                        ) {
                            onPresentationChange(StageLauncherPresentation.Hidden)
                            sheetController.animateToTarget(StageLauncherPresentation.Hidden)
                        },
                )

                // Continuous height-driven solid porcelain sheet surface anchored to bottom edge
                Column(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .height(with(density) { visibleHeightPx.coerceAtLeast(1f).toDp() })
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
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = {},
                        )
                        .then(if (!fullLayerActive) directSheetDragModifier else Modifier),
                ) {
                    // Generous 38dp top drag-handle zone (drag-first, tap toggles QuickPeek/Full)
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(38.dp)
                            .then(if (fullLayerActive) directSheetDragModifier else Modifier)
                            .pointerInput(fullLayerActive) {
                                detectTapGestures(
                                    onTap = {
                                        val next = if (fullLayerActive) {
                                            StageLauncherPresentation.QuickPeek
                                        } else {
                                            StageLauncherPresentation.Full
                                        }
                                        performStageHapticTick(view, strong = next == StageLauncherPresentation.Full)
                                        onPresentationChange(next)
                                        sheetController.animateToTarget(next)
                                    },
                                )
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        StageRecessedGrip(
                            width = animatedHandleWidth,
                            height = 4.5.dp,
                            emphasized = strongDetent,
                        )
                    }

                    // Continuous cross-stage morphing container: smoothly crossfades and glides
                    // QuickPeek <-> Full Launcher directly with finger height without any binary pop.
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                    ) {
                        if (morph.showQuickPeekLayer) {
                            // Stage 1 (Half / QuickPeek): Windows strip + Background Running strip + recessed Dock porcelain tray
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .graphicsLayer {
                                        alpha = morph.peekContentAlpha
                                        translationY = morph.peekTranslateYFactor * morphParallaxPx
                                    }
                                    .then(
                                        if (fullLayerActive) {
                                            Modifier.pointerInput(Unit) {
                                                awaitPointerEventScope {
                                                    while (true) {
                                                        val event = awaitPointerEvent(
                                                            androidx.compose.ui.input.pointer.PointerEventPass.Initial,
                                                        )
                                                        event.changes.forEach { it.consume() }
                                                    }
                                                }
                                            }
                                        } else {
                                            Modifier
                                        },
                                    )
                                    .verticalScroll(rememberScrollState())
                                    .navigationBarsPadding()
                                    .padding(top = 4.dp, bottom = 16.dp),
                            ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 18.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = L10n.tr("窗口"),
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = palette.muted,
                                )
                                CompositionLocalProvider(LocalOrbisSurface provides null) {
                                    NeumorphSurface(
                                        shape = CircleShape,
                                        style = NeumorphStyle.Raised,
                                        shadowScale = 0.36f,
                                        onClick = {
                                            performStageHapticTick(view, strong = true)
                                            onPresentationChange(StageLauncherPresentation.Full)
                                            sheetController.animateToTarget(StageLauncherPresentation.Full)
                                        },
                                    ) {
                                        Text(
                                            text = L10n.tr("全部应用") + " ⌃",
                                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                            color = palette.accent,
                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                                        )
                                    }
                                }
                            }

                            Spacer(Modifier.height(10.dp))

                            if (orderedWindows.isEmpty()) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(82.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (launcher.loading) {
                                        NeumorphStatusDot(tint = palette.accent, pulsing = true)
                                    } else {
                                        Text(
                                            text = L10n.tr("暂无打开窗口"),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = palette.muted,
                                        )
                                    }
                                }
                            } else {
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = 18.dp, vertical = 6.dp),
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    items(orderedWindows, key = { it.windowId }) { win ->
                                        StageWindowThumbnailCard(
                                            window = win,
                                            isActive = win.windowId == activeWindowId,
                                            isSecondary = win.windowId == secondaryWindowId,
                                            width = 140.dp,
                                            previewHeight = 82.dp,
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

                            if (backgroundAppsQuick.isNotEmpty()) {
                                Spacer(Modifier.height(10.dp))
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
                                        text = backgroundAppsQuick.size.toString(),
                                        style = MaterialTheme.typography.labelSmall.copy(
                                            fontSize = 11.sp,
                                            fontFamily = FontFamily.Monospace,
                                        ),
                                        color = palette.muted,
                                    )
                                }
                                Spacer(Modifier.height(6.dp))
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = 18.dp, vertical = 2.dp),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    items(backgroundAppsQuick, key = { "peek-bg-${it.appId}" }) { bgApp ->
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

                            if (showDockSection) {
                                Spacer(Modifier.height(12.dp))
                                Text(
                                    text = L10n.tr("程序坞"),
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                    color = palette.muted,
                                    modifier = Modifier.padding(horizontal = 18.dp),
                                )
                                Spacer(Modifier.height(8.dp))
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
                                            items(dockAppsAll, key = { it.appId }) { app ->
                                                StageDockIconCell(
                                                    app = app,
                                                    onClick = { onOpenApp(app) },
                                                    onLongClick = onToggleDockApp?.let { toggle ->
                                                        {
                                                            performStageHapticTick(view, strong = true)
                                                            toggle(app)
                                                        }
                                                    },
                                                )
                                            }
                                            if (onToggleDockApp != null) {
                                                item(key = "quickpeek-dock-add") {
                                                    StageDockAddCell(
                                                        onClick = {
                                                            performStageHapticTick(view, strong = true)
                                                            editingDock = true
                                                            onPresentationChange(StageLauncherPresentation.Full)
                                                            sheetController.animateToTarget(StageLauncherPresentation.Full)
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

                        if (morph.showFullLayer) {
                            // Stage 2 (Full Launcher): Header + Grouped Windows + Recessed Dock Tray + 4-Col All Apps + Search Well
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .graphicsLayer {
                                        alpha = morph.fullContentAlpha
                                        translationY = morph.fullTranslateYFactor * morphParallaxPx
                                    }
                                    .then(
                                        if (!fullLayerActive) {
                                            Modifier.pointerInput(Unit) {
                                                awaitPointerEventScope {
                                                    while (true) {
                                                        val event = awaitPointerEvent(
                                                            androidx.compose.ui.input.pointer.PointerEventPass.Initial,
                                                        )
                                                        event.changes.forEach { it.consume() }
                                                    }
                                                }
                                            }
                                        } else {
                                            Modifier
                                        },
                                    ),
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .then(if (fullLayerActive) directSheetDragModifier else Modifier)
                                        .padding(start = 20.dp, end = 16.dp, bottom = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                            Text(
                                text = L10n.tr("应用与窗口"),
                                style = MaterialTheme.typography.headlineMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = palette.ink,
                                modifier = Modifier.weight(1f),
                            )
                            CompositionLocalProvider(LocalOrbisSurface provides null) {
                                if (launcher.loading) {
                                    NeumorphStatusDot(tint = palette.accent, pulsing = true)
                                } else {
                                    NeumorphSurface(
                                        modifier = Modifier
                                            .size(36.dp)
                                            .semantics { contentDescription = L10n.tr("刷新") },
                                        shape = CircleShape,
                                        style = NeumorphStyle.Raised,
                                        shadowScale = 0.40f,
                                        onClick = onRefresh,
                                    ) {
                                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                            Icon(
                                                imageVector = OrbisSymbols.Refresh,
                                                contentDescription = null,
                                                tint = palette.muted,
                                                modifier = Modifier.size(18.dp),
                                            )
                                        }
                                    }
                                }
                                NeumorphSurface(
                                    modifier = Modifier
                                        .size(36.dp)
                                        .semantics { contentDescription = L10n.tr("关闭") },
                                    shape = CircleShape,
                                    style = NeumorphStyle.Raised,
                                    shadowScale = 0.40f,
                                    onClick = {
                                        onPresentationChange(StageLauncherPresentation.Hidden)
                                        sheetController.animateToTarget(StageLauncherPresentation.Hidden)
                                    },
                                ) {
                                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                        Icon(
                                            imageVector = OrbisSymbols.Close,
                                            contentDescription = null,
                                            tint = palette.muted,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            }
                        }

                        LazyColumn(
                            state = fullListState,
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxWidth()
                                .nestedScroll(nestedPullDownConnection),
                            contentPadding = PaddingValues(top = 6.dp, bottom = 18.dp),
                            verticalArrangement = Arrangement.spacedBy(18.dp),
                        ) {
                            if (windowGroups.isEmpty() && backgroundAppsFiltered.isEmpty() && filteredApps.isEmpty() && !launcher.loading) {
                                item(key = "empty") {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(vertical = 64.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            text = if (query.isNotBlank()) {
                                                L10n.tr("未找到匹配项")
                                            } else {
                                                L10n.tr("暂无打开窗口")
                                            },
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = palette.muted,
                                        )
                                    }
                                }
                            }

                            if (windowGroups.isNotEmpty()) {
                                item(key = "header-windows") {
                                    Text(
                                        text = L10n.tr("窗口"),
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = palette.muted,
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                    )
                                }
                                items(windowGroups, key = { "group-${it.groupKey}" }) { group ->
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 20.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            StageAppIcon(
                                                appKey = group.appId ?: group.groupKey,
                                                appName = group.appName,
                                                iconPngBase64 = group.iconPngBase64,
                                                size = 22.dp,
                                            )
                                            Text(
                                                text = group.appName,
                                                style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                                                color = palette.ink,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f, fill = false),
                                            )
                                            Box(
                                                modifier = Modifier
                                                    .clip(CircleShape)
                                                    .background(palette.material.lift)
                                                    .border(0.6.dp, palette.hairline.copy(alpha = 0.6f), CircleShape)
                                                    .padding(horizontal = 7.dp, vertical = 1.dp),
                                            ) {
                                                Text(
                                                    text = group.windows.size.toString(),
                                                    style = MaterialTheme.typography.labelSmall.copy(
                                                        fontSize = 11.sp,
                                                        fontFamily = FontFamily.Monospace,
                                                    ),
                                                    color = palette.muted,
                                                )
                                            }
                                            Spacer(Modifier.weight(1f))
                                            CompositionLocalProvider(LocalOrbisSurface provides null) {
                                                Row(
                                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                ) {
                                                    NeumorphSurface(
                                                        modifier = Modifier
                                                            .size(30.dp)
                                                            .semantics { contentDescription = L10n.tr("新建窗口") },
                                                        shape = CircleShape,
                                                        style = NeumorphStyle.Raised,
                                                        shadowScale = 0.38f,
                                                        onClick = {
                                                            onNewWindowForApp(group.bundleId, group.appId, group.appName)
                                                        },
                                                    ) {
                                                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                                            Icon(
                                                                imageVector = OrbisSymbols.Add,
                                                                contentDescription = null,
                                                                tint = palette.muted,
                                                                modifier = Modifier.size(15.dp),
                                                            )
                                                        }
                                                    }
                                                    if (onQuitApp != null &&
                                                        !isStageProtectedShellApp(group.bundleId, group.appId, group.appName)
                                                    ) {
                                                        NeumorphSurface(
                                                            modifier = Modifier
                                                                .size(30.dp)
                                                                .semantics { contentDescription = L10n.tr("退出并结束后台") }
                                                                .testTag("stage-group-quit-${group.groupKey}"),
                                                            shape = CircleShape,
                                                            style = NeumorphStyle.Raised,
                                                            shadowScale = 0.38f,
                                                            onClick = {
                                                                onQuitApp(
                                                                    group.windows.firstOrNull()?.windowId,
                                                                    group.pid,
                                                                    group.bundleId,
                                                                    group.appId,
                                                                    group.appName,
                                                                )
                                                            },
                                                        ) {
                                                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                                                Icon(
                                                                    imageVector = Icons.Rounded.PowerSettingsNew,
                                                                    contentDescription = null,
                                                                    tint = palette.danger,
                                                                    modifier = Modifier.size(15.dp),
                                                                )
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }

                                        LazyRow(
                                            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 6.dp),
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            items(group.windows, key = { it.windowId }) { win ->
                                                StageWindowThumbnailCard(
                                                    window = win,
                                                    isActive = win.windowId == activeWindowId,
                                                    isSecondary = win.windowId == secondaryWindowId,
                                                    width = 160.dp,
                                                    previewHeight = 96.dp,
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

                            if (backgroundAppsFiltered.isNotEmpty()) {
                                item(key = "section-background-apps") {
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 20.dp),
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
                                            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 2.dp),
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            items(backgroundAppsFiltered, key = { "full-bg-${it.appId}" }) { bgApp ->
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

                            if ((query.isBlank() || editingDock) && showDockSection) {
                                item(key = "section-dock") {
                                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 20.dp),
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
                                                                    modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp),
                                                                )
                                                            }
                                                        }
                                                        NeumorphSurface(
                                                            modifier = Modifier.testTag("stage-dock-edit-button"),
                                                            shape = CircleShape,
                                                            style = if (editingDock) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                                            shadowScale = 0.38f,
                                                            onClick = {
                                                                performStageHapticTick(view, strong = false)
                                                                editingDock = !editingDock
                                                            },
                                                        ) {
                                                            Text(
                                                                text = if (editingDock) L10n.tr("完成") else L10n.tr("编辑"),
                                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                                                color = if (editingDock) palette.accent else palette.ink,
                                                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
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
                                                modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
                                            )
                                        } else {
                                            CompositionLocalProvider(LocalOrbisSurface provides null) {
                                                NeumorphSurface(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .padding(horizontal = 18.dp),
                                                    shape = RoundedCornerShape(22.dp),
                                                    style = NeumorphStyle.Pressed,
                                                    shadowScale = 0.45f,
                                                ) {
                                                    LazyRow(
                                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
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
                                                            item(key = "full-dock-add") {
                                                                StageDockAddCell(
                                                                    onClick = {
                                                                        performStageHapticTick(view, strong = true)
                                                                        editingDock = true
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

                            if (appRows.isNotEmpty()) {
                                item(key = "header-all-apps") {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 20.dp),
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
                                        for (i in 0 until 4) {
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

                        // Bottom thumb-zone recessed porcelain search well (inset-md)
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
                                        .heightIn(min = 48.dp),
                                    shape = RoundedCornerShape(16.dp),
                                    style = NeumorphStyle.Pressed,
                                    shadowScale = 0.60f,
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 14.dp, vertical = 11.dp),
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
        }
    }
}

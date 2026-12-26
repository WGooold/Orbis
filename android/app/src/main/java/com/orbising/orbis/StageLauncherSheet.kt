package com.orbising.orbis

import android.graphics.BitmapFactory
import android.util.Base64
import android.util.LruCache
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * In-memory LRU bitmap caches for Stage Core app icons and window thumbnails.
 * Keyed by `appId` + base64 hash so reopening quick-peek or full launcher never re-decodes icons.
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

private object StageSheetColors {
    val Scrim = Color(0x9E000000)
    val SheetSurface = Color(0xF50B0C10)
    val CardSurface = Color(0xFF161820)
    val CardBorder = Color.White.copy(alpha = 0.12f)
    val ActiveBorder = Color.White.copy(alpha = 0.78f)
    val Handle = Color.White.copy(alpha = 0.28f)
    val SearchFill = Color(0xFF1A1D26)
    val TextPrimary = Color.White
    val TextSecondary = Color.White.copy(alpha = 0.68f)
    val TextMuted = Color.White.copy(alpha = 0.48f)
    val RunningDot = Color(0xFF60A5FA)
}

@Composable
internal fun StageAppIcon(
    appKey: String?,
    appName: String,
    iconPngBase64: String?,
    size: Dp,
    modifier: Modifier = Modifier,
) {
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
                .background(Color(0xFF232734))
                .border(0.75.dp, Color.White.copy(alpha = 0.14f), shape),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = monogram,
                style = MaterialTheme.typography.labelLarge.copy(
                    fontSize = (size.value * 0.42f).sp,
                    fontWeight = FontWeight.SemiBold,
                ),
                color = Color.White.copy(alpha = 0.90f),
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
    height: Dp,
    onSelect: () -> Unit,
    onSnapSecondary: (() -> Unit)? = null,
    onClose: () -> Unit,
) {
    var thumb by remember(window.windowId, window.thumbnailJpegBase64) {
        mutableStateOf<ImageBitmap?>(null)
    }
    LaunchedEffect(window.windowId, window.thumbnailJpegBase64) {
        val decoded = withContext(Dispatchers.Default) {
            StageIconCache.getOrDecodeThumbnail(window.windowId, window.thumbnailJpegBase64)
        }
        thumb = decoded
    }

    val shape = RoundedCornerShape(14.dp)
    val borderColor = if (isActive) StageSheetColors.ActiveBorder else StageSheetColors.CardBorder
    val borderWidth = if (isActive) 1.5.dp else 0.8.dp

    Box(
        modifier = Modifier
            .width(width)
            .height(height)
            .clip(shape)
            .background(StageSheetColors.CardSurface)
            .border(borderWidth, borderColor, shape)
            .clickable(role = Role.Button, onClick = onSelect)
            .testTag("stage-window-card-${window.windowId}"),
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
                    size = 34.dp,
                )
            }
        }

        // Bottom readability scrim with title
        Box(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .background(
                    Brush.verticalGradient(
                        colors = listOf(Color.Transparent, Color(0xDD08090D)),
                    ),
                )
                .padding(horizontal = 8.dp, vertical = 6.dp),
        ) {
            Row(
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
                        fontSize = 11.sp,
                        fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = StageSheetColors.TextPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        // Quick snap-bottom & close window buttons (top-end)
        Row(
            modifier = Modifier
                .align(Alignment.TopEnd)
                .padding(4.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (onSnapSecondary != null && !isActive && !isSecondary) {
                Box(
                    modifier = Modifier
                        .size(24.dp)
                        .clip(CircleShape)
                        .background(Color(0xB80A0B0F))
                        .clickable(role = Role.Button, onClick = onSnapSecondary)
                        .semantics { contentDescription = L10n.tr("下半屏贴靠") }
                        .testTag("stage-window-snap-${window.windowId}"),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "⬓",
                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp, fontWeight = FontWeight.Bold),
                        color = Color.White.copy(alpha = 0.92f),
                    )
                }
            }
            Box(
                modifier = Modifier
                    .size(24.dp)
                    .clip(CircleShape)
                    .background(Color(0xB80A0B0F))
                    .clickable(role = Role.Button, onClick = onClose)
                    .semantics { contentDescription = L10n.tr("关闭窗口") }
                    .testTag("stage-window-close-${window.windowId}"),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = OrbisSymbols.Close,
                    contentDescription = null,
                    tint = Color.White.copy(alpha = 0.88f),
                    modifier = Modifier.size(12.dp),
                )
            }
        }
    }
}

/**
 * Half-height quick switcher opened by a short pull-up on the bottom Stage bar.
 * Keeps the upper live window canvas visible while exposing recent windows and Dock apps.
 */
@Composable
internal fun StageQuickSwitcherSheet(
    launcher: StageLauncherStateUi,
    activeWindowId: String?,
    secondaryWindowId: String? = null,
    canSnapSecondary: Boolean = false,
    onSelectWindow: (StageLauncherWindowUi) -> Unit,
    onSnapSecondaryWindow: ((StageLauncherWindowUi) -> Unit)? = null,
    onCloseWindow: (StageLauncherWindowUi) -> Unit,
    onOpenApp: (StageLauncherAppUi) -> Unit,
    onExpandFull: () -> Unit,
    onDismiss: () -> Unit,
) {
    val density = LocalDensity.current
    val haptic = LocalHapticFeedback.current
    val expandThresholdPx = with(density) { 64.dp.toPx() }
    val dismissThresholdPx = with(density) { 56.dp.toPx() }
    var dragAccumPx by remember { mutableFloatStateOf(0f) }

    BackHandler(onBack = onDismiss)

    val dockApps = remember(launcher.apps) { stageDockApps(launcher.apps) }
    val orderedWindows = remember(launcher.windows, activeWindowId) {
        launcher.windows.sortedWith(
            compareByDescending<StageLauncherWindowUi> { it.windowId == activeWindowId }
                .thenByDescending { it.isFocused }
                .thenBy { it.isMinimized },
        )
    }

    Box(modifier = Modifier.fillMaxSize().testTag("stage-quick-switcher")) {
        // Upper dimmed scrim keeps canvas visible; tap to close
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color(0x52000000))
                .clickable(onClick = onDismiss),
        )

        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .clip(RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp))
                .background(StageSheetColors.SheetSurface)
                .border(
                    width = 0.8.dp,
                    color = StageSheetColors.CardBorder,
                    shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
                )
                .navigationBarsPadding()
                .padding(bottom = 14.dp),
        ) {
            // Pull handle area: drag up to expand full launcher, drag down to dismiss
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .pointerInput(Unit) {
                        detectVerticalDragGestures(
                            onDragStart = { dragAccumPx = 0f },
                            onVerticalDrag = { change, dragAmount ->
                                change.consume()
                                dragAccumPx += dragAmount
                            },
                            onDragEnd = {
                                when {
                                    dragAccumPx < -expandThresholdPx -> {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        onExpandFull()
                                    }
                                    dragAccumPx > dismissThresholdPx -> onDismiss()
                                }
                                dragAccumPx = 0f
                            },
                            onDragCancel = { dragAccumPx = 0f },
                        )
                    }
                    .clickable(role = Role.Button, onClick = onExpandFull)
                    .padding(top = 10.dp, bottom = 10.dp),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .width(38.dp)
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(StageSheetColors.Handle),
                )
            }

            // Recent Windows strip
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = L10n.tr("窗口"),
                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = StageSheetColors.TextSecondary,
                )
                Text(
                    text = L10n.tr("全部应用"),
                    style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                    color = StageSheetColors.TextPrimary.copy(alpha = 0.85f),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(Color.White.copy(alpha = 0.10f))
                        .clickable(role = Role.Button, onClick = onExpandFull)
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                )
            }

            Spacer(Modifier.height(10.dp))

            if (orderedWindows.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(74.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    if (launcher.loading) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            strokeWidth = 2.dp,
                            color = Color.White.copy(alpha = 0.72f),
                        )
                    } else {
                        Text(
                            text = L10n.tr("暂无打开窗口"),
                            style = MaterialTheme.typography.bodySmall,
                            color = StageSheetColors.TextMuted,
                        )
                    }
                }
            } else {
                LazyRow(
                    contentPadding = PaddingValues(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(orderedWindows, key = { it.windowId }) { win ->
                        StageWindowThumbnailCard(
                            window = win,
                            isActive = win.windowId == activeWindowId,
                            isSecondary = win.windowId == secondaryWindowId,
                            width = 138.dp,
                            height = 92.dp,
                            onSelect = { onSelectWindow(win) },
                            onSnapSecondary = if (canSnapSecondary && onSnapSecondaryWindow != null) {
                                { onSnapSecondaryWindow(win) }
                            } else {
                                null
                            },
                            onClose = { onCloseWindow(win) },
                        )
                    }
                }
            }

            if (dockApps.isNotEmpty()) {
                Spacer(Modifier.height(14.dp))
                Text(
                    text = L10n.tr("程序坞"),
                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = StageSheetColors.TextSecondary,
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
                Spacer(Modifier.height(8.dp))
                LazyRow(
                    contentPadding = PaddingValues(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    items(dockApps, key = { it.appId }) { app ->
                        StageDockIconCell(app = app, onClick = { onOpenApp(app) })
                    }
                }
            }
        }
    }
}

@Composable
private fun StageDockIconCell(
    app: StageLauncherAppUi,
    onClick: () -> Unit,
) {
    Column(
        modifier = Modifier
            .width(56.dp)
            .clip(RoundedCornerShape(12.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(vertical = 4.dp)
            .testTag("stage-dock-app-${app.appId}"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        StageAppIcon(
            appKey = app.appId,
            appName = app.appName,
            iconPngBase64 = app.iconPngBase64,
            size = 46.dp,
        )
        Box(
            modifier = Modifier
                .size(4.dp)
                .clip(CircleShape)
                .background(if (app.isRunning) StageSheetColors.RunningDot else Color.Transparent),
        )
    }
}

/**
 * Full Stage Core Launcher: grouped open windows, Dock row, 4-column All Apps grid,
 * and thumb-zone bottom search bar matching app name, title, `pinyinFull`, and `pinyinInitials`.
 */
@Composable
internal fun StageLauncherSheet(
    launcher: StageLauncherStateUi,
    activeWindowId: String?,
    secondaryWindowId: String? = null,
    canSnapSecondary: Boolean = false,
    onSelectWindow: (StageLauncherWindowUi) -> Unit,
    onSnapSecondaryWindow: ((StageLauncherWindowUi) -> Unit)? = null,
    onCloseWindow: (StageLauncherWindowUi) -> Unit,
    onNewWindowForApp: (bundleId: String?, appId: String?, appName: String) -> Unit,
    onOpenApp: (StageLauncherAppUi) -> Unit,
    onRefresh: () -> Unit,
    onDismiss: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val filteredWindows = remember(launcher.windows, query) {
        filterStageLauncherWindows(launcher.windows, query)
    }
    val filteredApps = remember(launcher.apps, query) {
        filterStageLauncherApps(launcher.apps, query)
    }
    val windowGroups = remember(filteredWindows, launcher.apps, activeWindowId) {
        groupStageWindowsByApp(filteredWindows, launcher.apps, activeWindowId)
    }
    val dockApps = remember(launcher.apps, query) {
        if (query.isBlank()) stageDockApps(launcher.apps) else emptyList()
    }
    val appRows = remember(filteredApps) { filteredApps.chunked(4) }

    BackHandler(onBack = onDismiss)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(StageSheetColors.Scrim)
            .testTag("stage-launcher-sheet"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .padding(top = 8.dp)
                .clip(RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp))
                .background(StageSheetColors.SheetSurface)
                .border(
                    width = 0.8.dp,
                    color = StageSheetColors.CardBorder,
                    shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
                ),
        ) {
            // Top bar with drag handle, title, refresh, close
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 10.dp, start = 16.dp, end = 12.dp, bottom = 6.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box(
                    modifier = Modifier
                        .width(38.dp)
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(StageSheetColors.Handle),
                )
                Spacer(Modifier.height(10.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = L10n.tr("应用与窗口"),
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = StageSheetColors.TextPrimary,
                        modifier = Modifier.weight(1f),
                    )
                    if (launcher.loading) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp).padding(end = 2.dp),
                            strokeWidth = 2.dp,
                            color = StageSheetColors.TextSecondary,
                        )
                        Spacer(Modifier.width(8.dp))
                    } else {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .clickable(role = Role.Button, onClick = onRefresh)
                                .semantics { contentDescription = L10n.tr("刷新") },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = OrbisSymbols.Refresh,
                                contentDescription = null,
                                tint = StageSheetColors.TextSecondary,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .clickable(role = Role.Button, onClick = onDismiss)
                            .semantics { contentDescription = L10n.tr("关闭") },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = OrbisSymbols.Close,
                            contentDescription = null,
                            tint = StageSheetColors.TextSecondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            // Main scrollable content: Grouped Windows -> Dock -> 4-col All Apps grid
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(top = 6.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                if (windowGroups.isEmpty() && filteredApps.isEmpty() && !launcher.loading) {
                    item(key = "empty") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 64.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = if (query.isNotBlank()) L10n.tr("未找到匹配项") else L10n.tr("暂无打开窗口"),
                                style = MaterialTheme.typography.bodyMedium,
                                color = StageSheetColors.TextMuted,
                            )
                        }
                    }
                }

                if (windowGroups.isNotEmpty()) {
                    item(key = "header-windows") {
                        Text(
                            text = L10n.tr("窗口"),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = StageSheetColors.TextSecondary,
                            modifier = Modifier.padding(horizontal = 16.dp),
                        )
                    }
                    items(windowGroups, key = { "group-${it.groupKey}" }) { group ->
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp),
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
                                    color = StageSheetColors.TextPrimary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                Box(
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .background(Color.White.copy(alpha = 0.12f))
                                        .padding(horizontal = 7.dp, vertical = 1.dp),
                                ) {
                                    Text(
                                        text = group.windows.size.toString(),
                                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                                        color = StageSheetColors.TextSecondary,
                                    )
                                }
                                Spacer(Modifier.weight(1f))
                                Box(
                                    modifier = Modifier
                                        .size(28.dp)
                                        .clip(CircleShape)
                                        .background(Color.White.copy(alpha = 0.08f))
                                        .clickable(role = Role.Button) {
                                            onNewWindowForApp(group.bundleId, group.appId, group.appName)
                                        }
                                        .semantics { contentDescription = L10n.tr("新建窗口") },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        imageVector = OrbisSymbols.Add,
                                        contentDescription = null,
                                        tint = StageSheetColors.TextSecondary,
                                        modifier = Modifier.size(15.dp),
                                    )
                                }
                            }

                            LazyRow(
                                contentPadding = PaddingValues(horizontal = 16.dp),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                items(group.windows, key = { it.windowId }) { win ->
                                    StageWindowThumbnailCard(
                                        window = win,
                                        isActive = win.windowId == activeWindowId,
                                        isSecondary = win.windowId == secondaryWindowId,
                                        width = 156.dp,
                                        height = 108.dp,
                                        onSelect = { onSelectWindow(win) },
                                        onSnapSecondary = if (canSnapSecondary && onSnapSecondaryWindow != null) {
                                            { onSnapSecondaryWindow(win) }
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

                if (dockApps.isNotEmpty()) {
                    item(key = "section-dock") {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                text = L10n.tr("程序坞"),
                                style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                color = StageSheetColors.TextSecondary,
                                modifier = Modifier.padding(horizontal = 16.dp),
                            )
                            LazyRow(
                                contentPadding = PaddingValues(horizontal = 16.dp),
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                items(dockApps, key = { "dock-${it.appId}" }) { app ->
                                    StageDockIconCell(app = app, onClick = { onOpenApp(app) })
                                }
                            }
                        }
                    }
                }

                if (appRows.isNotEmpty()) {
                    item(key = "header-all-apps") {
                        Text(
                            text = L10n.tr("全部应用"),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                            color = StageSheetColors.TextSecondary,
                            modifier = Modifier.padding(horizontal = 16.dp),
                        )
                    }
                    items(appRows, key = { row -> "approw-${row.joinToString(",") { it.appId }}" }) { rowApps ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            for (i in 0 until 4) {
                                val app = rowApps.getOrNull(i)
                                if (app != null) {
                                    Column(
                                        modifier = Modifier
                                            .weight(1f)
                                            .clip(RoundedCornerShape(14.dp))
                                            .clickable(role = Role.Button) { onOpenApp(app) }
                                            .padding(horizontal = 4.dp, vertical = 6.dp)
                                            .testTag("stage-all-app-${app.appId}"),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        StageAppIcon(
                                            appKey = app.appId,
                                            appName = app.appName,
                                            iconPngBase64 = app.iconPngBase64,
                                            size = 52.dp,
                                        )
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            if (app.isRunning) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(4.dp)
                                                        .clip(CircleShape)
                                                        .background(StageSheetColors.RunningDot),
                                                )
                                            }
                                            Text(
                                                text = app.appName,
                                                style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp),
                                                color = StageSheetColors.TextPrimary.copy(alpha = 0.90f),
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

            // Bottom thumb-zone search bar
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(StageSheetColors.SheetSurface)
                    .imePadding()
                    .navigationBarsPadding()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 44.dp)
                        .clip(CircleShape)
                        .background(StageSheetColors.SearchFill)
                        .border(0.8.dp, StageSheetColors.CardBorder, CircleShape)
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = OrbisSymbols.Search,
                        contentDescription = null,
                        tint = StageSheetColors.TextMuted,
                        modifier = Modifier.size(18.dp),
                    )
                    Box(modifier = Modifier.weight(1f)) {
                        if (query.isEmpty()) {
                            Text(
                                text = L10n.tr("搜索应用和窗口"),
                                style = MaterialTheme.typography.bodyMedium,
                                color = StageSheetColors.TextMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        BasicTextField(
                            value = query,
                            onValueChange = { query = it },
                            singleLine = true,
                            textStyle = MaterialTheme.typography.bodyMedium.copy(color = StageSheetColors.TextPrimary),
                            cursorBrush = SolidColor(StageSheetColors.TextPrimary),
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
                                .background(Color.White.copy(alpha = 0.14f))
                                .clickable(role = Role.Button) { query = "" },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = OrbisSymbols.Close,
                                contentDescription = L10n.tr("清除"),
                                tint = StageSheetColors.TextPrimary,
                                modifier = Modifier.size(12.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

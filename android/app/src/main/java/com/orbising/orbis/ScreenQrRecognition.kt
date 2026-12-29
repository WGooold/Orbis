package com.orbising.orbis

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Color as AndroidColor
import android.graphics.Paint as AndroidPaint
import android.graphics.Rect
import android.graphics.RectF
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.view.TextureView
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.URI
import java.util.UUID
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

// ── Pure Cross-Platform Geometry, Quiet-Zone Layout & URI Classification (ADR-0152) ──

internal data class ScreenQrNormalizedRect(
    val minX: Float,
    val minY: Float,
    val maxX: Float,
    val maxY: Float,
) {
    val width: Float get() = max(0f, maxX - minX)
    val height: Float get() = max(0f, maxY - minY)
    val midX: Float get() = (minX + maxX) * 0.5f
    val midY: Float get() = (minY + maxY) * 0.5f

    companion object {
        val Full = ScreenQrNormalizedRect(0f, 0f, 1f, 1f)
    }
}

internal data class ScreenQrQuietZoneLayout(
    val cropLeft: Int,
    val cropTop: Int,
    val cropWidth: Int,
    val cropHeight: Int,
    val contentWidth: Int,
    val contentHeight: Int,
    val borderPixels: Int,
    val canvasWidth: Int,
    val canvasHeight: Int,
    val useNearestNeighbor: Boolean,
)

internal data class ScreenQrOpenableTarget(
    val uriString: String,
    val scheme: String,
    val isHttpWeb: Boolean,
)

internal data class ScreenQrRawCandidate(
    val payload: String,
    val normalizedBox: ScreenQrNormalizedRect,
)

internal data class ScreenQrDetectedItem(
    val id: String = UUID.randomUUID().toString(),
    val payload: String,
    val normalizedBox: ScreenQrNormalizedRect,
    val paddedBitmap: Bitmap,
    val openableTarget: ScreenQrOpenableTarget? = ScreenQrRecognizer.parseOpenableTarget(payload),
)

internal sealed interface ScreenQrScanOutcome {
    data class Single(val item: ScreenQrDetectedItem) : ScreenQrScanOutcome
    data class Multiple(val viewportBitmap: Bitmap, val items: List<ScreenQrDetectedItem>) : ScreenQrScanOutcome
    data class Fallback(val viewportBitmap: Bitmap, val paddedBitmap: Bitmap) : ScreenQrScanOutcome
}

internal data class ScreenQrResultSheetState(
    val selectedItem: ScreenQrDetectedItem?,
    val fallbackPaddedBitmap: Bitmap?,
    val viewportBitmap: Bitmap,
    val allItems: List<ScreenQrDetectedItem>,
)

internal data class ScreenQrMultiSelectState(
    val viewportBitmap: Bitmap,
    val items: List<ScreenQrDetectedItem>,
)

internal object ScreenQrRecognizer {
    private val nonOpenableSchemes = setOf(
        "javascript",
        "data",
        "file",
        "vbscript",
        "about",
        "blob",
        "wifi",
    )

    fun computeVisibleNormalizedRect(
        viewportWidth: Float,
        viewportHeight: Float,
        fitLeft: Float,
        fitTop: Float,
        fitWidth: Float,
        fitHeight: Float,
        scale: Float,
        panX: Float,
        panY: Float,
        extraPanY: Float = 0f,
    ): ScreenQrNormalizedRect {
        if (!viewportWidth.isFinite() || !viewportHeight.isFinite() ||
            viewportWidth <= 1f || viewportHeight <= 1f ||
            !fitWidth.isFinite() || !fitHeight.isFinite() ||
            fitWidth <= 1f || fitHeight <= 1f
        ) {
            return ScreenQrNormalizedRect.Full
        }
        val safeScale = if (scale.isFinite() && scale > 0.05f) scale else 1f
        val tx = if (panX.isFinite()) panX else 0f
        val ty = (if (panY.isFinite()) panY else 0f) + (if (extraPanY.isFinite()) extraPanY else 0f)
        val cx = viewportWidth * 0.5f
        val cy = viewportHeight * 0.5f

        val minContentX = cx + (0f - cx - tx) / safeScale
        val maxContentX = cx + (viewportWidth - cx - tx) / safeScale
        val minContentY = cy + (0f - cy - ty) / safeScale
        val maxContentY = cy + (viewportHeight - cy - ty) / safeScale

        val uMin = clamp01((minContentX - fitLeft) / fitWidth)
        val uMax = clamp01((maxContentX - fitLeft) / fitWidth)
        val vMin = clamp01((minContentY - fitTop) / fitHeight)
        val vMax = clamp01((maxContentY - fitTop) / fitHeight)

        if (uMax - uMin < 0.01f || vMax - vMin < 0.01f) {
            return ScreenQrNormalizedRect.Full
        }
        return ScreenQrNormalizedRect(uMin, vMin, uMax, vMax)
    }

    fun normalizePixelRect(
        left: Int,
        top: Int,
        right: Int,
        bottom: Int,
        imageWidth: Int,
        imageHeight: Int,
    ): ScreenQrNormalizedRect? {
        if (imageWidth <= 1 || imageHeight <= 1) return null
        val w = imageWidth.toFloat()
        val h = imageHeight.toFloat()
        val uMin = clamp01(min(left, right) / w)
        val uMax = clamp01(max(left, right) / w)
        val vMin = clamp01(min(top, bottom) / h)
        val vMax = clamp01(max(top, bottom) / h)
        if (uMax - uMin <= 0.002f || vMax - vMin <= 0.002f) return null
        return ScreenQrNormalizedRect(uMin, vMin, uMax, vMax)
    }

    fun computeCropRectInPixels(
        imageWidth: Int,
        imageHeight: Int,
        rect: ScreenQrNormalizedRect,
    ): IntArray {
        val w = max(1, imageWidth)
        val h = max(1, imageHeight)
        val x0 = floor(rect.minX.toDouble() * w).toInt().coerceIn(0, max(0, w - 1))
        val y0 = floor(rect.minY.toDouble() * h).toInt().coerceIn(0, max(0, h - 1))
        val x1 = ceil(rect.maxX.toDouble() * w).toInt().coerceIn(x0 + 1, w)
        val y1 = ceil(rect.maxY.toDouble() * h).toInt().coerceIn(y0 + 1, h)
        return intArrayOf(x0, y0, x1 - x0, y1 - y0)
    }

    fun computeQuietZoneLayout(
        imageWidth: Int,
        imageHeight: Int,
        box: ScreenQrNormalizedRect?,
        marginFraction: Float = 0.04f,
        quietZoneFraction: Float = 0.12f,
        minContentPixels: Int = 640,
        maxContentPixels: Int = 1440,
    ): ScreenQrQuietZoneLayout {
        val hasBox = box != null && box.width > 0.002f && box.height > 0.002f
        val targetRect = if (hasBox) {
            val span = max(box.width, box.height)
            val pad = max(0f, marginFraction) * span
            ScreenQrNormalizedRect(
                minX = clamp01(box.minX - pad),
                minY = clamp01(box.minY - pad),
                maxX = clamp01(box.maxX + pad),
                maxY = clamp01(box.maxY + pad),
            )
        } else {
            ScreenQrNormalizedRect.Full
        }
        val crop = computeCropRectInPixels(imageWidth, imageHeight, targetRect)
        val rawW = max(1, crop[2])
        val rawH = max(1, crop[3])
        val maxSide = max(rawW, rawH)
        val scaleFactor = when {
            hasBox && maxSide < minContentPixels -> minContentPixels.toFloat() / maxSide.toFloat()
            maxSide > maxContentPixels -> maxContentPixels.toFloat() / maxSide.toFloat()
            else -> 1f
        }
        val contentW = max(1, (rawW * scaleFactor).roundToInt())
        val contentH = max(1, (rawH * scaleFactor).roundToInt())
        val effectiveQuiet = if (hasBox) max(0.04f, quietZoneFraction) else 0.06f
        val border = max(16, (max(contentW, contentH) * effectiveQuiet).roundToInt())
        return ScreenQrQuietZoneLayout(
            cropLeft = crop[0],
            cropTop = crop[1],
            cropWidth = rawW,
            cropHeight = rawH,
            contentWidth = contentW,
            contentHeight = contentH,
            borderPixels = border,
            canvasWidth = contentW + border * 2,
            canvasHeight = contentH + border * 2,
            useNearestNeighbor = maxSide < 220,
        )
    }

    fun parseOpenableTarget(rawPayload: String): ScreenQrOpenableTarget? {
        val trimmed = rawPayload.trim()
        if (trimmed.isEmpty() || trimmed.any { it == '\n' || it == '\r' }) {
            return null
        }
        val colonIdx = trimmed.indexOf(':')
        if (colonIdx < 2 || colonIdx > 32) {
            return null
        }
        val scheme = trimmed.substring(0, colonIdx).lowercase()
        val first = scheme[0]
        if (first !in 'a'..'z') {
            return null
        }
        for (i in 1 until scheme.length) {
            val ch = scheme[i]
            val ok = (ch in 'a'..'z') || (ch in '0'..'9') || ch == '+' || ch == '-' || ch == '.'
            if (!ok) return null
        }
        if (scheme in nonOpenableSchemes) {
            return null
        }
        val afterColon = trimmed.substring(colonIdx + 1)
        val isHttp = scheme == "http" || scheme == "https"
        if (isHttp) {
            if (!afterColon.startsWith("//")) return null
            val parsed = runCatching { URI(trimmed) }.getOrNull()
            val host = parsed?.host ?: extractLooseHttpHost(afterColon)
            if (host.isNullOrBlank()) return null
        }
        return ScreenQrOpenableTarget(
            uriString = trimmed,
            scheme = scheme,
            isHttpWeb = isHttp,
        )
    }

    fun dedupeAndSortCandidates(raw: List<ScreenQrRawCandidate>): List<ScreenQrRawCandidate> {
        if (raw.isEmpty()) return emptyList()
        val deduped = ArrayList<ScreenQrRawCandidate>(raw.size)
        for (candidate in raw) {
            val text = candidate.payload.trim()
            if (text.isEmpty()) continue
            val isDup = deduped.any { existing ->
                existing.payload == text &&
                    hypot(
                        (existing.normalizedBox.midX - candidate.normalizedBox.midX).toDouble(),
                        (existing.normalizedBox.midY - candidate.normalizedBox.midY).toDouble(),
                    ) < 0.06
            }
            if (!isDup) {
                deduped.add(candidate.copy(payload = text))
            }
        }
        deduped.sortWith { a, b ->
            val dy = a.normalizedBox.minY - b.normalizedBox.minY
            if (abs(dy) > 0.05f) {
                dy.compareTo(0f)
            } else {
                a.normalizedBox.minX.compareTo(b.normalizedBox.minX)
            }
        }
        return deduped
    }

    fun cropNormalizedBitmap(source: Bitmap, rect: ScreenQrNormalizedRect): Bitmap {
        val soft = ensureSoftwareBitmap(source)
        val c = computeCropRectInPixels(soft.width, soft.height, rect)
        if (c[0] == 0 && c[1] == 0 && c[2] == soft.width && c[3] == soft.height) {
            return soft
        }
        return runCatching {
            Bitmap.createBitmap(soft, c[0], c[1], c[2], c[3])
        }.getOrElse { soft }
    }

    fun buildQuietZonePaddedBitmap(
        source: Bitmap,
        box: ScreenQrNormalizedRect?,
    ): Bitmap {
        val soft = ensureSoftwareBitmap(source)
        val layout = computeQuietZoneLayout(
            imageWidth = soft.width,
            imageHeight = soft.height,
            box = box,
        )
        val out = Bitmap.createBitmap(
            layout.canvasWidth,
            layout.canvasHeight,
            Bitmap.Config.ARGB_8888,
        )
        val canvas = AndroidCanvas(out)
        canvas.drawColor(AndroidColor.WHITE)
        val paint = AndroidPaint().apply {
            isFilterBitmap = !layout.useNearestNeighbor
            isAntiAlias = !layout.useNearestNeighbor
        }
        val srcRect = Rect(
            layout.cropLeft,
            layout.cropTop,
            layout.cropLeft + layout.cropWidth,
            layout.cropTop + layout.cropHeight,
        )
        val dstRect = RectF(
            layout.borderPixels.toFloat(),
            layout.borderPixels.toFloat(),
            (layout.borderPixels + layout.contentWidth).toFloat(),
            (layout.borderPixels + layout.contentHeight).toFloat(),
        )
        canvas.drawBitmap(soft, srcRect, dstRect, paint)
        return out
    }

    suspend fun scan(viewportBitmap: Bitmap): ScreenQrScanOutcome = withContext(Dispatchers.Default) {
        val soft = ensureSoftwareBitmap(viewportBitmap)
        val detected = detectQrCodes(soft)
        when (detected.size) {
            0 -> {
                val padded = buildQuietZonePaddedBitmap(soft, box = null)
                ScreenQrScanOutcome.Fallback(viewportBitmap = soft, paddedBitmap = padded)
            }
            1 -> ScreenQrScanOutcome.Single(detected[0])
            else -> ScreenQrScanOutcome.Multiple(viewportBitmap = soft, items = detected)
        }
    }

    private fun detectQrCodes(viewportBitmap: Bitmap): List<ScreenQrDetectedItem> {
        val scanner = BarcodeScanning.getClient(
            BarcodeScannerOptions.Builder()
                .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
                .build(),
        )
        return try {
            val input = InputImage.fromBitmap(viewportBitmap, 0)
            val barcodes = runCatching { Tasks.await(scanner.process(input)) }.getOrNull().orEmpty()
            val rawCandidates = barcodes.mapNotNull { code ->
                val raw = code.rawValue?.trim()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
                val bb = code.boundingBox ?: return@mapNotNull null
                val norm = normalizePixelRect(
                    left = bb.left,
                    top = bb.top,
                    right = bb.right,
                    bottom = bb.bottom,
                    imageWidth = viewportBitmap.width,
                    imageHeight = viewportBitmap.height,
                ) ?: return@mapNotNull null
                ScreenQrRawCandidate(payload = raw, normalizedBox = norm)
            }
            dedupeAndSortCandidates(rawCandidates).map { entry ->
                ScreenQrDetectedItem(
                    payload = entry.payload,
                    normalizedBox = entry.normalizedBox,
                    paddedBitmap = buildQuietZonePaddedBitmap(viewportBitmap, entry.normalizedBox),
                )
            }
        } finally {
            runCatching { scanner.close() }
        }
    }

    private fun ensureSoftwareBitmap(bitmap: Bitmap): Bitmap {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && bitmap.config == Bitmap.Config.HARDWARE) {
            return bitmap.copy(Bitmap.Config.ARGB_8888, false) ?: bitmap
        }
        return bitmap
    }

    private fun extractLooseHttpHost(afterColon: String): String? {
        val rest = afterColon.removePrefix("//")
        val endIdx = rest.indexOfFirst { it == '/' || it == '?' || it == '#' }
        val hostPort = if (endIdx >= 0) rest.substring(0, endIdx) else rest
        return hostPort.trim().takeIf { it.isNotEmpty() }
    }

    private fun clamp01(value: Float): Float {
        if (!value.isFinite()) return 0f
        return value.coerceIn(0f, 1f)
    }
}

// ── Viewport Snapshot Helper & Android OS Actions ──

internal fun captureRemoteDesktopVisibleBitmap(
    textureView: TextureView?,
    jpegBitmap: ImageBitmap?,
    activeCodec: String?,
    streamWidth: Int,
    streamHeight: Int,
    viewportWidth: Float,
    viewportHeight: Float,
    fitRect: DesktopFitRect,
    zoomScale: Float,
    panX: Float,
    panY: Float,
    extraPanY: Float,
): Bitmap? {
    val fullBitmap: Bitmap? = if ((activeCodec == "jpeg" || textureView == null || !textureView.isAvailable) && jpegBitmap != null) {
        val raw = jpegBitmap.asAndroidBitmap()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && raw.config == Bitmap.Config.HARDWARE) {
            raw.copy(Bitmap.Config.ARGB_8888, false)
        } else {
            raw
        }
    } else if (textureView != null && textureView.isAvailable && textureView.width > 0 && textureView.height > 0) {
        val maxCaptureDim = 2560
        val srcW = if (streamWidth > 0) streamWidth else textureView.width
        val srcH = if (streamHeight > 0) streamHeight else textureView.height
        val maxSide = max(srcW, srcH).coerceAtLeast(1)
        val scale = if (maxSide > maxCaptureDim) maxCaptureDim.toFloat() / maxSide.toFloat() else 1f
        val targetW = (srcW * scale).roundToInt().coerceAtLeast(1)
        val targetH = (srcH * scale).roundToInt().coerceAtLeast(1)
        runCatching { textureView.getBitmap(targetW, targetH) }.getOrNull()
            ?: runCatching { textureView.bitmap }.getOrNull()
    } else if (jpegBitmap != null) {
        val raw = jpegBitmap.asAndroidBitmap()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && raw.config == Bitmap.Config.HARDWARE) {
            raw.copy(Bitmap.Config.ARGB_8888, false)
        } else {
            raw
        }
    } else {
        null
    }
    val frame = fullBitmap ?: return null
    val minZoom = if (viewportWidth > 0f && viewportHeight > 0f) {
        computeMinDesktopZoom(viewportWidth, viewportHeight, fitRect)
    } else {
        1f
    }
    val safeScale = clampDesktopZoom(zoomScale, minZoom)
    val visibleRect = ScreenQrRecognizer.computeVisibleNormalizedRect(
        viewportWidth = viewportWidth,
        viewportHeight = viewportHeight,
        fitLeft = fitRect.left,
        fitTop = fitRect.top,
        fitWidth = fitRect.width,
        fitHeight = fitRect.height,
        scale = safeScale,
        panX = panX,
        panY = panY,
        extraPanY = extraPanY,
    )
    return ScreenQrRecognizer.cropNormalizedBitmap(frame, visibleRect)
}

internal fun openScreenQrTarget(context: Context, target: ScreenQrOpenableTarget): Boolean {
    val uri = runCatching { Uri.parse(target.uriString) }.getOrNull() ?: return false
    if (target.isHttpWeb && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val nonBrowserIntent = Intent(Intent.ACTION_VIEW, uri).apply {
            addCategory(Intent.CATEGORY_BROWSABLE)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REQUIRE_NON_BROWSER)
        }
        if (runCatching { context.startActivity(nonBrowserIntent) }.isSuccess) {
            return true
        }
    }
    val browsableIntent = Intent(Intent.ACTION_VIEW, uri).apply {
        addCategory(Intent.CATEGORY_BROWSABLE)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    if (runCatching { context.startActivity(browsableIntent) }.isSuccess) {
        return true
    }
    val plainIntent = Intent(Intent.ACTION_VIEW, uri).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    return try {
        context.startActivity(plainIntent)
        true
    } catch (_: ActivityNotFoundException) {
        false
    } catch (_: Throwable) {
        false
    }
}

internal suspend fun saveScreenQrBitmapToGallery(
    context: Context,
    bitmap: Bitmap,
): Boolean = withContext(Dispatchers.IO) {
    try {
        val pngBytes = ByteArrayOutputStream().use { bos ->
            if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, bos)) {
                return@withContext false
            }
            bos.toByteArray()
        }
        val fileName = "Orbis_QR_${System.currentTimeMillis()}.png"
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, fileName)
            put(MediaStore.Images.Media.MIME_TYPE, "image/png")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Orbis")
                put(MediaStore.Images.Media.IS_PENDING, 1)
            }
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
            ?: return@withContext false
        val wrote = resolver.openOutputStream(uri)?.use { out ->
            out.write(pngBytes)
            true
        } ?: false
        if (!wrote) {
            runCatching { resolver.delete(uri, null, null) }
            return@withContext false
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val complete = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
            resolver.update(uri, complete, null, null)
        }
        true
    } catch (_: Throwable) {
        false
    }
}

internal suspend fun shareScreenQrBitmap(
    context: Context,
    bitmap: Bitmap,
): Boolean = withContext(Dispatchers.IO) {
    try {
        val sharedDir = File(context.cacheDir, "shared").apply { mkdirs() }
        sharedDir.listFiles()?.forEach { f ->
            if (f.name.startsWith("orbis-screen-qr-") && System.currentTimeMillis() - f.lastModified() > 3_600_000L) {
                runCatching { f.delete() }
            }
        }
        val file = File(sharedDir, "orbis-screen-qr-${System.currentTimeMillis()}.png")
        FileOutputStream(file).use { fos ->
            if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, fos)) {
                return@withContext false
            }
        }
        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.downloaded-files",
            file,
        )
        withContext(Dispatchers.Main) {
            val sendIntent = Intent(Intent.ACTION_SEND).apply {
                type = "image/png"
                putExtra(Intent.EXTRA_STREAM, uri)
                clipData = ClipData.newRawUri("QR", uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(sendIntent, L10n.tr("识别屏幕码")).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                val excluded = arrayOf(
                    ComponentName(context.packageName, "${context.packageName}.MainActivity"),
                )
                putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, excluded)
            }
            context.startActivity(chooser)
            true
        }
    } catch (_: Throwable) {
        false
    }
}

// ── Android Multi-QR Selection Overlay & Unified 3-Action Result Bottom Sheet ──

@Composable
internal fun ScreenQrMultiSelectDialog(
    state: ScreenQrMultiSelectState,
    onSelect: (ScreenQrDetectedItem) -> Unit,
    onDismiss: () -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    val imageBitmap = remember(state.viewportBitmap) { state.viewportBitmap.asImageBitmap() }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.86f))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = onDismiss,
                )
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(Color.White.copy(alpha = 0.14f))
                            .border(0.8.dp, Color.White.copy(alpha = 0.22f), CircleShape)
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.QrCode2,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = L10n.tr("点选要识别的二维码"),
                            style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = Color.White,
                        )
                    }

                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(Color.White.copy(alpha = 0.16f))
                            .clickable(role = Role.Button, onClick = onDismiss)
                            .testTag("screen-qr-multiselect-close"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = L10n.tr("关闭"),
                            tint = Color.White,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }

                BoxWithConstraints(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                ) {
                    val containerW = with(density) { maxWidth.toPx() }.coerceAtLeast(1f)
                    val containerH = with(density) { maxHeight.toPx() }.coerceAtLeast(1f)
                    val imgW = state.viewportBitmap.width.toFloat().coerceAtLeast(1f)
                    val imgH = state.viewportBitmap.height.toFloat().coerceAtLeast(1f)
                    val fitScale = min(containerW / imgW, containerH / imgH)
                    val fitW = (imgW * fitScale).coerceAtLeast(1f)
                    val fitH = (imgH * fitScale).coerceAtLeast(1f)
                    val fitLeft = (containerW - fitW) * 0.5f
                    val fitTop = (containerH - fitH) * 0.5f

                    val fitWDp = with(density) { fitW.toDp() }
                    val fitHDp = with(density) { fitH.toDp() }
                    val fitLeftDp = with(density) { fitLeft.toDp() }
                    val fitTopDp = with(density) { fitTop.toDp() }

                    Image(
                        bitmap = imageBitmap,
                        contentDescription = null,
                        contentScale = ContentScale.FillBounds,
                        modifier = Modifier
                            .offset(x = fitLeftDp, y = fitTopDp)
                            .size(width = fitWDp, height = fitHDp)
                            .clip(RoundedCornerShape(14.dp))
                            .border(0.8.dp, Color.White.copy(alpha = 0.18f), RoundedCornerShape(14.dp))
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                                onClick = {},
                            ),
                    )

                    state.items.forEachIndexed { idx, item ->
                        val box = item.normalizedBox
                        val minTouchPx = with(density) { 44.dp.toPx() }
                        val padPx = with(density) { 12.dp.toPx() }
                        val boxW = max(minTouchPx, box.width * fitW + padPx)
                        val boxH = max(minTouchPx, box.height * fitH + padPx)
                        val leftPx = fitLeft + box.midX * fitW - boxW * 0.5f
                        val topPx = fitTop + box.midY * fitH - boxH * 0.5f

                        Box(
                            modifier = Modifier
                                .offset(
                                    x = with(density) { leftPx.toDp() },
                                    y = with(density) { topPx.toDp() },
                                )
                                .size(
                                    width = with(density) { boxW.toDp() },
                                    height = with(density) { boxH.toDp() },
                                )
                                .clip(RoundedCornerShape(10.dp))
                                .background(Color(0xFF288FFF).copy(alpha = 0.20f))
                                .border(2.4.dp, Color(0xFF40ADFF), RoundedCornerShape(10.dp))
                                .clickable(role = Role.Button) {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onSelect(item)
                                }
                                .testTag("screen-qr-candidate-$idx"),
                        ) {
                            Box(
                                modifier = Modifier
                                    .padding(4.dp)
                                    .size(22.dp)
                                    .clip(CircleShape)
                                    .background(Color(0xFF2585F5)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = "${idx + 1}",
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontFamily = FontFamily.Monospace,
                                        fontWeight = FontWeight.Bold,
                                    ),
                                    color = Color.White,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ScreenQrResultBottomSheet(
    state: ScreenQrResultSheetState,
    onReselect: (() -> Unit)?,
    onFeedback: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var showFallbackHint by remember { mutableStateOf(false) }
    var savingPhoto by remember { mutableStateOf(false) }
    var inlineNotice by remember(state) { mutableStateOf<String?>(null) }

    val displayBitmap = state.selectedItem?.paddedBitmap
        ?: state.fallbackPaddedBitmap
        ?: state.viewportBitmap
    val displayImageBitmap = remember(displayBitmap) { displayBitmap.asImageBitmap() }

    fun emitNotice(msg: String) {
        inlineNotice = msg
        onFeedback(msg)
    }

    OrbisBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = L10n.tr("识别屏幕码"),
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = palette.ink,
                    )
                    if (state.allItems.size > 1 && onReselect != null) {
                        FilterChip(
                            selected = false,
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onReselect()
                            },
                            label = {
                                Text(
                                    text = L10n.tr("重选"),
                                    style = MaterialTheme.typography.labelMedium,
                                )
                            },
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(palette.hairline.copy(alpha = 0.35f))
                        .clickable(role = Role.Button, onClick = onDismiss),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = L10n.tr("关闭"),
                        tint = palette.ink,
                        modifier = Modifier.size(17.dp),
                    )
                }
            }

            Image(
                bitmap = displayImageBitmap,
                contentDescription = null,
                contentScale = ContentScale.Fit,
                filterQuality = FilterQuality.None,
                modifier = Modifier
                    .heightIn(max = 228.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .border(0.75.dp, palette.hairline.copy(alpha = 0.55f), RoundedCornerShape(16.dp)),
            )

            val selected = state.selectedItem
            if (selected != null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 88.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(palette.material.lift)
                        .border(0.7.dp, palette.hairline.copy(alpha = 0.55f), RoundedCornerShape(14.dp))
                        .padding(12.dp)
                        .verticalScroll(rememberScrollState()),
                ) {
                    SelectionContainer {
                        Text(
                            text = selected.payload,
                            style = MaterialTheme.typography.bodyMedium,
                            color = palette.ink,
                        )
                    }
                }
            } else {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = L10n.tr("未检出标准二维码"),
                            style = MaterialTheme.typography.labelLarge,
                            color = palette.muted,
                        )
                        Icon(
                            imageVector = Icons.Rounded.Info,
                            contentDescription = L10n.tr("说明"),
                            tint = palette.muted,
                            modifier = Modifier
                                .size(17.dp)
                                .clickable(role = Role.Button) {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    showFallbackHint = !showFallbackHint
                                },
                        )
                    }
                    AnimatedVisibility(visible = showFallbackHint) {
                        Text(
                            text = L10n.tr("若为小程序码或异形码，可双指放大对准后存相册或分享识别。"),
                            style = MaterialTheme.typography.bodySmall,
                            color = palette.muted,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(horizontal = 8.dp),
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val openable = selected?.openableTarget
                if (openable != null) {
                    ScreenQrActionTile(
                        modifier = Modifier.weight(1f),
                        title = L10n.tr("打开"),
                        icon = Icons.AutoMirrored.Rounded.OpenInNew,
                        emphasized = true,
                        testTag = "screen-qr-action-open",
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            if (!openScreenQrTarget(context, openable)) {
                                emitNotice(L10n.tr("无法打开该链接"))
                            }
                        },
                    )
                }

                ScreenQrActionTile(
                    modifier = Modifier.weight(1f),
                    title = L10n.tr("存相册"),
                    icon = Icons.Rounded.Download,
                    emphasized = openable == null,
                    enabled = !savingPhoto,
                    testTag = "screen-qr-action-save",
                    onClick = {
                        if (!savingPhoto) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            savingPhoto = true
                            scope.launch {
                                val ok = saveScreenQrBitmapToGallery(context, displayBitmap)
                                savingPhoto = false
                                if (ok) {
                                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                    emitNotice(L10n.tr("已保存到相册"))
                                } else {
                                    emitNotice(L10n.tr("保存到相册失败"))
                                }
                            }
                        }
                    },
                )

                ScreenQrActionTile(
                    modifier = Modifier.weight(1f),
                    title = L10n.tr("分享"),
                    icon = Icons.Rounded.Share,
                    emphasized = false,
                    testTag = "screen-qr-action-share",
                    onClick = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        scope.launch {
                            shareScreenQrBitmap(context, displayBitmap)
                        }
                    },
                )

                if (selected != null) {
                    ScreenQrActionTile(
                        modifier = Modifier.weight(1f),
                        title = L10n.tr("复制"),
                        icon = Icons.Rounded.ContentCopy,
                        emphasized = false,
                        testTag = "screen-qr-action-copy",
                        onClick = {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            cm?.setPrimaryClip(ClipData.newPlainText("Orbis QR", selected.payload))
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            emitNotice(L10n.tr("已复制"))
                        },
                    )
                }
            }

            if (!inlineNotice.isNullOrEmpty()) {
                Text(
                    text = inlineNotice.orEmpty(),
                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = palette.accent,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(palette.material.lift)
                        .border(0.6.dp, palette.hairline.copy(alpha = 0.45f), CircleShape)
                        .padding(horizontal = 12.dp, vertical = 5.dp),
                )
            }

            Spacer(modifier = Modifier.size(2.dp))
        }
    }
}

@Composable
private fun ScreenQrActionTile(
    modifier: Modifier = Modifier,
    title: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    emphasized: Boolean,
    enabled: Boolean = true,
    testTag: String,
    onClick: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val bg = if (emphasized) palette.accent else palette.material.lift
    val fg = if (emphasized) palette.onAccent else if (enabled) palette.ink else palette.faint
    val borderCol = if (emphasized) palette.accent.copy(alpha = 0.25f) else palette.hairline.copy(alpha = 0.55f)

    Column(
        modifier = modifier
            .heightIn(min = 56.dp)
            .clip(RoundedCornerShape(13.dp))
            .background(bg)
            .border(0.75.dp, borderCol, RoundedCornerShape(13.dp))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 9.dp)
            .testTag(testTag),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterVertically),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = fg,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = title,
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
            color = fg,
            maxLines = 1,
        )
    }
}

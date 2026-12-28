package com.orbising.orbis

import android.graphics.Bitmap
import android.graphics.Canvas as AndroidCanvas
import android.graphics.ImageFormat
import android.graphics.Paint as AndroidPaint
import android.graphics.Path as AndroidPath
import android.graphics.Rect
import android.graphics.YuvImage
import android.net.Uri
import android.os.SystemClock
import android.util.Base64
import android.util.Size
import androidx.annotation.OptIn
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Cameraswitch
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.FlashOff
import androidx.compose.material.icons.rounded.FlashOn
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Undo
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

// ── 1. Headless Phone Camera Uplink Streamer (CameraX ImageAnalysis -> JPEG Base64) ──

@Composable
internal fun PhoneCameraUplinkEffect(
    enabled: Boolean,
    facing: String,
    onFrame: (dataBase64: String, width: Int, height: Int, rotation: Int, facing: String) -> Unit,
    onError: (String) -> Unit,
) {
    if (!enabled) return
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current

    DisposableEffect(enabled, facing) {
        val executor = Executors.newSingleThreadExecutor()
        val lastFrameMs = AtomicLong(0L)
        val cameraProviderFuture = ProcessCameraProvider.getInstance(context)
        var provider: ProcessCameraProvider? = null
        var disposed = false

        cameraProviderFuture.addListener(
            {
                if (disposed) return@addListener
                try {
                    val cp = cameraProviderFuture.get()
                    provider = cp
                    val selector = if (facing == "front") {
                        CameraSelector.DEFAULT_FRONT_CAMERA
                    } else {
                        CameraSelector.DEFAULT_BACK_CAMERA
                    }
                    @Suppress("DEPRECATION")
                    val analysis = ImageAnalysis.Builder()
                        .setTargetResolution(Size(640, 480))
                        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                        .build()
                    analysis.setAnalyzer(executor) { imageProxy ->
                        try {
                            val now = SystemClock.elapsedRealtime()
                            if (now - lastFrameMs.get() >= 83L) {
                                lastFrameMs.set(now)
                                val jpeg = imageProxyToJpegBytes(imageProxy, quality = 55)
                                if (jpeg != null && jpeg.size <= 140_000) {
                                    val b64 = Base64.encodeToString(jpeg, Base64.NO_WRAP)
                                    onFrame(
                                        b64,
                                        imageProxy.width,
                                        imageProxy.height,
                                        imageProxy.imageInfo.rotationDegrees,
                                        facing,
                                    )
                                }
                            }
                        } catch (_: Throwable) {
                            // Ignore transient frame drop
                        } finally {
                            imageProxy.close()
                        }
                    }
                    cp.unbindAll()
                    cp.bindToLifecycle(lifecycleOwner, selector, analysis)
                } catch (_: Throwable) {
                    onError(L10n.tr("无法启动手机摄像头，请检查相机权限"))
                }
            },
            ContextCompat.getMainExecutor(context),
        )

        onDispose {
            disposed = true
            try {
                provider?.unbindAll()
            } catch (_: Throwable) {
            }
            executor.shutdown()
        }
    }
}

private fun imageProxyToJpegBytes(image: ImageProxy, quality: Int): ByteArray? {
    if (image.format != ImageFormat.YUV_420_888) return null
    val width = image.width
    val height = image.height
    if (width <= 0 || height <= 0) return null
    val nv21 = ByteArray(width * height * 3 / 2)

    val yPlane = image.planes[0]
    val uPlane = image.planes[1]
    val vPlane = image.planes[2]
    val yBuf = yPlane.buffer
    val uBuf = uPlane.buffer
    val vBuf = vPlane.buffer
    val yRowStride = yPlane.rowStride
    val yPixelStride = yPlane.pixelStride
    val vRowStride = vPlane.rowStride
    val vPixelStride = vPlane.pixelStride
    val uRowStride = uPlane.rowStride
    val uPixelStride = uPlane.pixelStride

    // 1. Copy Y plane tightly (strip any rowStride alignment padding)
    var dstPos = 0
    if (yPixelStride == 1 && yRowStride == width) {
        yBuf.position(0)
        yBuf.get(nv21, 0, width * height)
        dstPos = width * height
    } else if (yPixelStride == 1) {
        for (row in 0 until height) {
            yBuf.position(row * yRowStride)
            yBuf.get(nv21, dstPos, width)
            dstPos += width
        }
    } else {
        for (row in 0 until height) {
            val rowStart = row * yRowStride
            for (col in 0 until width) {
                nv21[dstPos++] = yBuf.get(rowStart + col * yPixelStride)
            }
        }
    }

    // 2. Copy interleaved VU chroma plane tightly (NV21 = V then U per 2x2 block)
    val chromaHeight = height / 2
    val chromaWidth = width / 2
    val vLimit = vBuf.limit()
    val uLimit = uBuf.limit()
    for (row in 0 until chromaHeight) {
        val vRowStart = row * vRowStride
        val uRowStart = row * uRowStride
        for (col in 0 until chromaWidth) {
            val vIdx = vRowStart + col * vPixelStride
            val uIdx = uRowStart + col * uPixelStride
            nv21[dstPos++] = if (vIdx < vLimit) vBuf.get(vIdx) else 128.toByte()
            nv21[dstPos++] = if (uIdx < uLimit) uBuf.get(uIdx) else 128.toByte()
        }
    }

    val yuv = YuvImage(nv21, ImageFormat.NV21, width, height, null)
    val out = ByteArrayOutputStream()
    if (!yuv.compressToJpeg(Rect(0, 0, width, height), quality, out)) {
        return null
    }
    return out.toByteArray()
}

// ── 2. Wireless Barcode / QR Scanner -> Computer Cursor Sheet ──

@OptIn(ExperimentalGetImage::class)
@Composable
internal fun PhoneBarcodeScannerSheet(
    onTypeToCursor: (String) -> Unit,
    onCopyToComputerClipboard: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val haptic = LocalHapticFeedback.current

    var torchEnabled by remember { mutableStateOf(false) }
    var autoSend by remember { mutableStateOf(true) }
    var lastScanned by remember { mutableStateOf<String?>(null) }
    var lastSentAt by remember { mutableStateOf(0L) }
    var boundCamera by remember { mutableStateOf<androidx.camera.core.Camera?>(null) }

    PeripheralModalSheet(
        onDismiss = onDismiss,
        title = L10n.tr("扫码输入"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(1.35f)
                    .clip(RoundedCornerShape(16.dp))
                    .background(Color.Black),
            ) {
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        val previewView = PreviewView(ctx)
                        val executor = Executors.newSingleThreadExecutor()
                        val scanner = BarcodeScanning.getClient(
                            BarcodeScannerOptions.Builder()
                                .setBarcodeFormats(Barcode.FORMAT_ALL_FORMATS)
                                .build(),
                        )
                        val providerFuture = ProcessCameraProvider.getInstance(ctx)
                        providerFuture.addListener(
                            {
                                try {
                                    val cp = providerFuture.get()
                                    val preview = Preview.Builder().build().also {
                                        it.surfaceProvider = previewView.surfaceProvider
                                    }
                                    val analysis = ImageAnalysis.Builder()
                                        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                        .build()
                                    analysis.setAnalyzer(executor) { proxy ->
                                        val mediaImage = proxy.image
                                        if (mediaImage != null) {
                                            val input = InputImage.fromMediaImage(
                                                mediaImage,
                                                proxy.imageInfo.rotationDegrees,
                                            )
                                            scanner.process(input)
                                                .addOnSuccessListener { codes ->
                                                    val raw = codes.firstOrNull()?.rawValue?.trim()
                                                    if (!raw.isNullOrEmpty()) {
                                                        val now = SystemClock.elapsedRealtime()
                                                        if (raw != lastScanned || now - lastSentAt > 1800L) {
                                                            lastScanned = raw
                                                            lastSentAt = now
                                                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                                            if (autoSend) {
                                                                onTypeToCursor(raw)
                                                            }
                                                        }
                                                    }
                                                }
                                                .addOnCompleteListener { proxy.close() }
                                        } else {
                                            proxy.close()
                                        }
                                    }
                                    cp.unbindAll()
                                    boundCamera = cp.bindToLifecycle(
                                        lifecycleOwner,
                                        CameraSelector.DEFAULT_BACK_CAMERA,
                                        preview,
                                        analysis,
                                    )
                                } catch (_: Throwable) {
                                }
                            },
                            ContextCompat.getMainExecutor(ctx),
                        )
                        previewView
                    },
                )

                // Viewfinder corner guide
                Box(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .size(width = 210.dp, height = 132.dp)
                        .border(2.dp, palette.accent.copy(alpha = 0.85f), RoundedCornerShape(14.dp)),
                )

                // Torch toggle
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(10.dp)
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(Color.Black.copy(alpha = 0.52f))
                        .clickable {
                            torchEnabled = !torchEnabled
                            boundCamera?.cameraControl?.enableTorch(torchEnabled)
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (torchEnabled) Icons.Rounded.FlashOn else Icons.Rounded.FlashOff,
                        contentDescription = L10n.tr("补光灯"),
                        tint = if (torchEnabled) Color(0xFFFDE047) else Color.White,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = L10n.tr("扫到后自动输入电脑光标"),
                    style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                    color = palette.ink,
                )
                NeumorphSwitch(
                    checked = autoSend,
                    onCheckedChange = { autoSend = it },
                )
            }

            if (!lastScanned.isNullOrBlank()) {
                val scanned = lastScanned.orEmpty()
                NeumorphSurface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    style = NeumorphStyle.Pressed,
                    shadowScale = 0.35f,
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = scanned,
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            color = palette.ink,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 38.dp),
                                shape = RoundedCornerShape(11.dp),
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.35f,
                                onClick = { onTypeToCursor(scanned) },
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                                ) {
                                    Icon(
                                        Icons.Rounded.QrCodeScanner,
                                        contentDescription = null,
                                        tint = palette.accent,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Text(
                                        text = L10n.tr("输入到光标"),
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = palette.ink,
                                    )
                                }
                            }
                            NeumorphSurface(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 38.dp),
                                shape = RoundedCornerShape(11.dp),
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.35f,
                                onClick = { onCopyToComputerClipboard(scanned) },
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                                ) {
                                    Icon(
                                        Icons.Rounded.ContentCopy,
                                        contentDescription = null,
                                        tint = palette.muted,
                                        modifier = Modifier.size(15.dp),
                                    )
                                    Text(
                                        text = L10n.tr("写入电脑剪贴板"),
                                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold),
                                        color = palette.ink,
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

// ── 3. Handwriting Signature Pad -> Transparent PNG Auto-Paste Sheet ──

private data class SignatureStroke(
    val points: List<Offset>,
    val color: Color,
    val widthPx: Float,
)

@Composable
internal fun PhoneSignaturePadSheet(
    onSendSignatureUri: (Uri) -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current

    val inkPalette = remember {
        listOf(
            Color(0xFF141416),
            Color(0xFF1D4ED8),
            Color(0xFFDC2626),
        )
    }
    var selectedInkIndex by remember { mutableIntStateOf(0) }
    val strokes = remember { mutableStateListOf<SignatureStroke>() }
    var activePoints by remember { mutableStateOf<List<Offset>>(emptyList()) }
    var canvasSize by remember { mutableStateOf(IntSize.Zero) }
    var strokeWidthPx by remember { mutableFloatStateOf(7f) }

    PeripheralModalSheet(
        onDismiss = onDismiss,
        title = L10n.tr("手写签名"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(220.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(Color.White)
                    .border(1.dp, palette.hairline.copy(alpha = 0.7f), RoundedCornerShape(16.dp))
                    .onSizeChanged { canvasSize = it }
                    .pointerInput(selectedInkIndex, strokeWidthPx) {
                        detectDragGestures(
                            onDragStart = { start ->
                                activePoints = listOf(start)
                            },
                            onDrag = { change, _ ->
                                change.consume()
                                activePoints = activePoints + change.position
                            },
                            onDragEnd = {
                                if (activePoints.isNotEmpty()) {
                                    strokes.add(
                                        SignatureStroke(
                                            points = activePoints,
                                            color = inkPalette[selectedInkIndex],
                                            widthPx = strokeWidthPx,
                                        ),
                                    )
                                }
                                activePoints = emptyList()
                            },
                            onDragCancel = {
                                activePoints = emptyList()
                            },
                        )
                    },
            ) {
                Canvas(modifier = Modifier.fillMaxSize()) {
                    fun drawSmooth(pts: List<Offset>, color: Color, width: Float) {
                        if (pts.isEmpty()) return
                        if (pts.size == 1) {
                            drawCircle(color = color, radius = width * 0.5f, center = pts[0])
                            return
                        }
                        val path = Path().apply {
                            moveTo(pts[0].x, pts[0].y)
                            for (i in 1 until pts.size) {
                                val prev = pts[i - 1]
                                val cur = pts[i]
                                quadraticTo(prev.x, prev.y, (prev.x + cur.x) * 0.5f, (prev.y + cur.y) * 0.5f)
                            }
                            lineTo(pts.last().x, pts.last().y)
                        }
                        drawPath(
                            path = path,
                            color = color,
                            style = Stroke(width = width, cap = StrokeCap.Round, join = StrokeJoin.Round),
                        )
                    }
                    strokes.forEach { s -> drawSmooth(s.points, s.color, s.widthPx) }
                    if (activePoints.isNotEmpty()) {
                        drawSmooth(activePoints, inkPalette[selectedInkIndex], strokeWidthPx)
                    }
                }

                if (strokes.isEmpty() && activePoints.isEmpty()) {
                    Text(
                        text = L10n.tr("在此手写签名，导出透明底 PNG 直贴电脑"),
                        style = MaterialTheme.typography.bodySmall,
                        color = Color(0xFF9CA3AF),
                        modifier = Modifier.align(Alignment.Center),
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                inkPalette.forEachIndexed { idx, c ->
                    val selected = idx == selectedInkIndex
                    Box(
                        modifier = Modifier
                            .size(28.dp)
                            .clip(CircleShape)
                            .background(c)
                            .border(
                                width = if (selected) 2.5.dp else 1.dp,
                                color = if (selected) palette.accent else palette.hairline,
                                shape = CircleShape,
                            )
                            .clickable {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                selectedInkIndex = idx
                            },
                    )
                }

                Spacer(Modifier.weight(1f))

                NeumorphSurface(
                    shape = RoundedCornerShape(10.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.3f,
                    enabled = strokes.isNotEmpty(),
                    onClick = {
                        if (strokes.isNotEmpty()) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            strokes.removeAt(strokes.lastIndex)
                        }
                    },
                ) {
                    Icon(
                        Icons.Rounded.Undo,
                        contentDescription = L10n.tr("撤销"),
                        tint = if (strokes.isNotEmpty()) palette.ink else palette.faint,
                        modifier = Modifier
                            .padding(horizontal = 10.dp, vertical = 7.dp)
                            .size(18.dp),
                    )
                }

                NeumorphSurface(
                    shape = RoundedCornerShape(10.dp),
                    style = NeumorphStyle.Raised,
                    shadowScale = 0.3f,
                    enabled = strokes.isNotEmpty(),
                    onClick = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        strokes.clear()
                    },
                ) {
                    Icon(
                        Icons.Rounded.DeleteOutline,
                        contentDescription = L10n.tr("清空"),
                        tint = if (strokes.isNotEmpty()) palette.ink else palette.faint,
                        modifier = Modifier
                            .padding(horizontal = 10.dp, vertical = 7.dp)
                            .size(18.dp),
                    )
                }
            }

            NeumorphSurface(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 44.dp),
                shape = RoundedCornerShape(14.dp),
                style = NeumorphStyle.Raised,
                shadowScale = 0.4f,
                enabled = strokes.isNotEmpty(),
                onClick = {
                    val file = exportSignatureTransparentPng(
                        cacheDir = context.cacheDir,
                        strokes = strokes.toList(),
                        canvasWidth = canvasSize.width.coerceAtLeast(320),
                        canvasHeight = canvasSize.height.coerceAtLeast(200),
                    )
                    if (file != null) {
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        onSendSignatureUri(Uri.fromFile(file))
                        onDismiss()
                    }
                },
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                ) {
                    Icon(
                        Icons.Rounded.Check,
                        contentDescription = null,
                        tint = if (strokes.isNotEmpty()) palette.accent else palette.faint,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = L10n.tr("发送并粘贴到电脑"),
                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = if (strokes.isNotEmpty()) palette.ink else palette.faint,
                    )
                }
            }
        }
    }
}

private fun exportSignatureTransparentPng(
    cacheDir: File,
    strokes: List<SignatureStroke>,
    canvasWidth: Int,
    canvasHeight: Int,
): File? {
    if (strokes.isEmpty()) return null
    var minX = Float.MAX_VALUE
    var minY = Float.MAX_VALUE
    var maxX = Float.MIN_VALUE
    var maxY = Float.MIN_VALUE
    for (s in strokes) {
        for (p in s.points) {
            if (p.x < minX) minX = p.x
            if (p.y < minY) minY = p.y
            if (p.x > maxX) maxX = p.x
            if (p.y > maxY) maxY = p.y
        }
    }
    if (minX > maxX || minY > maxY) return null

    val pad = 28f
    val cropLeft = (minX - pad).coerceAtLeast(0f)
    val cropTop = (minY - pad).coerceAtLeast(0f)
    val cropRight = (maxX + pad).coerceAtMost(canvasWidth.toFloat())
    val cropBottom = (maxY + pad).coerceAtMost(canvasHeight.toFloat())
    val outW = ((cropRight - cropLeft) * 2f).toInt().coerceIn(64, 2048)
    val outH = ((cropBottom - cropTop) * 2f).toInt().coerceIn(64, 2048)

    val bitmap = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
    val canvas = AndroidCanvas(bitmap)
    canvas.scale(2f, 2f)
    canvas.translate(-cropLeft, -cropTop)

    val paint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
        style = AndroidPaint.Style.STROKE
        strokeCap = AndroidPaint.Cap.ROUND
        strokeJoin = AndroidPaint.Join.ROUND
    }
    for (s in strokes) {
        paint.color = s.color.toArgb()
        paint.strokeWidth = s.widthPx
        if (s.points.size == 1) {
            paint.style = AndroidPaint.Style.FILL
            canvas.drawCircle(s.points[0].x, s.points[0].y, s.widthPx * 0.5f, paint)
            paint.style = AndroidPaint.Style.STROKE
        } else if (s.points.size > 1) {
            val path = AndroidPath().apply {
                moveTo(s.points[0].x, s.points[0].y)
                for (i in 1 until s.points.size) {
                    val prev = s.points[i - 1]
                    val cur = s.points[i]
                    quadTo(prev.x, prev.y, (prev.x + cur.x) * 0.5f, (prev.y + cur.y) * 0.5f)
                }
                lineTo(s.points.last().x, s.points.last().y)
            }
            canvas.drawPath(path, paint)
        }
    }

    val outFile = File(cacheDir, "orbis-signature-${System.currentTimeMillis()}.png")
    return try {
        FileOutputStream(outFile).use { fos ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, fos)
        }
        outFile
    } catch (_: Throwable) {
        null
    } finally {
        bitmap.recycle()
    }
}

@kotlin.OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PeripheralModalSheet(
    onDismiss: () -> Unit,
    title: String,
    content: @Composable () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    OrbisBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                    color = palette.ink,
                )
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(palette.hairline.copy(alpha = 0.35f))
                        .clickable(onClick = onDismiss),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = L10n.tr("关闭"),
                        tint = palette.muted,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            content()
        }
    }
}


package com.orbising.orbis

import android.widget.FrameLayout
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.graphics.pdf.PdfRenderer
import android.media.ExifInterface
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaPlayer
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.view.Surface
import android.view.TextureView
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.input.pointer.pointerInput
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.roundToInt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** FILE-PREVIEW-02: both entry points share a decoder, not a transfer or a WebView. */
internal sealed interface NativeReaderSource {
    data class Snapshot(val bytes: ByteArray) : NativeReaderSource
    data class Download(val uri: Uri, val sha256: String?) : NativeReaderSource
}

internal sealed interface ReaderContent {
    data class Image(val raster: Bitmap) : ReaderContent
    data class Pdf(val file: File, val pageCount: Int, val first: Bitmap) : ReaderContent
    data class Text(val text: String, val truncated: Boolean) : ReaderContent
    data class Video(val file: File, val width: Int, val height: Int) : ReaderContent
}

internal object NativeFileReaderWorker {
    private val decoder = Mutex()
    private var sweptTemporaryFiles = false
    private val deletion = Executors.newSingleThreadExecutor { task -> Thread(task, "file-preview-cleanup").apply { isDaemon = true } }

    fun release(file: File) { deletion.execute { file.delete() } }

    suspend fun read(context: Context, source: NativeReaderSource, format: FilePreviewFormat, fullScreen: Boolean): ReaderContent {
        var temporary: File? = null
        try {
            val content = withContext(Dispatchers.IO) {
                decoder.withLock {
                    ensureActive()
                    check(!format.web)
                    val bytes = when (source) {
                        is NativeReaderSource.Snapshot -> source.bytes
                        is NativeReaderSource.Download -> {
                            val snapshot = checkNotNull(context.contentResolver.openInputStream(source.uri)).use { it.readPreview(format.budget) }
                            source.sha256?.let { expected ->
                                check(MessageDigest.getInstance("SHA-256").digest(snapshot).joinToString("") { "%02x".format(it) } == expected)
                            }
                            snapshot
                        }
                    }
                    check(bytes.size in 1..format.budget && format.matches(bytes))
                    ensureActive()
                    val edge = if (fullScreen) 2048 else 640
                    fun snapshot(suffix: String): File {
                        if (!sweptTemporaryFiles) {
                            sweptTemporaryFiles = true
                            context.cacheDir.listFiles { file -> file.name.startsWith("orbis-preview-") && file.extension in setOf("pdf", "mp4") }
                                ?.forEach { it.delete() }
                        }
                        return File.createTempFile("orbis-preview-", suffix, context.cacheDir).also {
                            temporary = it
                            it.writeBytes(bytes)
                        }
                    }
                    when (format) {
                        FilePreviewFormat.JPEG, FilePreviewFormat.PNG -> ReaderContent.Image(decodeImage(bytes, format, edge))
                        FilePreviewFormat.PDF -> {
                            val file = snapshot(".pdf")
                            pdf(file) { renderer ->
                                check(renderer.pageCount in 1..100)
                                ReaderContent.Pdf(file, renderer.pageCount, render(renderer, 0, edge))
                            }
                        }
                        FilePreviewFormat.TEXT, FilePreviewFormat.MARKDOWN -> {
                            val raw = bytes.toString(Charsets.UTF_8).replace("\r\n", "\n").replace('\r', '\n')
                            val limit = if (fullScreen) 16_384 else 4096
                            val end = raw.offsetByCodePoints(0, minOf(limit, raw.codePointCount(0, raw.length)))
                            val text = raw.take(end).lineSequence().take(250).joinToString("\n")
                            ReaderContent.Text(text, text.length < raw.length)
                        }
                        FilePreviewFormat.MP4 -> {
                            check(fullScreen)
                            val file = snapshot(".mp4")
                            val (width, height) = videoDimensions(file)
                            ReaderContent.Video(file, width, height)
                        }
                        else -> error("unsupported")
                    }
                }
            }
            temporary = null // The reader owns the resulting file (also on background/close).
            return content
        } finally { temporary?.let(::release) }
    }

    private fun decodeImage(bytes: ByteArray, format: FilePreviewFormat, edge: Int): Bitmap {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        val width = options.outWidth
        val height = options.outHeight
        check(width in 1..8192 && height in 1..8192 && width.toLong() * height <= 16_000_000)
        options.inJustDecodeBounds = false
        options.inSampleSize = 1
        while ((max(width, height) + options.inSampleSize - 1) / options.inSampleSize > edge) options.inSampleSize *= 2
        val decoded = checkNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options))
        if (format != FilePreviewFormat.JPEG) return decoded
        val orientation = runCatching {
            ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
        }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
        val matrix = Matrix().apply {
            when (orientation) {
                ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> setScale(-1f, 1f)
                ExifInterface.ORIENTATION_FLIP_VERTICAL -> setScale(1f, -1f)
                ExifInterface.ORIENTATION_ROTATE_90 -> setRotate(90f)
                ExifInterface.ORIENTATION_ROTATE_180 -> setRotate(180f)
                ExifInterface.ORIENTATION_ROTATE_270 -> setRotate(270f)
                ExifInterface.ORIENTATION_TRANSPOSE -> { setScale(-1f, 1f); postRotate(270f) }
                ExifInterface.ORIENTATION_TRANSVERSE -> { setScale(-1f, 1f); postRotate(90f) }
            }
        }
        if (matrix.isIdentity) return decoded
        return Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true).also { if (it !== decoded) decoded.recycle() }
    }

    private fun videoDimensions(file: File): Pair<Int, Int> {
        val extractor = MediaExtractor()
        try {
            file.inputStream().use { extractor.setDataSource(it.fd, 0, file.length()) }
            check(extractor.trackCount in 1..16)
            var video: Pair<Int, Int>? = null
            for (i in 0 until extractor.trackCount) {
                val track = extractor.getTrackFormat(i)
                val mime = track.getString(MediaFormat.KEY_MIME).orEmpty()
                if (!mime.startsWith("video/") && !mime.startsWith("audio/")) continue
                check(track.getLong(MediaFormat.KEY_DURATION) in 1..180_000_000L)
                if (mime.startsWith("video/")) {
                    val width = track.getInteger(MediaFormat.KEY_WIDTH)
                    val height = track.getInteger(MediaFormat.KEY_HEIGHT)
                    check(width in 1..1920 && height in 1..1920 && width * height <= 1920 * 1080)
                    val rotated = track.containsKey(MediaFormat.KEY_ROTATION) && track.getInteger(MediaFormat.KEY_ROTATION) % 180 != 0
                    video = video ?: if (rotated) height to width else width to height
                }
            }
            return checkNotNull(video)
        } finally { extractor.release() }
    }

    private fun <T> pdf(file: File, block: (PdfRenderer) -> T): T {
        val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        val renderer = try { PdfRenderer(fd) } catch (error: Exception) { fd.close(); throw error }
        return renderer.use(block)
    }

    suspend fun pdfPage(file: File, page: Int): Bitmap = withContext(Dispatchers.IO) {
        decoder.withLock { ensureActive(); pdf(file) { render(it, page, 2048) } }
    }

    private fun render(renderer: PdfRenderer, page: Int, edge: Int): Bitmap = renderer.openPage(page).use { opened ->
        check(opened.width > 0 && opened.height > 0)
        val scale = edge.toDouble() / max(opened.width, opened.height)
        val bitmap = Bitmap.createBitmap((opened.width * scale).roundToInt().coerceAtLeast(1),
            (opened.height * scale).roundToInt().coerceAtLeast(1), Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.WHITE)
        opened.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
        bitmap
    }

    private fun InputStream.readPreview(limit: Int): ByteArray {
        val output = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val count = read(buffer, 0, minOf(buffer.size, limit + 1 - output.size()))
            if (count < 0) break
            check(count > 0 && output.size() + count <= limit)
            output.write(buffer, 0, count)
        }
        return output.toByteArray()
    }
}

@Composable
internal fun NativeFileReader(source: NativeReaderSource, format: FilePreviewFormat, fullScreen: Boolean,
    modifier: Modifier = Modifier, onFailure: () -> Unit = {}) {
    val context = LocalContext.current.applicationContext
    var content by remember(source, format, fullScreen) { mutableStateOf<ReaderContent?>(null) }
    var failed by remember(source, format, fullScreen) { mutableStateOf(false) }
    val fail = { failed = true; content = null; onFailure() }
    LaunchedEffect(source, format, fullScreen) {
        val result = try { NativeFileReaderWorker.read(context, source, format, fullScreen) }
        catch (_: Exception) { ensureActive(); fail(); return@LaunchedEffect }
        val file = when (result) {
            is ReaderContent.Pdf -> result.file
            is ReaderContent.Video -> result.file
            else -> null
        }
        try {
            ensureActive()
            content = result
            if (file != null) awaitCancellation()
        } finally { file?.let(NativeFileReaderWorker::release) }
    }
    val current = content
    Box(modifier, contentAlignment = Alignment.Center) {
        when (current) {
            is ReaderContent.Image -> PreviewRaster(current.raster, fullScreen)
            is ReaderContent.Pdf -> if (fullScreen) PDFBrowser(current) else PreviewRaster(current.first, false)
            is ReaderContent.Text -> {
                val body: @Composable () -> Unit = {
                    Column(Modifier.fillMaxSize().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (format == FilePreviewFormat.MARKDOWN) {
                            MarkdownText(current.text) {}
                        } else {
                            Text(current.text, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
                                maxLines = if (fullScreen) Int.MAX_VALUE else 14)
                        }
                        if (fullScreen && current.truncated) Text(L10n.tr("内容已截断"), style = MaterialTheme.typography.labelSmall)
                    }
                }
                if (fullScreen) {
                    Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                        if (format == FilePreviewFormat.MARKDOWN) body()
                        else SelectionContainer { body() }
                    }
                } else body()
            }
            is ReaderContent.Video -> LocalVideoReader(current, fail)
            null -> if (failed) Text(L10n.tr("此文件无法预览")) else CircularProgressIndicator()
        }
    }
}

/**
 * FILE-PREVIEW-05: the card keeps an inset thumbnail; full screen fills the reader, pinches up to 4x and double-tap
 * toggles 2.5x at the tapped point. Panning is clamped to the image, and a single-finger drag at 1x stays with page back.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun PreviewRaster(bitmap: Bitmap, fullScreen: Boolean) {
    var scale by remember(bitmap) { mutableFloatStateOf(1f) }
    var pan by remember(bitmap) { mutableStateOf(Offset.Zero) }
    var viewport by remember { mutableStateOf(IntSize.Zero) }
    val zoomJob = remember(bitmap) { arrayOfNulls<Job>(1) }
    val scope = rememberCoroutineScope()
    fun bounded(value: Offset, at: Float): Offset {
        val horizontal = viewport.width * (at - 1f) / 2f
        val vertical = viewport.height * (at - 1f) / 2f
        return Offset(value.x.coerceIn(-horizontal, horizontal), value.y.coerceIn(-vertical, vertical))
    }
    val transform = rememberTransformableState { zoom, change, _ ->
        zoomJob[0]?.cancel()
        scale = (scale * zoom).coerceIn(1f, 4f)
        pan = bounded(pan + change, scale)
    }
    Box(Modifier.fillMaxSize().clipToBounds().then(if (fullScreen) Modifier else Modifier.padding(8.dp)).onSizeChanged { viewport = it }
        .then(if (fullScreen) Modifier.transformable(transform, canPan = { scale > 1f }).pointerInput(bitmap) {
            detectTapGestures(onDoubleTap = { tap ->
                val fromScale = scale; val fromPan = pan
                val toScale = if (scale > 1.01f) 1f else 2.5f
                val focus = tap - Offset(viewport.width / 2f, viewport.height / 2f)
                val toPan = bounded(focus - (focus - pan) * (toScale / scale), toScale)
                zoomJob[0]?.cancel()
                zoomJob[0] = scope.launch {
                    animate(0f, 1f, animationSpec = tween(InteractionMotion.duration(InteractionMotion.Selection), easing = InteractionMotion.GlyphEase)) { t, _ ->
                        scale = fromScale + (toScale - fromScale) * t
                        pan = fromPan + (toPan - fromPan) * t
                    }
                }
            })
        } else Modifier)) {
        Image(remember(bitmap) { bitmap.asImageBitmap() }, null, Modifier.fillMaxSize().graphicsLayer {
            scaleX = scale; scaleY = scale; translationX = pan.x; translationY = pan.y
        }.testTag("native-file-raster"))
    }
}

@Composable
private fun PDFBrowser(pdf: ReaderContent.Pdf) {
    var page by remember(pdf.file) { mutableIntStateOf(0) }
    var other by remember(pdf.file) { mutableStateOf<Pair<Int, Bitmap>?>(null) }
    var failedPage by remember(pdf.file) { mutableIntStateOf(-1) }
    LaunchedEffect(pdf.file, page) {
        val target = page
        other = null; failedPage = -1
        if (target != 0) {
            try { other = target to NativeFileReaderWorker.pdfPage(pdf.file, target) }
            catch (_: Exception) { ensureActive(); failedPage = target }
        }
    }
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
            val image = if (page == 0) pdf.first else other?.takeIf { it.first == page }?.second
            if (image != null) key(page) { PreviewRaster(image, true) }
            else if (failedPage == page) Text(L10n.tr("此文件无法预览")) else CircularProgressIndicator()
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            NeumorphTextButton(L10n.tr("上一页"), onClick = { page-- }, enabled = page > 0)
            Text("${page + 1} / ${pdf.pageCount}", style = MaterialTheme.typography.labelMedium)
            NeumorphTextButton(L10n.tr("下一页"), onClick = { page++ }, enabled = page < pdf.pageCount - 1)
        }
    }
}

private data class Playback(val position: Int = 0, val duration: Int = 0, val playing: Boolean = false)

/** MediaPlayer and its local file descriptor belong to one Looper, never the Compose/UI thread. */
private class LocalPlayback(private val file: File, private val update: (Playback) -> Unit, private val failed: () -> Unit) : TextureView.SurfaceTextureListener {
    private val thread = HandlerThread("orbis-local-video").apply { start() }
    private val worker = Handler(thread.looper)
    private val main = Handler(Looper.getMainLooper())
    private var player: MediaPlayer? = null // worker-only
    private var ready = false
    private var generation = 0 // main-only
    @Volatile private var closed = false
    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, width: Int, height: Int) {
        val surface = Surface(texture)
        val token = ++generation
        worker.post {
            try {
                if (closed) return@post
                releasePlayer()
                val next = MediaPlayer().also { player = it }
                next.setSurface(surface)
                next.setOnPreparedListener { ready = true; report(token) }
                next.setOnCompletionListener { report(token) }
                next.setOnErrorListener { _, _, _ -> main.post { if (!closed && generation == token) failed() }; true }
                file.inputStream().use { next.setDataSource(it.fd, 0, file.length()) }
                next.prepareAsync()
            } catch (_: Exception) { releasePlayer(); main.post { if (!closed && generation == token) failed() } }
            finally { surface.release() }
        }
    }
    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, width: Int, height: Int) = Unit
    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) = Unit
    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
        generation++
        worker.post { releasePlayer() }
        return true
    }
    private fun releasePlayer() { ready = false; player?.release(); player = null }
    private fun report(token: Int) {
        val current = player ?: return
        if (!ready) return
        val state = runCatching { Playback(current.currentPosition, current.duration, current.isPlaying) }.getOrNull() ?: return
        main.post { if (!closed && generation == token) update(state) }
    }
    fun poll() { val token = generation; worker.post { report(token) } }
    fun toggle() {
        val token = generation
        worker.post { if (ready) runCatching { player?.let { if (it.isPlaying) it.pause() else it.start() }; report(token) } }
    }
    fun seek(position: Int) {
        val token = generation
        worker.post { if (ready) runCatching { player?.seekTo(position); report(token) } }
    }
    fun close() {
        closed = true
        worker.post { try { releasePlayer() } finally { thread.quitSafely() } }
    }
}

@Composable
private fun LocalVideoReader(video: ReaderContent.Video, failed: () -> Unit) {
    var playback by remember(video.file) { mutableStateOf(Playback()) }
    var scrub by remember(video.file) { mutableFloatStateOf(-1f) }
    var controller by remember(video.file) { mutableStateOf<LocalPlayback?>(null) }
    DisposableEffect(video.file) {
        val playbackOwner = LocalPlayback(video.file, { playback = it }, failed)
        controller = playbackOwner
        onDispose { playbackOwner.close() }
    }
    val owner = controller
    LaunchedEffect(owner) { if (owner != null) while (true) { owner.poll(); delay(300) } }
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
        Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
            if (owner != null) AndroidView(factory = { TextureView(it).apply { surfaceTextureListener = owner } },
                modifier = Modifier.aspectRatio(video.width.toFloat() / video.height).testTag("native-local-video"))
        }
        Slider(value = if (scrub >= 0f) scrub else playback.position.toFloat().coerceIn(0f, max(1, playback.duration).toFloat()),
            onValueChange = { scrub = it }, onValueChangeFinished = { if (scrub >= 0f) owner?.seek(scrub.toInt()); scrub = -1f },
            valueRange = 0f..max(1, playback.duration).toFloat(), enabled = playback.duration > 0,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp))
        NeumorphTextButton(if (playback.playing) L10n.tr("暂停") else L10n.tr("播放"), onClick = { owner?.toggle() },
            enabled = playback.duration > 0, modifier = Modifier.testTag("file-preview-play"))
    }
}

/** A composer can read its picker grant, never a remote path or another Host's upload. */
internal fun UploadTask.previewFormat(owner: ChatPresentationIdentity): FilePreviewFormat? {
    if (hostId == null || hostId != owner.host || runtimeId != owner.runtime ||
        !sourceUri.startsWith("content://") || sha256.length != 64) return null
    return FilePreviewFormat.fromName(displayName)?.takeIf { size in 1L..it.budget.toLong() }
}

@Composable
internal fun AttachmentReaderHost(owner: ChatPresentationIdentity, attached: List<UploadTask>,
                                 content: @Composable (open: (String) -> Unit) -> Unit) {
    var openId by remember(owner) { mutableStateOf<String?>(null) }
    val task = attached.firstOrNull { it.taskId == openId }
    val kind = task?.previewFormat(owner)
    LaunchedEffect(kind) { if (kind == null) openId = null }
    OrbisPageHost(open = kind != null, contentKey = task?.taskId, onBack = { openId = null }, underlay = {
        content { openId = it }
    }) {
        if (task != null && kind != null) FilePreviewPage(task.displayName, onBack = { openId = null }) {
            val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
            if (LocalPageActive.current && lifecycle.isAtLeast(Lifecycle.State.STARTED)) {
                val uri = Uri.parse(task.sourceUri)
                val modifier = Modifier.fillMaxSize().testTag("attachment-local-reader")
                if (kind.web) DownloadedWebPage(uri, kind, task.sha256, modifier)
                else NativeFileReader(NativeReaderSource.Download(uri, task.sha256), kind, true, modifier)
            }
        }
    }
}

@Composable
internal fun DownloadedFileReaderHost(state: RemoteState, content: @Composable (open: (String) -> Unit) -> Unit) {
    var openStack by remember(state.hostId) { mutableStateOf<List<String>>(emptyList()) }
    val validStack = remember(openStack, state.downloads) {
        openStack.filter { id ->
            val dl = state.downloads[id]
            dl != null && dl.status == "completed" && dl.savedLocation != null
        }
    }
    LaunchedEffect(validStack, openStack) {
        if (validStack != openStack) openStack = validStack
    }
    val task = validStack.lastOrNull()?.let { state.downloads[it] }
    val popBack: () -> Unit = {
        openStack = if (validStack.size > 1) validStack.dropLast(1) else emptyList()
    }
    OrbisPageHost(open = task != null, contentKey = task?.taskId, onBack = popBack, underlay = {
        content { id ->
            val target = state.downloads[id]
            if (target != null && target.status == "completed" && target.savedLocation != null) {
                openStack = listOf(id)
            }
        }
    }) {
        task?.let { current ->
            DownloadedFileReaderPage(
                task = current,
                onBack = popBack,
                downloads = state.downloads,
                onOpenRelatedDownload = { relatedId ->
                    val target = state.downloads[relatedId]
                    if (target != null && target.status == "completed" && target.savedLocation != null &&
                        relatedId != validStack.lastOrNull()
                    ) {
                        openStack = (validStack + relatedId).takeLast(32)
                    }
                },
            )
        }
    }
}

/** Only completed local store records can supply this input. MediaStore and legacy files share a content URI. */
internal suspend fun ownedDownloadUri(context: Context, task: ArtifactDownload, shareOriginal: Boolean = false): Uri? = withContext(Dispatchers.IO) {
    if (task.status != "completed") return@withContext null
    val location = task.savedLocation ?: return@withContext null
    runCatching {
        val uri = if (location.startsWith("content://")) {
            Uri.parse(location).also {
                val parts = it.pathSegments
                check(it.authority == "media" && it.query == null && parts.size == 3 && parts[1] == "downloads" &&
                    parts[2].toLongOrNull()?.let { id -> id >= 0 } == true)
            }
        } else {
            val file = File(location)
            val roots = listOfNotNull(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), File(context.filesDir, Environment.DIRECTORY_DOWNLOADS))
            check(file.isFile && roots.any { file.canonicalFile.parentFile == it.canonicalFile })
            file.setLastModified(System.currentTimeMillis())
            val authority = "${context.packageName}.downloaded-files"
            if (shareOriginal) {
                FileProvider.getUriForFile(context, authority, file, safeShareFilename(task.artifact?.fileName ?: task.displayName))
            } else FileProvider.getUriForFile(context, authority, file)
        }
        checkNotNull(context.contentResolver.openFileDescriptor(uri, "r")).use { descriptor ->
            val size = task.artifact?.size
            if (shareOriginal && size != null && descriptor.statSize >= 0) check(descriptor.statSize == size)
        }
        uri
    }.getOrNull()
}

@Composable
private fun DownloadedShareExportAction(
    hasDependencies: Boolean,
    isHtmlDoc: Boolean,
    active: Boolean,
    exportBusy: Boolean,
    onShareOriginal: () -> Unit,
    onExportStandaloneHtml: () -> Unit,
    onExportZip: () -> Unit,
) {
    if (!hasDependencies) {
        NeumorphIconButton(
            onClick = onShareOriginal,
            icon = Icons.Outlined.Share,
            contentDescription = L10n.tr("分享"),
            compact = true,
            enabled = active,
        )
        return
    }
    var menuOpen by remember { mutableStateOf(false) }
    Box {
        NeumorphIconButton(
            onClick = { menuOpen = true },
            icon = Icons.Outlined.Share,
            contentDescription = L10n.tr("分享与导出"),
            compact = true,
            enabled = active && !exportBusy,
            modifier = Modifier.testTag("download-share-export-menu"),
        )
        NeumorphMenu(
            expanded = menuOpen,
            onDismissRequest = { menuOpen = false },
        ) {
            if (isHtmlDoc) {
                NeumorphMenuItem(
                    text = { Text(L10n.tr("导出单文件 HTML")) },
                    modifier = Modifier.testTag("download-export-standalone-html"),
                    enabled = !exportBusy,
                    onClick = {
                        menuOpen = false
                        onExportStandaloneHtml()
                    },
                )
            }
            NeumorphMenuItem(
                text = { Text(L10n.tr("打包分享 (.zip)")) },
                modifier = Modifier.testTag("download-export-zip"),
                enabled = !exportBusy,
                onClick = {
                    menuOpen = false
                    onExportZip()
                },
            )
            NeumorphMenuItem(
                text = { Text(L10n.tr("仅分享原文件")) },
                modifier = Modifier.testTag("download-share-original"),
                enabled = !exportBusy,
                onClick = {
                    menuOpen = false
                    onShareOriginal()
                },
            )
        }
    }
}

@Composable
internal fun DownloadedFileReaderPage(
    task: ArtifactDownload,
    onBack: () -> Unit,
    downloads: Map<String, ArtifactDownload> = emptyMap(),
    onOpenRelatedDownload: (String) -> Unit = {},
) {
    val context = LocalContext.current
    val appContext = context.applicationContext
    val scope = rememberCoroutineScope()
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val active = LocalPageActive.current && lifecycle.isAtLeast(Lifecycle.State.STARTED)
    var uri by remember(task.taskId) { mutableStateOf<Uri?>(null) }
    var checked by remember(task.taskId) { mutableStateOf(false) }
    var cannotOpen by remember(task.taskId) { mutableStateOf(false) }
    var downloadedDeps by remember(task.taskId) { mutableStateOf<List<ArtifactDownload>>(emptyList()) }
    var exportBusy by remember(task.taskId) { mutableStateOf(false) }
    var transientNotice by remember(task.taskId) { mutableStateOf<String?>(null) }
    var noticeNonce by remember(task.taskId) { mutableIntStateOf(0) }

    fun showNotice(message: String) {
        transientNotice = message
        noticeNonce++
    }

    LaunchedEffect(noticeNonce) {
        if (transientNotice != null) {
            delay(2400)
            transientNotice = null
        }
    }

    DisposableEffect(task.taskId) {
        previewingDownloads.add(task.taskId)
        onDispose { previewingDownloads.remove(task.taskId) }
    }
    LaunchedEffect(task.taskId, task.savedLocation) {
        uri = ownedDownloadUri(context, task)
        checked = true
    }

    val local = uri
    val effectiveName = task.artifact?.fileName ?: task.displayName
    val kind = FilePreviewFormat.fromName(effectiveName)
        ?: if (effectiveName.lowercase(Locale.ROOT).endsWith(".markdown")) FilePreviewFormat.MARKDOWN else null
    val format = kind?.takeUnless { it.web }
    val isHtmlDoc = kind == FilePreviewFormat.HTML
    val isMarkdownDoc = kind == FilePreviewFormat.MARKDOWN
    val taskSourcePath = task.sourcePath?.takeIf { it.isNotBlank() } ?: task.artifact?.path?.takeIf { it.isNotBlank() }
    val taskSha256 = task.artifact?.sha256?.takeIf { it.isNotBlank() }

    LaunchedEffect(task.taskId, local, taskSourcePath, downloads, isHtmlDoc, isMarkdownDoc) {
        if (local == null || taskSourcePath == null || (!isHtmlDoc && !isMarkdownDoc) || downloads.isEmpty()) {
            downloadedDeps = emptyList()
            return@LaunchedEffect
        }
        downloadedDeps = withContext(Dispatchers.IO) {
            val mainBytes = readVerifiedDownloadBytesBlocking(appContext, task) ?: return@withContext emptyList()
            if (mainBytes.any { it == 0.toByte() }) return@withContext emptyList()
            val mainText = mainBytes.toString(Charsets.UTF_8)
            collectOfflineDownloadedDependencies(
                mainTask = task,
                mainText = mainText,
                isMarkdown = isMarkdownDoc,
                downloads = downloads.values,
                readText = { depTask ->
                    val depBytes = readVerifiedDownloadBytesBlocking(appContext, depTask, maxBytes = 1024 * 1024)
                    depBytes?.takeIf { it.none { b -> b == 0.toByte() } }?.toString(Charsets.UTF_8)
                },
            )
        }
    }

    val offlineMarkdownCtx = remember(task.taskId, taskSourcePath, task.hostId, downloads, isMarkdownDoc) {
        if (!isMarkdownDoc || taskSourcePath == null) return@remember null
        val downloadedPaths = downloads.values
            .filter {
                it.status == "completed" &&
                    !it.savedLocation.isNullOrBlank() &&
                    (task.hostId == null || it.hostId == null || it.hostId == task.hostId)
            }
            .mapNotNull { it.sourcePath?.takeIf(String::isNotBlank) ?: it.artifact?.path?.takeIf(String::isNotBlank) }
            .toSet()
        WorkspaceMarkdownContext(
            baseFilePath = taskSourcePath,
            fetchResource = { resolvedPath, onResult ->
                val match = findMatchingOfflineDownload(resolvedPath, task.hostId, downloads.values)
                if (match == null) {
                    onResult(SharedWorkspaceResourceFetchResult.Error(null))
                } else {
                    val replied = AtomicBoolean(false)
                    scope.launch(Dispatchers.IO) {
                        val bytes = readVerifiedDownloadBytes(appContext, match)
                        val result = if (bytes != null) {
                            val mime = match.artifact?.mimeType?.takeIf { it.isNotBlank() && it != "application/octet-stream" }
                                ?: inferSharedWorkspaceMimeType(match.sourcePath ?: match.displayName)
                            SharedWorkspaceResourceFetchResult.Loaded(bytes, mime)
                        } else {
                            SharedWorkspaceResourceFetchResult.Error(null)
                        }
                        if (replied.compareAndSet(false, true)) onResult(result)
                    }.invokeOnCompletion {
                        if (replied.compareAndSet(false, true)) onResult(SharedWorkspaceResourceFetchResult.Error(null))
                    }
                }
            },
            onOpenLink = { resolvedPath ->
                val match = findMatchingOfflineDownload(resolvedPath, task.hostId, downloads.values)
                if (match != null) {
                    onOpenRelatedDownload(match.taskId)
                } else {
                    showNotice(L10n.tr("未下载此关联文件"))
                }
            },
            downloadedPaths = downloadedPaths,
        )
    }

    // FILE-PREVIEW-05: handing the original to another App is a header action beside Share, not a footer button.
    FilePreviewPage(task.displayName, onBack = onBack, actions = {
        if (local != null) {
            NeumorphIconButton(onClick = { cannotOpen = !handOffDownload(context, local, task, share = false) },
                icon = Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = L10n.tr("用其他 App 打开"), compact = true,
                enabled = active, modifier = Modifier.testTag("download-open-with"))
            DownloadedShareExportAction(
                hasDependencies = downloadedDeps.isNotEmpty(),
                isHtmlDoc = isHtmlDoc,
                active = active,
                exportBusy = exportBusy,
                onShareOriginal = { cannotOpen = !handOffDownload(context, local, task, share = true) },
                onExportStandaloneHtml = {
                    if (exportBusy) return@DownloadedShareExportAction
                    exportBusy = true
                    scope.launch {
                        try {
                            val exported = buildOfflineStandaloneHtmlExport(appContext, task, downloads.values)
                            if (exported != null && shareExportedFile(context, exported.second, exported.first, "text/html")) {
                                cannotOpen = false
                            } else {
                                showNotice(L10n.tr("导出失败，请重试"))
                            }
                        } finally {
                            exportBusy = false
                        }
                    }
                },
                onExportZip = {
                    if (exportBusy) return@DownloadedShareExportAction
                    exportBusy = true
                    scope.launch {
                        try {
                            val exported = buildOfflineZipExport(appContext, task, downloadedDeps)
                            if (exported != null && shareExportedFile(context, exported.second, exported.first, "application/zip")) {
                                cannotOpen = false
                            } else {
                                showNotice(L10n.tr("导出失败，请重试"))
                            }
                        } finally {
                            exportBusy = false
                        }
                    }
                },
            )
        }
    }) {
        Box(Modifier.fillMaxSize().testTag("download-local-reader"), contentAlignment = Alignment.Center) {
            when {
                !checked -> CircularProgressIndicator()
                local == null -> Text(L10n.tr("此文件无法预览"))
                !active -> Unit
                format != null -> {
                    val readerSource = NativeReaderSource.Download(local, taskSha256)
                    if (offlineMarkdownCtx != null) {
                        CompositionLocalProvider(LocalWorkspaceMarkdownContext provides offlineMarkdownCtx) {
                            NativeFileReader(readerSource, format, true, Modifier.fillMaxSize())
                        }
                    } else {
                        NativeFileReader(readerSource, format, true, Modifier.fillMaxSize())
                    }
                }
                kind != null -> DownloadedWebPage(
                    uri = local,
                    format = kind,
                    sha256 = taskSha256,
                    modifier = Modifier.fillMaxSize(),
                    sourcePath = taskSourcePath,
                    hostId = task.hostId,
                    downloads = downloads,
                )
                else -> Unit // Original remains available for explicit handoff.
            }
        }
        // Only a failed handoff speaks, and only until the next attempt.
        if (cannotOpen) Text(L10n.tr("没有可打开此文件的 App"), Modifier.align(Alignment.TopCenter).padding(top = 8.dp),
            style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        val bannerText = if (exportBusy) L10n.tr("正在打包导出…") else transientNotice
        if (bannerText != null) {
            OrbisModalSurface(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(horizontal = 20.dp, vertical = 16.dp),
                shape = RemoteUi.ControlShape,
                contentPadding = 0.dp,
            ) {
                Text(
                    bannerText,
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                )
            }
        }
    }
}

/**
 * FILE-PREVIEW-03: a saved page in the same offline reader as chat previews, from a digest-checked copy of the
 * local file. When [sourcePath] and [downloads] are supplied (Downloads reader), referenced local files from
 * the same Host are resolved strictly from SHA-256-verified completed downloads; zero Host or network calls.
 */
@Composable
private fun DownloadedWebPage(
    uri: Uri,
    format: FilePreviewFormat,
    sha256: String?,
    modifier: Modifier,
    sourcePath: String? = null,
    hostId: String? = null,
    downloads: Map<String, ArtifactDownload> = emptyMap(),
) {
    val context = LocalContext.current
    val appContext = context.applicationContext
    val scope = rememberCoroutineScope()
    val currentSourcePath by rememberUpdatedState(sourcePath)
    val currentHostId by rememberUpdatedState(hostId)
    val currentDownloads by rememberUpdatedState(downloads)
    val entryVirtualPath = remember(sourcePath, format) {
        if (!sourcePath.isNullOrBlank()) {
            workspaceVirtualWebPath(sourcePath)
        } else if (format == FilePreviewFormat.SVG) {
            "page.svg"
        } else {
            "page.html"
        }
    }
    var page by remember(uri, entryVirtualPath) { mutableStateOf<ChatFilePreview.WebResource?>(null) }
    var failed by remember(uri, entryVirtualPath) { mutableStateOf(false) }
    var painted by remember(uri, entryVirtualPath) { mutableStateOf(false) }
    LaunchedEffect(uri, sha256, entryVirtualPath) {
        page = withContext(Dispatchers.IO) {
            runCatching {
                val bytes = context.contentResolver.openInputStream(uri)!!.use { input ->
                    val buffer = ByteArray(format.budget + 1)
                    var count = 0
                    while (count < buffer.size) { val read = input.read(buffer, count, buffer.size - count); if (read < 0) break; count += read }
                    check(count in 1..format.budget)
                    buffer.copyOf(count)
                }
                val digest = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
                val expected = sha256?.trim().orEmpty()
                check(expected.isEmpty() || digest.equals(expected, ignoreCase = true))
                val type = if (format == FilePreviewFormat.SVG) "image/svg+xml" else "text/html"
                val utf8 = runCatching { Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(bytes)) }.isSuccess
                ChatFilePreview.WebResource(entryVirtualPath,
                    if (utf8) "$type; charset=utf-8" else type, bytes, digest)
            }.getOrNull()
        }
        failed = page == null
    }
    val entry = page
    Box(modifier.contentOwnsHorizontalDrag().testTag("downloaded-web-page"), contentAlignment = Alignment.Center) {
        if (failed) Text(L10n.tr("此文件无法预览"))
        else if (entry != null) key(uri, entryVirtualPath) {
            AndroidView(
                factory = { FrameLayout(it) }, modifier = Modifier.fillMaxSize().previewReveal(painted),
                update = { container ->
                    if (container.childCount == 0) PreviewWebOwner.load(
                        container = container,
                        entry = entry,
                        fullScreen = true,
                        resources = { path, done ->
                            val cleanPath = path.substringBefore('?').substringBefore('#')
                            val decodedPath = decodePercentUtf8(cleanPath)
                            val normalizedReq = decodedPath.trimStart('/')
                            if (normalizedReq == entry.path || cleanPath.trimStart('/') == entry.path) {
                                done(entry)
                            } else {
                                val basePath = currentSourcePath?.takeIf { it.isNotBlank() }
                                val allDownloads = currentDownloads
                                if (basePath == null || allDownloads.isEmpty()) {
                                    done(null)
                                } else {
                                    val resolvedHostPath = workspaceHostPathFromVirtualWebPath(path, basePath)
                                    val match = findMatchingOfflineDownload(resolvedHostPath, currentHostId, allDownloads.values)
                                    if (match == null) {
                                        done(null)
                                    } else {
                                        val replied = AtomicBoolean(false)
                                        scope.launch(Dispatchers.IO) {
                                            var resource: ChatFilePreview.WebResource? = null
                                            try {
                                                val depBytes = readVerifiedDownloadBytes(appContext, match)
                                                if (depBytes != null) {
                                                    val mime = match.artifact?.mimeType
                                                        ?.takeIf { it.isNotBlank() && it != "application/octet-stream" }
                                                        ?: inferSharedWorkspaceMimeType(match.sourcePath ?: match.displayName)
                                                    resource = ChatFilePreview.WebResource(
                                                        path = normalizedReq,
                                                        mimeType = mime,
                                                        body = depBytes,
                                                        sha256 = match.artifact?.sha256.orEmpty(),
                                                    )
                                                }
                                            } finally {
                                                if (replied.compareAndSet(false, true)) {
                                                    done(resource)
                                                }
                                            }
                                        }.invokeOnCompletion {
                                            if (replied.compareAndSet(false, true)) {
                                                done(null)
                                            }
                                        }
                                    }
                                }
                            }
                        },
                        painted = { painted = true },
                        captured = {},
                        failed = { failed = true },
                    )
                },
                onRelease = PreviewWebOwner::release,
            )
        }
        if (!painted && !failed) CircularProgressIndicator()
    }
}

private fun handOffDownload(context: Context, uri: Uri, task: ArtifactDownload, share: Boolean): Boolean {
    val mime = task.artifact?.mimeType?.takeIf { it != "application/octet-stream" }
        ?: android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(task.displayName.substringAfterLast('.', "").lowercase())
        ?: "application/octet-stream"
    if (share) return sendSharedFile(context, ShareFile(uri, task.artifact?.fileName ?: task.displayName, mime))
    return runCatching {
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mime)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            clipData = ClipData.newRawUri(task.displayName, uri)
        }
        check(context.packageManager.queryIntentActivities(intent, android.content.pm.PackageManager.MATCH_DEFAULT_ONLY)
            .any { it.activityInfo.packageName != context.packageName })
        val chooser = Intent.createChooser(intent, null).putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS,
            arrayOf(android.content.ComponentName(context, MainActivity::class.java)))
        context.startActivity(chooser)
    }.isSuccess
}

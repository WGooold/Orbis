package com.orbising.orbis

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.GridView
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.PictureAsPdf
import androidx.compose.material.icons.rounded.Upload
import androidx.compose.material.icons.rounded.ViewList
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.orbising.orbis.OrbisActionIcon as Icon
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.util.Locale

data class SharedWorkspaceRootUi(
    val id: String,
    val name: String,
    val path: String,
    val enabled: Boolean = true,
    val readOnly: Boolean,
    val available: Boolean,
) {
    fun fullHostPath(relPath: String): String {
        val trimmedRel = relPath.trim('/', '\\')
        if (trimmedRel.isEmpty()) return path
        val sep = if (path.contains('\\') && !path.contains('/')) "\\" else "/"
        val cleanRoot = if (path.endsWith(sep)) path.dropLast(sep.length) else path
        val adaptedRel = if (sep == "\\") trimmedRel.replace("/", "\\") else trimmedRel
        return "$cleanRoot$sep$adaptedRel"
    }
}

data class SharedWorkspaceEntryUi(
    val name: String,
    val relPath: String,
    val kind: String,
    val sizeBytes: Long,
    val modifiedAtMs: Long,
    val mimeType: String?,
    val previewKind: String,
    val itemCount: Int?,
) {
    val isDirectory: Boolean get() = kind == "directory"

    fun isRecentlyGenerated(nowMs: Long = System.currentTimeMillis()): Boolean =
        !isDirectory && modifiedAtMs > 0L && nowMs >= modifiedAtMs && (nowMs - modifiedAtMs) <= 5L * 60_000L
}

data class SharedWorkspaceDirectorySnapshot(
    val entries: List<SharedWorkspaceEntryUi>,
    val truncated: Boolean = false,
    val totalEntries: Int? = null,
)

data class SharedWorkspaceFileContentUi(
    val rootId: String,
    val relPath: String,
    val name: String,
    val mimeType: String?,
    val previewKind: String,
    val sizeBytes: Long,
    val modifiedAtMs: Long,
    val encoding: String,
    val content: String,
    val sha256: String?,
    val truncated: Boolean = false,
    val tooLarge: Boolean = false,
) {
    val isMarkdown: Boolean
        get() {
            val lower = name.lowercase(Locale.ROOT)
            return lower.endsWith(".md") || lower.endsWith(".markdown")
        }

    fun decodedBytes(): ByteArray? = try {
        when (encoding) {
            "base64" -> Base64.decode(content, Base64.DEFAULT)
            "utf8" -> content.toByteArray(Charsets.UTF_8)
            else -> null
        }
    } catch (_: Throwable) {
        null
    }
}

fun sharedWorkspaceThumbnailKey(rootId: String, relPath: String, modifiedAtMs: Long): String =
    "$rootId:$relPath:$modifiedAtMs"

fun sharedWorkspaceDirCacheKey(rootId: String, relPath: String): String =
    "$rootId\u0000$relPath"

fun downsampleSharedWorkspaceThumbnail(bytes: ByteArray, maxPixelSize: Int = 220): ImageBitmap? {
    if (bytes.isEmpty()) return null
    return try {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
        var sample = 1
        while (maxDim / (sample * 2) >= maxPixelSize) {
            sample *= 2
        }
        val decodeOpts = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)?.asImageBitmap()
    } catch (_: Throwable) {
        null
    }
}

fun isTextLikeSharedFileName(path: String): Boolean {
    val fileName = path.substringAfterLast('/').substringAfterLast('\\').lowercase(Locale.ROOT)
    if (fileName == "dockerfile" || fileName == "makefile" || fileName == ".gitignore" || fileName == ".env") return true
    val ext = fileName.substringAfterLast('.', "")
    return ext in setOf(
        "txt", "md", "markdown", "json", "json5", "yaml", "yml", "toml", "ini", "cfg", "conf",
        "ts", "tsx", "js", "jsx", "mjs", "cjs", "swift", "kt", "kts", "java", "cpp", "cc", "c", "h", "hpp",
        "py", "rb", "go", "rs", "sh", "bash", "zsh", "css", "scss", "less", "xml", "sql", "csv", "log",
        "qml", "gradle", "properties", "html", "htm",
    )
}

fun buildSharedWorkspaceRootsReadPayload(protocolVersion: Int, requestId: String): JsonObject =
    buildJsonObject {
        put("type", "host.shared_workspace.roots.read")
        put("protocolVersion", protocolVersion)
        put("requestId", requestId)
    }

fun buildSharedWorkspaceListPayload(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
    query: String = "",
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.list")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("rootId", rootId)
    put("relPath", relPath)
    val trimmedQuery = query.trim()
    if (trimmedQuery.isNotEmpty()) put("query", trimmedQuery.take(256))
}

fun buildSharedWorkspaceReadFilePayload(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
    maxBytes: Int? = null,
    thumbnailMaxPx: Int? = null,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.read_file")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("rootId", rootId)
    put("relPath", relPath)
    if (maxBytes != null) put("maxBytes", maxBytes)
    if (thumbnailMaxPx != null) put("thumbnailMaxPx", thumbnailMaxPx)
}

fun buildSharedWorkspaceWriteFilePayload(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
    encoding: String,
    content: String,
    overwrite: Boolean = true,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.write_file")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("rootId", rootId)
    put("relPath", relPath)
    put("encoding", encoding)
    put("content", content)
    put("overwrite", overwrite)
}

fun buildSharedWorkspaceRenamePayload(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
    newName: String,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.rename")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("rootId", rootId)
    put("relPath", relPath)
    put("newName", newName)
}

fun parseSharedWorkspaceRoots(raw: JsonObject): List<SharedWorkspaceRootUi> {
    val arr = raw["roots"] as? JsonArray ?: return emptyList()
    return arr.mapNotNull { elem ->
        val obj = elem as? JsonObject ?: return@mapNotNull null
        val id = (obj["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        val name = (obj["name"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        val path = (obj["path"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        SharedWorkspaceRootUi(
            id = id,
            name = name,
            path = path,
            enabled = (obj["enabled"] as? JsonPrimitive)?.booleanOrNull ?: true,
            readOnly = (obj["readOnly"] as? JsonPrimitive)?.booleanOrNull ?: true,
            available = (obj["available"] as? JsonPrimitive)?.booleanOrNull ?: false,
        )
    }
}

fun parseSharedWorkspaceEntries(raw: JsonObject): List<SharedWorkspaceEntryUi> {
    val arr = raw["entries"] as? JsonArray ?: return emptyList()
    return arr.mapNotNull { elem ->
        val obj = elem as? JsonObject ?: return@mapNotNull null
        val name = (obj["name"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        val relPath = (obj["relPath"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        SharedWorkspaceEntryUi(
            name = name,
            relPath = relPath,
            kind = (obj["kind"] as? JsonPrimitive)?.contentOrNull ?: "file",
            sizeBytes = (obj["sizeBytes"] as? JsonPrimitive)?.longOrNull ?: 0L,
            modifiedAtMs = (obj["modifiedAtMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
            mimeType = (obj["mimeType"] as? JsonPrimitive)?.contentOrNull,
            previewKind = (obj["previewKind"] as? JsonPrimitive)?.contentOrNull ?: "none",
            itemCount = (obj["itemCount"] as? JsonPrimitive)?.intOrNull,
        )
    }
}

fun parseSharedWorkspaceFileContent(raw: JsonObject): SharedWorkspaceFileContentUi? {
    val ok = (raw["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
    val tooLarge = (raw["tooLarge"] as? JsonPrimitive)?.booleanOrNull ?: false
    val rootId = (raw["rootId"] as? JsonPrimitive)?.contentOrNull ?: return null
    val relPath = (raw["relPath"] as? JsonPrimitive)?.contentOrNull ?: return null
    val name = (raw["name"] as? JsonPrimitive)?.contentOrNull ?: relPath.substringAfterLast('/')

    if (!ok) {
        if (!tooLarge) return null
        return SharedWorkspaceFileContentUi(
            rootId = rootId,
            relPath = relPath,
            name = name,
            mimeType = (raw["mimeType"] as? JsonPrimitive)?.contentOrNull,
            previewKind = (raw["previewKind"] as? JsonPrimitive)?.contentOrNull ?: "none",
            sizeBytes = (raw["sizeBytes"] as? JsonPrimitive)?.longOrNull ?: 0L,
            modifiedAtMs = (raw["modifiedAtMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
            encoding = "none",
            content = "",
            sha256 = null,
            truncated = false,
            tooLarge = true,
        )
    }

    val encoding = (raw["encoding"] as? JsonPrimitive)?.contentOrNull ?: return null
    val content = (raw["content"] as? JsonPrimitive)?.contentOrNull ?: return null
    return SharedWorkspaceFileContentUi(
        rootId = rootId,
        relPath = relPath,
        name = name,
        mimeType = (raw["mimeType"] as? JsonPrimitive)?.contentOrNull,
        previewKind = (raw["previewKind"] as? JsonPrimitive)?.contentOrNull ?: "none",
        sizeBytes = (raw["sizeBytes"] as? JsonPrimitive)?.longOrNull ?: 0L,
        modifiedAtMs = (raw["modifiedAtMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
        encoding = encoding,
        content = content,
        sha256 = (raw["sha256"] as? JsonPrimitive)?.contentOrNull,
        truncated = (raw["truncated"] as? JsonPrimitive)?.booleanOrNull ?: false,
        tooLarge = false,
    )
}

fun formatSharedFileSize(bytes: Long): String {
    if (bytes <= 0L) return "0 B"
    val kb = 1024.0
    val mb = kb * 1024.0
    val v = bytes.toDouble()
    return when {
        v >= mb -> String.format(Locale.US, "%.1f MB", v / mb)
        v >= kb -> "${maxOf(1L, Math.round(v / kb))} KB"
        else -> "$bytes B"
    }
}

fun formatSharedWorkspaceRelativeTime(modifiedAtMs: Long, nowMs: Long = System.currentTimeMillis()): String {
    if (modifiedAtMs <= 0L) return ""
    val diffSec = maxOf(0L, (nowMs - modifiedAtMs) / 1000L)
    return when {
        diffSec < 60L -> L10n.tr("刚刚")
        diffSec < 3600L -> L10n.tr("{0} 分钟前", (diffSec / 60L).toInt())
        diffSec < 86400L -> L10n.tr("{0} 小时前", (diffSec / 3600L).toInt())
        else -> {
            val days = (diffSec / 86400L).toInt()
            L10n.tr("{0} 天前", maxOf(1, days))
        }
    }
}

private suspend fun readSavedLocationBytes(
    context: Context,
    savedLocation: String,
    maxBytes: Long = 32L * 1024L * 1024L,
): ByteArray? = withContext(Dispatchers.IO) {
    try {
        if (savedLocation.startsWith("content://")) {
            val uri = Uri.parse(savedLocation)
            context.contentResolver.openInputStream(uri)?.use { stream ->
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val n = stream.read(buf)
                    if (n <= 0) break
                    total += n
                    if (total > maxBytes) return@withContext null
                    out.write(buf, 0, n)
                }
                out.toByteArray()
            }
        } else {
            val file = File(savedLocation)
            if (!file.isFile || file.length() > maxBytes) null else file.readBytes()
        }
    } catch (_: Throwable) {
        null
    }
}

private suspend fun readPickedUriBytes(context: Context, uri: Uri): Pair<String, ByteArray>? =
    withContext(Dispatchers.IO) {
        try {
            var displayName: String? = null
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) displayName = cursor.getString(idx)
                }
            }
            val resolvedName = displayName?.takeIf { it.isNotBlank() }
                ?: uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
                ?: "upload-${System.currentTimeMillis()}.dat"
            val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: return@withContext null
            resolvedName to bytes
        } catch (_: Throwable) {
            null
        }
    }

private suspend fun saveSharedImageToGallery(
    context: Context,
    fileName: String,
    mimeType: String?,
    bytes: ByteArray,
): Boolean = withContext(Dispatchers.IO) {
    try {
        val resolvedMime = mimeType?.takeIf { it.startsWith("image/") } ?: "image/png"
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, fileName)
            put(MediaStore.Images.Media.MIME_TYPE, resolvedMime)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Orbis")
                put(MediaStore.Images.Media.IS_PENDING, 1)
            }
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: return@withContext false
        resolver.openOutputStream(uri)?.use { out -> out.write(bytes) } ?: return@withContext false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val complete = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
            resolver.update(uri, complete, null, null)
        }
        true
    } catch (_: Throwable) {
        false
    }
}

@Composable
private fun SharedWorkspacePdfPreview(
    bytes: ByteArray,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    var pages by remember(bytes) { mutableStateOf<List<ImageBitmap>?>(null) }
    var failed by remember(bytes) { mutableStateOf(false) }

    LaunchedEffect(bytes) {
        pages = null
        failed = false
        val rendered = withContext(Dispatchers.IO) {
            var tempFile: File? = null
            try {
                tempFile = File.createTempFile("orbis-sw-pdf-", ".pdf", context.cacheDir)
                tempFile.writeBytes(bytes)
                ParcelFileDescriptor.open(tempFile, ParcelFileDescriptor.MODE_READ_ONLY).use { pfd ->
                    PdfRenderer(pfd).use { renderer ->
                        val count = minOf(renderer.pageCount, 24)
                        val bitmaps = ArrayList<ImageBitmap>(count)
                        for (i in 0 until count) {
                            renderer.openPage(i).use { page ->
                                val targetWidth = maxOf(1, minOf(1440, page.width * 2))
                                val targetHeight = maxOf(1, (page.height.toLong() * targetWidth / maxOf(1, page.width)).toInt())
                                val bmp = Bitmap.createBitmap(targetWidth, targetHeight, Bitmap.Config.ARGB_8888)
                                bmp.eraseColor(android.graphics.Color.WHITE)
                                page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                                bitmaps.add(bmp.asImageBitmap())
                            }
                        }
                        bitmaps
                    }
                }
            } catch (_: Throwable) {
                null
            } finally {
                try {
                    tempFile?.delete()
                } catch (_: Throwable) {
                }
            }
        }
        if (rendered != null && rendered.isNotEmpty()) {
            pages = rendered
        } else {
            failed = true
        }
    }

    NeumorphSurface(
        modifier = modifier,
        shape = RemoteUi.CardShape,
        style = NeumorphStyle.Pressed,
        shadowScale = 0.65f,
    ) {
        when {
            failed -> {
                Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                    Text(
                        L10n.tr("暂不支持直接预览此文件类型"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            pages == null -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                }
            }
            else -> {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    items(pages.orEmpty()) { pageBitmap ->
                        Image(
                            bitmap = pageBitmap,
                            contentDescription = "PDF Page",
                            contentScale = ContentScale.FillWidth,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp)),
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun SharedWorkspaceSheetContent(
    roots: List<SharedWorkspaceRootUi>,
    entries: List<SharedWorkspaceEntryUi>,
    truncated: Boolean = false,
    totalEntries: Int? = null,
    currentRootId: String?,
    currentRelPath: String,
    loading: Boolean,
    mutating: Boolean = false,
    highlightedRelPath: String? = null,
    thumbnails: Map<String, ImageBitmap> = emptyMap(),
    error: String?,
    previewFile: SharedWorkspaceFileContentUi?,
    previewLoading: Boolean,
    hostId: String? = null,
    downloads: Map<String, ArtifactDownload> = emptyMap(),
    agentDisplayTitle: String = "Agent",
    runtimeStatus: String? = null,
    messageCount: Int = 0,
    fullScreen: Boolean = false,
    isDockedSplit: Boolean = false,
    onToggleFullScreen: (Boolean) -> Unit = {},
    onRefreshRoots: () -> Unit,
    onListDirectory: (String, String) -> Unit,
    onSearchDirectory: ((String, String, String) -> Unit)? = null,
    onOpenFile: (String, String) -> Unit,
    onDownloadFile: (String) -> Boolean = { false },
    onCancelDownload: (String) -> Unit = {},
    onRequestThumbnail: (String, SharedWorkspaceEntryUi) -> Unit = { _, _ -> },
    onWriteFile: (String, String, ByteArray) -> Unit = { _, _, _ -> },
    onRenameEntry: (String, String, String) -> Unit = { _, _, _ -> },
    onClearHighlight: () -> Unit = {},
    onClosePreview: () -> Unit,
    onQuickAsk: (String) -> Unit,
    onInsertReference: (String) -> Unit = {},
    onClose: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val palette = LocalOrbisPalette.current
    val accent = MaterialTheme.colorScheme.primary
    val closeAction = sheetCloseAction(onClose)

    var isGridView by remember { mutableStateOf(true) }
    var searchQuery by remember { mutableStateOf("") }
    var hadActiveRemoteSearch by remember { mutableStateOf(false) }
    var quickAskExpanded by remember { mutableStateOf(false) }
    var quickAskText by remember { mutableStateOf("") }
    var imageScale by remember { mutableFloatStateOf(1f) }
    var imageOffset by remember { mutableStateOf(Offset.Zero) }
    var markdownRendered by remember { mutableStateOf(true) }
    var feedbackToast by remember { mutableStateOf<String?>(null) }
    var toastNonce by remember { mutableIntStateOf(0) }

    var uploadMenuOpen by remember { mutableStateOf(false) }
    var renamingRelPath by remember { mutableStateOf<String?>(null) }
    var renameDraft by remember { mutableStateOf("") }

    val isAgentWorking = runtimeStatus in setOf("running", "compacting", "starting", "background")
    var hasUnreadReply by remember { mutableStateOf(false) }
    var wasWorking by remember { mutableStateOf(isAgentWorking) }
    var lastMessageCount by remember { mutableIntStateOf(messageCount) }

    val activeRoot = roots.firstOrNull { it.id == currentRootId } ?: roots.firstOrNull()

    fun showToast(message: String) {
        feedbackToast = message
        toastNonce++
    }

    LaunchedEffect(toastNonce) {
        if (feedbackToast != null) {
            delay(2400)
            feedbackToast = null
        }
    }

    LaunchedEffect(Unit) {
        onRefreshRoots()
    }

    LaunchedEffect(currentRootId, currentRelPath) {
        searchQuery = ""
        hadActiveRemoteSearch = false
    }

    LaunchedEffect(activeRoot?.id, currentRelPath, searchQuery) {
        val root = activeRoot ?: return@LaunchedEffect
        val searchFn = onSearchDirectory ?: return@LaunchedEffect
        val trimmed = searchQuery.trim()
        if (trimmed.isNotEmpty()) {
            delay(240)
            hadActiveRemoteSearch = true
            searchFn(root.id, currentRelPath, trimmed)
        } else if (hadActiveRemoteSearch) {
            hadActiveRemoteSearch = false
            searchFn(root.id, currentRelPath, "")
        }
    }

    LaunchedEffect(isAgentWorking) {
        if (isAgentWorking) {
            hasUnreadReply = false
        } else if (wasWorking && !isAgentWorking) {
            if (!isDockedSplit) hasUnreadReply = true
            activeRoot?.let {
                val trimmed = searchQuery.trim()
                if (trimmed.isNotEmpty() && onSearchDirectory != null) onSearchDirectory(it.id, currentRelPath, trimmed)
                else onListDirectory(it.id, currentRelPath)
            }
        }
        wasWorking = isAgentWorking
    }

    LaunchedEffect(messageCount) {
        if (messageCount > lastMessageCount) {
            if (!isDockedSplit && !isAgentWorking) {
                hasUnreadReply = true
                feedbackToast = null
            }
            activeRoot?.let {
                val trimmed = searchQuery.trim()
                if (trimmed.isNotEmpty() && onSearchDirectory != null) onSearchDirectory(it.id, currentRelPath, trimmed)
                else onListDirectory(it.id, currentRelPath)
            }
        }
        lastMessageCount = messageCount
    }

    fun joinedRelPath(dirRel: String, fileName: String): String {
        val cleanDir = dirRel.trim('/')
        return if (cleanDir.isEmpty()) fileName else "$cleanDir/$fileName"
    }

    val photoUploadLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri ->
        val root = activeRoot
        if (uri != null && root != null && !root.readOnly) {
            scope.launch {
                val loaded = readPickedUriBytes(context, uri)
                if (loaded != null) {
                    val (name, bytes) = loaded
                    onWriteFile(root.id, joinedRelPath(currentRelPath, name), bytes)
                    showToast(L10n.tr("正在上传 {0}", name))
                } else {
                    showToast(L10n.tr("无法读取所选照片"))
                }
            }
        }
    }

    val fileUploadLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        val root = activeRoot
        if (uri != null && root != null && !root.readOnly) {
            scope.launch {
                val loaded = readPickedUriBytes(context, uri)
                if (loaded != null) {
                    val (name, bytes) = loaded
                    onWriteFile(root.id, joinedRelPath(currentRelPath, name), bytes)
                    showToast(L10n.tr("正在上传 {0}", name))
                } else {
                    showToast(L10n.tr("无法读取所选文件"))
                }
            }
        }
    }

    val filteredEntries = remember(entries, searchQuery) {
        val q = searchQuery.trim().lowercase(Locale.ROOT)
        if (q.isEmpty()) entries else entries.filter { it.name.lowercase(Locale.ROOT).contains(q) }
    }

    @Composable
    fun TruncationFooter() {
        if (truncated && searchQuery.isBlank()) {
            val hint = if (totalEntries != null && totalEntries > entries.size) {
                L10n.tr("目录共 {0} 项，当前展示前 {1} 项，可通过搜索查找全部文件", totalEntries, entries.size)
            } else {
                L10n.tr("当前展示前 {0} 项，可通过搜索查找全部文件", entries.size)
            }
            Text(
                text = hint,
                style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 8.dp),
            )
        }
    }

    @Composable
    fun LiveChatStatusBanner() {
        if (!isDockedSplit && (isAgentWorking || hasUnreadReply)) {
            NeumorphSurface(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
                    .heightIn(min = 46.dp),
                shape = RemoteUi.ControlShape,
                shadowScale = 0.5f,
                onClick = {
                    hasUnreadReply = false
                    closeAction()
                },
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    NeumorphStatusDot(tint = palette.success, pulsing = isAgentWorking)
                    Text(
                        text = if (isAgentWorking) L10n.tr("{0} 正在回复…", agentDisplayTitle)
                        else L10n.tr("{0} 已回复", agentDisplayTitle),
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = L10n.tr("回对话查看"),
                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = accent,
                    )
                }
            }
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.surface),
    ) {
        if (previewFile != null) {
            val siblingImages = remember(entries) { entries.filter { !it.isDirectory && it.previewKind == "image" } }
            val currentIdx = siblingImages.indexOfFirst { it.relPath == previewFile.relPath }
            val relTime = formatSharedWorkspaceRelativeTime(previewFile.modifiedAtMs)
            val metaLine = if (relTime.isEmpty()) formatSharedFileSize(previewFile.sizeBytes)
            else "${formatSharedFileSize(previewFile.sizeBytes)}  $relTime"

            val fullHostPath = activeRoot?.fullHostPath(previewFile.relPath)
            val downloadTask = remember(downloads, hostId, fullHostPath) {
                if (hostId != null && !fullHostPath.isNullOrBlank()) {
                    downloads[fileDownloadTaskId(hostId, fullHostPath)]
                } else null
            }

            var downloadedPreviewBytes by remember(previewFile.rootId, previewFile.relPath, downloadTask?.savedLocation) {
                mutableStateOf<ByteArray?>(null)
            }

            LaunchedEffect(previewFile.tooLarge, downloadTask?.status, downloadTask?.savedLocation) {
                if (previewFile.tooLarge && downloadTask?.status == "completed" && !downloadTask.savedLocation.isNullOrBlank()) {
                    downloadedPreviewBytes = readSavedLocationBytes(context, downloadTask.savedLocation)
                }
            }

            val effectiveBytes = remember(previewFile.content, previewFile.sha256, downloadedPreviewBytes) {
                downloadedPreviewBytes ?: previewFile.decodedBytes()
            }

            val quickPrompts = remember(previewFile.previewKind) {
                if (previewFile.previewKind == "image") {
                    listOf(
                        L10n.tr("检查圆角与阴影") to L10n.tr("检查这张图的圆角、留白与阴影细节是否符合设计规范"),
                        L10n.tr("生成深色版对比") to L10n.tr("基于这张图的效果生成对应的深色模式版本"),
                        L10n.tr("总结画面要点") to L10n.tr("总结这张图片展示的核心界面结构与要点"),
                    )
                } else {
                    listOf(
                        L10n.tr("总结核心改动") to L10n.tr("总结这份文件的核心职责与近期改动"),
                        L10n.tr("检查边界问题") to L10n.tr("检查这份文件是否存在边界条件或并发隐患"),
                        L10n.tr("解释实现逻辑") to L10n.tr("简明解释这份文件的关键实现逻辑"),
                    )
                }
            }

            fun submitQuickQuestion() {
                val trimmed = quickAskText.trim()
                if (trimmed.isEmpty()) return
                val fullPath = fullHostPath ?: previewFile.relPath
                val mention = computerPathReferenceText(fullPath)
                onQuickAsk("$mention $trimmed")
                quickAskText = ""
                quickAskExpanded = false
                showToast(L10n.tr("已发给 {0}，可继续浏览文件", agentDisplayTitle))
            }

            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                // Preview Top Bar
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = if (isDockedSplit) 8.dp else 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    NeumorphIconButton(
                        onClick = {
                            feedbackToast = null
                            quickAskExpanded = false
                            imageScale = 1f
                            imageOffset = Offset.Zero
                            onClosePreview()
                        },
                        icon = OrbisSymbols.ArrowBack,
                        contentDescription = L10n.tr("返回目录"),
                        compact = true,
                    )
                    Column(Modifier.weight(1f)) {
                        Text(
                            previewFile.name,
                            style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            metaLine,
                            style = MaterialTheme.typography.labelSmall.copy(
                                fontFamily = FontFamily.Monospace,
                                fontFeatureSettings = "tnum",
                            ),
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                        )
                    }

                    if (previewFile.isMarkdown && previewFile.encoding == "utf8") {
                        NeumorphIconButton(
                            onClick = { markdownRendered = !markdownRendered },
                            icon = if (markdownRendered) Icons.Rounded.Code else OrbisSymbols.Description,
                            contentDescription = if (markdownRendered) L10n.tr("查看源码") else L10n.tr("渲染预览"),
                            tint = accent,
                            compact = true,
                        )
                    }

                    if (previewFile.previewKind == "image" && effectiveBytes != null) {
                        NeumorphIconButton(
                            onClick = {
                                scope.launch {
                                    val saved = saveSharedImageToGallery(context, previewFile.name, previewFile.mimeType, effectiveBytes)
                                    if (saved) showToast(L10n.tr("已保存到相册"))
                                }
                            },
                            icon = OrbisSymbols.Download,
                            contentDescription = L10n.tr("保存到相册"),
                            tint = accent,
                            compact = true,
                        )
                    } else if (previewFile.encoding == "utf8") {
                        if (previewFile.truncated && !fullHostPath.isNullOrBlank()) {
                            NeumorphIconButton(
                                onClick = {
                                    if (onDownloadFile(fullHostPath)) {
                                        showToast(L10n.tr("已加入下载队列"))
                                    }
                                },
                                icon = OrbisSymbols.Download,
                                contentDescription = L10n.tr("下载完整文件"),
                                tint = accent,
                                compact = true,
                            )
                        }
                        CopyIconButton(
                            label = L10n.tr("复制"),
                            size = 36.dp,
                            identity = previewFile.relPath,
                        ) {
                            previewFile.content
                        }
                    }
                }

                LiveChatStatusBanner()

                // Main Preview Stage
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp),
                ) {
                    if (previewLoading) {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.5.dp)
                        }
                    } else if (previewFile.tooLarge && effectiveBytes == null) {
                        val isTransferring = downloadTask?.status in setOf("queued", "downloading")
                        val totalBytes = downloadTask?.artifact?.size?.takeIf { it > 0L } ?: previewFile.sizeBytes
                        val receivedBytes = downloadTask?.receivedBytes ?: 0L
                        val progress = if (totalBytes > 0L) (receivedBytes.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f) else 0f

                        NeumorphSurface(
                            modifier = Modifier.fillMaxSize(),
                            shape = RemoteUi.CardShape,
                            style = NeumorphStyle.Pressed,
                            shadowScale = 0.65f,
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(24.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
                            ) {
                                Icon(
                                    when (previewFile.previewKind) {
                                        "image" -> Icons.Rounded.Image
                                        "pdf" -> Icons.Rounded.PictureAsPdf
                                        "text", "html" -> Icons.Rounded.Code
                                        else -> Icons.Rounded.InsertDriveFile
                                    },
                                    contentDescription = null,
                                    tint = accent,
                                    modifier = Modifier.size(36.dp),
                                )
                                Text(
                                    L10n.tr("文件较大（{0}），为保持对话流畅，请通过分片通道加载", formatSharedFileSize(previewFile.sizeBytes)),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurface,
                                    textAlign = TextAlign.Center,
                                )

                                if (isTransferring) {
                                    Column(
                                        modifier = Modifier.fillMaxWidth(0.82f),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        LinearProgressIndicator(
                                            progress = { progress },
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .height(6.dp)
                                                .clip(CircleShape),
                                        )
                                        Text(
                                            if (receivedBytes > 0L && totalBytes > 0L) {
                                                L10n.tr(
                                                    "正在分片加载 {0} / {1}",
                                                    formatSharedFileSize(receivedBytes),
                                                    formatSharedFileSize(totalBytes),
                                                )
                                            } else {
                                                L10n.tr("正在准备分片传输…")
                                            },
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontFamily = FontFamily.Monospace,
                                                fontFeatureSettings = "tnum",
                                            ),
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                    if (downloadTask != null) {
                                        NeumorphTextButton(
                                            text = L10n.tr("取消加载"),
                                            dismissOnClick = false,
                                            onClick = { onCancelDownload(downloadTask.taskId) },
                                        )
                                    }
                                } else {
                                    if (downloadTask?.status == "failed") {
                                        Text(
                                            downloadTask.error ?: L10n.tr("分片加载未完成，点击重试"),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.error,
                                            textAlign = TextAlign.Center,
                                        )
                                    }
                                    if (!fullHostPath.isNullOrBlank()) {
                                        NeumorphTextButton(
                                            text = if (previewFile.previewKind in setOf("image", "pdf", "text", "html")) {
                                                L10n.tr("分片加载预览")
                                            } else {
                                                L10n.tr("下载到手机")
                                            },
                                            filled = true,
                                            dismissOnClick = false,
                                            onClick = {
                                                if (onDownloadFile(fullHostPath) && previewFile.previewKind == "none") {
                                                    showToast(L10n.tr("已加入下载队列"))
                                                }
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    } else if (previewFile.previewKind == "image" && effectiveBytes != null) {
                        val decodedBitmap = remember(effectiveBytes) {
                            downsampleSharedWorkspaceThumbnail(effectiveBytes, 2048)
                                ?: BitmapFactory.decodeByteArray(effectiveBytes, 0, effectiveBytes.size)?.asImageBitmap()
                        }
                        Column(
                            modifier = Modifier.fillMaxSize(),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth(),
                                shape = RemoteUi.CardShape,
                                style = NeumorphStyle.Pressed,
                                shadowScale = 0.65f,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .padding(10.dp)
                                        .clip(RoundedCornerShape(14.dp))
                                        .pointerInput(previewFile.relPath) {
                                            detectTapGestures(
                                                onTap = {
                                                    if (imageScale > 1.05f) {
                                                        imageScale = 1f
                                                        imageOffset = Offset.Zero
                                                    } else {
                                                        imageScale = 1.75f
                                                    }
                                                },
                                            )
                                        }
                                        .pointerInput(previewFile.relPath) {
                                            detectTransformGestures { _, pan, zoom, _ ->
                                                val nextScale = (imageScale * zoom).coerceIn(1f, 4f)
                                                imageScale = nextScale
                                                imageOffset = if (nextScale <= 1.02f) Offset.Zero else imageOffset + pan
                                            }
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (decodedBitmap != null) {
                                        Image(
                                            bitmap = decodedBitmap,
                                            contentDescription = previewFile.name,
                                            contentScale = ContentScale.Fit,
                                            modifier = Modifier
                                                .fillMaxSize()
                                                .graphicsLayer(
                                                    scaleX = imageScale,
                                                    scaleY = imageScale,
                                                    translationX = imageOffset.x,
                                                    translationY = imageOffset.y,
                                                ),
                                        )
                                    } else {
                                        Text(
                                            L10n.tr("图片解码失败"),
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }

                                    NeumorphSurface(
                                        modifier = Modifier
                                            .align(Alignment.BottomEnd)
                                            .padding(6.dp),
                                        shape = CircleShape,
                                        shadowScale = 0.4f,
                                        onClick = {
                                            if (imageScale > 1.05f) {
                                                imageScale = 1f
                                                imageOffset = Offset.Zero
                                            } else {
                                                imageScale = 1.75f
                                            }
                                        },
                                    ) {
                                        Text(
                                            text = if (imageScale > 1.05f) "1x" else "1.75x",
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontFamily = FontFamily.Monospace,
                                                fontWeight = FontWeight.SemiBold,
                                                fontFeatureSettings = "tnum",
                                            ),
                                            color = if (imageScale > 1.05f) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                        )
                                    }
                                }
                            }

                            if (currentIdx >= 0 && siblingImages.size > 1) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    NeumorphTextButton(
                                        text = L10n.tr("上一张"),
                                        enabled = currentIdx > 0,
                                        dismissOnClick = false,
                                        onClick = {
                                            imageScale = 1f
                                            imageOffset = Offset.Zero
                                            onOpenFile(previewFile.rootId, siblingImages[currentIdx - 1].relPath)
                                        },
                                    )
                                    Text(
                                        "${currentIdx + 1} / ${siblingImages.size}",
                                        style = MaterialTheme.typography.labelSmall.copy(
                                            fontFamily = FontFamily.Monospace,
                                            fontFeatureSettings = "tnum",
                                        ),
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                    NeumorphTextButton(
                                        text = L10n.tr("下一张"),
                                        enabled = currentIdx < siblingImages.size - 1,
                                        dismissOnClick = false,
                                        onClick = {
                                            imageScale = 1f
                                            imageOffset = Offset.Zero
                                            onOpenFile(previewFile.rootId, siblingImages[currentIdx + 1].relPath)
                                        },
                                    )
                                }
                            }
                        }
                    } else if (previewFile.previewKind == "pdf" && effectiveBytes != null) {
                        SharedWorkspacePdfPreview(
                            bytes = effectiveBytes,
                            modifier = Modifier.fillMaxSize(),
                        )
                    } else if (previewFile.encoding == "utf8" || (previewFile.previewKind in setOf("text", "html") && effectiveBytes != null)) {
                        val displayText = remember(previewFile.content, effectiveBytes) {
                            if (downloadedPreviewBytes != null) {
                                runCatching { String(downloadedPreviewBytes!!, Charsets.UTF_8) }.getOrDefault(previewFile.content)
                            } else previewFile.content
                        }
                        Column(
                            modifier = Modifier.fillMaxSize(),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (previewFile.truncated && downloadedPreviewBytes == null) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        L10n.tr("文件较大，当前仅展示首尾片段"),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                    if (!fullHostPath.isNullOrBlank()) {
                                        Text(
                                            L10n.tr("下载完整文件"),
                                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                            color = accent,
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(8.dp))
                                                .clickable {
                                                    if (onDownloadFile(fullHostPath)) {
                                                        showToast(L10n.tr("已加入下载队列"))
                                                    }
                                                }
                                                .padding(horizontal = 8.dp, vertical = 4.dp),
                                        )
                                    }
                                }
                            }
                            NeumorphSurface(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth(),
                                shape = RemoteUi.CardShape,
                                style = NeumorphStyle.Pressed,
                                shadowScale = 0.65f,
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .verticalScroll(rememberScrollState())
                                        .padding(14.dp),
                                ) {
                                    if (previewFile.isMarkdown && markdownRendered) {
                                        MarkdownText(
                                            markdown = displayText,
                                            downloadFile = {},
                                        )
                                    } else {
                                        SelectionContainer {
                                            Text(
                                                text = displayText,
                                                style = MaterialTheme.typography.bodySmall.copy(
                                                    fontFamily = FontFamily.Monospace,
                                                    fontSize = 12.sp,
                                                    lineHeight = 19.sp,
                                                    fontFeatureSettings = "tnum",
                                                ),
                                                color = MaterialTheme.colorScheme.onSurface,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Text(
                                L10n.tr("暂不支持直接预览此文件类型"),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                // Bottom Lightweight Quick-Chat Dock ("围绕此文件提问")
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp),
                ) {
                    if (quickAskExpanded) {
                        NeumorphSurface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RemoteUi.CardShape,
                            shadowScale = 0.65f,
                            contentPadding = 14.dp,
                            contentInset = 2.dp,
                        ) {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        "@${previewFile.relPath}",
                                        style = MaterialTheme.typography.labelSmall.copy(
                                            fontFamily = FontFamily.Monospace,
                                            fontWeight = FontWeight.SemiBold,
                                        ),
                                        color = accent,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Text(
                                        L10n.tr("收起"),
                                        style = MaterialTheme.typography.labelMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(8.dp))
                                            .clickable { quickAskExpanded = false }
                                            .padding(horizontal = 8.dp, vertical = 4.dp),
                                    )
                                }

                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    quickPrompts.forEach { (label, prompt) ->
                                        NeumorphSurface(
                                            shape = CircleShape,
                                            shadowScale = 0.4f,
                                            onClick = { quickAskText = prompt },
                                        ) {
                                            Text(
                                                label,
                                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                            )
                                        }
                                    }
                                }

                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    NeumorphTextField(
                                        value = quickAskText,
                                        onValueChange = { quickAskText = it },
                                        placeholder = {
                                            Text(
                                                L10n.tr("直接发给 {0}，无需切回聊天", agentDisplayTitle),
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        },
                                        singleLine = false,
                                        maxLines = 4,
                                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                        keyboardActions = KeyboardActions(onSend = { submitQuickQuestion() }),
                                        modifier = Modifier.weight(1f),
                                    )
                                    NeumorphIconButton(
                                        onClick = ::submitQuickQuestion,
                                        icon = OrbisSymbols.ArrowUpward,
                                        contentDescription = L10n.tr("发送"),
                                        tint = accent,
                                        enabled = quickAskText.isNotBlank(),
                                        compact = true,
                                    )
                                }
                            }
                        }
                    } else {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            NeumorphSurface(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 48.dp),
                                shape = RemoteUi.ControlShape,
                                style = NeumorphStyle.Pressed,
                                shadowScale = 0.5f,
                                onClick = { quickAskExpanded = true },
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 14.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        "@",
                                        style = MaterialTheme.typography.labelLarge.copy(
                                            fontFamily = FontFamily.Monospace,
                                            fontWeight = FontWeight.SemiBold,
                                        ),
                                        color = accent,
                                    )
                                    Text(
                                        L10n.tr("围绕此文件提问"),
                                        style = MaterialTheme.typography.labelLarge,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }

                            if (activeRoot != null) {
                                NeumorphTextButton(
                                    text = L10n.tr("引用"),
                                    dismissOnClick = false,
                                    onClick = {
                                        onInsertReference(activeRoot.fullHostPath(previewFile.relPath))
                                        showToast(L10n.tr("已引用 {0}", previewFile.name))
                                    },
                                )
                            }

                            if (!isDockedSplit) {
                                NeumorphTextButton(
                                    text = L10n.tr("回对话"),
                                    filled = true,
                                    dismissOnClick = false,
                                    onClick = closeAction,
                                )
                            }
                        }
                    }
                }
            }
        } else {
            // Browser View
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(bottom = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                // Header
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = if (isDockedSplit) 6.dp else 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            L10n.tr("共享工作区"),
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        )
                        if (activeRoot != null) {
                            Text(
                                L10n.tr(if (activeRoot.readOnly) "仅查看" else "可读写"),
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.Medium),
                                color = if (activeRoot.readOnly) MaterialTheme.colorScheme.onSurfaceVariant else accent,
                            )
                        }
                        if (loading && entries.isNotEmpty()) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(13.dp),
                                strokeWidth = 1.8.dp,
                                color = accent,
                            )
                        }
                    }

                    if (activeRoot != null && !activeRoot.readOnly) {
                        Box {
                            NeumorphIconButton(
                                onClick = { uploadMenuOpen = true },
                                icon = Icons.Rounded.Upload,
                                contentDescription = L10n.tr("上传到当前目录"),
                                tint = accent,
                                enabled = !mutating,
                                compact = true,
                            )
                            NeumorphMenu(
                                expanded = uploadMenuOpen,
                                onDismissRequest = { uploadMenuOpen = false },
                            ) {
                                NeumorphMenuItem(
                                    text = { Text(L10n.tr("上传照片")) },
                                    onClick = {
                                        uploadMenuOpen = false
                                        photoUploadLauncher.launch(
                                            PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                        )
                                    },
                                )
                                NeumorphMenuItem(
                                    text = { Text(L10n.tr("上传文件")) },
                                    onClick = {
                                        uploadMenuOpen = false
                                        fileUploadLauncher.launch(arrayOf("*/*"))
                                    },
                                )
                            }
                        }
                    }

                    if (!isDockedSplit) {
                        NeumorphIconButton(
                            onClick = { onToggleFullScreen(!fullScreen) },
                            icon = if (fullScreen) Icons.Rounded.ExpandMore else Icons.Rounded.ExpandLess,
                            contentDescription = if (fullScreen) L10n.tr("收起为半屏") else L10n.tr("展开全屏"),
                            compact = true,
                        )
                    }

                    NeumorphIconButton(
                        onClick = closeAction,
                        icon = OrbisSymbols.Close,
                        contentDescription = L10n.tr("关闭"),
                        compact = true,
                    )
                }

                LiveChatStatusBanner()

                // Authorized Root Switcher
                if (roots.isNotEmpty()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        roots.forEach { root ->
                            val selected = root.id == activeRoot?.id
                            NeumorphSurface(
                                modifier = Modifier.heightIn(min = 44.dp),
                                shape = RoundedCornerShape(12.dp),
                                style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                shadowScale = 0.45f,
                                onClick = {
                                    onClearHighlight()
                                    onListDirectory(root.id, "")
                                },
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(
                                        if (selected) OrbisSymbols.FolderFill else OrbisSymbols.Folder,
                                        contentDescription = null,
                                        tint = if (selected) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Text(
                                        root.name,
                                        style = MaterialTheme.typography.labelLarge.copy(
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                        ),
                                        color = if (selected) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                }

                // Breadcrumb + View Mode Switch
                if (activeRoot != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .horizontalScroll(rememberScrollState()),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                activeRoot.name,
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontFamily = FontFamily.Monospace,
                                    fontWeight = if (currentRelPath.isEmpty()) FontWeight.SemiBold else FontWeight.Normal,
                                ),
                                color = if (currentRelPath.isEmpty()) MaterialTheme.colorScheme.onSurface
                                else MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable {
                                        onClearHighlight()
                                        onListDirectory(activeRoot.id, "")
                                    }
                                    .padding(horizontal = 6.dp, vertical = 8.dp),
                            )
                            val segments = currentRelPath.split('/').filter { it.isNotEmpty() }
                            segments.forEachIndexed { idx, seg ->
                                Text(
                                    "/",
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                    color = palette.faint,
                                )
                                val isLast = idx == segments.lastIndex
                                val targetRel = segments.take(idx + 1).joinToString("/")
                                Text(
                                    seg,
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontFamily = FontFamily.Monospace,
                                        fontWeight = if (isLast) FontWeight.SemiBold else FontWeight.Normal,
                                    ),
                                    color = if (isLast) MaterialTheme.colorScheme.onSurface
                                    else MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable {
                                            onClearHighlight()
                                            onListDirectory(activeRoot.id, targetRel)
                                        }
                                        .padding(horizontal = 6.dp, vertical = 8.dp),
                                )
                            }
                        }

                        NeumorphIconButton(
                            onClick = { isGridView = !isGridView },
                            icon = if (isGridView) Icons.Rounded.ViewList else Icons.Rounded.GridView,
                            contentDescription = if (isGridView) L10n.tr("切换为列表") else L10n.tr("切换为网格"),
                            compact = true,
                        )
                    }
                }

                // Search Bar (in full-screen, tablet split, or whenever directory is truncated)
                if (fullScreen || isDockedSplit || truncated || searchQuery.isNotEmpty()) {
                    NeumorphTextField(
                        value = searchQuery,
                        onValueChange = { searchQuery = it },
                        placeholder = {
                            Text(
                                if (truncated) L10n.tr("搜索当前目录全部文件")
                                else L10n.tr("搜索当前目录文件"),
                            )
                        },
                        leadingIcon = {
                            Icon(
                                OrbisSymbols.Search,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        },
                        trailingIcon = if (searchQuery.isNotEmpty()) {
                            {
                                Icon(
                                    OrbisSymbols.Close,
                                    contentDescription = L10n.tr("关闭"),
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .clickable { searchQuery = "" }
                                        .padding(4.dp),
                                )
                            }
                        } else null,
                        singleLine = true,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                    )
                }

                // Inline Rename Bar
                val activeRenameRel = renamingRelPath
                if (activeRenameRel != null && activeRoot != null && !activeRoot.readOnly) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        NeumorphTextField(
                            value = renameDraft,
                            onValueChange = { renameDraft = it },
                            placeholder = { Text(L10n.tr("输入新名称")) },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                        )
                        NeumorphTextButton(
                            text = L10n.tr("保存"),
                            filled = true,
                            dismissOnClick = false,
                            onClick = {
                                val trimmed = renameDraft.trim()
                                if (trimmed.isNotEmpty()) {
                                    onRenameEntry(activeRoot.id, activeRenameRel, trimmed)
                                }
                                renamingRelPath = null
                            },
                        )
                        NeumorphTextButton(
                            text = L10n.tr("取消"),
                            dismissOnClick = false,
                            onClick = { renamingRelPath = null },
                        )
                    }
                }

                // Main Directory Content
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                ) {
                    when {
                        !error.isNullOrBlank() && entries.isEmpty() -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(24.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
                            ) {
                                Text(
                                    error,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.error,
                                    textAlign = TextAlign.Center,
                                )
                                NeumorphTextButton(
                                    text = L10n.tr("重试"),
                                    icon = OrbisSymbols.Refresh,
                                    dismissOnClick = false,
                                    onClick = {
                                        if (activeRoot != null) {
                                            val trimmed = searchQuery.trim()
                                            if (trimmed.isNotEmpty() && onSearchDirectory != null) {
                                                onSearchDirectory(activeRoot.id, currentRelPath, trimmed)
                                            } else {
                                                onListDirectory(activeRoot.id, currentRelPath)
                                            }
                                        } else onRefreshRoots()
                                    },
                                )
                            }
                        }

                        loading && entries.isEmpty() -> {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.5.dp)
                            }
                        }

                        roots.isEmpty() -> {
                            Column(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .padding(28.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterVertically),
                            ) {
                                Icon(
                                    OrbisSymbols.Folder,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(34.dp),
                                )
                                Text(
                                    L10n.tr("电脑尚未添加共享文件夹"),
                                    style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                                )
                                Text(
                                    L10n.tr("请在电脑端 Orbis 的「工作区」页面添加要共享的文件夹"),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center,
                                )
                            }
                        }

                        filteredEntries.isEmpty() -> {
                            Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                                if (loading) {
                                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                                } else {
                                    val q = searchQuery.trim()
                                    Text(
                                        if (q.isNotEmpty()) L10n.tr("没有匹配「{0}」的文件", q)
                                        else L10n.tr("当前目录没有文件"),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        }

                        isGridView -> {
                            LazyVerticalGrid(
                                columns = GridCells.Fixed(2),
                                modifier = Modifier.fillMaxSize(),
                                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                items(filteredEntries, key = { it.relPath }) { entry ->
                                    SharedWorkspaceGridCard(
                                        entry = entry,
                                        root = activeRoot,
                                        thumbnail = activeRoot?.let {
                                            thumbnails[sharedWorkspaceThumbnailKey(it.id, entry.relPath, entry.modifiedAtMs)]
                                        },
                                        highlighted = highlightedRelPath == entry.relPath,
                                        accent = accent,
                                        onTap = {
                                            val root = activeRoot ?: return@SharedWorkspaceGridCard
                                            onClearHighlight()
                                            if (entry.isDirectory) {
                                                onListDirectory(root.id, entry.relPath)
                                            } else {
                                                if (!isDockedSplit) onToggleFullScreen(true)
                                                imageScale = 1f
                                                imageOffset = Offset.Zero
                                                markdownRendered = true
                                                onOpenFile(root.id, entry.relPath)
                                            }
                                        },
                                        onInsertReference = {
                                            val root = activeRoot ?: return@SharedWorkspaceGridCard
                                            onInsertReference(root.fullHostPath(entry.relPath))
                                            showToast(L10n.tr("已引用 {0}", entry.name))
                                        },
                                        onStartRename = {
                                            renamingRelPath = entry.relPath
                                            renameDraft = entry.name
                                        },
                                        onRequestThumbnail = {
                                            val root = activeRoot ?: return@SharedWorkspaceGridCard
                                            if (entry.previewKind == "image") {
                                                onRequestThumbnail(root.id, entry)
                                            }
                                        },
                                    )
                                }

                                if (truncated && searchQuery.isBlank()) {
                                    item(span = { GridItemSpan(maxLineSpan) }, key = "__sw_truncated_footer__") {
                                        TruncationFooter()
                                    }
                                }
                            }
                        }

                        else -> {
                            LazyColumn(
                                modifier = Modifier.fillMaxSize(),
                                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                items(filteredEntries, key = { it.relPath }) { entry ->
                                    SharedWorkspaceListRow(
                                        entry = entry,
                                        root = activeRoot,
                                        thumbnail = activeRoot?.let {
                                            thumbnails[sharedWorkspaceThumbnailKey(it.id, entry.relPath, entry.modifiedAtMs)]
                                        },
                                        highlighted = highlightedRelPath == entry.relPath,
                                        accent = accent,
                                        onTap = {
                                            val root = activeRoot ?: return@SharedWorkspaceListRow
                                            onClearHighlight()
                                            if (entry.isDirectory) {
                                                onListDirectory(root.id, entry.relPath)
                                            } else {
                                                if (!isDockedSplit) onToggleFullScreen(true)
                                                imageScale = 1f
                                                imageOffset = Offset.Zero
                                                markdownRendered = true
                                                onOpenFile(root.id, entry.relPath)
                                            }
                                        },
                                        onInsertReference = {
                                            val root = activeRoot ?: return@SharedWorkspaceListRow
                                            onInsertReference(root.fullHostPath(entry.relPath))
                                            showToast(L10n.tr("已引用 {0}", entry.name))
                                        },
                                        onStartRename = {
                                            renamingRelPath = entry.relPath
                                            renameDraft = entry.name
                                        },
                                        onRequestThumbnail = {
                                            val root = activeRoot ?: return@SharedWorkspaceListRow
                                            if (entry.previewKind == "image") {
                                                onRequestThumbnail(root.id, entry)
                                            }
                                        },
                                    )
                                }

                                if (truncated && searchQuery.isBlank()) {
                                    item(key = "__sw_truncated_footer__") {
                                        TruncationFooter()
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Transient Neumorphic Feedback Toast
        AnimatedVisibility(
            visible = feedbackToast != null,
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(start = 20.dp, end = 20.dp, bottom = if (previewFile != null) 82.dp else 20.dp),
        ) {
            val msg = feedbackToast ?: ""
            OrbisModalSurface(
                shape = RemoteUi.ControlShape,
                contentPadding = 0.dp,
            ) {
                Text(
                    msg,
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                    color = MaterialTheme.colorScheme.onSurface,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                )
            }
        }
    }
}

private fun sharedEntryIcon(entry: SharedWorkspaceEntryUi): ImageVector {
    if (entry.isDirectory) return OrbisSymbols.FolderFill
    return when (entry.previewKind) {
        "image" -> Icons.Rounded.Image
        "pdf" -> Icons.Rounded.PictureAsPdf
        "text", "html" -> Icons.Rounded.Code
        else -> Icons.Rounded.InsertDriveFile
    }
}

private fun sharedEntrySubtitle(entry: SharedWorkspaceEntryUi): String {
    val relTime = formatSharedWorkspaceRelativeTime(entry.modifiedAtMs)
    return if (entry.isDirectory) {
        val countPart = entry.itemCount?.let { L10n.tr("{0} 项", it) } ?: L10n.tr("文件夹")
        if (relTime.isEmpty()) countPart else "$countPart  $relTime"
    } else {
        val sizePart = formatSharedFileSize(entry.sizeBytes)
        if (relTime.isEmpty()) sizePart else "$sizePart  $relTime"
    }
}

@Composable
private fun SharedWorkspaceGridCard(
    entry: SharedWorkspaceEntryUi,
    root: SharedWorkspaceRootUi?,
    thumbnail: ImageBitmap?,
    highlighted: Boolean,
    accent: Color,
    onTap: () -> Unit,
    onInsertReference: () -> Unit,
    onStartRename: () -> Unit,
    onRequestThumbnail: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }

    LaunchedEffect(root?.id, entry.relPath, entry.modifiedAtMs) {
        onRequestThumbnail()
    }

    Box {
        NeumorphSurface(
            modifier = Modifier
                .fillMaxWidth()
                .then(
                    if (highlighted) Modifier.border(BorderStroke(1.5.dp, accent), RemoteUi.ControlShape)
                    else Modifier,
                ),
            shape = RemoteUi.ControlShape,
            style = if (highlighted) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = 0.5f,
            onClick = onTap,
            onLongClick = { menuOpen = true },
            contentPadding = 10.dp,
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(92.dp),
                ) {
                    NeumorphSurface(
                        modifier = Modifier.fillMaxSize(),
                        shape = RoundedCornerShape(10.dp),
                        style = NeumorphStyle.Pressed,
                        shadowScale = 0.4f,
                    ) {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            if (thumbnail != null) {
                                Image(
                                    bitmap = thumbnail,
                                    contentDescription = entry.name,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .clip(RoundedCornerShape(10.dp)),
                                )
                            } else {
                                Icon(
                                    sharedEntryIcon(entry),
                                    contentDescription = null,
                                    tint = if (entry.isDirectory) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(28.dp),
                                )
                            }
                        }
                    }

                    if (entry.isRecentlyGenerated()) {
                        Text(
                            L10n.tr("新生成"),
                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                            color = accent,
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .padding(6.dp)
                                .background(MaterialTheme.colorScheme.surface.copy(alpha = 0.92f), CircleShape)
                                .padding(horizontal = 8.dp, vertical = 3.dp),
                        )
                    }
                }

                Text(
                    entry.name,
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                Text(
                    sharedEntrySubtitle(entry),
                    style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                )
            }
        }

        NeumorphMenu(
            expanded = menuOpen,
            onDismissRequest = { menuOpen = false },
        ) {
            if (!entry.isDirectory) {
                NeumorphMenuItem(
                    text = { Text(L10n.tr("直接预览")) },
                    onClick = {
                        menuOpen = false
                        onTap()
                    },
                )
            }
            NeumorphMenuItem(
                text = { Text(L10n.tr("引用到输入框")) },
                onClick = {
                    menuOpen = false
                    onInsertReference()
                },
            )
            if (root != null && !root.readOnly) {
                NeumorphMenuItem(
                    text = { Text(L10n.tr("重命名")) },
                    onClick = {
                        menuOpen = false
                        onStartRename()
                    },
                )
            }
        }
    }
}

@Composable
private fun SharedWorkspaceListRow(
    entry: SharedWorkspaceEntryUi,
    root: SharedWorkspaceRootUi?,
    thumbnail: ImageBitmap?,
    highlighted: Boolean,
    accent: Color,
    onTap: () -> Unit,
    onInsertReference: () -> Unit,
    onStartRename: () -> Unit,
    onRequestThumbnail: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }

    LaunchedEffect(root?.id, entry.relPath, entry.modifiedAtMs) {
        onRequestThumbnail()
    }

    Box {
        NeumorphSurface(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 56.dp)
                .then(
                    if (highlighted) Modifier.border(BorderStroke(1.5.dp, accent), RemoteUi.ControlShape)
                    else Modifier,
                ),
            shape = RemoteUi.ControlShape,
            style = if (highlighted) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = 0.5f,
            onClick = onTap,
            onLongClick = { menuOpen = true },
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                NeumorphSurface(
                    modifier = Modifier.size(40.dp),
                    shape = RoundedCornerShape(10.dp),
                    style = NeumorphStyle.Pressed,
                    shadowScale = 0.4f,
                ) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        if (thumbnail != null) {
                            Image(
                                bitmap = thumbnail,
                                contentDescription = entry.name,
                                contentScale = ContentScale.Crop,
                                modifier = Modifier
                                    .fillMaxSize()
                                    .clip(RoundedCornerShape(10.dp)),
                            )
                        } else {
                            Icon(
                                sharedEntryIcon(entry),
                                contentDescription = null,
                                tint = if (entry.isDirectory) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }

                Column(Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            entry.name,
                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (entry.isRecentlyGenerated()) {
                            Text(
                                L10n.tr("新生成"),
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = accent,
                            )
                        }
                    }
                    Text(
                        sharedEntrySubtitle(entry),
                        style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                }

                if (entry.isDirectory) {
                    Icon(
                        OrbisSymbols.ChevronRight,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp),
                    )
                } else if (root != null) {
                    NeumorphSurface(
                        shape = RoundedCornerShape(10.dp),
                        shadowScale = 0.35f,
                        onClick = onInsertReference,
                    ) {
                        Text(
                            L10n.tr("引用"),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                            color = accent,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        )
                    }
                }
            }
        }

        NeumorphMenu(
            expanded = menuOpen,
            onDismissRequest = { menuOpen = false },
        ) {
            if (!entry.isDirectory) {
                NeumorphMenuItem(
                    text = { Text(L10n.tr("直接预览")) },
                    onClick = {
                        menuOpen = false
                        onTap()
                    },
                )
            }
            NeumorphMenuItem(
                text = { Text(L10n.tr("引用到输入框")) },
                onClick = {
                    menuOpen = false
                    onInsertReference()
                },
            )
            if (root != null && !root.readOnly) {
                NeumorphMenuItem(
                    text = { Text(L10n.tr("重命名")) },
                    onClick = {
                        menuOpen = false
                        onStartRename()
                    },
                )
            }
        }
    }
}

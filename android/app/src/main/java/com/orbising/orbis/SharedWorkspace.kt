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
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.DesktopWindows
import androidx.compose.material.icons.rounded.GridView
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.PictureAsPdf
import androidx.compose.material.icons.rounded.Star
import androidx.compose.material.icons.rounded.StarBorder
import androidx.compose.material.icons.rounded.Storage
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
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.util.Locale

const val SHARED_WORKSPACE_DRIVES_PATH = ":drives:"

data class SharedWorkspaceRootUi(
    val kind: String,
    val name: String,
    val path: String,
) {
    val id: String get() = "$kind:$path"
}

data class SharedWorkspaceEntryUi(
    val name: String,
    val path: String,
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
    val path: String,
    val parentPath: String? = null,
    val entries: List<SharedWorkspaceEntryUi>,
    val truncated: Boolean = false,
    val totalEntries: Int? = null,
)

data class SharedWorkspaceFileContentUi(
    val path: String,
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

data class SharedWorkspacePathSegment(
    val label: String,
    val targetPath: String,
)

internal object SharedWorkspaceFavoritesStore {
    private const val PREFS_NAME = "orbis_workspace_favorites"

    private fun key(hostId: String?): String =
        "favorites:${hostId?.takeIf { it.isNotBlank() } ?: "default"}"

    fun load(context: Context, hostId: String?): List<String> {
        val raw = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(key(hostId), null)
            ?: return emptyList()
        return runCatching {
            val arr = Json.parseToJsonElement(raw) as? JsonArray ?: return@runCatching emptyList()
            arr.mapNotNull { (it as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty) }
        }.getOrDefault(emptyList())
    }

    fun toggle(context: Context, hostId: String?, path: String): List<String> {
        val trimmed = path.trim()
        if (trimmed.isEmpty() || trimmed == SHARED_WORKSPACE_DRIVES_PATH) {
            return load(context, hostId)
        }
        val current = load(context, hostId).toMutableList()
        val existingIdx = current.indexOf(trimmed)
        if (existingIdx >= 0) {
            current.removeAt(existingIdx)
        } else {
            current.add(0, trimmed)
            while (current.size > 16) {
                current.removeAt(current.lastIndex)
            }
        }
        val encoded = buildJsonArray { current.forEach { add(it) } }.toString()
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(key(hostId), encoded)
            .apply()
        return current
    }
}

fun sharedWorkspaceThumbnailKey(path: String, modifiedAtMs: Long): String =
    "$path:$modifiedAtMs"

fun sharedWorkspaceDirCacheKey(path: String): String =
    path

fun sharedWorkspacePathSegments(path: String): List<SharedWorkspacePathSegment> {
    val trimmed = path.trim()
    if (trimmed.isEmpty()) return emptyList()
    if (trimmed == SHARED_WORKSPACE_DRIVES_PATH) {
        return listOf(SharedWorkspacePathSegment(L10n.tr("全部磁盘"), SHARED_WORKSPACE_DRIVES_PATH))
    }
    if (trimmed.length >= 2 && trimmed[1] == ':') {
        val normalized = trimmed.replace('/', '\\')
        val parts = normalized.split('\\').filter { it.isNotEmpty() }
        val drive = parts.firstOrNull() ?: return listOf(SharedWorkspacePathSegment(trimmed, trimmed))
        val driveRoot = "$drive\\"
        val result = ArrayList<SharedWorkspacePathSegment>(parts.size)
        result.add(SharedWorkspacePathSegment(driveRoot, driveRoot))
        var acc = drive
        for (seg in parts.drop(1)) {
            acc = "$acc\\$seg"
            result.add(SharedWorkspacePathSegment(seg, acc))
        }
        return result
    }
    val parts = trimmed.split('/').filter { it.isNotEmpty() }
    val result = ArrayList<SharedWorkspacePathSegment>(parts.size + 1)
    result.add(SharedWorkspacePathSegment("/", "/"))
    var acc = ""
    for (seg in parts) {
        acc = "$acc/$seg"
        result.add(SharedWorkspacePathSegment(seg, acc))
    }
    return result
}

fun sharedWorkspaceFolderDisplayName(path: String): String {
    val trimmed = path.trim()
    if (trimmed.isEmpty() || trimmed == "/") return "/"
    if (trimmed == SHARED_WORKSPACE_DRIVES_PATH) return L10n.tr("全部磁盘")
    val normalized = trimmed.replace('\\', '/').trim('/')
    if (normalized.isEmpty()) return trimmed
    return normalized.substringAfterLast('/', trimmed)
}

fun sharedWorkspaceParentDirectory(hostPath: String): String {
    val trimmed = hostPath.trim()
    if (trimmed.isEmpty()) return ""
    if (trimmed.contains('\\') && !trimmed.contains('/')) {
        val cleaned = if (trimmed.length > 3 && trimmed.endsWith('\\')) trimmed.dropLast(1) else trimmed
        val idx = cleaned.lastIndexOf('\\')
        if (idx < 0) return cleaned
        val prefix = cleaned.substring(0, idx)
        if (prefix.length == 2 && prefix[1] == ':') return "$prefix\\"
        return prefix.ifEmpty { cleaned }
    }
    val cleaned = if (trimmed.length > 1 && trimmed.endsWith('/')) trimmed.dropLast(1) else trimmed
    val idx = cleaned.lastIndexOf('/')
    if (idx <= 0) return "/"
    return cleaned.substring(0, idx)
}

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
    path: String,
    query: String = "",
    offset: Int = 0,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.list")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("path", path)
    val trimmedQuery = query.trim()
    if (trimmedQuery.isNotEmpty()) put("query", trimmedQuery.take(256))
    if (offset > 0) put("offset", offset)
}

fun buildSharedWorkspaceReadFilePayload(
    protocolVersion: Int,
    requestId: String,
    path: String,
    maxBytes: Int? = null,
    thumbnailMaxPx: Int? = null,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.read_file")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("path", path)
    if (maxBytes != null) put("maxBytes", maxBytes)
    if (thumbnailMaxPx != null) put("thumbnailMaxPx", thumbnailMaxPx)
}

fun buildSharedWorkspaceWriteFilePayload(
    protocolVersion: Int,
    requestId: String,
    directoryPath: String,
    fileName: String,
    encoding: String,
    content: String,
    overwrite: Boolean = true,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.write_file")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("directoryPath", directoryPath)
    put("fileName", fileName)
    put("encoding", encoding)
    put("content", content)
    put("overwrite", overwrite)
}

fun buildSharedWorkspaceRenamePayload(
    protocolVersion: Int,
    requestId: String,
    path: String,
    newName: String,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.rename")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("path", path)
    put("newName", newName)
}

fun parseSharedWorkspaceRoots(raw: JsonObject): List<SharedWorkspaceRootUi> {
    val arr = raw["roots"] as? JsonArray ?: return emptyList()
    return arr.mapNotNull { elem ->
        val obj = elem as? JsonObject ?: return@mapNotNull null
        val kind = (obj["kind"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        val name = (obj["name"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        val path = (obj["path"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        SharedWorkspaceRootUi(
            kind = kind,
            name = name,
            path = path,
        )
    }
}

// The request ID and the listing are a single state transition under HostConnection's
// writer lock. A timeout, newer navigation or duplicate receipt can only win once.
internal fun RemoteState.expireSharedWorkspaceList(requestId: String): RemoteState {
    if (requestId != sharedWorkspaceListReqId) return this
    return copy(
        sharedWorkspaceListReqId = null,
        listedWorkspacePath = null,
        sharedWorkspaceLoading = false,
        sharedWorkspaceLoadingMore = false,
        sharedWorkspaceError = if (sharedWorkspaceEntries.isEmpty()) L10n.tr("请求响应较慢，点击重试") else sharedWorkspaceError,
    )
}

internal fun RemoteState.finishSharedWorkspaceList(message: JsonObject): RemoteState {
    val id = (message["requestId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    if (id.isNullOrEmpty() || id != sharedWorkspaceListReqId) return this
    val listedPath = (message["path"] as? JsonPrimitive)?.contentOrNull
    val path = listedPath ?: sharedWorkspaceCurrentPath
    val parent = (message["parentPath"] as? JsonPrimitive)?.contentOrNull
    val offset = (message["offset"] as? JsonPrimitive)?.intOrNull ?: 0
    if ((message["ok"] as? JsonPrimitive)?.booleanOrNull != true) {
        val failed = copy(
            sharedWorkspaceListReqId = null,
            listedWorkspacePath = null,
            sharedWorkspaceLoading = false,
            sharedWorkspaceLoadingMore = false,
            sharedWorkspaceError = (message["error"] as? JsonPrimitive)?.contentOrNull ?: L10n.tr("目录不可读"),
        )
        return if (offset > 0) failed else failed.copy(
            sharedWorkspaceCurrentPath = path.ifEmpty { sharedWorkspaceCurrentPath },
            sharedWorkspaceParentPath = parent,
            sharedWorkspaceEntries = emptyList(),
            sharedWorkspaceTruncated = false,
            sharedWorkspaceTotalEntries = null,
        )
    }
    val entries = parseSharedWorkspaceEntries(message)
    val query = (message["query"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
    val truncated = (message["truncated"] as? JsonPrimitive)?.booleanOrNull ?: false
    val total = (message["totalEntries"] as? JsonPrimitive)?.intOrNull
    val merged = if (offset > 0 && path == sharedWorkspaceCurrentPath) {
        val seen = sharedWorkspaceEntries.mapTo(HashSet()) { it.path }
        sharedWorkspaceEntries + entries.filter { seen.add(it.path) }
    } else entries
    val cache = if (query.isEmpty() && path.isNotEmpty()) {
        val map = LinkedHashMap(sharedWorkspaceDirectoryCache)
        val key = sharedWorkspaceDirCacheKey(path)
        map.remove(key)
        map[key] = SharedWorkspaceDirectorySnapshot(path, parent, merged, truncated, total)
        while (map.size > 24) map.remove(map.keys.first())
        map
    } else sharedWorkspaceDirectoryCache
    return copy(
        sharedWorkspaceListReqId = null,
        listedWorkspacePath = listedPath,
        sharedWorkspaceCurrentPath = path,
        sharedWorkspaceParentPath = parent,
        sharedWorkspaceEntries = merged,
        sharedWorkspaceTruncated = truncated,
        sharedWorkspaceTotalEntries = total,
        sharedWorkspaceDirectoryCache = cache,
        sharedWorkspaceLoading = false,
        sharedWorkspaceLoadingMore = false,
        sharedWorkspaceError = null,
    )
}

fun parseSharedWorkspaceEntries(raw: JsonObject): List<SharedWorkspaceEntryUi> {
    val arr = raw["entries"] as? JsonArray ?: return emptyList()
    return arr.mapNotNull { elem ->
        val obj = elem as? JsonObject ?: return@mapNotNull null
        val name = (obj["name"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        val path = (obj["path"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        SharedWorkspaceEntryUi(
            name = name,
            path = path,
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
    val path = (raw["path"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return null
    val name = (raw["name"] as? JsonPrimitive)?.contentOrNull ?: sharedWorkspaceFolderDisplayName(path)

    if (!ok) {
        if (!tooLarge) return null
        return SharedWorkspaceFileContentUi(
            path = path,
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
        path = path,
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

private data class WorkspaceQuickPill(
    val id: String,
    val title: String,
    val icon: ImageVector,
    val path: String,
    val isFavorite: Boolean = false,
)

private fun quickRootIcon(kind: String): ImageVector = when (kind) {
    "home" -> Icons.Rounded.Home
    "desktop" -> Icons.Rounded.DesktopWindows
    "downloads" -> OrbisSymbols.Download
    "documents" -> OrbisSymbols.Description
    else -> Icons.Rounded.Storage
}

@Composable
fun SharedWorkspaceSheetContent(
    roots: List<SharedWorkspaceRootUi>,
    entries: List<SharedWorkspaceEntryUi>,
    truncated: Boolean = false,
    totalEntries: Int? = null,
    currentPath: String,
    parentPath: String? = null,
    sessionCwd: String = "",
    sessionCwds: List<String> = emptyList(),
    botRuntimeId: String? = null,
    botFolderTarget: BotFolderTarget? = null,
    botFolderSave: BotFolderSave? = null,
    onAddBotFolder: (BotFolderSave) -> Boolean = { false },
    loading: Boolean,
    loadingMore: Boolean = false,
    appliedSearchQuery: String = "",
    mutating: Boolean = false,
    highlightedPath: String? = null,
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
    onListDirectory: (String) -> Unit,
    onSearchDirectory: ((String, String) -> Unit)? = null,
    onLoadMore: (() -> Unit)? = null,
    onOpenFile: (String) -> Unit,
    onDownloadFile: (String) -> Boolean = { false },
    onCancelDownload: (String) -> Unit = {},
    onRequestThumbnail: (SharedWorkspaceEntryUi) -> Unit = {},
    onWriteFile: (String, String, ByteArray) -> Unit = { _, _, _ -> },
    onRenameEntry: (String, String) -> Unit = { _, _ -> },
    onClearHighlight: () -> Unit = {},
    onClosePreview: () -> Unit,
    onQuickAsk: (String) -> Unit,
    onInsertReference: (String) -> Unit = {},
    onClose: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptic = LocalHapticFeedback.current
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
    var lastToastText by remember { mutableStateOf("") }
    var toastNonce by remember { mutableIntStateOf(0) }

    var favoritePaths by remember(hostId) {
        mutableStateOf(SharedWorkspaceFavoritesStore.load(context, hostId))
    }
    var recentlyFavoritedPath by remember { mutableStateOf<String?>(null) }
    var favoritePulseNonce by remember { mutableIntStateOf(0) }
    val starScale = remember { Animatable(1f) }
    val starRotation = remember { Animatable(0f) }
    val quickPillsListState = rememberLazyListState()
    var pathJumpEditing by remember { mutableStateOf(false) }
    var pathJumpDraft by remember { mutableStateOf("") }
    var uploadMenuOpen by remember { mutableStateOf(false) }
    var renamingPath by remember { mutableStateOf<String?>(null) }
    var renameDraft by remember { mutableStateOf("") }

    val isAgentWorking = runtimeStatus in setOf("running", "compacting", "starting", "background")
    var hasUnreadReply by remember { mutableStateOf(false) }
    var wasWorking by remember { mutableStateOf(isAgentWorking) }
    var lastMessageCount by remember { mutableIntStateOf(messageCount) }
    // Binding the first project changes sessionCwd but must not navigate away from the listing.
    val workspaceOwner = botRuntimeId ?: sessionCwd.trim()
    var lastWorkspaceOwner by remember { mutableStateOf(workspaceOwner) }
    var folderToAdd by remember(hostId, botRuntimeId, currentPath) { mutableStateOf<BotFolderSave?>(null) }
    var submittedFolderId by remember(hostId, botRuntimeId) { mutableStateOf<String?>(null) }

    val canWriteCurrentDirectory = currentPath.isNotBlank() && currentPath != SHARED_WORKSPACE_DRIVES_PATH
    val isCurrentPathFavorited = currentPath.isNotBlank() && currentPath in favoritePaths

    fun showToast(message: String) {
        lastToastText = message
        feedbackToast = message
        toastNonce++
    }

    folderToAdd?.let { save ->
        NeumorphDialog(
            onDismissRequest = { folderToAdd = null },
            title = { Text(L10n.tr("添加到此 Bot 的负责目录")) },
            text = { Text(save.confirmation) },
            dismissButton = { NeumorphTextButton(L10n.tr("取消"), { folderToAdd = null }) },
            confirmButton = {
                NeumorphTextButton(L10n.tr("确认添加"), onClick = {
                    folderToAdd = null
                    if (save.target == botFolderTarget && onAddBotFolder(save)) {
                        submittedFolderId = save.id
                        showToast(L10n.tr("正在保存负责目录…"))
                    } else {
                        showToast(L10n.tr("Bot 或目录已变化，请重新确认"))
                    }
                }, modifier = Modifier.testTag("workspace-confirm-bot-folder"))
            },
        )
    }
    LaunchedEffect(botFolderSave, submittedFolderId) {
        if (botFolderSave != null && botFolderSave.id == submittedFolderId && botFolderSave.feedback != null) {
            submittedFolderId = null
            showToast(botFolderSave.feedback)
        }
    }

    fun toggleFavorite(path: String, displayName: String = sharedWorkspaceFolderDisplayName(path)) {
        val wasFavorited = path in favoritePaths
        favoritePaths = SharedWorkspaceFavoritesStore.toggle(context, hostId, path)
        if (!wasFavorited) {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            recentlyFavoritedPath = path
            favoritePulseNonce++
            showToast(L10n.tr("已收藏「{0}」到快捷栏", displayName))
            scope.launch {
                if (path == currentPath) {
                    launch {
                        starScale.snapTo(1.32f)
                        starScale.animateTo(1f, OrbisMotion.pop())
                    }
                    launch {
                        starRotation.snapTo(-22f)
                        starRotation.animateTo(0f, OrbisMotion.pop())
                    }
                }
                delay(60)
                quickPillsListState.animateScrollToItem(0)
            }
        } else {
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            if (recentlyFavoritedPath == path) recentlyFavoritedPath = null
            showToast(L10n.tr("已取消收藏「{0}」", displayName))
            if (path == currentPath) {
                scope.launch {
                    starScale.snapTo(0.84f)
                    starScale.animateTo(1f, OrbisMotion.pop())
                }
            }
        }
    }

    fun submitPathJump() {
        val target = pathJumpDraft.trim()
        pathJumpEditing = false
        onClearHighlight()
        onListDirectory(target)
    }

    fun refreshCurrentFolder() {
        val target = currentPath.ifBlank { sessionCwd.trim() }
        val trimmed = searchQuery.trim()
        if (trimmed.isNotEmpty() && onSearchDirectory != null) {
            onSearchDirectory(target, trimmed)
        } else {
            onListDirectory(target)
        }
    }

    val quickPills = remember(sessionCwd, sessionCwds, roots, favoritePaths) {
        val list = ArrayList<WorkspaceQuickPill>()
        val seen = HashSet<String>()
        val cleanedCwds = sessionCwds.map { it.trim() }.filter { it.isNotEmpty() }
        if (cleanedCwds.isNotEmpty()) {
            cleanedCwds.forEachIndexed { idx, dir ->
                if (seen.add(dir)) {
                    list.add(
                        WorkspaceQuickPill(
                            id = "bot-dir-$idx",
                            title = sharedWorkspaceFolderDisplayName(dir),
                            icon = OrbisSymbols.FolderFill,
                            path = dir,
                        ),
                    )
                }
            }
        } else {
            val trimmedCwd = sessionCwd.trim()
            if (trimmedCwd.isNotEmpty()) {
                seen.add(trimmedCwd)
                list.add(
                    WorkspaceQuickPill(
                        id = "session-cwd",
                        title = L10n.tr("当前会话"),
                        icon = OrbisSymbols.Terminal,
                        path = trimmedCwd,
                    ),
                )
            }
        }
        for (fav in favoritePaths) {
            if (!seen.add(fav)) continue
            list.add(
                WorkspaceQuickPill(
                    id = "fav:$fav",
                    title = sharedWorkspaceFolderDisplayName(fav),
                    icon = Icons.Rounded.Star,
                    path = fav,
                    isFavorite = true,
                ),
            )
        }
        for (root in roots) {
            if (!seen.add(root.path)) continue
            list.add(
                WorkspaceQuickPill(
                    id = root.id,
                    title = L10n.tr(root.name),
                    icon = quickRootIcon(root.kind),
                    path = root.path,
                ),
            )
        }
        list
    }

    LaunchedEffect(toastNonce) {
        if (feedbackToast != null) {
            delay(2400)
            feedbackToast = null
        }
    }

    LaunchedEffect(favoritePulseNonce) {
        if (recentlyFavoritedPath != null) {
            delay(1150)
            recentlyFavoritedPath = null
        }
    }

    LaunchedEffect(Unit) {
        if (roots.isEmpty()) {
            onRefreshRoots()
        }
        if (currentPath.isEmpty()) {
            onListDirectory(sessionCwd.trim())
        }
    }

    LaunchedEffect(workspaceOwner) {
        if (workspaceOwner == lastWorkspaceOwner) return@LaunchedEffect
        lastWorkspaceOwner = workspaceOwner
        val next = sessionCwd.trim()
        if (next.isNotEmpty()) {
            onClosePreview()
            onClearHighlight()
            onListDirectory(next)
        }
    }

    LaunchedEffect(currentPath) {
        searchQuery = ""
        hadActiveRemoteSearch = false
        renamingPath = null
    }

    LaunchedEffect(currentPath, searchQuery) {
        if (currentPath.isEmpty()) return@LaunchedEffect
        val searchFn = onSearchDirectory ?: return@LaunchedEffect
        val trimmed = searchQuery.trim()
        if (trimmed.isNotEmpty()) {
            delay(240)
            hadActiveRemoteSearch = true
            searchFn(currentPath, trimmed)
        } else if (hadActiveRemoteSearch) {
            hadActiveRemoteSearch = false
            searchFn(currentPath, "")
        }
    }

    LaunchedEffect(isAgentWorking) {
        if (isAgentWorking) {
            hasUnreadReply = false
        } else if (wasWorking && !isAgentWorking) {
            if (!isDockedSplit) hasUnreadReply = true
            refreshCurrentFolder()
        }
        wasWorking = isAgentWorking
    }

    LaunchedEffect(messageCount) {
        if (messageCount > lastMessageCount) {
            if (!isDockedSplit && !isAgentWorking) {
                hasUnreadReply = true
                feedbackToast = null
            }
            refreshCurrentFolder()
        }
        lastMessageCount = messageCount
    }

    val photoUploadLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri ->
        val targetDir = currentPath
        if (uri != null && canWriteCurrentDirectory) {
            scope.launch {
                val loaded = readPickedUriBytes(context, uri)
                if (loaded != null) {
                    val (name, bytes) = loaded
                    onWriteFile(targetDir, name, bytes)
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
        val targetDir = currentPath
        if (uri != null && canWriteCurrentDirectory) {
            scope.launch {
                val loaded = readPickedUriBytes(context, uri)
                if (loaded != null) {
                    val (name, bytes) = loaded
                    onWriteFile(targetDir, name, bytes)
                    showToast(L10n.tr("正在上传 {0}", name))
                } else {
                    showToast(L10n.tr("无法读取所选文件"))
                }
            }
        }
    }

    val trimmedSearchQuery = searchQuery.trim()
    val isRemoteSearchPending = onSearchDirectory != null &&
        trimmedSearchQuery != appliedSearchQuery &&
        (truncated || hadActiveRemoteSearch || appliedSearchQuery.isNotEmpty())

    val filteredEntries = remember(entries, searchQuery) {
        val q = searchQuery.trim().lowercase(Locale.ROOT)
        if (q.isEmpty()) entries else entries.filter { it.name.lowercase(Locale.ROOT).contains(q) }
    }

    @Composable
    fun TruncationFooter() {
        if (truncated && !isRemoteSearchPending) {
            val hint = if (totalEntries != null && totalEntries > entries.size) {
                L10n.tr("已显示 {0} / {1} 项", entries.size, totalEntries)
            } else {
                L10n.tr("已显示 {0} 项", entries.size)
            }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 10.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = hint,
                    style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                )
                if (onLoadMore != null) {
                    NeumorphTextButton(
                        text = if (loadingMore) L10n.tr("加载中…") else L10n.tr("加载更多文件"),
                        icon = OrbisSymbols.Download,
                        enabled = !loadingMore && !loading,
                        dismissOnClick = false,
                        onClick = onLoadMore,
                    )
                }
            }
        }
    }

    @Composable
    fun LiveChatStatusBanner() {
        OrbisCollapse(expanded = !isDockedSplit && (isAgentWorking || hasUnreadReply)) {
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
            val currentIdx = siblingImages.indexOfFirst { it.path == previewFile.path }
            val relTime = formatSharedWorkspaceRelativeTime(previewFile.modifiedAtMs)
            val metaLine = if (relTime.isEmpty()) formatSharedFileSize(previewFile.sizeBytes)
            else "${formatSharedFileSize(previewFile.sizeBytes)}  $relTime"

            val fullHostPath = previewFile.path
            val downloadTask = remember(downloads, hostId, fullHostPath) {
                if (hostId != null && fullHostPath.isNotBlank()) {
                    downloads[fileDownloadTaskId(hostId, fullHostPath)]
                } else null
            }

            var downloadedPreviewBytes by remember(previewFile.path, downloadTask?.savedLocation) {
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
                val mention = computerPathReferenceText(fullHostPath)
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

                    if (previewFile.isMarkdown && (previewFile.encoding == "utf8" || effectiveBytes != null)) {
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
                        if (previewFile.truncated && fullHostPath.isNotBlank()) {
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
                            identity = previewFile.path,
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
                                    if (fullHostPath.isNotBlank()) {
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
                                        .pointerInput(previewFile.path) {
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
                                        .pointerInput(previewFile.path) {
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
                                            onOpenFile(siblingImages[currentIdx - 1].path)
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
                                            onOpenFile(siblingImages[currentIdx + 1].path)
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
                                    if (fullHostPath.isNotBlank()) {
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
                                        "@${previewFile.name}",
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

                            NeumorphTextButton(
                                text = L10n.tr("引用"),
                                dismissOnClick = false,
                                onClick = {
                                    onInsertReference(previewFile.path)
                                    showToast(L10n.tr("已引用 {0}", previewFile.name))
                                },
                            )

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
                        .then(if (!isDockedSplit) sheetDragHandleModifier() else Modifier)
                        .padding(horizontal = 16.dp, vertical = if (isDockedSplit) 6.dp else 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            L10n.tr("工作区"),
                            style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        )
                        if (loading && entries.isNotEmpty()) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(13.dp),
                                strokeWidth = 1.8.dp,
                                color = accent,
                            )
                        }
                    }

                    if (canWriteCurrentDirectory) {
                        val starTint by animateColorAsState(
                            targetValue = if (isCurrentPathFavorited) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                            animationSpec = tween(220),
                            label = "sw-star-tint",
                        )
                        Box(
                            modifier = Modifier.graphicsLayer {
                                scaleX = starScale.value
                                scaleY = starScale.value
                                rotationZ = starRotation.value
                            },
                        ) {
                            NeumorphIconButton(
                                onClick = { toggleFavorite(currentPath) },
                                icon = if (isCurrentPathFavorited) Icons.Rounded.Star else Icons.Rounded.StarBorder,
                                contentDescription = if (isCurrentPathFavorited) L10n.tr("取消常用目录") else L10n.tr("收藏当前目录"),
                                tint = starTint,
                                compact = true,
                            )
                        }
                    }

                    NeumorphIconButton(
                        onClick = {
                            if (pathJumpEditing) {
                                pathJumpEditing = false
                            } else {
                                pathJumpDraft = if (currentPath == SHARED_WORKSPACE_DRIVES_PATH) "" else currentPath
                                pathJumpEditing = true
                            }
                        },
                        icon = OrbisSymbols.Edit,
                        contentDescription = L10n.tr("输入路径跳转"),
                        tint = if (pathJumpEditing) accent else null,
                        compact = true,
                    )

                    if (canWriteCurrentDirectory) {
                        Box {
                            NeumorphIconButton(
                                onClick = { uploadMenuOpen = true },
                                icon = if (botRuntimeId == null) Icons.Rounded.Upload else OrbisSymbols.MoreHoriz,
                                contentDescription = if (botRuntimeId == null) L10n.tr("上传到当前目录") else L10n.tr("目录操作"),
                                tint = accent,
                                enabled = !mutating,
                                compact = true,
                            )
                            NeumorphMenu(
                                expanded = uploadMenuOpen,
                                onDismissRequest = { uploadMenuOpen = false },
                            ) {
                                BotFolderMenuItem(botFolderTarget, currentPath) {
                                    uploadMenuOpen = false
                                    folderToAdd = it
                                }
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



                    NeumorphIconButton(
                        onClick = closeAction,
                        icon = OrbisSymbols.Close,
                        contentDescription = L10n.tr("关闭"),
                        compact = true,
                    )
                }

                LiveChatStatusBanner()

                // Direct Path Jump Bar
                OrbisCollapse(expanded = pathJumpEditing) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        NeumorphTextField(
                            value = pathJumpDraft,
                            onValueChange = { pathJumpDraft = it },
                            placeholder = { Text(L10n.tr("输入电脑目录路径")) },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
                            keyboardActions = KeyboardActions(onGo = { submitPathJump() }),
                            modifier = Modifier.weight(1f),
                        )
                        NeumorphTextButton(
                            text = L10n.tr("前往"),
                            filled = true,
                            dismissOnClick = false,
                            onClick = ::submitPathJump,
                        )
                        NeumorphTextButton(
                            text = L10n.tr("取消"),
                            dismissOnClick = false,
                            onClick = { pathJumpEditing = false },
                        )
                    }
                }

                // Quick-Access Shortcuts & Pinned Favorites
                if (quickPills.isNotEmpty()) {
                    LazyRow(
                        state = quickPillsListState,
                        modifier = Modifier.fillMaxWidth(),
                        contentPadding = PaddingValues(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        items(quickPills, key = { it.id }) { pill ->
                            val selected = currentPath.isNotEmpty() && currentPath == pill.path
                            val isNewlyPinned = pill.isFavorite && recentlyFavoritedPath == pill.path
                            val pillScale by animateFloatAsState(
                                targetValue = if (isNewlyPinned) 1.05f else 1f,
                                animationSpec = OrbisMotion.pop(),
                                label = "sw-pill-scale",
                            )
                            val pulseBorder by animateColorAsState(
                                targetValue = if (isNewlyPinned) accent.copy(alpha = 0.65f) else Color.Transparent,
                                animationSpec = tween(if (isNewlyPinned) 180 else 420),
                                label = "sw-pill-pulse",
                            )
                            val iconTint by animateColorAsState(
                                targetValue = if (selected || pill.isFavorite) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                                animationSpec = tween(200),
                                label = "sw-pill-icon-tint",
                            )
                            val labelColor by animateColorAsState(
                                targetValue = if (selected) accent else MaterialTheme.colorScheme.onSurfaceVariant,
                                animationSpec = tween(200),
                                label = "sw-pill-label-color",
                            )
                            NeumorphSurface(
                                modifier = Modifier
                                    .animateItem(
                                        fadeInSpec = tween(220),
                                        placementSpec = spring(stiffness = 420f, dampingRatio = 0.78f),
                                        fadeOutSpec = tween(180),
                                    )
                                    .heightIn(min = 44.dp)
                                    .graphicsLayer {
                                        scaleX = pillScale
                                        scaleY = pillScale
                                    }
                                    .border(BorderStroke(1.5.dp, pulseBorder), RoundedCornerShape(12.dp)),
                                shape = RoundedCornerShape(12.dp),
                                style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                shadowScale = 0.45f,
                                onClick = {
                                    onClearHighlight()
                                    onListDirectory(pill.path)
                                },
                                onLongClick = if (pill.isFavorite) {
                                    { toggleFavorite(pill.path, pill.title) }
                                } else null,
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(
                                        pill.icon,
                                        contentDescription = null,
                                        tint = iconTint,
                                        modifier = Modifier.size(15.dp),
                                    )
                                    Text(
                                        pill.title,
                                        style = MaterialTheme.typography.labelLarge.copy(
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                        ),
                                        color = labelColor,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                }

                // Full-Disk Breadcrumb + Parent Up + View Mode Switch
                if (currentPath.isNotEmpty()) {
                    val crumbs = remember(currentPath) { sharedWorkspacePathSegments(currentPath) }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (!parentPath.isNullOrEmpty()) {
                            NeumorphIconButton(
                                onClick = {
                                    onClearHighlight()
                                    onListDirectory(parentPath)
                                },
                                icon = OrbisSymbols.ArrowUpward,
                                contentDescription = L10n.tr("上一级目录"),
                                compact = true,
                            )
                        }

                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .horizontalScroll(rememberScrollState()),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            crumbs.forEachIndexed { idx, crumb ->
                                if ((idx > 0 && crumbs.firstOrNull()?.label != "/") || idx > 1) {
                                    Text(
                                        "/",
                                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                        color = palette.faint,
                                    )
                                }
                                val isLast = idx == crumbs.lastIndex
                                Text(
                                    crumb.label,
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
                                            onListDirectory(crumb.targetPath)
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
                OrbisCollapse(expanded = fullScreen || isDockedSplit || truncated || searchQuery.isNotEmpty()) {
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
                        } else if (truncated) {
                            {
                                val countLabel = if (totalEntries != null && totalEntries > entries.size) {
                                    "${entries.size} / $totalEntries"
                                } else {
                                    "${entries.size}+"
                                }
                                Text(
                                    text = countLabel,
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontFamily = FontFamily.Monospace,
                                        fontFeatureSettings = "tnum",
                                    ),
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(end = 6.dp),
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
                val activeRenameTarget = renamingPath
                if (activeRenameTarget != null && canWriteCurrentDirectory) {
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
                                    onRenameEntry(activeRenameTarget, trimmed)
                                }
                                renamingPath = null
                            },
                        )
                        NeumorphTextButton(
                            text = L10n.tr("取消"),
                            dismissOnClick = false,
                            onClick = { renamingPath = null },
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
                                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    NeumorphTextButton(
                                        text = L10n.tr("重试"),
                                        icon = OrbisSymbols.Refresh,
                                        dismissOnClick = false,
                                        onClick = ::refreshCurrentFolder,
                                    )
                                    if (currentPath.isNotEmpty()) {
                                        NeumorphTextButton(
                                            text = L10n.tr("主目录"),
                                            dismissOnClick = false,
                                            onClick = { onListDirectory("") },
                                        )
                                    }
                                }
                            }
                        }

                        loading && entries.isEmpty() -> {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.5.dp)
                            }
                        }

                        filteredEntries.isEmpty() -> {
                            Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                                if (loading || isRemoteSearchPending) {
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

                        else -> {
                            AnimatedContent(
                                targetState = isGridView,
                                transitionSpec = {
                                    (fadeIn(tween(180)) + scaleIn(initialScale = 0.97f, animationSpec = tween(180))) togetherWith fadeOut(tween(140))
                                },
                                label = "sw-view-mode",
                                modifier = Modifier.fillMaxSize(),
                            ) { gridMode ->
                                if (gridMode) {
                                    LazyVerticalGrid(
                                        columns = GridCells.Fixed(2),
                                        modifier = Modifier.fillMaxSize().testTag("sw-entries-grid"),
                                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        items(filteredEntries, key = { it.path }) { entry ->
                                            SharedWorkspaceGridCard(
                                                entry = entry,
                                                canRename = canWriteCurrentDirectory,
                                                isPinned = entry.isDirectory && entry.path in favoritePaths,
                                                thumbnail = thumbnails[sharedWorkspaceThumbnailKey(entry.path, entry.modifiedAtMs)],
                                                highlighted = highlightedPath == entry.path,
                                                accent = accent,
                                                onTap = {
                                                    onClearHighlight()
                                                    if (entry.isDirectory) {
                                                        onListDirectory(entry.path)
                                                    } else {
                                                        if (!isDockedSplit) onToggleFullScreen(true)
                                                        imageScale = 1f
                                                        imageOffset = Offset.Zero
                                                        markdownRendered = true
                                                        onOpenFile(entry.path)
                                                    }
                                                },
                                                botFolderTarget = botFolderTarget,
                                                onChooseBotFolder = { folderToAdd = it },
                                                onToggleFavorite = { toggleFavorite(entry.path, entry.name) },
                                                onInsertReference = {
                                                    onInsertReference(entry.path)
                                                    showToast(L10n.tr("已引用 {0}", entry.name))
                                                },
                                                onStartRename = {
                                                    renamingPath = entry.path
                                                    renameDraft = entry.name
                                                },
                                                onRequestThumbnail = {
                                                    if (entry.previewKind == "image") {
                                                        onRequestThumbnail(entry)
                                                    }
                                                },
                                            )
                                        }

                                        if (truncated && !isRemoteSearchPending) {
                                            item(span = { GridItemSpan(maxLineSpan) }, key = "__sw_truncated_footer__") {
                                                TruncationFooter()
                                            }
                                        }
                                    }
                                } else {
                                    LazyColumn(
                                        modifier = Modifier.fillMaxSize().testTag("sw-entries-list"),
                                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                                        verticalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        items(filteredEntries, key = { it.path }) { entry ->
                                            SharedWorkspaceListRow(
                                                entry = entry,
                                                canRename = canWriteCurrentDirectory,
                                                isPinned = entry.isDirectory && entry.path in favoritePaths,
                                                thumbnail = thumbnails[sharedWorkspaceThumbnailKey(entry.path, entry.modifiedAtMs)],
                                                highlighted = highlightedPath == entry.path,
                                                accent = accent,
                                                onTap = {
                                                    onClearHighlight()
                                                    if (entry.isDirectory) {
                                                        onListDirectory(entry.path)
                                                    } else {
                                                        if (!isDockedSplit) onToggleFullScreen(true)
                                                        imageScale = 1f
                                                        imageOffset = Offset.Zero
                                                        markdownRendered = true
                                                        onOpenFile(entry.path)
                                                    }
                                                },
                                                botFolderTarget = botFolderTarget,
                                                onChooseBotFolder = { folderToAdd = it },
                                                onToggleFavorite = { toggleFavorite(entry.path, entry.name) },
                                                onInsertReference = {
                                                    onInsertReference(entry.path)
                                                    showToast(L10n.tr("已引用 {0}", entry.name))
                                                },
                                                onStartRename = {
                                                    renamingPath = entry.path
                                                    renameDraft = entry.name
                                                },
                                                onRequestThumbnail = {
                                                    if (entry.previewKind == "image") {
                                                        onRequestThumbnail(entry)
                                                    }
                                                },
                                            )
                                        }

                                        if (truncated && !isRemoteSearchPending) {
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
            }
        }

        // Transient Neumorphic Feedback Toast
        AnimatedVisibility(
            visible = feedbackToast != null,
            enter = fadeIn(tween(180)) + slideInVertically(tween(220)) { it / 2 } + scaleIn(initialScale = 0.94f, animationSpec = tween(220)),
            exit = fadeOut(tween(160)) + slideOutVertically(tween(180)) { it / 2 },
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(start = 20.dp, end = 20.dp, bottom = if (previewFile != null) 82.dp else 20.dp),
        ) {
            val msg = feedbackToast ?: lastToastText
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
private fun BotFolderMenuItem(target: BotFolderTarget?, path: String, onChoose: (BotFolderSave) -> Unit) {
    if (target == null) return
    val reason = target.disabledReason(path)
    NeumorphMenuItem(
        text = { Text(reason ?: L10n.tr("添加到此 Bot 的负责目录"), Modifier.testTag("workspace-assign-bot-folder")) },
        enabled = reason == null,
        onClick = { onChoose(BotFolderSave(target, path)) },
    )
}

@Composable
private fun SharedWorkspaceGridCard(
    entry: SharedWorkspaceEntryUi,
    canRename: Boolean,
    isPinned: Boolean,
    thumbnail: ImageBitmap?,
    highlighted: Boolean,
    accent: Color,
    onTap: () -> Unit,
    botFolderTarget: BotFolderTarget?,
    onChooseBotFolder: (BotFolderSave) -> Unit,
    onToggleFavorite: () -> Unit,
    onInsertReference: () -> Unit,
    onStartRename: () -> Unit,
    onRequestThumbnail: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }

    LaunchedEffect(entry.path, entry.modifiedAtMs) {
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
            } else {
                BotFolderMenuItem(botFolderTarget, entry.path) {
                    menuOpen = false
                    onChooseBotFolder(it)
                }
                NeumorphMenuItem(
                    text = { Text(if (isPinned) L10n.tr("取消常用目录") else L10n.tr("收藏当前目录")) },
                    onClick = {
                        menuOpen = false
                        onToggleFavorite()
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
            if (canRename) {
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
    canRename: Boolean,
    isPinned: Boolean,
    thumbnail: ImageBitmap?,
    highlighted: Boolean,
    accent: Color,
    onTap: () -> Unit,
    botFolderTarget: BotFolderTarget?,
    onChooseBotFolder: (BotFolderSave) -> Unit,
    onToggleFavorite: () -> Unit,
    onInsertReference: () -> Unit,
    onStartRename: () -> Unit,
    onRequestThumbnail: () -> Unit,
) {
    var menuOpen by remember { mutableStateOf(false) }

    LaunchedEffect(entry.path, entry.modifiedAtMs) {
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
                } else {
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
            } else {
                BotFolderMenuItem(botFolderTarget, entry.path) {
                    menuOpen = false
                    onChooseBotFolder(it)
                }
                NeumorphMenuItem(
                    text = { Text(if (isPinned) L10n.tr("取消常用目录") else L10n.tr("收藏当前目录")) },
                    onClick = {
                        menuOpen = false
                        onToggleFavorite()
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
            if (canRename) {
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

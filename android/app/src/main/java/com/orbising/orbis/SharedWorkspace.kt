package com.orbising.orbis

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.Locale

data class SharedWorkspaceRootUi(
    val id: String,
    val name: String,
    val path: String,
    val readOnly: Boolean,
    val available: Boolean,
)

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
}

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
)

internal fun buildSharedWorkspaceRootsReadPayload(protocolVersion: Int, requestId: String): JsonObject =
    buildJsonObject {
        put("type", "host.shared_workspace.roots.read")
        put("protocolVersion", protocolVersion)
        put("requestId", requestId)
    }

internal fun buildSharedWorkspaceListPayload(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.list")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("rootId", rootId)
    put("relPath", relPath)
}

internal fun buildSharedWorkspaceReadFilePayload(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
): JsonObject = buildJsonObject {
    put("type", "host.shared_workspace.read_file")
    put("protocolVersion", protocolVersion)
    put("requestId", requestId)
    put("rootId", rootId)
    put("relPath", relPath)
}

internal fun parseSharedWorkspaceRoots(message: JsonObject): List<SharedWorkspaceRootUi> {
    val arr = message["roots"] as? JsonArray ?: return emptyList()
    return arr.mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        val id = (obj["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        val name = (obj["name"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        val path = (obj["path"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
        SharedWorkspaceRootUi(
            id = id,
            name = name,
            path = path,
            readOnly = (obj["readOnly"] as? JsonPrimitive)?.booleanOrNull ?: true,
            available = (obj["available"] as? JsonPrimitive)?.booleanOrNull ?: false,
        )
    }
}

internal fun parseSharedWorkspaceEntries(message: JsonObject): List<SharedWorkspaceEntryUi> {
    val arr = message["entries"] as? JsonArray ?: return emptyList()
    return arr.mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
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

internal fun parseSharedWorkspaceFileContent(message: JsonObject): SharedWorkspaceFileContentUi? {
    val ok = (message["ok"] as? JsonPrimitive)?.booleanOrNull ?: false
    if (!ok) return null
    val rootId = (message["rootId"] as? JsonPrimitive)?.contentOrNull ?: return null
    val relPath = (message["relPath"] as? JsonPrimitive)?.contentOrNull ?: return null
    val encoding = (message["encoding"] as? JsonPrimitive)?.contentOrNull ?: return null
    val content = (message["content"] as? JsonPrimitive)?.contentOrNull ?: return null
    val name = (message["name"] as? JsonPrimitive)?.contentOrNull ?: relPath.substringAfterLast('/')
    return SharedWorkspaceFileContentUi(
        rootId = rootId,
        relPath = relPath,
        name = name,
        mimeType = (message["mimeType"] as? JsonPrimitive)?.contentOrNull,
        previewKind = (message["previewKind"] as? JsonPrimitive)?.contentOrNull ?: "none",
        sizeBytes = (message["sizeBytes"] as? JsonPrimitive)?.longOrNull ?: 0L,
        modifiedAtMs = (message["modifiedAtMs"] as? JsonPrimitive)?.longOrNull ?: 0L,
        encoding = encoding,
        content = content,
        sha256 = (message["sha256"] as? JsonPrimitive)?.contentOrNull,
    )
}

internal fun formatSharedWorkspaceBytes(bytes: Long): String {
    if (bytes <= 0L) return "0 B"
    val kb = 1024.0
    val mb = kb * 1024.0
    val value = bytes.toDouble()
    return when {
        value >= mb -> String.format(Locale.US, "%.1f MB", value / mb)
        value >= kb -> "${maxOf(1, (value / kb).toInt())} KB"
        else -> "$bytes B"
    }
}

@Composable
internal fun SharedWorkspaceSheetContent(
    roots: List<SharedWorkspaceRootUi>,
    entries: List<SharedWorkspaceEntryUi>,
    currentRootId: String?,
    currentRelPath: String,
    loading: Boolean,
    error: String?,
    previewFile: SharedWorkspaceFileContentUi?,
    previewLoading: Boolean,
    onRefreshRoots: () -> Unit,
    onListDirectory: (String, String) -> Unit,
    onOpenFile: (String, String) -> Unit,
    onClosePreview: () -> Unit,
    onQuickAsk: (String) -> Unit,
    onClose: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    var isGridView by remember { mutableStateOf(true) }
    var searchQuery by remember { mutableStateOf("") }
    var quickAskExpanded by remember { mutableStateOf(false) }
    var quickAskInput by remember { mutableStateOf("") }
    var imageScale by remember { mutableFloatStateOf(1f) }

    LaunchedEffect(Unit) {
        onRefreshRoots()
    }

    val activeRoot = remember(roots, currentRootId) {
        roots.firstOrNull { it.id == currentRootId } ?: roots.firstOrNull()
    }

    val filteredEntries = remember(entries, searchQuery) {
        val q = searchQuery.trim().lowercase()
        if (q.isEmpty()) entries else entries.filter { it.name.lowercase().contains(q) }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 420.dp, max = 680.dp)
            .padding(horizontal = 16.dp, vertical = 8.dp),
    ) {
        if (previewFile != null) {
            val siblingImages = remember(entries) {
                entries.filter { !it.isDirectory && it.previewKind == "image" }
            }
            val currentIdx = siblingImages.indexOfFirst { it.relPath == previewFile.relPath }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = {
                    quickAskExpanded = false
                    onClosePreview()
                }) {
                    Text(L10n.tr("返回目录"), fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                }
                Column(modifier = Modifier.weight(1f).padding(horizontal = 8.dp)) {
                    Text(
                        text = previewFile.name,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = formatSharedWorkspaceBytes(previewFile.sizeBytes),
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                        color = colors.onSurfaceVariant,
                    )
                }
                TextButton(onClick = onClose) {
                    Text(L10n.tr("回对话"), fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                }
            }

            Spacer(Modifier.height(8.dp))

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .clip(RoundedCornerShape(16.dp))
                    .background(colors.surfaceVariant.copy(alpha = 0.45f))
                    .padding(12.dp),
                contentAlignment = Alignment.Center,
            ) {
                when {
                    previewLoading -> CircularProgressIndicator()
                    previewFile.previewKind == "image" && previewFile.encoding == "base64" -> {
                        val bitmap = remember(previewFile.content) {
                            runCatching {
                                val bytes = Base64.decode(previewFile.content, Base64.DEFAULT)
                                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
                            }.getOrNull()
                        }
                        if (bitmap != null) {
                            Column(
                                modifier = Modifier.fillMaxSize(),
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                Image(
                                    bitmap = bitmap,
                                    contentDescription = previewFile.name,
                                    contentScale = ContentScale.Fit,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .weight(1f)
                                        .graphicsLayer(scaleX = imageScale, scaleY = imageScale)
                                        .clickable { imageScale = if (imageScale > 1f) 1f else 1.75f },
                                )
                                if (siblingImages.size > 1 && currentIdx >= 0) {
                                    Row(
                                        modifier = Modifier.padding(top = 8.dp),
                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        TextButton(
                                            enabled = currentIdx > 0,
                                            onClick = {
                                                imageScale = 1f
                                                onOpenFile(previewFile.rootId, siblingImages[currentIdx - 1].relPath)
                                            },
                                        ) { Text(L10n.tr("上一张")) }
                                        Text(
                                            "${currentIdx + 1} / ${siblingImages.size}",
                                            fontSize = 12.sp,
                                            fontFamily = FontFamily.Monospace,
                                            color = colors.onSurfaceVariant,
                                        )
                                        TextButton(
                                            enabled = currentIdx < siblingImages.lastIndex,
                                            onClick = {
                                                imageScale = 1f
                                                onOpenFile(previewFile.rootId, siblingImages[currentIdx + 1].relPath)
                                            },
                                        ) { Text(L10n.tr("下一张")) }
                                    }
                                }
                            }
                        } else {
                            Text(L10n.tr("图片解码失败"), color = colors.error, fontSize = 13.sp)
                        }
                    }
                    previewFile.encoding == "utf8" -> {
                        Text(
                            text = previewFile.content,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 13.sp,
                            lineHeight = 20.sp,
                            color = colors.onSurface,
                            modifier = Modifier
                                .fillMaxSize()
                                .verticalScroll(rememberScrollState()),
                        )
                    }
                    else -> {
                        Text(L10n.tr("暂不支持直接预览此文件类型"), color = colors.onSurfaceVariant, fontSize = 14.sp)
                    }
                }
            }

            Spacer(Modifier.height(10.dp))

            if (quickAskExpanded) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(colors.surfaceVariant.copy(alpha = 0.55f))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "@${previewFile.relPath}",
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.primary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = { quickAskExpanded = false }) {
                            Text(L10n.tr("收起"), fontSize = 12.sp)
                        }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedTextField(
                            value = quickAskInput,
                            onValueChange = { quickAskInput = it },
                            placeholder = { Text(L10n.tr("围绕此文件提问"), fontSize = 13.sp) },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(
                            onClick = {
                                val trimmed = quickAskInput.trim()
                                if (trimmed.isNotEmpty()) {
                                    val prefix = activeRoot?.name?.let { "$it/${previewFile.relPath}" } ?: previewFile.relPath
                                    onQuickAsk("[$prefix] $trimmed")
                                    quickAskInput = ""
                                    quickAskExpanded = false
                                }
                            },
                        ) {
                            Text(L10n.tr("发送"), fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            } else {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(colors.surfaceVariant.copy(alpha = 0.55f))
                        .clickable { quickAskExpanded = true }
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "@${previewFile.name}",
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.primary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = L10n.tr("围绕此文件提问"),
                        fontSize = 13.sp,
                        color = colors.onSurfaceVariant,
                    )
                }
            }
        } else {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = L10n.tr("共享工作区"),
                        fontSize = 18.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.onSurface,
                    )
                    Text(
                        text = L10n.tr("电脑已授权的共享文件夹"),
                        fontSize = 12.sp,
                        color = colors.onSurfaceVariant,
                    )
                }
                TextButton(onClick = { isGridView = !isGridView }) {
                    Text(if (isGridView) L10n.tr("列表") else L10n.tr("网格"), fontSize = 13.sp)
                }
                TextButton(onClick = onClose) {
                    Text(L10n.tr("关闭"), fontSize = 13.sp)
                }
            }

            if (roots.isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    roots.forEach { root ->
                        val selected = root.id == activeRoot?.id
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(12.dp))
                                .background(if (selected) colors.primary.copy(alpha = 0.14f) else colors.surfaceVariant.copy(alpha = 0.5f))
                                .clickable { onListDirectory(root.id, "") }
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                        ) {
                            Text(
                                text = root.name,
                                fontSize = 13.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (selected) colors.primary else colors.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            if (activeRoot != null) {
                Spacer(Modifier.height(8.dp))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = activeRoot.name,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = if (currentRelPath.isEmpty()) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (currentRelPath.isEmpty()) colors.onSurface else colors.onSurfaceVariant,
                        modifier = Modifier.clickable { onListDirectory(activeRoot.id, "") }.padding(vertical = 4.dp),
                    )
                    val segs = currentRelPath.split('/').filter { it.isNotEmpty() }
                    segs.forEachIndexed { idx, seg ->
                        Text(" / ", fontSize = 12.sp, color = colors.onSurfaceVariant)
                        val target = segs.take(idx + 1).joinToString("/")
                        Text(
                            text = seg,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = if (idx == segs.lastIndex) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (idx == segs.lastIndex) colors.onSurface else colors.onSurfaceVariant,
                            modifier = Modifier.clickable { onListDirectory(activeRoot.id, target) }.padding(vertical = 4.dp),
                        )
                    }
                }
            }

            Spacer(Modifier.height(8.dp))
            OutlinedTextField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                placeholder = { Text(L10n.tr("搜索当前目录文件"), fontSize = 13.sp) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(10.dp))

            Box(modifier = Modifier.fillMaxWidth().weight(1f)) {
                when {
                    !error.isNullOrBlank() -> {
                        Column(
                            modifier = Modifier.align(Alignment.Center),
                            horizontalAlignment = Alignment.CenterHorizontally,
                        ) {
                            Text(error, color = colors.error, fontSize = 13.sp)
                            TextButton(onClick = onRefreshRoots) { Text(L10n.tr("重试")) }
                        }
                    }
                    loading && entries.isEmpty() -> {
                        CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                    }
                    roots.isEmpty() -> {
                        Column(
                            modifier = Modifier.align(Alignment.Center).padding(20.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(L10n.tr("电脑尚未添加共享文件夹"), fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = colors.onSurface)
                            Text(L10n.tr("请在电脑端 Orbis 的「工作区」页面添加要共享的文件夹"), fontSize = 13.sp, color = colors.onSurfaceVariant)
                        }
                    }
                    filteredEntries.isEmpty() -> {
                        Text(L10n.tr("当前目录没有文件"), color = colors.onSurfaceVariant, fontSize = 13.sp, modifier = Modifier.align(Alignment.Center))
                    }
                    isGridView -> {
                        LazyVerticalGrid(
                            columns = GridCells.Fixed(2),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            contentPadding = PaddingValues(bottom = 16.dp),
                        ) {
                            items(filteredEntries, key = { it.relPath }) { entry ->
                                Column(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(14.dp))
                                        .background(colors.surfaceVariant.copy(alpha = 0.45f))
                                        .clickable {
                                            activeRoot?.let { root ->
                                                if (entry.isDirectory) onListDirectory(root.id, entry.relPath)
                                                else {
                                                    imageScale = 1f
                                                    onOpenFile(root.id, entry.relPath)
                                                }
                                            }
                                        }
                                        .padding(12.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Text(
                                        text = if (entry.isDirectory) L10n.tr("文件夹") else entry.previewKind.uppercase(Locale.US),
                                        fontSize = 11.sp,
                                        fontFamily = FontFamily.Monospace,
                                        color = if (entry.isDirectory) colors.primary else colors.onSurfaceVariant,
                                    )
                                    Text(
                                        text = entry.name,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = colors.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = if (entry.isDirectory) L10n.tr("打开目录") else formatSharedWorkspaceBytes(entry.sizeBytes),
                                        fontSize = 12.sp,
                                        color = colors.onSurfaceVariant,
                                    )
                                }
                            }
                        }
                    }
                    else -> {
                        LazyColumn(
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                            contentPadding = PaddingValues(bottom = 16.dp),
                        ) {
                            items(filteredEntries, key = { it.relPath }) { entry ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(14.dp))
                                        .background(colors.surfaceVariant.copy(alpha = 0.45f))
                                        .clickable {
                                            activeRoot?.let { root ->
                                                if (entry.isDirectory) onListDirectory(root.id, entry.relPath)
                                                else {
                                                    imageScale = 1f
                                                    onOpenFile(root.id, entry.relPath)
                                                }
                                            }
                                        }
                                        .padding(horizontal = 14.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = entry.name,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            color = colors.onSurface,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            text = if (entry.isDirectory) L10n.tr("文件夹") else formatSharedWorkspaceBytes(entry.sizeBytes),
                                            fontSize = 12.sp,
                                            color = colors.onSurfaceVariant,
                                        )
                                    }
                                    Text(
                                        text = if (entry.isDirectory) L10n.tr("进入") else L10n.tr("预览"),
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = colors.primary,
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

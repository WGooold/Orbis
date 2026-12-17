package com.orbising.orbis

import android.app.Activity
import android.content.ClipData
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.webkit.MimeTypeMap
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.io.File
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// FILE-SHARE-01: share originals, not preview representations. Only on-demand transfers are capped.
internal const val WORKSPACE_SHARE_COMMAND_PREFIX = "workspace-share-"
internal const val WORKSPACE_SHARE_MAX_BYTES = 128L * 1024L * 1024L
internal fun String?.isWorkspaceShareCommand() = this?.startsWith(WORKSPACE_SHARE_COMMAND_PREFIX) == true
internal val ArtifactDownload.isWorkspaceShare get() = taskId.isWorkspaceShareCommand()

internal fun SharedWorkspaceEntryUi.canShareOriginal() = kind == "file" && path.isNotBlank()
internal fun ArtifactDownload.canShareOriginal() = status == "completed" && !isWorkspaceShare

internal class FileShareFailure(val userMessage: String) : IllegalStateException(userMessage)

internal data class ShareFile(val uri: Uri, val displayName: String, val mimeType: String, val cacheDirectory: File? = null) {
    suspend fun discard() = withContext(Dispatchers.IO) { cacheDirectory?.deleteRecursively() }
}

internal fun shareFileDirectory(context: Context, id: String): File = File(File(context.cacheDir, "shared"), id)

internal fun pruneShareFiles(context: Context) {
    // Recipients may open the granted URI after leaving the chooser. Reap old entries instead
    // of deleting them on chooser dismissal; the OS can also evict the cache under pressure.
    val cutoff = System.currentTimeMillis() - 24L * 60 * 60 * 1000
    shareFileDirectory(context, "").listFiles()?.forEach { directory ->
        val id = directory.name.removePrefix(WORKSPACE_SHARE_COMMAND_PREFIX)
        if (runCatching { UUID.fromString(id) }.isSuccess && directory.lastModified() in 1 until cutoff) {
            directory.deleteRecursively()
        }
    }
}

internal fun safeShareFilename(name: String): String {
    val cleaned = name.map { if (it == '/' || it == '\\' || it.isISOControl()) '_' else it }.joinToString("")
    if (cleaned.isBlank() || cleaned == "." || cleaned == "..") return "file"
    if (cleaned.toByteArray().size <= 240) return cleaned
    val suffix = cleaned.substringAfterLast('.', "").takeIf { it.isNotEmpty() && it.toByteArray().size <= 40 }?.let { ".$it" }.orEmpty()
    var prefix = cleaned.take(240)
    while (prefix.toByteArray().size + suffix.toByteArray().size > 240 || prefix.lastOrNull()?.isHighSurrogate() == true) {
        prefix = prefix.dropLast(1)
    }
    return prefix + suffix
}

internal fun chooseShareMimeType(vararg candidates: String?): String = candidates.firstNotNullOfOrNull { candidate ->
    candidate?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)?.takeIf {
        it != "application/octet-stream" && it.matches(Regex("[a-z0-9!#$&^_.+\\-]+/[a-z0-9!#$&^_.+\\-]+"))
    }
} ?: "application/octet-stream"

private fun shareMimeType(name: String, vararg hints: String?): String = chooseShareMimeType(
    *hints,
    MimeTypeMap.getSingleton()?.getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase(Locale.ROOT)),
    guessSharedWorkspaceMimeType(name),
)

internal suspend fun prepareDownloadedShare(context: Context, task: ArtifactDownload): ShareFile? {
    if (!task.canShareOriginal()) return null
    val uri = ownedDownloadUri(context, task, shareOriginal = true) ?: return null
    return withContext(Dispatchers.IO) {
        val filename = task.artifact?.fileName ?: task.displayName
        val providerMime = runCatching { context.contentResolver.getType(uri) }.getOrNull()
        ShareFile(uri, filename, shareMimeType(filename, task.artifact?.mimeType, providerMime))
    }
}

/** Only a file in this request's private payload folder may receive a FileProvider grant. */
internal fun stagedShareFile(context: Context, file: File, directory: File, mimeType: String?): ShareFile {
    check(file.isFile && file.canonicalFile.parentFile == File(directory, "payload").canonicalFile)
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.downloaded-files", file)
    return ShareFile(uri, file.name, shareMimeType(file.name, mimeType), directory)
}

internal fun shareChooserIntent(context: Context, file: ShareFile): Intent {
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = file.mimeType
        putExtra(Intent.EXTRA_STREAM, file.uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        clipData = ClipData.newRawUri(file.displayName, file.uri)
    }
    return Intent.createChooser(intent, null).apply {
        putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(ComponentName(context, MainActivity::class.java)))
        if (context !is Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
}

internal fun sendSharedFile(context: Context, file: ShareFile): Boolean = runCatching {
    // Package-visibility filtering can hide valid targets from queryIntentActivities. Let the
    // system chooser resolve them and apply the per-URI read grant.
    context.startActivity(shareChooserIntent(context, file))
}.isSuccess

internal class FileShareAction(private val context: Context, private val scope: CoroutineScope) {
    var preparing by mutableStateOf(false)
        private set
    private var owner: Any? = null
    private var job: Job? = null

    fun start(prepare: suspend () -> ShareFile, onFailure: (String) -> Unit) {
        if (preparing) return
        val request = Any()
        owner = request
        preparing = true
        job = scope.launch {
            var file: ShareFile? = null
            var handedOff = false
            try {
                val ready = prepare()
                file = ready
                ensureActive()
                handedOff = sendSharedFile(context, ready)
                if (!handedOff) onFailure(L10n.tr("无法分享此文件"))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                ensureActive()
                onFailure((failure as? FileShareFailure)?.userMessage ?: L10n.tr("无法分享此文件"))
            } finally {
                if (owner === request) {
                    owner = null
                    job = null
                    preparing = false
                }
                if (!handedOff) withContext(NonCancellable) { file?.discard() }
            }
        }
    }

    fun cancel() {
        owner = null
        job?.cancel()
        job = null
        preparing = false
    }
}

@Composable
internal fun rememberFileShareAction(vararg sourceKeys: Any?): FileShareAction {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val action = remember(context, *sourceKeys) { FileShareAction(context, scope) }
    DisposableEffect(action, lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) action.cancel() }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            action.cancel()
        }
    }
    return action
}

@Composable
internal fun FileShareProgress(cancel: () -> Unit, modifier: Modifier = Modifier) {
    OrbisModalSurface(modifier = modifier, shape = RemoteUi.ControlShape, contentPadding = 0.dp) {
        Row(
            Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            Text(L10n.tr("正在准备文件…"), style = MaterialTheme.typography.labelLarge)
            NeumorphTextButton(L10n.tr("取消"), cancel, dismissOnClick = false)
        }
    }
}

package com.orbising.orbis

import android.app.ActivityManager
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.MimeTypeMap
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request

internal object AppUpdateController {
    private const val PREFS_NAME = "orbis_app_update"
    private const val KEY_LAST_CHECK_MS = "last_check_ms"
    private const val KEY_SNOOZED_VERSION = "snoozed_version"
    private const val KEY_SNOOZED_UNTIL_MS = "snoozed_until_ms"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(false)
            .build()
    }

    var currentVersionName by mutableStateOf("0.0.0")
        private set
    var availableUpdate by mutableStateOf<AndroidReleaseCandidate?>(null)
        private set
    var checking by mutableStateOf(false)
        private set
    var promptVisible by mutableStateOf(false)
        private set
    var manualNotice by mutableStateOf<AppUpdateManualNotice?>(null)
        private set
    var phase by mutableStateOf<AppUpdateUiPhase>(AppUpdateUiPhase.Idle)
        private set

    private var configured = false
    private var checkJob: Job? = null
    private var downloadJob: Job? = null

    fun configure(context: Context) {
        val appContext = context.applicationContext
        val resolvedVersion = runCatching {
            appContext.packageManager.getPackageInfo(appContext.packageName, 0).versionName
        }.getOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: "0.0.0"
        currentVersionName = resolvedVersion
        if (!configured) {
            configured = true
            scope.launch(Dispatchers.IO) {
                cleanupStaleUpdateFiles(appContext, resolvedVersion)
            }
        }
    }

    fun onHostResume(context: Context) {
        configure(context)
        val currentPhase = phase
        if (currentPhase is AppUpdateUiPhase.NeedsInstallPermission) {
            if (canInstallUpdates(context)) {
                phase = AppUpdateUiPhase.Idle
                handOffVerifiedInstaller(context, currentPhase.apkFile, currentPhase.fallbackUrl)
                return
            }
        }
        checkAutoIfNeeded(context)
    }

    fun checkAutoIfNeeded(context: Context) {
        val appContext = context.applicationContext
        configure(appContext)
        if (shouldSkipAutoCheck(appContext) || checking || phase != AppUpdateUiPhase.Idle) return
        val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        val lastCheck = prefs.getLong(KEY_LAST_CHECK_MS, 0L)
        if (lastCheck > 0L && now - lastCheck < APP_UPDATE_AUTO_CHECK_INTERVAL_MS) {
            val existing = availableUpdate
            if (existing != null && shouldShowProactiveUpdatePrompt(
                    versionTag = existing.versionTag,
                    snoozedVersion = prefs.getString(KEY_SNOOZED_VERSION, null),
                    snoozedUntilEpochMs = prefs.getLong(KEY_SNOOZED_UNTIL_MS, 0L),
                    nowEpochMs = now,
                )
            ) {
                promptVisible = true
            }
            return
        }
        performCheck(appContext, manual = false)
    }

    fun checkManual(context: Context) {
        val appContext = context.applicationContext
        configure(appContext)
        if (checking) return
        performCheck(appContext, manual = true)
    }

    private fun performCheck(appContext: Context, manual: Boolean) {
        checkJob?.cancel()
        checking = true
        if (manual) {
            manualNotice = null
        }
        checkJob = scope.launch {
            try {
                val jsonText = withContext(Dispatchers.IO) {
                    val req = Request.Builder()
                        .url(ORBIS_SITE_METADATA_URL)
                        .header("Accept", "application/json")
                        .build()
                    httpClient.newCall(req).execute().use { resp ->
                        if (!resp.isSuccessful) throw IOException("HTTP ${resp.code}")
                        resp.body?.string() ?: throw IOException("Empty response body")
                    }
                }
                val now = System.currentTimeMillis()
                val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                prefs.edit().putLong(KEY_LAST_CHECK_MS, now).apply()

                val abis = Build.SUPPORTED_ABIS?.toList().orEmpty()
                val candidate = parseSiteAndroidUpdate(
                    jsonText = jsonText,
                    currentVersion = currentVersionName,
                    supportedAbis = abis,
                )
                availableUpdate = candidate
                if (candidate != null) {
                    manualNotice = null
                    val shouldPrompt = manual || shouldShowProactiveUpdatePrompt(
                        versionTag = candidate.versionTag,
                        snoozedVersion = prefs.getString(KEY_SNOOZED_VERSION, null),
                        snoozedUntilEpochMs = prefs.getLong(KEY_SNOOZED_UNTIL_MS, 0L),
                        nowEpochMs = now,
                    )
                    if (shouldPrompt && phase == AppUpdateUiPhase.Idle) {
                        promptVisible = true
                    }
                } else {
                    promptVisible = false
                    if (manual) {
                        manualNotice = AppUpdateManualNotice.UpToDate
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (manual) {
                    manualNotice = AppUpdateManualNotice.CheckFailed
                }
            } finally {
                checking = false
            }
        }
    }

    fun snoozePrompt(context: Context) {
        promptVisible = false
        val candidate = availableUpdate ?: return
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putString(KEY_SNOOZED_VERSION, candidate.versionTag)
            .putLong(KEY_SNOOZED_UNTIL_MS, System.currentTimeMillis() + APP_UPDATE_SNOOZE_DURATION_MS)
            .apply()
    }

    fun triggerOneClickOrFallback(context: Context) {
        val appContext = context.applicationContext
        configure(appContext)
        if (availableUpdate != null) {
            startUpdate(appContext)
            return
        }
        scope.launch {
            checking = true
            try {
                val jsonText = withContext(Dispatchers.IO) {
                    val req = Request.Builder()
                        .url(ORBIS_SITE_METADATA_URL)
                        .header("Accept", "application/json")
                        .build()
                    httpClient.newCall(req).execute().use { resp ->
                        if (!resp.isSuccessful) throw IOException("HTTP ${resp.code}")
                        resp.body?.string() ?: throw IOException("Empty response body")
                    }
                }
                val candidate = parseSiteAndroidUpdate(
                    jsonText = jsonText,
                    currentVersion = currentVersionName,
                    supportedAbis = Build.SUPPORTED_ABIS?.toList().orEmpty(),
                )
                if (candidate != null) {
                    availableUpdate = candidate
                    startUpdate(appContext)
                } else {
                    openFallbackDownloadPage(appContext, ORBIS_DOWNLOAD_PAGE_URL)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                openFallbackDownloadPage(appContext, ORBIS_DOWNLOAD_PAGE_URL)
            } finally {
                checking = false
            }
        }
    }

    fun startUpdate(context: Context) {
        val appContext = context.applicationContext
        val candidate = availableUpdate ?: run {
            openFallbackDownloadPage(appContext, ORBIS_DOWNLOAD_PAGE_URL)
            return
        }
        if (!isAllowedUpdateDownloadUrl(candidate.downloadUrl)) {
            phase = AppUpdateUiPhase.Error(AppUpdateErrorKind.VerificationFailed, candidate.fallbackDownloadPageUrl)
            return
        }
        promptVisible = false
        downloadJob?.cancel()
        downloadJob = scope.launch {
            try {
                val updatesDir = File(appContext.cacheDir, "updates")
                val fileName = "orbis-${candidate.version}.apk"
                val cached = withContext(Dispatchers.IO) {
                    findVerifiedCachedApk(updatesDir, fileName, candidate.expectedSha256)
                }
                val verifiedFile = if (cached != null) {
                    cached
                } else {
                    phase = AppUpdateUiPhase.Downloading(0)
                    withContext(Dispatchers.IO) {
                        val req = Request.Builder().url(candidate.downloadUrl).build()
                        httpClient.newCall(req).execute().use { resp ->
                            if (!resp.isSuccessful) throw IOException("HTTP ${resp.code}")
                            val finalRequestUrl = resp.request.url.toString()
                            if (!isAllowedUpdateDownloadUrl(finalRequestUrl)) {
                                throw AppUpdateVerificationException("Disallowed redirect host")
                            }
                            val body = resp.body ?: throw IOException("Empty update response")
                            val totalBytes = body.contentLength()
                            downloadAndVerifyApkStream(
                                input = body.byteStream(),
                                contentLength = totalBytes,
                                destDir = updatesDir,
                                fileName = fileName,
                                expectedSha256 = candidate.expectedSha256,
                                onProgress = { pct ->
                                    scope.launch {
                                        if (phase is AppUpdateUiPhase.Downloading) {
                                            phase = AppUpdateUiPhase.Downloading(pct)
                                        }
                                    }
                                },
                                onVerifying = {
                                    scope.launch {
                                        phase = AppUpdateUiPhase.Verifying
                                    }
                                },
                            )
                        }
                    }
                }
                phase = AppUpdateUiPhase.LaunchingInstaller
                if (!canInstallUpdates(appContext)) {
                    phase = AppUpdateUiPhase.NeedsInstallPermission(verifiedFile, candidate.fallbackDownloadPageUrl)
                } else {
                    phase = AppUpdateUiPhase.Idle
                    handOffVerifiedInstaller(appContext, verifiedFile, candidate.fallbackDownloadPageUrl)
                }
            } catch (cancelled: CancellationException) {
                if (phase is AppUpdateUiPhase.Downloading || phase is AppUpdateUiPhase.Verifying) {
                    phase = AppUpdateUiPhase.Idle
                }
                throw cancelled
            } catch (_: AppUpdateVerificationException) {
                phase = AppUpdateUiPhase.Error(AppUpdateErrorKind.VerificationFailed, candidate.fallbackDownloadPageUrl)
            } catch (_: Exception) {
                phase = AppUpdateUiPhase.Error(AppUpdateErrorKind.DownloadFailed, candidate.fallbackDownloadPageUrl)
            }
        }
    }

    fun cancelDownload() {
        downloadJob?.cancel()
        downloadJob = null
        phase = AppUpdateUiPhase.Idle
    }

    fun dismissError() {
        phase = AppUpdateUiPhase.Idle
    }

    fun openInstallPermissionSettings(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            runCatching { context.startActivity(intent) }.onFailure {
                val current = phase as? AppUpdateUiPhase.NeedsInstallPermission
                phase = AppUpdateUiPhase.Idle
                openFallbackDownloadPage(context, current?.fallbackUrl ?: ORBIS_DOWNLOAD_PAGE_URL)
            }
        }
    }

    fun openFallbackDownloadPage(context: Context, url: String = ORBIS_DOWNLOAD_PAGE_URL) {
        phase = AppUpdateUiPhase.Idle
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(intent) }
    }

    private fun canInstallUpdates(context: Context): Boolean {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()
    }

    private fun handOffVerifiedInstaller(context: Context, file: File, fallbackUrl: String) {
        runCatching {
            val contentUri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.downloaded-files",
                file,
            )
            val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
                ?: "application/octet-stream"
            val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, mime)
                clipData = ClipData.newRawUri(file.name, contentUri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(viewIntent)
        }.onFailure {
            phase = AppUpdateUiPhase.Error(AppUpdateErrorKind.DownloadFailed, fallbackUrl)
        }
    }

    private fun shouldSkipAutoCheck(context: Context): Boolean {
        if (context.packageName.endsWith(".qa") || currentVersionName.contains("-qa")) return true
        if (ActivityManager.isUserAMonkey()) return true
        val inInstrumentation = runCatching {
            Class.forName("androidx.test.platform.app.InstrumentationRegistry")
            true
        }.getOrDefault(false)
        return inInstrumentation
    }

    private fun cleanupStaleUpdateFiles(context: Context, installedVersion: String) {
        val dir = File(context.cacheDir, "updates")
        val files = dir.listFiles() ?: return
        val normalizedInstalled = installedVersion.removePrefix("v").removePrefix("V")
        for (file in files) {
            if (file.name.endsWith(".part") || file.name == "orbis-$normalizedInstalled.apk") {
                runCatching { file.delete() }
            }
        }
    }
}

@Composable
internal fun AppUpdateOverlays(suppressPrompt: Boolean = false) {
    val context = LocalContext.current
    val candidate = AppUpdateController.availableUpdate
    val currentPhase = AppUpdateController.phase

    when (currentPhase) {
        AppUpdateUiPhase.Idle -> {
            if (AppUpdateController.promptVisible && !suppressPrompt && candidate != null) {
                val currentTag = "v${AppUpdateController.currentVersionName.removePrefix("v")}"
                NeumorphDialog(
                    onDismissRequest = { AppUpdateController.snoozePrompt(context) },
                    title = { Text(L10n.tr("发现新版本 {0}", candidate.versionTag)) },
                    text = {
                        Text(L10n.tr("当前版本 {0}，可升级至 {1}", currentTag, candidate.versionTag))
                    },
                    dismissButton = {
                        NeumorphTextButton(
                            text = L10n.tr("稍后提醒"),
                            onClick = { AppUpdateController.snoozePrompt(context) },
                        )
                    },
                    confirmButton = {
                        NeumorphTextButton(
                            text = L10n.tr("立即更新"),
                            filled = true,
                            onClick = { AppUpdateController.startUpdate(context) },
                        )
                    },
                )
            }
        }

        is AppUpdateUiPhase.Downloading,
        AppUpdateUiPhase.Verifying,
        AppUpdateUiPhase.LaunchingInstaller -> {
            val statusText = when (currentPhase) {
                is AppUpdateUiPhase.Downloading -> {
                    val pct = currentPhase.percent
                    if (pct != null) L10n.tr("正在下载更新（{0}%）", pct) else L10n.tr("正在下载更新…")
                }
                AppUpdateUiPhase.Verifying -> L10n.tr("正在校验安装包…")
                else -> L10n.tr("正在打开安装程序…")
            }
            NeumorphDialog(
                onDismissRequest = {},
                properties = DialogProperties(dismissOnBackPress = false, dismissOnClickOutside = false),
                title = { Text(L10n.tr("版本")) },
                text = {
                    Column(
                        Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(statusText)
                        val pct = (currentPhase as? AppUpdateUiPhase.Downloading)?.percent
                        if (pct != null) {
                            LinearProgressIndicator(
                                progress = { (pct / 100f).coerceIn(0f, 1f) },
                                modifier = Modifier.fillMaxWidth(),
                                color = MaterialTheme.colorScheme.primary,
                            )
                        } else {
                            LinearProgressIndicator(
                                modifier = Modifier.fillMaxWidth(),
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                    }
                },
                confirmButton = {
                    if (currentPhase is AppUpdateUiPhase.Downloading) {
                        NeumorphTextButton(
                            text = L10n.tr("取消"),
                            onClick = { AppUpdateController.cancelDownload() },
                        )
                    }
                },
            )
        }

        is AppUpdateUiPhase.NeedsInstallPermission -> {
            NeumorphDialog(
                onDismissRequest = { AppUpdateController.dismissError() },
                title = { Text(L10n.tr("需要允许安装应用更新")) },
                text = { Text(L10n.tr("请在系统设置中开启允许来自此来源的应用后自动继续安装。")) },
                dismissButton = {
                    NeumorphTextButton(
                        text = L10n.tr("取消"),
                        onClick = { AppUpdateController.dismissError() },
                    )
                },
                confirmButton = {
                    NeumorphTextButton(
                        text = L10n.tr("前往设置"),
                        filled = true,
                        onClick = { AppUpdateController.openInstallPermissionSettings(context) },
                    )
                },
            )
        }

        is AppUpdateUiPhase.Error -> {
            val errorText = when (currentPhase.kind) {
                AppUpdateErrorKind.VerificationFailed -> L10n.tr("更新包校验失败，请重试")
                AppUpdateErrorKind.DownloadFailed -> L10n.tr("下载更新失败，请检查网络后重试")
            }
            NeumorphDialog(
                onDismissRequest = { AppUpdateController.dismissError() },
                title = { Text(L10n.tr("版本")) },
                text = { Text(errorText) },
                dismissButton = {
                    NeumorphTextButton(
                        text = L10n.tr("关闭"),
                        onClick = { AppUpdateController.dismissError() },
                    )
                },
                confirmButton = {
                    NeumorphTextButton(
                        text = L10n.tr("打开下载页"),
                        onClick = { AppUpdateController.openFallbackDownloadPage(context, currentPhase.fallbackUrl) },
                    )
                    NeumorphTextButton(
                        text = L10n.tr("重试"),
                        filled = true,
                        onClick = { AppUpdateController.startUpdate(context) },
                    )
                },
            )
        }
    }
}

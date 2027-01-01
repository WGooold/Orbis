package com.orbising.orbis

import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.URI
import java.security.MessageDigest
import java.util.Locale
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

internal const val ORBIS_SITE_METADATA_URL = "https://orbising.com/v1/site"
internal const val ORBIS_DOWNLOAD_PAGE_URL = "https://orbising.com/#download"
internal const val APP_UPDATE_AUTO_CHECK_INTERVAL_MS = 4L * 60L * 60L * 1000L
internal const val APP_UPDATE_SNOOZE_DURATION_MS = 24L * 60L * 60L * 1000L

private val ALLOWED_UPDATE_HOSTS = setOf("orbising.com", "downloads.orbising.com")
private val SHA256_HEX_REGEX = Regex("^[0-9a-f]{64}$")
private val updateJson = Json { ignoreUnknownKeys = true }

internal data class AndroidReleaseCandidate(
    val version: String,
    val versionTag: String,
    val downloadUrl: String,
    val expectedSha256: String?,
    val fallbackDownloadPageUrl: String = ORBIS_DOWNLOAD_PAGE_URL,
)

internal enum class AppUpdateManualNotice {
    UpToDate,
    CheckFailed,
}

internal enum class AppUpdateErrorKind {
    DownloadFailed,
    VerificationFailed,
}

internal sealed interface AppUpdateUiPhase {
    data object Idle : AppUpdateUiPhase
    data class Downloading(val percent: Int?) : AppUpdateUiPhase
    data object Verifying : AppUpdateUiPhase
    data object LaunchingInstaller : AppUpdateUiPhase
    data class NeedsInstallPermission(val apkFile: File, val fallbackUrl: String) : AppUpdateUiPhase
    data class Error(val kind: AppUpdateErrorKind, val fallbackUrl: String) : AppUpdateUiPhase
}

internal class AppUpdateVerificationException(message: String) : IOException(message)

internal fun normalizeSemverCore(raw: String): List<Int>? {
    val trimmed = raw.trim().removePrefix("v").removePrefix("V")
    if (trimmed.isEmpty()) return null
    val withoutBuild = trimmed.substringBefore('+')
    val core = withoutBuild.substringBefore('-')
    val parts = core.split('.')
    if (parts.size < 3) return null
    val numbers = parts.take(3).map { part ->
        if (part.isEmpty() || !part.all { it.isDigit() }) return null
        part.toIntOrNull() ?: return null
    }
    return numbers
}

internal fun isPreReleaseSemver(raw: String): Boolean {
    val trimmed = raw.trim().removePrefix("v").removePrefix("V").substringBefore('+')
    return trimmed.contains('-')
}

internal fun isRemoteSemverNewer(currentVersion: String, remoteVersion: String): Boolean {
    if (!isPreReleaseSemver(currentVersion) && isPreReleaseSemver(remoteVersion)) {
        return false
    }
    val current = normalizeSemverCore(currentVersion) ?: return false
    val remote = normalizeSemverCore(remoteVersion) ?: return false
    for (idx in 0 until 3) {
        if (remote[idx] > current[idx]) return true
        if (remote[idx] < current[idx]) return false
    }
    return false
}

internal fun isAllowedUpdateDownloadUrl(rawUrl: String): Boolean {
    val uri = try {
        URI(rawUrl.trim())
    } catch (_: Exception) {
        return false
    }
    val scheme = uri.scheme?.lowercase(Locale.US) ?: return false
    if (scheme != "https") return false
    val host = uri.host?.lowercase(Locale.US) ?: return false
    if (host !in ALLOWED_UPDATE_HOSTS) return false
    val path = uri.path?.lowercase(Locale.US) ?: return false
    return path.endsWith(".apk")
}

internal fun parseSiteAndroidUpdate(
    jsonText: String,
    currentVersion: String,
    supportedAbis: List<String>,
    fallbackDownloadPageUrl: String = ORBIS_DOWNLOAD_PAGE_URL,
): AndroidReleaseCandidate? {
    val root = try {
        updateJson.parseToJsonElement(jsonText).jsonObject
    } catch (_: Exception) {
        return null
    }
    val rawVersion = root["androidVersion"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    if (rawVersion.isEmpty() || !isRemoteSemverNewer(currentVersion, rawVersion)) {
        return null
    }
    val normalizedVersion = rawVersion.removePrefix("v").removePrefix("V")
    val versionTag = "v$normalizedVersion"

    val arm64Url = root["android"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    val arm64Sha = root["androidSha256"]?.jsonPrimitive?.contentOrNull?.trim()?.lowercase(Locale.US)?.takeIf { it.isNotEmpty() }
    val universalUrl = root["androidUniversal"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
    val universalSha = root["androidUniversalSha256"]?.jsonPrimitive?.contentOrNull?.trim()?.lowercase(Locale.US)?.takeIf { it.isNotEmpty() }

    val prefersArm64 = supportedAbis.any { it.equals("arm64-v8a", ignoreCase = true) }
    val (chosenUrl, chosenSha) = when {
        prefersArm64 && isAllowedUpdateDownloadUrl(arm64Url) -> arm64Url to arm64Sha
        isAllowedUpdateDownloadUrl(universalUrl) -> universalUrl to universalSha
        isAllowedUpdateDownloadUrl(arm64Url) -> arm64Url to arm64Sha
        else -> return null
    }

    if (chosenSha != null && !SHA256_HEX_REGEX.matches(chosenSha)) {
        return null
    }

    return AndroidReleaseCandidate(
        version = normalizedVersion,
        versionTag = versionTag,
        downloadUrl = chosenUrl,
        expectedSha256 = chosenSha,
        fallbackDownloadPageUrl = fallbackDownloadPageUrl,
    )
}

internal fun shouldShowProactiveUpdatePrompt(
    versionTag: String,
    snoozedVersion: String?,
    snoozedUntilEpochMs: Long,
    nowEpochMs: Long,
): Boolean {
    if (snoozedVersion.isNullOrBlank()) return true
    if (snoozedVersion != versionTag) return true
    return nowEpochMs >= snoozedUntilEpochMs
}

internal fun computeFileSha256Hex(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().buffered().use { input ->
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            digest.update(buffer, 0, read)
        }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}

internal fun findVerifiedCachedApk(
    destDir: File,
    fileName: String,
    expectedSha256: String?,
): File? {
    if (expectedSha256 == null || !SHA256_HEX_REGEX.matches(expectedSha256)) return null
    val target = File(destDir, fileName)
    if (!target.isFile || target.length() <= 0L) return null
    val actual = try {
        computeFileSha256Hex(target)
    } catch (_: Exception) {
        return null
    }
    return if (actual.equals(expectedSha256, ignoreCase = true)) target else null
}

internal suspend fun downloadAndVerifyApkStream(
    input: InputStream,
    contentLength: Long,
    destDir: File,
    fileName: String,
    expectedSha256: String?,
    onProgress: (Int?) -> Unit,
    onVerifying: () -> Unit = {},
): File {
    if (!destDir.exists() && !destDir.mkdirs()) {
        throw IOException("Unable to create update directory")
    }
    val partFile = File(destDir, "$fileName.part")
    val finalFile = File(destDir, fileName)
    partFile.delete()

    val digest = MessageDigest.getInstance("SHA-256")
    var totalRead = 0L
    var lastPercent: Int? = null
    onProgress(if (contentLength > 0L) 0 else null)

    try {
        partFile.outputStream().buffered().use { output ->
            val buffer = ByteArray(16 * 1024)
            while (true) {
                coroutineContext.ensureActive()
                val read = input.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                output.write(buffer, 0, read)
                digest.update(buffer, 0, read)
                totalRead += read
                if (contentLength > 0L) {
                    val pct = ((totalRead * 100L) / contentLength).toInt().coerceIn(0, 100)
                    if (pct != lastPercent) {
                        lastPercent = pct
                        onProgress(pct)
                    }
                }
            }
            output.flush()
        }
        if (totalRead <= 0L) {
            throw IOException("Empty update payload")
        }
        coroutineContext.ensureActive()
        onVerifying()
        if (expectedSha256 != null) {
            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actualSha.equals(expectedSha256, ignoreCase = true)) {
                partFile.delete()
                throw AppUpdateVerificationException("SHA-256 mismatch: expected=$expectedSha256 actual=$actualSha")
            }
        }
        if (finalFile.exists()) {
            finalFile.delete()
        }
        if (!partFile.renameTo(finalFile)) {
            partFile.copyTo(finalFile, overwrite = true)
            partFile.delete()
        }
        return finalFile
    } catch (err: Throwable) {
        partFile.delete()
        throw err
    }
}

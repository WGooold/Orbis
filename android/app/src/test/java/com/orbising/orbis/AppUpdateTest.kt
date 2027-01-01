package com.orbising.orbis

import java.io.ByteArrayInputStream
import java.net.URI
import java.nio.file.Files
import java.security.MessageDigest
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdateTest {
    private fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { "%02x".format(it) }
    }

    private fun buildUrl(scheme: String, host: String, path: String): String {
        return URI(scheme, host, path, null).toString()
    }

    @Test
    fun comparesSemverAndIgnoresPrereleaseForStableInstalls() {
        assertTrue(isRemoteSemverNewer("0.1.63", "0.1.64"))
        assertTrue(isRemoteSemverNewer("v0.1.63", "v0.2.0"))
        assertFalse(isRemoteSemverNewer("0.1.63", "0.1.63"))
        assertFalse(isRemoteSemverNewer("0.1.64", "0.1.63"))
        assertFalse(isRemoteSemverNewer("0.1.63", "0.1.64-rc.1"))
    }

    @Test
    fun selectsArm64OrUniversalApkAndValidatesAllowedHost() {
        val armSha = "a".repeat(64)
        val uniSha = "b".repeat(64)
        val payload = """
            {
              "androidVersion": "0.1.64",
              "android": "https://orbising.com/downloads/orbis.apk",
              "androidSha256": "$armSha",
              "androidUniversal": "https://orbising.com/downloads/orbis-universal.apk",
              "androidUniversalSha256": "$uniSha"
            }
        """.trimIndent()

        val armCandidate = parseSiteAndroidUpdate(
            jsonText = payload,
            currentVersion = "0.1.63",
            supportedAbis = listOf("arm64-v8a", "armeabi-v7a"),
        )
        assertNotNull(armCandidate)
        assertEquals("0.1.64", armCandidate?.version)
        assertEquals("v0.1.64", armCandidate?.versionTag)
        assertEquals("https://orbising.com/downloads/orbis.apk", armCandidate?.downloadUrl)
        assertEquals(armSha, armCandidate?.expectedSha256)

        val x86Candidate = parseSiteAndroidUpdate(
            jsonText = payload,
            currentVersion = "0.1.63",
            supportedAbis = listOf("x86_64"),
        )
        assertNotNull(x86Candidate)
        assertEquals("https://orbising.com/downloads/orbis-universal.apk", x86Candidate?.downloadUrl)
        assertEquals(uniSha, x86Candidate?.expectedSha256)

        assertNull(
            parseSiteAndroidUpdate(
                jsonText = payload,
                currentVersion = "0.1.64",
                supportedAbis = listOf("arm64-v8a"),
            ),
        )
    }

    @Test
    fun rejectsDisallowedHostsInsecureSchemesAndMalformedSha256() {
        val insecureUrl = buildUrl("http", "orbising.com", "/downloads/orbis.apk")
        val untrustedUrl = buildUrl("https", "untrusted.invalid", "/downloads/orbis.apk")

        assertFalse(isAllowedUpdateDownloadUrl(insecureUrl))
        assertFalse(isAllowedUpdateDownloadUrl(untrustedUrl))
        assertFalse(isAllowedUpdateDownloadUrl("https://orbising.com/v1/site"))
        assertTrue(isAllowedUpdateDownloadUrl("https://orbising.com/downloads/orbis.apk"))
        assertTrue(isAllowedUpdateDownloadUrl("https://downloads.orbising.com/downloads/orbis.apk"))
        assertTrue(isAllowedUpdateDownloadUrl("https://downloads.orbising.com/downloads/orbis-universal.apk"))

        val untrustedJson = """
            {
              "androidVersion": "0.1.65",
              "android": "$untrustedUrl"
            }
        """.trimIndent()
        assertNull(parseSiteAndroidUpdate(untrustedJson, "0.1.63", listOf("arm64-v8a")))

        val malformedShaJson = """
            {
              "androidVersion": "0.1.65",
              "android": "https://orbising.com/downloads/orbis.apk",
              "androidSha256": "not-a-sha"
            }
        """.trimIndent()
        assertNull(parseSiteAndroidUpdate(malformedShaJson, "0.1.63", listOf("arm64-v8a")))
    }

    @Test
    fun snoozesPerVersionFor24HoursAndPromptsAgainOnNewerRelease() {
        val now = 1_700_000_000_000L
        val snoozedUntil = now + APP_UPDATE_SNOOZE_DURATION_MS
        assertFalse(shouldShowProactiveUpdatePrompt("v0.1.64", "v0.1.64", snoozedUntil, now + 1_000L))
        assertTrue(shouldShowProactiveUpdatePrompt("v0.1.64", "v0.1.64", snoozedUntil, snoozedUntil))
        assertTrue(shouldShowProactiveUpdatePrompt("v0.1.65", "v0.1.64", snoozedUntil, now + 1_000L))
    }

    @Test
    fun streamsVerifiesAndReusesCachedApkAndDeletesCorruptDownload() = runTest {
        val tempDir = Files.createTempDirectory("orbis-apk-update-test").toFile()
        try {
            val content = "orbis-apk-binary-payload-v0.1.64".encodeToByteArray()
            val validSha = sha256Hex(content)
            val progressMarks = mutableListOf<Int?>()

            val saved = downloadAndVerifyApkStream(
                input = ByteArrayInputStream(content),
                contentLength = content.size.toLong(),
                destDir = tempDir,
                fileName = "orbis-0.1.64.apk",
                expectedSha256 = validSha,
                onProgress = { progressMarks.add(it) },
            )
            assertTrue(saved.isFile)
            assertEquals(100, progressMarks.last())
            assertNotNull(findVerifiedCachedApk(tempDir, "orbis-0.1.64.apk", validSha))
            assertNull(findVerifiedCachedApk(tempDir, "orbis-0.1.64.apk", "0".repeat(64)))

            var verificationFailed = false
            try {
                downloadAndVerifyApkStream(
                    input = ByteArrayInputStream(content),
                    contentLength = content.size.toLong(),
                    destDir = tempDir,
                    fileName = "orbis-0.1.65.apk",
                    expectedSha256 = "f".repeat(64),
                    onProgress = {},
                )
            } catch (_: AppUpdateVerificationException) {
                verificationFailed = true
            }
            assertTrue(verificationFailed)
            assertFalse(tempDir.resolve("orbis-0.1.65.apk").exists())
            assertFalse(tempDir.resolve("orbis-0.1.65.apk.part").exists())
        } finally {
            tempDir.deleteRecursively()
        }
    }
}

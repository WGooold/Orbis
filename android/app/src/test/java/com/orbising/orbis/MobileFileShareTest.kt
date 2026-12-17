package com.orbising.orbis

import android.content.Context
import android.content.ContextWrapper
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.UUID
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** FILE-SHARE-01: only whole original files reach the system chooser. */
class MobileFileShareTest {
    private val host = "host-a"
    private val bytes = byteArrayOf(1, 0, 4, 5)
    private val name = "报告.PDF"
    private val path = "/repo/$name"

    @Test fun `only real workspace files and completed download rows have the share action`() {
        val entry = SharedWorkspaceEntryUi(name, path, "file", 4, 0, null, "pdf", null)
        assertTrue(entry.canShareOriginal())
        assertFalse(entry.copy(kind = "directory").canShareOriginal())
        assertFalse(entry.copy(path = "  ").canShareOriginal())
        assertFalse(ArtifactDownload("ordinary", host, displayName = name, status = "downloading").canShareOriginal())
        assertTrue(ArtifactDownload("ordinary", host, displayName = name, status = "completed").canShareOriginal())
        assertFalse(task().copy(status = "completed").canShareOriginal())
    }

    @Test fun `original extension is retained and generic MIME does not override a specific type`() {
        assertEquals(".._a.PDF", safeShareFilename("../a.PDF"))
        assertEquals("file", safeShareFilename(".."))
        val longName = safeShareFilename("文".repeat(120) + ".PDF")
        assertTrue(longName.endsWith(".PDF"))
        assertTrue(longName.toByteArray().size <= 240)
        assertEquals("application/pdf", chooseShareMimeType("application/octet-stream", "Application/PDF"))
        assertEquals("text/plain", chooseShareMimeType("untrusted", "text/plain; charset=utf-8"))
        assertEquals("application/octet-stream", chooseShareMimeType("*/*", null))
    }

    @Test fun `verified share transfer publishes to cache and does not create a download record`() = withStore { context, store ->
        val share = task()
        store.register(share)
        store.bindCommand(share.taskId, share.taskId)
        store.start(host, share.taskId, "share-transfer", 0, artifact(), host)
        assertNull(store.load().single().savedLocation)
        store.append(host, "share-transfer", 0, bytes)
        val finished = checkNotNull(store.finish(host, "share-transfer", artifact().artifactId))
        val file = File(finished.location)
        assertEquals(File(shareFileDirectory(context, share.taskId), "payload"), file.parentFile)
        assertEquals(name, file.name)
        assertArrayEquals(bytes, file.readBytes())
        assertFalse(File(shareFileDirectory(context, share.taskId), "incoming.part").exists())
        assertTrue(ArtifactDownloadStore(context).load().isEmpty())
        store.delete(setOf(share.taskId))
        assertTrue(file.isFile) // A granted recipient may read after the transient task is retired.
    }

    @Test fun `cancel deletes partial and a late offer cannot be promoted to a persistent download`() = withStore { context, store ->
        val share = task()
        store.register(share)
        store.bindCommand(share.taskId, share.taskId)
        store.start(host, share.taskId, "cancelled", 0, artifact(), host)
        store.append(host, "cancelled", 0, bytes.copyOf(2))
        val ordinary = ArtifactDownload("ordinary", host, displayName = name, sourcePath = path)
        store.register(ordinary)
        store.delete(setOf(share.taskId))
        assertFalse(shareFileDirectory(context, share.taskId).exists())
        store.start(host, share.taskId, "cancelled", 0, artifact(), host)
        assertEquals(listOf(ordinary), store.load())
    }

    @Test fun `authoritative size and checksum are enforced even when the listing appeared shareable`() = withStore { context, store ->
        val share = task()
        store.register(share)
        store.bindCommand(share.taskId, share.taskId)
        assertThrows(IllegalArgumentException::class.java) {
            store.start(host, share.taskId, "large", 0, artifact().copy(size = WORKSPACE_SHARE_MAX_BYTES + 1), host)
        }
        assertFalse(shareFileDirectory(context, share.taskId).exists())
        store.bindCommand(share.taskId, share.taskId)
        store.start(host, share.taskId, "corrupt", 0, artifact().copy(sha256 = "0".repeat(64)), host)
        store.append(host, "corrupt", 0, bytes)
        assertThrows(IllegalStateException::class.java) { store.finish(host, "corrupt", artifact().artifactId) }
        assertNull(store.load().single().savedLocation)
        store.delete(setOf(share.taskId))
        assertFalse(shareFileDirectory(context, share.taskId).exists())
    }

    private fun task() = ArtifactDownload(
        WORKSPACE_SHARE_COMMAND_PREFIX + UUID.randomUUID(), host, host, name, sourcePath = path,
    )

    private fun artifact() = RemoteArtifact(
        artifactId = "00000000-0000-4000-8000-000000000011", fileName = name,
        sha256 = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) },
        mimeType = "application/pdf", size = bytes.size.toLong(), path = path,
    )

    private fun withStore(block: (Context, ArtifactDownloadStore) -> Unit) {
        val root = Files.createTempDirectory("orbis-share-test-").toFile()
        try {
            val context = object : ContextWrapper(null) {
                override fun getApplicationContext(): Context = this
                override fun getFilesDir(): File = File(root, "files")
                override fun getCacheDir(): File = File(root, "cache")
            }
            block(context, ArtifactDownloadStore(context))
        } finally {
            root.deleteRecursively()
        }
    }
}

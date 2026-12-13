package com.orbising.orbis

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SharedWorkspaceTest {
    @Test
    fun readyNegotiatesFullDiskWorkspaceFeature() {
        assertEquals("host.workspace.v1", HOST_FEATURE_SHARED_WORKSPACE)

        val currentReady = buildJsonObject {
            put("hostFeatures", JsonArray(listOf(JsonPrimitive("host.workspace.v1"))))
        }
        assertTrue(readyAdmitsSharedWorkspace(currentReady))

        val legacyReady = buildJsonObject {
            put("hostFeatures", JsonArray(listOf(JsonPrimitive("host.shared_workspace.v1"))))
        }
        assertFalse(readyAdmitsSharedWorkspace(legacyReady))
    }

    @Test
    fun wireBuildersAndParsersUseAbsolutePathsWithoutRootId() {
        val listReq = buildSharedWorkspaceListPayload(
            protocolVersion = 2,
            requestId = "req-list",
            path = "/Volumes/WD1TB/Orbis",
            query = "  SharedWorkspace  ",
            offset = 200,
        )
        assertEquals("host.shared_workspace.list", listReq["type"]?.jsonPrimitive?.contentOrNull)
        assertEquals("/Volumes/WD1TB/Orbis", listReq["path"]?.jsonPrimitive?.contentOrNull)
        assertEquals("SharedWorkspace", listReq["query"]?.jsonPrimitive?.contentOrNull)
        assertEquals("200", listReq["offset"]?.jsonPrimitive?.contentOrNull)
        assertFalse(listReq.containsKey("rootId"))
        assertFalse(listReq.containsKey("relPath"))

        val writeReq = buildSharedWorkspaceWriteFilePayload(
            protocolVersion = 2,
            requestId = "req-write",
            directoryPath = "/Projects/design",
            fileName = "spec.md",
            encoding = "utf8",
            content = "# Spec",
            overwrite = true,
        )
        assertEquals("/Projects/design", writeReq["directoryPath"]?.jsonPrimitive?.contentOrNull)
        assertEquals("spec.md", writeReq["fileName"]?.jsonPrimitive?.contentOrNull)
        assertFalse(writeReq.containsKey("rootId"))

        val renameReq = buildSharedWorkspaceRenamePayload(
            protocolVersion = 2,
            requestId = "req-rename",
            path = "/Projects/design/spec.md",
            newName = "spec-v2.md",
        )
        assertEquals("/Projects/design/spec.md", renameReq["path"]?.jsonPrimitive?.contentOrNull)
        assertEquals("spec-v2.md", renameReq["newName"]?.jsonPrimitive?.contentOrNull)

        val rootsPayload = buildJsonObject {
            put(
                "roots",
                JsonArray(
                    listOf(
                        buildJsonObject {
                            put("kind", "home")
                            put("name", "主目录")
                            put("path", "/Users/demo")
                        },
                        buildJsonObject {
                            put("kind", "root")
                            put("name", "/")
                            put("path", "/")
                        },
                    ),
                ),
            )
        }
        val roots = parseSharedWorkspaceRoots(rootsPayload)
        assertEquals(2, roots.size)
        assertEquals("home:/Users/demo", roots[0].id)
        assertEquals("/Users/demo", roots[0].path)

        val entriesPayload = buildJsonObject {
            put(
                "entries",
                JsonArray(
                    listOf(
                        buildJsonObject {
                            put("name", "spec.md")
                            put("path", "/Projects/design/spec.md")
                            put("kind", "file")
                            put("sizeBytes", 1280L)
                            put("modifiedAtMs", 1_700_000_000_000L)
                            put("mimeType", "text/markdown")
                            put("previewKind", "text")
                        },
                    ),
                ),
            )
        }
        val entries = parseSharedWorkspaceEntries(entriesPayload)
        assertEquals(1, entries.size)
        assertEquals("/Projects/design/spec.md", entries[0].path)
        assertFalse(entries[0].isDirectory)

        val tooLargePayload = buildJsonObject {
            put("ok", false)
            put("tooLarge", true)
            put("path", "/Projects/design/demo.mp4")
            put("name", "demo.mp4")
            put("previewKind", "none")
            put("sizeBytes", 20_000_000L)
            put("modifiedAtMs", 1_700_000_100_000L)
        }
        val tooLargeParsed = parseSharedWorkspaceFileContent(tooLargePayload)
        assertNotNull(tooLargeParsed)
        assertTrue(tooLargeParsed!!.tooLarge)
        assertEquals("/Projects/design/demo.mp4", tooLargeParsed.path)
    }

    @Test
    fun pathSegmentsAndParentDirectoryHandlePosixWindowsAndDrives() {
        val posixCrumbs = sharedWorkspacePathSegments("/Volumes/WD1TB/Orbis")
        assertEquals(
            listOf(
                SharedWorkspacePathSegment("/", "/"),
                SharedWorkspacePathSegment("Volumes", "/Volumes"),
                SharedWorkspacePathSegment("WD1TB", "/Volumes/WD1TB"),
                SharedWorkspacePathSegment("Orbis", "/Volumes/WD1TB/Orbis"),
            ),
            posixCrumbs,
        )

        val winCrumbs = sharedWorkspacePathSegments("C:\\Users\\demo\\Desktop")
        assertEquals(
            listOf(
                SharedWorkspacePathSegment("C:\\", "C:\\"),
                SharedWorkspacePathSegment("Users", "C:\\Users"),
                SharedWorkspacePathSegment("demo", "C:\\Users\\demo"),
                SharedWorkspacePathSegment("Desktop", "C:\\Users\\demo\\Desktop"),
            ),
            winCrumbs,
        )

        val drivesCrumbs = sharedWorkspacePathSegments(SHARED_WORKSPACE_DRIVES_PATH)
        assertEquals(1, drivesCrumbs.size)
        assertEquals(SHARED_WORKSPACE_DRIVES_PATH, drivesCrumbs[0].targetPath)

        assertEquals("/Volumes/WD1TB/Orbis", sharedWorkspaceParentDirectory("/Volumes/WD1TB/Orbis/spec.md"))
        assertEquals("/", sharedWorkspaceParentDirectory("/etc"))
        assertEquals("C:\\Users", sharedWorkspaceParentDirectory("C:\\Users\\demo"))
        assertEquals("C:\\", sharedWorkspaceParentDirectory("C:\\Users"))
    }

    @Test
    fun contextMenuDownloadQueuesFilesDeduplicatesActiveTasksAndRejectsDirectories() {
        val hostId = "host-1"
        val fileEntry = SharedWorkspaceEntryUi(
            name = "report.pdf",
            path = "/Projects/design/report.pdf",
            kind = "file",
            sizeBytes = 4096L,
            modifiedAtMs = 1_700_000_000_000L,
            mimeType = "application/pdf",
            previewKind = "pdf",
            itemCount = null,
        )
        val dirEntry = SharedWorkspaceEntryUi(
            name = "design",
            path = "/Projects/design",
            kind = "directory",
            sizeBytes = 0L,
            modifiedAtMs = 1_700_000_000_000L,
            mimeType = null,
            previewKind = "none",
            itemCount = 3,
        )

        val requestedPaths = mutableListOf<String>()
        assertEquals(
            SharedWorkspaceDownloadTriggerResult.Unavailable,
            triggerSharedWorkspaceEntryDownload(dirEntry, hostId, emptyMap()) {
                requestedPaths.add(it)
                true
            },
        )
        assertTrue(requestedPaths.isEmpty())

        assertEquals(
            SharedWorkspaceDownloadTriggerResult.Queued,
            triggerSharedWorkspaceEntryDownload(fileEntry, hostId, emptyMap()) {
                requestedPaths.add(it)
                true
            },
        )
        assertEquals(listOf("/Projects/design/report.pdf"), requestedPaths)

        val taskId = fileDownloadTaskId(hostId, fileEntry.path)
        val activeDownloads = mapOf(
            taskId to ArtifactDownload(
                taskId = taskId,
                runtimeId = hostId,
                hostId = hostId,
                displayName = fileEntry.name,
                sourcePath = fileEntry.path,
                commandId = "cmd-1",
                status = "downloading",
            ),
        )
        assertEquals(
            SharedWorkspaceDownloadTriggerResult.AlreadyInProgress,
            triggerSharedWorkspaceEntryDownload(fileEntry, hostId, activeDownloads) {
                requestedPaths.add(it)
                true
            },
        )
        assertEquals(1, requestedPaths.size)

        // Failed or completed task can be triggered again; offline returns Unavailable.
        val failedDownloads = mapOf(
            taskId to ArtifactDownload(
                taskId = taskId,
                runtimeId = hostId,
                hostId = hostId,
                displayName = fileEntry.name,
                sourcePath = fileEntry.path,
                commandId = null,
                status = "failed",
            ),
        )
        assertEquals(
            SharedWorkspaceDownloadTriggerResult.Queued,
            triggerSharedWorkspaceEntryDownload(fileEntry, hostId, failedDownloads) {
                requestedPaths.add(it)
                true
            },
        )
        assertEquals(2, requestedPaths.size)

        assertEquals(
            SharedWorkspaceDownloadTriggerResult.Unavailable,
            triggerSharedWorkspaceEntryDownload(fileEntry, hostId, emptyMap()) { false },
        )
    }
}

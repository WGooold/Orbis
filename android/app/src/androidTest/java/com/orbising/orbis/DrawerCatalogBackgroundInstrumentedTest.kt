package com.orbising.orbis

import android.graphics.Bitmap
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** S19 / V21: asynchronous catalog arrival must preserve interaction and row geometry. */
class DrawerCatalogBackgroundInstrumentedTest {
    @get:Rule val compose = createComposeRule()
    private fun host(state: RemoteState) = HostSnapshot(HostPairing(requireNotNull(state.hostId), "Fixture", "public", "root",
        relayUrl = "wss://relay.example", deviceId = "fixture", credential = "fixture"), state)

    private fun awaitRow(id: String) = compose.waitUntil(10_000) {
        compose.onAllNodesWithTag("drawer-session-$id").fetchSemanticsNodes().any { it.boundsInRoot.height > 0 }
    }

    @Test fun firstAsyncCatalogExpandsAndExplicitCollapseSurvivesLaterUpdates() {
        val state = mutableStateOf(RemoteState(hostId = "host", hostName = "Fixture"))
        compose.setContent { OrbisTheme(darkTheme = false) {
            SessionDrawer(state.value, listOf(host(state.value)), {}, {}, {}, { _, _ -> }, { _, _ -> }, { _, _ -> }, { _, _, _ -> })
        } }
        compose.runOnIdle { state.value = state.value.copy(sessions = mapOf("s" to
            SessionCatalogEntry("s", name = "First session", cwd = "/repo", agentKind = "pi"))) }
        awaitRow("s")
        compose.onNodeWithTag("drawer-directory-/repo").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("drawer-session-s").assertDoesNotExist()
        // A second directory proves the async projection has actually published the update.
        compose.runOnIdle { state.value = state.value.copy(sessions = state.value.sessions + mapOf(
            "s" to state.value.sessions.getValue("s").copy(name = "Renamed", modifiedAt = 100),
            "other" to SessionCatalogEntry("other", name = "Other", cwd = "/other", agentKind = "pi"),
        )) }
        compose.waitUntil(10_000) { compose.onAllNodesWithTag("drawer-directory-/other").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("drawer-session-s").assertDoesNotExist()
        compose.onNodeWithTag("drawer-directory-/repo").performClick()
        awaitRow("s")
        compose.onNodeWithText("Renamed").assertIsDisplayed()
    }

    @Test fun continuousBodyAndStatusUpdatesKeepTheRowStableAndClickable() {
        val runtime = RuntimeSummary("r", "Runtime", "/repo", "idle", sessionId = "s", agentKind = "codex", sessionName = "Stable title")
        val message = ChatMessage("m", "assistant", listOf(RemoteContent("text", "first")), 1)
        val sessions = (0 until 1000).associate { index ->
            val id = "offline-$index"
            id to SessionCatalogEntry(id, name = id, cwd = "/repo/${index % 100}", agentKind = "pi")
        } + ("s" to SessionCatalogEntry("s", cwd = "/repo", agentKind = "codex", modifiedAt = 10000))
        val state = mutableStateOf(RemoteState(hostId = "host", hostName = "Fixture", sessions = sessions,
            runtimes = mapOf("r" to runtime), conversations = mapOf("r" to RuntimeConversation(messages = listOf(message)))))
        val opened = mutableListOf<Pair<String, String>>()
        compose.setContent { OrbisTheme(darkTheme = false) {
            SessionDrawer(state.value, listOf(host(state.value)), {}, {}, {}, { h, s -> opened += h to s },
                { _, _ -> }, { _, _ -> }, { _, _, _ -> })
        } }
        awaitRow("s")
        val before = compose.onNodeWithTag("drawer-session-s").fetchSemanticsNode().boundsInRoot
        repeat(60) { index -> compose.runOnIdle {
            state.value = state.value.copy(runtimes = mapOf("r" to runtime.copy(status = if (index % 2 == 0) "running" else "idle")),
                conversations = mapOf("r" to RuntimeConversation(messages = listOf(message.copy(
                    content = listOf(RemoteContent("text", "stream $index")))))))
        } }
        compose.waitForIdle()
        assertEquals(before, compose.onNodeWithTag("drawer-session-s").fetchSemanticsNode().boundsInRoot)
        compose.onNodeWithText("Stable title").assertIsDisplayed()
        compose.onNodeWithTag("drawer-session-s").performClick()
        assertEquals(listOf("host" to "s"), opened)
    }

    // CODEX-UNIFIED-RESUME-UI-01: click the production drawer's rendered row, not the full Host state.
    @Test fun codexHistoryClickUsesTheReadyModeAndFallsBackToCacheOnlyWithoutAConnection() {
        val id = "codex-history:" + "a".repeat(64)
        val entry = SessionCatalogEntry(id, name = "Saved Codex", cwd = "/repo", agentKind = "codex",
            hasHistoryCache = true, codexLaunchModes = listOf("desktop", "terminal"))
        val source = RemoteState(hostId = "host", connection = RelayConnection.ONLINE, e2eReady = true,
            sessions = mapOf(id to entry), unifiedCodexHistory = true, supportedAgents = setOf("codexDesktop"))
        val worker = HomeUiWorker()
        fun publish(state: RemoteState) = worker.resolve(state, listOf(host(state)), AppLanguage.Chinese)
        val ui = mutableStateOf(publish(source))
        val resumes = mutableListOf<Triple<String, String, String>>()
        val history = mutableListOf<Pair<String, String>>()
        compose.setContent { OrbisTheme(darkTheme = false) {
            val home = ui.value
            SessionDrawer(state = home.state, hosts = home.hosts, preparedCatalog = home.catalog,
                onSelectHost = {}, onUnpairHost = {}, onAddHost = {},
                onOpenSession = { _, _ -> error("non-running unified Codex must pick a resume mode") },
                onResumeCodex = { hostId, sessionId, mode -> resumes += Triple(hostId, sessionId, mode) },
                onOpenHistory = { hostId, sessionId -> history += hostId to sessionId },
                onNewSession = { _, _ -> }, onSetArchived = { _, _, _ -> })
        } }
        awaitRow(id)
        val row = compose.onNodeWithTag("drawer-session-$id")
        row.performClick()
        val desktop = Triple("host", id, "desktop")
        compose.runOnIdle {
            assertEquals(listOf(desktop), resumes)
            assertEquals(emptyList<Pair<String, String>>(), history)
        }

        val bothModes = publish(source.copy(supportedAgents = setOf("codex", "codexDesktop")))
        compose.runOnIdle { ui.value = bothModes }
        row.performClick()
        compose.onNodeWithText(codexModeTitle("desktop")).assertIsDisplayed()
        compose.runOnIdle { assertEquals(listOf(desktop), resumes) }
        compose.onNodeWithText(codexModeTitle("terminal")).performClick()
        val expected = listOf(desktop, Triple("host", id, "terminal"))
        compose.runOnIdle { assertEquals(expected, resumes) }

        val offline = publish(source.copy(connection = RelayConnection.OFFLINE, e2eReady = false))
        compose.runOnIdle { ui.value = offline }
        row.performClick()
        compose.runOnIdle {
            assertEquals(expected, resumes)
            assertEquals(listOf("host" to id), history)
        }
    }

    @Test fun hostSwitchAndSearchCannotPublishRowsFromThePreviousHost() {
        val state = mutableStateOf(RemoteState(hostId = "first", hostName = "Fixture", sessions = mapOf("one" to
            SessionCatalogEntry("one", name = "Target first", cwd = "/repo", agentKind = "pi"))))
        compose.setContent { OrbisTheme(darkTheme = false) {
            SessionDrawer(state.value, listOf(host(state.value)), {}, {}, {}, { _, _ -> }, { _, _ -> }, { _, _ -> }, { _, _, _ -> })
        } }
        awaitRow("one")
        compose.onNode(hasSetTextAction()).performTextInput("Target")
        compose.runOnIdle { state.value = RemoteState(hostId = "second", hostName = "Fixture", sessions = mapOf("two" to
            SessionCatalogEntry("two", name = "Target second", cwd = "/other", agentKind = "pi"))) }
        awaitRow("two")
        compose.onNodeWithTag("drawer-session-one").assertDoesNotExist()
        compose.onNodeWithText("Target second").assertIsDisplayed()
    }

    @Test fun windowsDriveCaseUpgradePreservesExpandedDrawerAndSumsLegacyDirectoryTotals() {
        val agySessions = (1..4).associate { idx ->
            val id = "agy:win-$idx"
            id to SessionCatalogEntry(
                sessionId = id,
                name = "Antigravity 会话 $idx",
                cwd = if (idx == 2) "d:/projects/orbisapp/" else "d:\\Projects\\OrbisApp",
                agentKind = if (idx == 2) "agyDesktop" else "agy",
                modifiedAt = 1_000L + idx,
            )
        }
        val queries = mutableListOf<CatalogQuery>()
        val state = mutableStateOf(
            RemoteState(
                hostId = "win-host",
                hostName = "WIN-9RVK58I9KJU",
                e2eReady = true,
                agyDesktopNegotiated = true,
                sessions = agySessions,
            ),
        )
        compose.setContent {
            OrbisTheme(darkTheme = false) {
                SessionDrawer(
                    state = state.value,
                    hosts = listOf(host(state.value)),
                    onSelectHost = {},
                    onUnpairHost = {},
                    onAddHost = {},
                    onOpenSession = { _, _ -> },
                    onOpenHistory = { _, _ -> },
                    onNewSession = { _, _ -> },
                    onSetArchived = { _, _, _ -> },
                    onCatalogQuery = { _, q -> queries += q },
                )
            }
        }
        awaitRow("agy:win-4")
        compose.onNodeWithText("1 个目录").assertIsDisplayed()
        // Expand beyond 3-row preview while path is still lowercase `d:\Projects\OrbisApp`.
        compose.onNodeWithText("查看全部 4 条").performClick()
        awaitRow("agy:win-1")

        // Now a Codex session arrives with uppercase `D:\Projects\OrbisApp`, along with legacy mixed-case directoryTotals.
        val codexEntry = SessionCatalogEntry(
            sessionId = "codex:win-1",
            name = "Codex Windows 会话",
            cwd = "D:\\Projects\\OrbisApp",
            agentKind = "codex",
            modifiedAt = 2_000L,
        )
        val expectedExpandedQuery = CatalogQuery(
            text = "",
            agentKind = null,
            archived = false,
            provider = "all",
            directory = catalogDirectoryId("D:\\Projects\\OrbisApp"),
        )
        compose.runOnIdle {
            state.value = state.value.copy(
                sessions = state.value.sessions + (codexEntry.sessionId to codexEntry),
                catalogQuery = CatalogQueryResult(
                    query = expectedExpandedQuery,
                    modelEpoch = "e1",
                    revision = 1,
                    snapshotId = "snap-1",
                    sessions = emptyList(),
                    totalSessions = 7,
                    directoryCount = 1,
                    nextCursor = null,
                    complete = true,
                    truncated = false,
                    providers = emptyList(),
                    unknownProvider = true,
                    providersTruncated = false,
                    previewsComplete = true,
                    directoryTotals = mapOf(
                        "D:\\Projects\\OrbisApp" to 3,
                        "d:\\Projects\\OrbisApp" to 4,
                    ),
                ),
            )
        }
        awaitRow("codex:win-1")
        // Still 1 unified directory (`D:\Projects\OrbisApp`), AND showAllSessions stayed open without collapsing!
        compose.onNodeWithText("1 个目录").assertIsDisplayed()
        compose.onNodeWithTag("drawer-directory-D:\\Projects\\OrbisApp").assertIsDisplayed()
        compose.onNodeWithTag("drawer-session-agy:win-1").assertIsDisplayed()
        compose.waitUntil(5_000) { queries.any { it.directory == catalogDirectoryId("D:\\Projects\\OrbisApp") } }

        val context = InstrumentationRegistry.getInstrumentation().targetContext
        File(context.getExternalFilesDir(null), "windows-merged-drawer-expanded.png")
            .outputStream().use { compose.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it) }

        // Collapsing older sessions shows the summed legacy total (3 + 4 = 7), not just 3.
        compose.onNodeWithText("收起较早会话").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("查看全部 7 条").assertIsDisplayed()
    }
}

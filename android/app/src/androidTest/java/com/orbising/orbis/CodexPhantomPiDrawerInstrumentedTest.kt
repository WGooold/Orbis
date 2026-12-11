// Orbis 测试用途（场景与判定见本文件断言）：
// - 统一 Codex 会话目录防 Pi 残影、存量污染缓存自愈、空缓存握手标题迁移、Pi 启停门控/筛选与双模式恢复（ADR-0095）
package com.orbising.orbis

import android.graphics.Bitmap
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class CodexPhantomPiDrawerInstrumentedTest {
    @get:Rule val compose = createComposeRule()
    private val reducer = RelayReducer()
    private val homeWorker = HomeUiWorker()
    private val device = DeviceCredential("wss://relay.example", "device-1", "secret")

    private fun host(state: RemoteState) = HostSnapshot(
        HostPairing(
            hostId = requireNotNull(state.hostId),
            hostName = state.hostName ?: "Workstation",
            hostPub = "test-public",
            pskRoot = "test-root",
            relayUrl = device.relayUrl,
            deviceId = device.deviceId,
            credential = device.credential,
        ),
        state,
    )

    private fun publish(state: RemoteState) = homeWorker.resolve(state, listOf(host(state)), AppLanguage.Chinese)

    private fun awaitRow(id: String) = compose.waitUntil(10_000) {
        compose.onAllNodesWithTag("drawer-session-$id").fetchSemanticsNodes().any { it.boundsInRoot.height > 0 }
    }

    private fun capture(name: String) {
        compose.waitForIdle()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val dir = instrumentation.targetContext.getExternalFilesDir(null) ?: return
        val bitmap = instrumentation.uiAutomation.takeScreenshot()
            ?: compose.onAllNodes(isRoot()).onFirst().captureToImage().asAndroidBitmap()
        File(dir, "codex-phantom-pi-$name.png").outputStream().use {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    @Test
    fun unifiedCodexDrawerSelfHealsPollutedCacheEnforcesPiFilterArchiveAndDualModeResume() {
        val catalogA = "codex-history:" + "a".repeat(64)
        val catalogB = "codex-history:" + "b".repeat(64)
        val catalogC = "codex-history:" + "c".repeat(64)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val cacheFile = File(context.cacheDir, "phantom-pi-regression-${System.nanoTime()}.json")

        try {
            // 1. Persist polluted catalog.cache simulating historical phantom duplicates + orphan stubs + legacy/real Pi rows.
            SessionCatalogStore(cacheFile).save(
                device,
                "host-1",
                listOf(
                    SessionCatalogEntry(
                        sessionId = catalogA,
                        name = "项目A会话",
                        cwd = "/repo/orbis",
                        createdAt = 100L,
                        modifiedAt = 500L,
                        messageCount = 5,
                        agentKind = "codex",
                        modelProvider = "openai",
                        cachedDisplayName = "项目A会话",
                        codexLaunchModes = listOf("desktop", "terminal"),
                    ),
                    SessionCatalogEntry(
                        sessionId = "codex-desktop:thread-a",
                        name = "项目A会话",
                        cwd = "/repo/orbis",
                        createdAt = 0L,
                        modifiedAt = 0L,
                        messageCount = 0,
                        agentKind = null,
                        cachedDisplayName = "项目A会话",
                    ),
                    SessionCatalogEntry(
                        sessionId = catalogB,
                        name = "升级数据库索引",
                        cwd = "/repo/orbis",
                        createdAt = 150L,
                        modifiedAt = 450L,
                        messageCount = 4,
                        agentKind = "codex",
                        modelProvider = "openai",
                        cachedDisplayName = "升级数据库索引",
                        codexLaunchModes = listOf("desktop"),
                    ),
                    SessionCatalogEntry(
                        sessionId = "019c-bare-thread-b",
                        name = "升级数据库索引",
                        cwd = "/repo/orbis",
                        createdAt = 0L,
                        modifiedAt = 0L,
                        messageCount = 0,
                        hasHistoryCache = true,
                        agentKind = null,
                        cachedDisplayName = "升级数据库索引",
                    ),
                    SessionCatalogEntry(
                        sessionId = catalogC,
                        name = "双模式恢复验证",
                        cwd = "/repo/orbis",
                        createdAt = 120L,
                        modifiedAt = 420L,
                        messageCount = 3,
                        hasHistoryCache = true,
                        agentKind = "codex",
                        modelProvider = "openai",
                        cachedDisplayName = "双模式恢复验证",
                        codexLaunchModes = listOf("desktop", "terminal"),
                    ),
                    SessionCatalogEntry(
                        sessionId = "019c-orphan-stub",
                        name = "旧改名前孤儿残影",
                        cwd = "/repo/orbis",
                        createdAt = 0L,
                        modifiedAt = 0L,
                        messageCount = 0,
                        hasHistoryCache = true,
                        agentKind = null,
                        cachedDisplayName = "旧改名前孤儿残影",
                    ),
                    SessionCatalogEntry(
                        sessionId = "legacy-pi-1",
                        name = "旧版无类型 Pi 会话",
                        cwd = "/repo/orbis",
                        createdAt = 50L,
                        modifiedAt = 300L,
                        messageCount = 2,
                        agentKind = null,
                        cachedDisplayName = "旧版无类型 Pi 会话",
                    ),
                    SessionCatalogEntry(
                        sessionId = "real-pi-1",
                        name = "真正的 Pi 会话",
                        cwd = "/repo/orbis",
                        createdAt = 90L,
                        modifiedAt = 350L,
                        messageCount = 2,
                        agentKind = "pi",
                        cachedDisplayName = "真正的 Pi 会话",
                    ),
                ),
            )

            // Cold-start offline load seeds unifiedCodexHistory=true before device.ready arrives.
            val coldOffline = runBlocking {
                loadHostCache {
                    RemoteState(
                        hostId = "host-1",
                        hostName = "Workstation",
                        deviceId = device.deviceId,
                        connection = RelayConnection.OFFLINE,
                        unifiedCodexHistory = false,
                        sessions = SessionCatalogStore(cacheFile).load(device, "host-1").associateBy(SessionCatalogEntry::sessionId),
                    )
                }
            }
            assertTrue(coldOffline.unifiedCodexHistory)

            val ui = mutableStateOf(publish(coldOffline))
            val resumed = mutableListOf<Triple<String, String, String>>()
            val opened = mutableListOf<Pair<String, String>>()

            compose.setContent {
                OrbisTheme(darkTheme = false) {
                    val home = ui.value
                    SessionDrawer(
                        state = home.state,
                        hosts = home.hosts,
                        preparedCatalog = home.catalog,
                        onSelectHost = {},
                        onUnpairHost = {},
                        onAddHost = {},
                        onOpenSession = { h, s -> opened += h to s },
                        onResumeCodex = { h, s, m -> resumed += Triple(h, s, m) },
                        onOpenHistory = { _, _ -> },
                        onNewSession = { _, _ -> },
                        onSetArchived = { _, _, _ -> },
                    )
                }
            }

            // Offline cold-start drawer displays unified Codex rows with zero phantom duplicates.
            awaitRow(catalogA)
            compose.onNodeWithText("查看全部", substring = true).performClick()
            awaitRow("legacy-pi-1")
            compose.onNodeWithTag("drawer-session-$catalogB").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-$catalogC").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-real-pi-1").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-codex-desktop:thread-a").assertDoesNotExist()
            compose.onNodeWithTag("drawer-session-019c-bare-thread-b").assertDoesNotExist()
            capture("01-offline-cold-start")

            // 2. Online handshake frames (pre-codexCatalogId Codex CLI & Codex Desktop + online untitled Pi in same cwd)
            // followed by identity + complete HostState.catalog.
            var live = coldOffline.copy(
                connection = RelayConnection.ONLINE,
                e2eReady = true,
                agentModelEpoch = "epoch-1",
                supportedAgents = setOf("pi", "codex", "codexDesktop"),
                launchableAgents = setOf("pi", "codex", "codexDesktop"),
                currentProviders = mapOf("codex" to "openai", "codexDesktop" to "openai"),
            )
            live = reducer.reduce(
                live,
                """{"type":"runtime.online","runtime":{"runtimeId":"codex:019c-cli","sessionId":"019c-cli","name":"Codex","sessionName":"项目A会话","cwd":"/repo/orbis","status":"idle"}}""",
            ).reconcileSessionTitleCache(live)
            live = reducer.reduce(
                live,
                """{"type":"runtime.online","runtime":{"runtimeId":"codex-desktop:019c-desk","sessionId":"codex-desktop:019c-desk","name":"Codex Desktop","sessionName":"升级数据库索引","cwd":"/repo/orbis","status":"running"}}""",
            ).reconcileSessionTitleCache(live)
            live = reducer.reduce(
                live,
                """{"type":"runtime.online","runtime":{"runtimeId":"7d0c4f1e-pi-live","sessionId":"online-pi-untitled","name":"Pi","cwd":"/repo/orbis","status":"idle"}}""",
            ).reconcileSessionTitleCache(live)

            val readCli = AgentStateRead("agent||019c-cli", "agent", setOf("identity"), "codex:019c-cli", "019c-cli", null, stateFormat = "compact-v2")
            val readDesk = AgentStateRead("agent||codex-desktop:019c-desk", "agent", setOf("identity"), "codex-desktop:019c-desk", "codex-desktop:019c-desk", null, stateFormat = "compact-v2")
            val readPi = AgentStateRead("agent||online-pi-untitled", "agent", setOf("identity"), "7d0c4f1e-pi-live", "online-pi-untitled", null, stateFormat = "compact-v2")
            live = live.copy(agentStateReads = mapOf("r-cli" to readCli, "r-desk" to readDesk, "r-pi" to readPi))
            live = reducer.reduce(
                live,
                """{"type":"agent.state.snapshot","protocolVersion":$PROTOCOL_VERSION,"requestId":"r-cli","scope":"agent","runtimeId":"codex:019c-cli","sessionId":"019c-cli","modelEpoch":"epoch-1","stateFormat":"compact-v2","domains":[{"domain":"identity","modelEpoch":"epoch-1","revision":1,"checkedAt":1,"availability":"ready","completeness":"complete","projectionComplete":true,"value":{"runtimeId":"codex:019c-cli","sessionId":"019c-cli","codexCatalogId":"$catalogA","agentKind":"codex","name":"Codex","sessionName":"项目A会话","cwd":"/repo/orbis","hostId":"host-1"}}],"missing":[],"truncated":false}""",
                channel = "ctl",
            )
            live = reducer.reduce(
                live,
                """{"type":"agent.state.snapshot","protocolVersion":$PROTOCOL_VERSION,"requestId":"r-desk","scope":"agent","runtimeId":"codex-desktop:019c-desk","sessionId":"codex-desktop:019c-desk","modelEpoch":"epoch-1","stateFormat":"compact-v2","domains":[{"domain":"identity","modelEpoch":"epoch-1","revision":1,"checkedAt":1,"availability":"ready","completeness":"complete","projectionComplete":true,"value":{"runtimeId":"codex-desktop:019c-desk","sessionId":"codex-desktop:019c-desk","codexCatalogId":"$catalogB","agentKind":"codexDesktop","name":"Codex Desktop","sessionName":"升级数据库索引","cwd":"/repo/orbis","hostId":"host-1"}}],"missing":[],"truncated":false}""",
                channel = "ctl",
            )
            live = reducer.reduce(
                live,
                """{"type":"agent.state.snapshot","protocolVersion":$PROTOCOL_VERSION,"requestId":"r-pi","scope":"agent","runtimeId":"7d0c4f1e-pi-live","sessionId":"online-pi-untitled","modelEpoch":"epoch-1","stateFormat":"compact-v2","domains":[{"domain":"identity","modelEpoch":"epoch-1","revision":1,"checkedAt":1,"availability":"ready","completeness":"complete","projectionComplete":true,"value":{"runtimeId":"7d0c4f1e-pi-live","sessionId":"online-pi-untitled","agentKind":"pi","name":"Pi","cwd":"/repo/orbis","hostId":"host-1"}}],"missing":[],"truncated":false}""",
                channel = "ctl",
            )
            live = live.withModelFixture(
                "catalog",
                """{"sessions":[
                    {"sessionId":"$catalogA","name":"项目A会话","cwd":"/repo/orbis","createdAt":100,"modifiedAt":500,"messageCount":5,"agentKind":"codex","modelProvider":"openai","codexLaunchModes":["desktop","terminal"]},
                    {"sessionId":"$catalogB","name":"升级数据库索引","cwd":"/repo/orbis","createdAt":150,"modifiedAt":450,"messageCount":4,"agentKind":"codex","modelProvider":"openai","codexLaunchModes":["desktop"]},
                    {"sessionId":"$catalogC","name":"双模式恢复验证","cwd":"/repo/orbis","createdAt":120,"modifiedAt":420,"messageCount":3,"agentKind":"codex","modelProvider":"openai","codexLaunchModes":["desktop","terminal"]}
                ],"backends":[{"kind":"codex","ready":true,"complete":true,"sessions":3}],"nextCursor":null,"truncated":false}""",
                scope = "host",
            )
            assertFalse("019c-orphan-stub" in live.sessions)

            compose.runOnIdle { ui.value = publish(live) }
            awaitRow("online-pi-untitled")
            for (forbidden in listOf("codex-desktop:thread-a", "019c-bare-thread-b", "019c-orphan-stub", "019c-cli", "codex-desktop:019c-desk")) {
                compose.onNodeWithTag("drawer-session-$forbidden").assertDoesNotExist()
            }
            compose.onNodeWithTag("drawer-session-$catalogA").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-$catalogB").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-$catalogC").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-online-pi-untitled").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-real-pi-1").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-legacy-pi-1").assertIsDisplayed()
            capture("02-online-synced-clean")

            // Busy running unified Codex Desktop session (catalogB -> codex-desktop:019c-desk) blocks archive.
            compose.onNodeWithTag("drawer-session-$catalogB").performTouchInput { longClick() }
            compose.onNodeWithText("已选择 1 项").assertIsDisplayed()
            compose.onAllNodesWithText("等待任务完成后归档").onFirst().assertIsDisplayed()
            compose.onNodeWithContentDescription("归档选中会话").assertIsNotEnabled()
            capture("02b-busy-unified-codex-archive-guard")
            compose.onNodeWithContentDescription("退出多选").performClick()

            // 3. Disabling Pi in agentEnablementRows hides all explicit Pi and untyped-fallback Pi rows.
            val piDisabled = live.copy(
                agentEnablementAvailable = true,
                agentEnablementRevision = 1L,
                agentEnablementRows = listOf(
                    AgentEnablementRow("codex", "Codex CLI", true),
                    AgentEnablementRow("codexDesktop", "Codex Desktop", true),
                    AgentEnablementRow("pi", "Pi", false),
                ),
            )
            compose.runOnIdle { ui.value = publish(piDisabled) }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithTag("drawer-session-legacy-pi-1").fetchSemanticsNodes().isEmpty()
            }
            compose.onNodeWithTag("drawer-session-real-pi-1").assertDoesNotExist()
            compose.onNodeWithTag("drawer-session-online-pi-untitled").assertDoesNotExist()
            compose.onNodeWithTag("drawer-session-$catalogA").assertIsDisplayed()
            capture("03-pi-disabled-gate")

            // 4. Re-enable Pi and filter by "Pi": legacy untyped Pi row matches Pi filter, and archive remains blocked.
            val piEnabled = live.copy(
                agentEnablementAvailable = true,
                agentEnablementRevision = 2L,
                agentEnablementRows = listOf(
                    AgentEnablementRow("codex", "Codex CLI", true),
                    AgentEnablementRow("codexDesktop", "Codex Desktop", true),
                    AgentEnablementRow("pi", "Pi", true),
                ),
            )
            compose.runOnIdle { ui.value = publish(piEnabled) }
            compose.onNode(hasContentDescription("筛选会话：", substring = true)).performClick()
            compose.onNodeWithText("Codex").assertIsDisplayed()
            compose.onNodeWithText("Codex Desktop").assertDoesNotExist()
            compose.onNodeWithText("Pi").performClick()
            awaitRow("legacy-pi-1")
            compose.onNodeWithTag("drawer-session-real-pi-1").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-online-pi-untitled").assertIsDisplayed()
            compose.onNodeWithTag("drawer-session-$catalogA").assertDoesNotExist()
            capture("04-pi-filter-includes-legacy")

            compose.onNodeWithTag("drawer-session-legacy-pi-1").performTouchInput { longClick() }
            compose.onNodeWithText("已选择 1 项").assertIsDisplayed()
            compose.onAllNodesWithText("尚未获取会话类型").onFirst().assertIsDisplayed()
            compose.onNodeWithContentDescription("归档选中会话").assertIsNotEnabled()
            capture("05-untyped-pi-archive-guard")
            compose.onNodeWithContentDescription("退出多选").performClick()

            // 5. Switch filter back to "全部" and verify unified Codex dual-mode resume dialog.
            compose.onNode(hasContentDescription("筛选会话：", substring = true)).performClick()
            compose.onNodeWithText("全部").performClick()
            awaitRow(catalogA)
            if (compose.onAllNodesWithText("查看全部", substring = true).fetchSemanticsNodes().isNotEmpty()) {
                compose.onNodeWithText("查看全部", substring = true).performClick()
            }
            awaitRow(catalogC)
            compose.onNodeWithTag("drawer-session-$catalogC").performClick()
            compose.onNodeWithText("启动方式").assertIsDisplayed()
            compose.onNodeWithText(codexModeTitle("desktop")).assertIsDisplayed()
            compose.onNodeWithText(codexModeTitle("terminal")).assertIsDisplayed()
            capture("06-dual-mode-resume-dialog")
            compose.onNodeWithText(codexModeTitle("desktop")).performClick()
            compose.onNodeWithTag("drawer-session-$catalogC").performClick()
            compose.onNodeWithText(codexModeTitle("terminal")).performClick()
            compose.runOnIdle {
                assertEquals(
                    listOf(Triple("host-1", catalogC, "desktop"), Triple("host-1", catalogC, "terminal")),
                    resumed,
                )
            }
        } finally {
            cacheFile.delete()
        }
    }
}

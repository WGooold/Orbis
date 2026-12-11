package com.orbising.orbis

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class CodexPhantomPiRegressionTest {
    @get:Rule val temporary = TemporaryFolder()
    private val reducer = RelayReducer()
    private val device = DeviceCredential("wss://relay.example", "device-1", "secret")

    @Test
    fun `pre-codexCatalogId online and metadata frames never create duplicate Pi rows for unified Codex`() = runBlocking {
        val cliCatalogId = "codex-history:" + "1".repeat(64)
        val deskCatalogId = "codex-history:" + "2".repeat(64)
        var state = RemoteState(
            hostId = "host-1",
            hostName = "Workstation",
            deviceId = device.deviceId,
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            unifiedCodexHistory = true,
            agentModelEpoch = "epoch-1",
            sessions = mapOf(
                cliCatalogId to SessionCatalogEntry(
                    sessionId = cliCatalogId,
                    name = "修复订单超时",
                    cwd = "/repo/orders",
                    modifiedAt = 100L,
                    messageCount = 6,
                    agentKind = "codex",
                    cachedDisplayName = "修复订单超时",
                ),
                deskCatalogId to SessionCatalogEntry(
                    sessionId = deskCatalogId,
                    name = "升级数据库索引",
                    cwd = "/repo/db",
                    modifiedAt = 200L,
                    messageCount = 4,
                    agentKind = "codex",
                    cachedDisplayName = "升级数据库索引",
                ),
            ),
        )

        // Simulate handshake window before device.features settles: Host emits runtime.online
        // and runtime.metadata without agentKind and without codexCatalogId.
        state = reducer.reduce(
            state,
            """{"type":"runtime.online","runtime":{"runtimeId":"codex:019c-cli","sessionId":"019c-cli","name":"Codex","sessionName":"修复订单超时","cwd":"/repo/orders","status":"idle"}}""",
        ).reconcileSessionTitleCache(state)
        state = reducer.reduce(
            state,
            """{"type":"runtime.online","runtime":{"runtimeId":"codex-desktop:019c-desk","sessionId":"codex-desktop:019c-desk","name":"Codex Desktop","sessionName":"升级数据库索引","cwd":"/repo/db","status":"running"}}""",
        ).reconcileSessionTitleCache(state)
        state = reducer.reduce(
            state,
            """{"type":"runtime.event","runtimeId":"codex-desktop:019c-desk","sequence":1,"event":{"type":"runtime.metadata","metadata":{"runtimeId":"codex-desktop:019c-desk","sessionId":"codex-desktop:019c-desk","name":"Codex Desktop","sessionName":"升级数据库索引","cwd":"/repo/db","status":"idle"}}}""",
        ).reconcileSessionTitleCache(state)

        // Launch-mode arbitration still sees unverified RuntimeSummary.agentKind == null until identity arrives.
        assertNull(state.runtimes.getValue("codex:019c-cli").agentKind)
        assertNull(state.runtimes.getValue("codex-desktop:019c-desk").agentKind)

        // Raw wire IDs never pollute unified state.sessions or render as duplicate Pi rows.
        assertEquals(setOf(cliCatalogId, deskCatalogId), state.sessions.keys)
        val rowsBeforeIdentity = cachedHistoryTree(state).single().directories.flatMap { it.sessions }
        assertEquals(setOf(cliCatalogId, deskCatalogId), rowsBeforeIdentity.map { it.sessionId }.toSet())
        assertTrue(rowsBeforeIdentity.all { it.agentKind == "codex" && agentBrand(it.agentKind) == AgentBrand.Codex })

        // Once identity arrives with codexCatalogId, canonical rows light up online with zero duplicates.
        val readCli = AgentStateRead("agent||019c-cli", "agent", setOf("identity"), "codex:019c-cli", "019c-cli", null, stateFormat = "compact-v2")
        val readDesk = AgentStateRead("agent||codex-desktop:019c-desk", "agent", setOf("identity"), "codex-desktop:019c-desk", "codex-desktop:019c-desk", null, stateFormat = "compact-v2")
        state = state.copy(agentStateReads = mapOf("r-cli" to readCli, "r-desk" to readDesk))
        state = reducer.reduce(
            state,
            """{"type":"agent.state.snapshot","protocolVersion":$PROTOCOL_VERSION,"requestId":"r-cli","scope":"agent","runtimeId":"codex:019c-cli","sessionId":"019c-cli","modelEpoch":"epoch-1","stateFormat":"compact-v2","domains":[{"domain":"identity","modelEpoch":"epoch-1","revision":1,"checkedAt":1,"availability":"ready","completeness":"complete","projectionComplete":true,"value":{"runtimeId":"codex:019c-cli","sessionId":"019c-cli","codexCatalogId":"$cliCatalogId","agentKind":"codex","name":"Codex","sessionName":"修复订单超时","cwd":"/repo/orders","hostId":"host-1"}}],"missing":[],"truncated":false}""",
            channel = "ctl",
        )
        state = reducer.reduce(
            state,
            """{"type":"agent.state.snapshot","protocolVersion":$PROTOCOL_VERSION,"requestId":"r-desk","scope":"agent","runtimeId":"codex-desktop:019c-desk","sessionId":"codex-desktop:019c-desk","modelEpoch":"epoch-1","stateFormat":"compact-v2","domains":[{"domain":"identity","modelEpoch":"epoch-1","revision":1,"checkedAt":1,"availability":"ready","completeness":"complete","projectionComplete":true,"value":{"runtimeId":"codex-desktop:019c-desk","sessionId":"codex-desktop:019c-desk","codexCatalogId":"$deskCatalogId","agentKind":"codexDesktop","name":"Codex Desktop","sessionName":"升级数据库索引","cwd":"/repo/db","hostId":"host-1"}}],"missing":[],"truncated":false}""",
            channel = "ctl",
        )

        assertEquals(setOf(cliCatalogId, deskCatalogId), state.sessions.keys)
        val projection = DrawerCatalogWorker().resolve(
            DrawerCatalogRequest(
                state = state,
                language = AppLanguage.Chinese,
                filter = DrawerCatalogFilter("all", false, CURRENT_CODEX_PROVIDER, null, null, "", enabledAgentKinds = setOf("codex")),
            ),
        )
        assertEquals(setOf(cliCatalogId, deskCatalogId), projection.content.ids)
        assertTrue(projection.content.sessions.all { it.isOnline && it.agentKind == "codex" })
    }

    @Test
    fun `already persisted phantom null-agentKind Codex duplicates self-heal on startup catalog sync and live identity`() = runBlocking {
        val catalogA = "codex-history:" + "a".repeat(64)
        val catalogB = "codex-history:" + "b".repeat(64)
        val file = temporary.newFile()

        // Simulate corrupted cache from prior releases containing same-title null-agentKind entries
        // for both codex-desktop:* and bare CLI thread IDs (including one with hasHistoryCache=true),
        // an orphan unverified runtime stub, and a genuine Pi session.
        SessionCatalogStore(file).save(
            device,
            "host-1",
            listOf(
                SessionCatalogEntry(
                    sessionId = catalogA,
                    name = "项目A会话",
                    cwd = "/repo/project-a",
                    createdAt = 100L,
                    modifiedAt = 200L,
                    messageCount = 5,
                    agentKind = "codex",
                    cachedDisplayName = "项目A会话",
                ),
                SessionCatalogEntry(
                    sessionId = "codex-desktop:thread-a",
                    name = "项目A会话",
                    cwd = "/repo/project-a",
                    createdAt = 0L,
                    modifiedAt = 0L,
                    messageCount = 0,
                    agentKind = null,
                    cachedDisplayName = "项目A会话",
                ),
                SessionCatalogEntry(
                    sessionId = catalogB,
                    name = "项目B会话",
                    cwd = "/repo/project-b",
                    createdAt = 150L,
                    modifiedAt = 250L,
                    messageCount = 3,
                    agentKind = "codex",
                    cachedDisplayName = "项目B会话",
                ),
                SessionCatalogEntry(
                    sessionId = "019c-bare-thread-b",
                    name = "项目B会话",
                    cwd = "/repo/project-b",
                    createdAt = 0L,
                    modifiedAt = 0L,
                    messageCount = 0,
                    hasHistoryCache = true,
                    agentKind = null,
                    cachedDisplayName = "项目B会话",
                ),
                SessionCatalogEntry(
                    sessionId = "019c-orphan-stub",
                    name = "旧改名前标题",
                    cwd = "/repo/project-b",
                    createdAt = 0L,
                    modifiedAt = 0L,
                    messageCount = 0,
                    hasHistoryCache = true,
                    agentKind = null,
                    cachedDisplayName = "旧改名前标题",
                ),
                SessionCatalogEntry(
                    sessionId = "untitled-pi-stub",
                    name = null,
                    cwd = "/repo/project-a",
                    createdAt = 0L,
                    modifiedAt = 0L,
                    messageCount = 0,
                    agentKind = null,
                ),
                SessionCatalogEntry(
                    sessionId = "legacy-untyped-pi",
                    name = "旧版无类型 Pi 会话",
                    cwd = "/repo/project-a",
                    createdAt = 60L,
                    modifiedAt = 120L,
                    messageCount = 2,
                    agentKind = null,
                    cachedDisplayName = "旧版无类型 Pi 会话",
                ),
                SessionCatalogEntry(
                    sessionId = "real-pi-session",
                    name = "真正的 Pi 会话",
                    cwd = "/repo/project-a",
                    createdAt = 90L,
                    modifiedAt = 180L,
                    messageCount = 2,
                    agentKind = "pi",
                    cachedDisplayName = "真正的 Pi 会话",
                ),
            ),
        )

        val loaded = SessionCatalogStore(file).load(device, "host-1").associateBy(SessionCatalogEntry::sessionId)
        assertEquals("codexDesktop", loaded["codex-desktop:thread-a"]?.agentKind)
        assertFalse("019c-bare-thread-b" in loaded)
        // Untitled Pi stub in a directory whose Codex sessions all have titles must not be misclassified as a Codex shadow.
        assertTrue("untitled-pi-stub" in loaded)
        assertTrue("legacy-untyped-pi" in loaded)
        assertTrue("real-pi-session" in loaded)

        // Startup cache hydration seeds unifiedCodexHistory=true before device.ready when codex-history:* entries exist.
        val state = loadHostCache {
            RemoteState(
                hostId = "host-1",
                hostName = "Workstation",
                deviceId = device.deviceId,
                unifiedCodexHistory = false,
                sessions = loaded,
            )
        }
        assertTrue(state.unifiedCodexHistory)

        // When Pi is disabled in Agent Enablement, unverified legacy null-agentKind rows cannot bypass enablement.
        val codexOnlyDrawer = DrawerCatalogWorker().resolve(
            DrawerCatalogRequest(
                state = state,
                language = AppLanguage.Chinese,
                filter = DrawerCatalogFilter("all", false, CURRENT_CODEX_PROVIDER, null, null, "", enabledAgentKinds = setOf("codex")),
            ),
        )
        assertEquals(setOf(catalogA, catalogB), codexOnlyDrawer.content.ids)

        // Filtering explicitly by Pi includes legacy untyped Pi rows while still forbidding archive until agentKind is confirmed.
        val piDrawer = DrawerCatalogWorker().resolve(
            DrawerCatalogRequest(
                state = state,
                language = AppLanguage.Chinese,
                filter = DrawerCatalogFilter("pi", false, CURRENT_CODEX_PROVIDER, null, null, "", enabledAgentKinds = setOf("pi", "codex")),
            ),
        )
        assertEquals(setOf("untitled-pi-stub", "legacy-untyped-pi", "real-pi-session", "019c-orphan-stub"), piDrawer.content.ids)
        val legacyRow = piDrawer.content.sessions.first { it.sessionId == "legacy-untyped-pi" }
        assertNull(legacyRow.catalogEntry?.agentKind)
        assertEquals(L10n.tr("尚未获取会话类型"), drawerArchiveUnavailableReason(legacyRow, state.copy(e2eReady = true, connection = RelayConnection.ONLINE)))

        // Complete HostState.catalog with only Codex enabled (Pi omitted from backends) evicts orphan runtime stubs
        // (even when hasHistoryCache=true) and 0-timestamp codexDesktop placeholders, while keeping genuine/legacy Pi rows.
        val synced = state.withModelFixture(
            "catalog",
            """{"sessions":[
                {"sessionId":"$catalogA","name":"项目A会话","cwd":"/repo/project-a","createdAt":100,"modifiedAt":200,"messageCount":5,"agentKind":"codex"},
                {"sessionId":"$catalogB","name":"项目B会话","cwd":"/repo/project-b","createdAt":150,"modifiedAt":250,"messageCount":3,"agentKind":"codex"}
            ],"backends":[{"kind":"codex","ready":true,"complete":true,"sessions":2}],"nextCursor":null,"truncated":false}""",
            scope = "host",
        )
        assertFalse("019c-orphan-stub" in synced.sessions)
        assertFalse("untitled-pi-stub" in synced.sessions)
        assertFalse("codex-desktop:thread-a" in synced.sessions)
        assertFalse("019c-bare-thread-b" in synced.sessions)
        assertEquals(
            setOf(catalogA, catalogB, "legacy-untyped-pi", "real-pi-session"),
            cachedHistoryTree(synced).single().directories.flatMap { it.sessions }.map { it.sessionId }.toSet(),
        )
        val syncedPiDrawer = DrawerCatalogWorker().resolve(
            DrawerCatalogRequest(
                state = synced,
                language = AppLanguage.Chinese,
                filter = DrawerCatalogFilter("pi", false, CURRENT_CODEX_PROVIDER, null, null, "", enabledAgentKinds = setOf("pi", "codex")),
            ),
        )
        assertEquals(setOf("legacy-untyped-pi", "real-pi-session"), syncedPiDrawer.content.ids)

        // An offline first-page read for an already-evicted session ID must never resurrect a phantom catalog entry.
        val evictedOfflineRead = synced
            .copy(selectedOfflineSessionId = "019c-bare-thread-b")
            .beginSessionRead("offline:019c-bare-thread-b", SessionReadKind.FIRST_PAGE, "op-evicted")
            .state
            .applyFirstSessionPage("op-evicted", SessionGraph("019c-bare-thread-b", cursor = SessionBranchCursor("leaf")))
        assertFalse("019c-bare-thread-b" in evictedOfflineRead.sessions)

        // Live runtime carrying codexCatalogId also migrates cached title/history from any residual untyped wire entry.
        val residualId = "019c-live-migrate"
        val catalogC = "codex-history:" + "c".repeat(64)
        val withResidual = synced.copy(
            sessions = synced.sessions + (
                residualId to SessionCatalogEntry(
                    sessionId = residualId,
                    cwd = "/repo/project-c",
                    hasHistoryCache = true,
                    agentKind = null,
                    cachedDisplayName = "迁移过来的本地标题",
                )
            ),
        )
        val migrated = reducer.reduce(
            withResidual,
            """{"type":"runtime.online","runtime":{"runtimeId":"codex:$residualId","sessionId":"$residualId","codexCatalogId":"$catalogC","name":"Codex","cwd":"/repo/project-c","status":"idle"}}""",
        )
        assertFalse(residualId in migrated.sessions)
        assertEquals("codex", migrated.sessions[catalogC]?.agentKind)
        assertEquals("迁移过来的本地标题", migrated.sessions[catalogC]?.cachedDisplayName)
        assertTrue(migrated.sessions[catalogC]?.hasHistoryCache == true)
    }

    @Test
    fun `empty-cache cold-start handshake migrates typed runtime placeholders when unified codex settles`() {
        val catalogCli = "codex-history:" + "d".repeat(64)
        val catalogDesk = "codex-history:" + "e".repeat(64)
        var state = RemoteState(
            hostId = "host-1",
            hostName = "Workstation",
            deviceId = device.deviceId,
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            // Empty disk cache before 2nd device.ready settles unifiedCodexHistory.
            unifiedCodexHistory = false,
            agentModelEpoch = "epoch-1",
        )

        // Pre-unified runtime.online writes runtime-only placeholders with inferred agentKind.
        state = reducer.reduce(
            state,
            """{"type":"runtime.online","runtime":{"runtimeId":"codex:019c-cold-cli","sessionId":"019c-cold-cli","name":"Codex","sessionName":"冷启动终端标题","cwd":"/repo/cli","status":"idle"}}""",
        ).reconcileSessionTitleCache(state)
        state = reducer.reduce(
            state,
            """{"type":"runtime.online","runtime":{"runtimeId":"codex-desktop:019c-cold-desk","sessionId":"codex-desktop:019c-cold-desk","name":"Codex Desktop","sessionName":"冷启动桌面标题","cwd":"/repo/desk","status":"idle"}}""",
        ).reconcileSessionTitleCache(state)
        state = state.copy(
            sessions = state.sessions + (
                "019c-cold-cli" to state.sessions.getValue("019c-cold-cli").copy(hasHistoryCache = true)
            ) + (
                // Genuine disk-scanned legacy rollback entry (modifiedAt > 0) must be preserved for rollback.
                "019c-legacy-rollback" to SessionCatalogEntry(
                    sessionId = "019c-legacy-rollback",
                    name = "回滚保留会话",
                    cwd = "/repo/legacy",
                    createdAt = 100L,
                    modifiedAt = 200L,
                    messageCount = 4,
                    agentKind = "codex",
                    cachedDisplayName = "回滚保留会话",
                )
            ),
        )

        // Negotiated unifiedCodexHistory arrives, followed by identity with codexCatalogId.
        val readCli = AgentStateRead("agent||019c-cold-cli", "agent", setOf("identity"), "codex:019c-cold-cli", "019c-cold-cli", null, stateFormat = "compact-v2")
        val readDesk = AgentStateRead("agent||codex-desktop:019c-cold-desk", "agent", setOf("identity"), "codex-desktop:019c-cold-desk", "codex-desktop:019c-cold-desk", null, stateFormat = "compact-v2")
        val readRollback = AgentStateRead("agent||019c-legacy-rollback", "agent", setOf("identity"), "codex:019c-legacy-rollback", "019c-legacy-rollback", null, stateFormat = "compact-v2")
        val catalogRollback = "codex-history:" + "f".repeat(64)
        state = state.copy(
            unifiedCodexHistory = true,
            runtimes = state.runtimes + (
                "codex:019c-legacy-rollback" to RuntimeSummary("codex:019c-legacy-rollback", "Codex", "/repo/legacy", "idle", "019c-legacy-rollback")
            ),
            agentStateReads = mapOf("r1" to readCli, "r2" to readDesk, "r3" to readRollback),
        )
        state = reducer.reduce(
            state,
            """{"type":"agent.state.snapshot","protocolVersion":$PROTOCOL_VERSION,"requestId":"r1","scope":"agent","runtimeId":"codex:019c-cold-cli","sessionId":"019c-cold-cli","modelEpoch":"epoch-1","stateFormat":"compact-v2","domains":[{"domain":"identity","modelEpoch":"epoch-1","revision":1,"checkedAt":1,"availability":"ready","completeness":"complete","projectionComplete":true,"value":{"runtimeId":"codex:019c-cold-cli","sessionId":"019c-cold-cli","codexCatalogId":"$catalogCli","agentKind":"codex","name":"Codex","cwd":"/repo/cli","hostId":"host-1"}}],"missing":[],"truncated":false}""",
            channel = "ctl",
        )
        state = reducer.reduce(
            state,
            """{"type":"agent.state.snapshot","protocolVersion":$PROTOCOL_VERSION,"requestId":"r2","scope":"agent","runtimeId":"codex-desktop:019c-cold-desk","sessionId":"codex-desktop:019c-cold-desk","modelEpoch":"epoch-1","stateFormat":"compact-v2","domains":[{"domain":"identity","modelEpoch":"epoch-1","revision":1,"checkedAt":1,"availability":"ready","completeness":"complete","projectionComplete":true,"value":{"runtimeId":"codex-desktop:019c-cold-desk","sessionId":"codex-desktop:019c-cold-desk","codexCatalogId":"$catalogDesk","agentKind":"codexDesktop","name":"Codex Desktop","cwd":"/repo/desk","hostId":"host-1"}}],"missing":[],"truncated":false}""",
            channel = "ctl",
        )
        state = reducer.reduce(
            state,
            """{"type":"agent.state.snapshot","protocolVersion":$PROTOCOL_VERSION,"requestId":"r3","scope":"agent","runtimeId":"codex:019c-legacy-rollback","sessionId":"019c-legacy-rollback","modelEpoch":"epoch-1","stateFormat":"compact-v2","domains":[{"domain":"identity","modelEpoch":"epoch-1","revision":1,"checkedAt":1,"availability":"ready","completeness":"complete","projectionComplete":true,"value":{"runtimeId":"codex:019c-legacy-rollback","sessionId":"019c-legacy-rollback","codexCatalogId":"$catalogRollback","agentKind":"codex","name":"Codex","cwd":"/repo/legacy","hostId":"host-1"}}],"missing":[],"truncated":false}""",
            channel = "ctl",
        )

        // Runtime-only placeholders were removed and migrated; real rollback entry stayed intact (while hidden in unified UI).
        assertFalse("019c-cold-cli" in state.sessions)
        assertFalse("019c-cold-desk" in state.sessions)
        assertTrue("019c-legacy-rollback" in state.sessions)
        assertEquals("冷启动终端标题", state.sessions[catalogCli]?.cachedDisplayName)
        assertTrue(state.sessions[catalogCli]?.hasHistoryCache == true)
        assertEquals("冷启动桌面标题", state.sessions[catalogDesk]?.cachedDisplayName)
        assertEquals("回滚保留会话", state.sessions[catalogRollback]?.cachedDisplayName)
        assertEquals(
            setOf(catalogCli, catalogDesk, catalogRollback),
            cachedHistoryTree(state).single().directories.flatMap { it.sessions }.map { it.sessionId }.toSet(),
        )
    }
}

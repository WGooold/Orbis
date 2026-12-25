package com.orbising.orbis

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class HomeUiSnapshotTest {
    private fun pairing(id: String) = HostPairing(id, id, "public", "root", emptyList(), "wss://example.test", "device", "credential")

    private fun catalogState(): RemoteState {
        val entry = SessionCatalogEntry("loaded", name = "Loaded", cwd = "/repo", agentKind = "codex", modelProvider = "one")
        val result = CatalogQueryResult(CatalogQuery(agentKind = "codex", provider = "all"), "epoch", 1,
            "snapshot", listOf(entry), 400, 30, "next-page", true, false,
            listOf("one", "outside-loaded-page"), false, false,
            previewsComplete = true, directoryTotals = mapOf("/repo" to 200))
        return RemoteState(hostId = "h", sessions = mapOf(entry.sessionId to entry),
            currentProviders = mapOf("codex" to "one"), catalogQuery = result)
    }

    // FT-G11-PREVIEW-02: retain query coverage/counts and global facets through the
    // lightweight UI boundary, including a provider with no locally loaded rows.
    @Test fun `query metadata reaches the drawer through both home state and selected host`() = runBlocking {
        val source = catalogState()
        val ui = HomeUiWorker().resolve(source, listOf(HostSnapshot(pairing("h"), source)), AppLanguage.Chinese)
        assertSame(source.catalogQuery, ui.state.catalogQuery)
        assertSame(source.catalogQuery, ui.hosts.single().state.catalogQuery)
        val drawer = DrawerCatalogWorker().resolve(DrawerCatalogRequest(ui.hosts.single().state,
            AppLanguage.Chinese, DrawerCatalogFilter("codex", false, "all", "one", "one", ""), ui.catalog))
        assertTrue(drawer.options.any { it.key == providerFilterKey("outside-loaded-page") })
        assertEquals(listOf("loaded"), drawer.content.sessions.map { it.sessionId })
    }

    // CODEX-UNIFIED-RESUME-UI-01: the drawer must retain the Host's exact resume choices for a non-running row.
    @Test fun `Codex history resume choices survive home publication and follow Host changes`() {
        val id = "codex-history:" + "a".repeat(64)
        val bothModes = listOf("desktop", "terminal")
        val entry = SessionCatalogEntry(id, cwd = "/repo", agentKind = "codex", codexLaunchModes = bothModes)
        val source = RemoteState(hostId = "h", connection = RelayConnection.ONLINE, e2eReady = true,
            sessions = mapOf(id to entry), unifiedCodexHistory = true, supportedAgents = setOf("codex", "codexDesktop"),
            agentEnablementRevision = 1, agentEnablementRows = listOf(
                AgentEnablementRow("codex", "Codex Terminal", true), AgentEnablementRow("codexDesktop", "Codex Desktop", true)))
        val worker = HomeUiWorker()
        fun publish(state: RemoteState) = worker.resolve(state, listOf(HostSnapshot(pairing("h"), state)), AppLanguage.Chinese)

        val ready = publish(source)
        val row = ready.catalog.single().directories.single().sessions.single()
        assertFalse(row.isOnline)
        assertEquals(id, row.sessionId)
        assertEquals(bothModes, ready.state.codexResumeModes(id))
        assertEquals(bothModes, ready.hosts.single().state.codexResumeModes(id))

        val desktopDisabled = publish(source.copy(agentEnablementRevision = 2, agentEnablementRows = source.agentEnablementRows.map {
            if (it.kind == "codexDesktop") it.copy(enabled = false) else it
        }))
        assertSame(ready.catalog, desktopDisabled.catalog)
        assertEquals(listOf("terminal"), desktopDisabled.state.codexResumeModes(id))

        val onlyDesktopConnected = publish(source.copy(supportedAgents = setOf("codexDesktop")))
        assertEquals(listOf("desktop"), onlyDesktopConnected.state.codexResumeModes(id))
        assertTrue(publish(source.copy(unifiedCodexHistory = false)).state.codexResumeModes(id).isEmpty())
    }

    // FT-G11-PREVIEW-02: metadata-only pages publish without rebuilding the tree;
    // streaming transcript updates still reuse the same retained surface.
    @Test fun `metadata changes publish while transcript changes reuse the catalog surface`() {
        val worker = HomeUiWorker()
        val source = catalogState()
        fun resolve(state: RemoteState) = worker.resolve(state, listOf(HostSnapshot(pairing("h"), state)), AppLanguage.Chinese)
        val before = resolve(source)
        val changed = source.copy(catalogQuery = source.catalogQuery!!.copy(revision = 2, totalSessions = 401,
            directoryTotals = mapOf("/repo" to 201), providers = listOf("one", "new-provider")))
        val after = resolve(changed)
        assertNotSame(before, after)
        assertSame(before.catalog, after.catalog)
        assertSame(changed.catalogQuery, after.state.catalogQuery)
        repeat(60) { index ->
            val message = ChatMessage("a", "assistant", listOf(RemoteContent("text", "$index")), 1)
            assertSame(after, resolve(changed.copy(conversations = mapOf("r" to RuntimeConversation(messages = listOf(message))))))
        }
        assertTrue(after.state.conversations.isEmpty())
        assertTrue(after.state.sessionGraphs.isEmpty())
    }

    // S18 / SC72: selecting a computer must not turn another secured connection offline.
    @Test fun `online hosts stay online across selection changes`() {
        val worker = HomeUiWorker()
        val first = RemoteState(hostId = "first", connection = RelayConnection.ONLINE, e2eReady = true)
        val second = first.copy(hostId = "second")
        val hosts = listOf(HostSnapshot(pairing("first"), first), HostSnapshot(pairing("second"), second))

        for (selected in listOf(first, second, first)) {
            val snapshot = worker.resolve(selected, hosts, AppLanguage.Chinese)
            assertEquals(selected.hostId, snapshot.state.hostId)
            assertTrue(snapshot.hosts.all { it.state.connection == RelayConnection.ONLINE && it.state.e2eReady })
        }
    }

    // S18 / SC72: background handshake loss/recovery must publish even if Relay stays online.
    @Test fun `background host security changes invalidate the menu without changing selection`() {
        val worker = HomeUiWorker()
        val selected = RemoteState(hostId = "selected", connection = RelayConnection.ONLINE, e2eReady = true)
        val connecting = selected.copy(hostId = "background", e2eReady = false)
        fun resolve(background: RemoteState) = worker.resolve(selected,
            listOf(HostSnapshot(pairing("selected"), selected), HostSnapshot(pairing("background"), background)),
            AppLanguage.Chinese)

        val pending = resolve(connecting)
        assertFalse(pending.hosts.last().state.e2eReady)
        val online = resolve(connecting.copy(e2eReady = true))
        assertNotSame(pending, online)
        assertTrue(online.hosts.last().state.e2eReady)
        val disconnected = resolve(connecting.copy(connection = RelayConnection.RECONNECTING))
        assertFalse(disconnected.hosts.last().state.e2eReady)
        val handshaking = resolve(connecting)
        assertFalse(handshaking.hosts.last().state.e2eReady)
        val recovered = resolve(connecting.copy(e2eReady = true))
        assertNotSame(handshaking, recovered)
        assertTrue(recovered.hosts.last().state.e2eReady)
        assertEquals("selected", recovered.state.hostId)
        assertTrue(recovered.state.e2eReady)
    }

    // Current and background Host transcripts must never invalidate the retained home surface.
    @Test fun `unrelated transcripts reuse the surface while menu and archive facts remain live`() {
        val worker = HomeUiWorker()
        val runtime = RuntimeSummary("r", "Agent", "/repo", "idle", "s", agentKind = "codex", sessionName = "Name")
        val answer = ChatMessage("a", "assistant", listOf(RemoteContent("text", "First")), 1)
        val initial = RemoteState(hostId = "h", runtimes = mapOf("r" to runtime),
            sessions = mapOf("s" to SessionCatalogEntry("s", cwd = "/repo", agentKind = "codex")),
            conversations = mapOf("r" to RuntimeConversation(messages = listOf(answer))))
        val other = initial.copy(hostId = "other")
        fun resolve(current: RemoteState, background: RemoteState = other) = worker.resolve(current,
            listOf(HostSnapshot(pairing("h"), current), HostSnapshot(pairing("other"), background)), AppLanguage.Chinese)
        val before = resolve(initial)
        repeat(60) { index ->
            val changed = initial.copy(conversations = mapOf("r" to RuntimeConversation(messages = listOf(answer.copy(content = listOf(RemoteContent("text", "$index")))))))
            assertSame(before, resolve(changed, changed.copy(hostId = "other")))
        }
        assertTrue(before.state.conversations.isEmpty())
        assertTrue(before.state.sessionGraphs.isEmpty())
        assertTrue(before.hosts.all { it.state.conversations.isEmpty() })
        val waiting = other.copy(runtimes = mapOf("r" to runtime.copy(status = "waiting_local_interaction")))
        val menu = resolve(initial, waiting)
        assertNotSame(before, menu)
        assertTrue(menu.hosts.last().hasPendingInteraction)
        val (archived, _) = initial.createArchive("archive", "s", "codex", true, 10)
        assertTrue(resolve(archived).catalog.single().directories.single().sessions.single().isArchived)
        val switched = worker.resolve(other, listOf(HostSnapshot(pairing("other"), other)), AppLanguage.Chinese)
        assertEquals("other", switched.state.hostId)
        assertEquals("other", switched.catalog.single().hostId)
    }

    // OPENCLAW-DRAWER-01: SessionDrawer consumes HomeUiSnapshot.state (homeState); negotiated
    // agent capabilities and launchability must survive the home slice for filtering and archiving.
    @Test fun `OpenClaw and negotiated agent capabilities survive home publication into SessionDrawer`() {
        val worker = HomeUiWorker()
        val offlineId = "openclaw:host:offline"
        val onlineId = "openclaw:host:online"
        val offlineEntry = SessionCatalogEntry(offlineId, name = "Offline Claw", cwd = "/claw", agentKind = "openclaw")
        val onlineEntry = SessionCatalogEntry(onlineId, name = "Online Claw", cwd = "/claw", agentKind = "openclaw")
        val onlineRuntime = RuntimeSummary("openclaw:r1", "OpenClaw", "/claw", "idle", onlineId, agentKind = "openclaw")
        val openCodeUnavailable = OpenCodeAvailability(ready = false, reason = "not_installed")
        val source = RemoteState(
            hostId = "h",
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            openClawNegotiated = true,
            agyNegotiated = true,
            agyDesktopNegotiated = true,
            kimiCodeSupported = true,
            kimiCodeDesktopSupported = true,
            launchableAgents = setOf("openclaw", "dshDesktop", "hermes", AGY_KIND, AGY_DESKTOP_KIND),
            openCodeAvailability = openCodeUnavailable,
            openClawBackendAdvice = "ready-advice",
            runtimes = mapOf(onlineRuntime.runtimeId to onlineRuntime),
            sessions = mapOf(offlineId to offlineEntry, onlineId to onlineEntry),
        )
        fun publish(state: RemoteState) = worker.resolve(state, listOf(HostSnapshot(pairing("h"), state)), AppLanguage.Chinese)

        val admitted = publish(source)
        for (published in listOf(admitted.state, admitted.hosts.single().state)) {
            assertTrue(published.openClawNegotiated)
            assertTrue(published.agyNegotiated)
            assertTrue(published.agyDesktopNegotiated)
            assertTrue(published.kimiCodeSupported)
            assertTrue(published.kimiCodeDesktopSupported)
            assertEquals(source.launchableAgents, published.launchableAgents)
            assertEquals(openCodeUnavailable, published.openCodeAvailability)
            assertEquals("ready-advice", published.openClawBackendAdvice)
        }
        val filters = visibleDrawerAgentFilters(admitted.state)
        assertTrue(DrawerAgentFilter.OpenClaw in filters)
        assertTrue(DrawerAgentFilter.Kimi in filters)
        assertTrue(DrawerAgentFilter.KimiDesktop in filters)
        assertTrue(DrawerAgentFilter.DeepSeekDesktop in filters)
        assertTrue(DrawerAgentFilter.Hermes in filters)
        assertTrue(DrawerAgentFilter.Agy in filters)
        assertTrue(DrawerAgentFilter.AgyDesktop in filters)
        assertTrue(DrawerAgentFilter.OpenCode in filters)
        assertEquals("openclaw", effectiveDrawerAgentFilterKey("openclaw", admitted.state))

        val rows = admitted.catalog.single().directories.single().sessions.associateBy { it.sessionId }
        assertNull(drawerArchiveUnavailableReason(rows.getValue(offlineId), admitted.state))
        assertNull(drawerArchiveUnavailableReason(rows.getValue(onlineId), admitted.state))

        val running = publish(source.copy(runtimes = mapOf(onlineRuntime.runtimeId to onlineRuntime.copy(status = "running"))))
        val runningRows = running.catalog.single().directories.single().sessions.associateBy { it.sessionId }
        assertEquals(L10n.tr("等待任务完成后归档"), drawerArchiveUnavailableReason(runningRows.getValue(onlineId), running.state))

        // Launchable-only OpenClaw (before any session exists) still exposes the OpenClaw filter when negotiated.
        val launchableOnly = publish(source.copy(runtimes = emptyMap(), sessions = emptyMap()))
        assertTrue(DrawerAgentFilter.OpenClaw in visibleDrawerAgentFilters(launchableOnly.state))

        // Unnegotiated Host hides OpenClaw filter, resets active selection, and blocks OpenClaw archiving.
        val unnegotiated = publish(source.copy(openClawNegotiated = false))
        assertFalse(unnegotiated.state.openClawNegotiated)
        assertFalse(DrawerAgentFilter.OpenClaw in visibleDrawerAgentFilters(unnegotiated.state, selected = DrawerAgentFilter.OpenClaw))
        assertEquals(DrawerAgentFilter.All.key, effectiveDrawerAgentFilterKey("openclaw", unnegotiated.state))
        val unnegotiatedRows = unnegotiated.catalog.single().directories.single().sessions.associateBy { it.sessionId }
        assertEquals(L10n.tr("连接电脑后可操作"), drawerArchiveUnavailableReason(unnegotiatedRows.getValue(offlineId), unnegotiated.state))
    }

    @Test fun `supportsRemoteDesktop survives home publication slice`() {
        val worker = HomeUiWorker()
        val source = RemoteState(
            hostId = "h",
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            supportsRemoteDesktop = true,
        )
        val published = worker.resolve(source, listOf(HostSnapshot(pairing("h"), source)), AppLanguage.Chinese)
        assertTrue(published.state.supportsRemoteDesktop)

        val disabled = worker.resolve(source.copy(supportsRemoteDesktop = false), listOf(HostSnapshot(pairing("h"), source.copy(supportsRemoteDesktop = false))), AppLanguage.Chinese)
        assertFalse(disabled.state.supportsRemoteDesktop)
    }

    @Test fun `runtime view close negotiation survives home publication for geminiWeb and codex cards`() {
        val geminiId = "gemini-web:session-1"
        val codexId = "codex-desktop:session-2"
        val runtimes = mapOf(
            geminiId to RuntimeSummary(runtimeId = geminiId, name = "Gemini Web", cwd = "/repo", status = "idle", sessionId = geminiId, agentKind = "geminiWeb"),
            codexId to RuntimeSummary(runtimeId = codexId, name = "Codex Desktop", cwd = "/repo", status = "idle", sessionId = codexId, agentKind = "codexDesktop"),
        )
        val caps = mapOf(
            geminiId to RuntimeCapabilities(
                commands = listOf(RuntimeSlashCommand(RUNTIME_VIEW_CLOSE_CAPABILITY, source = "builtin", closeGeneration = "gen-1")),
            ),
            codexId to RuntimeCapabilities(
                commands = listOf(RuntimeSlashCommand("quit", source = "builtin")),
            ),
        )
        val worker = HomeUiWorker()
        val unnegotiatedView = RemoteState(
            hostId = "h",
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            runtimeCloseNegotiated = true,
            runtimeViewCloseNegotiated = false,
            runtimes = runtimes,
            capabilities = caps,
        )
        val before = worker.resolve(unnegotiatedView, listOf(HostSnapshot(pairing("h"), unnegotiatedView)), AppLanguage.Chinese)
        assertFalse(before.state.runtimeViewCloseNegotiated)
        assertFalse(before.state.canCloseRuntime(geminiId))
        assertTrue(before.state.canCloseRuntime(codexId))

        val negotiatedView = unnegotiatedView.copy(runtimeViewCloseNegotiated = true)
        val after = worker.resolve(negotiatedView, listOf(HostSnapshot(pairing("h"), negotiatedView)), AppLanguage.Chinese)
        assertTrue(after.state.runtimeViewCloseNegotiated)
        assertTrue(after.state.canCloseRuntime(geminiId))
        assertTrue(after.state.canCloseRuntime(codexId))
        assertEquals(setOf(geminiId, codexId), after.state.closePlan(setOf(geminiId, codexId))?.runtimeIds)
    }
}

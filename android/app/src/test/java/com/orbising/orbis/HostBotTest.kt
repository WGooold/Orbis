package com.orbising.orbis

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class HostBotTest {
    @Test
    fun negotiatesHostBotFeatureParsesManagedIdsAndIsolatesSessions() {
        val unnegotiated = buildJsonObject {
            put("type", "device.ready")
            put("hostFeatures", buildJsonArray { add("device.features"); add("host.bot.v1") })
        }
        assertFalse(readyAdmitsHostBot(unnegotiated))
        assertTrue(HOST_FEATURE_BOT in requestedAgentFeatures(unnegotiated))

        val negotiated = buildJsonObject {
            put("type", "device.ready")
            put("hostFeatures", buildJsonArray { add("device.features"); add("host.bot.v1") })
            put("deviceFeatures", buildJsonArray { add("device.features"); add("host.bot.v1") })
        }
        assertTrue(readyAdmitsHostBot(negotiated))

        val snapJson = buildJsonObject {
            put("revision", 4)
            put("enabled", true)
            put("name", "Orbis Bot")
            put("agentKind", "codex")
            put("availableAgents", buildJsonArray { add("codex"); add("claude") })
            put("spawnMode", "auto")
            put("homeDir", "/tmp/bot/home")
            put("sessionId", "s-bot")
            put("runtimeId", "rt-bot")
            put("status", "needs_you")
            put("soul", "# Soul")
            put("memory", "# Memory")
            put("runningCount", 1)
            put("needsYouCount", 1)
            put("managedRuntimeIds", buildJsonArray { add("rt-bot-old") })
            put("managedSessionIds", buildJsonArray { add("s-bot-old") })
            put("items", buildJsonArray {
                add(buildJsonObject {
                    put("id", "item-1")
                    put("title", "修复登录跳转")
                    put("repoPath", "/repo/app")
                    put("cwd", "/repo/wt/item-1")
                    put("branch", "bot/fix-login")
                    put("agentKind", "codex")
                    put("sessionId", "s-worker-1")
                    put("runtimeId", "rt-worker-1")
                    put("status", "needs_you")
                    put("createdAt", 1000L)
                    put("updatedAt", 2000L)
                })
            })
        }
        val parsed = parseHostBotSnapshot(snapJson)
        assertNotNull(parsed)
        assertEquals(4, parsed!!.revision)
        assertEquals("warning", botTabBadgeTone(parsed))
        assertTrue("rt-bot-old" in parsed.managedRuntimeIds)
        assertTrue("rt-worker-1" in parsed.managedRuntimeIds)
        assertTrue("s-bot-old" in parsed.managedSessionIds)

        val rtBot = RuntimeSummary(runtimeId = "rt-bot", name = "Bot", cwd = "/tmp/bot/home", status = "idle", sessionId = "s-bot", agentKind = "codex")
        val rtWorker = RuntimeSummary(runtimeId = "rt-worker-1", name = "Worker", cwd = "/repo/wt/item-1", status = "running", sessionId = "s-worker-1", agentKind = "codex")
        val rtUser = RuntimeSummary(runtimeId = "rt-user", name = "User", cwd = "/repo/app", status = "idle", sessionId = "s-user", agentKind = "claude")

        assertTrue(isBotMainRuntime(rtBot, parsed))
        assertFalse(isBotMainRuntime(rtWorker, parsed))
        assertTrue(isBotOwnedRuntime(rtBot, parsed))
        assertTrue(isBotOwnedRuntime(rtWorker, parsed))
        assertFalse(isBotOwnedRuntime(rtUser, parsed))

        assertTrue(isBotOwnedSession("s-bot", "/tmp/bot/home", parsed))
        assertTrue(isBotOwnedSession("codex-history:s-worker-1", "/repo/wt/item-1", parsed))
        assertTrue(isBotOwnedSession("s-bot-old", "/other", parsed))
        assertFalse(isBotOwnedSession("s-user", "/repo/app", parsed))

        val state = RemoteState(
            deviceId = "dev-1",
            connection = RelayConnection.ONLINE,
            botSnapshot = parsed,
            runtimes = mapOf("rt-bot" to rtBot, "rt-worker-1" to rtWorker, "rt-user" to rtUser),
            homeSnapshot = listOf(
                HomeRuntimeCard(rtBot, "Bot", false),
                HomeRuntimeCard(rtWorker, "Worker", true),
                HomeRuntimeCard(rtUser, "User", false),
            ),
        )
        assertEquals(listOf("rt-user"), state.homeCards.map { it.runtime.runtimeId })
        val restorer = LastSessionRestorer()
        assertNull(restorer.next(state, LastSession("dev-1", "rt-bot", "s-bot")))

        val dismissReq = buildHostBotDismissPayload(19, "req-d", itemId = "item-1", clearCompleted = null)
        assertEquals("host.bot.item.dismiss", dismissReq["type"]?.jsonPrimitive?.content)
        assertEquals("item-1", dismissReq["itemId"]?.jsonPrimitive?.content)
    }

    @Test
    fun botTabSelectionConvergesToBotMainRuntimeWithoutClobberingWorkerOverlays() {
        // Explicit switch to Bot tab replaces previously selected user runtime and clears offline session
        val explicitToOnlineBot = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = true,
            activeBotRuntimeId = "rt-bot",
            selectedRuntimeId = "rt-user",
            selectedOfflineSessionId = "offline-1",
            viewingBotWorkerOverlay = false,
            hasBlockingOverlay = false,
        )
        assertTrue(explicitToOnlineBot.applyRuntimeSelection)
        assertEquals("rt-bot", explicitToOnlineBot.selectRuntimeId)
        assertTrue(explicitToOnlineBot.clearOfflineSession)

        // Explicit switch to Bot tab while Bot is sleeping clears stale user runtime so Chat overlay doesn't cover cold shell
        val explicitToColdBot = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = true,
            activeBotRuntimeId = null,
            selectedRuntimeId = "rt-user",
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = false,
            hasBlockingOverlay = false,
        )
        assertTrue(explicitToColdBot.applyRuntimeSelection)
        assertNull(explicitToColdBot.selectRuntimeId)

        // Reactive convergence on Bot tab overrides a restored non-Bot runtime once activeBotRuntime is online
        val reactiveOverride = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = false,
            activeBotRuntimeId = "rt-bot",
            selectedRuntimeId = "rt-user",
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = false,
            hasBlockingOverlay = false,
        )
        assertTrue(reactiveOverride.applyRuntimeSelection)
        assertEquals("rt-bot", reactiveOverride.selectRuntimeId)

        // Opening a Bot worker item (either live runtime or launch:* placeholder) is never clobbered
        val workerLiveOverlay = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = false,
            activeBotRuntimeId = "rt-bot",
            selectedRuntimeId = "rt-worker-1",
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = true,
            hasBlockingOverlay = false,
        )
        assertFalse(workerLiveOverlay.applyRuntimeSelection)

        val workerLaunchOverlay = resolveBotTabRuntimeSelection(
            isBotTab = true,
            explicitTabSwitch = false,
            activeBotRuntimeId = "rt-bot",
            selectedRuntimeId = "launch:req-worker",
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = true,
            hasBlockingOverlay = false,
        )
        assertFalse(workerLaunchOverlay.applyRuntimeSelection)
    }

    @Test
    fun botAutoWakeKeyResetsAcrossDisconnectsSoHostRestartWakesAgain() {
        val (k1, wake1) = nextBotAutoWokenSessionKey(
            currentKey = null,
            e2eReady = true,
            enabled = true,
            sessionId = "s-bot",
            activeBotRuntimeId = null,
            botBusy = false,
        )
        assertEquals("s-bot", k1)
        assertTrue(wake1)

        val (k2, wake2) = nextBotAutoWokenSessionKey(
            currentKey = k1,
            e2eReady = true,
            enabled = true,
            sessionId = "s-bot",
            activeBotRuntimeId = null,
            botBusy = false,
        )
        assertEquals("s-bot", k2)
        assertFalse(wake2)

        val (kDisconnected, wakeDisconnected) = nextBotAutoWokenSessionKey(
            currentKey = k2,
            e2eReady = false,
            enabled = true,
            sessionId = "s-bot",
            activeBotRuntimeId = null,
            botBusy = false,
        )
        assertNull(kDisconnected)
        assertFalse(wakeDisconnected)

        val (kReconnected, wakeReconnected) = nextBotAutoWokenSessionKey(
            currentKey = kDisconnected,
            e2eReady = true,
            enabled = true,
            sessionId = "s-bot",
            activeBotRuntimeId = null,
            botBusy = false,
        )
        assertEquals("s-bot", kReconnected)
        assertTrue(wakeReconnected)
    }

    @Test
    fun acceptsAndReducesHostBotWireEnvelopesWithoutProtocolVersion() {
        val botRt = RuntimeSummary(
            runtimeId = "codex:01a23ab7-a0af-7e20-aaee-faa2c7f87145",
            name = "Codex",
            cwd = "/Users/test/.orbis/bot/home",
            status = "idle",
            sessionId = "01a23ab7-a0af-7e20-aaee-faa2c7f87145",
            agentKind = "codex",
        )
        val userRt = RuntimeSummary(
            runtimeId = "claude:user-1",
            name = "App",
            cwd = "/Users/test/app",
            status = "idle",
            sessionId = "user-1",
            agentKind = "claude",
        )
        val initial = RemoteState(
            deviceId = "dev-1",
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            supportsHostBot = true,
            botBusy = true,
            runtimes = mapOf(botRt.runtimeId to botRt, userRt.runtimeId to userRt),
            homeSnapshot = listOf(HomeRuntimeCard(botRt, "Codex", false), HomeRuntimeCard(userRt, "App", false)),
        )

        val snapshotWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.snapshot",
              "requestId": "host-bot:read-1",
              "snapshot": {
                "revision": 10,
                "enabled": true,
                "allowApprovalDelegation": true,
                "autoTidyUp": true,
                "lookAroundEnabled": false,
                "lookAroundIntervalMinutes": 120,
                "name": "Orbis Bot",
                "agentKind": "codex",
                "availableAgents": ["codex", "claude"],
                "spawnMode": "tui",
                "homeDir": "/Users/test/.orbis/bot/home",
                "worktreeRoot": null,
                "sessionId": "01a23ab7-a0af-7e20-aaee-faa2c7f87145",
                "runtimeId": "codex:01a23ab7-a0af-7e20-aaee-faa2c7f87145",
                "status": "idle",
                "soul": "# Soul",
                "memory": "",
                "runningCount": 0,
                "needsYouCount": 0,
                "items": [],
                "managedRuntimeIds": ["codex:01a23ab7-a0af-7e20-aaee-faa2c7f87145"],
                "managedSessionIds": ["01a23ab7-a0af-7e20-aaee-faa2c7f87145"]
              }
            }
            """.trimIndent()
        ).jsonObject

        val snapReduced = reduceHostBotWireMessage(initial, snapshotWire, "host-bot:open-1", "唤醒失败")
        assertNotNull(snapReduced)
        assertNotNull(snapReduced!!.nextState.botSnapshot)
        assertEquals(listOf("claude:user-1"), snapReduced.nextState.homeCards.map { it.runtime.runtimeId })
        assertTrue(isBotMainRuntime(botRt, snapReduced.nextState.botSnapshot))

        val resultWire = Json.parseToJsonElement(
            """
            {
              "type": "host.bot.result",
              "requestId": "host-bot:open-1",
              "status": "applied",
              "activated": {
                "agentKind": "codex",
                "sessionId": "01a23ab7-a0af-7e20-aaee-faa2c7f87145",
                "runtimeId": "codex:01a23ab7-a0af-7e20-aaee-faa2c7f87145"
              },
              "snapshot": {
                "revision": 10,
                "enabled": true,
                "allowApprovalDelegation": true,
                "autoTidyUp": true,
                "lookAroundEnabled": false,
                "lookAroundIntervalMinutes": 120,
                "name": "Orbis Bot",
                "agentKind": "codex",
                "availableAgents": ["codex", "claude"],
                "spawnMode": "tui",
                "homeDir": "/Users/test/.orbis/bot/home",
                "worktreeRoot": null,
                "sessionId": "01a23ab7-a0af-7e20-aaee-faa2c7f87145",
                "runtimeId": "codex:01a23ab7-a0af-7e20-aaee-faa2c7f87145",
                "status": "idle",
                "soul": "# Soul",
                "memory": "",
                "runningCount": 0,
                "needsYouCount": 0,
                "items": [],
                "managedRuntimeIds": ["codex:01a23ab7-a0af-7e20-aaee-faa2c7f87145"],
                "managedSessionIds": ["01a23ab7-a0af-7e20-aaee-faa2c7f87145"]
              }
            }
            """.trimIndent()
        ).jsonObject

        val resultReduced = reduceHostBotWireMessage(
            initial.copy(runtimes = mapOf(userRt.runtimeId to userRt)),
            resultWire,
            "host-bot:open-1",
            "唤醒失败",
        )
        assertNotNull(resultReduced)
        assertFalse(resultReduced!!.nextState.botBusy)
        assertNull(resultReduced.nextPendingReqId)
        assertEquals("codex:01a23ab7-a0af-7e20-aaee-faa2c7f87145", resultReduced.selectRuntimeId)
        assertTrue("codex:01a23ab7-a0af-7e20-aaee-faa2c7f87145" in resultReduced.nextState.runtimes)

        val futureIncompatible = JsonObject(resultWire + ("protocolVersion" to JsonPrimitive(999)))
        assertNull(reduceHostBotWireMessage(initial, futureIncompatible, "host-bot:open-1", "唤醒失败"))
    }

    @Test
    fun switchingFromBotTabToChatNeverPopsBotMainOverlayWhileKeepingWorkerAndUserOverlays() {
        val snap = HostBotSnapshotUi(
            revision = 10,
            enabled = true,
            name = "Orbis Bot",
            agentKind = "codex",
            homeDir = "/Users/test/.orbis/bot/home",
            sessionId = "s-bot",
            runtimeId = "codex:s-bot",
            managedRuntimeIds = setOf("codex:s-bot", "codex:s-worker"),
            managedSessionIds = setOf("s-bot", "s-worker"),
        )
        val botMain = RuntimeSummary("codex:s-bot", "Orbis Bot", "/Users/test/.orbis/bot/home", "idle", sessionId = "s-bot", agentKind = "codex")
        val worker = RuntimeSummary("codex:s-worker", "Worker", "/Users/test/wt", "running", sessionId = "s-worker", agentKind = "codex")
        val user = RuntimeSummary("claude:s-user", "User", "/Users/test/app", "idle", sessionId = "s-user", agentKind = "claude")
        val runtimes = mapOf(botMain.runtimeId to botMain, worker.runtimeId to worker, user.runtimeId to user)

        // Frame 0 right after tapping Chat tab: homeTab is already Chat (isEmbeddedBotChat = false),
        // while StateFlow still holds selectedRuntimeId = "codex:s-bot" for one frame.
        assertFalse(
            shouldPresentChatOverlay(
                selectedRuntimeId = "codex:s-bot",
                isEmbeddedBotChat = false,
                activeBotRuntimeId = "codex:s-bot",
                runtimes = runtimes,
                botSnapshot = snap,
            )
        )

        // Non-Bot tab reactive cleanup also clears any lingering or late-arriving Bot main runtime selection
        val cleanupOnChatTab = resolveBotTabRuntimeSelection(
            isBotTab = false,
            explicitTabSwitch = false,
            activeBotRuntimeId = "codex:s-bot",
            selectedRuntimeId = "codex:s-bot",
            selectedOfflineSessionId = null,
            viewingBotWorkerOverlay = false,
            hasBlockingOverlay = false,
            isSelectedBotMain = isSelectedBotMainRuntime("codex:s-bot", "codex:s-bot", runtimes, snap),
        )
        assertTrue(cleanupOnChatTab.applyRuntimeSelection)
        assertNull(cleanupOnChatTab.selectRuntimeId)

        // Worker runtime, launch:* placeholder, and normal user runtime still present HomeOverlay.Chat
        assertTrue(shouldPresentChatOverlay("codex:s-worker", isEmbeddedBotChat = false, activeBotRuntimeId = "codex:s-bot", runtimes = runtimes, botSnapshot = snap))
        assertTrue(shouldPresentChatOverlay("launch:req-1", isEmbeddedBotChat = false, activeBotRuntimeId = "codex:s-bot", runtimes = runtimes, botSnapshot = snap))
        assertTrue(shouldPresentChatOverlay("claude:s-user", isEmbeddedBotChat = false, activeBotRuntimeId = "codex:s-bot", runtimes = runtimes, botSnapshot = snap))
    }

    @Test
    fun userOpenedSessionsInBotHomeDirAreNotHiddenWhenAuthoritativeBotIdentityExists() {
        val snap = HostBotSnapshotUi(
            revision = 10,
            enabled = true,
            name = "Orbis Bot",
            agentKind = "codex",
            homeDir = "/Users/test/.orbis/bot/home",
            sessionId = "s-bot",
            runtimeId = "codex:s-bot",
            managedRuntimeIds = setOf("codex:s-bot"),
            managedSessionIds = setOf("s-bot"),
        )
        val botMain = RuntimeSummary("codex:s-bot", "Orbis Bot", "/Users/test/.orbis/bot/home", "idle", sessionId = "s-bot", agentKind = "codex")
        val desktopInBotHome = RuntimeSummary(
            runtimeId = "codex-desktop:01a23fce-4cd9",
            name = "Codex",
            cwd = "/Users/test/.orbis/bot/home",
            status = "idle",
            sessionId = "codex-desktop:01a23fce-4cd9",
            agentKind = "codexDesktop",
        )
        assertTrue(isBotMainRuntime(botMain, snap))
        assertTrue(isBotOwnedRuntime(botMain, snap))
        assertFalse(isBotMainRuntime(desktopInBotHome, snap))
        assertFalse(isBotOwnedRuntime(desktopInBotHome, snap))
        assertFalse(isBotOwnedSession(desktopInBotHome.sessionId, desktopInBotHome.cwd, snap))

        val state = RemoteState(
            deviceId = "dev-1",
            connection = RelayConnection.ONLINE,
            botSnapshot = snap,
            runtimes = mapOf(botMain.runtimeId to botMain, desktopInBotHome.runtimeId to desktopInBotHome),
            homeSnapshot = listOf(
                HomeRuntimeCard(botMain, "Orbis Bot", false),
                HomeRuntimeCard(desktopInBotHome, "Codex", false),
            ),
        )
        assertEquals(listOf(desktopInBotHome.runtimeId), state.homeCards.map { it.runtime.runtimeId })
    }
}

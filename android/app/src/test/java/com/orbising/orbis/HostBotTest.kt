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
}

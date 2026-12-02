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
}

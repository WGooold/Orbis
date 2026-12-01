package com.orbising.orbis

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class HostBotTest {
    @Test
    fun negotiatesHostBotFeatureAndParsesSnapshot() {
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
            put("items", buildJsonArray {
                add(buildJsonObject {
                    put("id", "item-1")
                    put("title", "修复登录跳转")
                    put("repoPath", "/repo/app")
                    put("cwd", "/repo/wt/item-1")
                    put("branch", "bot/fix-login")
                    put("agentKind", "codex")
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
        assertEquals("codex", parsed.agentKind)
        assertEquals(1, parsed.needsYouCount)
        assertEquals(1, parsed.items.size)
        assertEquals("rt-worker-1", parsed.items[0].runtimeId)

        val cfg = buildHostBotConfigurePayload(19, 4, "req-1", "claude", "S", "M")
        assertEquals("host.bot.configure", cfg["type"]?.jsonPrimitive?.content)
        assertEquals(4, cfg["expectedRevision"]?.jsonPrimitive?.int)
        assertEquals("claude", cfg["agentKind"]?.jsonPrimitive?.content)
    }
}

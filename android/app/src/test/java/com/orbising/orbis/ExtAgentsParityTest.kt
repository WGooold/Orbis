package com.orbising.orbis

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ExtAgentsParityTest {
    @After
    fun tearDown() {
        AgentCatalog.updateCustomAgents(emptyList())
    }

    @Test
    fun negotiatesExtAgentsFeatureAndHydratesCustomCatalogMetadata() {
        val offer = buildJsonObject {
            put(
                "hostFeatures",
                JsonArray(
                    listOf(
                        JsonPrimitive("device.features"),
                        JsonPrimitive(GEMINI_WEB_FEATURE),
                        JsonPrimitive(EXT_AGENTS_FEATURE),
                    ),
                ),
            )
        }
        val negotiatedFeatures = deviceAgentFeatures(offer)
        assertTrue(EXT_AGENTS_FEATURE in negotiatedFeatures)
        assertTrue(GEMINI_WEB_FEATURE in negotiatedFeatures)

        val specs = parseCustomAgentSpecs(
            JsonArray(
                listOf(
                    buildJsonObject {
                        put("kind", "ext.cursor-agent")
                        put("slug", "cursor-agent")
                        put("title", "Cursor Agent")
                        put("shortTitle", "Cursor")
                        put("lightHex", "#2B5B84")
                        put("darkHex", "#8CC4F7")
                        put("monogram", "CR")
                        put("variantBadge", "desktop")
                        put("transport", "acp-ws")
                        put("viewOnlyClose", false)
                    },
                    buildJsonObject {
                        put("kind", "ext.aider-tui")
                        put("slug", "aider-tui")
                        put("title", "Aider TUI")
                        put("shortTitle", "Aider")
                        put("lightHex", "#2E6B5E")
                        put("darkHex", "#84D9C5")
                        put("monogram", "AI")
                        put("transport", "loopback")
                        put("viewOnlyClose", true)
                    },
                ),
            ),
        )
        AgentCatalog.updateCustomAgents(specs)
        assertEquals("CR", AgentCatalog.monogram("ext.cursor-agent"))
        assertEquals("Cursor Agent", AgentCatalog.mobileTitle("ext.cursor-agent"))
        assertEquals("Cursor", AgentCatalog.botDisplayName("ext.cursor-agent"))
        assertEquals(0xFF2B5B84L, AgentCatalog.kindLightArgb("ext.cursor-agent"))
        assertEquals(0xFF8CC4F7L, AgentCatalog.kindDarkArgb("ext.cursor-agent"))
        assertEquals("ext.cursor-agent", AgentCatalog.runtimeAgentKind("ext.cursor-agent:sess-1"))
        assertEquals(null, AgentCatalog.runtimeAgentKind("ext.cursor-agent"))
        assertEquals(null, AgentCatalog.runtimeAgentKind("ext.cursor-agent:"))
        assertFalse(AgentCatalog.isViewOnlyClose("ext.cursor-agent"))
        assertTrue(AgentCatalog.isViewOnlyClose("ext.aider-tui"))

        val closeCmd = RuntimeSlashCommand(RUNTIME_CLOSE_CAPABILITY, source = "builtin", closeGeneration = "g1")
        val viewCloseCmd = RuntimeSlashCommand(RUNTIME_VIEW_CLOSE_CAPABILITY, source = "builtin", closeGeneration = "g2")
        val acpRt = RuntimeSummary("ext.cursor-agent:s1", "S1", "/tmp", "idle", sessionId = "ext.cursor-agent:s1", agentKind = "ext.cursor-agent")
        val tuiRt = RuntimeSummary("ext.aider-tui:s2", "S2", "/tmp", "idle", sessionId = "ext.aider-tui:s2", agentKind = "ext.aider-tui")
        assertEquals(RUNTIME_CLOSE_CAPABILITY, acpRt.remoteCloseCommand(listOf(closeCmd, viewCloseCmd), negotiated = true)?.name)
        assertEquals(RUNTIME_VIEW_CLOSE_CAPABILITY, tuiRt.remoteCloseCommand(listOf(closeCmd, viewCloseCmd), negotiated = true, viewCloseNegotiated = true)?.name)
        assertEquals(null, tuiRt.remoteCloseCommand(listOf(closeCmd, viewCloseCmd), negotiated = true, viewCloseNegotiated = false))

        val state = RemoteState(
            hostId = "h1",
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            extAgentsNegotiated = true,
            customAgents = specs,
            supportedAgents = setOf("codex", "ext.cursor-agent", "ext.aider-tui"),
            launchableAgents = setOf("codex", "ext.cursor-agent"),
            sessionConfigurationSupported = true,
            agentEnablementRevision = 1,
            agentEnablementRows = listOf(AgentEnablementRow("codex", "Codex", true)),
        )
        assertTrue(state.supportsSessionConfiguration("ext.cursor-agent"))
        assertTrue(requiresConfiguredSessionCreate("ext.cursor-agent"))
        assertEquals("headless", configuredCreateSessionSpawnMode("ext.cursor-agent", "auto"))
        assertTrue(requiresHeadlessActivation("ext.cursor-agent", "ext.cursor-agent:s1"))
        assertFalse(state.canArchiveSessionKind("ext.cursor-agent", "ext.cursor-agent:s1"))
        assertEquals(listOf("ext.cursor-agent", "ext.aider-tui"), visibleExtDrawerFilterKinds(state))
        assertEquals("ext.cursor-agent", effectiveDrawerAgentFilterKey("ext.cursor-agent", state))
        assertEquals("all", effectiveDrawerAgentFilterKey("ext.cursor-agent", state.copy(extAgentsNegotiated = false)))
        val foreignHostState = state.copy(
            hostId = "h2",
            customAgents = emptyList(),
            supportedAgents = setOf("codex"),
            launchableAgents = setOf("codex"),
        )
        assertEquals(emptyList<String>(), visibleExtDrawerFilterKinds(foreignHostState, selectedKey = "ext.cursor-agent"))
        assertEquals("all", effectiveDrawerAgentFilterKey("ext.cursor-agent", foreignHostState))
    }
}

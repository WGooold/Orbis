package com.orbising.orbis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GeminiWebIntegrationTest {
    private val reducer = RelayReducer()
    private fun json(input: String) = Json.parseToJsonElement(input) as JsonObject

    @Test fun featureOnlyFlowsWhenHostAdvertisesItAndRequiresAcknowledgement() {
        val old = json("""{"hostFeatures":["device.features"],"dshDesktop":null}""")
        val offer = json("""{"hostFeatures":["device.features","$GEMINI_WEB_FEATURE"],"dshDesktop":null}""")
        val ack = json("""{"hostFeatures":["device.features","$GEMINI_WEB_FEATURE"],"deviceFeatures":["$GEMINI_WEB_FEATURE"],"dshDesktop":null}""")
        assertFalse(GEMINI_WEB_FEATURE in deviceAgentFeatures(old))
        assertTrue(GEMINI_WEB_FEATURE in requestedAgentFeatures(offer))
        assertFalse(readyAdmitsGeminiWeb(offer))
        assertTrue(readyAdmitsGeminiWeb(ack))
        assertTrue(requestedAgentFeatures(ack).isEmpty())

        val base = RemoteState(e2eReady = true, sessionConfigurationSupported = true, launchableAgents = setOf(GEMINI_WEB_KIND))
        assertFalse(base.canLaunchGeminiWeb())
        assertTrue(base.copy(geminiWebNegotiated = true).canLaunchGeminiWeb())
        assertFalse(GEMINI_WEB_KIND in AgentCatalog.draftUnadvertisedFallbackOrder)
    }

    @Test fun attachFactsRejectInvalidValues() {
        assertTrue(GeminiWebAttach("attached", "ok", port = 19_231, activeTabs = 1).valid)
        assertFalse(GeminiWebAttach("unexpected", "bad").valid)
        assertFalse(GeminiWebAttach("blocked", "sign in", port = 0).valid)
    }

    @Test fun runtimeViewCloseNegotiationAndViewExitTarget() {
        val onlyClose = json(
            """{"hostFeatures":["device.features","$RUNTIME_CLOSE_FEATURE","$RUNTIME_VIEW_CLOSE_FEATURE"],"deviceFeatures":["$RUNTIME_CLOSE_FEATURE"],"dshDesktop":null}"""
        )
        val both = json(
            """{"hostFeatures":["device.features","$RUNTIME_CLOSE_FEATURE","$RUNTIME_VIEW_CLOSE_FEATURE"],"deviceFeatures":["$RUNTIME_CLOSE_FEATURE","$RUNTIME_VIEW_CLOSE_FEATURE"],"dshDesktop":null}"""
        )
        assertFalse(readyAdmitsRuntimeViewClose(onlyClose))
        assertTrue( RUNTIME_VIEW_CLOSE_FEATURE in requestedAgentFeatures(onlyClose))
        assertTrue(readyAdmitsRuntimeViewClose(both))
        assertTrue(requestedAgentFeatures(both).isEmpty())

        val runtime = RuntimeSummary(
            runtimeId = "gemini-web:conv-1",
            name = "Gemini Web",
            cwd = "/repo",
            status = "idle",
            sessionId = "gemini-web:conv-1",
            agentKind = GEMINI_WEB_KIND,
        )
        val caps = RuntimeCapabilities(
            commands = listOf(
                RuntimeSlashCommand(
                    name = RUNTIME_VIEW_CLOSE_CAPABILITY,
                    source = "builtin",
                    closeGeneration = "gen-42",
                )
            )
        )
        val unnegotiatedViewClose = RemoteState(
            runtimes = mapOf(runtime.runtimeId to runtime),
            capabilities = mapOf(runtime.runtimeId to caps),
            runtimeCloseNegotiated = true,
            runtimeViewCloseNegotiated = false,
        )
        assertFalse(unnegotiatedViewClose.canCloseRuntime(runtime.runtimeId))
        assertNull(unnegotiatedViewClose.closeTarget(runtime.runtimeId))

        val negotiatedViewClose = unnegotiatedViewClose.copy(runtimeViewCloseNegotiated = true)
        assertTrue(negotiatedViewClose.canCloseRuntime(runtime.runtimeId))
        val target = negotiatedViewClose.closeTarget(runtime.runtimeId)
        assertNotNull(target)
        assertEquals("gen-42", target?.closeGeneration)
        assertEquals("gemini-web:conv-1", target?.sessionId)
    }

    @Test fun deviceReadyUpdatesAgentsClearsNullGeminiWebAndPreservesSelectedDrawerPill() {
        val features = """["device.features","$GEMINI_WEB_FEATURE","$RUNTIME_CLOSE_FEATURE","$RUNTIME_VIEW_CLOSE_FEATURE"]"""
        val firstReady = """{"type":"device.ready","protocolVersion":19,"deviceId":"phone","modelEpoch":"epoch-1","sessionConfiguration":1,"hostFeatures":$features,"deviceFeatures":$features,"runtimes":[],"agents":["$GEMINI_WEB_KIND"],"launchableAgents":["$GEMINI_WEB_KIND"],"geminiWeb":{"state":"attached","reason":"ok","port":19231,"activeTabs":1},"dshDesktop":null}"""
        val firstState = reducer.reduce(RemoteState(e2eReady = true), firstReady, channel = "ctl")
        assertTrue(firstState.geminiWebNegotiated)
        assertTrue(firstState.runtimeViewCloseNegotiated)
        assertTrue(firstState.canLaunchGeminiWeb())
        assertEquals("attached", firstState.geminiWeb?.state)

        val clearedReady = """{"type":"device.ready","protocolVersion":19,"deviceId":"phone","modelEpoch":"epoch-1","sessionConfiguration":1,"hostFeatures":$features,"deviceFeatures":$features,"runtimes":[],"agents":[],"launchableAgents":[],"geminiWeb":null,"dshDesktop":null}"""
        val secondState = reducer.reduce(firstState, clearedReady, channel = "ctl")
        assertNull(secondState.geminiWeb)
        assertEquals(emptySet<String>(), secondState.supportedAgents)
        assertEquals(emptySet<String>(), secondState.launchableAgents)
        assertFalse(secondState.canLaunchGeminiWeb())

        val idleNegotiatedState = secondState.copy(supportedAgents = null, launchableAgents = emptySet())
        assertFalse(DrawerAgentFilter.GeminiWeb in visibleDrawerAgentFilters(idleNegotiatedState, selected = DrawerAgentFilter.All))
        assertTrue(DrawerAgentFilter.GeminiWeb in visibleDrawerAgentFilters(idleNegotiatedState, selected = DrawerAgentFilter.GeminiWeb))
    }

    @Test fun mcpMentionCandidatesAndUnquotedInsertion() {
        val slash = listOf(
            RuntimeSlashCommand(
                name = "mcp",
                source = "builtin",
                argument = RuntimeSlashCommandArgument(
                    kind = "enum",
                    required = true,
                    options = listOf(
                        RuntimeSlashCommandOption("current", "当前电脑 (@Orbis Studio Mac (Lab))"),
                        RuntimeSlashCommandOption("none", "不附加 MCP"),
                        RuntimeSlashCommandOption("Cloud Docs, Orbis Dev Box", "网页已发现"),
                    ),
                ),
            )
        )
        val candidates = geminiWebMcpCandidates(
            currentHostName = "Orbis · Studio Mac (Lab)",
            pairedHostNames = listOf("Orbis · Studio Mac (Lab)", "Orbis · Linux Node", "render-rig"),
            slashCommands = slash,
            permissionManagement = null,
        )
        assertEquals(
            listOf("Orbis Studio Mac (Lab)", "Cloud Docs", "Orbis Dev Box", "Orbis Linux Node", "Orbis Render Rig"),
            candidates.map { it.handle },
        )

        val inserted = insertGeminiWebMcpMention("检查 @日志", triggerIndex = 3, handle = "Orbis Studio Mac")
        assertEquals("检查 @Orbis Studio Mac 日志", inserted?.text)
        assertEquals("检查 @Orbis Studio Mac ".length, inserted?.caretUtf16)

        val tight = insertGeminiWebMcpMention("看@", triggerIndex = 1, handle = "@Orbis Dev Box")
        assertEquals("看 @Orbis Dev Box ", tight?.text)
        assertEquals("看 @Orbis Dev Box ".length, tight?.caretUtf16)

        val appended = appendGeminiWebMcpMention("请排查构建失败", "Orbis Studio Mac")
        assertEquals("请排查构建失败 @Orbis Studio Mac ", appended.text)
    }
}

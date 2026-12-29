package com.orbising.orbis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

class AgyIntegrationTest {
    // AGY-13: an advertised feature is not the handshake acknowledgement. A
    // released Host should not get a declaration it never advertised.
    @Test fun `requests AGY only when advertised and requires Host acknowledgement before launching`() {
        fun json(input: String) = Json.parseToJsonElement(input) as JsonObject
        val old = json("""{"hostFeatures":["device.features"],"dshDesktop":null}""")
        val offer = json("""{"hostFeatures":["device.features","agent.agy"],"dshDesktop":null}""")
        val ack = json("""{"hostFeatures":["device.features","agent.agy"],"deviceFeatures":["agent.agy"],"dshDesktop":null}""")
        assertFalse(AGY_FEATURE in deviceAgentFeatures(old))
        assertTrue(AGY_FEATURE in requestedAgentFeatures(offer))
        assertFalse(readyAdmitsAgy(offer))
        assertTrue(readyAdmitsAgy(ack))
        assertTrue(requestedAgentFeatures(ack).isEmpty())
        val base = RemoteState(e2eReady = true, sessionConfigurationSupported = true, launchableAgents = setOf(AGY_KIND))
        assertFalse(base.canLaunchAgy())
        assertTrue(base.copy(agyNegotiated = true).canLaunchAgy())
    }

    // AGY-13: an unnamed native runtime owns its own brand and generated close
    // capability. It must never fall back to a fake terminal slash command.
    @Test fun `uses the namespaced identity and native close capability`() {
        val runtime = RuntimeSummary(runtimeId = "agy:native", name = "Antigravity CLI", cwd = "/workspace", status = "idle", sessionId = "agy:native").withNamespacedAgentKind()
        val close = RuntimeSlashCommand(RUNTIME_CLOSE_CAPABILITY, source = "builtin", closeGeneration = "native-generation")
        assertEquals(AGY_KIND, runtime.agentKind)
        assertEquals(AgentBrand.Agy, knownAgentBrand(runtime.agentKind))
        assertEquals(close, runtime.remoteCloseCommand(listOf(close), negotiated = true))
        assertNull(runtime.remoteCloseCommand(listOf(close), negotiated = false))
        assertFalse(ownsComputerWindow(runtime.agentKind))
    }

    @Test fun `negotiates agyDesktop independently and uses view-only close capability`() {
        fun json(input: String) = Json.parseToJsonElement(input) as JsonObject
        val old = json("""{"hostFeatures":["device.features","agent.agy"],"deviceFeatures":["agent.agy"],"dshDesktop":null}""")
        val offer = json("""{"hostFeatures":["device.features","agent.agyDesktop"],"dshDesktop":null}""")
        val ack = json("""{"hostFeatures":["device.features","agent.agyDesktop"],"deviceFeatures":["agent.agyDesktop"],"dshDesktop":null}""")
        assertFalse(AGY_DESKTOP_FEATURE in deviceAgentFeatures(old))
        assertTrue(AGY_DESKTOP_FEATURE in requestedAgentFeatures(offer))
        assertFalse(readyAdmitsAgyDesktop(offer))
        assertTrue(readyAdmitsAgyDesktop(ack))
        assertTrue(requestedAgentFeatures(ack).isEmpty())

        val base = RemoteState(e2eReady = true, sessionConfigurationSupported = true, launchableAgents = setOf(AGY_DESKTOP_KIND))
        assertFalse(base.canLaunchAgyDesktop())
        assertTrue(base.copy(agyDesktopNegotiated = true).canLaunchAgyDesktop())

        val runtime = RuntimeSummary(
            runtimeId = "agy-desktop:conv-1",
            name = "Antigravity Desktop",
            cwd = "/workspace",
            status = "idle",
            sessionId = "agy-desktop:conv-1",
        ).withNamespacedAgentKind()
        val viewClose = RuntimeSlashCommand(RUNTIME_VIEW_CLOSE_CAPABILITY, source = "builtin", closeGeneration = "view-gen-1")
        assertEquals(AGY_DESKTOP_KIND, runtime.agentKind)
        assertEquals(AgentBrand.Agy, knownAgentBrand(runtime.agentKind))
        assertTrue(runtime.viewOnlyClose)
        assertTrue(ownsComputerWindow(runtime.agentKind))
        assertEquals(viewClose, runtime.remoteCloseCommand(listOf(viewClose), negotiated = true))
        assertNull(runtime.remoteCloseCommand(listOf(viewClose), negotiated = false))

        val dialRow = AgentEnablementRow(AGY_DESKTOP_KIND, "Antigravity Desktop", enabled = true)
        assertEquals(
            AgentDialStatus("已连接", "success"),
            base.copy(agyDesktop = CodexDesktopAttach("attached", "Sidecar 已连接")).dialSourceStatus(AGY_DESKTOP_KIND, dialRow, online = true),
        )
        assertEquals(
            AgentDialStatus("需重启桌面端", "warning"),
            base.copy(agyDesktop = CodexDesktopAttach("closed", "检测到 Antigravity Desktop 已在运行，首次启用插件请重启一次 Antigravity App"))
                .dialSourceStatus(AGY_DESKTOP_KIND, dialRow, online = true),
        )
        assertEquals(
            AgentDialStatus("未安装", "warning"),
            base.copy(agyDesktop = CodexDesktopAttach("notInstalled", "未安装")).dialSourceStatus(AGY_DESKTOP_KIND, dialRow, online = true),
        )

        val desktopHostState = RemoteState(prefersAutoSessionSpawn = false, agyDesktopNegotiated = true, agyNegotiated = true)
        val resumeAgyDesktop = buildJsonObject {
            put("type", "resume")
            put("sessionId", "agy-desktop:11111111-1111-4111-8111-111111111111")
            put("agentKind", AGY_DESKTOP_KIND)
        }
        val resumeAgyDesktopByIdOnly = buildJsonObject {
            put("type", "resume")
            put("sessionId", "agy-desktop:11111111-1111-4111-8111-111111111111")
        }
        assertTrue(requiresHeadlessActivation(AGY_DESKTOP_KIND, "agy-desktop:11111111-1111-4111-8111-111111111111"))
        assertTrue(requiresHeadlessActivation(null, "agy-desktop:11111111-1111-4111-8111-111111111111"))
        assertEquals(
            "headless",
            desktopHostState.sessionActivationRequest("req-1", resumeAgyDesktop)["spawnMode"]?.jsonPrimitive?.content,
        )
        assertEquals(
            "headless",
            desktopHostState.sessionActivationRequest("req-2", resumeAgyDesktopByIdOnly)["spawnMode"]?.jsonPrimitive?.content,
        )

        // Archive capability requires both `agent.agyDesktop` and `agent.agyDesktop.archive` so v0.1.36 Hosts stay gated.
        val offerWithArchive = json("""{"hostFeatures":["device.features","agent.agyDesktop","agent.agyDesktop.archive"],"dshDesktop":null}""")
        val ackWithArchive = json(
            """{"hostFeatures":["device.features","agent.agyDesktop","agent.agyDesktop.archive"],"deviceFeatures":["agent.agyDesktop","agent.agyDesktop.archive"],"dshDesktop":null}""",
        )
        assertFalse(AGY_DESKTOP_ARCHIVE_FEATURE in deviceAgentFeatures(offer))
        assertTrue(AGY_DESKTOP_ARCHIVE_FEATURE in requestedAgentFeatures(offerWithArchive))
        assertFalse(readyAdmitsAgyDesktopArchive(offerWithArchive))
        assertFalse(readyAdmitsAgyDesktopArchive(ack))
        assertTrue(readyAdmitsAgyDesktopArchive(ackWithArchive))
        assertTrue(requestedAgentFeatures(ackWithArchive).isEmpty())

        val agyDesktopSessionId = "agy-desktop:11111111-1111-4111-8111-111111111111"
        val oldHostState = base.copy(agyDesktopNegotiated = true, agyDesktopArchiveNegotiated = false)
        val newHostState = base.copy(agyDesktopNegotiated = true, agyDesktopArchiveNegotiated = true)
        assertFalse(oldHostState.canArchiveSessionKind(AGY_DESKTOP_KIND, agyDesktopSessionId))
        assertTrue(newHostState.canArchiveSessionKind(AGY_DESKTOP_KIND, agyDesktopSessionId))
        assertFalse(newHostState.canArchiveSessionKind(AGY_KIND, "agy:cli-1"))

        // Empty-draft `createSession(AGY_KIND)` must negotiate `tui` / `auto` rather than forcing `headless`,
        // while preserving explicit `headless` overrides and forcing `headless` for `agyDesktop`.
        assertTrue(requiresConfiguredSessionCreate(AGY_KIND))
        assertTrue(requiresConfiguredSessionCreate(AGY_DESKTOP_KIND))
        assertNull(configuredCreateSessionSpawnMode(AGY_KIND, null))
        assertEquals("headless", configuredCreateSessionSpawnMode(AGY_KIND, "headless"))
        assertEquals("headless", configuredCreateSessionSpawnMode(AGY_DESKTOP_KIND, null))

        val agyConfig = SessionConfigurationSnapshot(
            AGY_KIND,
            "/workspace",
            "agy-hub-v1",
            1,
            SessionConfigurationValues(),
            SessionConfigurationCatalog("agy-hub-v1"),
        )
        val agyDesktopConfig = agyConfig.copy(
            agentKind = AGY_DESKTOP_KIND,
            binding = "agy-desktop-v1",
            catalog = SessionConfigurationCatalog("agy-desktop-v1"),
        )
        assertEquals(
            "tui",
            desktopHostState.configuredSessionLaunchRequest(
                "launch-agy-tui",
                agyConfig,
                configuredCreateSessionSpawnMode(AGY_KIND, null),
            )["spawnMode"]?.jsonPrimitive?.content,
        )
        assertEquals(
            "auto",
            desktopHostState.copy(prefersAutoSessionSpawn = true).configuredSessionLaunchRequest(
                "launch-agy-auto",
                agyConfig,
                configuredCreateSessionSpawnMode(AGY_KIND, null),
            )["spawnMode"]?.jsonPrimitive?.content,
        )
        assertEquals(
            "headless",
            desktopHostState.configuredSessionLaunchRequest(
                "launch-agy-explicit-headless",
                agyConfig,
                configuredCreateSessionSpawnMode(AGY_KIND, "headless"),
            )["spawnMode"]?.jsonPrimitive?.content,
        )
        assertEquals(
            "headless",
            desktopHostState.configuredSessionLaunchRequest(
                "launch-agy-desktop",
                agyDesktopConfig,
                configuredCreateSessionSpawnMode(AGY_DESKTOP_KIND, null),
            )["spawnMode"]?.jsonPrimitive?.content,
        )
    }
}

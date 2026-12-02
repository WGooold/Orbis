package com.orbising.orbis

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class AgentExtensionsStateTest {
    @Test
    fun mobileDefaultsToDisabledWhileRetainingExplicitNegotiationHelper() {
        val offer = buildJsonObject {
            putJsonArray("hostFeatures") {
                add("device.features")
                add(AGENT_EXTENSIONS_FEATURE)
            }
            put("dshDesktop", JsonNull)
        }
        assertFalse(mobileAgentExtensionsEnabled)
        assertFalse(AGENT_EXTENSIONS_FEATURE in deviceAgentFeatures(offer))
        assertTrue(requestedAgentFeatures(offer).isEmpty())
        assertFalse(readyAdmitsAgentExtensions(offer))

        assertTrue(AGENT_EXTENSIONS_FEATURE in deviceAgentFeatures(offer, enableAgentExtensions = true))
        assertEquals(
            listOf("agent.dshDesktop", AGENT_EXTENSIONS_FEATURE),
            requestedAgentFeatures(offer, enableAgentExtensions = true),
        )

        val admitted = buildJsonObject {
            putJsonArray("hostFeatures") {
                add("device.features")
                add(AGENT_EXTENSIONS_FEATURE)
            }
            putJsonArray("deviceFeatures") {
                add(AGENT_EXTENSIONS_FEATURE)
            }
            put("dshDesktop", JsonNull)
        }
        assertTrue(readyAdmitsAgentExtensions(admitted))
        assertTrue(requestedAgentFeatures(admitted, enableAgentExtensions = true).isEmpty())
    }

    @Test
    fun parsesSanitizedSnapshotAndGuardsRevisionMonotonicity() {
        val raw = buildJsonObject {
            put("revision", 4)
            put("skillDeployMode", "auto")
            putJsonArray("targets") {
                addJsonObject {
                    put("target", "claude")
                    put("installed", true)
                    put("remote", false)
                    put("supportsMcp", true)
                    put("supportsSkills", true)
                    put("mcpReloadEffect", "next_session")
                    put("skillReloadEffect", "next_session")
                }
            }
            putJsonArray("skills") {
                addJsonObject {
                    put("id", "code-review")
                    put("directory", "code-review")
                    put("name", "Code Review")
                    put("source", "manual")
                    putJsonArray("targets") {
                        addJsonObject {
                            put("target", "claude")
                            put("enabled", true)
                            put("state", "drifted")
                        }
                    }
                }
            }
            putJsonArray("mcpServers") {
                addJsonObject {
                    put("id", "ctx7")
                    put("name", "Context7")
                    put("transport", "stdio")
                    put("endpointSummary", "stdio: npx")
                    putJsonArray("envKeys") { add("CTX7_KEY") }
                    putJsonArray("headerKeys") {}
                    put("source", "cc-switch")
                    putJsonArray("targets") {
                        addJsonObject {
                            put("target", "claude")
                            put("enabled", true)
                            put("state", "synced")
                        }
                    }
                }
                addJsonObject {
                    put("id", "node_repl")
                    put("name", "node_repl")
                    put("transport", "stdio")
                    put("endpointSummary", "node_repl")
                    putJsonArray("envKeys") {}
                    putJsonArray("headerKeys") {}
                    put("source", "cc-switch")
                    put("origin", "builtin")
                    putJsonArray("targets") {
                        addJsonObject {
                            put("target", "claude")
                            put("enabled", true)
                            put("state", "drifted")
                        }
                    }
                }
            }
            putJsonArray("unmanaged") {
                addJsonObject {
                    put("kind", "skill")
                    put("target", "openclaw")
                    put("id", "local-helper")
                    put("name", "Local Helper")
                }
                addJsonObject {
                    put("kind", "skill")
                    put("target", "codex")
                    put("id", "skill-creator")
                    put("name", "Skill Creator")
                    put("origin", "builtin")
                }
            }
        }

        val parsed = parseAgentExtensionsSnapshot(raw)
        assertNotNull(parsed)
        assertEquals(4L, parsed!!.revision)
        assertEquals(1, parsed.driftedCount)
        assertEquals(2, parsed.builtinCount)
        assertEquals("user", parsed.mcpServers.first().origin)
        assertEquals("builtin", parsed.mcpServers.last().origin)
        assertEquals(listOf("CTX7_KEY"), parsed.mcpServers.first().envKeys)
        assertEquals("openclaw", parsed.unmanaged.first().target)

        val initial = AgentExtensionsSync(available = true, requestId = "req-1")
            .withSnapshot(parsed, "req-1", "applied", null)
        assertNull(initial.requestId)
        assertEquals(4L, initial.snapshot?.revision)

        val stale = parseAgentExtensionsSnapshot(buildJsonObject {
            put("revision", 2)
            put("skillDeployMode", "auto")
            putJsonArray("targets") {}
            putJsonArray("skills") {}
            putJsonArray("mcpServers") {}
            putJsonArray("unmanaged") {}
        })!!
        val afterStale = initial.withSnapshot(stale, null, null, null)
        assertEquals(4L, afterStale.snapshot?.revision)
    }

    @Test
    fun dualModeFilterSortsEnabledFirstAndSummarizesTargets() {
        val mcpItems = listOf(
            AgentMcpItem(
                id = "alpha",
                name = "Alpha MCP",
                transport = "stdio",
                endpointSummary = "npx alpha",
                envKeys = listOf("ALPHA_TOKEN"),
                headerKeys = emptyList(),
                description = "First server",
                source = "manual",
                targets = listOf(
                    AgentExtensionBinding("claude", enabled = false, state = "disabled"),
                    AgentExtensionBinding("codex", enabled = true, state = "drifted"),
                ),
                origin = "user",
            ),
            AgentMcpItem(
                id = "beta",
                name = "Beta Gateway",
                transport = "http",
                endpointSummary = "https://beta.example",
                envKeys = emptyList(),
                headerKeys = listOf("Authorization"),
                description = "Second server",
                source = "manual",
                targets = listOf(
                    AgentExtensionBinding("claude", enabled = true, state = "synced"),
                    AgentExtensionBinding("codex", enabled = false, state = "disabled"),
                ),
                origin = "user",
            ),
            AgentMcpItem(
                id = "node_repl",
                name = "Codex Builtin",
                transport = "stdio",
                endpointSummary = "node_repl",
                envKeys = emptyList(),
                headerKeys = emptyList(),
                description = "Builtin runtime",
                source = "cc-switch",
                targets = listOf(
                    AgentExtensionBinding("codex", enabled = true, state = "synced"),
                ),
                origin = "builtin",
            ),
        )

        val modeA = filterAndOrderMcpItems(mcpItems, showBuiltin = false, query = "", targetFilter = "")
        assertEquals(listOf("alpha", "beta"), modeA.map { it.id })

        val modeBClaude = filterAndOrderMcpItems(mcpItems, showBuiltin = false, query = "", targetFilter = "claude")
        assertEquals(listOf("beta", "alpha"), modeBClaude.map { it.id })

        val modeBCodex = filterAndOrderMcpItems(mcpItems, showBuiltin = true, query = "", targetFilter = "codex")
        assertEquals(listOf("alpha", "node_repl", "beta"), modeBCodex.map { it.id })

        val searched = filterAndOrderMcpItems(mcpItems, showBuiltin = true, query = "alpha_token", targetFilter = "")
        assertEquals(listOf("alpha"), searched.map { it.id })

        val alphaSummary = summarizeExtensionTargets(mcpItems[0].targets)
        assertEquals(listOf("codex"), alphaSummary.enabledTargets)
        assertTrue(alphaSummary.hasAttention)

        val betaSummary = summarizeExtensionTargets(mcpItems[1].targets)
        assertEquals(listOf("claude"), betaSummary.enabledTargets)
        assertFalse(betaSummary.hasAttention)
    }

    @Test
    fun skillAndUnmanagedDualModeFilteringAndGrouping() {
        val skills = listOf(
            AgentSkillItem(
                id = "deploy",
                directory = "deploy-helper",
                name = "Deploy Helper",
                description = "Release checklist",
                source = "local",
                targets = listOf(AgentExtensionBinding("pi", enabled = false, state = "disabled")),
                origin = "user",
            ),
            AgentSkillItem(
                id = "lint",
                directory = "lint-check",
                name = "Lint Check",
                description = "Static analysis",
                source = "local",
                targets = listOf(AgentExtensionBinding("pi", enabled = true, state = "synced")),
                origin = "user",
            ),
            AgentSkillItem(
                id = "sys",
                directory = "system-skill",
                name = "System Skill",
                description = "Built-in",
                source = "builtin",
                targets = listOf(AgentExtensionBinding("pi", enabled = true, state = "synced")),
                origin = "builtin",
            ),
        )
        val singlePi = filterAndOrderSkillItems(skills, showBuiltin = false, query = "", targetFilter = "pi")
        assertEquals(listOf("lint", "deploy"), singlePi.map { it.id })
        val searchedSkill = filterAndOrderSkillItems(skills, showBuiltin = true, query = "deploy-helper", targetFilter = "")
        assertEquals(listOf("deploy"), searchedSkill.map { it.id })

        val unmanaged = listOf(
            AgentUnmanagedExtension("skill", "codex", "skill-creator", "Skill Creator", "Builtin", origin = "builtin"),
            AgentUnmanagedExtension("skill", "openclaw", "browser", "Browser Helper", "Third party", origin = "user"),
        )
        val (userOnly, builtinHidden) = filterAndGroupUnmanagedItems(unmanaged, showBuiltin = false, query = "", targetFilter = "")
        assertEquals(listOf("browser"), userOnly.map { it.id })
        assertTrue(builtinHidden.isEmpty())

        val (userAll, builtinAll) = filterAndGroupUnmanagedItems(unmanaged, showBuiltin = true, query = "", targetFilter = "")
        assertEquals(listOf("browser"), userAll.map { it.id })
        assertEquals(listOf("skill-creator"), builtinAll.map { it.id })
    }
}

package com.orbising.orbis

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class AgentExtensionsStateTest {
    @Test
    fun negotiatesAgentExtensionsFeatureWhenHostAdvertisesIt() {
        val offer = buildJsonObject {
            putJsonArray("hostFeatures") {
                add("device.features")
                add(AGENT_EXTENSIONS_FEATURE)
            }
            put("dshDesktop", JsonNull)
        }
        assertTrue(AGENT_EXTENSIONS_FEATURE in deviceAgentFeatures(offer))
        assertFalse(readyAdmitsAgentExtensions(offer))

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
        assertTrue(requestedAgentFeatures(admitted).isEmpty())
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
}

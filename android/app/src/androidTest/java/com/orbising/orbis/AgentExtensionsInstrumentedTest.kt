package com.orbising.orbis

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/**
 * ADR-0101: Mobile Unified Skill & MCP dormant UI verification.
 * Verifies production surfaces hide extension entry points by default while the retained
 * AgentExtensionsSheet component preserves legacy Host prompt, sanitized secret display,
 * >=48dp touch targets, dual-mode per-Agent toggles, tab switching, resync, and Light/Dark themes.
 */
class AgentExtensionsInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private val allTargets = listOf("claude", "codex", "dsh", "pi", "opencode", "kimiCode", "hermes", "agy")

    private fun buildSnapshot(
        revision: Long = 1L,
        mcpTargets: Map<String, Set<String>> = mapOf(
            "github" to setOf("claude", "codex"),
            "remote-docs" to setOf("claude"),
        ),
        skillTargets: Map<String, Set<String>> = mapOf(
            "orbis-release" to setOf("claude", "codex", "pi"),
        ),
        drifted: Boolean = true,
    ): AgentExtensionsSnapshot {
        fun bindings(enabledSet: Set<String>, driftedTarget: String?): List<AgentExtensionBinding> =
            allTargets.map { target ->
                val on = target in enabledSet
                val state = if (!on) "disabled" else if (drifted && target == driftedTarget) "drifted" else "synced"
                AgentExtensionBinding(target = target, enabled = on, state = state)
            }

        return AgentExtensionsSnapshot(
            revision = revision,
            skillDeployMode = "auto",
            targets = allTargets.map { target ->
                AgentExtensionTargetInfo(
                    target = target,
                    installed = true,
                    remote = false,
                    supportsMcp = true,
                    supportsSkills = true,
                    mcpReloadEffect = "next_session",
                    skillReloadEffect = "next_session",
                )
            },
            skills = listOf(
                AgentSkillItem(
                    id = "orbis-release",
                    directory = "orbis-release",
                    name = "Orbis Release",
                    description = "整理客户端发版与合规构建",
                    source = "local",
                    targets = bindings(skillTargets["orbis-release"].orEmpty(), driftedTarget = "pi"),
                ),
            ),
            mcpServers = listOf(
                AgentMcpItem(
                    id = "github",
                    name = "GitHub MCP",
                    transport = "stdio",
                    endpointSummary = "npx -y @modelcontextprotocol/server-github",
                    envKeys = listOf("GITHUB_PERSONAL_ACCESS_TOKEN"),
                    headerKeys = emptyList(),
                    description = "仓库与 Issue 检索",
                    source = "cc-switch",
                    targets = bindings(mcpTargets["github"].orEmpty(), driftedTarget = "codex"),
                ),
                AgentMcpItem(
                    id = "remote-docs",
                    name = "Docs Gateway",
                    transport = "http",
                    endpointSummary = "https://mcp.example/sse",
                    envKeys = emptyList(),
                    headerKeys = listOf("Authorization"),
                    description = "文档查询网关",
                    source = "manual",
                    targets = bindings(mcpTargets["remote-docs"].orEmpty(), driftedTarget = null),
                    origin = "user",
                ),
                AgentMcpItem(
                    id = "node_repl",
                    name = "Codex Node REPL",
                    transport = "stdio",
                    endpointSummary = "node_repl",
                    envKeys = emptyList(),
                    headerKeys = emptyList(),
                    description = "Codex 桌面端内置运行时桥接",
                    source = "cc-switch",
                    targets = bindings(setOf("codex"), driftedTarget = "codex"),
                    origin = "builtin",
                ),
            ),
            unmanaged = listOf(
                AgentUnmanagedExtension(
                    kind = "skill",
                    target = "openclaw",
                    id = "browser-helper",
                    name = "Browser Helper",
                    description = "OpenClaw 原生目录扩展",
                    origin = "user",
                ),
                AgentUnmanagedExtension(
                    kind = "skill",
                    target = "codex",
                    id = "skill-creator",
                    name = "Skill Creator",
                    description = "Codex 系统内置技能",
                    origin = "builtin",
                ),
            ),
        )
    }

    @Test
    fun productionSurfacesHideExtensionsEntriesWhileRetainingStandaloneSheet() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "extensions-entry")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("extensions-entry", model)
        val mode = mutableStateOf("settings")
        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            compose.setContent {
                OrbisTheme(darkTheme = false) {
                    when (mode.value) {
                        "settings" -> StatusScreen(
                            state = RemoteState(
                                hostId = "host",
                                hostName = "工作电脑",
                                e2eReady = true,
                                connection = RelayConnection.ONLINE,
                                path = "lan",
                                agentExtensions = AgentExtensionsSync(available = true, snapshot = buildSnapshot()),
                            ),
                            model = model,
                            pairing = model.pairingStatus(),
                            onBack = {},
                            root = true,
                        )
                        "dial" -> ProviderDialScreen(
                            state = RemoteState(
                                hostId = "host",
                                hostName = "工作电脑",
                                e2eReady = true,
                                connection = RelayConnection.ONLINE,
                                agentEnablementAvailable = true,
                                agentEnablementRevision = 1L,
                                agentEnablementRows = listOf(
                                    AgentEnablementRow("codex", "Codex CLI", true),
                                    AgentEnablementRow("claude", "Claude Code", true),
                                ),
                                agentExtensions = AgentExtensionsSync(available = true, snapshot = buildSnapshot()),
                            ),
                            hosts = emptyList(),
                            onSelectHost = {},
                            onLoad = {},
                            onEnable = { _, _ -> },
                            onQuerySubscription = { _, _ -> },
                            showBack = false,
                        )
                        else -> AgentExtensionsSheet(
                            state = RemoteState(
                                hostId = "host",
                                hostName = "工作电脑",
                                e2eReady = true,
                                connection = RelayConnection.ONLINE,
                                agentExtensions = AgentExtensionsSync(available = false),
                            ),
                            onRefresh = {},
                            onToggleMcp = { _, _, _ -> },
                            onToggleSkill = { _, _, _ -> },
                            onResync = {},
                            onDismiss = {},
                        )
                    }
                }
            }

            compose.onNodeWithTag("settings-language").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("settings-open-agent").assertDoesNotExist()
            compose.onNodeWithText("Skill 与 MCP").assertDoesNotExist()
            compose.onNodeWithTag("settings-open-extensions").assertDoesNotExist()

            compose.runOnIdle { mode.value = "dial" }
            compose.onNodeWithTag("provider-dual-dial").assertIsDisplayed()
            compose.onNodeWithTag("provider-open-extensions").assertDoesNotExist()

            compose.runOnIdle { mode.value = "legacy-sheet" }
            compose.onNodeWithText("请更新电脑上的 Orbis 以管理 Skill 与 MCP").assertIsDisplayed()
            capture("extensions-legacy-host", wholeWindow = true)
        } finally {
            owner.clear()
            app.dispose()
        }
    }

    @Test
    fun lightExtensionsSheetTogglesTabsAndResyncs() = verifyExtensionsSheet(dark = false)

    @Test
    fun darkExtensionsSheetTogglesTabsAndResyncs() = verifyExtensionsSheet(dark = true)

    private fun verifyExtensionsSheet(dark: Boolean) {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "extensions-sheet")
        val suffix = if (dark) "dark" else "light"
        var mcpTargets by mutableStateOf(
            mapOf(
                "github" to setOf("claude", "codex"),
                "remote-docs" to setOf("claude"),
            ),
        )
        var skillTargets by mutableStateOf(
            mapOf(
                "orbis-release" to setOf("claude", "codex", "pi"),
            ),
        )
        var drifted by mutableStateOf(true)
        var revision by mutableStateOf(1L)
        var notice by mutableStateOf<String?>(null)
        val recordedCalls = mutableListOf<String>()

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            compose.setContent {
                OrbisTheme(darkTheme = dark) {
                    val snapshot = buildSnapshot(
                        revision = revision,
                        mcpTargets = mcpTargets,
                        skillTargets = skillTargets,
                        drifted = drifted,
                    )
                    AgentExtensionsSheet(
                        state = RemoteState(
                            hostId = "host",
                            hostName = "工作电脑",
                            e2eReady = true,
                            connection = RelayConnection.ONLINE,
                            agentExtensions = AgentExtensionsSync(
                                available = true,
                                snapshot = snapshot,
                                requestId = null,
                                notice = notice,
                            ),
                        ),
                        onRefresh = { recordedCalls += "refresh" },
                        onToggleMcp = { serverId, target, enabled ->
                            recordedCalls += "mcp:$serverId:$target:$enabled"
                            val current = mcpTargets[serverId].orEmpty()
                            mcpTargets = mcpTargets + (serverId to if (enabled) current + target else current - target)
                            revision += 1L
                        },
                        onToggleSkill = { skillId, target, enabled ->
                            recordedCalls += "skill:$skillId:$target:$enabled"
                            val current = skillTargets[skillId].orEmpty()
                            skillTargets = skillTargets + (skillId to if (enabled) current + target else current - target)
                            revision += 1L
                        },
                        onResync = {
                            recordedCalls += "resync"
                            drifted = false
                            revision += 1L
                            notice = "已重新同步 2 项扩展配置"
                        },
                        onDismiss = {},
                    )
                }
            }

            compose.onNodeWithText("Skill 与 MCP").assertIsDisplayed()
            compose.onNodeWithText("新建、编辑与导入请在电脑上的 Orbis 中操作").assertDoesNotExist()
            compose.onNodeWithTag("extensions-info").assertIsDisplayed()
            for (idx in 0..2) {
                val tabNode = compose.onNodeWithTag("extensions-tab-$idx").assertIsDisplayed()
                assertTrue(tabNode.fetchSemanticsNode().boundsInRoot.height >= 48f)
            }
            compose.onNodeWithText("GitHub MCP").assertIsDisplayed()
            compose.onNodeWithText("Codex Node REPL").assertDoesNotExist()
            val builtinFilter = compose.onNodeWithTag("extensions-filter-builtin").assertIsDisplayed().assertIsNotSelected()
            assertTrue(builtinFilter.fetchSemanticsNode().boundsInRoot.height >= 48f)
            compose.onNodeWithTag("extensions-resync").assertIsDisplayed()
            capture("extensions-mcp-$suffix", wholeWindow = true)

            builtinFilter.performClick()
            compose.onNodeWithTag("extensions-filter-builtin").assertIsSelected()
            compose.onNodeWithText("Codex Node REPL").performScrollTo().assertIsDisplayed()
            compose.onAllNodesWithText("Agent 自带").onFirst().assertIsDisplayed()
            compose.onNodeWithTag("extensions-filter-builtin").performClick()
            compose.onNodeWithText("Codex Node REPL").assertDoesNotExist()

            // Mode A: expand MCP card to reveal metadata & 1-col Agent toggle list
            compose.onNodeWithTag("mobile-mcp-github-header").performClick()
            compose.onNodeWithText("ENV: GITHUB_PERSONAL_ACCESS_TOKEN").assertIsDisplayed()
            val mcpChip = compose.onNodeWithTag("mobile-mcp-github-chip-dsh").performScrollTo().assertIsDisplayed().assertIsNotSelected()
            assertTrue(mcpChip.fetchSemanticsNode().boundsInRoot.height >= 48f)
            mcpChip.performClick()
            compose.onNodeWithTag("mobile-mcp-github-chip-dsh").assertIsSelected()
            capture("extensions-mcp-expanded-$suffix", wholeWindow = true)

            // Mode B: select single Agent (opencode) on Skill tab for direct 1-tap toggle
            compose.onNodeWithTag("extensions-tab-1").performClick()
            compose.onNodeWithText("Orbis Release").assertIsDisplayed()
            capture("extensions-skill-$suffix", wholeWindow = true)

            compose.onNodeWithTag("extensions-filter-agent-opencode").performScrollTo().performClick()
            compose.onNodeWithTag("extensions-single-agent-banner").assertIsDisplayed()
            val skillChip = compose.onNodeWithTag("mobile-skill-orbis-release-chip-opencode").assertIsDisplayed().assertIsNotSelected()
            assertTrue(skillChip.fetchSemanticsNode().boundsInRoot.height >= 48f)
            skillChip.performClick()
            compose.onNodeWithTag("mobile-skill-orbis-release-chip-opencode").assertIsSelected()
            capture("extensions-skill-single-agent-$suffix", wholeWindow = true)
            compose.onNodeWithTag("extensions-filter-all").performScrollTo().performClick()

            compose.onNodeWithTag("extensions-tab-2").performClick()
            compose.onNodeWithText("Browser Helper").assertIsDisplayed()
            compose.onNodeWithText("Skill Creator").assertDoesNotExist()
            compose.onNodeWithText("电脑端管理").assertIsDisplayed()
            capture("extensions-unmanaged-$suffix", wholeWindow = true)

            compose.onNodeWithTag("extensions-resync").performClick()
            compose.onNodeWithTag("extensions-notice").assertIsDisplayed().assertTextEquals("已重新同步 2 项扩展配置")
            compose.onNodeWithTag("extensions-resync").assertDoesNotExist()
            assertEquals(
                listOf("mcp:github:dsh:true", "skill:orbis-release:opencode:true", "resync"),
                recordedCalls,
            )
        } finally {
            app.dispose()
        }
    }

    private fun capture(name: String, wholeWindow: Boolean = false) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        compose.waitForIdle()
        val bitmap = if (wholeWindow) checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        else compose.onRoot().captureToImage().asAndroidBitmap()
        val directory = File(context.getExternalFilesDir(null), "extensions-qa").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
        }
    }
}

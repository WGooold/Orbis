package com.orbising.orbis

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/**
 * UI regression tests for Orbis Bot (ADR-0102) and Host Resource Manager (`host.resources.v1`).
 * Covers Light/Dark appearances, >=48dp touch targets, F5 confirmation dialogs,
 * settings sheet interactions, sorting, host-self expansion, and process batch selection.
 */
class OrbisBotAndResourcesInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun sampleBotSnapshot(revision: Int = 1): HostBotSnapshotUi =
        HostBotSnapshotUi(
            revision = revision,
            enabled = true,
            name = "电脑总管",
            agentKind = "codex",
            availableAgents = listOf("claude", "codex", "pi"),
            spawnMode = "auto",
            homeDir = "/Users/dev/.orbis-host/bot/home",
            worktreeRoot = "/Volumes/WD1TB/Orbis/worktrees",
            sessionId = "bot-session-1",
            runtimeId = "rt-bot",
            status = "needs_you",
            soul = "先读源码，再改代码，所有改动在隔离 worktree 完成。",
            memory = "Orbis 主仓库位于 /Volumes/WD1TB/Orbis/orbis",
            runningCount = 1,
            needsYouCount = 1,
            items = listOf(
                BotDispatchItemUi(
                    id = "item-approval",
                    title = "修复 iOS 顶栏截断",
                    repoPath = "/Projects/orbis",
                    cwd = "/Projects/orbis-wt-1",
                    branch = "fix/ios-header",
                    agentKind = "claude",
                    sessionId = "s-claude",
                    runtimeId = "rt-claude",
                    status = "needs_you",
                ),
                BotDispatchItemUi(
                    id = "item-running",
                    title = "补充 Android 回归用例",
                    repoPath = "/Projects/orbis",
                    cwd = "/Projects/orbis-wt-2",
                    branch = "test/android-ui",
                    agentKind = "codex",
                    sessionId = "s-codex",
                    runtimeId = "rt-codex",
                    status = "running",
                ),
            ),
        )

    private fun sampleResourceSnapshot(orphanCount: Int = 1): HostResourceSnapshotUi {
        val mb = 1024L * 1024L
        val gb = 1024L * mb
        val procs = buildList {
            add(
                ManagedProcessItemUi(
                    id = "proc-worker",
                    pid = 42108,
                    ppid = 42001,
                    label = "codex-worker",
                    command = "node dist/codex-worker.js --cwd /Projects/orbis",
                    cwd = "/Projects/orbis",
                    agentKind = "codex",
                    sessionId = "s-codex",
                    sessionTitle = "补充 Android 回归用例",
                    kind = "agent",
                    isOrphan = false,
                    pidCount = 2,
                    cpuPercent = 14.6,
                    memoryBytes = 420L * mb,
                    canTerminate = true,
                ),
            )
            if (orphanCount > 0) {
                add(
                    ManagedProcessItemUi(
                        id = "proc-orphan",
                        pid = 51890,
                        ppid = 1,
                        label = "vite-dev",
                        command = "node node_modules/.bin/vite --port 5173",
                        cwd = "/Projects/website",
                        agentKind = null,
                        sessionId = null,
                        sessionTitle = null,
                        kind = "terminal",
                        isOrphan = true,
                        pidCount = 1,
                        cpuPercent = 3.2,
                        memoryBytes = 316L * mb,
                        canTerminate = true,
                    ),
                )
            }
        }
        return HostResourceSnapshotUi(
            timestamp = 1796120000000L,
            platform = "darwin",
            summary = HostMemorySummaryUi(
                metricKind = "footprint",
                trackedBytes = (1.5 * gb).toLong(),
                totalBytes = 32L * gb,
                availableBytes = 12L * gb,
                usedBytes = 20L * gb,
                usedRatio = 0.625,
                cpuCores = 12,
                totalCpuPercent = 28.4,
                loadAvg1m = 2.1,
                ownerSplit = ResourceOwnerSplitUi(
                    hostBytes = 240L * mb,
                    agentBytes = 980L * mb,
                    terminalBytes = if (orphanCount > 0) 316L * mb else 0L,
                ),
            ),
            hostSelf = HostSelfResourceGroupUi(
                total = HostSelfSliceUi(pid = 1001, pidCount = 4, cpuPercent = 4.2, memoryBytes = 240L * mb),
                history = listOf(210L * mb, 225L * mb, 232L * mb, 240L * mb),
                ui = HostSelfSliceUi(pid = 1001, pidCount = 1, cpuPercent = 2.1, memoryBytes = 128L * mb),
                core = HostSelfSliceUi(pid = 1002, pidCount = 1, cpuPercent = 1.8, memoryBytes = 96L * mb),
                helpers = HostSelfSliceUi(pid = null, pidCount = 2, cpuPercent = 0.3, memoryBytes = 16L * mb),
            ),
            workspaces = buildList {
                add(
                    WorkspaceResourceGroupUi(
                        id = "ws-orbis",
                        cwd = "/Projects/orbis",
                        name = "orbis",
                        isUnattributed = false,
                        cpuPercent = 18.4,
                        memoryBytes = 980L * mb,
                        history = listOf(760L * mb, 840L * mb, 910L * mb, 980L * mb),
                        sessions = listOf(
                            SessionResourceItemUi(
                                id = "sess-codex",
                                runtimeId = "rt-codex",
                                sessionId = "s-codex",
                                agentKind = "codex",
                                title = "补充 Android 回归用例",
                                cwd = "/Projects/orbis",
                                status = "running",
                                pid = 42108,
                                pidCount = 2,
                                cpuPercent = 14.6,
                                memoryBytes = 640L * mb,
                                canTerminate = true,
                                terminateMode = "process",
                            ),
                        ),
                        processes = listOf(procs.first()),
                    ),
                )
                if (orphanCount > 0) {
                    add(
                        WorkspaceResourceGroupUi(
                            id = "ws-orphan",
                            cwd = "",
                            name = "unattributed",
                            isUnattributed = true,
                            cpuPercent = 3.2,
                            memoryBytes = 316L * mb,
                            history = listOf(300L * mb, 308L * mb, 316L * mb),
                            sessions = emptyList(),
                            processes = listOf(procs.last()),
                        ),
                    )
                }
            },
            sharedServices = listOf(
                SharedServiceResourceItemUi(
                    id = "svc-codex-app",
                    agentKind = "codex",
                    label = "Codex App Server",
                    pid = 31044,
                    pidCount = 1,
                    status = "running",
                    cpuPercent = 2.6,
                    memoryBytes = 210L * mb,
                    canTerminate = true,
                    canRestart = true,
                ),
            ),
            processes = procs,
            orphanCount = orphanCount,
        )
    }

    @Test
    fun orbisBotCardAndSettingsSheetLight() = verifyOrbisBot(dark = false)

    @Test
    fun orbisBotCardAndSettingsSheetDark() = verifyOrbisBot(dark = true)

    private fun verifyOrbisBot(dark: Boolean) {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "orbis-bot-$dark")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("orbis-bot-$dark", model)
        val suffix = if (dark) "dark" else "light"
        var settingsOpen by mutableStateOf(false)
        val openedRuntimes = mutableListOf<String>()
        var openedBotCount = 0

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            val snap = sampleBotSnapshot()
            val runtimes = mapOf(
                "rt-bot" to RuntimeSummary(runtimeId = "rt-bot", name = "电脑总管", cwd = snap.homeDir, status = "idle", sessionId = "bot-session-1", agentKind = "codex"),
                "rt-claude" to RuntimeSummary(runtimeId = "rt-claude", name = "Claude Code", cwd = "/Projects/orbis-wt-1", status = "idle", sessionId = "s-claude", agentKind = "claude"),
                "rt-codex" to RuntimeSummary(runtimeId = "rt-codex", name = "Codex", cwd = "/Projects/orbis-wt-2", status = "running", sessionId = "s-codex", agentKind = "codex"),
            )
            val state = RemoteState(
                hostId = "host-1",
                hostName = "工作电脑",
                e2eReady = true,
                connection = RelayConnection.ONLINE,
                supportsHostBot = true,
                botSnapshot = snap,
                runtimes = runtimes,
            )

            compose.setContent {
                OrbisTheme(darkTheme = dark) {
                    Box(Modifier.fillMaxSize().padding(16.dp)) {
                        OrbisBotHomeCard(
                            state = state,
                            onOpenBot = { openedBotCount++ },
                            onOpenRuntime = { openedRuntimes += it },
                            onOpenSettings = { settingsOpen = true },
                        )
                        if (settingsOpen) {
                            OrbisBotSettingsSheet(
                                state = state,
                                model = model,
                                onDismiss = { settingsOpen = false },
                            )
                        }
                    }
                }
            }

            compose.onNodeWithTag("orbis-bot-card").assertIsDisplayed()
            val openNode = compose.onNodeWithTag("orbis-bot-open").assertIsDisplayed()
            assertTrue(openNode.fetchSemanticsNode().boundsInRoot.height >= 48f)
            compose.onNodeWithText("电脑总管").assertIsDisplayed()
            compose.onNodeWithText("1 个等待审批").assertIsDisplayed()
            compose.onNodeWithText("修复 iOS 顶栏截断").assertIsDisplayed()
            compose.onNodeWithText("等待审批").assertIsDisplayed()
            compose.onNodeWithText("补充 Android 回归用例").assertIsDisplayed()
            compose.onNodeWithText("运行中").assertIsDisplayed()
            capture("orbis-bot-card-$suffix", wholeWindow = true)

            compose.onNodeWithTag("orbis-bot-item-item-approval").performClick()
            compose.runOnIdle { assertEquals(listOf("rt-claude"), openedRuntimes) }

            compose.onNodeWithTag("orbis-bot-settings").performClick()
            compose.onNodeWithTag("orbis-bot-settings-sheet").assertIsDisplayed()
            compose.onNodeWithText("总管设置").assertIsDisplayed()
            val codexChip = compose.onNodeWithTag("orbis-bot-agent-codex").assertIsDisplayed().assertIsSelected()
            assertTrue(codexChip.fetchSemanticsNode().boundsInRoot.height >= 48f)
            val claudeChip = compose.onNodeWithTag("orbis-bot-agent-claude").assertIsDisplayed().assertIsNotSelected()
            assertTrue(claudeChip.fetchSemanticsNode().boundsInRoot.height >= 48f)
            claudeChip.performClick()
            compose.onNodeWithTag("orbis-bot-agent-claude").assertIsSelected()
            compose.onNodeWithTag("orbis-bot-soul-input").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-memory-input").assertIsDisplayed()
            capture("orbis-bot-settings-$suffix", wholeWindow = true)

            compose.onNodeWithTag("orbis-bot-reset").performScrollTo().performClick()
            compose.onNodeWithText("要开启新的总管对话吗？当前对话仍保留在会话目录中。").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-reset-confirm").assertIsDisplayed()
            capture("orbis-bot-reset-dialog-$suffix", wholeWindow = true)
            compose.onNodeWithText("取消").performClick()
            compose.onNodeWithTag("orbis-bot-reset-confirm").assertDoesNotExist()
        } finally {
            owner.clear()
            app.dispose()
        }
    }

    @Test
    fun resourceManagerLegacyAndDisconnectedStates() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "resources-legacy")
        var connected by mutableStateOf(false)
        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            compose.setContent {
                OrbisTheme(darkTheme = false) {
                    ResourceManagerScreen(
                        snapshot = null,
                        loading = false,
                        actionBusy = false,
                        errorMessage = null,
                        connected = connected,
                        supported = false,
                        onBack = {},
                        onRefresh = {},
                        onRunAction = {},
                        onDismissError = {},
                    )
                }
            }

            compose.onNodeWithText("电脑尚未连接，连接后可查看实时进程、内存与 CPU 占用。").assertIsDisplayed()
            compose.runOnIdle { connected = true }
            compose.onNodeWithText("请将电脑上的 Orbis 更新到支持资源管理的版本。").assertIsDisplayed()
            capture("resources-legacy-host", wholeWindow = true)
        } finally {
            app.dispose()
        }
    }

    @Test
    fun resourceManagerTabsSortingAndConfirmationsLight() = verifyResourceManager(dark = false)

    @Test
    fun resourceManagerTabsSortingAndConfirmationsDark() = verifyResourceManager(dark = true)

    private fun verifyResourceManager(dark: Boolean) {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "resources-$dark")
        val suffix = if (dark) "dark" else "light"
        var snap by mutableStateOf(sampleResourceSnapshot(orphanCount = 1))
        val dispatchedActions = mutableListOf<String>()

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            compose.setContent {
                OrbisTheme(darkTheme = dark) {
                    ResourceManagerScreen(
                        snapshot = snap,
                        loading = false,
                        actionBusy = false,
                        errorMessage = null,
                        connected = true,
                        supported = true,
                        onBack = {},
                        onRefresh = {},
                        onRunAction = { action: JsonObject ->
                            val kind = action["kind"]?.jsonPrimitive?.content ?: ""
                            dispatchedActions += kind
                            if (kind == "cleanup_orphans") {
                                snap = sampleResourceSnapshot(orphanCount = 0)
                            }
                        },
                        onDismissError = {},
                    )
                }
            }

            compose.onNodeWithTag("resource-manager-screen").assertIsDisplayed()
            compose.onNodeWithText("资源管理").assertIsDisplayed()
            compose.onNodeWithText("1.50 GB").assertIsDisplayed()
            compose.onNodeWithText("CPU 28.4%").assertIsDisplayed()
            compose.onNodeWithText("电脑服务核心").assertIsDisplayed()
            compose.onNodeWithText("Agent 会话与后台").assertIsDisplayed()
            compose.onNodeWithText("终端与孤儿进程").assertIsDisplayed()
            capture("resources-overview-$suffix", wholeWindow = true)

            // Expand Host Self section
            compose.onNodeWithText("电脑端服务").performScrollTo().performClick()
            compose.onNodeWithText("桌面界面 (PID 1001)").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("服务核心 (PID 1002)").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("辅助子进程 (2)").performScrollTo().assertIsDisplayed()

            // Sort chips
            compose.onNodeWithText("CPU").performScrollTo().performClick()
            compose.onNodeWithText("名称").performScrollTo().performClick()
            compose.onNodeWithText("内存").performScrollTo().performClick()

            // Switch to Processes tab and verify multi-select batch confirmation
            compose.onNodeWithText("进程 2").performScrollTo().performClick()
            compose.onNodeWithText("受管进程 (2)").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("codex-worker  PID 42108").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("vite-dev  PID 51890").performScrollTo().assertIsDisplayed()
            compose.onNodeWithText("全选").performScrollTo().performClick()
            compose.onNodeWithText("结束已选 (2)").performScrollTo().assertIsDisplayed()
            capture("resources-processes-$suffix", wholeWindow = true)
            compose.onNodeWithText("结束已选 (2)").performClick()
            compose.onNodeWithText("结束已选的 2 个进程？").assertIsDisplayed()
            compose.onNodeWithText("取消").performClick()

            // Trigger orphan cleanup F5 confirmation and confirm
            compose.onNodeWithText("清理孤儿 (1)").performScrollTo().performClick()
            compose.onNodeWithText("清理 1 个孤儿进程？").assertIsDisplayed()
            compose.onNodeWithText("确认结束").performClick()
            compose.runOnIdle {
                assertEquals(listOf("cleanup_orphans"), dispatchedActions)
            }
            compose.onNodeWithText("清理孤儿 (1)").assertDoesNotExist()
        } finally {
            app.dispose()
        }
    }

    private fun capture(name: String, wholeWindow: Boolean = false) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        compose.waitForIdle()
        if (wholeWindow) Thread.sleep(400)
        val bitmap = if (wholeWindow) checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        else compose.onRoot().captureToImage().asAndroidBitmap()
        val directory = File(context.getExternalFilesDir(null), "bot-resources-qa").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
        }
    }
}

package com.orbising.orbis

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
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
            modelId = null,
            modelLabel = "Claude Sonnet 4.5",
            modelReady = true,
            availableModels = listOf(
                BotModelOptionUi(
                    id = "orbis-claude/claude-sonnet-4-5",
                    provider = "orbis-claude",
                    providerLabel = "Claude · LinkBus",
                    modelId = "claude-sonnet-4-5",
                    label = "Claude Sonnet 4.5",
                ),
                BotModelOptionUi(
                    id = "openai-codex/gpt-5.2-codex",
                    provider = "openai-codex",
                    providerLabel = "Codex · ChatGPT Pro",
                    modelId = "gpt-5.2-codex",
                    label = "GPT-5.2 Codex",
                ),
            ),
            availableAgents = listOf("claude", "codex", "pi"),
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

    @Test
    fun emptyWorkbenchNotificationsBotSwitchAndDraft() {
        var request by mutableStateOf<Boolean?>(null)
        var botId by mutableStateOf("first")
        compose.setContent {
            OrbisTheme {
                BotWorkspacePages(
                    botId = botId,
                    requestedWorkbench = request,
                    onPageRequestConsumed = { request = null },
                    workbench = { onReturn ->
                        OrbisBotLiveWorkbench(
                            state = RemoteState(), onOpenItem = {}, onOpenExternalRuntime = { _, _ -> },
                            onWatchSession = { _, _ -> },
                            onRespond = { _, _, _ -> }, onReturn = onReturn,
                        )
                    },
                ) { onOpen ->
                    var draft by androidx.compose.runtime.remember { mutableStateOf("") }
                    androidx.compose.foundation.layout.Column {
                        OrbisBotTopBar(state = RemoteState(), runtime = null, onOpenBotSettings = {}, onOpenWorkbench = onOpen)
                        androidx.compose.material3.TextField(value = draft, onValueChange = { draft = it })
                    }
                }
            }
        }
        val entry = compose.onNodeWithTag("orbis-bot-workbench-entry")
        val empty = compose.onNodeWithTag("orbis-bot-workbench-empty")
        compose.onNode(hasSetTextAction()).performTextInput("unsent")
        entry.assertIsDisplayed().performClick()
        empty.assertIsDisplayed()
        compose.onNodeWithTag("orbis-bot-workbench-return").performClick()
        compose.onNodeWithText("unsent").assertIsDisplayed()
        compose.runOnIdle { request = true }
        empty.assertIsDisplayed()
        compose.runOnIdle { request = false }
        entry.assertIsDisplayed().performClick()
        empty.assertIsDisplayed()
        compose.runOnIdle { botId = "second" }
        entry.assertIsDisplayed()
    }

    // BOT-CARD-02: completed, unavailable and external origins share the same scroll surface.
    @Test
    fun workbenchCardTargetsAndScrollCancellation() {
        val task = BotDispatchItemUi(id = "done", title = "Result", repoPath = "/repo", cwd = "/repo",
            branch = null, agentKind = "codex", sessionId = "s", runtimeId = null, status = "completed")
        val ext = BotDeskSessionUi("external", "remote", "codex", "External", "/repo", "running")
        val snap = sampleBotSnapshot().copy(
            items = listOf(task, task.copy(id = "empty", sessionId = null)) +
                List(12) { task.copy(id = "other$it", sessionId = "s$it") },
            deskDigest = BotDeskDigestUi(externalSessions = listOf(ext)),
        )
        val actions = mutableListOf<String>()
        compose.setContent {
            OrbisTheme(darkTheme = false) {
                OrbisBotLiveWorkbench(
                    state = RemoteState(hostId = "host", botSnapshot = snap, e2eReady = true),
                    onOpenItem = { actions += "item:${it.sessionId}" },
                    onOpenExternalRuntime = { _, sid -> actions += "external:$sid" },
                    onWatchSession = { rid, watch -> actions += "watch:$rid:$watch" },
                    onRespond = { _, _, _ -> error("unexpected decision") }, onReturn = {},
                )
            }
        }
        val done = compose.onNodeWithTag("orbis-bot-item-done").assertHasClickAction()
        compose.onNodeWithTag("orbis-bot-upgrade-review-done").assertDoesNotExist()
        compose.onNodeWithTag("orbis-bot-upgrade-compare-done").assertDoesNotExist()
        compose.onNodeWithTag("orbis-bot-item-empty").assertHasNoClickAction()
        done.performTouchInput { click(Offset(center.x, 6.dp.toPx())) }
        done.performTouchInput { swipeUp() }
        compose.onNodeWithTag("orbis-bot-watch-external").performScrollTo().performTouchInput { click() }
        compose.onNodeWithTag("orbis-bot-external-external").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(listOf("item:s", "watch:external:true", "external:remote"), actions) }
    }

    @Test
    fun connectorsScrollWithSettingsAndKeepSaveVisible() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "connector-scroll")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("connector-scroll", model)
        var count by mutableStateOf(0)
        val snapshot = sampleBotSnapshot()
        try {
            compose.setContent {
                OrbisTheme(darkTheme = false) {
                    val rows = List(count) { BotConnectorSummaryUi("mail-$it", "email", "Mailbox $it") }
                    OrbisBotSettingsSheet(RemoteState(e2eReady = true, supportsHostBot = true, supportsHostBotConnectors = true,
                        botSnapshot = snapshot.copy(connectors = rows)), model) {}
                }
            }
            val save = compose.onNodeWithTag("orbis-bot-save")
            for (size in listOf(0, 1, 12)) {
                compose.runOnIdle { count = size }
                val before = save.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
                val target = if (size == 0) "connector-choice-webhook" else "connector-edit-mail-${size - 1}"
                compose.onNodeWithTag(target).performScrollTo().assertIsDisplayed().assertHasClickAction()
                assertEquals(before, save.assertIsDisplayed().fetchSemanticsNode().boundsInRoot)
            }
        } finally {
            owner.clear()
            app.dispose()
        }
    }

    private fun verifyOrbisBot(dark: Boolean) {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "orbis-bot-$dark")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("orbis-bot-$dark", model)
        val suffix = if (dark) "dark" else "light"
        var settingsOpen by mutableStateOf(false)
        val openedRuntimes = mutableListOf<String>()
        val responses = mutableListOf<String>()

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            val snap = sampleBotSnapshot().copy(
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
                        pendingAction = BotPendingActionUi(
                            requestId = "act-1",
                            kind = "approval",
                            title = "允许执行 xcodebuild 校验",
                            prompt = "需要运行编译校验",
                        ),
                    ),
                    BotDispatchItemUi(
                        id = "item-running",
                        origin = "watched",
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
            val runtimes = mapOf(
                "rt-bot" to RuntimeSummary(runtimeId = "rt-bot", name = "Orbis Bot", cwd = snap.homeDir, status = "idle", sessionId = "bot-session-1", agentKind = "pi"),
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
                    Box(Modifier.fillMaxSize()) {
                        BotWorkspacePages(
                            requestedWorkbench = null,
                            onPageRequestConsumed = {},
                            workbench = { onReturn ->
                                OrbisBotLiveWorkbench(
                                    state = state,
                                    onOpenItem = { item -> item.runtimeId?.let(openedRuntimes::add) },
                                    onOpenExternalRuntime = { rid, _ -> openedRuntimes += rid },
                                    onWatchSession = { _, _ -> },
                                    onRespond = { item, decision, _ -> responses += "${item.id}:$decision" },
                                    onReturn = onReturn,
                                )
                            },
                        ) { onOpen ->
                            OrbisBotTopBar(
                                state = state,
                                runtime = runtimes["rt-bot"],
                                onOpenBotSettings = { settingsOpen = true },
                                onOpenWorkbench = onOpen,
                            )
                        }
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

            val entry = compose.onNodeWithTag("orbis-bot-workbench-entry")
            val back = compose.onNodeWithTag("orbis-bot-workbench-return")
            entry.assertIsDisplayed().assertHasClickAction()
            compose.onNodeWithTag("orbis-bot-decision-dock").assertDoesNotExist()
            // BOT-TOOLBAR-01：工作台与更多菜单同排，独立点击区域在菜单右侧。
            val more = compose.onNodeWithTag("bot-session-actions")
            val moreBounds = more.assertIsDisplayed().assertHasClickAction().fetchSemanticsNode().boundsInRoot
            val entryBounds = entry.fetchSemanticsNode().boundsInRoot
            assertTrue(entryBounds.left >= moreBounds.right)
            assertEquals(moreBounds.center.y, entryBounds.center.y, 1f)
            // BOT-TOOLBAR-02：提醒角标不能改变圆形按钮尺寸或盖住点击区域。
            assertEquals(moreBounds.size, entryBounds.size)
            capture("orbis-bot-toolbar-$suffix", wholeWindow = true)
            if (InstrumentationRegistry.getInstrumentation()
                    .targetContext.resources.configuration.smallestScreenWidthDp < 600) {
                compose.onNodeWithTag("orbis-bot-pages").performTouchInput { swipeLeft() }
                back.assertIsDisplayed()
                compose.onNodeWithTag("orbis-bot-pages").performTouchInput { swipeRight() }
                entry.assertIsDisplayed()
            }
            entry.performTouchInput { click() }
            back.assertIsDisplayed()
            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            entry.assertIsDisplayed().performClick()
            compose.onNodeWithTag("orbis-bot-live-workbench").assertIsDisplayed()
            val headerNode = compose.onNodeWithTag("orbis-bot-workbench-header").assertIsDisplayed()
            assertTrue(headerNode.fetchSemanticsNode().boundsInRoot.height >= 48f)
            compose.onNodeWithTag("orbis-bot-decision-dock").assertIsDisplayed()
            // 独立工作台直接展示拍板坞与活跃任务，无须点击标题折叠或展开。
            compose.onAllNodesWithText("修复 iOS 顶栏截断").assertCountEquals(2)
            compose.onAllNodesWithText("修复 iOS 顶栏截断").onFirst().assertIsDisplayed()
            compose.onNodeWithText("补充 Android 回归用例").performScrollTo().assertIsDisplayed()
            capture("orbis-bot-workbench-$suffix", wholeWindow = true)

            // BOT-CARD-01: padding opens the exact worker, not its approval; child actions never bubble.
            compose.onNodeWithTag("orbis-bot-open-origin-item-approval").assertDoesNotExist()
            val approval = compose.onNodeWithTag("orbis-bot-item-item-approval")
            approval.performScrollTo().assertHasClickAction().performTouchInput { click(Offset(6.dp.toPx(), center.y)) }
            compose.onNodeWithTag("orbis-bot-dock-reject").performScrollTo().performTouchInput { click() }
            compose.runOnIdle {
                assertEquals(listOf("rt-claude"), openedRuntimes)
                assertEquals(listOf("item-approval:reject"), responses)
            }
            compose.onNodeWithTag("orbis-bot-decision-dock").performClick()
            compose.onNodeWithTag("orbis-bot-item-item-running").performScrollTo().performClick()
            compose.runOnIdle { assertEquals(listOf("rt-claude", "rt-claude", "rt-codex"), openedRuntimes) }

            back.performClick()
            more.performClick()
            compose.onNodeWithTag("orbis-bot-settings").assertIsDisplayed().performClick()
            compose.onNodeWithTag("orbis-bot-settings-sheet").assertIsDisplayed()
            compose.onNodeWithText("Bot 设置").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-open-direct-sessions").assertDoesNotExist()
            compose.onNodeWithTag("orbis-bot-soul-input").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-doc-tab-memory").performClick()
            compose.onNodeWithTag("orbis-bot-memory-input").performScrollTo().assertIsDisplayed()
            capture("orbis-bot-settings-$suffix", wholeWindow = true)

            compose.onNodeWithTag("orbis-bot-reset").performClick()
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

    /**
     * Regression guard for narrow mobile viewports (360dp): Agent groups with sparkline + 重启 + 结束
     * must preserve readable non-collapsed titles and single-line action buttons without vertical wrapping.
     */
    @Test
    fun resourceManagerNarrowWidthAgentHeaderDoesNotCollapse() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "resources-narrow")
        val mb = 1024L * 1024L
        val gb = 1024L * mb
        val snapshot = HostResourceSnapshotUi(
            timestamp = 1796120000000L,
            platform = "darwin",
            summary = HostMemorySummaryUi(
                metricKind = "footprint",
                trackedBytes = 1126L * mb,
                totalBytes = 32L * gb,
                availableBytes = 12L * gb,
                usedBytes = 20L * gb,
                usedRatio = 0.625,
                cpuCores = 12,
                totalCpuPercent = 22.5,
                ownerSplit = ResourceOwnerSplitUi(hostBytes = 630L * mb, agentBytes = 496L * mb, terminalBytes = 0L),
            ),
            hostSelf = HostSelfResourceGroupUi(
                total = HostSelfSliceUi(pid = 1001, pidCount = 4, cpuPercent = 22.5, memoryBytes = 630L * mb),
                history = listOf(580L * mb, 595L * mb, 650L * mb, 630L * mb),
                ui = HostSelfSliceUi(pid = 1001, pidCount = 1, cpuPercent = 12.1, memoryBytes = 320L * mb),
                core = HostSelfSliceUi(pid = 1002, pidCount = 1, cpuPercent = 10.4, memoryBytes = 310L * mb),
            ),
            agents = listOf(
                AgentResourceGroupUi(
                    id = "agent:agy",
                    agentKind = "agy",
                    label = "Antigravity CLI",
                    isTerminalGroup = false,
                    locality = "local",
                    cpuPercent = 0.0,
                    memoryBytes = 335L * mb,
                    history = listOf(220L * mb, 225L * mb, 280L * mb, 335L * mb),
                    services = listOf(
                        SharedServiceResourceItemUi(
                            id = "svc-agy",
                            agentKind = "agy",
                            label = "Antigravity CLI",
                            pid = 21001,
                            pidCount = 2,
                            status = "running",
                            locality = "local",
                            cpuPercent = 0.0,
                            memoryBytes = 335L * mb,
                            canTerminate = true,
                            canRestart = true,
                        ),
                    ),
                    sessions = emptyList(),
                    processes = emptyList(),
                ),
                AgentResourceGroupUi(
                    id = "agent:codexDesktop",
                    agentKind = "codexDesktop",
                    label = "Codex Desktop",
                    isTerminalGroup = false,
                    locality = "local",
                    cpuPercent = 0.0,
                    memoryBytes = 97L * mb,
                    history = listOf(80L * mb, 82L * mb, 120L * mb, 97L * mb),
                    services = listOf(
                        SharedServiceResourceItemUi(
                            id = "svc-codex-desktop",
                            agentKind = "codexDesktop",
                            label = "Codex Desktop",
                            pid = 22001,
                            pidCount = 1,
                            status = "attached",
                            locality = "local",
                            cpuPercent = 0.0,
                            memoryBytes = 97L * mb,
                            canTerminate = true,
                            canRestart = false,
                        ),
                    ),
                    sessions = emptyList(),
                    processes = emptyList(),
                ),
                AgentResourceGroupUi(
                    id = "agent:opencode",
                    agentKind = "opencode",
                    label = "OpenCode",
                    isTerminalGroup = false,
                    locality = "local",
                    cpuPercent = 0.0,
                    memoryBytes = 64L * mb,
                    history = listOf(40L * mb, 42L * mb, 74L * mb, 64L * mb),
                    services = listOf(
                        SharedServiceResourceItemUi(
                            id = "svc-opencode",
                            agentKind = "opencode",
                            label = "OpenCode",
                            pid = 23001,
                            pidCount = 1,
                            status = "running",
                            locality = "local",
                            cpuPercent = 0.0,
                            memoryBytes = 64L * mb,
                            canTerminate = true,
                            canRestart = true,
                        ),
                    ),
                    sessions = emptyList(),
                    processes = emptyList(),
                ),
                AgentResourceGroupUi(
                    id = "agent:orbisBot",
                    agentKind = "orbisBot",
                    label = "Orbis Bot",
                    isTerminalGroup = false,
                    locality = "local",
                    cpuPercent = 0.0,
                    memoryBytes = 0L,
                    history = emptyList(),
                    services = emptyList(),
                    sessions = listOf(
                        SessionResourceItemUi(
                            id = "bot-orbis",
                            runtimeId = "rt-bot-orbis",
                            sessionId = "s-bot-orbis",
                            agentKind = "orbisBot",
                            locality = "local",
                            title = "orbis",
                            cwd = "/Volumes/WD1TB/Orbis/orbis",
                            status = "idle",
                            pid = null,
                            pidCount = 0,
                            cpuPercent = 0.0,
                            memoryBytes = 0L,
                            canTerminate = true,
                            terminateMode = "session",
                        ),
                        SessionResourceItemUi(
                            id = "bot-home",
                            runtimeId = "rt-bot-home",
                            sessionId = "s-bot-home",
                            agentKind = "orbisBot",
                            locality = "local",
                            title = "Orbis Bot",
                            cwd = "",
                            status = "idle",
                            pid = null,
                            pidCount = 0,
                            cpuPercent = 0.0,
                            memoryBytes = 0L,
                            canTerminate = true,
                            terminateMode = "session",
                        ),
                    ),
                    processes = emptyList(),
                ),
            ),
        )
        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            compose.setContent {
                OrbisTheme(darkTheme = false) {
                    Box(Modifier.width(360.dp).fillMaxHeight()) {
                        ResourceManagerScreen(
                            snapshot = snapshot,
                            loading = false,
                            actionBusy = false,
                            errorMessage = null,
                            connected = true,
                            supported = true,
                            onBack = {},
                            onRefresh = {},
                            onRunAction = {},
                            onDismissError = {},
                        )
                    }
                }
            }

            compose.onNodeWithText("Antigravity CLI").performScrollTo().assertIsDisplayed()
            val agyBounds = compose.onNodeWithText("Antigravity CLI").fetchSemanticsNode().boundsInRoot
            assertTrue("Expected Antigravity CLI title to have readable width, got ${agyBounds.width}", agyBounds.width > 120f)

            compose.onNodeWithText("Codex Desktop").performScrollTo().assertIsDisplayed()
            val codexBounds = compose.onNodeWithText("Codex Desktop").fetchSemanticsNode().boundsInRoot
            assertTrue("Expected Codex Desktop title to have readable width, got ${codexBounds.width}", codexBounds.width > 120f)

            compose.onNodeWithText("OpenCode").performScrollTo().assertIsDisplayed()
            compose.onAllNodesWithText("Orbis Bot").onFirst().performScrollTo().assertIsDisplayed()

            // Verify every 结束 button renders its text on a single horizontal line (never vertically stacked 结/束)
            val endNodes = compose.onAllNodes(hasText("结束") and hasClickAction()).fetchSemanticsNodes()
            assertTrue("Expected service and session 结束 buttons", endNodes.size >= 3)
            endNodes.forEach { node ->
                val textNode = node.children.firstOrNull() ?: node
                val bounds = textNode.boundsInRoot
                assertTrue(
                    "Expected 结束 label to stay single-line (width >= height), got ${bounds.width}x${bounds.height}",
                    bounds.width >= bounds.height,
                )
            }
            capture("resources-narrow-layout", wholeWindow = true)
        } finally {
            app.dispose()
        }
    }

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
            compose.onAllNodesWithText("终端与孤儿进程").onFirst().assertIsDisplayed()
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


    // BOT-STARTUP-01: exercise the actual composed shell and asynchronous projection, not only
    // Local-first Bot startup never blocks the shell behind a full-screen cover:
    // the drawer and disconnected/connecting status are immediately interactive on frame 0,
    // no Classic tab or cold-empty welcome screen flashes, and active chat appears cleanly.
    @Test
    fun botStartupRevealsOnlyTheBoundFirstPage() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "bot-startup")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("bot-startup", model)
        val native = RuntimeSummary("native", "Native", "/repo", "idle", sessionId = "user")
        val snap = sampleBotSnapshot()
        val bot = requireNotNull(resolveEffectiveBotRuntime(emptyMap(), snap))
        var state by mutableStateOf(RemoteState(hostId = "host", deviceId = "paired", connection = RelayConnection.OFFLINE))
        try {
            OrbisAppModeState.select(app, OrbisAppMode.Bot)
            compose.setContent { OrbisTheme(darkTheme = false) { RemoteApp(state, emptyList(), null, false, model) } }
            val cover = compose.onNodeWithTag("bot-startup")
            val menu = compose.onNodeWithTag("orbis-bot-drawer-btn")
            cover.assertDoesNotExist()
            menu.assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-disconnected").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-disconnected-retry").assertIsDisplayed()
            compose.onNodeWithTag("home-tab-chat").assertDoesNotExist()
            compose.runOnIdle { state = state.copy(connection = RelayConnection.ONLINE, e2eReady = false) }
            compose.onNodeWithTag("orbis-bot-loading-skeleton").assertIsDisplayed()
            menu.assertIsDisplayed()
            compose.runOnIdle {
                state = state.copy(e2eReady = true, supportsHostBot = true, runtimes = mapOf(native.runtimeId to native),
                    selectedRuntimeId = native.runtimeId).withReadyHomeFixture()
            }
            compose.onNodeWithTag("orbis-bot-loading-skeleton").assertIsDisplayed()
            compose.onNodeWithTag("home-tab-chat").assertDoesNotExist()
            compose.runOnIdle {
                state = state.copy(botSnapshot = snap, runtimes = state.runtimes + (bot.runtimeId to bot), botBusy = true)
            }
            compose.onNodeWithTag("orbis-bot-loading-skeleton").assertIsDisplayed()
            compose.runOnIdle {
                val message = ChatMessage("first", "user", listOf(RemoteContent("text", "Bot first message")), 1)
                state = state.copy(selectedRuntimeId = bot.runtimeId, botBusy = false,
                    conversations = mapOf(bot.runtimeId to RuntimeConversation(
                        messages = listOf(message), hasLiveSnapshot = true)))
            }
            menu.assertIsDisplayed()
            compose.onNodeWithText("Bot first message").assertIsDisplayed()
            compose.runOnIdle { state = state.markReconnecting() }
            cover.assertDoesNotExist()
            menu.assertIsDisplayed()
        } finally {
            OrbisAppModeState.select(app, OrbisAppMode.DEFAULT)
            owner.clear()
            app.dispose()
        }
    }

    @Test
    fun multiBotCreateSwitchNoChatOverlayAndSessionIsolationEndToEnd() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "multibot-e2e")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("multibot-e2e", model)

        val createdCalls = mutableListOf<Triple<String?, String?, String?>>()
        var deletedBotId: String? = null

        val defaultSummary = BotSummaryUi(
            id = "default",
            name = "Orbis Bot",
            specialty = "我是电脑上的常驻总管",
            avatarId = "mochi",
            enabled = true,
            status = "idle",
            runtimeId = "pi:default-bot",
            sessionId = "pi-sess-default",
            homeDir = "/Users/dev/.orbis-host/bot/home",
            isDefault = true,
        )
        val reviewerSummary = BotSummaryUi(
            id = "reviewer",
            name = "审查助手",
            specialty = "专注代码质量与架构边界审查",
            avatarId = "loupe",
            enabled = true,
            status = "idle",
            runtimeId = "orbis-bot:reviewer",
            sessionId = null,
            homeDir = "/Users/dev/.orbis-host/bots/reviewer/home",
            isDefault = false,
        )
        val templates = listOf(
            BotTemplateUi(id = "general", name = "全能总管", description = "统筹多仓库开发任务", avatarColor = "#4F7CAC", avatarId = "mochi", defaultSoul = "# 全能"),
            BotTemplateUi(id = "reviewer", name = "代码审查", description = "专注代码质量与边界条件", avatarColor = "#5B8C6A", avatarId = "loupe", defaultSoul = "# 审查"),
            BotTemplateUi(id = "tester", name = "测试保障", description = "编写并验证回归测试", avatarColor = "#D48C46", avatarId = "rocket", defaultSoul = "# 测试"),
        )

        val defaultBotRt = RuntimeSummary(
            runtimeId = "pi:default-bot",
            name = "我是电脑上的常驻总管 Orbis Bot",
            cwd = "/Users/dev/.orbis-host/bot/home",
            status = "idle",
            sessionId = "pi-sess-default",
            agentKind = "pi",
        )
        val userCodexRt = RuntimeSummary(
            runtimeId = "codex:user-1",
            name = "用户主仓库会话",
            cwd = "/Projects/orbis",
            status = "running",
            sessionId = "codex-sess-user-1",
            agentKind = "codex",
        )

        val snapDefault = HostBotSnapshotUi(
            botId = "default",
            isDefault = true,
            revision = 1,
            enabled = true,
            name = "Orbis Bot",
            specialty = "我是电脑上的常驻总管",
            avatarId = "mochi",
            homeDir = "/Users/dev/.orbis-host/bot/home",
            runtimeId = "pi:default-bot",
            sessionId = "pi-sess-default",
            soul = "主 Bot 专属准则",
            memory = "主 Bot 记忆",
            managedRuntimeIds = setOf("pi:default-bot"),
            managedSessionIds = setOf("pi-sess-default"),
            bots = listOf(defaultSummary, reviewerSummary),
            templates = templates,
        )
        val snapReviewer = HostBotSnapshotUi(
            botId = "reviewer",
            isDefault = false,
            revision = 1,
            enabled = true,
            name = "审查助手",
            specialty = "专注代码质量与架构边界审查",
            avatarId = "loupe",
            homeDir = "/Users/dev/.orbis-host/bots/reviewer/home",
            runtimeId = null,
            sessionId = null,
            soul = "审查助手专属准则：严查回归与边界",
            memory = "审查助手独立记忆",
            managedRuntimeIds = setOf("pi:default-bot", "orbis-bot:reviewer"),
            managedSessionIds = setOf("pi-sess-default"),
            bots = listOf(defaultSummary, reviewerSummary),
            templates = templates,
        )

        val pairing = HostPairing(
            hostId = "host-e2e",
            hostName = "工作电脑",
            hostPub = "test-pub",
            pskRoot = "test-root",
            relayUrl = "wss://relay.example",
            deviceId = "dev-e2e",
            credential = "test-cred",
        )

        var liveState by mutableStateOf(
            RemoteState(
                hostId = "host-e2e",
                hostName = "工作电脑",
                e2eReady = true,
                supportsHostBot = true,
                selectedRuntimeId = "pi:default-bot",
                conversations = mapOf("pi:default-bot" to RuntimeConversation(hasLiveSnapshot = true)),
                botSnapshot = snapDefault,
                runtimes = mapOf(defaultBotRt.runtimeId to defaultBotRt, userCodexRt.runtimeId to userCodexRt),
                sessions = mapOf(
                    "pi-sess-default" to SessionCatalogEntry("pi-sess-default", name = "我是电脑上的常驻总管 Orbis Bot", cwd = defaultBotRt.cwd, modifiedAt = 20_000L),
                    "codex-sess-user-1" to SessionCatalogEntry("codex-sess-user-1", name = "用户主仓库会话", cwd = userCodexRt.cwd, modifiedAt = 19_000L),
                ),
            ).withReadyHomeFixture()
        )

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Bot)

            compose.setContent {
                OrbisTheme(darkTheme = false) {
                    Box(Modifier.fillMaxSize()) {
                        RemoteApp(
                            state = liveState,
                            hosts = listOf(HostSnapshot(pairing, liveState)),
                            pairingError = null,
                            pairingInProgress = false,
                            model = model,
                        )
                    }
                }
            }
            compose.waitForIdle()

            // 1. Initially on Default Bot (single-page Bot chat), bottom tabs are hidden and drawer owns Bot switcher + active normal sessions + single 普通会话 entry
            compose.onNodeWithTag("home-tab-bot").assertDoesNotExist()
            compose.onNodeWithTag("home-tab-chat").assertDoesNotExist()
            // BOT-SWIPE-01: exercise the real nested drawer and pager, not just the page buttons.
            val pages = compose.onNodeWithTag("orbis-bot-pages")
            val drawer = compose.onNodeWithTag("orbis-bot-drawer")
            val menu = compose.onNodeWithTag("orbis-bot-drawer-btn")
            menu.assertIsDisplayed()
            pages.performTouchInput { swipeRight(startX = centerX, endX = centerX + 32.dp.toPx()) }
            drawer.assertIsNotDisplayed()
            pages.performTouchInput { swipeLeft() }
            compose.onNodeWithTag("orbis-bot-live-workbench").assertIsDisplayed()
            drawer.assertIsNotDisplayed()
            pages.performTouchInput { swipeRight() }
            menu.assertIsDisplayed()
            drawer.assertIsNotDisplayed()
            pages.performTouchInput { swipeRight() }
            compose.onNodeWithTag("orbis-bot-drawer-item-reviewer").assertIsDisplayed()
            drawer.performTouchInput { swipeLeft() }
            drawer.assertIsNotDisplayed()
            menu.assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-drawer").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-item-default").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-item-reviewer").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-create-btn").assertIsDisplayed()
            // Standard sessions belong exclusively on the Sessions page, not in the Bot sidebar.
            compose.onNodeWithTag("orbis-bot-drawer-runtime-codex:user-1").assertDoesNotExist()
            compose.onNodeWithTag("orbis-bot-drawer-sessions").assertIsDisplayed()
            capture("multibot-01-default-drawer", wholeWindow = true)

            // 2. BUG 1 REGRESSION: Click "新建" ("orbis-bot-drawer-create-btn") on woken Bot — MUST NOT CRASH!
            compose.onNodeWithTag("orbis-bot-drawer-create-btn").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-create-dialog").assertIsDisplayed()
            capture("multibot-02-create-dialog-open", wholeWindow = true)
            compose.onNodeWithText("取消").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-create-dialog").assertDoesNotExist()
            if (compose.onAllNodesWithTag("orbis-bot-drawer").fetchSemanticsNodes().isNotEmpty()) {
                compose.onNodeWithTag("orbis-bot-drawer-item-default").performClick()
                compose.waitForIdle()
            }

            // 3. BUG 2 REGRESSION: Switch from woken Default Bot ("pi:default-bot") to unwoken Secondary Bot ("reviewer")
            //    Simulate the exact wire sequence where snapshot switches to reviewer (runtimeId = null) while selectedRuntimeId was "pi:default-bot"!
            compose.runOnIdle {
                // Even if snapshot arrives BEFORE selectedRuntimeId clears on the first frame:
                liveState = liveState.copy(botSnapshot = snapReviewer)
            }
            compose.waitForIdle()
            // Bot single-page shell MUST remain visible — NO normal Chat overlay may pop open for "pi:default-bot"!
            compose.onNodeWithTag("orbis-bot-drawer-btn").assertIsDisplayed()
            compose.runOnIdle {
                // Complete runtime deselection as HostConnection / resolveBotTabRuntimeSelection does:
                liveState = liveState.copy(selectedRuntimeId = null)
            }
            compose.waitForIdle()
            capture("multibot-03-switched-to-secondary-bot", wholeWindow = true)
            compose.onNodeWithTag("orbis-bot-drawer-btn").assertIsDisplayed()
            compose.onAllNodesWithText("审查助手").onFirst().assertIsDisplayed()
            compose.onNodeWithTag("home-runtime-pi:default-bot").assertDoesNotExist()
            compose.onNodeWithContentDescription("返回").assertDoesNotExist()
            compose.onNodeWithTag("home-tab-bot").assertDoesNotExist()

            // Also verify clicking "新建" from the unwoken Bot workspace drawer works without crashing!
            compose.onNodeWithTag("orbis-bot-drawer-btn").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("活跃普通会话").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-runtime-codex:user-1").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-runtime-pi:default-bot").assertDoesNotExist()
            compose.onNodeWithTag("orbis-bot-drawer-create-btn").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-create-dialog").assertIsDisplayed()
            compose.onNodeWithText("取消").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-create-dialog").assertDoesNotExist()
            if (compose.onAllNodesWithTag("orbis-bot-drawer").fetchSemanticsNodes().isNotEmpty()) {
                compose.onNodeWithTag("orbis-bot-drawer-item-reviewer").performClick()
                compose.waitForIdle()
            }

            // 4. BUG 3 & BUG 8 REGRESSION: Open Settings on Secondary Bot (also revision = 1!):
            //    - Verify Secondary Bot's own soul ("审查助手专属准则：严查回归与边界") is loaded, NOT Default Bot's!
            //    - Verify "删除 Bot" confirmation dialog opens cleanly without crashing!
            //    - Direct sessions are reached through the drawer, never through Bot settings.
            compose.onNodeWithTag("bot-session-actions").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings-sheet").assertIsDisplayed()
            compose.onNodeWithText("审查助手专属准则：严查回归与边界").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-delete").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithText("确认删除").assertIsDisplayed()
            compose.onNodeWithText("取消").performClick()
            compose.waitForIdle()
            capture("multibot-04-secondary-bot-settings", wholeWindow = true)

            compose.onNodeWithTag("orbis-bot-open-direct-sessions").assertDoesNotExist()

            // Close Settings sheet, wake Secondary Bot ("pi:reviewer-bot"), and verify switching between TWO WOKEN BOTS never opens regular Chat overlay!
            compose.onNodeWithContentDescription("关闭").performClick()
            compose.waitForIdle()
            val reviewerBotRt = RuntimeSummary(
                runtimeId = "pi:reviewer-bot",
                name = "审查助手",
                cwd = "/Users/dev/.orbis-host/bots/reviewer/home",
                status = "idle",
                sessionId = "pi-sess-reviewer",
                agentKind = "pi",
            )
            val snapReviewerWoken = snapReviewer.copy(
                runtimeId = "pi:reviewer-bot",
                sessionId = "pi-sess-reviewer",
                bots = listOf(defaultSummary, reviewerSummary.copy(runtimeId = "pi:reviewer-bot", sessionId = "pi-sess-reviewer")),
                managedRuntimeIds = setOf("pi:default-bot", "pi:reviewer-bot"),
                managedSessionIds = setOf("pi-sess-default", "pi-sess-reviewer"),
            )
            compose.runOnIdle {
                liveState = liveState.copy(
                    runtimes = liveState.runtimes + (reviewerBotRt.runtimeId to reviewerBotRt),
                    sessions = liveState.sessions + ("pi-sess-reviewer" to SessionCatalogEntry("pi-sess-reviewer", name = "审查助手", cwd = reviewerBotRt.cwd, modifiedAt = 21_000L)),
                    botSnapshot = snapReviewerWoken,
                    selectedRuntimeId = "pi:reviewer-bot",
                ).withReadyHomeFixture()
            }
            compose.waitForIdle()
            // Embedded Bot chat for woken Secondary Bot — single-page Bot shell stays active (no bottom tab bar or pushed Chat overlay)!
            compose.onNodeWithTag("orbis-bot-drawer-btn").assertIsDisplayed()
            compose.onNodeWithTag("home-tab-bot").assertDoesNotExist()
            compose.onNodeWithContentDescription("返回").assertDoesNotExist()

            // Open Bot drawer -> verify 活跃普通会话 quick jump & single 普通会话 entry -> navigate to 普通会话 & back!
            compose.onNodeWithTag("orbis-bot-drawer-btn").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-drawer").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-runtime-codex:user-1").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-sessions").assertIsDisplayed()
            capture("multibot-05-drawer-with-active-sessions", wholeWindow = true)
            compose.onNodeWithTag("orbis-bot-drawer-sessions").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("普通会话").assertIsDisplayed()
            compose.onNodeWithTag("home-runtime-codex:user-1").assertIsDisplayed()
            compose.onNodeWithTag("home-runtime-pi:default-bot").assertDoesNotExist()
            capture("multibot-05b-normal-sessions-page", wholeWindow = true)

            // Open a normal session from 普通会话, then return: 普通会话 must stay mounted at x=0
            // without flashing Bot root or replaying its slide-in entrance.
            val sessionsRestingLeft = compose.onNodeWithText("普通会话").fetchSemanticsNode().boundsInRoot.left
            compose.runOnIdle {
                liveState = liveState.copy(selectedRuntimeId = "codex:user-1").withReadyHomeFixture()
            }
            compose.waitForIdle()
            compose.onNodeWithText("用户主仓库会话").assertIsDisplayed()
            compose.mainClock.autoAdvance = false
            compose.runOnIdle {
                liveState = liveState.copy(selectedRuntimeId = null).withReadyHomeFixture()
            }
            compose.mainClock.advanceTimeByFrame()
            compose.onNodeWithText("普通会话").assertIsDisplayed()
            assertEquals(
                "Returning from Chat opened inside 普通会话 must not replay 普通会话 entrance over Bot",
                sessionsRestingLeft,
                compose.onNodeWithText("普通会话").fetchSemanticsNode().boundsInRoot.left,
                1f,
            )
            compose.mainClock.autoAdvance = true
            compose.waitForIdle()

            compose.onNodeWithContentDescription("返回").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-drawer-btn").assertIsDisplayed()

            // Switch to Classic mode and verify ZERO Bot tab and NEITHER Default Bot NOR Secondary Bot leaks into Classic session list!
            compose.runOnIdle {
                OrbisAppModeState.select(app, OrbisAppMode.Classic)
            }
            compose.waitForIdle()
            compose.onNodeWithTag("home-tab-chat").assertIsDisplayed().assertIsSelected()
            compose.onNodeWithTag("home-tab-bot").assertDoesNotExist()
            compose.onNodeWithTag("home-runtime-codex:user-1").assertIsDisplayed()
            compose.onNodeWithTag("home-runtime-pi:default-bot").assertDoesNotExist()
            compose.onNodeWithTag("home-runtime-pi:reviewer-bot").assertDoesNotExist()
            capture("multibot-06-classic-mode-isolated", wholeWindow = true)
        } finally {
            OrbisAppModeState.select(app, OrbisAppMode.DEFAULT)
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    @Test
    fun botSidebarLayoutScenarios() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "bot-sidebar")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("bot-sidebar", model)

        fun buildBots(longList: Boolean): List<BotSummaryUi> {
            val base = listOf(
                BotSummaryUi(
                    id = "default",
                    name = "Orbis Bot",
                    specialty = "电脑常驻总管",
                    avatarId = "mochi",
                    enabled = true,
                    status = "idle",
                    runtimeId = "pi:default-bot",
                    sessionId = "pi-sess-default",
                    homeDir = "/Users/dev/.orbis-host/bot/home",
                    runningCount = 1,
                    needsYouCount = 0,
                    isDefault = true,
                ),
                BotSummaryUi(
                    id = "reviewer",
                    name = "审查助手",
                    specialty = "严查边界条件与回归",
                    avatarId = "loupe",
                    enabled = true,
                    status = "needs_you",
                    runtimeId = "orbis-bot:reviewer",
                    homeDir = "/Users/dev/.orbis-host/bots/reviewer/home",
                    runningCount = 0,
                    needsYouCount = 2,
                    isDefault = false,
                    projectDirs = listOf("/Projects/orbis"),
                ),
                BotSummaryUi(
                    id = "design-guard",
                    name = "跨平台设计规范与回归质量守护总管 Bot",
                    specialty = "跨端视觉一致性与交互规范",
                    avatarId = "boba",
                    enabled = true,
                    status = "running",
                    runtimeId = "orbis-bot:design-guard",
                    homeDir = "/Users/dev/.orbis-host/bots/design-guard/home",
                    runningCount = 2,
                    needsYouCount = 0,
                    isDefault = false,
                    projectDirs = listOf("/Projects/orbis-mobile-design-system", "/Projects/website"),
                ),
                BotSummaryUi(
                    id = "release-ops",
                    name = "发版巡检",
                    specialty = "签名与构建检查",
                    avatarId = "rocket",
                    enabled = false,
                    status = "idle",
                    runtimeId = "orbis-bot:release-ops",
                    homeDir = "/Users/dev/.orbis-host/bots/release-ops/home",
                    runningCount = 0,
                    needsYouCount = 0,
                    isDefault = false,
                    projectDirs = listOf("/Projects/release-pipeline"),
                ),
            )
            if (!longList) return base
            return base + listOf(
                BotSummaryUi(id = "docs-keeper", name = "文档与架构守护者", avatarId = "cloud", enabled = true, status = "idle", runtimeId = "orbis-bot:docs", projectDirs = listOf("/Projects/orbis/docs")),
                BotSummaryUi(id = "perf-watch", name = "性能剖析与主线程监控", avatarId = "pixel", enabled = true, status = "running", runtimeId = "orbis-bot:perf", runningCount = 1, projectDirs = listOf("/Projects/orbis-bench")),
                BotSummaryUi(id = "i18n-sync", name = "多语言文案同步助手", avatarId = "sprout", enabled = true, status = "idle", runtimeId = "orbis-bot:i18n", needsYouCount = 1, projectDirs = listOf("/Projects/orbis/localization")),
                BotSummaryUi(id = "qa-runner", name = "移动端 UI 回归巡检机器人", avatarId = "pebble", enabled = true, status = "idle", runtimeId = "orbis-bot:qa", projectDirs = listOf("/Projects/orbis-qa")),
            )
        }

        val defaultBotRt = RuntimeSummary(
            runtimeId = "pi:default-bot",
            name = "Orbis Bot",
            cwd = "/Users/dev/.orbis-host/bot/home",
            status = "idle",
            sessionId = "pi-sess-default",
            agentKind = "pi",
        )
        val normalRuntimesBase = listOf(
            RuntimeSummary(runtimeId = "codex:user-1", name = "梳理项目中的页面结构", cwd = "/Projects/website", status = "running", sessionId = "sess-1", agentKind = "pi"),
            RuntimeSummary(runtimeId = "dsh:user-2", name = "检查服务端连接状态", cwd = "/Projects/orbis", status = "idle", sessionId = "sess-2", agentKind = "dsh"),
        )
        val normalRuntimesExtra = listOf(
            RuntimeSummary(runtimeId = "claude:user-3", name = "重构跨平台侧栏信息分组与安全区适配细节", cwd = "/Projects/orbis-mobile-design-system", status = "running", sessionId = "sess-3", agentKind = "claude"),
            RuntimeSummary(runtimeId = "kimi:user-4", name = "排查离线缓存索引重建耗时", cwd = "/Projects/orbis-core", status = "idle", sessionId = "sess-4", agentKind = "kimiCode"),
        )

        fun buildState(longList: Boolean): Pair<RemoteState, List<HostSnapshot>> {
            val bots = buildBots(longList)
            val normals = if (longList) normalRuntimesBase + normalRuntimesExtra else normalRuntimesBase
            val hostName = if (longList) "MacBook Pro M4 Max · 设计与研发主力工作站" else "工作电脑"
            val snap = HostBotSnapshotUi(
                botId = "default",
                isDefault = true,
                revision = 1,
                enabled = true,
                name = "Orbis Bot",
                avatarId = "mochi",
                homeDir = "/Users/dev/.orbis-host/bot/home",
                runtimeId = "pi:default-bot",
                sessionId = "pi-sess-default",
                managedRuntimeIds = setOf("pi:default-bot"),
                managedSessionIds = setOf("pi-sess-default"),
                bots = bots,
            )
            val allRuntimes = (listOf(defaultBotRt) + normals).associateBy { it.runtimeId }
            val state = RemoteState(
                hostId = "host-sidebar",
                hostName = hostName,
                e2eReady = true,
                path = "relay",
                supportsHostBot = true,
                selectedRuntimeId = "pi:default-bot",
                conversations = mapOf("pi:default-bot" to RuntimeConversation(hasLiveSnapshot = true)),
                botSnapshot = snap,
                runtimes = allRuntimes,
                sessions = allRuntimes.values.associate { rt ->
                    (rt.sessionId ?: rt.runtimeId) to SessionCatalogEntry(
                        sessionId = rt.sessionId ?: rt.runtimeId,
                        name = rt.name,
                        cwd = rt.cwd,
                        modifiedAt = 20_000L,
                    )
                },
            ).withReadyHomeFixture()
            val pairing = HostPairing(
                hostId = "host-sidebar",
                hostName = hostName,
                hostPub = "test-pub",
                pskRoot = "test-root",
                relayUrl = "wss://relay.example",
                deviceId = "dev-sidebar",
                credential = "test-cred",
            )
            val secondPairing = pairing.copy(hostId = "host-home", hostName = "家里的电脑")
            return state to listOf(HostSnapshot(pairing, state), HostSnapshot(secondPairing, state.copy(hostId = "host-home", hostName = "家里的电脑")))
        }

        var darkMode by mutableStateOf(false)
        var longMode by mutableStateOf(false)
        val initial = buildState(false)
        var liveState by mutableStateOf(initial.first)
        var liveHosts by mutableStateOf(initial.second)

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Bot)

            compose.setContent {
                OrbisTheme(darkTheme = darkMode) {
                    Box(Modifier.fillMaxSize()) {
                        RemoteApp(
                            state = liveState,
                            hosts = liveHosts,
                            pairingError = null,
                            pairingInProgress = false,
                            model = model,
                        )
                    }
                }
            }
            compose.waitForIdle()

            // Open drawer (Light)
            compose.onNodeWithTag("orbis-bot-drawer-btn").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-drawer").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-item-default").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-item-reviewer").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-create-btn").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-sessions").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-providers").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-settings").assertIsDisplayed()
            capture("bot-sidebar-light", wholeWindow = true)

            // Switch to Dark mode
            compose.runOnIdle { darkMode = true }
            compose.waitForIdle()
            capture("bot-sidebar-dark", wholeWindow = true)

            // Switch to Long list + Long names (Light)
            val longData = buildState(true)
            compose.runOnIdle {
                darkMode = false
                longMode = true
                liveState = longData.first
                liveHosts = longData.second
            }
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-drawer-settings").assertIsDisplayed()
            capture("bot-sidebar-long-light", wholeWindow = true)

            // Scroll the middle list down to verify long-list scrolling + anchored footer
            compose.onNodeWithTag("orbis-bot-drawer-item-qa-runner").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-drawer-settings").assertIsDisplayed()
            capture("bot-sidebar-long-scrolled", wholeWindow = true)
        } finally {
            OrbisAppModeState.select(app, OrbisAppMode.DEFAULT)
            compose.runOnIdle { owner.clear() }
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

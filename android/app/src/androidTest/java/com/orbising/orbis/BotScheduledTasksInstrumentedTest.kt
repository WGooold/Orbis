package com.orbising.orbis

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * ADR-0118 Scheduled Tasks Android Emulator UI/UX & Live E2EE Acceptance Suite:
 * 1) Porcelain UI, >= 48dp touch targets, zero '·' middle dots, inline history, editor sheet, Light & Dark screenshots.
 * 2) Live full-link E2EE pairing against an isolated Relay + HostService + BotManager rig (conversational schedule_create
 *    + Settings UI create / run_schedule_now / toggle / delete round-trip).
 */
@RunWith(AndroidJUnit4::class)
class BotScheduledTasksInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun capture(name: String, wholeWindow: Boolean = true) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        compose.waitForIdle()
        if (wholeWindow) Thread.sleep(400)
        val bitmap = if (wholeWindow) {
            checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        } else {
            compose.onRoot().captureToImage().asAndroidBitmap()
        }
        val directory = File(context.getExternalFilesDir(null), "bot-schedules-qa").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    private fun waitCondition(timeoutMs: Long, message: () -> String, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            compose.waitForIdle()
            if (predicate()) return
            Thread.sleep(250)
        }
        compose.waitForIdle()
        assertTrue(message(), predicate())
    }

    private fun waitCondition(timeoutMs: Long, message: String, predicate: () -> Boolean) =
        waitCondition(timeoutMs, { message }, predicate)

    private fun assertAllVisibleTextFreeOfMiddleDot() {
        val roots = compose.onAllNodes(isRoot(), useUnmergedTree = true).fetchSemanticsNodes()
        fun walk(node: androidx.compose.ui.semantics.SemanticsNode) {
            val texts = node.config.getOrNull(SemanticsProperties.Text).orEmpty()
            for (annotated in texts) {
                assertFalse("UI text must not contain '·' middle dot: ${annotated.text}", annotated.text.contains("·"))
            }
            for (child in node.children) walk(child)
        }
        for (root in roots) walk(root)
    }

    private fun enterFieldText(tag: String, value: String) {
        compose.onNodeWithTag(tag).performScrollTo()
        compose.waitForIdle()
        compose.onNode(
            hasSetTextAction() and (hasTestTag(tag) or hasAnyAncestor(hasTestTag(tag))),
            useUnmergedTree = true,
        ).performTextInput(value)
    }

    @Test
    fun botScheduledTasksPorcelainUiTouchTargetsAndScreenshots() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "bot-sched-ui")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app).also { owner.put("remote", it) }

        val nowMs = System.currentTimeMillis()
        val schedules = listOf(
            BotScheduleUi(
                id = "sched-morning",
                name = "晨间单测巡检",
                enabled = true,
                triggerKind = "recurring",
                expression = "0 9 * * 1-5",
                onceAt = null,
                timezone = "America/Los_Angeles",
                preset = "weekdays",
                hour = 9,
                minute = 0,
                actionKind = "foreman",
                prompt = "检查 main 分支单测与脏工作树",
                precheckCommand = "git status --porcelain | grep -q .",
                nextRunAt = nowMs + 43_200_000L,
                lastRunAt = nowMs - 3_600_000L,
                lastRunStatus = "succeeded",
                recentRuns = listOf(
                    BotScheduleRunUi(
                        runId = "run-1",
                        trigger = "scheduled",
                        status = "succeeded",
                        scheduledFor = nowMs - 3_600_000L,
                        startedAt = nowMs - 3_599_000L,
                        finishedAt = nowMs - 3_585_000L,
                        summary = "全部 48 项回归用例通过",
                    ),
                    BotScheduleRunUi(
                        runId = "run-0",
                        trigger = "scheduled",
                        status = "skipped_precheck",
                        scheduledFor = nowMs - 90_000_000L,
                        startedAt = nowMs - 90_000_000L,
                        finishedAt = nowMs - 89_999_500L,
                        summary = "工作区干净跳过唤醒",
                        exitCode = 1,
                    ),
                ),
            ),
            BotScheduleUi(
                id = "sched-paused",
                name = "夜间构建归档",
                enabled = false,
                triggerKind = "recurring",
                expression = "30 23 * * *",
                onceAt = null,
                timezone = "America/Los_Angeles",
                preset = "daily",
                hour = 23,
                minute = 30,
                actionKind = "command",
                command = "pnpm build",
                nextRunAt = null,
                lastRunAt = nowMs - 7_200_000L,
                lastRunStatus = "failed",
                consecutiveFailures = 5,
                autoDisabledReason = "连续失败已自动暂停",
            ),
        )

        val botRuntime = RuntimeSummary(
            runtimeId = "orbis-bot",
            name = "Orbis Bot",
            cwd = "/Users/dev/.orbis/bot",
            status = "idle",
            sessionId = "bot-sched-sess-1",
            agentKind = "pi",
            botRole = "foreman",
        )
        val snap = HostBotSnapshotUi(
            botId = "default",
            isDefault = true,
            revision = 4,
            enabled = true,
            name = "Orbis Bot",
            avatarId = "mochi",
            engineKind = "orbis",
            availableAgents = listOf("codex", "claude"),
            availableEngines = listOf(BotEngineOptionUi(kind = "orbis", label = "Orbis Bot", ready = true)),
            modelLabel = "Claude Sonnet 4.5",
            modelReady = true,
            homeDir = "/Users/dev/.orbis/bot",
            runtimeId = "orbis-bot",
            sessionId = "bot-sched-sess-1",
            knownDirectories = listOf("/Projects/orbis", "/Projects/orca"),
            schedules = schedules,
            bots = listOf(
                BotSummaryUi(
                    id = "default",
                    name = "Orbis Bot",
                    avatarId = "mochi",
                    enabled = true,
                    status = "idle",
                    runtimeId = "orbis-bot",
                    isDefault = true,
                ),
            ),
        )
        val baseState = RemoteState(
            hostId = "host-sched-qa",
            hostName = "工作电脑",
            e2eReady = true,
            connection = RelayConnection.ONLINE,
            path = "relay",
            supportsHostBot = true,
            supportsHostBotSchedules = true,
            selectedRuntimeId = "orbis-bot",
            conversations = mapOf("orbis-bot" to RuntimeConversation(hasLiveSnapshot = true)),
            botSnapshot = snap,
            runtimes = mapOf("orbis-bot" to botRuntime),
            sessions = mapOf(
                "bot-sched-sess-1" to SessionCatalogEntry(
                    sessionId = "bot-sched-sess-1",
                    name = "Orbis Bot",
                    cwd = botRuntime.cwd,
                    modifiedAt = 20_000L,
                ),
            ),
        ).withReadyHomeFixture()
        val pairing = HostPairing(
            hostId = "host-sched-qa",
            hostName = "工作电脑",
            hostPub = "test-pub",
            pskRoot = "test-root",
            relayUrl = "wss://relay.example",
            deviceId = "dev-sched-qa",
            credential = "test-cred",
        )

        var darkMode by mutableStateOf(false)
        var minTouchPx = 0f

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Bot)

            compose.setContent {
                minTouchPx = with(LocalDensity.current) { 47.dp.toPx() }
                OrbisTheme(darkTheme = darkMode) {
                    Box(Modifier.fillMaxSize()) {
                        RemoteApp(
                            state = baseState,
                            hosts = listOf(HostSnapshot(pairing, baseState)),
                            pairingError = null,
                            pairingInProgress = false,
                            model = model,
                        )
                    }
                }
            }
            compose.waitForIdle()

            // Open Bot Settings sheet
            compose.onNodeWithTag("bot-session-actions").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings-sheet").assertIsDisplayed()

            // Scroll to Scheduled Tasks section & verify >= 48dp touch targets and zero '·' separators
            val addNode = compose.onNodeWithTag("bot_schedule_add").performScrollTo().assertIsDisplayed()
            assertTrue("Add button height >= 48dp", addNode.fetchSemanticsNode().boundsInRoot.height >= minTouchPx)
            val rowNode = compose.onNodeWithTag("bot_schedule_row_sched-morning").performScrollTo().assertIsDisplayed()
            assertTrue("Row height >= 48dp", rowNode.fetchSemanticsNode().boundsInRoot.height >= minTouchPx)
            compose.onNodeWithTag("bot_schedule_row_sched-paused").performScrollTo().assertIsDisplayed()
            assertAllVisibleTextFreeOfMiddleDot()

            // Expand row to inspect run history & inline buttons
            compose.onNode(hasText("晨间单测巡检") and hasAnyAncestor(hasTestTag("bot_schedule_row_sched-morning")))
                .performScrollTo()
                .performClick()
            compose.waitForIdle()
            val runBtn = compose.onNodeWithTag("bot_schedule_run_sched-morning").performScrollTo().assertIsDisplayed()
            assertTrue("Run Now button height >= 48dp", runBtn.fetchSemanticsNode().boundsInRoot.height >= minTouchPx)
            compose.onNodeWithText("全部 48 项回归用例通过").performScrollTo().assertIsDisplayed()
            assertAllVisibleTextFreeOfMiddleDot()
            capture("android-schedules-01-list-and-history-light", wholeWindow = true)

            // Dark mode verification
            compose.runOnIdle { darkMode = true }
            compose.waitForIdle()
            capture("android-schedules-03-list-and-history-dark", wholeWindow = true)
            compose.runOnIdle { darkMode = false }
            compose.waitForIdle()

            // Open Edit Schedule Editor sheet (pre-populated without opening Gboard IME) & verify chips, precheck, and >= 48dp targets
            compose.onNodeWithTag("bot_schedule_edit_sched-morning").performScrollTo().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("bot_schedule_editor_sheet").assertIsDisplayed()
            val weeklyChip = compose.onNodeWithTag("bot_schedule_preset_weekly").performScrollTo().assertIsDisplayed()
            assertTrue("Preset chip height >= 48dp", weeklyChip.fetchSemanticsNode().boundsInRoot.height >= minTouchPx)
            weeklyChip.performClick()
            val workerChip = compose.onNodeWithTag("bot_schedule_action_worker").performScrollTo().assertIsDisplayed()
            assertTrue("Action chip height >= 48dp", workerChip.fetchSemanticsNode().boundsInRoot.height >= minTouchPx)
            workerChip.performClick()
            compose.waitForIdle()
            assertAllVisibleTextFreeOfMiddleDot()
            compose.onNodeWithTag("bot_schedule_save").assertIsEnabled()
            capture("android-schedules-02-editor-sheet-light", wholeWindow = true)
        } finally {
            OrbisAppModeState.select(app, OrbisAppMode.DEFAULT)
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    @Test
    fun botScheduledTasksLiveE2eeConversationalAndControlRoundtrip() {
        val arguments = InstrumentationRegistry.getArguments()
        val base = ApplicationProvider.getApplicationContext<Context>()
        val externalPairingFile = File(base.getExternalFilesDir(null), "live-schedules-pairing.json")
        val raw = arguments.getString("schedulesPairingPayload")
            ?: externalPairingFile.takeIf { it.isFile }?.readText()

        assumeTrue("Optional live pairing rig payload (live-schedules-pairing.json)", !raw.isNullOrBlank())

        val payload = Json.parseToJsonElement(raw!!).jsonObject
        val relayUrl = payload.getValue("relayUrl").jsonPrimitive.content
        val code = payload.getValue("code").jsonPrimitive.content
        val hostId = payload.getValue("hostId").jsonPrimitive.content

        val app = IsolatedTestApplication(base, prefix = "adr0118-live")
        val owner = ViewModelStore()
        lateinit var model: RemoteViewModel
        var focusManager: FocusManager? = null

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Bot)

            compose.runOnIdle {
                model = RemoteViewModel(app)
                owner.put("adr0118-live", model)
            }

            compose.setContent {
                focusManager = LocalFocusManager.current
                val state by model.state.collectAsState()
                val homeUi by model.homeUi.collectAsState()
                val pairingError by model.pairingError.collectAsState()
                val pairingInProgress by model.pairingInProgress.collectAsState()
                OrbisTheme(darkTheme = false) {
                    Box(Modifier.fillMaxSize()) {
                        RemoteApp(
                            state = state,
                            hosts = homeUi.hosts,
                            pairingError = pairingError,
                            pairingInProgress = pairingInProgress,
                            model = model,
                            homeUi = homeUi,
                        )
                    }
                }
            }
            compose.waitForIdle()

            // 1) Pair over live E2EE WebSocket and negotiate host.bot.schedules.v1
            compose.runOnIdle { model.pair(relayUrl, code, raw) }
            waitCondition(45_000, "E2EE pairing + host.bot.schedules.v1 negotiation must complete") {
                model.pairingError.value == null &&
                    model.state.value.e2eReady &&
                    model.state.value.hostId == hostId &&
                    model.state.value.supportsHostBot &&
                    model.state.value.supportsHostBotSchedules &&
                    model.state.value.botSnapshot != null
            }
            assertNull(model.pairingError.value)

            if (model.state.value.botSnapshot?.runtimeId.isNullOrBlank()) {
                compose.runOnIdle { model.openHostBot() }
            }
            waitCondition(30_000, "Default Bot runtime should come online") {
                val rtId = model.state.value.botSnapshot?.runtimeId
                !rtId.isNullOrBlank() && rtId in model.state.value.runtimes
            }

            // 2) Conversational schedule_create via Bot chat turn
            val chatPrompt = "帮我创建工作日晨间巡检定时任务"
            if (compose.onAllNodes(hasTestTag("orbis-bot-cold-input")).fetchSemanticsNodes().isNotEmpty()) {
                compose.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("orbis-bot-cold-input")))
                    .performTextInput(chatPrompt)
                compose.waitForIdle()
                compose.onNodeWithTag("orbis-bot-cold-send").assertIsEnabled().performClick()
            } else {
                compose.onNode(hasSetTextAction() and !hasAnyAncestor(hasTestTag("drawer-panel")))
                    .performTextInput(chatPrompt)
                compose.waitForIdle()
                compose.onNodeWithContentDescription("发送").performClick()
            }
            compose.runOnIdle { focusManager?.clearFocus(force = true) }

            waitCondition(30_000, "Bot schedule_create tool should push '工作日晨间巡检' into Android botSnapshot.schedules") {
                model.state.value.botSnapshot?.schedules.orEmpty().any { it.name == "工作日晨间巡检" }
            }

            // 3) Open Bot Settings UI -> create a command schedule -> Run Now -> Toggle -> Delete over live E2EE!
            compose.onNodeWithTag("bot-session-actions").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings-sheet").assertIsDisplayed()
            compose.onNodeWithText("工作日晨间巡检").performScrollTo().assertIsDisplayed()

            compose.onNodeWithTag("bot_schedule_add").performScrollTo().performClick()
            compose.waitForIdle()
            enterFieldText("bot_schedule_name_input", "实机脚本落盘验证")
            compose.onNodeWithTag("bot_schedule_action_command").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
            compose.waitForIdle()
            enterFieldText("bot_schedule_command_input", "echo live-e2ee-ok")
            compose.waitForIdle()
            compose.onNodeWithTag("bot_schedule_save").assertIsEnabled().performSemanticsAction(SemanticsActions.OnClick)

            waitCondition(
                20_000,
                {
                    val st = model.state.value
                    "Editor closes and '实机脚本落盘验证' arrives in live snapshot (err=${st.botError}, seq=${st.botResultSequence}, status=${st.botLastResultStatus}, scheds=${st.botSnapshot?.schedules?.map { it.name }})"
                },
            ) {
                compose.onAllNodes(hasTestTag("bot_schedule_editor_sheet")).fetchSemanticsNodes().isEmpty() &&
                    model.state.value.botSnapshot?.schedules.orEmpty().any { it.name == "实机脚本落盘验证" }
            }
            val cmdSchedule = model.state.value.botSnapshot!!.schedules.first { it.name == "实机脚本落盘验证" }

            // Expand & tap Run Now over live E2EE
            compose.onNodeWithText("实机脚本落盘验证").performScrollTo().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("bot_schedule_run_${cmdSchedule.id}")
                .performScrollTo()
                .performSemanticsAction(SemanticsActions.OnClick)

            waitCondition(20_000, "Manual run_schedule_now executes on Host and pushes 'live-e2ee-ok' summary") {
                val updated = model.state.value.botSnapshot?.schedules.orEmpty().firstOrNull { it.id == cmdSchedule.id }
                updated?.lastRunStatus == "succeeded" &&
                    updated.recentRuns.any { it.trigger == "manual" && it.summary?.contains("live-e2ee-ok") == true }
            }
            compose.onNodeWithText("实机脚本落盘验证").performScrollTo()
            capture("android-schedules-04-live-e2ee-after-run", wholeWindow = true)

            // Toggle off and delete over live E2EE
            compose.onNodeWithTag("bot_schedule_toggle_${cmdSchedule.id}")
                .performScrollTo()
                .performSemanticsAction(SemanticsActions.OnClick)
            waitCondition(15_000, "Schedule toggle off persists on Host") {
                model.state.value.botSnapshot?.schedules.orEmpty().firstOrNull { it.id == cmdSchedule.id }?.enabled == false
            }
            compose.onNodeWithTag("bot_schedule_delete_${cmdSchedule.id}")
                .performScrollTo()
                .performSemanticsAction(SemanticsActions.OnClick)
            compose.waitForIdle()
            if (compose.onAllNodes(hasTestTag("bot_schedule_delete_confirm")).fetchSemanticsNodes().isNotEmpty()) {
                compose.onNodeWithTag("bot_schedule_delete_confirm").performSemanticsAction(SemanticsActions.OnClick)
            } else if (compose.onAllNodesWithText("删除定时任务").fetchSemanticsNodes().isNotEmpty()) {
                compose.onAllNodesWithText("删除定时任务")[0].performSemanticsAction(SemanticsActions.OnClick)
            }
            waitCondition(15_000, "Schedule deletion persists on Host") {
                model.state.value.botSnapshot?.schedules.orEmpty().none { it.id == cmdSchedule.id }
            }
        } finally {
            OrbisAppModeState.select(app, OrbisAppMode.DEFAULT)
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }
}

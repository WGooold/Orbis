package com.orbising.orbis

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlin.math.abs
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Full-link live E2EE + real LLM manual regression on Android Emulator (Orbis_UI_Polish_35):
 * Real Relay (ws://10.0.2.2) + HostService + BotFleetManager + GPT-6.2-sol Foreman + Codex Worker.
 */
@RunWith(AndroidJUnit4::class)
class Adr0111LiveProjectBotInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun waitCondition(timeoutMs: Long, message: String, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            compose.waitForIdle()
            if (predicate()) return
            Thread.sleep(300)
        }
        compose.waitForIdle()
        assertTrue(message, predicate())
    }

    private fun capture(name: String, wholeWindow: Boolean = true) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        compose.waitForIdle()
        if (wholeWindow) Thread.sleep(450)
        val bitmap = if (wholeWindow) {
            checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        } else {
            compose.onRoot().captureToImage().asAndroidBitmap()
        }
        val directory = File(context.getExternalFilesDir(null), "adr0111-live-shots").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    @Test
    fun liveProjectBotMultiDirE2eeAndResourceManagerRegression() {
        val arguments = InstrumentationRegistry.getArguments()
        val base = ApplicationProvider.getApplicationContext<Context>()
        val externalPairingFile = File(base.getExternalFilesDir(null), "live-pairing.json")
        val raw = arguments.getString("pairingPayload")
            ?: arguments.getString("pairingPayloadBase64")?.let { encoded ->
                runCatching {
                    String(
                        android.util.Base64.decode(
                            encoded,
                            android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP,
                        ),
                    )
                }.getOrNull()
            }
            ?: externalPairingFile.takeIf { it.isFile }?.readText()

        assumeTrue("Requires pairingPayloadBase64 live Relay + HostService", !raw.isNullOrBlank())
        val payload = Json.parseToJsonElement(raw!!).jsonObject
        val relayUrl = payload.getValue("relayUrl").jsonPrimitive.content
        val code = payload.getValue("code").jsonPrimitive.content
        val hostId = payload.getValue("hostId").jsonPrimitive.content

        val app = IsolatedTestApplication(base, prefix = "adr0111-live")
        val owner = ViewModelStore()
        lateinit var model: RemoteViewModel
        var focusManager: FocusManager? = null

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Bot)

            compose.runOnIdle {
                model = RemoteViewModel(app)
                owner.put("adr0111-live", model)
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

            // Real WebSocket E2EE pairing against ws://10.0.2.2:<relayPort>
            compose.runOnIdle {
                model.pair(relayUrl, code, raw)
            }
            waitCondition(45_000, "E2EE pairing should complete and expose Host Bot snapshot") {
                model.pairingError.value == null &&
                    model.state.value.e2eReady &&
                    model.state.value.hostId == hostId &&
                    model.state.value.supportsHostBot &&
                    model.state.value.botSnapshot != null
            }
            assertNull("Pairing error must be null", model.pairingError.value)

            // Ensure default Orbis Bot runtime is woken so Resource Manager sees both default Orbis Bot & Project Bot
            if (model.state.value.botSnapshot?.runtimeId.isNullOrBlank()) {
                compose.runOnIdle { model.openHostBot() }
            }
            waitCondition(30_000, "Default Orbis Bot should wake in-process Pi Core session") {
                val rtId = model.state.value.botSnapshot?.runtimeId
                !rtId.isNullOrBlank() && rtId in model.state.value.runtimes
            }
            compose.waitForIdle()

            // Verify no leaked .orbis*/bot(s) internal directories in knownDirectories
            val snap0 = checkNotNull(model.state.value.botSnapshot)
            val internalBotDirRegex = Regex("""/\.orbis[^/]*/bots?(/|$)|/bots?/[^/]+/home(/|$)|/bot/home(/|$)""")
            assertFalse(
                "knownDirectories must never expose .orbis*/bot(s) internal directories: ${snap0.knownDirectories}",
                snap0.knownDirectories.any { internalBotDirRegex.containsMatchIn(it) },
            )

            // Step 01: Switcher showing default Orbis Bot -> 全部工作区
            compose.onNodeWithTag("home-tab-bot").assertIsDisplayed().assertIsSelected()
            compose.onNodeWithTag("orbis-bot-switcher-btn").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-switcher-sheet").assertIsDisplayed()
            compose.onNodeWithText("全部工作区", substring = true).assertIsDisplayed()
            capture("01-android-default-bot-all-workspaces-switcher")

            // Step 02: New Project Bot dialog — zero role templates + 1-tap folder pick
            compose.onNodeWithTag("orbis-bot-create-btn").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-create-dialog").assertIsDisplayed()
            compose.onNodeWithText("角色模板").assertDoesNotExist()
            compose.onNodeWithText("代码审查").assertDoesNotExist()
            compose.onNode(
                SemanticsMatcher("internal bot home known dir") { node ->
                    val tag = node.config.getOrNull(SemanticsProperties.TestTag) ?: ""
                    tag == "orbis-bot-known-dir-home" || tag == "orbis-bot-known-dir-bot" || tag == "orbis-bot-known-dir-bots"
                },
            ).assertDoesNotExist()
            compose.onNodeWithTag("orbis-bot-create-confirm").assertIsNotEnabled()

            compose.onNodeWithTag("orbis-bot-known-dir-api-server").performScrollTo().assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithText("已选 1 个", substring = true).assertExists()
            compose.onNodeWithTag("orbis-bot-create-confirm").assertIsEnabled()
            capture("02-android-create-project-bot-one-tap-folder")

            // Step 03: Browse remote computer folder tree (directoriesOnly = true) -> parent -> web-app (README.md filtered)
            compose.onNodeWithTag("orbis-bot-browse-computer-dir").performScrollTo().performClick()
            waitCondition(15_000, "Remote directory browser should load api-server") {
                val br = model.state.value.sessionBrowse
                br != null && br.forDownload && !br.isLoading && !br.path.isNullOrBlank()
            }
            compose.waitForIdle()
            compose.onNodeWithText("上一级").assertIsDisplayed().performClick()
            waitCondition(15_000, "Parent directory mall-suite should load sibling web-app") {
                val br = model.state.value.sessionBrowse
                br != null && br.forDownload && !br.isLoading && br.entries.any { it.name == "web-app" && it.isDir }
            }
            compose.waitForIdle()
            compose.onNodeWithText("README.md").assertDoesNotExist()
            compose.onNodeWithTag("remote-directory-reference-web-app").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("download-browser-confirm").assertIsEnabled()
            capture("03-android-remote-computer-dir-browser-directories-only")
            compose.onNodeWithTag("download-browser-confirm").performClick()
            compose.waitForIdle()

            // Step 04: 2 folders bound (api-server + web-app) + custom project name "商城项目"
            compose.onAllNodesWithText("已选 2 个", substring = true).onFirst().assertExists()
            compose.onNodeWithTag("orbis-bot-create-name").performScrollTo()
            compose.waitForIdle()
            val nameField = compose.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("orbis-bot-create-name")))
            nameField.performTextClearance()
            nameField.performTextInput("商城项目")
            compose.waitForIdle()
            compose.runOnIdle { focusManager?.clearFocus(force = true) }
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-selected-dir-0").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-selected-dir-1").performScrollTo().assertIsDisplayed()
            compose.waitForIdle()
            capture("04-android-create-dialog-two-folders-bound")

            // Step 05: Confirm creation -> TopBar shows "商城项目" & "api-server · web-app"
            compose.onNodeWithTag("orbis-bot-create-confirm").assertIsEnabled().performClick()
            waitCondition(25_000, "Project Bot 商城项目 should become active with 2 projectDirs") {
                val bs = model.state.value.botSnapshot
                bs != null && bs.name == "商城项目" && bs.projectDirs.size == 2 && !model.state.value.botBusy
            }
            compose.waitForIdle()
            compose.onAllNodesWithText("商城项目", substring = true).onFirst().assertIsDisplayed()
            compose.onAllNodesWithText("api-server · web-app", substring = true).onFirst().assertIsDisplayed()
            capture("05-android-project-bot-workspace-scope-topbar")

            // Step 06: Bot Settings -> editable projectDirs (已选 2 个) + ADR-0109 mechanical NeumorphSwitch controls
            compose.onNodeWithTag("orbis-bot-settings").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings-sheet").assertIsDisplayed()
            compose.onAllNodesWithText("已选 2 个", substring = true).onFirst().assertExists()
            capture("06a-android-bot-settings-project-dirs")

            compose.onNodeWithTag("orbis-bot-toggle-lookaround").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-toggle-delegation").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-toggle-autotidy").assertIsDisplayed()
            capture("06b-android-bot-settings-neumorph-switches")

            compose.onAllNodesWithContentDescription("关闭").onFirst().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settings-sheet").assertDoesNotExist()

            // Step 07: Switcher comparing Orbis Bot (全部工作区) vs 商城项目 (api-server · web-app)
            compose.onNodeWithTag("orbis-bot-switcher-btn").performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-switcher-sheet").assertIsDisplayed()
            compose.onAllNodesWithText("全部工作区", substring = true).onFirst().assertIsDisplayed()
            compose.onAllNodesWithText("api-server · web-app", substring = true).onFirst().assertIsDisplayed()
            capture("07-android-switcher-multi-bot-project-scopes")

            val mallBotId = checkNotNull(model.state.value.botSnapshot?.botId)
            compose.onNodeWithTag("orbis-bot-chip-$mallBotId").performClick()
            compose.waitForIdle()

            // Step 08: Real live GPT-6.2-sol zero-path boundary turn + basename Codex worker dispatch
            val prompt = "请先调用 list_workspaces 检查当前可见目录（确认看不到 other-secret-repo），然后直接用短目录名 web-app 调用 dispatch_worker 派发一个单节点快速只读任务：读取 App.tsx 的 APP_BANNER 常量值并在总结里返回，完成后在回复中告诉我可见目录清单和 APP_BANNER 的值。"
            if (compose.onAllNodesWithTag("orbis-bot-cold-input").fetchSemanticsNodes().isNotEmpty()) {
                compose.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("orbis-bot-cold-input")))
                    .performTextInput(prompt)
                compose.waitForIdle()
                compose.onNodeWithTag("orbis-bot-cold-send").assertIsEnabled().performClick()
            } else {
                compose.onNode(hasSetTextAction() and !hasAnyAncestor(hasTestTag("drawer-panel"))).performTextInput(prompt)
                compose.waitForIdle()
                compose.onNodeWithContentDescription("发送").performClick()
            }

            compose.runOnIdle { focusManager?.clearFocus(force = true) }
            val liveDeadline = System.currentTimeMillis() + 240_000L
            var completedItemId: String? = null
            while (System.currentTimeMillis() < liveDeadline) {
                compose.waitForIdle()
                val st = model.state.value
                val botRtId = st.botSnapshot?.runtimeId
                val msgs = if (botRtId != null) st.conversations[botRtId]?.messages.orEmpty() else emptyList()

                // Verify internal [Orbis Bot ...] wake prompts NEVER leak into chat messages
                assertFalse(
                    "Internal [Orbis Bot ...] wake prompts must never leak into conversation messages",
                    msgs.any { m -> m.content.any { c -> c.text?.contains("[Orbis Bot") == true } },
                )

                // If macOS Seatbelt sandbox prompts 0-Token Decision Dock approval for loopback report-result, approve via live UI
                val pendingApproval = st.botSnapshot?.items?.firstOrNull { it.pendingAction != null }
                if (pendingApproval != null && !st.botBusy) {
                    if (compose.onAllNodesWithTag("orbis-bot-workbench-entry").fetchSemanticsNodes().isNotEmpty()) {
                        compose.onNodeWithTag("orbis-bot-workbench-entry").performClick()
                        compose.waitForIdle()
                    }
                    val inDock = hasAnyAncestor(hasTestTag("orbis-bot-decision-dock"))
                    val approveMatcher = inDock and (
                        hasTestTag("orbis-bot-dock-approve") or
                            hasText("批准一次") or
                            hasText("允许一次") or
                            hasText("批准继续") or
                            hasText("允许") or
                            hasText("Allow once")
                        )
                    val matching = compose.onAllNodes(approveMatcher).fetchSemanticsNodes()
                    if (matching.isNotEmpty()) {
                        compose.onAllNodes(approveMatcher).onFirst().performClick()
                        Thread.sleep(1_200)
                        continue
                    }
                }

                val finishedItem = st.botSnapshot?.items?.firstOrNull { it.status == "completed" }
                val hasCanary = msgs.any { m ->
                    m.role == "assistant" && m.content.any { c -> c.text?.contains("MALL_WEB_V2") == true }
                }
                val foremanIdle = botRtId != null &&
                    st.runtimes[botRtId]?.status == "idle" &&
                    st.conversations[botRtId]?.streamingMessageIds?.isEmpty() == true &&
                    !st.botBusy

                if (finishedItem != null && hasCanary && foremanIdle && pendingApproval == null) {
                    completedItemId = finishedItem.id
                    break
                }
                Thread.sleep(1_200)
            }

            assertTrue(
                "Real GPT Foreman + Codex Worker should complete and report MALL_WEB_V2",
                completedItemId != null,
            )
            compose.waitForIdle()
            if (compose.onAllNodesWithTag("orbis-bot-workbench-return").fetchSemanticsNodes().isNotEmpty()) {
                compose.onNodeWithTag("orbis-bot-workbench-return").performClick()
            }
            compose.onAllNodesWithText("MALL_WEB_V2", substring = true).onFirst().assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-workbench-entry").performClick()
            compose.onNodeWithTag("orbis-bot-live-workbench").assertIsDisplayed()
            compose.onNodeWithTag("orbis-bot-settle-$completedItemId").performScrollTo().assertIsDisplayed()
            capture("08-android-live-gpt-zero-path-boundary-session")

            // Step 09: Settle completed item cleanly into single-line archive bar
            compose.onNodeWithTag("orbis-bot-settle-$completedItemId").performClick()
            waitCondition(25_000, "Completed item should settle into settledRecords") {
                model.state.value.botSnapshot?.settledRecords?.isNotEmpty() == true
            }
            compose.waitForIdle()
            compose.onNodeWithTag("orbis-bot-settled-archive").assertIsDisplayed()
            capture("09-android-live-gpt-settled-clean")
            compose.onNodeWithTag("orbis-bot-workbench-return").performClick()

            compose.runOnIdle { focusManager?.clearFocus(force = true) }
            compose.waitForIdle()

            // Step 10: Zero-config full-disk workspace (host.workspace.v1) opens directly on api-server (not internal home)
            compose.onNodeWithContentDescription("添加附件").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onAllNodesWithText("工作区").onFirst().assertIsDisplayed().performClick()
            waitCondition(15_000, "SharedWorkspace should load api-server/server.ts directly") {
                compose.onAllNodesWithText("server.ts", substring = true).fetchSemanticsNodes().isNotEmpty()
            }
            compose.waitForIdle()
            compose.onAllNodesWithText("server.ts", substring = true).onFirst().assertIsDisplayed()
            compose.onNodeWithText("SOUL.md").assertDoesNotExist()
            capture("10-android-zero-config-workspace-api-server")

            compose.onAllNodesWithContentDescription("关闭").onFirst().performClick()
            compose.waitForIdle()

            // Step 11: Refactored App Settings (Dual-Mode switcher + ADR-0109 NeumorphSwitch without retired Voice Cleanup)
            compose.onNodeWithTag("home-tab-settings").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithTag("settings-device-telemetry").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("settings-resources").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("orbis-app-mode-switcher").performScrollTo().assertIsDisplayed()
            compose.onNodeWithTag("orbis-app-mode-bot").assertIsDisplayed()
            compose.onNodeWithText("语音润色").assertDoesNotExist()
            capture("11-android-app-settings-neumorph-switch")

            // Step 12 & 13: Resource Manager (host.resources.v1) shows dedicated "Orbis Bot" 本机 group + clean Bot session sleep
            compose.onNodeWithTag("settings-resources").performScrollTo().performClick()
            waitCondition(20_000, "Resource Manager should load agent:orbisBot group with 2 sessions") {
                val botGroup = model.state.value.hostResourceSnapshot
                    ?.resolvedAgentGroups()
                    ?.firstOrNull { it.id == "agent:orbisBot" }
                botGroup != null && botGroup.sessions.size == 2
            }
            compose.waitForIdle()
            compose.onNodeWithTag("resource-manager-screen").assertIsDisplayed()
            val botGroupBefore = checkNotNull(
                model.state.value.hostResourceSnapshot?.resolvedAgentGroups()?.firstOrNull { it.id == "agent:orbisBot" },
            )
            assertEquals("Orbis Bot", botGroupBefore.label)
            assertEquals("local", botGroupBefore.locality)
            val mallResSess = checkNotNull(botGroupBefore.sessions.firstOrNull { it.title == "商城项目" })
            assertTrue("商城项目 resource cwd should end with /api-server", mallResSess.cwd.endsWith("/api-server"))
            assertNull("In-process Bot session must not double-count Host PID", mallResSess.pid)

            compose.onAllNodesWithText("商城项目", useUnmergedTree = true).onFirst().performScrollTo().assertIsDisplayed()
            compose.onAllNodesWithText("Orbis Bot").onFirst().assertExists()
            compose.onAllNodesWithText("本机").onFirst().assertIsDisplayed()
            compose.onNodeWithText("空闲 · home").assertDoesNotExist()
            capture("12-android-resource-manager-orbis-bot-local")

            // End 商城项目 Bot session via real UI -> match 结束 button sharing 商城项目's row Y coordinate
            val mallRowCenterY = compose.onAllNodesWithText("商城项目", useUnmergedTree = true).onFirst()
                .fetchSemanticsNode().boundsInRoot.center.y
            val endButtonMatcher = hasText("结束") and hasClickAction()
            val endNodes = compose.onAllNodes(endButtonMatcher).fetchSemanticsNodes()
            val mallEndIdx = checkNotNull(
                endNodes.indices.minByOrNull { idx -> abs(endNodes[idx].boundsInRoot.center.y - mallRowCenterY) },
            ) { "Expected 结束 button next to 商城项目 row" }
            compose.onAllNodes(endButtonMatcher)[mallEndIdx].performClick()
            compose.waitForIdle()
            compose.onAllNodesWithText("结束会话 商城项目？").onFirst().assertIsDisplayed()
            compose.onAllNodesWithText("确认结束").onFirst().assertIsDisplayed().performClick()
            waitCondition(20_000, "Terminating 商城项目 should hibernate it and leave 1 Orbis Bot session online") {
                val botGroup = model.state.value.hostResourceSnapshot
                    ?.resolvedAgentGroups()
                    ?.firstOrNull { it.id == "agent:orbisBot" }
                botGroup != null && botGroup.sessions.size == 1 && !model.state.value.hostResourceActionBusy
            }
            compose.waitForIdle()
            assertTrue("Host E2EE connection must stay online after Bot session sleep", model.state.value.e2eReady)
            compose.onAllNodesWithText("1 个会话", substring = true).onFirst().assertIsDisplayed()
            capture("13-android-resource-manager-after-bot-sleep")
        } finally {
            OrbisAppModeState.select(app, OrbisAppMode.Bot)
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }
}

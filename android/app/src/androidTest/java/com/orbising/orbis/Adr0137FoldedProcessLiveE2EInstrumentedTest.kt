// Orbis 实机/模拟器端到端回归：ADR-0137 折叠过程摘要与点击按需展开（多会话真实 Relay + HostService + Pi Loopback）
package com.orbising.orbis

import android.content.Context
import android.graphics.Bitmap
import android.util.Base64
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.LayoutDirection
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class Adr0137FoldedProcessLiveE2EInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun waitCondition(timeoutMs: Long, message: () -> String, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            compose.waitForIdle()
            if (predicate()) return
            Thread.sleep(200)
        }
        compose.waitForIdle()
        val ok = predicate()
        if (!ok) {
            runCatching { capture("99-failure-diagnostic") }
            val treeDump = runCatching { compose.onRoot().printToString().take(2000) }.getOrDefault("<no-root>")
            assertTrue("${message()}\n--- SEMANTICS ---\n$treeDump", false)
        }
    }

    private fun capture(name: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        compose.waitForIdle()
        Thread.sleep(350)
        val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        val directory = File(context.getExternalFilesDir(null), "adr0137-live-shots").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    private fun RemoteState.graphOf(runtimeId: String, sessionId: String): SessionGraph? =
        sessionGraphs[sessionGraphKey(runtimeId, sessionId)] ?: sessionGraphs[sessionId]

    @Test
    fun multiSessionLiveFoldedHistoryPagingAndOnDemandStepExpansion() {
        val arguments = InstrumentationRegistry.getArguments()
        val raw = arguments.getString("pairingPayloadBase64")?.let { encoded ->
            runCatching {
                String(Base64.decode(encoded, Base64.URL_SAFE or Base64.NO_WRAP))
            }.getOrNull()
        }
        assumeTrue("Requires pairingPayloadBase64 from live ADR-0137 HostService rig", !raw.isNullOrBlank())

        val payload = Json.parseToJsonElement(raw!!).jsonObject
        val initialRelayUrl = payload.getValue("relayUrl").jsonPrimitive.content
        val relayPort = java.net.URI(initialRelayUrl).port
        val code = payload.getValue("code").jsonPrimitive.content
        val hostId = payload.getValue("hostId").jsonPrimitive.content

        val probeClient = OkHttpClient()
        var verifiedRelayUrl: String? = null
        for (hostCandidate in listOf("10.0.2.2", "127.0.0.1")) {
            val attempt = runCatching {
                probeClient.newCall(Request.Builder().url("http://$hostCandidate:$relayPort/").get().build()).execute().use { it.code }
            }
            if (attempt.isSuccess) {
                verifiedRelayUrl = "ws://$hostCandidate:$relayPort"
                break
            }
        }
        checkNotNull(verifiedRelayUrl) { "Relay unreachable from emulator on port $relayPort" }
        val finalRaw = buildJsonObject {
            for ((k, v) in payload) {
                if (k == "relayUrl") put(k, JsonPrimitive(verifiedRelayUrl)) else put(k, v)
            }
        }.toString()

        val base = ApplicationProvider.getApplicationContext<Context>()
        val app = IsolatedTestApplication(base, prefix = "adr0137-live")
        val owner = ViewModelStore()
        lateinit var model: RemoteViewModel

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            AppChatPreferences.configure(app)
            AppChatPreferences.setShowToolOutput(true)
            OrbisAppModeState.select(app, OrbisAppMode.Classic)

            compose.runOnIdle {
                model = RemoteViewModel(app)
                owner.put("adr0137-live", model)
            }

            compose.setContent {
                val state by model.state.collectAsState()
                val homeUi by model.homeUi.collectAsState()
                val pairingError by model.pairingError.collectAsState()
                val pairingInProgress by model.pairingInProgress.collectAsState()
                val feedbackGeometry = remember { FeedbackGeometry() }
                OrbisTheme(darkTheme = false) {
                    CompositionLocalProvider(
                        LocalLayoutDirection provides LayoutDirection.Ltr,
                        LocalFeedbackGeometry provides feedbackGeometry,
                        LocalToolDetailAction provides { runtime, summary, part -> model.openToolDetail(runtime, summary, part) },
                        LocalToolContentAvailable provides (state.connection == RelayConnection.ONLINE),
                        LocalExpandFoldedProcessAction provides { runtime, span -> model.expandFoldedProcessSpan(runtime, span) },
                        LocalFoldedProcessExpansionState provides FoldedProcessExpansionUiState(
                            expanding = state.conversations.mapValues { it.value.expandingProcessAnchors },
                            errors = state.conversations.mapValues { it.value.processExpandErrors },
                        ),
                    ) {
                        Box(Modifier.fillMaxSize()) {
                            RemoteApp(
                                state = state,
                                hosts = homeUi.hosts,
                                pairingError = pairingError,
                                pairingInProgress = pairingInProgress,
                                model = model,
                                homeUi = homeUi,
                            )
                            LaunchedEffect(AppChatPreferences.showToolOutput, state.toolDetail?.viewerId) {
                                if (!AppChatPreferences.showToolOutput && state.toolDetail != null) model.closeToolDetail()
                            }
                            if (AppChatPreferences.showToolOutput) {
                                state.toolDetail?.let { detail ->
                                    ToolDetailDialog(detail, model, onExport = { model.closeToolDetail() })
                                }
                            }
                        }
                    }
                }
            }
            compose.waitForIdle()

            // 1. Pair over real E2EE WebSocket and wait until all 3 live session cards publish on Home
            compose.runOnIdle { model.pair(verifiedRelayUrl, code, finalRaw) }
            waitCondition(
                45_000,
                { "Expected E2EE ready + 3 homeCards (e2e=${model.state.value.e2eReady}, rts=${model.state.value.runtimes.keys}, cards=${model.state.value.homeCards.size}, err=${model.state.value.homeRuntimesError})" },
            ) {
                model.pairingError.value == null &&
                    model.state.value.e2eReady &&
                    model.state.value.hostId == hostId &&
                    model.state.value.runtimes.keys.containsAll(listOf("rt-dense-10turns", "rt-multipage-75", "rt-mixed-prose")) &&
                    model.state.value.homeCards.size >= 3
            }
            assertNull(model.pairingError.value)
            capture("01-home-three-live-sessions")

            // 2. Open Session 1: "Pi 10轮重构 (260步)" (10 turns x 25 process entries = 270 raw entries!)
            compose.runOnIdle { model.openRuntime(hostId, "rt-dense-10turns") }
            waitCondition(
                20_000,
                { "Expected initial folded preview of rt-dense-10turns to load multiple turns (msgs=${model.state.value.conversations["rt-dense-10turns"]?.messages?.size})" },
            ) {
                val conv = model.state.value.conversations["rt-dense-10turns"]
                val texts = conv?.messages.orEmpty().flatMap { it.content }.mapNotNull { it.text }
                texts.any { "第 10 轮结论" in it } && texts.any { "第 5 轮结论" in it }
            }
            val initialGraph1 = model.state.value.graphOf("rt-dense-10turns", "sess-dense-10turns")
            assertNotNull("Expected canonical graph for sess-dense-10turns", initialGraph1)
            assertTrue("Initial preview must carry folded spans instead of 270 raw entries", initialGraph1!!.foldedSpans.size >= 5)
            waitCondition(10_000, { "Expected collapsed '已完成 12 步操作' capsule in UI" }) {
                compose.onAllNodesWithText("已完成 12 步操作", substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
            capture("02-session1-initial-folded-multi-turns")

            // 3. Verify reaching Turn 1 (across 270 raw entries!) takes at most 1 explicit history read
            if (model.state.value.sessionHistory["rt-dense-10turns"]?.hasOlder == true) {
                compose.runOnIdle { model.loadOlderHistory() }
            }
            waitCondition(
                20_000,
                { "Expected 1 pull (plus bounded prefetch) to reach Turn 1 root of 270-entry session (hasOlder=${model.state.value.sessionHistory["rt-dense-10turns"]?.hasOlder})" },
            ) {
                val conv = model.state.value.conversations["rt-dense-10turns"]
                val texts = conv?.messages.orEmpty().flatMap { it.content }.mapNotNull { it.text }
                texts.any { "第 1 轮提问：优化模块 Module_1 的历史加载" in it } &&
                    model.state.value.sessionHistory["rt-dense-10turns"]?.hasOlder == false
            }
            runCatching { compose.onNodeWithTag("chat-transcript").performScrollToIndex(1) }
            compose.waitForIdle()
            capture("03-session1-one-pull-reaches-turn1")

            // 4. Scroll back to Turn 10 at bottom, tap Turn 10's collapsed "已完成 12 步操作" capsule -> real wire session.process.read -> session.process.page!
            runCatching {
                compose.onNodeWithTag("chat-transcript").performScrollToNode(hasText("第 10 轮结论", substring = true))
            }
            compose.waitForIdle()
            val turn10AnchorsBefore = model.state.value.graphOf("rt-dense-10turns", "sess-dense-10turns")!!.foldedSpans.keys
            assertTrue("Turn 10 anchor t10-p12-res should be folded before tap (spans=$turn10AnchorsBefore)", "t10-p12-res" in turn10AnchorsBefore)

            val toolGroups = compose.onAllNodesWithTag("chat-tool-group")
            val lastIdx = toolGroups.fetchSemanticsNodes().lastIndex
            assertTrue("Expected visible chat-tool-group capsule", lastIdx >= 0)
            toolGroups[lastIdx].performSemanticsAction(SemanticsActions.OnClick)

            waitCondition(
                20_000,
                { "Expected Turn 10 folded span t10-p12-res to expand over real E2EE wire (remaining=${model.state.value.graphOf("rt-dense-10turns", "sess-dense-10turns")?.foldedSpans?.keys})" },
            ) {
                val g = model.state.value.graphOf("rt-dense-10turns", "sess-dense-10turns") ?: return@waitCondition false
                "t10-p12-res" !in g.foldedSpans && "t10-p8-call" in g.entries
            }
            // Reveal remaining steps beyond CHAT_TOOL_PAGE_SIZE (8) if local paging button is shown
            val moreBtns = compose.onAllNodesWithText("显示更多步骤", substring = true)
            if (moreBtns.fetchSemanticsNodes().isNotEmpty()) {
                moreBtns.onFirst().performSemanticsAction(SemanticsActions.OnClick)
                compose.waitForIdle()
            }
            capture("04-session1-turn10-expanded-over-wire")

            // 5. Open real ToolDetailDialog on expanded interior tool t10-tc-8 (Module_10_step_8.kt) over tool.content.read!
            val step8Nodes = compose.onAllNodes(hasText("Module_10_step_8.kt", substring = true) and hasClickAction())
            if (step8Nodes.fetchSemanticsNodes().isNotEmpty()) {
                step8Nodes.onFirst().performSemanticsAction(SemanticsActions.OnClick)
            } else {
                val expandedGraph = model.state.value.graphOf("rt-dense-10turns", "sess-dense-10turns")!!
                val step8Summary = checkNotNull(expandedGraph.display["t10-p8-res"]?.message?.toolSummary) {
                    "Expected ToolSummary on expanded interior entry t10-p8-res"
                }
                compose.runOnIdle { model.openToolDetail("rt-dense-10turns", step8Summary, "output") }
            }
            waitCondition(
                15_000,
                { "Expected ToolDetailDialog to load output for expanded interior tool t10-tc-8 (detail=${model.state.value.toolDetail?.text})" },
            ) {
                model.state.value.toolDetail?.text?.contains("Executed edit_file on /repo/src/Module_10_step_8.kt") == true
            }
            compose.waitForIdle()
            capture("05-session1-interior-tool-detail-sheet")
            compose.runOnIdle { model.closeToolDetail() }
            compose.waitForIdle()

            // 6. Switch to Session 2: "跨页75步与失败定位" (150 process entries > maxEntries=120 + failed step #32!)
            compose.runOnIdle { model.openRuntime(hostId, "rt-multipage-75") }
            waitCondition(
                20_000,
                { "Expected Session 2 (75 tools) to load collapsed with failure indicator" },
            ) {
                val conv = model.state.value.conversations["rt-multipage-75"]
                conv?.messages.orEmpty().flatMap { it.content }.any { it.text?.contains("75 步全量扫描完毕") == true } &&
                    compose.onAllNodesWithText("75 步操作，执行失败", substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
            val g2Before = model.state.value.graphOf("rt-multipage-75", "sess-multipage-75")!!
            assertTrue(
                "Session 2 folded span must carry 73 interior folded tools (+ 2 bookends = 75 UI steps) and failed=true",
                g2Before.foldedSpans.values.any { it.toolCount == 73 && it.failed },
            )
            capture("06-session2-collapsed-75steps-1failed")

            // Tap to expand -> Page 1 (120 entries + remainingSpan) automatically chains Page 2 until all 150 process entries are expanded!
            compose.onAllNodesWithTag("chat-tool-group").onFirst().performSemanticsAction(SemanticsActions.OnClick)
            waitCondition(
                30_000,
                { "Expected multi-page expansion of 150 process entries to complete to 0 remaining foldedSpans (spans=${model.state.value.graphOf("rt-multipage-75", "sess-multipage-75")?.foldedSpans?.keys}, entries=${model.state.value.graphOf("rt-multipage-75", "sess-multipage-75")?.entries?.size})" },
            ) {
                val g = model.state.value.graphOf("rt-multipage-75", "sess-multipage-75") ?: return@waitCondition false
                g.foldedSpans.isEmpty() && g.entries.size >= 152
            }
            compose.waitForIdle()
            capture("07-session2-multipage-75steps-expanded")

            // 7. Switch to Session 3: "多轮混合思考与正文" & test showToolOutput = false ("完全不显示") -> true
            compose.runOnIdle { model.openRuntime(hostId, "rt-mixed-prose") }
            waitCondition(
                20_000,
                { "Expected Session 3 mixed prose turns to load" },
            ) {
                val conv = model.state.value.conversations["rt-mixed-prose"]
                conv?.messages.orEmpty().flatMap { it.content }.any { it.text?.contains("混合会话第 3 答") == true } &&
                    compose.onAllNodesWithText("已完成 5 步操作", substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
            capture("08-session3-mixed-prose-shown")

            compose.runOnIdle { AppChatPreferences.setShowToolOutput(false) }
            compose.waitForIdle()
            assertEquals(0, compose.onAllNodesWithTag("chat-tool-group").fetchSemanticsNodes().size)
            assertTrue(
                compose.onAllNodesWithText("混合会话第 3 答：配置检查全部正常。", substring = true, useUnmergedTree = true)
                    .fetchSemanticsNodes().isNotEmpty(),
            )
            capture("09-session3-hide-tool-output")

            compose.runOnIdle { AppChatPreferences.setShowToolOutput(true) }
            compose.waitForIdle()
            assertTrue(
                compose.onAllNodesWithText("已完成 5 步操作", substring = true, useUnmergedTree = true)
                    .fetchSemanticsNodes().isNotEmpty(),
            )

            // 8. Switch back to Session 1 and verify SQLite v11 / graph retained Turn 10's expanded steps while keeping Turns 1..9 folded!
            compose.runOnIdle { model.openRuntime(hostId, "rt-dense-10turns") }
            compose.waitForIdle()
            val finalGraph1 = model.state.value.graphOf("rt-dense-10turns", "sess-dense-10turns")!!
            assertFalse("Turn 10 must remain expanded", "t10-p12-res" in finalGraph1.foldedSpans)
            assertTrue("Turns 1..9 must remain folded until tapped", "t9-p12-res" in finalGraph1.foldedSpans)
        } finally {
            AppChatPreferences.setShowToolOutput(true)
            AppLocalization.select(AppLanguage.Chinese)
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }
}

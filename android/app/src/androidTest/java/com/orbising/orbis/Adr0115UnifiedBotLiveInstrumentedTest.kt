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
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToKey
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.text.TextLayoutResult
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * ADR-0115 full-link Android emulator simulation against an isolated Relay + HostService +
 * BotFleetManager + BotForemanBackend + BotManagedAgySession + AgyRuntime rig.
 *
 * Verifies live E2EE pairing, Bot context usage display, silent Orbis MCP auto-approval,
 * non-MCP shell approval UI roundtrip, >8 KB segmented AGY reply without truncation,
 * >24 KB truncated notice triggering the unclipped "完整内容" button + real `session.entry.request`
 * full-content dialog, and capability-driven linear history menu.
 */
@RunWith(AndroidJUnit4::class)
class Adr0115UnifiedBotLiveInstrumentedTest {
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

    private fun capture(name: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        compose.waitForIdle()
        Thread.sleep(450)
        val bitmap = checkNotNull(instrumentation.uiAutomation.takeScreenshot())
        val directory = File(context.getExternalFilesDir(null), "adr0115-live-shots").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    private fun textLayout(text: String): TextLayoutResult {
        val results = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText(text).performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(results) }
        return results.single()
    }

    @Test
    fun unifiedAgyBotLiveE2eeContextApprovalAndFullContentRegression() {
        val arguments = InstrumentationRegistry.getArguments()
        val base = ApplicationProvider.getApplicationContext<Context>()
        val externalPairingFile = File(base.getExternalFilesDir(null), "live-pairing.json")
        val raw = arguments.getString("pairingPayload")
            ?: externalPairingFile.takeIf { it.isFile }?.readText()

        assumeTrue("Requires live-pairing.json from isolated ADR-0115 Relay + HostService rig", !raw.isNullOrBlank())
        val payload = Json.parseToJsonElement(raw!!).jsonObject
        val relayUrl = payload.getValue("relayUrl").jsonPrimitive.content
        val code = payload.getValue("code").jsonPrimitive.content
        val hostId = payload.getValue("hostId").jsonPrimitive.content

        val app = IsolatedTestApplication(base, prefix = "adr0115-live")
        val owner = ViewModelStore()
        lateinit var model: RemoteViewModel
        var focusManager: FocusManager? = null

        try {
            AppLocalization.configure(app)
            AppLocalization.select(AppLanguage.Chinese)
            OrbisAppModeState.select(app, OrbisAppMode.Bot)

            compose.runOnIdle {
                model = RemoteViewModel(app)
                owner.put("adr0115-live", model)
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

            // 1) Real E2EE WebSocket pairing against ws://10.0.2.2:<relayPort>
            compose.runOnIdle {
                model.pair(relayUrl, code, raw)
            }
            waitCondition(45_000, "E2EE pairing should complete and expose Host AGY Bot snapshot") {
                model.pairingError.value == null &&
                    model.state.value.e2eReady &&
                    model.state.value.hostId == hostId &&
                    model.state.value.supportsHostBot &&
                    model.state.value.botSnapshot != null
            }
            assertNull("Pairing error must be null", model.pairingError.value)

            if (model.state.value.botSnapshot?.runtimeId.isNullOrBlank()) {
                compose.runOnIdle { model.openHostBot() }
            }
            waitCondition(30_000, "Default AGY Bot runtime (orbis-bot) should come online") {
                val rtId = model.state.value.botSnapshot?.runtimeId
                !rtId.isNullOrBlank() && rtId in model.state.value.runtimes
            }
            val botRuntimeId = checkNotNull(model.state.value.botSnapshot?.runtimeId)
            compose.waitForIdle()
            capture("01-bot-agy-online-standby")

            // 2) Send user prompt to trigger AGY session/new, usage_update (76%), MCP auto-approval,
            //    and interactive non-MCP shell approval ("Run npm test").
            val promptText = "请生成长报告并运行测试"
            if (compose.onAllNodesWithText(promptText).fetchSemanticsNodes().isEmpty()) {
                if (compose.onAllNodes(hasTestTag("orbis-bot-cold-input")).fetchSemanticsNodes().isNotEmpty()) {
                    compose.onNode(hasSetTextAction() and hasAnyAncestor(hasTestTag("orbis-bot-cold-input")))
                        .performTextInput(promptText)
                    compose.waitForIdle()
                    compose.onNodeWithTag("orbis-bot-cold-send").assertIsEnabled().performClick()
                } else {
                    compose.onNode(hasSetTextAction() and !hasAnyAncestor(hasTestTag("drawer-panel")))
                        .performTextInput(promptText)
                    compose.waitForIdle()
                    compose.onNodeWithContentDescription("发送").performClick()
                }
            }
            compose.runOnIdle { focusManager?.clearFocus(force = true) }

            // 3) Wait for live shell approval dialog ("Run npm test" + "Allow once") AND contextUsage (76%, 152k/200k).
            waitCondition(30_000, "Shell approval interaction ('Run npm test') should appear on Android UI") {
                val interactions = model.state.value.conversations[botRuntimeId]?.interactions.orEmpty()
                interactions.values.any { it.title.contains("Run npm test") } &&
                    compose.onAllNodesWithText("Allow once", substring = true).fetchSemanticsNodes().isNotEmpty()
            }
            // Verify Orbis MCP tool never surfaced an approval interaction card.
            val currentInteractions = model.state.value.conversations[botRuntimeId]?.interactions.orEmpty()
            assertFalse(
                "Orbis MCP tool must auto-approve silently without surfacing an interaction card",
                currentInteractions.values.any { it.title.contains("list_workbench") },
            )
            // Verify contextUsage propagated natively from AgyRuntime usage_update into Bot runtime metadata.
            waitCondition(15_000, "Bot runtime should receive contextUsage 152000/200000 from AgyRuntime") {
                val usage = model.state.value.runtimes[botRuntimeId]?.contextUsage
                usage?.tokens == 152_000L && usage.contextWindow == 200_000L
            }
            capture("02-bot-shell-approval-card")

            // 4) Tap "Allow once" on the live approval sheet.
            compose.onAllNodesWithText("Allow once", substring = true).onFirst().performClick()
            compose.waitForIdle()

            // 5) Wait for turn completion + segmented reply end marker + 30 KB truncated notice.
            waitCondition(30_000, "Segmented AGY reply and >24 KB truncated notice should arrive and settle") {
                val st = model.state.value
                val rt = st.runtimes[botRuntimeId]
                val conv = st.conversations[botRuntimeId]
                val msgs = conv?.messages.orEmpty()
                val hasSegmentedEnd = msgs.any { m ->
                    m.role == "assistant" && m.content.any { it.text?.contains("ADR0115_SEGMENTED_REPLY_END") == true }
                }
                val hasTruncated = msgs.any { m -> m.content.any { it.truncated } }
                rt?.status == "idle" &&
                    conv?.interactions?.isEmpty() == true &&
                    conv.streamingMessageIds.isEmpty() &&
                    hasSegmentedEnd &&
                    hasTruncated
            }
            compose.waitForIdle()

            // Verify internal [Orbis Bot 系统背景] preamble never leaks into visible messages.
            val settledMsgs = model.state.value.conversations[botRuntimeId]?.messages.orEmpty()
            assertFalse(
                "Internal Bot preamble must never leak into rendered messages",
                settledMsgs.any { m -> m.content.any { it.text?.contains("[Orbis Bot") == true } },
            )
            // Verify segmented reply itself was split cleanly with ZERO truncation on its segments.
            val segmentedMsgs = settledMsgs.filter { m ->
                m.role == "assistant" && m.content.any {
                    it.text?.contains("SEGMENT-CHECK-") == true || it.text?.contains("ADR0115_SEGMENTED_REPLY_END") == true
                }
            }
            assertTrue("Segmented AGY reply should span multiple clean assistant entries", segmentedMsgs.size >= 2)
            assertFalse(
                "Segmented AGY reply entries must NOT be truncated",
                segmentedMsgs.any { m -> m.content.any { it.truncated } },
            )

            // Verify elevated context usage notice is visibly rendered right above the Bot composer!
            compose.onNodeWithText("上下文 76%，152k/200k", substring = true).assertIsDisplayed()
            capture("03-bot-segmented-reply-and-context-usage")

            // 6) Scroll up like a real user (touch drag disengages auto-follow) to ChatStatusHeaderRow ("chat-status")
            //    -> verify "完整内容" button is visible and NOT vertically clipped!
            compose.onNodeWithTag("chat-transcript").performTouchInput {
                swipeDown(startY = top + height * 0.25f, endY = top + height * 0.85f)
            }
            compose.waitForIdle()
            compose.onNodeWithTag("chat-transcript").performScrollToKey("chat-status")
            compose.waitForIdle()
            val rowBounds = compose.onNodeWithTag("chat-status-row").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
            val buttonBounds = compose.onNodeWithTag("chat-full-content-button").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
            val fullLabelLayout = textLayout(L10n.tr("完整内容"))
            assertTrue(
                "Full content button (${buttonBounds.top}..${buttonBounds.bottom}) must fit vertically inside status row (${rowBounds.top}..${rowBounds.bottom})",
                buttonBounds.top >= rowBounds.top - 1f && buttonBounds.bottom <= rowBounds.bottom + 1f,
            )
            assertEquals("Full content button label must stay single-line", 1, fullLabelLayout.lineCount)
            assertFalse("Full content button label must not vertically overflow", fullLabelLayout.didOverflowHeight)
            assertFalse("Full content button label must not ellipsize", fullLabelLayout.isLineEllipsized(0))
            capture("04-bot-top-full-content-button-unclipped")

            // 7) Tap "完整内容" -> triggers real `session.entry.request` -> Host reads untruncated 30 KB entry!
            compose.onNodeWithTag("chat-full-content-button").performClick()
            waitCondition(20_000, "Full content dialog should load untruncated entry via session.entry.request") {
                model.state.value.fullEntries.values.any { entry ->
                    entry.data.toString().contains("ADR0115_FULL_CONTENT_TAIL_MARKER")
                } && compose.onAllNodesWithText("ADR0115_FULL_CONTENT_TAIL_MARKER", substring = true)
                    .fetchSemanticsNodes().isNotEmpty()
            }
            assertNotNull(
                "Full entry cache should contain untruncated ADR0115_FULL_CONTENT_TAIL_MARKER",
                model.state.value.fullEntries.values.firstOrNull {
                    it.data.toString().contains("ADR0115_FULL_CONTENT_TAIL_MARKER")
                },
            )
            capture("05-bot-full-content-dialog-loaded")

            // Close full-content dialog.
            compose.onNodeWithText(L10n.tr("关闭")).performClick()
            compose.waitForIdle()

            // 8) Verify capability-driven linear history menu ("会话历史" present, "历史与分支" hidden since /tree is filtered).
            compose.onNodeWithTag("bot-session-actions").assertIsDisplayed().performClick()
            compose.waitForIdle()
            compose.onNodeWithText(L10n.tr("会话历史")).assertIsDisplayed()
            compose.onNodeWithText(L10n.tr("历史与分支")).assertDoesNotExist()
            capture("06-bot-menu-linear-history")
        } finally {
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }
}

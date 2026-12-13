package com.orbising.orbis

import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

/** Synthetic snapshots only: exercise the real workbench nested in the real chat pager. */
class WorkbenchCloseInstrumentedTest {
    @get:Rule val compose = createComposeRule()
    private val done = BotDispatchItemUi("done", "Done", "/repo", "/repo", agentKind = "pi", status = "completed", sessionId = "s-done")
    private val empty = done.copy(id = "empty", status = "failed", sessionId = null)
    private val running = done.copy(id = "run", status = "running", sessionId = "s-run", runtimeId = "rt")
    private val watched = running.copy(id = "watch", origin = "watched", runtimeId = "watch-rt", sessionId = "s-watch")
    private val sent = mutableListOf<WorkbenchCloseRequest>()
    private val callbacks = mutableListOf<String>()
    private val haptics = mutableListOf<HapticFeedbackType>()
    private lateinit var back: OnBackPressedDispatcher
    private var state by mutableStateOf(RemoteState(hostId = "host", e2eReady = true, supportsHostBot = true,
        connection = RelayConnection.ONLINE, feedback = FeedbackState(foreground = true)))
    private fun show(vararg rows: BotDispatchItemUi, records: List<BotSettledRecordUi> = emptyList(), external: Boolean = false) {
        val desk = if (external) BotDeskDigestUi(externalSessions = listOf(
            BotDeskSessionUi("other", "s-other", "pi", "Other", "/repo", "running"))) else null
        state = state.copy(botSnapshot = HostBotSnapshotUi(items = rows.toList(), settledRecords = records, deskDigest = desk))
        var page by mutableStateOf<Boolean?>(true)
        compose.setContent {
            back = LocalOnBackPressedDispatcherOwner.current!!.onBackPressedDispatcher
            CompositionLocalProvider(LocalHapticFeedback provides object : HapticFeedback {
                override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) { haptics += hapticFeedbackType }
            }) {
                OrbisTheme {
                    BotWorkspacePages(botId = state.botSnapshot?.botId, requestedWorkbench = page, onPageRequestConsumed = { page = null },
                        workbench = { onReturn ->
                            OrbisBotLiveWorkbench(state, onOpenItem = { callbacks += "open:${it.id}" },
                                onOpenExternalRuntime = { _, _ -> callbacks += "external" },
                                onWatchSession = { id, watch -> callbacks += "$id:$watch" },
                                onStopWorker = { callbacks += "stop:$it" }, onRespond = { _, _, _ -> callbacks += "respond" },
                                onCloseCards = { request ->
                                    sent += request
                                    state = state.copy(pendingWorkbenchCloses = state.pendingWorkbenchCloses + (request.requestId to request))
                                    true
                                }, onReturn = onReturn)
                        }, chat = { open -> TextButton(onClick = open) { Text("Test chat") } })
                }
            }
        }
    }
    private fun item(id: String) = compose.onNodeWithTag("orbis-bot-item-$id")
    private fun closeSelection() = compose.onNodeWithContentDescription("关闭选中卡片").performClick()

    // BOT-CLOSE-06: left owns reversal and cancellation; a fresh right drag belongs to the pager.
    @Test fun swipeHysteresisFlingCancellationAndPager() {
        show(done.copy(pipelineGroupId = "older-round"), empty)
        val card = item("done")
        val width = card.fetchSemanticsNode().boundsInRoot.width
        card.performTouchInput { swipe(Offset(center.x * 1.6f, center.y), center, durationMillis = 70) }
        card.performTouchInput { down(Offset(center.x * 1.7f, center.y)); moveBy(Offset(-width * 0.3f, 0f)) }
        compose.onNodeWithTag("orbis-bot-item-done-close-progress", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("关闭").assertIsDisplayed()
        card.performTouchInput { moveBy(Offset(-width * 0.3f, 0f)) }
        compose.onNodeWithText("松手关闭").assertIsDisplayed()
        card.performTouchInput { moveBy(Offset(width * 0.21f, 0f)) }
        compose.onNodeWithText("松手关闭").assertIsDisplayed()
        card.performTouchInput { moveBy(Offset(width * 0.12f, 0f)) }
        compose.onNodeWithText("关闭").assertIsDisplayed()
        card.performTouchInput { up() }
        card.performTouchInput { down(Offset(center.x * 1.7f, center.y)); moveBy(Offset(-width * 0.6f, 0f)); cancel() }
        compose.runOnIdle {
            assertEquals(listOf(HapticFeedbackType.LongPress, HapticFeedbackType.LongPress), haptics)
            assertTrue(callbacks.isEmpty()); assertTrue(sent.isEmpty())
        }
        card.performTouchInput { swipeRight() }
        compose.onNodeWithText("Test chat").assertIsDisplayed().performClick()
        card.performTouchInput { swipeLeft() }
        card.assertDoesNotExist()
        compose.runOnIdle {
            assertEquals(setOf(done.closeTarget()), sent.single().targets)
            assertTrue(callbacks.isEmpty())
            state = state.finishWorkbenchClose(sent.single().requestId, "default")
        }
        card.assertIsDisplayed().performTouchInput { click() }
        compose.runOnIdle { assertEquals(listOf("open:done"), callbacks) }
    }

    // BOT-CLOSE-07: an unavailable card can start selection. Back exits it, not the workbench.
    @Test fun longPressMixedSelectionCancelThenConfirmOnce() {
        show(empty.copy(pipelineGroupId = "older-round"), running, watched)
        item("empty").assertHasNoClickAction().performTouchInput { longClick() }
        compose.onNodeWithText("已选择 1 项").assertIsDisplayed()
        compose.runOnIdle { back.onBackPressed() }
        compose.onNodeWithTag("orbis-bot-workbench-return").assertIsDisplayed()
        item("run").performTouchInput { longClick() }
        item("watch").performScrollTo().performTouchInput { click(Offset(width * 0.8f, height * 0.8f)) }
        item("empty").performScrollTo().performTouchInput { click() }
        compose.onNodeWithText("已选择 3 项").assertIsDisplayed()
        closeSelection()
        compose.onNodeWithText("关闭工作台卡片？").assertIsDisplayed()
        compose.onNodeWithText("取消").performClick()
        compose.runOnIdle { assertTrue(sent.isEmpty()); assertTrue(callbacks.isEmpty()) }
        closeSelection()
        compose.onNodeWithText("停止并关闭").performClick()
        compose.runOnIdle {
            val request = sent.single()
            assertEquals(setOf(empty.closeTarget(), running.closeTarget(), watched.closeTarget()), request.targets)
            assertEquals("host", request.hostId); assertEquals("default", request.botId)
            assertTrue(callbacks.isEmpty())
            state = state.finishWorkbenchClose(request.requestId, "default", "conflict", state.botSnapshot!!.copy(items = listOf(running)))
        }
        item("run").assertIsDisplayed()
        item("empty").assertDoesNotExist(); item("watch").assertDoesNotExist()
        compose.onNodeWithText("停止").performTouchInput { click() }
        compose.runOnIdle { assertEquals(listOf("stop:run"), callbacks) }
    }

    // BOT-CLOSE-08: a summary cannot be swiped away. The receipt namespace does not cover its namesake task.
    @Test fun receiptAndExternalAreNotBulkHistoryOrSessionClose() {
        val latest = BotSettledRecordUi("done", title = "Latest")
        show(done, records = listOf(BotSettledRecordUi("old", title = "Older"), latest), external = true)
        val summary = compose.onNodeWithTag("orbis-bot-settled-archive")
        summary.performTouchInput { swipeLeft() }
        compose.onNodeWithTag("orbis-bot-external-other").performTouchInput { swipeLeft() }
        compose.runOnIdle { assertTrue(sent.isEmpty()); assertTrue(callbacks.isEmpty()) }
        summary.performTouchInput { click() }
        compose.onNodeWithTag("orbis-bot-settled-done").performScrollTo().performTouchInput { swipeLeft() }
        compose.onNodeWithTag("orbis-bot-settled-old").assertExists()
        item("done").assertExists()
        compose.runOnIdle { assertEquals(setOf(latest.closeTarget()), sent.single().targets) }
        compose.onNodeWithTag("orbis-bot-settled-old").performScrollTo().performTouchInput { longClick() }
        item("done").performScrollTo().performClick()
        compose.onNodeWithText("已选择 2 项").assertIsDisplayed()
        compose.onNodeWithText("已确认结项", substring = true).performScrollTo().performClick()
        compose.onNodeWithText("已选择 1 项").assertIsDisplayed()
        compose.onNodeWithContentDescription("退出多选").performClick()
        compose.runOnIdle { assertEquals(1, sent.size); assertTrue(callbacks.isEmpty()) }
    }

    // BOT-CLOSE-09: retained pages and revised worker IDs must not carry selection or review into a new owner.
    @Test fun reviewAndSelectionFollowTheVisibleOwnerAndOriginalTarget() {
        show(done, running.copy(status = "needs_you"))
        item("run").performScrollTo().performTouchInput { swipeLeft() }
        compose.onNodeWithText("停止并关闭").assertIsDisplayed()
        compose.runOnIdle { state = state.copy(botSnapshot = state.botSnapshot!!.copy(items = listOf(done, running.copy(sessionId = "new")))) }
        compose.onNodeWithText("停止并关闭").assertDoesNotExist()
        item("done").performTouchInput { longClick() }
        item("done").performTouchInput { swipeRight() }
        compose.onNodeWithText("Test chat").performClick()
        compose.onNodeWithText("已选择 1 项").assertDoesNotExist()
        item("done").performTouchInput { longClick() }
        compose.runOnIdle { state = state.copy(hostId = "another") }
        compose.onNodeWithText("已选择 1 项").assertDoesNotExist()
        item("done").performTouchInput { longClick() }
        compose.runOnIdle { state = state.copy(botSnapshot = state.botSnapshot!!.copy(botId = "new")) }
        compose.onNodeWithText("Test chat").performClick()
        compose.onNodeWithText("已选择 1 项").assertDoesNotExist()
        compose.runOnIdle { assertTrue(sent.isEmpty()); assertTrue(callbacks.isEmpty()) }
    }

    // BOT-CLOSE-10: watch removal never travels through worker stop; a no-session card
    // still supports the screen reader's single close action and a separate swipe.
    @Test fun watchAndAccessibleCloseDoNotStopOrOpenSessions() {
        show(watched, empty, done.copy(sessionId = null))
        compose.onNodeWithText("取消跟踪").performTouchInput { click() }
        item("watch").performTouchInput { swipeLeft() }
        val actions = item("empty").fetchSemanticsNode().config[SemanticsActions.CustomActions]
        compose.runOnIdle { assertTrue(actions.single { it.label == "关闭" }.action()) }
        item("done").performTouchInput { swipeLeft() }
        compose.runOnIdle {
            assertEquals(listOf("watch-rt:false"), callbacks)
            assertEquals(listOf(watched.closeTarget(), empty.closeTarget(), done.closeTarget()), sent.map { it.targets.single() })
        }
    }
}

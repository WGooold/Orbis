package com.orbising.orbis

import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.io.File

/**
 * BOT-DECISION-01: Emulator UI verification for OrbisBotChatDecisionDock.
 * Verifies single-select, multi-select, paging, collapse/expand, custom reply,
 * dismiss, and blocking-approval priority above the Bot composer.
 */
class BotAsyncDecisionInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun sampleDecisions(): List<BotAsyncDecisionUi> = listOf(
        BotAsyncDecisionUi(
            decisionId = "dec-scope",
            title = "是否同步修改 Android 端",
            prompt = "我先排查并修复 iOS 端核心逻辑，你顺手定一下要不要同步改 Android 端",
            options = listOf(
                BotAsyncDecisionOptionUi(id = "both", label = "双端一起改", recommended = true, tone = "primary"),
                BotAsyncDecisionOptionUi(id = "ios_only", label = "先只改 iOS"),
            ),
            selectionMode = "single",
            allowCustomInput = true,
            defaultHint = "默认先修 iOS 端",
            createdAt = 1000L,
            updatedAt = 1000L,
        ),
        BotAsyncDecisionUi(
            decisionId = "dec-extras",
            title = "顺带收尾加餐项",
            prompt = "核心改动跑起来了，下面几项要顺带一起做吗",
            options = listOf(
                BotAsyncDecisionOptionUi(id = "unit", label = "补单元测试", description = "覆盖状态机与边界用例", recommended = true, tone = "primary"),
                BotAsyncDecisionOptionUi(id = "doc", label = "更新说明文档", description = "同步协议与交互细节"),
            ),
            selectionMode = "multi",
            allowCustomInput = true,
            createdAt = 2000L,
            updatedAt = 2000L,
        ),
    )

    private fun saveShot(name: String) {
        compose.waitForIdle()
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val file = File(ctx.getExternalFilesDir(null), "$name.png")
        file.outputStream().use {
            compose.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        assertTrue("screenshot $name must be non-empty", file.length() > 0)
    }

    @Test
    fun asyncDecisionDock_darkModeCapture() {
        compose.setContent {
            OrbisTheme(darkTheme = true) {
                val snap = HostBotSnapshotUi(
                    revision = 10,
                    enabled = true,
                    botId = "default",
                    name = "Orbis Bot",
                    status = "running",
                    asyncDecisions = sampleDecisions(),
                )
                val state = RemoteState(
                    e2eReady = true,
                    supportsHostBot = true,
                    botSnapshot = snap,
                )
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(MaterialTheme.colorScheme.background)
                        .navigationBarsPadding()
                        .padding(bottom = 24.dp),
                    contentAlignment = Alignment.BottomCenter,
                ) {
                    OrbisBotChatDecisionDock(
                        state = state,
                        onRespondItem = { _, _, _ -> },
                        onRespondDecision = { _, _, _, _ -> },
                    )
                }
            }
        }
        compose.onNodeWithTag("orbis-bot-async-decision-card").assertIsDisplayed()
        saveShot("android-06-dark-card-1")
    }

    @Test
    fun asyncDecisionDock_fullInteractiveLifecycleAndPriority() {
        val decisions = mutableStateOf(sampleDecisions())
        val items = mutableStateOf<List<BotDispatchItemUi>>(emptyList())
        val events = mutableListOf<String>()

        compose.setContent {
            OrbisTheme {
                val snap = HostBotSnapshotUi(
                    revision = 10,
                    enabled = true,
                    botId = "default",
                    name = "Orbis Bot",
                    status = "running",
                    items = items.value,
                    asyncDecisions = decisions.value,
                )
                val state = RemoteState(
                    e2eReady = true,
                    supportsHostBot = true,
                    botSnapshot = snap,
                )
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(MaterialTheme.colorScheme.background)
                        .navigationBarsPadding()
                        .padding(bottom = 24.dp),
                    contentAlignment = Alignment.BottomCenter,
                ) {
                    OrbisBotChatDecisionDock(
                        state = state,
                        onRespondItem = { item, decision, optId ->
                            events += "item:${item.id}:$decision:${optId.orEmpty()}"
                            items.value = emptyList()
                        },
                        onRespondDecision = { decisionId, action, optionIds, note ->
                            events += "dec:$decisionId:$action:${optionIds?.joinToString(",").orEmpty()}:${note.orEmpty()}"
                            decisions.value = decisions.value.filterNot { it.decisionId == decisionId }
                        },
                    )
                }
            }
        }

        // 1. Card 1 renders with title, prompt, defaultHint, 1/2 badge, and compact options
        compose.onNodeWithTag("orbis-bot-async-decision-card").assertIsDisplayed()
        compose.onNodeWithText("是否同步修改 Android 端").assertIsDisplayed()
        compose.onNodeWithText("默认先修 iOS 端").assertIsDisplayed()
        compose.onNodeWithText("1/2").assertIsDisplayed()
        saveShot("android-01-async-card-1")

        // 2. Collapse to compact pill & re-expand
        compose.onNodeWithContentDescription(L10n.tr("收起决策卡")).performClick()
        compose.onNodeWithTag("orbis-bot-chat-decision-collapsed").assertIsDisplayed()
        compose.onNodeWithText("2").assertIsDisplayed()
        saveShot("android-02-async-collapsed")
        compose.onNodeWithTag("orbis-bot-chat-decision-collapsed").performClick()
        compose.onNodeWithTag("orbis-bot-async-decision-card").assertIsDisplayed()

        // 3. Single-select option tap resolves card 1 and advances to card 2 (multi-select)
        compose.onNodeWithTag("orbis-bot-async-opt-both").performClick()
        assertEquals(listOf("dec:dec-scope:select:both:"), events)
        compose.onNodeWithText("顺带收尾加餐项").assertIsDisplayed()

        // 4. Multi-select toggles two options and submits via confirm
        compose.onNodeWithTag("orbis-bot-async-opt-unit").performClick()
        compose.onNodeWithTag("orbis-bot-async-opt-doc").performClick()
        saveShot("android-03-async-card-2-multi")
        compose.onNodeWithText(L10n.tr("确认选择")).performClick()
        assertEquals("dec:dec-extras:select:unit,doc:", events.last())
        compose.onNodeWithTag("orbis-bot-async-decision-card").assertDoesNotExist()

        // 5. Inline custom reply flow
        compose.runOnIdle { decisions.value = sampleDecisions().take(1) }
        compose.onNodeWithText(L10n.tr("补充说明")).performClick()
        compose.onNode(hasSetTextAction()).performTextInput("顺便检查桌面端")
        saveShot("android-04-custom-reply")
        compose.onNodeWithText(L10n.tr("发送")).performClick()
        assertEquals("dec:dec-scope:custom::顺便检查桌面端", events.last())
        compose.onNodeWithTag("orbis-bot-async-decision-card").assertDoesNotExist()

        // 6. Blocking approval takes priority over async decisions, then falls back cleanly
        compose.runOnIdle {
            decisions.value = sampleDecisions().take(1)
            items.value = listOf(
                BotDispatchItemUi(
                    id = "worker-1",
                    title = "执行清理脚本",
                    repoPath = "/repo",
                    cwd = "/repo",
                    agentKind = "codex",
                    status = "needs_you",
                    pendingAction = BotPendingActionUi(
                        requestId = "act-1",
                        kind = "confirm",
                        title = "允许执行",
                        prompt = "确认在隔离工作树运行清理脚本",
                    ),
                ),
            )
        }
        compose.onNodeWithTag("orbis-bot-chat-blocking-dock").assertIsDisplayed()
        compose.onNodeWithText("+1").assertIsDisplayed()
        saveShot("android-05-blocking-priority")

        // Approve blocking item -> async decision card immediately resurfaces
        compose.onNodeWithText(L10n.tr("批准一次")).performClick()
        assertEquals("item:worker-1:approve_once:", events.last())
        compose.onNodeWithTag("orbis-bot-async-decision-card").assertIsDisplayed()

        // 7. Dismiss removes card without error
        compose.onNodeWithContentDescription(L10n.tr("暂不处理")).performClick()
        assertEquals("dec:dec-scope:dismiss::", events.last())
        compose.onNodeWithTag("orbis-bot-async-decision-card").assertDoesNotExist()
    }
}

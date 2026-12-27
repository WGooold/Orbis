// Orbis 测试用途（场景与判定见本文件断言）：
// - 方案 A 紧凑活动轨迹（单卡聚合、扁平一层时间轴、1-tap 抽屉直达与分段切换）及「完全不显示」模式（零孤儿思考卡）
package com.orbising.orbis

import android.content.Context
import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.CompositionLocalProvider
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
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ChatActivityTraceInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun makeSummary(id: String, name: String, input: String, durationMs: Long) = ToolSummary(
        tool = ToolIdentity(ToolAgent("host", "codex", "session"), id),
        toolName = name,
        phase = "finished",
        order = 0,
        durationMs = durationMs,
        exitCode = 0,
        inputSummary = ToolSummaryText(input, false, input.length.toLong()),
        resultSummary = ToolSummaryText("ok", false, 2),
        contents = listOf(
            ToolPart("arguments", "json", "readable", "whole-source"),
            ToolPart("output", "text", "readable", "range"),
        ),
    )

    @Test
    fun coalescesThinkingAndToolLoopsOpensDetailInOneTapAndHidesCleanly() {
        val base = ApplicationProvider.getApplicationContext<Context>()
        val app = IsolatedTestApplication(base, prefix = "compact-activity-trace")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("trace", model)
        AppLocalization.configure(app)
        AppLocalization.select(AppLanguage.Chinese)
        AppChatPreferences.configure(app)
        AppChatPreferences.setShowToolOutput(true)

        val readSummary = makeSummary("t-read", "read", "/repo/ios/Orbis/Presentation.swift", 420)
        val editSummary = makeSummary("t-edit", "edit", "/repo/android/MessagePresentation.kt", 680)
        val execSummary = makeSummary("t-exec", "bash", "swift test --filter UnifiedChatCardTests", 1300)

        val messages = listOf(
            ChatMessage("u1", "user", listOf(RemoteContent("text", "统一折叠工具调用并支持完全不显示")), 1000),
            ChatMessage("a1", "assistant", listOf(
                RemoteContent("thinking", "先核对双端 chatRows 的分组边界。\n再确认展开后不重复首行，且左侧引用竖线完整对齐多行思考文本。"),
                RemoteContent("text", "我先看现有界面与分组边界，再把思考和工具收进同一个胶囊。"),
                RemoteContent("tool_call", toolCallId = "t-read", toolName = "read", summary = readSummary),
            ), 1001),
            ChatMessage("a2", "assistant", listOf(
                RemoteContent("thinking", "同步修改 Android 分组与时间轴组件。"),
                RemoteContent("tool_call", toolCallId = "t-edit", toolName = "edit", summary = editSummary),
                RemoteContent("tool_call", toolCallId = "t-exec", toolName = "bash", summary = execSummary),
            ), 1002),
            ChatMessage("a3", "assistant", listOf(
                RemoteContent("thinking", "双端单测通过，整理最终结论。"),
                RemoteContent("text", "已完成统一活动轨迹改造，关闭开关时中间思考块也会一并隐藏。"),
            ), 1003),
        )

        val state = RemoteState(
            hostId = "host",
            hostName = "Workstation",
            e2eReady = true,
            connection = RelayConnection.ONLINE,
            selectedRuntimeId = "rt",
            runtimes = mapOf("rt" to RuntimeSummary("rt", "Orbis Mobile", "/repo", "idle", sessionId = "session", agentKind = "codex")),
            conversations = mapOf("rt" to RuntimeConversation(messages = messages, sourceReady = true)),
        )

        val opened = mutableListOf<Pair<String, String>>()
        try {
            compose.setContent {
                OrbisTheme {
                    AgentTheme(agentBrand("codex")) {
                        CompositionLocalProvider(
                            LocalToolContentAvailable provides true,
                            LocalToolDetailAction provides { _, sum, part ->
                                opened += (sum.tool?.toolCallId.orEmpty() to part)
                            },
                        ) {
                            ChatScreen(state, model, LazyListState())
                        }
                    }
                }
            }
            compose.waitForIdle()

            // 1. ADR-0136: 1 unified trace capsule + pure concluding prose in 1 single card; pre-tool commentary stays inside capsule until expanded.
            compose.onAllNodesWithTag("chat-tool-group").assertCountEquals(1)
            compose.onAllNodesWithText("思考过程", substring = true).assertCountEquals(0)
            compose.onNodeWithText("已完成 3 步操作", substring = true).assertIsDisplayed()
            compose.onNodeWithText("我先看现有界面与分组边界，再把思考和工具收进同一个胶囊。").assertDoesNotExist()
            compose.onNodeWithText("已完成统一活动轨迹改造，关闭开关时中间思考块也会一并隐藏。").assertIsDisplayed()
            capture("compact-trace-collapsed-android")

            // 2. Expand into flat 1-level semantic timeline (showing inline thinking + pre-tool commentary + semantic tool titles).
            compose.onNodeWithTag("chat-tool-group").performClick()
            compose.waitForIdle()
            compose.onNodeWithText("我先看现有界面与分组边界，再把思考和工具收进同一个胶囊。").assertIsDisplayed()
            compose.onNodeWithText("Presentation.swift", substring = true).assertIsDisplayed()
            compose.onNodeWithText("MessagePresentation.kt", substring = true).assertIsDisplayed()
            compose.onNodeWithText("先核对双端 chatRows 的分组边界。", substring = true).assertIsDisplayed()
            capture("compact-trace-expanded-android")

            // Expand inline thinking row to inspect expanded quote bar & text layout, then collapse back.
            compose.onNodeWithText("先核对双端 chatRows 的分组边界。", substring = true).performClick()
            compose.waitForIdle()
            capture("compact-trace-thinking-open-android")
            compose.onNodeWithText("收起").performClick()
            compose.waitForIdle()

            // 3. 1-tap on a timeline tool row invokes LocalToolDetailAction with preferred part ("output").
            compose.onNodeWithText("Presentation.swift", substring = true).performClick()
            compose.runOnIdle {
                assertEquals(listOf("t-read" to "output"), opened)
            }

            // 4. Turn off "显示工具调用输出" ("完全不显示") -> zero tool capsule AND zero orphan "思考过程" cards!
            compose.runOnIdle { AppChatPreferences.setShowToolOutput(false) }
            compose.waitForIdle()
            compose.onNodeWithTag("chat-tool-group").assertDoesNotExist()
            compose.onNodeWithText("已完成 3 步操作", substring = true).assertDoesNotExist()
            compose.onAllNodesWithText("先核对双端 chatRows 的分组边界。", substring = true).assertCountEquals(0)
            compose.onAllNodesWithText("思考过程", substring = true).assertCountEquals(0)
            compose.onNodeWithText("已完成统一活动轨迹改造，关闭开关时中间思考块也会一并隐藏。").assertIsDisplayed()
            capture("compact-trace-complete-hide-android")
        } finally {
            AppChatPreferences.setShowToolOutput(true)
            AppLocalization.select(AppLanguage.Chinese)
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    @Test
    fun toolDetailSheetSwitchesPartsInPlace() {
        val summary = makeSummary("t-exec", "bash", "swift test", 1350)
        val switched = mutableListOf<String>()
        var currentPart by mutableStateOf("output")
        compose.setContent {
            OrbisTheme(darkTheme = true) {
                Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).padding(16.dp)) {
                    ToolDetailSheet(
                        detail = ToolDetailView("rt", summary, currentPart, text = "content-$currentPart", contentFinal = true),
                        onClose = {},
                        onReadNext = {},
                        onRetry = {},
                        onClear = {},
                        onFollow = {},
                        onExport = {},
                        onSelectPart = { part ->
                            switched += part
                            currentPart = part
                        },
                    )
                }
            }
        }
        compose.onNodeWithText("content-output").assertIsDisplayed()
        compose.onNodeWithText("参数").performClick()
        compose.runOnIdle { assertEquals(listOf("arguments"), switched) }
        compose.onNodeWithText("content-arguments").assertIsDisplayed()
        capture("compact-trace-sheet-switcher-android")
    }

    private fun capture(name: String) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        compose.waitForIdle()
        val root = if (compose.onAllNodesWithTag("tool-detail-sheet").fetchSemanticsNodes().isEmpty()) compose.onRoot()
            else compose.onNodeWithTag("tool-detail-sheet")
        File(context.getExternalFilesDir(null), "$name.png").outputStream().use {
            root.captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }
}

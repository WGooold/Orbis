// Orbis 测试用途（场景与判定见本文件断言）：
// - 顶栏 / 输入 / 交互（S12、S17、V05、V08、V12、V17）
package com.orbising.orbis

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class CodexPermissionsInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    @Test fun commandAndScopeAreVisibleAndOnlyTheSelectedDecisionIsSubmitted() {
        val submissions = mutableListOf<String>()
        val submitted = mutableStateOf(false)
        val request = PendingInteraction(
            requestId = "approval", extensionId = "codex", kind = "select", title = "批准执行命令",
            description = "申请读取 D:/reports；工作目录 D:/repo",
            argumentSummary = "Get-Content D:/reports/result.txt", placeholder = null,
            options = listOf(InteractionOption("0", "允许一次"), InteractionOption("1", "本会话允许"), InteractionOption("2", "拒绝并继续")),
        )
        compose.setContent { OrbisTheme {
            InteractionPanel(request.copy(submitted = submitted.value), false,
                respondConfirm = { error("Wrong response") }, respondValue = { submissions.add(it); submitted.value = true },
                respondValues = { error("Wrong response") })
        } }
        compose.onNodeWithText("Get-Content D:/reports/result.txt").assertIsDisplayed()
        compose.onNodeWithText("申请读取 D:/reports；工作目录 D:/repo").assertIsDisplayed()
        compose.onNodeWithText("本会话允许").performScrollTo().performClick()
        compose.onNodeWithText("本会话允许").assertIsNotEnabled()
        compose.runOnIdle { assertEquals(listOf("1"), submissions) }
    }

    @Test fun permissionDetailsStayBehindInfoAndKeepHostFailureVerbatim() {
        compose.setContent { OrbisTheme { RuntimePermissionsStatus(RuntimePermissionManagement(
            summary = "Host 提供的权限异常摘要",
            details = "Windows 沙箱初始化失败，请在电脑端修复 Codex 沙箱设置后重试。",
            tone = "problem", settings = emptyList(),
        )) } }
        compose.onNodeWithContentDescription("当前会话权限").performClick()
        compose.onNodeWithText("当前会话权限").assertIsDisplayed()
        compose.onAllNodesWithText("Host 提供的权限异常摘要").onFirst().assertExists()
        compose.onNodeWithText("电脑端修复 Codex 沙箱设置", substring = true).assertDoesNotExist()
        compose.onNodeWithTag("permission-info").performClick()
        compose.onNodeWithText("电脑端修复 Codex 沙箱设置", substring = true).assertIsDisplayed()
        compose.onNodeWithText("知道了").performClick()
        compose.onNodeWithTag("session-control-sheet").assertIsDisplayed()
    }

    @Test fun freeTextQuestionCanBeAnsweredWithoutSelectingADummyOption() {
        val answers = mutableListOf<List<QuestionnaireAnswer>>()
        compose.setContent { OrbisTheme { QuestionnairePanel(
            PendingInteraction("free-text", "codex", "questionnaire", "需要回答", null, emptyList(), null,
                questions = listOf(QuestionnaireQuestion("q", "需要保存到哪个目录？", emptyList(), allowOther = true))),
            false, null, onSubmit = { answers.add(it) }, onCancel = {},
        ) } }
        val answer = hasTestTag("questionnaire-answer-q")
        compose.onNode(answer).performScrollTo()
        compose.onNodeWithText("填写回答").assertIsDisplayed()
        compose.onNode(hasSetTextAction() and (answer or hasAnyAncestor(answer)), useUnmergedTree = true)
            .assertIsDisplayed().performClick().performTextInput("D:/reports")
        compose.onNodeWithText("提交答案").performClick()
        compose.runOnIdle { assertEquals(listOf(QuestionnaireAnswer("q", emptyList(), "D:/reports")), answers.single()) }
    }
}

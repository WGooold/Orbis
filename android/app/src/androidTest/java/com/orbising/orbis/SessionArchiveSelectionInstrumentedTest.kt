// Orbis 测试用途（场景与判定见本文件断言）：
// - 目录（S15、S19、M06、M09、V17）
// - 独立归档开关（S47 / SC68）：位于筛选左侧，选中语义随列表切换，往返不改变按钮布局。
package com.orbising.orbis

import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class SessionArchiveSelectionInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    private fun session(id: String) = SessionCatalogEntry(
        sessionId = id, name = id, cwd = "/repo", agentKind = "codex", archived = false,
    )

    private fun state() = RemoteState(hostId = "host", e2eReady = true, homeSnapshot = emptyList(),
        sessions = listOf("one", "two", "three").associateWith(::session))

    private fun host(state: RemoteState) = HostSnapshot(
        HostPairing(state.hostId!!, "Test Host", "test-public", "test-root",
            relayUrl = "wss://relay.example", deviceId = "test-device", credential = "test-only"), state,
    )

    @Test fun longPressArchivesAndRestoresOnlyCheckedSessions() {
        var state by mutableStateOf(state())
        val opened = mutableListOf<String>()
        val archived = mutableListOf<Triple<String, String, Boolean>>()
        compose.setContent { OrbisTheme {
            SessionDrawer(state, listOf(host(state)), {}, {}, {},
                onOpenSession = { _, id -> opened += id }, onOpenHistory = { _, id -> opened += id },
                onNewSession = { _, _ -> },
                onSetArchived = { hostId, id, value ->
                    archived += Triple(hostId, id, value)
                    state = state.copy(sessions = state.sessions + (id to state.sessions.getValue(id).copy(archived = value)))
                })
        } }
        compose.onNodeWithContentDescription("会话操作").assertDoesNotExist()
        val archiveToggle = compose.onNodeWithTag("drawer-archive-toggle")
        archiveToggle.assertIsDisplayed().assertIsNotSelected()
        val toggleBounds = archiveToggle.fetchSemanticsNode().boundsInRoot
        val filterBounds = compose.onNodeWithContentDescription("筛选会话：全部").fetchSemanticsNode().boundsInRoot
        assertTrue(toggleBounds.right <= filterBounds.left)
        val originalBounds = compose.onNodeWithTag("drawer-session-one").fetchSemanticsNode().boundsInRoot
        compose.onNodeWithTag("drawer-session-one").performTouchInput { longClick() }
        compose.waitForIdle()
        assertEquals(originalBounds, compose.onNodeWithTag("drawer-session-one").fetchSemanticsNode().boundsInRoot)
        compose.onNodeWithText("已选择 1 项").assertIsDisplayed()
        compose.onNodeWithTag("drawer-session-two").performClick()
        compose.onNodeWithText("已选择 2 项").assertIsDisplayed()
        compose.onNodeWithTag("drawer-session-one").performClick()
        compose.onNodeWithText("已选择 1 项").assertIsDisplayed()
        compose.onNodeWithTag("drawer-session-one").performClick()
        compose.onNodeWithContentDescription("归档选中会话").performClick()
        compose.onNodeWithTag("drawer-session-one").assertDoesNotExist()
        compose.onNodeWithTag("drawer-session-two").assertDoesNotExist()
        compose.onNodeWithTag("drawer-session-three").assertIsDisplayed()
        compose.runOnIdle {
            assertTrue(opened.isEmpty())
            assertEquals(setOf(Triple("host", "one", true), Triple("host", "two", true)), archived.toSet())
        }
        compose.onNodeWithContentDescription("查看已归档会话").performClick()
        archiveToggle.assertIsSelected()
        assertEquals(toggleBounds, archiveToggle.fetchSemanticsNode().boundsInRoot)
        compose.onNodeWithTag("drawer-session-one").performTouchInput { longClick() }
        compose.onNodeWithTag("drawer-session-two").performClick()
        compose.onNodeWithContentDescription("恢复选中会话").performClick()
        compose.onNodeWithText("没有已归档的会话").assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(4, archived.size)
            assertTrue(state.sessions.values.all { it.archived == false })
        }
        compose.onNodeWithContentDescription("查看未归档会话").performClick()
        archiveToggle.assertIsNotSelected()
        compose.onNodeWithTag("drawer-session-one").assertIsDisplayed()
        compose.onNodeWithTag("drawer-session-two").assertIsDisplayed()
    }

    @Test fun busyPendingAndDisconnectedSelectionsCannotBeArchived() {
        var state by mutableStateOf(state().copy(runtimes = mapOf(
            "runtime" to RuntimeSummary("runtime", "one", "/repo", "working", sessionId = "one", agentKind = "codex"))))
        var requests = 0
        compose.setContent { OrbisTheme {
            SessionDrawer(state, listOf(host(state)), {}, {}, {}, { _, _ -> }, { _, _ -> }, { _, _ -> },
                onSetArchived = { _, _, _ -> requests++ })
        } }
        compose.onNodeWithTag("drawer-session-one").performTouchInput { longClick() }
        compose.onNodeWithTag("drawer-session-two").performClick()
        compose.onNodeWithContentDescription("归档选中会话").assertIsNotEnabled()
        compose.onNodeWithText("等待任务完成后归档").assertIsDisplayed()
        compose.runOnIdle { state = state.copy(runtimes = emptyMap()) }
        compose.onNodeWithContentDescription("归档选中会话").assertIsEnabled()
        compose.runOnIdle { state = state.copy(e2eReady = false) }
        compose.onNodeWithContentDescription("归档选中会话").assertIsNotEnabled()
        compose.runOnIdle { state = state.copy(e2eReady = true) }
        // ADR-0049 §6.4：归档写入后卡片立即离开当前列表、出现在已归档列表；未结算时那里的冲突入口（恢复）禁用（L9）。
        compose.runOnIdle { state = state.createArchive("request", "two", "codex", true, 0).first.ledgerWritten("request", 0) }
        compose.onNodeWithTag("drawer-session-two").assertDoesNotExist()
        compose.onNodeWithText("已选择 1 项").assertIsDisplayed()
        compose.onNodeWithContentDescription("退出多选").performClick()
        compose.onNodeWithContentDescription("查看已归档会话").performClick()
        compose.onNodeWithTag("drawer-session-two").performTouchInput { longClick() }
        compose.onNodeWithText("处理中…").assertIsDisplayed()
        compose.onNodeWithContentDescription("恢复选中会话").assertIsNotEnabled()
        // 明确拒绝：卡片回到原列表，已归档列表不再有它。
        compose.runOnIdle { state = state.copy(ledger = state.ledger.remove("request")) }
        compose.onNodeWithTag("drawer-session-two").assertDoesNotExist()
        compose.onNodeWithText("没有已归档的会话").assertIsDisplayed()
        compose.runOnIdle { assertEquals(0, requests) }
    }

    @Test fun selectionClearsOnBackSearchHostSwitchAndDrawerClose() {
        var state by mutableStateOf(state())
        var isOpen by mutableStateOf(true)
        var dispatcher: OnBackPressedDispatcher? = null
        compose.setContent {
            dispatcher = LocalOnBackPressedDispatcherOwner.current?.onBackPressedDispatcher
            OrbisTheme {
                SessionDrawer(state, listOf(host(state)), {}, {}, {}, { _, _ -> }, { _, _ -> }, { _, _ -> },
                    onSetArchived = { _, _, _ -> }, isOpen = isOpen)
            }
        }
        fun select() = compose.onNodeWithTag("drawer-session-one").performTouchInput { longClick() }
        fun assertCleared() = compose.onNodeWithContentDescription("退出多选").assertDoesNotExist()
        select()
        compose.onNodeWithContentDescription("退出多选").performClick()
        assertCleared()
        select()
        compose.runOnIdle { dispatcher!!.onBackPressed() }
        assertCleared()
        select()
        compose.onNode(hasSetTextAction()).performTextInput("one")
        assertCleared()
        compose.onNodeWithContentDescription("清除搜索").performClick()
        select()
        compose.runOnIdle { state = state.copy(hostId = "other-host") }
        assertCleared()
        select()
        compose.runOnIdle { isOpen = false }
        compose.runOnIdle { isOpen = true }
        assertCleared()
    }

    @Test fun agyDesktopArchiveGatedByFeatureNegotiationAndSupportsBatchArchiveRestore() {
        var state by mutableStateOf(
            RemoteState(
                hostId = "host",
                e2eReady = true,
                homeSnapshot = emptyList(),
                agyNegotiated = true,
                agyDesktopNegotiated = true,
                agyDesktopArchiveNegotiated = false,
                sessions = mapOf(
                    "agy:cli-1" to SessionCatalogEntry(
                        sessionId = "agy:cli-1",
                        name = "AGY CLI",
                        cwd = "/repo",
                        agentKind = "agy",
                        archived = false,
                    ),
                    "agy-desktop:desk-1" to SessionCatalogEntry(
                        sessionId = "agy-desktop:desk-1",
                        name = "AGY Desktop",
                        cwd = "/repo",
                        agentKind = "agyDesktop",
                        archived = false,
                    ),
                ),
            ),
        )
        val archivedCalls = mutableListOf<Triple<String, String, Boolean>>()
        compose.setContent {
            OrbisTheme {
                SessionDrawer(
                    state,
                    listOf(host(state)),
                    {},
                    {},
                    {},
                    onOpenSession = { _, _ -> },
                    onOpenHistory = { _, _ -> },
                    onNewSession = { _, _ -> },
                    onSetArchived = { hostId, id, value ->
                        archivedCalls += Triple(hostId, id, value)
                        state = state.copy(
                            sessions = state.sessions + (id to state.sessions.getValue(id).copy(archived = value)),
                        )
                    },
                )
            }
        }

        // Legacy v0.1.36 Host without `agent.agyDesktop.archive`: agyDesktop row shows "不支持归档".
        compose.onNodeWithTag("drawer-session-agy-desktop:desk-1").performTouchInput { longClick() }
        compose.onAllNodesWithText("不支持归档").onFirst().assertIsDisplayed()
        compose.onNodeWithContentDescription("归档选中会话").assertIsNotEnabled()

        // Upgraded Host negotiating `agent.agyDesktop.archive`: agyDesktop archiving becomes enabled immediately.
        compose.runOnIdle { state = state.copy(agyDesktopArchiveNegotiated = true) }
        compose.onNodeWithContentDescription("归档选中会话").assertIsEnabled()

        // Selecting an `agy` CLI row alongside `agyDesktop` still blocks batch archive.
        compose.onNodeWithTag("drawer-session-agy:cli-1").performClick()
        compose.onAllNodesWithText("不支持归档").onFirst().assertIsDisplayed()
        compose.onNodeWithContentDescription("归档选中会话").assertIsNotEnabled()

        // Unselect `agy` CLI row -> archive `agyDesktop` -> switch to Archived -> restore `agyDesktop`.
        compose.onNodeWithTag("drawer-session-agy:cli-1").performClick()
        compose.onNodeWithContentDescription("归档选中会话").assertIsEnabled().performClick()
        compose.onNodeWithTag("drawer-session-agy-desktop:desk-1").assertDoesNotExist()
        compose.onNodeWithTag("drawer-session-agy:cli-1").assertIsDisplayed()

        compose.onNodeWithContentDescription("查看已归档会话").performClick()
        compose.waitUntil(3_000) {
            compose.onAllNodesWithTag("drawer-session-agy-desktop:desk-1").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithTag("drawer-session-agy-desktop:desk-1").assertIsDisplayed().performTouchInput { longClick() }
        compose.onNodeWithContentDescription("恢复选中会话").assertIsEnabled().performClick()
        compose.waitUntil(3_000) {
            compose.onAllNodesWithText("没有已归档的会话").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("没有已归档的会话").assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(
                listOf(
                    Triple("host", "agy-desktop:desk-1", true),
                    Triple("host", "agy-desktop:desk-1", false),
                ),
                archivedCalls,
            )
        }
    }
}

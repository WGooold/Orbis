// Orbis 测试用途（场景与判定见本文件断言）：
// - MOT-14 / SC36（MOT-14、SC36、R48、M22、V21）
// - 目录（S15、S19、M06、M09、V17）
package com.orbising.orbis

import android.graphics.Bitmap
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class SessionProviderFilterInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    @Test fun submenuDefaultsToCurrentProviderSupportsSearchArchiveAndSwitching() {
        val entries = listOf(
            session("Custom session", "custom"), session("Other session", "openai"),
            session("Unknown session", null), session("Archived session", "custom", archived = true),
            session("Pi session", null, agent = "pi"),
        )
        val state = mutableStateOf(RemoteState(hostId = "paired-host", hostName = "Desktop",
            sessions = entries.associateBy { it.sessionId }, currentProviders = mapOf("codex" to "custom"),
        ))
        val opened = mutableListOf<String>()
        compose.setContent { OrbisTheme {
            SessionDrawer(
                state = state.value, hosts = hostFor(state.value),
                onSelectHost = {}, onUnpairHost = {}, onAddHost = {},
                onOpenSession = { _, sessionId -> opened.add(sessionId) },
                onOpenHistory = { _, _ -> }, onNewSession = { _, _ -> }, onSetArchived = { _, _, _ -> },
            )
        } }
        openFilter()
        compose.onNodeWithContentDescription("Codex 终端：按 provider 筛选").performClick()
        compose.onNodeWithText("custom（当前使用）").assertIsDisplayed()
        compose.onNodeWithContentDescription("当前 provider 筛选").assertExists()
        compose.onNodeWithText("Codex 终端，provider").assertIsDisplayed()
        capture("provider-menu")
        compose.onNodeWithText("custom（当前使用）").performClick()
        compose.onNodeWithText("Custom session").assertIsDisplayed()
        compose.onNodeWithText("Other session").assertDoesNotExist()
        compose.onNodeWithText("Pi session").assertDoesNotExist()
        capture("current-provider")

        openFilter()
        compose.onNodeWithContentDescription("Codex 终端：按 provider 筛选").performClick()
        compose.onNodeWithText("openai").performClick()
        compose.onNodeWithText("Other session").assertIsDisplayed().performClick()
        compose.onNodeWithText("需要切换 provider").assertIsDisplayed()
        compose.onNodeWithText("此会话属于 openai，当前使用 custom", substring = true).assertIsDisplayed()
        assertEquals(emptyList<String>(), opened)
        capture("provider-mismatch")
        compose.onNodeWithText("知道了").performClick()
        openFilter()
        compose.onNodeWithContentDescription("Codex 终端：按 provider 筛选").performClick()
        compose.onNodeWithText("全部 provider").performClick()
        compose.onNodeWithText("Custom session").assertIsDisplayed()
        compose.onNodeWithText("Other session").assertIsDisplayed()
        compose.onNodeWithText("Unknown session").assertIsDisplayed()
        compose.onNodeWithText("Pi session").assertDoesNotExist()

        openFilter()
        compose.onNodeWithContentDescription("Codex 终端：按 provider 筛选").performClick()
        compose.onNodeWithText("custom（当前使用）").performClick()
        compose.runOnIdle { state.value = state.value.copy(currentProviders = mapOf("codex" to "openai")) }
        compose.onNodeWithText("Other session").assertIsDisplayed()
        compose.onNodeWithText("Custom session").assertDoesNotExist()
        compose.onNodeWithText("Codex 终端，openai（当前使用）").assertIsDisplayed()
        compose.onNode(hasSetTextAction()).performTextInput("no-match")
        compose.onNodeWithText("没有找到匹配的目录或会话").assertIsDisplayed()
        compose.onNodeWithContentDescription("清除搜索").performClick()
        compose.onNodeWithText("Other session").assertIsDisplayed()
        compose.runOnIdle { state.value = state.value.copy(currentProviders = mapOf("codex" to "custom")) }
        compose.onNodeWithContentDescription("查看已归档会话").performClick()
        compose.onNodeWithText("Archived session").assertIsDisplayed()
        compose.onNodeWithText("Custom session").assertDoesNotExist()
        capture("archive-toggle-selected")
        compose.onNodeWithContentDescription("查看未归档会话").performClick()
        compose.onNodeWithText("Custom session").assertIsDisplayed()
        capture("archive-toggle-unselected")
    }

    @Test fun missingConfigurationNeverClaimsUnknownSessionsAreCurrent() {
        val state = mutableStateOf(RemoteState(hostId = "paired-host", hostName = "Desktop", sessions = listOf(session("Unknown session", null)).associateBy { it.sessionId }))
        compose.setContent { OrbisTheme {
            SessionDrawer(
                state = state.value, hosts = hostFor(state.value),
                onSelectHost = {}, onUnpairHost = {}, onAddHost = {},
                onOpenSession = { _, _ -> }, onOpenHistory = { _, _ -> },
                onNewSession = { _, _ -> }, onSetArchived = { _, _, _ -> },
            )
        } }
        openFilter()
        compose.onNodeWithContentDescription("Codex 终端：按 provider 筛选").performClick()
        compose.onNodeWithText("当前 provider（尚未获取）").performClick()
        compose.onNodeWithText("尚未获取当前 provider").assertIsDisplayed()
        compose.onNodeWithText("Unknown session").assertDoesNotExist()
        openFilter()
        compose.onNodeWithContentDescription("Codex 终端：按 provider 筛选").performClick()
        compose.onNodeWithText("未知 provider").performClick()
        compose.onNodeWithText("Unknown session").assertIsDisplayed()
    }

    @Test fun desktopProviderFilterUsesDesktopDefaultsAndKeepsTerminalOwnershipSeparate() {
        var providerReads = 0
        val entries = listOf(session("Desktop current", "custom", agent = "codexDesktop"),
            session("Desktop other", "openai", agent = "codexDesktop"),
            session("Desktop unknown", null, agent = "codexDesktop"),
            session("Terminal session", "terminal", agent = "codex"))
        val state = mutableStateOf(RemoteState(hostId = "paired-host", hostName = "Desktop",
            sessions = entries.associateBy { it.sessionId }, currentProviders = mapOf("codex" to "terminal", "codexDesktop" to "custom")))
        compose.setContent { OrbisTheme {
            SessionDrawer(state = state.value, hosts = hostFor(state.value), onSelectHost = {}, onUnpairHost = {}, onAddHost = {},
                onOpenSession = { _, _ -> }, onOpenHistory = { _, _ -> }, onNewSession = { _, _ -> }, onSetArchived = { _, _, _ -> },
                onRequestProviders = { providerReads++ })
        } }
        openFilter()
        compose.onNodeWithContentDescription("Codex Desktop：按 provider 筛选").performClick()
        compose.onNodeWithText("Codex Desktop，provider").assertIsDisplayed()
        compose.onNodeWithText("custom（当前使用）").assertIsDisplayed()
        compose.runOnIdle { assertEquals(1, providerReads) }
        compose.onNodeWithText("terminal", useUnmergedTree = true).assertDoesNotExist()
        capture("desktop-provider-menu")
        compose.onNodeWithText("custom（当前使用）").performClick()
        compose.onNodeWithText("Desktop current").assertIsDisplayed()
        compose.onNodeWithText("Desktop other").assertDoesNotExist()
        compose.onNodeWithText("Terminal session").assertDoesNotExist()
        compose.onNodeWithText("Codex Desktop，custom（当前使用）").assertIsDisplayed()
        capture("desktop-current-provider")

        openFilter()
        compose.onNodeWithContentDescription("Codex Desktop：按 provider 筛选").performClick()
        compose.onNodeWithText("全部 provider").performClick()
        compose.onNodeWithText("Desktop current").assertIsDisplayed()
        compose.onNodeWithText("Desktop other").assertIsDisplayed()
        compose.onNodeWithText("Desktop unknown").assertIsDisplayed()
        compose.onNodeWithText("Terminal session").assertDoesNotExist()

        openFilter()
        compose.onNodeWithContentDescription("Codex Desktop：按 provider 筛选").performClick()
        compose.onNodeWithText("custom（当前使用）").performClick()
        compose.runOnIdle { state.value = state.value.copy(currentProviders = mapOf("codex" to "terminal", "codexDesktop" to "openai")) }
        compose.onNodeWithText("Desktop other").assertIsDisplayed()
        compose.onNodeWithText("Desktop current").assertDoesNotExist()
        openFilter()
        compose.onNodeWithContentDescription("Codex 终端：按 provider 筛选").performClick()
        compose.onNodeWithText("terminal（当前使用）").performClick()
        compose.onNodeWithText("Terminal session").assertIsDisplayed()
        compose.onNodeWithText("Desktop other").assertDoesNotExist()
    }

    private fun openFilter() = compose.onNode(hasContentDescription("筛选会话：", substring = true)).performClick()

    private fun session(name: String, provider: String?, archived: Boolean = false, agent: String = "codex") = SessionCatalogEntry(
        sessionId = name, name = name, cwd = "D:/project", hostname = "Desktop", agentKind = agent,
        modelProvider = provider, archived = archived,
    )

/** Drawer 现在按「已配对电脑 + 各自状态」渲染；夹具只描述这一台。 */
    private fun hostFor(state: RemoteState) = listOf(HostSnapshot(
        HostPairing(hostId = state.hostId ?: "host-1", hostName = state.hostName, hostPub = "pub", pskRoot = "psk",
            relayUrl = "wss://relay.example.com", deviceId = "device-1", credential = "credential"),
        state,
    ))

    private fun capture(name: String) {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val folder = File(instrumentation.targetContext.getExternalFilesDir(null), "provider-filter").apply { mkdirs() }
        val bitmap = compose.onAllNodes(isRoot()).onLast().captureToImage().asAndroidBitmap()
        File(folder, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}

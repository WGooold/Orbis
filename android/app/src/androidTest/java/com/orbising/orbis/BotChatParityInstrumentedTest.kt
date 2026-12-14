package com.orbising.orbis

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import org.junit.Rule
import org.junit.Test

/** Local transcript only: never pair with a Host, activate a runtime or send a command. */
class BotChatParityInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    @Test fun previewOnlyTheLocalAttachmentAndKeepRemoveSeparate() {
        val context = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().targetContext
        val dir = java.io.File(context.filesDir, "Download").apply { mkdirs() }
        val file = java.io.File.createTempFile("parity-", ".txt", dir)
        try {
            file.writeText("local-preview-only")
            val uri = androidx.core.content.FileProvider.getUriForFile(context, "${context.packageName}.downloaded-files", file)
            val (digest, size) = ArtifactUploadStore.digestOf(context.contentResolver, uri)
            val page = ChatPresentationIdentity("fixture", "orbis-bot", "s", 0)
            val upload = UploadTask("my-file", page.runtime, page.host, uri.toString(), file.name, size, digest, "/fixture")
            org.junit.Assert.assertNull(upload.previewFormat(page.copy(host = "different")))
            org.junit.Assert.assertNull(upload.previewFormat(page.copy(runtime = "worker")))
            org.junit.Assert.assertNull(upload.copy(sourceUri = "file:///forbidden").previewFormat(page))
            org.junit.Assert.assertNull(upload.copy(displayName = "not-supported.bin").previewFormat(page))
            org.junit.Assert.assertNull(upload.copy(size = Long.MAX_VALUE).previewFormat(page))
            val tasks = mutableStateOf(listOf(upload))
            compose.setContent {
                OrbisTheme {
                    AttachmentReaderHost(page, tasks.value) { open ->
                        AttachmentChips(tasks.value, page, open) { tasks.value = emptyList() }
                    }
                }
            }
            compose.onNodeWithTag("attachment-preview-my-file").performClick()
            compose.waitUntil(8_000) { compose.onAllNodesWithText("local-preview-only").fetchSemanticsNodes().isNotEmpty() }
            compose.onNodeWithText("local-preview-only").assertIsDisplayed()
            compose.onNodeWithTag("download-open-with").assertDoesNotExist()
            compose.onNodeWithTag("download-share").assertDoesNotExist()
            compose.onNodeWithContentDescription(L10n.tr("返回")).performClick()
            compose.onNodeWithContentDescription(L10n.tr("移除附件")).performClick()
            compose.onNodeWithTag("attachment-preview-my-file").assertDoesNotExist()
        } finally {
            file.delete()
        }
    }

    @Test fun openingDraftMovesOnceWithoutMixingHostsOrBots() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "bot-draft")
        try {
            val store = DraftStore(app)
            val device = DeviceCredential("wss://relay.invalid", "dev-a", "fixture")
            val runtime = RuntimeSummary("orbis-bot:alpha", "Alpha", "/alpha", "idle", "s-alpha")
            store.saveOpening(device, "alpha", "new draft")
            store.saveOpening(device, "beta", "separate")
            store.save(device, runtime, "existing")
            val reopened = DraftStore(app)
            org.junit.Assert.assertEquals("", reopened.opening(device.copy(deviceId = "dev-b"), "alpha"))
            org.junit.Assert.assertEquals("existing\n\nnew draft", reopened.adoptOpening(device, "alpha", runtime))
            org.junit.Assert.assertNull(reopened.adoptOpening(device, "alpha", runtime))
            org.junit.Assert.assertEquals("separate", reopened.opening(device, "beta"))
            org.junit.Assert.assertEquals("existing\n\nnew draft", reopened.load(device, runtime))
        } finally {
            app.dispose()
        }
    }

    @Test fun coldHostKeepsDownloadsAndDraftSeparateFromLiveActions() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "bot-cold")
        val owner = ViewModelStore()
        // The isolated fixture never negotiates a Host connection or creates a runtime.
        val server = okhttp3.mockwebserver.MockWebServer()
        server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(503))
        server.start()
        HostPairingStore(app).add(HostPairing("fixture", "Desktop", "pub", Crypto.toBase64Url(ByteArray(32)),
            relayUrl = "ws://127.0.0.1:${server.port}", deviceId = "local", credential = "fixture"))
        val model = RemoteViewModel(app)
        owner.put("bot-cold", model)
        val state = mutableStateOf(RemoteState(hostId = "fixture", supportsHostBot = true, botError = "offline"))
        var downloads = 0
        try {
            compose.setContent {
                OrbisTheme {
                    OrbisBotWorkspaceScreen(state.value, model, null, onOpenBotSettings = {},
                        onOpenDownloads = { downloads++ }, onOpenWorkerItem = {})
                }
            }
            val input = compose.onNodeWithTag("orbis-bot-cold-input")
            val menu = compose.onNodeWithTag("bot-session-actions")
            input.performTextInput("cold draft")
            compose.onNodeWithTag("orbis-bot-cold-send").assertIsNotEnabled()
            menu.assertIsDisplayed().performClick()
            compose.onNodeWithText(L10n.tr("会话历史")).assertDoesNotExist()
            compose.onNodeWithTag("chat-downloads").assertIsDisplayed().performClick()
            compose.runOnIdle {
                org.junit.Assert.assertEquals(1, downloads)
                model.selectHostBot("other")
                state.value = state.value.copy(botError = "other offline")
            }
            input.assert(!hasText("cold draft"))
            input.performTextInput("other draft")
            compose.runOnIdle {
                model.selectHostBot("default")
                state.value = state.value.copy(botError = "offline")
            }
            input.assertTextContains("cold draft")
            compose.runOnIdle { state.value = state.value.copy(hostId = null) }
            menu.assertIsDisplayed().performClick()
            compose.onNodeWithTag("chat-downloads").assertDoesNotExist()
        } finally {
            compose.runOnIdle { owner.clear() }
            server.shutdown()
            app.dispose()
        }
    }

    @Test fun embeddedBotCanSearchLocateOpenDownloadsAndKeepDraft() {
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "bot-parity")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("bot-parity", model)
        val rid = "orbis-bot:alpha"
        val runtime = RuntimeSummary(rid, "Alpha", "/project", "idle", rid, botRole = "foreman", agentKind = "pi")
        val messages = (1..36).map { index ->
            ChatMessage("row-$index", if (index % 2 == 1) "user" else "assistant",
                listOf(RemoteContent("text", if (index == 3) "needle-here" else "Entry $index")), index.toLong())
        }
        val state = mutableStateOf(RemoteState(hostId = "fixture", selectedRuntimeId = rid, e2eReady = true,
            connection = RelayConnection.ONLINE, supportsHostBot = true,
            botSnapshot = HostBotSnapshotUi(botId = "alpha", name = "Alpha", enabled = true, runtimeId = rid, sessionId = rid),
            runtimes = mapOf(rid to runtime), conversations = mapOf(rid to RuntimeConversation(messages = messages,
                hasLiveSnapshot = true, sourceEpoch = "epoch", sourceSeq = 1))))
        fun waitFor(matcher: SemanticsMatcher) = compose.waitUntil(10_000) {
            compose.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()
        }
        try {
            compose.setContent {
                OrbisTheme {
                    OrbisBotWorkspaceScreen(state.value, model, runtime, onOpenBotSettings = {},
                        onOpenDownloads = {}, onOpenWorkerItem = {})
                }
            }
            waitFor(hasText("Entry 36"))
            compose.onNodeWithContentDescription(L10n.tr("添加附件")).performClick()
            compose.onNodeWithText(L10n.tr("文件")).assertIsDisplayed()
            compose.onNodeWithText(L10n.tr("照片")).assertIsDisplayed()
            androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK)
            compose.onNode(hasSetTextAction()).performTextInput("my draft")
            compose.onNodeWithTag("bot-session-actions").performClick()
            compose.onNodeWithText(L10n.tr("刷新会话")).assertIsDisplayed()
            compose.onNodeWithText(L10n.tr("历史与分支")).assertDoesNotExist()
            compose.onNodeWithText(L10n.tr("会话历史")).performClick()
            waitFor(hasTestTag("transcript-search"))
            compose.onNodeWithTag("transcript-search").performTextInput("NEEDLE")
            waitFor(hasTestTag("transcript-hit-row-3"))
            compose.onNodeWithTag("transcript-hit-row-3").performClick()
            waitFor(hasText("needle-here"))
            compose.onNodeWithText("needle-here").assertIsDisplayed().performTouchInput { longClick() }
            compose.onNodeWithText(L10n.tr("复制消息")).assertIsDisplayed()
            compose.onNodeWithText(L10n.tr("选择文字")).performClick()
            compose.onNodeWithTag("message-selection-text").assertTextContains("needle-here")
            compose.onNodeWithText(L10n.tr("关闭文字选择")).performClick()
            compose.onNode(hasSetTextAction()).assertTextContains("my draft")
            compose.onNodeWithTag("bot-session-actions").performClick()
            compose.onNodeWithText(L10n.tr("打开下载")).performClick()
            compose.onNodeWithText(L10n.tr("下载")).assertIsDisplayed()
            compose.onNodeWithContentDescription(L10n.tr("返回")).performClick()
            compose.onNode(hasSetTextAction()).assertTextContains("my draft")
            compose.runOnIdle { state.value = state.value.copy(selectedRuntimeId = "worker") }
            compose.onNodeWithContentDescription(L10n.tr("发送")).assertIsNotEnabled()
            compose.onNodeWithTag("orbis-bot-workbench-entry").assertIsDisplayed()
        } finally {
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }
}

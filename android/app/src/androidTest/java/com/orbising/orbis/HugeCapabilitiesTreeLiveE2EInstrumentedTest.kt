// Orbis 实机/模拟器端到端回归：超长会话 (>4.6 MB /tree capabilities) 裁剪、TUI 早期通知核对与断线重连防死循环验证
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
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HugeCapabilitiesTreeLiveE2EInstrumentedTest {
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
        val directory = File(context.getExternalFilesDir(null), "huge-tree-live-shots").apply { mkdirs() }
        File(directory, "$name.png").outputStream().use {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    @Test
    fun codexTuiResume18kEntriesAndPi20kTreeStayOnlinePageHistoryTreeAndRecoverAcrossRelayDrop() {
        val arguments = InstrumentationRegistry.getArguments()
        val raw = arguments.getString("hugeTreePairingPayloadBase64")?.let { encoded ->
            runCatching {
                String(Base64.decode(encoded, Base64.URL_SAFE or Base64.NO_WRAP))
            }.getOrNull()
        }
        assumeTrue("Requires hugeTreePairingPayloadBase64 from live HugeCapabilitiesTree HostService rig", !raw.isNullOrBlank())

        val controlPort = arguments.getString("hugeTreeControlPort")?.toIntOrNull()
        val payload = Json.parseToJsonElement(raw!!).jsonObject
        val initialRelayUrl = payload.getValue("relayUrl").jsonPrimitive.content
        val relayPort = java.net.URI(initialRelayUrl).port
        val code = payload.getValue("code").jsonPrimitive.content
        val hostId = payload.getValue("hostId").jsonPrimitive.content

        val httpClient = OkHttpClient()
        var verifiedHost: String? = null
        for (hostCandidate in listOf("10.0.2.2", "127.0.0.1")) {
            val attempt = runCatching {
                httpClient.newCall(Request.Builder().url("http://$hostCandidate:$relayPort/").get().build()).execute().use { it.code }
            }
            if (attempt.isSuccess) {
                verifiedHost = hostCandidate
                break
            }
        }
        checkNotNull(verifiedHost) { "Relay unreachable from emulator on port $relayPort" }
        val verifiedRelayUrl = "ws://$verifiedHost:$relayPort"
        val finalRaw = buildJsonObject {
            for ((k, v) in payload) {
                if (k == "relayUrl") put(k, JsonPrimitive(verifiedRelayUrl)) else put(k, v)
            }
        }.toString()

        val hugeCodexThreadId = "01a20d29-7277-7dc2-8d98-03c7b241ab84"
        val hugeCodexRuntimeId = "codex:$hugeCodexThreadId"
        val hugePiRuntimeId = "pi-huge-tree"

        val base = ApplicationProvider.getApplicationContext<Context>()
        val app = IsolatedTestApplication(base, prefix = "hugetree-live")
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
                owner.put("hugetree-live", model)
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
                        }
                    }
                }
            }
            compose.waitForIdle()

            // 1. Pair over real E2EE WebSocket while initial Codex TUI thread + huge Pi session are online
            compose.runOnIdle { model.pair(verifiedRelayUrl, code, finalRaw) }
            waitCondition(
                45_000,
                { "Expected E2EE ready + initial Codex & Pi sessions (e2e=${model.state.value.e2eReady}, rts=${model.state.value.runtimes.keys})" },
            ) {
                model.pairingError.value == null &&
                    model.state.value.e2eReady &&
                    model.state.value.hostId == hostId &&
                    hugePiRuntimeId in model.state.value.runtimes.keys
            }
            assertNull(model.pairingError.value)

            // 2. Trigger live Codex TUI `/resume` onto the 4,500-turn (~18,000-entry, >4.64 MB raw /tree) session!
            if (controlPort != null) {
                httpClient.newCall(
                    Request.Builder()
                        .url("http://$verifiedHost:$controlPort/resume-huge-codex")
                        .post("{}".toRequestBody("application/json".toMediaType()))
                        .build(),
                ).execute().use { resp ->
                    assertEquals("Expected /resume-huge-codex HTTP 200", 200, resp.code)
                }
            }

            waitCondition(
                30_000,
                { "Expected resumed 18k-entry Codex session online without E2EE reset (e2e=${model.state.value.e2eReady}, rts=${model.state.value.runtimes.keys})" },
            ) {
                model.state.value.e2eReady &&
                    model.state.value.connection == RelayConnection.ONLINE &&
                    hugeCodexRuntimeId in model.state.value.runtimes.keys
            }
            capture("01-home-after-codex-resume-18k-online")

            // 3. Open the 18,000-entry Codex session: verify chat loads, early TUI notification is confirmed, and E2EE stays ONLINE
            compose.runOnIdle { model.openRuntime(hostId, hugeCodexRuntimeId) }
            waitCondition(
                25_000,
                { "Expected 18k-entry Codex chat tail turn #4499 & confirmed turn.failed notification (msgs=${model.state.value.conversations[hugeCodexRuntimeId]?.messages?.size}, notices=${model.state.value.notificationProjections[hugeCodexRuntimeId]})" },
            ) {
                val conv = model.state.value.conversations[hugeCodexRuntimeId]
                val texts = conv?.messages.orEmpty().flatMap { it.content }.mapNotNull { it.text }
                val noticeProj = model.state.value.notificationProjections[hugeCodexRuntimeId]
                model.state.value.e2eReady &&
                    texts.any { "第 4499 轮回复摘要与下一步操作结论" in it } &&
                    noticeProj?.verification == "confirmed" &&
                    noticeProj.items.any { "previous provider timeout" in it.message }
            }
            capture("02-codex-18k-chat-and-verified-notice")

            // 4. Tap top-bar "历史与分支" -> pages all 1,000 bounded /tree entries over agent.menu.options.read -> shows "部分历史未加载"
            compose.onAllNodesWithContentDescription("历史与分支").onFirst().performSemanticsAction(SemanticsActions.OnClick)
            waitCondition(
                25_000,
                {
                    val opts = model.state.value.capabilities[hugeCodexRuntimeId]?.commands
                        ?.firstOrNull { it.name == "tree" }?.argument?.options
                    "Expected 1,000 paged /tree options + olderUnread banner (loaded=${opts?.size}, err=${model.state.value.menuOptionErrors})"
                },
            ) {
                val opts = model.state.value.capabilities[hugeCodexRuntimeId]?.commands
                    ?.firstOrNull { it.name == "tree" }?.argument?.options
                opts != null &&
                    opts.size == 1_000 &&
                    opts.first().tree?.parentId != null &&
                    opts.last().value == "a-4499" &&
                    compose.onAllNodesWithText("部分历史未加载", substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
            capture("03-codex-18k-history-tree-older-unread")

            // Return to Chat
            compose.onAllNodesWithContentDescription("返回聊天").onFirst().performSemanticsAction(SemanticsActions.OnClick)
            compose.waitForIdle()

            // 5. Drop live Relay device WebSocket while viewing the 18k Codex session -> verify clean E2EE rehandshake without ctl queue overflow loop!
            if (controlPort != null) {
                val respBody = httpClient.newCall(
                    Request.Builder()
                        .url("http://$verifiedHost:$controlPort/drop-device-sockets")
                        .post("{}".toRequestBody("application/json".toMediaType()))
                        .build(),
                ).execute().use { resp ->
                    assertEquals("Expected /drop-device-sockets HTTP 200", 200, resp.code)
                    resp.body?.string().orEmpty()
                }
                assertTrue("Expected at least 1 dropped device socket: $respBody", respBody.contains("\"dropped\":"))

                waitCondition(
                    30_000,
                    { "Expected E2EE automatic rehandshake after Relay drop (conn=${model.state.value.connection}, e2e=${model.state.value.e2eReady})" },
                ) {
                    model.state.value.connection == RelayConnection.ONLINE &&
                        model.state.value.e2eReady &&
                        hugeCodexRuntimeId in model.state.value.runtimes.keys
                }
            }
            capture("04-codex-18k-after-relay-drop-reconnected")

            // 6. Switch to the 20,000-option (>5.2 MB raw) Pi session and open its bounded HistoryTreePage
            compose.runOnIdle { model.openRuntime(hostId, hugePiRuntimeId) }
            waitCondition(
                20_000,
                { "Expected Pi session chat transcript settled (selected=${model.state.value.selectedRuntimeId})" },
            ) {
                val conv = model.state.value.conversations[hugePiRuntimeId]
                val texts = conv?.messages.orEmpty().flatMap { it.content }.mapNotNull { it.text }
                model.state.value.selectedRuntimeId == hugePiRuntimeId &&
                    model.state.value.e2eReady &&
                    texts.any { "Pi 20000 节点菜单已稳定裁剪并在线" in it } &&
                    compose.onAllNodesWithContentDescription("历史与分支").fetchSemanticsNodes().size == 1
            }
            compose.onAllNodesWithContentDescription("历史与分支").onFirst().performSemanticsAction(SemanticsActions.OnClick)
            waitCondition(
                25_000,
                {
                    val opts = model.state.value.capabilities[hugePiRuntimeId]?.commands
                        ?.firstOrNull { it.name == "tree" }?.argument?.options
                    "Expected bounded Pi /tree options paged + olderUnread banner (loaded=${opts?.size}, err=${model.state.value.menuOptionErrors})"
                },
            ) {
                val opts = model.state.value.capabilities[hugePiRuntimeId]?.commands
                    ?.firstOrNull { it.name == "tree" }?.argument?.options
                opts != null &&
                    opts.size in 500..2_000 &&
                    opts.first().tree?.parentId != null &&
                    opts.last().value == "pi-entry-19999" &&
                    compose.onAllNodesWithText("部分历史未加载", substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
            }
            capture("05-pi-20k-history-tree-bounded")
        } finally {
            AppChatPreferences.setShowToolOutput(true)
            AppLocalization.select(AppLanguage.Chinese)
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }
}

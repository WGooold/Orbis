package com.orbising.orbis

import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.pdf.PdfDocument
import android.os.SystemClock
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.Density
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File

class SharedWorkspaceInstrumentedTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private data class WorkspaceFixtureData(
        val roots: List<SharedWorkspaceRootUi>,
        val entriesByRootAndRel: Map<Pair<String, String>, List<SharedWorkspaceEntryUi>>,
        val filesByRootAndRel: Map<Pair<String, String>, SharedWorkspaceFileContentUi>,
        val thumbnails: Map<String, androidx.compose.ui.graphics.ImageBitmap>,
    )

    private fun buildFixtureData(): WorkspaceFixtureData {
        val now = System.currentTimeMillis()

        // 1. Real 480x320 PNG card rendered with Android Canvas
        val pngBytes = run {
            val bmp = Bitmap.createBitmap(480, 320, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            canvas.drawColor(android.graphics.Color.rgb(28, 32, 40))

            val cardPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(40, 46, 58)
            }
            canvas.drawRoundRect(RectF(28f, 28f, 452f, 292f), 28f, 28f, cardPaint)

            val accentPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(72, 168, 128)
            }
            canvas.drawRoundRect(RectF(56f, 58f, 226f, 90f), 16f, 16f, accentPaint)

            val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(154, 166, 186)
            }
            canvas.drawRoundRect(RectF(56f, 118f, 412f, 138f), 10f, 10f, barPaint)
            canvas.drawRoundRect(RectF(56f, 154f, 360f, 174f), 10f, 10f, barPaint)

            val tilePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(52, 60, 76)
            }
            canvas.drawRoundRect(RectF(56f, 200f, 224f, 266f), 16f, 16f, tilePaint)
            canvas.drawRoundRect(RectF(248f, 200f, 416f, 266f), 16f, 16f, tilePaint)

            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            bmp.recycle()
            out.toByteArray()
        }
        val pngB64 = Base64.encodeToString(pngBytes, Base64.NO_WRAP)

        // 2. Real 2-page PDF rendered via Android PdfDocument
        val pdfBytes = run {
            val doc = PdfDocument()
            for (pageNum in 1..2) {
                val info = PdfDocument.PageInfo.Builder(595, 420, pageNum).create()
                val page = doc.startPage(info)
                val c = page.canvas
                c.drawColor(android.graphics.Color.WHITE)

                val headerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = android.graphics.Color.rgb(24, 30, 42)
                    textSize = 26f
                    isFakeBoldText = true
                }
                c.drawText("Orbis Shared Workspace Report - Page $pageNum", 42f, 68f, headerPaint)

                val accentBar = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = android.graphics.Color.rgb(46, 146, 106)
                }
                c.drawRoundRect(RectF(42f, 88f, 553f, 96f), 4f, 4f, accentBar)

                val bodyPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = android.graphics.Color.rgb(66, 74, 90)
                    textSize = 16f
                }
                c.drawText("End-to-end encrypted host directory preview via PdfRenderer.", 42f, 140f, bodyPaint)
                c.drawText("Authorized scope: /Projects/design (read-write enabled).", 42f, 172f, bodyPaint)
                c.drawText("Tabular metrics: 128 KB budget, 48dp minimum touch targets.", 42f, 204f, bodyPaint)

                val cardBox = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = android.graphics.Color.rgb(240, 244, 249)
                }
                c.drawRoundRect(RectF(42f, 236f, 553f, 360f), 18f, 18f, cardBox)
                c.drawText("Summary Block #$pageNum: Verified clean layout and crisp vector text.", 64f, 304f, bodyPaint)

                doc.finishPage(page)
            }
            val out = ByteArrayOutputStream()
            doc.writeTo(out)
            doc.close()
            out.toByteArray()
        }
        val pdfB64 = Base64.encodeToString(pdfBytes, Base64.NO_WRAP)

        // 3. Rich Markdown document
        val mdText = """
            # 共享工作区设计规范

            用于移动端直接查看电脑已授权目录中的产出文件，无需打断当前对话。

            - **安全边界**：仅暴露桌面端显式勾选的根目录，实时校验符号链接逃逸
            - **触控尺寸**：所有交互按钮保持至少 `48dp` 热区与等宽数字对齐
            - **即时提问**：在预览页底部直接围绕 `@spec.md` 发起追问
        """.trimIndent()

        val rootDesign = SharedWorkspaceRootUi(
            id = "root-design",
            name = "设计稿",
            path = "/Projects/design",
            enabled = true,
            readOnly = false,
            available = true,
        )
        val rootRepo = SharedWorkspaceRootUi(
            id = "root-repo",
            name = "orbis",
            path = "/Projects/orbis",
            enabled = true,
            readOnly = true,
            available = true,
        )

        val imgModified = now - 40_000L
        val rootEntries = listOf(
            SharedWorkspaceEntryUi(
                name = "outputs",
                relPath = "outputs",
                kind = "directory",
                sizeBytes = 0L,
                modifiedAtMs = now - 90_000L,
                mimeType = null,
                previewKind = "none",
                itemCount = 2,
            ),
            SharedWorkspaceEntryUi(
                name = "home-preview.png",
                relPath = "home-preview.png",
                kind = "file",
                sizeBytes = pngBytes.size.toLong(),
                modifiedAtMs = imgModified,
                mimeType = "image/png",
                previewKind = "image",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "spec.md",
                relPath = "spec.md",
                kind = "file",
                sizeBytes = mdText.toByteArray().size.toLong(),
                modifiedAtMs = now - 1_200_000L,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "report.pdf",
                relPath = "report.pdf",
                kind = "file",
                sizeBytes = pdfBytes.size.toLong(),
                modifiedAtMs = now - 3_600_000L,
                mimeType = "application/pdf",
                previewKind = "pdf",
                itemCount = null,
            ),
        )

        val subEntries = listOf(
            SharedWorkspaceEntryUi(
                name = "card-dark.png",
                relPath = "outputs/card-dark.png",
                kind = "file",
                sizeBytes = pngBytes.size.toLong(),
                modifiedAtMs = now - 30_000L,
                mimeType = "image/png",
                previewKind = "image",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "notes.md",
                relPath = "outputs/notes.md",
                kind = "file",
                sizeBytes = mdText.toByteArray().size.toLong(),
                modifiedAtMs = now - 300_000L,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
        )

        val repoEntries = listOf(
            SharedWorkspaceEntryUi(
                name = "README.md",
                relPath = "README.md",
                kind = "file",
                sizeBytes = mdText.toByteArray().size.toLong(),
                modifiedAtMs = now - 7_200_000L,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
        )

        val files = mapOf(
            ("root-design" to "home-preview.png") to SharedWorkspaceFileContentUi(
                rootId = "root-design",
                relPath = "home-preview.png",
                name = "home-preview.png",
                mimeType = "image/png",
                previewKind = "image",
                sizeBytes = pngBytes.size.toLong(),
                modifiedAtMs = imgModified,
                encoding = "base64",
                content = pngB64,
                sha256 = "sha-home-preview",
            ),
            ("root-design" to "spec.md") to SharedWorkspaceFileContentUi(
                rootId = "root-design",
                relPath = "spec.md",
                name = "spec.md",
                mimeType = "text/markdown",
                previewKind = "text",
                sizeBytes = mdText.toByteArray().size.toLong(),
                modifiedAtMs = now - 1_200_000L,
                encoding = "utf8",
                content = mdText,
                sha256 = "sha-spec-md",
            ),
            ("root-design" to "report.pdf") to SharedWorkspaceFileContentUi(
                rootId = "root-design",
                relPath = "report.pdf",
                name = "report.pdf",
                mimeType = "application/pdf",
                previewKind = "pdf",
                sizeBytes = pdfBytes.size.toLong(),
                modifiedAtMs = now - 3_600_000L,
                encoding = "base64",
                content = pdfB64,
                sha256 = "sha-report-pdf",
            ),
        )

        val thumbMap = buildMap {
            downsampleSharedWorkspaceThumbnail(pngBytes)?.let { bmp ->
                put(sharedWorkspaceThumbnailKey("root-design", "home-preview.png", imgModified), bmp)
            }
        }

        return WorkspaceFixtureData(
            roots = listOf(rootDesign, rootRepo),
            entriesByRootAndRel = mapOf(
                ("root-design" to "") to rootEntries,
                ("root-design" to "outputs") to subEntries,
                ("root-repo" to "") to repoEntries,
            ),
            filesByRootAndRel = files,
            thumbnails = thumbMap,
        )
    }

    private fun initialRemoteState(fixture: WorkspaceFixtureData): RemoteState {
        val messages = listOf(
            ChatMessage(
                messageId = "u-1",
                role = "user",
                content = listOf(RemoteContent("text", "请帮我把新版首页拟态卡片预览图和设计规范输出到共享目录")),
                timestamp = 1_700_000_000_000L,
            ),
            ChatMessage(
                messageId = "a-1",
                role = "assistant",
                content = listOf(
                    RemoteContent(
                        "text",
                        "已输出到共享工作区 `设计稿` 目录下的 `home-preview.png`、`spec.md` 与 `report.pdf`，可以直接点右上角文件夹查看。",
                    ),
                ),
                timestamp = 1_700_000_005_000L,
            ),
        )
        return RemoteState(
            hostId = "host-demo",
            hostName = "Mac Studio",
            deviceId = "device-demo",
            connection = RelayConnection.ONLINE,
            e2eReady = true,
            selectedRuntimeId = "rt-1",
            runtimes = mapOf(
                "rt-1" to RuntimeSummary(
                    "rt-1",
                    "首页视觉走查",
                    "/Projects/design",
                    "idle",
                    "sess-1",
                    agentKind = "codex",
                ),
            ),
            conversations = mapOf(
                "rt-1" to RuntimeConversation(
                    messages = messages,
                    hasLiveSnapshot = true,
                    sourceReady = true,
                ),
            ),
            supportsSharedWorkspace = true,
            sharedWorkspaceRoots = fixture.roots,
            sharedWorkspaceEntries = fixture.entriesByRootAndRel["root-design" to ""].orEmpty(),
            sharedWorkspaceCurrentRootId = "root-design",
            sharedWorkspaceCurrentRelPath = "",
            sharedWorkspaceThumbnails = fixture.thumbnails,
        )
    }

    @Test
    fun phoneChatSharedWorkspaceEndToEndFlow() {
        AppLocalization.select(AppLanguage.Chinese)
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "sw-phone")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("sw-phone", model)

        val fixture = buildFixtureData()
        val state = mutableStateOf(initialRemoteState(fixture))
        val sentQuickQuestions = mutableListOf<String>()

        model.sharedWorkspaceTestHarness = object : SharedWorkspaceTestHarness {
            override fun onListDirectory(rootId: String, relPath: String) {
                state.value = state.value.copy(
                    sharedWorkspaceCurrentRootId = rootId,
                    sharedWorkspaceCurrentRelPath = relPath,
                    sharedWorkspaceEntries = fixture.entriesByRootAndRel[rootId to relPath].orEmpty(),
                    sharedWorkspaceError = null,
                )
            }

            override fun onReadFile(rootId: String, relPath: String) {
                state.value = state.value.copy(
                    sharedWorkspacePreviewFile = fixture.filesByRootAndRel[rootId to relPath],
                    sharedWorkspacePreviewLoading = false,
                )
            }

            override fun onClearPreview() {
                state.value = state.value.copy(
                    sharedWorkspacePreviewFile = null,
                    sharedWorkspacePreviewLoading = false,
                )
            }

            override fun onSendMessage(text: String): String {
                sentQuickQuestions += text
                val conv = state.value.conversations["rt-1"] ?: RuntimeConversation()
                val nextCount = conv.messages.size + 1
                val userMsg = ChatMessage(
                    messageId = "u-$nextCount",
                    role = "user",
                    content = listOf(RemoteContent("text", text)),
                    timestamp = System.currentTimeMillis(),
                )
                val assistantReply = ChatMessage(
                    messageId = "a-${nextCount + 1}",
                    role = "assistant",
                    content = listOf(RemoteContent("text", "圆角与内外柔影比例符合 16dp 同心圆角规范，留白均匀。")),
                    timestamp = System.currentTimeMillis() + 500L,
                )
                state.value = state.value.copy(
                    conversations = state.value.conversations + (
                        "rt-1" to conv.copy(messages = conv.messages + userMsg + assistantReply)
                    ),
                )
                return "cmd-$nextCount"
            }
        }

        try {
            compose.setContent {
                OrbisTheme(darkTheme = true) {
                    AgentTheme(AgentBrand.Codex) {
                        ChatScreen(state = state.value, model = model)
                    }
                }
            }

            // 1. Chat entry screen with top-bar 共享工作区 button
            compose.onNodeWithContentDescription("共享工作区").assertIsDisplayed()
            capture("sw-android-01-chat-entry").recycle()

            // 2. Open half-screen bottom sheet in Grid mode
            compose.onNodeWithContentDescription("共享工作区").performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("电脑已授权的共享文件夹").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onAllNodesWithText("设计稿").onFirst().assertIsDisplayed()
            compose.onNodeWithText("可读写").assertIsDisplayed()
            compose.onNodeWithText("home-preview.png").assertIsDisplayed()
            compose.onNodeWithText("新生成").assertIsDisplayed()
            capture("sw-android-02-half-grid").recycle()

            // 3. Switch to List view
            compose.onNodeWithContentDescription("切换为列表").performClick()
            compose.onAllNodesWithText("引用").onFirst().assertIsDisplayed()
            capture("sw-android-03-list-view").recycle()

            // 4. Expand to full-screen and filter via search bar
            compose.onNodeWithContentDescription("展开全屏").performClick()
            compose.onNodeWithText("搜索当前目录文件").performTextInput("spec")
            compose.onNodeWithText("spec.md").assertIsDisplayed()
            capture("sw-android-04-fullscreen-search").recycle()

            // Clear search & switch back to grid, then open image preview
            compose.onNodeWithText("spec").performTextClearance()
            compose.onNodeWithContentDescription("切换为网格").performClick()
            compose.onNodeWithText("home-preview.png").performClick()
            compose.onNodeWithText("放大 1.75x").assertIsDisplayed()
            compose.onNodeWithText("围绕此文件提问").assertIsDisplayed()
            capture("sw-android-05-image-preview").recycle()

            // 6. Expand quick-ask dock and pick prompt chip
            compose.onNodeWithText("围绕此文件提问").performClick()
            compose.onNodeWithText("检查圆角与阴影").performClick()
            capture("sw-android-06-quick-ask").recycle()

            // 7. Send quick-ask and verify live "Codex 已回复" banner
            compose.onNode(
                hasAnyAncestor(hasTestTag("orbis-sheet-window")) and hasContentDescription("发送"),
            ).performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Codex 已回复").fetchSemanticsNodes().isNotEmpty()
            }
            assertTrue(
                "Quick ask should carry @/Projects/design/home-preview.png reference",
                sentQuickQuestions.any { it.contains("@/Projects/design/home-preview.png") },
            )
            compose.onNodeWithText("回对话查看").assertIsDisplayed()
            capture("sw-android-07-quick-ask-sent-banner").recycle()

            // 8. Back to directory -> open Markdown preview (spec.md)
            compose.onNodeWithContentDescription("返回目录").performClick()
            compose.onNodeWithText("spec.md").performClick()
            compose.onNodeWithText("共享工作区设计规范").assertIsDisplayed()
            capture("sw-android-08-markdown-preview").recycle()

            // 9. Back to directory -> open PDF preview (report.pdf) rendered via PdfRenderer
            compose.onNodeWithContentDescription("返回目录").performClick()
            compose.onNodeWithText("report.pdf").performClick()
            compose.waitUntil(8_000) {
                compose.onAllNodesWithContentDescription("PDF Page").fetchSemanticsNodes().isNotEmpty()
            }
            capture("sw-android-09-pdf-preview").recycle()

            // 10. Tap 引用 + 回对话 -> verify composer contains @/Projects/design/report.pdf
            compose.onNodeWithText("引用").performClick()
            compose.onNodeWithText("回对话").performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithTag("orbis-sheet-window").fetchSemanticsNodes().isEmpty()
            }
            compose.onNodeWithText("@/Projects/design/report.pdf", substring = true).assertIsDisplayed()
            capture("sw-android-10-quoted-in-composer").recycle()
        } finally {
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    @Test
    fun tabletChatSharedWorkspaceSplitView() {
        AppLocalization.select(AppLanguage.Chinese)
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "sw-tablet")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("sw-tablet", model)

        val fixture = buildFixtureData()
        val state = mutableStateOf(initialRemoteState(fixture))

        model.sharedWorkspaceTestHarness = object : SharedWorkspaceTestHarness {
            override fun onListDirectory(rootId: String, relPath: String) {
                state.value = state.value.copy(
                    sharedWorkspaceCurrentRootId = rootId,
                    sharedWorkspaceCurrentRelPath = relPath,
                    sharedWorkspaceEntries = fixture.entriesByRootAndRel[rootId to relPath].orEmpty(),
                )
            }

            override fun onReadFile(rootId: String, relPath: String) {
                state.value = state.value.copy(
                    sharedWorkspacePreviewFile = fixture.filesByRootAndRel[rootId to relPath],
                    sharedWorkspacePreviewLoading = false,
                )
            }

            override fun onClearPreview() {
                state.value = state.value.copy(
                    sharedWorkspacePreviewFile = null,
                    sharedWorkspacePreviewLoading = false,
                )
            }
        }

        val previousOrientation = compose.activity.requestedOrientation
        try {
            compose.activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            SystemClock.sleep(400)

            compose.setContent {
                val baseConfig = LocalConfiguration.current
                val baseDensity = LocalDensity.current
                val naturalWidthDp = baseConfig.screenWidthDp
                val targetWidthDp = maxOf(naturalWidthDp, 960)
                val densityScale = if (naturalWidthDp in 1 until 840) {
                    naturalWidthDp.toFloat() / 960f
                } else {
                    1f
                }
                val tabletConfig = Configuration(baseConfig).apply {
                    screenWidthDp = targetWidthDp
                    smallestScreenWidthDp = maxOf(smallestScreenWidthDp, 600)
                    orientation = Configuration.ORIENTATION_LANDSCAPE
                }
                CompositionLocalProvider(
                    LocalConfiguration provides tabletConfig,
                    LocalDensity provides Density(baseDensity.density * densityScale, baseDensity.fontScale),
                ) {
                    OrbisTheme(darkTheme = true) {
                        AgentTheme(AgentBrand.Codex) {
                            ChatScreen(state = state.value, model = model)
                        }
                    }
                }
            }

            // Open docked right-hand split pane on >=840dp wide viewport
            compose.onNodeWithContentDescription("共享工作区").performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("电脑已授权的共享文件夹").fetchSemanticsNodes().isNotEmpty()
            }
            // Verify NO modal bottom sheet dialog was opened (it is docked side-by-side!)
            compose.onNodeWithTag("orbis-sheet-window").assertDoesNotExist()
            // Both chat transcript and workspace pane are simultaneously visible
            compose.onAllNodesWithText("请帮我把新版首页拟态卡片预览图和设计规范输出到共享目录").onFirst().assertIsDisplayed()
            compose.onNodeWithText("home-preview.png").assertIsDisplayed()
            capture("sw-android-11-tablet-split-browser").recycle()

            // Open image preview inside the docked right pane while chat remains open on the left
            compose.onNodeWithText("home-preview.png").performClick()
            compose.onNodeWithText("放大 1.75x").assertIsDisplayed()
            compose.onAllNodesWithText("请帮我把新版首页拟态卡片预览图和设计规范输出到共享目录").onFirst().assertIsDisplayed()
            capture("sw-android-12-tablet-split-preview").recycle()
        } finally {
            compose.activity.requestedOrientation = previousOrientation
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    private fun capture(name: String): Bitmap {
        compose.waitForIdle()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.waitForIdleSync()
        SystemClock.sleep(300)
        val context = instrumentation.targetContext
        val frame = instrumentation.uiAutomation.takeScreenshot()
        File(context.getExternalFilesDir(null), "$name.png").outputStream().use {
            frame.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        return frame
    }
}

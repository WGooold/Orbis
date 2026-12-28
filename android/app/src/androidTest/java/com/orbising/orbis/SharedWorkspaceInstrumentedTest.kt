package com.orbising.orbis

import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.pdf.PdfDocument
import android.os.Environment
import android.os.SystemClock
import android.view.KeyEvent
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArraySet
import kotlinx.coroutines.awaitCancellation

class SharedWorkspaceInstrumentedTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun splitReplyShowsOneWorkspaceDirectoryBelowToolsAfterStreaming() {
        val messages = listOf(
            ChatMessage("first", "assistant", listOf(RemoteContent("text", "[a](src/a.ts) [b](src/b.ts)")), 1),
            ChatMessage("second", "assistant", listOf(RemoteContent("text", "[b](src/b.ts) [c](src/c.ts)")), 2),
            ChatMessage("tools", "assistant", listOf(
                RemoteContent("tool_call", toolCallId = "one"), RemoteContent("tool_call", toolCallId = "two"),
            ), 3),
        )
        val streaming = mutableStateOf(setOf("second", "tools"))
        var opened: Pair<String, Boolean>? = null
        compose.setContent {
            OrbisTheme {
                AssistantTurnCard("r", messages, null, 0, emptyMap(), emptyMap(), emptyMap(), {}, {},
                    streamingMessageIds = streaming.value, workspaceCwd = "/repo",
                    openInWorkspace = { path, preview -> opened = path to preview })
            }
        }
        compose.onNodeWithText("src").assertDoesNotExist()
        compose.runOnIdle { streaming.value = setOf("tools") }
        val tools = compose.onNodeWithTag("chat-tool-group").fetchSemanticsNode().boundsInRoot
        val directory = compose.onNodeWithText("src").assertIsDisplayed()
        assertTrue(directory.fetchSemanticsNode().boundsInRoot.top >= tools.bottom)
        compose.onNodeWithText(L10n.tr("{0} 个文件", 3)).assertIsDisplayed()
        directory.performClick()
        compose.runOnIdle { assertEquals("/repo/src" to false, opened) }
    }

    // FILE-SHARE-01: the real grid/list gestures reach the same file-only action, and Cancel
    // stops the in-flight preparation instead of opening the chooser later.
    @Test
    fun workspaceGridAndListLongPressOfferShareOnlyForFiles() {
        val file = SharedWorkspaceEntryUi("report.pdf", "/repo/report.pdf", "file", 12, 0,
            "application/pdf", "pdf", null)
        val folder = SharedWorkspaceEntryUi("reports", "/repo/reports", "directory", 0, 0,
            null, "none", 0)
        var requestedPath: String? = null
        var cancellations = 0
        compose.setContent {
            OrbisTheme {
                SharedWorkspaceSheetContent(
                    roots = emptyList(), entries = listOf(folder, file), currentPath = "/repo",
                    loading = false, error = null, previewFile = null, previewLoading = false,
                    onRefreshRoots = {}, onListDirectory = {}, onOpenFile = {}, onClosePreview = {},
                    onQuickAsk = {}, onClose = {},
                    onPrepareShareFile = {
                        requestedPath = it.path
                        try { awaitCancellation() } finally { cancellations++ }
                    },
                )
            }
        }
        fun longPress(name: String) = compose.onNodeWithText(name).performTouchInput { longClick() }
        val share = compose.onNodeWithTag("workspace-share-entry")
        val progress = compose.onNodeWithText(L10n.tr("正在准备文件…"))

        longPress(folder.name)
        compose.onNodeWithText(L10n.tr("引用到输入框")).assertIsDisplayed()
        share.assertDoesNotExist()
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        compose.waitForIdle()

        for (grid in listOf(true, false)) {
            if (!grid) compose.onNodeWithContentDescription(L10n.tr("切换为列表")).performClick()
            longPress(file.name)
            share.assertIsDisplayed()
            if (grid) capture("file-share-workspace-grid-menu")
            share.performClick()
            progress.assertIsDisplayed()
            compose.runOnIdle { assertEquals(file.path, requestedPath) }
            if (grid) capture("file-share-workspace-preparing")
            compose.onNodeWithText(L10n.tr("取消")).performClick()
            progress.assertDoesNotExist()
        }
        compose.runOnIdle { assertEquals(2, cancellations) }
    }

    // S09: long shared-prefix package names in Workspace must middle-ellipsize their stem while
    // keeping extensions (.apk, .tar.gz) intact and exposing full names to screen readers.
    @Test
    fun workspaceLongFilenamesMiddleEllipsizeAndPreserveExtension() {
        val entries = listOf(
            SharedWorkspaceEntryUi("Orbis-0.1.67-stage-v27-universal.apk", "/Desktop/Orbis-0.1.67-stage-v27-universal.apk", "file", 33_951_424, 0, "application/vnd.android.package-archive", "none", null),
            SharedWorkspaceEntryUi("Orbis-0.1.67-stage-v27.apk", "/Desktop/Orbis-0.1.67-stage-v27.apk", "file", 18_418_307, 0, "application/vnd.android.package-archive", "none", null),
            SharedWorkspaceEntryUi(".DS_Store", "/Desktop/.DS_Store", "file", 16_384, 0, null, "none", null),
            SharedWorkspaceEntryUi("Orbis-0.1.67-source-bundle-20261228.tar.gz", "/Desktop/Orbis-0.1.67-source-bundle-20261228.tar.gz", "file", 9_437_184, 0, "application/gzip", "none", null),
        )
        compose.setContent {
            OrbisTheme {
                SharedWorkspaceSheetContent(
                    roots = emptyList(), entries = entries, currentPath = "M:\\Desktop",
                    loading = false, error = null, previewFile = null, previewLoading = false,
                    onRefreshRoots = {}, onListDirectory = {}, onOpenFile = {}, onClosePreview = {},
                    onQuickAsk = {}, onClose = {},
                )
            }
        }
        compose.waitForIdle()
        entries.forEach { compose.onNodeWithText(it.name).assertIsDisplayed() }
        capture("s09-workspace-grid")
        compose.onNodeWithContentDescription(L10n.tr("切换为列表")).performClick()
        compose.waitForIdle()
        val density = InstrumentationRegistry.getInstrumentation().targetContext.resources.displayMetrics.density
        entries.forEach { entry ->
            compose.onNodeWithText(entry.name).assertIsDisplayed()
            val bounds = compose.onNodeWithText(entry.name, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
            assertTrue("Filename wrapped onto multiple lines: ${entry.name} -> $bounds", bounds.height <= 30 * density)
        }
        capture("s09-workspace-list")
    }

    private data class WorkspaceFixtureData(
        val roots: List<SharedWorkspaceRootUi>,
        val entriesByPath: MutableMap<String, List<SharedWorkspaceEntryUi>>,
        val filesByPath: Map<String, SharedWorkspaceFileContentUi>,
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
                c.drawText("Orbis Workspace Report - Page $pageNum", 42f, 68f, headerPaint)

                val accentBar = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = android.graphics.Color.rgb(46, 146, 106)
                }
                c.drawRoundRect(RectF(42f, 88f, 553f, 96f), 4f, 4f, accentBar)

                val bodyPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = android.graphics.Color.rgb(66, 74, 90)
                    textSize = 16f
                }
                c.drawText("End-to-end encrypted host directory preview via PdfRenderer.", 42f, 140f, bodyPaint)
                c.drawText("Active directory: /Projects/design (zero-config full-disk).", 42f, 172f, bodyPaint)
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
            # 工作区设计规范

            用于移动端直接浏览电脑任意目录中的产出文件，自动跟随当前会话目录。

            - **免配置全盘访问**：打开自动落在当前会话 `cwd`，支持路径面包屑与一键跳转
            - **触控尺寸**：所有交互按钮保持至少 `48dp` 热区与等宽数字对齐
            - **即时提问**：在预览页底部直接围绕 `@spec.md` 发起追问
        """.trimIndent()

        val rootHome = SharedWorkspaceRootUi(
            kind = "home",
            name = "主目录",
            path = "/Users/demo",
        )
        val rootDesktop = SharedWorkspaceRootUi(
            kind = "desktop",
            name = "桌面",
            path = "/Users/demo/Desktop",
        )
        val rootDownloads = SharedWorkspaceRootUi(
            kind = "downloads",
            name = "下载",
            path = "/Users/demo/Downloads",
        )
        val rootSystem = SharedWorkspaceRootUi(
            kind = "root",
            name = "/",
            path = "/",
        )

        val imgModified = now - 40_000L
        val designEntries = listOf(
            SharedWorkspaceEntryUi(
                name = "outputs",
                path = "/Projects/design/outputs",
                kind = "directory",
                sizeBytes = 0L,
                modifiedAtMs = now - 90_000L,
                mimeType = null,
                previewKind = "none",
                itemCount = 2,
            ),
            SharedWorkspaceEntryUi(
                name = "home-preview.png",
                path = "/Projects/design/home-preview.png",
                kind = "file",
                sizeBytes = pngBytes.size.toLong(),
                modifiedAtMs = imgModified,
                mimeType = "image/png",
                previewKind = "image",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "spec.md",
                path = "/Projects/design/spec.md",
                kind = "file",
                sizeBytes = mdText.toByteArray().size.toLong(),
                modifiedAtMs = now - 1_200_000L,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "report.pdf",
                path = "/Projects/design/report.pdf",
                kind = "file",
                sizeBytes = pdfBytes.size.toLong(),
                modifiedAtMs = now - 3_600_000L,
                mimeType = "application/pdf",
                previewKind = "pdf",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "draft.txt",
                path = "/Projects/design/draft.txt",
                kind = "file",
                sizeBytes = 512L,
                modifiedAtMs = now - 5_400_000L,
                mimeType = "text/plain",
                previewKind = "text",
                itemCount = null,
            ),
        )

        val subEntries = listOf(
            SharedWorkspaceEntryUi(
                name = "card-dark.png",
                path = "/Projects/design/outputs/card-dark.png",
                kind = "file",
                sizeBytes = pngBytes.size.toLong(),
                modifiedAtMs = now - 30_000L,
                mimeType = "image/png",
                previewKind = "image",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "notes.md",
                path = "/Projects/design/outputs/notes.md",
                kind = "file",
                sizeBytes = mdText.toByteArray().size.toLong(),
                modifiedAtMs = now - 300_000L,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
        )

        val homeEntries = listOf(
            SharedWorkspaceEntryUi(
                name = "README.md",
                path = "/Users/demo/README.md",
                kind = "file",
                sizeBytes = mdText.toByteArray().size.toLong(),
                modifiedAtMs = now - 7_200_000L,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
        )

        val files = mapOf(
            "/Projects/design/home-preview.png" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/home-preview.png",
                name = "home-preview.png",
                mimeType = "image/png",
                previewKind = "image",
                sizeBytes = pngBytes.size.toLong(),
                modifiedAtMs = imgModified,
                encoding = "base64",
                content = pngB64,
                sha256 = "sha-home-preview",
            ),
            "/Projects/design/spec.md" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/spec.md",
                name = "spec.md",
                mimeType = "text/markdown",
                previewKind = "text",
                sizeBytes = mdText.toByteArray().size.toLong(),
                modifiedAtMs = now - 1_200_000L,
                encoding = "utf8",
                content = mdText,
                sha256 = "sha-spec-md",
            ),
            "/Projects/design/report.pdf" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/report.pdf",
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
                put(sharedWorkspaceThumbnailKey("/Projects/design/home-preview.png", imgModified), bmp)
            }
        }

        val downloadsEntries = (1..2500).map { idx ->
            val num = String.format("%04d", idx)
            SharedWorkspaceEntryUi(
                name = "build-$num.log",
                path = "/Users/demo/Downloads/build-$num.log",
                kind = "file",
                sizeBytes = 4096L + (idx % 64) * 128L,
                modifiedAtMs = now - idx * 15_000L,
                mimeType = "text/plain",
                previewKind = "text",
                itemCount = null,
            )
        }

        return WorkspaceFixtureData(
            roots = listOf(rootHome, rootDesktop, rootDownloads, rootSystem),
            entriesByPath = mutableMapOf(
                "/Projects/design" to designEntries,
                "/Projects/design/outputs" to subEntries,
                "/Users/demo" to homeEntries,
                "/Users/demo/Downloads" to downloadsEntries,
            ),
            filesByPath = files,
            thumbnails = thumbMap,
        )
    }

    private fun initialRemoteState(fixture: WorkspaceFixtureData): RemoteState {
        val messages = listOf(
            ChatMessage(
                messageId = "u-1",
                role = "user",
                content = listOf(RemoteContent("text", "请帮我把新版首页拟态卡片预览图和设计规范输出到当前项目目录")),
                timestamp = 1_700_000_000_000L,
            ),
            ChatMessage(
                messageId = "a-1",
                role = "assistant",
                content = listOf(
                    RemoteContent(
                        "text",
                        "已输出到当前项目目录下的 `home-preview.png`、`spec.md` 与 `report.pdf`，可以直接点右上角工作区查看。",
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
            sharedWorkspaceEntries = fixture.entriesByPath["/Projects/design"].orEmpty(),
            sharedWorkspaceCurrentPath = "/Projects/design",
            sharedWorkspaceParentPath = "/Projects",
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
            override fun onListDirectory(path: String, query: String, offset: Int) {
                val resolved = path.ifBlank { "/Users/demo" }
                val trimmedQuery = query.trim()
                val baseEntries = fixture.entriesByPath[resolved].orEmpty()
                val filtered = if (trimmedQuery.isEmpty()) baseEntries else {
                    val q = trimmedQuery.lowercase()
                    baseEntries.filter { it.name.lowercase().contains(q) }
                }
                val safeOffset = offset.coerceAtLeast(0)
                val page = filtered.drop(safeOffset).take(200)
                val truncated = (safeOffset + page.size) < filtered.size
                val merged = if (safeOffset > 0 && resolved == state.value.sharedWorkspaceCurrentPath) {
                    val seen = state.value.sharedWorkspaceEntries.mapTo(HashSet()) { it.path }
                    state.value.sharedWorkspaceEntries + page.filter { seen.add(it.path) }
                } else {
                    page
                }
                state.value = state.value.copy(
                    sharedWorkspaceCurrentPath = resolved,
                    sharedWorkspaceParentPath = if (resolved == "/") null else sharedWorkspaceParentDirectory(resolved),
                    sharedWorkspaceSearchQuery = trimmedQuery,
                    sharedWorkspaceEntries = merged,
                    sharedWorkspaceTotalEntries = filtered.size,
                    sharedWorkspaceTruncated = truncated,
                    sharedWorkspaceLoading = false,
                    sharedWorkspaceLoadingMore = false,
                    sharedWorkspaceError = null,
                )
            }

            override fun onLoadMore() {
                val cur = state.value
                if (!cur.sharedWorkspaceTruncated || cur.sharedWorkspaceCurrentPath.isBlank()) return
                onListDirectory(cur.sharedWorkspaceCurrentPath, cur.sharedWorkspaceSearchQuery, cur.sharedWorkspaceEntries.size)
            }

            override fun onReadFile(path: String) {
                state.value = state.value.copy(
                    sharedWorkspacePreviewFile = fixture.filesByPath[path],
                    sharedWorkspacePreviewLoading = false,
                )
            }

            override fun onRenameEntry(path: String, newName: String) {
                val dir = sharedWorkspaceParentDirectory(path)
                val newPath = if (dir == "/") "/$newName" else "$dir/$newName"
                val updated = fixture.entriesByPath[dir].orEmpty().map {
                    if (it.path == path) it.copy(name = newName, path = newPath) else it
                }
                fixture.entriesByPath[dir] = updated
                if (state.value.sharedWorkspaceCurrentPath == dir) {
                    state.value = state.value.copy(
                        sharedWorkspaceEntries = updated,
                        sharedWorkspaceHighlightedPath = newPath,
                    )
                }
            }

            override fun onClearHighlight() {
                state.value = state.value.copy(sharedWorkspaceHighlightedPath = null)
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

            // 1. Chat entry screen with top-bar 工作区 button
            compose.onNodeWithContentDescription("工作区").assertIsDisplayed()
            capture("sw-android-01-chat-entry").recycle()

            // 2. Open half-screen bottom sheet in Grid mode (auto-landed on current session cwd)
            compose.onNodeWithContentDescription("工作区").performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("工作区").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onAllNodesWithText("当前会话").onFirst().assertIsDisplayed()
            compose.onAllNodesWithText("主目录").onFirst().assertIsDisplayed()
            compose.onNodeWithText("仅查看").assertDoesNotExist()
            compose.onNodeWithText("可读写").assertDoesNotExist()
            compose.onNodeWithText("电脑尚未添加共享文件夹").assertDoesNotExist()
            compose.onNodeWithContentDescription("上传到当前目录").assertIsDisplayed()
            compose.onNodeWithText("home-preview.png").assertIsDisplayed()
            compose.onNodeWithText("新生成").assertIsDisplayed()
            capture("sw-android-02-half-grid").recycle()

            // 2B. Direct Path Jump to /Users/demo -> jump back via 当前会话
            compose.onNodeWithContentDescription("输入路径跳转").performClick()
            val jumpInput = compose.onNode(hasSetTextAction() and hasText("/Projects/design"))
            jumpInput.performTextReplacement("/Users/demo")
            capture("sw-android-02b-path-jump-input").recycle()
            compose.onNodeWithText("前往").performClick()
            compose.onNodeWithText("README.md").assertIsDisplayed()
            capture("sw-android-02c-jumped-home").recycle()

            // 2C. Jump back via 当前会话 pill, drill into outputs subdirectory, pin it as favorite & return via 上一级目录
            compose.onAllNodesWithText("当前会话").onFirst().performClick()
            compose.onNodeWithText("outputs").performClick()
            compose.onNodeWithText("card-dark.png").assertIsDisplayed()
            compose.onNodeWithContentDescription("收藏当前目录").performClick()
            compose.onNodeWithContentDescription("取消常用目录").assertIsDisplayed()
            compose.onNodeWithContentDescription("上一级目录").assertIsDisplayed()
            capture("sw-android-02d-subdir-pinned-and-parent-up").recycle()
            compose.onNodeWithContentDescription("上一级目录").performClick()
            compose.onNodeWithText("home-preview.png").assertIsDisplayed()
            assertTrue(compose.onAllNodesWithText("outputs").fetchSemanticsNodes().size >= 2)

            // Pinning a folder can move Downloads beyond the composed part of the shortcut row.
            fun openShortcut(label: String) {
                compose.onNodeWithTag("sw-shortcuts").performScrollToNode(hasText(label))
                compose.onNode(hasAnyAncestor(hasTestTag("sw-shortcuts")) and hasText(label))
                    .assertIsDisplayed().performClick()
            }
            val searchField = hasAnyAncestor(hasTestTag("sw-search")) and hasSetTextAction()
            // 2D. Massive 2,500-file directory (/Users/demo/Downloads) in half-screen sheet: auto-reveals search bar + 200 / 2500 badge
            openShortcut("下载")
            compose.onNodeWithText("搜索当前目录全部文件").assertIsDisplayed()
            compose.onNodeWithText("200 / 2500").assertIsDisplayed()
            compose.onNodeWithText("build-0001.log").assertIsDisplayed()
            capture("sw-android-02e-massive-2500-half").recycle()
            openShortcut("当前会话")
            compose.onNodeWithText("home-preview.png").assertIsDisplayed()

            // 3. Switch to List view & exercise inline Rename on draft.txt -> draft-v2.txt
            compose.onNodeWithContentDescription("切换为列表").performClick()
            compose.onNodeWithTag("sw-entries-list").performScrollToNode(hasText("引用"))
            compose.onAllNodesWithText("引用").onFirst().assertIsDisplayed()
            capture("sw-android-03-list-view").recycle()

            compose.onNodeWithTag("sw-entries-list").performScrollToNode(hasText("draft.txt"))
            compose.onNodeWithText("draft.txt").performTouchInput { longClick() }
            compose.onNodeWithText("重命名").performClick()
            val renameInput = compose.onNode(hasSetTextAction() and hasText("draft.txt"))
            renameInput.performTextReplacement("draft-v2.txt")
            capture("sw-android-03b-inline-rename").recycle()
            compose.onNodeWithText("保存").performClick()
            compose.onNodeWithText("draft-v2.txt").assertIsDisplayed()

            // 4. Expand to full-screen and filter via search bar
            // The current sheet expands by dragging its grip, not by a toolbar button.
            val drag = with(compose.density) { 160.dp.toPx() }
            compose.onNodeWithTag("orbis-sheet-grip").performTouchInput {
                swipe(center, center - androidx.compose.ui.geometry.Offset(0f, drag), 240)
            }
            compose.onNodeWithText("搜索当前目录文件").assertIsDisplayed()
            compose.onNode(searchField, useUnmergedTree = true).performTextInput("spec")
            compose.onNodeWithText("spec.md").assertIsDisplayed()
            capture("sw-android-04-fullscreen-search").recycle()

            // Clear search & switch back to grid
            compose.onNode(searchField, useUnmergedTree = true).performTextClearance()
            compose.onNodeWithContentDescription("切换为网格").performClick()

            // 4B. Massive 2,500-file directory full-screen pagination (200 -> 400) & server-side search for item #2,488
            openShortcut("下载")
            compose.onNodeWithText("200 / 2500").assertIsDisplayed()
            compose.onNodeWithTag("sw-entries-grid").performScrollToKey("__sw_truncated_footer__")
            compose.onNodeWithText("已显示 200 / 2500 项").assertIsDisplayed()
            compose.onNodeWithText("加载更多文件").assertIsDisplayed()
            capture("sw-android-04b-massive-2500-page1-footer").recycle()

            compose.onNodeWithText("加载更多文件").performClick()
            compose.onNodeWithText("400 / 2500").assertIsDisplayed()
            compose.onNodeWithTag("sw-entries-grid").performScrollToIndex(200)
            compose.onNodeWithText("build-0201.log").assertIsDisplayed()
            capture("sw-android-04c-massive-2500-page2-loaded").recycle()

            compose.onNode(searchField, useUnmergedTree = true).performTextInput("build-2488")
            compose.waitUntil(4_000) {
                compose.onAllNodesWithText("build-2488.log").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("build-2488.log").assertIsDisplayed()
            capture("sw-android-04d-massive-2500-remote-search").recycle()

            openShortcut("当前会话")
            compose.waitUntil(4_000) {
                compose.onAllNodesWithText("home-preview.png").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("home-preview.png").performClick()
            compose.onNodeWithText("1.75x").assertIsDisplayed()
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
            compose.onNodeWithText("工作区设计规范").assertIsDisplayed()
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
            override fun onListDirectory(path: String, query: String) {
                val resolved = path.ifBlank { "/Users/demo" }
                state.value = state.value.copy(
                    sharedWorkspaceCurrentPath = resolved,
                    sharedWorkspaceParentPath = if (resolved == "/") null else sharedWorkspaceParentDirectory(resolved),
                    sharedWorkspaceEntries = fixture.entriesByPath[resolved].orEmpty(),
                )
            }

            override fun onReadFile(path: String) {
                state.value = state.value.copy(
                    sharedWorkspacePreviewFile = fixture.filesByPath[path],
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
            compose.onNodeWithContentDescription("工作区").performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("工作区").fetchSemanticsNodes().isNotEmpty()
            }
            // Verify NO modal bottom sheet dialog was opened (it is docked side-by-side!)
            compose.onNodeWithTag("orbis-sheet-window").assertDoesNotExist()
            // Both chat transcript and workspace pane are simultaneously visible
            compose.onAllNodesWithText("请帮我把新版首页拟态卡片预览图和设计规范输出到当前项目目录").onFirst().assertIsDisplayed()
            compose.onNodeWithText("home-preview.png").assertIsDisplayed()
            capture("sw-android-11-tablet-split-browser").recycle()

            // Open image preview inside the docked right pane while chat remains open on the left
            compose.onNodeWithText("home-preview.png").performClick()
            compose.onNodeWithText("1.75x").assertIsDisplayed()
            compose.onAllNodesWithText("请帮我把新版首页拟态卡片预览图和设计规范输出到当前项目目录").onFirst().assertIsDisplayed()
            capture("sw-android-12-tablet-split-preview").recycle()
        } finally {
            compose.activity.requestedOrientation = previousOrientation
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    @Test
    fun phoneWorkspaceFileNavigationAndDependenciesRegression() {
        AppLocalization.select(AppLanguage.Chinese)
        val app = IsolatedTestApplication(ApplicationProvider.getApplicationContext(), prefix = "sw-nav-phone")
        val owner = ViewModelStore()
        val model = RemoteViewModel(app)
        owner.put("sw-nav-phone", model)

        val now = System.currentTimeMillis()
        val dashboardRefId = "orbis-message-file:" + "a".repeat(64)

        // Crisp multi-bar chart PNG rendered via Android Canvas for both HTML WebView and Markdown preview.
        val chartPngBytes = run {
            val bmp = Bitmap.createBitmap(640, 380, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            canvas.drawColor(android.graphics.Color.rgb(241, 245, 249))

            val cardPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.WHITE
            }
            canvas.drawRoundRect(RectF(16f, 16f, 624f, 364f), 24f, 24f, cardPaint)

            val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(203, 213, 225)
                style = Paint.Style.STROKE
                strokeWidth = 2.5f
            }
            canvas.drawRoundRect(RectF(16f, 16f, 624f, 364f), 24f, 24f, borderPaint)

            val titlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(15, 23, 42)
                textSize = 24f
                isFakeBoldText = true
            }
            canvas.drawText("Q4 Latency & Success Metrics", 44f, 62f, titlePaint)

            val gridPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(226, 232, 240)
                strokeWidth = 2f
            }
            val axisPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(71, 85, 105)
                strokeWidth = 3f
            }
            val chartLeft = 56f
            val chartRight = 592f
            val chartBottom = 304f
            val chartTop = 94f
            for (step in 1..3) {
                val y = chartBottom - (chartBottom - chartTop) * (step / 3f)
                canvas.drawLine(chartLeft, y, chartRight, y, gridPaint)
            }
            canvas.drawLine(chartLeft, chartTop, chartLeft, chartBottom, axisPaint)
            canvas.drawLine(chartLeft, chartBottom, chartRight, chartBottom, axisPaint)

            class BarSpec(val label: String, val valueLabel: String, val ratio: Float, val color: Int)
            val bars = listOf(
                BarSpec("P50", "18ms", 0.42f, android.graphics.Color.rgb(79, 70, 229)),
                BarSpec("P90", "31ms", 0.62f, android.graphics.Color.rgb(13, 148, 136)),
                BarSpec("P95", "42ms", 0.76f, android.graphics.Color.rgb(245, 158, 11)),
                BarSpec("Sync", "98.9%", 0.88f, android.graphics.Color.rgb(99, 102, 241)),
                BarSpec("SLA", "99.4%", 0.96f, android.graphics.Color.rgb(16, 185, 129)),
            )
            val valuePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(30, 41, 59)
                textSize = 18f
                isFakeBoldText = true
                textAlign = Paint.Align.CENTER
            }
            val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(71, 85, 105)
                textSize = 18f
                textAlign = Paint.Align.CENTER
            }
            val slotWidth = (chartRight - chartLeft - 32f) / bars.size
            val barWidth = slotWidth * 0.56f
            bars.forEachIndexed { idx, bar ->
                val centerX = chartLeft + 16f + slotWidth * idx + slotWidth / 2f
                val left = centerX - barWidth / 2f
                val right = centerX + barWidth / 2f
                val top = chartBottom - (chartBottom - chartTop - 16f) * bar.ratio
                val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = bar.color }
                canvas.drawRoundRect(RectF(left, top, right, chartBottom), 12f, 12f, barPaint)
                canvas.drawText(bar.valueLabel, centerX, top - 10f, valuePaint)
                canvas.drawText(bar.label, centerX, chartBottom + 28f, labelPaint)
            }

            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            bmp.recycle()
            out.toByteArray()
        }
        val chartPngB64 = Base64.encodeToString(chartPngBytes, Base64.NO_WRAP)

        val stylesCss = """
            * { box-sizing: border-box; margin: 0; padding: 0; }
            body {
              font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "Roboto", sans-serif;
              background: #f1f5f9;
              color: #0f172a;
              padding-bottom: 20px;
            }
            .hero {
              background: linear-gradient(135deg, #312e81 0%, #4f46e5 58%, #0d9488 100%);
              color: #ffffff;
              padding: 22px 20px 26px;
              border-bottom-left-radius: 22px;
              border-bottom-right-radius: 22px;
            }
            .badge {
              display: inline-block;
              font-size: 11px;
              font-weight: 700;
              letter-spacing: 0.08em;
              background: rgba(255, 255, 255, 0.22);
              padding: 4px 10px;
              border-radius: 999px;
              margin-bottom: 10px;
            }
            .hero h1 { font-size: 22px; font-weight: 700; line-height: 1.3; margin-bottom: 6px; }
            .subtitle { font-size: 13px; color: rgba(255, 255, 255, 0.9); }
            .content { padding: 16px; display: flex; flex-direction: column; gap: 14px; }
            .metrics { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
            .card {
              background: #ffffff;
              border-radius: 16px;
              padding: 14px 16px;
              box-shadow: 0 4px 14px rgba(15, 23, 42, 0.08);
              border: 1px solid #e2e8f0;
            }
            .metric-label { font-size: 12px; color: #64748b; margin-bottom: 6px; }
            .metric-value { font-size: 20px; font-weight: 800; margin-bottom: 4px; }
            .metric-value.indigo { color: #4f46e5; }
            .metric-value.teal { color: #0d9488; }
            .metric-delta { font-size: 11px; font-weight: 600; color: #059669; }
            .chart-card h2 { font-size: 15px; font-weight: 700; color: #1e293b; margin-bottom: 10px; }
            .chart-img { width: 100%; height: auto; border-radius: 12px; display: block; }
        """.trimIndent()
        val stylesCssBytes = stylesCss.toByteArray(Charsets.UTF_8)

        val dashboardHtml = """
            <!doctype html>
            <html lang="zh-CN">
            <head>
              <meta charset="utf-8">
              <meta name="viewport" content="width=device-width, initial-scale=1">
              <title>Orbis Q4 性能分析报告</title>
              <link rel="stylesheet" href="./styles.css">
            </head>
            <body>
              <header class="hero">
                <span class="badge">ORBIS TELEMETRY · Q4</span>
                <h1>Orbis Q4 性能分析报告</h1>
                <p class="subtitle">端到端加密通道与移动端实时渲染指标概览</p>
              </header>
              <main class="content">
                <section class="metrics">
                  <div class="card">
                    <div class="metric-label">通道稳定性</div>
                    <div class="metric-value indigo">99.4% 成功率</div>
                    <div class="metric-delta">+0.6% 较上季度</div>
                  </div>
                  <div class="card">
                    <div class="metric-label">P95 首帧响应</div>
                    <div class="metric-value teal">42ms 延迟</div>
                    <div class="metric-delta">-18ms 显著下降</div>
                  </div>
                </section>
                <section class="card chart-card">
                  <h2>分位延迟与成功率对比</h2>
                  <img src="./chart.png" alt="Metrics Chart" class="chart-img">
                </section>
              </main>
            </body>
            </html>
        """.trimIndent()
        val dashboardHtmlBytes = dashboardHtml.toByteArray(Charsets.UTF_8)

        val walkthroughMd = """
            # 工作区文件导航说明

            本地架构图表自动按相对路径加载：

            ![性能架构图](./chart.png)

            - 支持 HTML / Markdown 依赖扫描与一键下载
            - 点击相对链接直接跳转：[详细设计文档](./detail.md)
        """.trimIndent()
        val walkthroughMdBytes = walkthroughMd.toByteArray(Charsets.UTF_8)

        val detailMd = """
            # 详细设计文档

            你已通过 Markdown 相对链接在工作区内完成跳转。点击左上角返回键可回到上一篇文档，再次返回进入目录。
        """.trimIndent()
        val detailMdBytes = detailMd.toByteArray(Charsets.UTF_8)

        val specMd = """
            # 设计规范

            工作区支持从聊天相对路径与 file:// 链接直接定位并打开预览。
        """.trimIndent()
        val specMdBytes = specMd.toByteArray(Charsets.UTF_8)

        val dashboardModified = now - 15_000L
        val walkthroughModified = now - 45_000L
        val chartModified = now - 120_000L
        val stylesModified = now - 180_000L
        val detailModified = now - 900_000L
        val metricsModified = now - 3_600_000L
        val archiveModified = now - 7_200_000L

        val outputsEntries = listOf(
            SharedWorkspaceEntryUi(
                name = "archive.zip",
                path = "/Projects/design/outputs/archive.zip",
                kind = "file",
                sizeBytes = 3_200_000L,
                modifiedAtMs = archiveModified,
                mimeType = "application/zip",
                previewKind = "none",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "chart.png",
                path = "/Projects/design/outputs/chart.png",
                kind = "file",
                sizeBytes = chartPngBytes.size.toLong(),
                modifiedAtMs = chartModified,
                mimeType = "image/png",
                previewKind = "image",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "dashboard.html",
                path = "/Projects/design/outputs/dashboard.html",
                kind = "file",
                sizeBytes = dashboardHtmlBytes.size.toLong(),
                modifiedAtMs = dashboardModified,
                mimeType = "text/html; charset=utf-8",
                previewKind = "html",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "detail.md",
                path = "/Projects/design/outputs/detail.md",
                kind = "file",
                sizeBytes = detailMdBytes.size.toLong(),
                modifiedAtMs = detailModified,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "metrics-big.json",
                path = "/Projects/design/outputs/metrics-big.json",
                kind = "file",
                sizeBytes = 2_450_000L,
                modifiedAtMs = metricsModified,
                mimeType = "application/json",
                previewKind = "text",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "styles.css",
                path = "/Projects/design/outputs/styles.css",
                kind = "file",
                sizeBytes = stylesCssBytes.size.toLong(),
                modifiedAtMs = stylesModified,
                mimeType = "text/css; charset=utf-8",
                previewKind = "text",
                itemCount = null,
            ),
            SharedWorkspaceEntryUi(
                name = "walkthrough.md",
                path = "/Projects/design/outputs/walkthrough.md",
                kind = "file",
                sizeBytes = walkthroughMdBytes.size.toLong(),
                modifiedAtMs = walkthroughModified,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
        )

        val designEntries = listOf(
            SharedWorkspaceEntryUi(
                name = "outputs",
                path = "/Projects/design/outputs",
                kind = "directory",
                sizeBytes = 0L,
                modifiedAtMs = dashboardModified,
                mimeType = null,
                previewKind = "none",
                itemCount = outputsEntries.size,
            ),
            SharedWorkspaceEntryUi(
                name = "spec.md",
                path = "/Projects/design/spec.md",
                kind = "file",
                sizeBytes = specMdBytes.size.toLong(),
                modifiedAtMs = now - 600_000L,
                mimeType = "text/markdown",
                previewKind = "text",
                itemCount = null,
            ),
        )

        val entriesByPath = mutableMapOf(
            "/Projects/design" to designEntries,
            "/Projects/design/outputs" to outputsEntries,
        )

        val filesByPath = mapOf(
            "/Projects/design/outputs/dashboard.html" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/outputs/dashboard.html",
                name = "dashboard.html",
                mimeType = "text/html; charset=utf-8",
                previewKind = "html",
                sizeBytes = dashboardHtmlBytes.size.toLong(),
                modifiedAtMs = dashboardModified,
                encoding = "utf8",
                content = dashboardHtml,
                sha256 = "sha-dashboard-html",
            ),
            "/Projects/design/outputs/walkthrough.md" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/outputs/walkthrough.md",
                name = "walkthrough.md",
                mimeType = "text/markdown",
                previewKind = "text",
                sizeBytes = walkthroughMdBytes.size.toLong(),
                modifiedAtMs = walkthroughModified,
                encoding = "utf8",
                content = walkthroughMd,
                sha256 = "sha-walkthrough-md",
            ),
            "/Projects/design/outputs/detail.md" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/outputs/detail.md",
                name = "detail.md",
                mimeType = "text/markdown",
                previewKind = "text",
                sizeBytes = detailMdBytes.size.toLong(),
                modifiedAtMs = detailModified,
                encoding = "utf8",
                content = detailMd,
                sha256 = "sha-detail-md",
            ),
            "/Projects/design/outputs/chart.png" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/outputs/chart.png",
                name = "chart.png",
                mimeType = "image/png",
                previewKind = "image",
                sizeBytes = chartPngBytes.size.toLong(),
                modifiedAtMs = chartModified,
                encoding = "base64",
                content = chartPngB64,
                sha256 = "sha-chart-png",
            ),
            "/Projects/design/outputs/styles.css" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/outputs/styles.css",
                name = "styles.css",
                mimeType = "text/css; charset=utf-8",
                previewKind = "text",
                sizeBytes = stylesCssBytes.size.toLong(),
                modifiedAtMs = stylesModified,
                encoding = "utf8",
                content = stylesCss,
                sha256 = "sha-styles-css",
            ),
            "/Projects/design/spec.md" to SharedWorkspaceFileContentUi(
                path = "/Projects/design/spec.md",
                name = "spec.md",
                mimeType = "text/markdown",
                previewKind = "text",
                sizeBytes = specMdBytes.size.toLong(),
                modifiedAtMs = now - 600_000L,
                encoding = "utf8",
                content = specMd,
                sha256 = "sha-spec-md",
            ),
        )

        val dashboardDeps = listOf(
            SharedWorkspaceDependencyUi(
                reference = "./styles.css",
                path = "/Projects/design/outputs/styles.css",
                name = "styles.css",
                kind = "style",
                mimeType = "text/css; charset=utf-8",
                sizeBytes = stylesCssBytes.size.toLong(),
                modifiedAtMs = stylesModified,
                exists = true,
                tooLargeForInline = false,
            ),
            SharedWorkspaceDependencyUi(
                reference = "./chart.png",
                path = "/Projects/design/outputs/chart.png",
                name = "chart.png",
                kind = "image",
                mimeType = "image/png",
                sizeBytes = chartPngBytes.size.toLong(),
                modifiedAtMs = chartModified,
                exists = true,
                tooLargeForInline = false,
            ),
            SharedWorkspaceDependencyUi(
                reference = "./metrics-big.json",
                path = "/Projects/design/outputs/metrics-big.json",
                name = "metrics-big.json",
                kind = "data",
                mimeType = "application/json",
                sizeBytes = 2_450_000L,
                modifiedAtMs = metricsModified,
                exists = true,
                tooLargeForInline = true,
            ),
            SharedWorkspaceDependencyUi(
                reference = "./missing-logo.svg",
                path = "/Projects/design/outputs/missing-logo.svg",
                name = "missing-logo.svg",
                kind = "image",
                mimeType = "image/svg+xml",
                sizeBytes = 0L,
                modifiedAtMs = 0L,
                exists = false,
                tooLargeForInline = false,
            ),
        )
        val walkthroughDeps = listOf(
            SharedWorkspaceDependencyUi(
                reference = "./chart.png",
                path = "/Projects/design/outputs/chart.png",
                name = "chart.png",
                kind = "image",
                mimeType = "image/png",
                sizeBytes = chartPngBytes.size.toLong(),
                modifiedAtMs = chartModified,
                exists = true,
                tooLargeForInline = false,
            ),
            SharedWorkspaceDependencyUi(
                reference = "./detail.md",
                path = "/Projects/design/outputs/detail.md",
                name = "detail.md",
                kind = "document",
                mimeType = "text/markdown",
                sizeBytes = detailMdBytes.size.toLong(),
                modifiedAtMs = detailModified,
                exists = true,
                tooLargeForInline = false,
            ),
        )

        val thumbMap = buildMap {
            downsampleSharedWorkspaceThumbnail(chartPngBytes)?.let { bmp ->
                put(sharedWorkspaceThumbnailKey("/Projects/design/outputs/chart.png", chartModified), bmp)
            }
        }

        val roots = listOf(
            SharedWorkspaceRootUi(kind = "home", name = "主目录", path = "/Users/demo"),
            SharedWorkspaceRootUi(kind = "desktop", name = "桌面", path = "/Users/demo/Desktop"),
            SharedWorkspaceRootUi(kind = "downloads", name = "下载", path = "/Users/demo/Downloads"),
            SharedWorkspaceRootUi(kind = "root", name = "/", path = "/"),
        )

        val assistantMarkdown = """
            已完成新版分析仪表盘与说明文档，可直接点击打开或在工作区查看整组产物：

            - 交互报告：[dashboard.html](file:///Projects/design/outputs/dashboard.html#L10-L20)
            - 架构说明：[walkthrough.md](file:///Projects/design/outputs/walkthrough.md)
            - 指标图表：[chart.png](outputs/chart.png)
            - 设计规范：[spec.md](spec.md)
        """.trimIndent()

        val messages = listOf(
            ChatMessage(
                messageId = "u-1",
                role = "user",
                content = listOf(RemoteContent("text", "请生成新版 Q4 性能分析仪表盘、说明文档和指标图表")),
                timestamp = 1_700_000_000_000L,
            ),
            ChatMessage(
                messageId = "a-1",
                role = "assistant",
                content = listOf(
                    RemoteContent("text", assistantMarkdown),
                    RemoteContent(
                        type = "render",
                        text = "dashboard.html",
                        renderKind = "file_reference",
                        purpose = "output",
                        file = MessageFileReference(
                            fileName = "dashboard.html",
                            referenceId = dashboardRefId,
                        ),
                    ),
                ),
                timestamp = 1_700_000_005_000L,
            ),
        )

        fun sortedEntries(entries: List<SharedWorkspaceEntryUi>, sort: String): List<SharedWorkspaceEntryUi> {
            return if (normalizeSharedWorkspaceSort(sort) == "modified") {
                entries.sortedWith(
                    compareByDescending<SharedWorkspaceEntryUi> { it.isDirectory }
                        .thenByDescending { it.modifiedAtMs }
                        .thenBy { it.name.lowercase() },
                )
            } else {
                entries.sortedWith(
                    compareByDescending<SharedWorkspaceEntryUi> { it.isDirectory }
                        .thenBy { it.name.lowercase() },
                )
            }
        }

        fun resolveLocatePath(raw: String, cwd: String?): String {
            val trimmed = raw.trim()
            if (trimmed == dashboardRefId) return "/Projects/design/outputs/dashboard.html"
            val parsed = markdownFileLinkPath(trimmed) ?: trimmed
            if (parsed == dashboardRefId) return "/Projects/design/outputs/dashboard.html"
            return if (parsed.startsWith("/")) {
                sharedWorkspaceResolveRelativePath("", parsed)
            } else {
                sharedWorkspaceResolveRelativePath(cwd?.takeIf { it.isNotBlank() } ?: "/Projects/design", parsed)
            }
        }

        val state = mutableStateOf(
            RemoteState(
                hostId = "host-demo",
                hostName = "Mac Studio",
                deviceId = "device-demo",
                connection = RelayConnection.ONLINE,
                e2eReady = true,
                selectedRuntimeId = "rt-1",
                runtimes = mapOf(
                    "rt-1" to RuntimeSummary(
                        "rt-1",
                        "Q4 性能分析交付",
                        "/Projects/design",
                        "idle",
                        "sess-agy-1",
                        agentKind = "agy",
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
                sharedWorkspaceRoots = roots,
                sharedWorkspaceEntries = sortedEntries(designEntries, "name"),
                sharedWorkspaceCurrentPath = "/Projects/design",
                sharedWorkspaceParentPath = "/Projects",
                sharedWorkspaceThumbnails = thumbMap,
            ),
        )

        val queuedDownloads = mutableListOf<String>()
        val fetchedResources = CopyOnWriteArraySet<String>()
        val locatedCalls = mutableListOf<Triple<String, String?, Boolean>>()

        model.sharedWorkspaceTestHarness = object : SharedWorkspaceTestHarness {
            override fun onListDirectory(path: String, query: String, offset: Int) {
                val resolved = path.ifBlank { "/Projects/design" }
                val sort = normalizeSharedWorkspaceSort(state.value.sharedWorkspaceSort)
                val trimmedQuery = query.trim()
                val baseEntries = sortedEntries(entriesByPath[resolved].orEmpty(), sort)
                val filtered = if (trimmedQuery.isEmpty()) baseEntries else {
                    val q = trimmedQuery.lowercase()
                    baseEntries.filter { it.name.lowercase().contains(q) }
                }
                val safeOffset = offset.coerceAtLeast(0)
                val page = filtered.drop(safeOffset).take(200)
                val truncated = (safeOffset + page.size) < filtered.size
                state.value = state.value.copy(
                    sharedWorkspaceCurrentPath = resolved,
                    sharedWorkspaceParentPath = if (resolved == "/") null else sharedWorkspaceParentDirectory(resolved),
                    sharedWorkspaceSearchQuery = trimmedQuery,
                    sharedWorkspaceEntries = page,
                    sharedWorkspaceTotalEntries = filtered.size,
                    sharedWorkspaceTruncated = truncated,
                    sharedWorkspaceLoading = false,
                    sharedWorkspaceLoadingMore = false,
                    sharedWorkspaceError = null,
                )
            }

            override fun onSetSort(sort: String) {
                val normalized = normalizeSharedWorkspaceSort(sort)
                val targetSort = if (normalized == state.value.sharedWorkspaceSort) {
                    if (normalized == "modified") "name" else "modified"
                } else {
                    normalized
                }
                val curPath = state.value.sharedWorkspaceCurrentPath
                val reordered = sortedEntries(entriesByPath[curPath].orEmpty(), targetSort)
                state.value = state.value.copy(
                    sharedWorkspaceSort = targetSort,
                    sharedWorkspaceEntries = reordered,
                )
            }

            override fun onLocate(path: String, cwd: String?, openPreviewIfFile: Boolean): Boolean {
                locatedCalls += Triple(path, cwd, openPreviewIfFile)
                val resolved = resolveLocatePath(path, cwd)
                val sort = normalizeSharedWorkspaceSort(state.value.sharedWorkspaceSort)
                if (entriesByPath.containsKey(resolved)) {
                    val sorted = sortedEntries(entriesByPath[resolved].orEmpty(), sort)
                    state.value = state.value.copy(
                        sharedWorkspaceCurrentPath = resolved,
                        sharedWorkspaceParentPath = if (resolved == "/") null else sharedWorkspaceParentDirectory(resolved),
                        sharedWorkspaceSearchQuery = "",
                        sharedWorkspaceEntries = sorted,
                        sharedWorkspaceTotalEntries = sorted.size,
                        sharedWorkspaceTruncated = false,
                        sharedWorkspaceHighlightedPath = null,
                        sharedWorkspacePreviewFile = null,
                        sharedWorkspacePreviewLoading = false,
                        sharedWorkspaceLoading = false,
                        sharedWorkspaceError = null,
                    )
                    return true
                }
                val dir = sharedWorkspaceParentDirectory(resolved)
                val dirEntries = sortedEntries(entriesByPath[dir].orEmpty(), sort)
                val entry = dirEntries.firstOrNull { it.path == resolved } ?: return false
                val preview = if (openPreviewIfFile && entry.previewKind != "none") filesByPath[resolved] else null
                state.value = state.value.copy(
                    sharedWorkspaceCurrentPath = dir,
                    sharedWorkspaceParentPath = if (dir == "/") null else sharedWorkspaceParentDirectory(dir),
                    sharedWorkspaceSearchQuery = "",
                    sharedWorkspaceEntries = dirEntries,
                    sharedWorkspaceTotalEntries = dirEntries.size,
                    sharedWorkspaceTruncated = false,
                    sharedWorkspaceHighlightedPath = resolved,
                    sharedWorkspacePreviewFile = preview,
                    sharedWorkspacePreviewLoading = false,
                    sharedWorkspaceLoading = false,
                    sharedWorkspaceError = null,
                )
                return true
            }

            override fun onScanDependencies(path: String) {
                val deps = when (path) {
                    "/Projects/design/outputs/dashboard.html" -> dashboardDeps
                    "/Projects/design/outputs/walkthrough.md" -> walkthroughDeps
                    else -> emptyList()
                }
                state.value = state.value.copy(
                    sharedWorkspaceDependencies = deps,
                    sharedWorkspaceDependenciesPath = path,
                    sharedWorkspaceDependenciesLoading = false,
                    sharedWorkspaceDependenciesTotalBytes = deps.filter { it.exists }.sumOf { it.sizeBytes },
                )
            }

            override fun onFetchResource(
                path: String,
                maxBytes: Int,
                thumbnailMaxPx: Int?,
                onResult: (SharedWorkspaceResourceFetchResult) -> Unit,
            ) {
                fetchedResources.add(path)
                val result = when (path) {
                    "/Projects/design/outputs/styles.css" ->
                        SharedWorkspaceResourceFetchResult.Loaded(stylesCssBytes, "text/css; charset=utf-8")
                    "/Projects/design/outputs/chart.png" ->
                        SharedWorkspaceResourceFetchResult.Loaded(chartPngBytes, "image/png")
                    "/Projects/design/outputs/dashboard.html" ->
                        SharedWorkspaceResourceFetchResult.Loaded(dashboardHtmlBytes, "text/html; charset=utf-8")
                    "/Projects/design/outputs/walkthrough.md" ->
                        SharedWorkspaceResourceFetchResult.Loaded(walkthroughMdBytes, "text/markdown")
                    "/Projects/design/outputs/detail.md" ->
                        SharedWorkspaceResourceFetchResult.Loaded(detailMdBytes, "text/markdown")
                    "/Projects/design/outputs/metrics-big.json" ->
                        SharedWorkspaceResourceFetchResult.TooLarge(2_450_000L)
                    else ->
                        SharedWorkspaceResourceFetchResult.Error("File not found")
                }
                onResult(result)
            }

            override fun onReadFile(path: String) {
                state.value = state.value.copy(
                    sharedWorkspacePreviewFile = filesByPath[path],
                    sharedWorkspacePreviewLoading = false,
                )
            }

            override fun onClearPreview() {
                state.value = state.value.copy(
                    sharedWorkspacePreviewFile = null,
                    sharedWorkspacePreviewLoading = false,
                )
            }

            override fun onClearHighlight() {
                state.value = state.value.copy(sharedWorkspaceHighlightedPath = null)
            }

            override fun onDownloadFile(path: String): Boolean {
                queuedDownloads += path
                return true
            }
        }

        fun onSheetNode(matcher: SemanticsMatcher) =
            compose.onNode(hasAnyAncestor(hasTestTag("orbis-sheet-window")) and matcher)

        fun onAllSheetNodes(matcher: SemanticsMatcher) =
            compose.onAllNodes(hasAnyAncestor(hasTestTag("orbis-sheet-window")) and matcher)

        fun clickMarkdownLink(fullText: String, linkText: String, inSheet: Boolean = false, scrollToFirst: Boolean = false) {
            val matcher = if (inSheet) {
                hasAnyAncestor(hasTestTag("orbis-sheet-window")) and hasText(fullText, substring = true)
            } else {
                hasText(fullText, substring = true)
            }
            val node = if (scrollToFirst) compose.onNode(matcher).performScrollTo() else compose.onNode(matcher)
            compose.waitForIdle()
            val layouts = mutableListOf<TextLayoutResult>()
            node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            val layout = layouts.first()
            val textStr = layout.layoutInput.text.text
            val start = textStr.indexOf(linkText)
            assertTrue("Expected link '$linkText' inside '$textStr'", start >= 0)
            val mid = start + (linkText.length / 2).coerceIn(0, linkText.length - 1)
            val box = layout.getBoundingBox(mid)
            node.performTouchInput { click(box.center) }
        }

        try {
            compose.setContent {
                OrbisTheme(darkTheme = true) {
                    AgentTheme(AgentBrand.Agy) {
                        ChatScreen(state = state.value, model = model)
                    }
                }
            }

            // 1. Chat screen with AGY file:// & relative links, file_reference card, and outputs group pill
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("交互报告：dashboard.html").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("交互报告：dashboard.html").assertIsDisplayed()
            compose.onNodeWithText("架构说明：walkthrough.md").assertIsDisplayed()
            compose.onNodeWithText("指标图表：chart.png").assertIsDisplayed()
            compose.onNodeWithText("设计规范：spec.md").assertIsDisplayed()
            compose.onNodeWithTag("message-file-reference").assertIsDisplayed()
            compose.onNodeWithContentDescription("在工作区查看所在目录").assertIsDisplayed()
            compose.onNodeWithText("outputs").assertIsDisplayed()
            compose.onNodeWithText("3 个文件").assertIsDisplayed()
            capture("and-ws-nav-01-chat-agy-links").recycle()

            // 2. Click dashboard.html link -> Workspace opens directly to live HTML WebView preview
            clickMarkdownLink(fullText = "交互报告：dashboard.html", linkText = "dashboard.html")
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("依赖 (4)")).fetchSemanticsNodes().isNotEmpty()
            }
            onSheetNode(hasText("dashboard.html")).assertIsDisplayed()
            onSheetNode(hasText("依赖 (4)")).assertIsDisplayed()
            onSheetNode(hasText("含 1 个较大依赖")).assertIsDisplayed()
            onSheetNode(hasText("加载全部依赖")).assertIsDisplayed()
            compose.waitUntil(6_000) {
                fetchedResources.contains("/Projects/design/outputs/styles.css") &&
                    fetchedResources.contains("/Projects/design/outputs/chart.png")
            }
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            SystemClock.sleep(1_800)
            capture("and-ws-nav-02-html-live-preview").recycle()

            // 3. Click 依赖 (4) chip -> Dependency overlay opens, verify items & queue file + existing deps
            onSheetNode(hasText("依赖 (4)")).performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("本地依赖")).fetchSemanticsNodes().isNotEmpty()
            }
            onSheetNode(hasText("本地依赖")).assertIsDisplayed()
            onSheetNode(hasText("styles.css")).assertIsDisplayed()
            onSheetNode(hasText("chart.png")).assertIsDisplayed()
            onSheetNode(hasText("missing-logo.svg")).assertIsDisplayed()
            onAllSheetNodes(hasText("加载全部依赖")).onLast().assertIsDisplayed()
            onSheetNode(hasText("下载文件及依赖")).assertIsDisplayed()
            capture("and-ws-nav-03-html-dependencies").recycle()

            queuedDownloads.clear()
            onSheetNode(hasText("下载文件及依赖")).performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("本地依赖")).fetchSemanticsNodes().isEmpty()
            }
            assertEquals(4, queuedDownloads.size)
            assertTrue(queuedDownloads.contains("/Projects/design/outputs/dashboard.html"))
            assertTrue(queuedDownloads.contains("/Projects/design/outputs/styles.css"))
            assertTrue(queuedDownloads.contains("/Projects/design/outputs/chart.png"))
            assertTrue(queuedDownloads.contains("/Projects/design/outputs/metrics-big.json"))
            assertFalse(queuedDownloads.contains("/Projects/design/outputs/missing-logo.svg"))

            // 4. Back to directory -> Lands in /Projects/design/outputs with dashboard.html highlighted
            onSheetNode(hasContentDescription("返回目录")).performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("工作区")).fetchSemanticsNodes().isNotEmpty()
            }
            assertEquals("/Projects/design/outputs", state.value.sharedWorkspaceCurrentPath)
            assertEquals("/Projects/design/outputs/dashboard.html", state.value.sharedWorkspaceHighlightedPath)
            assertEquals("archive.zip", state.value.sharedWorkspaceEntries.first().name)
            onSheetNode(hasText("dashboard.html")).assertIsDisplayed()
            onSheetNode(hasText("archive.zip")).assertIsDisplayed()
            capture("and-ws-nav-04-dir-highlighted").recycle()

            // 5. Toggle sort (name -> modified) & multi-select 2 files -> verify batch bar
            onSheetNode(hasContentDescription("按名称排序")).performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasContentDescription("按最新修改排序")).fetchSemanticsNodes().isNotEmpty()
            }
            assertEquals("modified", state.value.sharedWorkspaceSort)
            assertEquals(
                listOf("dashboard.html", "walkthrough.md", "chart.png"),
                state.value.sharedWorkspaceEntries.take(3).map { it.name },
            )
            onSheetNode(hasContentDescription("多选")).performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("已选 0 项")).fetchSemanticsNodes().isNotEmpty()
            }
            onSheetNode(hasText("dashboard.html")).performClick()
            onSheetNode(hasText("chart.png")).performClick()
            onSheetNode(hasText("已选 2 项")).assertIsDisplayed()
            onSheetNode(hasText("下载 (2)")).assertIsDisplayed()
            onSheetNode(hasText("引用 (2)")).assertIsDisplayed()
            capture("and-ws-nav-05-multiselect-batch").recycle()

            onSheetNode(hasText("取消")).performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("工作区")).fetchSemanticsNodes().isNotEmpty()
            }

            // 6. Open walkthrough.md -> Markdown preview with local image ./chart.png + 依赖 (2) + sibling switcher
            onSheetNode(hasText("walkthrough.md")).performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("工作区文件导航说明")).fetchSemanticsNodes().isNotEmpty() &&
                    onAllSheetNodes(hasText("依赖 (2)")).fetchSemanticsNodes().isNotEmpty() &&
                    onAllSheetNodes(hasContentDescription("性能架构图")).fetchSemanticsNodes().isNotEmpty()
            }
            onSheetNode(hasText("工作区文件导航说明")).assertIsDisplayed()
            onSheetNode(hasContentDescription("性能架构图")).assertIsDisplayed()
            onSheetNode(hasText("依赖 (2)")).assertIsDisplayed()
            onSheetNode(hasText("上一项")).assertIsDisplayed()
            onSheetNode(hasText("下一项")).assertIsDisplayed()
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            SystemClock.sleep(1_000)
            capture("and-ws-nav-06-markdown-local-image").recycle()

            // 7. Click relative link 详细设计文档 inside walkthrough.md -> Navigates to detail.md with 返回上一文件
            clickMarkdownLink(
                fullText = "点击相对链接直接跳转：详细设计文档",
                linkText = "详细设计文档",
                inSheet = true,
                scrollToFirst = true,
            )
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasContentDescription("返回上一文件")).fetchSemanticsNodes().isNotEmpty() &&
                    onAllSheetNodes(hasText("你已通过 Markdown 相对链接", substring = true)).fetchSemanticsNodes().isNotEmpty()
            }
            onSheetNode(hasText("detail.md")).assertIsDisplayed()
            onSheetNode(hasContentDescription("返回上一文件")).assertIsDisplayed()
            onSheetNode(hasText("你已通过 Markdown 相对链接", substring = true)).assertIsDisplayed()
            capture("and-ws-nav-07-markdown-relative-nav").recycle()

            onSheetNode(hasContentDescription("返回上一文件")).performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("walkthrough.md")).fetchSemanticsNodes().isNotEmpty() &&
                    onAllSheetNodes(hasContentDescription("返回目录")).fetchSemanticsNodes().isNotEmpty()
            }
            onSheetNode(hasText("工作区文件导航说明")).assertIsDisplayed()

            onSheetNode(hasText("回对话")).performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithTag("orbis-sheet-window").fetchSemanticsNodes().isEmpty()
            }

            // 8. Back in chat -> Click outputs multi-file group pill -> Opens directly to /Projects/design/outputs
            compose.onNodeWithText("outputs").assertIsDisplayed().performClick()
            compose.waitUntil(5_000) {
                onAllSheetNodes(hasText("工作区")).fetchSemanticsNodes().isNotEmpty() &&
                    onAllSheetNodes(hasText("dashboard.html")).fetchSemanticsNodes().isNotEmpty()
            }
            assertEquals(Triple("/Projects/design/outputs", "/Projects/design", false), locatedCalls.last())
            assertEquals("/Projects/design/outputs", state.value.sharedWorkspaceCurrentPath)
            assertNull(state.value.sharedWorkspacePreviewFile)
            onSheetNode(hasText("工作区")).assertIsDisplayed()
            onAllSheetNodes(hasText("outputs")).onLast().assertIsDisplayed()
            onSheetNode(hasText("dashboard.html")).assertIsDisplayed()
            onSheetNode(hasText("walkthrough.md")).assertIsDisplayed()
            capture("and-ws-nav-08-chat-group-pill").recycle()
        } finally {
            compose.runOnIdle { owner.clear() }
            app.dispose()
        }
    }

    @Test
    fun phoneOfflineDownloadsDependenciesAndExportRegression() {
        AppLocalization.select(AppLanguage.Chinese)
        val context = compose.activity
        val downloadsDir = File(context.filesDir, Environment.DIRECTORY_DOWNLOADS).apply { mkdirs() }
        val stagedFiles = mutableListOf<File>()

        fun sha256Hex(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

        fun stageFile(fileName: String, bytes: ByteArray): File {
            val file = File(downloadsDir, "orbis-offline-test-$fileName")
            file.writeBytes(bytes)
            stagedFiles += file
            return file
        }

        val chartPngBytes = run {
            val bmp = Bitmap.createBitmap(640, 360, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            canvas.drawColor(android.graphics.Color.rgb(241, 245, 249))
            val cardPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = android.graphics.Color.WHITE }
            canvas.drawRoundRect(RectF(16f, 16f, 624f, 344f), 24f, 24f, cardPaint)
            val titlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = android.graphics.Color.rgb(15, 23, 42)
                textSize = 24f
                isFakeBoldText = true
            }
            canvas.drawText("Offline Q4 Latency & SLA", 44f, 62f, titlePaint)
            val colors = listOf(
                android.graphics.Color.rgb(79, 70, 229),
                android.graphics.Color.rgb(13, 148, 136),
                android.graphics.Color.rgb(245, 158, 11),
                android.graphics.Color.rgb(16, 185, 129),
            )
            val ratios = listOf(0.45f, 0.68f, 0.82f, 0.95f)
            ratios.forEachIndexed { idx, ratio ->
                val left = 68f + idx * 130f
                val top = 296f - 190f * ratio
                val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = colors[idx] }
                canvas.drawRoundRect(RectF(left, top, left + 76f, 296f), 12f, 12f, barPaint)
            }
            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            bmp.recycle()
            out.toByteArray()
        }

        val stylesCssBytes = """
            * { box-sizing: border-box; margin: 0; padding: 0; }
            body {
              font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "Roboto", sans-serif;
              background: #f1f5f9;
              color: #0f172a;
              padding-bottom: 20px;
            }
            .hero {
              background: linear-gradient(135deg, #312e81 0%, #4f46e5 58%, #0d9488 100%);
              color: #ffffff;
              padding: 22px 20px 26px;
              border-bottom-left-radius: 22px;
              border-bottom-right-radius: 22px;
            }
            .hero h1 { font-size: 22px; font-weight: 700; margin-bottom: 6px; }
            .content { padding: 16px; display: flex; flex-direction: column; gap: 14px; }
            .card {
              background: #ffffff;
              border-radius: 16px;
              padding: 14px 16px;
              border: 1px solid #e2e8f0;
            }
            .chart-img { width: 100%; height: auto; border-radius: 12px; display: block; }
        """.trimIndent().toByteArray(Charsets.UTF_8)

        val metricsJsonBytes = """
            {"quarter":"Q4","sla":"99.4%","p95Ms":42}
        """.trimIndent().toByteArray(Charsets.UTF_8)

        val dashboardHtmlBytes = """
            <!doctype html>
            <html lang="zh-CN">
            <head>
              <meta charset="utf-8">
              <meta name="viewport" content="width=device-width, initial-scale=1">
              <title>Orbis Offline Report</title>
              <link rel="stylesheet" href="./styles.css">
            </head>
            <body>
              <header class="hero">
                <h1>Orbis Q4 离线性能报告</h1>
                <p id="summary">本地已下载资源离线渲染</p>
              </header>
              <main class="content">
                <section class="card">
                  <img id="chart" src="./chart.png" alt="Metrics Chart" class="chart-img">
                </section>
              </main>
              <script>
                window.addEventListener("load", function() {
                  var hero = document.querySelector(".hero");
                  var img = document.getElementById("chart");
                  var cssOk = hero && getComputedStyle(hero).backgroundImage.indexOf("gradient") >= 0;
                  var imgOk = img && img.complete && img.naturalWidth > 0;
                  fetch("./metrics-big.json").then(function(r) { return r.json(); }).then(function(d) {
                    var el = document.getElementById("summary");
                    if (el && d && d.sla) el.textContent = "SLA " + d.sla + " · P95 " + d.p95Ms + "ms";
                    document.title = "Orbis" + (cssOk ? "|css" : "") + (imgOk ? "|img" : "") + (d && d.p95Ms === 42 ? "|json" : "");
                  }).catch(function() {
                    document.title = "Orbis" + (cssOk ? "|css" : "") + (imgOk ? "|img" : "");
                  });
                });
              </script>
            </body>
            </html>
        """.trimIndent().toByteArray(Charsets.UTF_8)

        val walkthroughMdBytes = """
            # 工作区离线文档导航

            本地下载的架构图表自动按相对路径离线加载：

            ![性能架构图](./chart.png)

            - 完全离线渲染，无需连接 Host
            - 点击相对链接直接跳转：[详细设计文档](./detail.md)
        """.trimIndent().toByteArray(Charsets.UTF_8)

        val detailMdBytes = """
            # 详细设计文档

            你已通过离线 Markdown 相对链接在本地下载阅读器中完成跳转，点击左上角返回键可回到上一篇文档。
        """.trimIndent().toByteArray(Charsets.UTF_8)

        fun findWebView(view: View): WebView? = view as? WebView ?: (view as? ViewGroup)?.let { group ->
            (0 until group.childCount).firstNotNullOfOrNull { findWebView(group.getChildAt(it)) }
        }

        fun clickMarkdownLink(fullText: String, linkText: String) {
            val node = compose.onNode(hasText(fullText, substring = true))
            compose.waitForIdle()
            val layouts = mutableListOf<TextLayoutResult>()
            node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(layouts) }
            val layout = layouts.first()
            val textStr = layout.layoutInput.text.text
            val start = textStr.indexOf(linkText)
            assertTrue("Expected link '$linkText' inside '$textStr'", start >= 0)
            val mid = start + (linkText.length / 2).coerceIn(0, linkText.length - 1)
            val box = layout.getBoundingBox(mid)
            node.performTouchInput { click(box.center) }
        }

        try {
            val hostId = "host-offline"
            val now = System.currentTimeMillis()
            val dashboardFile = stageFile("dashboard.html", dashboardHtmlBytes)
            val walkthroughFile = stageFile("walkthrough.md", walkthroughMdBytes)
            val stylesFile = stageFile("styles.css", stylesCssBytes)
            val chartFile = stageFile("chart.png", chartPngBytes)
            val metricsFile = stageFile("metrics-big.json", metricsJsonBytes)
            val detailFile = stageFile("detail.md", detailMdBytes)

            fun mkDownload(
                taskId: String,
                name: String,
                sourcePath: String,
                mime: String,
                file: File,
                bytes: ByteArray,
                createdAt: Long,
            ) = ArtifactDownload(
                taskId = taskId,
                runtimeId = hostId,
                hostId = hostId,
                displayName = name,
                sourcePath = sourcePath,
                status = "completed",
                receivedBytes = bytes.size.toLong(),
                savedLocation = file.absolutePath,
                artifact = RemoteArtifact(
                    artifactId = "art-$taskId",
                    fileName = name,
                    mimeType = mime,
                    size = bytes.size.toLong(),
                    sha256 = sha256Hex(bytes),
                    path = sourcePath,
                ),
                createdAt = createdAt,
            )

            val downloads = listOf(
                mkDownload("offline-dashboard", "dashboard.html", "/Projects/design/outputs/dashboard.html", "text/html; charset=utf-8", dashboardFile, dashboardHtmlBytes, now),
                mkDownload("offline-walkthrough", "walkthrough.md", "/Projects/design/outputs/walkthrough.md", "text/markdown", walkthroughFile, walkthroughMdBytes, now - 1_000L),
                mkDownload("offline-styles", "styles.css", "/Projects/design/outputs/styles.css", "text/css; charset=utf-8", stylesFile, stylesCssBytes, now - 2_000L),
                mkDownload("offline-chart", "chart.png", "/Projects/design/outputs/chart.png", "image/png", chartFile, chartPngBytes, now - 3_000L),
                mkDownload("offline-metrics", "metrics-big.json", "/Projects/design/outputs/metrics-big.json", "application/json", metricsFile, metricsJsonBytes, now - 4_000L),
                mkDownload("offline-detail", "detail.md", "/Projects/design/outputs/detail.md", "text/markdown", detailFile, detailMdBytes, now - 5_000L),
            ).associateBy { it.taskId }

            val offlineState = RemoteState(
                hostId = hostId,
                hostName = "Offline Studio",
                connection = RelayConnection.OFFLINE,
                e2eReady = false,
                downloads = downloads,
            )

            compose.setContent {
                OrbisTheme(darkTheme = true) {
                    DownloadedFileReaderHost(offlineState) { open ->
                        AllDownloadsScreen(
                            state = offlineState,
                            onBack = {},
                            onBrowse = {},
                            onBrowseInto = {},
                            onBrowseUp = {},
                            onDismissBrowse = {},
                            onDownload = {},
                            onRetry = {},
                            onCancel = {},
                            onDelete = {},
                            onOpen = open,
                        )
                    }
                }
            }

            // 1. Open downloaded dashboard.html 100% offline -> CSS + chart.png + metrics-big.json render via sourcePath mapping
            compose.onNodeWithTag("download-card-offline-dashboard").assertIsDisplayed().performClick()
            compose.waitUntil(15_000) {
                compose.runOnIdle { findWebView(compose.activity.window.decorView)?.title == "Orbis|css|img|json" }
            }
            compose.waitUntil(8_000) {
                compose.onAllNodesWithTag("download-share-export-menu").fetchSemanticsNodes().isNotEmpty()
            }
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            SystemClock.sleep(800)
            capture("and-offline-01-html-rendered").recycle()

            // 2. Tap Share -> Export menu opens with 导出单文件 HTML, 打包分享 (.zip), 仅分享原文件
            compose.onNodeWithTag("download-share-export-menu").performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithTag("download-export-standalone-html").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithTag("download-export-standalone-html").assertIsDisplayed()
            compose.onNodeWithText("导出单文件 HTML").assertIsDisplayed()
            compose.onNodeWithTag("download-export-zip").assertIsDisplayed()
            compose.onNodeWithText("打包分享 (.zip)").assertIsDisplayed()
            compose.onNodeWithTag("download-share-original").assertIsDisplayed()
            compose.onNodeWithText("仅分享原文件").assertIsDisplayed()
            capture("and-offline-02-export-menu").recycle()

            // Dismiss menu and go back to Downloads list
            compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithTag("download-export-standalone-html").fetchSemanticsNodes().isEmpty()
            }
            compose.onNodeWithContentDescription(L10n.tr("返回")).performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithTag("download-card-offline-walkthrough").fetchSemanticsNodes().isNotEmpty()
            }

            // 3. Open downloaded walkthrough.md 100% offline -> local ./chart.png renders inline
            compose.onNodeWithTag("download-card-offline-walkthrough").assertIsDisplayed().performClick()
            compose.waitUntil(8_000) {
                compose.onAllNodesWithText("工作区离线文档导航").fetchSemanticsNodes().isNotEmpty() &&
                    compose.onAllNodesWithContentDescription("性能架构图").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("工作区离线文档导航").assertIsDisplayed()
            compose.onNodeWithContentDescription("性能架构图").assertIsDisplayed()
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            SystemClock.sleep(800)
            capture("and-offline-03-md-local-image").recycle()

            // 4. Click relative link 详细设计文档 -> navigates in-page to downloaded detail.md, Back pops to walkthrough.md
            clickMarkdownLink(fullText = "点击相对链接直接跳转：详细设计文档", linkText = "详细设计文档")
            compose.waitUntil(8_000) {
                compose.onAllNodesWithText("你已通过离线 Markdown 相对链接", substring = true).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("detail.md").assertIsDisplayed()
            compose.onNodeWithText("你已通过离线 Markdown 相对链接", substring = true).assertIsDisplayed()
            capture("and-offline-04-md-relative-nav").recycle()

            compose.onNodeWithContentDescription(L10n.tr("返回")).performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("工作区离线文档导航").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("walkthrough.md").assertIsDisplayed()
        } finally {
            stagedFiles.forEach { runCatching { it.delete() } }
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

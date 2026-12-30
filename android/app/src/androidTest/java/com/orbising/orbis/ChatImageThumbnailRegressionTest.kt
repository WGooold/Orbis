// Orbis 测试用途（场景与判定见本文件断言）：
// - CHAT-IMAGE-THUMB-01 模拟器手动视觉回归：覆盖用户附件缩略图、助手输出/artifact 缩略图、
//   单条消息 4 张上限（第 5 张不请求缩略图直接展示文件行）、超大图降级与 PNG/WebP 全屏查看。
package com.orbising.orbis

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.os.Handler
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeRight
import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.CoroutineScope
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

private class ThumbnailRegressionHost(scope: CoroutineScope) {
    companion object {
        val USER_1 = "orbis-message-file:" + "1".repeat(64)
        val USER_2 = "orbis-message-file:" + "2".repeat(64)
        val USER_3 = "orbis-message-file:" + "3".repeat(64)
        val USER_4 = "orbis-message-file:" + "4".repeat(64)
        val USER_5 = "orbis-message-file:" + "5".repeat(64)
        val PDF_REF = "orbis-message-file:" + "f".repeat(64)
        val OUT_1 = "orbis-message-file:" + "a".repeat(64)
        val OUT_2 = "orbis-message-file:" + "b".repeat(64)
        val OUT_3 = "orbis-message-file:" + "c".repeat(64)
        val OUT_4_ART = "11111111-2222-4333-8444-555555555554"
        val OUT_5 = "orbis-message-file:" + "e".repeat(64)
        val HUGE_REF = "orbis-message-file:" + "9".repeat(64)
    }

    private data class Spec(val width: Int, val height: Int, val title: String, val subtitle: String, val color: Int)

    val thumbnailRequestedKeys = CopyOnWriteArrayList<String>()
    val cancelledTransfers = CopyOnWriteArrayList<String>()
    @Volatile var stallAfterFirstChunk = false
    private val main = Handler(Looper.getMainLooper())
    private val fullTransfers = HashMap<String, ByteArray>()

    val preview: ChatFilePreview = ChatFilePreview(
        scope, "host",
        { msg -> answerPreview(msg); true },
        { false },
    ).apply { authenticated(supportsPreview = false, supportsNativePreview = true) }

    val thumbnails: ChatImageThumbnails = ChatImageThumbnails(
        scope,
        { msg -> answerThumbnail(msg); true },
        enableTimeouts = false,
    ).apply { authenticated(true) }

    private fun specFor(key: String): Spec = when (key) {
        USER_1 -> Spec(240, 160, "USER 1", "PNG 16:10", Color.rgb(41, 143, 138))
        USER_2 -> Spec(160, 220, "USER 2", "JPG Portrait", Color.rgb(214, 92, 71))
        USER_3 -> Spec(200, 200, "USER 3", "WebP Square", Color.rgb(115, 82, 199))
        USER_4 -> Spec(240, 150, "USER 4", "PNG Wide", Color.rgb(51, 117, 219))
        OUT_1 -> Spec(240, 160, "OUT 1", "Assistant PNG", Color.rgb(46, 158, 102))
        OUT_2 -> Spec(160, 220, "OUT 2", "Assistant JPG", Color.rgb(219, 138, 41))
        OUT_3 -> Spec(200, 200, "OUT 3", "Assistant WebP", Color.rgb(77, 92, 194))
        OUT_4_ART -> Spec(240, 150, "OUT 4", "Artifact PNG", Color.rgb(66, 87, 112))
        else -> Spec(240, 160, "IMAGE", "Preview", Color.rgb(64, 128, 204))
    }

    private fun renderCardBytes(width: Int, height: Int, title: String, subtitle: String, bgColor: Int, jpeg: Boolean): ByteArray {
        val bmp = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        canvas.drawColor(bgColor)
        val panelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(45, 255, 255, 255) }
        canvas.drawRoundRect(RectF(12f, 12f, width - 12f, height - 12f), 16f, 16f, panelPaint)
        val titlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            textSize = maxOf(18f, width * 0.13f)
            isFakeBoldText = true
        }
        val subPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.argb(230, 255, 255, 255)
            textSize = maxOf(12f, width * 0.075f)
        }
        canvas.drawText(title, 22f, height * 0.45f, titlePaint)
        canvas.drawText(subtitle, 22f, height * 0.68f, subPaint)
        val out = ByteArrayOutputStream()
        bmp.compress(if (jpeg) Bitmap.CompressFormat.JPEG else Bitmap.CompressFormat.PNG, 72, out)
        bmp.recycle()
        return out.toByteArray()
    }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun answerThumbnail(message: JsonObject) {
        if (message["type"]?.jsonPrimitive?.contentOrNull != "file.thumbnail.read") return
        val requestId = message["requestId"]?.jsonPrimitive?.contentOrNull ?: return
        val key = message["referenceId"]?.jsonPrimitive?.contentOrNull
            ?: message["artifactId"]?.jsonPrimitive?.contentOrNull
            ?: return
        val maxPx = (message["maxPx"]?.jsonPrimitive?.intOrNull ?: ChatImageThumbnails.DEFAULT_MAX_PX)
            .coerceIn(64, ChatImageThumbnails.MAX_PX)
        thumbnailRequestedKeys.add(key)
        main.post {
            if (key == HUGE_REF) {
                thumbnails.consume(buildJsonObject {
                    put("type", "file.thumbnail.result")
                    put("protocolVersion", PROTOCOL_VERSION)
                    put("requestId", requestId)
                    put("ok", false)
                    put("reason", "too_large")
                    put("originalSizeBytes", 20_000_000L)
                })
                return@post
            }
            val spec = specFor(key)
            val w = minOf(maxPx, spec.width)
            val h = minOf(maxPx, spec.height)
            val bytes = renderCardBytes(w, h, spec.title, spec.subtitle, spec.color, jpeg = true)
            thumbnails.consume(buildJsonObject {
                put("type", "file.thumbnail.result")
                put("protocolVersion", PROTOCOL_VERSION)
                put("requestId", requestId)
                put("ok", true)
                put("mimeType", "image/jpeg")
                put("width", w)
                put("height", h)
                put("originalSizeBytes", 420_000L)
                put("sizeBytes", bytes.size)
                put("sha256", sha256Hex(bytes))
                put("data", Base64.getEncoder().encodeToString(bytes))
            })
        }
    }

    private fun answerPreview(message: JsonObject) {
        val type = message["type"]?.jsonPrimitive?.contentOrNull ?: return
        if (type == "artifact.read") {
            val transferId = message["transferId"]?.jsonPrimitive?.contentOrNull ?: return
            val body = fullTransfers[transferId] ?: return
            val offset = message["offset"]?.jsonPrimitive?.intOrNull ?: 0
            val length = message["length"]?.jsonPrimitive?.intOrNull ?: (body.size - offset)
            if (stallAfterFirstChunk && offset > 0) return
            val end = minOf(body.size, offset + length)
            if (offset in 0 until end) {
                val slice = body.copyOfRange(offset, end)
                main.post { preview.consume(ArtifactChunkFrame("host", transferId, offset.toLong(), slice)) }
            }
            return
        }
        if (type != "runtime.command") return
        val command = message["command"]?.jsonObject ?: return
        val cmdType = command["type"]?.jsonPrimitive?.contentOrNull ?: return
        if (cmdType == "artifact.cancel") {
            command["transferId"]?.jsonPrimitive?.contentOrNull?.let { cancelledTransfers.add(it) }
            return
        }
        if (cmdType != "file.download" && cmdType != "artifact.download") return
        val commandId = message["commandId"]?.jsonPrimitive?.contentOrNull ?: return
        val ref = command["path"]?.jsonPrimitive?.contentOrNull
        val artId = command["artifactId"]?.jsonPrimitive?.contentOrNull
        val key = ref ?: artId ?: return
        val spec = specFor(key)
        val rawPng = renderCardBytes(720, 480, "${spec.title} · 原图", "Full-res verified preview", spec.color, jpeg = false)
        val fullPng = if (stallAfterFirstChunk && rawPng.size <= ChatFilePreview.RANGE_BYTES) {
            rawPng + ByteArray(ChatFilePreview.RANGE_BYTES + 4096 - rawPng.size)
        } else rawPng
        val transferId = UUID.randomUUID().toString()
        fullTransfers[transferId] = fullPng
        main.post {
            preview.consume(buildJsonObject {
                put("type", "file.preview.started")
                put("protocolVersion", PROTOCOL_VERSION)
                put("runtimeId", "host")
                put("commandId", commandId)
                put("transferId", transferId)
                if (ref != null) {
                    put("referenceId", ref)
                    put("artifactId", UUID.randomUUID().toString())
                } else if (artId != null) {
                    put("artifactId", artId)
                }
                put("format", command["previewFormat"]?.jsonPrimitive?.contentOrNull ?: "png")
                put("size", fullPng.size)
                put("sha256", sha256Hex(fullPng))
            })
        }
    }
}

class ChatImageThumbnailRegressionTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private fun captureScreenshot(fileName: String) {
        compose.waitForIdle()
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.uiAutomation.takeScreenshot()?.let { screenshot ->
            val file = File(instrumentation.targetContext.getExternalFilesDir(null), fileName)
            file.outputStream().use { screenshot.compress(Bitmap.CompressFormat.PNG, 100, it) }
            screenshot.recycle()
        }
    }

    @Test fun rendersBoundedThumbnailsEnforcesFourPerMessageCapAndOpensFullScreen() {
        fun refBlock(name: String, refId: String, purpose: String? = null) = RemoteContent(
            type = "render", text = name, renderKind = "file_reference",
            file = MessageFileReference(fileName = name, referenceId = refId),
            purpose = purpose,
        )

        val userBatch = ChatMessage(
            messageId = "thumb-user-batch", role = "user", timestamp = 1L,
            content = listOf(
                RemoteContent(type = "text", text = "发了 5 张截图和 1 份 PDF，前 4 张看缩略图，第 5 张不加载缩略图："),
                refBlock("user-1.png", ThumbnailRegressionHost.USER_1),
                refBlock("notes.pdf", ThumbnailRegressionHost.PDF_REF),
                refBlock("user-2.jpg", ThumbnailRegressionHost.USER_2),
                refBlock("user-3.webp", ThumbnailRegressionHost.USER_3),
                refBlock("user-4.png", ThumbnailRegressionHost.USER_4),
                refBlock("user-5.png", ThumbnailRegressionHost.USER_5),
            ),
        )
        val assistantBatch = ChatMessage(
            messageId = "thumb-assistant-batch", role = "assistant", timestamp = 2L,
            content = listOf(
                RemoteContent(type = "text", text = "已输出 5 张效果图（前 4 张展示缩略图，第 5 张保留紧凑文件行）：\n- outputs/out-1.png ~ outputs/out-5.png"),
                refBlock("out-1.png", ThumbnailRegressionHost.OUT_1, purpose = "output"),
                refBlock("out-2.jpg", ThumbnailRegressionHost.OUT_2, purpose = "output"),
                refBlock("out-3.webp", ThumbnailRegressionHost.OUT_3, purpose = "output"),
                RemoteContent(
                    type = "artifact",
                    artifact = RemoteArtifact(
                        artifactId = ThumbnailRegressionHost.OUT_4_ART,
                        fileName = "out-4.png", mimeType = "image/png", size = 312_000L,
                    ),
                ),
                refBlock("out-5.png", ThumbnailRegressionHost.OUT_5, purpose = "output"),
            ),
        )
        val userHuge = ChatMessage(
            messageId = "thumb-user-huge", role = "user", timestamp = 3L,
            content = listOf(
                RemoteContent(type = "text", text = "这张超大图超过 16 MiB 上限，应自动降级为普通文件卡片："),
                refBlock("huge.png", ThumbnailRegressionHost.HUGE_REF),
            ),
        )
        val messages = listOf(userBatch, assistantBatch, userHuge)

        lateinit var host: ThumbnailRegressionHost
        val downloadedNames = CopyOnWriteArrayList<String>()

        compose.setContent {
            val scope = rememberCoroutineScope()
            val fake = remember(scope) { ThumbnailRegressionHost(scope) }
            val actions = remember(fake) {
                FilePreviewActions(
                    preview = fake.preview,
                    session = "session-thumb",
                    open = { key -> fake.preview.open(key) },
                    thumbnails = fake.thumbnails,
                    openFullScreen = { key, thumb -> fake.preview.open(key, fullScreen = true, thumbnail = thumb) },
                    openThumbnail = { key, bytes -> fake.preview.openThumbnail(key, bytes) },
                )
            }
            val listState = rememberLazyListState()
            SideEffect { host = fake }
            OrbisTheme {
                ChatFilePreviewHost(actions) {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier
                            .fillMaxSize()
                            .background(MaterialTheme.colorScheme.background)
                            .systemBarsPadding()
                            .testTag("thumb-regression-list"),
                        contentPadding = PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        items(messages.size, key = { messages[it].messageId }) { msgIndex ->
                            RegressionMessageCard(
                                message = messages[msgIndex],
                                onDownload = { name -> downloadedNames.add(name) },
                            )
                        }
                    }
                }
            }
        }

        val list = compose.onNodeWithTag("thumb-regression-list")
        // 1. User bubble: wait for first 4 user thumbnails to load and verify 5th user image stays as file card.
        compose.waitUntil(10_000) {
            listOf(
                ThumbnailRegressionHost.USER_1, ThumbnailRegressionHost.USER_2,
                ThumbnailRegressionHost.USER_3, ThumbnailRegressionHost.USER_4,
            ).all { host.thumbnails.state(ChatFilePreview.Source(reference = it)) is ChatImageThumbnails.EntryState.Ready }
        }
        compose.onNodeWithContentDescription("user-1.png").assertIsDisplayed()
        compose.onNodeWithText("notes.pdf").assertIsDisplayed()
        compose.onNodeWithText("user-5.png").assertIsDisplayed()
        captureScreenshot("thumb-android-01-user-bubble.png")

        // 2. Scroll to assistant batch (index 1) and verify first 4 output/artifact thumbnails load while 5th stays file card.
        list.performScrollToIndex(1)
        compose.waitUntil(10_000) {
            val refsReady = listOf(
                ThumbnailRegressionHost.OUT_1, ThumbnailRegressionHost.OUT_2, ThumbnailRegressionHost.OUT_3,
            ).all { host.thumbnails.state(ChatFilePreview.Source(reference = it)) is ChatImageThumbnails.EntryState.Ready }
            val artReady = host.thumbnails.state(ChatFilePreview.Source(artifactId = ThumbnailRegressionHost.OUT_4_ART)) is ChatImageThumbnails.EntryState.Ready
            refsReady && artReady
        }
        compose.onNodeWithContentDescription("out-1.png").assertIsDisplayed()
        compose.onNodeWithContentDescription("out-3.webp").assertIsDisplayed()
        captureScreenshot("thumb-android-02-assistant-outputs.png")

        // 3. Tap PNG thumbnail (out-1.png) -> opens full-screen verified full-res preview.
        compose.onNodeWithContentDescription("out-1.png").performClick()
        compose.waitUntil(10_000) {
            host.preview.selection.value?.let { it.fullScreen && it.phase == ChatFilePreview.Phase.READY } == true
        }
        compose.onNodeWithTag("chat-file-preview-reader").assertIsDisplayed()
        captureScreenshot("thumb-android-03-fullscreen-png.png")
        compose.onNodeWithContentDescription("返回").performClick()
        compose.waitUntil(5_000) { host.preview.selection.value?.fullScreen != true }

        // 4. Tap WebP thumbnail (out-3.webp) -> opens thumbnail-only full-screen viewer immediately.
        compose.onNodeWithContentDescription("out-3.webp").performClick()
        compose.waitUntil(5_000) {
            host.preview.selection.value?.let { it.fullScreen && it.thumbnailOnly && it.phase == ChatFilePreview.Phase.READY } == true
        }
        compose.onNodeWithTag("chat-file-preview-reader").assertIsDisplayed()
        captureScreenshot("thumb-android-04-fullscreen-webp.png")
        compose.onNodeWithContentDescription("返回").performClick()
        compose.waitUntil(5_000) { host.preview.selection.value?.fullScreen != true }

        // 5. Scroll down to reveal bottom of assistant card (out-4, out-5.png) and oversized user bubble (huge.png).
        list.performTouchInput { swipeUp(startY = bottom * 0.7f, endY = top + (bottom - top) * 0.25f) }
        compose.waitUntil(10_000) {
            host.thumbnails.state(ChatFilePreview.Source(reference = ThumbnailRegressionHost.HUGE_REF)) is ChatImageThumbnails.EntryState.Failed
        }
        compose.onNodeWithText("out-5.png").assertIsDisplayed()
        compose.onNodeWithText("huge.png").assertIsDisplayed()
        captureScreenshot("thumb-android-05-bottom-degraded.png")

        // Verify per-message 4-image cap: neither user-5.png nor out-5.png ever emitted a thumbnail request!
        assertFalse("user-5.png must not request a thumbnail", ThumbnailRegressionHost.USER_5 in host.thumbnailRequestedKeys)
        assertFalse("out-5.png must not request a thumbnail", ThumbnailRegressionHost.OUT_5 in host.thumbnailRequestedKeys)
        assertEquals(
            setOf(
                ThumbnailRegressionHost.USER_1, ThumbnailRegressionHost.USER_2,
                ThumbnailRegressionHost.USER_3, ThumbnailRegressionHost.USER_4,
                ThumbnailRegressionHost.OUT_1, ThumbnailRegressionHost.OUT_2,
                ThumbnailRegressionHost.OUT_3, ThumbnailRegressionHost.OUT_4_ART,
                ThumbnailRegressionHost.HUGE_REF,
            ),
            host.thumbnailRequestedKeys.toSet(),
        )
    }

    /** Exiting a user-uploaded image halfway through full-res loading must never freeze the chat UI. */
    @Test fun exitingHalfLoadedUserImageViaSwipeSystemBackOrHeaderKeepsChatInteractive() {
        val userMessage = ChatMessage(
            messageId = "thumb-mid-load", role = "user", timestamp = 1L,
            content = listOf(
                RemoteContent(type = "text", text = "输入的图片"),
                RemoteContent(
                    type = "render", text = "user-1.png", renderKind = "file_reference",
                    file = MessageFileReference(fileName = "user-1.png", referenceId = ThumbnailRegressionHost.USER_1),
                ),
            ),
        )
        lateinit var host: ThumbnailRegressionHost
        val downloadedNames = CopyOnWriteArrayList<String>()

        compose.setContent {
            val scope = rememberCoroutineScope()
            val fake = remember(scope) { ThumbnailRegressionHost(scope).apply { stallAfterFirstChunk = true } }
            val actions = remember(fake) {
                FilePreviewActions(
                    preview = fake.preview,
                    session = "session-mid-load",
                    open = { key -> fake.preview.open(key) },
                    thumbnails = fake.thumbnails,
                    openFullScreen = { key, thumb -> fake.preview.open(key, fullScreen = true, thumbnail = thumb) },
                    openThumbnail = { key, bytes -> fake.preview.openThumbnail(key, bytes) },
                )
            }
            SideEffect { host = fake }
            OrbisTheme {
                ChatFilePreviewHost(actions) {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).systemBarsPadding(),
                        contentPadding = PaddingValues(16.dp),
                    ) {
                        item(key = userMessage.messageId) {
                            RegressionMessageCard(message = userMessage, onDownload = { downloadedNames.add(it) })
                        }
                    }
                }
            }
        }

        compose.waitUntil(10_000) {
            host.thumbnails.state(ChatFilePreview.Source(reference = ThumbnailRegressionHost.USER_1)) is ChatImageThumbnails.EntryState.Ready
        }

        fun openUntilHalfLoaded() {
            compose.onNodeWithContentDescription("user-1.png").performClick()
            compose.waitUntil(5_000) {
                val sel = host.preview.selection.value
                sel != null && sel.fullScreen && sel.phase == ChatFilePreview.Phase.LOADING && (sel.progress?.received ?: 0) > 0
            }
            compose.onNodeWithTag("chat-file-preview-reader").assertIsDisplayed()
        }

        // 1. Exit mid-load via right swipe: page closes, transfer cancels, underlay download button still responds.
        openUntilHalfLoaded()
        compose.onRoot().performTouchInput { swipeRight(startX = width * 0.15f, endX = width * 0.92f, durationMillis = 300) }
        compose.waitUntil(5_000) { host.preview.selection.value == null }
        compose.onNodeWithTag("chat-file-preview-reader").assertDoesNotExist()
        assertEquals(1, host.cancelledTransfers.size)
        compose.onNodeWithTag("message-file-reference").performClick()
        compose.runOnIdle { assertEquals(listOf("user-1.png"), downloadedNames) }

        // 2. Exit mid-load via system back: page closes, transfer cancels, chat remains interactive.
        openUntilHalfLoaded()
        InstrumentationRegistry.getInstrumentation().runOnMainSync {
            compose.activity.onBackPressedDispatcher.onBackPressed()
        }
        compose.waitUntil(5_000) { host.preview.selection.value == null }
        compose.onNodeWithTag("chat-file-preview-reader").assertDoesNotExist()
        assertEquals(2, host.cancelledTransfers.size)
        compose.onNodeWithTag("message-file-reference").performClick()
        compose.runOnIdle { assertEquals(listOf("user-1.png", "user-1.png"), downloadedNames) }

        // 3. Exit mid-load via top-bar back button: page closes, transfer cancels, chat remains interactive.
        openUntilHalfLoaded()
        compose.onNodeWithContentDescription("返回").performClick()
        compose.waitUntil(5_000) { host.preview.selection.value == null }
        compose.onNodeWithTag("chat-file-preview-reader").assertDoesNotExist()
        assertEquals(3, host.cancelledTransfers.size)
        compose.onNodeWithTag("message-file-reference").performClick()
        compose.runOnIdle { assertEquals(listOf("user-1.png", "user-1.png", "user-1.png"), downloadedNames) }
    }
}

@Composable
private fun RegressionMessageCard(message: ChatMessage, onDownload: (String) -> Unit) {
    val isUser = message.role == "user"
    val thumbnailIndices = remember(message.messageId, message.content) {
        ChatImageThumbnails.inlineThumbnailIndices(message)
    }
    Row(Modifier.fillMaxWidth()) {
        if (isUser) Spacer(Modifier.width(36.dp))
        NeumorphSurface(
            modifier = Modifier.weight(1f),
            shape = RemoteUi.CardShape,
            contentInset = 14.dp,
        ) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                message.content.forEachIndexed { index, block ->
                    when (block.type) {
                        "text" -> Text(block.text.orEmpty(), style = MaterialTheme.typography.bodyMedium)
                        "render" -> {
                            val action = block.messageFileAction() ?: return@forEachIndexed
                            val fileName = block.file?.fileName ?: block.messageRenderLabel()
                            val allowsPreview = (message.role == "assistant" && block.purpose == "output") ||
                                (message.role == "user" && block.renderKind == "file_reference")
                            Box(Modifier.testTag("thumb-card-$fileName")) {
                                ChatImageThumbnailCard(
                                    block = "${message.messageId}:$index",
                                    source = ChatFilePreview.Source(reference = action),
                                    name = fileName,
                                    isUser = isUser,
                                    allowsPreview = allowsPreview,
                                    allowsThumbnail = index in thumbnailIndices,
                                    onDownload = { onDownload(fileName) },
                                ) {
                                    NeumorphTextButton(fileName, onClick = { onDownload(fileName) })
                                }
                            }
                        }
                        "artifact" -> {
                            val artifact = block.artifact ?: return@forEachIndexed
                            Box(Modifier.testTag("thumb-card-${artifact.fileName}")) {
                                ChatImageThumbnailCard(
                                    block = "${message.messageId}:$index",
                                    source = ChatFilePreview.Source(artifactId = artifact.artifactId),
                                    name = artifact.fileName,
                                    isUser = isUser,
                                    allowsThumbnail = index in thumbnailIndices,
                                    downloadTag = "message-artifact",
                                    onDownload = { onDownload(artifact.fileName) },
                                ) {
                                    NeumorphTextButton(artifact.fileName, onClick = { onDownload(artifact.fileName) })
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

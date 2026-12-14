// Orbis 测试用途（场景与判定见本文件断言）：
// - MOT-12 / SC34（MOT-12、SC34、R46、M21、V05、V16）
// - 顶栏 / 输入 / 交互（S12、S17、V05、V08、V12、V17）
package com.orbising.orbis

import android.graphics.Bitmap
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class ChatStatusLayoutInstrumentedTest {
    @get:Rule val compose = createComposeRule()

    @Test fun compactionUsesTheExistingStatusSlotInBothThemesAndLargeText() {
        val dark = mutableStateOf(false)
        val scale = mutableStateOf(1f)
        val syncing = mutableStateOf(false)
        val phase = mutableStateOf<String?>("running")
        compose.setContent {
            OrbisTheme(darkTheme = dark.value) {
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, scale.value)) {
                    Box(Modifier.width(220.dp).testTag("header-status")) {
                        val runtime = RuntimeSummary("compaction-test", "Agent", "/repo", "running", compactionPhase = phase.value)
                        ChatRuntimeStatus(runtime.presentationStatus, syncing.value, "Long model name for compaction", "high")
                    }
                }
            }
        }
        for (isDark in listOf(false, true)) {
            for (fontScale in listOf(1f, 1.5f)) {
                compose.runOnIdle { dark.value = isDark; scale.value = fontScale; phase.value = "running"; syncing.value = false }
                val bounds = compose.onNodeWithTag("header-status").fetchSemanticsNode().boundsInRoot
                val statusBounds = compose.onNodeWithText("压缩中").fetchSemanticsNode().boundsInRoot
                assertEquals(1, textLayout("压缩中").lineCount)
                compose.runOnIdle { syncing.value = true }
                assertEquals(bounds, compose.onNodeWithTag("header-status").fetchSemanticsNode().boundsInRoot)
                assertEquals(statusBounds, compose.onNodeWithText("压缩中").fetchSemanticsNode().boundsInRoot)
                val context = InstrumentationRegistry.getInstrumentation().targetContext
                File(context.getExternalFilesDir(null), "compaction-header-${if (isDark) "dark" else "light"}-$fontScale.png")
                    .outputStream().use { compose.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it) }
                compose.runOnIdle { phase.value = "idle"; syncing.value = false }
                assertEquals(1, textLayout("运行中").lineCount)
                assertEquals(bounds.height, compose.onNodeWithTag("header-status").fetchSemanticsNode().boundsInRoot.height)
            }
        }
    }

    @Test fun refreshDoesNotMoveOrRetruncateHeaderText() {
        val syncing = mutableStateOf(false)
        val width = mutableStateOf(220.dp)
        val fontScale = mutableStateOf(1f)
        val model = "A very long model name that needs truncation"
        val labels = listOf("空闲", model, "high")
        compose.setContent {
            OrbisTheme {
                val density = LocalDensity.current
                CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale.value)) {
                    Box(Modifier.width(width.value).testTag("header-status")) {
                        ChatRuntimeStatus("idle", syncing.value, model, "high")
                    }
                }
            }
        }
        for (scale in listOf(1f, 1.5f)) {
            for (availableWidth in listOf(180.dp, 220.dp, 280.dp)) {
                compose.runOnIdle { fontScale.value = scale; width.value = availableWidth }
                val row = compose.onNodeWithTag("header-status").fetchSemanticsNode().boundsInRoot
                val bounds = labels.map { compose.onNodeWithText(it).fetchSemanticsNode().boundsInRoot }
                val layouts = labels.map(::textLayout)
                assertTrue("Long model should exercise ellipsis", layouts[1].isLineEllipsized(0))
                repeat(4) { cycle ->
                    compose.runOnIdle { syncing.value = cycle % 2 == 0 }
                    assertEquals(row, compose.onNodeWithTag("header-status").fetchSemanticsNode().boundsInRoot)
                    labels.forEachIndexed { index, label ->
                        assertEquals("Text moved at $availableWidth / $scale: $label", bounds[index],
                            compose.onNodeWithText(label).fetchSemanticsNode().boundsInRoot)
                        val layout = textLayout(label)
                        assertEquals(1, layout.lineCount)
                        assertEquals(layouts[index].getLineEnd(0, visibleEnd = true), layout.getLineEnd(0, visibleEnd = true))
                        assertEquals(layouts[index].isLineEllipsized(0), layout.isLineEllipsized(0))
                    }
                }
            }
        }
    }

    @Test fun botAndNormalTruncatedFullContentButtonIsNotVerticallyClipped() {
        val isBot = mutableStateOf(true)
        val hasTruncated = mutableStateOf(false)
        val fontScale = mutableStateOf(1f)
        var openedCount = 0
        var densityPx = 1f
        compose.setContent {
            OrbisTheme {
                val baseDensity = LocalDensity.current
                densityPx = baseDensity.density
                CompositionLocalProvider(LocalDensity provides Density(baseDensity.density, fontScale.value)) {
                    Box(Modifier.width(360.dp)) {
                        ChatStatusHeaderRow(
                            isBotMainChat = isBot.value,
                            displayReadPending = false,
                            hasTruncatedContent = hasTruncated.value,
                            onOpenFullContent = { openedCount++ },
                        )
                    }
                }
            }
        }
        compose.onNodeWithTag("chat-status-row").assertDoesNotExist()
        for (bot in listOf(true, false)) {
            for (scale in listOf(1f, 1.5f)) {
                compose.runOnIdle {
                    isBot.value = bot
                    hasTruncated.value = true
                    fontScale.value = scale
                }
                val rowBounds = compose.onNodeWithTag("chat-status-row").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
                val buttonBounds = compose.onNodeWithTag("chat-full-content-button").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
                val label = L10n.tr("完整内容")
                val layout = textLayout(label)
                val minTouchPx = with(Density(densityPx, scale)) { RemoteUi.TouchTarget.toPx() }
                val verticalPaddingPx = with(Density(densityPx, scale)) { 24.dp.toPx() }
                assertTrue("Row height ${rowBounds.height} < minTouch $minTouchPx (bot=$bot, scale=$scale)", rowBounds.height + 1f >= minTouchPx)
                assertTrue("Button height ${buttonBounds.height} < minTouch $minTouchPx (bot=$bot, scale=$scale)", buttonBounds.height + 1f >= minTouchPx)
                assertTrue("Button must fit inside status row vertically (bot=$bot, scale=$scale)",
                    buttonBounds.top >= rowBounds.top - 1f && buttonBounds.bottom <= rowBounds.bottom + 1f)
                assertEquals(1, layout.lineCount)
                assertFalse("Label must not overflow vertically (bot=$bot, scale=$scale)", layout.didOverflowHeight)
                assertFalse("Label must not ellipsize (bot=$bot, scale=$scale)", layout.isLineEllipsized(0))
                assertTrue("Button vertical inner space ${buttonBounds.height - verticalPaddingPx} < text height ${layout.size.height} (bot=$bot, scale=$scale)",
                    buttonBounds.height - verticalPaddingPx + 1f >= layout.size.height)
                val before = openedCount
                compose.onNodeWithTag("chat-full-content-button").performClick()
                compose.runOnIdle { assertEquals(before + 1, openedCount) }
            }
        }
    }

    private fun textLayout(text: String): TextLayoutResult {
        val results = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText(text).performSemanticsAction(SemanticsActions.GetTextLayoutResult) { it(results) }
        return results.single()
    }
}

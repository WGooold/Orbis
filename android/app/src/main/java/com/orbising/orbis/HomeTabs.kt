package com.orbising.orbis

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.orbising.orbis.OrbisActionIcon as Icon
import kotlin.math.PI
import kotlin.math.pow
import kotlin.math.sin

/** S32 / SC51: these are peer roots, not pages pushed over the chat list. */
internal enum class HomeTab(val key: String) { Chat("chat"), Bot("bot"), Providers("providers"), Settings("settings") }

@Composable
internal fun HomeTabBar(
    selected: HomeTab,
    onSelect: (HomeTab) -> Unit,
    modifier: Modifier = Modifier,
    reportFeedbackAnchor: Boolean = true,
    settingsHasBadge: Boolean = false,
    showBotTab: Boolean = false,
    botMode: Boolean = false,
    botBadgeTone: String? = null,
) {
    OrbisMaterialTheme {
        val haptic = rememberActionHaptic()
        val feedbackGeometry = LocalFeedbackGeometry.current
        val visibleTabs = remember(showBotTab, botMode) {
            when {
                botMode -> listOf(HomeTab.Bot, HomeTab.Providers, HomeTab.Settings)
                showBotTab -> HomeTab.entries
                else -> HomeTab.entries.filter { it != HomeTab.Bot }
            }
        }
        DisposableEffect(feedbackGeometry, reportFeedbackAnchor) {
            if (!reportFeedbackAnchor) feedbackGeometry.tabsTop = null
            onDispose { if (reportFeedbackAnchor) feedbackGeometry.tabsTop = null }
        }
        val selectedIndex = visibleTabs.indexOf(selected).coerceAtLeast(0)
        val motionEnabled = cloudMotionEnabled()
        val animatedIndex by androidx.compose.animation.core.animateFloatAsState(
            targetValue = selectedIndex.toFloat(),
            animationSpec = InteractionMotion.keycapSpring(),
            label = "home-tab-recess-slide",
        )
        Box(
            modifier.fillMaxWidth()
                .then(if (reportFeedbackAnchor) Modifier.onGloballyPositioned { feedbackGeometry.tabsTop = it.boundsInWindow().top } else Modifier)
                .navigationBarsPadding()
                .padding(start = 16.dp, end = 16.dp, top = 6.dp, bottom = 10.dp),
        ) {
            OrbisFrostedFloaterSurface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(26.dp),
                shadowScale = 0.72f,
            ) {
                CompositionLocalProvider(LocalOrbisSurface provides null) {
                    BoxWithConstraints(
                        Modifier.fillMaxWidth().padding(5.dp),
                    ) {
                        val count = visibleTabs.size.coerceAtLeast(1)
                        val gap = 4.dp
                        val itemWidth = ((maxWidth - gap * (count - 1)) / count).coerceAtLeast(0.dp)
                        if (motionEnabled && itemWidth > 0.dp) {
                            NeumorphSurface(
                                modifier = Modifier.matchParentSize().wrapContentWidth(Alignment.Start).width(itemWidth)
                                    .offset { IntOffset(((itemWidth + gap) * animatedIndex).roundToPx(), 0) },
                                shape = RoundedCornerShape(21.dp),
                                style = NeumorphStyle.Raised,
                                shadowScale = 0.36f,
                            ) {}
                        }
                        Row(
                            Modifier.fillMaxWidth().selectableGroup().testTag("home-tabs"),
                            horizontalArrangement = Arrangement.spacedBy(gap),
                        ) {
                            visibleTabs.forEach { tab -> key(tab) {
                                val label = when (tab) {
                                    HomeTab.Chat -> L10n.tr("聊天")
                                    HomeTab.Bot -> "Bot"
                                    HomeTab.Providers -> "Agent"
                                    HomeTab.Settings -> L10n.tr("设置")
                                }
                                val active = selected == tab
                                val interaction = remember { MutableInteractionSource() }
                                val color = if (active) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
                                NeumorphSurface(
                                    modifier = Modifier.weight(1f).heightIn(min = 50.dp)
                                        .testTag("home-tab-${tab.key}")
                                        .selectable(selected = active, role = Role.Tab, interactionSource = interaction, indication = null) {
                                            if (!active) { haptic(); onSelect(tab) }
                                        }.semantics { contentDescription = label },
                                    shape = RoundedCornerShape(21.dp),
                                    style = NeumorphStyle.Raised,
                                    flat = motionEnabled || !active,
                                    shadowScale = 0.36f,
                                    interactionSource = interaction,
                                ) {
                                    Column(
                                        Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 6.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(3.dp),
                                    ) {
                                        Box {
                                            HomeTabGlyph(tab, active, color, motionEnabled)
                                            if (tab == HomeTab.Bot && botBadgeTone != null) {
                                                val dotColor = if (botBadgeTone == "warning") LocalOrbisPalette.current.warning else MaterialTheme.colorScheme.primary
                                                Box(
                                                    Modifier.align(Alignment.TopEnd)
                                                        .size(8.dp)
                                                        .background(dotColor, CircleShape)
                                                        .testTag("home-tab-bot-dot"),
                                                )
                                            }
                                            if (tab == HomeTab.Settings && settingsHasBadge) {
                                                Box(
                                                    Modifier.align(Alignment.TopEnd)
                                                        .size(8.dp)
                                                        .background(LocalOrbisPalette.current.warning, CircleShape)
                                                        .testTag("home-tab-settings-update-dot"),
                                                )
                                            }
                                        }
                                        Text(
                                            label,
                                            modifier = Modifier.fillMaxWidth(),
                                            color = color,
                                            style = MaterialTheme.typography.labelSmall.copy(
                                                fontSize = 12.5.sp,
                                                lineHeight = 16.sp,
                                            ),
                                            textAlign = TextAlign.Center,
                                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                        )
                                    }
                                }
                            } }
                        }
                    }
                }
            }
        }
    }
}

/** YUN-05. Keep badges and the touch target still, and return to the original vector at rest. */
@Composable
private fun HomeTabGlyph(tab: HomeTab, active: Boolean, color: Color, motion: Boolean) {
    val slot = Modifier.size(22.dp)
    val beat = rememberCloudBeat(if (motion && tab != HomeTab.Bot) active else null, CloudFeedback.tabMs)
    when (tab) {
        HomeTab.Chat -> Box(slot) {
            Icon(OrbisSymbols.ChatBubble, null, slot.drawWithContent {
                if (!active || (beat?.value ?: 1f) < 0.88f) drawContent()
            }, color)
            if (active) Icon(OrbisSymbols.ChatBubbleFill, null, slot.drawWithContent {
                val fill = cloudEase((beat?.value ?: 1f) / 0.88f)
                clipRect(top = size.height * (1f - fill)) { this@drawWithContent.drawContent() }
            }, color)
        }
        HomeTab.Settings -> Icon(if (active) OrbisSymbols.SettingsFill else OrbisSymbols.Settings, null,
            slot.graphicsLayer {
                val t = beat?.value ?: 1f
                // One tooth on the six-tooth Material gear.
                rotationZ = -60f * (1f - t).pow(3) * (1f + 2f * t)
            }, color)
        HomeTab.Providers -> Icon(if (active) OrbisSymbols.TuneFill else OrbisSymbols.Tune, null,
            slot.drawWithContent {
                val t = beat?.value ?: 1f
                if (t >= 1f) return@drawWithContent drawContent()
                // Same 960-unit tracks and gaps as TuneFill; stagger only the three knobs.
                scale(size.width / 960, size.height / 960, Offset.Zero) {
                    repeat(3) { i ->
                        val ms = t * CloudFeedback.tabMs - i * CloudFeedback.sliderStepMs
                        val p = (ms / CloudFeedback.sliderTravelMs).coerceIn(0f, 1f)
                        val travel = sin(PI * p.pow(0.81f)).toFloat().coerceAtLeast(0f).pow(1.45f) * 175
                        val x = when (i) { 0 -> 623f - travel; 1 -> 337f + travel; else -> 457f - travel }
                        val y = 232f + i * 248
                        drawLine(color, Offset(150f, y), Offset(if (i == 1) x else x - 120, y), 60f, StrokeCap.Round)
                        drawLine(color, Offset(if (i == 1) x + 120 else x, y), Offset(810f, y), 60f, StrokeCap.Round)
                        drawLine(color, Offset(x, y - 82.5f), Offset(x, y + 82.5f), 60f, StrokeCap.Round)
                    }
                }
            }, color)
        HomeTab.Bot -> androidx.compose.animation.Crossfade(active,
            animationSpec = androidx.compose.animation.core.tween(InteractionMotion.duration(InteractionMotion.State)), label = "tab-glyph") { filled ->
            Icon(if (filled) OrbisSymbols.BotFilled else OrbisSymbols.Bot, null, slot, color)
        }
    }
}

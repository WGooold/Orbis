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
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.orbising.orbis.OrbisActionIcon as Icon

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
        val motionEnabled = android.animation.ValueAnimator.areAnimatorsEnabled()
        val animatedIndex by androidx.compose.animation.core.animateFloatAsState(
            targetValue = selectedIndex.toFloat(),
            animationSpec = InteractionMotion.keycapSpring(),
            label = "home-tab-recess-slide",
        )
        BoxWithConstraints(
            modifier.fillMaxWidth()
                .then(if (reportFeedbackAnchor) Modifier.onGloballyPositioned { feedbackGeometry.tabsTop = it.boundsInWindow().top } else Modifier)
                .background(MaterialTheme.colorScheme.background)
                .navigationBarsPadding().padding(start = 20.dp, end = 20.dp, top = 8.dp, bottom = 12.dp),
        ) {
            val count = visibleTabs.size.coerceAtLeast(1)
            val gap = 12.dp
            val itemWidth = ((maxWidth - gap * (count - 1)) / count).coerceAtLeast(0.dp)
            if (motionEnabled && itemWidth > 0.dp) {
                NeumorphSurface(
                    modifier = Modifier
                        .width(itemWidth)
                        .heightIn(min = 56.dp)
                        .offset(x = (itemWidth + gap) * animatedIndex),
                    shape = RoundedCornerShape(16.dp),
                    style = NeumorphStyle.Pressed,
                    shadowScale = 0.4f,
                ) {}
            }
            Row(
                Modifier.fillMaxWidth().selectableGroup().testTag("home-tabs"),
                horizontalArrangement = Arrangement.spacedBy(gap),
            ) {
                visibleTabs.forEach { tab ->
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
                        modifier = Modifier.weight(1f).heightIn(min = 56.dp)
                            .testTag("home-tab-${tab.key}")
                            .selectable(selected = active, role = Role.Tab, interactionSource = interaction, indication = null) {
                                if (!active) { haptic(); onSelect(tab) }
                            }.semantics { contentDescription = label },
                        shape = RoundedCornerShape(16.dp),
                        style = if (active && !motionEnabled) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                        flat = active && motionEnabled,
                        shadowScale = 0.4f,
                        interactionSource = interaction,
                    ) {
                    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 8.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Box {
                            androidx.compose.animation.Crossfade(active,
                                animationSpec = androidx.compose.animation.core.tween(InteractionMotion.duration(InteractionMotion.State)), label = "tab-glyph") { filled ->
                                Icon(when (tab) {
                                    HomeTab.Chat -> if (filled) OrbisSymbols.ChatBubbleFill else OrbisSymbols.ChatBubble
                                    HomeTab.Bot -> if (active) OrbisSymbols.BotFilled else OrbisSymbols.Bot
                                    HomeTab.Providers -> if (filled) OrbisSymbols.TuneFill else OrbisSymbols.Tune
                                    HomeTab.Settings -> if (filled) OrbisSymbols.SettingsFill else OrbisSymbols.Settings
                                }, contentDescription = null, tint = color, modifier = Modifier.size(22.dp))
                            }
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
                        Text(label, modifier = Modifier.fillMaxWidth(), color = color,
                            style = MaterialTheme.typography.labelMedium, textAlign = TextAlign.Center,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal)
                    }
                }
            }
        }
        }
    }
}

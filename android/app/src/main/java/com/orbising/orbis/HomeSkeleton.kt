package com.orbising.orbis

import android.animation.ValueAnimator
import androidx.compose.animation.core.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

@Composable
internal fun rememberSkeletonShimmerPhase(): State<Float> =
    if (ValueAnimator.areAnimatorsEnabled()) rememberInfiniteTransition(label = "skeleton").animateFloat(
        -1f, 2f, infiniteRepeatable(tween(InteractionMotion.Loop, easing = LinearEasing)), label = "skeleton-highlight")
    else rememberUpdatedState(0f)

@Composable
internal fun SkeletonBar(
    modifier: Modifier,
    phase: Float,
    radius: Dp = 8.dp,
) {
    val highlight = rememberNeumorphColors().lightShadow
    NeumorphSurface(modifier, RoundedCornerShape(radius), NeumorphStyle.Pressed, shadowScale = 0.4f) {
        Box(Modifier.fillMaxSize().drawBehind {
            val x = size.width * phase
            drawRect(Brush.linearGradient(listOf(Color.Transparent, highlight.copy(alpha = 0.55f), Color.Transparent),
                Offset(x - size.width / 2, 0f), Offset(x + size.width / 2, 0f)))
        })
    }
}

/** Only the truly uncached home uses placeholders; every line has the real card's reserved space. */
@Composable
internal fun HomeSessionSkeleton() {
    val phase = rememberSkeletonShimmerPhase()
    Column(Modifier.fillMaxWidth().testTag("home-session-skeleton"), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        repeat(3) {
            Row(Modifier.fillMaxWidth().height(128.dp).padding(16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                NeumorphSurface(Modifier.size(44.dp), RoundedCornerShape(16.dp), NeumorphStyle.Pressed, shadowScale = 0.4f) {}
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    listOf(0.85f, 0.65f, 0.45f).forEach { width ->
                        SkeletonBar(Modifier.fillMaxWidth(width).height(16.dp), phase.value, radius = 8.dp)
                    }
                }
            }
        }
    }
}

/** Layout-matched neumorphic loading skeleton for chat transcripts (Bot & regular). */
@Composable
internal fun ChatTranscriptSkeleton(
    statusText: String? = null,
    modifier: Modifier = Modifier,
) {
    val phase = rememberSkeletonShimmerPhase()
    val palette = LocalOrbisPalette.current
    val label = statusText ?: L10n.tr("正在加载会话…")
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 20.dp)
            .clearAndSetSemantics { contentDescription = label },
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        if (!statusText.isNullOrBlank()) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(bottom = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                NeumorphStatusDot(tint = palette.accent, pulsing = true)
                Text(
                    statusText,
                    style = MaterialTheme.typography.labelMedium,
                    color = palette.muted,
                    textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                )
            }
        }
        NeumorphSurface(
            modifier = Modifier.fillMaxWidth(0.84f),
            shape = RoundedCornerShape(20.dp),
            style = NeumorphStyle.Raised,
            shadowScale = 0.35f,
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                SkeletonBar(Modifier.fillMaxWidth().height(14.dp), phase.value, 6.dp)
                SkeletonBar(Modifier.fillMaxWidth(0.75f).height(14.dp), phase.value, 6.dp)
                SkeletonBar(Modifier.fillMaxWidth(0.5f).height(12.dp), phase.value, 5.dp)
            }
        }
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
            NeumorphSurface(
                modifier = Modifier.fillMaxWidth(0.62f),
                shape = RoundedCornerShape(18.dp),
                style = NeumorphStyle.Pressed,
                shadowScale = 0.35f,
            ) {
                Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    SkeletonBar(Modifier.fillMaxWidth(0.9f).height(14.dp), phase.value, 6.dp)
                    SkeletonBar(Modifier.fillMaxWidth(0.55f).height(12.dp), phase.value, 5.dp)
                }
            }
        }
        NeumorphSurface(
            modifier = Modifier.fillMaxWidth(0.9f),
            shape = RoundedCornerShape(20.dp),
            style = NeumorphStyle.Raised,
            shadowScale = 0.35f,
        ) {
            Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                SkeletonBar(Modifier.fillMaxWidth().height(14.dp), phase.value, 6.dp)
                SkeletonBar(Modifier.fillMaxWidth(0.85f).height(14.dp), phase.value, 6.dp)
                SkeletonBar(Modifier.fillMaxWidth(0.65f).height(14.dp), phase.value, 6.dp)
                SkeletonBar(Modifier.fillMaxWidth(0.4f).height(12.dp), phase.value, 5.dp)
            }
        }
    }
}

/** Layout-matched loading skeleton for Bot live workbench. */
@Composable
internal fun BotWorkbenchSkeleton(modifier: Modifier = Modifier) {
    val phase = rememberSkeletonShimmerPhase()
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp)
            .testTag("orbis-bot-workbench-loading")
            .clearAndSetSemantics { contentDescription = L10n.tr("读取中…") },
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            SkeletonBar(Modifier.width(76.dp).height(26.dp), phase.value, 13.dp)
            SkeletonBar(Modifier.width(88.dp).height(26.dp), phase.value, 13.dp)
            SkeletonBar(Modifier.width(72.dp).height(26.dp), phase.value, 13.dp)
        }
        repeat(2) {
            NeumorphSurface(Modifier.fillMaxWidth(), RoundedCornerShape(20.dp), NeumorphStyle.Pressed, shadowScale = 0.38f) {
                Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        SkeletonBar(Modifier.size(32.dp), phase.value, 10.dp)
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            SkeletonBar(Modifier.fillMaxWidth(0.55f).height(14.dp), phase.value, 5.dp)
                            SkeletonBar(Modifier.fillMaxWidth(0.35f).height(11.dp), phase.value, 4.dp)
                        }
                    }
                    SkeletonBar(Modifier.fillMaxWidth().height(12.dp), phase.value, 5.dp)
                    SkeletonBar(Modifier.fillMaxWidth(0.7f).height(12.dp), phase.value, 5.dp)
                }
            }
        }
    }
}

/** Layout-matched loading skeleton for Resource Manager. */
@Composable
internal fun ResourceManagerSkeleton(modifier: Modifier = Modifier) {
    val phase = rememberSkeletonShimmerPhase()
    val palette = LocalOrbisPalette.current
    Column(
        modifier = modifier
            .fillMaxWidth()
            .testTag("resource-manager-loading")
            .clearAndSetSemantics { contentDescription = L10n.tr("正在读取电脑资源占用…") },
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            NeumorphStatusDot(tint = palette.accent, pulsing = true)
            Text(L10n.tr("正在读取电脑资源占用…"), style = MaterialTheme.typography.labelMedium, color = palette.muted)
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            repeat(2) {
                NeumorphSurface(Modifier.weight(1f), RoundedCornerShape(18.dp), NeumorphStyle.Pressed, shadowScale = 0.38f) {
                    Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        SkeletonBar(Modifier.width(64.dp).height(12.dp), phase.value, 4.dp)
                        SkeletonBar(Modifier.width(92.dp).height(22.dp), phase.value, 6.dp)
                        SkeletonBar(Modifier.fillMaxWidth().height(28.dp), phase.value, 8.dp)
                    }
                }
            }
        }
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            repeat(3) {
                NeumorphSurface(Modifier.fillMaxWidth(), RoundedCornerShape(16.dp), NeumorphStyle.Pressed, shadowScale = 0.35f) {
                    Row(
                        Modifier.fillMaxWidth().padding(14.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        SkeletonBar(Modifier.size(36.dp), phase.value, 10.dp)
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            SkeletonBar(Modifier.fillMaxWidth(0.6f).height(14.dp), phase.value, 5.dp)
                            SkeletonBar(Modifier.fillMaxWidth(0.4f).height(11.dp), phase.value, 4.dp)
                        }
                        SkeletonBar(Modifier.width(52.dp).height(14.dp), phase.value, 5.dp)
                    }
                }
            }
        }
    }
}

/** Compact loading skeleton for Session Directory / Drawer. */
@Composable
internal fun DirectoryLoadingSkeleton(modifier: Modifier = Modifier) {
    val phase = rememberSkeletonShimmerPhase()
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp)
            .testTag("drawer-loading-skeleton")
            .clearAndSetSemantics { contentDescription = L10n.tr("正在加载会话…") },
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        repeat(3) {
            NeumorphSurface(Modifier.fillMaxWidth(), RoundedCornerShape(14.dp), NeumorphStyle.Pressed, shadowScale = 0.35f) {
                Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        SkeletonBar(Modifier.size(24.dp), phase.value, 7.dp)
                        SkeletonBar(Modifier.fillMaxWidth(0.55f).height(14.dp), phase.value, 5.dp)
                    }
                    SkeletonBar(Modifier.padding(start = 34.dp).fillMaxWidth(0.75f).height(12.dp), phase.value, 4.dp)
                }
            }
        }
    }
}

/** Compact loading skeleton for History Branch Tree and Shared Workspace file lists. */
@Composable
internal fun ListLoadingSkeleton(
    rows: Int = 3,
    modifier: Modifier = Modifier,
) {
    val phase = rememberSkeletonShimmerPhase()
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = RemoteUi.PagePadding, vertical = 12.dp)
            .clearAndSetSemantics { contentDescription = L10n.tr("读取中…") },
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        repeat(rows) { idx ->
            NeumorphSurface(Modifier.fillMaxWidth(), RoundedCornerShape(16.dp), NeumorphStyle.Pressed, shadowScale = 0.35f) {
                Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    SkeletonBar(Modifier.fillMaxWidth(if (idx % 2 == 0) 0.78f else 0.62f).height(14.dp), phase.value, 5.dp)
                    SkeletonBar(Modifier.fillMaxWidth(if (idx % 2 == 0) 0.45f else 0.55f).height(11.dp), phase.value, 4.dp)
                }
            }
        }
    }
}

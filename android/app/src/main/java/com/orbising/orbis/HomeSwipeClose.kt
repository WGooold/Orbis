package com.orbising.orbis

import androidx.compose.animation.*
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.foundation.gestures.horizontalDrag
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.orbising.orbis.OrbisActionIcon as Icon
import kotlin.math.roundToInt
import kotlinx.coroutines.launch

/** Claim only left-starting drags; right-starting drags remain available to the home drawer or Bot pager. */
internal suspend fun PointerInputScope.detectHomeCloseDragGestures(
    onDragStart: () -> Unit = {},
    onDragEnd: () -> Unit,
    onDragCancel: () -> Unit,
    onHorizontalDrag: (PointerInputChange, Float) -> Unit,
) {
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false)
        var closing: Boolean? = null
        var overSlop = 0f
        val drag = awaitHorizontalTouchSlopOrCancellation(down.id) { change, over ->
            // Decide before consuming touch slop. Ignoring positive deltas in the drag
            // callback is too late: the general horizontal detector already owns the drag.
            if (closing == null) closing = over < 0f
            if (closing == true) {
                change.consume()
                overSlop = over
            }
        }
        if (drag != null) {
            onDragStart()
            onHorizontalDrag(drag, overSlop)
            // Keep ownership when the finger reverses so a close can be pulled back
            // without handing the same gesture to the drawer halfway through.
            if (horizontalDrag(drag.id) {
                onHorizontalDrag(it, it.positionChange().x)
                it.consume()
            }) {
                onDragEnd()
            } else {
                onDragCancel()
            }
        }
    }
}

/** SC59 / BOT-CLOSE-01. Keep the card shadow outside the reveal. The owner decides
 * whether release starts a departure or needs a review and should spring back. */
@Composable
internal fun SwipeCloseBox(
    modifier: Modifier,
    enabled: Boolean,
    selecting: Boolean,
    identity: Any?,
    progressTag: String,
    departure: Any?,
    onDeparted: () -> Unit,
    onClose: () -> Boolean,
    needsReview: () -> Boolean = { false },
    viewOnly: Boolean = false,
    swipeExplainsBlock: Boolean = false,
    content: @Composable BoxScope.(Modifier, Boolean) -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    var cardWidth by remember { mutableFloatStateOf(0f) }
    val closeThreshold = cardWidth * 0.4f
    var swipeOffset by remember { mutableFloatStateOf(0f) }
    var closeArmed by remember { mutableStateOf(false) }
    val swipeAnim = remember { Animatable(0f) }
    val departing = departure != null
    val canSwipe = enabled && !selecting && !departing
    val currentClose by rememberUpdatedState(onClose)
    val currentDeparted by rememberUpdatedState(onDeparted)
    val currentCanSwipe by rememberUpdatedState(canSwipe)
    fun reset() {
        swipeOffset = 0f
        closeArmed = false
    }
    LaunchedEffect(departure, cardWidth) {
        if (departing && cardWidth > 0) {
            swipeAnim.animateTo(cardWidth + 40f, tween(InteractionMotion.duration(InteractionMotion.Dismiss)))
            currentDeparted()
        } else if (!departing && swipeAnim.value > 0f) {
            // A rejected close can cancel the departure before the animation finishes.
            reset()
            swipeAnim.animateTo(0f, OrbisMotion.drag())
        }
    }
    LaunchedEffect(canSwipe, identity) {
        if (!departing && (!canSwipe || swipeOffset > 0f)) {
            reset()
            swipeAnim.snapTo(0f)
        }
    }
    Box(modifier.onSizeChanged { cardWidth = it.width.toFloat() }) {
        if (!selecting) {
            val armedColor = MaterialTheme.colorScheme.error
            val closeColor by animateColorAsState(
                if (!swipeExplainsBlock && (closeArmed || departing)) armedColor else MaterialTheme.colorScheme.onSurfaceVariant,
                tween(InteractionMotion.duration(InteractionMotion.State)), label = "close-threshold")
            Row(
                Modifier.matchParentSize().background(
                    MaterialTheme.colorScheme.surface,
                    RoundedCornerShape(24.dp),
                ).neumorphInsetOverlay(RoundedCornerShape(24.dp))
                    .padding(end = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.End,
            ) {
                AnimatedVisibility(
                    visible = swipeOffset > 0f,
                    modifier = Modifier.then(if (swipeOffset <= 0f) Modifier.clearAndSetSemantics {} else Modifier),
                    enter = slideInHorizontally(
                        initialOffsetX = { it / 3 },
                        animationSpec = spring(stiffness = Spring.StiffnessMediumLow),
                    ) + fadeIn(tween(InteractionMotion.duration(InteractionMotion.State))) + scaleIn(
                        initialScale = 0.82f,
                        animationSpec = spring(stiffness = Spring.StiffnessMediumLow),
                    ),
                    exit = slideOutHorizontally(
                        targetOffsetX = { it / 4 },
                        animationSpec = tween(InteractionMotion.duration(InteractionMotion.Exit)),
                    ) + fadeOut(tween(InteractionMotion.duration(InteractionMotion.FadeOut))) + scaleOut(
                        targetScale = 0.82f,
                        animationSpec = spring(stiffness = Spring.StiffnessMediumLow),
                    ),
                ) {
                    Row(
                        Modifier.width(168.dp),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Crossfade(
                            targetState = closeArmed || departing,
                            modifier = Modifier.weight(1f),
                            animationSpec = tween(InteractionMotion.duration(InteractionMotion.State)),
                            label = "close-threshold",
                        ) { armed ->
                            val review = armed && !departing && needsReview()
                            Text(when {
                                swipeExplainsBlock -> if (armed) L10n.tr("松手查看") else L10n.tr("查看说明")
                                armed && review -> L10n.tr("松手确认")
                                armed && viewOnly -> L10n.tr("松手退出")
                                armed -> L10n.tr("松手关闭")
                                viewOnly -> L10n.tr("退出视图")
                                else -> L10n.tr("关闭")
                            },
                                modifier = Modifier.fillMaxWidth(), color = closeColor,
                                style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold,
                                maxLines = 1, softWrap = false, overflow = TextOverflow.Clip, textAlign = TextAlign.End)
                        }
                        Spacer(Modifier.width(12.dp))
                        val latchPopScale by androidx.compose.animation.core.animateFloatAsState(
                            targetValue = if (closeArmed || departing) OrbisVitalityTokens.SwipeLatchPopScale else 1f,
                            animationSpec = OrbisMotion.pop(),
                            label = "close-latch-pop",
                        )
                        Box(
                            Modifier.size(40.dp).testTag(progressTag),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(
                                Modifier.fillMaxSize().graphicsLayer {
                                    scaleX = latchPopScale
                                    scaleY = latchPopScale
                                },
                                contentAlignment = Alignment.Center,
                            ) {
                                androidx.compose.foundation.Canvas(Modifier.size(36.dp)) {
                                    drawCircle(closeColor.copy(alpha = 0.2f),
                                        style = androidx.compose.ui.graphics.drawscope.Stroke(2.dp.toPx()))
                                    drawArc(closeColor, -90f, 360f * (swipeOffset / closeThreshold.coerceAtLeast(1f)).coerceIn(0f, 1f),
                                        false, style = androidx.compose.ui.graphics.drawscope.Stroke(2.dp.toPx()))
                                }
                                NeumorphSurface(Modifier.size(28.dp), shape = CircleShape,
                                    style = if (closeArmed || departing) NeumorphStyle.Raised else NeumorphStyle.Pressed, shadowScale = 0.4f) {
                                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                        Icon(if (swipeExplainsBlock) OrbisSymbols.Info else OrbisSymbols.Close,
                                            null, tint = closeColor, modifier = Modifier.size(16.dp))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        val swipe = Modifier.fillMaxWidth().offset { IntOffset(-swipeAnim.value.roundToInt(), 0) }
            .pointerInput(canSwipe, identity, cardWidth) {
                if (canSwipe) detectHomeCloseDragGestures(
                    onDragEnd = {
                        if (!closeArmed || !currentCanSwipe || !currentClose()) {
                            reset()
                            scope.launch { swipeAnim.animateTo(0f, OrbisMotion.drag()) }
                        }
                    },
                    onDragCancel = {
                        reset()
                        scope.launch { swipeAnim.animateTo(0f, spring(stiffness = Spring.StiffnessMediumLow)) }
                    },
                    onHorizontalDrag = { change, delta ->
                        val resistance = if (swipeOffset >= closeThreshold && delta < 0f) 0.4f else 1f
                        val next = (swipeOffset - delta * resistance).coerceIn(0f, cardWidth)
                        swipeOffset = next
                        // The 4% hysteresis is relative to the arming distance, not the width.
                        val armed = closeThreshold > 0f && next >= if (closeArmed) closeThreshold * 0.96f else closeThreshold
                        if (armed && !closeArmed) haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        closeArmed = armed
                        scope.launch { swipeAnim.snapTo(next) }
                        change.consume()
                    },
                )
            }
        content(swipe, swipeOffset > 0f)
    }
}

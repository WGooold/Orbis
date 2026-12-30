package com.orbising.orbis

import androidx.activity.OnBackPressedDispatcher
import androidx.activity.OnBackPressedDispatcherOwner
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.activity.compose.BackHandler
import androidx.activity.compose.PredictiveBackHandler
import androidx.activity.BackEventCompat
import android.animation.ValueAnimator
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.collect
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.foundation.gestures.horizontalDrag
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.semantics.clearAndSetSemantics
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/** Only the visible page may handle back or swipe; retained source pages stay passive. */
internal val LocalPageActive = staticCompositionLocalOf { true }

internal class PageBackGate(val parent: PageBackGate?) {
    var blockers by mutableStateOf(emptySet<Any>())
    /** Window bounds whose horizontal drags belong to the content; read only when a gesture starts. */
    private var interiors = emptyMap<Any, Rect>()
    fun selection(owner: Any, active: Boolean) {
        blockers = if (active) blockers + owner else blockers - owner
        parent?.selection(owner, active)
    }
    fun interior(owner: Any, bounds: Rect?) {
        interiors = if (bounds != null) interiors + (owner to bounds) else interiors - owner
        parent?.interior(owner, bounds)
    }
    fun ownsStart(point: Offset) = interiors.values.any { it.contains(point) }
}
internal val LocalPageBackGate = staticCompositionLocalOf<PageBackGate?> { null }

/** Leading strip that still starts page back over content that keeps its own horizontal drags. */
internal val PageBackEdge = 24.dp

/**
 * FILE-PREVIEW-06 (ADR-0054 exception): horizontal drags that start inside this element belong to it, such as an
 * interactive web page. Page back then starts only from the leading [PageBackEdge] or outside the element; the
 * system back gesture is unchanged. Registered with every enclosing page, so no outer page takes the drag either.
 */
@Composable
internal fun Modifier.contentOwnsHorizontalDrag(enabled: Boolean = true): Modifier {
    val gate = LocalPageBackGate.current
    val owner = remember { Any() }
    DisposableEffect(gate, enabled) { onDispose { gate?.interior(owner, null) } }
    return if (gate == null || !enabled) this else onGloballyPositioned { gate.interior(owner, it.boundsInWindow()) }
}

/** [detectHorizontalDragGestures] that leaves a gesture untouched (never consumed) when [accepts] rejects its down. */
private suspend fun PointerInputScope.detectPageDrag(accepts: (Offset) -> Boolean, onDragStart: () -> Unit,
    onDragEnd: () -> Unit, onDragCancel: () -> Unit, onHorizontalDrag: (PointerInputChange, Float) -> Unit) = awaitEachGesture {
    val down = awaitFirstDown(requireUnconsumed = false)
    if (!accepts(down.position)) return@awaitEachGesture
    var goingBack: Boolean? = null
    var overSlop = 0f
    val drag = awaitHorizontalTouchSlopOrCancellation(down.id) { change, over ->
        if (goingBack == null) goingBack = over > 0f
        if (goingBack == true) {
            change.consume()
            overSlop = over
        }
    }
    if (drag != null) {
        onDragStart()
        onHorizontalDrag(drag, overSlop)
        if (horizontalDrag(drag.id) { onHorizontalDrag(it, it.positionChange().x) }) onDragEnd() else onDragCancel()
    }
}

/** A selection consumes system back itself and blocks the page's interior drag. */
@Composable
internal fun SelectionBackPriority(selecting: Boolean, onBack: () -> Unit) {
    val gate = LocalPageBackGate.current
    val active = LocalPageActive.current
    val owner = remember { Any() }
    DisposableEffect(gate, selecting, active) {
        gate?.selection(owner, active && selecting)
        onDispose { gate?.selection(owner, false) }
    }
    BackHandler(enabled = active && selecting, onBack = onBack)
}

/** Shared full-page navigation boundary. Sheets and the root pairing screen live outside it. */
@Composable
internal fun OrbisPageHost(
    onBack: () -> Unit,
    underlay: @Composable () -> Unit,
    open: Boolean = true,
    contentKey: Any? = null,
    canNavigateBack: Boolean = true,
    animateEnter: Boolean = true,
    expandFrom: Rect? = null,
    content: @Composable () -> Unit,
) {
    val active = LocalPageActive.current
    val parentGate = LocalPageBackGate.current
    val gate = remember(contentKey, parentGate) { PageBackGate(parentGate) }
    val dispatcherOwner = checkNotNull(LocalOnBackPressedDispatcherOwner.current)
    val inactiveOwner = remember(dispatcherOwner) {
        object : OnBackPressedDispatcherOwner {
            override val lifecycle = dispatcherOwner.lifecycle
            override val onBackPressedDispatcher = OnBackPressedDispatcher()
        }
    }
    BackHandler(enabled = active && open && !canNavigateBack) { }
    SwipeBackLayer(onBack = onBack, open = open, contentKey = contentKey, expandFrom = expandFrom,
        gestureEnabled = active && canNavigateBack, animateEnter = animateEnter,
        underlay = {
            // Material's retained drawer has its own BackHandler; isolate that callback too.
            CompositionLocalProvider(LocalPageActive provides (active && !open),
                LocalOnBackPressedDispatcherOwner provides if (active && !open) dispatcherOwner else inactiveOwner) { underlay() }
        },
        content = { CompositionLocalProvider(LocalPageActive provides active, LocalPageBackGate provides gate) { content() } },
        dragEnabled = gate.blockers.isEmpty() && WindowInsets.ime.getBottom(LocalDensity.current) == 0,
        startsInContent = gate::ownsStart)
}

/**
 * 页面右滑返回（所有下一级整页，ADR-0054）：在页面任意位置向右横拖，页面跟随手指；松手时按位移加上抛掷速度判断，
 * 超过三分之一屏宽就滑到右侧，动画结束才返回，否则回弹。竖向滑动由消息列表消费。
 * [underlay] 固定在原位，起始轻微横向受压，随右滑逐步恢复原状并渐亮。
 * 首页始终保留在同一个组合位置，返回时直接恢复交互，不重新创建列表及其按压状态。
 * 手势挂在位移图层外侧，指针坐标不随页面平移而变化。
 * 同一层上换成另一张页面时（[contentKey] 变化）重新播放入场。
 */
@Composable
internal fun SwipeBackLayer(
    onBack: () -> Unit,
    underlay: @Composable () -> Unit,
    open: Boolean = true,
    contentKey: Any? = null,
    gestureEnabled: Boolean = true,
    animateEnter: Boolean = true,
    dragEnabled: Boolean = true,
    expandFrom: Rect? = null,
    /** True when a drag starting at this window point belongs to the page's content. */
    startsInContent: (Offset) -> Boolean = { false },
    content: @Composable () -> Unit,
) {
    val currentOnBack by rememberUpdatedState(onBack)
    val currentStartsInContent by rememberUpdatedState(startsInContent)
    val windowOrigin = remember { arrayOf(Offset.Zero) }
    val offset = remember(open, contentKey) { Animatable(0f) }
    val scope = rememberCoroutineScope()
    var width by remember { mutableIntStateOf(0) }
    var dragOffset by remember(open, contentKey) { mutableFloatStateOf(0f) }
    var dragging by remember(open, contentKey) { mutableStateOf(false) }
    // Sample only when opening; removing the startup cover must not replay a push.
    var entering by remember(open, contentKey) { mutableStateOf(open && animateEnter) }
    var entranceStarted by remember(open, contentKey) { mutableStateOf(false) }
    var returning by remember(open, contentKey) { mutableStateOf(false) }
    var settleJob by remember(open, contentKey) { mutableStateOf<Job?>(null) }
    val edgeProgress = remember(open, contentKey) { Animatable(0f) }
    val edgeExit = remember(open, contentKey) { Animatable(0f) }
    var edgeBack by remember(open, contentKey) { mutableStateOf(false) }
    var edgeDirection by remember(open, contentKey) { mutableFloatStateOf(1f) }
    val scrim = MaterialTheme.colorScheme.scrim
    val shapeOrigin = remember(open, contentKey) { expandFrom }
    val shapeProgress = remember(open, contentKey) { Animatable(if (shapeOrigin != null) 0f else 1f) }

    fun position(): Float {
        if (!open) return width.toFloat()
        if (shapeOrigin != null && entering) return 0f
        if (entering && !entranceStarted) return width.toFloat()
        val value = if (dragging) dragOffset else offset.value
        return if (dragging && value > width) width + (value - width) * 0.18f else value
    }
    fun progress() = if (edgeBack) edgeProgress.value.coerceIn(0f, 1f) else (position() / width.coerceAtLeast(1)).coerceIn(0f, 1f)
    suspend fun commitBack() {
        currentOnBack()
        // If onBack closes the page or swaps contentKey, DisposableEffect cancels this job
        // before the recovery frames elapse; otherwise restore the layer so it cannot wedge.
        repeat(2) { withFrameNanos { } }
        if (edgeBack) {
            offset.snapTo(width.toFloat())
            edgeBack = false
            edgeProgress.snapTo(0f)
            edgeExit.snapTo(0f)
        }
        returning = false
        offset.animateTo(0f, if (ValueAnimator.areAnimatorsEnabled()) OrbisMotion.swipeBack() else tween(0))
    }
    fun settle(back: Boolean, velocity: Float) {
        val released = position()
        returning = back
        settleJob = scope.launch {
            offset.snapTo(released)
            dragging = false
            offset.animateTo(
                if (back) width.toFloat() else 0f,
                // Do not leave an invisible chat intercepting home taps while a spring's
                // sub-pixel tail settles (or oscillates back in from beyond the screen).
                if (!ValueAnimator.areAnimatorsEnabled()) tween(0) else if (back) tween(InteractionMotion.Dismiss) else OrbisMotion.swipeBack(),
                initialVelocity = velocity.coerceIn(-width * 4f, width * 4f),
            )
            if (back) commitBack()
        }
    }
    PredictiveBackHandler(enabled = open && gestureEnabled) { events ->
        // Native gestures supply both edges and draw their own indicator. Key/three-button
        // back supplies an empty flow and still uses the same single-commit lifecycle.
        if (returning) { events.collect { }; return@PredictiveBackHandler }
        settleJob?.cancel()
        entering = false
        dragging = false
        edgeBack = true
        try {
            events.collect { event ->
                edgeDirection = if (event.swipeEdge == BackEventCompat.EDGE_RIGHT) -1f else 1f
                edgeProgress.snapTo(if (ValueAnimator.areAnimatorsEnabled()) event.progress.coerceIn(0f, 1f) else 0f)
            }
            returning = true
            settleJob = scope.launch {
                edgeExit.snapTo(0f)
                edgeExit.animateTo(1f, tween(InteractionMotion.duration(InteractionMotion.Dismiss)))
                commitBack()
            }
        } catch (_: CancellationException) {
            settleJob = scope.launch {
                edgeProgress.animateTo(0f, if (ValueAnimator.areAnimatorsEnabled()) OrbisMotion.swipeBack() else tween(0))
                edgeBack = false
                offset.snapTo(0f)
            }
        }
    }
    DisposableEffect(open, contentKey) {
        onDispose { settleJob?.cancel() }
    }
    LaunchedEffect(open, contentKey, width) {
        if (open && width > 0 && entering) {
            settleJob = launch {
                if (shapeOrigin != null) {
                    offset.snapTo(0f); entranceStarted = true
                    shapeProgress.animateTo(1f, tween(InteractionMotion.duration(InteractionMotion.Page), easing = InteractionMotion.GlyphEase))
                } else {
                    if (!entranceStarted) offset.snapTo(width.toFloat())
                    entranceStarted = true
                    offset.animateTo(0f, if (ValueAnimator.areAnimatorsEnabled()) OrbisMotion.swipeBack() else tween(0))
                }
                entering = false
            }
        }
    }
    Box(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .clipToBounds()
            .onSizeChanged { width = it.width }
            .onGloballyPositioned { windowOrigin[0] = it.positionInWindow() }
            .pointerInput(open, contentKey, gestureEnabled, dragEnabled) {
                if (!open || !gestureEnabled || !dragEnabled) return@pointerInput
                val velocity = VelocityTracker()
                val edge = PageBackEdge.toPx()
                detectPageDrag(
                    accepts = { down -> down.x <= edge || !currentStartsInContent(down + windowOrigin[0]) },
                    onDragStart = {
                        if (!returning && !edgeBack) {
                            val currentPosition = position().coerceAtLeast(0f)
                            settleJob?.cancel()
                            dragOffset = currentPosition
                            dragging = true
                            entering = false
                            velocity.resetTracking()
                        }
                    },
                    onHorizontalDrag = { change, dragAmount ->
                        if (!dragging || returning) return@detectPageDrag
                        velocity.addPosition(change.uptimeMillis, change.position)
                        change.consume()
                        dragOffset = (dragOffset + dragAmount).coerceAtLeast(0f)
                    },
                    onDragEnd = {
                        if (dragging && !returning) {
                            val speed = velocity.calculateVelocity().x
                            val projected = position() + speed * 0.15f
                            settle(width > 0 && projected > width / 3f, speed)
                        }
                    },
                    onDragCancel = { if (dragging && !returning) settle(false, 0f) },
                )
            },
    ) {
        Box(Modifier.fillMaxSize()
            .then(if (open) Modifier.clearAndSetSemantics { } else Modifier)
            .graphicsLayer {
                val compression = 1f - progress()
                translationX = -24.dp.toPx() * compression
            }
            .drawWithContent {
                if (!open || entering || dragging || edgeBack || offset.isRunning || offset.value > 0f) {
                    drawContent()
                    val shade = if (edgeBack) (0.34f - 0.16f * edgeProgress.value) * (1f - edgeExit.value) else 0.34f * (1f - progress())
                    drawRect(scrim.copy(alpha = shade.coerceIn(0f, 0.34f)))
                }
            }) {
            underlay()
            // The revealed home is a preview until navigation finishes.
            if (open) Box(Modifier.matchParentSize().pointerInput(Unit) { detectTapGestures { } })
        }
        if (open) Box(Modifier.fillMaxSize().graphicsLayer {
            if (edgeBack) {
                val p = edgeProgress.value.coerceIn(0f, 1f)
                scaleX = 1f - InteractionMotion.EdgeShrink * p; scaleY = scaleX
                val shift = InteractionMotion.edgeShift(size.width, p, edgeDirection, 8.dp.toPx())
                translationX = shift + (size.width - shift) * edgeExit.value
                shape = RoundedCornerShape((24 * p).dp)
                clip = true
                // On commit the compressed page leaves before the source becomes interactive.
                alpha = 1f
            } else translationX = if (shapeOrigin == null && entering && !entranceStarted) size.width else position().coerceAtLeast(0f)
        }.porcelainSeam {
            if (edgeBack || shapeOrigin != null) 0f else (progress() * 8f).coerceAtMost(1f)
        }.drawWithContent {
            if (shapeOrigin != null && shapeProgress.value < 1f) {
                val p = shapeProgress.value
                val rect = Rect(shapeOrigin.left * (1-p), shapeOrigin.top * (1-p),
                    shapeOrigin.right + (size.width - shapeOrigin.right) * p,
                    shapeOrigin.bottom + (size.height - shapeOrigin.bottom) * p)
                val radius = 24.dp.toPx() * (1-p)
                clipPath(Path().apply { addRoundRect(RoundRect(rect, CornerRadius(radius))) }) { this@drawWithContent.drawContent() }
            } else drawContent()
        }) { content() }
    }
}

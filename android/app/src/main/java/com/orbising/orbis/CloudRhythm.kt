package com.orbising.orbis

import android.animation.ValueAnimator
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.PowerManager
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.structuralEqualityPolicy
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Canvas
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Paint
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.CompositingStrategy
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.withSaveLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.withContext

internal enum class CloudPlacement { Sessions, Chat, Dial, Settings }
internal class CloudStroke(val ink: CloudInk, val alpha: Float, val width: Float, val lag: Float, val points: FloatArray)
private enum class Wind { Still, Bend, Crown, Loose }

internal val LocalPowerSaveMode = staticCompositionLocalOf { false }

/** Observe system battery saver once at the theme root so decorative clocks yield cleanly. */
@Composable
internal fun rememberPowerSaveMode(): Boolean {
    val context = LocalContext.current
    val manager = remember(context) { runCatching { context.getSystemService(PowerManager::class.java) }.getOrNull() }
    var saving by remember(manager) { mutableStateOf(manager?.isPowerSaveMode == true) }
    DisposableEffect(context, manager) {
        if (manager == null) return@DisposableEffect onDispose {}
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, i: Intent?) { saving = manager.isPowerSaveMode }
        }
        val registered = runCatching {
            ContextCompat.registerReceiver(
                context,
                receiver,
                IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED),
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            true
        }.getOrDefault(false)
        saving = manager.isPowerSaveMode
        onDispose { if (registered) runCatching { context.unregisterReceiver(receiver) } }
    }
    return saving
}

@Composable
internal fun cloudMotionEnabled(): Boolean {
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    return LocalPageActive.current &&
        lifecycle == Lifecycle.State.RESUMED &&
        !LocalPowerSaveMode.current &&
        ValueAnimator.areAnimatorsEnabled()
}

internal fun quantizeCloudWind(origin: Float, clock: Float, period: Float, fps: Float = 24f): Float {
    val wrapped = ((origin + clock) % period + period) % period
    return if (fps > 0f) floor(wrapped * fps) / fps else wrapped
}

/** Spread per-card redraws across frame slots so running cards never spike the same vsync. */
internal fun staggerCloudCardTime(raw: Float, slot: Int, slots: Int = 3, fps: Float = 20f): Float {
    if (fps <= 0f || slots <= 1) return raw
    val step = 1f / fps
    val offset = slot.mod(slots) * (step / slots)
    return floor((raw + offset) / step) * step - offset
}

internal fun cloudEase(value: Float): Float {
    val t = value.coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
}

private class LastSignal(var value: Boolean? = null)

/** Animate a visible edge, not the initial value. null breaks continuity (hidden/stale).
 * Install the first frame synchronously; only draw/layer lambdas read subsequent frames. */
@Composable
internal fun rememberCloudBeat(
    signal: Boolean?,
    duration: Int,
    bothEdges: Boolean = false,
    owner: Any? = null,
    onFinished: (() -> Unit)? = null,
): State<Float>? {
    val previous = remember(owner) { LastSignal() }
    val beat = remember(previous, signal) {
        if (previous.value != null && signal != null && (signal || bothEdges)) Animatable(0f) else null
    }
    val currentOnFinished by rememberUpdatedState(onFinished)
    SideEffect { previous.value = signal }
    if (beat == null) return null
    LaunchedEffect(beat) {
        beat.animateTo(1f, tween(duration, easing = LinearEasing))
        currentOnFinished?.invoke()
    }
    return beat.asState()
}

private class WindFreeze(var value: Float = 0f, var initialized: Boolean = false)

@Composable
internal fun rememberCloudWind(
    period: Float = CloudArtwork.period,
    fps: Float = 24f,
    paused: Boolean = false,
): State<Float>? {
    if (!cloudMotionEnabled()) return null
    // Seed from uptime when this drawing owner is mounted/resumed, never zero on each tab.
    val origin = remember(period) { (android.os.SystemClock.uptimeMillis() % (period * 1000).toLong()) / 1000f }
    val clock = rememberInfiniteTransition(label = "cloud").animateFloat(
        0f, period,
        infiniteRepeatable(tween((period * 1000).toInt(), easing = LinearEasing)), label = "wind",
    )
    val pausedState = rememberUpdatedState(paused)
    val freeze = remember(period, fps) { WindFreeze(quantizeCloudWind(origin, 0f, period, fps), true) }
    // Only paint observes the clock; quantize to match iOS 24fps pacing and stop reading
    // clock while paused (e.g. active scroll) so zero decorative draw invalidations fire.
    return remember(clock, period, fps) {
        derivedStateOf(structuralEqualityPolicy()) {
            if (pausedState.value && freeze.initialized) {
                freeze.value
            } else {
                val next = quantizeCloudWind(origin, clock.value, period, fps)
                freeze.value = next
                freeze.initialized = true
                next
            }
        }
    }
}

@Composable
internal fun rememberWindGain(quiet: Boolean, animated: Boolean) = animateFloatAsState(
    if (quiet && animated) CloudFeedback.quietPercent / 100f else 1f,
    tween(if (animated) CloudFeedback.handoffMs else 0), label = "wind-attention")

private const val HazeBitmapSize = 96

private object CloudHazeCache {
    @Volatile private var day: ImageBitmap? = null
    @Volatile private var night: ImageBitmap? = null

    fun bitmap(dark: Boolean): ImageBitmap {
        val existing = if (dark) night else day
        if (existing != null) return existing
        return synchronized(this) {
            val cached = if (dark) night else day
            if (cached != null) return cached
            val image = ImageBitmap(HazeBitmapSize, HazeBitmapSize)
            val radius = HazeBitmapSize / 2f
            val center = Offset(radius, radius)
            val brush = Brush.radialGradient(
                *(if (dark) CloudArtwork.night else CloudArtwork.day)[CloudInk.Haze.ordinal],
                center = center,
                radius = radius,
            )
            CanvasDrawScope().draw(
                Density(1f),
                LayoutDirection.Ltr,
                Canvas(image),
                Size(HazeBitmapSize.toFloat(), HazeBitmapSize.toFloat()),
            ) {
                drawCircle(brush, radius, center)
            }
            image.prepareToDraw()
            if (dark) night = image else day = image
            image
        }
    }
}

/** A single underglaze behind opaque content. Read overscroll only at draw time. */
@Composable
internal fun Modifier.cloudRhythm(
    placement: CloudPlacement,
    quiet: Boolean = false,
    scrolling: Boolean = false,
    pull: (() -> Float)? = null,
): Modifier = cloudRhythm(placement, rememberCloudWind(paused = scrolling), quiet, pull)

/** A single underglaze behind opaque content using an explicit wind clock. */
@Composable
internal fun Modifier.cloudRhythm(
    placement: CloudPlacement,
    time: State<Float>?,
    quiet: Boolean = false,
    pull: (() -> Float)? = null,
): Modifier {
    val dark = LocalOrbisDarkTheme.current
    val base = MaterialTheme.colorScheme.surface
    val gain = rememberWindGain(quiet, time != null)
    val glaze = rememberCloudBeat(if (time == null) null else dark, CloudFeedback.inkMs, bothEdges = true)
    val tail = if (time != null && pull != null) {
        val follow = remember { Animatable(0f) }
        val current by rememberUpdatedState(pull)
        LaunchedEffect(follow) {
            snapshotFlow { current().coerceIn(0f, 1.3f) }.collectLatest { target ->
                if (target > follow.value) follow.snapTo(target)
                else follow.animateTo(target, tween(CloudFeedback.tailMs, easing = InteractionMotion.GlyphEase))
            }
        }
        follow
    } else null
    // Wind invalidates the glaze, not the foreground list or the surrounding dial.
    return graphicsLayer().drawWithCache {
        val dial = placement == CloudPlacement.Dial
        val scale = minOf(1.35f * density, size.width / 390f, size.height / 280f)
        val upper = minOf(scale, size.height / (if (dial) 488f else 370f))
        val hem = minOf(scale * (if (dial) 1f else 1.2f), size.height / (if (dial) 420f else 340f))
        // The Android sessions viewport also includes the fixed 56dp host row.
        val anchor = when (placement) {
            CloudPlacement.Sessions -> 56f * density + 12f * upper
            CloudPlacement.Dial -> 83f * upper
            else -> 93f * upper
        }
        // The next profile sits about 96dp below the gate. Let the wave emerge beneath it.
        val dialInset = minOf(CloudArtwork.dialHemInset * hem, maxOf(78f * hem, size.height / 2 - 96f * density))
        val bottom = if (dial) dialInset else CloudArtwork.hemInset * hem
        // All four surfaces share the same base. Fade only the strips touched by crown/hem.
        val topFade = if (dial) size.height * CloudArtwork.dialFadeTop else CloudArtwork.edgeTop * density
        val bottomFade = if (dial) size.height * CloudArtwork.dialFadeBottom else CloudArtwork.edgeBottom * density
        val clear = base.copy(alpha = 0f)
        val topEdge = Brush.verticalGradient(listOf(base, clear), endY = topFade)
        val bottomEdge = Brush.verticalGradient(listOf(clear, base), endY = bottomFade)
        val crownFadeLeft = (size.width - 210f * upper).coerceAtLeast(0f)
        val hemFadeWidth = minOf(size.width, 460f * scale)
        val baseDepth = (if (dark) 0.9f else 1f) * (if (placement == CloudPlacement.Settings) 0.72f else 1f)
        val crown = CloudArtwork.crown.brushes(dark)
        val curl = CloudArtwork.curl.brushes(dark)
        val loose = CloudArtwork.loose.brushes(dark)
        val trail = CloudArtwork.trail.brushes(dark)
        val haze = CloudHazeCache.bitmap(dark)
        onDrawBehind {
            if (scale <= 0f) return@onDrawBehind
            val depth = baseDepth * gain.value * (0.72f + 0.28f * cloudEase(glaze?.value ?: 1f))
            val t = PorcelainMotion.wind(time?.value ?: 0f, CloudArtwork.period, CloudFeedback.gustPercent)
            val tug = if (time == null) 0f else (pull?.invoke() ?: 0f).coerceIn(0f, 1.3f) * density
            val tailTug = tail?.value?.times(density) ?: tug
            clipRect {
                withTransform({
                    translate(size.width - 390 * upper, anchor - 174 * upper + CloudArtwork.pullCrown * tug)
                    scale(upper, upper, Offset.Zero)
                }) {
                    withTransform({
                        translate(406f - 169f, 211f - 134f)
                        scale(338f / HazeBitmapSize, 268f / HazeBitmapSize, Offset.Zero)
                    }) {
                        drawImage(haze, alpha = depth * CloudArtwork.crownAlpha)
                    }
                    crown.paint(this, depth * CloudArtwork.crownAlpha * sample(CloudArtwork.tail, t - 2.7f), Wind.Crown, t - 2.7f)
                }
                withTransform({
                    translate(0f, size.height - bottom + CloudArtwork.pullHem * tailTug)
                    scale(scale, hem, Offset.Zero)
                }) {
                    val phase = t + 1.5f
                    val alpha = depth * CloudArtwork.hemAlpha
                    withTransform({
                        translate(18f - 151f, 95f - 64f)
                        scale(302f / HazeBitmapSize, 128f / HazeBitmapSize, Offset.Zero)
                    }) {
                        drawImage(haze, alpha = alpha)
                    }
                    val wisp = sample(CloudArtwork.wisp, phase)
                    if (wisp > 0f) {
                        // Move the shader with the loose filament, not just its outline.
                        val u = ((phase % CloudArtwork.period - 1f) / 9f).coerceIn(0f, 1f)
                        withTransform({ translate(62f + u * 194f, -14f * u); scale(0.7f + 0.68f * u, 1f, Offset.Zero) }) {
                            loose.paint(this, alpha * wisp, Wind.Loose, phase)
                        }
                    }
                    curl.paint(this, alpha * sample(CloudArtwork.head, phase), Wind.Bend, phase)
                    trail.paint(this, alpha * sample(CloudArtwork.tail, phase), Wind.Bend, phase)
                }
                if (size.width > crownFadeLeft) {
                    drawRect(topEdge, topLeft = Offset(crownFadeLeft, 0f), size = Size(size.width - crownFadeLeft, topFade))
                }
                if (hemFadeWidth > 0f) {
                    withTransform({ translate(0f, size.height - bottomFade) }) {
                        drawRect(bottomEdge, size = Size(hemFadeWidth, bottomFade))
                    }
                }
            }
        }
    }.graphicsLayer()
}

/** Painted inside the existing active tool, microphone or composer well's clip. */
@Composable
internal fun rememberCloudRiver(flowing: Boolean, sharedTime: State<Float>? = null): DrawScope.(Float) -> Unit {
    val time = sharedTime ?: if (flowing) rememberCloudWind() else null
    val dark = LocalOrbisDarkTheme.current
    return remember(time, dark) {
        val head = CloudArtwork.riverHead.brushes(dark)
        val tail = CloudArtwork.riverTail.brushes(dark)
        val drawRiver: DrawScope.(Float) -> Unit = { gain ->
            val raw = (time?.value ?: 0f) % CloudArtwork.period
            val t = PorcelainMotion.wind(raw, CloudArtwork.period, CloudFeedback.gustPercent) + 2.5f
            val space = maxOf(size.height * 0.52f, size.height - CloudArtwork.riverTextBand * density)
            val height = minOf(space, size.height * CloudArtwork.riverFraction, CloudArtwork.riverMax * density)
            val drop = minOf(10f * density, size.height * 0.09f)
            withTransform({ translate(0f, size.height - height + drop); scale(size.width / 326f, height / 95f, Offset.Zero) }) {
                head.paint(this, gain * 0.62f * sample(CloudArtwork.head, t), Wind.Bend, t)
                tail.paint(this, gain * 0.62f * sample(CloudArtwork.tail, t), Wind.Bend, t)
            }
        }
        drawRiver
    }
}

@Composable
internal fun Modifier.cloudFinial(pull: () -> Float): Modifier {
    val dark = LocalOrbisDarkTheme.current
    val animate = LocalPageActive.current && ValueAnimator.areAnimatorsEnabled()
    return drawWithCache {
        val brushes = CloudArtwork.finial.brushes(dark)
        val px = density
        val s = minOf(size.width / 176f, (size.height + 7f * px) / 72f)
        onDrawBehind {
            val amount = if (animate) pull().coerceIn(0f, 1.3f) else 0f
            if (size.width > 36 * px) withTransform({
                val sy = s * (1 + 0.12f * amount)
                translate(4f * amount * px, (size.height - 72 * sy) / 2f + (2f * amount - 1) * px)
                scale(s * (1 + 0.09f * amount), sy, Offset.Zero)
            }) { brushes.paint(this, 0.62f) }
        }
    }
}

/** Immutable compound contours shared by every row. Precompute bounds once for thread-safe reads. */
internal class CloudCardLine(val width: Float, vararg contours: FloatArray, val alpha: Float = 1f) {
    val path = Path().apply {
        contours.forEach { p ->
            moveTo(p[0], p[1])
            for (i in 2 until p.size step 6) cubicTo(p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5])
        }
    }
    val bounds: Rect = path.getBounds()
    val style = if (width == 0f) Fill else Stroke(width, cap = StrokeCap.Round, join = StrokeJoin.Round)
}

/** Only two path joins per row/column at initialization; no per-frame tiling or bitmap allocation. */
internal class CloudWeave(
    dx: Float, dy: Float, val angle: Float, left: Int, right: Int, top: Int, bottom: Int, val tile: CloudCardLine,
) {
    val path by lazy {
        val row = Path().apply { for (i in left..right) addPath(tile.path, Offset(dx * i, 0f)) }
        Path().apply { for (j in top..bottom) addPath(row, Offset(0f, dy * j)) }
    }
}

internal enum class CloudCardEffect { Still, Drift, Sway, Trace, Shine, Emboss }
internal class CloudCardLayer(
    val lines: List<CloudCardLine>, val fill: Pair<Color, Color>?, val edge: Pair<Color, Color>,
    val alpha: Float, val x: Float, val y: Float, val sx: Float, val sy: Float, val angle: Float,
    val effect: CloudCardEffect, val weave: CloudWeave?,
) {
    fun shade() = weave?.let {
        val bounds = lines.first().bounds
        Brush.linearGradient(*CloudArtwork.day[CloudInk.Shade.ordinal], start = bounds.topLeft,
            end = Offset(bounds.left + bounds.width * 0.2f, bounds.bottom))
    }
}

internal enum class CardEngraving { Running, Waiting, Idle, Carved, Approval }

/** YUN-07. The surface owns the clip and hit target. Draw only behind its label. */
@Composable
internal fun Modifier.cloudGlaze(
    origin: Offset?,
    pressed: Boolean,
    onFinished: (() -> Unit)? = null,
): Modifier {
    if (origin == null) return this
    val release = rememberCloudBeat(!pressed, CloudFeedback.glazeMs, onFinished = onFinished)
    val currentOnFinished by rememberUpdatedState(onFinished)
    LaunchedEffect(origin, pressed, release) {
        if (!pressed && release == null) currentOnFinished?.invoke()
    }
    val material = rememberNeumorphColors()
    val faint = LocalOrbisPalette.current.faint
    val dark = LocalOrbisDarkTheme.current
    return drawWithCache {
        val radius = 24.dp.toPx()
        val corners = CornerRadius(radius)
        val shadow = Brush.radialGradient(listOf(material.darkShadow.copy(alpha = material.darkShadow.alpha * 0.48f),
            Color.Transparent), Offset(origin.x, 0f), 105.dp.toPx())
        val pressTopReach = 99.dp.toPx()
        val pressBottomReach = 116.dp.toPx()
        val pressTopBrush = Brush.horizontalGradient(listOf(Color.Transparent, faint, Color.Transparent),
            origin.x - pressTopReach, origin.x + pressTopReach)
        val pressBottomBrush = Brush.horizontalGradient(listOf(Color.Transparent, material.lightShadow, Color.Transparent),
            origin.x - pressBottomReach, origin.x + pressBottomReach)
        val pressTopStroke = Stroke(1.8.dp.toPx())
        val pressBottomStroke = Stroke(2.2.dp.toPx())
        val releaseOuterStroke = Stroke(3.2.dp.toPx())
        val releaseInnerStroke = Stroke(1.5.dp.toPx())
        val releaseOuterColors = listOf(Color.Transparent, material.lightShadow, Color.Transparent)
        val releaseInnerColors = listOf(Color.Transparent, Color.White, Color.Transparent)
        val releaseOuterReach = 62.dp.toPx()
        val releaseInnerReach = 36.dp.toPx()
        val whiteStrength = if (dark) 0.22f else 0.95f
        onDrawBehind {
            fun drawBevel(y: Float, brush: Brush, stroke: Stroke, alpha: Float = 1f) {
                clipRect(top = y - radius, bottom = y + radius) {
                    drawRoundRect(brush, cornerRadius = corners, alpha = alpha, style = stroke)
                }
            }
            if (pressed) {
                withTransform({ scale(1f, 0.2f, Offset.Zero) }) { drawRect(shadow, size = Size(size.width, size.height * 5)) }
                drawBevel(0f, pressTopBrush, pressTopStroke, 0.45f)
                drawBevel(size.height, pressBottomBrush, pressBottomStroke)
            } else {
                val p = release?.value ?: 1f
                if (p >= 1f) return@onDrawBehind
                val strength = cloudEase(p / 0.29f) * (1f - cloudEase((p - 0.29f) / 0.71f))
                val y = if (origin.y < size.height * 0.45f) 0f else size.height
                val sign = if (origin.x < size.width / 2) -1f else 1f
                val inset = minOf(6.dp.toPx(), size.width / 2)
                val x = (origin.x + sign * (71 * (1f - (1f - p).pow(1.9f)) - 5) * density).coerceIn(inset, size.width - inset)
                drawBevel(y, Brush.horizontalGradient(releaseOuterColors, x - releaseOuterReach, x + releaseOuterReach),
                    releaseOuterStroke, strength)
                drawBevel(y, Brush.horizontalGradient(releaseInnerColors, x - releaseInnerReach, x + releaseInnerReach),
                    releaseInnerStroke, strength * whiteStrength)
            }
        }
    }
}

internal fun HomeRuntimeCard.engraving(): CardEngraving {
    if (hasPendingInteraction) return CardEngraving.Waiting
    return when (runtime.presentationStatus) {
        "waiting", "waiting_interaction", "waiting_local_interaction" -> CardEngraving.Waiting
        "running", "compacting", "starting", "background" -> CardEngraving.Running
        // Keep the same impression across list reorders, even while a card is being swiped.
        else -> {
            val id = runtime.sessionId ?: runtime.runtimeId
            if ((id.lastOrNull()?.code ?: 0) % 2 == 0) CardEngraving.Idle else CardEngraving.Carved
        }
    }
}

/** The surrounding surface already clips to its live shape. Isolate only the small corner
 * for the fade: never apply DstIn to the card, its rim, or any of the controls. */
@Composable
internal fun Modifier.cloudEngraving(
    kind: CardEngraving, wind: State<Float>? = null, selecting: Boolean = false, settling: Boolean = false,
    session: String? = null, gain: State<Float>? = null,
): Modifier {
    val dark = LocalOrbisDarkTheme.current
    val prints = LocalCloudPrints.current
    val lag = remember(session) { PorcelainMotion.lag(session.orEmpty()) * CloudFeedback.cardLagMs / 1000f }
    val slot = remember(session) { (PorcelainMotion.lag(session.orEmpty()) * 3f).toInt().coerceIn(0, 2) }
    val isRunning = kind == CardEngraving.Running
    // Quantize per-card in a structural derivedStateOf so non-active slots skip onDrawBehind altogether.
    val cardWind = remember(wind, slot, isRunning) {
        if (wind == null || !isRunning) wind
        else derivedStateOf(structuralEqualityPolicy()) { staggerCloudCardTime(wind.value, slot) }
    }
    val finish = rememberCloudBeat(when {
        wind == null || selecting -> null
        kind == CardEngraving.Running -> false
        settling && (kind == CardEngraving.Idle || kind == CardEngraving.Carved) -> true
        else -> null
    }, CloudFeedback.finishMs, owner = session)
    // Freeze the nib at handoff, not the moving wind.
    val start = remember(finish) { if (finish != null) wind?.value else null }
    return graphicsLayer().drawWithCache {
        val waiting = kind == CardEngraving.Waiting
        val approval = kind == CardEngraving.Approval
        val width = minOf(size.width * (if (waiting) 0.37f else if (size.width < 320 * density) 0.38f else 0.41f),
            size.height * 1.9f, 224f * density)
        val height = minOf(size.height, if (approval) 124f * density else width)
        val origin = Offset(size.width - width, size.height - height)
        val center = Offset(width / 2, height / 2)
        val a = PI * (if (waiting) 30 else 20) / 180
        val axis = Offset(cos(a).toFloat(), sin(a).toFloat())
        val radius = axis * ((width * axis.x + height * axis.y) / 2f)
        val fade = Brush.linearGradient(
            (if (waiting) 0.19f else 0.06f) to Color.Transparent,
            (if (waiting) 0.44f else 0.37f) to Color.Black.copy(alpha = if (waiting) 0.4f else 0.533f),
            (if (waiting) 0.75f else 0.65f) to Color.Black,
            start = center - radius, end = center + radius,
        )
        // Android's model/status row ends at the trailing indicator, unlike the left-aligned
        // iOS label. Feather the ink under that text without moving or truncating any labels.
        val textEnd = width - (16 + 24 + 12) * density
        val textCenter = Offset(textEnd - 34f * density, height - (16f + 21f * fontScale) * density)
        val clearanceRadius = 80f * density
        val textScale = (0.64f * fontScale).coerceIn(0.55f, 1f)
        val textClearance = if (approval) null else Brush.radialGradient(
            0.35f to Color.Black.copy(alpha = 0.95f), 0.55f to Color.Black.copy(alpha = 0.78f),
            0.8f to Color.Black.copy(alpha = 0.23f), 1f to Color.Transparent,
            center = textCenter, radius = clearanceRadius,
        )
        val markerCenter = Offset(width - 28f * density, 28f * density - origin.y)
        val markerRadius = 23f * density
        val markerClearance = if (!selecting) null else Brush.radialGradient(
            0.61f to Color.Black, 1f to Color.Transparent,
            center = markerCenter, radius = markerRadius,
        )
        val pixels = IntSize(ceil(width).toInt(), ceil(height).toInt())
        // Bake all static corner/text/selection masks once into a half-res alpha bitmap so each
        // frame needs only a single DstIn blit instead of 2–3 gradient shader passes.
        val maskBitmap = if (pixels.width > 0 && pixels.height > 0) {
            val maskScale = 0.5f
            val maskW = ceil(width * maskScale).toInt().coerceAtLeast(1)
            val maskH = ceil(height * maskScale).toInt().coerceAtLeast(1)
            ImageBitmap(maskW, maskH).also { bmp ->
                CanvasDrawScope().draw(
                    Density(1f),
                    LayoutDirection.Ltr,
                    Canvas(bmp),
                    Size(maskW.toFloat(), maskH.toFloat()),
                ) {
                    withTransform({ scale(maskScale, maskScale, Offset.Zero) }) {
                        drawRect(fade, size = Size(width, height))
                        if (textClearance != null) {
                            withTransform({ scale(1f, textScale, textCenter) }) {
                                drawCircle(textClearance, clearanceRadius, textCenter, blendMode = BlendMode.DstOut)
                            }
                        }
                        if (markerClearance != null) {
                            drawCircle(markerClearance, markerRadius, markerCenter, blendMode = BlendMode.DstOut)
                        }
                    }
                }
                bmp.prepareToDraw()
            }
        } else null
        val ink = obtainGraphicsLayer().apply {
            compositingStrategy = CompositingStrategy.Offscreen
            alpha = 0.62f * (if (approval) 0.29f else 1f)
        }
        val running = kind == CardEngraving.Running
        val trace by lazy(LazyThreadSafetyMode.NONE) { CloudTrace(CloudCards.running.first { it.effect == CloudCardEffect.Trace }, dark) }
        val wash = if (finish != null) Paint() else null
        var recordedArt: CloudPrints? = null
        var recordedTime = Float.NaN
        var recordedGain = Float.NaN
        var recordedProgress = Float.NaN
        var recordedRawPresent = false
        onDrawBehind {
            if (width <= 0 || height <= 0 || maskBitmap == null) return@onDrawBehind
            val art = prints.value ?: return@onDrawBehind
            val layers = when (kind) {
                CardEngraving.Running -> art.running
                CardEngraving.Waiting, CardEngraving.Approval -> art.waiting
                CardEngraving.Idle -> art.idle
                CardEngraving.Carved -> art.carved
            }
            val progress = finish?.value ?: 1f
            val sampledRaw = if (running || progress < 1f) cardWind?.value else null
            fun phase(at: Float) = PorcelainMotion.wind(if (at < 0) at + CloudCards.cycle else at,
                CloudArtwork.period, CloudFeedback.gustPercent)
            val t = if (sampledRaw == null) 0f else phase(sampledRaw - lag)
            val currentGain = if (running && sampledRaw != null) gain?.value ?: 1f else 1f
            val rawPresent = sampledRaw != null
            val needsRecord = recordedArt !== art ||
                recordedProgress != progress ||
                recordedRawPresent != rawPresent ||
                ((running || progress < 1f) && (recordedTime != t || recordedGain != currentGain))
            if (needsRecord) {
                recordedArt = art
                recordedTime = t
                recordedGain = currentGain
                recordedProgress = progress
                recordedRawPresent = rawPresent
                ink.record(this@drawWithCache, layoutDirection, pixels) {
                    withTransform({ scale(width / CardArt.width, height / CardArt.height, Offset.Zero) }) {
                        if (progress < 1f && wash != null) {
                            // YUN-08. Dry the ink towards the curl, inside both text masks.
                            layers.forEach { drawPrint(it, 0f, cloudEase(progress / 0.65f)) }
                            val bounds = Rect(Offset.Zero, CardArt)
                            drawContext.canvas.withSaveLayer(bounds, wash) {
                                art.running.forEach { drawPrint(it, t) }
                                val x = -78f + 310f * progress
                                drawRect(Brush.linearGradient(listOf(Color.Transparent, Color.Black),
                                    Offset(x - 28, 99f), Offset(x + 37, 74f)), size = bounds.size, blendMode = BlendMode.DstIn)
                            }
                            // Recover the visible nib at the falling edge, not the start of the path.
                            val nibOrigin = phase((start ?: 0f) - lag)
                            trace.finish(this, progress, nibOrigin / CloudCards.trace % 1f)
                        } else {
                            var baseDrawn = false
                            layers.forEach { stamp ->
                                if (running && !baseDrawn && stamp.effect == CloudCardEffect.Shine) {
                                    trace.drawBase(this)
                                    baseDrawn = true
                                }
                                drawPrint(stamp, t)
                            }
                            if (running) {
                                if (!baseDrawn) trace.drawBase(this)
                                if (rawPresent) trace.draw(this, t, currentGain)
                            }
                        }
                    }
                    drawImage(maskBitmap, dstSize = pixels, blendMode = BlendMode.DstIn)
                }
            }
            withTransform({ translate(origin.x, origin.y) }) { drawLayer(ink) }
        }
    }.graphicsLayer()
}

private val CardArt = Size(188f, 134f)
private const val ThreadTravel = 11f

/** Group adjacent static items and omit Trace (drawn directly as a 4-cubic vector) to cut overdraw. */
internal fun <T> batchRunningEffects(items: List<T>, effectOf: (T) -> CloudCardEffect): List<List<T>> {
    val batches = mutableListOf<List<T>>()
    val pendingStill = mutableListOf<T>()
    fun flushStill() {
        if (pendingStill.isNotEmpty()) {
            batches += pendingStill.toList()
            pendingStill.clear()
        }
    }
    for (item in items) {
        when (effectOf(item)) {
            CloudCardEffect.Trace -> continue
            CloudCardEffect.Still -> pendingStill += item
            else -> {
                flushStill()
                batches += listOf(item)
            }
        }
    }
    flushStill()
    return batches
}

internal fun batchRunningCardLayers(layers: List<CloudCardLayer>): List<List<CloudCardLayer>> =
    batchRunningEffects(layers) { it.effect }

/** One set of impressions per theme, shared by the list and approval cards. The
 * ink is fixed; only the pose, glints and path segment change from frame to frame. */
internal class CloudPrints(private val density: Density, private val dark: Boolean) {
    class Print(
        val effect: CloudCardEffect,
        val image: ImageBitmap,
        val scale: Float,
        val originX: Float,
        val originY: Float,
    )

    private fun tightBounds(layer: CloudCardLayer): Rect? {
        if (layer.effect != CloudCardEffect.Shine || layer.weave != null) return null
        if (layer.x != 0f || layer.y != 0f || layer.angle != 0f || layer.sx != 1f || layer.sy != 1f) return null
        var left = Float.POSITIVE_INFINITY
        var top = Float.POSITIVE_INFINITY
        var right = Float.NEGATIVE_INFINITY
        var bottom = Float.NEGATIVE_INFINITY
        for (line in layer.lines) {
            val b = line.bounds
            if (b.left < left) left = b.left
            if (b.top < top) top = b.top
            if (b.right > right) right = b.right
            if (b.bottom > bottom) bottom = b.bottom
        }
        if (!left.isFinite() || right <= left || bottom <= top) return null
        val pad = 2f
        return Rect(
            (left - pad).coerceAtLeast(0f),
            (top - pad).coerceAtLeast(0f),
            (right + pad).coerceAtMost(CardArt.width),
            (bottom + pad).coerceAtMost(CardArt.height),
        )
    }

    private fun print(layers: List<CloudCardLayer>): Print {
        val effect = layers.first().effect
        val scale = density.density
        val tight = if (layers.size == 1) tightBounds(layers.first()) else null
        val originX: Float
        val originY: Float
        val artW: Float
        val artH: Float
        if (tight != null) {
            originX = tight.left
            originY = tight.top
            artW = tight.width
            artH = tight.height
        } else {
            val inset = when (effect) {
                CloudCardEffect.Drift, CloudCardEffect.Sway -> ThreadTravel
                else -> 0f
            }
            originX = -inset
            originY = -inset
            artW = CardArt.width + 2 * inset
            artH = CardArt.height + 2 * inset
        }
        val width = ceil(artW * scale).toInt().coerceAtLeast(1)
        val height = ceil(artH * scale).toInt().coerceAtLeast(1)
        val image = ImageBitmap(width, height)
        CanvasDrawScope().draw(density, LayoutDirection.Ltr, Canvas(image), Size(width.toFloat(), height.toFloat())) {
            withTransform({ scale(scale, scale, Offset.Zero); translate(-originX, -originY) }) {
                layers.forEach { drawCardLayer(it, dark) }
            }
        }
        image.prepareToDraw()
        return Print(effect, image, scale, originX, originY)
    }

    val idle = listOf(print(CloudCards.idle))
    val carved = listOf(print(CloudCards.carved))
    val waiting = listOf(print(CloudCards.waiting))
    val running = batchRunningCardLayers(CloudCards.running).map { print(it) }
}

internal val LocalCloudPrints = staticCompositionLocalOf<State<CloudPrints?>> { mutableStateOf(null) }

private class CloudPrintsCache(val scale: Float) {
    var day: CloudPrints? = null
    var night: CloudPrints? = null
    fun get(dark: Boolean): CloudPrints? = if (dark) night else day
    fun set(dark: Boolean, value: CloudPrints) {
        if (dark) night = value else day = value
    }
}

@Composable
internal fun rememberCloudPrints(dark: Boolean): State<CloudPrints?> {
    val scale = LocalDensity.current.density
    val cache = remember(scale) { CloudPrintsCache(scale) }
    val state = remember(scale) { mutableStateOf<CloudPrints?>(cache.get(dark)) }
    LaunchedEffect(scale, dark) {
        val cached = cache.get(dark)
        if (cached != null) {
            state.value = cached
            return@LaunchedEffect
        }
        // Keep the previous theme's prints visible while the new theme rasterizes off-thread.
        val built = withContext(Dispatchers.Default) { CloudPrints(Density(scale), dark) }
        cache.set(dark, built)
        state.value = built
    }
    return state
}

private fun DrawScope.drawPrint(stamp: CloudPrints.Print, t: Float, opacity: Float = 1f) {
    fun wave(duration: Float, lead: Float = 0f) = (1f - cos(PI * (t + lead) / duration).toFloat()) / 2f
    val alpha = opacity * if (stamp.effect == CloudCardEffect.Shine) 0.42f + 0.58f * wave(CloudCards.shine, CloudCards.shineLead) else 1f
    withTransform({
        when (stamp.effect) {
            CloudCardEffect.Drift -> {
                val phase = wave(CloudCards.drift)
                translate(4f - ThreadTravel * phase, -2f + 4f * phase)
            }
            CloudCardEffect.Sway -> {
                val phase = wave(CloudCards.sway, CloudCards.swayLead)
                translate(-6f + ThreadTravel * phase, 1f - 5f * phase)
                rotate(-0.7f + 1.8f * phase, Offset(135f, 93f))
            }
            else -> Unit
        }
        translate(stamp.originX, stamp.originY)
        scale(1 / stamp.scale, 1 / stamp.scale, Offset.Zero)
    }) { drawImage(stamp.image, alpha = alpha) }
}

private fun DrawScope.drawCardLayer(layer: CloudCardLayer, dark: Boolean) {
    fun Pair<Color, Color>.ink() = if (dark) second else first
    val alpha = layer.alpha
    withTransform({
        translate(layer.x, layer.y)
        rotate(layer.angle, Offset.Zero)
        scale(layer.sx, layer.sy, Offset.Zero)
    }) {
        val silhouette = layer.lines[0].path
        layer.fill?.let { drawPath(silhouette, it.ink(), alpha) }
        layer.shade()?.let { drawPath(silhouette, it, alpha) }
        layer.weave?.let { weave ->
            clipPath(silhouette) {
                withTransform({ rotate(weave.angle, Offset.Zero) }) {
                    drawPath(weave.path, layer.edge.ink(), alpha * weave.tile.alpha, weave.tile.style)
                }
            }
        }
        layer.lines.forEach { line ->
            val style = if (layer.effect == CloudCardEffect.Emboss) Stroke(line.width + 1.2f, cap = StrokeCap.Round) else line.style
            drawPath(line.path, layer.edge.ink(), alpha * line.alpha, style)
        }
    }
}

private class CloudTrace(layer: CloudCardLayer, dark: Boolean) {
    private val line = layer.lines.first()
    private val path = line.path
    private val baseStyle = line.style
    private val ink = if (dark) layer.edge.second else layer.edge.first
    private val glint = if (dark) CloudCards.rim.second else CloudCards.rim.first
    private val measure = PathMeasure().apply { setPath(path, false) }
    private val segment = Path()
    private val style = Stroke(2.7f, cap = StrokeCap.Round)
    private val brush = line.bounds.let { b ->
        Brush.linearGradient(*(if (dark) CloudArtwork.night else CloudArtwork.day)[CloudInk.Tracer.ordinal],
            start = Offset(b.left, b.top + b.height * 0.3f), end = Offset(b.right, b.top + b.height * 0.7f))
    }

    fun drawBase(scope: DrawScope) {
        scope.drawPath(path, ink, alpha = 1f, style = baseStyle)
    }

    fun draw(scope: DrawScope, time: Float, alpha: Float) {
        val start = time / CloudCards.trace % 1f
        val length = measure.length
        segment.rewind()
        measure.getSegment(start * length, minOf(1f, start + 0.13f) * length, segment)
        if (start > 0.87f) measure.getSegment(0f, (start - 0.87f) * length, segment)
        scope.drawPath(segment, brush, alpha = alpha, style = style)
    }

    fun finish(scope: DrawScope, progress: Float, start: Float) {
        val from = PorcelainMotion.nib(start, progress)
        val alpha = 1f - cloudEase((progress - 0.72f) / 0.22f)
        val length = measure.length
        segment.rewind()
        measure.getSegment(from * length, length, segment)
        scope.drawPath(segment, ink, alpha, Stroke(1.1f))
        segment.rewind()
        measure.getSegment(from * length, minOf(1f, from + 0.085f) * length, segment)
        scope.drawPath(segment, glint, alpha, Stroke(2.1f, cap = StrokeCap.Round))
    }
}

/** The true hub axis is off screen. Repeat the three branches on the visible upper annulus. */
@Composable
internal fun Modifier.dialBrocade(g: DualDialGeometry): Modifier {
    val dark = LocalOrbisDarkTheme.current
    return drawWithCache {
        val px = density
        val band = g.radius - g.hubRadius - 30f
        val r = g.hubRadius + band / 2 + 10f
        val d = minOf(78f, band - 12f, g.cy * 0.5f)
        val dy = minOf(r * 0.57f, g.cy - d / 2 - 4f)
        val hole = Path().apply { addOval(Rect(Offset(g.cx, g.cy), g.holeRadius)) }
        val arms = CloudArtwork.brocade.brushes(dark)
        fun DrawScope.brocade(x: Float, y: Float, diameter: Float) {
            withTransform({ translate(x, y); scale(diameter / 200f, diameter / 200f, Offset.Zero) }) {
                repeat(3) { index ->
                    withTransform({ rotate(index * 120f - 12f, Offset.Zero); translate(-100f, -100f) }) {
                        arms.paint(this, 0.31f)
                    }
                }
            }
        }
        onDrawBehind {
            withTransform({ scale(px, px, Offset.Zero) }) {
                if (d > 28) brocade(g.cx + sqrt(r * r - dy * dy), g.cy - dy, d)
                clipPath(hole) { brocade(g.cx + 0.62f * g.holeRadius - 4f, g.cy, g.holeRadius * 1.24f) }
            }
        }
    }
}

private fun sample(values: FloatArray, time: Float): Float {
    val index = time * values.size / CloudArtwork.period
    val base = floor(index)
    val i = base.toInt().mod(values.size)
    return values[i] + (values[(i + 1) % values.size] - values[i]) * (index - base)
}

private fun List<CloudStroke>.brushes(dark: Boolean) = map { CloudBrush(it, dark) }
private fun List<CloudBrush>.paint(scope: DrawScope, alpha: Float, wind: Wind = Wind.Still, time: Float = 0f) {
    forEach { it.paint(scope, alpha, wind, time) }
}

/** Keep one path and shader per stroke while the wind travels along the Bezier control points. */
private class CloudBrush(private val stroke: CloudStroke, dark: Boolean) {
    private val path = Path()
    private var stillBuilt = false
    private val style = if (stroke.width == 0f) Fill else Stroke(stroke.width, cap = StrokeCap.Round)
    private val brush: Brush

    init {
        val points = stroke.points
        val horizontal = stroke.ink != CloudInk.Wash
        val axis = (if (horizontal) 0 else 1) until points.size step 2
        val start = axis.minOf { points[it] }
        val end = axis.maxOf { points[it] }
        val stops = (if (dark) CloudArtwork.night else CloudArtwork.day)[stroke.ink.ordinal]
        brush = if (horizontal) Brush.horizontalGradient(*stops, startX = start, endX = end)
                else Brush.verticalGradient(*stops, startY = start, endY = end)
    }

    private fun bendX(x: Float, y: Float, wind: Wind, time: Float): Float {
        if (wind == Wind.Still || wind == Wind.Loose) return x
        val phase = time - stroke.lag - x / 76f
        val reach = if (wind == Wind.Crown) 0.65f else 1.3f - y / 210f
        return x + sample(CloudArtwork.drift, phase) * (if (wind == Wind.Crown) 28f else 52f * reach)
    }

    private fun bendY(x: Float, y: Float, wind: Wind, time: Float): Float {
        if (wind == Wind.Still) return y
        if (wind == Wind.Loose) return y - 22f * sample(CloudArtwork.unfurl, time - x / 60f)
        val phase = time - stroke.lag - x / 76f
        val reach = if (wind == Wind.Crown) 0.65f else 1.3f - y / 210f
        return y + sample(CloudArtwork.lift, phase) * reach
    }

    fun paint(scope: DrawScope, alpha: Float, wind: Wind, time: Float) {
        val effectiveAlpha = stroke.alpha * alpha
        if (effectiveAlpha <= 0.002f) return
        val pts = stroke.points
        if (wind == Wind.Still) {
            if (!stillBuilt) {
                path.rewind()
                path.moveTo(pts[0], pts[1])
                for (i in 2 until pts.size step 6) {
                    path.cubicTo(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], pts[i + 4], pts[i + 5])
                }
                stillBuilt = true
            }
            scope.drawPath(path, brush, alpha = effectiveAlpha, style = style)
            return
        }
        stillBuilt = false
        path.rewind()
        path.moveTo(bendX(pts[0], pts[1], wind, time), bendY(pts[0], pts[1], wind, time))
        for (i in 2 until pts.size step 6) {
            path.cubicTo(
                bendX(pts[i], pts[i + 1], wind, time), bendY(pts[i], pts[i + 1], wind, time),
                bendX(pts[i + 2], pts[i + 3], wind, time), bendY(pts[i + 2], pts[i + 3], wind, time),
                bendX(pts[i + 4], pts[i + 5], wind, time), bendY(pts[i + 4], pts[i + 5], wind, time),
            )
        }
        scope.drawPath(path, brush, alpha = effectiveAlpha, style = style)
    }
}

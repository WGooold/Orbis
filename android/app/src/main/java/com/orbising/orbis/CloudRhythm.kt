package com.orbising.orbis

import android.animation.ValueAnimator
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.BitmapShader
import android.graphics.Shader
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
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asAndroidBitmap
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
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.withContext

internal enum class CloudPlacement { Sessions, Chat, Dial, Settings }
internal class CloudStroke(val ink: CloudInk, val alpha: Float, val width: Float, val lag: Float, val points: FloatArray)
private enum class Wind { Still, Bend, Crown }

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

@Composable
internal fun rememberCloudWind(
    period: Float = CloudArtwork.period,
    fps: Float = 24f,
    paused: Boolean = false,
    speed: Float = LocalCloudStyle.current.speed,
): State<Float>? {
    val cloudStyle = LocalCloudStyle.current
    if (!cloudMotionEnabled() || !cloudStyle.animated) return null
    // Seed from uptime when this drawing owner is mounted/resumed, never zero on each tab.
    val origin = remember(period) { (android.os.SystemClock.uptimeMillis() % (period * 1000).toLong()) / 1000f }
    val clock = rememberInfiniteTransition(label = "cloud").animateFloat(
        0f, period,
        infiniteRepeatable(tween((period * 1000).toInt(), easing = LinearEasing)), label = "wind",
    )
    val pausedState = rememberUpdatedState(paused)
    val speedState = rememberUpdatedState(speed)
    val continuity = remember(period, fps) { CloudWindContinuity(period, fps).apply { seed(origin) } }
    // Only paint observes the clock; quantize to match iOS 24fps pacing and stop reading
    // clock while paused (e.g. active scroll) without jumping phase on resume or speed change.
    return remember(clock, period, fps) {
        derivedStateOf(structuralEqualityPolicy()) {
            continuity.sample(origin, { clock.value }, pausedState.value, speedState.value)
        }
    }
}

@Composable
internal fun rememberWindGain(quiet: Boolean, animated: Boolean) = animateFloatAsState(
    if (quiet && animated) CloudFeedback.quietPercent / 100f else 1f,
    tween(if (animated) CloudFeedback.handoffMs else 0), label = "wind-attention")

private const val HazeBitmapSize = 96

private object CloudHazeCache {
    private data class Key(val dark: Boolean, val palette: CloudPalette)
    private val lock = Any()
    private val cache = mutableMapOf<Key, ImageBitmap>()

    fun bitmap(dark: Boolean, palette: CloudPalette = CloudPalette.Gold): ImageBitmap {
        val key = Key(dark, palette)
        synchronized(lock) { cache[key] }?.let { return it }
        val image = ImageBitmap(HazeBitmapSize, HazeBitmapSize)
        val radius = HazeBitmapSize / 2f
        val center = Offset(radius, radius)
        val stops = CloudArtwork.ramps(palette, CloudFinish.Paint, dark)[CloudInk.Haze.ordinal]
        val brush = Brush.radialGradient(*stops, center = center, radius = radius)
        CanvasDrawScope().draw(
            Density(1f),
            LayoutDirection.Ltr,
            Canvas(image),
            Size(HazeBitmapSize.toFloat(), HazeBitmapSize.toFloat()),
        ) {
            drawCircle(brush, radius, center)
        }
        image.prepareToDraw()
        return synchronized(lock) { cache.getOrPut(key) { image } }
    }
}

/** Pre-rasterized roundel medallions (seal) and seamless diagonal brocade tile (weave) per theme/palette/finish. */
internal class CloudOrnamentPrints(
    scale: Float,
    val dark: Boolean,
    val palette: CloudPalette,
    val finish: CloudFinish,
) {
    val roundelPrimary: ImageBitmap = bakeRoundel(scale, dark, palette, finish, accent = false)
    val roundelAccent: ImageBitmap = bakeRoundel(scale, dark, palette, finish, accent = true)
    val weaveTile: ImageBitmap = bakeWeaveTile(scale, dark, palette, finish)
    val weaveBrush: Brush = ShaderBrush(
        BitmapShader(weaveTile.asAndroidBitmap(), Shader.TileMode.REPEAT, Shader.TileMode.REPEAT)
    )

    companion object {
        const val RoundelBox = 164f
        const val WeaveWidth = 76f
        const val WeaveHeight = 62f

        private fun bakeRoundel(
            scale: Float,
            dark: Boolean,
            palette: CloudPalette,
            finish: CloudFinish,
            accent: Boolean,
        ): ImageBitmap {
            val px = ceil(RoundelBox * scale).toInt().coerceAtLeast(1)
            val image = ImageBitmap(px, px)
            val inkDye = if (finish == CloudFinish.Relief) CloudDye.Sub else if (accent) CloudDye.Gilt else CloudDye.Thread
            val inkColor = CloudCards.color(inkDye, palette, dark)
            val pearlColor = CloudCards.color(CloudDye.Pearl, palette, dark)
            val mistColor = CloudCards.color(CloudDye.Mist, palette, dark)
            val highColor = CloudCards.color(CloudDye.High, palette, dark).copy(alpha = 0.65f)
            val paintFill = finish == CloudFinish.Paint
            val cutoutBlend = if (paintFill) BlendMode.SrcOver else BlendMode.Clear

            val outerStroke = Stroke(1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val innerRingStroke = Stroke(1.0f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val armWideStroke = Stroke(12.4f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val armCutWideStroke = Stroke(9.2f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val armMidStroke = Stroke(4.1f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val armCutMidStroke = Stroke(2.0f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val satWideStroke = Stroke(8.4f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val satCutStroke = Stroke(5.4f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val satFineStroke = Stroke(1.4f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val fineStroke = Stroke(1.55f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val coreStroke = Stroke(2.25f, cap = StrokeCap.Round, join = StrokeJoin.Round)

            fun DrawScope.drawRoundelPass(strokeColor: Color, allowFill: Boolean, allowCutout: Boolean) {
                if (allowFill && paintFill) {
                    drawCircle(pearlColor, radius = 78f, center = Offset.Zero)
                }
                drawCircle(strokeColor, radius = 78f, center = Offset.Zero, style = outerStroke)
                drawCircle(strokeColor, radius = 74.5f, center = Offset.Zero, style = innerRingStroke)

                val arm = CloudOrnaments.roundelArm.path
                val sat = CloudOrnaments.roundelSatellite.path
                val fine = CloudOrnaments.roundelFine.path
                val fillPath = CloudOrnaments.roundelFill.path
                for (index in 0 until 3) {
                    withTransform({ rotate(index * 120f, Offset.Zero) }) {
                        drawPath(arm, strokeColor, style = armWideStroke)
                        if (allowCutout) {
                            drawPath(arm, pearlColor, style = armCutWideStroke, blendMode = cutoutBlend)
                        }
                        drawPath(arm, strokeColor, style = armMidStroke)
                        if (allowCutout) {
                            drawPath(arm, mistColor, style = armCutMidStroke, blendMode = cutoutBlend)
                        }
                        drawPath(sat, strokeColor, style = satWideStroke)
                        if (allowCutout) {
                            drawPath(sat, pearlColor, style = satCutStroke, blendMode = cutoutBlend)
                        }
                        drawPath(sat, strokeColor, style = satFineStroke)
                        drawPath(fine, strokeColor, style = fineStroke)
                        if (allowFill) {
                            drawPath(fillPath, strokeColor)
                        }
                    }
                }
                drawPath(CloudOrnaments.roundelCore.path, strokeColor, style = coreStroke)
            }

            val unitScale = px / RoundelBox
            CanvasDrawScope().draw(Density(1f), LayoutDirection.Ltr, Canvas(image), Size(px.toFloat(), px.toFloat())) {
                withTransform({
                    scale(unitScale, unitScale, Offset.Zero)
                    translate(RoundelBox / 2f, RoundelBox / 2f)
                }) {
                    if (finish == CloudFinish.Relief) {
                        withTransform({ translate(1f, 1f) }) {
                            drawRoundelPass(strokeColor = highColor, allowFill = false, allowCutout = false)
                        }
                    }
                    drawRoundelPass(strokeColor = inkColor, allowFill = finish != CloudFinish.Relief, allowCutout = true)
                }
            }
            image.prepareToDraw()
            return image
        }

        private fun bakeWeaveTile(
            scale: Float,
            dark: Boolean,
            palette: CloudPalette,
            finish: CloudFinish,
        ): ImageBitmap {
            val pxW = (WeaveWidth * scale).roundToInt().coerceAtLeast(1)
            val pxH = (WeaveHeight * scale).roundToInt().coerceAtLeast(1)
            val image = ImageBitmap(pxW, pxH)
            val threadColor = CloudCards.color(if (finish == CloudFinish.Relief) CloudDye.Sub else CloudDye.Thread, palette, dark)
            val washColor = CloudCards.color(CloudDye.ClothWash, palette, dark)
            val giltColor = CloudCards.color(if (finish == CloudFinish.Relief) CloudDye.Sub else CloudDye.Gilt, palette, dark)
            val highColor = CloudCards.color(CloudDye.High, palette, dark).copy(alpha = 0.65f)
            val stroke = Stroke(1.26f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val body = CloudOrnaments.knotBody.path
            val hook = CloudOrnaments.knotHook.path
            val diamond = CloudOrnaments.knotDiamond.path
            val offsets = listOf(38f to 22f, 0f to 53f, 76f to 53f, 0f to -9f, 76f to -9f)

            fun DrawScope.drawKnot(x: Float, y: Float, strokeColor: Color, drawWash: Boolean, drawDiamond: Boolean) {
                withTransform({ translate(x, y) }) {
                    if (drawWash) drawPath(body, washColor)
                    drawPath(body, strokeColor, style = stroke)
                    drawPath(hook, strokeColor, style = stroke)
                    withTransform({ scale(-1f, 1f, Offset.Zero) }) {
                        drawPath(hook, strokeColor, style = stroke)
                    }
                    if (drawDiamond) drawPath(diamond, giltColor)
                }
            }

            val sx = pxW / WeaveWidth
            val sy = pxH / WeaveHeight
            CanvasDrawScope().draw(Density(1f), LayoutDirection.Ltr, Canvas(image), Size(pxW.toFloat(), pxH.toFloat())) {
                withTransform({ scale(sx, sy, Offset.Zero) }) {
                    for ((x, y) in offsets) {
                        if (finish == CloudFinish.Relief) {
                            drawKnot(x + 0.9f, y + 0.9f, highColor, drawWash = false, drawDiamond = false)
                        }
                        drawKnot(x, y, threadColor, drawWash = finish == CloudFinish.Paint, drawDiamond = true)
                    }
                }
            }
            image.prepareToDraw()
            return image
        }
    }
}

internal val LocalCloudOrnaments = staticCompositionLocalOf<State<CloudOrnamentPrints?>> { mutableStateOf(null) }

private class CloudOrnamentsCache {
    data class Key(val dark: Boolean, val palette: CloudPalette, val finish: CloudFinish)
    private val map = LinkedHashMap<Key, CloudOrnamentPrints>(8, 0.75f, true)
    fun get(key: Key): CloudOrnamentPrints? = map[key]
    fun put(key: Key, value: CloudOrnamentPrints) {
        map[key] = value
        while (map.size > 6) {
            val eldest = map.keys.firstOrNull() ?: break
            map.remove(eldest)
        }
    }
}

@Composable
internal fun rememberCloudOrnaments(
    dark: Boolean,
    palette: CloudPalette = CloudPalette.Gold,
    finish: CloudFinish = CloudFinish.Paint,
): State<CloudOrnamentPrints?> {
    val scale = LocalDensity.current.density
    val cache = remember(scale) { CloudOrnamentsCache() }
    val key = CloudOrnamentsCache.Key(dark, palette, finish)
    val state = remember(scale) { mutableStateOf(cache.get(key)) }
    LaunchedEffect(scale, dark, palette, finish) {
        val cached = cache.get(key)
        if (cached != null) {
            state.value = cached
            return@LaunchedEffect
        }
        val built = withContext(Dispatchers.Default) { CloudOrnamentPrints(scale, dark, palette, finish) }
        cache.put(key, built)
        state.value = built
    }
    return state
}

/** A single underglaze behind opaque content. Read overscroll only at draw time. */
@Composable
internal fun Modifier.cloudRhythm(
    placement: CloudPlacement,
    quiet: Boolean = false,
    scrolling: Boolean = false,
    pull: (() -> Float)? = null,
): Modifier {
    val cloudStyle = LocalCloudStyle.current
    if (!cloudStyle.showsGround) return this
    return cloudRhythm(placement, rememberCloudWind(period = CloudCards.cycle, paused = scrolling), quiet, pull)
}

/** A single underglaze behind opaque content using an explicit wind clock. */
@Composable
internal fun Modifier.cloudRhythm(
    placement: CloudPlacement,
    time: State<Float>?,
    quiet: Boolean = false,
    pull: (() -> Float)? = null,
): Modifier {
    val cloudStyle = LocalCloudStyle.current
    if (!cloudStyle.showsGround) return this
    val effectiveTime = if (cloudStyle.animated) time else null
    val dark = LocalOrbisDarkTheme.current
    val ornamentsState = LocalCloudOrnaments.current
    val base = MaterialTheme.colorScheme.surface
    val gain = rememberWindGain(quiet, effectiveTime != null)
    val glaze = rememberCloudBeat(if (effectiveTime == null) null else dark, CloudFeedback.inkMs, bothEdges = true)
    val tail = if (effectiveTime != null && pull != null) {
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
        val crownFadeLeft = (size.width - 390f * upper).coerceAtLeast(0f)
        val hemFadeWidth = minOf(size.width, 460f * scale)
        val baseDepth = (if (dark) 0.9f else 1f) *
            (if (placement == CloudPlacement.Settings) 0.72f else 1f) *
            cloudStyle.depthScale *
            cloudStyle.glazeMultiplier
        val palette = cloudStyle.ink
        val finish = cloudStyle.finish
        val pattern = cloudStyle.pattern

        val crown = if (pattern == CloudPattern.Breeze) CloudArtwork.crown.brushes(dark, palette, finish) else null
        val curl = if (pattern == CloudPattern.Breeze) CloudArtwork.curl.brushes(dark, palette, finish) else null
        val trail = if (pattern == CloudPattern.Breeze) CloudArtwork.trail.brushes(dark, palette, finish) else null
        val crownSheen = if (pattern == CloudPattern.Breeze && finish != CloudFinish.Relief) {
            CloudGoldSheen(CloudArtwork.crown.last(), dark, 1.45f, palette)
        } else null
        val hemSheen = if (pattern == CloudPattern.Breeze && finish != CloudFinish.Relief) {
            CloudGoldSheen(CloudArtwork.trail[3], dark, 1.5f, palette)
        } else null
        val haze = if (finish == CloudFinish.Paint && (pattern == CloudPattern.Breeze || pattern == CloudPattern.Seal)) {
            CloudHazeCache.bitmap(dark, palette)
        } else null
        val giltColor = CloudCards.color(if (finish == CloudFinish.Relief) CloudDye.Sub else CloudDye.Gilt, palette, dark)
        val porcelainColor = CloudCards.color(CloudDye.Porcelain, palette, dark)
        val saveLayerPaint = if (pattern == CloudPattern.Seal || pattern == CloudPattern.Weave) Paint() else null
        val selvageTop = size.height * 0.12f
        val selvageH = size.height * 0.81f
        val selvageMaskBrush = if (pattern == CloudPattern.Seal && selvageH > 0f) {
            Brush.verticalGradient(
                0f to Color.Transparent,
                0.15f to Color.Black,
                0.83f to Color.Black,
                1f to Color.Transparent,
                startY = selvageTop,
                endY = selvageTop + selvageH,
            )
        } else null
        // Pre-bake the four corner/edge radial masks once for Weave so every frame needs a single DstIn blit.
        val weaveMaskBitmap = if (pattern == CloudPattern.Weave && size.width > 0f && size.height > 0f) {
            val cacheW = size.width
            val cacheH = size.height
            val maskScale = 0.25f
            val maskW = ceil(cacheW * maskScale).toInt().coerceAtLeast(1)
            val maskH = ceil(cacheH * maskScale).toInt().coerceAtLeast(1)
            ImageBitmap(maskW, maskH).also { bmp ->
                CanvasDrawScope().draw(
                    Density(1f),
                    LayoutDirection.Ltr,
                    Canvas(bmp),
                    Size(maskW.toFloat(), maskH.toFloat()),
                ) {
                    withTransform({ scale(maskScale, maskScale, Offset.Zero) }) {
                        fun spot(cx: Float, cy: Float, rx: Float, ry: Float, peak: Float) {
                            if (rx <= 1f || ry <= 1f) return
                            withTransform({
                                translate(cx, cy)
                                scale(1f, ry / rx, Offset.Zero)
                            }) {
                                drawCircle(
                                    Brush.radialGradient(
                                        0f to Color.Black.copy(alpha = peak),
                                        0.45f to Color.Black.copy(alpha = peak * 0.62f),
                                        1f to Color.Transparent,
                                        center = Offset.Zero,
                                        radius = rx,
                                    ),
                                    radius = rx,
                                    center = Offset.Zero,
                                )
                            }
                        }
                        spot(cacheW * 0.07f, cacheH, cacheW * 0.74f, cacheH * 0.37f, 1.0f)
                        spot(cacheW * 1.02f, cacheH * 0.06f, cacheW * 0.37f, cacheH * 0.28f, 0.72f)
                        spot(0f, cacheH * 0.34f, cacheW * 0.37f, cacheH * 0.27f, 0.62f)
                        spot(cacheW * 1.01f, cacheH * 0.76f, cacheW * 0.44f, cacheH * 0.32f, 0.72f)
                    }
                }
                bmp.prepareToDraw()
            }
        } else null

        onDrawBehind {
            if (scale <= 0f) return@onDrawBehind
            val depth = baseDepth * gain.value * (0.72f + 0.28f * cloudEase(glaze?.value ?: 1f))
            val moving = effectiveTime != null
            val t = effectiveTime?.value ?: 0f
            val tug = if (effectiveTime == null) 0f else (pull?.invoke() ?: 0f).coerceIn(0f, 1.3f) * density
            val tailTug = tail?.value?.times(density) ?: tug
            clipRect {
                when (pattern) {
                    CloudPattern.Breeze -> {
                        val crownBrushes = crown ?: return@clipRect
                        val curlBrushes = curl ?: return@clipRect
                        val trailBrushes = trail ?: return@clipRect
                        withTransform({
                            translate(size.width - 390 * upper, anchor - 174 * upper + CloudArtwork.pullCrown * tug)
                            scale(upper, upper, Offset.Zero)
                        }) {
                            val crownAlpha = (depth * CloudArtwork.crownAlpha).coerceIn(0f, 1f)
                            val crownU = positiveUnit(t + CloudArtwork.crownDuration * 0.5f, CloudArtwork.crownDuration)
                            val crownSheenU = positiveUnit(t + 4.6f, CloudArtwork.sheenDuration)
                            drawTwoCloudStreams(
                                primaryU = crownU,
                                travelX = CloudArtwork.crownTravelX,
                                travelY = CloudArtwork.crownTravelY,
                                echoDy = CloudArtwork.crownEchoDy,
                                echoScale = CloudArtwork.crownEchoScale,
                                moving = moving,
                            ) { fade ->
                                val a = (crownAlpha * fade).coerceIn(0f, 1f)
                                if (haze != null) {
                                    withTransform({
                                        translate(406f - 169f, 211f - 134f)
                                        scale(338f / HazeBitmapSize, 268f / HazeBitmapSize, Offset.Zero)
                                    }) {
                                        drawImage(haze, alpha = (a * 0.86f).coerceIn(0f, 1f))
                                    }
                                }
                                crownBrushes.paint(this, a, if (moving) Wind.Crown else Wind.Still, t + 2.7f)
                                if (moving) crownSheen?.draw(this, Wind.Crown, t + 2.7f, crownSheenU, a * 0.65f)
                            }
                        }
                        withTransform({
                            translate(0f, size.height - bottom + CloudArtwork.pullHem * tailTug)
                            scale(scale, hem, Offset.Zero)
                        }) {
                            val hemAlpha = (depth * CloudArtwork.hemAlpha).coerceIn(0f, 1f)
                            val hemU = positiveUnit(t + CloudArtwork.hemDuration * 0.5f, CloudArtwork.hemDuration)
                            val hemSheenU = positiveUnit(t + 1.8f, CloudArtwork.sheenDuration)
                            drawTwoCloudStreams(
                                primaryU = hemU,
                                travelX = CloudArtwork.hemTravelX,
                                travelY = CloudArtwork.hemTravelY,
                                echoDy = CloudArtwork.hemEchoDy,
                                echoScale = CloudArtwork.hemEchoScale,
                                moving = moving,
                            ) { fade ->
                                val a = (hemAlpha * fade).coerceIn(0f, 1f)
                                if (haze != null) {
                                    withTransform({
                                        translate(18f - 151f, 95f - 64f)
                                        scale(302f / HazeBitmapSize, 128f / HazeBitmapSize, Offset.Zero)
                                    }) {
                                        drawImage(haze, alpha = (a * 0.86f).coerceIn(0f, 1f))
                                    }
                                }
                                val wind = if (moving) Wind.Bend else Wind.Still
                                curlBrushes.paint(this, a, wind, t + 1.5f)
                                trailBrushes.paint(this, a, wind, t + 1.5f)
                                if (moving) hemSheen?.draw(this, Wind.Bend, t + 1.5f, hemSheenU, a * 0.68f)
                            }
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

                    CloudPattern.Seal -> {
                        val ornaments = ornamentsState.value ?: return@clipRect
                        val sealDepth = (depth * CloudArtwork.hemAlpha).coerceIn(0f, 1f)
                        if (sealDepth <= 0.002f) return@clipRect

                        fun DrawScope.drawSeal(
                            x: Float,
                            y: Float,
                            radius: Float,
                            baseAngle: Float,
                            period: Float,
                            phase: Float,
                            accent: Boolean,
                            alpha: Float,
                        ) {
                            val clampedAlpha = alpha.coerceIn(0f, 1f)
                            if (clampedAlpha <= 0.002f) return
                            val img = if (accent) ornaments.roundelAccent else ornaments.roundelPrimary
                            val turn = if (moving) positiveUnit(t + phase, period) * 360f else 0f
                            val box = radius * (CloudOrnamentPrints.RoundelBox / 78f)
                            withTransform({
                                translate(x, y)
                                rotate(baseAngle + turn, Offset.Zero)
                                translate(-box / 2f, -box / 2f)
                                scale(box / img.width, box / img.height, Offset.Zero)
                            }) {
                                drawImage(img, alpha = clampedAlpha)
                            }
                        }

                        fun DrawScope.drawDust(lines: List<CloudCardLine>, phase: Float, alpha: Float) {
                            if (finish == CloudFinish.Relief) return
                            val u = if (moving) positiveUnit(t + phase, 11f) else 0.45f
                            val fade = if (moving) {
                                when {
                                    u < 0.26f -> u / 0.26f * 0.9f
                                    u < 0.74f -> 0.9f - (u - 0.26f) / 0.48f * 0.22f
                                    else -> (1f - u) / 0.26f * 0.68f
                                }
                            } else 0.78f
                            val dustAlpha = (alpha * fade).coerceIn(0f, 1f)
                            if (dustAlpha <= 0.002f) return
                            withTransform({ translate(-26f + 68f * u, 9f - 24f * u) }) {
                                lines.forEach { line ->
                                    val a = (dustAlpha * line.alpha).coerceIn(0f, 1f)
                                    if (a > 0.002f) drawPath(line.path, giltColor, alpha = a)
                                }
                            }
                        }

                        // 1. Crown cluster (top-right)
                        val topOffset = if (placement == CloudPlacement.Sessions) {
                            56f * density + CloudArtwork.pullCrown * tug
                        } else {
                            CloudArtwork.pullCrown * tug
                        }
                        val crownSealAlpha = sealDepth * 0.70f
                        withTransform({
                            translate(size.width - 390f * scale, topOffset)
                            scale(scale, scale, Offset.Zero)
                        }) {
                            drawSeal(310f, 48f, 24f, -14f, 38f, 7.8f, accent = true, alpha = crownSealAlpha)
                            drawSeal(391f, 20f, 46f, 20f, 56f, 12.0f, accent = false, alpha = crownSealAlpha)
                            drawDust(CloudOrnaments.sealDustCrown, phase = 3.1f, alpha = crownSealAlpha)
                        }

                        // 2. Selvage side medallions
                        if (selvageH > 80f * density && saveLayerPaint != null && selvageMaskBrush != null) {
                            val selvageAlpha = sealDepth * 0.56f
                            drawContext.canvas.withSaveLayer(Rect(0f, selvageTop, size.width, selvageTop + selvageH), saveLayerPaint) {
                                withTransform({
                                    translate((size.width - 390f * scale) / 2f, selvageTop)
                                    scale(scale, selvageH / 536f, Offset.Zero)
                                }) {
                                    drawSeal(-13f, 112f, 76f, 12f, 56f, 8.0f, accent = false, alpha = selvageAlpha)
                                    drawSeal(57f, 199f, 29f, -6f, 38f, 4.0f, accent = true, alpha = selvageAlpha)
                                    drawSeal(399f, 292f, 67f, -19f, 56f, 13.0f, accent = false, alpha = selvageAlpha)
                                    drawSeal(-8f, 436f, 35f, 12f, 38f, 10.0f, accent = true, alpha = selvageAlpha)
                                }
                                drawRect(
                                    selvageMaskBrush,
                                    topLeft = Offset(0f, selvageTop),
                                    size = Size(size.width, selvageH),
                                    blendMode = BlendMode.DstIn,
                                )
                            }
                        }

                        // 3. Hem cluster (bottom)
                        val hemH = 130f * scale
                        withTransform({
                            translate((size.width - 390f * scale) / 2f, size.height - hemH + CloudArtwork.pullHem * tailTug)
                            scale(scale, scale, Offset.Zero)
                        }) {
                            if (haze != null) {
                                withTransform({
                                    translate(75f - 136f, 64f - 64f)
                                    scale(272f / HazeBitmapSize, 128f / HazeBitmapSize, Offset.Zero)
                                }) {
                                    drawImage(haze, alpha = (sealDepth * 0.86f).coerceIn(0f, 1f))
                                }
                            }
                            drawSeal(55f, 59f, 53f, -9f, 56f, 3.9f, accent = false, alpha = sealDepth)
                            drawSeal(168f, 84f, 24f, 14f, 38f, 9.1f, accent = true, alpha = sealDepth)
                            drawSeal(224f, 39f, 9f, -6f, 32f, 2.1f, accent = false, alpha = sealDepth)
                            drawSeal(389f, 47f, 46f, 17f, 56f, 12.6f, accent = true, alpha = sealDepth)
                            drawSeal(292f, 87f, 16f, 0f, 38f, 3.7f, accent = false, alpha = sealDepth)
                            drawDust(CloudOrnaments.sealDustHemA, phase = 4.5f, alpha = sealDepth)
                            drawDust(CloudOrnaments.sealDustHemB, phase = 6.2f, alpha = sealDepth)
                        }

                        drawRect(topEdge, size = Size(size.width, topFade))
                        withTransform({ translate(0f, size.height - bottomFade) }) {
                            drawRect(bottomEdge, size = Size(size.width, bottomFade))
                        }
                    }

                    CloudPattern.Weave -> {
                        val ornaments = ornamentsState.value ?: return@clipRect
                        val weaveDepth = (depth * CloudArtwork.hemAlpha).coerceIn(0f, 1f)
                        if (weaveDepth <= 0.002f || saveLayerPaint == null || weaveMaskBitmap == null) return@clipRect
                        val u = if (moving) positiveUnit(t, 19f) else 0f
                        val ox = u * ornaments.weaveTile.width
                        val oy = -u * ornaments.weaveTile.height
                        drawContext.canvas.withSaveLayer(Rect(Offset.Zero, size), saveLayerPaint) {
                            withTransform({ translate(ox, oy) }) {
                                drawRect(ornaments.weaveBrush, topLeft = Offset(-ox, -oy), size = size, alpha = weaveDepth)
                            }
                            if (moving && finish != CloudFinish.Relief) {
                                val lu = positiveUnit(t + 4f, 10f)
                                val sweepAlpha = (sin(PI * lu).toFloat() * 0.44f).coerceIn(0f, 1f)
                                if (sweepAlpha > 0.002f) {
                                    val shift = (-1.08f + 2.16f * lu) * size.width
                                    val lustre = Brush.linearGradient(
                                        0.25f to Color.Transparent,
                                        0.5f to porcelainColor,
                                        0.75f to Color.Transparent,
                                        start = Offset(shift, 0f),
                                        end = Offset(shift + size.width * 0.85f, size.height * 0.45f),
                                    )
                                    drawRect(lustre, size = size, alpha = sweepAlpha)
                                }
                            }
                            drawImage(
                                weaveMaskBitmap,
                                dstSize = IntSize(ceil(size.width).toInt().coerceAtLeast(1), ceil(size.height).toInt().coerceAtLeast(1)),
                                blendMode = BlendMode.DstIn,
                            )
                        }
                        drawRect(topEdge, size = Size(size.width, topFade))
                        withTransform({ translate(0f, size.height - bottomFade) }) {
                            drawRect(bottomEdge, size = Size(size.width, bottomFade))
                        }
                    }

                    CloudPattern.Plain -> Unit
                }
            }
        }
    }.graphicsLayer()
}

/** Painted inside the existing active tool, microphone or composer well's clip. */
@Composable
internal fun rememberCloudRiver(flowing: Boolean, sharedTime: State<Float>? = null): DrawScope.(Float) -> Unit {
    val dark = LocalOrbisDarkTheme.current
    val cloudStyle = LocalCloudStyle.current
    val time = sharedTime ?: if (flowing && cloudStyle.showsForeground && cloudStyle.animated) {
        rememberCloudWind(period = 48f, speed = cloudStyle.speed)
    } else null
    return remember(time, dark, cloudStyle.ink, cloudStyle.finish, cloudStyle.showsForeground, cloudStyle.foregroundOpacity) {
        if (!cloudStyle.showsForeground) return@remember { _ -> }
        val palette = cloudStyle.ink
        val finish = cloudStyle.finish
        val head = CloudArtwork.riverHead.brushes(dark, palette, finish)
        val tail = CloudArtwork.riverTail.brushes(dark, palette, finish)
        val sheen = if (finish != CloudFinish.Relief) CloudGoldSheen(CloudArtwork.riverTail.last(), dark, 1.75f, palette) else null
        val haze = if (finish == CloudFinish.Paint) CloudHazeCache.bitmap(dark, palette) else null
        val finishAlpha = when (finish) {
            CloudFinish.Relief -> 0.56f
            CloudFinish.Line -> 0.72f
            CloudFinish.Paint -> 1.0f
        }
        val densityScale = cloudStyle.foregroundOpacity / 0.62f
        val drawRiver: DrawScope.(Float) -> Unit = { gain ->
            val moving = time != null
            val t = time?.value ?: 0f
            val u = positiveUnit(t + CloudArtwork.riverDuration * 0.5f, CloudArtwork.riverDuration)
            val sheenU = positiveUnit(t + 2.2f, CloudArtwork.sheenDuration)
            val space = maxOf(size.height * 0.52f, size.height - CloudArtwork.riverTextBand * density)
            val height = minOf(space, size.height * CloudArtwork.riverFraction, CloudArtwork.riverMax * density)
            val drop = minOf(10f * density, size.height * 0.09f)
            withTransform({ translate(0f, size.height - height + drop); scale(size.width / 326f, height / 95f, Offset.Zero) }) {
                drawTwoCloudStreams(
                    primaryU = u,
                    travelX = CloudArtwork.riverTravelX,
                    travelY = 0f,
                    echoDy = CloudArtwork.riverEchoDy,
                    echoScale = CloudArtwork.riverEchoScale,
                    edgeIn = 0.20f,
                    edgeOut = 0.78f,
                    moving = moving,
                ) { fade ->
                    val a = (gain * fade * densityScale * finishAlpha).coerceIn(0f, 1f)
                    if (haze != null) {
                        withTransform({
                            translate(152f - 148f, 64f - 44f)
                            scale(296f / HazeBitmapSize, 88f / HazeBitmapSize, Offset.Zero)
                        }) {
                            drawImage(haze, alpha = (a * 0.55f).coerceIn(0f, 1f))
                        }
                    }
                    val wind = if (moving) Wind.Bend else Wind.Still
                    head.paint(this, a * 0.64f, wind, t + 2.5f)
                    tail.paint(this, a * 0.64f, wind, t + 2.5f)
                    if (moving) sheen?.draw(this, Wind.Bend, t + 2.5f, sheenU, a * 0.62f)
                }
            }
        }
        drawRiver
    }
}

/** Voice-driven one-way river canvas: voice energy modulates drift speed & ripple depth without vertical bouncing. */
@Composable
internal fun rememberVoiceCloudRiver(): DrawScope.(VoiceCloudEnvelope, Float, Boolean) -> Unit {
    val dark = LocalOrbisDarkTheme.current
    val cloudStyle = LocalCloudStyle.current
    return remember(dark, cloudStyle.ink, cloudStyle.finish, cloudStyle.showsForeground, cloudStyle.foregroundOpacity) {
        if (!cloudStyle.showsForeground) return@remember { _, _, _ -> }
        val palette = cloudStyle.ink
        val finish = cloudStyle.finish
        val head = CloudArtwork.riverHead.brushes(dark, palette, finish)
        val tail = CloudArtwork.riverTail.brushes(dark, palette, finish)
        val sheen = if (finish != CloudFinish.Relief) CloudGoldSheen(CloudArtwork.riverTail.last(), dark, 1.8f, palette) else null
        val haze = if (finish == CloudFinish.Paint) CloudHazeCache.bitmap(dark, palette) else null
        val finishAlpha = when (finish) {
            CloudFinish.Relief -> 0.56f
            CloudFinish.Line -> 0.72f
            CloudFinish.Paint -> 1.0f
        }
        val densityScale = cloudStyle.foregroundOpacity / 0.62f
        val drawVoiceRiver: DrawScope.(VoiceCloudEnvelope, Float, Boolean) -> Unit = { env, gain, moving ->
            val rippleTime = env.ripplePhase * (CloudArtwork.period / (2f * PI.toFloat()))
            val sheenU = positiveUnit(env.ripplePhase * 0.22f, 1f)
            val space = maxOf(size.height * 0.52f, size.height - CloudArtwork.riverTextBand * density)
            val height = minOf(space, size.height * CloudArtwork.riverFraction, CloudArtwork.riverMax * density)
            val drop = minOf(10f * density, size.height * 0.09f)
            withTransform({ translate(0f, size.height - height + drop); scale(size.width / 326f, height / 95f, Offset.Zero) }) {
                drawTwoCloudStreams(
                    primaryU = env.drift,
                    travelX = CloudArtwork.riverTravelX,
                    travelY = 0f,
                    echoDy = CloudArtwork.riverEchoDy,
                    echoScale = CloudArtwork.riverEchoScale,
                    edgeIn = 0.20f,
                    edgeOut = 0.78f,
                    moving = moving,
                ) { fade ->
                    val a = (gain * fade * densityScale * finishAlpha).coerceIn(0f, 1f)
                    if (haze != null) {
                        withTransform({
                            translate(152f - 148f, 64f - 44f)
                            scale(296f / HazeBitmapSize, 88f / HazeBitmapSize, Offset.Zero)
                        }) {
                            drawImage(haze, alpha = (a * 0.62f).coerceIn(0f, 1f))
                        }
                    }
                    val wind = if (moving) Wind.Bend else Wind.Still
                    head.paint(this, a * 0.66f, wind, rippleTime, env.rippleAmplitude)
                    tail.paint(this, a * 0.66f, wind, rippleTime, env.rippleAmplitude)
                    if (moving) sheen?.draw(this, Wind.Bend, rippleTime, sheenU, a * (0.22f + 0.58f * env.energy), env.rippleAmplitude)
                }
            }
        }
        drawVoiceRiver
    }
}

@Composable
internal fun Modifier.cloudFinial(pull: () -> Float): Modifier {
    val cloudStyle = LocalCloudStyle.current
    if (!cloudStyle.showsForeground) return this
    val dark = LocalOrbisDarkTheme.current
    val animate = LocalPageActive.current && ValueAnimator.areAnimatorsEnabled() && cloudStyle.animated
    return drawWithCache {
        val palette = cloudStyle.ink
        val finish = cloudStyle.finish
        val baseAlpha = (cloudStyle.foregroundOpacity * (if (finish == CloudFinish.Relief) 0.72f else 1f)).coerceIn(0f, 1f)
        val sun = listOf(CloudArtwork.finial.first()).brushes(dark, palette, finish)
        val plume = CloudArtwork.finial.drop(1).brushes(dark, palette, finish)
        val haloColor = CloudCards.color(CloudDye.Foil, palette, dark)
        val haloStroke = Stroke(1.4f)
        val sunRingColor = CloudCards.color(if (finish == CloudFinish.Relief) CloudDye.Sub else CloudDye.Gilt, palette, dark)
        val sunRingStroke = Stroke(1.7f)
        val px = density
        val s = minOf(size.width / 176f, (size.height + 7f * px) / 72f)
        onDrawBehind {
            val amount = if (animate) pull().coerceIn(0f, 1.3f) else 0f
            val clamped = amount.coerceIn(0f, 1f)
            if (size.width > 36 * px) withTransform({
                translate(0f, (size.height - 72f * s) / 2f - px)
                scale(s, s, Offset.Zero)
            }) {
                // Keep the golden sun circular while floating up, with a soft threshold halo ring.
                withTransform({
                    translate(0f, -5f * clamped)
                    val sunScale = 1f + 0.06f * clamped
                    scale(sunScale, sunScale, Offset(127f, 27f))
                }) {
                    if (amount > 0.7f && finish != CloudFinish.Relief) {
                        val haloAlpha = (cloudEase((amount - 0.7f) / 0.3f) * 0.55f * baseAlpha).coerceIn(0f, 1f)
                        drawCircle(haloColor, radius = 21f, center = Offset(127f, 27f), alpha = haloAlpha, style = haloStroke)
                    }
                    if (finish == CloudFinish.Paint) {
                        sun.paint(this, baseAlpha)
                    } else {
                        drawCircle(sunRingColor, radius = 16f, center = Offset(127f, 27f), alpha = baseAlpha, style = sunRingStroke)
                    }
                }
                // Only the cloud plume and gold ribbon stretch during pull-to-refresh.
                withTransform({
                    translate(4f * amount, 2f * amount)
                    scale(1f + 0.10f * amount, 1f + 0.14f * amount, Offset(0f, 58f))
                }) {
                    plume.paint(this, baseAlpha)
                }
            }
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
    val lines: List<CloudCardLine>, val fill: CloudDye?, val edge: CloudDye,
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
                    drawRoundRect(brush, cornerRadius = corners, alpha = alpha.coerceIn(0f, 1f), style = stroke)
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
    val cloudStyle = LocalCloudStyle.current
    if (!cloudStyle.showsCorners) return this
    val prints = LocalCloudPrints.current
    val effectiveWind = if (cloudStyle.animated && cloudStyle.finish != CloudFinish.Relief) wind else null
    val lag = remember(session) { PorcelainMotion.lag(session.orEmpty()) * CloudFeedback.cardLagMs / 1000f }
    val slot = remember(session) { (PorcelainMotion.lag(session.orEmpty()) * 3f).toInt().coerceIn(0, 2) }
    val isRunning = kind == CardEngraving.Running
    // Quantize per-card in a structural derivedStateOf so non-active slots skip onDrawBehind altogether.
    val cardWind = remember(effectiveWind, slot, isRunning) {
        if (effectiveWind == null || !isRunning) effectiveWind
        else derivedStateOf(structuralEqualityPolicy()) { staggerCloudCardTime(effectiveWind.value, slot) }
    }
    val finish = rememberCloudBeat(when {
        effectiveWind == null || selecting -> null
        kind == CardEngraving.Running -> false
        settling && (kind == CardEngraving.Idle || kind == CardEngraving.Carved) -> true
        else -> null
    }, CloudFeedback.finishMs, owner = session)
    // Freeze the nib at handoff, not the moving wind.
    val start = remember(finish) { if (finish != null) effectiveWind?.value else null }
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
        val cardAlpha = (cloudStyle.foregroundOpacity *
            (if (approval) 0.29f else 1f) *
            (if (cloudStyle.finish == CloudFinish.Relief) 0.78f else 1f)).coerceIn(0f, 1f)
        val ink = obtainGraphicsLayer().apply {
            compositingStrategy = CompositingStrategy.Offscreen
            alpha = cardAlpha
        }
        val running = kind == CardEngraving.Running
        val wash = if (finish != null) Paint() else null
        var recordedArt: CloudPrints? = null
        var recordedTrace: CloudTrace? = null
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
            fun phase(at: Float) = ((at % CloudCards.cycle) + CloudCards.cycle) % CloudCards.cycle
            val t = if (sampledRaw == null) 0f else phase(sampledRaw - lag)
            val currentGain = if (running && sampledRaw != null) gain?.value ?: 1f else 1f
            val rawPresent = sampledRaw != null
            val needsRecord = recordedArt !== art ||
                recordedProgress != progress ||
                recordedRawPresent != rawPresent ||
                ((running || progress < 1f) && (recordedTime != t || recordedGain != currentGain))
            if (needsRecord) {
                if (recordedArt !== art) {
                    recordedTrace = art.traceLayer?.let { CloudTrace(it, art.dark, art.palette, art.finish) }
                }
                recordedArt = art
                recordedTime = t
                recordedGain = currentGain
                recordedProgress = progress
                recordedRawPresent = rawPresent
                val trace = recordedTrace
                ink.record(this@drawWithCache, layoutDirection, pixels) {
                    withTransform({ scale(width / CardArt.width, height / CardArt.height, Offset.Zero) }) {
                        if (progress < 1f && wash != null) {
                            // YUN-08. Dry the ink towards the curl, inside both text masks.
                            layers.forEach { drawPrint(it, 0f, cloudEase(progress / 0.65f), moving = false) }
                            val bounds = Rect(Offset.Zero, CardArt)
                            drawContext.canvas.withSaveLayer(bounds, wash) {
                                art.running.forEach { drawPrint(it, t, moving = rawPresent) }
                                val x = -78f + 310f * progress
                                drawRect(Brush.linearGradient(listOf(Color.Transparent, Color.Black),
                                    Offset(x - 28, 99f), Offset(x + 37, 74f)), size = bounds.size, blendMode = BlendMode.DstIn)
                            }
                            // Recover the visible nib at the falling edge, not the start of the path.
                            val nibOrigin = phase((start ?: 0f) - lag)
                            val nibU = positiveUnit(nibOrigin, CloudCards.trace)
                            trace?.finish(this, progress, PorcelainMotion.traceHead(nibU).coerceIn(0f, 0.98f))
                        } else {
                            var baseDrawn = false
                            layers.forEach { stamp ->
                                if (running && !baseDrawn && stamp.effect == CloudCardEffect.Shine) {
                                    trace?.drawBase(this)
                                    baseDrawn = true
                                }
                                drawPrint(stamp, t, moving = rawPresent)
                            }
                            if (running) {
                                if (!baseDrawn) trace?.drawBase(this)
                                if (rawPresent) trace?.draw(this, t, currentGain)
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
            CloudCardEffect.Still, CloudCardEffect.Emboss -> pendingStill += item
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

/** One set of impressions per theme/palette/finish, shared by the list and approval cards. The
 * ink is fixed; only the pose, glints and path segment change from frame to frame. */
internal class CloudPrints(
    private val density: Density,
    val dark: Boolean,
    val palette: CloudPalette = CloudPalette.Gold,
    val finish: CloudFinish = CloudFinish.Paint,
) {
    class Print(
        val effect: CloudCardEffect,
        val image: ImageBitmap,
        val scale: Float,
        val originX: Float,
        val originY: Float,
        val shineIndex: Int = 0,
    )

    private data class CardSources(
        val running: List<CloudCardLayer>,
        val waiting: List<CloudCardLayer>,
        val idle: List<CloudCardLayer>,
        val carved: List<CloudCardLayer>,
    )

    private val sources: CardSources = when (finish) {
        CloudFinish.Paint -> CardSources(CloudCards.running, CloudCards.waiting, CloudCards.idle, CloudCards.carved)
        CloudFinish.Line -> CardSources(CloudCards.lineRunning, CloudCards.lineWaiting, CloudCards.lineIdle, CloudCards.carved)
        CloudFinish.Relief -> CardSources(CloudCards.reliefRunning, CloudCards.reliefWaiting, CloudCards.reliefIdle, CloudCards.reliefCarved)
    }

    val traceLayer: CloudCardLayer? = sources.running.firstOrNull { it.effect == CloudCardEffect.Trace }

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

    private fun print(layers: List<CloudCardLayer>, shineIndex: Int = 0): Print {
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
                layers.forEach { drawCardLayer(it, dark, palette) }
            }
        }
        image.prepareToDraw()
        return Print(effect, image, scale, originX, originY, shineIndex)
    }

    val idle = listOf(print(sources.idle))
    val carved = listOf(print(sources.carved))
    val waiting = listOf(print(sources.waiting))
    val running = run {
        var shineOrder = 0
        batchRunningCardLayers(sources.running).map { batch ->
            val isShine = batch.firstOrNull()?.effect == CloudCardEffect.Shine
            val idx = if (isShine) shineOrder++ else 0
            print(batch, shineIndex = idx)
        }
    }
}

internal val LocalCloudPrints = staticCompositionLocalOf<State<CloudPrints?>> { mutableStateOf(null) }

private class CloudPrintsCache {
    data class Key(val dark: Boolean, val palette: CloudPalette, val finish: CloudFinish)
    private val map = LinkedHashMap<Key, CloudPrints>(16, 0.75f, true)
    fun get(key: Key): CloudPrints? = map[key]
    fun set(key: Key, value: CloudPrints) {
        map[key] = value
        while (map.size > 12) {
            val eldest = map.keys.firstOrNull() ?: break
            map.remove(eldest)
        }
    }
}

@Composable
internal fun rememberCloudPrints(
    dark: Boolean,
    palette: CloudPalette = CloudPalette.Gold,
    finish: CloudFinish = CloudFinish.Paint,
): State<CloudPrints?> {
    val scale = LocalDensity.current.density
    val cache = remember(scale) { CloudPrintsCache() }
    val key = CloudPrintsCache.Key(dark, palette, finish)
    val state = remember(scale) { mutableStateOf(cache.get(key)) }
    LaunchedEffect(scale, dark, palette, finish) {
        val cached = cache.get(key)
        if (cached != null) {
            state.value = cached
            return@LaunchedEffect
        }
        // Keep the previous theme/style's prints visible while the new set rasterizes off-thread.
        val built = withContext(Dispatchers.Default) { CloudPrints(Density(scale), dark, palette, finish) }
        cache.set(key, built)
        state.value = built
    }
    return state
}

internal fun DrawScope.drawPrint(stamp: CloudPrints.Print, t: Float, opacity: Float = 1f, moving: Boolean = true) {
    fun wave(duration: Float, lead: Float = 0f) = (1f - cos(PI * (t + lead) / duration).toFloat()) / 2f
    val alpha = (opacity * if (stamp.effect == CloudCardEffect.Shine) {
        if (!moving) 0.72f
        else {
            val (period, lead) = when (stamp.shineIndex % 3) {
                1 -> CloudCards.shineB to CloudCards.shineLeadB
                2 -> CloudCards.shineC to CloudCards.shineLeadC
                else -> CloudCards.shine to CloudCards.shineLead
            }
            0.34f + 0.64f * (1f - cos(2.0 * PI * (t + lead) / period).toFloat()) / 2f
        }
    } else 1f).coerceIn(0f, 1f)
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

private fun DrawScope.drawCardLayer(layer: CloudCardLayer, dark: Boolean, palette: CloudPalette) {
    val edgeColor = CloudCards.color(layer.edge, palette, dark)
    val alpha = layer.alpha.coerceIn(0f, 1f)
    withTransform({
        translate(layer.x, layer.y)
        rotate(layer.angle, Offset.Zero)
        scale(layer.sx, layer.sy, Offset.Zero)
    }) {
        val silhouette = layer.lines[0].path
        layer.fill?.let { drawPath(silhouette, CloudCards.color(it, palette, dark), alpha) }
        layer.shade()?.let { drawPath(silhouette, it, alpha) }
        layer.weave?.let { weave ->
            clipPath(silhouette) {
                withTransform({ rotate(weave.angle, Offset.Zero) }) {
                    drawPath(weave.path, edgeColor, (alpha * weave.tile.alpha).coerceIn(0f, 1f), weave.tile.style)
                }
            }
        }
        layer.lines.forEach { line ->
            val style = if (layer.effect == CloudCardEffect.Emboss) {
                Stroke(line.width + 1.2f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            } else line.style
            drawPath(line.path, edgeColor, (alpha * line.alpha).coerceIn(0f, 1f), style)
        }
    }
}

internal class CloudTrace(
    layer: CloudCardLayer,
    dark: Boolean,
    palette: CloudPalette,
    private val finish: CloudFinish,
) {
    private val line = layer.lines.first()
    private val path = line.path
    private val baseStyle = if (finish == CloudFinish.Line) {
        Stroke(1.6f, cap = StrokeCap.Round, join = StrokeJoin.Round)
    } else line.style
    private val ink = CloudCards.color(layer.edge, palette, dark)
    private val rim = CloudCards.color(CloudDye.Rim, palette, dark)
    private val foil = CloudCards.color(CloudDye.Foil, palette, dark)
    private val glint = CloudCards.color(CloudDye.Glint, palette, dark)
    private val measure = PathMeasure().apply { setPath(path, false) }
    private val segment = Path()
    private val wakeStyle = Stroke(4.0f, cap = StrokeCap.Round)
    private val bodyStyle = Stroke(2.15f, cap = StrokeCap.Round)
    private val tipStyle = Stroke(2.75f, cap = StrokeCap.Round)
    private val brush = line.bounds.let { b ->
        Brush.linearGradient(
            *CloudArtwork.ramps(palette, finish, dark)[CloudInk.Tracer.ordinal],
            start = Offset(b.left, b.top + b.height * 0.3f),
            end = Offset(b.right, b.top + b.height * 0.7f),
        )
    }

    fun drawBase(scope: DrawScope) {
        scope.drawPath(path, ink, alpha = 1f, style = baseStyle)
    }

    fun draw(scope: DrawScope, time: Float, alpha: Float) {
        if (finish == CloudFinish.Relief) return
        val u = positiveUnit(time, CloudCards.trace)
        val fade = (PorcelainMotion.traceFade(u) * alpha).coerceIn(0f, 1f)
        if (fade <= 0.002f) return
        val head = PorcelainMotion.traceHead(u)
        val length = measure.length
        fun drawTail(tailLen: Float, drawStroke: () -> Unit) {
            val from = (head - tailLen).coerceIn(0f, 1f)
            val to = head.coerceIn(0f, 1f)
            if (to - from <= 0.001f) return
            segment.rewind()
            measure.getSegment(from * length, to * length, segment)
            drawStroke()
        }
        // Three-stroke tapered gold tracer: soft wider wake, main gold body, bright leading tip.
        drawTail(0.22f) { scope.drawPath(segment, foil, alpha = (fade * 0.26f).coerceIn(0f, 1f), style = wakeStyle) }
        drawTail(0.11f) { scope.drawPath(segment, brush, alpha = (fade * 0.92f).coerceIn(0f, 1f), style = bodyStyle) }
        drawTail(0.032f) { scope.drawPath(segment, glint, alpha = fade, style = tipStyle) }
    }

    fun finish(scope: DrawScope, progress: Float, start: Float) {
        if (finish == CloudFinish.Relief) return
        val from = PorcelainMotion.nib(start, progress)
        val alpha = (1f - cloudEase((progress - 0.72f) / 0.22f)).coerceIn(0f, 1f)
        val length = measure.length
        segment.rewind()
        measure.getSegment(from * length, length, segment)
        scope.drawPath(segment, ink, alpha, Stroke(1.1f))
        segment.rewind()
        measure.getSegment(from * length, minOf(1f, from + 0.085f) * length, segment)
        scope.drawPath(segment, rim, alpha, Stroke(2.1f, cap = StrokeCap.Round))
    }
}

/** The true hub axis is off screen. Repeat the three branches on the visible upper annulus. */
@Composable
internal fun Modifier.dialBrocade(
    g: DualDialGeometry,
    profilePosition: () -> Float = { 0f },
    agentPosition: () -> Float = { 0f },
): Modifier {
    val cloudStyle = LocalCloudStyle.current
    if (!cloudStyle.showsForeground) return this
    val dark = LocalOrbisDarkTheme.current
    val motion = cloudMotionEnabled() && cloudStyle.animated
    val currentProfile by rememberUpdatedState(profilePosition)
    val currentAgent by rememberUpdatedState(agentPosition)
    return drawWithCache {
        val px = density
        val band = g.radius - g.hubRadius - 30f
        val r = g.hubRadius + band / 2 + 10f
        val d = minOf(78f, band - 12f, g.cy * 0.5f)
        val dy = minOf(r * 0.57f, g.cy - d / 2 - 4f)
        val hole = Path().apply { addOval(Rect(Offset(g.cx, g.cy), g.holeRadius)) }
        val arms = CloudArtwork.brocade.brushes(dark, cloudStyle.ink, cloudStyle.finish)
        val alpha = minOf(
            0.55f,
            0.31f * (cloudStyle.foregroundOpacity / 0.62f) * (if (cloudStyle.finish == CloudFinish.Relief) 0.75f else 1f),
        ).coerceIn(0f, 1f)
        fun DrawScope.brocade(x: Float, y: Float, diameter: Float, rotation: Float) {
            withTransform({ translate(x, y); scale(diameter / 200f, diameter / 200f, Offset.Zero) }) {
                repeat(3) { index ->
                    withTransform({ rotate(index * 120f + rotation, Offset.Zero); translate(-100f, -100f) }) {
                        arms.paint(this, alpha)
                    }
                }
            }
        }
        onDrawBehind {
            val ringRot = if (motion) -12f - currentProfile() * g.profileStep * 0.55f else -12f
            val holeRot = if (motion) -12f + currentAgent() * g.agentStep * 0.45f else -12f
            withTransform({ scale(px, px, Offset.Zero) }) {
                if (d > 28) brocade(g.cx + sqrt(r * r - dy * dy), g.cy - dy, d, ringRot)
                clipPath(hole) { brocade(g.cx + 0.62f * g.holeRadius - 4f, g.cy, g.holeRadius * 1.24f, holeRot) }
            }
        }
    }
}

private fun positiveUnit(value: Float, period: Float): Float {
    val raw = (value % period) / period
    return if (raw < 0f) raw + 1f else raw
}

private inline fun DrawScope.drawTwoCloudStreams(
    primaryU: Float,
    travelX: Float,
    travelY: Float,
    echoDy: Float,
    echoScale: Float,
    edgeIn: Float = 0.16f,
    edgeOut: Float = 0.84f,
    moving: Boolean,
    draw: DrawScope.(Float) -> Unit,
) {
    if (!moving) {
        draw(1f)
        return
    }
    for (copy in 0 until 2) {
        val u = (primaryU + copy * 0.5f) % 1f
        val fade = PorcelainMotion.streamFade(u, edgeIn, edgeOut)
        if (fade <= 0.002f) continue
        withTransform({
            translate(-travelX + 2f * travelX * u, -travelY + 2f * travelY * u)
            if (copy == 1) {
                translate(0f, echoDy)
                scale(echoScale, echoScale, Offset.Zero)
            }
        }) {
            draw(fade)
        }
    }
}

private fun sample(values: FloatArray, time: Float): Float {
    val index = time * values.size / CloudArtwork.period
    val base = floor(index)
    val i = base.toInt().mod(values.size)
    return values[i] + (values[(i + 1) % values.size] - values[i]) * (index - base)
}

private fun List<CloudStroke>.brushes(
    dark: Boolean,
    palette: CloudPalette = CloudPalette.Gold,
    finish: CloudFinish = CloudFinish.Paint,
) = map { CloudBrush(it, dark, palette, finish) }

private fun List<CloudBrush>.paint(
    scope: DrawScope,
    alpha: Float,
    wind: Wind = Wind.Still,
    time: Float = 0f,
    rippleScale: Float = 1f,
) {
    forEach { it.paint(scope, alpha, wind, time, rippleScale) }
}

private fun bendCloudY(stroke: CloudStroke, x: Float, y: Float, wind: Wind, time: Float, rippleScale: Float): Float {
    if (wind == Wind.Still) return y
    // Pure gentle vertical traveling ripple (dx = 0) so the cloud never reverses horizontally.
    val phase = time - stroke.lag - x / 105f
    val reach = if (wind == Wind.Crown) 0.55f else 1.15f - y / 210f
    return y + sample(CloudArtwork.ripple, phase) * reach * rippleScale
}

private fun fillStrokePath(path: Path, stroke: CloudStroke, wind: Wind, time: Float, rippleScale: Float) {
    val pts = stroke.points
    path.rewind()
    path.moveTo(pts[0], bendCloudY(stroke, pts[0], pts[1], wind, time, rippleScale))
    for (i in 2 until pts.size step 6) {
        path.cubicTo(
            pts[i], bendCloudY(stroke, pts[i], pts[i + 1], wind, time, rippleScale),
            pts[i + 2], bendCloudY(stroke, pts[i + 2], pts[i + 3], wind, time, rippleScale),
            pts[i + 4], bendCloudY(stroke, pts[i + 4], pts[i + 5], wind, time, rippleScale),
        )
    }
}

/** Reusable sheen highlight gliding along a drifting cloud's gold stroke with zero per-frame allocations. */
private class CloudGoldSheen(
    private val stroke: CloudStroke,
    dark: Boolean,
    width: Float,
    palette: CloudPalette = CloudPalette.Gold,
) {
    private val fullPath = Path()
    private val segment = Path()
    private val measure = PathMeasure()
    private val style = Stroke(width, cap = StrokeCap.Round)
    private val color = CloudCards.color(CloudDye.Glint, palette, dark)

    fun draw(scope: DrawScope, wind: Wind, time: Float, progress: Float, intensity: Float, rippleScale: Float = 1f) {
        val alpha = (sin(PI * progress).toFloat() * intensity).coerceIn(0f, 1f)
        if (alpha <= 0.002f) return
        val head = -0.04f + 1.18f * progress
        val from = (head - 0.15f).coerceIn(0f, 1f)
        val to = head.coerceIn(0f, 1f)
        if (to - from <= 0.002f) return
        fillStrokePath(fullPath, stroke, wind, time, rippleScale)
        measure.setPath(fullPath, false)
        val length = measure.length
        if (length <= 0f) return
        segment.rewind()
        measure.getSegment(from * length, to * length, segment)
        scope.drawPath(segment, color, alpha = alpha, style = style)
    }
}

/** Keep one path and shader per stroke while the ripple travels along the Bezier control points. */
private class CloudBrush(
    private val stroke: CloudStroke,
    dark: Boolean,
    palette: CloudPalette = CloudPalette.Gold,
    finish: CloudFinish = CloudFinish.Paint,
) {
    private val path = Path()
    private var stillBuilt = false
    private val skip = finish != CloudFinish.Paint && stroke.ink == CloudInk.Wash
    private val style = if (stroke.width == 0f) Fill else Stroke(stroke.width, cap = StrokeCap.Round)
    private val reliefHighlight = if (finish == CloudFinish.Relief && stroke.width > 0f) {
        CloudCards.color(CloudDye.High, palette, dark)
    } else null
    private val reliefStyle = if (reliefHighlight != null) Stroke(stroke.width + 0.6f, cap = StrokeCap.Round) else null
    private val brush: Brush

    init {
        val points = stroke.points
        val horizontal = stroke.ink != CloudInk.Wash
        val axis = (if (horizontal) 0 else 1) until points.size step 2
        val start = axis.minOf { points[it] }
        val end = axis.maxOf { points[it] }
        val stops = CloudArtwork.ramps(palette, finish, dark)[stroke.ink.ordinal]
        brush = if (horizontal) Brush.horizontalGradient(*stops, startX = start, endX = end)
                else Brush.verticalGradient(*stops, startY = start, endY = end)
    }

    fun paint(scope: DrawScope, alpha: Float, wind: Wind, time: Float, rippleScale: Float = 1f) {
        if (skip) return
        val effectiveAlpha = (stroke.alpha * alpha).coerceIn(0f, 1f)
        if (effectiveAlpha <= 0.002f) return
        if (wind == Wind.Still) {
            if (!stillBuilt) {
                fillStrokePath(path, stroke, Wind.Still, 0f, 1f)
                stillBuilt = true
            }
        } else {
            stillBuilt = false
            fillStrokePath(path, stroke, wind, time, rippleScale)
        }
        if (reliefHighlight != null && reliefStyle != null) {
            scope.withTransform({ translate(1f, 1f) }) {
                drawPath(path, reliefHighlight, alpha = (effectiveAlpha * 0.55f).coerceIn(0f, 1f), style = reliefStyle)
            }
        }
        scope.drawPath(path, brush, alpha = effectiveAlpha, style = style)
    }
}

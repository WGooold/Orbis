/**
 * 新拟物（Neumorphism）设计系统。
 *
 * 核心视觉：控件从同一块「软基色」底板上凸起（Raised），靠一对反向柔影（左上白光、右下暗影）
 * 塑形，而不是描边和海拔。
 *
 * 控件与独立内容面共用这套材质：操作凸起，输入/单选/嵌套内容凹陷。
 * 长按批量选择保留卡片材质，用淡主色底、细描边与固定槽位的圆形标记表达。
 * 连续画布、文字、状态点、树连接线和图片本体不单独加影，避免破坏阅读与信息编码。
 * 所有平面例外及位置记录在 docs/adr/0046-mobile-ui-stability-and-material.md；几何与回归见对应测试。
 *
 * 实现说明：柔影主体用 **BlurMaskFilter 真高斯模糊**（API 28+，画笔缓存、单图层、
 * 不依赖 RenderEffect / graphicsLayer）；API < 28 无硬件加速支持，回退到纯绘制的
 * 柔影环近似（[SHADOW_RINGS] 环反解 alpha，[SHADOW_FALLOFF] 衰减）。
 *
 * 两条几何硬约束（血案，勿回退）：
 *
 * 1. **扩散距离必须 ≤ 位移**（[ShadowBlur] ≤ [ShadowOffset]）。
 *    每个柔影环是「形体放大 grow 后平移 offset」，它在**反向**一侧的越界量正是 grow - offset。
 *    一旦 reach > offset，最外几环就会绕过形体出现在对侧，而且 alpha 不低（实测 0.6~0.7）；
 *    那一片恰好落在另一侧柔影最亮的位置上，两个柔影就在形体边缘互相冲淡 ——
 *    贴边一圈既非亮也非暗（近似底色），再往外才重新见到阴影。观感就是
 *    「阴影飘在半空、控件边上有一道亮缝」。reach ≤ offset 时反向越界量恒 ≤ 0，问题消失。
 *
 * 2. **衰减必须收敛到 0**。
 *    若所有环共用一个 alpha（早期实现：a = 1-(1-target)^(1/N)），累积剖面在最外沿会留下
 *    一个 0.2~0.26 的台阶、紧接骤降为 0 —— 那就是一圈可见的硬边。改为给每环反解 alpha
 *    （[ringAlphas]），让累积结果等于一条收敛到 0 的剖面，外沿才是连续淡出的。
 *
 * 为什么不用 Modifier.blur（血案，勿回退）：
 * - blur 默认 BlurredEdgeTreatment.Rectangle，会把模糊结果**裁到节点边界**，柔影实际是切硬的；
 * - blur/alpha/graphicsLayer 每个阴影各加一层图层，一个控件十几个图层；抽屉侧滑动画期间
 *   图层反复重建、部分帧被丢弃，效果就「时隐时现」。纯绘制没有这两个问题。
 */
package com.orbising.orbis

import android.animation.ValueAnimator
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.Shader
import android.os.Build
import android.util.Log
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.draw.drawBehind
import androidx.compose.runtime.getValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.colorspace.ColorSpaces
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathOperation
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asAndroidPath
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlin.math.pow
import kotlin.math.roundToInt

/** A child uses its parent's inset corner and a flat tonal step, never another shadow frame. */
internal data class OrbisSurfaceContext(val layer: Int, val depth: Int, val innerRadius: Dp?)
internal val LocalOrbisSurface = staticCompositionLocalOf<OrbisSurfaceContext?> { null }

internal fun nestedSurfaceLayer(parent: Int, pressed: Boolean): Int =
    if (pressed) parent.coerceIn(1, 3) else (parent + 1).coerceIn(1, 3)

@Composable
internal fun concentricShape(shape: Shape): Shape =
    if (shape == CircleShape) shape else LocalOrbisSurface.current?.innerRadius?.let { RoundedCornerShape(it) } ?: shape

/** 新拟物配色：底板 + 一对阴影。 */
@Immutable
data class NeumorphColors(
    /** 底板色：所有控件与页面共用。 */
    val base: Color,
    /** 左上高光。 */
    val lightShadow: Color,
    /** 右下暗影。 */
    val darkShadow: Color,
    /** 凹下（Pressed）时的底板色；连续材质可与 base 同色，由内阴影塑形。 */
    val insetBase: Color,
    val lift: Color,
    val top: Color,
    val scrim: Color,
    val darkShadowOpacity: Float = 0.38f,
    val lightShadowOpacity: Float = 0.70f,
    /** Gaussian highlight softness only; ring fallback keeps its reach <= offset constraint. */
    val lightShadowBlurScale: Float = 1f,
) {
    fun layer(index: Int): Color = when (index.coerceIn(0, 3)) {
        0 -> insetBase
        1 -> base
        2 -> lift
        else -> top
    }
}

internal val LocalNeumorphColors = staticCompositionLocalOf<NeumorphColors?> { null }

@Composable
fun rememberNeumorphColors(): NeumorphColors =
    LocalNeumorphColors.current ?: orbisMaterialColors(LocalOrbisDarkTheme.current)

/** S67: an explicitly tinted floating surface owns the tonal steps of its controls. */
private fun NeumorphColors.withModalGround(ground: Color): NeumorphColors {
    if (ground == base) return this
    val from = base.convert(ColorSpaces.Srgb)
    val to = ground.convert(ColorSpaces.Srgb)
    fun step(color: Color): Color {
        val tone = color.convert(ColorSpaces.Srgb)
        return Color(
            (to.red + tone.red - from.red).coerceIn(0f, 1f),
            (to.green + tone.green - from.green).coerceIn(0f, 1f),
            (to.blue + tone.blue - from.blue).coerceIn(0f, 1f),
            to.alpha,
        )
    }
    return copy(base = ground, insetBase = ground, lift = step(lift), top = step(top))
}

/** 凸起 = Raised（按钮/卡片），凹下 = Pressed（输入框/内嵌面板）。 */
enum class NeumorphStyle { Raised, Pressed }

/** 柔影沿对角线的位移。 */
private val ShadowOffset: Dp = 4.dp

/**
 * 柔影的模糊半径（BlurMaskFilter 参数 / 环兜底的扩散距离）。**必须 ≤ [ShadowOffset]**
 * （环兜底的反向越界约束；真模糊的高斯尾到对侧已衰减到可忽略）。
 */
private val ShadowBlur: Dp = 4.dp

/**
 * 柔影环数——**仅 API < 28 的环近似兜底**用（BlurMaskFilter 自 API 28 起才有硬件加速支持）。
 * 环数即模糊「分辨率」：8 环时相邻环 alpha 跳 ~0.2，可见色带；24 环 <0.08 连续。
 */
private const val SHADOW_RINGS = 24

/** 内阴影环数（兜底路径）：每环是一次 Path 裁剪（比外环贵），16 环取平衡。 */
private const val SHADOW_RINGS_INNER = 16

/** 衰减曲线指数（兜底路径）：2.0 时 (1-u)² 的剖面与高斯 erfc 尾形几乎重合。 */
private const val SHADOW_FALLOFF = 2.0f

// Gaussian edges show approximately half the paint opacity. Keep the default material at
// dark 0.38 / light 0.70; scoped palettes may tune both Gaussian and ring fallback together.

/**
 * 形状的圆角半径（柔影环按同曲率放大）。CircleShape 也是 RoundedCornerShape(50%)，
 * 走同一分支即可；矩形退化为 0。
 *
 * 注意：drawRoundRect 只接受单一圆角半径，所以**不要给 NeumorphSurface 传四角不等的形状**
 * （如聊天气泡那种 18/6/18/18）——柔影会用同一个半径，和底板对不上。四角不等的面本来
 * 就该是平铺内容，不是新拟物控件。
 */
private fun shapeCornerPx(shape: Shape, size: Size, density: Density): Float = when (shape) {
    is RoundedCornerShape -> shape.topStart.toPx(size, density)
    else -> 0f
}

/**
 * 反解每一环的 alpha，使累积结果恰好等于剖面
 * `V(k) = target * ((N-k)/N)^falloff`（k 为环序号，由内向外 1..N；V(N) = 0）。
 *
 * 环 k 覆盖「距形体边缘 offset + (k-1)*step ~ offset + k*step」这一段，累积 alpha 为
 * `1 - Π(1-a_j)`（与叠放顺序无关），于是可以逐环由外向内反解：
 * `a_k = 1 - (1-V(k-1)) / (1-V(k))`。
 */
private fun ringAlphas(
    target: Float,
    rings: Int = SHADOW_RINGS,
    falloff: Float = SHADOW_FALLOFF,
): FloatArray {
    val profile = FloatArray(rings + 1) { k ->
        target * ((rings - k).toFloat() / rings).pow(falloff)
    }
    return FloatArray(rings) { index ->
        val k = index + 1
        1f - (1f - profile[k - 1]) / (1f - profile[k])
    }
}

/**
 * 真高斯模糊的绘制画笔（仅 API 28+ 使用；BlurMaskFilter 自 28 起才有硬件加速支持）。
 * alpha 直接编进画笔色：高斯模糊下形体边缘处可见 alpha ≈ 画笔值的一半。
 * 每个 Composable 记住一份，避免每帧分配 Paint/BlurMaskFilter。
 */
private class ShadowPaints(colors: NeumorphColors, blurPx: Float) {
    val lightBlurPx = blurPx * colors.lightShadowBlurScale
    val maxBlurPx = maxOf(blurPx, lightBlurPx)
    val outerDarkAlphas = ringAlphas(colors.darkShadowOpacity)
    val outerLightAlphas = ringAlphas(colors.lightShadowOpacity)
    val innerDarkAlphas = ringAlphas(colors.darkShadowOpacity, rings = SHADOW_RINGS_INNER)
    val innerLightAlphas = ringAlphas(colors.lightShadowOpacity, rings = SHADOW_RINGS_INNER)
    val dark = android.graphics.Paint().apply {
        isAntiAlias = true
        color = colors.darkShadow.copy(alpha = colors.darkShadowOpacity).toArgb()
        maskFilter = BlurMaskFilter(blurPx, BlurMaskFilter.Blur.NORMAL)
    }
    val light = android.graphics.Paint().apply {
        isAntiAlias = true
        color = colors.lightShadow.copy(alpha = colors.lightShadowOpacity).toArgb()
        maskFilter = BlurMaskFilter(lightBlurPx, BlurMaskFilter.Blur.NORMAL)
    }
}

@Composable
private fun rememberShadowPaints(colors: NeumorphColors, shadowScale: Float): ShadowPaints {
    val blurPx = with(LocalDensity.current) { ShadowBlur.toPx() * shadowScale }
    return remember(colors, blurPx) { ShadowPaints(colors, blurPx) }
}

/**
 * 画一侧柔影：由外向内叠 [SHADOW_RINGS] 个同形、逐级放大的半透明形状。
 * 每环 alpha 由 [ringAlphas] 反解，累积出连续收敛到 0 的剖面。纯绘制，不产生任何额外图层。
 */
private fun DrawScope.drawSoftShadow(
    shape: Shape,
    bodySize: Size,
    inset: Float,
    direction: Float,
    color: Color,
    offsetPx: Float,
    reachPx: Float,
    alphas: FloatArray,
) {
    val corner = shapeCornerPx(shape, bodySize, this)
    val shift = offsetPx * direction
    val step = reachPx / alphas.size
    for (ring in alphas.size downTo 1) {
        val grow = step * ring
        drawRoundRect(
            color = color.copy(alpha = alphas[ring - 1]),
            topLeft = Offset(inset + shift - grow, inset + shift - grow),
            size = Size(bodySize.width + grow * 2f, bodySize.height + grow * 2f),
            cornerRadius = CornerRadius(corner + grow, corner + grow),
        )
    }
}

/**
 * 画一侧**内阴影**（真凹陷）：每一环的带子 = 本体 ∖ 沿 shadow 方向平移 m 后的本体，
 * 全部裁进本体路径里，所以只出现在表面内侧。
 * direction=+1 → 带子贴**左上内壁**（暗影）；-1 → 贴**右下内壁**（白光）。
 * 物理模型：凹坑被按进面板，光从左上来——近光的左上内壁背光（暗），远光的右下内壁受光（亮）。
 * 带深 offset+reach，由边缘向内逐环衰减，剖面与外侧柔影同族（[ringAlphas] 语义一致：
 * 环 k 覆盖深度 [0, offset+k·step)，越靠边累积越强，边缘达到 target）。
 */
private fun DrawScope.drawInnerShadow(
    shape: Shape,
    bodySize: Size,
    color: Color,
    direction: Float,
    offsetPx: Float,
    reachPx: Float,
    alphas: FloatArray,
) {
    val corner = shapeCornerPx(shape, bodySize, this)
    val body = Path().apply {
        addRoundRect(RoundRect(0f, 0f, bodySize.width, bodySize.height, CornerRadius(corner, corner)))
    }
    clipPath(body) {
        val step = reachPx / alphas.size
        for (ring in alphas.size downTo 1) {
            val m = offsetPx + step * ring
            val shifted = Path().apply {
                addRoundRect(
                    RoundRect(
                        direction * m,
                        direction * m,
                        direction * m + bodySize.width,
                        direction * m + bodySize.height,
                        CornerRadius(corner, corner),
                    ),
                )
            }
            drawPath(
                Path.combine(PathOperation.Difference, body, shifted),
                color.copy(alpha = alphas[ring - 1]),
            )
        }
    }
}

/** 画一侧**真高斯模糊**的外柔影（API 28+）：形体平移后用 BlurMaskFilter 模糊。 */
private fun DrawScope.drawOuterBlur(
    paint: android.graphics.Paint,
    bodySize: Size,
    inset: Float,
    direction: Float,
    offsetPx: Float,
    corner: Float,
) {
    val shift = offsetPx * direction
    val left = inset + shift
    val top = inset + shift
    drawIntoCanvas { canvas ->
        canvas.nativeCanvas.drawRoundRect(
            left, top, left + bodySize.width, top + bodySize.height,
            corner, corner, paint,
        )
    }
}

/**
 * 每个绘制节点持有自己的内阴影路径，尺寸或几何变化时才重建。
 * 每帧新建同形 Path 会让渲染器不断生成新的掩码；真机六张卡片重绘曾积累约 600 MiB 图形资源。
 */
private class InnerBlurPaths(
    private val bodySize: Size,
    private val offsetPx: Float,
    private val corner: Float,
    blurPx: Float,
) {
    val body = Path().apply {
        addRoundRect(RoundRect(0f, 0f, bodySize.width, bodySize.height, CornerRadius(corner, corner)))
    }
    private val spread = offsetPx + blurPx * 4f

    private fun inverse(direction: Float) = Path().apply {
        fillType = androidx.compose.ui.graphics.PathFillType.EvenOdd
        addRect(Rect(-spread, -spread, bodySize.width + spread, bodySize.height + spread))
        addRoundRect(
            RoundRect(
                direction * offsetPx,
                direction * offsetPx,
                direction * offsetPx + bodySize.width,
                direction * offsetPx + bodySize.height,
                CornerRadius(corner, corner),
            ),
        )
    }

    val dark = inverse(1f)
    val light = inverse(-1f)
}

/** 把「大矩形 ∖ 平移后的本体」模糊后裁进本体内，保留左上暗、右下亮的凹陷造型。 */
private fun DrawScope.drawInnerBlur(paths: InnerBlurPaths, paints: ShadowPaints) {
    clipPath(paths.body) {
        drawIntoCanvas { canvas ->
            canvas.nativeCanvas.drawPath(paths.dark.asAndroidPath(), paints.dark)
            canvas.nativeCanvas.drawPath(paths.light.asAndroidPath(), paints.light)
        }
    }
}

/** 阴影绘制在可见底板外，不参与测量；凸起、凹陷与禁用态始终占据相同尺寸。 */
@Composable
private fun Modifier.neumorphShadows(
    shape: Shape,
    style: NeumorphStyle,
    colors: NeumorphColors,
    shadowScale: Float,
    paints: ShadowPaints,
    exteriorClipOut: Boolean = false,
    opacity: () -> Float = { 1f },
): Modifier {
    val currentOpacity = rememberUpdatedState(opacity)
    return then(remember(shape, style, colors, shadowScale, paints, exteriorClipOut) {
    // 保持缓存构建器跨内容重组稳定；drawWithCache 负责在尺寸、密度等变化时重新构建。
    Modifier.drawWithCache {
        val bodySize = size
        val offsetPx = ShadowOffset.toPx() * shadowScale
        val reachPx = ShadowBlur.toPx() * shadowScale
        val corner = shapeCornerPx(shape, bodySize, this)
        val useGaussian = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
        val innerPaths = if (style == NeumorphStyle.Pressed && useGaussian) {
            InnerBlurPaths(bodySize, offsetPx, corner, paints.maxBlurPx)
        } else null
        val clipOutPath = if (exteriorClipOut) Path().apply {
            addRoundRect(RoundRect(0f, 0f, bodySize.width, bodySize.height, CornerRadius(corner, corner)))
        } else null
        // ADR-0042：硬件 BlurMaskFilter 的蒙版纹理随「见过的尺寸」累积。把一组柔影渲染成
        // 「角块 + 可拉伸边」的小图集（与尺寸无关，只有圆角/配色/模糊半径进键），绘制时用
        // 九宫格贴回来：中间实色、边只沿一个方向拉伸，几何上与原绘制等价。
        val patch = if (useGaussian) ShadowPatchCache.patch(corner, offsetPx, reachPx, style, paints) else null
        onDrawBehind {
            val alpha = currentOpacity.value().coerceIn(0f, 1f)
            if (alpha == 0f || bodySize.width <= 0f || bodySize.height <= 0f) return@onDrawBehind
            fun drawShadowBody() {
                if (patch != null && bodySize.width >= patch.block * 2 && bodySize.height >= patch.block * 2) {
                    drawShadowPatch(patch, bodySize, alpha)
                    return
                }
                val darkAlpha = paints.dark.alpha
                val lightAlpha = paints.light.alpha
                paints.dark.alpha = (darkAlpha * alpha).roundToInt()
                paints.light.alpha = (lightAlpha * alpha).roundToInt()
                if (style == NeumorphStyle.Raised) {
                    // 暗影先画，白光压在其上（对侧重叠仅高斯尾，可忽略）。
                    if (useGaussian) {
                        drawOuterBlur(paints.dark, bodySize, 0f, 1f, offsetPx, corner)
                        if (lightAlpha != 0) drawOuterBlur(paints.light, bodySize, 0f, -1f, offsetPx, corner)
                    } else {
                        drawSoftShadow(shape, bodySize, 0f, 1f, colors.darkShadow, offsetPx, reachPx, paints.outerDarkAlphas.map { it * alpha }.toFloatArray())
                        if (lightAlpha != 0) drawSoftShadow(shape, bodySize, 0f, -1f, colors.lightShadow, offsetPx, reachPx, paints.outerLightAlphas.map { it * alpha }.toFloatArray())
                    }
                } else if (innerPaths != null) {
                    drawInnerBlur(innerPaths, paints)
                } else {
                    drawInnerShadow(shape, bodySize, colors.darkShadow, 1f, offsetPx, reachPx, paints.innerDarkAlphas.map { it * alpha }.toFloatArray())
                    drawInnerShadow(shape, bodySize, colors.lightShadow, -1f, offsetPx, reachPx, paints.innerLightAlphas.map { it * alpha }.toFloatArray())
                }
                paints.dark.alpha = darkAlpha
                paints.light.alpha = lightAlpha
            }
            if (clipOutPath != null) {
                clipPath(clipOutPath, ClipOp.Difference) { drawShadowBody() }
            } else {
                drawShadowBody()
            }
        }
    }
})
}

/**
 * 一组柔影的小图集（ADR-0042）。
 *
 * [block] 是角块边长（圆角 + 外扩），[margin] 是形体外的柔影外扩距离；位图边长为
 * `2 * block + 2 * margin`，形体是其中 `2 * block` 见方的方块。
 */
private class ShadowPatch(val image: ImageBitmap, val block: Int, val margin: Int)

/**
 * 九宫格贴回柔影：四个角对齐形体四角，四条边只沿一个方向拉伸，中间用 1px 实色拉伸。
 * 高斯模糊对直边是平移不变的，所以拉伸边与原图逐像素一致；角块原样贴。
 */
private fun DrawScope.drawShadowPatch(patch: ShadowPatch, body: Size, opacity: Float = 1f) {
    val image = patch.image
    val side = image.width
    val block = patch.block
    val margin = patch.margin
    val width = body.width
    val height = body.height
    val top = -margin.toFloat()
    val left = -margin.toFloat()
    val right = width - block + margin
    val bottom = height - block + margin
    val edgeWidth = width - block * 2 + margin * 2
    val edgeHeight = height - block * 2 + margin * 2
    fun slice(sx: Int, sy: Int, sw: Int, sh: Int, dx: Float, dy: Float, dw: Float, dh: Float) {
        if (dw <= 0f || dh <= 0f) return
        drawImage(
            image = image,
            srcOffset = IntOffset(sx, sy),
            srcSize = IntSize(sw, sh),
            dstOffset = IntOffset(dx.roundToInt(), dy.roundToInt()),
            dstSize = IntSize(dw.roundToInt(), dh.roundToInt()),
            alpha = opacity,
        )
    }
    // 四角
    slice(0, 0, block, block, left, top, block.toFloat(), block.toFloat())
    slice(side - block, 0, block, block, right, top, block.toFloat(), block.toFloat())
    slice(0, side - block, block, block, left, bottom, block.toFloat(), block.toFloat())
    slice(side - block, side - block, block, block, right, bottom, block.toFloat(), block.toFloat())
    // 四边（只沿一个方向拉伸）
    slice(block, 0, 1, block, block - margin.toFloat(), top, edgeWidth, block.toFloat())
    slice(block, side - block, 1, block, block - margin.toFloat(), bottom, edgeWidth, block.toFloat())
    slice(0, block, block, 1, left, block - margin.toFloat(), block.toFloat(), edgeHeight)
    slice(side - block, block, block, 1, right, block - margin.toFloat(), block.toFloat(), edgeHeight)
    // 中间（实色）
    slice(block, block, 1, 1, block - margin.toFloat(), block - margin.toFloat(), edgeWidth, edgeHeight)
}

/**
 * 柔影图集缓存（ADR-0042）：键只有圆角、位移、模糊半径、风格与两支画笔颜色，与控件尺寸无关。
 * 正常最多同时存在 4 张（浅/深色 × 凸起/凹陷），每张约 200×200。
 */
private object ShadowPatchCache {
    private const val MaxEntries = 8

    private data class Key(
        val corner: Int,
        val offset: Int,
        val blur: Int,
        val style: Int,
        val dark: Int,
        val light: Int,
        val lightBlur: Int,
    )

    private val entries = object : LinkedHashMap<Key, ShadowPatch>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Key, ShadowPatch>) = size > MaxEntries
    }

    fun patch(
        corner: Float,
        offsetPx: Float,
        blurPx: Float,
        style: NeumorphStyle,
        paints: ShadowPaints,
    ): ShadowPatch? {
        val key = Key(
            corner = corner.roundToInt(),
            offset = offsetPx.roundToInt(),
            blur = blurPx.roundToInt(),
            style = style.ordinal,
            dark = paints.dark.color,
            light = paints.light.color,
            lightBlur = paints.lightBlurPx.roundToInt(),
        )
        synchronized(entries) { entries[key]?.let { return it } }
        val built = build(corner, offsetPx, blurPx, style, paints) ?: return null
        return synchronized(entries) { entries.getOrPut(key) { built } }
    }

    private fun build(
        corner: Float,
        offsetPx: Float,
        blurPx: Float,
        style: NeumorphStyle,
        paints: ShadowPaints,
    ): ShadowPatch? {
        val margin = (offsetPx + maxOf(blurPx, paints.maxBlurPx) * 3f).roundToInt() + 2
        val block = corner.roundToInt() + margin
        val body = block * 2
        val side = body + margin * 2
        val bitmap = try {
            Bitmap.createBitmap(side, side, Bitmap.Config.ARGB_8888)
        } catch (error: OutOfMemoryError) {
            Log.w("NeumorphShadow", "shadow atlas allocation failed", error)
            return null
        } catch (error: IllegalArgumentException) {
            Log.w("NeumorphShadow", "shadow atlas rejected", error)
            return null
        }
        val canvas = Canvas(bitmap)
        canvas.translate(margin.toFloat(), margin.toFloat())
        if (style == NeumorphStyle.Raised) {
            val rect = android.graphics.RectF(0f, 0f, body.toFloat(), body.toFloat())
            canvas.save()
            canvas.translate(offsetPx, offsetPx)
            canvas.drawRoundRect(rect, corner, corner, paints.dark)
            canvas.restore()
            if (paints.light.alpha != 0) {
                canvas.save()
                canvas.translate(-offsetPx, -offsetPx)
                canvas.drawRoundRect(rect, corner, corner, paints.light)
                canvas.restore()
            }
        } else {
            val paths = InnerBlurPaths(Size(body.toFloat(), body.toFloat()), offsetPx, corner, paints.maxBlurPx)
            canvas.clipPath(paths.body.asAndroidPath())
            canvas.drawPath(paths.dark.asAndroidPath(), paints.dark)
            canvas.drawPath(paths.light.asAndroidPath(), paints.light)
        }
        return ShadowPatch(bitmap.asImageBitmap(), block, margin)
    }
}

/**
 * 新拟物底座。[modifier] 的尺寸就是可见底板的尺寸，柔影不侵占内容或改变布局。
 * 父布局在页面边缘保留至少 8dp 空间，避免滚动容器裁掉外影。
 * 内容按自身尺寸测量；只有调用者给出固定尺寸时才传递最小约束，不能使用 fillMaxSize
 * 填满任意有界父容器（例如弹窗、底部面板）。
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun NeumorphSurface(
    modifier: Modifier = Modifier,
    shape: Shape = RemoteUi.CardShape,
    style: NeumorphStyle = NeumorphStyle.Raised,
    shadowScale: Float = 0.65f,
    onClick: (() -> Unit)? = null,
    enabled: Boolean = true,
    onLongClick: (() -> Unit)? = null,
    interactionSource: MutableInteractionSource = remember { MutableInteractionSource() },
    contentPadding: Dp = 0.dp,
    contentInset: Dp = contentPadding,
    selectionSelected: Boolean? = null,
    selectionMode: Boolean = false,
    /** Optional tactile tone for interactive pressed cards; static recessed wells keep their base. */
    pressedColor: Color? = null,
    /** Navigation surfaces are flat at rest, but a physical press still indents them. */
    flat: Boolean = false,
    /** The outer edge is over a dimmed backdrop, not part of the same raised material. */
    floatsOverModal: Boolean = false,
    /** The tab strip paints a moving recess beneath its flat selected key. */
    recessBelow: Boolean = false,
    content: @Composable () -> Unit,
) {
    val active = enabled && LocalMotionActionsEnabled.current
    val colors = rememberNeumorphColors()
    var glyphActivation by remember { mutableIntStateOf(0) }
    val inheritedActivation = LocalGlyphActivation.current
    val inheritedPressed = LocalGlyphPressed.current
    val parent = LocalOrbisSurface.current
    val resolvedShape = concentricShape(shape)
    val effectiveShadowScale = orbisShadowScale(shadowScale)
    val paints = rememberShadowPaints(colors, effectiveShadowScale)
    val dark = LocalOrbisDarkTheme.current
    val exterior = if (floatsOverModal) remember(colors, dark) {
        colors.copy(darkShadow = colors.scrim, darkShadowOpacity = if (dark) 0.48f else 0.24f,
            lightShadowOpacity = 0f, lightShadowBlurScale = 1f)
    } else colors
    val exteriorPaints = if (floatsOverModal) rememberShadowPaints(exterior, effectiveShadowScale) else paints
    val pressed by interactionSource.collectIsPressedAsState()
    val focused by interactionSource.collectIsFocusedAsState()
    val keyboardFocus = active && focused && LocalInputModeManager.current.inputMode == InputMode.Keyboard
    val focusColor = MaterialTheme.colorScheme.primary
    val focusRing = if (keyboardFocus) Modifier.drawBehind {
        val gap = 3.dp.toPx()
        val radius = shapeCornerPx(resolvedShape, size, this) + gap
        drawRoundRect(focusColor, Offset(-gap,-gap), Size(size.width+gap*2,size.height+gap*2),
            CornerRadius(radius), style = Stroke(2.dp.toPx()))
    } else Modifier
    val currentStyle = if (pressed && active && !selectionMode) NeumorphStyle.Pressed else style
    val depth by animateFloatAsState(
        targetValue = if (!active) 0f else if (currentStyle == NeumorphStyle.Pressed) -1f else if (flat) 0f else 1f,
        animationSpec = if (pressed) {
            tween(InteractionMotion.duration(InteractionMotion.GlyphPress), easing = InteractionMotion.GlyphEase)
        } else {
            InteractionMotion.keycapSpring()
        },
        label = "surface-depth",
    )
    var touchOrigin by remember { mutableStateOf<Offset?>(null) }
    val selectionDecoration = if (selectionSelected != null) {
        val progress by animateFloatAsState(if (selectionSelected) 1f else 0f,
            tween(InteractionMotion.duration(if (selectionSelected) InteractionMotion.Selection else InteractionMotion.State),
                easing = androidx.compose.animation.core.LinearOutSlowInEasing), label = "selection")
        val accent = MaterialTheme.colorScheme.primary
        Modifier.drawBehind {
            val origin = InteractionMotion.touchOrigin(touchOrigin, size)
            drawCircle(accent.copy(alpha = 0.07f), InteractionMotion.revealRadius(origin, size) * progress, origin)
        }.border(1.dp, accent.copy(alpha = 0.65f * progress), resolvedShape)
    } else Modifier
    val layer = parent?.let { if (flat && currentStyle == NeumorphStyle.Raised) it.layer else nestedSurfaceLayer(it.layer, currentStyle == NeumorphStyle.Pressed) }
        ?: if (currentStyle == NeumorphStyle.Pressed) 0 else 1
    val bodyColor = when {
        flat && recessBelow && !pressed -> Color.Transparent
        parent != null -> colors.layer(layer)
        else -> colors.base
    }
    val corner = (resolvedShape as? RoundedCornerShape)?.topStart?.let { size ->
        with(LocalDensity.current) { size.toPx(Size(1000f, 1000f), this).toDp() }
    }
    // 凹陷阴影须画在底色之上；外阴影须在 clip 之外。两种状态共用同一块底板。
    Box(
        modifier.then(focusRing).then(
            if (parent == null && active) {
                Modifier.neumorphShadows(resolvedShape, NeumorphStyle.Raised, exterior, effectiveShadowScale, exteriorPaints) { depth.coerceAtLeast(0f) }
            } else Modifier,
        ).then(
            if (onClick != null) Modifier.combinedClickable(
                interactionSource = interactionSource,
                indication = null,
                enabled = active,
                role = Role.Button,
                onLongClick = onLongClick,
                onClick = { glyphActivation++; onClick() },
            ) else Modifier,
        ),
        propagateMinConstraints = true,
    ) {
        Box(
            Modifier.orbisTouchOrigin(selectionSelected != null && active) { touchOrigin = it }
                .clip(resolvedShape).background(bodyColor).then(selectionDecoration)
                .then(when {
                    !active -> Modifier.border(1.dp, MaterialTheme.colorScheme.outlineVariant, resolvedShape)
                    floatsOverModal && dark -> Modifier.border(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f), resolvedShape)
                    else -> Modifier
                }).then(
                if (active) {
                    Modifier.neumorphShadows(resolvedShape, NeumorphStyle.Pressed, colors, effectiveShadowScale, paints) { (-depth).coerceAtLeast(0f) }
                } else Modifier,
            ).then(
                if (parent == null && active && !floatsOverModal && !flat) {
                    Modifier.glazedSpecularRim(resolvedShape, colors.lightShadow, colors.darkShadow) { depth.coerceIn(0f, 1f) }
                } else Modifier,
            ),
            propagateMinConstraints = true,
        ) {
            CompositionLocalProvider(
                LocalContentColor provides MaterialTheme.colorScheme.onSurface,
                LocalGlyphActivation provides if (onClick != null) glyphActivation else inheritedActivation,
                LocalGlyphPressed provides if (onClick != null) (pressed && active) else inheritedPressed,
                LocalGlyphEnabled provides (active && LocalGlyphEnabled.current),
                LocalOrbisSurface provides OrbisSurfaceContext(layer, (parent?.depth ?: 0) + 1,
                    corner?.let { (it - contentInset).coerceAtLeast(0.dp) }),
            ) {
                Box(Modifier.padding(contentPadding), propagateMinConstraints = true) { content() }
            }
        }
    }
}

@Composable
internal fun OrbisModalSurface(
    modifier: Modifier = Modifier,
    shape: Shape,
    containerColor: Color = rememberNeumorphColors().base,
    shadowScale: Float = 1f,
    contentPadding: Dp = 0.dp,
    contentInset: Dp = contentPadding,
    content: @Composable () -> Unit,
) {
    val colors = rememberNeumorphColors()
    val ground = remember(colors, containerColor) { colors.withModalGround(containerColor) }
    CompositionLocalProvider(LocalOrbisSurface provides null, LocalNeumorphColors provides ground) {
        NeumorphSurface(modifier = modifier, shape = shape, shadowScale = shadowScale,
            contentPadding = contentPadding, contentInset = contentInset, floatsOverModal = true, content = content)
    }
}

/**
 * Draw one vertical slice of a continuous surface without collecting lazy children into a
 * single measured item. Missing ends extend beyond this item's clip, so intermediate rows
 * have straight, seamless edges. Uses the same palette and bounded shadow cache as surfaces.
 * This drawing-only primitive deliberately does not consult nested material context: a
 * directory's shared tray must retain its inset shadow inside its raised outer frame.
 */
@Composable
internal fun Modifier.neumorphSurfaceSlice(
    style: NeumorphStyle,
    first: Boolean,
    last: Boolean,
    radius: Dp,
    shadowScale: Float = 0.65f,
): Modifier {
    val colors = rememberNeumorphColors()
    val scale = orbisShadowScale(shadowScale)
    val paints = rememberShadowPaints(colors, scale)
    return drawWithCache {
        val corner = radius.toPx().coerceAtMost(size.width / 2f)
        val offset = ShadowOffset.toPx() * scale
        val reach = ShadowBlur.toPx() * scale
        val extension = (corner + reach + offset) * 2f
        val above = if (first) 0f else extension
        val below = if (last) 0f else extension
        val body = Size(size.width, size.height + above + below)
        val shape = RoundedCornerShape(radius)
        val patch = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) ShadowPatchCache.patch(corner, offset, reach, style, paints) else null
        val paths = if (style == NeumorphStyle.Pressed && patch == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) InnerBlurPaths(body, offset, corner, paints.maxBlurPx) else null
        val margin = reach * 2f + offset
        onDrawBehind {
            if (size.width <= 0f || size.height <= 0f) return@onDrawBehind
            clipRect(left = -margin, top = if (first) -margin else 0f,
                right = size.width + margin, bottom = size.height + if (last) margin else 0f) {
                translate(top = -above) {
                    if (style == NeumorphStyle.Raised) {
                        if (patch != null && body.width >= patch.block * 2 && body.height >= patch.block * 2) drawShadowPatch(patch, body)
                        else {
                            drawSoftShadow(shape, body, 0f, 1f, colors.darkShadow, offset, reach, paints.outerDarkAlphas)
                            drawSoftShadow(shape, body, 0f, -1f, colors.lightShadow, offset, reach, paints.outerLightAlphas)
                        }
                    }
                    drawRoundRect(if (style == NeumorphStyle.Pressed) colors.insetBase else colors.base,
                        size = body, cornerRadius = CornerRadius(corner, corner))
                    if (style == NeumorphStyle.Pressed) {
                        if (patch != null && body.width >= patch.block * 2 && body.height >= patch.block * 2) drawShadowPatch(patch, body)
                        else if (paths != null) drawInnerBlur(paths, paints)
                        else {
                            drawInnerShadow(shape, body, colors.darkShadow, 1f, offset, reach, paints.innerDarkAlphas)
                            drawInnerShadow(shape, body, colors.lightShadow, -1f, offset, reach, paints.innerLightAlphas)
                        }
                    }
                }
            }
        }
    }
}

/**
 * Paint each directory once behind its virtualized children. Bounds follow measured animated
 * item heights, so the bottom rounded edge travels with expansion instead of switching the
 * header's bottom corners off before its children have grown. Reading layoutInfo in the draw
 * phase also keeps scrolling out of composition. Keys are header, sessions, then optional more.
 */
@Composable
internal fun Modifier.neumorphDirectoryPanels(
    listState: LazyListState,
    groups: List<List<String>>,
): Modifier {
    val colors = rememberNeumorphColors()
    val outerScale = 1.1f
    val innerScale = 1f
    val outerPaints = rememberShadowPaints(colors, outerScale)
    val innerPaints = rememberShadowPaints(colors, innerScale)
    val groupKeys = remember(groups) { groups.map { it.toHashSet() } }
    return drawWithCache {
        val horizontal = 12.dp.toPx()
        val gutter = 10.dp.toPx()
        val outerCorner = 24.dp.toPx()
        val innerCorner = 28.dp.toPx()
        val outerOffset = ShadowOffset.toPx() * outerScale
        val outerReach = ShadowBlur.toPx() * outerScale
        val innerOffset = ShadowOffset.toPx() * innerScale
        val innerReach = ShadowBlur.toPx() * innerScale
        val extension = (outerCorner + outerReach + outerOffset) * 2f
        val outerPatch = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
            ShadowPatchCache.patch(outerCorner, outerOffset, outerReach, NeumorphStyle.Raised, outerPaints) else null
        val innerPatch = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
            ShadowPatchCache.patch(innerCorner, innerOffset, innerReach, NeumorphStyle.Pressed, innerPaints) else null
        onDrawBehind {
            val layoutInfo = listState.layoutInfo
            val visible = layoutInfo.visibleItemsInfo
            // Item offsets use the padded content origin; the draw scope uses the viewport origin.
            val contentOrigin = -layoutInfo.viewportStartOffset.toFloat()
            val byKey = visible.associateBy { it.key }
            // Background drawing does not inherit LazyColumn's child clipping. Keep offscreen
            // extensions and their shadows inside the scroll viewport, above its fixed footer.
            clipRect {
            groups.forEachIndexed { index, keys ->
                if (keys.isEmpty()) return@forEachIndexed
                val members = visible.filter { it.key in groupKeys[index] }
                if (members.none { it.size > 0 }) return@forEachIndexed
                val header = byKey[keys.first()]
                val terminal = byKey[keys.last()]
                val gap = byKey["gap:" + keys.first().removePrefix("directory:")]
                val nextHeader = groups.getOrNull(index + 1)?.firstOrNull()?.let(byKey::get)
                val top = header?.let { it.offset + contentOrigin } ?: -extension
                val bottom = gap?.let { it.offset + contentOrigin }
                    ?: terminal?.let { it.offset + it.size + contentOrigin }
                    ?: nextHeader?.let { it.offset + contentOrigin - 14.dp.toPx() }
                    ?: (size.height + extension)
                val body = Size((size.width - horizontal * 2f).coerceAtLeast(0f), bottom - top)
                if (body.width <= 0f || body.height <= 0f) return@forEachIndexed
                translate(left = horizontal, top = top) {
                    if (outerPatch != null && body.width >= outerPatch.block * 2 && body.height >= outerPatch.block * 2)
                        drawShadowPatch(outerPatch, body)
                    else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        // Short collapsed cards may not fit the atlas corners; retain the same Gaussian
                        // highlight instead of switching to the narrower ring approximation.
                        drawOuterBlur(outerPaints.dark, body, 0f, 1f, outerOffset, outerCorner)
                        drawOuterBlur(outerPaints.light, body, 0f, -1f, outerOffset, outerCorner)
                    } else {
                        val shape = RoundedCornerShape(24.dp)
                        drawSoftShadow(shape, body, 0f, 1f, colors.darkShadow, outerOffset, outerReach, outerPaints.outerDarkAlphas)
                        drawSoftShadow(shape, body, 0f, -1f, colors.lightShadow, outerOffset, outerReach, outerPaints.outerLightAlphas)
                    }
                    drawRoundRect(colors.base, size = body, cornerRadius = CornerRadius(outerCorner, outerCorner))
                }
                if (keys.size < 2) return@forEachIndexed
                val firstContent = byKey[keys[1]]
                val trayTop = firstContent?.let { it.offset + contentOrigin }
                    ?: header?.let { it.offset + it.size + contentOrigin }
                    ?: -extension
                val trayBottom = bottom - gutter
                val tray = Size((body.width - gutter * 2f).coerceAtLeast(0f), trayBottom - trayTop)
                if (tray.width <= 0f || tray.height <= 0f) return@forEachIndexed
                val trayCorner = minOf(innerCorner, tray.width / 2f, tray.height / 2f)
                translate(left = horizontal + gutter, top = trayTop) {
                    drawRoundRect(colors.insetBase, size = tray, cornerRadius = CornerRadius(trayCorner, trayCorner))
                    if (innerPatch != null && tray.width >= innerPatch.block * 2 && tray.height >= innerPatch.block * 2)
                        drawShadowPatch(innerPatch, tray)
                    else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
                        drawInnerBlur(InnerBlurPaths(tray, innerOffset, trayCorner, innerPaints.maxBlurPx), innerPaints)
                    else {
                        val shape = RoundedCornerShape(trayCorner.toDp())
                        drawInnerShadow(shape, tray, colors.darkShadow, 1f, innerOffset, innerReach, innerPaints.innerDarkAlphas)
                        drawInnerShadow(shape, tray, colors.lightShadow, -1f, innerOffset, innerReach, innerPaints.innerLightAlphas)
                    }
                }
            }
            }
        }
    }
}

/** S02 / S19 identity recess only. Never reset the parent material or clip the foreground coin. */
@Composable
internal fun AgentIconRecess(modifier: Modifier = Modifier, shape: Shape = RemoteUi.ControlShape) {
    val colors = rememberNeumorphColors()
    val scale = 0.4f
    val paints = rememberShadowPaints(colors, scale)
    Box(modifier.clip(shape).background(colors.insetBase)
        .neumorphShadows(shape, NeumorphStyle.Pressed, colors, scale, paints))
}

/** PW07: the seam rides its own page rather than moving or measuring either neighbour. */
@Composable
internal fun Modifier.porcelainSeam(trailing: Boolean = false, reveal: DrawScope.() -> Float): Modifier {
    if (!cloudMotionEnabled()) return this
    val colors = rememberNeumorphColors()
    return drawWithCache {
        val span = CloudFeedback.edgeWidth.dp.toPx()
        val x = if (trailing) size.width else 0f
        val end = if (trailing) x + span else -span
        val shadow = Brush.horizontalGradient(listOf(colors.darkShadow, Color.Transparent), x, end)
        onDrawWithContent {
            drawContent()
            val alpha = reveal().coerceIn(0f, 1f)
            if (alpha > 0f) {
                drawRect(shadow, Offset(minOf(x, end), 0f), Size(span, size.height), alpha * 0.19f)
                drawRect(colors.lightShadow, Offset(if (trailing) x - density else x, 0f), Size(density, size.height), alpha * 0.56f)
            }
        }
    }
}

/** Always reserve this slot. The entire card toggles selection; the marker adds no second hit target. */
@Composable
internal fun OrbisSelectionIndicator(selected: Boolean, selecting: Boolean, distance: Int = 0) {
    val wait = if (selecting) distance.coerceIn(0, 4) * CloudFeedback.selectionStepMs else 0
    val visibility by animateFloatAsState(if (selecting) 1f else 0f,
        tween(InteractionMotion.duration(InteractionMotion.State), delayMillis = InteractionMotion.duration(wait)), label = "selectionMarker")
    val progress by animateFloatAsState(if (selected) 1f else 0f, tween(InteractionMotion.duration(InteractionMotion.State)), label = "selectionCheck")
    val accent = MaterialTheme.colorScheme.primary
    Box(
        Modifier.size(24.dp).alpha(visibility)
            .background(accent.copy(alpha = progress), CircleShape)
            .border(
                if (selected) 1.5.dp else OrbisIconLegibility.selectionStroke,
                if (selected) accent else LocalOrbisPalette.current.controlOutline,
                CircleShape,
            ),
        contentAlignment = Alignment.Center,
    ) {
        Icon(OrbisSymbols.Check, contentDescription = null,
            tint = MaterialTheme.colorScheme.onPrimary,
            modifier = Modifier.size(14.dp).alpha(progress))
    }
}

/** Native menu/sheet containers keep their layout and semantics while sharing our outer shadows. */
@Composable
internal fun Modifier.neumorphRaised(shape: Shape, shadowScale: Float = 0.65f): Modifier {
    if (LocalOrbisSurface.current != null) return this
    val colors = rememberNeumorphColors()
    val scale = orbisShadowScale(shadowScale)
    return neumorphShadows(shape, NeumorphStyle.Raised, colors, scale, rememberShadowPaints(colors, scale))
}

/** 小控件用更浅的柔影，避免相邻按钮的阴影连成一片。 */
internal fun orbisShadowScale(value: Float): Float = if (value <= 0.42f) 0.4f else if (value <= 0.8f) 0.65f else 1f
private fun compactShadowScale(size: Dp): Float = if (size <= 36.dp) 0.4f else 0.65f

/** 新拟物图标按钮（圆形凸起；[style] 传 Pressed 可做开关的「已按下」态）。 */
@Composable
fun NeumorphIconButton(
    onClick: () -> Unit,
    icon: ImageVector,
    contentDescription: String?,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    shape: Shape = CircleShape,
    /** **可见**圆钮的直径。柔影画在它外面的留白里，不占这个直径。 */
    size: Dp = RemoteUi.IconButtonSize,
    /** 图标染色；null = onSurface。 */
    tint: Color? = null,
    style: NeumorphStyle = NeumorphStyle.Raised,
    /** A 36dp disc in a 48dp target already leaves 6dp beside a card; use no extra row spacing. */
    compact: Boolean = false,
    minTouchWidth: Dp = RemoteUi.TouchTarget,
    menuMorph: Boolean? = null,
    backMorph: Boolean? = null,
    copyFeedback: Boolean? = null,
) {
    val active = enabled && LocalMotionActionsEnabled.current
    var activation by remember { mutableIntStateOf(0) }
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    Box(
        modifier
            .sizeIn(minWidth = minTouchWidth, minHeight = RemoteUi.TouchTarget)
            .clickable(
                interactionSource = interactionSource,
                indication = null,
                enabled = active,
                role = Role.Button,
                onClick = { activation++; onClick() },
            ),
        contentAlignment = Alignment.Center,
    ) {
        NeumorphSurface(
            modifier = Modifier.size(if (compact) 36.dp else size),
            shape = shape,
            style = if (pressed && active) NeumorphStyle.Pressed else style,
            shadowScale = if (compact) 0.4f else compactShadowScale(size),
            interactionSource = interactionSource,
            enabled = active,
        ) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                OrbisMotionIcon(
                    icon,
                    description = contentDescription,
                    tint = if (active) tint ?: MaterialTheme.colorScheme.onSurfaceVariant else LocalOrbisPalette.current.faint,
                    size = if (compact) 18.dp else RemoteUi.IconSize,
                    activation = activation, menuMorph = menuMorph, backMorph = backMorph, pressed = pressed && active,
                    enabled = active, copyFeedback = copyFeedback,
                )
            }
        }
    }
}

/** Full-width action control with the same raised language as icon buttons. */
@Composable
fun NeumorphActionButton(
    onClick: () -> Unit,
    text: String,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    style: NeumorphStyle = NeumorphStyle.Raised,
) {
    var activation by remember { mutableIntStateOf(0) }
    val modalCommit = LocalModalCommit.current
    val contentColor = if (enabled) {
        MaterialTheme.colorScheme.primary
    } else {
        LocalOrbisPalette.current.faint
    }
    NeumorphSurface(
        modifier = modifier.heightIn(min = RemoteUi.FieldHeight),
        shape = RemoteUi.ControlShape,
        style = style,
        shadowScale = 0.7f,
        onClick = { activation++; if (modalCommit != null) modalCommit(onClick) else onClick() },
        enabled = enabled,
    ) {
        Box(contentAlignment = Alignment.Center) {
            Row(
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center,
            ) {
                icon?.let {
                    OrbisMotionIcon(it, description = null, tint = contentColor, size = RemoteUi.IconSize, activation = activation, modifier = Modifier.orbisIconBaseline(MaterialTheme.typography.labelLarge.fontSize))
                    Spacer(Modifier.width(8.dp))
                }
                Text(
                    text,
                    modifier = Modifier.actionGlyphMotion(LocalGlyphActivation.current),
                    color = contentColor,
                    style = MaterialTheme.typography.labelLarge,
                )
            }
        }
    }
}

/**
 * 新拟物输入框配色：凹槽同色；触摸焦点柔光与键盘外环由共享修饰器绘制。
 * 配合 [neumorphInsetOverlay]（内阴影）使用（shape 建议传 RoundedCornerShape(16.dp)）。
 */
@Composable
fun neumorphFieldColors(): androidx.compose.material3.TextFieldColors {
    val parent = LocalOrbisSurface.current
    val colors = rememberNeumorphColors()
    val fill = parent?.let { colors.layer(nestedSurfaceLayer(it.layer, true)) } ?: colors.insetBase
    return OutlinedTextFieldDefaults.colors(
        focusedContainerColor = fill,
        unfocusedContainerColor = fill,
        disabledContainerColor = fill,
        errorContainerColor = fill,
        focusedBorderColor = Color.Transparent,
        unfocusedBorderColor = Color.Transparent,
        disabledBorderColor = Color.Transparent,
        errorBorderColor = Color.Transparent,
        focusedTextColor = MaterialTheme.colorScheme.onSurface,
        unfocusedTextColor = MaterialTheme.colorScheme.onSurface,
    )
}

/**
 * 给「平铺凹陷面」叠一对内阴影（在内容**之上**绘制，本体即整个节点）。
 * 用于不便换成 [NeumorphSurface] 的场合，例如 OutlinedTextField（它的容器由
 * TextField 自己绘制，外面套底座会套娃）：容器色由 [neumorphFieldColors] 给出，
 * 这里只补 S6 要求的内阴影造型。shape 须与容器的 shape 一致。
 */
@Composable
fun Modifier.neumorphInsetOverlay(shape: Shape): Modifier {
    val colors = rememberNeumorphColors()
    val paints = rememberShadowPaints(colors, 0.65f)
    return then(remember(shape, colors, paints) {
        Modifier.drawWithCache {
            val bodySize = size
            val offsetPx = ShadowOffset.toPx() * 0.65f
            val reachPx = ShadowBlur.toPx() * 0.65f
            val corner = shapeCornerPx(shape, bodySize, this)
            val patch = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                ShadowPatchCache.patch(corner, offsetPx, reachPx, NeumorphStyle.Pressed, paints)
            } else null
            val paths = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                InnerBlurPaths(bodySize, offsetPx, corner, paints.maxBlurPx)
            } else null
            onDrawWithContent {
                drawContent()
                if (bodySize.width <= 0f || bodySize.height <= 0f) return@onDrawWithContent
                if (patch != null && bodySize.width >= patch.block * 2 && bodySize.height >= patch.block * 2) {
                    drawShadowPatch(patch, bodySize)
                } else if (paths != null) {
                    drawInnerBlur(paths, paints)
                } else {
                    drawInnerShadow(shape, bodySize, colors.darkShadow, 1f, offsetPx, reachPx, paints.innerDarkAlphas)
                    drawInnerShadow(shape, bodySize, colors.lightShadow, -1f, offsetPx, reachPx, paints.innerLightAlphas)
                }
            }
        }
    })
}

/**
 * 新拟物文字按钮：最小触控高度 48dp，文字放大时随内容增高。
 * [danger] = 破坏性操作（删除/取消配对），文字用 error 色。
 */
@Composable
fun NeumorphTextButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    danger: Boolean = false,
    filled: Boolean = false,
    icon: ImageVector? = null,
    maxLines: Int = 1,
    copyFeedback: Boolean? = null,
    /** Staged edits stay in their sheet; only a final action uses its exit callback. */
    dismissOnClick: Boolean = true,
) {
    val active = enabled && LocalMotionActionsEnabled.current
    var activation by remember { mutableIntStateOf(0) }
    val modalCommit = LocalModalCommit.current
    val contentColor = when {
        !enabled -> LocalOrbisPalette.current.faint
        danger -> MaterialTheme.colorScheme.error
        filled -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurface
    }
    NeumorphSurface(
        modifier = modifier.heightIn(min = RemoteUi.TouchTarget),
        shape = RemoteUi.ControlShape,
        shadowScale = 0.5f,
        onClick = { activation++; if (dismissOnClick && modalCommit != null) modalCommit(onClick) else onClick() },
        enabled = active,
    ) {
        Row(
            Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
        ) {
            icon?.let {
                OrbisMotionIcon(it, description = null, tint = contentColor, size = 18.dp, activation = activation,
                    modifier = Modifier.orbisIconBaseline(MaterialTheme.typography.labelLarge.fontSize),
                    copyFeedback = copyFeedback)
                Spacer(Modifier.width(8.dp))
            }
            Text(text, modifier = Modifier.actionGlyphMotion(LocalGlyphActivation.current), color = contentColor, style = MaterialTheme.typography.labelLarge,
                maxLines = maxLines, overflow = TextOverflow.Ellipsis)
        }
    }
}

/**
 * 新拟物 Checkbox：24dp 方块、48dp 触控区；勾选 = 凹陷 + 主色对勾
 * （「按进底板固定」的隐喻，与 AgentChoice 的选中语言一致）。
 */
@Composable
fun NeumorphCheckbox(
    checked: Boolean,
    onCheckedChange: ((Boolean) -> Unit)?,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val interaction = remember { MutableInteractionSource() }
    val checkProgress by animateFloatAsState(if (checked) 1f else 0f, OrbisMotion.pop(), label = "check")
    val checkColor = if (enabled) MaterialTheme.colorScheme.primary else LocalOrbisPalette.current.faint
    Box(
        modifier.size(RemoteUi.TouchTarget).then(
            if (onCheckedChange != null) Modifier.toggleable(
                value = checked,
                enabled = enabled,
                role = Role.Checkbox,
                interactionSource = interaction,
                indication = null,
                onValueChange = onCheckedChange,
            ) else Modifier,
        ),
        contentAlignment = Alignment.Center,
    ) {
        NeumorphSurface(
            modifier = Modifier.size(24.dp),
            interactionSource = interaction,
            enabled = enabled,
            shape = RoundedCornerShape(8.dp),
            style = if (checked) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = 0.42f,
        ) {
            if (checkProgress > 0f) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Icon(
                        OrbisSymbols.Check,
                        contentDescription = null,
                        tint = checkColor,
                        modifier = Modifier.size(16.dp).graphicsLayer {
                            alpha = checkProgress.coerceIn(0f, 1f)
                            scaleX = checkProgress.coerceAtLeast(0f)
                            scaleY = checkProgress.coerceAtLeast(0f)
                        },
                    )
                }
            }
        }
    }
}

/**
 * 全端统一机械门栓胶囊开关（ADR-0109，基准实现：Host AgentLatch.qml）：
 * - 轨道：60×30 凹陷全圆角胶囊（radius 15，inset shadowScale 0.4，内边距 3dp）；禁用去影留 1dp hairline 描边。
 * - 靶环：右侧开启圆心 20dp 空心圆环（关态 1dp hairline，开态 1.5dp tint）。
 * - 滑块：24dp 圆形凸起滑块（22dp surfaceBase 面板 + 1dp hairline + 左上高光/右下暗影浮雕，按下反转）+ 6dp 中心指示点。
 * - 动效：260ms OutCubic 水平滑动（x: 3dp ↔ 33dp），外部命中热区 ≥ 60×48dp。
 */
@Composable
fun NeumorphSwitch(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = MaterialTheme.colorScheme.primary,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val colors = rememberNeumorphColors()
    val hairline = MaterialTheme.colorScheme.outlineVariant
    val thumbOffset by animateDpAsState(
        targetValue = if (checked) 33.dp else 3.dp,
        animationSpec = tween(
            durationMillis = InteractionMotion.duration(260),
            easing = androidx.compose.animation.core.CubicBezierEasing(0.33f, 1f, 0.68f, 1f),
        ),
        label = "latch-switch-thumb",
    )
    val travel = ((thumbOffset.value - 3f) / 30f).coerceIn(0f, 1f)
    val ink = if (enabled) cloudEase(travel) else 0f
    val dotColor = androidx.compose.ui.graphics.lerp(LocalOrbisPalette.current.faint, tint, ink)
    val socketColor = androidx.compose.ui.graphics.lerp(hairline, tint, ink)
    val socketWidth = (1f + 0.5f * ink).dp
    val onOffDescription = if (checked) L10n.tr("开") else L10n.tr("关")
    val down = pressed && enabled
    val relief = (2f + 1.6f * travel * (1f - travel)).dp
    val highlightShift = if (down) relief else -relief
    val shadeShift = -highlightShift
    Box(
        modifier
            .sizeIn(minWidth = 60.dp, minHeight = RemoteUi.TouchTarget)
            .orbisKeyboardFocus()
            .semantics { stateDescription = onOffDescription }
            .toggleable(
                value = checked,
                enabled = enabled,
                role = Role.Switch,
                interactionSource = interaction,
                indication = null,
                onValueChange = onCheckedChange,
            ),
        contentAlignment = Alignment.Center,
    ) {
        NeumorphSurface(
            modifier = Modifier.size(width = 60.dp, height = 30.dp),
            shape = CircleShape,
            style = NeumorphStyle.Pressed,
            shadowScale = 0.4f,
            enabled = enabled,
            contentPadding = 0.dp,
        ) {
            Box(Modifier.fillMaxSize()) {
                // 右侧靶环（20dp，居中于开启态圆心：距右边缘 3 + (24 - 20) / 2 = 5dp）
                Box(
                    Modifier
                        .align(Alignment.CenterEnd)
                        .padding(end = 5.dp)
                        .size(20.dp)
                        .border(socketWidth, socketColor, CircleShape),
                )
                // 圆形凸起滑块（24dp 外框、22dp 面板 + 方向浮雕 + 6dp 中心指示点）
                Box(
                    Modifier
                        .align(Alignment.CenterStart)
                        .offset(x = thumbOffset)
                        .size(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        Modifier
                            .offset(x = highlightShift, y = highlightShift)
                            .size(22.dp)
                            .background(colors.lightShadow.copy(alpha = if (enabled) 0.9f else 0.5f), CircleShape),
                    )
                    Box(
                        Modifier
                            .offset(x = shadeShift, y = shadeShift)
                            .size(22.dp)
                            .background(colors.darkShadow.copy(alpha = if (enabled) 0.78f else 0.42f), CircleShape),
                    )
                    Box(
                        Modifier
                            .size(22.dp)
                            .background(colors.base, CircleShape)
                            .border(1.dp, hairline, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(Modifier.size(6.dp).background(dotColor, CircleShape))
                    }
                }
            }
        }
    }
}

/**
 * VITALITY-01: 0.85dp 135° glazed porcelain micro-bevel drawn strictly inside the clipped face so
 * outer background pixels stay mathematically untouched while raised cards gain crisp porcelain edges.
 */
@Composable
private fun Modifier.glazedSpecularRim(
    shape: Shape,
    lightColor: Color,
    darkColor: Color,
    opacity: () -> Float,
): Modifier {
    val currentOpacity = rememberUpdatedState(opacity)
    return then(remember(shape, lightColor, darkColor) {
        Modifier.drawWithCache {
            val strokePx = 0.85.dp.toPx()
            val half = strokePx / 2f
            val corner = (shapeCornerPx(shape, size, this) - half).coerceAtLeast(0f)
            val brush = Brush.linearGradient(
                0f to lightColor.copy(alpha = OrbisVitalityTokens.SpecularRimAlpha * 0.55f),
                0.48f to Color.Transparent,
                1f to darkColor.copy(alpha = 0.16f),
                start = Offset.Zero,
                end = Offset(size.width.coerceAtLeast(1f), size.height.coerceAtLeast(1f)),
            )
            onDrawWithContent {
                drawContent()
                val alpha = currentOpacity.value().coerceIn(0f, 1f)
                if (alpha <= 0.01f || size.width <= strokePx * 2f || size.height <= strokePx * 2f) return@onDrawWithContent
                drawRoundRect(
                    brush = brush,
                    topLeft = Offset(half, half),
                    size = Size(size.width - strokePx, size.height - strokePx),
                    cornerRadius = CornerRadius(corner, corner),
                    alpha = alpha,
                    style = Stroke(width = strokePx),
                )
            }
        }
    })
}

/**
 * VITALITY-05: Semi-translucent frosted jade floater exclusively for transient F3/F4 banners and
 * anchored popovers/menus. Never used on primary reading cards or full sheets.
 */
@Composable
internal fun OrbisFrostedFloaterSurface(
    modifier: Modifier = Modifier,
    shape: Shape = RemoteUi.CardShape,
    shadowScale: Float = 0.65f,
    contentPadding: Dp = 0.dp,
    contentInset: Dp = contentPadding,
    content: @Composable () -> Unit,
) {
    val colors = rememberNeumorphColors()
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    val effectiveScale = orbisShadowScale(shadowScale)
    val exterior = remember(colors, dark) {
        colors.copy(
            darkShadow = colors.scrim,
            darkShadowOpacity = if (dark) 0.46f else 0.22f,
            lightShadowOpacity = 0f,
            lightShadowBlurScale = 1f,
        )
    }
    val exteriorPaints = rememberShadowPaints(exterior, effectiveScale)
    val fillAlpha = if (dark) OrbisVitalityTokens.FrostedDarkAlpha else OrbisVitalityTokens.FrostedLightAlpha
    val fill = colors.top.copy(alpha = fillAlpha)
    val corner = (shape as? RoundedCornerShape)?.topStart?.let { cs ->
        with(LocalDensity.current) { cs.toPx(Size(1000f, 1000f), this).toDp() }
    }
    Box(
        modifier.neumorphShadows(shape, NeumorphStyle.Raised, exterior, effectiveScale, exteriorPaints, exteriorClipOut = true),
        propagateMinConstraints = true,
    ) {
        Box(
            Modifier
                .clip(shape)
                .background(fill)
                .drawWithCache {
                    val strokePx = 1.dp.toPx()
                    val half = strokePx / 2f
                    val c = (shapeCornerPx(shape, size, this) - half).coerceAtLeast(0f)
                    val rimBrush = Brush.linearGradient(
                        0f to colors.lightShadow.copy(alpha = if (dark) 0.46f else 0.68f),
                        0.5f to palette.hairline.copy(alpha = 0.42f),
                        1f to colors.darkShadow.copy(alpha = 0.28f),
                        start = Offset.Zero,
                        end = Offset(size.width.coerceAtLeast(1f), size.height.coerceAtLeast(1f)),
                    )
                    onDrawWithContent {
                        drawContent()
                        if (size.width > strokePx * 2f && size.height > strokePx * 2f) {
                            drawRoundRect(
                                brush = rimBrush,
                                topLeft = Offset(half, half),
                                size = Size(size.width - strokePx, size.height - strokePx),
                                cornerRadius = CornerRadius(c, c),
                                style = Stroke(width = strokePx),
                            )
                        }
                    }
                },
            propagateMinConstraints = true,
        ) {
            CompositionLocalProvider(
                LocalContentColor provides MaterialTheme.colorScheme.onSurface,
                LocalOrbisSurface provides OrbisSurfaceContext(
                    layer = 2,
                    depth = 1,
                    innerRadius = corner?.let { (it - contentInset).coerceAtLeast(0.dp) },
                ),
            ) {
                Box(Modifier.padding(contentPadding), propagateMinConstraints = true) { content() }
            }
        }
    }
}

internal enum class ChatInk { Quiet, Tool, Waiting }
internal val LocalChatInk = androidx.compose.runtime.compositionLocalOf { ChatInk.Quiet }
internal fun chatInk(running: Boolean, approval: Boolean, streaming: Boolean, tool: Boolean, recording: Boolean) = when {
    !running || approval || streaming || recording -> ChatInk.Quiet
    tool -> ChatInk.Tool
    else -> ChatInk.Waiting
}

/**
 * VITALITY-03: Bottom-lip grazing highlight and one-way cloud flow inside active recessed wells
 * (running tool trace, active composer, voice capture). Strictly clipped inside the well perimeter;
 * zero animation when inactive.
 */
@Composable
internal fun Modifier.orbisAgentAuraWell(
    active: Boolean,
    tint: Color = MaterialTheme.colorScheme.primary,
    shape: Shape = RoundedCornerShape(14.dp),
    voiceLevel: Float = 0f,
    voice: Boolean = false,
    focused: Boolean = false,
): Modifier {
    val cloudStyle = LocalCloudStyle.current
    val motion = cloudMotionEnabled() && cloudStyle.animated
    val dark = LocalOrbisDarkTheme.current
    val opacity = animateFloatAsState(if (active) 1f else 0f,
        tween(if (motion) CloudFeedback.handoffMs else 0), label = "ink-handoff")
    val wake = rememberCloudBeat(if (!active && !voice && motion) focused else null, CloudArtwork.glazeWakeMs)
    // Only cross composition on the visible/hidden boundary; draw phase reads fade/wake frames.
    val visible by remember(active, opacity, wake) {
        androidx.compose.runtime.derivedStateOf { active || opacity.value > 0f || (wake != null && wake.value < 1f) }
    }
    if (!visible) return this
    // Share a single 30fps clock (48s = lcm(16s river, 12s sheen, 4.8s bottom-lip glaze)).
    val sharedClock = if (motion && !voice && (active || opacity.value > 0f)) rememberCloudWind(period = 48f, fps = 30f, speed = cloudStyle.speed) else null
    val river = rememberCloudRiver(flowing = !voice && (active || opacity.value > 0f), sharedTime = sharedClock)
    val voiceRiver = if (voice) rememberVoiceCloudRiver() else null
    val voiceEnvelope = remember(voice) { if (voice) VoiceCloudEnvelope() else null }
    val latestVoiceLevel = androidx.compose.runtime.rememberUpdatedState(voiceLevel)
    val latestSpeed = androidx.compose.runtime.rememberUpdatedState(cloudStyle.speed)
    val voiceTick = remember(voice) { androidx.compose.runtime.mutableLongStateOf(0L) }
    androidx.compose.runtime.LaunchedEffect(voice, active, motion) {
        if (!voice || !active || !motion) {
            voiceEnvelope?.reset()
            return@LaunchedEffect
        }
        var lastNs = 0L
        var lastPublishNs = 0L
        while (true) {
            androidx.compose.runtime.withFrameNanos { nowNs ->
                if (lastNs == 0L) {
                    lastNs = nowNs
                    lastPublishNs = nowNs
                    voiceEnvelope?.step(latestVoiceLevel.value, 1f / 30f, latestSpeed.value)
                    voiceTick.longValue = nowNs
                    return@withFrameNanos
                }
                if (nowNs - lastPublishNs >= 32_000_000L) {
                    val dt = ((nowNs - lastNs) / 1_000_000_000.0).toFloat()
                    lastNs = nowNs
                    lastPublishNs = nowNs
                    voiceEnvelope?.step(latestVoiceLevel.value, dt, latestSpeed.value)
                    voiceTick.longValue = nowNs
                }
            }
        }
    }
    val baseTintAlpha = OrbisVitalityTokens.AuraInnerTintAlpha
    val showsRiver = cloudStyle.showsForeground
    val riverGain = minOf(1.35f, cloudStyle.foregroundOpacity / 0.62f)
    return drawWithCache {
        val corner = shapeCornerPx(shape, size, this)
        val bodyPath = Path().apply {
            addRoundRect(RoundRect(0f, 0f, size.width, size.height, CornerRadius(corner, corner)))
        }
        val ringStroke = 1.4.dp.toPx()
        val innerCorner = (corner - ringStroke).coerceAtLeast(0f)
        val innerPath = Path().apply {
            if (size.width > ringStroke * 2f && size.height > ringStroke * 2f) {
                addRoundRect(
                    RoundRect(
                        ringStroke, ringStroke,
                        size.width - ringStroke, size.height - ringStroke,
                        CornerRadius(innerCorner, innerCorner),
                    )
                )
            }
        }
        val rimMaskPath = Path().apply {
            op(bodyPath, innerPath, PathOperation.Difference)
        }
        val tintHeight = minOf(size.height * 0.55f, maxOf(16.dp.toPx(), corner * 0.95f))
        val tintTop = (size.height - tintHeight).coerceAtLeast(0f)
        val bottomTintBrush = Brush.verticalGradient(
            0f to Color.Transparent,
            1f to tint,
            startY = tintTop,
            endY = size.height,
        )
        val rx = maxOf(48.dp.toPx(), size.width * 0.34f)
        val ry = maxOf(14.dp.toPx(), minOf(size.height * 0.62f, corner * 1.15f + 6.dp.toPx()))
        val peak = if (dark) CloudCards.color(CloudDye.Glint, cloudStyle.ink, dark = true).copy(alpha = 0.76f) else Color.White.copy(alpha = 0.88f)
        val glazeBrush = Brush.radialGradient(
            0f to peak,
            0.42f to tint.copy(alpha = if (dark) 0.52f else 0.46f),
            0.75f to tint.copy(alpha = if (dark) 0.16f else 0.14f),
            1f to Color.Transparent,
            center = Offset.Zero,
            radius = rx,
        )
        val glazePeriod = CloudArtwork.glazeDuration
        onDrawWithContent {
            drawContent()
            if (size.width <= ringStroke * 2f || size.height <= ringStroke * 2f) return@onDrawWithContent
            val alpha = opacity.value
            val wakeP = wake?.value ?: 1f
            if (alpha > 0f) {
                // Read voiceTick strictly inside draw phase to keep voice updates out of composition.
                if (voice && motion) voiceTick.longValue
                val env = if (voice && motion) voiceEnvelope else null
                val rawTime = sharedClock?.value ?: 0f
                val glazeRawU = if (env != null) env.glazeTravel else ((rawTime % glazePeriod) / glazePeriod).let { if (it < 0f) it + 1f else it }
                val glazeU = when {
                    !motion -> 0.5f
                    env != null -> env.glazeTravel
                    else -> PorcelainMotion.glazeProgress(glazeRawU)
                }
                val glazeAlpha = alpha * when {
                    !motion -> 0.42f
                    env != null -> PorcelainMotion.glazeFade(env.glazeTravel) * (0.22f + 0.62f * env.energy)
                    else -> PorcelainMotion.glazeFade(glazeRawU) * 0.82f
                }
                val bottomTintAlpha = alpha * when {
                    env != null -> 0.10f + 0.16f * env.energy
                    !motion -> baseTintAlpha * 0.85f
                    else -> baseTintAlpha * (0.68f + 0.32f * (0.5f + 0.5f * kotlin.math.sin((rawTime * Math.PI * 2.0 / 4.2).toFloat())))
                }
                clipPath(bodyPath) {
                    if (showsRiver) {
                        if (voice && voiceRiver != null && voiceEnvelope != null) {
                            val voiceGain = if (motion) 0.55f + 0.45f * voiceEnvelope.energy else 0.42f + 0.58f * latestVoiceLevel.value.coerceIn(0f, 1f)
                            voiceRiver(voiceEnvelope, alpha * voiceGain * riverGain, motion)
                        } else {
                            river(alpha * riverGain)
                        }
                    }
                    if (bottomTintAlpha > 0.002f) {
                        drawRect(
                            brush = bottomTintBrush,
                            topLeft = Offset(0f, tintTop),
                            size = Size(size.width, size.height - tintTop),
                            alpha = bottomTintAlpha,
                        )
                    }
                    if (glazeAlpha > 0.002f) {
                        val cx = (-0.30f + 1.60f * glazeU) * size.width
                        clipPath(rimMaskPath) {
                            withTransform({
                                translate(cx, size.height)
                                scale(1f, ry / rx, Offset.Zero)
                            }) {
                                drawCircle(glazeBrush, radius = rx, center = Offset.Zero, alpha = glazeAlpha)
                            }
                        }
                    }
                }
            } else if (wakeP < 1f) {
                val glazeAlpha = PorcelainMotion.glazeFade(wakeP) * 0.74f
                if (glazeAlpha > 0.002f) {
                    val cx = (-0.30f + 1.60f * PorcelainMotion.glazeProgress(wakeP)) * size.width
                    clipPath(rimMaskPath) {
                        withTransform({
                            translate(cx, size.height)
                            scale(1f, ry / rx, Offset.Zero)
                        }) {
                            drawCircle(glazeBrush, radius = rx, center = Offset.Zero, alpha = glazeAlpha)
                        }
                    }
                }
            }
        }
    }
}

/**
 * VITALITY-04: 18ms piano-ripple micro-stagger (capped at 6 items / 90ms) purely in graphicsLayer
 * so layout coordinates and scroll anchors never shift.
 */
@Composable
internal fun Modifier.orbisMicroStagger(
    index: Int,
    enabled: Boolean = true,
): Modifier {
    val motionEnabled = enabled && ValueAnimator.areAnimatorsEnabled()
    if (!motionEnabled) return this
    val progress = remember { Animatable(0f) }
    LaunchedEffect(index) {
        val waitMs = OrbisVitalityTokens.staggerDelayMillis(index, true)
        if (waitMs > 0L) kotlinx.coroutines.delay(waitMs)
        progress.animateTo(1f, tween(InteractionMotion.State, easing = InteractionMotion.GlyphEase))
    }
    return graphicsLayer {
        val p = progress.value
        alpha = p.coerceIn(0f, 1f)
        translationY = (1f - p) * 3.dp.toPx()
    }
}

private object OrbisCeramicGrainBrush {
    val brush: ShaderBrush by lazy {
        val side = 64
        val pixels = IntArray(side * side)
        var seed = 0x51F15EEDu
        for (i in pixels.indices) {
            seed = seed * 1664525u + 1013904223u
            val lum = ((seed shr 24) and 0xFFu).toInt()
            val v = if (lum > 128) 255 else 0
            val a = (kotlin.math.abs(lum - 128) * 2).coerceIn(0, 255)
            pixels[i] = (a shl 24) or (v shl 16) or (v shl 8) or v
        }
        val bitmap = Bitmap.createBitmap(pixels, side, side, Bitmap.Config.ARGB_8888)
        ShaderBrush(BitmapShader(bitmap, Shader.TileMode.REPEAT, Shader.TileMode.REPEAT))
    }
}

/**
 * VITALITY-05: Static 64x64 tiled monochrome ceramic grain overlay (zero frame loop, zero touch
 * interception, zero per-frame allocation).
 */
internal fun Modifier.orbisCeramicGrainOverlay(dark: Boolean): Modifier = drawWithContent {
    drawContent()
    val alpha = if (dark) OrbisVitalityTokens.CeramicGrainDarkAlpha else OrbisVitalityTokens.CeramicGrainLightAlpha
    drawRect(brush = OrbisCeramicGrainBrush.brush, alpha = alpha)
}

package com.orbising.orbis

import android.app.Notification
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BlurMaskFilter
import android.graphics.Canvas as AndroidCanvas
import android.graphics.LinearGradient
import android.graphics.Paint as AndroidPaint
import android.graphics.PorterDuff
import android.graphics.PorterDuffColorFilter
import android.graphics.RectF
import android.graphics.Shader
import android.os.Build
import android.view.View
import android.widget.RemoteViews
import androidx.annotation.DrawableRes
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Canvas as ComposeCanvas
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.core.content.ContextCompat
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

internal enum class PorcelainNotificationKind {
    Running,
    Attention,
    Completed,
    Desktop,
}

internal data class PorcelainNotificationSpec(
    val sourceLabel: String,
    val badgeLabel: String,
    val title: String,
    val body: String,
    val timeLabel: String? = null,
    val kind: PorcelainNotificationKind,
    @DrawableRes val iconRes: Int = R.drawable.ic_stat_orbis,
    val tintIcon: Boolean = true,
    val iconTintArgbOverride: Int? = null,
    val showLeadingMedallion: Boolean = false,
)

/**
 * Renders Orbis Tactile Porcelain (ADR-0125) & Cloud Rhythm (ADR-0138) surfaces into bounded,
 * slot-matched RemoteViews bitmaps so system notifications, heads-up banners, and Android Live
 * Activity ongoing cards mirror the user's Mist/Sage material and Cloud Style cleanly inside
 * Android 12-16 SystemUI notification wrappers.
 */
internal object PorcelainNotificationRenderer {
    private data class PlateKey(
        val widthDp: Int,
        val heightDp: Int,
        val expanded: Boolean,
        val scaleTenths: Int,
        val dark: Boolean,
        val material: OrbisMaterial,
        val cloudStyle: CloudStyleSettings,
        val kind: PorcelainNotificationKind,
    )

    private data class MedallionKey(
        val boxDp: Int,
        val discDp: Int,
        val scaleTenths: Int,
        val dark: Boolean,
        val material: OrbisMaterial,
        val iconRes: Int,
        val tintArgb: Int,
        val tintIcon: Boolean,
    )

    private data class PrintsKey(
        val scaleTenths: Int,
        val dark: Boolean,
        val palette: CloudPalette,
        val finish: CloudFinish,
    )

    private val cacheLock = Any()
    private val plateCache = LinkedHashMap<PlateKey, Bitmap>(16, 0.75f, true)
    private val medallionCache = LinkedHashMap<MedallionKey, Bitmap>(24, 0.75f, true)
    private val printsCache = LinkedHashMap<PrintsKey, Pair<CloudPrints, CloudOrnamentPrints>>(8, 0.75f, true)

    fun resolveAgentMedallionIcon(
        agentKind: String?,
        dark: Boolean,
    ): Triple<Int, Boolean, Int?> {
        val brand = knownAgentBrand(agentKind) ?: return Triple(R.drawable.ic_stat_orbis, true, null)
        val iconRes = if (dark) brand.darkIcon else brand.icon
        return when (brand) {
            AgentBrand.Kimi,
            AgentBrand.OpenCode,
            AgentBrand.Pi,
            AgentBrand.Claude,
            AgentBrand.OpenClaw -> Triple(iconRes, false, null)
            else -> {
                val argb = if (dark) {
                    AgentCatalog.brandDarkArgb(brand.key).toInt()
                } else {
                    AgentCatalog.brandLightArgb(brand.key).toInt()
                }
                Triple(iconRes, true, argb)
            }
        }
    }

    /**
     * Android 12-16 SystemUI paints the outer notification wrapper card (left app icon + right
     * expand chevron) strictly using the OS night-mode configuration. Matching light/dark polarity
     * to SystemUI while preserving the user's Mist/Sage material and Cloud Style prevents dark
     * inner stickers on white OS cards (or bright white inner stickers in dark OS night shade).
     */
    fun resolveDark(context: Context): Boolean {
        AppAppearance.configure(context)
        AppCloudStyle.configure(context)
        val nightBits = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        return nightBits == Configuration.UI_MODE_NIGHT_YES
    }

    internal fun formatCollapsedMeta(spec: PorcelainNotificationSpec): String {
        val badge = spec.badgeLabel.trim()
        val source = spec.sourceLabel.trim()
        return when {
            badge.isEmpty() -> source
            source.isEmpty() || source.equals(badge, ignoreCase = true) -> badge
            else -> "$badge · $source"
        }
    }

    internal fun formatCollapsedPrimary(spec: PorcelainNotificationSpec): String {
        val cleanTitle = spec.title.trim()
        val firstBodyLine = spec.body.lineSequence().firstOrNull()?.trim().orEmpty()
        val redundantBody = firstBodyLine.isEmpty() ||
            firstBodyLine.equals(cleanTitle, ignoreCase = true) ||
            firstBodyLine.equals(spec.sourceLabel.trim(), ignoreCase = true) ||
            firstBodyLine.equals(spec.badgeLabel.trim(), ignoreCase = true)
        return when {
            cleanTitle.isEmpty() -> firstBodyLine.ifEmpty { spec.sourceLabel.trim() }
            !redundantBody && cleanTitle.length <= 10 -> "$cleanTitle · $firstBodyLine"
            else -> cleanTitle
        }
    }

    fun applyToBuilder(
        context: Context,
        builder: Notification.Builder,
        spec: PorcelainNotificationSpec,
    ): Boolean {
        val views = runCatching { buildRemoteViewsPair(context, spec) }.getOrNull() ?: return false
        val (collapsed, expanded) = views
        builder.setColor(statusAccentColor(resolveDark(context), spec.kind).toArgb())
        builder.setCustomContentView(collapsed)
        builder.setCustomBigContentView(expanded)
        builder.setCustomHeadsUpContentView(collapsed)
        return true
    }

    internal fun buildRemoteViewsPair(
        context: Context,
        spec: PorcelainNotificationSpec,
    ): Pair<RemoteViews, RemoteViews>? {
        val metrics = context.resources?.displayMetrics ?: return null
        val rawDensity = metrics.density.takeIf { it > 0f } ?: return null
        val renderScale = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            rawDensity.coerceIn(1.5f, 2.5f)
        } else {
            rawDensity.coerceIn(1.25f, 1.65f)
        }
        val screenWidthDp = metrics.widthPixels / rawDensity
        val collapsedWidthDp = (screenWidthDp - 108f).roundToInt().coerceIn(188, 340)
        val expandedWidthDp = (screenWidthDp - 56f).roundToInt().coerceIn(236, 392)
        val dark = resolveDark(context)
        val material = AppAppearance.material
        val cloudStyle = AppCloudStyle.style
        val palette = orbisPalette(dark, material)
        val badgeColor = statusAccentColor(dark, spec.kind, palette, cloudStyle)
        val iconTint = if (spec.tintIcon) {
            spec.iconTintArgbOverride ?: when (spec.kind) {
                PorcelainNotificationKind.Attention -> palette.warning.toArgb()
                PorcelainNotificationKind.Completed -> palette.success.toArgb()
                else -> palette.accent.toArgb()
            }
        } else 0
        val pillBgRes = if (dark) R.drawable.notif_recessed_pill_dark else R.drawable.notif_recessed_pill_light

        val collapsedPlate = getOrRenderPlate(
            widthDp = collapsedWidthDp,
            heightDp = 52,
            expanded = false,
            scale = renderScale,
            dark = dark,
            material = material,
            cloudStyle = cloudStyle,
            kind = spec.kind,
        ) ?: return null

        val expandedPlate = getOrRenderPlate(
            widthDp = expandedWidthDp,
            heightDp = 114,
            expanded = true,
            scale = renderScale,
            dark = dark,
            material = material,
            cloudStyle = cloudStyle,
            kind = spec.kind,
        ) ?: return null

        val collapsedMedallion = if (spec.showLeadingMedallion) {
            getOrRenderMedallion(
                context = context,
                boxDp = 30,
                discDp = 24,
                scale = renderScale,
                dark = dark,
                material = material,
                iconRes = spec.iconRes,
                tintArgb = iconTint,
                tintIcon = spec.tintIcon,
            )
        } else null

        val headerJewel = getOrRenderStatusDot(
            boxDp = 12,
            dotDp = 7,
            scale = renderScale,
            dark = dark,
            material = material,
            dotArgb = badgeColor.toArgb(),
        ) ?: return null

        val wellMedallion = getOrRenderMedallion(
            context = context,
            boxDp = 34,
            discDp = 27,
            scale = renderScale,
            dark = dark,
            material = material,
            iconRes = spec.iconRes,
            tintArgb = iconTint,
            tintIcon = spec.tintIcon,
        ) ?: return null

        val collapsed = RemoteViews(context.packageName, R.layout.notification_porcelain_collapsed).apply {
            setImageViewBitmap(R.id.notif_bg_plate, collapsedPlate)
            if (collapsedMedallion != null) {
                setViewVisibility(R.id.notif_medallion_icon, View.VISIBLE)
                setImageViewBitmap(R.id.notif_medallion_icon, collapsedMedallion)
            } else {
                setViewVisibility(R.id.notif_medallion_icon, View.GONE)
            }
            setTextViewText(R.id.notif_meta, formatCollapsedMeta(spec))
            setTextColor(R.id.notif_meta, badgeColor.toArgb())
            setTextViewText(R.id.notif_title, formatCollapsedPrimary(spec))
            setTextColor(R.id.notif_title, palette.ink.toArgb())
        }

        val expanded = RemoteViews(context.packageName, R.layout.notification_porcelain_expanded).apply {
            setImageViewBitmap(R.id.notif_bg_plate, expandedPlate)
            setImageViewBitmap(R.id.notif_header_icon, headerJewel)
            setImageViewBitmap(R.id.notif_medallion_icon, wellMedallion)
            setTextViewText(R.id.notif_source, spec.sourceLabel)
            setTextColor(R.id.notif_source, palette.muted.toArgb())
            setTextViewText(R.id.notif_badge_pill, spec.badgeLabel)
            setTextColor(R.id.notif_badge_pill, badgeColor.toArgb())
            setInt(R.id.notif_badge_pill, "setBackgroundResource", pillBgRes)
            setTextViewText(R.id.notif_title, spec.title)
            setTextColor(R.id.notif_title, palette.ink.toArgb())
            setTextViewText(R.id.notif_body, spec.body.ifBlank { spec.badgeLabel })
            setTextColor(R.id.notif_body, palette.muted.toArgb())
            if (!spec.timeLabel.isNullOrBlank()) {
                setViewVisibility(R.id.notif_time, View.VISIBLE)
                setTextViewText(R.id.notif_time, spec.timeLabel)
                setTextColor(R.id.notif_time, palette.faint.toArgb())
            } else {
                setViewVisibility(R.id.notif_time, View.GONE)
            }
        }

        return collapsed to expanded
    }

    private fun statusAccentColor(
        dark: Boolean,
        kind: PorcelainNotificationKind,
        palette: OrbisPalette = orbisPalette(dark, AppAppearance.material),
        cloudStyle: CloudStyleSettings = AppCloudStyle.style,
    ): Color = when (kind) {
        PorcelainNotificationKind.Attention -> palette.warning
        PorcelainNotificationKind.Completed -> palette.success
        PorcelainNotificationKind.Running, PorcelainNotificationKind.Desktop -> {
            if (cloudStyle.enabled && cloudStyle.finish != CloudFinish.Relief && dark) {
                CloudCards.color(CloudDye.Gilt, cloudStyle.ink, dark = true)
            } else {
                palette.accent
            }
        }
    }

    private fun getOrBuildPrints(
        scale: Float,
        dark: Boolean,
        palette: CloudPalette,
        finish: CloudFinish,
    ): Pair<CloudPrints, CloudOrnamentPrints> {
        val key = PrintsKey((scale * 10f).roundToInt(), dark, palette, finish)
        synchronized(cacheLock) { printsCache[key] }?.let { return it }
        val built = CloudPrints(Density(scale), dark, palette, finish) to
            CloudOrnamentPrints(scale, dark, palette, finish)
        synchronized(cacheLock) {
            printsCache[key] = built
            while (printsCache.size > 6) {
                printsCache.remove(printsCache.keys.first())
            }
        }
        return built
    }

    internal fun getOrRenderPlate(
        widthDp: Int,
        heightDp: Int,
        expanded: Boolean,
        scale: Float,
        dark: Boolean,
        material: OrbisMaterial,
        cloudStyle: CloudStyleSettings,
        kind: PorcelainNotificationKind,
    ): Bitmap? {
        val key = PlateKey(
            widthDp = widthDp,
            heightDp = heightDp,
            expanded = expanded,
            scaleTenths = (scale * 10f).roundToInt(),
            dark = dark,
            material = material,
            cloudStyle = cloudStyle,
            kind = kind,
        )
        synchronized(cacheLock) { plateCache[key] }?.let { if (!it.isRecycled) return it }

        val pxW = (widthDp * scale).roundToInt().coerceAtLeast(1)
        val pxH = (heightDp * scale).roundToInt().coerceAtLeast(1)
        val imageBitmap = runCatching { ImageBitmap(pxW, pxH) }.getOrNull() ?: return null
        val palette = orbisPalette(dark, material)
        val mat = palette.material
        val cornerPx = (if (expanded) 18f else 16f) * scale
        val sizeF = Size(pxW.toFloat(), pxH.toFloat())
        val clipRoundPath = Path().apply {
            addRoundRect(RoundRect(0f, 0f, sizeF.width, sizeF.height, CornerRadius(cornerPx, cornerPx)))
        }

        val (cardPrints, ornamentPrints) = getOrBuildPrints(scale, dark, cloudStyle.ink, cloudStyle.finish)
        CanvasDrawScope().draw(
            Density(scale),
            LayoutDirection.Ltr,
            ComposeCanvas(imageBitmap),
            sizeF,
        ) {
            clipPath(clipRoundPath) {
                drawRoundRect(
                    brush = Brush.linearGradient(
                        0f to mat.lift,
                        0.78f to mat.base,
                        start = Offset.Zero,
                        end = Offset(sizeF.width * 0.88f, sizeF.height),
                    ),
                    size = sizeF,
                    cornerRadius = CornerRadius(cornerPx, cornerPx),
                )

                if (cloudStyle.showsGround) {
                    val groundAlpha = (cloudStyle.depthScale * cloudStyle.glazeMultiplier * (if (dark) 0.23f else 0.26f))
                        .coerceIn(0f, 0.46f)
                    if (groundAlpha > 0.01f) {
                        when (cloudStyle.pattern) {
                            CloudPattern.Breeze -> {
                                val ramps = CloudArtwork.ramps(cloudStyle.ink, cloudStyle.finish, dark)
                                val washBrush = Brush.linearGradient(
                                    *ramps[CloudInk.Wash.ordinal],
                                    start = Offset.Zero,
                                    end = Offset(sizeF.width * 0.74f, sizeF.height),
                                )
                                drawRoundRect(
                                    brush = washBrush,
                                    size = sizeF,
                                    cornerRadius = CornerRadius(cornerPx, cornerPx),
                                    alpha = groundAlpha * 0.40f,
                                )
                            }
                            CloudPattern.Seal -> {
                                val roundelPx = minOf(sizeF.height * 0.96f, sizeF.width * 0.32f)
                                    .roundToInt()
                                    .coerceAtLeast(16)
                                drawImage(
                                    image = ornamentPrints.roundelPrimary,
                                    dstOffset = androidx.compose.ui.unit.IntOffset(
                                        (sizeF.width - roundelPx - 10f * scale).roundToInt(),
                                        ((sizeF.height - roundelPx) * 0.5f).roundToInt(),
                                    ),
                                    dstSize = IntSize(roundelPx, roundelPx),
                                    alpha = groundAlpha * 0.55f,
                                )
                            }
                            CloudPattern.Weave -> {
                                drawRoundRect(
                                    brush = ornamentPrints.weaveBrush,
                                    size = sizeF,
                                    cornerRadius = CornerRadius(cornerPx, cornerPx),
                                    alpha = groundAlpha * 0.44f,
                                )
                            }
                            CloudPattern.Plain -> Unit
                        }
                    }
                }

                if (expanded) {
                    val wellLeft = 10f * scale
                    val wellTop = 38f * scale
                    val wellW = (sizeF.width - 20f * scale).coerceAtLeast(16f)
                    val wellH = 66f * scale
                    val wellCorner = 13f * scale
                    drawRoundRect(
                        color = mat.insetBase.copy(alpha = if (dark) 0.72f else 0.68f),
                        topLeft = Offset(wellLeft, wellTop),
                        size = Size(wellW, wellH),
                        cornerRadius = CornerRadius(wellCorner, wellCorner),
                    )
                }

                if (cloudStyle.showsCorners) {
                    val artW = minOf(sizeF.width * 0.44f, sizeF.height * 1.78f, 176f * scale)
                    val artH = minOf(sizeF.height * 0.86f, artW * (134f / 188f))
                    if (artW > 12f && artH > 10f) {
                        val cornerLayer = ImageBitmap(ceil(artW).toInt(), ceil(artH).toInt())
                        val engravingKind = when (kind) {
                            PorcelainNotificationKind.Running, PorcelainNotificationKind.Desktop -> CardEngraving.Running
                            PorcelainNotificationKind.Attention -> CardEngraving.Waiting
                            PorcelainNotificationKind.Completed -> CardEngraving.Idle
                        }
                        val layers = when (engravingKind) {
                            CardEngraving.Running -> cardPrints.running
                            CardEngraving.Waiting -> cardPrints.waiting
                            else -> cardPrints.idle
                        }
                        val trace = cardPrints.traceLayer?.let {
                            CloudTrace(it, dark, cloudStyle.ink, cloudStyle.finish)
                        }
                        CanvasDrawScope().draw(
                            Density(scale),
                            LayoutDirection.Ltr,
                            ComposeCanvas(cornerLayer),
                            Size(artW, artH),
                        ) {
                            withTransform({ scale(artW / 188f, artH / 134f, Offset.Zero) }) {
                                var baseDrawn = false
                                layers.forEach { stamp ->
                                    val shouldDrawBase = engravingKind == CardEngraving.Running &&
                                        !baseDrawn && stamp.effect == CloudCardEffect.Shine
                                    if (shouldDrawBase) {
                                        trace?.drawBase(this)
                                        baseDrawn = true
                                    }
                                    drawPrint(stamp, t = 2.15f, moving = false)
                                }
                                if (engravingKind == CardEngraving.Running) {
                                    if (!baseDrawn) trace?.drawBase(this)
                                    trace?.draw(this, time = 2.15f, alpha = 0.86f)
                                }
                            }
                            val a = (PI * 24.0 / 180.0).toFloat()
                            val axis = Offset(cos(a), sin(a))
                            val center = Offset(artW * 0.5f, artH * 0.5f)
                            val r = axis * ((artW * axis.x + artH * axis.y) * 0.5f)
                            drawRect(
                                brush = Brush.linearGradient(
                                    0.14f to Color.Transparent,
                                    0.52f to Color.Black.copy(alpha = 0.42f),
                                    0.84f to Color.Black,
                                    start = center - r,
                                    end = center + r,
                                ),
                                size = Size(artW, artH),
                                blendMode = BlendMode.DstIn,
                            )
                        }
                        val baseAlpha = if (cloudStyle.finish == CloudFinish.Relief) 0.64f else 0.78f
                        val cardAlpha = (cloudStyle.foregroundOpacity * baseAlpha).coerceIn(0f, 0.86f)
                        drawImage(
                            image = cornerLayer,
                            topLeft = Offset(
                                sizeF.width - artW - 3.5f * scale,
                                sizeF.height - artH - 1.5f * scale,
                            ),
                            alpha = cardAlpha,
                        )
                    }
                }

                val strokePx = (0.95f * scale).coerceAtLeast(1f)
                val half = strokePx * 0.5f
                drawRoundRect(
                    brush = Brush.linearGradient(
                        0.0f to mat.lightShadow.copy(alpha = (0.86f * mat.lightShadowOpacity).coerceIn(0f, 1f)),
                        0.38f to mat.lightShadow.copy(alpha = (0.22f * mat.lightShadowOpacity).coerceIn(0f, 1f)),
                        0.60f to palette.hairline.copy(alpha = 0.34f),
                        1.0f to mat.darkShadow.copy(alpha = (0.36f * mat.darkShadowOpacity).coerceIn(0f, 1f)),
                        start = Offset.Zero,
                        end = Offset(sizeF.width, sizeF.height),
                    ),
                    topLeft = Offset(half, half),
                    size = Size(sizeF.width - strokePx, sizeF.height - strokePx),
                    cornerRadius = CornerRadius((cornerPx - half).coerceAtLeast(2f)),
                    style = Stroke(width = strokePx),
                )
            }
        }

        val androidBmp = imageBitmap.asAndroidBitmap()
        if (expanded) {
            val canvas = AndroidCanvas(androidBmp)
            val wellRect = RectF(
                10f * scale,
                38f * scale,
                pxW - 10f * scale,
                104f * scale,
            )
            drawRecessedWellEdges(canvas, wellRect, 13f * scale, scale, dark, palette, cloudStyle, kind)
        }

        synchronized(cacheLock) {
            plateCache[key] = androidBmp
            while (plateCache.size > 12) {
                plateCache.remove(plateCache.keys.first())
            }
        }
        return androidBmp
    }

    private fun drawRecessedWellEdges(
        canvas: AndroidCanvas,
        wellRect: RectF,
        radiusPx: Float,
        scale: Float,
        dark: Boolean,
        palette: OrbisPalette,
        cloudStyle: CloudStyleSettings,
        kind: PorcelainNotificationKind,
    ) {
        val mat = palette.material
        val rimPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
            style = AndroidPaint.Style.STROKE
            strokeWidth = (1.05f * scale).coerceAtLeast(1f)
            val active = kind == PorcelainNotificationKind.Running || kind == PorcelainNotificationKind.Attention
            val lipColor = if (active && cloudStyle.enabled && cloudStyle.finish != CloudFinish.Relief) {
                CloudCards.color(CloudDye.Gilt, cloudStyle.ink, dark).copy(alpha = if (dark) 0.56f else 0.48f)
            } else {
                mat.lightShadow.copy(alpha = (0.72f * mat.lightShadowOpacity).coerceIn(0f, 1f))
            }
            shader = LinearGradient(
                wellRect.left,
                wellRect.top,
                wellRect.right,
                wellRect.bottom,
                intArrayOf(
                    mat.darkShadow.copy(alpha = (0.56f * mat.darkShadowOpacity).coerceIn(0f, 1f)).toArgb(),
                    palette.hairline.copy(alpha = 0.34f).toArgb(),
                    lipColor.toArgb(),
                ),
                floatArrayOf(0f, 0.52f, 1f),
                Shader.TileMode.CLAMP,
            )
        }
        canvas.drawRoundRect(wellRect, radiusPx, radiusPx, rimPaint)
    }

    private fun getOrRenderStatusDot(
        boxDp: Int,
        dotDp: Int,
        scale: Float,
        dark: Boolean,
        material: OrbisMaterial,
        dotArgb: Int,
    ): Bitmap? {
        val key = MedallionKey(
            boxDp = boxDp,
            discDp = dotDp,
            scaleTenths = (scale * 10f).roundToInt(),
            dark = dark,
            material = material,
            iconRes = 0,
            tintArgb = dotArgb,
            tintIcon = true,
        )
        synchronized(cacheLock) { medallionCache[key] }?.let { if (!it.isRecycled) return it }
        val boxPx = (boxDp * scale).roundToInt().coerceAtLeast(6)
        val bmp = runCatching { Bitmap.createBitmap(boxPx, boxPx, Bitmap.Config.ARGB_8888) }.getOrNull()
            ?: return null
        val canvas = AndroidCanvas(bmp)
        val cx = boxPx * 0.5f
        val cy = boxPx * 0.5f
        val r = (dotDp * scale) * 0.5f
        val fillPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply { color = dotArgb }
        canvas.drawCircle(cx, cy, r, fillPaint)
        val rimPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
            style = AndroidPaint.Style.STROKE
            strokeWidth = (0.8f * scale).coerceAtLeast(1f)
            color = Color.White.copy(alpha = if (dark) 0.35f else 0.72f).toArgb()
        }
        canvas.drawCircle(cx, cy, (r - rimPaint.strokeWidth * 0.4f).coerceAtLeast(1f), rimPaint)
        synchronized(cacheLock) { medallionCache[key] = bmp }
        return bmp
    }

    internal fun getOrRenderMedallion(
        context: Context,
        boxDp: Int,
        discDp: Int,
        scale: Float,
        dark: Boolean,
        material: OrbisMaterial,
        @DrawableRes iconRes: Int,
        tintArgb: Int,
        tintIcon: Boolean,
    ): Bitmap? {
        val key = MedallionKey(
            boxDp = boxDp,
            discDp = discDp,
            scaleTenths = (scale * 10f).roundToInt(),
            dark = dark,
            material = material,
            iconRes = iconRes,
            tintArgb = tintArgb,
            tintIcon = tintIcon,
        )
        synchronized(cacheLock) { medallionCache[key] }?.let { if (!it.isRecycled) return it }

        val boxPx = (boxDp * scale).roundToInt().coerceAtLeast(8)
        val bmp = runCatching { Bitmap.createBitmap(boxPx, boxPx, Bitmap.Config.ARGB_8888) }.getOrNull()
            ?: return null
        val canvas = AndroidCanvas(bmp)
        val palette = orbisPalette(dark, material)
        val mat = palette.material
        val cx = boxPx * 0.5f
        val cy = boxPx * 0.5f
        val r = (discDp * scale) * 0.5f
        val blurPx = (2.2f * scale).coerceAtLeast(1f)
        val offsetPx = 1.4f * scale

        val lightPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
            color = mat.lightShadow.copy(alpha = (0.82f * mat.lightShadowOpacity).coerceIn(0f, 1f)).toArgb()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                maskFilter = BlurMaskFilter(blurPx, BlurMaskFilter.Blur.NORMAL)
            }
        }
        canvas.drawCircle(cx - offsetPx, cy - offsetPx, r, lightPaint)

        val darkPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
            color = mat.darkShadow.copy(alpha = (0.62f * mat.darkShadowOpacity).coerceIn(0f, 1f)).toArgb()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                maskFilter = BlurMaskFilter(blurPx, BlurMaskFilter.Blur.NORMAL)
            }
        }
        canvas.drawCircle(cx + offsetPx, cy + offsetPx, r, darkPaint)

        val facePaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
            shader = LinearGradient(
                cx - r,
                cy - r,
                cx + r,
                cy + r,
                mat.top.toArgb(),
                mat.base.toArgb(),
                Shader.TileMode.CLAMP,
            )
        }
        canvas.drawCircle(cx, cy, r, facePaint)

        val rimPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
            style = AndroidPaint.Style.STROKE
            strokeWidth = (0.85f * scale).coerceAtLeast(1f)
            shader = LinearGradient(
                cx - r,
                cy - r,
                cx + r,
                cy + r,
                mat.lightShadow.copy(alpha = (0.86f * mat.lightShadowOpacity).coerceIn(0f, 1f)).toArgb(),
                mat.darkShadow.copy(alpha = (0.30f * mat.darkShadowOpacity).coerceIn(0f, 1f)).toArgb(),
                Shader.TileMode.CLAMP,
            )
        }
        canvas.drawCircle(cx, cy, r - rimPaint.strokeWidth * 0.5f, rimPaint)

        ContextCompat.getDrawable(context, iconRes)?.mutate()?.let { drawable ->
            val iconHalf = (r * 0.55f).roundToInt().coerceAtLeast(4)
            val centerInt = (boxPx * 0.5f).roundToInt()
            drawable.setBounds(
                centerInt - iconHalf,
                centerInt - iconHalf,
                centerInt + iconHalf,
                centerInt + iconHalf,
            )
            if (tintIcon) {
                drawable.colorFilter = PorterDuffColorFilter(tintArgb, PorterDuff.Mode.SRC_IN)
            }
            drawable.draw(canvas)
        }

        synchronized(cacheLock) {
            medallionCache[key] = bmp
            while (medallionCache.size > 20) {
                medallionCache.remove(medallionCache.keys.first())
            }
        }
        return bmp
    }
}

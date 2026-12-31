package com.orbising.orbis

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.intl.LocaleList
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** The same three-layer engraved wordmark used by the Windows host. */
@Composable
internal fun OrbisWordmark(modifier: Modifier = Modifier) {
    val colors = rememberNeumorphColors()
    val dark = LocalOrbisDarkTheme.current
    val relief = 1.8.dp
    val type = MaterialTheme.typography.titleLarge.copy(
        fontFamily = OrbisEnglishFontFamily,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = (-0.35).sp,
        localeList = LocaleList("en"),
        platformStyle = PlatformTextStyle(includeFontPadding = false),
    )
    // The face carries the contrast (about 6:1 on the base); the walls stay a soft relief around it.
    val face = MaterialTheme.colorScheme.onSurface
    val darkWall = colors.darkShadow.copy(alpha = if (dark) 0.9f else 0.6f)
    val lightWall = colors.lightShadow.copy(alpha = 0.92f)

    // Keep one semantic Text node while the two wall layers remain purely visual.
    Box(modifier = modifier.padding(end = relief, bottom = relief)) {
        Text(
            text = "Orbis",
            style = type.copy(color = darkWall),
            modifier = Modifier.clearAndSetSemantics {},
        )
        Text(
            text = "Orbis",
            style = type.copy(color = lightWall),
            modifier = Modifier
                .clearAndSetSemantics {}
                .offset(x = relief, y = relief),
        )
        Text(
            text = "Orbis",
            style = type.copy(color = face),
            modifier = Modifier.offset(x = relief / 2, y = relief / 2),
        )
    }
}

/**
 * Single-line brand tagline that tightens tracking first and scales down smoothly on narrow screens,
 * elevated system font scales, or 4-action headers so it never wraps or clips behind toolbar icons.
 */
@Composable
internal fun OrbisBrandTagline(
    text: String,
    color: Color,
    modifier: Modifier = Modifier,
) {
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val baseStyle = MaterialTheme.typography.labelSmall.copy(
        fontFamily = OrbisEnglishFontFamily,
        fontSize = 10.5.sp,
        lineHeight = 13.5.sp,
        fontWeight = FontWeight.Medium,
        letterSpacing = 0.12.sp,
        localeList = LocaleList("en"),
        platformStyle = PlatformTextStyle(includeFontPadding = false),
    )
    BoxWithConstraints(modifier = modifier.fillMaxWidth()) {
        val maxPx = with(density) { maxWidth.roundToPx() }.coerceAtLeast(1)
        val fittedStyle = remember(text, maxPx, baseStyle, density.density, density.fontScale) {
            val baseWidth = measurer.measure(text, baseStyle, softWrap = false, maxLines = 1).size.width
            if (baseWidth <= maxPx) {
                baseStyle
            } else {
                val tightStyle = baseStyle.copy(letterSpacing = 0.sp)
                val tightWidth = measurer.measure(text, tightStyle, softWrap = false, maxLines = 1).size.width
                if (tightWidth <= maxPx) {
                    tightStyle
                } else {
                    val ratio = (maxPx.toFloat() / (tightWidth + 2f)).coerceIn(0.62f, 1f)
                    val scaledSp = (10.5f * ratio).coerceAtLeast(7.5f)
                    tightStyle.copy(
                        fontSize = scaledSp.sp,
                        lineHeight = (scaledSp * 1.28f).sp,
                    )
                }
            }
        }
        Text(
            text = text,
            style = fittedStyle,
            color = color,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

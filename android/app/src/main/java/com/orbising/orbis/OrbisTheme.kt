package com.orbising.orbis

import android.app.Activity
import android.graphics.drawable.ColorDrawable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.intl.LocaleList
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.LineBreak
import androidx.core.view.WindowCompat

internal val OrbisEnglishFontFamily = FontFamily(
    Font(R.font.inter_regular, FontWeight.Normal),
    Font(R.font.inter_medium, FontWeight.Medium),
    Font(R.font.inter_semibold, FontWeight.SemiBold),
    Font(R.font.inter_semibold, FontWeight.Bold),
)

private val OrbisEnglishLocaleList = LocaleList("en")
private val OrbisEnglishPlatformStyle = PlatformTextStyle(includeFontPadding = false)

/** Four appearance themes share semantic roles; every screen inherits one material. */
private val NeumorphShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RemoteUi.ControlShape,
    large = RemoteUi.CardShape,
    extraLarge = RoundedCornerShape(32.dp),
)

internal val LocalOrbisDarkTheme = staticCompositionLocalOf { false }

/** One window owner chooses the visible page color; retained underlays never write the bars. */
@Composable
internal fun OrbisSystemBars(surface: Color, darkTheme: Boolean) {
    val view = LocalView.current
    if (!view.isInEditMode) {
        SideEffect {
            val window = (view.context as Activity).window
            window.setBackgroundDrawable(ColorDrawable(surface.toArgb()))
            window.statusBarColor = surface.toArgb()
            window.navigationBarColor = surface.toArgb()
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !darkTheme
                isAppearanceLightNavigationBars = !darkTheme
            }
        }
    }
}

@Composable
fun OrbisTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    manageWindow: Boolean = true,
    content: @Composable () -> Unit,
) {
    val resolvedDark = AppAppearance.mode.resolve(darkTheme)
    val palette = orbisPalette(resolvedDark, AppAppearance.material)
    val sourceColors = if (resolvedDark) darkColorScheme() else lightColorScheme()
    val colors = animateOrbisScheme(orbisMaterialColorScheme(sourceColors, resolvedDark, AppAppearance.material))
    val material = animateOrbisMaterial(palette.material)
    if (manageWindow) OrbisSystemBars(colors.surface, resolvedDark)
    val cloudStyle = AppCloudStyle.style
    CompositionLocalProvider(
        LocalOrbisDarkTheme provides resolvedDark,
        LocalCloudStyle provides cloudStyle,
        LocalPowerSaveMode provides rememberPowerSaveMode(),
        LocalCloudPrints provides rememberCloudPrints(resolvedDark, cloudStyle.ink, cloudStyle.finish),
        LocalCloudOrnaments provides rememberCloudOrnaments(resolvedDark, cloudStyle.ink, cloudStyle.finish),
        LocalNeumorphColors provides material,
        LocalOrbisPalette provides palette,
        LocalContentColor provides colors.onSurface,
    ) {
        val isEnglish = AppLocalization.language == AppLanguage.English
        MaterialTheme(
            colorScheme = colors,
            typography = Typography().run {
                fun TextStyle.type(
                    size: Int,
                    height: Int,
                    enHeight: Int = height,
                    weight: FontWeight = FontWeight.Normal,
                    enWeight: FontWeight = weight,
                    enTracking: Float = 0f,
                ) = copy(
                    fontFamily = if (isEnglish) OrbisEnglishFontFamily else fontFamily,
                    fontSize = size.sp,
                    lineHeight = (if (isEnglish) enHeight else height).sp,
                    fontWeight = if (isEnglish) enWeight else weight,
                    letterSpacing = if (isEnglish) enTracking.sp else letterSpacing,
                    fontFeatureSettings = if (isEnglish) "" else "tnum",
                    localeList = if (isEnglish) OrbisEnglishLocaleList else localeList,
                    platformStyle = if (isEnglish) OrbisEnglishPlatformStyle else platformStyle,
                    lineBreak = LineBreak.Paragraph,
                )
                copy(
                    displayLarge = displayLarge.type(28, 34, enHeight = 33, weight = FontWeight.SemiBold, enTracking = -0.45f),
                    displayMedium = displayMedium.type(28, 34, enHeight = 33, weight = FontWeight.SemiBold, enTracking = -0.45f),
                    displaySmall = displaySmall.type(28, 34, enHeight = 33, weight = FontWeight.SemiBold, enTracking = -0.45f),
                    headlineLarge = headlineLarge.type(20, 28, enHeight = 25, weight = FontWeight.SemiBold, enTracking = -0.3f),
                    headlineMedium = headlineMedium.type(20, 28, enHeight = 25, weight = FontWeight.SemiBold, enTracking = -0.3f),
                    headlineSmall = headlineSmall.type(20, 28, enHeight = 25, weight = FontWeight.SemiBold, enTracking = -0.3f),
                    titleLarge = titleLarge.type(20, 28, enHeight = 25, weight = FontWeight.SemiBold, enTracking = -0.3f),
                    titleMedium = titleMedium.type(15, 24, enHeight = 21, weight = FontWeight.SemiBold, enTracking = -0.12f),
                    titleSmall = titleSmall.type(13, 20, enHeight = 18, weight = FontWeight.SemiBold, enTracking = -0.06f),
                    bodyLarge = bodyLarge.type(15, 24, enHeight = 21, enTracking = -0.05f),
                    bodyMedium = bodyMedium.type(15, 24, enHeight = 21, enTracking = -0.05f),
                    bodySmall = bodySmall.type(13, 20, enHeight = 18),
                    labelLarge = labelLarge.type(15, 24, enHeight = 21, weight = FontWeight.SemiBold, enTracking = -0.12f),
                    labelMedium = labelMedium.type(13, 20, enHeight = 18, enWeight = FontWeight.Medium),
                    labelSmall = labelSmall.type(12, 18, enHeight = 16, enWeight = FontWeight.Medium, enTracking = 0.05f),
                )
            },
            shapes = NeumorphShapes,
            content = content,
        )
    }
}

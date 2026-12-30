package com.orbising.orbis

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

internal enum class OrbisMaterial { Mist, Sage }
internal enum class OrbisAppearanceMode {
    System, Light, Dark;
    fun resolve(systemDark: Boolean) = when (this) { System -> systemDark; Light -> false; Dark -> true }
}

/** Appearance changes never recreate the Activity or disturb the live connection. */
internal object AppAppearance {
    var material by mutableStateOf(OrbisMaterial.Mist)
        private set
    var mode by mutableStateOf(OrbisAppearanceMode.System)
        private set
    private var preferences: android.content.SharedPreferences? = null
    fun configure(context: Context) {
        preferences = context.applicationContext.getSharedPreferences("orbis-appearance", Context.MODE_PRIVATE)
        material = OrbisMaterial.entries.firstOrNull { it.name == preferences?.getString("material", null) } ?: OrbisMaterial.Mist
        mode = OrbisAppearanceMode.entries.firstOrNull { it.name == preferences?.getString("mode", null) } ?: OrbisAppearanceMode.System
    }
    fun selectMaterial(value: OrbisMaterial) {
        material = value
        preferences?.edit()?.putString("material", value.name)?.apply()
        InteractionNotifier.refreshAllLiveActivities()
    }
    fun selectMode(value: OrbisAppearanceMode) {
        mode = value
        preferences?.edit()?.putString("mode", value.name)?.apply()
        InteractionNotifier.refreshAllLiveActivities()
    }
}

internal enum class CloudPalette { Gold, China, Cinnabar }
internal enum class CloudFinish { Paint, Line, Relief }
internal enum class CloudPattern { Breeze, Seal, Weave, Plain }

internal data class CloudStyleSettings(
    val ink: CloudPalette = CloudPalette.China,
    val finish: CloudFinish = CloudFinish.Paint,
    val pattern: CloudPattern = CloudPattern.Breeze,
    val enabled: Boolean = true,
    val corners: Boolean = true,
    val animated: Boolean = true,
    val density: Int = 62,
    val depth: Int = 38,
    val speed: Float = 1.0f,
) {
    val showsForeground: Boolean get() = enabled && density > 0
    val showsGround: Boolean get() = enabled && depth > 0 && pattern != CloudPattern.Plain
    val showsCorners: Boolean get() = showsForeground && corners
    val foregroundOpacity: Float get() = density / 100f
    val depthScale: Float get() = depth / 38f
    val glazeMultiplier: Float get() = if (finish == CloudFinish.Relief) 0.69f else 1f

    fun normalized(): CloudStyleSettings {
        val safeSpeed = if (speed.isFinite()) speed.coerceIn(0.2f, 2.0f) else 1.0f
        val quantizedSpeed = kotlin.math.round(safeSpeed * 10f) / 10f
        return copy(
            density = density.coerceIn(0, 100),
            depth = depth.coerceIn(0, 100),
            speed = quantizedSpeed,
        )
    }

    fun selectingInk(next: CloudPalette): CloudStyleSettings {
        val nextDensity = if (density == 0 && (depth == 0 || pattern == CloudPattern.Plain)) Default.density else density
        return copy(ink = next, enabled = true, density = nextDensity).normalized()
    }

    fun selectingFinish(next: CloudFinish): CloudStyleSettings = copy(finish = next).normalized()

    fun selectingPattern(next: CloudPattern): CloudStyleSettings = if (next == CloudPattern.Plain) {
        copy(pattern = next).normalized()
    } else {
        copy(pattern = next, enabled = true, depth = if (depth == 0) Default.depth else depth).normalized()
    }

    fun settingDensity(next: Int): CloudStyleSettings =
        copy(density = next, enabled = if (next > 0) true else enabled).normalized()

    fun settingDepth(next: Int): CloudStyleSettings =
        copy(depth = next, enabled = if (next > 0) true else enabled).normalized()

    fun settingSpeed(next: Float): CloudStyleSettings =
        copy(speed = next, animated = true).normalized()

    companion object {
        val Default = CloudStyleSettings()
    }
}

/** Cloud ornament preferences update live backgrounds, cards, and wells without reconnecting. */
internal object AppCloudStyle {
    private const val PREFERENCES = "orbis-cloud-style"
    private const val KEY_INK = "ink"
    private const val KEY_FINISH = "finish"
    private const val KEY_PATTERN = "pattern"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_CORNERS = "corners"
    private const val KEY_ANIMATED = "animated"
    private const val KEY_DENSITY = "density"
    private const val KEY_DEPTH = "depth"
    private const val KEY_SPEED = "speed"

    var style by mutableStateOf(CloudStyleSettings.Default)
        private set

    private var preferences: android.content.SharedPreferences? = null

    fun configure(context: Context) {
        val prefs = context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
        preferences = prefs
        val ink = CloudPalette.entries.firstOrNull { it.name.equals(prefs.getString(KEY_INK, null), ignoreCase = true) }
            ?: CloudStyleSettings.Default.ink
        val finish = CloudFinish.entries.firstOrNull { it.name.equals(prefs.getString(KEY_FINISH, null), ignoreCase = true) }
            ?: CloudStyleSettings.Default.finish
        val pattern = CloudPattern.entries.firstOrNull { it.name.equals(prefs.getString(KEY_PATTERN, null), ignoreCase = true) }
            ?: CloudStyleSettings.Default.pattern
        style = CloudStyleSettings(
            ink = ink,
            finish = finish,
            pattern = pattern,
            enabled = prefs.getBoolean(KEY_ENABLED, CloudStyleSettings.Default.enabled),
            corners = prefs.getBoolean(KEY_CORNERS, CloudStyleSettings.Default.corners),
            animated = prefs.getBoolean(KEY_ANIMATED, CloudStyleSettings.Default.animated),
            density = prefs.getInt(KEY_DENSITY, CloudStyleSettings.Default.density),
            depth = prefs.getInt(KEY_DEPTH, CloudStyleSettings.Default.depth),
            speed = prefs.getFloat(KEY_SPEED, CloudStyleSettings.Default.speed),
        ).normalized()
    }

    fun update(transform: (CloudStyleSettings) -> CloudStyleSettings) {
        val next = transform(style).normalized()
        style = next
        persist(next)
        InteractionNotifier.refreshAllLiveActivities()
    }

    fun reset() {
        style = CloudStyleSettings.Default
        persist(CloudStyleSettings.Default)
        InteractionNotifier.refreshAllLiveActivities()
    }

    private fun persist(value: CloudStyleSettings) {
        preferences?.edit()
            ?.putString(KEY_INK, value.ink.name)
            ?.putString(KEY_FINISH, value.finish.name)
            ?.putString(KEY_PATTERN, value.pattern.name)
            ?.putBoolean(KEY_ENABLED, value.enabled)
            ?.putBoolean(KEY_CORNERS, value.corners)
            ?.putBoolean(KEY_ANIMATED, value.animated)
            ?.putInt(KEY_DENSITY, value.density)
            ?.putInt(KEY_DEPTH, value.depth)
            ?.putFloat(KEY_SPEED, value.speed)
            ?.apply()
    }
}

internal val LocalCloudStyle = staticCompositionLocalOf { CloudStyleSettings.Default }

/** Chat display preferences update mounted transcripts in place without disturbing live connections. */
internal object AppChatPreferences {
    const val PREFERENCES = "orbis-chat-preferences"
    const val SHOW_TOOL_OUTPUT_KEY = "showProcessTrace"
    const val SHOW_PROMPT_SUGGESTIONS_KEY = "showPromptSuggestions"
    internal const val LEGACY_SHOW_TOOL_OUTPUT_KEY = "showToolOutput"
    private var showToolOutputState by mutableStateOf(true)
    private var showPromptSuggestionsState by mutableStateOf(true)
    val showToolOutput: Boolean get() = showToolOutputState
    val showPromptSuggestions: Boolean get() = showPromptSuggestionsState
    private var preferences: android.content.SharedPreferences? = null
    fun configure(context: Context) {
        val prefs = context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
        preferences = prefs
        if (prefs.contains(LEGACY_SHOW_TOOL_OUTPUT_KEY)) {
            prefs.edit().remove(LEGACY_SHOW_TOOL_OUTPUT_KEY).apply()
        }
        showToolOutputState = prefs.getBoolean(SHOW_TOOL_OUTPUT_KEY, true)
        showPromptSuggestionsState = prefs.getBoolean(SHOW_PROMPT_SUGGESTIONS_KEY, true)
    }
    fun setShowToolOutput(enabled: Boolean) {
        showToolOutputState = enabled
        preferences?.edit()
            ?.putBoolean(SHOW_TOOL_OUTPUT_KEY, enabled)
            ?.remove(LEGACY_SHOW_TOOL_OUTPUT_KEY)
            ?.apply()
    }
    fun setShowPromptSuggestions(enabled: Boolean) {
        showPromptSuggestionsState = enabled
        preferences?.edit()
            ?.putBoolean(SHOW_PROMPT_SUGGESTIONS_KEY, enabled)
            ?.apply()
    }
}

internal data class OrbisPalette(
    val material: NeumorphColors,
    val ink: Color, val muted: Color, val faint: Color, val hairline: Color,
    val accent: Color, val accentSoft: Color, val onAccent: Color,
    val success: Color, val warning: Color, val danger: Color,
) {
    val controlOutline: Color get() = muted
}

/** 2026-11-08 design tokens. Insets use their parent face, never a darker private well. */
internal fun orbisPalette(dark: Boolean, appearance: OrbisMaterial = OrbisMaterial.Mist): OrbisPalette {
    val sage = appearance == OrbisMaterial.Sage
    fun value(mistLight: Long, mistDark: Long, sageLight: Long = mistLight, sageDark: Long = mistDark) =
        Color(if (sage) { if (dark) sageDark else sageLight } else { if (dark) mistDark else mistLight })
    val base = value(0xFFE6EBF4, 0xFF23262E, 0xFFE0E7DF, 0xFF33393D)
    return OrbisPalette(
        material = NeumorphColors(base = base, insetBase = base,
            lift = value(0xFFEDF1F8, 0xFF292D36, 0xFFE8EEE5, 0xFF3A4246),
            top = value(0xFFF3F6FB, 0xFF2F333D, 0xFFF0F5ED, 0xFF424B50),
            lightShadow = value(0xFFFFFFFF, 0xFF343946, 0xFFF8FBF5, 0xFF4A555A),
            darkShadow = value(0xFFA6B2C6, 0xFF0A0C11, 0xFFB2C0B0, 0xFF1C2427),
            scrim = value(0xFF2A3344, 0xFF05070A, 0xFF203626, 0xFF0B1214),
            darkShadowOpacity = if (dark) 0.70f else if (sage) 0.65f else 0.55f,
            lightShadowOpacity = if (sage && dark) 0.70f else if (dark || sage) 0.80f else 0.90f),
        ink = value(0xFF232A36, 0xFFDDE1E9, 0xFF2F4235, 0xFFEFF3F0),
        muted = value(0xFF4A5364, 0xFFB8C0CE, 0xFF4F6153, 0xFFBAC7C2),
        faint = value(0xFF737D90, 0xFF858D9C, 0xFF6E7F6F, 0xFF8E9C97),
        hairline = value(0xFFC9D1DE, 0xFF3A4150, 0xFFC7D1C5, 0xFF4A5653),
        accent = value(0xFF2F5287, 0xFFAFC6E6, 0xFF41603F, 0xFFA9DDC1),
        accentSoft = value(0xFFD0D9E7, 0xFF343944, 0xFFD3DCD2, 0xFF414D4D),
        onAccent = value(0xFFFFFFFF, 0xFF16233A, 0xFFFFFFFF, 0xFF173322),
        success = value(0xFF1A6A4D, 0xFF84D6B3, 0xFF1A6A4D, 0xFF8FDDB8),
        warning = value(0xFF845000, 0xFFF2C26B), danger = value(0xFFAD241C, 0xFFFFB4AB),
    )
}
internal val LocalOrbisPalette = staticCompositionLocalOf { orbisPalette(false) }

/** ADR-0125 (VITALITY-01..05): shared tactile porcelain & living ink parameters. */
internal object OrbisVitalityTokens {
    const val SpecularRimAlpha = 0.82f
    const val PointerSpotAlpha = 0.11f
    const val KeycapStiffness = 420f
    const val KeycapDampingRatio = 0.74f
    const val AuraInnerTintAlpha = 0.18f
    const val AuraCycleMs = 2200
    const val OrbitOrganicMs = 1400
    const val MicroStaggerStepMs = 18L
    const val MicroStaggerMaxItems = 6
    const val SwipeLatchPopScale = 1.065f
    const val CeramicGrainLightAlpha = 0.018f
    const val CeramicGrainDarkAlpha = 0.022f
    const val FrostedLightAlpha = 0.78f
    const val FrostedDarkAlpha = 0.82f
    const val FrostedFallbackAlpha = 0.95f

    fun staggerDelayMillis(index: Int, motionEnabled: Boolean = true): Long {
        if (!motionEnabled || index <= 0) return 0L
        return minOf(index, MicroStaggerMaxItems - 1) * MicroStaggerStepMs
    }

    fun organicOrbitDegrees(unitProgress: Float): Float {
        if (!unitProgress.isFinite()) return 0f
        val u = ((unitProgress % 1f) + 1f) % 1f
        return u * 360f + kotlin.math.sin(u * Math.PI.toFloat() * 2f) * 20f
    }

    fun organicAuraDegrees(unitProgress: Float): Float {
        if (!unitProgress.isFinite()) return 0f
        val u = ((unitProgress % 1f) + 1f) % 1f
        return u * 360f + kotlin.math.sin(u * Math.PI.toFloat() * 2f) * 26f
    }

    fun voiceAuraAlpha(level: Float, motionEnabled: Boolean = true): Float {
        if (!motionEnabled || !level.isFinite()) return AuraInnerTintAlpha
        return 0.12f + level.coerceIn(0f, 1f) * 0.14f
    }
}

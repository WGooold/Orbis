package com.orbising.orbis

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Ink metrics for meaningful small marks, not for decorative tracks or shadows. */
internal object OrbisIconLegibility {
    val statusStroke = 1.75.dp
    val selectionStroke = 1.75.dp
}

internal class OrbisBotAvatarTreatment(dark: Boolean, size: Dp, status: String, selected: Boolean) {
    val offline = status == "offline"
    val imageAlpha = if (offline) 0.86f else 1f
    val saturation = if (offline) 0.60f else 1f
    // A selected accent edge or a dark surface already defines the silhouette.
    val outlineWidth = if (dark || selected) 0.dp else if (size <= 24.dp) 1.dp else 0.75.dp
}

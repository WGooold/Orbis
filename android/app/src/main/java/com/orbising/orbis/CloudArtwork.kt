// Generated from shared/cloud-rhythm.json by scripts/generate-cloud-rhythm.py.
package com.orbising.orbis

import androidx.compose.ui.graphics.Color

internal enum class CloudInk { Wash, Ink, Tip, Gold, Haze, Thread, Foil, Shade, Tracer }
internal enum class CloudDye { Thread, Azure, Gilt, Foil, Deep, Blue, Pale, Snow, Cut, Rim, Iron, Porcelain, High, Sub, Glint, Mist, Pearl, ClothWash }

internal object CloudArtwork {
    const val period = 16f
    const val edgeTop = 24f
    const val edgeBottom = 13f
    const val dialFadeTop = 0.18f
    const val dialFadeBottom = 0.12f
    const val crownAlpha = 0.31f
    const val hemAlpha = 0.38f
    const val hemInset = 132f
    const val dialHemInset = 112f
    const val pullCrown = 20f
    const val pullHem = 8f
    const val riverMax = 78f
    const val riverFraction = 0.68f
    const val riverTextBand = 32f
    const val riverDuration = 16f
    const val riverTravelX = 340f
    const val riverEchoDy = 3f
    const val riverEchoScale = 0.96f
    const val hemDuration = 24f
    const val hemTravelX = 390f
    const val hemTravelY = -12f
    const val hemEchoDy = 5f
    const val hemEchoScale = 0.95f
    const val crownDuration = 24f
    const val crownTravelX = 240f
    const val crownTravelY = -42f
    const val crownEchoDy = 6f
    const val crownEchoScale = 0.94f
    const val sheenDuration = 12f
    const val glazeDuration = 4.8f
    const val glazeWakeMs = 780
    private val goldDay = arrayOf(
        arrayOf(0f to Color(0xFF275C69).copy(alpha = 0.72f), 0.5f to Color(0xFF5C8B92).copy(alpha = 0.48f), 1f to Color(0xFF5C8B92).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF5C8B92).copy(alpha = 0.12f), 0.29f to Color(0xFF275C69).copy(alpha = 1f), 0.6f to Color(0xFF5C8B92).copy(alpha = 0.8f), 1f to Color(0xFF5C8B92).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF5C8B92).copy(alpha = 0f), 0.5f to Color(0xFF5C8B92).copy(alpha = 0.86f), 1f to Color(0xFF275C69).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFB18950).copy(alpha = 0f), 0.34f to Color(0xFFB18950).copy(alpha = 1f), 0.68f to Color(0xFFB18950).copy(alpha = 0.88f), 1f to Color(0xFFB18950).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF275C69).copy(alpha = 0.39f), 0.58f to Color(0xFF5C8B92).copy(alpha = 0.2f), 1f to Color(0xFF5C8B92).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF275C69).copy(alpha = 1f), 1f to Color(0xFF275C69).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFEFCB8B).copy(alpha = 1f), 1f to Color(0xFFEFCB8B).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFFB18950).copy(alpha = 1f), 0.32f to Color(0xFFFFF4C9).copy(alpha = 1f), 0.68f to Color(0xFFEFCB8B).copy(alpha = 1f), 1f to Color(0xFFB18950).copy(alpha = 1f)),
    )
    private val goldReliefDay = arrayOf(
        arrayOf(0f to Color(0xFF5C7074).copy(alpha = 0.72f), 0.5f to Color(0xFF5C7074).copy(alpha = 0.48f), 1f to Color(0xFF5C7074).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF5C7074).copy(alpha = 0.12f), 0.29f to Color(0xFF5C7074).copy(alpha = 1f), 0.6f to Color(0xFF5C7074).copy(alpha = 0.8f), 1f to Color(0xFF5C7074).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF5C7074).copy(alpha = 0f), 0.5f to Color(0xFF5C7074).copy(alpha = 0.86f), 1f to Color(0xFF5C7074).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFF5C7074).copy(alpha = 0f), 0.34f to Color(0xFF5C7074).copy(alpha = 1f), 0.68f to Color(0xFF5C7074).copy(alpha = 0.88f), 1f to Color(0xFF5C7074).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF5C7074).copy(alpha = 0.39f), 0.58f to Color(0xFF5C7074).copy(alpha = 0.2f), 1f to Color(0xFF5C7074).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF5C7074).copy(alpha = 1f), 1f to Color(0xFF5C7074).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFF5C7074).copy(alpha = 1f), 1f to Color(0xFF5C7074).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFF5C7074).copy(alpha = 1f), 0.32f to Color(0xFF5C7074).copy(alpha = 1f), 0.68f to Color(0xFF5C7074).copy(alpha = 1f), 1f to Color(0xFF5C7074).copy(alpha = 1f)),
    )
    private val goldNight = arrayOf(
        arrayOf(0f to Color(0xFFB2CBC9).copy(alpha = 0.72f), 0.5f to Color(0xFF5C8B92).copy(alpha = 0.48f), 1f to Color(0xFF5C8B92).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF5C8B92).copy(alpha = 0.12f), 0.29f to Color(0xFFB2CBC9).copy(alpha = 1f), 0.6f to Color(0xFF5C8B92).copy(alpha = 0.8f), 1f to Color(0xFF5C8B92).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF5C8B92).copy(alpha = 0f), 0.5f to Color(0xFF5C8B92).copy(alpha = 0.86f), 1f to Color(0xFFB2CBC9).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFEFCB8B).copy(alpha = 0f), 0.34f to Color(0xFFEFCB8B).copy(alpha = 1f), 0.68f to Color(0xFFEFCB8B).copy(alpha = 0.88f), 1f to Color(0xFFEFCB8B).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFB2CBC9).copy(alpha = 0.39f), 0.58f to Color(0xFF5C8B92).copy(alpha = 0.2f), 1f to Color(0xFF5C8B92).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFB2CBC9).copy(alpha = 1f), 1f to Color(0xFFB2CBC9).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFEFCB8B).copy(alpha = 1f), 1f to Color(0xFFEFCB8B).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFFFFDF99).copy(alpha = 1f), 0.32f to Color(0xFFFFFFDD).copy(alpha = 1f), 0.68f to Color(0xFFFFDF99).copy(alpha = 1f), 1f to Color(0xFFFFDF99).copy(alpha = 1f)),
    )
    private val goldReliefNight = arrayOf(
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0.72f), 0.5f to Color(0xFFBACDD2).copy(alpha = 0.48f), 1f to Color(0xFFBACDD2).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0.12f), 0.29f to Color(0xFFBACDD2).copy(alpha = 1f), 0.6f to Color(0xFFBACDD2).copy(alpha = 0.8f), 1f to Color(0xFFBACDD2).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0f), 0.5f to Color(0xFFBACDD2).copy(alpha = 0.86f), 1f to Color(0xFFBACDD2).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0f), 0.34f to Color(0xFFBACDD2).copy(alpha = 1f), 0.68f to Color(0xFFBACDD2).copy(alpha = 0.88f), 1f to Color(0xFFBACDD2).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0.39f), 0.58f to Color(0xFFBACDD2).copy(alpha = 0.2f), 1f to Color(0xFFBACDD2).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 1f), 1f to Color(0xFFBACDD2).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 1f), 1f to Color(0xFFBACDD2).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 1f), 0.32f to Color(0xFFBACDD2).copy(alpha = 1f), 0.68f to Color(0xFFBACDD2).copy(alpha = 1f), 1f to Color(0xFFBACDD2).copy(alpha = 1f)),
    )
    private val chinaDay = arrayOf(
        arrayOf(0f to Color(0xFF3B6CAB).copy(alpha = 0.72f), 0.5f to Color(0xFF739CCB).copy(alpha = 0.48f), 1f to Color(0xFF739CCB).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF739CCB).copy(alpha = 0.12f), 0.29f to Color(0xFF3B6CAB).copy(alpha = 1f), 0.6f to Color(0xFF739CCB).copy(alpha = 0.8f), 1f to Color(0xFF739CCB).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF739CCB).copy(alpha = 0f), 0.5f to Color(0xFF739CCB).copy(alpha = 0.86f), 1f to Color(0xFF3B6CAB).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFF547FB3).copy(alpha = 0f), 0.34f to Color(0xFF547FB3).copy(alpha = 1f), 0.68f to Color(0xFF547FB3).copy(alpha = 0.88f), 1f to Color(0xFF547FB3).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF3B6CAB).copy(alpha = 0.39f), 0.58f to Color(0xFF739CCB).copy(alpha = 0.2f), 1f to Color(0xFF739CCB).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF3B6CAB).copy(alpha = 1f), 1f to Color(0xFF3B6CAB).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFD1E4FA).copy(alpha = 1f), 1f to Color(0xFFD1E4FA).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFF547FB3).copy(alpha = 1f), 0.32f to Color(0xFFFFFFFF).copy(alpha = 1f), 0.68f to Color(0xFFD1E4FA).copy(alpha = 1f), 1f to Color(0xFF547FB3).copy(alpha = 1f)),
    )
    private val chinaReliefDay = arrayOf(
        arrayOf(0f to Color(0xFF52647A).copy(alpha = 0.72f), 0.5f to Color(0xFF52647A).copy(alpha = 0.48f), 1f to Color(0xFF52647A).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF52647A).copy(alpha = 0.12f), 0.29f to Color(0xFF52647A).copy(alpha = 1f), 0.6f to Color(0xFF52647A).copy(alpha = 0.8f), 1f to Color(0xFF52647A).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF52647A).copy(alpha = 0f), 0.5f to Color(0xFF52647A).copy(alpha = 0.86f), 1f to Color(0xFF52647A).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFF52647A).copy(alpha = 0f), 0.34f to Color(0xFF52647A).copy(alpha = 1f), 0.68f to Color(0xFF52647A).copy(alpha = 0.88f), 1f to Color(0xFF52647A).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF52647A).copy(alpha = 0.39f), 0.58f to Color(0xFF52647A).copy(alpha = 0.2f), 1f to Color(0xFF52647A).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF52647A).copy(alpha = 1f), 1f to Color(0xFF52647A).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFF52647A).copy(alpha = 1f), 1f to Color(0xFF52647A).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFF52647A).copy(alpha = 1f), 0.32f to Color(0xFF52647A).copy(alpha = 1f), 0.68f to Color(0xFF52647A).copy(alpha = 1f), 1f to Color(0xFF52647A).copy(alpha = 1f)),
    )
    private val chinaNight = arrayOf(
        arrayOf(0f to Color(0xFFC4D9EB).copy(alpha = 0.72f), 0.5f to Color(0xFF739CCB).copy(alpha = 0.48f), 1f to Color(0xFF739CCB).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF739CCB).copy(alpha = 0.12f), 0.29f to Color(0xFFC4D9EB).copy(alpha = 1f), 0.6f to Color(0xFF739CCB).copy(alpha = 0.8f), 1f to Color(0xFF739CCB).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF739CCB).copy(alpha = 0f), 0.5f to Color(0xFF739CCB).copy(alpha = 0.86f), 1f to Color(0xFFC4D9EB).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFD1E4FA).copy(alpha = 0f), 0.34f to Color(0xFFD1E4FA).copy(alpha = 1f), 0.68f to Color(0xFFD1E4FA).copy(alpha = 0.88f), 1f to Color(0xFFD1E4FA).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFC4D9EB).copy(alpha = 0.39f), 0.58f to Color(0xFF739CCB).copy(alpha = 0.2f), 1f to Color(0xFF739CCB).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFC4D9EB).copy(alpha = 1f), 1f to Color(0xFFC4D9EB).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFD1E4FA).copy(alpha = 1f), 1f to Color(0xFFD1E4FA).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFFE6FBFF).copy(alpha = 1f), 0.32f to Color(0xFFFFFFFF).copy(alpha = 1f), 0.68f to Color(0xFFE6FBFF).copy(alpha = 1f), 1f to Color(0xFFE6FBFF).copy(alpha = 1f)),
    )
    private val chinaReliefNight = arrayOf(
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0.72f), 0.5f to Color(0xFFBACDD2).copy(alpha = 0.48f), 1f to Color(0xFFBACDD2).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0.12f), 0.29f to Color(0xFFBACDD2).copy(alpha = 1f), 0.6f to Color(0xFFBACDD2).copy(alpha = 0.8f), 1f to Color(0xFFBACDD2).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0f), 0.5f to Color(0xFFBACDD2).copy(alpha = 0.86f), 1f to Color(0xFFBACDD2).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0f), 0.34f to Color(0xFFBACDD2).copy(alpha = 1f), 0.68f to Color(0xFFBACDD2).copy(alpha = 0.88f), 1f to Color(0xFFBACDD2).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 0.39f), 0.58f to Color(0xFFBACDD2).copy(alpha = 0.2f), 1f to Color(0xFFBACDD2).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 1f), 1f to Color(0xFFBACDD2).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 1f), 1f to Color(0xFFBACDD2).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFFBACDD2).copy(alpha = 1f), 0.32f to Color(0xFFBACDD2).copy(alpha = 1f), 0.68f to Color(0xFFBACDD2).copy(alpha = 1f), 1f to Color(0xFFBACDD2).copy(alpha = 1f)),
    )
    private val cinnabarDay = arrayOf(
        arrayOf(0f to Color(0xFFB94A32).copy(alpha = 0.72f), 0.5f to Color(0xFFCF7964).copy(alpha = 0.48f), 1f to Color(0xFFCF7964).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFCF7964).copy(alpha = 0.12f), 0.29f to Color(0xFFB94A32).copy(alpha = 1f), 0.6f to Color(0xFFCF7964).copy(alpha = 0.8f), 1f to Color(0xFFCF7964).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFCF7964).copy(alpha = 0f), 0.5f to Color(0xFFCF7964).copy(alpha = 0.86f), 1f to Color(0xFFB94A32).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFB37A42).copy(alpha = 0f), 0.34f to Color(0xFFB37A42).copy(alpha = 1f), 0.68f to Color(0xFFB37A42).copy(alpha = 0.88f), 1f to Color(0xFFB37A42).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFB94A32).copy(alpha = 0.39f), 0.58f to Color(0xFFCF7964).copy(alpha = 0.2f), 1f to Color(0xFFCF7964).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFB94A32).copy(alpha = 1f), 1f to Color(0xFFB94A32).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFD591).copy(alpha = 1f), 1f to Color(0xFFFFD591).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFFB37A42).copy(alpha = 1f), 0.32f to Color(0xFFFFF2C0).copy(alpha = 1f), 0.68f to Color(0xFFFFD591).copy(alpha = 1f), 1f to Color(0xFFB37A42).copy(alpha = 1f)),
    )
    private val cinnabarReliefDay = arrayOf(
        arrayOf(0f to Color(0xFF745F54).copy(alpha = 0.72f), 0.5f to Color(0xFF745F54).copy(alpha = 0.48f), 1f to Color(0xFF745F54).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF745F54).copy(alpha = 0.12f), 0.29f to Color(0xFF745F54).copy(alpha = 1f), 0.6f to Color(0xFF745F54).copy(alpha = 0.8f), 1f to Color(0xFF745F54).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF745F54).copy(alpha = 0f), 0.5f to Color(0xFF745F54).copy(alpha = 0.86f), 1f to Color(0xFF745F54).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFF745F54).copy(alpha = 0f), 0.34f to Color(0xFF745F54).copy(alpha = 1f), 0.68f to Color(0xFF745F54).copy(alpha = 0.88f), 1f to Color(0xFF745F54).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF745F54).copy(alpha = 0.39f), 0.58f to Color(0xFF745F54).copy(alpha = 0.2f), 1f to Color(0xFF745F54).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFF745F54).copy(alpha = 1f), 1f to Color(0xFF745F54).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFF745F54).copy(alpha = 1f), 1f to Color(0xFF745F54).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFF745F54).copy(alpha = 1f), 0.32f to Color(0xFF745F54).copy(alpha = 1f), 0.68f to Color(0xFF745F54).copy(alpha = 1f), 1f to Color(0xFF745F54).copy(alpha = 1f)),
    )
    private val cinnabarNight = arrayOf(
        arrayOf(0f to Color(0xFFEFC1A5).copy(alpha = 0.72f), 0.5f to Color(0xFFCF7964).copy(alpha = 0.48f), 1f to Color(0xFFCF7964).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFCF7964).copy(alpha = 0.12f), 0.29f to Color(0xFFEFC1A5).copy(alpha = 1f), 0.6f to Color(0xFFCF7964).copy(alpha = 0.8f), 1f to Color(0xFFCF7964).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFCF7964).copy(alpha = 0f), 0.5f to Color(0xFFCF7964).copy(alpha = 0.86f), 1f to Color(0xFFEFC1A5).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFD591).copy(alpha = 0f), 0.34f to Color(0xFFFFD591).copy(alpha = 1f), 0.68f to Color(0xFFFFD591).copy(alpha = 0.88f), 1f to Color(0xFFFFD591).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFEFC1A5).copy(alpha = 0.39f), 0.58f to Color(0xFFCF7964).copy(alpha = 0.2f), 1f to Color(0xFFCF7964).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFEFC1A5).copy(alpha = 1f), 1f to Color(0xFFEFC1A5).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFD591).copy(alpha = 1f), 1f to Color(0xFFFFD591).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFFFFEAA0).copy(alpha = 1f), 0.32f to Color(0xFFFFFFD3).copy(alpha = 1f), 0.68f to Color(0xFFFFEAA0).copy(alpha = 1f), 1f to Color(0xFFFFEAA0).copy(alpha = 1f)),
    )
    private val cinnabarReliefNight = arrayOf(
        arrayOf(0f to Color(0xFFD6C6BC).copy(alpha = 0.72f), 0.5f to Color(0xFFD6C6BC).copy(alpha = 0.48f), 1f to Color(0xFFD6C6BC).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFD6C6BC).copy(alpha = 0.12f), 0.29f to Color(0xFFD6C6BC).copy(alpha = 1f), 0.6f to Color(0xFFD6C6BC).copy(alpha = 0.8f), 1f to Color(0xFFD6C6BC).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFD6C6BC).copy(alpha = 0f), 0.5f to Color(0xFFD6C6BC).copy(alpha = 0.86f), 1f to Color(0xFFD6C6BC).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFD6C6BC).copy(alpha = 0f), 0.34f to Color(0xFFD6C6BC).copy(alpha = 1f), 0.68f to Color(0xFFD6C6BC).copy(alpha = 0.88f), 1f to Color(0xFFD6C6BC).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFD6C6BC).copy(alpha = 0.39f), 0.58f to Color(0xFFD6C6BC).copy(alpha = 0.2f), 1f to Color(0xFFD6C6BC).copy(alpha = 0f)),
        arrayOf(0f to Color(0xFFD6C6BC).copy(alpha = 1f), 1f to Color(0xFFD6C6BC).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFD6C6BC).copy(alpha = 1f), 1f to Color(0xFFD6C6BC).copy(alpha = 1f)),
        arrayOf(0f to Color(0xFFFFFFFF).copy(alpha = 0.22f), 0.38f to Color(0xFFFFFFFF).copy(alpha = 0f), 0.9f to Color(0xFF021A33).copy(alpha = 0.18f)),
        arrayOf(0f to Color(0xFFD6C6BC).copy(alpha = 1f), 0.32f to Color(0xFFD6C6BC).copy(alpha = 1f), 0.68f to Color(0xFFD6C6BC).copy(alpha = 1f), 1f to Color(0xFFD6C6BC).copy(alpha = 1f)),
    )
    val day = goldDay
    val night = goldNight
    fun ramps(palette: CloudPalette, finish: CloudFinish = CloudFinish.Paint, dark: Boolean): Array<Array<Pair<Float, Color>>> {
        val relief = finish == CloudFinish.Relief
        return when (palette) {
            CloudPalette.Gold -> if (relief) (if (dark) goldReliefNight else goldReliefDay) else (if (dark) goldNight else goldDay)
            CloudPalette.China -> if (relief) (if (dark) chinaReliefNight else chinaReliefDay) else (if (dark) chinaNight else chinaDay)
            CloudPalette.Cinnabar -> if (relief) (if (dark) cinnabarReliefNight else cinnabarReliefDay) else (if (dark) cinnabarNight else cinnabarDay)
        }
    }
    val ripple = floatArrayOf(1.2912f, 2.2506f, 3.0911f, 3.7898f, 4.3317f, 4.7111f, 4.931f, 5.0026f, 4.9438f, 4.7779f, 4.5316f, 4.2328f, 3.9088f, 3.5837f, 3.2775f, 3.0044f, 2.7717f, 2.5799f, 2.4229f, 2.2884f, 2.1596f, 2.0162f, 1.8371f, 1.6014f, 1.2912f, 0.8931f, 0.3994f, -0.1901f, -0.8683f, -1.62f, -2.4229f, -3.2483f, -4.0629f, -4.8305f, -5.514f, -6.0782f, -6.4912f, -6.7273f, -6.7681f, -6.604f, -6.235f, -5.671f, -4.931f, -4.0427f, -3.0404f, -1.9637f, -0.8546f, 0.2439f)
    val finial = listOf(
        CloudStroke(CloudInk.Foil, 1f, 0f, 0f, floatArrayOf(127f, 11f, 136f, 11f, 143f, 18f, 143f, 27f, 143f, 36f, 136f, 43f, 127f, 43f, 118f, 43f, 111f, 36f, 111f, 27f, 111f, 18f, 118f, 11f, 127f, 11f)),
        CloudStroke(CloudInk.Wash, 1f, 0f, 0f, floatArrayOf(1f, 58f, 42f, 60f, 45f, 27f, 77f, 37f, 89f, 8f, 130f, 13f, 132f, 39f, 121f, 51f, 85f, 67f, 49f, 55f)),
        CloudStroke(CloudInk.Thread, 1f, 2.1f, 0f, floatArrayOf(1f, 58f, 42f, 60f, 45f, 27f, 77f, 37f, 89f, 8f, 130f, 13f, 132f, 39f, 134f, 55f, 109f, 60f, 106f, 46f, 104f, 36f, 118f, 34f, 117f, 43f)),
        CloudStroke(CloudInk.Thread, 1f, 1.4f, 0f, floatArrayOf(46f, 54f, 69f, 38f, 86f, 61f, 105f, 32f, 84f, 66f, 67f, 40f, 46f, 54f)),
        CloudStroke(CloudInk.Thread, 1f, 1.4f, 0f, floatArrayOf(87f, 56f, 129f, 71f, 139f, 31f, 176f, 38f)),
        CloudStroke(CloudInk.Gold, 1f, 2.2f, 0f, floatArrayOf(23f, 66f, 68f, 42f, 109f, 80f, 165f, 27f)),
    )
    val brocade = listOf(
        CloudStroke(CloudInk.Wash, 1f, 0f, 0f, floatArrayOf(16f, 96f, 20f, 39f, 67f, 16f, 105f, 22f, 129f, 26f, 134f, 57f, 113f, 59f, 133f, 46f, 88f, 34f, 72f, 58f, 61f, 74f, 29f, 75f, 16f, 96f)),
        CloudStroke(CloudInk.Tip, 1f, 1.3f, 0f, floatArrayOf(15f, 112f, 16f, 60f, 78f, 80f, 90f, 48f, 100f, 23f, 130f, 35f, 123f, 51f, 117f, 65f, 97f, 53f, 108f, 45f)),
        CloudStroke(CloudInk.Ink, 1f, 0.94f, 0f, floatArrayOf(16f, 96f, 27f, 50f, 39f, 73f, 48f, 45f, 54f, 27f, 75f, 34f, 82f, 37f, 99f, 3f, 164f, 27f, 143f, 72f)),
        CloudStroke(CloudInk.Gold, 1f, 1.3f, 0f, floatArrayOf(23f, 123f, 13f, 37f, 95f, 7f, 140f, 28f)),
    )
    val riverHead = listOf(
        CloudStroke(CloudInk.Wash, 0.65f, 0f, 0f, floatArrayOf(-60f, 25f, 69f, 92f, 82f, 22f, 169f, 54f, 226f, 75f, 256f, 14f, 358f, 39f, 274f, 35f, 221f, 107f, 158f, 67f, 100f, 30f, 53f, 107f, -60f, 25f)),
        CloudStroke(CloudInk.Ink, 0.92f, 0f, 0f, floatArrayOf(-40f, 44f, 99f, 109f, 130f, -2f, 211f, 53f, 268f, 92f, 292f, 32f, 390f, 40f, 290f, 39f, 268f, 94f, 209f, 56f, 130f, 5f, 99f, 112f, -40f, 44f)),
    )
    val riverTail = listOf(
        CloudStroke(CloudInk.Tip, 1f, 1.2f, 0.5f, floatArrayOf(-39f, 56f, 63f, 93f, 83f, 49f, 127f, 55f, 196f, 65f, 213f, 23f, 239f, 25f, 261f, 27f, 256f, 50f, 243f, 48f, 236f, 47f, 236f, 38f, 242f, 39f)),
        CloudStroke(CloudInk.Gold, 1f, 1.45f, 1.45f, floatArrayOf(-24f, 61f, 79f, 9f, 182f, 103f, 260f, 54f, 301f, 28f, 351f, 29f, 382f, 48f)),
    )
    val crown = listOf(
        CloudStroke(CloudInk.Wash, 0.63f, 0f, 0f, floatArrayOf(443f, 78f, 335f, 99f, 372f, 198f, 247f, 212f, 395f, 208f, 371f, 110f, 443f, 78f)),
        CloudStroke(CloudInk.Tip, 1f, 1.3f, 0.3f, floatArrayOf(216f, 241f, 343f, 247f, 288f, 154f, 346f, 152f, 384f, 151f, 383f, 200f, 356f, 199f, 336f, 197f, 337f, 174f, 350f, 174f, 357f, 174f, 358f, 181f, 354f, 183f)),
        CloudStroke(CloudInk.Ink, 0.86f, 0f, 0f, floatArrayOf(254f, 215f, 352f, 228f, 380f, 136f, 418f, 128f, 380f, 143f, 349f, 231f, 254f, 215f)),
        CloudStroke(CloudInk.Gold, 1f, 1f, 1.1f, floatArrayOf(235f, 223f, 315f, 231f, 349f, 186f, 359f, 147f, 370f, 103f, 391f, 104f, 463f, 66f)),
    )
    val curl = listOf(
        CloudStroke(CloudInk.Wash, 0.51f, 0f, 0.9f, floatArrayOf(-72f, 51f, 7f, 103f, 31f, 48f, 77f, 57f, 43f, 58f, 18f, 97f, -72f, 51f)),
        CloudStroke(CloudInk.Wash, 0.85f, 0f, 0f, floatArrayOf(-39f, 112f, 4f, 110f, 13f, 59f, 65f, 65f, 108f, 70f, 95f, 40f, 130f, 47f, 109f, 49f, 124f, 77f, 74f, 82f, 16f, 88f, 39f, 123f, -39f, 112f)),
        CloudStroke(CloudInk.Ink, 1f, 1.15f, 0f, floatArrayOf(-19f, 91f, 17f, 94f, 13f, 48f, 50f, 58f, 54f, 43f, 72f, 38f, 84f, 49f, 97f, 29f, 126f, 33f, 132f, 48f, 162f, 37f, 165f, 70f, 149f, 75f, 134f, 80f, 131f, 61f, 143f, 62f)),
        CloudStroke(CloudInk.Tip, 1f, 1.28f, 0f, floatArrayOf(-22f, 98f, 18f, 102f, 21f, 50f, 65f, 65f, 96f, 75f, 100f, 40f, 125f, 47f, 151f, 55f, 129f, 87f, 113f, 71f, 107f, 63f, 116f, 54f, 122f, 60f, 124f, 62f, 121f, 65f, 120f, 64f)),
        CloudStroke(CloudInk.Ink, 1f, 0.86f, 0f, floatArrayOf(18f, 85f, 37f, 65f, 65f, 85f, 92f, 62f, 126f, 29f, 142f, 62f, 125f, 71f)),
        CloudStroke(CloudInk.Ink, 0.83f, 0f, 0f, floatArrayOf(-32f, 105f, 7f, 117f, 21f, 66f, 69f, 72f, 92f, 75f, 92f, 51f, 112f, 49f, 94f, 53f, 96f, 78f, 69f, 76f, 18f, 71f, 12f, 121f, -32f, 105f)),
        CloudStroke(CloudInk.Ink, 1f, 0.88f, 0.3f, floatArrayOf(-32f, 105f, 9f, 114f, 47f, 66f, 90f, 87f, 115f, 99f, 147f, 73f, 160f, 80f)),
    )
    val trail = listOf(
        CloudStroke(CloudInk.Wash, 0.74f, 0f, 0.84f, floatArrayOf(-48f, 83f, 29f, 64f, 79f, 139f, 176f, 78f, 253f, 30f, 328f, 109f, 403f, 10f, 330f, 131f, 235f, 55f, 185f, 94f, 103f, 149f, 18f, 82f, -48f, 83f)),
        CloudStroke(CloudInk.Ink, 1f, 0f, 0.84f, floatArrayOf(31f, 94f, 121f, 151f, 178f, 40f, 247f, 58f, 310f, 74f, 356f, 64f, 404f, 10f, 356f, 68f, 312f, 74f, 245f, 61f, 175f, 47f, 122f, 153f, 31f, 94f)),
        CloudStroke(CloudInk.Ink, 1f, 0.79f, 0.93f, floatArrayOf(50f, 116f, 165f, 130f, 164f, 38f, 254f, 55f, 312f, 66f, 351f, 54f, 385f, 36f)),
        CloudStroke(CloudInk.Gold, 1f, 1.14f, 1.63f, floatArrayOf(-31f, 108f, 79f, 45f, 97f, 157f, 201f, 85f, 252f, 49f, 309f, 103f, 375f, 46f)),
        CloudStroke(CloudInk.Gold, 1f, 0.69f, 1.74f, floatArrayOf(3f, 99f, 69f, 73f, 93f, 127f, 166f, 105f)),
    )
}

internal object CloudFeedback {
    const val pageShift = 6
    const val tabMs = 285
    const val sliderStepMs = 34
    const val sliderTravelMs = 215
    const val pinMs = 170
    const val seatMs = 470
    const val cutDelayMs = 114
    const val cutStepMs = 37
    const val cutPeakMs = 62
    const val cutEndMs = 241
    const val glazeMs = 396
    const val finishMs = 760
    const val plateMs = 140
    const val plateShift = 4
    const val cardLagMs = 1820
    const val gustPercent = 78
    const val tailMs = 128
    const val quietPercent = 54
    const val handoffMs = 180
    const val riseMs = 112
    const val focusMs = 96
    const val skeletonMs = 2450
    const val edgeWidth = 12
    const val inkMs = 210
    const val selectionStepMs = 18
}

internal object CloudCards {
    const val drift = 13f
    const val sway = 9f
    const val shine = 3.5f
    const val shineB = 4.2f
    const val shineC = 6f
    const val trace = 4.8f
    const val swayLead = 3f
    const val shineLead = 1.1f
    const val shineLeadB = 2.3f
    const val shineLeadC = 4.1f
    const val cycle = 336f
    private val goldDyesDay = arrayOf(Color(0xFF275C69), Color(0xFF5C8B92), Color(0xFFB18950), Color(0xFFEFCB8B), Color(0xFF112E45), Color(0xFF275C69), Color(0xFFB2CBC9), Color(0xFFF9F6E8), Color(0xFFAD874D), Color(0xFFFFDDA2), Color(0xFF8F6E3E), Color(0xFFF3F6F3), Color(0xFFFFFFFF), Color(0xFF5C7074), Color(0xFFFFF4C9), Color(0xFFB0C4C3), Color(0xFFFFFFFC), Color(0xFFD8E5E3))
    private val goldDyesNight = arrayOf(Color(0xFFC4DFDD), Color(0xFF6599A1), Color(0xFFFFDF99), Color(0xFFFFDF99), Color(0xFF13334C), Color(0xFF2B6574), Color(0xFFC4DFDD), Color(0xFFFFFFFF), Color(0xFFBE9455), Color(0xFFFFF3B2), Color(0xFFFFDF99), Color(0xFF1D3037), Color(0xFF4F6A6F), Color(0xFFCDE2E7), Color(0xFFFFFFDD), Color(0xFF355057), Color(0xFF334C56), Color(0xFF2D474E))
    private val chinaDyesDay = arrayOf(Color(0xFF3B6CAB), Color(0xFF739CCB), Color(0xFF547FB3), Color(0xFFD1E4FA), Color(0xFF15396E), Color(0xFF3B6CAB), Color(0xFFC4D9EB), Color(0xFFF8FBFF), Color(0xFF416DA1), Color(0xFFE3F2FF), Color(0xFF3D689A), Color(0xFFEAF0F6), Color(0xFFFFFFFF), Color(0xFF52647A), Color(0xFFFFFFFF), Color(0xFFB5CBE2), Color(0xFFFCFDFF), Color(0xFFDAE7F2))
    private val chinaDyesNight = arrayOf(Color(0xFFD8EFFF), Color(0xFF7FACDF), Color(0xFFE6FBFF), Color(0xFFE6FBFF), Color(0xFF173F79), Color(0xFF4177BC), Color(0xFFD8EFFF), Color(0xFFFFFFFF), Color(0xFF4878B1), Color(0xFFFAFFFF), Color(0xFFE6FBFF), Color(0xFF1C2B40), Color(0xFF405A7C), Color(0xFFCDE2E7), Color(0xFFFFFFFF), Color(0xFF334B6B), Color(0xFF31455F), Color(0xFF304765))
    private val cinnabarDyesDay = arrayOf(Color(0xFFB94A32), Color(0xFFCF7964), Color(0xFFB37A42), Color(0xFFFFD591), Color(0xFF752C24), Color(0xFFB94A32), Color(0xFFEFC1A5), Color(0xFFFFF8EA), Color(0xFFA05E40), Color(0xFFFFDB98), Color(0xFFA05439), Color(0xFFF6EFE6), Color(0xFFFFFFFF), Color(0xFF745F54), Color(0xFFFFF2C0), Color(0xFFE4B8AA), Color(0xFFFFFAF2), Color(0xFFF3DCCB))
    private val cinnabarDyesNight = arrayOf(Color(0xFFFFD4B6), Color(0xFFE4856E), Color(0xFFFFEAA0), Color(0xFFFFEAA0), Color(0xFF813028), Color(0xFFCC5137), Color(0xFFFFD4B6), Color(0xFFFFFFFF), Color(0xFFB06746), Color(0xFFFFF1A7), Color(0xFFFFEAA0), Color(0xFF352927), Color(0xFF8F6A60), Color(0xFFEBDACF), Color(0xFFFFFFD3), Color(0xFF5B3E36), Color(0xFF4A3A37), Color(0xFF563932))
    fun color(dye: CloudDye, palette: CloudPalette = CloudPalette.Gold, dark: Boolean): Color = when (palette) {
        CloudPalette.Gold -> (if (dark) goldDyesNight else goldDyesDay)[dye.ordinal]
        CloudPalette.China -> (if (dark) chinaDyesNight else chinaDyesDay)[dye.ordinal]
        CloudPalette.Cinnabar -> (if (dark) cinnabarDyesNight else cinnabarDyesDay)[dye.ordinal]
    }
    val rim = Color(0xFFFFDDA2) to Color(0xFFFFF3B2)
    val foil = Color(0xFFEFCB8B) to Color(0xFFFFDF99)
    val glint = Color(0xFFFFF4C9) to Color(0xFFFFFFDD)
    private val bank = listOf(
        CloudCardLine(2.8f,
            floatArrayOf(-12f, 212f, 27f, 230f, 48f, 198f, 83f, 199f, 63f, 194f, 66f, 166f, 90f, 164f, 93f, 145f, 125f, 134f, 145f, 149f, 157f, 128f, 191f, 125f, 210f, 139f, 221f, 126f, 243f, 125f, 256f, 130f, 280f, 140f, 307f, 119f, 295f, 98f, 289f, 85f, 268f, 87f, 268f, 98f, 268f, 111f, 286f, 106f, 281f, 98f, 299f, 108f, 275f, 126f, 259f, 115f, 239f, 102f, 250f, 71f, 277f, 65f, 279f, 42f, 306f, 28f, 325f, 40f, 336f, 2f, 381f, -5f, 405f, 19f, 428f, 0f, 472f, 15f, 473f, 40f, 500f, 20f, 518f, 33f, 533f, 43f, 533f, 43f, 539f, 266f, 539f, 266f, 539f, 266f, -12f, 266f, -12f, 266f)
        ),
        CloudCardLine(1.45f,
            floatArrayOf(23f, 218f, 60f, 221f, 55f, 207f, 105f, 205f, 178f, 202f, 169f, 164f, 143f, 162f, 112f, 158f, 110f, 190f, 135f, 188f, 144f, 187f, 144f, 173f, 136f, 179f),
            floatArrayOf(82f, 193f, 75f, 188f, 77f, 171f, 98f, 170f, 101f, 151f, 128f, 143f, 146f, 158f, 149f, 156f, 176f, 128f, 204f, 143f, 238f, 161f, 263f, 124f, 291f, 142f, 332f, 169f, 353f, 128f, 337f, 104f, 328f, 90f, 330f, 66f, 355f, 62f, 381f, 57f, 391f, 86f, 375f, 95f, 365f, 101f, 354f, 95f, 356f, 85f, 358f, 77f, 366f, 79f, 365f, 84f),
            floatArrayOf(252f, 99f, 247f, 74f, 291f, 57f, 309f, 84f, 315f, 93f, 313f, 110f, 302f, 120f, 257f, 157f, 214f, 107f, 182f, 177f, 158f, 228f, 89f, 214f, 69f, 222f),
            floatArrayOf(40f, 222f, 123f, 211f, 137f, 229f, 185f, 194f, 209f, 177f, 234f, 192f, 256f, 184f, 278f, 175f, 274f, 151f, 258f, 151f, 243f, 151f, 241f, 168f, 253f, 165f),
            floatArrayOf(255f, 112f, 241f, 95f, 262f, 65f, 287f, 78f, 317f, 93f, 293f, 133f, 258f, 125f),
            floatArrayOf(261f, 111f, 239f, 95f, 275f, 65f, 295f, 89f),
            floatArrayOf(102f, 202f, 71f, 194f, 95f, 157f, 117f, 172f, 87f, 178f, 105f, 202f, 129f, 193f, 137f, 198f, 161f, 187f, 151f, 173f),
            floatArrayOf(106f, 161f, 129f, 148f, 165f, 159f, 170f, 178f, 174f, 193f, 140f, 215f, 100f, 212f),
            floatArrayOf(168f, 163f, 200f, 169f, 211f, 150f, 188f, 145f, 170f, 142f, 161f, 154f, 172f, 157f),
            floatArrayOf(182f, 186f, 192f, 153f, 214f, 151f, 230f, 157f, 254f, 167f, 231f, 191f, 218f, 186f, 204f, 182f, 208f, 166f, 218f, 169f, 224f, 171f, 219f, 176f, 216f, 173f),
            floatArrayOf(199f, 190f, 179f, 163f, 229f, 149f, 227f, 173f),
            floatArrayOf(198f, 197f, 219f, 187f, 235f, 205f, 256f, 194f, 293f, 177f, 271f, 141f, 262f, 146f),
            floatArrayOf(272f, 185f, 290f, 152f, 303f, 201f, 340f, 175f, 367f, 154f, 337f, 119f, 361f, 109f, 388f, 121f, 409f, 91f, 396f, 67f, 373f, 27f, 299f, 60f, 322f, 97f, 337f, 122f, 306f, 139f, 292f, 139f),
            floatArrayOf(281f, 63f, 298f, 19f, 339f, 69f, 347f, 35f, 357f, 5f, 395f, 14f, 399f, 29f, 413f, 19f, 437f, 16f, 452f, 31f),
            floatArrayOf(323f, 47f, 335.67f, 37.67f, 345.67f, 37.67f, 353f, 47f, 372.33f, 35.67f, 388.67f, 38.33f, 402f, 55f, 427f, 29f, 472f, 33f, 483f, 64f),
            floatArrayOf(291f, 56f, 319f, 50f, 317f, 65f, 311f, 72f, 299f, 83f, 339f, 104f, 320f, 125f),
            floatArrayOf(301f, 62f, 307f, 65.33f, 308f, 69.33f, 304f, 74f),
            floatArrayOf(301f, 137f, 385f, 109f, 275f, 88f, 342f, 62f),
            floatArrayOf(349f, 77f, 327f, 111f, 395f, 114f, 386f, 79f),
            floatArrayOf(351f, 83f, 351.67f, 70.33f, 357.33f, 66f, 368f, 70f, 378.67f, 74f, 379.67f, 80.67f, 371f, 90f),
            floatArrayOf(344f, 101f, 363f, 138f, 424f, 100f, 399f, 63f, 387f, 45f, 367f, 45f, 357f, 50f),
            floatArrayOf(351f, 40f, 383f, 59f, 373f, 5f, 407f, 32f, 428f, 18f, 443f, 39f, 459f, 37f),
            floatArrayOf(304f, 151f, 326f, 165f, 357f, 147f, 347f, 121f),
            floatArrayOf(285f, 169f, 348f, 195f, 345f, 149f, 380f, 146f, 427f, 141f, 439f, 171f, 465f, 157f),
            floatArrayOf(385f, 120f, 415f, 115f, 417f, 55f, 455f, 61f, 490f, 67f, 487f, 111f, 453f, 108f, 436f, 107f, 433f, 89f, 444f, 82f, 457f, 74f, 468f, 87f, 457f, 92f),
            floatArrayOf(418f, 39f, 430f, 42f, 422f, 62f, 401f, 63f),
            floatArrayOf(366f, 140f, 417f, 124f, 419f, 65f, 452f, 68f, 479f, 70f, 480f, 107f, 453f, 102f, 432f, 98f, 450f, 81f, 455f, 88f),
            floatArrayOf(368f, 150f, 393.33f, 124f, 414f, 116.33f, 430f, 127f, 444f, 135f, 458f, 133f, 472f, 121f),
            floatArrayOf(394f, 151f, 430f, 143f, 476f, 129f, 482f, 142f),
            floatArrayOf(278f, 188f, 304f, 212f, 324f, 186f, 363f, 176f, 394f, 168f, 412f, 180f, 423f, 198f, 431f, 211f, 422f, 229f, 401f, 227f, 387.67f, 224.33f, 382.33f, 218.33f, 385f, 209f),
            floatArrayOf(90f, 231f, 127.33f, 221f, 161.33f, 218f, 192f, 222f, 234f, 233f, 229f, 197f, 292f, 209f),
            floatArrayOf(345f, 29f, 360.33f, 11f, 376.67f, 6.33f, 394f, 15f)
        ),
    )
    private val wisp = listOf(
        CloudCardLine(1.6f,
            floatArrayOf(0f, 60f, 42f, 59f, 49f, 36f, 87f, 45f, 104f, 50f, 126f, 47f, 135f, 32f, 127f, 14f, 145f, 4f, 158f, 12f, 167f, -2f, 194f, -3f, 200f, 14f, 221f, 9f, 230f, 28f, 218f, 41f, 230f, 53f, 213f, 69f, 196f, 60f, 187f, 73f, 168f, 74f, 156f, 64f, 145f, 68f, 137f, 65f, 130f, 61f, 101f, 59f, 96f, 76f, 68f, 72f, 94f, 69f, 91f, 57f, 105f, 58f, 62f, 48f, 42f, 74f, 0f, 60f)
        ),
        CloudCardLine(2.1f,
            floatArrayOf(7f, 61f, 54f, 61f, 46f, 39f, 99f, 51f, 134f, 58f, 143f, 22f, 162f, 25f, 185f, 28f, 171f, 53f, 160f, 46f, 156f, 43f, 159f, 38f, 162f, 41f),
            floatArrayOf(200f, 14f, 186f, 14f, 179f, 32f, 188f, 43f, 195f, 52f, 205f, 44f, 203f, 36f, 202f, 32f, 196f, 33f, 198f, 36f),
            floatArrayOf(143f, 33f, 137f, 20.33f, 140.67f, 16f, 154f, 20f, 160.67f, 20.67f, 166.67f, 18.33f, 172f, 13f, 180f, 7f, 186.67f, 7.67f, 192f, 15f)
        ),
        CloudCardLine(1.15f,
            floatArrayOf(46f, 59f, 89f, 45f, 96f, 62f, 125f, 53f, 141f, 48f, 152f, 19f, 166f, 33f, 172f, 39f, 163f, 45f, 164f, 38f),
            floatArrayOf(99f, 62f, 113f, 54f, 133f, 65f, 149f, 37f, 145f, 54f, 165f, 61f, 176f, 45f, 190f, 23f, 158f, 15f, 152f, 26f),
            floatArrayOf(135f, 55f, 141.67f, 47.67f, 148f, 47.33f, 154f, 54f, 166.67f, 61.33f, 176.67f, 57.33f, 184f, 42f, 184f, 54.67f, 191.33f, 59f, 206f, 55f),
            floatArrayOf(158f, 60f, 171.33f, 64f, 180.67f, 61.67f, 186f, 53f),
            floatArrayOf(205f, 51f, 225f, 40f, 211f, 21f, 201f, 22f, 188f, 22f, 186f, 39f, 195f, 40f),
            floatArrayOf(99f, 64f, 116f, 54f, 134f, 65f, 141f, 55f),
            floatArrayOf(175f, 18f, 179.67f, 12.67f, 183.67f, 12.33f, 187f, 17f)
        ),
    )
    private val plume = listOf(
        CloudCardLine(2f,
            floatArrayOf(-3f, 115f, 48f, 108f, 46f, 74f, 100f, 85f, 127f, 91f, 136f, 82f, 142f, 73f, 118f, 84f, 94f, 68f, 77f, 80f, 93f, 58f, 112f, 70f, 122f, 57f, 116f, 39f, 134f, 22f, 155f, 27f, 166f, 2f, 205f, -4f, 224f, 14f, 248f, 6f, 271f, 17f, 276f, 37f, 300f, 32f, 318f, 51f, 313f, 70f, 341f, 77f, 345f, 106f, 326f, 118f, 311f, 128f, 302f, 119f, 286f, 128f, 274f, 144f, 245f, 143f, 231f, 131f, 203f, 149f, 168f, 139f, 166f, 118f, 134f, 127f, 115f, 97f, 81f, 110f, 71f, 114f, 63f, 120f, 48f, 119f, 65f, 116f, 62f, 106f, 80f, 102f, 50f, 102f, 39f, 122f, -3f, 115f)
        ),
        CloudCardLine(2.2f,
            floatArrayOf(29f, 110f, 65f, 99f, 62f, 82f, 113f, 91f, 150f, 98f, 166f, 64f, 185f, 54f, 211f, 39f, 239f, 49f, 242f, 72f, 245f, 99f, 213f, 112f, 198f, 97f, 188f, 88f, 192f, 72f, 205f, 70f, 214f, 68f, 221f, 78f, 214f, 83f),
            floatArrayOf(125f, 53f, 125f, 42f, 133f, 34f, 143f, 37f, 143f, 43f, 147f, 46f, 154f, 46f, 171f, 46f, 173f, 11f, 210f, 25f),
            floatArrayOf(264f, 60f, 277f, 39f, 302f, 42f, 305f, 63f, 310f, 91f, 275f, 100f, 267f, 82f, 261f, 70f, 274f, 61f, 281f, 68f, 284f, 71f, 281f, 76f, 278f, 74f),
            floatArrayOf(173f, 119f, 180f, 113f, 171f, 106f, 162f, 110f, 150f, 116f, 141f, 109f, 132f, 107f),
            floatArrayOf(242f, 131f, 263f, 140f, 277f, 127f, 276f, 116f, 295f, 123f, 301f, 109f, 311f, 112f, 322f, 114f, 329f, 102f, 321f, 94f)
        ),
        CloudCardLine(1.35f,
            floatArrayOf(32f, 112f, 61f, 105f, 73f, 88f, 108f, 96f, 156f, 108f, 166f, 70f, 188f, 59f, 209f, 47f, 233f, 55f, 236f, 72f, 241f, 93f, 216f, 106f, 202f, 94f, 194f, 87f, 198f, 76f, 205f, 75f, 211f, 74f, 211f, 79f, 208f, 80f),
            floatArrayOf(67f, 99f, 93f, 91f, 113f, 106f, 130f, 103f, 163f, 97f, 172f, 68f, 193f, 63f, 219f, 54f, 238f, 78f, 219f, 90f, 210f, 96f, 199f, 85f, 209f, 84f),
            floatArrayOf(140f, 107f, 181f, 104f, 170f, 72f, 197f, 68f),
            floatArrayOf(190f, 78f, 180f, 89f, 193f, 110f, 212f, 111f, 244f, 114f, 257f, 75f, 239f, 57f, 226f, 43f, 236f, 28f, 253f, 34f, 261f, 37f, 261f, 46f, 256f, 48f, 249f, 50f, 246f, 43f, 251f, 42f),
            floatArrayOf(223f, 42f, 219f, 31f, 240f, 18f, 254f, 28f, 266f, 36f, 271f, 50f, 259f, 55f, 248f, 59f, 239f, 46f, 244f, 40f),
            floatArrayOf(188f, 92f, 190f, 111f, 221f, 125f, 239f, 107f, 251f, 95f, 254f, 82f, 253f, 69f, 254f, 60f, 262f, 63f, 267f, 59f),
            floatArrayOf(310f, 74f, 314f, 105f, 273f, 113f, 261f, 84f, 263f, 108f, 294f, 112f, 306f, 99f, 314f, 90f, 326f, 94f, 323f, 101f),
            floatArrayOf(284f, 104f, 288f, 118f, 261f, 119f, 253f, 105f, 254f, 129f, 218f, 139f, 198f, 126f, 184f, 118f, 185f, 100f, 169f, 100f),
            floatArrayOf(181f, 106f, 189f, 130f, 210f, 135f, 229f, 129f),
            floatArrayOf(83f, 109f, 105f, 98f, 121f, 111f, 139f, 114f),
            floatArrayOf(126f, 59f, 136f, 68f, 154f, 66f, 167f, 52f, 179f, 37f, 191f, 29f, 213f, 36f),
            floatArrayOf(136f, 58f, 153f, 68f, 178f, 38f, 185f, 33f, 202f, 20f, 216f, 39f, 233f, 23f, 244f, 13f, 263f, 23f, 268f, 36f),
            floatArrayOf(160f, 27f, 169f, 8f, 203f, 3f, 218f, 17f),
            floatArrayOf(158f, 34f, 171f, 17f, 184f, 11f, 203f, 14f)
        ),
        CloudCardLine(0.9f,
            floatArrayOf(92f, 73f, 107f, 66f, 136f, 85f, 157f, 62f),
            floatArrayOf(99f, 70f, 113f, 67f, 124f, 76f, 143f, 68f),
            floatArrayOf(141f, 32f, 121f, 39f, 126f, 55f, 139f, 56f, 151f, 57f, 157f, 50f, 163f, 45f),
            floatArrayOf(147f, 53f, 130f, 56f, 129f, 38f, 139f, 40f),
            floatArrayOf(164f, 60f, 178f, 48f, 191f, 35f, 215f, 41f),
            floatArrayOf(179f, 53f, 190f, 41f, 207f, 41f, 216f, 44f),
            floatArrayOf(238f, 20f, 227f, 20f, 220f, 28f, 211f, 25f),
            floatArrayOf(174f, 96f, 195f, 96f, 190f, 130f, 218f, 128f),
            floatArrayOf(185f, 100f, 197f, 106f, 200f, 120f, 216f, 120f, 241f, 119f, 248f, 96f, 254f, 86f),
            floatArrayOf(193f, 111f, 212f, 143f, 247f, 116f, 259f, 99f),
            floatArrayOf(282f, 62f, 275f, 57f, 261f, 65f, 262f, 76f, 263f, 97f, 294f, 102f, 305f, 84f),
            floatArrayOf(252f, 56f, 257f, 77f, 287f, 29f, 298f, 58f),
            floatArrayOf(227f, 41f, 234f, 48f, 241f, 40f, 239f, 32f),
            floatArrayOf(251f, 125f, 259f, 113f, 266f, 132f, 273f, 121f)
        ),
        CloudCardLine(0f,
            floatArrayOf(65f, 94f, 108f, 71f, 143f, 121f, 185f, 54f, 149f, 124f, 102f, 76f, 65f, 94f),
            floatArrayOf(220f, 101f, 184f, 112f, 183f, 69f, 207f, 70f, 188f, 74f, 190f, 108f, 220f, 101f),
            floatArrayOf(120f, 57f, 128.67f, 69.67f, 138.67f, 72.33f, 150f, 65f, 127.33f, 81.67f, 106f, 84f, 86f, 72f, 102f, 71.33f, 113.33f, 66.33f, 120f, 57f),
            floatArrayOf(265f, 86f, 272.33f, 92f, 280f, 95f, 288f, 95f, 277.33f, 99f, 269.67f, 96f, 265f, 86f)
        ),
    )
    private val relief = listOf(
        CloudCardLine(1.1f,
            floatArrayOf(-12f, 122f, 52f, 129f, 47f, 97f, 90f, 104f, 134f, 111f, 115f, 75f, 137f, 69f, 153f, 64f, 162f, 84f, 147f, 87f, 142f, 88f, 139f, 83f, 142f, 80f),
            floatArrayOf(18f, 125f, 56f, 124f, 53f, 101f, 86f, 112f, 124f, 125f, 125f, 100f, 146f, 97f, 182f, 91f, 186f, 55f, 164f, 44f, 172f, 25f, 198f, 27f, 209f, 41f),
            floatArrayOf(63f, 101f, 84f, 96f, 95f, 103f, 107f, 90f, 88f, 82f, 96f, 62f, 110f, 61f, 111f, 41f, 138f, 33f, 150f, 44f, 146f, 19f, 181f, 3f, 201f, 20f, 211.67f, 9.33f, 225.67f, 8.67f, 243f, 18f),
            floatArrayOf(92f, 99f, 58f, 109f, 58f, 81f, 83f, 77f, 84f, 56f, 96f, 54f, 107f, 57f),
            floatArrayOf(63f, 94f, 41f, 102f, 26f, 93f, 10f, 103f),
            floatArrayOf(70f, 88f, 45f, 97f, 42f, 81f, 24f, 99f),
            floatArrayOf(16f, 113f, 48f, 98f, 70f, 121f, 78f, 86f, 81f, 72f, 90f, 97f, 89f, 97f),
            floatArrayOf(102f, 87f, 103f, 63f, 120f, 51f, 142f, 53f, 176f, 55f, 181f, 93f, 155f, 99f, 130f, 105f, 155f, 124f, 177f, 110f, 188f, 104f, 179f, 84f, 197f, 83f),
            floatArrayOf(109f, 86f, 108f, 72f, 126f, 56f, 144f, 60f, 169f, 65f, 167f, 89f, 152f, 91f),
            floatArrayOf(105f, 95f, 119f, 94f, 117f, 64f, 142f, 65f),
            floatArrayOf(154f, 36f, 174f, 9f, 204f, 23f, 199f, 50f, 192f, 81f, 175f, 58f, 182f, 48f, 185.33f, 43.33f, 188.67f, 42.67f, 192f, 46f),
            floatArrayOf(202f, 22f, 225f, 36f, 211f, 68f, 194f, 70f, 169.33f, 73.33f, 164.67f, 86f, 180f, 108f),
            floatArrayOf(144f, 102f, 96f, 135f, 168f, 140f, 185f, 115f, 191f, 104.33f, 198.33f, 98.67f, 207f, 98f),
            floatArrayOf(62f, 118f, 87f, 109f, 102f, 139f, 130f, 112f),
            floatArrayOf(100f, 118f, 141f, 124f, 118f, 154f, 171f, 145f),
            floatArrayOf(34f, 133f, 85f, 115f, 96f, 148f, 135f, 135f)
        ),
    )
    private val river = listOf(
        CloudCardLine(1.05f,
            floatArrayOf(-3f, 117f, 54f, 110f, 50f, 79f, 97f, 86f, 129f, 91f, 138f, 47f, 164f, 46f, 181f, 45f, 187f, 63f, 178f, 71f, 167f, 81f, 158f, 70f, 166f, 65f)
        ),
    )
    private val sparkA = listOf(
        CloudCardLine(0f,
            floatArrayOf(59.1f, 30.6f, 59.1f, 30.6f, 59.6f, 30.1f, 59.6f, 30.1f, 59.6f, 30.1f, 60.2f, 30.6f, 60.2f, 30.6f, 60.2f, 30.6f, 59.7f, 31f, 59.7f, 31f),
            floatArrayOf(171.1f, 57.6f, 171.1f, 57.6f, 172.3f, 57.1f, 172.3f, 57.1f, 172.3f, 57.1f, 172.9f, 58.3f, 172.9f, 58.3f, 172.9f, 58.3f, 171.7f, 58.7f, 171.7f, 58.7f),
            alpha = 0.4f
        ),
        CloudCardLine(0f,
            floatArrayOf(114.2f, 37.4f, 114.2f, 37.4f, 116.1f, 36.9f, 116.1f, 36.9f, 116.1f, 36.9f, 116.7f, 38.8f, 116.7f, 38.8f, 116.7f, 38.8f, 114.8f, 39.2f, 114.8f, 39.2f),
            floatArrayOf(119.5f, 28.1f, 119.5f, 28.1f, 120.5f, 27.6f, 120.5f, 27.6f, 120.5f, 27.6f, 121.1f, 28.6f, 121.1f, 28.6f, 121.1f, 28.6f, 120.1f, 29f, 120.1f, 29f),
            floatArrayOf(167.1f, 100f, 167.1f, 100f, 168.1f, 99.5f, 168.1f, 99.5f, 168.1f, 99.5f, 168.7f, 100.5f, 168.7f, 100.5f, 168.7f, 100.5f, 167.7f, 100.9f, 167.7f, 100.9f),
            floatArrayOf(78.2f, 74f, 78.2f, 74f, 78.6f, 73.5f, 78.6f, 73.5f, 78.6f, 73.5f, 79.2f, 73.9f, 79.2f, 73.9f, 79.2f, 73.9f, 78.8f, 74.3f, 78.8f, 74.3f),
            floatArrayOf(141f, 22.1f, 141f, 22.1f, 141.3f, 21.6f, 141.3f, 21.6f, 141.3f, 21.6f, 141.9f, 21.9f, 141.9f, 21.9f, 141.9f, 21.9f, 141.6f, 22.3f, 141.6f, 22.3f),
            alpha = 0.8f
        ),
        CloudCardLine(0f,
            floatArrayOf(163.2f, 62.6f, 163.2f, 62.6f, 163.6f, 62.1f, 163.6f, 62.1f, 163.6f, 62.1f, 164.2f, 62.5f, 164.2f, 62.5f, 164.2f, 62.5f, 163.8f, 62.9f, 163.8f, 62.9f),
            floatArrayOf(104.6f, 44.3f, 104.6f, 44.3f, 104.9f, 43.8f, 104.9f, 43.8f, 104.9f, 43.8f, 105.5f, 44.1f, 105.5f, 44.1f, 105.5f, 44.1f, 105.2f, 44.5f, 105.2f, 44.5f),
            alpha = 0.3f
        ),
        CloudCardLine(0f,
            floatArrayOf(83.9f, 72.1f, 83.9f, 72.1f, 84.2f, 71.6f, 84.2f, 71.6f, 84.2f, 71.6f, 84.8f, 71.9f, 84.8f, 71.9f, 84.8f, 71.9f, 84.5f, 72.3f, 84.5f, 72.3f),
            floatArrayOf(161.2f, 80.1f, 161.2f, 80.1f, 161.7f, 79.6f, 161.7f, 79.6f, 161.7f, 79.6f, 162.3f, 80.1f, 162.3f, 80.1f, 162.3f, 80.1f, 161.8f, 80.5f, 161.8f, 80.5f),
            alpha = 0.7f
        ),
        CloudCardLine(0f,
            floatArrayOf(70f, 34.7f, 70f, 34.7f, 70.5f, 34.2f, 70.5f, 34.2f, 70.5f, 34.2f, 71.1f, 34.7f, 71.1f, 34.7f, 71.1f, 34.7f, 70.6f, 35.1f, 70.6f, 35.1f),
            floatArrayOf(79.8f, 95.1f, 79.8f, 95.1f, 81.6f, 94.6f, 81.6f, 94.6f, 81.6f, 94.6f, 82.2f, 96.4f, 82.2f, 96.4f, 82.2f, 96.4f, 80.4f, 96.8f, 80.4f, 96.8f),
            floatArrayOf(139.9f, 99.8f, 139.9f, 99.8f, 140.2f, 99.3f, 140.2f, 99.3f, 140.2f, 99.3f, 140.8f, 99.6f, 140.8f, 99.6f, 140.8f, 99.6f, 140.5f, 100f, 140.5f, 100f),
            alpha = 0.9f
        ),
        CloudCardLine(0f,
            floatArrayOf(87.1f, 57.4f, 87.1f, 57.4f, 87.6f, 56.9f, 87.6f, 56.9f, 87.6f, 56.9f, 88.2f, 57.4f, 88.2f, 57.4f, 88.2f, 57.4f, 87.7f, 57.8f, 87.7f, 57.8f),
            floatArrayOf(98f, 74.5f, 98f, 74.5f, 98.4f, 74f, 98.4f, 74f, 98.4f, 74f, 99f, 74.4f, 99f, 74.4f, 99f, 74.4f, 98.6f, 74.8f, 98.6f, 74.8f),
            alpha = 0.5f
        ),
        CloudCardLine(0f,
            floatArrayOf(116.1f, 73.6f, 116.1f, 73.6f, 116.4f, 73.1f, 116.4f, 73.1f, 116.4f, 73.1f, 117f, 73.4f, 117f, 73.4f, 117f, 73.4f, 116.7f, 73.8f, 116.7f, 73.8f),
            alpha = 1f
        ),
        CloudCardLine(0f,
            floatArrayOf(79.8f, 85.6f, 79.8f, 85.6f, 80.1f, 85.1f, 80.1f, 85.1f, 80.1f, 85.1f, 80.7f, 85.4f, 80.7f, 85.4f, 80.7f, 85.4f, 80.4f, 85.8f, 80.4f, 85.8f),
            floatArrayOf(88.1f, 40.3f, 88.1f, 40.3f, 88.6f, 39.8f, 88.6f, 39.8f, 88.6f, 39.8f, 89.2f, 40.3f, 89.2f, 40.3f, 89.2f, 40.3f, 88.7f, 40.7f, 88.7f, 40.7f),
            alpha = 0.6f
        ),
    )
    private val sparkB = listOf(
        CloudCardLine(0f,
            floatArrayOf(60.8f, 34.3f, 60.8f, 34.3f, 61.2f, 33.8f, 61.2f, 33.8f, 61.2f, 33.8f, 61.8f, 34.2f, 61.8f, 34.2f, 61.8f, 34.2f, 61.4f, 34.6f, 61.4f, 34.6f),
            floatArrayOf(61.7f, 102.6f, 61.7f, 102.6f, 62.2f, 102.1f, 62.2f, 102.1f, 62.2f, 102.1f, 62.8f, 102.6f, 62.8f, 102.6f, 62.8f, 102.6f, 62.3f, 103f, 62.3f, 103f),
            alpha = 0.6f
        ),
        CloudCardLine(0f,
            floatArrayOf(150.7f, 82.2f, 150.7f, 82.2f, 151f, 81.7f, 151f, 81.7f, 151f, 81.7f, 151.6f, 82f, 151.6f, 82f, 151.6f, 82f, 151.3f, 82.4f, 151.3f, 82.4f),
            floatArrayOf(92.4f, 65.3f, 92.4f, 65.3f, 93.4f, 64.8f, 93.4f, 64.8f, 93.4f, 64.8f, 94f, 65.8f, 94f, 65.8f, 94f, 65.8f, 93f, 66.2f, 93f, 66.2f),
            floatArrayOf(117.1f, 47.8f, 117.1f, 47.8f, 117.4f, 47.3f, 117.4f, 47.3f, 117.4f, 47.3f, 118f, 47.6f, 118f, 47.6f, 118f, 47.6f, 117.7f, 48f, 117.7f, 48f),
            alpha = 0.3f
        ),
        CloudCardLine(0f,
            floatArrayOf(148.5f, 55.5f, 148.5f, 55.5f, 149f, 55f, 149f, 55f, 149f, 55f, 149.6f, 55.5f, 149.6f, 55.5f, 149.6f, 55.5f, 149.1f, 55.9f, 149.1f, 55.9f),
            floatArrayOf(166.7f, 46.8f, 166.7f, 46.8f, 167f, 46.3f, 167f, 46.3f, 167f, 46.3f, 167.6f, 46.6f, 167.6f, 46.6f, 167.6f, 46.6f, 167.3f, 47f, 167.3f, 47f),
            floatArrayOf(153.8f, 59.9f, 153.8f, 59.9f, 154.3f, 59.4f, 154.3f, 59.4f, 154.3f, 59.4f, 154.9f, 59.9f, 154.9f, 59.9f, 154.9f, 59.9f, 154.4f, 60.3f, 154.4f, 60.3f),
            floatArrayOf(112.1f, 26.1f, 112.1f, 26.1f, 112.5f, 25.6f, 112.5f, 25.6f, 112.5f, 25.6f, 113.1f, 26f, 113.1f, 26f, 113.1f, 26f, 112.7f, 26.4f, 112.7f, 26.4f),
            floatArrayOf(83.1f, 102.2f, 83.1f, 102.2f, 83.9f, 101.7f, 83.9f, 101.7f, 83.9f, 101.7f, 84.5f, 102.5f, 84.5f, 102.5f, 84.5f, 102.5f, 83.7f, 102.9f, 83.7f, 102.9f),
            alpha = 0.5f
        ),
        CloudCardLine(0f,
            floatArrayOf(129.1f, 73.7f, 129.1f, 73.7f, 129.4f, 73.2f, 129.4f, 73.2f, 129.4f, 73.2f, 130f, 73.5f, 130f, 73.5f, 130f, 73.5f, 129.7f, 73.9f, 129.7f, 73.9f),
            floatArrayOf(123.7f, 40f, 123.7f, 40f, 124.1f, 39.5f, 124.1f, 39.5f, 124.1f, 39.5f, 124.7f, 39.9f, 124.7f, 39.9f, 124.7f, 39.9f, 124.3f, 40.3f, 124.3f, 40.3f),
            alpha = 0.9f
        ),
        CloudCardLine(0f,
            floatArrayOf(175.9f, 85.6f, 175.9f, 85.6f, 176.3f, 85.1f, 176.3f, 85.1f, 176.3f, 85.1f, 176.9f, 85.5f, 176.9f, 85.5f, 176.9f, 85.5f, 176.5f, 85.9f, 176.5f, 85.9f),
            alpha = 0.4f
        ),
        CloudCardLine(0f,
            floatArrayOf(179.1f, 70.7f, 179.1f, 70.7f, 179.4f, 70.2f, 179.4f, 70.2f, 179.4f, 70.2f, 180f, 70.5f, 180f, 70.5f, 180f, 70.5f, 179.7f, 70.9f, 179.7f, 70.9f),
            floatArrayOf(157.6f, 92.7f, 157.6f, 92.7f, 158.9f, 92.2f, 158.9f, 92.2f, 158.9f, 92.2f, 159.5f, 93.5f, 159.5f, 93.5f, 159.5f, 93.5f, 158.2f, 93.9f, 158.2f, 93.9f),
            alpha = 0.8f
        ),
        CloudCardLine(0f,
            floatArrayOf(118f, 100.4f, 118f, 100.4f, 118.5f, 99.9f, 118.5f, 99.9f, 118.5f, 99.9f, 119.1f, 100.4f, 119.1f, 100.4f, 119.1f, 100.4f, 118.6f, 100.8f, 118.6f, 100.8f),
            floatArrayOf(176f, 90.2f, 176f, 90.2f, 176.5f, 89.7f, 176.5f, 89.7f, 176.5f, 89.7f, 177.1f, 90.2f, 177.1f, 90.2f, 177.1f, 90.2f, 176.6f, 90.6f, 176.6f, 90.6f),
            floatArrayOf(122.5f, 29.7f, 122.5f, 29.7f, 122.8f, 29.2f, 122.8f, 29.2f, 122.8f, 29.2f, 123.4f, 29.5f, 123.4f, 29.5f, 123.4f, 29.5f, 123.1f, 29.9f, 123.1f, 29.9f),
            alpha = 0.7f
        ),
        CloudCardLine(0f,
            floatArrayOf(122.3f, 47.4f, 122.3f, 47.4f, 123f, 46.9f, 123f, 46.9f, 123f, 46.9f, 123.6f, 47.6f, 123.6f, 47.6f, 123.6f, 47.6f, 122.9f, 48f, 122.9f, 48f),
            alpha = 1f
        ),
    )
    private val sparkC = listOf(
        CloudCardLine(0f,
            floatArrayOf(119.9f, 106.3f, 119.9f, 106.3f, 120.2f, 105.8f, 120.2f, 105.8f, 120.2f, 105.8f, 120.8f, 106.1f, 120.8f, 106.1f, 120.8f, 106.1f, 120.5f, 106.5f, 120.5f, 106.5f),
            floatArrayOf(106.5f, 73.3f, 106.5f, 73.3f, 107.8f, 72.8f, 107.8f, 72.8f, 107.8f, 72.8f, 108.4f, 74.1f, 108.4f, 74.1f, 108.4f, 74.1f, 107.1f, 74.5f, 107.1f, 74.5f),
            floatArrayOf(137.1f, 105.5f, 137.1f, 105.5f, 137.5f, 105f, 137.5f, 105f, 137.5f, 105f, 138.1f, 105.4f, 138.1f, 105.4f, 138.1f, 105.4f, 137.7f, 105.8f, 137.7f, 105.8f),
            alpha = 0.8f
        ),
        CloudCardLine(0f,
            floatArrayOf(109.3f, 37.6f, 109.3f, 37.6f, 109.6f, 37.1f, 109.6f, 37.1f, 109.6f, 37.1f, 110.2f, 37.4f, 110.2f, 37.4f, 110.2f, 37.4f, 109.9f, 37.8f, 109.9f, 37.8f),
            floatArrayOf(152.4f, 71.7f, 152.4f, 71.7f, 153.1f, 71.2f, 153.1f, 71.2f, 153.1f, 71.2f, 153.7f, 71.9f, 153.7f, 71.9f, 153.7f, 71.9f, 153f, 72.3f, 153f, 72.3f),
            floatArrayOf(94.7f, 98.3f, 94.7f, 98.3f, 95f, 97.8f, 95f, 97.8f, 95f, 97.8f, 95.6f, 98.1f, 95.6f, 98.1f, 95.6f, 98.1f, 95.3f, 98.5f, 95.3f, 98.5f),
            alpha = 0.7f
        ),
        CloudCardLine(0f,
            floatArrayOf(76.9f, 53.2f, 76.9f, 53.2f, 77.8f, 52.7f, 77.8f, 52.7f, 77.8f, 52.7f, 78.4f, 53.6f, 78.4f, 53.6f, 78.4f, 53.6f, 77.5f, 54f, 77.5f, 54f),
            alpha = 0.4f
        ),
        CloudCardLine(0f,
            floatArrayOf(174.6f, 80.4f, 174.6f, 80.4f, 174.9f, 79.9f, 174.9f, 79.9f, 174.9f, 79.9f, 175.5f, 80.2f, 175.5f, 80.2f, 175.5f, 80.2f, 175.2f, 80.6f, 175.2f, 80.6f),
            floatArrayOf(82.9f, 88.7f, 82.9f, 88.7f, 83.2f, 88.2f, 83.2f, 88.2f, 83.2f, 88.2f, 83.8f, 88.5f, 83.8f, 88.5f, 83.8f, 88.5f, 83.5f, 88.9f, 83.5f, 88.9f),
            floatArrayOf(78.6f, 67.4f, 78.6f, 67.4f, 79f, 66.9f, 79f, 66.9f, 79f, 66.9f, 79.6f, 67.3f, 79.6f, 67.3f, 79.6f, 67.3f, 79.2f, 67.7f, 79.2f, 67.7f),
            alpha = 0.5f
        ),
        CloudCardLine(0f,
            floatArrayOf(95.1f, 40.8f, 95.1f, 40.8f, 95.5f, 40.3f, 95.5f, 40.3f, 95.5f, 40.3f, 96.1f, 40.7f, 96.1f, 40.7f, 96.1f, 40.7f, 95.7f, 41.1f, 95.7f, 41.1f),
            floatArrayOf(132.2f, 54.1f, 132.2f, 54.1f, 132.6f, 53.6f, 132.6f, 53.6f, 132.6f, 53.6f, 133.2f, 54f, 133.2f, 54f, 133.2f, 54f, 132.8f, 54.4f, 132.8f, 54.4f),
            floatArrayOf(93.6f, 58.6f, 93.6f, 58.6f, 93.9f, 58.1f, 93.9f, 58.1f, 93.9f, 58.1f, 94.5f, 58.4f, 94.5f, 58.4f, 94.5f, 58.4f, 94.2f, 58.8f, 94.2f, 58.8f),
            floatArrayOf(118.5f, 33.6f, 118.5f, 33.6f, 120.8f, 33.1f, 120.8f, 33.1f, 120.8f, 33.1f, 121.4f, 35.4f, 121.4f, 35.4f, 121.4f, 35.4f, 119.1f, 35.8f, 119.1f, 35.8f),
            alpha = 0.9f
        ),
        CloudCardLine(0f,
            floatArrayOf(76.5f, 72.3f, 76.5f, 72.3f, 77.9f, 71.8f, 77.9f, 71.8f, 77.9f, 71.8f, 78.5f, 73.2f, 78.5f, 73.2f, 78.5f, 73.2f, 77.1f, 73.6f, 77.1f, 73.6f),
            floatArrayOf(134.1f, 103.1f, 134.1f, 103.1f, 134.4f, 102.6f, 134.4f, 102.6f, 134.4f, 102.6f, 135f, 102.9f, 135f, 102.9f, 135f, 102.9f, 134.7f, 103.3f, 134.7f, 103.3f),
            alpha = 0.3f
        ),
        CloudCardLine(0f,
            floatArrayOf(144.9f, 70.7f, 144.9f, 70.7f, 146f, 70.2f, 146f, 70.2f, 146f, 70.2f, 146.6f, 71.3f, 146.6f, 71.3f, 146.6f, 71.3f, 145.5f, 71.7f, 145.5f, 71.7f),
            floatArrayOf(138f, 40.2f, 138f, 40.2f, 138.6f, 39.7f, 138.6f, 39.7f, 138.6f, 39.7f, 139.2f, 40.3f, 139.2f, 40.3f, 139.2f, 40.3f, 138.6f, 40.7f, 138.6f, 40.7f),
            alpha = 1f
        ),
        CloudCardLine(0f,
            floatArrayOf(60.4f, 38.9f, 60.4f, 38.9f, 60.8f, 38.4f, 60.8f, 38.4f, 60.8f, 38.4f, 61.4f, 38.8f, 61.4f, 38.8f, 61.4f, 38.8f, 61f, 39.2f, 61f, 39.2f),
            alpha = 0.6f
        ),
    )
    private val fleck = listOf(
        CloudCardLine(0f,
            floatArrayOf(72.1f, 60.4f, 72.1f, 60.4f, 74f, 59.9f, 74f, 59.9f, 74f, 59.9f, 74.6f, 61.8f, 74.6f, 61.8f, 74.6f, 61.8f, 72.7f, 62.2f, 72.7f, 62.2f),
            floatArrayOf(102.7f, 92.9f, 102.7f, 92.9f, 103f, 92.4f, 103f, 92.4f, 103f, 92.4f, 103.6f, 92.7f, 103.6f, 92.7f, 103.6f, 92.7f, 103.3f, 93.1f, 103.3f, 93.1f),
            floatArrayOf(180.1f, 39.5f, 180.1f, 39.5f, 181.9f, 39f, 181.9f, 39f, 181.9f, 39f, 182.5f, 40.8f, 182.5f, 40.8f, 182.5f, 40.8f, 180.7f, 41.2f, 180.7f, 41.2f),
            floatArrayOf(137f, 105f, 137f, 105f, 137.3f, 104.5f, 137.3f, 104.5f, 137.3f, 104.5f, 137.9f, 104.8f, 137.9f, 104.8f, 137.9f, 104.8f, 137.6f, 105.2f, 137.6f, 105.2f),
            alpha = 0.8f
        ),
        CloudCardLine(0f,
            floatArrayOf(135.4f, 44.8f, 135.4f, 44.8f, 136.1f, 44.3f, 136.1f, 44.3f, 136.1f, 44.3f, 136.7f, 45f, 136.7f, 45f, 136.7f, 45f, 136f, 45.4f, 136f, 45.4f),
            floatArrayOf(136.2f, 68.3f, 136.2f, 68.3f, 136.5f, 67.8f, 136.5f, 67.8f, 136.5f, 67.8f, 137.1f, 68.1f, 137.1f, 68.1f, 137.1f, 68.1f, 136.8f, 68.5f, 136.8f, 68.5f),
            floatArrayOf(181.2f, 64.5f, 181.2f, 64.5f, 181.5f, 64f, 181.5f, 64f, 181.5f, 64f, 182.1f, 64.3f, 182.1f, 64.3f, 182.1f, 64.3f, 181.8f, 64.7f, 181.8f, 64.7f),
            floatArrayOf(175.7f, 80.8f, 175.7f, 80.8f, 176.1f, 80.3f, 176.1f, 80.3f, 176.1f, 80.3f, 176.7f, 80.7f, 176.7f, 80.7f, 176.7f, 80.7f, 176.3f, 81.1f, 176.3f, 81.1f),
            alpha = 0.9f
        ),
        CloudCardLine(0f,
            floatArrayOf(184.3f, 115.9f, 184.3f, 115.9f, 186f, 115.4f, 186f, 115.4f, 186f, 115.4f, 186.6f, 117.1f, 186.6f, 117.1f, 186.6f, 117.1f, 184.9f, 117.5f, 184.9f, 117.5f),
            floatArrayOf(123.1f, 97.6f, 123.1f, 97.6f, 123.4f, 97.1f, 123.4f, 97.1f, 123.4f, 97.1f, 124f, 97.4f, 124f, 97.4f, 124f, 97.4f, 123.7f, 97.8f, 123.7f, 97.8f),
            floatArrayOf(111.4f, 38f, 111.4f, 38f, 111.7f, 37.5f, 111.7f, 37.5f, 111.7f, 37.5f, 112.3f, 37.8f, 112.3f, 37.8f, 112.3f, 37.8f, 112f, 38.2f, 112f, 38.2f),
            alpha = 0.6f
        ),
        CloudCardLine(0f,
            floatArrayOf(164.9f, 97.9f, 164.9f, 97.9f, 165.2f, 97.4f, 165.2f, 97.4f, 165.2f, 97.4f, 165.8f, 97.7f, 165.8f, 97.7f, 165.8f, 97.7f, 165.5f, 98.1f, 165.5f, 98.1f),
            floatArrayOf(88.2f, 92.9f, 88.2f, 92.9f, 88.5f, 92.4f, 88.5f, 92.4f, 88.5f, 92.4f, 89.1f, 92.7f, 89.1f, 92.7f, 89.1f, 92.7f, 88.8f, 93.1f, 88.8f, 93.1f),
            floatArrayOf(150.3f, 113.8f, 150.3f, 113.8f, 150.7f, 113.3f, 150.7f, 113.3f, 150.7f, 113.3f, 151.3f, 113.7f, 151.3f, 113.7f, 151.3f, 113.7f, 150.9f, 114.1f, 150.9f, 114.1f),
            alpha = 0.5f
        ),
        CloudCardLine(0f,
            floatArrayOf(111.9f, 89.6f, 111.9f, 89.6f, 113.6f, 89.1f, 113.6f, 89.1f, 113.6f, 89.1f, 114.2f, 90.8f, 114.2f, 90.8f, 114.2f, 90.8f, 112.5f, 91.2f, 112.5f, 91.2f),
            floatArrayOf(102.9f, 41.4f, 102.9f, 41.4f, 104f, 40.9f, 104f, 40.9f, 104f, 40.9f, 104.6f, 42f, 104.6f, 42f, 104.6f, 42f, 103.5f, 42.4f, 103.5f, 42.4f),
            floatArrayOf(141.8f, 61.9f, 141.8f, 61.9f, 142.1f, 61.4f, 142.1f, 61.4f, 142.1f, 61.4f, 142.7f, 61.7f, 142.7f, 61.7f, 142.7f, 61.7f, 142.4f, 62.1f, 142.4f, 62.1f),
            floatArrayOf(124.7f, 89.1f, 124.7f, 89.1f, 125.6f, 88.6f, 125.6f, 88.6f, 125.6f, 88.6f, 126.2f, 89.5f, 126.2f, 89.5f, 126.2f, 89.5f, 125.3f, 89.9f, 125.3f, 89.9f),
            alpha = 0.4f
        ),
        CloudCardLine(0f,
            floatArrayOf(136.3f, 86.9f, 136.3f, 86.9f, 138.2f, 86.4f, 138.2f, 86.4f, 138.2f, 86.4f, 138.8f, 88.3f, 138.8f, 88.3f, 138.8f, 88.3f, 136.9f, 88.7f, 136.9f, 88.7f),
            floatArrayOf(125.7f, 98.4f, 125.7f, 98.4f, 126.1f, 97.9f, 126.1f, 97.9f, 126.1f, 97.9f, 126.7f, 98.3f, 126.7f, 98.3f, 126.7f, 98.3f, 126.3f, 98.7f, 126.3f, 98.7f),
            floatArrayOf(154.5f, 47f, 154.5f, 47f, 154.9f, 46.5f, 154.9f, 46.5f, 154.9f, 46.5f, 155.5f, 46.9f, 155.5f, 46.9f, 155.5f, 46.9f, 155.1f, 47.3f, 155.1f, 47.3f),
            floatArrayOf(184.9f, 88.7f, 184.9f, 88.7f, 185.4f, 88.2f, 185.4f, 88.2f, 185.4f, 88.2f, 186f, 88.7f, 186f, 88.7f, 186f, 88.7f, 185.5f, 89.1f, 185.5f, 89.1f),
            floatArrayOf(101.4f, 79.1f, 101.4f, 79.1f, 102.3f, 78.6f, 102.3f, 78.6f, 102.3f, 78.6f, 102.9f, 79.5f, 102.9f, 79.5f, 102.9f, 79.5f, 102f, 79.9f, 102f, 79.9f),
            alpha = 0.7f
        ),
        CloudCardLine(0f,
            floatArrayOf(72.1f, 46.6f, 72.1f, 46.6f, 72.4f, 46.1f, 72.4f, 46.1f, 72.4f, 46.1f, 73f, 46.4f, 73f, 46.4f, 73f, 46.4f, 72.7f, 46.8f, 72.7f, 46.8f),
            floatArrayOf(165.3f, 95.6f, 165.3f, 95.6f, 165.6f, 95.1f, 165.6f, 95.1f, 165.6f, 95.1f, 166.2f, 95.4f, 166.2f, 95.4f, 166.2f, 95.4f, 165.9f, 95.8f, 165.9f, 95.8f),
            alpha = 0.2f
        ),
        CloudCardLine(0f,
            floatArrayOf(134.3f, 76.1f, 134.3f, 76.1f, 134.6f, 75.6f, 134.6f, 75.6f, 134.6f, 75.6f, 135.2f, 75.9f, 135.2f, 75.9f, 135.2f, 75.9f, 134.9f, 76.3f, 134.9f, 76.3f),
            floatArrayOf(177.5f, 102.7f, 177.5f, 102.7f, 177.8f, 102.2f, 177.8f, 102.2f, 177.8f, 102.2f, 178.4f, 102.5f, 178.4f, 102.5f, 178.4f, 102.5f, 178.1f, 102.9f, 178.1f, 102.9f),
            floatArrayOf(115.2f, 41f, 115.2f, 41f, 115.5f, 40.5f, 115.5f, 40.5f, 115.5f, 40.5f, 116.1f, 40.8f, 116.1f, 40.8f, 116.1f, 40.8f, 115.8f, 41.2f, 115.8f, 41.2f),
            alpha = 1f
        ),
        CloudCardLine(0f,
            floatArrayOf(181.2f, 83.6f, 181.2f, 83.6f, 182.2f, 83.1f, 182.2f, 83.1f, 182.2f, 83.1f, 182.8f, 84.1f, 182.8f, 84.1f, 182.8f, 84.1f, 181.8f, 84.5f, 181.8f, 84.5f),
            floatArrayOf(117.2f, 116f, 117.2f, 116f, 117.6f, 115.5f, 117.6f, 115.5f, 117.6f, 115.5f, 118.2f, 115.9f, 118.2f, 115.9f, 118.2f, 115.9f, 117.8f, 116.3f, 117.8f, 116.3f),
            alpha = 0.3f
        ),
    )
    private val fibres = CloudWeave(25f, 13f, -20f, -6, 20, 3, 34,
        CloudCardLine(0.55f,
            floatArrayOf(0f, 2f, 3.3f, 1.3f, 7.3f, 1.3f, 12f, 2f, 16.7f, 2.7f, 21f, 2.7f, 25f, 2f),
            floatArrayOf(0f, 5f, 0f, 5f, 13f, 5f, 25f, 5f),
            floatArrayOf(0f, 8f, 8f, 8f, 17f, 8f, 25f, 8f),
            floatArrayOf(0f, 11f, 4f, 10.3f, 8.7f, 10.3f, 13f, 11f, 17.3f, 11.7f, 21.3f, 11.7f, 25f, 11f),
            alpha = 0.3f
        ))
    private val damask = CloudWeave(16f, 16f, 32f, 2, 22, -10, 7,
        CloudCardLine(0.75f,
            floatArrayOf(0f, 8f, 0f, 8f, 5f, 8f, 5f, 8f, 5f, 8f, 5f, 3f, 5f, 3f, 5f, 3f, 11f, 3f, 11f, 3f, 11f, 3f, 11f, 5f, 11f, 5f, 11f, 5f, 7f, 5f, 7f, 5f, 7f, 5f, 7f, 11f, 7f, 11f, 7f, 11f, 13f, 11f, 13f, 11f, 13f, 11f, 13f, 7f, 13f, 7f, 13f, 7f, 16f, 7f, 16f, 7f),
            floatArrayOf(8f, 0f, 8f, 0f, 8f, 1f, 8f, 1f, 8f, 1f, 13f, 1f, 13f, 1f, 13f, 1f, 13f, 5f, 13f, 5f, 13f, 5f, 16f, 5f, 16f, 5f),
            floatArrayOf(0f, 4f, 0f, 4f, 3f, 4f, 3f, 4f, 3f, 4f, 3f, 0f, 3f, 0f),
            floatArrayOf(2f, 8f, 2f, 8f, 2f, 13f, 2f, 13f, 2f, 13f, 11f, 13f, 11f, 13f, 11f, 13f, 11f, 16f, 11f, 16f),
            floatArrayOf(5f, 13f, 5f, 13f, 5f, 16f, 5f, 16f),
            floatArrayOf(0f, 11f, 0f, 11f, 0f, 16f, 0f, 16f),
            floatArrayOf(13f, 14f, 13f, 14f, 16f, 14f, 16f, 14f),
            alpha = 0.25f
        ))
    private val fishscale = CloudWeave(30f, 16f, 0f, -2, 12, -2, 10,
        CloudCardLine(0.8f,
            floatArrayOf(0f, 16f, 0f, -4f, 30f, -4f, 30f, 16f),
            floatArrayOf(3f, 16f, 3f, 0f, 27f, 0f, 27f, 16f),
            floatArrayOf(6f, 16f, 6f, 4f, 24f, 4f, 24f, 16f),
            floatArrayOf(9f, 16f, 9f, 8f, 21f, 8f, 21f, 16f),
            floatArrayOf(12f, 16f, 12f, 12f, 18f, 12f, 18f, 16f),
            floatArrayOf(-15f, 8f, -15f, -12f, 15f, -12f, 15f, 8f),
            floatArrayOf(-12f, 8f, -12f, -8f, 12f, -8f, 12f, 8f),
            floatArrayOf(-9f, 8f, -9f, -4f, 9f, -4f, 9f, 8f),
            floatArrayOf(-6f, 8f, -6f, 0f, 6f, 0f, 6f, 8f),
            floatArrayOf(-3f, 8f, -3f, 4f, 3f, 4f, 3f, 8f),
            alpha = 0.25f
        ))
    val running = listOf(
        CloudCardLayer(bank, CloudDye.Pale, CloudDye.Cut, 0.74f, 58f, 11f, 0.36f, 0.59f, 0f, CloudCardEffect.Still, fibres),
        CloudCardLayer(wisp, CloudDye.Snow, CloudDye.Cut, 1f, 31f, 56f, 0.77f, 0.65f, -14f, CloudCardEffect.Still, null),
        CloudCardLayer(plume, CloudDye.Blue, CloudDye.Rim, 1f, 31f, 82f, 0.57f, 0.58f, -17f, CloudCardEffect.Still, damask),
        CloudCardLayer(plume, CloudDye.Deep, CloudDye.Rim, 1f, 12f, 111f, 0.76f, 0.64f, -15f, CloudCardEffect.Still, fishscale),
        CloudCardLayer(wisp, CloudDye.Snow, CloudDye.Cut, 1f, 56f, 121f, 0.67f, 0.63f, -10f, CloudCardEffect.Still, null),
        CloudCardLayer(river, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Trace, null),
        CloudCardLayer(sparkA, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Shine, null),
        CloudCardLayer(sparkB, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Shine, null),
        CloudCardLayer(sparkC, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Shine, null),
    )
    val waiting = listOf(
        CloudCardLayer(bank, CloudDye.Pale, CloudDye.Iron, 0.43f, 67f, 33f, 0.35f, 0.49f, 0f, CloudCardEffect.Still, fibres),
        CloudCardLayer(plume, CloudDye.Snow, CloudDye.Gilt, 1f, 12f, 84f, 0.64f, 0.56f, -13f, CloudCardEffect.Still, fibres),
        CloudCardLayer(wisp, CloudDye.Gilt, CloudDye.Snow, 1f, 47f, 107f, 0.73f, 0.66f, -13f, CloudCardEffect.Still, null),
        CloudCardLayer(wisp, CloudDye.Porcelain, CloudDye.Gilt, 1f, 88f, 120f, 0.62f, 0.62f, -9f, CloudCardEffect.Still, null),
        CloudCardLayer(fleck, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Still, null),
    )
    val idle = listOf(
        CloudCardLayer(plume, CloudDye.Porcelain, CloudDye.Azure, 0.6f, 8f, 70f, 0.65f, 0.64f, -14f, CloudCardEffect.Still, fibres),
        CloudCardLayer(wisp, CloudDye.Pale, CloudDye.Azure, 0.7f, 15f, 119f, 0.93f, 0.72f, -12f, CloudCardEffect.Still, null),
    )
    val carved = listOf(
        CloudCardLayer(relief, null, CloudDye.High, 0.47f, -18.1f, 35.8f, 1.19f, 0.88f, 2f, CloudCardEffect.Emboss, null),
        CloudCardLayer(relief, null, CloudDye.Sub, 0.47f, -19f, 34f, 1.19f, 0.88f, 2f, CloudCardEffect.Still, null),
    )
    val lineRunning = listOf(
        CloudCardLayer(relief, null, CloudDye.High, 1f, -14.1f, -6.2f, 1.08f, 1.1f, -2f, CloudCardEffect.Emboss, null),
        CloudCardLayer(relief, null, CloudDye.Azure, 1f, -15f, -8f, 1.08f, 1.1f, -2f, CloudCardEffect.Still, null),
        CloudCardLayer(river, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Trace, null),
        CloudCardLayer(sparkA, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Shine, null),
        CloudCardLayer(sparkB, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Shine, null),
        CloudCardLayer(sparkC, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Shine, null),
    )
    val lineWaiting = listOf(
        CloudCardLayer(relief, null, CloudDye.High, 1f, 1.9f, 20.8f, 1f, 0.86f, -11f, CloudCardEffect.Emboss, null),
        CloudCardLayer(relief, null, CloudDye.Gilt, 1f, 1f, 19f, 1f, 0.86f, -11f, CloudCardEffect.Still, null),
        CloudCardLayer(fleck, null, CloudDye.Gilt, 1f, 0f, 0f, 1f, 1f, 0f, CloudCardEffect.Still, null),
    )
    val lineIdle = listOf(
        CloudCardLayer(relief, null, CloudDye.High, 0.48f, -17.1f, 6.8f, 1.16f, 1.07f, 3f, CloudCardEffect.Emboss, null),
        CloudCardLayer(relief, null, CloudDye.Sub, 0.48f, -18f, 5f, 1.16f, 1.07f, 3f, CloudCardEffect.Still, null),
    )
    val reliefRunning = listOf(
        CloudCardLayer(relief, null, CloudDye.High, 1f, -14.1f, -6.2f, 1.08f, 1.1f, -2f, CloudCardEffect.Emboss, null),
        CloudCardLayer(relief, null, CloudDye.Sub, 1f, -15f, -8f, 1.08f, 1.1f, -2f, CloudCardEffect.Still, null),
    )
    val reliefWaiting = listOf(
        CloudCardLayer(relief, null, CloudDye.High, 0.7f, 1.9f, 20.8f, 1f, 0.86f, -11f, CloudCardEffect.Emboss, null),
        CloudCardLayer(relief, null, CloudDye.Sub, 0.7f, 1f, 19f, 1f, 0.86f, -11f, CloudCardEffect.Still, null),
    )
    val reliefIdle = listOf(
        CloudCardLayer(relief, null, CloudDye.High, 0.7f, -17.1f, 6.8f, 1.16f, 1.07f, 3f, CloudCardEffect.Emboss, null),
        CloudCardLayer(relief, null, CloudDye.Sub, 0.7f, -18f, 5f, 1.16f, 1.07f, 3f, CloudCardEffect.Still, null),
    )
    val reliefCarved = listOf(
        CloudCardLayer(relief, null, CloudDye.High, 0.7f, -18.1f, 35.8f, 1.19f, 0.88f, 2f, CloudCardEffect.Emboss, null),
        CloudCardLayer(relief, null, CloudDye.Sub, 0.7f, -19f, 34f, 1.19f, 0.88f, 2f, CloudCardEffect.Still, null),
    )
}

internal object CloudOrnaments {
    val roundelArm = CloudCardLine(12.4f,
            floatArrayOf(-31f, -36f, -41f, -37f, -41f, -23f, -28f, -23f, -8f, -23f, -9f, -47f, 9f, -45f, 28f, -43f, 27f, -19f, 12f, -19f, 1f, -19f, 0f, -32f, 9f, -32f, 12f, -32f, 14f, -29f, 12f, -27f)
        )
    val roundelSatellite = CloudCardLine(8.4f,
            floatArrayOf(-8f, -44f, -3f, -61f, 18f, -69f, 28f, -58f, 33f, -52f, 26f, -48f, 23f, -52f),
            floatArrayOf(-32f, -42f, -45f, -48f, -33f, -61f, -24f, -55f, -18f, -50f, -24f, -45f, -27f, -49f)
        )
    val roundelFine = CloudCardLine(1.55f,
            floatArrayOf(-20f, -31f, -19.33f, -37.67f, -21.33f, -41.33f, -26f, -42f),
            floatArrayOf(-14f, -41f, -14f, -58f, -1f, -56f, 1f, -65f),
            floatArrayOf(-31f, -60f, -22f, -63f, -13f, -59f, -8f, -70f),
            floatArrayOf(-25f, -63f, -17f, -63f, -12.67f, -65.33f, -12f, -70f),
            floatArrayOf(29f, -47f, 35f, -43f, 34.33f, -36f, 27f, -26f, 31f, -36f, 25f, -41f, 20f, -46f),
            floatArrayOf(33f, -46f, 37.67f, -44.67f, 38f, -40.67f, 34f, -34f)
        )
    val roundelFill = CloudCardLine(0f,
            floatArrayOf(-41f, -29f, -48f, -43f, -28f, -37f, -27f, -46f, -26f, -37f, -40f, -42f, -41f, -29f),
            floatArrayOf(-1f, -20f, 1.67f, -16.67f, 5.67f, -14f, 11f, -12f, 3.67f, -11.33f, -0.33f, -14f, -1f, -20f),
            floatArrayOf(32f, -50f, 41.33f, -48f, 42.33f, -42.33f, 35f, -33f, 40.33f, -41f, 39.33f, -46.67f, 32f, -50f)
        )
    val roundelCore = CloudCardLine(2.25f,
            floatArrayOf(-10f, 9f, -5f, 18f, 12f, 15f, 13f, 1f, 14f, -13f, -5f, -17f, -10f, -6f, -15f, 4f, -4f, 12f, 4f, 6f, 11f, 0f, 2f, -8f, -3f, -3f, -6f, 0.4f, -2f, 4f, 1f, 2f),
            floatArrayOf(-14f, -8f, -16.67f, -1.33f, -15.33f, 4f, -10f, 8f),
            floatArrayOf(2f, -10f, 13f, -5f, 10f, 11f, -6f, 10f)
        )
    val knotBody = CloudCardLine(0f,
            floatArrayOf(0f, 10f, -9f, 0f, -16f, 12f, -26f, 5f, -34f, -1f, -28f, -12f, -20f, -9f, -20f, -16f, -12f, -20f, -7f, -18f, -2.33f, -22.67f, 2.33f, -22.67f, 7f, -18f, 12f, -20f, 20f, -16f, 20f, -9f, 28f, -12f, 34f, -1f, 26f, 5f, 16f, 12f, 9f, 0f, 0f, 10f)
        )
    val knotHook = CloudCardLine(1.26f,
            floatArrayOf(0f, 7f, -9f, -3f, -18f, 10f, -25f, 2f, -31f, -6f, -18f, -10f, -19f, -3f, -19f, 0f, -23f, 0f, -23f, -2f),
            floatArrayOf(-20f, -9f, -12f, -8f, -14f, 2f, -21f, 2f),
            floatArrayOf(-17f, -10f, -15.67f, -14.67f, -12.67f, -16.33f, -8f, -15f, -5.33f, -14.33f, -2.67f, -15.33f, 0f, -18f),
            floatArrayOf(-14f, -7f, -12f, -20f, 7f, -10f, -4f, -5f, -7f, -4f, -9f, -8f, -6f, -8f),
            floatArrayOf(0f, 4f, -2.67f, 1.33f, -6.67f, 0.33f, -12f, 1f, -10.67f, -3f, -11f, -6f, -13f, -8f)
        )
    val knotDiamond = CloudCardLine(0f,
            floatArrayOf(-6f, 13f, -3.33f, 13f, -1.33f, 12f, 0f, 10f, 1.33f, 12f, 3.33f, 13f, 6f, 13f, 3.33f, 13.67f, 1.33f, 15.33f, 0f, 18f, -1.33f, 15.33f, -3.33f, 13.67f, -6f, 13f)
        )
    val sealDustCrown = listOf(
        CloudCardLine(0f,
            floatArrayOf(254.1f, 70f, 254.1f, 70f, 254.6f, 69.5f, 254.6f, 69.5f, 254.6f, 69.5f, 255.2f, 70f, 255.2f, 70f, 255.2f, 70f, 254.7f, 70.4f, 254.7f, 70.4f),
            floatArrayOf(291f, 61.2f, 291f, 61.2f, 291.4f, 60.7f, 291.4f, 60.7f, 291.4f, 60.7f, 292f, 61.1f, 292f, 61.1f, 292f, 61.1f, 291.6f, 61.5f, 291.6f, 61.5f),
            floatArrayOf(329.9f, 65.3f, 329.9f, 65.3f, 330.3f, 64.8f, 330.3f, 64.8f, 330.3f, 64.8f, 330.9f, 65.2f, 330.9f, 65.2f, 330.9f, 65.2f, 330.5f, 65.6f, 330.5f, 65.6f),
            alpha = 0.4f
        ),
        CloudCardLine(0f,
            floatArrayOf(275.7f, 68f, 275.7f, 68f, 276.1f, 67.5f, 276.1f, 67.5f, 276.1f, 67.5f, 276.7f, 67.9f, 276.7f, 67.9f, 276.7f, 67.9f, 276.3f, 68.3f, 276.3f, 68.3f),
            floatArrayOf(282.8f, 69.9f, 282.8f, 69.9f, 285.6f, 69.4f, 285.6f, 69.4f, 285.6f, 69.4f, 286.2f, 72.2f, 286.2f, 72.2f, 286.2f, 72.2f, 283.4f, 72.6f, 283.4f, 72.6f),
            floatArrayOf(261.9f, 37.5f, 261.9f, 37.5f, 263.7f, 37f, 263.7f, 37f, 263.7f, 37f, 264.3f, 38.8f, 264.3f, 38.8f, 264.3f, 38.8f, 262.5f, 39.2f, 262.5f, 39.2f),
            floatArrayOf(262.7f, 57.3f, 262.7f, 57.3f, 263.1f, 56.8f, 263.1f, 56.8f, 263.1f, 56.8f, 263.7f, 57.2f, 263.7f, 57.2f, 263.7f, 57.2f, 263.3f, 57.6f, 263.3f, 57.6f),
            alpha = 0.3f
        ),
        CloudCardLine(0f,
            floatArrayOf(272.3f, 56.1f, 272.3f, 56.1f, 272.7f, 55.6f, 272.7f, 55.6f, 272.7f, 55.6f, 273.3f, 56f, 273.3f, 56f, 273.3f, 56f, 272.9f, 56.4f, 272.9f, 56.4f),
            floatArrayOf(334.4f, 44.2f, 334.4f, 44.2f, 334.8f, 43.7f, 334.8f, 43.7f, 334.8f, 43.7f, 335.4f, 44.1f, 335.4f, 44.1f, 335.4f, 44.1f, 335f, 44.5f, 335f, 44.5f),
            floatArrayOf(270f, 61f, 270f, 61f, 270.5f, 60.5f, 270.5f, 60.5f, 270.5f, 60.5f, 271.1f, 61f, 271.1f, 61f, 271.1f, 61f, 270.6f, 61.4f, 270.6f, 61.4f),
            alpha = 0.5f
        ),
        CloudCardLine(0f,
            floatArrayOf(302f, 48.6f, 302f, 48.6f, 302.9f, 48.1f, 302.9f, 48.1f, 302.9f, 48.1f, 303.5f, 49f, 303.5f, 49f, 303.5f, 49f, 302.6f, 49.4f, 302.6f, 49.4f),
            alpha = 0.2f
        ),
        CloudCardLine(0f,
            floatArrayOf(314.6f, 54.8f, 314.6f, 54.8f, 315f, 54.3f, 315f, 54.3f, 315f, 54.3f, 315.6f, 54.7f, 315.6f, 54.7f, 315.6f, 54.7f, 315.2f, 55.1f, 315.2f, 55.1f),
            floatArrayOf(305.2f, 65.9f, 305.2f, 65.9f, 305.6f, 65.4f, 305.6f, 65.4f, 305.6f, 65.4f, 306.2f, 65.8f, 306.2f, 65.8f, 306.2f, 65.8f, 305.8f, 66.2f, 305.8f, 66.2f),
            floatArrayOf(305.7f, 60.3f, 305.7f, 60.3f, 306.1f, 59.8f, 306.1f, 59.8f, 306.1f, 59.8f, 306.7f, 60.2f, 306.7f, 60.2f, 306.7f, 60.2f, 306.3f, 60.6f, 306.3f, 60.6f),
            alpha = 0.6f
        ),
        CloudCardLine(0f,
            floatArrayOf(281.4f, 60.5f, 281.4f, 60.5f, 283.7f, 60f, 283.7f, 60f, 283.7f, 60f, 284.3f, 62.3f, 284.3f, 62.3f, 284.3f, 62.3f, 282f, 62.7f, 282f, 62.7f),
            floatArrayOf(255.8f, 51.7f, 255.8f, 51.7f, 256.3f, 51.2f, 256.3f, 51.2f, 256.3f, 51.2f, 256.9f, 51.7f, 256.9f, 51.7f, 256.9f, 51.7f, 256.4f, 52.1f, 256.4f, 52.1f),
            alpha = 0.9f
        ),
        CloudCardLine(0f,
            floatArrayOf(303.1f, 47.1f, 303.1f, 47.1f, 303.5f, 46.6f, 303.5f, 46.6f, 303.5f, 46.6f, 304.1f, 47f, 304.1f, 47f, 304.1f, 47f, 303.7f, 47.4f, 303.7f, 47.4f),
            alpha = 0.7f
        ),
    )
    val sealDustHemA = listOf(
        CloudCardLine(0f,
            floatArrayOf(107.2f, 42.3f, 107.2f, 42.3f, 108.5f, 41.8f, 108.5f, 41.8f, 108.5f, 41.8f, 109.1f, 43.1f, 109.1f, 43.1f, 109.1f, 43.1f, 107.8f, 43.5f, 107.8f, 43.5f),
            floatArrayOf(144f, 71.2f, 144f, 71.2f, 144.5f, 70.7f, 144.5f, 70.7f, 144.5f, 70.7f, 145.1f, 71.2f, 145.1f, 71.2f, 145.1f, 71.2f, 144.6f, 71.6f, 144.6f, 71.6f),
            floatArrayOf(219.5f, 28.3f, 219.5f, 28.3f, 220.3f, 27.8f, 220.3f, 27.8f, 220.3f, 27.8f, 220.9f, 28.6f, 220.9f, 28.6f, 220.9f, 28.6f, 220.1f, 29f, 220.1f, 29f),
            floatArrayOf(231.9f, 95.2f, 231.9f, 95.2f, 232.3f, 94.7f, 232.3f, 94.7f, 232.3f, 94.7f, 232.9f, 95.1f, 232.9f, 95.1f, 232.9f, 95.1f, 232.5f, 95.5f, 232.5f, 95.5f),
            alpha = 0.8f
        ),
        CloudCardLine(0f,
            floatArrayOf(215.5f, 63.6f, 215.5f, 63.6f, 215.9f, 63.1f, 215.9f, 63.1f, 215.9f, 63.1f, 216.5f, 63.5f, 216.5f, 63.5f, 216.5f, 63.5f, 216.1f, 63.9f, 216.1f, 63.9f),
            floatArrayOf(193f, 37.7f, 193f, 37.7f, 193.4f, 37.2f, 193.4f, 37.2f, 193.4f, 37.2f, 194f, 37.6f, 194f, 37.6f, 194f, 37.6f, 193.6f, 38f, 193.6f, 38f),
            floatArrayOf(124f, 92.4f, 124f, 92.4f, 124.4f, 91.9f, 124.4f, 91.9f, 124.4f, 91.9f, 125f, 92.3f, 125f, 92.3f, 125f, 92.3f, 124.6f, 92.7f, 124.6f, 92.7f),
            alpha = 0.5f
        ),
        CloudCardLine(0f,
            floatArrayOf(171f, 75.9f, 171f, 75.9f, 173.1f, 75.4f, 173.1f, 75.4f, 173.1f, 75.4f, 173.7f, 77.5f, 173.7f, 77.5f, 173.7f, 77.5f, 171.6f, 77.9f, 171.6f, 77.9f),
            floatArrayOf(145f, 90.3f, 145f, 90.3f, 146.4f, 89.8f, 146.4f, 89.8f, 146.4f, 89.8f, 147f, 91.2f, 147f, 91.2f, 147f, 91.2f, 145.6f, 91.6f, 145.6f, 91.6f),
            alpha = 0.7f
        ),
        CloudCardLine(0f,
            floatArrayOf(241.3f, 78.3f, 241.3f, 78.3f, 241.7f, 77.8f, 241.7f, 77.8f, 241.7f, 77.8f, 242.3f, 78.2f, 242.3f, 78.2f, 242.3f, 78.2f, 241.9f, 78.6f, 241.9f, 78.6f),
            floatArrayOf(142.7f, 66.1f, 142.7f, 66.1f, 143.2f, 65.6f, 143.2f, 65.6f, 143.2f, 65.6f, 143.8f, 66.1f, 143.8f, 66.1f, 143.8f, 66.1f, 143.3f, 66.5f, 143.3f, 66.5f),
            floatArrayOf(211.7f, 87f, 211.7f, 87f, 212.3f, 86.5f, 212.3f, 86.5f, 212.3f, 86.5f, 212.9f, 87.1f, 212.9f, 87.1f, 212.9f, 87.1f, 212.3f, 87.5f, 212.3f, 87.5f),
            floatArrayOf(122.9f, 80.8f, 122.9f, 80.8f, 124.1f, 80.3f, 124.1f, 80.3f, 124.1f, 80.3f, 124.7f, 81.5f, 124.7f, 81.5f, 124.7f, 81.5f, 123.5f, 81.9f, 123.5f, 81.9f),
            floatArrayOf(170.2f, 44.4f, 170.2f, 44.4f, 171.2f, 43.9f, 171.2f, 43.9f, 171.2f, 43.9f, 171.8f, 44.9f, 171.8f, 44.9f, 171.8f, 44.9f, 170.8f, 45.3f, 170.8f, 45.3f),
            alpha = 0.9f
        ),
        CloudCardLine(0f,
            floatArrayOf(199.1f, 60.9f, 199.1f, 60.9f, 200.4f, 60.4f, 200.4f, 60.4f, 200.4f, 60.4f, 201f, 61.7f, 201f, 61.7f, 201f, 61.7f, 199.7f, 62.1f, 199.7f, 62.1f),
            floatArrayOf(107.9f, 47.9f, 107.9f, 47.9f, 109.8f, 47.4f, 109.8f, 47.4f, 109.8f, 47.4f, 110.4f, 49.3f, 110.4f, 49.3f, 110.4f, 49.3f, 108.5f, 49.7f, 108.5f, 49.7f),
            alpha = 0.6f
        ),
        CloudCardLine(0f,
            floatArrayOf(221.6f, 97.5f, 221.6f, 97.5f, 222.1f, 97f, 222.1f, 97f, 222.1f, 97f, 222.7f, 97.5f, 222.7f, 97.5f, 222.7f, 97.5f, 222.2f, 97.9f, 222.2f, 97.9f),
            floatArrayOf(167.2f, 93.5f, 167.2f, 93.5f, 167.6f, 93f, 167.6f, 93f, 167.6f, 93f, 168.2f, 93.4f, 168.2f, 93.4f, 168.2f, 93.4f, 167.8f, 93.8f, 167.8f, 93.8f),
            floatArrayOf(180.1f, 90.7f, 180.1f, 90.7f, 180.5f, 90.2f, 180.5f, 90.2f, 180.5f, 90.2f, 181.1f, 90.6f, 181.1f, 90.6f, 181.1f, 90.6f, 180.7f, 91f, 180.7f, 91f),
            floatArrayOf(111.7f, 75.1f, 111.7f, 75.1f, 112.1f, 74.6f, 112.1f, 74.6f, 112.1f, 74.6f, 112.7f, 75f, 112.7f, 75f, 112.7f, 75f, 112.3f, 75.4f, 112.3f, 75.4f),
            floatArrayOf(176.1f, 89.6f, 176.1f, 89.6f, 176.9f, 89.1f, 176.9f, 89.1f, 176.9f, 89.1f, 177.5f, 89.9f, 177.5f, 89.9f, 177.5f, 89.9f, 176.7f, 90.3f, 176.7f, 90.3f),
            floatArrayOf(208.4f, 81.9f, 208.4f, 81.9f, 208.9f, 81.4f, 208.9f, 81.4f, 208.9f, 81.4f, 209.5f, 81.9f, 209.5f, 81.9f, 209.5f, 81.9f, 209f, 82.3f, 209f, 82.3f),
            floatArrayOf(194.5f, 75f, 194.5f, 75f, 194.9f, 74.5f, 194.9f, 74.5f, 194.9f, 74.5f, 195.5f, 74.9f, 195.5f, 74.9f, 195.5f, 74.9f, 195.1f, 75.3f, 195.1f, 75.3f),
            alpha = 0.3f
        ),
        CloudCardLine(0f,
            floatArrayOf(154.5f, 75.2f, 154.5f, 75.2f, 154.9f, 74.7f, 154.9f, 74.7f, 154.9f, 74.7f, 155.5f, 75.1f, 155.5f, 75.1f, 155.5f, 75.1f, 155.1f, 75.5f, 155.1f, 75.5f),
            floatArrayOf(220.8f, 37f, 220.8f, 37f, 221.3f, 36.5f, 221.3f, 36.5f, 221.3f, 36.5f, 221.9f, 37f, 221.9f, 37f, 221.9f, 37f, 221.4f, 37.4f, 221.4f, 37.4f),
            floatArrayOf(161.5f, 54.4f, 161.5f, 54.4f, 161.9f, 53.9f, 161.9f, 53.9f, 161.9f, 53.9f, 162.5f, 54.3f, 162.5f, 54.3f, 162.5f, 54.3f, 162.1f, 54.7f, 162.1f, 54.7f),
            floatArrayOf(172.1f, 85.9f, 172.1f, 85.9f, 173.6f, 85.4f, 173.6f, 85.4f, 173.6f, 85.4f, 174.2f, 86.9f, 174.2f, 86.9f, 174.2f, 86.9f, 172.7f, 87.3f, 172.7f, 87.3f),
            floatArrayOf(237.5f, 69.2f, 237.5f, 69.2f, 237.9f, 68.7f, 237.9f, 68.7f, 237.9f, 68.7f, 238.5f, 69.1f, 238.5f, 69.1f, 238.5f, 69.1f, 238.1f, 69.5f, 238.1f, 69.5f),
            alpha = 0.4f
        ),
        CloudCardLine(0f,
            floatArrayOf(213.1f, 30.1f, 213.1f, 30.1f, 214.5f, 29.6f, 214.5f, 29.6f, 214.5f, 29.6f, 215.1f, 31f, 215.1f, 31f, 215.1f, 31f, 213.7f, 31.4f, 213.7f, 31.4f),
            floatArrayOf(228.2f, 36.4f, 228.2f, 36.4f, 228.6f, 35.9f, 228.6f, 35.9f, 228.6f, 35.9f, 229.2f, 36.3f, 229.2f, 36.3f, 229.2f, 36.3f, 228.8f, 36.7f, 228.8f, 36.7f),
            floatArrayOf(134f, 96.1f, 134f, 96.1f, 135f, 95.6f, 135f, 95.6f, 135f, 95.6f, 135.6f, 96.6f, 135.6f, 96.6f, 135.6f, 96.6f, 134.6f, 97f, 134.6f, 97f),
            alpha = 1f
        ),
        CloudCardLine(0f,
            floatArrayOf(225.8f, 46.7f, 225.8f, 46.7f, 227.2f, 46.2f, 227.2f, 46.2f, 227.2f, 46.2f, 227.8f, 47.6f, 227.8f, 47.6f, 227.8f, 47.6f, 226.4f, 48f, 226.4f, 48f),
            alpha = 0.2f
        ),
    )
    val sealDustHemB = listOf(
        CloudCardLine(0f,
            floatArrayOf(262.3f, 48.5f, 262.3f, 48.5f, 262.8f, 48f, 262.8f, 48f, 262.8f, 48f, 263.4f, 48.5f, 263.4f, 48.5f, 263.4f, 48.5f, 262.9f, 48.9f, 262.9f, 48.9f),
            floatArrayOf(323.6f, 105.5f, 323.6f, 105.5f, 324f, 105f, 324f, 105f, 324f, 105f, 324.6f, 105.4f, 324.6f, 105.4f, 324.6f, 105.4f, 324.2f, 105.8f, 324.2f, 105.8f),
            floatArrayOf(266.3f, 31.8f, 266.3f, 31.8f, 267.1f, 31.3f, 267.1f, 31.3f, 267.1f, 31.3f, 267.7f, 32.1f, 267.7f, 32.1f, 267.7f, 32.1f, 266.9f, 32.5f, 266.9f, 32.5f),
            floatArrayOf(331.1f, 80.8f, 331.1f, 80.8f, 332.5f, 80.3f, 332.5f, 80.3f, 332.5f, 80.3f, 333.1f, 81.7f, 333.1f, 81.7f, 333.1f, 81.7f, 331.7f, 82.1f, 331.7f, 82.1f),
            alpha = 0.4f
        ),
        CloudCardLine(0f,
            floatArrayOf(264.2f, 85.6f, 264.2f, 85.6f, 264.6f, 85.1f, 264.6f, 85.1f, 264.6f, 85.1f, 265.2f, 85.5f, 265.2f, 85.5f, 265.2f, 85.5f, 264.8f, 85.9f, 264.8f, 85.9f),
            floatArrayOf(291.7f, 50f, 291.7f, 50f, 292.1f, 49.5f, 292.1f, 49.5f, 292.1f, 49.5f, 292.7f, 49.9f, 292.7f, 49.9f, 292.7f, 49.9f, 292.3f, 50.3f, 292.3f, 50.3f),
            floatArrayOf(327.9f, 69.3f, 327.9f, 69.3f, 328.3f, 68.8f, 328.3f, 68.8f, 328.3f, 68.8f, 328.9f, 69.2f, 328.9f, 69.2f, 328.9f, 69.2f, 328.5f, 69.6f, 328.5f, 69.6f),
            floatArrayOf(326.8f, 91.8f, 326.8f, 91.8f, 327.2f, 91.3f, 327.2f, 91.3f, 327.2f, 91.3f, 327.8f, 91.7f, 327.8f, 91.7f, 327.8f, 91.7f, 327.4f, 92.1f, 327.4f, 92.1f),
            floatArrayOf(279.2f, 105.3f, 279.2f, 105.3f, 282.2f, 104.8f, 282.2f, 104.8f, 282.2f, 104.8f, 282.8f, 107.8f, 282.8f, 107.8f, 282.8f, 107.8f, 279.8f, 108.2f, 279.8f, 108.2f),
            alpha = 0.6f
        ),
        CloudCardLine(0f,
            floatArrayOf(328.5f, 26.3f, 328.5f, 26.3f, 328.9f, 25.8f, 328.9f, 25.8f, 328.9f, 25.8f, 329.5f, 26.2f, 329.5f, 26.2f, 329.5f, 26.2f, 329.1f, 26.6f, 329.1f, 26.6f),
            floatArrayOf(331.2f, 88.2f, 331.2f, 88.2f, 331.6f, 87.7f, 331.6f, 87.7f, 331.6f, 87.7f, 332.2f, 88.1f, 332.2f, 88.1f, 332.2f, 88.1f, 331.8f, 88.5f, 331.8f, 88.5f),
            floatArrayOf(319.9f, 72.2f, 319.9f, 72.2f, 320.3f, 71.7f, 320.3f, 71.7f, 320.3f, 71.7f, 320.9f, 72.1f, 320.9f, 72.1f, 320.9f, 72.1f, 320.5f, 72.5f, 320.5f, 72.5f),
            alpha = 0.5f
        ),
        CloudCardLine(0f,
            floatArrayOf(320.8f, 92.9f, 320.8f, 92.9f, 323f, 92.4f, 323f, 92.4f, 323f, 92.4f, 323.6f, 94.6f, 323.6f, 94.6f, 323.6f, 94.6f, 321.4f, 95f, 321.4f, 95f),
            floatArrayOf(315.2f, 32.1f, 315.2f, 32.1f, 316.4f, 31.6f, 316.4f, 31.6f, 316.4f, 31.6f, 317f, 32.8f, 317f, 32.8f, 317f, 32.8f, 315.8f, 33.2f, 315.8f, 33.2f),
            alpha = 0.8f
        ),
        CloudCardLine(0f,
            floatArrayOf(284.7f, 48.2f, 284.7f, 48.2f, 285.1f, 47.7f, 285.1f, 47.7f, 285.1f, 47.7f, 285.7f, 48.1f, 285.7f, 48.1f, 285.7f, 48.1f, 285.3f, 48.5f, 285.3f, 48.5f),
            floatArrayOf(338.5f, 31.8f, 338.5f, 31.8f, 339f, 31.3f, 339f, 31.3f, 339f, 31.3f, 339.6f, 31.8f, 339.6f, 31.8f, 339.6f, 31.8f, 339.1f, 32.2f, 339.1f, 32.2f),
            floatArrayOf(328.5f, 60.8f, 328.5f, 60.8f, 331.1f, 60.3f, 331.1f, 60.3f, 331.1f, 60.3f, 331.7f, 62.9f, 331.7f, 62.9f, 331.7f, 62.9f, 329.1f, 63.3f, 329.1f, 63.3f),
            alpha = 0.7f
        ),
        CloudCardLine(0f,
            floatArrayOf(276.3f, 68.8f, 276.3f, 68.8f, 276.8f, 68.3f, 276.8f, 68.3f, 276.8f, 68.3f, 277.4f, 68.8f, 277.4f, 68.8f, 277.4f, 68.8f, 276.9f, 69.2f, 276.9f, 69.2f),
            floatArrayOf(282.6f, 39.5f, 282.6f, 39.5f, 283f, 39f, 283f, 39f, 283f, 39f, 283.6f, 39.4f, 283.6f, 39.4f, 283.6f, 39.4f, 283.2f, 39.8f, 283.2f, 39.8f),
            floatArrayOf(287.5f, 59.6f, 287.5f, 59.6f, 289.9f, 59.1f, 289.9f, 59.1f, 289.9f, 59.1f, 290.5f, 61.5f, 290.5f, 61.5f, 290.5f, 61.5f, 288.1f, 61.9f, 288.1f, 61.9f),
            alpha = 0.9f
        ),
    )
}

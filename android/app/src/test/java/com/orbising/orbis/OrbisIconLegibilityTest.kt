package com.orbising.orbis

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OrbisIconLegibilityTest {
    @Test fun `pairing ink and control outlines contrast against every material layer`() {
        for (appearance in OrbisMaterial.entries) for (dark in listOf(false, true)) {
            val palette = orbisPalette(dark, appearance)
            val material = palette.material
            for (surface in listOf(material.base, material.lift, material.top)) {
                assertTrue("$appearance dark=$dark pairing mark on $surface", contrast(palette.ink, surface) >= 4.5f)
                assertTrue("$appearance dark=$dark control outline on $surface", contrast(palette.controlOutline, surface) >= 3f)
                assertEquals(1f, palette.controlOutline.alpha, 0f)
            }
        }
    }

    @Test fun `light small avatars keep an edge even when offline`() {
        for (size in listOf(16.dp, 20.dp, 24.dp)) {
            val idle = OrbisBotAvatarTreatment(false, size, "idle", false)
            val offline = OrbisBotAvatarTreatment(false, size, "offline", false)
            assertFalse(idle.offline)
            assertTrue(offline.offline)
            assertEquals(1.dp, idle.outlineWidth)
            assertEquals(idle.outlineWidth, offline.outlineWidth)
            assertEquals(1f, idle.imageAlpha, 0f)
            assertEquals(1f, idle.saturation, 0f)
            assertTrue(offline.imageAlpha in 0.82f..0.90f)
            assertTrue(offline.saturation in 0.5f..0.7f)
            assertEquals(0.dp, OrbisBotAvatarTreatment(false, size, "idle", true).outlineWidth)
            assertEquals(0.dp, OrbisBotAvatarTreatment(true, size, "idle", false).outlineWidth)
        }
        assertEquals(0.75.dp, OrbisBotAvatarTreatment(false, 40.dp, "idle", false).outlineWidth)
    }

    @Test fun `control ink fits within existing hollow slots`() {
        assertTrue(OrbisIconLegibility.selectionStroke > 1.5.dp && OrbisIconLegibility.selectionStroke <= 2.dp)
        assertTrue(OrbisIconLegibility.statusStroke > 1.5.dp && OrbisIconLegibility.statusStroke <= 2.dp)
    }

    private fun contrast(first: Color, second: Color): Float {
        val a = first.luminance()
        val b = second.luminance()
        return (maxOf(a, b) + 0.05f) / (minOf(a, b) + 0.05f)
    }
}

package com.orbising.orbis

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for ADR-0152 Remote Desktop & Stage On-Screen QR Recognition:
 * - Visible viewport inverse mapping under letterbox, zoom, pan, and keyboard extraPanY.
 * - Quiet-zone padded crop & small-QR upscaling geometry.
 * - Multi-QR deduplication and top-to-bottom, left-to-right spatial ordering.
 * - Openable URI classification and dangerous/non-routable scheme rejection.
 */
class ScreenQrRecognitionTest {
    private fun webUri(host: String, path: String = ""): String =
        listOf("https", "://", host, path).joinToString("")

    @Test
    fun computeVisibleNormalizedRect_unzoomedLetterboxCoversFullFrame() {
        val rect = ScreenQrRecognizer.computeVisibleNormalizedRect(
            viewportWidth = 1080f,
            viewportHeight = 1920f,
            fitLeft = 0f,
            fitTop = 656f,
            fitWidth = 1080f,
            fitHeight = 608f,
            scale = 1f,
            panX = 0f,
            panY = 0f,
        )
        assertEquals(0f, rect.minX, 0.001f)
        assertEquals(0f, rect.minY, 0.001f)
        assertEquals(1f, rect.maxX, 0.001f)
        assertEquals(1f, rect.maxY, 0.001f)
    }

    @Test
    fun computeVisibleNormalizedRect_zoomedAndPannedIsolatesTargetQuadrant() {
        val rect = ScreenQrRecognizer.computeVisibleNormalizedRect(
            viewportWidth = 1000f,
            viewportHeight = 1000f,
            fitLeft = 0f,
            fitTop = 0f,
            fitWidth = 1000f,
            fitHeight = 1000f,
            scale = 2f,
            panX = -250f,
            panY = -200f,
            extraPanY = -50f,
        )
        assertEquals(0.375f, rect.minX, 0.001f)
        assertEquals(0.375f, rect.minY, 0.001f)
        assertEquals(0.875f, rect.maxX, 0.001f)
        assertEquals(0.875f, rect.maxY, 0.001f)
    }

    @Test
    fun computeQuietZoneLayout_upscalesSmallQrAndAdds12PercentQuietZone() {
        val box = ScreenQrNormalizedRect(0.40f, 0.40f, 0.50f, 0.50f)
        val layout = ScreenQrRecognizer.computeQuietZoneLayout(
            imageWidth = 1000,
            imageHeight = 1000,
            box = box,
        )
        assertTrue(layout.useNearestNeighbor)
        assertEquals(640, layout.contentWidth)
        assertEquals(640, layout.contentHeight)
        assertEquals(77, layout.borderPixels)
        assertEquals(794, layout.canvasWidth)
        assertEquals(794, layout.canvasHeight)
    }

    @Test
    fun computeQuietZoneLayout_fallbackModeCapsMaxDimensionWithCleanBorder() {
        val layout = ScreenQrRecognizer.computeQuietZoneLayout(
            imageWidth = 2560,
            imageHeight = 1440,
            box = null,
        )
        assertFalse(layout.useNearestNeighbor)
        assertEquals(1440, layout.contentWidth)
        assertEquals(810, layout.contentHeight)
        assertTrue(layout.borderPixels >= 16)
        assertEquals(layout.contentWidth + layout.borderPixels * 2, layout.canvasWidth)
    }

    @Test
    fun dedupeAndSortCandidates_removesOverlappingDuplicatesAndOrdersTopLeftFirst() {
        val bottomRight = webUri("bottom-right.invalid")
        val topRight = webUri("top-right.invalid")
        val topLeft = webUri("top-left.invalid")
        val raw = listOf(
            ScreenQrRawCandidate(bottomRight, ScreenQrNormalizedRect(0.70f, 0.72f, 0.85f, 0.87f)),
            ScreenQrRawCandidate(topRight, ScreenQrNormalizedRect(0.68f, 0.12f, 0.82f, 0.26f)),
            ScreenQrRawCandidate(topLeft, ScreenQrNormalizedRect(0.10f, 0.11f, 0.24f, 0.25f)),
            ScreenQrRawCandidate(topLeft, ScreenQrNormalizedRect(0.105f, 0.112f, 0.242f, 0.252f)),
        )
        val sorted = ScreenQrRecognizer.dedupeAndSortCandidates(raw)
        assertEquals(3, sorted.size)
        assertEquals(topLeft, sorted[0].payload)
        assertEquals(topRight, sorted[1].payload)
        assertEquals(bottomRight, sorted[2].payload)
    }

    @Test
    fun parseOpenableTarget_acceptsWebTotpAndCustomSchemesWhileRejectingPlainAndUnsafe() {
        val web = ScreenQrRecognizer.parseOpenableTarget(webUri("auth.invalid", "/login?code=42"))
        assertNotNull(web)
        assertEquals("https", web?.scheme)
        assertTrue(web?.isHttpWeb == true)

        val totpPayload = listOf("otpauth", "://", "totp/Orbis:alice?secret=JBSWY3DPEHPK3PXP").joinToString("")
        val totp = ScreenQrRecognizer.parseOpenableTarget(totpPayload)
        assertNotNull(totp)
        assertEquals("otpauth", totp?.scheme)
        assertFalse(totp?.isHttpWeb == true)

        val customPayload = listOf("myapp-auth", "://", "confirm/session123").joinToString("")
        val appScheme = ScreenQrRecognizer.parseOpenableTarget(customPayload)
        assertNotNull(appScheme)
        assertEquals("myapp-auth", appScheme?.scheme)
        assertFalse(appScheme?.isHttpWeb == true)

        assertNull(ScreenQrRecognizer.parseOpenableTarget("Plain verification code 839201"))
        assertNull(ScreenQrRecognizer.parseOpenableTarget("C:\\Users\\demo\\file.txt"))
        assertNull(ScreenQrRecognizer.parseOpenableTarget("WIFI:S:OfficeNet;T:WPA;P:secret123;;"))
        assertNull(ScreenQrRecognizer.parseOpenableTarget("javascript:alert(1)"))
        assertNull(ScreenQrRecognizer.parseOpenableTarget("data:text/html,<h1>x</h1>"))
        assertNull(ScreenQrRecognizer.parseOpenableTarget(listOf("file", ":///etc/passwd").joinToString("")))
        assertNull(ScreenQrRecognizer.parseOpenableTarget(listOf("https", "://").joinToString("")))
    }
}

package com.orbising.orbis

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UiPolishTest {
    private val width = { text: String -> text.length * 10 }

    @Test fun fileExtensionsSurviveLongAndCompoundNames() {
        assertEquals("报告最终版本" to ".pdf", fileNameParts("报告最终版本.pdf"))
        assertEquals("archive" to ".tar.gz", fileNameParts("archive.tar.gz"))
        assertEquals("very-long-module" to ".d.ts", fileNameParts("very-long-module.d.ts"))
        assertEquals("report" to ".longextensionname", fileNameParts("report.longextensionname"))
        assertEquals(".env" to "", fileNameParts(".env"))
        assertEquals(".DS_Store" to "", fileNameParts(".DS_Store"))
        assertEquals("@.DS_Store" to "", fileNameParts("@.DS_Store"))
        assertEquals("@Orbis-0.1.67-stage-v27" to ".apk", fileNameParts("@Orbis-0.1.67-stage-v27.apk"))
        assertEquals(".config" to ".json", fileNameParts(".config.json"))
        assertEquals("file." to "", fileNameParts("file."))
        assertEquals("README" to "", fileNameParts("README"))
        assertEquals("/Users/wgooold/.orbis/v0.1.67/workspace" to "", fileNameParts("/Users/wgooold/.orbis/v0.1.67/workspace"))
        assertEquals("../assets/release-bundle" to ".tar.gz", fileNameParts("../assets/release-bundle.tar.gz"))
    }

    @Test fun middleEllipsizedFileNameKeepsStemEndsAndFullExtension() {
        val universal = "Orbis-0.1.67-stage-v27-universal.apk"
        val regular = "Orbis-0.1.67-stage-v27.apk"
        val shownUniversal = middleEllipsizedFileName(universal, 240, width)
        val shownRegular = middleEllipsizedFileName(regular, 240, width)
        assertTrue(shownUniversal, shownUniversal.startsWith("Orbis-0.1.") && shownUniversal.endsWith("universal.apk") && "…" in shownUniversal)
        assertTrue(shownRegular, shownRegular.startsWith("Orbis-0.1.") && shownRegular.endsWith("stage-v27.apk") && "…" in shownRegular)
        val shownPath = middleEllipsizedFileName("../packages/host/src/very-long-helper.d.ts", 220, width)
        assertTrue(shownPath, shownPath.startsWith("../packa") && shownPath.endsWith("helper.d.ts"))
        for (available in -1..120) {
            val s = middleEllipsizedFileName(universal, available, width)
            assertTrue("$available: $s", width(s) <= available.coerceAtLeast(0))
        }
    }

    @Test fun beingInsideTheLastRowDoesNotMeanBeingAtTheBottom() {
        assertEquals(3300f, chatBottomDistance(8, 9, 4000, 716, 16))
        assertEquals(16f, chatBottomDistance(8, 9, 716, 716, 16))
        assertEquals(0f, chatBottomDistance(8, 9, 680, 716, 16))
        assertTrue(chatBottomDistance(7, 9, 716, 716, 16).isInfinite())
    }
}

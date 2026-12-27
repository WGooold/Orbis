package com.orbising.orbis

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PorcelainNotificationTest {
    @Test
    fun resolveAgentMedallionIconPreservesMultiColorBrandsAndTintsTemplateBrands() {
        val (claudeIcon, claudeTint, claudeOverride) =
            PorcelainNotificationRenderer.resolveAgentMedallionIcon("claude", dark = false)
        assertEquals(R.drawable.ic_agent_claude, claudeIcon)
        assertFalse(claudeTint)
        assertNull(claudeOverride)

        val (openCodeLight, openCodeLightTint, _) =
            PorcelainNotificationRenderer.resolveAgentMedallionIcon("opencode", dark = false)
        val (openCodeDark, openCodeDarkTint, _) =
            PorcelainNotificationRenderer.resolveAgentMedallionIcon("opencode", dark = true)
        assertEquals(R.drawable.ic_agent_opencode, openCodeLight)
        assertEquals(R.drawable.ic_agent_opencode_dark, openCodeDark)
        assertFalse(openCodeLightTint)
        assertFalse(openCodeDarkTint)

        val (geminiIcon, geminiTint, geminiOverride) =
            PorcelainNotificationRenderer.resolveAgentMedallionIcon("geminiWeb", dark = false)
        assertEquals(R.drawable.ic_agent_gemini, geminiIcon)
        assertTrue(geminiTint)
        assertNotNull(geminiOverride)

        val (fallbackIcon, fallbackTint, fallbackOverride) =
            PorcelainNotificationRenderer.resolveAgentMedallionIcon(null, dark = true)
        assertEquals(R.drawable.ic_stat_orbis, fallbackIcon)
        assertTrue(fallbackTint)
        assertNull(fallbackOverride)
    }

    @Test
    fun collapsedFormatKeepsFullTitleUncrushedAndCombinesShortDesktopTitles() {
        val desktopSpec = PorcelainNotificationSpec(
            sourceLabel = "Orbis Workstation",
            badgeLabel = "Xcode",
            title = "构建已完成",
            body = "Orbis iOS & LiveActivityWidget\n全部通过",
            kind = PorcelainNotificationKind.Desktop,
        )
        assertEquals("Xcode · Orbis Workstation", PorcelainNotificationRenderer.formatCollapsedMeta(desktopSpec))
        assertEquals(
            "构建已完成 · Orbis iOS & LiveActivityWidget",
            PorcelainNotificationRenderer.formatCollapsedPrimary(desktopSpec),
        )

        val approvalSpec = PorcelainNotificationSpec(
            sourceLabel = "Orbis Workstation · Codex",
            badgeLabel = "等待交互",
            title = "需要批准运行多端系统面板截图回归",
            body = "Orbis Workstation · Codex",
            kind = PorcelainNotificationKind.Attention,
        )
        assertEquals(
            "等待交互 · Orbis Workstation · Codex",
            PorcelainNotificationRenderer.formatCollapsedMeta(approvalSpec),
        )
        assertEquals(
            "需要批准运行多端系统面板截图回归",
            PorcelainNotificationRenderer.formatCollapsedPrimary(approvalSpec),
        )
    }
}

package com.orbising.orbis

import org.junit.Assert.assertEquals
import org.junit.Test

class DshIdentityTest {
    @Test fun identifiesAllThreeBackendsWithoutTreatingDshAsPi() {
        assertEquals(AgentBrand.DeepSeek, agentBrand("dsh"))
        val runtime = RuntimeSummary("opaque-route", "DeepSeek Harness", "D:/work", "idle", sessionId = "session-one", agentKind = "dsh")
        assertEquals("dsh", runtime.agentKind)
        assertEquals(false, runtime.isCodex)
    }

    @Test fun localizesBuiltInDshAgentPresetsWhilePreservingUserCustomModes() {
        assertEquals("Standard mode", L10n.hostText("标准模式", AppLanguage.English))
        assertEquals("Chat mode", L10n.hostText("聊天模式", AppLanguage.English))
        assertEquals("PTC mode", L10n.hostText("PTC 模式", AppLanguage.English))
        assertEquals("Minimal mode", L10n.hostText("极简模式", AppLanguage.English))
        assertEquals("Creator mode", L10n.hostText("创造模式", AppLanguage.English))
        assertEquals("电脑操控", L10n.hostText("电脑操控", AppLanguage.English))
        assertEquals("数据模式", L10n.hostText("数据模式", AppLanguage.English))
        assertEquals("Session mode: 电脑操控.", L10n.hostText("会话模式：电脑操控。", AppLanguage.English))
        assertEquals("Standard mode, Read-only", L10n.hostSummary("标准模式 · 只读", AppLanguage.English))
        assertEquals("电脑操控, Read-only", L10n.hostSummary("电脑操控 · 只读", AppLanguage.English))
    }
}

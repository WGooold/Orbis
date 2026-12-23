package com.orbising.orbis

import org.junit.Assert.*
import org.junit.Test

/** LAUNCH-FEEDBACK-01: transient launch guards must not invalidate a previously confirmed native configuration. */
class LaunchFeedbackRegressionTest {
    private fun confirmed() = SessionConfigurationState(agentKind = "codex", cwd = "/repo/app",
        snapshot = SessionConfigurationSnapshot("codex", "/repo/app", "native-binding", 3,
            SessionConfigurationValues(model = "fixture-model"), SessionConfigurationCatalog("native-binding")))

    @Test fun `journal loading rejection permits retry after loading finishes`() {
        val first = confirmed().admitConfiguredLaunch("codex", "/repo/app", journalLoaded = false)
        assertFalse(first.allowed)
        assertEquals(ConfiguredLaunchBlock.JOURNAL_LOADING, first.block)
        assertNull(first.configuration.error)
        assertNotNull(first.configuration.launchError)
        val retry = first.configuration.admitConfiguredLaunch("codex", "/repo/app", journalLoaded = true)
        assertTrue("Loading the journal must release the launch guard without re-reading valid configuration", retry.allowed)
        assertEquals(confirmed().snapshot, retry.configuration.snapshot)
        assertNull(retry.configuration.launchError)
    }

    // SC100: journal settlement resolves its warning immediately, before another launch attempt or configuration read.
    @Test fun `loaded journal resolves its launch warning without a retry`() {
        val waiting = confirmed().admitConfiguredLaunch("codex", "/repo/app", journalLoaded = false).configuration
        assertTrue(waiting.waitingForLaunchJournal)
        assertSame(waiting, waiting.reconcileLaunchJournal(loaded = false))
        val settled = waiting.reconcileLaunchJournal(loaded = true)
        assertNull(settled.launchError)
        assertFalse(settled.waitingForLaunchJournal)
        assertEquals(waiting.snapshot, settled.snapshot)
        val loading = confirmed().admitConfiguredLaunch("codex", "/repo/app", journalLoaded = false).configuration
        assertNull(loading.reconcileLaunchJournal(loaded = true).launchError)
    }

    // SC100: a later composer or real configuration failure has a different owner and survives old journal cleanup.
    @Test fun `journal cleanup preserves independent composer and configuration failures`() {
        val waiting = confirmed().admitConfiguredLaunch("codex", "/repo/app", journalLoaded = false).configuration
        val inputFailure = userMessageInputError("/help")!!
        val invalidInput = RemoteState(sessionConfiguration = waiting).composerFailure(null, inputFailure).sessionConfiguration
        assertFalse(invalidInput.waitingForLaunchJournal)
        assertSame(invalidInput, invalidInput.reconcileLaunchJournal(loaded = true))
        assertEquals(inputFailure, invalidInput.launchError)
        val configurationFailure = waiting.copy(error = "configuration save rejected")
            .reconcileLaunchJournal(loaded = true)
        assertNull(configurationFailure.launchError)
        assertEquals("configuration save rejected", configurationFailure.error)
    }

    // The retry fix must continue to require native confirmation after a real configuration failure or target change.
    @Test fun `configuration failures and mismatched targets still block launch`() {
        val rejected = confirmed().copy(error = "configuration save rejected")
        val rejectedResult = rejected.admitConfiguredLaunch("codex", "/repo/app", journalLoaded = true)
        assertFalse(rejectedResult.allowed)
        assertEquals(ConfiguredLaunchBlock.CONFIGURATION_UNCONFIRMED, rejectedResult.block)
        assertEquals("Existing Host diagnostic must not be clobbered by generic launch fallback",
            "configuration save rejected", rejectedResult.configuration.error)

        val unconfirmedResult = confirmed().copy(snapshot = null).admitConfiguredLaunch("codex", "/repo/app", journalLoaded = true)
        assertFalse(unconfirmedResult.allowed)
        assertEquals(ConfiguredLaunchBlock.CONFIGURATION_UNCONFIRMED, unconfirmedResult.block)
        assertEquals(L10n.tr("请先读取并确认启动配置"), unconfirmedResult.configuration.error)

        assertFalse(confirmed().admitConfiguredLaunch("claude", "/repo/app", journalLoaded = true).allowed)
        assertFalse(confirmed().admitConfiguredLaunch("codex", "/repo/other", journalLoaded = true).allowed)
        assertTrue(confirmed().admitConfiguredLaunch("codex", "/repo/app", journalLoaded = true).allowed)
    }

    // A successful explicit refresh resolves both the configuration request and its old launch warning.
    @Test fun `matching configuration confirmation clears the previous launch warning`() {
        val state = RemoteState(sessionConfiguration = confirmed().copy(requestId = "configuration-read", launchError = "previous launch unresolved"))
        val result = RelayReducer().reduce(state, """{"type":"session.configuration.result","requestId":"configuration-read","agentKind":"codex","cwd":"/repo/app","binding":"native-binding","revision":4,"values":{},"catalog":{"binding":"native-binding"}}""")
        assertNull(result.sessionConfiguration.requestId)
        assertNull(result.sessionConfiguration.launchError)
        assertEquals(4L, result.sessionConfiguration.snapshot?.revision)
    }

    // SC104: only journal loading uses the storage warning style; other draft failures show their own text.
    @Test fun `only a previous launch is headed as unconfirmed`() {
        val blocked = confirmed().admitConfiguredLaunch("codex", "/repo/app", journalLoaded = false).configuration
        assertEquals(L10n.tr("启动未确认"), blocked.launchErrorTitle)
        val target = RemoteState(sessionConfiguration = blocked).composerFailure(null, "目标电脑已变更、未连接或正在创建会话")
        assertNull(target.sessionConfiguration.launchErrorTitle)
        assertNull(RemoteState().composerFailure(null, userMessageInputError("/help")!!).sessionConfiguration.launchErrorTitle)
    }

    // OPENCLAW-DRAFT-FEEDBACK-01: only OpenClaw promotes exact, localized guidance out of the info dialog.
    @Test fun `OpenClaw launch shows safe inline host advice and separates outcome fallbacks`() {
        val safe = "缺少 OpenClaw Gateway 令牌。请在电脑的 Orbis Host → OpenClaw 填入 Gateway 令牌并应用。"
        val unconfirmed = "OpenClaw Gateway 未确认这次启动。请先核对原启动和会话列表，不要直接再次创建。"
        fun openClaw(detail: String?, unknown: Boolean) =
            openClawInlineLaunchDetail("openclaw", detail, unconfirmed = unknown, language = AppLanguage.English)
        assertNull(openClawInlineLaunchDetail("codex", safe, unconfirmed = false))
        assertEquals("OpenClaw Gateway token missing. On your computer, open Orbis Host → OpenClaw, enter the Gateway token, and apply the change.", openClaw(safe, false))
        assertEquals("OpenClaw Gateway did not confirm this launch. Check the previous launch and the session list before creating another session.", openClaw(unconfirmed, true))
        assertEquals("Check the previous launch and first message before starting another session.", openClaw("$unconfirmed\n调试数据 fixture-secret", true))
        assertEquals("Check the previous launch and first message before starting another session.", openClaw(null, true))
        assertEquals("Check the Orbis Host diagnostics on your computer, then return to the new-session draft.", openClaw("内部 OpenClaw 错误 fixture-secret", false))
    }

    // SC97 / LAUNCH-FEEDBACK-01: a first sentence is owned by the new-session card before any runtime exists.
    @Test fun `first sentence validation stays on its new session draft`() {
        val failure = userMessageInputError("/help")!!
        val rejected = RemoteState().composerFailure(null, failure)
        assertEquals(failure, rejected.sessionConfiguration.launchError)
        assertNull(rejected.sessionListError)
        assertTrue(rejected.conversations.isEmpty())
        assertTrue(rejected.sessionOperationErrors.isEmpty())
    }

    // Opening a new draft does not transfer ownership to a previously selected chat.
    @Test fun `explicit first sentence feedback does not touch a previously selected runtime`() {
        val initial = RemoteState(selectedRuntimeId = "previous-chat",
            conversations = mapOf("previous-chat" to RuntimeConversation(operationError = "previous operation failed")))
        val failure = userMessageInputError("/help")!!
        val rejected = initial.composerFailure(null, failure)
        assertEquals(failure, rejected.sessionConfiguration.launchError)
        assertEquals(initial.conversations, rejected.conversations)
        assertNull(rejected.sessionListError)
        assertTrue(rejected.sessionOperationErrors.isEmpty())
    }

    // Correcting the first sentence clears its warning without erasing an independent directory read failure.
    @Test fun `corrected first sentence clears only draft feedback and keeps confirmed configuration`() {
        val initial = RemoteState(sessionConfiguration = confirmed().copy(launchError = "invalid first sentence"), sessionListError = "directory read failed")
        val corrected = initial.composerFailure(null, "")
        assertNull(corrected.sessionConfiguration.launchError)
        assertEquals(initial.sessionConfiguration.snapshot, corrected.sessionConfiguration.snapshot)
        assertNull(corrected.sessionConfiguration.error)
        assertEquals(initial.sessionListError, corrected.sessionListError)
        assertTrue(corrected.sessionConfiguration.admitConfiguredLaunch("codex", "/repo/app", journalLoaded = true).allowed)
    }
}

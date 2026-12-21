package com.orbising.orbis

import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceTextCleanupRulesTest {
    @Test fun removesStandaloneChineseAndEnglishFillers() {
        assertEquals("我想说，明天上午十点开会。", VoiceTextCleanupRules.clean("嗯，我想说，呃，明天上午十点开会。"))
        assertEquals("I think, we should meet tomorrow.", VoiceTextCleanupRules.clean("Um, I think, uh, we should meet tomorrow."))
    }

    @Test fun keepsMeaningfulWordsAndInterjections() {
        assertEquals("这是额外的内容。", VoiceTextCleanupRules.clean("这是额外的内容。"))
        assertEquals("嗯？你刚才说什么？", VoiceTextCleanupRules.clean("嗯？你刚才说什么？"))
        assertEquals("我就是这么想的。", VoiceTextCleanupRules.clean("我就是这么想的。"))
    }

    @Test fun remoteDesktopVoiceHoldIntentUsesSimplifiedSafeInjectOrEscapeCancelAcrossAllAnchors() {
        for (anchor in RemoteDesktopVoiceAnchor.entries) {
            // Normal grip jitter and moderate thumb drift (< 64dp) always safely inject without accidental Enter
            assertEquals(
                RemoteDesktopVoiceCommitIntent.Inject,
                resolveRemoteDesktopVoiceHoldIntent(0f, 0f, anchor),
            )
            assertEquals(
                RemoteDesktopVoiceCommitIntent.Inject,
                resolveRemoteDesktopVoiceHoldIntent(-38f, -42f, anchor),
            )
            assertEquals(
                RemoteDesktopVoiceCommitIntent.Inject,
                resolveRemoteDesktopVoiceHoldIntent(45f, 40f, anchor),
            )

            // Deliberate escape slide (>= 64dp in any direction) cancels cleanly
            assertEquals(
                RemoteDesktopVoiceCommitIntent.Cancel,
                resolveRemoteDesktopVoiceHoldIntent(0f, 64f, anchor),
            )
            assertEquals(
                RemoteDesktopVoiceCommitIntent.Cancel,
                resolveRemoteDesktopVoiceHoldIntent(-65f, 0f, anchor),
            )
            assertEquals(
                RemoteDesktopVoiceCommitIntent.Cancel,
                resolveRemoteDesktopVoiceHoldIntent(48f, -48f, anchor),
            )
        }

        // Single-handed edge taps up to 340ms promote reliably to Hands-Free
        org.junit.Assert.assertTrue(shouldPromoteRemoteDesktopVoiceTapToHandsFree(290L, 12f))
        org.junit.Assert.assertTrue(shouldPromoteRemoteDesktopVoiceTapToHandsFree(340L, 23.5f))
        org.junit.Assert.assertFalse(shouldPromoteRemoteDesktopVoiceTapToHandsFree(341L, 10f))
        org.junit.Assert.assertFalse(shouldPromoteRemoteDesktopVoiceTapToHandsFree(200L, 25f))
    }

    @Test fun voiceLanguageDefaultsToChineseAndContextualHintsExtractWorkspaceIdentifiers() {
        assertEquals(OrbisVoiceLanguage.Chinese, OrbisVoiceLanguage.fromStorageId(null))
        assertEquals(OrbisVoiceLanguage.Chinese, OrbisVoiceLanguage.fromStorageId(""))
        assertEquals("zh-CN", OrbisVoiceLanguage.Chinese.resolvedLocaleTag("en-US"))
        assertEquals("中", OrbisVoiceLanguage.Chinese.badge)

        val second = OrbisVoiceLanguage.Chinese.next()
        assertEquals(OrbisVoiceLanguage.English, second)
        assertEquals("en-US", second.resolvedLocaleTag("zh-CN"))

        val third = second.next()
        assertEquals(OrbisVoiceLanguage.System, third)
        assertEquals("ja-JP", third.resolvedLocaleTag("ja-JP"))
        assertEquals(OrbisVoiceLanguage.Chinese, third.next())

        val hints = buildOrbisVoiceContextualStrings(
            extraHints = listOf("/Volumes/WD1TB/Orbis/orbis", "feat/remote-desktop-voice-input", "/compact"),
        )
        org.junit.Assert.assertTrue(hints.contains("Orbis"))
        org.junit.Assert.assertTrue(hints.contains("orbis"))
        org.junit.Assert.assertTrue(hints.contains("remote-desktop-voice-input"))
        org.junit.Assert.assertTrue(hints.contains("compact"))
        org.junit.Assert.assertTrue(hints.contains("TypeScript"))
    }

    @Test fun remoteDesktopVoiceAccumulatorAndUndoReceiptHandleMultiSegmentPausesAndGraphemes() {
        val acc = RemoteDesktopVoiceSegmentAccumulator()
        acc.updatePartial("嗯，帮我看看")
        assertEquals("帮我看看", acc.cleanedTranscript)
        org.junit.Assert.assertTrue(acc.commitSegment("嗯，帮我看看"))

        acc.updatePartial("   ")
        assertEquals("帮我看看", acc.cleanedTranscript)
        acc.updatePartial("这个函数为什么报错")
        assertEquals("帮我看看这个函数为什么报错", acc.cleanedTranscript)
        org.junit.Assert.assertTrue(acc.commitSegment())

        val enAcc = RemoteDesktopVoiceSegmentAccumulator()
        enAcc.commitSegment("git status")
        enAcc.updatePartial("um short")
        assertEquals("git status short", enAcc.cleanedTranscript)

        val receipt = RemoteDesktopVoiceUndoReceipt.create("你好👨‍👩‍👧‍👦abc\r\n下一行", enterAppended = false)!!
        assertEquals(10, receipt.backspaceCount)
        org.junit.Assert.assertTrue(receipt.canBackspaceUndo)
        org.junit.Assert.assertTrue(receipt.canAppendEnter)

        val submitted = RemoteDesktopVoiceUndoReceipt.create("ls -la", enterAppended = true)!!
        org.junit.Assert.assertFalse(submitted.canBackspaceUndo)
        org.junit.Assert.assertFalse(submitted.canAppendEnter)
        org.junit.Assert.assertNull(RemoteDesktopVoiceUndoReceipt.create("", enterAppended = false))
    }

    @Test fun progressiveRepeatScheduleAndLiveOrReceiptManualBackspaceStayGraphemeExact() {
        assertEquals(300L, remoteDesktopProgressiveRepeatDelayMs(0L))
        assertEquals(95L, remoteDesktopProgressiveRepeatDelayMs(300L))
        assertEquals(95L, remoteDesktopProgressiveRepeatDelayMs(1299L))
        assertEquals(40L, remoteDesktopProgressiveRepeatDelayMs(1300L))
        assertEquals(40L, remoteDesktopProgressiveRepeatDelayMs(2600L))

        val acc = RemoteDesktopVoiceSegmentAccumulator()
        acc.commitSegment("开会")
        acc.updatePartial("👨‍👩‍👧‍👦。")
        val firstDel = acc.deleteLastGrapheme()
        assertEquals(RemoteDesktopVoiceBackspaceOutcome(deleted = true, consumedActivePartial = true), firstDel)
        assertEquals("开会👨‍👩‍👧‍👦", acc.cleanedTranscript)

        val secondDel = acc.deleteLastGrapheme()
        assertEquals(RemoteDesktopVoiceBackspaceOutcome(deleted = true, consumedActivePartial = false), secondDel)
        assertEquals("开会", acc.cleanedTranscript)

        acc.deleteLastGrapheme()
        acc.deleteLastGrapheme()
        assertEquals("", acc.cleanedTranscript)
        assertEquals(
            RemoteDesktopVoiceBackspaceOutcome(deleted = false, consumedActivePartial = false),
            acc.deleteLastGrapheme(),
        )

        var receipt = RemoteDesktopVoiceUndoReceipt.create("好👨‍👩‍👧‍👦。", enterAppended = false)!!
        assertEquals(3, receipt.backspaceCount)
        receipt = receipt.applyingManualBackspace()
        assertEquals("好👨‍👩‍👧‍👦", receipt.text)
        assertEquals(2, receipt.backspaceCount)
        org.junit.Assert.assertTrue(receipt.canBackspaceUndo)
        org.junit.Assert.assertTrue(receipt.canCopyText)

        receipt = receipt.applyingManualBackspace().applyingManualBackspace()
        assertEquals("", receipt.text)
        assertEquals(0, receipt.backspaceCount)
        org.junit.Assert.assertFalse(receipt.canBackspaceUndo)
        org.junit.Assert.assertFalse(receipt.canCopyText)
        org.junit.Assert.assertTrue(receipt.canAppendEnter)

        val submitted = RemoteDesktopVoiceUndoReceipt.create("pwd", enterAppended = true)!!
        assertEquals(submitted, submitted.applyingManualBackspace())
    }
}

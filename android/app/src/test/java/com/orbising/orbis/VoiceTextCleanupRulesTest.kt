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

    @Test fun remoteDesktopVoiceHoldIntentResolvesAcrossAllAnchors() {
        assertEquals(
            RemoteDesktopVoiceCommitIntent.Inject,
            resolveRemoteDesktopVoiceHoldIntent(0f, 0f, RemoteDesktopVoiceAnchor.RightEdge),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.Inject,
            resolveRemoteDesktopVoiceHoldIntent(-16f, -15f, RemoteDesktopVoiceAnchor.RightEdge),
        )

        // Right edge rail
        assertEquals(
            RemoteDesktopVoiceCommitIntent.InjectAndEnter,
            resolveRemoteDesktopVoiceHoldIntent(-6f, -44f, RemoteDesktopVoiceAnchor.RightEdge),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.StageInQuickText,
            resolveRemoteDesktopVoiceHoldIntent(-48f, -4f, RemoteDesktopVoiceAnchor.RightEdge),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.Cancel,
            resolveRemoteDesktopVoiceHoldIntent(4f, 46f, RemoteDesktopVoiceAnchor.RightEdge),
        )

        // Left edge rail (mirrored inward horizontal gesture)
        assertEquals(
            RemoteDesktopVoiceCommitIntent.InjectAndEnter,
            resolveRemoteDesktopVoiceHoldIntent(6f, -44f, RemoteDesktopVoiceAnchor.LeftEdge),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.StageInQuickText,
            resolveRemoteDesktopVoiceHoldIntent(48f, 4f, RemoteDesktopVoiceAnchor.LeftEdge),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.Cancel,
            resolveRemoteDesktopVoiceHoldIntent(-4f, 46f, RemoteDesktopVoiceAnchor.LeftEdge),
        )

        // Bottom portrait dock
        assertEquals(
            RemoteDesktopVoiceCommitIntent.InjectAndEnter,
            resolveRemoteDesktopVoiceHoldIntent(0f, -42f, RemoteDesktopVoiceAnchor.BottomDock),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.StageInQuickText,
            resolveRemoteDesktopVoiceHoldIntent(-46f, 0f, RemoteDesktopVoiceAnchor.BottomDock),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.Cancel,
            resolveRemoteDesktopVoiceHoldIntent(0f, 42f, RemoteDesktopVoiceAnchor.BottomDock),
        )

        // Top HUD
        assertEquals(
            RemoteDesktopVoiceCommitIntent.InjectAndEnter,
            resolveRemoteDesktopVoiceHoldIntent(45f, 4f, RemoteDesktopVoiceAnchor.TopHud),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.StageInQuickText,
            resolveRemoteDesktopVoiceHoldIntent(-45f, 4f, RemoteDesktopVoiceAnchor.TopHud),
        )
        assertEquals(
            RemoteDesktopVoiceCommitIntent.Cancel,
            resolveRemoteDesktopVoiceHoldIntent(4f, 48f, RemoteDesktopVoiceAnchor.TopHud),
        )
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
}

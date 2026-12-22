import Testing
@testable import OrbisCore

@Suite("IOS-VOICE-01: dictation in the chat draft")
struct VoiceDictationDraftTests {
    // Each partial is the entire current utterance, including corrections, not a delta.
    @Test func partialsReplaceOnlyThisUtterance() {
        var draft = VoiceDictationDraft(original: "原来的草稿")
        #expect(draft.text == "原来的草稿")
        draft.update(" 周三 ")
        #expect(draft.text == "原来的草稿\n周三")
        draft.update("周四下午三点")
        #expect(draft.text == "原来的草稿\n周四下午三点")
        #expect(draft.replacingTranscript(with: "周四下午三点。") == "原来的草稿\n周四下午三点。")
    }

    // A blank final or unavailable final at stop must not erase the last usable partial.
    @Test func emptyResultsKeepTheLastUsableText() {
        var draft = VoiceDictationDraft(original: "已有草稿\n")
        draft.update(" ")
        #expect(draft.text == "已有草稿\n")
        draft.update("保留这句")
        let atStop = draft.text
        draft.update(" \n ")
        #expect(draft.text == atStop)
        #expect(draft.text == "已有草稿\n保留这句")
    }

    @Test func anEmptyDraftDoesNotGainALeadingNewline() {
        var draft = VoiceDictationDraft(original: "")
        draft.update("第一句")
        #expect(draft.text == "第一句")
    }

    // RD-VOICE-01: Simplified zero-mis-tap Hold gesture resolution across all 4 anchors.
    @Test func remoteDesktopVoiceHoldIntentUsesSimplifiedSafeInjectOrEscapeCancelAcrossAllAnchors() {
        for anchor in [RemoteDesktopVoiceAnchor.rightEdge, .leftEdge, .bottomDock, .topHud] {
            // Normal grip jitter and moderate thumb drift (< 64pt) always safely inject without accidental Enter
            #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 0, dy: 0, anchor: anchor) == .inject)
            #expect(resolveRemoteDesktopVoiceHoldIntent(dx: -38, dy: -42, anchor: anchor) == .inject)
            #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 45, dy: 40, anchor: anchor) == .inject)

            // Deliberate escape slide (>= 64pt in any direction) cancels cleanly
            #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 0, dy: 64, anchor: anchor) == .cancel)
            #expect(resolveRemoteDesktopVoiceHoldIntent(dx: -65, dy: 0, anchor: anchor) == .cancel)
            #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 48, dy: -48, anchor: anchor) == .cancel)
        }

        // Single-handed edge taps up to 340ms promote reliably to Hands-Free
        #expect(shouldPromoteRemoteDesktopVoiceTapToHandsFree(elapsedMs: 290, maxDistPt: 12) == true)
        #expect(shouldPromoteRemoteDesktopVoiceTapToHandsFree(elapsedMs: 340, maxDistPt: 23.5) == true)
        #expect(shouldPromoteRemoteDesktopVoiceTapToHandsFree(elapsedMs: 341, maxDistPt: 10) == false)
        #expect(shouldPromoteRemoteDesktopVoiceTapToHandsFree(elapsedMs: 200, maxDistPt: 25) == false)

        // WeChat-style Hold-to-Talk bar gesture zones:
        #expect(resolveChatVoiceHoldAction(dx: 0, dy: 0, fromFullWidthBar: true) == .dropToDraft)
        #expect(resolveChatVoiceHoldAction(dx: -52, dy: -10, fromFullWidthBar: true) == .cancel)
        #expect(resolveChatVoiceHoldAction(dx: 52, dy: -10, fromFullWidthBar: true, allowDirectSend: true) == .sendDirect)
        #expect(resolveChatVoiceHoldAction(dx: 52, dy: -10, fromFullWidthBar: true, allowDirectSend: false) == .dropToDraft)
        #expect(resolveChatVoiceHoldAction(dx: 0, dy: -58, fromFullWidthBar: false, allowDirectSend: true) == .sendDirect)
    }

    @Test func voiceLanguageDefaultsToChineseAndContextualHintsExtractWorkspaceIdentifiers() {
        #expect(OrbisVoiceLanguage.fromStorageId(nil) == .chinese)
        #expect(OrbisVoiceLanguage.fromStorageId("") == .chinese)
        #expect(OrbisVoiceLanguage.chinese.resolvedLocaleTag(systemTag: "en_US") == "zh-CN")
        #expect(OrbisVoiceLanguage.chinese.badge == "中")

        let second = OrbisVoiceLanguage.chinese.next()
        #expect(second == .english)
        #expect(second.resolvedLocaleTag(systemTag: "zh_CN") == "en-US")

        let third = second.next()
        #expect(third == .system)
        #expect(third.resolvedLocaleTag(systemTag: "ja_JP") == "ja-JP")
        #expect(third.next() == .chinese)

        let hints = buildOrbisVoiceContextualStrings(
            extraHints: ["/Volumes/WD1TB/Orbis/orbis", "feat/remote-desktop-voice-input", "/compact"]
        )
        #expect(hints.contains("Orbis"))
        #expect(hints.contains("orbis"))
        #expect(hints.contains("remote-desktop-voice-input"))
        #expect(hints.contains("compact"))
        #expect(hints.contains("TypeScript"))
    }

    // RD-VOICE-01: Multi-segment speech accumulation across thinking pauses + filler cleanup + grapheme undo receipt.
    @Test func remoteDesktopVoiceSegmentAccumulatorAndUndoReceipt() {
        var acc = RemoteDesktopVoiceSegmentAccumulator()
        acc.updatePartial("嗯，帮我看看")
        #expect(acc.cleanedTranscript == "帮我看看")
        let committedFirst = acc.commitSegment("嗯，帮我看看")
        #expect(committedFirst)

        // Second segment after a pause joins CJK cleanly without inserting spurious spaces
        acc.updatePartial("  ")
        #expect(acc.cleanedTranscript == "帮我看看")
        acc.updatePartial("这个函数为什么报错")
        #expect(acc.cleanedTranscript == "帮我看看这个函数为什么报错")
        let committedSecond = acc.commitSegment()
        #expect(committedSecond)

        // Latin/ASCII segments insert a single word-boundary space
        var enAcc = RemoteDesktopVoiceSegmentAccumulator()
        _ = enAcc.commitSegment("git status")
        enAcc.updatePartial("um short")
        #expect(enAcc.cleanedTranscript == "git status short")

        // Undo receipt counts extended grapheme clusters accurately and disables backspace after Enter
        let plainReceipt = RemoteDesktopVoiceUndoReceipt.make(injectedText: "你好👨‍👩‍👧‍👦abc\r\n下一行", enterAppended: false)
        #expect(plainReceipt?.backspaceCount == 10)
        #expect(plainReceipt?.canBackspaceUndo == true)
        #expect(plainReceipt?.canAppendEnter == true)

        let submittedReceipt = RemoteDesktopVoiceUndoReceipt.make(injectedText: "ls -la", enterAppended: true)
        #expect(submittedReceipt?.canBackspaceUndo == false)
        #expect(submittedReceipt?.canAppendEnter == false)
        #expect(RemoteDesktopVoiceUndoReceipt.make(injectedText: "", enterAppended: false) == nil)
    }

    @Test func progressiveRepeatScheduleAndLiveOrReceiptManualBackspaceStayGraphemeExact() {
        #expect(remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: 0) == 300)
        #expect(remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: 300) == 95)
        #expect(remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: 1299) == 95)
        #expect(remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: 1300) == 40)
        #expect(remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: 2600) == 40)

        var acc = RemoteDesktopVoiceSegmentAccumulator()
        _ = acc.commitSegment("开会")
        acc.updatePartial("👨‍👩‍👧‍👦。")
        let firstDel = acc.deleteLastGrapheme()
        #expect(firstDel == RemoteDesktopVoiceBackspaceOutcome(deleted: true, consumedActivePartial: true))
        #expect(acc.cleanedTranscript == "开会👨‍👩‍👧‍👦")

        let secondDel = acc.deleteLastGrapheme()
        #expect(secondDel == RemoteDesktopVoiceBackspaceOutcome(deleted: true, consumedActivePartial: false))
        #expect(acc.cleanedTranscript == "开会")

        _ = acc.deleteLastGrapheme()
        _ = acc.deleteLastGrapheme()
        #expect(acc.cleanedTranscript == "")
        let emptyDel = acc.deleteLastGrapheme()
        #expect(emptyDel == RemoteDesktopVoiceBackspaceOutcome(deleted: false, consumedActivePartial: false))

        var receipt = RemoteDesktopVoiceUndoReceipt.make(injectedText: "好👨‍👩‍👧‍👦。", enterAppended: false)!
        #expect(receipt.backspaceCount == 3)
        receipt = receipt.applyingManualBackspace()
        #expect(receipt.text == "好👨‍👩‍👧‍👦")
        #expect(receipt.backspaceCount == 2)
        #expect(receipt.canBackspaceUndo == true)
        #expect(receipt.canCopyText == true)

        receipt = receipt.applyingManualBackspace().applyingManualBackspace()
        #expect(receipt.text == "")
        #expect(receipt.backspaceCount == 0)
        #expect(receipt.canBackspaceUndo == false)
        #expect(receipt.canCopyText == false)
        #expect(receipt.canAppendEnter == true)

        let submitted = RemoteDesktopVoiceUndoReceipt.make(injectedText: "pwd", enterAppended: true)!
        #expect(submitted.applyingManualBackspace() == submitted)
    }
}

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

    // RD-VOICE-01: Hold-and-slide intent mapping stays bezel-safe across all 4 anchors.
    @Test func remoteDesktopVoiceHoldIntentResolvesAcrossAllAnchors() {
        // Near origin stays direct injection without accidental Enter
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 0, dy: 0, anchor: .rightEdge) == .inject)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: -18, dy: -16, anchor: .rightEdge) == .inject)

        // Right edge (iOS FAB / Android right rail): Up -> Inject+Enter, Left/Inward -> QuickText, Down -> Cancel
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: -8, dy: -44, anchor: .rightEdge) == .injectAndEnter)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: -48, dy: -6, anchor: .rightEdge) == .stageInQuickText)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 4, dy: 46, anchor: .rightEdge) == .cancel)

        // Left edge (Android left rail): Up -> Inject+Enter, Right/Inward -> QuickText, Down -> Cancel
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 6, dy: -44, anchor: .leftEdge) == .injectAndEnter)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 48, dy: 4, anchor: .leftEdge) == .stageInQuickText)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: -4, dy: 46, anchor: .leftEdge) == .cancel)

        // Bottom portrait dock: Up -> Inject+Enter, Left -> QuickText, Down or far Right -> Cancel
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 0, dy: -42, anchor: .bottomDock) == .injectAndEnter)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: -46, dy: 0, anchor: .bottomDock) == .stageInQuickText)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 0, dy: 42, anchor: .bottomDock) == .cancel)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 52, dy: 0, anchor: .bottomDock) == .cancel)

        // Top HUD (bezel above): Right -> Inject+Enter, Left -> QuickText, Down -> Cancel
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 45, dy: 4, anchor: .topHud) == .injectAndEnter)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: -45, dy: 4, anchor: .topHud) == .stageInQuickText)
        #expect(resolveRemoteDesktopVoiceHoldIntent(dx: 4, dy: 48, anchor: .topHud) == .cancel)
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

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

        // WeChat-style Hold-to-Talk bar gesture zones (Chat + Remote Desktop):
        assertEquals(ChatVoiceHoldAction.DropToDraft, resolveChatVoiceHoldAction(0f, 0f, fromFullWidthBar = true))
        assertEquals(ChatVoiceHoldAction.Cancel, resolveChatVoiceHoldAction(-52f, -10f, fromFullWidthBar = true))
        assertEquals(ChatVoiceHoldAction.SendDirect, resolveChatVoiceHoldAction(52f, -10f, fromFullWidthBar = true, allowDirectSend = true))
        assertEquals(ChatVoiceHoldAction.DropToDraft, resolveChatVoiceHoldAction(52f, -10f, fromFullWidthBar = true, allowDirectSend = false))
        assertEquals(ChatVoiceHoldAction.SendDirect, resolveChatVoiceHoldAction(0f, -58f, fromFullWidthBar = false, allowDirectSend = true))

        assertEquals(RemoteDesktopVoiceCommitIntent.Inject, resolveRemoteDesktopHoldBarIntent(0f, 0f, dockSide = 1))
        assertEquals(RemoteDesktopVoiceCommitIntent.Cancel, resolveRemoteDesktopHoldBarIntent(-50f, 0f, dockSide = 1))
        assertEquals(RemoteDesktopVoiceCommitIntent.InjectAndEnter, resolveRemoteDesktopHoldBarIntent(0f, -46f, dockSide = 1))
        assertEquals(RemoteDesktopVoiceCommitIntent.Inject, resolveRemoteDesktopHoldBarIntent(0f, 0f, dockSide = -1))
        assertEquals(RemoteDesktopVoiceCommitIntent.Cancel, resolveRemoteDesktopHoldBarIntent(50f, 0f, dockSide = -1))
        assertEquals(RemoteDesktopVoiceCommitIntent.InjectAndEnter, resolveRemoteDesktopHoldBarIntent(0f, -46f, dockSide = -1))

        // Live character-by-character partial extraction (RESULTS_RECOGNITION + UNSTABLE_TEXT):
        val onlyUnstable = joinLiveStableAndUnstable("", "实时显示")
        assertEquals("", onlyUnstable.stable)
        assertEquals("实时显示", onlyUnstable.unstable)
        assertEquals("实时显示", onlyUnstable.combined)

        val splitClause = joinLiveStableAndUnstable("实时显示草稿，", "边说边出字")
        assertEquals("实时显示草稿，", splitClause.stable)
        assertEquals("边说边出字", splitClause.unstable)
        assertEquals("实时显示草稿，边说边出字", splitClause.combined)

        // Deduplicates OEMs that repeat cumulative prefix inside UNSTABLE_TEXT or RESULTS_RECOGNITION:
        val cumulativeUnstable = joinLiveStableAndUnstable("实时显示", "实时显示草稿")
        assertEquals("实时显示", cumulativeUnstable.stable)
        assertEquals("草稿", cumulativeUnstable.unstable)
        assertEquals("实时显示草稿", cumulativeUnstable.combined)

        val cumulativeStable = joinLiveStableAndUnstable("实时显示草稿", "草稿")
        assertEquals("实时显示草稿", cumulativeStable.stable)
        assertEquals("", cumulativeStable.unstable)
        assertEquals("实时显示草稿", cumulativeStable.combined)

        val acc = RemoteDesktopVoiceSegmentAccumulator()
        acc.updatePartialParts(joinLiveStableAndUnstable("", "嗯"))
        // Unfinished live syllable "嗯" is NOT prematurely stripped before speech settles:
        assertEquals("嗯", acc.livePreviewTranscript())
        acc.updatePartialParts(joinLiveStableAndUnstable("嗯，帮我看看", "MainAct"))
        assertEquals("帮我看看MainAct", acc.livePreviewTranscript())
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

        // Simulate pre-JDK-20 BreakIterator that splits after ZWJ (0x200D) and across flag/skin-tone code points:
        val zwjSample = "你好👨‍👩‍👧‍👦🇨🇳👍🏽a"
        val rawCodePointOffsets = buildList {
            var idx = 0
            add(0)
            while (idx < zwjSample.length) {
                idx += Character.charCount(Character.codePointAt(zwjSample, idx))
                add(idx)
            }
        }.toIntArray()
        assertEquals(6, coalesceExtendedGraphemeBoundaries(zwjSample, rawCodePointOffsets).size - 1)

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

    @Test fun workspaceAlignerMatchesActiveCodeFilesFuzzyBranchesAndPackageManager() {
        val ctx = OrbisVoiceWorkspaceContext(
            files = listOf("VoiceInputController.kt", "host-service.ts", "ChatComposerView.swift"),
            branches = listOf("feat/voice-pipeline", "fix/relay-reconnect"),
            packageManager = "pnpm",
        )
        val out = VoiceWorkspaceAligner.align(
            "<|zh|>那个，嗯，请检查 voice input controller 点 kt 和 host 横杠 service 点 ts，切到 feat 斜杠 voice down pipeline 分支跑一下 npm test 监听 八零八零",
            ctx,
        )
        org.junit.Assert.assertTrue(out.changed)
        assertEquals(
            "请检查 VoiceInputController.kt 和 host-service.ts，切到 feat/voice-pipeline 分支跑一下 pnpm test 监听 8080",
            out.text,
        )
        org.junit.Assert.assertTrue(VoiceWorkspaceAligner.containsSelfCorrection("打开 StatusViews，呃不对，打开 DesignSettings"))
        org.junit.Assert.assertFalse(VoiceWorkspaceAligner.containsSelfCorrection("查看当前 git worktree 状态"))
    }

    @Test fun cursorAnchoredVoiceDictationDraftSplicesInlineWithSmartBoundaries() {
        val base = "请检查  的实现"
        var draft = VoiceDictationDraft(original = base, cursorUtf16 = 4)
        draft = draft.updating("VoiceInputController.kt")
        assertEquals("请检查 VoiceInputController.kt 的实现", draft.text)
        assertEquals(4 + "VoiceInputController.kt".length, draft.cursorAfterTranscript)

        var asciiDraft = VoiceDictationDraft(original = "run status", cursorUtf16 = 3)
        asciiDraft = asciiDraft.updating("git")
        assertEquals("run git status", asciiDraft.text)
        assertEquals("run git".length, asciiDraft.cursorAfterTranscript)

        // Empty update never clobbers the last valid partial
        assertEquals("run git status", asciiDraft.updating("   ").text)
    }

    @Test fun wavEncoderProducesValidRiffHeaderAndCloudPresetEndpointsEnforceHttps() {
        val samples = shortArrayOf(0, 1200, -1200, 32767, -32768)
        val wav = OrbisVoiceWavEncoder.encode16kMonoPcm(samples)
        assertEquals(44 + samples.size * 2, wav.size)
        assertEquals("RIFF", String(wav, 0, 4, Charsets.US_ASCII))
        assertEquals("WAVEfmt ", String(wav, 8, 8, Charsets.US_ASCII))
        assertEquals("data", String(wav, 36, 4, Charsets.US_ASCII))

        val cfg = OrbisCloudVoiceConfig(enabled = true).withPreset(OrbisCloudVoicePreset.Groq)
        org.junit.Assert.assertTrue(cfg.isUsable)
        assertEquals("whisper-large-v3-turbo", cfg.asrModel)
        org.junit.Assert.assertNotNull(
            OrbisCloudVoiceClient.resolveEndpointUrl(cfg.baseUrl, "/audio/transcriptions"),
        )
        org.junit.Assert.assertNull(
            OrbisCloudVoiceClient.resolveEndpointUrl("http" + "://insecure.example.com/v1", "/audio/transcriptions"),
        )
        org.junit.Assert.assertNotNull(
            OrbisCloudVoiceClient.resolveEndpointUrl("http" + "://127.0.0.1:18960/v1", "/audio/transcriptions"),
        )

        assertEquals(0f, normalizeVoiceRmsLevel(-60f), 0.001f)
        assertEquals(1f, normalizeVoiceRmsLevel(-5f), 0.001f)
        org.junit.Assert.assertTrue(smoothVoiceAudioLevel(0f, 1f) in 0.5f..0.55f)
    }

    @Test fun adaptiveVoiceMeterAutoRangesNegativeDbfsAospDbIntegerScaleAndTextFallback() {
        // 1. Xiaomi HyperOS / OEM negative dBFS scale (-52 dBFS silence -> -24 dBFS speech -> -51 dBFS silence)
        val negMeter = OrbisAdaptiveVoiceMeter()
        negMeter.reset(0.06f)
        val negSilence = negMeter.onRmsSample(-52f, nowMs = 100L)
        org.junit.Assert.assertTrue("Initial silence stays low: $negSilence", negSilence < 0.12f)
        val negSpeech1 = negMeter.onRmsSample(-28f, nowMs = 160L)
        val negSpeech2 = negMeter.onRmsSample(-20f, nowMs = 220L)
        org.junit.Assert.assertTrue("Negative dBFS speech surges vividly: $negSpeech1 -> $negSpeech2", negSpeech2 > 0.58f)
        var negDecay = negSpeech2
        for (step in 1..8) {
            negDecay = negMeter.onRmsSample(-51f, nowMs = 220L + step * 60L)
        }
        org.junit.Assert.assertTrue("Returns cleanly to quiet floor after speech: $negDecay", negDecay < 0.16f)

        // 2. Standard Google AOSP relative dB scale (-2 dB silence -> +7.5 dB speech)
        val aospMeter = OrbisAdaptiveVoiceMeter()
        aospMeter.reset(0.06f)
        aospMeter.onRmsSample(-2f, nowMs = 100L)
        val aospSpeech = aospMeter.onRmsSample(7.5f, nowMs = 170L)
        org.junit.Assert.assertTrue("AOSP dB speech surges: $aospSpeech", aospSpeech > 0.45f)

        // 3. OEM 0..100 integer RMS scale (2 silence -> 64 normal speech -> 4 quiet pause)
        val intMeter = OrbisAdaptiveVoiceMeter()
        intMeter.reset(0.06f)
        intMeter.onRmsSample(2f, nowMs = 100L)
        var intNormal = 0f
        for (k in 1..3) {
            intNormal = intMeter.onRmsSample(64f, nowMs = 100L + k * 35L)
        }
        var intQuiet = intNormal
        for (k in 1..5) {
            intQuiet = intMeter.onRmsSample(4f, nowMs = 220L + k * 35L)
        }
        org.junit.Assert.assertTrue("0..100 scale modulates dynamically ($intNormal vs $intQuiet)", intNormal > intQuiet + 0.35f)

        // 4. OEM omits onRmsChanged (or emits flat 0f) while streaming partial characters
        val fallbackMeter = OrbisAdaptiveVoiceMeter()
        fallbackMeter.reset(0.06f)
        fallbackMeter.onRmsSample(0f, nowMs = 100L)
        fallbackMeter.onRmsSample(0f, nowMs = 160L)
        val syllableSurge = fallbackMeter.onSpeechActivity(deltaChars = 3, nowMs = 210L)
        org.junit.Assert.assertTrue("Streaming syllable activity drives voiceprint impulse: $syllableSurge", syllableSurge > 0.35f)
        var cooled = syllableSurge
        for (tick in 1..10) {
            cooled = fallbackMeter.onTickDecay(nowMs = 210L + tick * 90L)
        }
        org.junit.Assert.assertTrue("Impulse decays smoothly during pause: $cooled", cooled < 0.12f)
    }
}

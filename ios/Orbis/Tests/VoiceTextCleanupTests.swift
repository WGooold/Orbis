import Foundation
import Testing
@testable import OrbisCore

@Suite("Voice text cleanup and ADR-0124 workspace symbol alignment")
struct VoiceTextCleanupTests {
    @Test func removesOnlyClearFillerInterjections() {
        #expect(VoiceTextCleanupRules.clean("嗯，我想说，呃，明天上午十点开会。") == "我想说，明天上午十点开会。")
        #expect(VoiceTextCleanupRules.clean("Um, I think, uh, we should meet tomorrow.") == "I think, we should meet tomorrow.")
    }

    @Test func preservesMeaningfulText() {
        #expect(VoiceTextCleanupRules.clean("这是额外的内容。") == "这是额外的内容。")
        #expect(VoiceTextCleanupRules.clean("嗯？你刚才说什么？") == "嗯？你刚才说什么？")
        #expect(VoiceTextCleanupRules.clean("我就是这么想的。") == "我就是这么想的。")
    }

    @Test func alignsSpokenWorkspaceFilenamesBranchesAndCommandsWithoutTouchingUnrelatedProse() {
        let context = OrbisVoiceWorkspaceContext(
            files: ["VoiceInputController.swift", "host-service.ts", "package.json", "Cargo.toml"],
            branches: ["main", "feat/voice-pipeline", "fix/agy-desktop-v5"],
            packageManager: "pnpm"
        )

        let fileOutcome = VoiceWorkspaceAligner.align(
            "嗯，打开那个 voice input controller，点 swift 检查一下 AG Desktop 的连接状态。",
            context: context
        )
        #expect(fileOutcome.text == "打开那个 VoiceInputController.swift 检查一下 agyDesktop 的连接状态。")
        #expect(fileOutcome.changed == true)

        let branchOutcome = VoiceWorkspaceAligner.align(
            "那个，先 git check out 到 feat 斜杠 voice 杠 down pipeline 分支，再加个 杠杠 filter 参数跑 npm test。",
            context: context
        )
        #expect(branchOutcome.text == "先 git checkout 到 feat/voice-pipeline 分支，再加个 --filter 参数跑 pnpm test。")

        let portOutcome = VoiceWorkspaceAligner.align(
            "把端口改成八零八零，查一下 text script 和 package 点 JSON 还有 host service 点 TS。",
            context: context
        )
        #expect(portOutcome.text == "把端口改成8080，查一下 TypeScript 和 package.json 还有 host-service.ts。")
    }

    @Test func detectsSelfCorrectionMarkersAndEncodesInMemory16kWavHeader() {
        #expect(VoiceWorkspaceAligner.containsSelfCorrection("把端口设成3000，呃不对，设成8080"))
        #expect(!VoiceWorkspaceAligner.containsSelfCorrection("帮我看一下 package.json 里的依赖"))

        let wav = OrbisVoiceWavEncoder.encode16kMonoPCM([0, 1200, -1200, 32767])
        #expect(wav.count == 44 + 8)
        #expect(String(data: wav.subdata(in: 0..<4), encoding: .ascii) == "RIFF")
        #expect(String(data: wav.subdata(in: 8..<12), encoding: .ascii) == "WAVE")
    }

    @Test func cursorAnchoredVoiceDraftSplicesInlineWithSmartBoundaries() {
        var midCjk = VoiceDictationDraft(original: "请检查一下状态", cursorUTF16: 5)
        midCjk.update("VoiceInputController.swift的")
        #expect(midCjk.text == "请检查一下VoiceInputController.swift的状态")
        #expect(midCjk.cursorAfterTranscript == ("请检查一下VoiceInputController.swift的" as NSString).length)

        var asciiJoin = VoiceDictationDraft(original: "run test", cursorUTF16: 3)
        asciiJoin.update("pnpm")
        #expect(asciiJoin.text == "run pnpm test")

        #expect(normalizeVoiceRmsLevel(dBFS: -60) == 0)
        #expect(normalizeVoiceRmsLevel(dBFS: -5) == 1)
        #expect(smoothVoiceAudioLevel(previous: 0, target: 1) > 0.4)
    }
}

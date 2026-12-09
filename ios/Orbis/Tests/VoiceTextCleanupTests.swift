import Foundation
import Testing
@testable import OrbisCore

@Suite("Voice text cleanup rules")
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
}

import Foundation
import Testing
@testable import OrbisCore

struct ComputerPathMentionTests {
    // CHAT-PATH-01: only a newly inserted @ at the current caret opens the computer browser.
    @Test func recognizesCaretInsertionAndIgnoresPasteCompositionAndUnrelatedEdits() {
        #expect(ComputerPathMention.triggerRange(previous: "检查 ", current: "检查 @", caretUTF16: 4, markedText: false) == NSRange(location: 3, length: 1))
        #expect(ComputerPathMention.triggerRange(previous: "先后", current: "先@后", caretUTF16: 2, markedText: false) == NSRange(location: 1, length: 1))
        #expect(ComputerPathMention.triggerRange(previous: "", current: "@file", caretUTF16: 5, markedText: false) == nil)
        #expect(ComputerPathMention.triggerRange(previous: "x", current: "x@", caretUTF16: 2, markedText: true) == nil)
        #expect(ComputerPathMention.triggerRange(previous: "abc", current: "ab@c", caretUTF16: 4, markedText: false) == nil)
    }

    // CHAT-PATH-01: selection replaces only the trigger and preserves surrounding draft text/caret.
    @Test func insertsComputerPathAtTriggerAndQuotesPathsContainingSpaces() {
        let simple = ComputerPathMention.insertion(path: "/repo/Source.swift", into: "检查 @ 后续", replacing: NSRange(location: 3, length: 1))
        #expect(simple?.text == "检查 @/repo/Source.swift 后续")
        #expect(simple?.caretUTF16 == 22)

        let spaced = ComputerPathMention.insertion(path: "C:\\Users\\Ada Lovelace\\notes.md", into: "看@", replacing: NSRange(location: 1, length: 1))
        #expect(spaced?.text == "看 @\"C:\\Users\\Ada Lovelace\\notes.md\" ")
        #expect(spaced?.caretUTF16 == ("看 @\"C:\\Users\\Ada Lovelace\\notes.md\" ").utf16.count)
        #expect(ComputerPathMention.insertion(path: "/repo/file", into: "@", replacing: NSRange(location: 0, length: 1))?.text == "@/repo/file ")
        #expect(ComputerPathMention.insertion(path: "/repo/file", into: "x", replacing: NSRange(location: 0, length: 1)) == nil)
    }

    // CHAT-PATH-02: a selected directory is inserted as the same literal path reference as a file.
    @Test func insertsComputerDirectoryPathAtTrigger() {
        let folder = ComputerPathMention.insertion(path: "/repo/packages/shared", into: "检查 @ 后续",
                                                   replacing: NSRange(location: 3, length: 1))
        #expect(folder?.text == "检查 @/repo/packages/shared 后续")
        #expect(folder?.caretUTF16 == 25)
    }

    // GEMINI-WEB-MCP-01: Gemini Web @MCP picker deduplicates handles vendor-neutrally and inserts unquoted @<Handle>.
    @Test func geminiWebMcpCandidatesAndUnquotedInsertion() {
        let mcpCommand = SlashCommand(
            name: "mcp",
            description: nil,
            source: "builtin",
            argument: .init(
                kind: "enum",
                required: true,
                hint: nil,
                options: [
                    RuntimeOption(value: "current", label: "当前电脑 (@Orbis Studio Mac (Lab))", description: nil),
                    RuntimeOption(value: "none", label: "不附加 MCP", description: nil),
                    RuntimeOption(value: "Cloud Docs, Orbis Dev Box", label: "网页已发现", description: nil),
                ]
            )
        )
        let candidates = GeminiWebMcpMention.candidates(
            currentHostName: "Orbis · Studio Mac (Lab)",
            pairedHostNames: ["Orbis · Studio Mac (Lab)", "Orbis · Linux Node", "render-rig"],
            commands: [mcpCommand],
            permissionManagement: nil
        )
        #expect(candidates.map(\.handle) == [
            "Orbis Studio Mac (Lab)",
            "Cloud Docs",
            "Orbis Dev Box",
            "Orbis Linux Node",
            "Orbis Render Rig",
        ])

        let inline = GeminiWebMcpMention.insertion(
            handle: "Orbis Studio Mac",
            into: "检查 @日志",
            replacing: NSRange(location: 3, length: 1)
        )
        #expect(inline?.text == "检查 @Orbis Studio Mac 日志")
        #expect(inline?.caretUTF16 == ("检查 @Orbis Studio Mac ").utf16.count)

        let tight = GeminiWebMcpMention.insertion(
            handle: "@Orbis Dev Box",
            into: "看@",
            replacing: NSRange(location: 1, length: 1)
        )
        #expect(tight?.text == "看 @Orbis Dev Box ")
        #expect(tight?.caretUTF16 == ("看 @Orbis Dev Box ").utf16.count)

        let appended = GeminiWebMcpMention.appendingMention("Orbis Studio Mac", to: "请排查构建失败")
        #expect(appended.text == "请排查构建失败 @Orbis Studio Mac ")
    }
}

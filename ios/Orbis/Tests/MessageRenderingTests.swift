import Foundation
import Testing
@testable import OrbisCore

@Suite("Normalized message rendering")
struct MessageRenderingTests {
    // A Host-issued inline action must stay clickable through Markdown preparation, while reply copy keeps only its label.
    @Test func inlineReferenceKeepsUnicodeLabelAndOmitsOpaqueTargetFromCopy() throws {
        let target = "orbis-message-file:" + String(repeating: "a", count: 64)
        let source = #"🙂 Read [报告\[最终\].md:18–20](<"# + target + ">) first. [second](<" + target + ">)"
        let row = try #require(PreparedMarkdownDocument(source).rows.first)
        guard case .text(let text) = row.kind else { Issue.record("Expected an inline Markdown row"); return }
        #expect(String(text.characters) == "🙂 Read 报告[最终].md:18–20 first. second")
        #expect(text.runs.compactMap { messageFileReferenceId($0.link?.absoluteString) } == [target, target])
        #expect(copyableMessageText(source) == String(text.characters))
        #expect(messageFileReferenceId(target + "\n") == nil)
    }

    // Legacy text, supported file cards and unknown future blocks all decode in the same reply without granting unknown actions.
    @Test func unreadableRenderPayloadKeepsFallbackWithoutBecomingInteractive() throws {
        let target = "orbis-message-file:" + String(repeating: "b", count: 64)
        let blocks: [[String: Any]] = [
            ["type": "text", "text": "before"],
            ["type": "render", "renderKind": "video", "text": "Attachment unavailable", "file": ["fileName": "ignored", "referenceId": target]],
            ["type": "render", "renderKind": "file_reference", "text": "报告.md", "file": ["fileName": "报告.md", "referenceId": target, "line": 7]],
            ["type": "render", "renderKind": "file_reference", "text": "missing.md", "file": false],
        ]
        let contents = try JSONDecoder().decode([ChatContent].self, from: JSONSerialization.data(withJSONObject: blocks))
        #expect(contents.map(\.fileAction) == [nil, nil, target, nil])
        #expect(contents.map(\.visibleText) == ["before", "Attachment unavailable", "报告.md", "missing.md"])
        #expect(contents[2].file?.line == 7)
    }

    // Local Markdown links (Unicode/space file:// URLs, POSIX, Windows, relative paths) must preserve
    // clickable `.link` runs through Foundation's Markdown parser without changing visible copyable text
    // or rewriting inline codespans.
    @Test func localMarkdownLinksPreserveClickableAttributesAndVisibleText() throws {
        let source = #"See [notes.md](file:///Users/demo/我的文档/notes.md#L10-L20), [a](docs/a.md), [win](C:\Work\报告 (1).md:12), and `[code](docs/ignored.md)`."#
        let row = try #require(PreparedMarkdownDocument(source).rows.first)
        guard case .text(let text) = row.kind else { Issue.record("Expected inline text row"); return }
        #expect(String(text.characters) == "See notes.md, a, win, and [code](docs/ignored.md).")

        let parsedLinks = text.runs.compactMap { run -> (String, Int?)? in
            guard let raw = run.link?.absoluteString else { return nil }
            return parseMarkdownFileLinkTarget(raw)
        }
        #expect(parsedLinks.count == 3)
        #expect(parsedLinks[0].0 == "/Users/demo/我的文档/notes.md")
        #expect(parsedLinks[0].1 == 10)
        #expect(parsedLinks[1].0 == "docs/a.md")
        #expect(parsedLinks[1].1 == nil)
        #expect(parsedLinks[2].0 == #"C:\Work\报告 (1).md"#)
        #expect(parsedLinks[2].1 == 12)
    }

    @Test func localMarkdownAndStandaloneHtmlImagesProduceLocalImageRows() throws {
        let source = """
        ![架构图](assets/arch.png)

        <img src="./images/logo.svg" alt="Logo" />

        ![Remote](https://example.com/pic.png)
        """
        let doc = PreparedMarkdownDocument(source)
        var localImages: [(String, String)] = []
        var remoteImages: [(String, String)] = []
        for row in doc.rows {
            switch row.kind {
            case .localImage(let alt, let ref): localImages.append((alt, ref))
            case .image(let alt, let url): remoteImages.append((alt, url.absoluteString))
            default: break
            }
        }
        #expect(localImages.count == 2)
        #expect(localImages[0].0 == "架构图")
        #expect(localImages[0].1 == "assets/arch.png")
        #expect(localImages[1].0 == "Logo")
        #expect(localImages[1].1 == "./images/logo.svg")
        #expect(remoteImages.count == 1)
        #expect(remoteImages[0].1 == "https://example.com/pic.png")
    }
}

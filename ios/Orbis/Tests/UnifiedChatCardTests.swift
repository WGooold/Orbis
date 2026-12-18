import Foundation
import Testing
@testable import OrbisCore

struct UnifiedChatCardTests {
    private func signature(_ rows: [ChatRow]) -> [[String]] {
        rows.map { $0.messages.flatMap { $0.content.map { block in
            block.type == "tool_call" ? "tool:\(block.toolCallId ?? "")" : "\(block.type):\(block.text ?? "")"
        } } }
    }
    private func text(_ id: String) -> ChatMessage {
        ChatMessage(messageId: id, role: "assistant", content: [ChatContent(type: "text", text: id, toolName: nil, artifact: nil)], timestamp: 0, isError: nil)
    }

    // S31 / SC50: the exact same fixture is read by Android; turn labels and message packing are irrelevant.
    @Test func allBackendsShareVisualStepsForNativeMessagesAndBlocks() throws {
        struct Fixture: Decodable { let steps: [[ChatContent]]; let expectedCards: [[String]] }
        let url = try #require(Bundle.module.url(forResource: "chat-card-layout", withExtension: "json", subdirectory: "Fixtures"))
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
        func message(_ id: String, _ content: [ChatContent]) -> ChatMessage {
            ChatMessage(messageId: id, role: "assistant", content: content, timestamp: 0, isError: nil)
        }
        let perStep = fixture.steps.enumerated().map { message("step-\($0.offset)", $0.element) }
        let perBlock = fixture.steps.flatMap { $0 }.enumerated().map { message("block-\($0.offset)", [$0.element]) }
        let bundled = [message("bundled", fixture.steps.flatMap { $0 })]
        for (backend, messages) in [("pi", perStep), ("dsh", bundled), ("claude", perBlock), ("codex", perBlock), ("codexDesktop", perStep)] {
            let anchors = Dictionary(uniqueKeysWithValues: messages.map { ($0.messageId, "native-" + $0.messageId) })
            #expect(signature(chatRows(messages, turnIdsByMessageId: anchors)) == fixture.expectedCards, "\(backend)")
            #expect(signature(chatRows(messages)) == fixture.expectedCards, "\(backend)")
        }
        let rows = chatRows(bundled)
        #expect(rows.map(\.completedIds) == [[], [], ["bundled"]])
        #expect(assistantCardContent(rows[0].messages).tools.count == 2)
        #expect(assistantCardContent(rows[1].messages).tools.count == 1)
        let timing = SessionTurnTiming(turnId: "outer", startedAt: 0, durationMs: 100, turnIndex: nil, messageId: "bundled")
        let transcript = ChatTranscript(messages: bundled, turnTimings: ["outer": timing])
        #expect(transcript.timingsByRow.keys.sorted() == [rows[2].id])
        #expect(transcript.changeAnchorsByRow[rows[0].id]?.isEmpty == true)
        #expect(transcript.changeAnchorsByRow[rows[2].id] == ["bundled"])
    }

    // Parallel calls stay collapsed/paged and use their stable native tool ID through persistence.
    @Test func parallelToolsRetainIdentityAndUseBoundedPages() {
        func tool(_ index: Int) -> ChatContent { ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "call-\(index)") }
        let before = chatRows([ChatMessage(messageId: "live", role: "assistant", content: [tool(0)], timestamp: 0, isError: nil)])
        let after = chatRows([ChatMessage(messageId: "stored", role: "assistant", content: (0..<24).map(tool), timestamp: 0, isError: nil)], previous: before)
        #expect(after.count == 1 && after[0].id == before[0].id)
        #expect(assistantCardContent(after[0].messages).tools.count == 24)
        #expect(chatToolPageSize == 8)
    }

    // Block budgets cannot depend on backend message packing or shift existing starts after prepend.
    @Test func proseBoundariesSurvivePrependAndNativeTurnChanges() {
        let original = (0..<9).map { text("m\($0)") }
        let before = chatRows(original)
        #expect(before.map { $0.messages.count } == [4, 4, 1])
        let after = chatRows([text("older0"), text("older1")] + original, previous: before)
        #expect(after.map(\.id) == ["older0"] + before.map(\.id))
        #expect(signature(before) == signature(chatRows(original, turnIdsByMessageId: ["m0": "first", "m8": "second"])))
        let packed = ChatMessage(messageId: "packed", role: "assistant", content: original.flatMap(\.content), timestamp: 0, isError: nil)
        #expect(signature(before) == signature(chatRows([packed])))
    }

    // CHAT-IMAGE-THUMB-01: output file references and artifacts stay attached to their message's card
    // instead of triggering prose splits (which would also reset the 4-thumbnail per-message cap).
    @Test func outputReferencesAndArtifactsDoNotSplitAssistantCard() {
        func outputImage(_ index: Int) -> ChatContent {
            ChatContent(type: "render", text: "out-\(index).png", toolName: nil, artifact: nil,
                        renderKind: "file_reference",
                        file: MessageFileReference(fileName: "out-\(index).png",
                                                   referenceId: "orbis-message-file:" + String(repeating: String(format: "%x", index), count: 64),
                                                   line: nil, endLine: nil),
                        purpose: "output")
        }
        let artifact = RemoteArtifact(artifactId: UUID().uuidString.lowercased(), fileName: "art.png", mimeType: "image/png", size: 512, sha256: nil, path: nil)
        let message = ChatMessage(
            messageId: "out-batch", role: "assistant",
            content: [
                ChatContent(type: "text", text: "生成了 6 张图", toolName: nil, artifact: nil),
                outputImage(1), outputImage(2), outputImage(3),
                ChatContent(type: "artifact", text: nil, toolName: nil, artifact: artifact),
                outputImage(5), outputImage(6),
            ],
            timestamp: 1, isError: nil
        )
        let rows = chatRows([message])
        #expect(rows.count == 1)
        #expect(rows[0].messages.count == 1)
        #expect(rows[0].messages[0].content.count == 7)
        #expect(ChatImageThumbnails.inlineThumbnailIndices(in: rows[0].messages[0]) == [1, 2, 3, 4])
    }

    // Hiding tool call output omits tool blocks and tool-only rows across all backend packings
    // while keeping prose steps, turn timings, file-change anchors, and instant toggle restoration.
    @Test func hidingToolOutputStripsToolBlocksAndPreservesTurnAndChangeAnchors() async throws {
        struct Fixture: Decodable { let steps: [[ChatContent]]; let expectedCards: [[String]] }
        let url = try #require(Bundle.module.url(forResource: "chat-card-layout", withExtension: "json", subdirectory: "Fixtures"))
        let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
        let expectedHidden = fixture.expectedCards
            .map { card in card.filter { !$0.hasPrefix("tool:") } }
            .filter { !$0.isEmpty }
        func message(_ id: String, _ content: [ChatContent], role: String = "assistant") -> ChatMessage {
            ChatMessage(messageId: id, role: role, content: content, timestamp: 0, isError: nil)
        }
        let perStep = fixture.steps.enumerated().map { message("step-\($0.offset)", $0.element) }
        let perBlock = fixture.steps.flatMap { $0 }.enumerated().map { message("block-\($0.offset)", [$0.element]) }
        let bundled = [message("bundled", fixture.steps.flatMap { $0 })]
        for (backend, messages) in [("pi", perStep), ("dsh", bundled), ("claude", perBlock), ("codex", perBlock), ("codexDesktop", perStep)] {
            let presentation = chatPresentation(messages, showToolOutput: false)
            let hiddenRows = chatRows(presentation.messages, showToolOutput: false)
            #expect(signature(hiddenRows) == expectedHidden, "\(backend)")
            #expect(hiddenRows.allSatisfy { assistantCardContent($0.messages).tools.isEmpty }, "\(backend)")
        }

        var toolResult = message("tool-res", [ChatContent(type: "text", text: "stdout", toolName: nil, artifact: nil)], role: "tool")
        toolResult.toolCallId = "c1"
        let turnMessages = [
            message("u1", [ChatContent(type: "text", text: "run checks", toolName: nil, artifact: nil)], role: "user"),
            message("lead-tool", [ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "c0")]),
            message("prose-1", [ChatContent(type: "text", text: "检查完毕，已修改文件。", toolName: nil, artifact: nil)]),
            message("tail-tool", [ChatContent(type: "tool_call", text: nil, toolName: "edit", artifact: nil, toolCallId: "c1")]),
            toolResult,
        ]
        let timing = SessionTurnTiming(turnId: "t1", startedAt: 10, durationMs: 250, turnIndex: nil, messageId: "tail-tool")
        let liveSummary = ToolSummary(
            tool: ToolIdentity(agent: ToolAgent(hostId: "h", agentKind: "codex", sessionId: "s"), toolCallId: "live-1"),
            order: 99, toolName: "bash", phase: "running", isError: nil,
            inputSummary: nil, resultSummary: nil, errorSummary: nil
        )
        let worker = ChatTranscriptWorker()
        let hiddenPub = await worker.publish(
            identity: "h|rt|s|0|0",
            input: ChatPublicationInput(
                messages: turnMessages, timings: ["t1": timing], tools: [liveSummary],
                displayIds: ["canonical-tail": "tail-tool"], showToolOutput: false
            )
        )
        let hiddenAssistantRows = hiddenPub.transcript.rows.filter { !$0.isUser }
        #expect(hiddenAssistantRows.count == 1)
        let row = hiddenAssistantRows[0]
        #expect(assistantCardContent(row.messages).tools.isEmpty)
        #expect(row.completedIds == ["lead-tool", "prose-1", "tail-tool"])
        #expect(hiddenPub.transcript.timingsByRow[row.id] == [timing])
        #expect(hiddenPub.transcript.changeAnchorsByRow[row.id]?.contains("canonical-tail") == true)
        #expect(hiddenPub.transcript.toolResultsByRow.isEmpty)

        let shownPub = await worker.publish(
            identity: "h|rt|s|0|1",
            input: ChatPublicationInput(
                messages: turnMessages, timings: ["t1": timing], tools: [liveSummary],
                displayIds: ["canonical-tail": "tail-tool"], showToolOutput: true
            )
        )
        let shownTools = shownPub.transcript.rows.filter { !$0.isUser }.reduce(0) { $0 + assistantCardContent($1.messages).tools.count }
        #expect(shownTools == 3)

        // Preference helper defaults to true and persists false/true cleanly in isolated UserDefaults.
        let suiteName = "orbis.test.toolOutput.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        #expect(OrbisChatPreferences.showToolOutput(in: defaults) == true)
        OrbisChatPreferences.setShowToolOutput(false, in: defaults)
        #expect(OrbisChatPreferences.showToolOutput(in: defaults) == false)
        OrbisChatPreferences.setShowToolOutput(true, in: defaults)
        #expect(OrbisChatPreferences.showToolOutput(in: defaults) == true)

        // History branch single-entry preview strips embedded tool_call blocks when tool output is hidden,
        // and yields an empty preview when a node contains only tool calls.
        let mixedHistoryEntry = message("hist-mixed", [
            ChatContent(type: "text", text: "分支节点正文", toolName: nil, artifact: nil),
            ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "hc-1"),
        ])
        let hiddenPreview = historyEntryPreviewRows(mixedHistoryEntry, showToolOutput: false)
        #expect(hiddenPreview.count == 1)
        #expect(assistantCardContent(hiddenPreview[0].messages).tools.isEmpty)
        #expect(hiddenPreview[0].messages[0].text == "分支节点正文")

        let shownPreview = historyEntryPreviewRows(mixedHistoryEntry, showToolOutput: true)
        #expect(shownPreview.count == 1)
        #expect(assistantCardContent(shownPreview[0].messages).tools.count == 1)

        let toolOnlyHistoryEntry = message("hist-tool-only", [
            ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "hc-2"),
        ])
        #expect(historyEntryPreviewRows(toolOnlyHistoryEntry, showToolOutput: false).isEmpty)
    }
}

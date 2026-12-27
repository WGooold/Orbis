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
        #expect(rows.map(\.completedIds) == [["bundled"]])
        #expect(assistantCardContent(rows[0].messages).tools.count == 3)
        let segments = assistantCardSegments(rows[0].messages)
        #expect(segments.count == 2)
        if case .process(_, let items) = segments[0] {
            #expect(items.count == 7)
            let commentaryTexts = items.compactMap { item -> String? in
                if case .commentary(_, let text) = item { return text }
                return nil
            }
            #expect(commentaryTexts == ["inspect", "adjust"])
        } else {
            Issue.record("Expected unified leading process segment")
        }
        if case .prose(_, let proseMsgs) = segments[1] {
            #expect(proseMsgs.flatMap(\.content).compactMap(\.text) == ["done"])
        } else {
            Issue.record("Expected unified prose segment")
        }
        #expect(rows[0].plainText == "done")
        let timing = SessionTurnTiming(turnId: "outer", startedAt: 0, durationMs: 100, turnIndex: nil, messageId: "bundled")
        let transcript = ChatTranscript(messages: bundled, turnTimings: ["outer": timing])
        #expect(transcript.timingsByRow.keys.sorted() == [rows[0].id])
        #expect(transcript.changeAnchorsByRow[rows[0].id] == ["bundled"])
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
        let expectedHidden = [
            fixture.expectedCards
                .flatMap { $0 }
                .filter { !$0.hasPrefix("tool:") && !$0.hasPrefix("thinking:") },
        ].filter { !$0.isEmpty }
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

        // Preference helper defaults to true (new compact unified trace mode), ignores/cleans legacy
        // pre-compact-trace "orbis.showToolOutput = false", and persists false/true cleanly in isolated UserDefaults.
        let suiteName = "orbis.test.toolOutput.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }
        defaults.set(false, forKey: OrbisChatPreferences.legacyShowToolOutputKey)
        #expect(OrbisChatPreferences.showToolOutput(in: defaults) == true)
        OrbisChatPreferences.migrate(defaults)
        #expect(defaults.object(forKey: OrbisChatPreferences.legacyShowToolOutputKey) == nil)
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
            ChatContent(type: "thinking", text: "中间思考", toolName: nil, artifact: nil),
            ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "hc-2"),
        ])
        #expect(historyEntryPreviewRows(toolOnlyHistoryEntry, showToolOutput: false).isEmpty)
    }

    // Scheme A default: serial thinking <-> tool loops and their concluding multi-paragraph prose
    // coalesce into a single card with one unified process trace segment above prose, while
    // showToolOutput == false ("完全不显示") strips both tools and intermediate thinking blocks.
    @Test func serialThinkingAndToolLoopsCoalesceIntoSingleTraceCardAndHideCleanly() {
        let steps: [[ChatContent]] = [
            [ChatContent(type: "thinking", text: "step 1", toolName: nil, artifact: nil)],
            [ChatContent(type: "tool_call", text: nil, toolName: "read_file", artifact: nil,
                         toolCallId: "t1", arguments: .object(["path": .string("/repo/ios/Presentation.swift")]))],
            [ChatContent(type: "thinking", text: "step 2", toolName: nil, artifact: nil)],
            [ChatContent(type: "tool_call", text: nil, toolName: "mcp__orbis__search_files", artifact: nil,
                         toolCallId: "t2", arguments: .object(["content_pattern": .string("showToolOutput")]))],
            [ChatContent(type: "thinking", text: "step 3", toolName: nil, artifact: nil)],
            [
                ChatContent(type: "tool_call", text: nil, toolName: "edit_file", artifact: nil,
                            toolCallId: "t3", arguments: .object(["path": .string("/repo/android/MessagePresentation.kt")])),
                ChatContent(type: "tool_call", text: nil, toolName: "commandExecution", artifact: nil,
                            toolCallId: "t4", arguments: .object(["command": .string("swift test --filter UnifiedChatCard")])),
            ],
            [
                ChatContent(type: "text", text: "第一段结论。", toolName: nil, artifact: nil),
                ChatContent(type: "text", text: "第二段结论。", toolName: nil, artifact: nil),
            ],
        ]
        func message(_ id: String, _ content: [ChatContent]) -> ChatMessage {
            ChatMessage(messageId: id, role: "assistant", content: content, timestamp: 0, isError: nil)
        }
        let perStep = steps.enumerated().map { message("s-\($0.offset)", $0.element) }
        let perBlock = steps.flatMap { $0 }.enumerated().map { message("b-\($0.offset)", [$0.element]) }
        let bundled = [message("all", steps.flatMap { $0 })]

        for (backend, messages) in [("pi", perStep), ("dsh", bundled), ("claude", perBlock), ("codex", perBlock), ("codexDesktop", perStep)] {
            let shown = chatRows(chatPresentation(messages, showToolOutput: true).messages, showToolOutput: true)
            #expect(shown.count == 1, "\(backend) should coalesce into 1 card")
            let segments = assistantCardSegments(shown[0].messages)
            #expect(segments.count == 2, "\(backend)")
            if case .process(_, let items) = segments[0] {
                #expect(items.count == 7, "\(backend)")
            } else {
                Issue.record("Expected leading process segment for \(backend)")
            }
            if case .prose(_, let proseMsgs) = segments[1] {
                #expect(proseMsgs.flatMap(\.content).compactMap(\.text) == ["第一段结论。", "第二段结论。"])
            } else {
                Issue.record("Expected concluding prose segment for \(backend)")
            }

            let hiddenPres = chatPresentation(messages, showToolOutput: false)
            let hidden = chatRows(hiddenPres.messages, showToolOutput: false)
            #expect(hidden.count == 1, "\(backend) hidden")
            #expect(signature(hidden) == [["text:第一段结论。", "text:第二段结论。"]], "\(backend) hidden")
        }

        // Pure thinking + tool messages without prose are completely invisible when showToolOutput == false.
        let processOnly = Array(perStep.dropLast())
        #expect(!hasVisibleNonToolMessages(processOnly))

        // Semantic descriptors & breakdown summary.
        let dRead = describeChatTool(rawName: "read_file", arguments: .object(["path": .string("/repo/ios/Presentation.swift")]))
        #expect(dRead.category == .read && dRead.target == "Presentation.swift")
        let dSearch = describeChatTool(rawName: "mcp__orbis__search_files", inputText: #"{"content_pattern":"showToolOutput"}"#)
        #expect(dSearch.category == .search && dSearch.target == "showToolOutput")
        let dCmd = describeChatTool(rawName: "custom_mcp__srv:run_command", inputText: "swift test --filter UnifiedChatCard")
        #expect(dCmd.category == .command && dCmd.target == "swift test --filter UnifiedChatCard")
        let dBare = describeChatTool(rawName: "read")
        #expect(dBare.singleLineTitle == "read")
        let breakdown = summarizeChatToolBreakdown([dRead, dBare, dSearch, dCmd])
        #expect(breakdown.contains("2") && breakdown.contains("1"))
    }

    @Test func blankTextMixedWithToolCallsProducesNoGhostRowAndNeverLeaksAcrossUserTurns() async {
        func msg(_ id: String, _ content: [ChatContent], role: String = "assistant") -> ChatMessage {
            ChatMessage(messageId: id, role: role, content: content, timestamp: 0, isError: nil)
        }
        let blankAndTool = msg("ghost-tool", [
            ChatContent(type: "text", text: " \n\t ", toolName: nil, artifact: nil),
            ChatContent(type: "thinking", text: "   ", toolName: nil, artifact: nil),
            ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "call-ghost"),
        ])
        let blankToolPres = chatPresentation([blankAndTool], showToolOutput: false)
        #expect(chatRows(blankToolPres.messages, showToolOutput: false).isEmpty)
        #expect(!hasVisibleNonToolMessages([blankAndTool]))

        // Zero regression when showToolOutput == true.
        let shownRows = chatRows(chatPresentation([blankAndTool], showToolOutput: true).messages, showToolOutput: true)
        #expect(shownRows.count == 1)
        #expect(assistantCardContent(shownRows[0].messages).tools.count == 1)

        // Within the same turn, leading blank+tool and leading blank blocks inside a prose message
        // fold completion IDs, timings, and change anchors cleanly onto the prose card, with cardId
        // anchored at the first substantive block rather than the blank block.
        let proseAfterBlank = msg("real-prose", [
            ChatContent(type: "text", text: "  \n ", toolName: nil, artifact: nil),
            ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "call-mid"),
            ChatContent(type: "text", text: "真正的回复正文", toolName: nil, artifact: nil),
        ])
        let tailBlankTool = msg("tail-blank-tool", [
            ChatContent(type: "text", text: "\n", toolName: nil, artifact: nil),
            ChatContent(type: "tool_call", text: nil, toolName: "edit", artifact: nil, toolCallId: "call-tail"),
        ])
        let u1 = msg("u1", [ChatContent(type: "text", text: "第一问", toolName: nil, artifact: nil)], role: "user")
        let tLead = SessionTurnTiming(turnId: "t-lead", startedAt: 100, durationMs: 50, turnIndex: nil, messageId: "ghost-tool")
        let tTail = SessionTurnTiming(turnId: "t-tail", startedAt: 150, durationMs: 200, turnIndex: nil, messageId: "tail-blank-tool")
        let worker = ChatTranscriptWorker()
        let sameTurnPub = await worker.publish(
            identity: "h|rt|s|0|0",
            input: ChatPublicationInput(
                messages: [u1, blankAndTool, proseAfterBlank, tailBlankTool],
                timings: ["t-lead": tLead, "t-tail": tTail],
                displayIds: ["entry-tail": "tail-blank-tool"],
                showToolOutput: false
            )
        )
        #expect(sameTurnPub.transcript.rows.count == 2)
        let proseRow = sameTurnPub.transcript.rows[1]
        #expect(proseRow.id == "real-prose:card:2")
        #expect(proseRow.messages.map(\.text) == ["真正的回复正文"])
        #expect(proseRow.completedIds == ["ghost-tool", "real-prose", "tail-blank-tool"])
        #expect(sameTurnPub.transcript.timingsByRow[proseRow.id] == [tLead, tTail])
        #expect(sameTurnPub.transcript.changeAnchorsByRow[proseRow.id]?.contains("entry-tail") == true)

        // Across turns: [User(u1), Assistant(a1), User(u2), AssistantToolOnly(a2)] hides a2 and
        // never leaks a2's turnTiming or changeAnchorEntryId backward onto a1 (or forward across u3 onto a3).
        let a1 = msg("a1", [ChatContent(type: "text", text: "第一答", toolName: nil, artifact: nil)])
        let u2 = msg("u2", [ChatContent(type: "text", text: "第二问（纯工具轮）", toolName: nil, artifact: nil)], role: "user")
        let a2 = msg("a2", [
            ChatContent(type: "text", text: " \n ", toolName: nil, artifact: nil),
            ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "call-a2"),
        ])
        let t1 = SessionTurnTiming(turnId: "turn-1", startedAt: 10, durationMs: 40, turnIndex: nil, messageId: "a1")
        let t2 = SessionTurnTiming(turnId: "turn-2", startedAt: 100, durationMs: 80, turnIndex: nil, messageId: "a2")
        let crossTurnPub = await worker.publish(
            identity: "h|rt|s2|0|0",
            input: ChatPublicationInput(
                messages: [u1, a1, u2, a2],
                timings: ["turn-1": t1, "turn-2": t2],
                displayIds: ["entry-a1": "a1", "entry-a2": "a2"],
                showToolOutput: false
            )
        )
        #expect(crossTurnPub.transcript.rows.map(\.id) == ["u1", "a1", "u2"])
        #expect(crossTurnPub.transcript.rows[1].completedIds == ["a1"])
        #expect(crossTurnPub.transcript.timingsByRow["a1"] == [t1])
        #expect(crossTurnPub.transcript.changeAnchorsByRow["a1"] == ["a1", "entry-a1"])

        let u3 = msg("u3", [ChatContent(type: "text", text: "第三问", toolName: nil, artifact: nil)], role: "user")
        let a3 = msg("a3", [ChatContent(type: "text", text: "第三答", toolName: nil, artifact: nil)])
        let threeTurnPub = await worker.publish(
            identity: "h|rt|s3|0|0",
            input: ChatPublicationInput(
                messages: [u1, a1, u2, a2, u3, a3],
                timings: ["turn-1": t1, "turn-2": t2],
                displayIds: ["entry-a1": "a1", "entry-a2": "a2", "entry-a3": "a3"],
                showToolOutput: false
            )
        )
        #expect(threeTurnPub.transcript.rows.map(\.id) == ["u1", "a1", "u2", "u3", "a3"])
        #expect(threeTurnPub.transcript.rows[4].completedIds == ["a3"])
        #expect(threeTurnPub.transcript.changeAnchorsByRow["a3"] == ["a3", "entry-a3"])
    }

    // ADR-0136: Codex-style preamble prose + multi-batch thinking/tool loops + concluding prose
    // coalesce into one outer card and one unified leading Process capsule (zero separate thinking bars),
    // while preserving source messageIds on sliced prose messages for streaming text markers.
    @Test func preambleProseAndMultiBatchThinkingToolLoopsCoalesceIntoOneCardAndOneCapsule() {
        func msg(_ id: String, _ content: [ChatContent]) -> ChatMessage {
            ChatMessage(messageId: id, role: "assistant", content: content, timestamp: 1, isError: nil)
        }
        let preambleAndLeadThinking = msg("m-preamble", [
            ChatContent(type: "thinking", text: "先看五张参考图和现有界面", toolName: nil, artifact: nil),
            ChatContent(type: "text", text: "我先看这五张参考图和 Orbis 现有界面，再做一份能直接点按体验的交互稿。", toolName: nil, artifact: nil),
        ])
        let batchOneTools = (1...12).map { idx in
            msg("t1-\(idx)", [ChatContent(type: "tool_call", text: nil, toolName: "commandExecution", artifact: nil, toolCallId: "cmd-\(idx)")])
        }
        let batchTwoThinking = msg("r-2", [ChatContent(type: "thinking", text: "继续验证交互状态与云纹联动", toolName: nil, artifact: nil)])
        let batchTwoTools = (13...16).map { idx in
            msg("t2-\(idx)", [ChatContent(type: "tool_call", text: nil, toolName: "commandExecution", artifact: nil, toolCallId: "cmd-\(idx)")])
        }
        let conclusion = msg("m-final", [ChatContent(type: "text", text: "交互稿已完成并验证通过。", toolName: nil, artifact: nil)])

        let allMessages = [preambleAndLeadThinking] + batchOneTools + [batchTwoThinking] + batchTwoTools + [conclusion]
        let pres = chatPresentation(allMessages, showToolOutput: true)
        let rows = chatRows(pres.messages, showToolOutput: true)
        #expect(rows.count == 1)

        let segments = assistantCardSegments(rows[0].messages)
        #expect(segments.count == 2)
        if case .process(_, let items) = segments[0] {
            #expect(items.count == 19)
            let toolItems = items.filter { if case .tool = $0 { return true } else { return false } }
            let thinkingItems = items.filter { if case .thinking = $0 { return true } else { return false } }
            let commentaryItems = items.compactMap { item -> String? in
                if case .commentary(_, let text) = item { return text }
                return nil
            }
            #expect(toolItems.count == 16 && thinkingItems.count == 2)
            #expect(commentaryItems == ["我先看这五张参考图和 Orbis 现有界面，再做一份能直接点按体验的交互稿。"])
        } else {
            Issue.record("Expected single leading process capsule")
        }
        if case .prose(_, let proseMsgs) = segments[1] {
            #expect(proseMsgs.map(\.messageId) == ["m-final"])
            #expect(proseMsgs.flatMap(\.content).compactMap(\.text) == [
                "交互稿已完成并验证通过。",
            ])
        } else {
            Issue.record("Expected single prose segment")
        }
        // Copy action must include only visible final prose (matching Android replyCopyText), excluding pre-tool commentary, thinking, or tool call lines.
        #expect(rows[0].plainText == "交互稿已完成并验证通过。")

        // Duplicate toolCallId across transient live + persisted messages deduplicates cleanly and keeps the richer summary.
        let summary = ToolSummary(
            tool: ToolIdentity(agent: ToolAgent(hostId: "h", agentKind: "codex", sessionId: "s"), toolCallId: "dup-call"),
            order: 1, durationMs: 120, toolName: "read", phase: "finished", isError: nil,
            inputSummary: nil, resultSummary: nil, errorSummary: nil
        )
        let dupSegments = assistantCardSegments([
            msg("live-call", [ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "dup-call")]),
            msg("persisted-call", [ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, summary: summary, toolCallId: "dup-call")]),
        ])
        #expect(dupSegments.count == 1)
        if case .process(_, let dupItems) = dupSegments[0], dupItems.count == 1, case .tool(let deduped) = dupItems[0] {
            #expect(deduped.block.summary?.durationMs == 120)
        } else {
            Issue.record("Expected deduplicated single tool item with upgraded summary")
        }
    }

    // ADR-0136 §3: leading reasoning items starting empty and populating text after downstream
    // blocks have mounted never trigger sticky knownStart splits or change the mounted row ID.
    @Test func leadingEmptyThinkingCompletingMidStreamKeepsSingleCardAndStableRowId() {
        func msg(_ id: String, _ content: [ChatContent], role: String = "assistant") -> ChatMessage {
            ChatMessage(messageId: id, role: role, content: content, timestamp: 1, isError: nil)
        }
        let u1 = msg("u1", [ChatContent(type: "text", text: "检查界面", toolName: nil, artifact: nil)], role: "user")
        let frame1 = [
            u1,
            msg("r1", [ChatContent(type: "thinking", text: "", toolName: nil, artifact: nil)]),
            msg("p1", [ChatContent(type: "text", text: "先检查现有布局。", toolName: nil, artifact: nil)]),
            msg("t1", [ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "c1")]),
            msg("r2", [ChatContent(type: "thinking", text: "", toolName: nil, artifact: nil)]),
            msg("r3", [ChatContent(type: "thinking", text: "执行后续两步检查", toolName: nil, artifact: nil)]),
            msg("t2", [ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "c2")]),
        ]
        let rows1 = chatRows(frame1, showToolOutput: true)
        let turns1 = rows1.filter { !$0.isUser }
        #expect(turns1.count == 1 && turns1[0].id == "p1")

        let frame2 = [
            u1,
            msg("r1", [ChatContent(type: "thinking", text: "补全首段思考摘要", toolName: nil, artifact: nil)]),
            msg("p1", [ChatContent(type: "text", text: "先检查现有布局。", toolName: nil, artifact: nil)]),
            msg("t1", [ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "c1")]),
            msg("r2", [ChatContent(type: "thinking", text: "补全中段思考摘要", toolName: nil, artifact: nil)]),
            msg("r3", [ChatContent(type: "thinking", text: "执行后续两步检查", toolName: nil, artifact: nil)]),
            msg("t2", [ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "c2")]),
        ]
        let rows2 = chatRows(frame2, previous: rows1, showToolOutput: true)
        let turns2 = rows2.filter { !$0.isUser }
        #expect(turns2.count == 1 && turns2[0].id == "p1")
        let segments = assistantCardSegments(turns2[0].messages)
        #expect(segments.count == 1)
        if case .process(_, let items) = segments[0] {
            #expect(items.count == 6)
        } else {
            Issue.record("Expected 6 unified process items including mid-stream commentary")
        }
        #expect(turns2[0].plainText == "先检查现有布局。")
    }

    // ADR-0136 §4: an unrepresented role="tool" message with isError=true stays inside the turn's
    // unified process capsule instead of isolating into a standalone error card.
    @Test func failedToolSummaryStaysInsideUnifiedProcessTrace() {
        let failedSummary = ToolSummary(
            tool: ToolIdentity(agent: ToolAgent(hostId: "h", agentKind: "codex", sessionId: "s"), toolCallId: "cmd-fail"),
            order: 1, exitCode: 1, toolName: "commandExecution", phase: "finished", isError: true,
            inputSummary: nil, resultSummary: nil, errorSummary: nil
        )
        let aLead = ChatMessage(messageId: "a-lead", role: "assistant", content: [
            ChatContent(type: "thinking", text: "检索配置项", toolName: nil, artifact: nil),
            ChatContent(type: "text", text: "先搜索一下旧字段。", toolName: nil, artifact: nil),
        ], timestamp: 1, isError: nil)
        var toolFail = ChatMessage(messageId: "cmd-fail:result", role: "tool", content: [
            ChatContent(type: "text", text: "no matches", toolName: nil, artifact: nil),
        ], timestamp: 2, isError: true)
        toolFail.toolCallId = "cmd-fail"
        toolFail.toolName = "commandExecution"
        toolFail.toolSummary = failedSummary
        let aTail = ChatMessage(messageId: "a-tail", role: "assistant", content: [
            ChatContent(type: "text", text: "旧字段已清理完毕。", toolName: nil, artifact: nil),
        ], timestamp: 3, isError: nil)

        let pres = chatPresentation([aLead, toolFail, aTail], showToolOutput: true)
        let rows = chatRows(pres.messages, showToolOutput: true)
        #expect(rows.count == 1)
        #expect(pres.toolResults["cmd-fail"]?.isError == true)
        let segments = assistantCardSegments(rows[0].messages)
        #expect(segments.count == 2)
        if case .process(_, let items) = segments[0] {
            #expect(items.count == 3)
        } else {
            Issue.record("Expected unified process segment containing thinking + commentary + failed tool")
        }
    }

    // ADR-0136 §5: groupTurnTiming coalesces Pi multi-sub-turn intervals into one card duration,
    // keeps sub-turn live gaps active without flashing settled durations, splits independent silent
    // Bot turns, and preserves ADR-0038 truncation actions when thinking blocks are truncated.
    @Test func piMultiSubTurnTimingCoalescingSilentBotBoundariesAndTruncatedThinking() async {
        // 1. groupTurnTiming parity with Android
        let t0 = SessionTurnTiming(turnId: "t0", startedAt: 1_000, durationMs: 3_000, turnIndex: 0, messageId: "a0")
        let t1Live = SessionTurnTiming(turnId: "t1", startedAt: 4_100, durationMs: nil, turnIndex: 1, messageId: nil)
        let t1Done = SessionTurnTiming(turnId: "t1", startedAt: 4_100, durationMs: 5_900, turnIndex: 1, messageId: "a1")
        let liveGrouped = groupTurnTiming([t0, t1Live])
        #expect(liveGrouped?.startedAt == 1_000)
        #expect(liveGrouped?.durationMs == nil)
        let doneGrouped = groupTurnTiming([t0, t1Done])
        #expect(doneGrouped?.startedAt == 1_000)
        #expect(doneGrouped?.durationMs == 9_000)

        // 2. Live sub-turn gap continuity on Pi (both showToolOutput = true and false)
        let u1 = ChatMessage(messageId: "u1", role: "user", content: [ChatContent(type: "text", text: "检查仓库", toolName: nil, artifact: nil)], timestamp: 900, isError: nil)
        let a0 = ChatMessage(messageId: "a0", role: "assistant", content: [
            ChatContent(type: "thinking", text: "先读配置", toolName: nil, artifact: nil),
            ChatContent(type: "text", text: "我先读取配置文件。", toolName: nil, artifact: nil),
            ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "c1"),
        ], timestamp: 1_200, isError: nil)
        let worker = ChatTranscriptWorker()
        for showTools in [true, false] {
            let pub = await worker.publish(
                identity: "h|rt-pi|s|\(showTools ? 1 : 0)|0",
                input: ChatPublicationInput(
                    messages: [u1, a0],
                    timings: ["t0": t0, "t1": t1Live],
                    showToolOutput: showTools
                )
            )
            let row = try! #require(pub.transcript.rows.last)
            let merged = groupTurnTiming(pub.transcript.timingsByRow[row.id] ?? [])
            #expect(merged?.startedAt == 1_000)
            #expect(merged?.durationMs == nil)
        }

        // 3. Independent silent Bot wakeups split cleanly and never inflate groupTurnTiming across hours
        let botReply1 = ChatMessage(messageId: "m-9am", role: "assistant", content: [ChatContent(type: "text", text: "早安，监控已开启。", toolName: nil, artifact: nil)], timestamp: 10_000, isError: nil)
        let botSilent1 = ChatMessage(messageId: "m-12pm-1", role: "assistant", content: [ChatContent(type: "text", text: "午间巡检第一段。", toolName: nil, artifact: nil)], timestamp: 10_810_000, isError: nil)
        let botSilent2 = ChatMessage(messageId: "m-12pm-2", role: "assistant", content: [ChatContent(type: "text", text: "午间巡检第二段。", toolName: nil, artifact: nil)], timestamp: 10_814_000, isError: nil)
        let botNotice = ChatMessage(messageId: "bot-entry:bot-notice:n1", role: "assistant", content: [ChatContent(type: "text", text: "Worker 完成通知", toolName: nil, artifact: nil)], timestamp: 10_900_000, isError: nil)
        let bt1 = SessionTurnTiming(turnId: "bt1", startedAt: 6_000, durationMs: 4_000, turnIndex: nil, messageId: "m-9am")
        let bt2Live = SessionTurnTiming(turnId: "bt2", startedAt: 10_810_000, durationMs: nil, turnIndex: nil, messageId: nil)
        let bt2Done = SessionTurnTiming(turnId: "bt2", startedAt: 10_810_000, durationMs: 5_000, turnIndex: nil, messageId: "m-12pm-2")

        // Background silent turn running before emitting any message must NOT attach to 09:00 card
        // — including tool-using 09:00 cards (live outcome="completed" 200ms later or cold-reloaded outcome=nil hours later)
        // and untimed historical bot-notice cards.
        let botToolReply1 = ChatMessage(messageId: "m-9am-tool", role: "assistant", content: [
            ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "bot-c1"),
            ChatContent(type: "text", text: "早安，工具巡检已完成。", toolName: nil, artifact: nil),
        ], timestamp: 10_000, isError: nil)
        let bt1ToolDone = SessionTurnTiming(turnId: "bt1", startedAt: 6_000, durationMs: 4_000, turnIndex: nil, messageId: "m-9am-tool", outcome: "completed")
        let bt2ImmediateLive = SessionTurnTiming(turnId: "bt2", startedAt: 10_200, durationMs: nil, turnIndex: nil, messageId: nil)
        let completedToolPub = await worker.publish(
            identity: "h|orbis-bot|orbis-bot-tool|0|0",
            input: ChatPublicationInput(messages: [u1, botToolReply1], timings: ["bt1": bt1ToolDone, "bt2": bt2ImmediateLive])
        )
        let completedToolRow = try! #require(completedToolPub.transcript.rows.last)
        #expect(groupTurnTiming(completedToolPub.transcript.timingsByRow[completedToolRow.id] ?? [])?.durationMs == 4_000)

        let bt1ToolCold = SessionTurnTiming(turnId: "bt1", startedAt: 6_000, durationMs: 4_000, turnIndex: nil, messageId: "m-9am-tool", outcome: nil)
        let coldToolPub = await worker.publish(
            identity: "h|orbis-bot|orbis-bot-cold|0|0",
            input: ChatPublicationInput(messages: [u1, botToolReply1], timings: ["bt1": bt1ToolCold, "bt2": bt2Live])
        )
        let coldToolRow = try! #require(coldToolPub.transcript.rows.last)
        #expect(groupTurnTiming(coldToolPub.transcript.timingsByRow[coldToolRow.id] ?? [])?.durationMs == 4_000)

        // Active multi-sub-turn loop with outcome="unknown" stays live across a 45s tool execution gap,
        // and showToolOutput=false cache invalidates when running tool state transitions.
        let t0Unknown = SessionTurnTiming(turnId: "t0", startedAt: 1_000, durationMs: 3_000, turnIndex: 0, messageId: "a0", outcome: "unknown")
        let t1DelayedLive = SessionTurnTiming(turnId: "t1", startedAt: 49_000, durationMs: nil, turnIndex: 1, messageId: nil)
        let longGapPub = await worker.publish(
            identity: "h|rt-pi|s-long|0|0",
            input: ChatPublicationInput(messages: [u1, a0], timings: ["t0": t0Unknown, "t1": t1DelayedLive], showToolOutput: false)
        )
        let longGapRow = try! #require(longGapPub.transcript.rows.last)
        #expect(groupTurnTiming(longGapPub.transcript.timingsByRow[longGapRow.id] ?? [])?.durationMs == nil)

        let runningSummary = ToolSummary(
            tool: ToolIdentity(agent: ToolAgent(hostId: "h", agentKind: "pi", sessionId: "s"), toolCallId: "live-only"),
            order: 1, toolName: "bash", phase: "running", isError: nil,
            inputSummary: nil, resultSummary: nil, errorSummary: nil
        )
        let finishedSummary = ToolSummary(
            tool: ToolIdentity(agent: ToolAgent(hostId: "h", agentKind: "pi", sessionId: "s"), toolCallId: "live-only"),
            order: 1, toolName: "bash", phase: "finished", isError: nil,
            inputSummary: nil, resultSummary: nil, errorSummary: nil
        )
        let textOnlyMsg = ChatMessage(messageId: "m-text", role: "assistant", content: [ChatContent(type: "text", text: "思考完成", toolName: nil, artifact: nil)], timestamp: 1_200, isError: nil)
        let t0Cold = SessionTurnTiming(turnId: "t0", startedAt: 1_000, durationMs: 3_000, turnIndex: 0, messageId: "m-text", outcome: nil)
        let t1NearLive = SessionTurnTiming(turnId: "t1", startedAt: 4_500, durationMs: nil, turnIndex: 1, messageId: nil)
        let cacheRunningPub = await worker.publish(
            identity: "h|rt-pi|s-cache|0|0",
            input: ChatPublicationInput(messages: [u1, textOnlyMsg], timings: ["t0": t0Cold, "t1": t1NearLive], tools: [runningSummary], showToolOutput: false)
        )
        #expect(groupTurnTiming(cacheRunningPub.transcript.timingsByRow["m-text"] ?? [])?.durationMs == nil)
        let cacheFinishedPub = await worker.publish(
            identity: "h|rt-pi|s-cache|0|0",
            input: ChatPublicationInput(messages: [u1, textOnlyMsg], timings: ["t0": t0Cold, "t1": t1NearLive], tools: [finishedSummary], showToolOutput: false)
        )
        #expect(groupTurnTiming(cacheFinishedPub.transcript.timingsByRow["m-text"] ?? [])?.durationMs == 3_000)

        let botRunningPub = await worker.publish(
            identity: "h|orbis-bot|orbis-bot|0|0",
            input: ChatPublicationInput(messages: [u1, botReply1], timings: ["bt1": bt1, "bt2": bt2Live])
        )
        let morningRow = try! #require(botRunningPub.transcript.rows.last)
        #expect(groupTurnTiming(botRunningPub.transcript.timingsByRow[morningRow.id] ?? [])?.durationMs == 4_000)

        let botDonePub = await worker.publish(
            identity: "h|orbis-bot|orbis-bot|1|0",
            input: ChatPublicationInput(messages: [u1, botReply1, botSilent1, botSilent2, botNotice], timings: ["bt1": bt1, "bt2": bt2Done])
        )
        let botAssistantRows = botDonePub.transcript.rows.filter { !$0.isUser }
        #expect(botAssistantRows.count == 3)
        #expect(botAssistantRows[0].messages.map(\.messageId) == ["m-9am"])
        #expect(botAssistantRows[1].messages.map(\.messageId) == ["m-12pm-1", "m-12pm-2"])
        #expect(botAssistantRows[2].messages.map(\.messageId) == ["bot-entry:bot-notice:n1"])
        #expect(groupTurnTiming(botDonePub.transcript.timingsByRow[botAssistantRows[0].id] ?? [])?.durationMs == 4_000)
        #expect(groupTurnTiming(botDonePub.transcript.timingsByRow[botAssistantRows[1].id] ?? [])?.durationMs == 5_000)

        // Standby restored bot-turn: marker splits without turnTimings
        let standbyRows = chatRows([
            u1,
            ChatMessage(messageId: "bot-entry:2:bot-restored", role: "assistant", content: [ChatContent(type: "text", text: "早安回复", toolName: nil, artifact: nil)], timestamp: 2_000, isError: nil),
            ChatMessage(messageId: "bot-entry:3:bot-turn:ops", role: "assistant", content: [ChatContent(type: "text", text: "定时汇报首段", toolName: nil, artifact: nil)], timestamp: 3_600_000, isError: nil),
            ChatMessage(messageId: "bot-entry:4:bot-restored", role: "assistant", content: [ChatContent(type: "text", text: "定时汇报续段", toolName: nil, artifact: nil)], timestamp: 3_600_000, isError: nil),
        ]).filter { !$0.isUser }
        #expect(standbyRows.count == 2)
        #expect(standbyRows[0].messages.count == 1)
        #expect(standbyRows[1].messages.count == 2)

        // 4. Truncated thinking block still surfaces source message for TruncatedMessageContent without duplicating truncated prose
        let truncThinkingMsg = ChatMessage(messageId: "m-trunc-think", role: "assistant", content: [
            ChatContent(type: "thinking", text: "超长推理…（已截断）", toolName: nil, artifact: nil, truncated: true, originalBytes: 32_768),
            ChatContent(type: "text", text: "简短结论", toolName: nil, artifact: nil),
        ], timestamp: 1, isError: nil)
        let truncProseMsg = ChatMessage(messageId: "m-trunc-prose", role: "assistant", content: [
            ChatContent(type: "thinking", text: "普通推理", toolName: nil, artifact: nil),
            ChatContent(type: "text", text: "超长正文…（已截断）", toolName: nil, artifact: nil, truncated: true, originalBytes: 40_960),
        ], timestamp: 2, isError: nil)
        let cardMessages = [truncThinkingMsg, truncProseMsg]
        let segs = assistantCardSegments(cardMessages)
        let proseTruncated = Set(segs.flatMap { seg -> [String] in
            guard case .prose(_, let msgs) = seg else { return [] }
            return msgs.filter { $0.content.contains { $0.truncated == true } }.map(\.messageId)
        })
        #expect(proseTruncated == ["m-trunc-prose"])
        let fallbackTruncated = truncatedNonProseMessages(in: cardMessages, excluding: proseTruncated)
        #expect(fallbackTruncated.map(\.messageId) == ["m-trunc-think"])

        // 5. Bidirectional aliases (liveId <-> entryId) and displayIds (entryId -> displayId) timing resolution
        let liveA0 = ChatMessage(messageId: "live-a0", role: "assistant", content: [
            ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "c-live"),
            ChatContent(type: "text", text: "流式工具答复", toolName: nil, artifact: nil),
        ], timestamp: 2_000, isError: nil)
        let persistedTimingByEntry = SessionTurnTiming(turnId: "t-canon", startedAt: 1_000, durationMs: 2_000, turnIndex: nil, messageId: "entry-a0", outcome: "completed")
        let nextSilentLive = SessionTurnTiming(turnId: "t-silent", startedAt: 3_200, durationMs: nil, turnIndex: nil, messageId: nil)
        let liveAliasPub = await worker.publish(
            identity: "h|rt-alias|s-alias|0|0",
            input: ChatPublicationInput(
                messages: [u1, liveA0],
                timings: ["t-canon": persistedTimingByEntry, "t-silent": nextSilentLive],
                aliases: ["live-a0": "entry-a0"]
            )
        )
        let liveAliasRow = try! #require(liveAliasPub.transcript.rows.last)
        #expect(groupTurnTiming(liveAliasPub.transcript.timingsByRow[liveAliasRow.id] ?? [])?.durationMs == 2_000)

        let retiredDispA0 = ChatMessage(messageId: "disp-a0", role: "assistant", content: [
            ChatContent(type: "text", text: "已落盘展示答复", toolName: nil, artifact: nil),
        ], timestamp: 2_000, isError: nil)
        let liveCapturedTiming = SessionTurnTiming(turnId: "t-live-cap", startedAt: 1_000, durationMs: 2_000, turnIndex: nil, messageId: "live-a0", outcome: "completed")
        let retiredAliasPub = await worker.publish(
            identity: "h|rt-alias|s-alias|1|0",
            input: ChatPublicationInput(
                messages: [u1, retiredDispA0],
                timings: ["t-live-cap": liveCapturedTiming, "t-silent": nextSilentLive],
                displayIds: ["entry-a0": "disp-a0"],
                aliases: ["live-a0": "entry-a0"]
            )
        )
        let retiredAliasRow = try! #require(retiredAliasPub.transcript.rows.last)
        #expect(groupTurnTiming(retiredAliasPub.transcript.timingsByRow[retiredAliasRow.id] ?? [])?.durationMs == 2_000)
    }

    @Test func foldedProcessSummaryCoalescesWithBookendToolsAggregatesBreakdownAndHidesCleanly() async throws {
        let span = SessionFoldedProcessSpan(
            anchorEntryId: "p5-res",
            firstEntryId: "p1-res",
            parentEntryId: "p1-call",
            entryCount: 8,
            toolCount: 3,
            thinkingCount: 2,
            failed: true,
            durationMs: 1_800,
            breakdown: [
                SessionFoldedProcessBreakdownItem(category: "read", count: 2),
                SessionFoldedProcessBreakdownItem(category: "command", count: 1),
            ],
            turnIds: ["turn-folded"]
        )
        let messages: [ChatMessage] = [
            ChatMessage(messageId: "u1", role: "user", content: [ChatContent(type: "text", text: "排查编译问题", toolName: nil, artifact: nil)], timestamp: 10, isError: nil),
            ChatMessage(messageId: "p1-call", role: "assistant", content: [ChatContent(type: "tool_call", text: nil, toolName: "read_file", artifact: nil, toolCallId: "tc-1")], timestamp: 20, isError: nil),
            foldedProcessChatMessage(span, timestamp: 90),
            ChatMessage(messageId: "p5-call-visible", role: "assistant", content: [ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "tc-5")], timestamp: 95, isError: nil),
            ChatMessage(messageId: "a1", role: "assistant", content: [ChatContent(type: "text", text: "定位完成并修复。", toolName: nil, artifact: nil)], timestamp: 100, isError: nil),
        ]
        let timing = SessionTurnTiming(turnId: "turn-folded", startedAt: 20, durationMs: 2_400, turnIndex: nil, messageId: "p3-omitted", outcome: "completed")
        let worker = ChatTranscriptWorker()
        let shownPub = await worker.publish(
            identity: "h|rt-fold|s-fold|0|1",
            input: ChatPublicationInput(messages: messages, timings: ["turn-folded": timing], showToolOutput: true)
        )
        let assistantRows = shownPub.transcript.rows.filter { !$0.isUser }
        #expect(assistantRows.count == 1)
        let row = assistantRows[0]
        #expect(groupTurnTiming(shownPub.transcript.timingsByRow[row.id] ?? [])?.durationMs == 2_400)

        let segments = assistantCardSegments(row.messages)
        #expect(segments.count == 2)
        guard case .process(_, let items) = segments[0] else {
            Issue.record("Expected leading process segment")
            return
        }
        #expect(items.count == 3)
        if case .folded(_, let gotSpan) = items[1] {
            #expect(gotSpan == span)
        } else {
            Issue.record("Expected middle process item to be .folded")
        }
        let visibleTools = items.compactMap { item -> ChatCardTool? in
            if case .tool(let call) = item { return call }
            return nil
        }
        let foldedSpans = items.compactMap { item -> SessionFoldedProcessSpan? in
            if case .folded(_, let s) = item { return s }
            return nil
        }
        #expect(visibleTools.count + foldedSpans.reduce(0) { $0 + $1.toolCount } == 5)
        let descriptors = visibleTools.map { describeChatTool(rawName: $0.block.toolName) }
        let breakdownText = summarizeChatToolBreakdown(descriptors, foldedSpans: foldedSpans)
        #expect(breakdownText.contains("3") && breakdownText.contains("2"))

        // Hiding tool output omits process_summary alongside tools & thinking while preserving prose:
        let hiddenPub = await worker.publish(
            identity: "h|rt-fold|s-fold|0|0",
            input: ChatPublicationInput(messages: messages, timings: ["turn-folded": timing], showToolOutput: false)
        )
        let hiddenAssistant = hiddenPub.transcript.rows.filter { !$0.isUser }
        #expect(hiddenAssistant.count == 1)
        #expect(hiddenAssistant[0].messages.flatMap(\.content).compactMap(\.text) == ["定位完成并修复。"])
        #expect(assistantCardContent(hiddenAssistant[0].messages).tools.isEmpty)
    }

    @Test func chattyPreToolCommentaryFoldsIntoTraceTimelineWithoutSplittingCardsOrSwallowingDeliverables() {
        func msg(_ id: String, _ content: [ChatContent]) -> ChatMessage {
            ChatMessage(messageId: id, role: "assistant", content: content, timestamp: 1, isError: nil)
        }
        // 1. 12-step chatty loop (Claude Code style): 12 transitional lines before 12 tools + final answer
        // never triggers chatCardProseLimit = 4 splits and keeps card prose 100% pure conclusion.
        let chattySteps: [ChatMessage] = (1...12).flatMap { step in
            [
                msg("c-\(step)", [ChatContent(type: "text", text: "第 \(step) 步：检查子模块 \(step) 的实现与调用链。", toolName: nil, artifact: nil)]),
                msg("t-\(step)", [ChatContent(type: "tool_call", text: nil, toolName: "read_file", artifact: nil, toolCallId: "call-\(step)")]),
            ]
        }
        let finalAnswer = msg("final", [ChatContent(type: "text", text: "全部 12 个子模块排查完毕，构建恢复正常。", toolName: nil, artifact: nil)])
        let chattyRows = chatRows(chattySteps + [finalAnswer], showToolOutput: true)
        #expect(chattyRows.count == 1)
        let chattySegments = assistantCardSegments(chattyRows[0].messages)
        #expect(chattySegments.count == 2)
        if case .process(_, let items) = chattySegments[0] {
            #expect(items.count == 24)
            if case .commentary(_, let firstText) = items[0], case .tool = items[1], case .commentary(_, let lastText) = items[22] {
                #expect(firstText == "第 1 步：检查子模块 1 的实现与调用链。")
                #expect(lastText == "第 12 步：检查子模块 12 的实现与调用链。")
            } else {
                Issue.record("Expected alternating commentary and tool items in chronological order")
            }
        } else {
            Issue.record("Expected single leading process segment")
        }
        if case .prose(_, let proseMsgs) = chattySegments[1] {
            #expect(proseMsgs.flatMap(\.content).compactMap(\.text) == ["全部 12 个子模块排查完毕，构建恢复正常。"])
        } else {
            Issue.record("Expected single concluding prose segment")
        }
        #expect(chattyRows[0].plainText == "全部 12 个子模块排查完毕，构建恢复正常。")

        // 2. Streaming frame-by-frame continuity: card ID stays stable as text transitions from live prose to commentary.
        let f1 = chatRows([msg("s1", [ChatContent(type: "text", text: "先读取配置。", toolName: nil, artifact: nil)])])
        #expect(f1.count == 1 && f1[0].id == "s1")
        if case .prose = assistantCardSegments(f1[0].messages)[0] {} else {
            Issue.record("Expected initial text before tool arrival to render as prose")
        }

        let f2 = chatRows([
            msg("s1", [ChatContent(type: "text", text: "先读取配置。", toolName: nil, artifact: nil)]),
            msg("s2", [ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "tc-1")]),
        ], previous: f1)
        #expect(f2.count == 1 && f2[0].id == "s1")
        if case .process(_, let f2Items) = assistantCardSegments(f2[0].messages)[0] {
            #expect(f2Items.count == 2)
        } else {
            Issue.record("Expected text followed by tool to fold into process trace")
        }
        #expect(f2[0].plainText == "先读取配置。")

        // 3. Substantive deliverables (intro before code fence, heading, table, >200 scalars, truncated, 4 KiB agy-hub continuation tail)
        // stay on the card surface as Prose even when followed by a trailing tool call.
        let introBeforeCode = msg("intro", [ChatContent(type: "text", text: "下面是修复后的完整代码：", toolName: nil, artifact: nil)])
        let codeBlock = msg("code", [ChatContent(type: "text", text: "```swift\nlet fixed = true\n```", toolName: nil, artifact: nil)])
        let headingBlock = msg("heading", [ChatContent(type: "text", text: "## 阶段核查结论\n一切正常", toolName: nil, artifact: nil)])
        let tableBlock = msg("table", [ChatContent(type: "text", text: "| 项 | 状态 |\n| --- | --- |\n| A | OK |", toolName: nil, artifact: nil)])
        let longBlock = msg("long", [ChatContent(type: "text", text: String(repeating: "长", count: 205), toolName: nil, artifact: nil)])
        let truncBlock = msg("trunc", [ChatContent(type: "text", text: "截断短预览", toolName: nil, artifact: nil, truncated: true, originalBytes: 8192)])
        let agySeg0 = msg("agy-hub-msg:s1:a:0", [ChatContent(type: "text", text: String(repeating: "段", count: 220), toolName: nil, artifact: nil)])
        let agySeg1 = msg("agy-hub-msg:s1:a:1", [ChatContent(type: "text", text: "续接尾段不应被吸进胶囊。", toolName: nil, artifact: nil)])
        let trailingTool = msg("cleanup", [ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "tc-clean")])

        let delivSegments = assistantCardSegments([introBeforeCode, codeBlock, headingBlock, tableBlock, longBlock, truncBlock, agySeg0, agySeg1, trailingTool])
        #expect(delivSegments.count == 2)
        if case .process(_, let delivProc) = delivSegments[0] {
            #expect(delivProc.count == 1)
        } else {
            Issue.record("Expected only the trailing tool in process segment")
        }
        if case .prose(_, let delivProse) = delivSegments[1] {
            #expect(delivProse.map(\.messageId) == ["intro", "code", "heading", "table", "long", "trunc", "agy-hub-msg:s1:a:0", "agy-hub-msg:s1:a:1"])
        } else {
            Issue.record("Expected all substantive deliverables to remain in prose segment")
        }

        // 4. Live header subtitle across sequential streaming phases A/B/C and settled transition D once final prose arrives.
        let seqA = [
            msg("ca", [ChatContent(type: "text", text: "正在检查项目配置", toolName: nil, artifact: nil)]),
            msg("ta", [ChatContent(type: "thinking", text: "读取配置结构", toolName: nil, artifact: nil)]),
        ]
        #expect(assistantCardEndsWithProcessItem(seqA))
        if case .process(_, let segA) = assistantCardSegments(seqA)[0] {
            let headA = computeChatActivityHeader(items: segA, processTailLive: true, descriptorFor: { describeChatTool(rawName: $0.block.toolName) }, isRunning: { _ in false }, isFailed: { _ in false })
            #expect(headA.kind == .thinkingLive && headA.secondary == "正在检查项目配置")
        } else {
            Issue.record("Expected process segment for seqA")
        }

        let runningRead = msg("tb", [ChatContent(type: "tool_call", text: nil, toolName: "read_file", artifact: nil, toolCallId: "rb-1", arguments: .object(["path": .string("/repo/config.ts")]))])
        let seqB = [seqA[0], runningRead]
        if case .process(_, let segB) = assistantCardSegments(seqB)[0] {
            let headB = computeChatActivityHeader(items: segB, processTailLive: true, descriptorFor: { describeChatTool(rawName: $0.block.toolName, arguments: $0.block.arguments) }, isRunning: { _ in true }, isFailed: { _ in false })
            #expect(headB.kind == .runningTool && headB.secondary?.contains("正在检查项目配置") == true)
        } else {
            Issue.record("Expected process segment for seqB")
        }

        let seqC = seqB + [
            msg("cc", [ChatContent(type: "text", text: "定位到原因，现在执行单测", toolName: nil, artifact: nil)]),
            msg("tc", [ChatContent(type: "thinking", text: "运行测试验证", toolName: nil, artifact: nil)]),
        ]
        if case .process(_, let segC) = assistantCardSegments(seqC)[0] {
            let headC = computeChatActivityHeader(items: segC, processTailLive: true, descriptorFor: { describeChatTool(rawName: $0.block.toolName, arguments: $0.block.arguments) }, isRunning: { _ in false }, isFailed: { _ in false })
            #expect(headC.kind == .thinkingLive && headC.secondary?.contains("定位到原因，现在执行单测") == true)
        } else {
            Issue.record("Expected process segment for seqC")
        }

        let seqD = seqC + [msg("cd", [ChatContent(type: "text", text: "单测通过，问题已修复。", toolName: nil, artifact: nil)])]
        #expect(!assistantCardEndsWithProcessItem(seqD))
        if case .process(_, let segD) = assistantCardSegments(seqD)[0] {
            let headD = computeChatActivityHeader(items: segD, processTailLive: false, descriptorFor: { describeChatTool(rawName: $0.block.toolName, arguments: $0.block.arguments) }, isRunning: { _ in false }, isFailed: { _ in false })
            #expect(headD.kind == .completedTools)
        } else {
            Issue.record("Expected process segment for seqD")
        }

        // 5. Hidden tool-only autonomous turn never leaks orphan completedIds backward or forward when showToolOutput == false.
        let u1 = ChatMessage(messageId: "u1", role: "user", content: [ChatContent(type: "text", text: "开启巡检", toolName: nil, artifact: nil)], timestamp: 1, isError: nil)
        let autonomousRows = chatRows([
            u1,
            msg("a1", [ChatContent(type: "text", text: "早安巡检已完成。", toolName: nil, artifact: nil)]),
            msg("bot-turn:2", [ChatContent(type: "tool_call", text: nil, toolName: "bash", artifact: nil, toolCallId: "bg-1")]),
            msg("bot-turn:3", [ChatContent(type: "text", text: "晚间汇报正常。", toolName: nil, artifact: nil)]),
        ], showToolOutput: false).filter { !$0.isUser }
        #expect(autonomousRows.count == 2)
        #expect(autonomousRows[0].completedIds == ["a1"])
        #expect(autonomousRows[1].completedIds == ["bot-turn:3"])

        // 6. Raw role=="tool" messages stay inside Process and never leak into Prose or copy text.
        var rawToolMsg = ChatMessage(
            messageId: "t-raw",
            role: "tool",
            content: [ChatContent(type: "text", text: "BUILD SUCCESSFUL", toolName: nil, artifact: nil)],
            timestamp: 2,
            isError: nil
        )
        rawToolMsg.toolCallId = "raw-1"
        rawToolMsg.toolName = "bash"
        let rawToolTurn = [
            msg("c-raw", [ChatContent(type: "text", text: "正在读取构建输出", toolName: nil, artifact: nil)]),
            rawToolMsg,
            msg("f-raw", [ChatContent(type: "text", text: "构建结果已确认无误。", toolName: nil, artifact: nil)]),
        ]
        let rawSegments = assistantCardSegments(rawToolTurn)
        #expect(rawSegments.count == 2)
        if case .process(_, let procItems) = rawSegments[0],
           case .prose(_, let proseMsgs) = rawSegments[1] {
            #expect(procItems.count == 2)
            if case .commentary = procItems[0], case .tool = procItems[1] {
                // expected
            } else {
                Issue.record("Expected [Commentary, Tool] for raw role==tool sequence")
            }
            #expect(proseMsgs.map(\.messageId) == ["f-raw"])
            #expect(assistantCardReplyCopyText(rawToolTurn, precomputedSegments: rawSegments) == "构建结果已确认无误。")
        } else {
            Issue.record("Expected [Process, Prose] segments for raw role==tool sequence")
        }
    }
}

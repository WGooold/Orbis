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
            #expect(items.count == 5)
        } else {
            Issue.record("Expected unified leading process segment")
        }
        if case .prose(_, let proseMsgs) = segments[1] {
            #expect(proseMsgs.flatMap(\.content).compactMap(\.text) == ["inspect", "adjust", "done"])
        } else {
            Issue.record("Expected unified prose segment")
        }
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
            #expect(items.count == 18)
            let toolItems = items.filter { if case .tool = $0 { return true } else { return false } }
            let thinkingItems = items.filter { if case .thinking = $0 { return true } else { return false } }
            #expect(toolItems.count == 16 && thinkingItems.count == 2)
        } else {
            Issue.record("Expected single leading process capsule")
        }
        if case .prose(_, let proseMsgs) = segments[1] {
            #expect(proseMsgs.map(\.messageId) == ["m-preamble", "m-final"])
            #expect(proseMsgs.flatMap(\.content).compactMap(\.text) == [
                "我先看这五张参考图和 Orbis 现有界面，再做一份能直接点按体验的交互稿。",
                "交互稿已完成并验证通过。",
            ])
        } else {
            Issue.record("Expected single prose segment")
        }
        // Copy action must include only visible prose (matching Android replyCopyText), never thinking or tool call lines.
        #expect(rows[0].plainText == "我先看这五张参考图和 Orbis 现有界面，再做一份能直接点按体验的交互稿。\n\n交互稿已完成并验证通过。")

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
        #expect(segments.count == 2)
        if case .process(_, let items) = segments[0] {
            #expect(items.count == 5)
        } else {
            Issue.record("Expected 5 unified process items")
        }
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
            #expect(items.count == 2)
        } else {
            Issue.record("Expected unified process segment containing thinking + failed tool")
        }
    }
}

package com.orbising.orbis

import java.io.File
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class UnifiedChatCardTest {
    private fun rows(messages: List<ChatMessage>, anchors: Map<String, String> = emptyMap(), previous: List<ChatListItem> = emptyList()) =
        chatViewportItems(buildChatListItems(messages, anchors, previous)).filterIsInstance<ChatListItem.AssistantTurn>()
    private fun signature(rows: List<ChatListItem.AssistantTurn>) = rows.map { row -> row.messages.flatMap { message -> message.content.map { block ->
        if (block.type == "tool_call") "tool:${block.toolCallId}" else "${block.type}:${block.text}"
    } } }
    private fun text(id: String, value: String = id) = ChatMessage(id, "assistant", listOf(RemoteContent("text", value)), 0)

    // S31 / SC50: native turns and one-message/many-message packing must yield the same visible steps.
    @Test fun `all five backends use the same fixture regardless of message and turn packing`() {
        val root = generateSequence(File(System.getProperty("user.dir"))) { it.parentFile }
            .first { File(it, "ios/Orbis/Tests/Fixtures/chat-card-layout.json").isFile }
        val fixture = Json.parseToJsonElement(File(root, "ios/Orbis/Tests/Fixtures/chat-card-layout.json").readText()).jsonObject
        val steps = fixture.getValue("steps").jsonArray.map { step -> step.jsonArray.map { value ->
            val block = value.jsonObject
            RemoteContent(type = block.getValue("type").jsonPrimitive.content, text = block["text"]?.jsonPrimitive?.content,
                toolCallId = block["toolCallId"]?.jsonPrimitive?.content, toolName = block["toolName"]?.jsonPrimitive?.content)
        } }
        val expected = fixture.getValue("expectedCards").jsonArray.map { it.jsonArray.map { it.jsonPrimitive.content } }
        val perStep = steps.mapIndexed { index, blocks -> ChatMessage("step-$index", "assistant", blocks, 0) }
        val perBlock = steps.flatten().mapIndexed { index, block -> ChatMessage("block-$index", "assistant", listOf(block), 0) }
        val bundled = listOf(ChatMessage("bundled", "assistant", steps.flatten(), 0))
        for ((backend, messages) in listOf("pi" to perStep, "dsh" to bundled, "claude" to perBlock,
                "codex" to perBlock, "codexDesktop" to perStep)) {
            val anchors = messages.associate { it.messageId to "native-${it.messageId}" }
            assertEquals(backend, expected, signature(rows(messages, anchors)))
            assertEquals(backend, expected, signature(rows(messages)))
        }
        val result = rows(bundled)
        assertEquals(listOf(setOf("bundled")), result.map { it.completedMessageIds })
        assertEquals(3, assistantCardContent(result.single().messages).tools.size)
        val segments = assistantCardSegments(result.single().messages)
        assertEquals(2, segments.size)
        assertEquals(7, (segments[0] as AssistantCardSegment.Process).items.size)
        assertEquals(
            listOf("inspect", "adjust"),
            (segments[0] as AssistantCardSegment.Process).items.filterIsInstance<ChatProcessItem.Commentary>().map { it.text },
        )
        assertEquals(listOf("done"), (segments[1] as AssistantCardSegment.Prose).messages.flatMap { it.content }.mapNotNull { it.text })
        assertEquals("done", assistantCardReplyCopyText(result.single().messages, segments))
    }

    // A large parallel batch stays one collapsed group with bounded local paging, not dozens of frames.
    @Test fun `large tool batches and appended tools retain card identity`() {
        fun tool(index: Int) = RemoteContent("tool_call", toolCallId = "call-$index", toolName = "read")
        val initial = ChatMessage("live", "assistant", listOf(tool(0)), 0)
        val before = rows(listOf(initial))
        val packed = initial.copy(messageId = "persisted", content = (0 until 24).map(::tool))
        val after = rows(listOf(packed), previous = before)
        assertEquals(1, after.size)
        assertEquals(before.single().key, after.single().key)
        assertEquals(24, assistantCardContent(after.single().messages).tools.size)
        assertEquals(8, CHAT_TOOL_PAGE_SIZE)
    }

    // The prose budget is applied to blocks too; prepending history cannot move an existing row start.
    @Test fun `prose boundaries survive prepend and native boundary changes`() {
        val original = (0 until 9).map { text("m$it") }
        val before = rows(original)
        assertEquals(listOf(4, 4, 1), before.map { it.messages.size })
        val after = rows(listOf(text("older0"), text("older1")) + original, previous = before)
        assertEquals(listOf("older0") + before.map { it.key }, after.map { it.key })
        assertEquals(signature(before), signature(rows(original, original.associate { it.messageId to "turn" })))
        val oneMessage = ChatMessage("packed", "assistant", original.flatMap { it.content }, 0)
        assertEquals(signature(before), signature(rows(listOf(oneMessage))))
    }

    // CHAT-IMAGE-THUMB-01: output file references and artifacts stay attached to their message's card
    // instead of triggering prose splits (which would also reset the 4-thumbnail per-message cap).
    @Test fun `output references and artifacts do not split an assistant card`() {
        fun outputImage(index: Int) = RemoteContent(
            type = "render", text = "out-$index.png", renderKind = "file_reference",
            file = MessageFileReference(fileName = "out-$index.png", referenceId = "orbis-message-file:" + index.toString(16).repeat(64)),
            purpose = "output",
        )
        val artifact = RemoteArtifact(artifactId = "11111111-2222-4333-8444-555555555554", fileName = "art.png", mimeType = "image/png", size = 512L)
        val message = ChatMessage(
            messageId = "out-batch", role = "assistant", timestamp = 1L,
            content = listOf(
                RemoteContent("text", "生成了 6 张图"),
                outputImage(1), outputImage(2), outputImage(3),
                RemoteContent("artifact", artifact = artifact),
                outputImage(5), outputImage(6),
            ),
        )
        val cards = rows(listOf(message))
        assertEquals(1, cards.size)
        assertEquals(1, cards[0].messages.size)
        assertEquals(7, cards[0].messages[0].content.size)
        assertEquals(setOf(1, 2, 3, 4), ChatImageThumbnails.inlineThumbnailIndices(cards[0].messages[0]))
    }

    // Hiding tool call output strips tool blocks and tool-only cards across every backend packing
    // while keeping prose steps, turn timings, file-change anchors, and instant toggle-back intact.
    @Test fun `hiding tool output removes tool blocks across packings and preserves completion anchors`() {
        val root = generateSequence(File(System.getProperty("user.dir"))) { it.parentFile }
            .first { File(it, "ios/Orbis/Tests/Fixtures/chat-card-layout.json").isFile }
        val fixture = Json.parseToJsonElement(File(root, "ios/Orbis/Tests/Fixtures/chat-card-layout.json").readText()).jsonObject
        val steps = fixture.getValue("steps").jsonArray.map { step -> step.jsonArray.map { value ->
            val block = value.jsonObject
            RemoteContent(type = block.getValue("type").jsonPrimitive.content, text = block["text"]?.jsonPrimitive?.content,
                toolCallId = block["toolCallId"]?.jsonPrimitive?.content, toolName = block["toolName"]?.jsonPrimitive?.content)
        } }
        val expectedHidden = listOf(
            fixture.getValue("expectedCards").jsonArray
                .flatMap { card -> card.jsonArray.map { it.jsonPrimitive.content } }
                .filterNot { it.startsWith("tool:") || it.startsWith("thinking:") },
        ).filter { it.isNotEmpty() }
        val perStep = steps.mapIndexed { index, blocks -> ChatMessage("step-$index", "assistant", blocks, 0) }
        val perBlock = steps.flatten().mapIndexed { index, block -> ChatMessage("block-$index", "assistant", listOf(block), 0) }
        val bundled = listOf(ChatMessage("bundled", "assistant", steps.flatten(), 0))
        for ((backend, messages) in listOf("pi" to perStep, "dsh" to bundled, "claude" to perBlock,
                "codex" to perBlock, "codexDesktop" to perStep)) {
            val presentation = buildConversationPresentation(messages, showToolOutput = false)
            val hiddenRows = buildChatListItems(presentation.messages, showToolOutput = false)
                .filterIsInstance<ChatListItem.AssistantTurn>()
            assertEquals(backend, expectedHidden, signature(hiddenRows))
            assertTrue(backend, hiddenRows.all { assistantCardContent(it.messages).tools.isEmpty() })
        }

        // Trailing or leading tool-only messages fold their completion anchors onto the assistant turn,
        // and orphan live tool cards stay hidden until the preference is re-enabled.
        val turnMessages = listOf(
            ChatMessage("u1", "user", listOf(RemoteContent("text", "run checks")), 1),
            ChatMessage("lead-tool", "assistant", listOf(RemoteContent("tool_call", toolCallId = "c0", toolName = "read")), 2),
            ChatMessage("prose-1", "assistant", listOf(RemoteContent("text", "检查完毕，已修改文件。")), 3),
            ChatMessage("tail-tool", "assistant", listOf(RemoteContent("tool_call", toolCallId = "c1", toolName = "edit")), 4),
            ChatMessage("tool-res", "tool", listOf(RemoteContent("text", "ok")), 5, toolCallId = "c1"),
        )
        val worker = ChatPresentationWorker()
        val id = ChatPresentationIdentity("host", "rt-1", "sess-1", 0)
        val liveOrphan = mapOf("orphan-1" to ToolActivity("orphan-1", "bash", "running", "stdout line"))
        val timings = mapOf("t1" to TurnTiming("t1", 10L, 250L, messageId = "tail-tool"))

        val hiddenProj = worker.peekOrResolveImmediate(
            ChatPresentationRequest(id, turnMessages, timings, liveOrphan, emptyMap(), showToolOutput = false)
        )
        assertTrue(hiddenProj.hasSourceMessages)
        assertTrue(hiddenProj.orphanTools.isEmpty())
        assertTrue(hiddenProj.presentation.toolResults.isEmpty())
        val hiddenTurns = hiddenProj.items.filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(1, hiddenTurns.size)
        assertEquals(setOf("lead-tool", "prose-1", "tail-tool"), hiddenTurns.single().completedMessageIds)
        assertTrue(assistantCardContent(hiddenTurns.single().messages).tools.isEmpty())

        val restoredProj = worker.peekOrResolveImmediate(
            ChatPresentationRequest(id, turnMessages, timings, liveOrphan, emptyMap(), showToolOutput = true)
        )
        assertEquals(1, restoredProj.orphanTools.size)
        assertEquals("ok", restoredProj.presentation.toolResults.getValue("c1").content.single().text)
        val restoredTurns = restoredProj.items.filterIsInstance<ChatListItem.AssistantTurn>()
        assertTrue(restoredTurns.sumOf { assistantCardContent(it.messages).tools.size } == 2)

        // A truncated flag on a hidden tool_call block must not surface a false truncation prompt,
        // whereas a truncated visible prose block still surfaces its entry request anchor.
        val hiddenToolTruncated = listOf(
            ChatMessage(
                "mixed-trunc", "assistant",
                listOf(
                    RemoteContent("text", "完整回复正文", truncated = false),
                    RemoteContent("tool_call", toolCallId = "tc-big", toolName = "bash", truncated = true, originalBytes = 8192L),
                ),
                10,
            ),
        )
        val projNoFalseTrunc = worker.peekOrResolveImmediate(
            ChatPresentationRequest(ChatPresentationIdentity("host", "rt-2", "sess-2", 0), hiddenToolTruncated, emptyMap(), emptyMap(), emptyMap(), showToolOutput = false)
        )
        assertEquals(null, projNoFalseTrunc.truncated)
        val projShownTrunc = worker.peekOrResolveImmediate(
            ChatPresentationRequest(ChatPresentationIdentity("host", "rt-2", "sess-2", 0), hiddenToolTruncated, emptyMap(), emptyMap(), emptyMap(), showToolOutput = true)
        )
        assertEquals("mixed-trunc" to 8192L, projShownTrunc.truncated)

        val visibleProseTruncated = listOf(
            ChatMessage(
                "prose-trunc", "assistant",
                listOf(
                    RemoteContent("text", "被截断的长正文…", truncated = true, originalBytes = 16384L),
                    RemoteContent("tool_call", toolCallId = "tc-2", toolName = "read"),
                ),
                11,
            ),
        )
        val projProseTrunc = worker.peekOrResolveImmediate(
            ChatPresentationRequest(ChatPresentationIdentity("host", "rt-3", "sess-3", 0), visibleProseTruncated, emptyMap(), emptyMap(), emptyMap(), showToolOutput = false)
        )
        assertEquals("prose-trunc" to 16384L, projProseTrunc.truncated)
    }

    // Scheme A default: serial thinking <-> tool loops and their concluding multi-paragraph prose
    // coalesce into 1 single card with 1 unified process segment above prose across all backend packings,
    // while showToolOutput == false ("完全不显示") strips both tools and intermediate thinking blocks.
    @Test fun `serial thinking and tool loops coalesce into a single trace card and hide cleanly`() {
        val steps = listOf(
            listOf(RemoteContent("thinking", text = "step 1")),
            listOf(RemoteContent("tool_call", toolCallId = "t1", toolName = "read_file",
                arguments = buildJsonObject { put("path", "/repo/ios/Presentation.swift") })),
            listOf(RemoteContent("thinking", text = "step 2")),
            listOf(RemoteContent("tool_call", toolCallId = "t2", toolName = "mcp__orbis__search_files",
                arguments = buildJsonObject { put("content_pattern", "showToolOutput") })),
            listOf(RemoteContent("thinking", text = "step 3")),
            listOf(
                RemoteContent("tool_call", toolCallId = "t3", toolName = "edit_file",
                    arguments = buildJsonObject { put("path", "/repo/android/MessagePresentation.kt") }),
                RemoteContent("tool_call", toolCallId = "t4", toolName = "commandExecution",
                    arguments = buildJsonObject { put("command", "swift test --filter UnifiedChatCard") }),
            ),
            listOf(
                RemoteContent("text", text = "第一段结论。"),
                RemoteContent("text", text = "第二段结论。"),
            ),
        )
        val perStep = steps.mapIndexed { index, blocks -> ChatMessage("s-$index", "assistant", blocks, 0) }
        val perBlock = steps.flatten().mapIndexed { index, block -> ChatMessage("b-$index", "assistant", listOf(block), 0) }
        val bundled = listOf(ChatMessage("all", "assistant", steps.flatten(), 0))

        for ((backend, messages) in listOf("pi" to perStep, "dsh" to bundled, "claude" to perBlock,
                "codex" to perBlock, "codexDesktop" to perStep)) {
            val shownPres = buildConversationPresentation(messages, showToolOutput = true)
            val shown = buildChatListItems(shownPres.messages, showToolOutput = true)
                .filterIsInstance<ChatListItem.AssistantTurn>()
            assertEquals("$backend should coalesce into 1 card", 1, shown.size)
            val segments = assistantCardSegments(shown.single().messages)
            assertEquals(backend, 2, segments.size)
            val proc = segments[0] as AssistantCardSegment.Process
            assertEquals(backend, 7, proc.items.size)
            val proseSeg = segments[1] as AssistantCardSegment.Prose
            assertEquals(listOf("第一段结论。", "第二段结论。"), proseSeg.messages.flatMap { it.content }.mapNotNull { it.text })

            val hiddenPres = buildConversationPresentation(messages, showToolOutput = false)
            val hidden = buildChatListItems(hiddenPres.messages, showToolOutput = false)
                .filterIsInstance<ChatListItem.AssistantTurn>()
            assertEquals("$backend hidden", 1, hidden.size)
            assertEquals(backend, listOf(listOf("text:第一段结论。", "text:第二段结论。")), signature(hidden))
        }

        val processOnly = perStep.dropLast(1)
        assertFalse(hasVisibleNonToolMessages(processOnly))

        val dRead = describeChatTool("read_file", buildJsonObject { put("path", "/repo/ios/Presentation.swift") })
        assertEquals(ChatToolCategory.READ, dRead.category)
        assertEquals("Presentation.swift", dRead.target)
        val dSearch = describeChatTool("mcp__orbis__search_files", inputText = """{"content_pattern":"showToolOutput"}""")
        assertEquals(ChatToolCategory.SEARCH, dSearch.category)
        assertEquals("showToolOutput", dSearch.target)
        val dCmd = describeChatTool("custom_mcp__srv:run_command", inputText = "swift test --filter UnifiedChatCard")
        assertEquals(ChatToolCategory.COMMAND, dCmd.category)
        assertEquals("swift test --filter UnifiedChatCard", dCmd.target)
        val dBare = describeChatTool("read")
        assertEquals("read", dBare.singleLineTitle)
        val breakdown = summarizeChatToolBreakdown(listOf(dRead, dBare, dSearch, dCmd))
        assertTrue(breakdown.contains("2") && breakdown.contains("1"))
    }

    // ADR-0136: Codex-style preamble prose + multi-batch thinking/tool loops + concluding prose
    // coalesce into one outer card and one unified leading Process capsule (zero separate thinking bars),
    // while preserving source messageIds on sliced prose messages for streaming text markers.
    @Test fun `preamble prose and multi-batch thinking tool loops coalesce into one card and one process capsule`() {
        val preambleAndLeadThinking = ChatMessage(
            "m-preamble", "assistant",
            listOf(
                RemoteContent("thinking", text = "先看五张参考图和现有界面"),
                RemoteContent("text", text = "我先看这五张参考图和 Orbis 现有界面，再做一份能直接点按体验的交互稿。"),
            ),
            100L,
        )
        val batchOneTools = (1..12).map { idx ->
            ChatMessage("t1-$idx", "assistant", listOf(RemoteContent("tool_call", toolCallId = "cmd-$idx", toolName = "commandExecution")), 100L + idx)
        }
        val batchTwoThinking = ChatMessage("r-2", "assistant", listOf(RemoteContent("thinking", text = "继续验证交互状态与云纹联动")), 120L)
        val batchTwoTools = (13..16).map { idx ->
            ChatMessage("t2-$idx", "assistant", listOf(RemoteContent("tool_call", toolCallId = "cmd-$idx", toolName = "commandExecution")), 120L + idx)
        }
        val conclusion = ChatMessage("m-final", "assistant", listOf(RemoteContent("text", text = "交互稿已完成并验证通过。")), 150L)

        val allMessages = listOf(preambleAndLeadThinking) + batchOneTools + batchTwoThinking + batchTwoTools + conclusion
        val pres = buildConversationPresentation(allMessages, showToolOutput = true)
        val cards = buildChatListItems(pres.messages, showToolOutput = true).filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(1, cards.size)

        val segments = assistantCardSegments(cards.single().messages)
        assertEquals(2, segments.size)
        val process = segments[0] as AssistantCardSegment.Process
        assertEquals(19, process.items.size)
        assertEquals(16, process.items.filterIsInstance<ChatProcessItem.Tool>().size)
        assertEquals(2, process.items.filterIsInstance<ChatProcessItem.Thinking>().size)
        assertEquals(
            listOf("我先看这五张参考图和 Orbis 现有界面，再做一份能直接点按体验的交互稿。"),
            process.items.filterIsInstance<ChatProcessItem.Commentary>().map { it.text },
        )

        val prose = segments[1] as AssistantCardSegment.Prose
        assertEquals(listOf("m-final"), prose.messages.map { it.messageId })
        assertEquals(
            listOf("交互稿已完成并验证通过。"),
            prose.messages.flatMap { it.content }.mapNotNull { it.text },
        )
        val copied = assistantCardReplyCopyText(cards.single().copyMessages)
        assertEquals("交互稿已完成并验证通过。", copied)

        // Duplicate toolCallId across transient live + persisted messages deduplicates cleanly and keeps the richer summary.
        val summary = ToolSummary(
            tool = ToolIdentity(ToolAgent("host", "codex", "s"), "dup-call"),
            toolName = "read",
            phase = "finished",
            order = 1,
            durationMs = 120L,
        )
        val dupSegments = assistantCardSegments(
            listOf(
                ChatMessage("live-call", "assistant", listOf(RemoteContent("tool_call", toolCallId = "dup-call", toolName = "read")), 1L),
                ChatMessage("persisted-call", "assistant", listOf(RemoteContent("tool_call", toolCallId = "dup-call", toolName = "read", summary = summary)), 2L),
            ),
        )
        val dupProc = dupSegments.single() as AssistantCardSegment.Process
        assertEquals(1, dupProc.items.size)
        assertEquals(120L, (dupProc.items.single() as ChatProcessItem.Tool).call.block.summary?.durationMs)
    }

    // ADR-0136 §3: when leading reasoning items start empty (item/started summary:[]) and populate text
    // after downstream prose/tools have already mounted, knownProseStart never splits process blocks and
    // the mounted card preserves its stable cardKey.
    @Test fun `leading empty thinking completing mid-stream never splits cards or changes card key`() {
        val u1 = ChatMessage("u1", "user", listOf(RemoteContent("text", "检查界面")), 1L)
        val frame1 = listOf(
            u1,
            ChatMessage("r1", "assistant", listOf(RemoteContent("thinking", text = "")), 2L),
            ChatMessage("p1", "assistant", listOf(RemoteContent("text", text = "先检查现有布局。")), 3L),
            ChatMessage("t1", "assistant", listOf(RemoteContent("tool_call", toolCallId = "c1", toolName = "bash")), 4L),
            ChatMessage("r2", "assistant", listOf(RemoteContent("thinking", text = "")), 5L),
            ChatMessage("r3", "assistant", listOf(RemoteContent("thinking", text = "执行后续两步检查")), 6L),
            ChatMessage("t2", "assistant", listOf(RemoteContent("tool_call", toolCallId = "c2", toolName = "bash")), 7L),
        )
        val items1 = buildChatListItems(frame1, showToolOutput = true)
        val turns1 = items1.filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(1, turns1.size)
        assertEquals("p1", turns1.single().key)

        val frame2 = listOf(
            u1,
            ChatMessage("r1", "assistant", listOf(RemoteContent("thinking", text = "补全首段思考摘要")), 2L),
            ChatMessage("p1", "assistant", listOf(RemoteContent("text", text = "先检查现有布局。")), 3L),
            ChatMessage("t1", "assistant", listOf(RemoteContent("tool_call", toolCallId = "c1", toolName = "bash")), 4L),
            ChatMessage("r2", "assistant", listOf(RemoteContent("thinking", text = "补全中段思考摘要")), 5L),
            ChatMessage("r3", "assistant", listOf(RemoteContent("thinking", text = "执行后续两步检查")), 6L),
            ChatMessage("t2", "assistant", listOf(RemoteContent("tool_call", toolCallId = "c2", toolName = "bash")), 7L),
        )
        val items2 = buildChatListItems(frame2, previous = items1, showToolOutput = true)
        val turns2 = items2.filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(1, turns2.size)
        assertEquals("p1", turns2.single().key)
        val segments = assistantCardSegments(turns2.single().messages)
        assertEquals(1, segments.size)
        assertEquals(6, (segments[0] as AssistantCardSegment.Process).items.size)
        assertEquals("先检查现有布局。", assistantCardReplyCopyText(turns2.single().messages, segments))
    }

    // ADR-0136 §4: an unrepresented role="tool" message with isError=true (e.g. rg exit code 1)
    // stays inside the turn's unified process trace rather than isolating into 3 outer cards.
    @Test fun `failed tool summary stays inside unified process trace instead of splitting outer cards`() {
        val failedSummary = ToolSummary(
            tool = ToolIdentity(ToolAgent("host", "codex", "s"), "cmd-fail"),
            toolName = "commandExecution",
            phase = "finished",
            order = 1,
            isError = true,
            exitCode = 1,
        )
        val raw = listOf(
            ChatMessage("a-lead", "assistant", listOf(RemoteContent("thinking", "检索配置项"), RemoteContent("text", "先搜索一下旧字段。")), 1L),
            ChatMessage("cmd-fail:result", "tool", listOf(RemoteContent("text", "no matches")), 2L, isError = true, toolCallId = "cmd-fail", toolName = "commandExecution", toolSummary = failedSummary),
            ChatMessage("a-tail", "assistant", listOf(RemoteContent("text", "旧字段已清理完毕。")), 3L),
        )
        val pres = buildConversationPresentation(raw, showToolOutput = true)
        val turns = buildChatListItems(pres.messages, showToolOutput = true).filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(1, turns.size)
        assertEquals(true, pres.toolResults["cmd-fail"]?.isError)
        val segments = assistantCardSegments(turns.single().messages)
        assertEquals(2, segments.size)
        val process = segments[0] as AssistantCardSegment.Process
        assertEquals(3, process.items.size)
        val toolCall = process.items.filterIsInstance<ChatProcessItem.Tool>().single().call
        assertEquals(true, toolCall.block.summary?.isError)
    }

    // ADR-0136 §5: Pi multi-sub-turn live gaps keep card timing continuously live from sub-turn 0,
    // preserve multiple TurnTimings sharing a fallback messageId, and split independent silent Bot wakeups.
    @Test fun `pi multi sub-turn live gaps stay active while independent silent bot turns split cleanly`() {
        val worker = ChatPresentationWorker()
        val id = ChatPresentationIdentity("host", "rt-pi", "s-pi", 0)
        val u1 = ChatMessage("u1", "user", listOf(RemoteContent("text", "检查仓库")), 900L)
        val a0 = ChatMessage(
            "entry-a0", "assistant",
            listOf(
                RemoteContent("thinking", "先读配置"),
                RemoteContent("text", "我先读取配置文件。"),
                RemoteContent("tool_call", toolCallId = "call-1", toolName = "read"),
            ),
            1_200L,
        )
        val tRes = ChatMessage("entry-tool-1", "tool", listOf(RemoteContent("text", "ok")), 3_800L, toolCallId = "call-1", toolName = "read")
        // Sub-turn 0 finished (1000..4000), Sub-turn 1 started at 4100 (durationMs == null, messageId == null)
        val gapTimings = mapOf(
            "turn-0" to TurnTiming("turn-0", startedAt = 1_000L, durationMs = 3_000L, messageId = "entry-a0"),
            "turn-1" to TurnTiming("turn-1", startedAt = 4_100L, durationMs = null, messageId = null),
        )
        val gapProjShown = worker.peekOrResolveImmediate(
            ChatPresentationRequest(id, listOf(u1, a0, tRes), gapTimings, emptyMap(), emptyMap(), showToolOutput = true),
        )
        val shownTurn = gapProjShown.items.filterIsInstance<ChatListItem.AssistantTurn>().single()
        val shownCardTiming = gapProjShown.cardTimingsByKey[shownTurn.key]
        assertEquals(1_000L, shownCardTiming?.startedAt)
        assertNull(shownCardTiming?.durationMs)

        // Even with showToolOutput = false, the raw tool call on a0 keeps sub-turn 1 attached without flicker
        val gapProjHidden = worker.peekOrResolveImmediate(
            ChatPresentationRequest(id, listOf(u1, a0, tRes), gapTimings, emptyMap(), emptyMap(), showToolOutput = false),
        )
        val hiddenTurn = gapProjHidden.items.filterIsInstance<ChatListItem.AssistantTurn>().single()
        assertNull(gapProjHidden.cardTimingsByKey[hiddenTurn.key]?.durationMs)

        // Multiple TurnTimings anchored to the same fallback messageId (e.g. aborted sub-turn) keep earliest startedAt
        val sharedAnchorTimings = mapOf(
            "turn-0" to TurnTiming("turn-0", startedAt = 1_000L, durationMs = 3_000L, messageId = "entry-a0"),
            "turn-1" to TurnTiming("turn-1", startedAt = 4_500L, durationMs = 2_500L, messageId = "entry-a0"),
        )
        val sharedProj = worker.peekOrResolveImmediate(
            ChatPresentationRequest(id.copy(branch = 1), listOf(u1, a0, tRes), sharedAnchorTimings, emptyMap(), emptyMap(), showToolOutput = true),
        )
        val sharedTurn = sharedProj.items.filterIsInstance<ChatListItem.AssistantTurn>().single()
        assertEquals(1_000L, sharedProj.cardTimingsByKey[sharedTurn.key]?.startedAt)
        assertEquals(6_000L, sharedProj.cardTimingsByKey[sharedTurn.key]?.durationMs)
        assertEquals(setOf("turn-0", "turn-1"), sharedProj.allTurnIdsByMessage["entry-a0"])

        // Orbis Bot: 09:00 reply followed by 12:00 silent wakeup (both via bot-turn: marker and via live Codex tool-free finished TurnTiming)
        val botId = ChatPresentationIdentity("host", "orbis-bot", "orbis-bot", 0)
        val botReply1 = ChatMessage("m-9am", "assistant", listOf(RemoteContent("text", "早安，构建监控已开启。")), 10_000L)
        val botSilentSeg1 = ChatMessage("m-12pm-1", "assistant", listOf(RemoteContent("text", "午间巡检第一段。")), 10_810_000L)
        val botSilentSeg2 = ChatMessage("m-12pm-2", "assistant", listOf(RemoteContent("text", "午间巡检第二段。")), 10_814_000L)
        val botNotice = ChatMessage("bot-entry:bot-notice:n1", "assistant", listOf(RemoteContent("text", "Worker 任务完成提醒")), 10_900_000L)

        // While 12:00 silent heartbeat is still running in background with zero emitted messages, 09:00 card must NOT tick live
        // — even if the 09:00 turn used tools (both live terminal outcome="completed" 200ms later and cold-reloaded outcome=null hours later).
        val botToolReply1 = ChatMessage(
            "m-9am-tool", "assistant",
            listOf(
                RemoteContent("tool_call", toolCallId = "bot-c1", toolName = "bash"),
                RemoteContent("text", "早安，工具巡检已完成。"),
            ),
            10_000L,
        )
        val botBgAfterCompletedToolTurn = worker.peekOrResolveImmediate(
            ChatPresentationRequest(
                botId.copy(branch = 10),
                listOf(u1, botToolReply1),
                mapOf(
                    "bot-t1" to TurnTiming("bot-t1", startedAt = 6_000L, durationMs = 4_000L, messageId = "m-9am-tool", outcome = "completed"),
                    "bot-t2" to TurnTiming("bot-t2", startedAt = 10_200L, durationMs = null, messageId = null),
                ),
                emptyMap(),
                emptyMap(),
            ),
        )
        val completedToolCard = botBgAfterCompletedToolTurn.items.filterIsInstance<ChatListItem.AssistantTurn>().single()
        assertEquals(4_000L, botBgAfterCompletedToolTurn.cardTimingsByKey[completedToolCard.key]?.durationMs)

        val botBgAfterColdReloadedToolTurn = worker.peekOrResolveImmediate(
            ChatPresentationRequest(
                botId.copy(branch = 11),
                listOf(u1, botToolReply1),
                mapOf(
                    "bot-t1" to TurnTiming("bot-t1", startedAt = 6_000L, durationMs = 4_000L, messageId = "m-9am-tool", outcome = null),
                    "bot-t2" to TurnTiming("bot-t2", startedAt = 10_810_000L, durationMs = null, messageId = null),
                ),
                emptyMap(),
                emptyMap(),
            ),
        )
        val coldToolCard = botBgAfterColdReloadedToolTurn.items.filterIsInstance<ChatListItem.AssistantTurn>().single()
        assertEquals(4_000L, botBgAfterColdReloadedToolTurn.cardTimingsByKey[coldToolCard.key]?.durationMs)

        // Conversely, an active multi-sub-turn loop (outcome="unknown") stays continuously live even across a 45s tool execution gap.
        val longToolLoopProj = worker.peekOrResolveImmediate(
            ChatPresentationRequest(
                botId.copy(branch = 12),
                listOf(u1, a0, tRes),
                mapOf(
                    "turn-0" to TurnTiming("turn-0", startedAt = 1_000L, durationMs = 3_000L, messageId = "entry-a0", outcome = "unknown"),
                    "turn-1" to TurnTiming("turn-1", startedAt = 49_000L, durationMs = null, messageId = null),
                ),
                emptyMap(),
                emptyMap(),
            ),
        )
        val longLoopCard = longToolLoopProj.items.filterIsInstance<ChatListItem.AssistantTurn>().single()
        assertNull(longToolLoopProj.cardTimingsByKey[longLoopCard.key]?.durationMs)

        val botBgRunningProj = worker.peekOrResolveImmediate(
            ChatPresentationRequest(
                botId,
                listOf(u1, botReply1),
                mapOf(
                    "bot-t1" to TurnTiming("bot-t1", startedAt = 6_000L, durationMs = 4_000L, messageId = "m-9am"),
                    "bot-t2" to TurnTiming("bot-t2", startedAt = 10_810_000L, durationMs = null, messageId = null),
                ),
                emptyMap(),
                emptyMap(),
            ),
        )
        val morningOnlyCard = botBgRunningProj.items.filterIsInstance<ChatListItem.AssistantTurn>().single()
        assertEquals(4_000L, botBgRunningProj.cardTimingsByKey[morningOnlyCard.key]?.durationMs)

        // Once 12:00 2-segment silent turn and notice arrive, they split into 3 independent cards with independent durations
        val botDoneProj = worker.peekOrResolveImmediate(
            ChatPresentationRequest(
                botId.copy(branch = 1),
                listOf(u1, botReply1, botSilentSeg1, botSilentSeg2, botNotice),
                mapOf(
                    "bot-t1" to TurnTiming("bot-t1", startedAt = 6_000L, durationMs = 4_000L, messageId = "m-9am"),
                    "bot-t2" to TurnTiming("bot-t2", startedAt = 10_810_000L, durationMs = 5_000L, messageId = "m-12pm-2"),
                ),
                emptyMap(),
                emptyMap(),
            ),
        )
        val botCards = botDoneProj.items.filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(3, botCards.size)
        assertEquals(listOf("m-9am"), botCards[0].messages.map(ChatMessage::messageId))
        assertEquals(listOf("m-12pm-1", "m-12pm-2"), botCards[1].messages.map(ChatMessage::messageId))
        assertEquals(listOf("bot-entry:bot-notice:n1"), botCards[2].messages.map(ChatMessage::messageId))
        assertEquals(4_000L, botDoneProj.cardTimingsByKey[botCards[0].key]?.durationMs)
        assertEquals(5_000L, botDoneProj.cardTimingsByKey[botCards[1].key]?.durationMs)

        // Standby restored bot-turn: marker splits even when turnTimings are empty
        val standbyCards = buildChatListItems(
            listOf(
                u1,
                ChatMessage("bot-entry:2:bot-restored", "assistant", listOf(RemoteContent("text", "早安回复")), 2_000L),
                ChatMessage("bot-entry:3:bot-turn:ops", "assistant", listOf(RemoteContent("text", "定时汇报首段")), 3_600_000L),
                ChatMessage("bot-entry:4:bot-restored", "assistant", listOf(RemoteContent("text", "定时汇报续段")), 3_600_000L),
            ),
        ).filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(2, standbyCards.size)
        assertEquals(1, standbyCards[0].messages.size)
        assertEquals(2, standbyCards[1].messages.size)

        // End-to-end FixtureRelayReducer session.patch: live->canonical handoff upgrades TurnTiming.messageId,
        // preserves terminal outcome across wire RuntimeTurnTiming (outcome == null), and prevents an
        // immediate empty [[SILENT]] turn from anchoring onto the finished card.
        val reducer = FixtureRelayReducer()
        val initialState = RemoteState(
            hostId = "host",
            selectedRuntimeId = "rt-bot",
            runtimes = mapOf(
                "rt-bot" to RuntimeSummary("rt-bot", "Orbis Bot", "/tmp/bot", "running", "s-bot", agentKind = "pi"),
            ),
            conversations = mapOf(
                "rt-bot" to RuntimeConversation(
                    sourceEpoch = "ep-1",
                    sourceSeq = 1,
                    sourceReady = true,
                    hasLiveSnapshot = true,
                ),
            ),
        )
        val afterLiveT1 = reducer.reduce(
            initialState,
            """
            {"type":"runtime.event","runtimeId":"rt-bot","sequence":1,"event":{
              "type":"session.patch","sessionId":"s-bot",
              "source":{"epoch":"ep-1","seq":2,"ready":true},"baseSeq":1,"seq":2,
              "checkpointId":"ep-1:2","head":{"leafId":null},"headCompleteness":"complete",
              "live":{
                "complete":true,
                "turn":{"turnId":"t1","startedAt":1000,"durationMs":2000,"outcome":"completed"},
                "messages":[{"message":{"messageId":"live-1","role":"assistant","content":[{"type":"text","text":"巡检完成"}],"timestamp":2500},"finished":true,"contentComplete":true}],
                "tools":[]
              }
            }}
            """.trimIndent(),
        )
        assertEquals("live-1", afterLiveT1.conversations.getValue("rt-bot").turnTimings["t1"]?.messageId)
        assertEquals("completed", afterLiveT1.conversations.getValue("rt-bot").turnTimings["t1"]?.outcome)

        val afterCanonicalAndSilentT2 = reducer.reduce(
            afterLiveT1,
            """
            {"type":"runtime.event","runtimeId":"rt-bot","sequence":2,"event":{
              "type":"session.patch","sessionId":"s-bot",
              "source":{"epoch":"ep-1","seq":3,"ready":true},"baseSeq":2,"seq":3,
              "checkpointId":"ep-1:3","head":{"leafId":"entry-1"},"headCompleteness":"complete",
              "entries":[{"entryId":"entry-1","parentId":null,"type":"message","timestamp":"2026-12-24T00:00:02.500Z","data":{}}],
              "display":{"projectionVersion":4,"windowStart":"entry-1","entries":[{"displayId":"entry-1","entryId":"entry-1","kind":"message","message":{"messageId":"entry-1","role":"assistant","content":[{"type":"text","text":"巡检完成"}],"timestamp":2500}}]},
              "live":{
                "complete":true,
                "turn":{"turnId":"t2-silent","startedAt":3100,"durationMs":200,"outcome":"completed"},
                "messages":[{"persistedEntryId":"entry-1","message":{"messageId":"live-1","role":"assistant","content":[{"type":"text","text":"巡检完成"}],"timestamp":2500},"finished":true,"contentComplete":true}],
                "tools":[]
              }
            }}
            """.trimIndent(),
        )
        val conv = afterCanonicalAndSilentT2.conversations.getValue("rt-bot")
        assertEquals("entry-1", conv.turnTimings["t1"]?.messageId)
        assertEquals("completed", conv.turnTimings["t1"]?.outcome)
        assertNull(conv.turnTimings["t2-silent"]?.messageId)

        // Subsequent session.snapshot carrying wire RuntimeTurnTiming (outcome == null) preserves existing outcome
        val withPendingSync = afterCanonicalAndSilentT2.copy(
            sessionSyncCommands = mapOf("sync" to PendingSessionSync("rt-bot", "s-bot", "sync-1", "preview")),
        )
        val afterSnapshot = reducer.reduce(
            withPendingSync,
            """
            {"type":"runtime.event","runtimeId":"rt-bot","sequence":3,"event":{
              "type":"session.snapshot","sessionId":"s-bot","syncId":"sync-1","mode":"replace",
              "range":"preview","targetLeafId":"entry-1","complete":true,"cursor":{"leafId":"entry-1"},
              "entries":[{"entryId":"entry-1","parentId":null,"type":"message","timestamp":"2026-12-24T00:00:02.500Z","data":{}}],
              "display":{"projectionVersion":4,"windowStart":"entry-1","entries":[{"displayId":"entry-1","entryId":"entry-1","kind":"message","message":{"messageId":"entry-1","role":"assistant","content":[{"type":"text","text":"巡检完成"}],"timestamp":2500}}]},
              "turnTimings":[{"turnId":"t1","startedAt":1000,"durationMs":2000,"messageId":"entry-1"}],
              "source":{"epoch":"ep-1","seq":3,"ready":true},
              "checkpoint":{"checkpointId":"ep-1:3","head":{"leafId":"entry-1"},"headCompleteness":"complete","inventoryComplete":true},
              "live":{"complete":true,"turn":null,"messages":[],"tools":[]}
            }}
            """.trimIndent(),
        )
        assertEquals("entry-1", afterSnapshot.conversations.getValue("rt-bot").turnTimings["t1"]?.messageId)
        assertEquals("completed", afterSnapshot.conversations.getValue("rt-bot").turnTimings["t1"]?.outcome)
    }

    @Test fun `ADR-0137 folded process summary coalesces with bookend tools aggregates exact breakdown and hides cleanly`() {
        val span = SessionFoldedProcessSpan(
            anchorEntryId = "p5-res",
            firstEntryId = "p1-res",
            parentEntryId = "p1-call",
            entryCount = 8,
            toolCount = 3,
            thinkingCount = 2,
            failed = true,
            durationMs = 1800L,
            breakdown = listOf(
                SessionFoldedProcessBreakdownItem("read", 2),
                SessionFoldedProcessBreakdownItem("command", 1),
            ),
            turnIds = listOf("turn-folded"),
        )
        val messages = listOf(
            ChatMessage("u1", "user", listOf(RemoteContent("text", "排查编译问题")), 10L),
            ChatMessage("p1-call", "assistant", listOf(RemoteContent("tool_call", toolCallId = "tc-1", toolName = "read_file")), 20L),
            foldedProcessChatMessage(span, 90L),
            ChatMessage("p5-call-visible", "assistant", listOf(RemoteContent("tool_call", toolCallId = "tc-5", toolName = "bash")), 95L),
            ChatMessage("a1", "assistant", listOf(RemoteContent("text", "定位完成并修复。")), 100L),
        )
        val timings = mapOf("turn-folded" to TurnTiming("turn-folded", startedAt = 20L, durationMs = 2400L, messageId = "p3-omitted", outcome = "completed"))
        val worker = ChatPresentationWorker()
        val shown = worker.peekOrResolveImmediate(
            ChatPresentationRequest(ChatPresentationIdentity("host", "rt-fold", "s-fold", 0), messages, timings, emptyMap(), emptyMap(), showToolOutput = true)
        )
        val assistantTurns = shown.items.filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(1, assistantTurns.size)
        val turn = assistantTurns.single()
        assertEquals(2400L, shown.cardTimingsByKey[turn.key]?.durationMs)

        val segments = assistantCardSegments(turn.messages)
        assertEquals(2, segments.size)
        val proc = segments[0] as AssistantCardSegment.Process
        assertEquals(3, proc.items.size)
        assertTrue(proc.items[0] is ChatProcessItem.Tool)
        assertEquals(span, (proc.items[1] as ChatProcessItem.Folded).span)
        assertTrue(proc.items[2] is ChatProcessItem.Tool)

        val visibleTools = proc.items.filterIsInstance<ChatProcessItem.Tool>()
        val descriptors = visibleTools.map { describeChatTool(rawName = it.call.block.toolName) }
        val foldedList = proc.items.filterIsInstance<ChatProcessItem.Folded>().map { it.span }
        assertEquals(5, visibleTools.size + foldedList.sumOf { it.toolCount })
        val summary = summarizeChatToolBreakdown(descriptors, foldedList)
        assertTrue("Expected 3 reads and 2 commands in '$summary'", summary.contains("3") && summary.contains("2"))

        // showToolOutput = false hides folded process summaries alongside tools and thinking while keeping prose + timing:
        val hidden = worker.peekOrResolveImmediate(
            ChatPresentationRequest(ChatPresentationIdentity("host", "rt-fold", "s-fold", 0), messages, timings, emptyMap(), emptyMap(), showToolOutput = false)
        )
        val hiddenTurn = hidden.items.filterIsInstance<ChatListItem.AssistantTurn>().single()
        assertEquals(listOf("定位完成并修复。"), hiddenTurn.messages.flatMap { it.content }.mapNotNull { it.text })
        assertTrue(assistantCardContent(hiddenTurn.messages).tools.isEmpty())
        assertEquals(2400L, hidden.cardTimingsByKey[hiddenTurn.key]?.durationMs)
    }

    @Test fun `chatty pre-tool commentary folds into trace timeline without splitting cards or swallowing deliverables`() {
        // 1. 12-step chatty loop (Claude Code style): 12 transitional lines before 12 tools + final answer
        // never triggers CHAT_CARD_PROSE_LIMIT = 4 splits and keeps card prose 100% pure conclusion.
        val chattySteps = (1..12).flatMap { step ->
            listOf(
                ChatMessage("c-$step", "assistant", listOf(RemoteContent("text", "第 $step 步：检查子模块 $step 的实现与调用链。")), step * 10L),
                ChatMessage("t-$step", "assistant", listOf(RemoteContent("tool_call", toolCallId = "call-$step", toolName = "read_file")), step * 10L + 1),
            )
        }
        val finalAnswer = ChatMessage("final", "assistant", listOf(RemoteContent("text", "全部 12 个子模块排查完毕，构建恢复正常。")), 500L)
        val chattyCards = buildChatListItems(chattySteps + finalAnswer, showToolOutput = true)
            .filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(1, chattyCards.size)
        val chattySegments = assistantCardSegments(chattyCards.single().messages)
        assertEquals(2, chattySegments.size)
        val chattyProc = chattySegments[0] as AssistantCardSegment.Process
        assertEquals(24, chattyProc.items.size)
        assertTrue(chattyProc.items[0] is ChatProcessItem.Commentary)
        assertTrue(chattyProc.items[1] is ChatProcessItem.Tool)
        assertEquals("第 12 步：检查子模块 12 的实现与调用链。", (chattyProc.items[22] as ChatProcessItem.Commentary).text)
        val chattyProse = chattySegments[1] as AssistantCardSegment.Prose
        assertEquals(listOf("全部 12 个子模块排查完毕，构建恢复正常。"), chattyProse.messages.flatMap { it.content }.mapNotNull { it.text })
        assertEquals("全部 12 个子模块排查完毕，构建恢复正常。", assistantCardReplyCopyText(chattyCards.single().messages, chattySegments))

        // 2. Streaming frame-by-frame continuity: card key stays stable as text transitions from live prose to commentary.
        val f1 = buildChatListItems(listOf(ChatMessage("s1", "assistant", listOf(RemoteContent("text", "先读取配置。")), 1L)))
        assertEquals("s1", (f1.single() as ChatListItem.AssistantTurn).key)
        assertTrue(assistantCardSegments((f1.single() as ChatListItem.AssistantTurn).messages).single() is AssistantCardSegment.Prose)

        val f2 = buildChatListItems(
            listOf(
                ChatMessage("s1", "assistant", listOf(RemoteContent("text", "先读取配置。")), 1L),
                ChatMessage("s2", "assistant", listOf(RemoteContent("tool_call", toolCallId = "tc-1", toolName = "read")), 2L),
            ),
            previous = f1,
        )
        assertEquals("s1", (f2.single() as ChatListItem.AssistantTurn).key)
        assertTrue(assistantCardSegments((f2.single() as ChatListItem.AssistantTurn).messages).single() is AssistantCardSegment.Process)
        assertEquals("先读取配置。", assistantCardReplyCopyText((f2.single() as ChatListItem.AssistantTurn).messages))

        // 3. Substantive deliverables (intro before code fence, heading, table, >200 chars, truncated, 4 KiB agy-hub continuation tail)
        // stay on the card surface as Prose even when followed by a trailing tool call.
        val introBeforeCode = ChatMessage("intro", "assistant", listOf(RemoteContent("text", "下面是修复后的完整代码：")), 10L)
        val codeBlock = ChatMessage("code", "assistant", listOf(RemoteContent("text", "```kotlin\nval fixed = true\n```")), 11L)
        val headingBlock = ChatMessage("heading", "assistant", listOf(RemoteContent("text", "## 阶段核查结论\n一切正常")), 12L)
        val tableBlock = ChatMessage("table", "assistant", listOf(RemoteContent("text", "| 项 | 状态 |\n| --- | --- |\n| A | OK |")), 13L)
        val longBlock = ChatMessage("long", "assistant", listOf(RemoteContent("text", "长".repeat(205))), 14L)
        val truncBlock = ChatMessage("trunc", "assistant", listOf(RemoteContent("text", "截断短预览", truncated = true, originalBytes = 8192L)), 15L)
        val agySeg0 = ChatMessage("agy-hub-msg:s1:a:0", "assistant", listOf(RemoteContent("text", "段".repeat(220))), 16L)
        val agySeg1 = ChatMessage("agy-hub-msg:s1:a:1", "assistant", listOf(RemoteContent("text", "续接尾段不应被吸进胶囊。")), 17L)
        val trailingTool = ChatMessage("cleanup", "assistant", listOf(RemoteContent("tool_call", toolCallId = "tc-clean", toolName = "bash")), 18L)

        val deliverableSegments = assistantCardSegments(
            listOf(introBeforeCode, codeBlock, headingBlock, tableBlock, longBlock, truncBlock, agySeg0, agySeg1, trailingTool),
        )
        assertEquals(2, deliverableSegments.size)
        val delivProc = deliverableSegments[0] as AssistantCardSegment.Process
        assertEquals(1, delivProc.items.size)
        assertTrue(delivProc.items.single() is ChatProcessItem.Tool)
        val delivProse = deliverableSegments[1] as AssistantCardSegment.Prose
        assertEquals(
            listOf("intro", "code", "heading", "table", "long", "trunc", "agy-hub-msg:s1:a:0", "agy-hub-msg:s1:a:1"),
            delivProse.messages.map { it.messageId },
        )

        // 4. Live header subtitle across sequential streaming phases A/B/C and settled transition D once final prose arrives.
        val seqA = listOf(
            ChatMessage("ca", "assistant", listOf(RemoteContent("text", "正在检查项目配置")), 1L),
            ChatMessage("ta", "assistant", listOf(RemoteContent("thinking", "读取配置结构")), 2L),
        )
        val segA = (assistantCardSegments(seqA).single() as AssistantCardSegment.Process).items
        assertTrue(assistantCardEndsWithProcessItem(seqA))
        val headA = computeChatActivityHeader(segA, processTailLive = true, descriptorFor = { describeChatTool(it.block.toolName) }, isRunning = { false }, isFailed = { false })
        assertEquals(ChatActivityHeaderKind.THINKING_LIVE, headA.kind)
        assertEquals("正在检查项目配置", headA.secondary)

        val runningRead = ChatMessage("tb", "assistant", listOf(RemoteContent("tool_call", toolCallId = "rb-1", toolName = "read_file",
            arguments = buildJsonObject { put("path", "/repo/config.ts") })), 3L)
        val seqB = listOf(seqA[0], runningRead)
        val segB = (assistantCardSegments(seqB).single() as AssistantCardSegment.Process).items
        val headB = computeChatActivityHeader(segB, processTailLive = true, descriptorFor = { describeChatTool(it.block.toolName, it.block.arguments) }, isRunning = { true }, isFailed = { false })
        assertEquals(ChatActivityHeaderKind.RUNNING_TOOL, headB.kind)
        assertTrue(headB.secondary.orEmpty().contains("正在检查项目配置"))

        val seqC = seqB + listOf(
            ChatMessage("cc", "assistant", listOf(RemoteContent("text", "定位到原因，现在执行单测")), 4L),
            ChatMessage("tc", "assistant", listOf(RemoteContent("thinking", "运行测试验证")), 5L),
        )
        val segC = (assistantCardSegments(seqC).single() as AssistantCardSegment.Process).items
        val headC = computeChatActivityHeader(segC, processTailLive = true, descriptorFor = { describeChatTool(it.block.toolName, it.block.arguments) }, isRunning = { false }, isFailed = { false })
        assertEquals(ChatActivityHeaderKind.THINKING_LIVE, headC.kind)
        assertTrue(headC.secondary.orEmpty().contains("定位到原因，现在执行单测"))

        val seqD = seqC + ChatMessage("cd", "assistant", listOf(RemoteContent("text", "单测通过，问题已修复。")), 6L)
        assertFalse(assistantCardEndsWithProcessItem(seqD))
        val segD = (assistantCardSegments(seqD)[0] as AssistantCardSegment.Process).items
        val headD = computeChatActivityHeader(segD, processTailLive = false, descriptorFor = { describeChatTool(it.block.toolName, it.block.arguments) }, isRunning = { false }, isFailed = { false })
        assertEquals(ChatActivityHeaderKind.COMPLETED_TOOLS, headD.kind)

        // 5. Hidden tool-only autonomous turn never leaks orphan completedMessageIds backward or forward when showToolOutput == false.
        val autonomousIsolation = buildChatListItems(
            listOf(
                ChatMessage("u1", "user", listOf(RemoteContent("text", "开启巡检")), 1L),
                ChatMessage("a1", "assistant", listOf(RemoteContent("text", "早安巡检已完成。")), 2L),
                ChatMessage("bot-turn:2", "assistant", listOf(RemoteContent("tool_call", toolCallId = "bg-1", toolName = "bash")), 3L),
                ChatMessage("bot-turn:3", "assistant", listOf(RemoteContent("text", "晚间汇报正常。")), 4L),
            ),
            showToolOutput = false,
        ).filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(2, autonomousIsolation.size)
        assertEquals(setOf("a1"), autonomousIsolation[0].completedMessageIds)
        assertEquals(setOf("bot-turn:3"), autonomousIsolation[1].completedMessageIds)

        // 6. Raw role=="tool" messages stay inside Process and never leak into Prose or copy text.
        val rawToolTurn = listOf(
            ChatMessage("c-raw", "assistant", listOf(RemoteContent("text", "正在读取构建输出")), 1L),
            ChatMessage(
                messageId = "t-raw",
                role = "tool",
                content = listOf(RemoteContent("text", "BUILD SUCCESSFUL")),
                timestamp = 2L,
                toolCallId = "raw-1",
                toolName = "bash",
            ),
            ChatMessage("f-raw", "assistant", listOf(RemoteContent("text", "构建结果已确认无误。")), 3L),
        )
        val rawSegments = assistantCardSegments(rawToolTurn)
        assertEquals(2, rawSegments.size)
        val rawProcess = (rawSegments[0] as AssistantCardSegment.Process).items
        assertEquals(2, rawProcess.size)
        assertTrue(rawProcess[0] is ChatProcessItem.Commentary)
        assertTrue(rawProcess[1] is ChatProcessItem.Tool)
        val rawProse = (rawSegments[1] as AssistantCardSegment.Prose).messages
        assertEquals(listOf("f-raw"), rawProse.map { it.messageId })
        assertEquals("构建结果已确认无误。", assistantCardReplyCopyText(rawToolTurn, rawSegments))
    }
}

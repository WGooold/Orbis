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
        assertEquals(listOf(emptySet<String>(), emptySet(), setOf("bundled")), result.map { it.completedMessageIds })
        assertEquals(2, assistantCardContent(result[0].messages).tools.size)
        assertEquals(1, assistantCardContent(result[1].messages).tools.size)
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
}

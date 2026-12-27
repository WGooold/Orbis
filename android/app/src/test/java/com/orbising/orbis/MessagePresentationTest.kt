package com.orbising.orbis

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MessagePresentationTest {
    @Test fun workspaceDirectoriesGroupSplitRepliesOnlyAfterAllProseFinishes() {
        fun part(id: String, text: String) = ChatMessage(id, "assistant", listOf(RemoteContent("text", text)), 1)
        val messages = listOf(
            part("first", "[a](src/a.ts#L1) [b](src/b.ts) [one](docs/one.md) 底层真"),
            part("second", "实上下文 [a again](/repo/src/a.ts#L2) [c](src/c.ts) [two](docs/two.md)"),
        )
        val turn = buildChatListItems(messages).single() as ChatListItem.AssistantTurn
        val prose = assistantCardContent(turn.messages).prose
        assertTrue(assistantCardWorkspaceDirectoryGroups(prose, setOf("second"), "/repo").isEmpty())
        assertTrue(assistantCardWorkspaceDirectoryGroups(prose, setOf("first"), "/repo").isEmpty())
        assertEquals(
            listOf(WorkspaceDirectoryGroup("/repo/src", "src", 3), WorkspaceDirectoryGroup("/repo/docs", "docs", 2)),
            assistantCardWorkspaceDirectoryGroups(prose, emptySet(), "/repo"),
        )
    }

    @Test fun workspaceDirectoriesIgnoreNonProseAndNonAssistantLinks() {
        val links = "[one](src/a.ts) [two](src/b.ts)"
        val blocks = listOf("thinking", "tool_call", "toolCall", "artifact", "render").map { RemoteContent(it, links) }
        val messages = listOf(
            ChatMessage("a", "assistant", blocks, 1),
            ChatMessage("u", "user", listOf(RemoteContent("text", links)), 2),
            ChatMessage("t", "tool", listOf(RemoteContent("text", links)), 3),
        )
        assertTrue(assistantCardWorkspaceDirectoryGroups(messages, emptySet(), "/repo").isEmpty())
    }

    @Test fun boundedProseCardsKeepStableRowsWhenHistoryIsPrepended() {
        fun text(index: Int) = ChatMessage("m$index", "assistant", listOf(RemoteContent("text", "message $index")), 1)
        val messages = (0 until 13).map(::text)
        val first = chatViewportItems(buildChatListItems(messages))
        val turns = first.filterIsInstance<ChatListItem.AssistantTurn>()
        assertEquals(listOf(4, 4, 4, 1), turns.map { it.messages.size })
        assertEquals(messages, turns.flatMap { it.messages })
        assertTrue(turns.all { it.copyMessages == it.messages })
        val prefixed = listOf(text(-2), text(-1)) + messages
        val next = chatViewportItems(buildChatListItems(prefixed, previous = first), first)
        assertEquals(listOf("m-2") + first.map { it.key }, next.map { it.key })
        assertEquals(prefixed, next.filterIsInstance<ChatListItem.AssistantTurn>().flatMap { it.messages })
        assertEquals(1, chatListItemIndexByMessageId(next)["m0"])
        assertEquals(4, chatListItemIndexByMessageId(next)["m12"])
    }

    @Test
    fun `normal conversation text stays visible while thinking and tools start collapsed`() {
        assertEquals(ContentPresentation.MESSAGE, contentPresentation("assistant", "text"))
        assertEquals(ContentPresentation.THINKING, contentPresentation("assistant", "thinking"))
        assertEquals(ContentPresentation.TOOL, contentPresentation("assistant", "tool_call"))
        assertEquals(ContentPresentation.TOOL, contentPresentation("tool", "text"))

        assertFalse(contentPresentation("assistant", "text").startsCollapsed)
        assertTrue(contentPresentation("assistant", "thinking").startsCollapsed)
        assertTrue(contentPresentation("assistant", "tool_call").startsCollapsed)
    }

    @Test
    fun `collapsed activity summary is one compact readable line`() {
        val summary = compactActivitySummary(
            """
                first line
                second    line
                third line with additional detail
            """.trimIndent(),
            maxCharacters = 28,
        )

        assertEquals("first line second line…", summary)
        assertFalse(summary.contains('\n'))
    }

    @Test
    fun `tool results are merged into their matching tool call instead of rendered twice`() {
        val assistant = ChatMessage(
            messageId = "assistant-1",
            role = "assistant",
            content = listOf(RemoteContent(type = "tool_call", toolCallId = "call-1", toolName = "read")),
            timestamp = 1,
        )
        val toolResult = ChatMessage(
            messageId = "tool-1",
            role = "tool",
            content = listOf(RemoteContent(type = "text", text = "file contents")),
            timestamp = 2,
            toolCallId = "call-1",
            toolName = "read",
        )

        val presentation = buildConversationPresentation(listOf(assistant, toolResult))

        assertEquals(listOf(assistant), presentation.messages)
        assertEquals(toolResult, presentation.toolResults["call-1"])
    }

    @Test
    fun `empty placeholders are not rendered and duplicate IDs keep one stable row`() {
        val placeholder = ChatMessage("assistant-live", "assistant", emptyList(), 2)
        val first = ChatMessage("message-1", "user", listOf(RemoteContent("text", "before")), 1)
        val updated = first.copy(content = listOf(RemoteContent("text", "after")))

        val presentation = buildConversationPresentation(listOf(placeholder, first, updated))

        assertEquals(listOf(updated), presentation.messages)

        val toolCall = ChatMessage(
            messageId = "assistant-1",
            role = "assistant",
            content = listOf(RemoteContent(type = "tool_call", toolCallId = "call-1", toolName = "read")),
            timestamp = 1,
        )
        val emptyResult = ChatMessage("tool-1", "tool", emptyList(), 2, toolCallId = "call-1")

        val toolPresentation = buildConversationPresentation(listOf(toolCall, emptyResult))

        assertEquals(listOf(toolCall), toolPresentation.messages)
        assertTrue(toolPresentation.toolResults.isEmpty())
    }

    @Test
    fun `a live tool call carrying only streamed arguments is still renderable`() {
        // Before the runtime finalizes the message the tool_call block has no id, name or parsed
        // arguments — only the accumulated argument text. It must not be filtered out, or the whole
        // live answer disappears for as long as the tool call streams.
        val live = ChatMessage(
            messageId = "assistant-live",
            role = "assistant",
            content = listOf(
                RemoteContent(type = "text", text = "let me check"),
                RemoteContent(type = "tool_call", text = "{\"path\":\"a.txt\"}"),
            ),
            timestamp = 1,
        )

        val presentation = buildConversationPresentation(listOf(live))

        assertEquals(listOf(live), presentation.messages)
    }

    @Test
    fun `only in-flight tool activities without a represented message are pinned`() {
        val inFlight = ToolActivity("call-live", "bash", "updated", detail = "running")
        val finished = ToolActivity("call-done", "bash", "finished", detail = "done")
        val representedLive = ToolActivity("call-shown", "read", "updated")
        val representedFinished = ToolActivity("call-shown-done", "read", "finished")

        val orphans = orphanToolActivities(
            listOf(inFlight, finished, representedLive, representedFinished),
            representedToolIds = setOf("call-shown", "call-shown-done"),
        )

        assertEquals(listOf(inFlight), orphans)
        assertEquals(
            emptyList<ToolActivity>(),
            orphanToolActivities(
                listOf(ToolActivity("stale-call", "bash", "finished", detail = "result")),
                representedToolIds = emptySet(),
            ),
        )
    }

    @Test
    fun `delivery choices are transient and only visible while running`() {
        assertFalse(deliveryChoicesVisible(requested = false, runtimeStatus = "running"))
        assertFalse(deliveryChoicesVisible(requested = true, runtimeStatus = "idle"))
        assertTrue(deliveryChoicesVisible(requested = true, runtimeStatus = "running"))
        assertFalse(deliveryChoicesVisible(requested = false, runtimeStatus = "running"))
    }

    @Test
    fun `composer button aborts only while working with an empty input`() {
        assertEquals(ComposerAction.Send, composerAction(isWorking = false, input = ""))
        assertEquals(ComposerAction.Send, composerAction(isWorking = false, input = "hello"))
        assertEquals(ComposerAction.Abort, composerAction(isWorking = true, input = ""))
        assertEquals(ComposerAction.Abort, composerAction(isWorking = true, input = "   "))
        assertEquals(ComposerAction.Send, composerAction(isWorking = true, input = "hello"))
        assertEquals(ComposerAction.Send, composerAction(isWorking = true, input = "", hasAttachments = true))
        assertEquals(ComposerAction.Send, composerAction(isWorking = true, input = "   ", hasAttachments = true))
    }

    @Test
    fun `pending status hides only when accepted send is submissionConfirmed`() {
        assertFalse(shouldShowPendingStatus(state = null, submissionConfirmed = false))
        assertTrue(shouldShowPendingStatus(state = PendingSendState.Sending, submissionConfirmed = false))
        assertTrue(shouldShowPendingStatus(state = PendingSendState.Accepted, submissionConfirmed = false))
        assertFalse(shouldShowPendingStatus(state = PendingSendState.Accepted, submissionConfirmed = true))
        assertTrue(shouldShowPendingStatus(state = PendingSendState.Queued, submissionConfirmed = true))
    }

    @Test
    fun `slash input can only submit after choosing the published menu item`() {
        val commands = listOf(
            RuntimeSlashCommand("reload", "Reload resources", "builtin"),
            RuntimeSlashCommand(
                "model",
                "Select model",
                "builtin",
                RuntimeSlashCommandArgument("select", required = true),
            ),
        )

        assertFalse(canSubmitInput("", commands, selectedSlashCommandName = null, hasAttachments = false))
        assertTrue(canSubmitInput("", commands, selectedSlashCommandName = null, hasAttachments = true))
        assertTrue(canSubmitInput("   ", commands, selectedSlashCommandName = null, hasAttachments = true))
        assertFalse(canSubmitInput("/reload", commands, selectedSlashCommandName = null))
        assertTrue(canSubmitInput("/reload", commands, selectedSlashCommandName = "reload"))
        assertFalse(canSubmitInput("/reload unexpected", commands, selectedSlashCommandName = "reload"))
        assertFalse(canSubmitInput("/model", commands, selectedSlashCommandName = "model"))
        assertTrue(canSubmitInput("/model openai/gpt-5", commands, selectedSlashCommandName = "model"))
        assertTrue(canSubmitInput("ordinary message", commands, selectedSlashCommandName = null))
    }

    @Test
    fun `select argument chosen from the menu is submittable`() {
        // 二级菜单选完拼成 "/model <value>"——按钮必须立刻可点（required 已满足）。
        val commands = listOf(
            RuntimeSlashCommand(
                "model",
                "Select the model",
                "builtin",
                RuntimeSlashCommandArgument(
                    kind = "select",
                    required = true,
                    options = listOf(
                        RuntimeSlashCommandOption("gpt-5.5", "GPT-5.5", "Frontier model"),
                        RuntimeSlashCommandOption("gpt-5.4", "gpt-5.4"),
                    ),
                ),
            ),
            RuntimeSlashCommand(
                "thinking",
                "Set reasoning effort",
                "builtin",
                RuntimeSlashCommandArgument(
                    kind = "select",
                    required = true,
                    options = listOf(RuntimeSlashCommandOption("low", "low"), RuntimeSlashCommandOption("high", "high")),
                ),
            ),
        )

        assertTrue(canSubmitInput("/model gpt-5.5", commands, selectedSlashCommandName = "model"))
        assertTrue(canSubmitInput("/thinking high", commands, selectedSlashCommandName = "thinking"))
        // 没选之前不能提交（required 未满足）。
        assertFalse(canSubmitInput("/model", commands, selectedSlashCommandName = "model"))
    }

    @Test
    fun `builtin command badge follows the backend`() {
        // builtin 在 Pi 与 Codex 下都出现，但徽标文案必须区分，免得 Codex 会话显示 "Pi"。
        assertEquals("Pi", slashSourceText("builtin", isCodex = false))
        assertEquals("Codex", slashSourceText("builtin", isCodex = true))
        assertEquals("Pi", slashSourceText("builtin"))
        assertEquals("扩展", slashSourceText("extension", isCodex = true))
        assertEquals("Skill", slashSourceText("skill", isCodex = true))
    }

    @Test
    fun `codex runtime is recognized by its explicit agent kind`() {
        val base = RuntimeSummary(runtimeId = "opaque-route", name = "Agent", cwd = "D:/repo", status = "idle", agentKind = "codex")
        assertTrue(base.isCodex)
        assertTrue(base.copy(runtimeId = "unrelated").isCodex)
        assertFalse(base.copy(runtimeId = "codex:thread", agentKind = "pi").isCodex)
        assertFalse(base.copy(agentKind = null).isCodex)
    }

    @Test
    fun `editing a selected slash command name invalidates the menu selection`() {
        assertTrue(matchesSelectedSlashCommand("/compact focus on tests", "compact"))
        assertFalse(matchesSelectedSlashCommand("/reload", "compact"))
        assertFalse(matchesSelectedSlashCommand("ordinary message", "compact"))
    }

    @Test
    fun `consecutive assistant messages merge into one turn while user messages stand alone`() {
        val user1 = ChatMessage("u1", "user", listOf(RemoteContent("text", "帮我看看日志")), 1)
        val assistantText = ChatMessage("a1", "assistant", listOf(RemoteContent("text", "正文")), 2)
        val assistantTool = ChatMessage("a2", "assistant", listOf(RemoteContent("text", "工具输出")), 3)
        val user2 = ChatMessage("u2", "user", listOf(RemoteContent("text", "继续")), 4)
        val assistantTail = ChatMessage("a3", "assistant", listOf(RemoteContent("text", "收尾")), 5)

        val items = buildChatListItems(listOf(user1, assistantText, assistantTool, user2, assistantTail))

        assertEquals(
            listOf(
                ChatListItem.UserMessage(user1),
                ChatListItem.AssistantTurn(listOf(assistantText, assistantTool)),
                ChatListItem.UserMessage(user2),
                ChatListItem.AssistantTurn(listOf(assistantTail)),
            ),
            items,
        )
        assertEquals("u1", items[0].key)
        assertEquals("a1", items[1].key)
    }

    @Test
    fun `coalesces assistant and tool steps within one turn regardless of native turn timing anchors`() {
        val firstAssistant = ChatMessage("a1", "assistant", listOf(RemoteContent("text", "第一轮")), 1)
        val toolResult = ChatMessage("t1", "tool", listOf(RemoteContent("text", "工具结果")), 2)
        val secondAssistant = ChatMessage("a2", "assistant", listOf(RemoteContent("text", "第二轮")), 3)

        val items = buildChatListItems(
            listOf(firstAssistant, toolResult, secondAssistant),
            turnIdsByMessageId = mapOf("a1" to "turn-1", "a2" to "turn-2"),
        )

        assertEquals(
            listOf(
                ChatListItem.AssistantTurn(listOf(firstAssistant, toolResult, secondAssistant)),
            ),
            items,
        )
    }

    @Test
    fun `tool role messages join the surrounding assistant turn`() {
        val assistant = ChatMessage("a1", "assistant", listOf(RemoteContent("text", "正文")), 1)
        val tool = ChatMessage("t1", "tool", listOf(RemoteContent("text", "无结果的工具输出")), 2)

        val items = buildChatListItems(listOf(assistant, tool))

        assertEquals(listOf(ChatListItem.AssistantTurn(listOf(assistant, tool))), items)
    }

    @Test
    fun `every message resolves to its containing turn row for scroll anchoring`() {
        val user1 = ChatMessage("u1", "user", listOf(RemoteContent("text", "第一条")), 1)
        val assistantA = ChatMessage("a1", "assistant", listOf(RemoteContent("text", "一")), 2)
        val assistantB = ChatMessage("a2", "assistant", listOf(RemoteContent("text", "二")), 3)
        val user2 = ChatMessage("u2", "user", listOf(RemoteContent("text", "第二条")), 4)

        val items = buildChatListItems(listOf(user1, assistantA, assistantB, user2))
        val indexById = chatListItemIndexByMessageId(items)

        assertEquals(0, indexById["u1"])
        assertEquals(1, indexById["a1"])
        assertEquals(1, indexById["a2"])
        assertEquals(2, indexById["u2"])
    }

    @Test
    fun `one assistant card times every turn it merges and stays live while any turn runs`() {
        // 一张卡片会合并多轮 Pi 轮次（一轮 = 一次 LLM 调用 + 它发起的工具）。只取第一条计时会把
        // 「第一个工具刚跑完」的几秒钉在卡片上，真机上表现为「耗时一直停在几秒、不再进行」——
        // 这张卡片的时长必须覆盖它合并的全部轮次。
        val finished = groupTurnTiming(
            listOf(
                TurnTiming("turn-1", startedAt = 1_000, durationMs = 3_000, messageId = "a1"),
                TurnTiming("turn-2", startedAt = 4_000, durationMs = 30_000, messageId = "a2"),
            ),
        )
        assertEquals(1_000L, finished?.startedAt)
        assertEquals(33_000L, finished?.durationMs)

        val live = groupTurnTiming(
            listOf(
                TurnTiming("turn-1", startedAt = 1_000, durationMs = 3_000, messageId = "a1"),
                TurnTiming("turn-2", startedAt = 4_000, durationMs = null, messageId = "a2"),
            ),
        )
        assertEquals(1_000L, live?.startedAt)
        assertNull(live?.durationMs)

        assertNull(groupTurnTiming(emptyList()))
    }

    @Test
    fun `blank prose mixed with tool calls hides ghost card and folds completion anchors onto prose turn`() {
        val blankAndTool = ChatMessage(
            messageId = "ghost-tool",
            role = "assistant",
            content = listOf(
                RemoteContent(type = "text", text = " \n\t "),
                RemoteContent(type = "thinking", text = "   "),
                RemoteContent(type = "tool_call", toolCallId = "call-ghost", toolName = "bash"),
            ),
            timestamp = 1,
        )
        val blankToolPresentation = buildConversationPresentation(listOf(blankAndTool), showToolOutput = false)
        assertTrue(buildChatListItems(blankToolPresentation.messages, showToolOutput = false).isEmpty())
        assertFalse(hasVisibleNonToolMessages(listOf(blankAndTool)))

        // With showToolOutput = true, the tool card still renders with zero regression.
        val shownItems = buildChatListItems(buildConversationPresentation(listOf(blankAndTool), showToolOutput = true).messages, showToolOutput = true)
        assertEquals(1, shownItems.size)
        assertEquals(1, assistantCardContent((shownItems.single() as ChatListItem.AssistantTurn).messages).tools.size)

        // When a subsequent message in the same turn contains real prose, leading blank+tool and
        // leading blank blocks inside the prose message never produce a blank card or point cardKey
        // at the blank block; turn timing and file-change anchors fold cleanly onto the prose turn.
        val proseAfterBlank = ChatMessage(
            messageId = "real-prose",
            role = "assistant",
            content = listOf(
                RemoteContent(type = "text", text = "  \n "),
                RemoteContent(type = "tool_call", toolCallId = "call-mid", toolName = "read"),
                RemoteContent(type = "text", text = "真正的回复正文"),
            ),
            timestamp = 2,
        )
        val trailingBlankAndTool = ChatMessage(
            messageId = "tail-blank-tool",
            role = "assistant",
            content = listOf(
                RemoteContent(type = "text", text = "\n"),
                RemoteContent(type = "tool_call", toolCallId = "call-tail", toolName = "edit"),
            ),
            timestamp = 3,
        )
        val user = ChatMessage("u1", "user", listOf(RemoteContent("text", "执行任务")), 0)
        val fullTurn = listOf(user, blankAndTool, proseAfterBlank, trailingBlankAndTool)
        val hiddenPres = buildConversationPresentation(fullTurn, showToolOutput = false)
        val hiddenItems = buildChatListItems(hiddenPres.messages, showToolOutput = false)
        assertEquals(2, hiddenItems.size)
        val turnCard = hiddenItems[1] as ChatListItem.AssistantTurn
        assertEquals("real-prose:card:2", turnCard.key)
        assertEquals(listOf("真正的回复正文"), turnCard.messages.flatMap { it.content }.mapNotNull { it.text })
        assertEquals(setOf("ghost-tool", "real-prose", "tail-blank-tool"), turnCard.completedMessageIds)

        val timings = mapOf(
            "t-lead" to TurnTiming("t-lead", startedAt = 100L, durationMs = 50L, messageId = "ghost-tool"),
            "t-tail" to TurnTiming("t-tail", startedAt = 150L, durationMs = 200L, messageId = "tail-blank-tool"),
        )
        val messageTimings = timings.values.filter { it.messageId != null }.associateBy { requireNotNull(it.messageId) }
        val mergedTiming = groupTurnTiming(turnCard.completedMessageIds.mapNotNull { messageTimings[it] })
        assertEquals(100L, mergedTiming?.startedAt)
        assertEquals(250L, mergedTiming?.durationMs)

        val changeSummary = TurnChangeSummary(
            projectionVersion = 1,
            agent = ToolAgent("host", "codex", "s"),
            reviewTurnId = "t-tail",
            changeSetId = "cs-1",
            sourceTurnIds = listOf("t-lead", "t-tail"),
            manifestVersion = 1L,
            anchorEntryId = "tail-blank-tool",
            startedAt = 100L,
            finishedAt = 350L,
            state = "completed",
            outcome = "completed",
            coverage = "complete",
            attribution = "exact",
            reasons = emptyList(),
            fileCount = 1L,
            addedFiles = 0L,
            modifiedFiles = 1L,
            deletedFiles = 0L,
            additions = 4L,
            deletions = 1L,
            preview = emptyList(),
            revision = 1L,
        )
        val changeWorker = TurnChangePresentationWorker()
        val changeProj = kotlinx.coroutines.runBlocking {
            changeWorker.resolve(
                TurnChangePresentationRequest(
                    TurnChangePresentationIdentity("rt", "s", 0),
                    hiddenItems,
                    mapOf("ghost-tool" to "t-lead", "tail-blank-tool" to "t-tail"),
                    mapOf("cs-1" to changeSummary),
                ),
            )
        }
        assertEquals(listOf(changeSummary), changeProj.summariesByRow[turnCard.key])
    }

    @Test
    fun `pure tool turn after a new user question stays hidden without leaking timing or change anchors to previous turn`() {
        val u1 = ChatMessage("u1", "user", listOf(RemoteContent("text", "第一问")), 1)
        val a1 = ChatMessage("a1", "assistant", listOf(RemoteContent("text", "第一答")), 2)
        val u2 = ChatMessage("u2", "user", listOf(RemoteContent("text", "第二问（仅触发工具）")), 3)
        val a2 = ChatMessage(
            messageId = "a2",
            role = "assistant",
            content = listOf(
                RemoteContent(type = "text", text = "  \n"),
                RemoteContent(type = "tool_call", toolCallId = "call-a2", toolName = "bash"),
            ),
            timestamp = 4,
        )
        val u3 = ChatMessage("u3", "user", listOf(RemoteContent("text", "第三问")), 5)
        val a3 = ChatMessage("a3", "assistant", listOf(RemoteContent("text", "第三答")), 6)

        val presTwoTurns = buildConversationPresentation(listOf(u1, a1, u2, a2), showToolOutput = false)
        val itemsTwoTurns = buildChatListItems(presTwoTurns.messages, showToolOutput = false)
        assertEquals(3, itemsTwoTurns.size)
        val firstTurn = itemsTwoTurns[1] as ChatListItem.AssistantTurn
        assertEquals(setOf("a1"), firstTurn.completedMessageIds)
        assertFalse("a2" in firstTurn.completedMessageIds)

        val changeA2 = TurnChangeSummary(
            projectionVersion = 1,
            agent = ToolAgent("host", "codex", "s"),
            reviewTurnId = "turn-2",
            changeSetId = "cs-a2",
            sourceTurnIds = listOf("turn-2"),
            manifestVersion = 1L,
            anchorEntryId = "a2",
            startedAt = 400L,
            finishedAt = 500L,
            state = "completed",
            outcome = "completed",
            coverage = "complete",
            attribution = "exact",
            reasons = emptyList(),
            fileCount = 1L,
            addedFiles = 0L,
            modifiedFiles = 1L,
            deletedFiles = 0L,
            additions = 2L,
            deletions = 0L,
            preview = emptyList(),
            revision = 1L,
        )
        val changeWorker = TurnChangePresentationWorker()
        val changeProj = kotlinx.coroutines.runBlocking {
            changeWorker.resolve(
                TurnChangePresentationRequest(
                    TurnChangePresentationIdentity("rt", "s", 0),
                    itemsTwoTurns,
                    mapOf("a1" to "turn-1", "a2" to "turn-2"),
                    mapOf("cs-a2" to changeA2),
                ),
            )
        }
        assertTrue(changeProj.summariesByRow[firstTurn.key].isNullOrEmpty())

        // Also ensure a2 does not leak forward across u3 onto a3 either!
        val presThreeTurns = buildConversationPresentation(listOf(u1, a1, u2, a2, u3, a3), showToolOutput = false)
        val itemsThreeTurns = buildChatListItems(presThreeTurns.messages, showToolOutput = false)
        val thirdTurn = itemsThreeTurns.last() as ChatListItem.AssistantTurn
        assertEquals(setOf("a3"), thirdTurn.completedMessageIds)
    }

    @Test
    fun `split agy desktop reply continuation stays in the same assistant card past prose limit`() {
        val messages = listOf(
            ChatMessage("agy-desktop-msg:s10:a:0", "assistant", listOf(RemoteContent("text", "进度 1")), 1),
            ChatMessage("agy-desktop-msg:s20:a:0", "assistant", listOf(RemoteContent("text", "进度 2")), 2),
            ChatMessage("agy-desktop-msg:s30:a:0", "assistant", listOf(RemoteContent("text", "进度 3")), 3),
            ChatMessage("agy-desktop-msg:s40:a:0", "assistant", listOf(RemoteContent("text", "新 Host（")), 4),
            ChatMessage("agy-desktop-msg:s40:a:1", "assistant", listOf(RemoteContent("text", "PID 41492），Relay 连接正常。")), 4),
        )
        val items = buildChatListItems(messages)
        assertEquals(1, items.size)
        val turn = items.single() as ChatListItem.AssistantTurn
        assertEquals(
            listOf(
                "agy-desktop-msg:s10:a:0",
                "agy-desktop-msg:s20:a:0",
                "agy-desktop-msg:s30:a:0",
                "agy-desktop-msg:s40:a:0",
                "agy-desktop-msg:s40:a:1",
            ),
            turn.messages.map(ChatMessage::messageId),
        )
    }
}

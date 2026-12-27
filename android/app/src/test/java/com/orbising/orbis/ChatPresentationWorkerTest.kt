package com.orbising.orbis

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ChatPresentationWorkerTest {
    // PW04: a hidden, cancelled, or already completed trace cannot claim the moving ink.
    @Test fun `only a live visible tool claims the well`() = runBlocking {
        val worker = ChatPresentationWorker()
        val id = ChatPresentationIdentity("h", "r", "s", 1)
        suspend fun observed(phase: String, visible: Boolean = true): Boolean {
            val tools = mapOf("call" to ToolActivity("call", "read", phase))
            return worker.resolve(ChatPresentationRequest(id, emptyList(), emptyMap(), tools,
                emptyMap(), showToolOutput = visible)).hasVisibleToolWork
        }
        assertTrue(observed("running"))
        assertFalse(observed("running", false))
        assertFalse(observed("cancelled"))
        assertFalse(observed("finished"))
    }

    // Streaming admission runs during composition. A deep collection comparison here
    // would put transcript work back on Main even though resolve itself uses Default.
    @Test fun `admission never compares or hashes message collections`() {
        val messages = object : List<ChatMessage> by emptyList() {
            override fun equals(other: Any?): Boolean = error("message equality on admission")
            override fun hashCode(): Int = error("message hash on admission")
        }
        val identity = ChatPresentationIdentity("h", "r", "s", 1)
        fun request(input: List<ChatMessage> = messages, owner: ChatPresentationIdentity = identity) =
            ChatPresentationRequest(owner, input, emptyMap(), emptyMap(), emptyMap())
        assertEquals(request(), request())
        assertEquals(request().hashCode(), request().hashCode())
        assertNotEquals(request(), request(emptyList()))
        assertNotEquals(request(), request(owner = identity.copy(branch = 2)))
    }

    // Revision/length shortcuts must not hide rewrites; arrival identity follows message
    // membership while body edits and branch changes still publish their current content.
    @Test fun `same length rewrite and branch change retain accurate row membership`() = runBlocking {
        val worker = ChatPresentationWorker()
        val identity = ChatPresentationIdentity("h", "r", "s", 1)
        val message = ChatMessage("answer", "assistant", listOf(RemoteContent("text", "before")), 1)
        fun request(body: ChatMessage, owner: ChatPresentationIdentity = identity) =
            ChatPresentationRequest(owner, listOf(body), emptyMap(), emptyMap(), emptyMap())
        val first = worker.resolve(request(message))
        val changed = message.copy(content = listOf(RemoteContent("text", "after!")))
        val second = worker.resolve(request(changed))
        assertEquals("after!", second.presentation.messages.single().content.single().text)
        assertEquals(first.arrivalRows, second.arrivalRows)
        assertNotSame(first, second)
        val other = worker.resolve(request(changed, identity.copy(branch = 2)))
        assertEquals(2, other.identity.branch)
        assertEquals(second.arrivalRows, other.arrivalRows)
    }

    @Test fun `switching between loaded conversations resolves non-empty items synchronously on frame zero`() = runBlocking {
        val worker = ChatPresentationWorker()
        val botA = ChatPresentationIdentity("h", "orbis-bot", "sess-a", 0)
        val botB = ChatPresentationIdentity("h", "orbis-bot:reviewer", "sess-b", 0)
        val msgsA = listOf(ChatMessage("m-a1", "assistant", listOf(RemoteContent("text", "你好，我是主总管")), 10))
        val msgsB = listOf(ChatMessage("m-b1", "assistant", listOf(RemoteContent("text", "你好，我是审校专员")), 20))
        val reqA = ChatPresentationRequest(botA, msgsA, emptyMap(), emptyMap(), emptyMap())
        val reqB = ChatPresentationRequest(botB, msgsB, emptyMap(), emptyMap(), emptyMap())

        val frame0A = worker.peekOrResolveImmediate(reqA)
        assertEquals(1, frame0A.items.size)
        val frame0B = worker.peekOrResolveImmediate(reqB)
        assertEquals(1, frame0B.items.size)

        val switchBackA = worker.peekOrResolveImmediate(reqA)
        assertSame(frame0A, switchBackA)
        assertEquals(1, switchBackA.items.size)
    }
}

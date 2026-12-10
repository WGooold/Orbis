package com.orbising.orbis

import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ExternalImportStoreTest {
    @get:Rule val temporary = TemporaryFolder()
    private fun source(name: String, bytes: String) = ImportSource(name) { ByteArrayInputStream(bytes.toByteArray()) }

    // A second selection cannot duplicate or relocate a committed batch, even across reopen.
    @Test fun assignmentKeepsOneOwnerAndCanBeExplicitlyReturned() {
        val root = temporary.newFolder()
        val store = ExternalImportStore(root)
        val batch = store.save("caption", listOf(source("report.pdf", "contents")))
        val target = ExternalImportTarget("host-a", "pair-a", "same-session", "/work")
        val other = target.copy(hostId = "host-b", pairingKey = "pair-b")
        val destination = ExternalImportDestination(target, "Computer A", "Report")
        val assigned = store.assign(batch.id, destination)
        val reopened = ExternalImportStore(root)
        assertEquals(destination, assigned.destination)
        assertEquals(listOf(assigned), reopened.list())
        assertEquals(assigned, reopened.assign(batch.id, destination))
        assertEquals(ImportProblem.ALREADY_ASSIGNED, assertThrows(ImportRejected::class.java) {
            reopened.assign(batch.id, destination.copy(target = other))
        }.problem)
        assertEquals(ImportProblem.TARGET_UNAVAILABLE, assertThrows(ImportRejected::class.java) {
            reopened.unassign(batch.id, other)
        }.problem)
        assertEquals(batch, reopened.unassign(batch.id, target))
        assertEquals("contents", File(root, "ready-${batch.id}/file-0").readText())
    }

    // OI-08: only a Session-confirmed receipt hands a batch over; ambiguous or failed sends must stay recoverable.
    @Test fun onlyAcceptedBatchesLeaveTheInbox() {
        val root = temporary.newFolder()
        val store = ExternalImportStore(root)
        val target = ExternalImportTarget("host-a", "pair-a", "session-a", "/work")
        val receipts = ExternalImportReceipt.entries
        val batches = receipts.map { receipt ->
            val batch = store.save("body $receipt", emptyList())
            store.assign(batch.id, ExternalImportDestination(target, "Computer A", "Session A"))
            store.beginDelivery(batch.id, target, ExternalImportAttempt("attempt-$receipt", "runtime-a", ExternalImportReceipt.PENDING))
            store.recordDelivery(batch.id, "attempt-$receipt", receipt)
            receipt to batch.id
        }
        val untouched = store.save("not assigned", emptyList())
        val removed = store.removeAccepted()
        assertEquals(listOf(batches.single { it.first == ExternalImportReceipt.ACCEPTED }.second), removed.map { it.id })
        val remaining = ExternalImportStore(root).list().map { it.id }.toSet()
        assertEquals(batches.filter { it.first != ExternalImportReceipt.ACCEPTED }.map { it.second }.toSet() + untouched.id, remaining)
        assertFalse(File(root, "ready-${removed.single().id}").exists())
    }

    // OI-08 / ADR-0107: Bot mode leads with Orbis Bot; Classic mode leads with recent then open chat.
    @Test fun pickerOrderLeadsWithBotInBotModeOrRecentThenOpenChat() {
        fun choice(host: String, session: String, current: Boolean = false, isBotMain: Boolean = false) = ExternalImportChoice(
            ExternalImportDestination(ExternalImportTarget(host, "pair-$host", session, "/work"), host, session),
            "pi", false, current, isBotMain)
        val choices = listOf(
            choice("a", "s1"),
            choice("a", "s-bot", isBotMain = true),
            choice("a", "s2", current = true),
            choice("b", "s1"),
            choice("b", "s3"),
        )
        val recent = choices[4].destination.target
        val orderedClassic = orderImportChoices(choices, recent, preferBot = false)
        assertEquals(listOf(listOf("b/s3", "b/s1"), listOf("a/s2", "a/s1", "a/s-bot")),
            orderedClassic.map { group -> group.map { "${it.destination.target.hostId}/${it.destination.target.sessionId}" } })
        val orderedBot = orderImportChoices(choices, recent, preferBot = true)
        assertEquals(listOf(listOf("a/s-bot", "a/s2", "a/s1"), listOf("b/s3", "b/s1")),
            orderedBot.map { group -> group.map { "${it.destination.target.hostId}/${it.destination.target.sessionId}" } })
    }

    @Test fun requiresLiveUnambiguousSessionAndBindsThePairing() {
        val runtime = RuntimeSummary("r1", "Agent", "/project", "idle", "s1")
        val current = RemoteState(hostId = "h1", connection = RelayConnection.ONLINE, e2eReady = true,
            homeDirectoryReceived = true, runtimes = mapOf(runtime.runtimeId to runtime))
        assertEquals(listOf(runtime), current.externalImportRuntimes())
        assertTrue(current.copy(homeDirectoryReceived = false).externalImportRuntimes().isEmpty())
        assertTrue(current.copy(e2eReady = false).externalImportRuntimes().isEmpty())
        // A policy snapshot can precede the updated runtime projection.
        val retiring = current.copy(agentEnablementRevision = 1, agentEnablementRows = listOf(AgentEnablementRow("pi", "Pi", false)))
        assertTrue(retiring.externalImportRuntimes().isEmpty())
        assertEquals(listOf(runtime), retiring.copy(agentEnablementRevision = 2,
            agentEnablementRows = listOf(AgentEnablementRow("pi", "Pi", true))).externalImportRuntimes())
        assertTrue(current.copy(runtimes = current.runtimes + ("r2" to runtime.copy(runtimeId = "r2")))
            .externalImportRuntimes().isEmpty())
        assertTrue(current.copy(sessions = mapOf("s1" to SessionCatalogEntry("s1", archived = true)))
            .externalImportRuntimes().isEmpty())
        val pairing = HostPairing("h1", "Computer A", "pub", "root", relayUrl = "wss://example.test",
            deviceId = "device", credential = "first")
        val key = externalImportPairingKey(pairing)
        assertEquals(key, externalImportPairingKey(pairing.copy(hostName = "Renamed")))
        assertNotEquals(key, externalImportPairingKey(pairing.copy(credential = "replacement")))
    }

    // Source bytes and mixed text survive permission loss/process re-open, not just a recorded URI.
    @Test fun publishesOwnCopyAndDeletesByBatchId() {
        val root = temporary.newFolder()
        val store = ExternalImportStore(root)
        val body = "备注\nhttps://example.test/file"
        val batch = store.save(body, listOf(source("../dir/报价单.xlsx", "first"), source("坏\\lab\u202e.pdf", "second")))
        val reopened = ExternalImportStore(root)
        assertEquals(listOf(batch), reopened.list())
        assertEquals(body, batch.text)
        assertEquals(listOf(ImportedFile("报价单.xlsx", 5), ImportedFile("lab.pdf", 6)), batch.files)
        assertEquals("first", File(root, "ready-${batch.id}/file-0").readText())
        assertEquals("second", File(root, "ready-${batch.id}/file-1").readText())
        reopened.delete("../ready-${batch.id}")
        assertEquals(listOf(batch), reopened.list())
        reopened.delete(batch.id)
        assertTrue(reopened.list().isEmpty())
        assertTrue(root.list().orEmpty().isEmpty())
    }

    // A late failed read must not publish the earlier members or leave their private bytes behind.
    @Test fun failedBatchIsNotPublishedAndItsStagingIsRemoved() {
        val root = temporary.newFolder()
        val store = ExternalImportStore(root)
        assertThrows(IOException::class.java) {
            store.save(null, listOf(source("one", "data"), ImportSource("two") { throw IOException() }))
        }
        assertTrue(store.list().isEmpty())
        assertTrue(root.list().orEmpty().isEmpty())
    }

    @Test fun actualBytesCountTowardBatchAndInboxLimits() {
        val root = temporary.newFolder()
        val store = ExternalImportStore(root, batchBytes = 8, inboxBytes = 11)
        val batch = store.save("é", listOf(source("x", "abcd")))
        val full = assertThrows(ImportRejected::class.java) { store.save(null, listOf(source("y", "123456"))) }
        assertEquals(ImportProblem.FULL, full.problem)
        assertEquals(listOf(batch), store.list())
        store.delete(batch.id)
        val limited = assertThrows(ImportRejected::class.java) {
            store.save(null, listOf(source("x", "12345"), source("x", "1234")))
        }
        assertEquals(ImportProblem.LIMIT, limited.problem)
        assertEquals(ImportProblem.LIMIT,
            assertThrows(ImportRejected::class.java) { store.save("界".repeat(100_000), emptyList()) }.problem)
        assertTrue(store.list().isEmpty())
    }

    @Test fun stagingAfterInterruptionIsNotAnItemAndGetsCleanedOnSave() {
        val root = temporary.newFolder()
        File(root, "stage-crashed").mkdir()
        File(root, "stage-crashed/file-0").writeText("partial")
        val store = ExternalImportStore(root)
        assertTrue(store.list().isEmpty())
        repeat(16) { store.save("note $it", emptyList()) }
        assertFalse(File(root, "stage-crashed").exists())
        assertEquals(16, store.list().size)
        assertEquals(ImportProblem.FULL,
            assertThrows(ImportRejected::class.java) { store.save("note 17", emptyList()) }.problem)
    }
}

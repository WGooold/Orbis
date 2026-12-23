// Orbis 测试用途（场景与判定见本文件断言）：
// - Claude 后台子任务（S26、S17、S20、V05、V12、V16、V18、M03、M06、M10、M20）
import Foundation
import Testing
@testable import OrbisCore

@Suite("Android aligned Agent model") @MainActor
struct AgentStateTests {
    @MainActor private final class Harness {
        let state = AgentState()
        var sent: [[String: Any]] = []
        var runtime: RuntimeSummary
        var projection: AgentProjection?
        init(agentKind: String = "pi") {
            runtime = RuntimeSummary(runtimeId: "runtime", name: "Agent", cwd: "/repo", status: "idle", sessionId: "session", agentKind: agentKind)
            state.send = { [weak self] in self?.sent.append($0); return true }
            state.didProject = { [weak self] _, _, domains in
                guard let self, let projected = AgentProjection.make(runtime: self.runtime, hostId: "host", domains: domains,
                    commands: self.projection?.commands ?? [], interactions: self.projection?.interactions ?? [], queuedMessages: self.projection?.queuedMessages ?? []) else { return false }
                self.runtime = projected.runtime; self.projection = projected; return true
            }
            connect()
            // Parser / projection fixtures explicitly own all domains they exercise.
            state.setInterest(runtime: runtime, owner: "parser-fixture", domains: Set(AgentState.domainNames))
        }
        func connect(_ ready: Bool = true, host: String = "host") {
            state.setConnection(HostPairing(hostId: host, hostName: host, hostPub: "pub", pskRoot: "root",
                relay: RelayCredential(relayUrl: "wss://example.test", deviceId: "device", credential: "credential"), lan: []), connected: ready)
        }
        var request: [String: Any] { sent.last ?? [:] }
        func receive(_ domains: [[String: Any]], epoch: String = "epoch", unchanged: [String] = [], request: [String: Any]? = nil) {
            let read = request ?? self.request
            var payload: [String: Any] = ["type": "agent.state.snapshot", "scope": "agent", "requestId": read["requestId"]!,
                "runtimeId": read["runtimeId"] ?? "runtime", "sessionId": read["sessionId"] ?? "session", "agentKind": read["agentKind"] ?? "pi", "modelEpoch": epoch,
                "domains": domains, "missing": [], "truncated": false, "unchanged": unchanged]
            payload["stateFormat"] = read["stateFormat"]
            state.consume(payload)
        }
    }
    private func domain(_ name: String, _ value: Any, revision: Int = 1, complete: Bool = true, availability: String = "ready") -> [String: Any] {
        ["domain": name, "modelEpoch": "epoch", "revision": revision, "availability": availability,
         "completeness": complete ? "complete" : "partial", "checkedAt": 100,
         "source": ["producer": "host", "sourceId": "host", "sourceEpoch": "native", "sourceRevision": revision], "value": value]
    }
    private func question(_ id: String = "question") -> [String: Any] {
        ["requestId": id, "extensionId": "extension", "kind": "select", "title": "Choose", "expiresAt": 9999999999999,
         "options": [["value": "yes", "label": "Yes"]]]
    }

    @Test func botControlsFollowChatLeaseAndClearOnEngineReset() {
        let h = Harness()
        for id in ["orbis-bot", "orbis-bot:reviewer"] {
            h.runtime = RuntimeSummary(runtimeId: id, name: "Bot", cwd: "/bot", status: "idle", sessionId: id, agentKind: "pi")
            let lease = h.state.retainInterest(runtime: h.runtime, domains: AgentState.chatDomains)!
            #expect(h.request["runtimeId"] as? String == id && h.request["sessionId"] as? String == id)
            #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains.union(AgentState.chatDomains))
            h.receive([domain("model", ["provider": "agy", "id": "neon", "thinkingLevel": "high"]),
                       domain("permissions", ["management": ["summary": "Ask", "details": "Detail", "tone": "restricted", "settings": []] as [String: Any]])])
            #expect(h.runtime.permissionManagement?.summary == "Ask")
            #expect(h.runtime.thinkingLevel == "high")
            h.receive([domain("model", NSNull(), revision: 2), domain("permissions", NSNull(), revision: 2)])
            #expect(h.runtime.permissionManagement == nil && h.runtime.model == nil && h.runtime.thinkingLevel == nil)
            h.state.releaseInterest(lease, currentRuntime: h.runtime)
            #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
        }
    }

    // FT-G03: verify the actual request lifecycle, not just the domain set helper.
    @Test func viewInterestsShrinkImmediatelyAndOldReadsCannotRestoreThem() {
        let h = Harness()
        h.state.setInterest(runtime: h.runtime, owner: "parser-fixture", domains: [])
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
        #expect(!AgentState.homeDomains.contains("records"))
        h.state.setInterest(runtime: h.runtime, owner: "chat", domains: AgentState.chatDomains)
        let chatRead = h.request
        #expect(Set(chatRead["domains"] as? [String] ?? []) == AgentState.homeDomains.union(AgentState.chatDomains))
        h.receive([domain("model", ["provider": "p", "id": "cached"])])
        h.state.setInterest(runtime: h.runtime, owner: "inspector", domains: ["records"])
        h.state.setInterest(runtime: h.runtime, owner: "chat", domains: [])
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains.union(["records"]))
        #expect(!h.state.owns("model", runtimeId: "runtime"))
        #expect((h.request["known"] as? [[String: Any]])?.contains { $0["domain"] as? String == "model" } == false)
        h.receive([domain("model", ["provider": "p", "id": "stale"], revision: 2)], request: chatRead)
        #expect(h.runtime.model?.id == "cached")
        h.state.setInterest(runtime: h.runtime, owner: "inspector", domains: [])
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
        h.state.setInterest(runtime: h.runtime, owner: "chat", domains: AgentState.chatDomains)
        #expect((h.request["known"] as? [[String: Any]])?.contains { $0["domain"] as? String == "model" } == true)
    }

    // IOS-CHAT-05: mounted pages own independent leases. Releasing one page, or
    // delivering its cleanup twice, cannot unsubscribe another page or legacy owner.
    @Test func overlappingPageLeasesReleaseOnlyTheirOwnDomains() throws {
        let h = Harness()
        h.state.setInterest(runtime: h.runtime, owner: "parser-fixture", domains: [])
        h.state.setInterest(runtime: h.runtime, owner: "inspector", domains: ["records"])
        let first = try #require(h.state.retainInterest(runtime: h.runtime, domains: AgentState.chatDomains))
        let second = try #require(h.state.retainInterest(runtime: h.runtime, domains: AgentState.chatDomains))
        #expect(first != second)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains.union(AgentState.chatDomains).union(["records"]))
        let count = h.sent.count
        h.state.releaseInterest(first, currentRuntime: h.runtime)
        h.state.releaseInterest(first, currentRuntime: h.runtime)
        #expect(h.sent.count == count, "The second page still owns all chat domains")
        h.state.releaseInterest(second, currentRuntime: h.runtime)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains.union(["records"]))
        let released = h.sent.count
        h.state.releaseInterest(second, currentRuntime: h.runtime)
        #expect(h.sent.count == released)
        h.state.setInterest(runtime: h.runtime, owner: "inspector", domains: [])
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
    }

    // A runtime can learn its kind or be reused by a new session while old page
    // cleanup is queued. Neither event may restore the old session's subscription.
    @Test func pageLeaseCleanupUsesTheCanonicalSessionAndLearnedKind() throws {
        let h = Harness()
        h.state.setInterest(runtime: h.runtime, owner: "parser-fixture", domains: [])
        h.runtime.agentKind = nil
        let old = try #require(h.state.retainInterest(runtime: h.runtime, domains: ["model"]))
        let untyped = h.request, count = h.sent.count
        h.runtime.agentKind = "pi"
        let overlapping = try #require(h.state.retainInterest(runtime: h.runtime, domains: ["model"]))
        h.state.releaseInterest(old, currentRuntime: h.runtime)
        #expect(h.sent.count == count, "Learning kind preserves a compatible live read")
        h.state.releaseInterest(overlapping, currentRuntime: h.runtime)
        #expect(h.request["agentKind"] as? String == "pi")
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)

        let retired = try #require(h.state.retainInterest(runtime: h.runtime, domains: ["model"]))
        h.runtime.sessionId = "replacement-session"
        let current = try #require(h.state.retainInterest(runtime: h.runtime, domains: ["context"]))
        let replacementRead = h.request, replacementCount = h.sent.count
        #expect(replacementRead["sessionId"] as? String == "replacement-session")
        #expect(Set(replacementRead["domains"] as? [String] ?? []) == AgentState.homeDomains.union(["context"]))
        h.state.releaseInterest(retired, currentRuntime: h.runtime)
        h.state.releaseInterest(retired, currentRuntime: h.runtime)
        #expect(h.sent.count == replacementCount)
        h.receive([domain("model", ["provider": "p", "id": "obsolete"])], request: untyped)
        #expect(h.runtime.model == nil)
        #expect(h.request["requestId"] as? String == replacementRead["requestId"] as? String)
        h.state.releaseInterest(current, currentRuntime: h.runtime)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
        #expect(h.request["sessionId"] as? String == "replacement-session")
    }

    // A mounted lease survives a reconnect to its own Host, but cannot be used
    // against another AgentState or a replacement Host generation.
    @Test func pageLeasesSurviveOwnReconnectAndRejectForeignOrRetiredOwners() throws {
        let h = Harness(), other = Harness()
        h.state.setInterest(runtime: h.runtime, owner: "parser-fixture", domains: [])
        other.state.setInterest(runtime: other.runtime, owner: "parser-fixture", domains: [])
        let lease = try #require(h.state.retainInterest(runtime: h.runtime, domains: AgentState.chatDomains))
        let foreign = try #require(other.state.retainInterest(runtime: other.runtime, domains: ["records"]))
        let count = h.sent.count
        h.state.releaseInterest(foreign, currentRuntime: h.runtime)
        #expect(h.sent.count == count)
        h.connect(false)
        h.connect()
        h.state.subscribe(runtime: h.runtime)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains.union(AgentState.chatDomains))
        h.connect(host: "replacement-host")
        h.state.subscribe(runtime: h.runtime)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
        let current = try #require(h.state.retainInterest(runtime: h.runtime, domains: ["context"]))
        let replacementCount = h.sent.count
        h.state.releaseInterest(lease, currentRuntime: h.runtime)
        #expect(h.sent.count == replacementCount)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains.union(["context"]))
        h.state.releaseInterest(current, currentRuntime: h.runtime)
        other.state.releaseInterest(foreign, currentRuntime: other.runtime)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
        #expect(Set(other.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
    }

    // IOS-CHAT-05: dropping source facts must not dispose mounted page ownership.
    // Resubscription reuses only same-session leases; exact cleanup stays idempotent.
    @Test func removingAgentFactsKeepsMountedLeasesUntilTheirOwnCleanup() throws {
        let h = Harness()
        h.state.setInterest(runtime: h.runtime, owner: "parser-fixture", domains: [])
        let lease = try #require(h.state.retainInterest(runtime: h.runtime, domains: ["model"]))
        let beforeRemove = h.sent.count
        h.state.remove(runtimeId: h.runtime.runtimeId)
        #expect(h.sent.count == beforeRemove, "Invalidating facts does not start a subscription")
        #expect(h.state.snapshots.isEmpty)
        h.state.subscribe(runtime: h.runtime)
        #expect(h.sent.count == beforeRemove + 1)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains.union(["model"]))
        h.state.releaseInterest(lease, currentRuntime: h.runtime)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
        let released = h.sent.count
        h.state.releaseInterest(lease, currentRuntime: h.runtime)
        #expect(h.sent.count == released)

        let retired = try #require(h.state.retainInterest(runtime: h.runtime, domains: ["model"]))
        let beforeReplacement = h.sent.count
        h.state.remove(runtimeId: h.runtime.runtimeId)
        #expect(h.sent.count == beforeReplacement)
        h.runtime.sessionId = "replacement-session"
        h.state.subscribe(runtime: h.runtime)
        #expect(h.request["sessionId"] as? String == "replacement-session")
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
        let replacement = h.sent.count
        h.state.releaseInterest(retired, currentRuntime: h.runtime)
        h.state.releaseInterest(retired, currentRuntime: h.runtime)
        #expect(h.sent.count == replacement)
        #expect(Set(h.request["domains"] as? [String] ?? []) == AgentState.homeDomains)
    }

    // FT-G04: an old strict Host rejects the format by the original request ID;
    // retry only this read without the extension and never reuse format versions.
    @Test func compactIdentityAndStrictOldHostFallbackKeepIndependentVersions() {
        let h = Harness()
        h.receive([domain("identity", ["runtimeId": "runtime", "sessionId": "session", "name": "Static", "cwd": "/repo", "hostId": "host"])])
        #expect(h.runtime.name == "Static")
        #expect(h.runtime.status == "idle")
        let old = h.request
        h.state.consume(["type": "protocol.error", "code": "invalid_request", "requestId": old["requestId"]!])
        #expect(h.request["stateFormat"] as? String == "compact-v1")
        h.state.consume(["type": "protocol.error", "code": "invalid_request", "requestId": h.request["requestId"]!])
        #expect(h.request["stateFormat"] == nil)
        #expect((h.request["known"] as? [[String: Any]])?.isEmpty == true)
        h.receive([domain("identity", ["runtimeId": "runtime", "sessionId": "session", "name": "Legacy", "cwd": "/repo", "status": "idle"])])
        #expect(h.runtime.name == "Legacy")
        h.receive([domain("identity", ["runtimeId": "runtime", "sessionId": "session", "name": "Stale", "cwd": "/repo"])], request: old)
        #expect(h.runtime.name == "Legacy")
    }

    // FT-G06: patch only an exact baseline, retain committed UI on a gap and
    // recover with a fresh read; no partial domain from the rejected batch applies.
    @Test func collectionDeltasApplyAtomicallyAndRecoverMissingBaselines() {
        let h = Harness()
        h.receive([domain("interactions", ["question": question()])])
        var row = domain("interactions", NSNull(), revision: 2)
        row["delta"] = ["baseRevision": 1, "operations": [["op": "remove", "path": ["question"]]]]
        h.receive([row])
        #expect(h.projection?.interactions.isEmpty == true)
        let sent = h.sent.count
        row["revision"] = 4
        row["delta"] = ["baseRevision": 3, "operations": [["op": "set", "path": ["question"], "value": question()]]]
        h.receive([domain("model", ["provider": "p", "id": "must-not-apply"]), row])
        #expect(h.sent.count == sent + 1)
        #expect(h.runtime.model == nil)
        #expect(h.projection?.interactions.isEmpty == true)
        #expect((h.request["known"] as? [[String: Any]])?.isEmpty == true)
        h.receive([domain("interactions", ["question": question()], revision: 4)])
        #expect(h.projection?.interactions.count == 1)
    }

    @Test func taskInventoryIsProjectedIndependentlyAndUnknownKeepsTheLastTasks() {
        let h = Harness()
        let task: [String: Any] = ["id": "child", "title": "任务", "kind": "Explore", "status": "running"]
        h.receive([domain("execution", ["phase": "idle", "tasks": ["availability": "ready", "items": [task], "truncated": false]])])
        #expect(h.runtime.status == "idle")
        #expect(h.runtime.presentationTitle == "1 个子代理运行中")
        h.receive([domain("execution", ["phase": "idle", "tasks": ["availability": "unknown", "items": [], "truncated": false]], revision: 2)])
        #expect(h.runtime.backgroundTasks?.items.first?.id == "child")
        #expect(h.runtime.backgroundTasks?.availability == "unknown")
        h.receive([domain("execution", ["phase": "idle", "tasks": ["availability": "ready", "items": [], "truncated": false]], revision: 3)])
        #expect(h.runtime.presentationTitle == "空闲")
        #expect(h.runtime.backgroundTasks?.items.isEmpty == true)
        h.receive([domain("execution", ["phase": "idle"], revision: 4)])
        #expect(h.runtime.presentationTitle == "空闲")
        h.receive([domain("execution", NSNull(), revision: 5, availability: "unknown")])
        #expect(h.runtime.status == "unknown")
        #expect(h.runtime.backgroundTasks?.availability == "unknown")
    }

    // S33 / SC52: partial generic tasks must update rows, not replace them with an old snapshot.
    @Test func partialTasksUpdateKnownRowsAndRetainUnseenTasks() {
        let h = Harness()
        let child = ["id": "child", "title": "检查", "kind": "agent", "status": "running"]
        let retained = ["id": "retained", "title": "已有任务", "kind": "agent", "status": "running"]
        h.receive([domain("execution", ["phase": "idle", "tasks": ["availability": "ready", "items": [child, retained], "truncated": false]])])
        let completed = ["id": "child", "title": "检查完成", "kind": "agent", "status": "completed"]
        let next = ["id": "new", "parentId": "child", "title": "等待检查", "kind": "agent", "status": "waiting"]
        h.receive([domain("execution", ["phase": "idle", "tasks": ["availability": "unknown", "items": [completed, next], "truncated": true]], revision: 2)])
        #expect(h.runtime.status == "idle")
        #expect(h.runtime.backgroundTasks?.items.map(\.id) == ["child", "retained", "new"])
        #expect(h.runtime.backgroundTasks?.items.first?.status == "completed")
        #expect(h.runtime.backgroundTasks?.items.first?.title == "检查完成")
        #expect(h.runtime.backgroundTasks?.items.last?.status == "waiting")
        #expect(h.runtime.backgroundTasks?.items.last?.parentId == "child")
        #expect(h.runtime.backgroundTasks?.panelTitle == "子代理 3 项，清单不完整")
        #expect(h.runtime.backgroundTasks?.allowsQuit == false)
        h.receive([domain("execution", NSNull(), revision: 3, availability: "unknown")])
        #expect(h.runtime.backgroundTasks?.truncated == false)
        #expect(h.runtime.backgroundTasks?.inventoryNotice == "状态待核对，显示最后已知信息")
    }

    @Test func claudeLocalWaitYieldsToApprovalsAndClearsOnResume() {
        let h = Harness(agentKind: "claude")
        h.receive([domain("execution", ["phase": "waiting_local_interaction", "waitingFor": []])])
        #expect(h.runtime.claudeLocalWait(hasRequests: false))
        #expect(h.runtime.claudeLocalWaitMessage == "等待电脑端处理，请检查 Claude Code 终端")
        h.receive([domain("permissions", [
            "sandbox": "unknown",
            "approvalPolicy": "auto",
            "management": [
                "summary": "自动模式",
                "details": "由分类器批准或拒绝权限请求",
                "tone": "restricted",
                "settings": [[
                    "id": "mode",
                    "label": "权限模式",
                    "currentValue": "auto",
                    "options": [["value": "auto", "label": "自动模式"]],
                ]],
            ],
        ])])
        #expect(h.runtime.permissionManagement?.summary == "自动模式")
        #expect(h.runtime.claudeLocalWaitMessage == "自动模式需在电脑终端确认，按 Shift+Tab 可切回手机审批")
        #expect(!h.runtime.claudeLocalWait(hasRequests: true))
        h.receive([domain("execution", ["phase": "running"], revision: 2)])
        #expect(!h.runtime.claudeLocalWait(hasRequests: false))
        h.receive([domain("execution", ["phase": "idle"], revision: 3)])
        #expect(!h.runtime.claudeLocalWait(hasRequests: false))
    }

    @Test func compactionActivityDrivesPresentationWithoutChangingExecutionPhase() {
        let h = Harness()
        h.receive([domain("execution", ["phase": "idle", "compaction": ["phase": "running"]])])
        #expect(h.runtime.status == "idle")
        #expect(runtimeStatusTitle(h.runtime.presentationStatus) == "压缩中")
        h.receive([domain("execution", ["phase": "running", "compaction": ["phase": "running"]], revision: 2)])
        #expect(h.runtime.status == "running")
        #expect(h.runtime.presentationStatus == "compacting")
        h.receive([domain("execution", ["phase": "waiting_local_interaction", "compaction": ["phase": "running"]], revision: 3)])
        #expect(h.runtime.presentationStatus == "waiting_local_interaction")
        h.receive([domain("execution", ["phase": "running", "compaction": ["phase": "idle"]], revision: 4)])
        #expect(h.runtime.presentationStatus == "running")
        h.receive([domain("execution", ["phase": "idle", "compaction": ["phase": "failed"]], revision: 5)])
        #expect(h.runtime.compactionPhase == "failed")
        #expect(h.runtime.presentationStatus == "idle")
        h.receive([domain("execution", ["phase": "running", "compaction": ["phase": "running"]], revision: 6)])
        h.receive([domain("execution", ["phase": "idle", "compaction": "unavailable"], revision: 7)])
        #expect(h.runtime.compactionPhase == nil)
        #expect(h.runtime.presentationStatus == "idle")
        h.receive([domain("execution", ["phase": "running", "compaction": ["phase": "running"]], revision: 8)])
        h.receive([domain("execution", NSNull(), revision: 9, availability: "unknown")])
        #expect(h.runtime.compactionPhase == nil)
        #expect(h.runtime.presentationStatus == "unknown")
    }

    // Cross-Agent: local waiting does not imply a remote prompt or depend on the brand.
    @Test(arguments: ["pi", "claude", "codex", "codexDesktop", "dsh", "dshDesktop", "kimiCode", "kimiCodeDesktop", "opencode", "openclaw", "hermes"])
    func localWaitingUsesTheSharedLabelWithoutRemoteRequests(kind: String) {
        let h = Harness(agentKind: kind)
        h.receive([domain("execution", ["phase": "waiting_local_interaction"]),
                   domain("interactions", [String: Any]())])
        #expect(h.projection?.interactions.isEmpty == true)
        #expect(h.runtime.presentationStatus == "waiting_local_interaction")
        #expect(h.runtime.presentationTitle == L10n.tr("等待交互"))
    }

    @Test func independentDomainsRestoreStatusModelContextAndOpaqueCapabilities() throws {
        let h = Harness()
        h.receive([domain("execution", ["phase": "waiting_local_interaction"])])
        h.receive([domain("model", ["provider": "p", "id": "m", "thinkingLevel": "high"]),
                   domain("context", ["tokens": 100, "contextWindow": 1000, "percent": 10]),
                   domain("permissions", ["management": ["summary": "Host policy", "details": "Opaque", "tone": "restricted", "settings": []]]),
                   domain("capabilities", ["model": ["name": "model", "source": "builtin", "argument": ["kind": "select", "required": true,
                        "options": [["value": "opaque", "label": "Choice"]]]]])])
        #expect(h.runtime.status == "waiting_local_interaction")
        #expect(h.runtime.model?.id == "m")
        #expect(h.runtime.thinkingLevel == "high")
        #expect(h.runtime.contextUsage?.percent == 10)
        #expect(h.runtime.permissionManagement?.summary == "Host policy")
        #expect(h.projection?.commands.first?.argument?.options?.first?.value == "opaque")
        let count = h.sent.count; h.state.subscribe(runtime: h.runtime)
        #expect(h.sent.count == count)
    }

    @Test func staleVersionsMalformedBatchesAndWrongSubscriptionsCannotMutateFacts() {
        let h = Harness()
        h.receive([domain("execution", ["phase": "running"], revision: 3)])
        h.receive([domain("execution", ["phase": "idle"], revision: 2)])
        h.receive([domain("execution", ["phase": "idle"], revision: 3)])
        #expect(h.runtime.status == "running")
        h.receive([domain("execution", ["phase": "idle"], revision: 4), domain("model", ["id": "invalid"])])
        #expect(h.runtime.status == "running")
        #expect(h.state.snapshots["runtime"]?.domains["execution"]?.revision == 3)
        #expect(h.state.snapshots["runtime"]?.error != nil)
        h.receive([domain("execution", ["phase": "idle"], revision: 5)], request: ["requestId": "old"])
        #expect(h.runtime.status == "running")
        h.state.remove(runtimeId: "runtime")
        h.receive([domain("execution", ["phase": "idle"], revision: 5)])
        #expect(h.state.snapshots.isEmpty)
    }

    @Test func partialInventoriesMergeWhileCompleteHostProjectionsRemove() {
        let h = Harness()
        h.receive([domain("interactions", ["question": question()])])
        #expect(h.projection?.interactions.first?.runtimeId == "runtime")
        h.receive([domain("interactions", [:], revision: 2, complete: false)])
        #expect(h.projection?.interactions.count == 1)
        var full = domain("interactions", [:], revision: 3, complete: false); full["projectionComplete"] = true
        h.receive([full])
        #expect(h.projection?.interactions.isEmpty == true)
        h.receive([domain("interactions", ["question": question()], revision: 1)])
        #expect(h.projection?.interactions.isEmpty == true)
    }

    @Test func queueStateAndExplicitNullsAreRestoredWithoutGuessing() {
        let h = Harness()
        h.receive([domain("delivery", ["queue": ["queueId": "queue", "text": "hello", "delivery": "steer", "state": "accepted"]]),
            domain("model", ["provider": "p", "id": "m"])])
        #expect(h.projection?.queuedMessages.first?.state == "accepted")
        h.receive([domain("delivery", ["queue": ["queueId": "queue", "text": "hello", "delivery": "steer", "state": "delivered"]], revision: 2),
            domain("model", NSNull(), revision: 2)])
        #expect(h.projection?.queuedMessages.isEmpty == true)
        #expect(h.runtime.model == nil)
    }

    @Test func reconnectReprojectsUnchangedBaselineAndHostSwitchIsolatesVersions() throws {
        let h = Harness()
        h.receive([domain("execution", ["phase": "running"])])
        let old = h.request
        h.connect(false); h.connect(); h.state.subscribe(runtime: h.runtime)
        #expect((h.request["known"] as? [[String: Any]])?.first?["domain"] as? String == "execution")
        h.runtime.status = "unknown"
        h.receive([], unchanged: ["execution"])
        #expect(h.runtime.status == "running")
        h.receive([domain("execution", ["phase": "idle"], revision: 2)], request: old)
        #expect(h.runtime.status == "running")
        h.connect(host: "other-host")
        #expect(h.state.snapshots.isEmpty)
    }

    @Test func authenticatedReadyReplacesModelEpochWithoutAPathDisconnect() {
        let h = Harness()
        h.receive([domain("execution", ["phase": "running"])])
        let old = h.request
        #expect(h.state.beginEpoch("new-epoch"))
        h.state.subscribe(runtime: h.runtime)
        #expect((h.request["known"] as? [[String: Any]])?.isEmpty == true)
        var fresh = domain("execution", ["phase": "idle"]); fresh["modelEpoch"] = "new-epoch"
        h.receive([fresh], epoch: "new-epoch")
        #expect(h.runtime.status == "idle")
        h.receive([domain("execution", ["phase": "running"], revision: 100)], request: old)
        #expect(h.runtime.status == "idle")
        #expect(!h.state.beginEpoch("epoch"))
    }

    // Future controls may use shapes this client cannot decode; only their display identity crosses the projection.
    @Test func futureInteractionKindsProjectReadOnlyWithoutBlockingSiblingFacts() throws {
        let h = Harness()
        var link = question("future-link")
        link["kind"] = "external-action"; link["externalUrl"] = "https://example.test/action"
        link["description"] = "Unrecognized details"; link["submitted"] = true
        var wizard = question("future-wizard")
        wizard["kind"] = "wizard"; wizard["options"] = ["nested": ["next", "finish"]]
        h.receive([domain("interactions", ["question": question(), "future-link": link, "future-wizard": wizard]),
                   domain("execution", ["phase": "running"])])

        #expect(h.runtime.status == "running")
        #expect(h.state.snapshots["runtime"]?.error == nil)
        let requests = try #require(h.projection?.interactions)
        let supported = try #require(requests.first { $0.requestId == "question" })
        #expect(supported.acceptsResponse(["kind": "select", "value": "yes"]))
        #expect(requests.count == 3)
        for (id, kind) in [("future-link", "external-action"), ("future-wizard", "wizard")] {
            let request = try #require(requests.first { $0.requestId == id })
            let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(request))
            let fields = try #require(encoded as? [String: Any])
            #expect(Set(fields.keys) == InteractionRequest.readOnlyFields)
            #expect(request.runtimeId == "runtime" && request.kind == kind && request.hasDisplayIdentity)
            #expect(!request.validForModel)
            #expect(!request.acceptsResponse(["kind": kind, "value": "yes"]))
            #expect(!request.acceptsResponse(["kind": "select", "value": "yes"]))
            #expect(!request.acceptsResponse(["kind": "cancel"]))
        }
    }

    @Test func interactionShapesAndAnswersAreValidatedWithoutRelyingOnTheView() throws {
        let h = Harness()
        h.receive([domain("interactions", ["question": question()])])
        let request = try #require(h.projection?.interactions.first)
        #expect(request.acceptsResponse(["kind": "select", "value": "yes"]))
        #expect(request.acceptsResponse(["kind": "cancel"]))
        #expect(!request.acceptsResponse(["kind": "select", "value": "unknown"]))
        #expect(!request.acceptsResponse(["kind": "confirm", "value": true]))
        #expect(!request.acceptsResponse(["kind": "select", "value": "yes", "extra": true]))
        var invalid = question(); invalid["options"] = []
        h.receive([domain("execution", ["phase": "running"]), domain("interactions", ["question": invalid], revision: 2)])
        #expect(h.runtime.status == "idle")
        #expect(h.projection?.interactions.first == request)
        #expect(h.state.snapshots["runtime"]?.domains["interactions"]?.revision == 1)
        #expect(h.state.snapshots["runtime"]?.error != nil)
    }

    @Test func questionnairesEnforceKnownValuesSelectionCardinalityAndOptionalText() throws {
        let h = Harness()
        var raw = question(); raw["kind"] = "questionnaire"; raw["options"] = nil
        raw["questions"] = [["id": "one", "question": "Choose", "options": [["value": "yes", "label": "Yes"]],
                             "multiSelect": false, "allowOther": true, "allowNotes": false]]
        h.receive([domain("interactions", ["question": raw])])
        let request = try #require(h.projection?.interactions.first)
        #expect(request.acceptsResponse(["kind": "questionnaire", "answers": [["id": "one", "values": ["yes"]]]]))
        #expect(request.acceptsResponse(["kind": "questionnaire", "answers": [["id": "one", "values": [], "other": "custom"]]]))
        #expect(!request.acceptsResponse(["kind": "questionnaire", "answers": [["id": "one", "values": ["yes"], "other": "custom"]]]))
        #expect(!request.acceptsResponse(["kind": "questionnaire", "answers": [["id": "one", "values": ["yes"], "notes": "not allowed"]]]))
        #expect(!request.acceptsResponse(["kind": "questionnaire", "answers": [["id": "unknown", "values": ["yes"]]]]))
        #expect(!request.acceptsResponse(["kind": "questionnaire", "answers": []]))
    }

    @Test func botForemanIdentityPreservesBotRoleAndProjectsContextAndCompaction() {
        let h = Harness()
        h.receive([
            domain("identity", [
                "runtimeId": "runtime",
                "sessionId": "session",
                "name": "Orbis Bot",
                "cwd": "/tmp/bot",
                "hostId": "host",
                "botRole": "foreman",
            ]),
            domain("execution", [
                "phase": "running",
                "compaction": ["phase": "running"],
            ]),
            domain("context", [
                "tokens": 60_000,
                "contextWindow": 200_000,
                "percent": 30.0,
            ]),
        ])
        #expect(h.runtime.botRole == "foreman")
        #expect(h.runtime.presentationStatus == "compacting")
        #expect(h.runtime.contextUsage?.tokens == 60_000)
        #expect(h.runtime.contextUsage?.contextWindow == 200_000)
        #expect(contextUsagePercent(h.runtime.contextUsage) == 30.0)
    }

    @Test func launchPlaceholdersAndUnknownScopeErrorsPreserveCompactV2Format() {
        let h = Harness(agentKind: "claude")
        let initialCount = h.sent.count
        let placeholder = RuntimeSummary(
            runtimeId: "launch:draft-1",
            name: "Claude Code",
            cwd: "/repo",
            status: "starting",
            sessionId: "launch:draft-1",
            agentKind: "claude"
        )
        _ = h.state.retainInterest(runtime: placeholder, domains: AgentState.chatDomains)
        #expect(h.sent.count == initialCount, "Client-side launch placeholders must not query Host agent state")

        // Even if an unknown/offline runtime error snapshot omits stateFormat (older Host),
        // AgentState must record the error without downgrading preferredFormat from compact-v2.
        let missingReq = h.request
        #expect(missingReq["stateFormat"] as? String == "compact-v2")
        let sentBeforeError = h.sent.count
        h.state.consume([
            "type": "agent.state.snapshot",
            "scope": "agent",
            "requestId": missingReq["requestId"]!,
            "runtimeId": "runtime",
            "sessionId": "session",
            "agentKind": "claude",
            "modelEpoch": NSNull(),
            "domains": [],
            "missing": [],
            "truncated": false,
            "error": "这台电脑没有该会话的状态：它可能不在线，或这个后端还没有接入统一模型。",
        ])
        #expect(h.sent.count == sentBeforeError, "Operational error snapshot must not trigger format downgrade retry")
        #expect(h.state.snapshots["runtime"]?.error?.contains("没有该会话的状态") == true)

        let nextRuntime = RuntimeSummary(runtimeId: "claude:live-2", name: "Claude Code", cwd: "/repo", status: "idle", sessionId: "live-2", agentKind: "claude")
        h.state.subscribe(runtime: nextRuntime)
        #expect(h.request["stateFormat"] as? String == "compact-v2")
    }
}

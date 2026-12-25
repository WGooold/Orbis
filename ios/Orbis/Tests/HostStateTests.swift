import Foundation
import Testing
@testable import OrbisCore

@Suite("Host settings and diagnostic state") @MainActor
struct HostStateTests {
    private final class Sent {
        var values: [[String: Any]] = []
        var accepts = true
        var last: [String: Any] { values.last ?? [:] }
    }
    private func pairing(_ id: String = "host-a", device: String = "device-a") -> HostPairing {
        HostPairing(hostId: id, hostName: id, hostPub: "pub", pskRoot: "root",
                    relay: RelayCredential(relayUrl: "wss://example.test", deviceId: device, credential: "test"), lan: [])
    }
    private func setup() -> (HostState, Sent) {
        let state = HostState(), sent = Sent()
        state.send = { if sent.accepts { sent.values.append($0) }; return sent.accepts }
        state.setConnection(pairing(), connected: true)
        // Parser / projection fixtures explicitly subscribe to the domains under test.
        state.setInterest("parser-fixture", domains: Set(HostState.domainNames))
        return (state, sent)
    }
    private func domain(_ name: String, revision: Int = 1, value: [String: Any] = [:], availability: String = "ready", epoch: String = "model-a") -> [String: Any] {
        ["domain": name, "modelEpoch": epoch, "revision": revision, "availability": availability, "completeness": "complete",
         "source": ["producer": "host", "sourceId": "source", "sourceEpoch": "source-a", "sourceRevision": revision],
         "checkedAt": 100, "value": value, "projectionComplete": true]
    }
    private func snapshot(_ sent: Sent, domains: [[String: Any]], missing: [[String: String]] = [], epoch: String = "model-a") -> [String: Any] {
        ["type": "agent.state.snapshot", "requestId": sent.last["requestId"]!, "scope": "host", "modelEpoch": epoch, "stateFormat": sent.last["stateFormat"] ?? NSNull(),
         "domains": domains, "missing": missing, "truncated": false]
    }
    private func providers(enabled: String = "official", kind: String = "codex", additive: Bool = false) -> [String: Any] {
        ["providers": [["agentKind": kind, "availability": "ready", "current": enabled, "modelProvider": "native-provider", "switching": false,
                        "profiles": ["official", "team"].map { id in ["id": id, "name": id, "enabled": id == enabled,
                            "mode": additive ? "additive" : "exclusive", "globalDefault": additive && id == "official", "subscriptionSupported": !additive && id == "official"] as [String: Any] }]]]
    }
    private func installProviders(_ state: HostState, _ sent: Sent, kind: String = "codex", additive: Bool = false) async {
        await state.consume(snapshot(sent, domains: [domain("providers", value: providers(kind: kind, additive: additive))]))
    }

    // FT-G03: ordinary home refreshes retain a bounded baseline; closing an
    // inspector replaces the subscription and excludes cached diagnostic versions.
    // FT-G06: old Hosts reject the read-only format by request ID; retry only
    // the Host scope and avoid reusing versions from a different representation.
    @Test func deltaFormatFallsBackOnCorrelatedOldHostRejection() async {
        let (state, sent) = setup()
        #expect(sent.last["stateFormat"] as? String == "compact-v2")
        let request = sent.last
        await state.consume(["type": "protocol.error", "code": "invalid_request", "requestId": request["requestId"]!])
        #expect(sent.last["stateFormat"] == nil)
        #expect((sent.last["known"] as? [[String: Any]])?.isEmpty == true)
        await state.consume(snapshot(sent, domains: [domain("identity", value: ["name": "Old Host"])]))
        #expect(state.domains["identity"]?.value["name"].string == "Old Host")
    }

    @Test func activeCatalogScopeRequiresNegotiationAndOnlyRecentSummariesPersist() async throws {
        let (state, sent) = setup()
        #expect(sent.last["includeArchived"] == nil)
        state.supportsCatalogScope = true
        state.refresh(force: true)
        #expect(sent.last["includeArchived"] as? Bool == false)
        let name = UUID().uuidString, preferences = try #require(UserDefaults(suiteName: name))
        defer { preferences.removePersistentDomain(forName: name) }
        let worker = HostLocalIO()
        let rows = (0...1000).map { SessionSummary(sessionId: "s\($0)", cwd: "/repo", firstMessage: String(repeating: "x", count: 4000),
            createdAt: 0, modifiedAt: Int64($0), messageCount: 1) }
        await worker.saveCatalog(rows, key: "test", preferences: preferences)
        let cached = await worker.loadCatalog(key: "test", preferences: preferences)
        #expect(cached.count == 1000 && cached.first?.sessionId == "s1000" && cached.first?.firstMessage?.count == 200)
    }

    @Test func homeInterestDoesNotRetainClosedManagementViews() async {
        let state = HostState(), sent = Sent()
        state.send = { sent.values.append($0); return true }
        state.setConnection(pairing(), connected: true)
        #expect(Set(sent.last["domains"] as? [String] ?? []) == HostState.homeDomains)
        state.setInterest("diagnostics", domains: ["diagnostics", "connections"])
        let previous = sent.last
        #expect(Set(previous["domains"] as? [String] ?? []) == HostState.homeDomains.union(["diagnostics", "connections"]))
        await state.consume(snapshot(sent, domains: [domain("diagnostics", value: ["records": 12])]))
        state.setInterest("diagnostics", domains: [])
        #expect(Set(sent.last["domains"] as? [String] ?? []) == HostState.homeDomains)
        #expect((sent.last["known"] as? [[String: Any]])?.contains { $0["domain"] as? String == "diagnostics" } == false)
        var stale = snapshot(sent, domains: [domain("diagnostics", revision: 2, value: ["records": 999])])
        stale["requestId"] = previous["requestId"]
        await state.consume(stale)
        #expect(state.domains["diagnostics"]?.value["records"].integer == 12)
    }

    // FT-G11-ASYNC-01: query rows must finish the store's asynchronous catalog commit
    // before consume returns; loading/error-only publications do not re-commit rows.
    @Test func catalogQueryWaitsForAsynchronousStorePublication() async throws {
        let (state, sent) = setup()
        state.negotiateCatalogReadFormat()
        await state.consume(["type": "session.catalog.capabilities", "format": "v1", "requestId": sent.last["requestId"]!])
        state.setCatalogVisible(true)
        let request = sent.last
        var committed: [String] = []
        state.didChangeCatalog = { rows, completeKinds, _ in
            await Task.yield()
            #expect(completeKinds.isEmpty)
            committed.append(contentsOf: rows.map(\.sessionId))
        }
        let response: [String: Any] = ["type": "session.catalog.page", "format": "v1", "requestId": request["requestId"]!, "query": request["query"]!,
            "page": ["modelEpoch": "model-a", "revision": 1, "snapshotId": "snapshot", "offset": 0, "totalSessions": 1,
                     "sessions": [session("query-row")], "nextCursor": NSNull(), "complete": true, "truncated": false],
            "directoryCount": 1, "previewsComplete": true, "providers": [], "unknownProvider": false, "providersTruncated": false]
        await state.consume(response)
        #expect(committed == ["query-row"])
        await state.consume(response)
        #expect(committed == ["query-row"])
        state.setConnection(pairing(), connected: false)
    }

    @Test func subscriptionQuotaIsScopedToHostProviderAndRequest() async throws {
        let (state, sent) = setup()
        state.loadProviders("claude")
        await installProviders(state, sent, kind: "claude")
        let provider = try #require(state.providers.first)
        #expect(provider.subscriptionSupported)
        state.querySubscription(provider, expectedHostKey: "stale-host")
        #expect(!state.queryingQuota)
        state.querySubscription(provider, expectedHostKey: state.hostKey!)
        let request = sent.last
        #expect(request["type"] as? String == "provider.subscription")
        #expect(request["id"] as? String == provider.id)
        #expect(state.queryingQuota)
        let payload: [String: Any] = ["checkedAt": 1000, "windows": [
            ["name": "five_hour", "remainingPercent": 82.5, "resetsAt": 2000] as [String: Any],
            ["name": "seven_day", "remainingPercent": NSNull(), "resetsAt": NSNull()] as [String: Any]],
            "pools": [["id": "gemini-pro", "label": "Gemini", "windows": [
                ["name": "five_hour", "remainingPercent": 82.5, "resetsAt": 2000] as [String: Any],
                ["name": "seven_day", "remainingPercent": NSNull(), "resetsAt": NSNull()] as [String: Any]]]]]
        var reply: [String: Any] = ["type": "provider.subscription.result", "requestId": "stale", "kind": "claude", "id": provider.id, "quota": payload]
        await state.consume(reply)
        #expect(state.quota == nil && state.queryingQuota)
        reply["requestId"] = request["requestId"]
        await state.consume(reply)
        #expect(state.quota?.windows.first?.remainingPercent == 82.5)
        #expect(state.quota?.windows.last?.remainingPercent == nil)
        #expect(state.quota?.pools?.first?.label == "Gemini")
        #expect(!state.queryingQuota)
        state.querySubscription(provider, expectedHostKey: state.hostKey!)
        reply["requestId"] = sent.last["requestId"]
        state.setConnection(pairing("host-b"), connected: true)
        await state.consume(reply)
        #expect(state.quota == nil && !state.queryingQuota)
    }

    @Test func quotaFailureCanRetryAndProviderChangesClearResults() async throws {
        let (state, sent) = setup()
        await installProviders(state, sent)
        let provider = try #require(state.providers.first)
        state.querySubscription(provider, expectedHostKey: state.hostKey!)
        await state.consume(["type": "provider.subscription.result", "requestId": sent.last["requestId"]!, "kind": "codex", "id": provider.id, "error": "登录过期"])
        #expect(state.quotaError == "登录过期")
        #expect(state.canChangeProvider)
        state.querySubscription(provider, expectedHostKey: state.hostKey!)
        #expect(state.queryingQuota && state.quotaError == nil)
        let request = sent.last
        await state.consume(["type": "provider.changed", "kind": "codex"])
        await state.consume(["type": "provider.subscription.result", "requestId": request["requestId"]!, "kind": "codex", "id": provider.id, "error": "stale error"])
        #expect(!state.queryingQuota && state.quotaError == nil)
        let malformed = Data("{\"checkedAt\":1,\"windows\":[{\"name\":\"five_hour\",\"remainingPercent\":101},{\"name\":\"seven_day\",\"remainingPercent\":null}]}".utf8)
        #expect(try !JSONDecoder().decode(SubscriptionQuota.self, from: malformed).valid)
    }

    @Test func refreshingQuotaRetainsLastReadingAndOtherAgentCard() async throws {
        let (state, sent) = setup()
        let rows = (providers(kind: "codex")["providers"] as! [[String: Any]]) +
            (providers(kind: "claude")["providers"] as! [[String: Any]])
        await state.consume(snapshot(sent, domains: [domain("providers", value: ["providers": rows])]))
        for kind in ["codex", "claude"] {
            let provider = try #require(state.currentProvider(for: kind))
            state.querySubscription(provider, expectedHostKey: state.hostKey!)
            await state.consume(["type": "provider.subscription.result", "requestId": sent.last["requestId"]!, "kind": kind, "id": provider.id,
                "quota": ["checkedAt": 1000, "windows": [
                    ["name": "five_hour", "remainingPercent": 80, "resetsAt": NSNull()],
                    ["name": "seven_day", "remainingPercent": 40, "resetsAt": NSNull()]]]])
        }
        let codex = try #require(state.currentProvider(for: "codex"))
        state.querySubscription(codex, expectedHostKey: state.hostKey!)
        #expect(state.subscriptionQuota(for: "codex")?.quota?.windows.first?.remainingPercent == 80)
        await state.consume(["type": "provider.subscription.result", "requestId": sent.last["requestId"]!, "kind": "codex", "id": codex.id, "error": "超时"])
        #expect(state.subscriptionQuota(for: "codex")?.error == "超时")
        #expect(state.subscriptionQuota(for: "codex")?.quota?.windows.first?.remainingPercent == 80)
        #expect(state.subscriptionQuota(for: "claude")?.quota?.windows.last?.remainingPercent == 40)
    }

    // QUOTA-FEEDBACK-01: failures stay with the request even when the displayed Agent changes.
    @Test func quotaRejectionWhileBrowsingAnotherAgentKeepsOwnedReadingAndFailure() async throws {
        let (state, sent) = setup()
        let rows = (providers(kind: "codex")["providers"] as! [[String: Any]]) +
            (providers(kind: "claude")["providers"] as! [[String: Any]])
        await state.consume(snapshot(sent, domains: [domain("providers", value: ["providers": rows])]))
        let codex = try #require(state.currentProvider(for: "codex"))
        let key = try #require(state.hostKey)
        state.querySubscription(codex, expectedHostKey: key)
        await state.consume(["type": "provider.subscription.result", "requestId": sent.last["requestId"]!, "kind": "codex", "id": codex.id,
            "quota": ["checkedAt": 1000, "windows": [
                ["name": "five_hour", "remainingPercent": 80, "resetsAt": NSNull()],
                ["name": "seven_day", "remainingPercent": 40, "resetsAt": NSNull()]]]])
        state.querySubscription(codex, expectedHostKey: key)
        let request = sent.last["requestId"]!
        state.loadProviders("claude")
        let error: [String: Any] = ["type": "protocol.error", "requestId": request, "code": "invalid_request", "message": "电脑端不支持配额查询"]
        #expect(await state.consume(error))
        #expect(!state.queryingQuota)
        #expect(state.subscriptionQuota(for: "codex")?.error == "电脑端不支持配额查询")
        #expect(state.subscriptionQuota(for: "codex")?.quota?.windows.first?.remainingPercent == 80)
        #expect(state.subscriptionQuota(for: "claude") == nil)
        #expect(state.providerError == nil)
        #expect(!(await state.consume(error)))
    }

    @Test func disconnectWhileRefreshingKeepsLastReadingAndDoesNotAcceptLateQuota() async throws {
        let (state, sent) = setup()
        await installProviders(state, sent)
        let codex = try #require(state.currentProvider(for: "codex"))
        let key = try #require(state.hostKey)
        state.querySubscription(codex, expectedHostKey: key)
        let data: [String: Any] = ["checkedAt": 1000, "windows": [
            ["name": "five_hour", "remainingPercent": 80, "resetsAt": NSNull()],
            ["name": "seven_day", "remainingPercent": 40, "resetsAt": NSNull()]]]
        await state.consume(["type": "provider.subscription.result", "requestId": sent.last["requestId"]!, "kind": "codex", "id": codex.id, "quota": data])
        state.querySubscription(codex, expectedHostKey: key)
        let pending = sent.last["requestId"]!
        state.setConnection(pairing(), connected: false)
        #expect(!state.queryingQuota)
        #expect(state.subscriptionQuota(for: "codex")?.quota?.windows.first?.remainingPercent == 80)
        #expect(state.subscriptionQuota(for: "codex")?.error == L10n.tr("连接已断开，请重新查询配额"))
        state.setConnection(pairing(), connected: true)
        await state.consume(["type": "provider.subscription.result", "requestId": pending, "kind": "codex", "id": codex.id, "error": "late error"])
        #expect(state.subscriptionQuota(for: "codex")?.error == L10n.tr("连接已断开，请重新查询配额"))
        state.setConnection(pairing("host-b"), connected: true)
        #expect(state.subscriptionQuotas.isEmpty)
    }

    // QUOTA-FEEDBACK-02: only a confirmed configuration change supersedes a pending quota reply.
    @Test func temporaryCatalogGapKeepsQuotaButAConfirmedSwitchInvalidatesIt() async throws {
        let (state, sent) = setup()
        await installProviders(state, sent)
        let subscription = sent.last
        func catalogSnapshot(_ revision: Int, _ value: [String: Any]) -> [String: Any] {
            var update = snapshot(sent, domains: [domain("providers", revision: revision, value: value)])
            update["requestId"] = subscription["requestId"]
            update["stateFormat"] = subscription["stateFormat"]
            return update
        }
        let provider = try #require(state.currentProvider(for: "codex"))
        let key = try #require(state.hostKey)
        state.querySubscription(provider, expectedHostKey: key)
        let quota: [String: Any] = ["checkedAt": 1000, "windows": [
            ["name": "five_hour", "remainingPercent": 80, "resetsAt": NSNull()],
            ["name": "seven_day", "remainingPercent": 40, "resetsAt": NSNull()]]]
        await state.consume(["type": "provider.subscription.result", "requestId": sent.last["requestId"]!, "kind": "codex", "id": provider.id, "quota": quota])
        state.querySubscription(provider, expectedHostKey: key)
        let pending = sent.last["requestId"]!
        await state.consume(catalogSnapshot(2, ["providers": [
            ["agentKind": "codex", "availability": "unknown", "profiles": NSNull()]
        ]]))
        #expect(state.domains["providers"]?.revision == 2)
        await state.consume(["type": "provider.subscription.result", "requestId": pending, "kind": "codex", "id": provider.id, "error": "登录过期"])
        #expect(!state.queryingQuota)
        #expect(state.providerError == nil)
        await state.consume(catalogSnapshot(3, providers()))
        #expect(state.subscriptionQuota(for: "codex")?.error == "登录过期")
        #expect(state.subscriptionQuota(for: "codex")?.quota?.windows.first?.remainingPercent == 80)
        state.querySubscription(provider, expectedHostKey: key)
        let superseded = sent.last["requestId"]!
        await state.consume(catalogSnapshot(4, providers(enabled: "team")))
        #expect(state.domains["providers"]?.revision == 4)
        #expect(!state.queryingQuota)
        #expect(state.subscriptionQuotas["codex"] == nil)
        await state.consume(["type": "provider.subscription.result", "requestId": superseded, "kind": "codex", "id": provider.id, "quota": quota])
        #expect(state.subscriptionQuotas["codex"] == nil)
    }

    @Test func domainsMergeAcrossSplitResponsesAndRefreshRetainsSubscription() async throws {
        let (state, sent) = setup()
        let original = snapshot(sent, domains: [domain("diagnostics", value: ["records": 12])])
        await state.consume(original)
        await installProviders(state, sent)
        #expect(state.domains["diagnostics"]?.value["records"].integer == 12)
        #expect(state.currentProviders["codex"] == "native-provider")
        #expect(!state.providersLoading)
        state.loadProviders("pi")
        #expect(Set(sent.last["domains"] as? [String] ?? []) == Set(HostState.domainNames))
        #expect((sent.last["known"] as? [[String: Any]])?.contains { $0["domain"] as? String == "diagnostics" } == true)
        await state.consume(original) // The previous request is no longer an active subscription.
        #expect(state.providersLoading)
        var response = snapshot(sent, domains: [domain("providers", revision: 2, value: providers(kind: "pi", additive: true))])
        response["unchanged"] = ["diagnostics"]
        await state.consume(response)
        #expect(state.domains["diagnostics"]?.revision == 1)
        #expect(state.providers.count == 2)
    }

    @Test func malformedSnapshotIsAtomicAndSameRevisionCannotChangeFacts() async {
        let (state, sent) = setup()
        await installProviders(state, sent)
        var malformed = domain("diagnostics")
        malformed["checkedAt"] = nil
        await state.consume(snapshot(sent, domains: [domain("providers", revision: 2, value: providers(enabled: "team")), malformed]))
        #expect(state.modelError != nil)
        #expect(state.providers.first(where: \.enabled)?.id == "official")
        await state.consume(snapshot(sent, domains: [domain("providers", value: providers(enabled: "team"))]))
        #expect(state.providers.first(where: \.enabled)?.id == "official")
        await state.consume(snapshot(sent, domains: [domain("providers", revision: 3, value: providers(enabled: "team"))]))
        await state.consume(snapshot(sent, domains: [domain("providers", revision: 2, value: providers())]))
        #expect(state.providers.first(where: \.enabled)?.id == "team")
        await state.consume(snapshot(sent, domains: [domain("providers", revision: 100, value: providers(), epoch: "retired")], epoch: "retired"))
        #expect(state.domains["providers"]?.revision == 3)
    }

    @Test func missingUnknownAndEmptyCatalogHaveDifferentMeaning() async {
        let (state, sent) = setup()
        await installProviders(state, sent)
        #expect(state.canChangeProvider)
        await state.consume(snapshot(sent, domains: [], missing: [["domain": "providers", "reason": "no_state"]]))
        #expect(state.providerCatalogProblem == "电脑尚未报告这个状态领域")
        #expect(!state.canChangeProvider)
        await state.consume(snapshot(sent, domains: [domain("providers", revision: 2, value: providers(), availability: "unknown")]))
        #expect(state.providerCatalogProblem == "电脑尚未核对")
        var empty = providers()
        empty["providers"] = [["agentKind": "codex", "profiles": [], "switching": false]]
        await state.consume(snapshot(sent, domains: [domain("providers", revision: 3, value: empty)]))
        #expect(state.providerCatalogProblem == nil)
        #expect(state.providers.isEmpty)
        #expect(state.currentProviders.isEmpty)
    }

    @Test func providerChangeWaitsForMatchingResultAndAuthoritativeRefresh() async throws {
        let (state, sent) = setup()
        await installProviders(state, sent)
        let team = try #require(state.providers.first { $0.id == "team" })
        let key = try #require(state.hostKey)
        state.changeProvider(team, expectedHostKey: key)
        let operation = sent.last
        #expect(operation["type"] as? String == "provider.switch")
        #expect(operation["enabled"] as? Bool == true)
        #expect(state.changingProvider)
        await state.consume(["type": "provider.result", "requestId": operation["requestId"]!, "kind": "pi"])
        #expect(state.changingProvider)
        // A subscription update may arrive before this device's operation result.
        let subscription = try #require(sent.values.first { $0["type"] as? String == "agent.state.request" })
        let response: [String: Any] = ["type": "agent.state.snapshot", "requestId": subscription["requestId"]!, "scope": "host", "modelEpoch": "model-a", "stateFormat": subscription["stateFormat"] ?? NSNull(),
            "domains": [domain("providers", revision: 2, value: providers(enabled: "team"))], "missing": [], "truncated": false]
        await state.consume(response)
        #expect(state.changingProvider)
        await state.consume(["type": "provider.result", "requestId": operation["requestId"]!, "kind": "codex", "notice": "请重新打开会话"])
        #expect(!state.changingProvider)
        #expect(state.providerNotice == "请重新打开会话")
        #expect(sent.last["type"] as? String == "agent.state.request")
        #expect(state.providersLoading)
    }

    @Test func providerActionsRejectOldHostStaleListAndExclusiveRemoval() async throws {
        let (state, sent) = setup()
        await installProviders(state, sent)
        let team = try #require(state.providers.first { $0.id == "team" })
        let key = try #require(state.hostKey)
        let before = sent.values.count
        state.changeProvider(try #require(state.providers.first { $0.enabled }), expectedHostKey: key)
        #expect(sent.values.count == before)
        state.loadProviders("codex"); await installProviders(state, sent)
        await state.consume(snapshot(sent, domains: [domain("providers", revision: 2, value: providers(enabled: "team"))]))
        state.changeProvider(team, expectedHostKey: key)
        #expect(!state.changingProvider)
        state.setConnection(pairing("host-b"), connected: true)
        state.changeProvider(team, expectedHostKey: key)
        #expect(!state.changingProvider)
        #expect(state.domains.isEmpty)
        await state.consume(snapshot(sent, domains: [domain("providers", value: providers())]))
        #expect(state.providerError != nil)
    }

    @Test func piDefaultRemovalUsesSameGuardAndExplicitDisable() async throws {
        let (state, sent) = setup()
        state.loadProviders("pi"); await installProviders(state, sent, kind: "pi", additive: true)
        let current = try #require(state.providers.first { $0.enabled })
        #expect(current.confirmation.contains("全局默认供应商"))
        state.changeProvider(current, expectedHostKey: try #require(state.hostKey))
        #expect(sent.last["enabled"] as? Bool == false)
        #expect(state.changingProvider)
        state.setConnection(pairing(), connected: false)
        #expect(!state.changingProvider)
        #expect(state.providerError?.contains("确认操作结果") == true)
        #expect(!state.canChangeProvider)
    }

    private func installRemovableProviders(_ state: HostState, _ sent: Sent) async {
        state.loadProviders("pi")
        let profiles: [[String: Any]] = ["official", "team"].map {
            ["id": $0, "name": $0, "enabled": true, "mode": "additive", "globalDefault": $0 == "official"]
        }
        await state.consume(snapshot(sent, domains: [domain("providers", value: ["providers": [
            ["agentKind": "pi", "availability": "ready", "switching": false, "profiles": profiles]
        ]])]))
    }

    @Test func batchRemovalWaitsForEachMatchingReceiptAndKeepsCardsUntilRefresh() async throws {
        let (state, sent) = setup()
        await installRemovableProviders(state, sent)
        let cards = state.providers
        state.removeProviders(cards, expectedHostKey: try #require(state.hostKey))
        let first = sent.last
        #expect(first["id"] as? String == "official")
        #expect(first["enabled"] as? Bool == false)
        await state.consume(["type": "provider.result", "requestId": "stale", "kind": "pi"])
        await state.consume(["type": "provider.result", "requestId": first["requestId"]!, "kind": "codex"])
        #expect(sent.last["requestId"] as? String == first["requestId"] as? String)
        await state.consume(["type": "provider.result", "requestId": first["requestId"]!, "kind": "pi"])
        let second = sent.last
        #expect(second["id"] as? String == "team")
        #expect(second["enabled"] as? Bool == false)
        #expect(state.changingProvider)
        #expect(state.providers == cards)
        await state.consume(["type": "provider.result", "requestId": first["requestId"]!, "kind": "pi"])
        #expect(state.changingProvider)
        await state.consume(["type": "provider.result", "requestId": second["requestId"]!, "kind": "pi", "notice": "已更新"])
        #expect(!state.changingProvider)
        #expect(state.providerNotice == "已移除 2 个供应商。已更新")
        #expect(sent.last["type"] as? String == "agent.state.request")
        #expect(state.providers == cards)
    }

    @Test func batchRemovalStopsOnFailureDisconnectAndStaleSelection() async throws {
        for disconnect in [false, true] {
            let (state, sent) = setup()
            await installRemovableProviders(state, sent)
            state.removeProviders(state.providers, expectedHostKey: try #require(state.hostKey))
            let first = sent.last
            if disconnect { state.setConnection(pairing(), connected: false) }
            else { await state.consume(["type": "provider.result", "requestId": first["requestId"]!, "kind": "pi", "error": "busy"]) }
            await state.consume(["type": "provider.result", "requestId": first["requestId"]!, "kind": "pi"])
            #expect(!state.changingProvider)
            #expect(state.providerError?.contains("批量移除已停止") == true)
            #expect(sent.values.filter { $0["type"] as? String == "provider.switch" }.count == 1)
        }
        let (state, sent) = setup()
        state.loadProviders("pi"); await installProviders(state, sent, kind: "pi", additive: true)
        state.removeProviders(state.providers, expectedHostKey: try #require(state.hostKey))
        #expect(!state.changingProvider) // The disabled provider cannot be removed.
        #expect(sent.values.allSatisfy { $0["type"] as? String != "provider.switch" })
    }

    @Test func diagnosticPagesAreCorrelatedHostScopedAndExposeWindowGaps() async throws {
        let (state, sent) = setup()
        state.readDiagnostics()
        let id = try #require(sent.last["requestId"] as? String)
        func page(_ id: String, host: String = "host-a") -> [String: Any] {
            ["type": "diagnostics.page", "requestId": id, "page": ["records": [
                ["recordId": "r1", "hostId": host, "category": "provider", "severity": "warning", "message": "配置读取失败", "at": 100]
            ], "nextCursor": "next-page", "truncated": true]]
        }
        await state.consume(page("old-request"))
        #expect(state.diagnosticsLoading)
        await state.consume(page(id))
        #expect(!state.diagnosticsLoading)
        #expect(state.diagnosticPage?.truncated == true)
        state.readDiagnostics(cursor: state.diagnosticPage?.nextCursor)
        #expect(sent.last["cursor"] as? String == "next-page")
        await state.consume(page(try #require(sent.last["requestId"] as? String), host: "host-b"))
        #expect(state.diagnosticsError != nil)
        #expect(state.diagnosticPage?.records.first?.hostId == "host-a")
    }

    @Test func failedSendsAndProtocolErrorsLeaveRecoverablePageState() async throws {
        let (state, sent) = setup()
        await installProviders(state, sent)
        sent.accepts = false
        state.changeProvider(try #require(state.providers.last), expectedHostKey: try #require(state.hostKey))
        #expect(!state.changingProvider)
        #expect(state.providerError?.contains("未发送") == true)
        state.readDiagnostics()
        #expect(!state.diagnosticsLoading)
        #expect(state.diagnosticsError != nil)
        sent.accepts = true
        state.readDiagnostics()
        await state.consume(["type": "protocol.error", "requestId": sent.last["requestId"]!, "message": "读取失败"])
        #expect(!state.diagnosticsLoading)
        #expect(state.diagnosticsError == "读取失败")
        state.setConnection(pairing(), connected: false)
    }

    private func session(_ id: String) -> [String: Any] {
        ["sessionId": id, "cwd": "/repo", "createdAt": 1, "modifiedAt": 2, "messageCount": 1, "agentKind": "pi"]
    }
    private func catalog(_ state: HostState, _ sent: Sent, revision: Int = 1, snapshotId: String = "catalog", requestNext: Bool = true) async {
        let request = sent.values.last { $0["type"] as? String == "agent.state.request" }!
        await state.consume(["type": "agent.state.snapshot", "requestId": request["requestId"]!, "scope": "host", "modelEpoch": "model-a", "stateFormat": request["stateFormat"] ?? NSNull(),
            "domains": [domain("catalog", revision: revision, value: ["totalSessions": 2, "sessions": [session("first")],
                "snapshotId": snapshotId, "nextCursor": "cursor-" + snapshotId, "truncated": false,
                "backends": [["kind": "pi", "ready": true, "complete": true, "sessions": 2]]])], "missing": [], "truncated": false])
        // Existing range fixtures explicitly model viewport demand.
        if requestNext { state.setCatalogVisible(true); state.loadNextCatalogPage() }
    }
    private func catalogPage(_ request: [String: Any], snapshot: String = "catalog", revision: Int = 1,
                             offset: Int = 1, sessions: [[String: Any]], cursor: String? = nil) -> [String: Any] {
        ["type": "agent.state.range.page", "requestId": request["requestId"]!, "scope": "host", "domain": "catalog",
         "page": ["modelEpoch": "model-a", "revision": revision, "snapshotId": snapshot, "offset": offset,
                  "totalSessions": 2, "sessions": sessions, "nextCursor": cursor as Any? ?? NSNull(), "complete": true, "truncated": false]]
    }

    // A project may now have zero active threads while other projects keep the first page full.
    @Test func emptyProjectReconcilesOnlyACompleteUnfilteredCodexQueryOnTheSameSnapshot() async throws {
        let (state, sent) = setup()
        await state.consume(snapshot(sent, domains: [domain("catalog", value: ["totalSessions": 2, "sessions": [session("first")],
            "snapshotId": "active", "nextCursor": "more", "truncated": false,
            "backends": [["kind": "codex", "ready": true, "complete": true, "sessions": 1]]])]))
        state.negotiateCatalogReadFormat()
        await state.consume(["type": "session.catalog.capabilities", "format": "v1", "requestId": sent.last["requestId"]!])
        let query = CatalogQuery(agentKind: "codex", directory: catalogDirectoryId("/old"))
        state.setCatalogQuery(query); state.setCatalogVisible(true)
        var covered: CatalogQuery?
        state.didChangeCatalog = { _, _, scope in covered = scope }
        let request = sent.last
        await state.consume(["type": "session.catalog.page", "format": "v1", "requestId": request["requestId"]!, "query": request["query"]!,
            "page": ["modelEpoch": "model-a", "revision": 1, "snapshotId": "active", "offset": 0, "totalSessions": 0,
                     "sessions": [], "nextCursor": NSNull(), "complete": true, "truncated": false] as [String: Any],
            "directoryCount": 0, "previewsComplete": true, "providers": [], "unknownProvider": false, "providersTruncated": false])
        #expect(covered == query)
        let rows = ["old", "other"].map { SessionSummary(sessionId: "codex-history:" + $0, cwd: "/" + $0,
            createdAt: 1, modifiedAt: 2, messageCount: 1, agentKind: "codex") }
        let merged = await SessionCatalogPreparationWorker().merge(current: rows, incoming: [], completeKinds: [],
            retained: Set(rows.map(\.sessionId)), cacheLoaded: true, unifiedCodex: true, completeCodexQuery: covered)
        #expect(merged.sessions.map(\.sessionId) == ["codex-history:other"])
        let result = try #require(state.catalogQuery)
        var pending = result; pending.range.nextCursor = "more"
        #expect(!pending.coversActiveCodex(in: state.catalogRange))
        #expect(!result.coversActiveCodex(in: nil))
        for filtered in [CatalogQuery(text: "x"), CatalogQuery(provider: "current"), CatalogQuery(archived: true)] {
            let partial = CatalogQueryResult(query: filtered, range: result.range, directoryCount: 0, providers: [], unknownProvider: false, providersTruncated: false)
            #expect(!partial.coversActiveCodex(in: state.catalogRange))
        }
    }

    @Test func closedCatalogAndCommittedPageDoNotDownloadTheRemainder() async {
        let (state, sent) = setup()
        await catalog(state, sent, requestNext: false)
        #expect(!sent.values.contains { $0["type"] as? String == "agent.state.range.request" })
        state.setCatalogVisible(true)
        #expect(!sent.values.contains { $0["type"] as? String == "agent.state.range.request" })
        state.loadNextCatalogPage()
        let request = sent.last
        state.setCatalogVisible(false)
        await state.consume(catalogPage(request, sessions: [session("late")]))
        #expect(state.catalogRange?.sessions.map(\.sessionId) == ["first"])
        #expect(sent.values.filter { $0["type"] as? String == "agent.state.range.request" }.count == 1)
    }

    // SC-06: the version read is the same logical request as its single retry;
    // refresh ticks cannot replace its identity or extend its deadline.
    @Test func catalogVersionReadMergesTicksAndRetriesTheOriginalRequestOnce() {
        let (state, sent) = setup()
        let original = sent.last, count = sent.values.count
        state.refresh()
        #expect(sent.values.count == count)
        let clock = Date()
        state.advanceModelRead(now: clock.addingTimeInterval(21)); #expect(sent.values.count == count)
        state.advanceModelRead(now: clock.addingTimeInterval(26))
        #expect(sent.values.count == count + 1)
        #expect(sent.last["requestId"] as? String == original["requestId"] as? String)
        state.advanceModelRead(now: clock.addingTimeInterval(46))
        #expect(state.pendingDomains.isEmpty)
        #expect(state.modelError != nil)
        state.advanceModelRead(now: clock.addingTimeInterval(90)); #expect(sent.values.count == count + 1)
    }

    @Test func catalogPagesAccumulateFixedSnapshotBeforeAllowingPruning() async throws {
        let (state, sent) = setup()
        var inventories: [([SessionSummary], Set<String>)] = []
        state.didChangeCatalog = { rows, kinds, _ in inventories.append((rows, kinds)) }
        await catalog(state, sent)
        #expect(inventories.last?.0.map(\.sessionId) == ["first"])
        #expect(inventories.last?.1.isEmpty == true)
        #expect(state.problem(for: "catalog")?.contains("1 / 2") == true)
        let request = sent.last
        #expect(request["type"] as? String == "agent.state.range.request")
        #expect(request["limit"] as? Int == 200)
        await state.consume(catalogPage(request, sessions: [session("second")]))
        #expect(inventories.last?.0.map(\.sessionId) == ["first", "second"])
        #expect(inventories.last?.1 == ["pi"])
        #expect(state.catalogRange?.nextCursor == nil)
        #expect(state.problem(for: "catalog") == nil)
        #expect(state.domains["catalog"]?.value["sessions"].array.count == 1) // Applied first-window baseline stays immutable.
    }

    @Test func catalogRetiresOldCursorsAndRejectsDuplicateOrIncompletePages() async throws {
        let (state, sent) = setup()
        await catalog(state, sent)
        let stale = sent.last
        await catalog(state, sent, revision: 2, snapshotId: "new")
        let current = sent.last
        await state.consume(catalogPage(stale, sessions: [session("old")]))
        #expect(state.catalogRange?.sessions.map(\.sessionId) == ["first"])
        #expect(state.catalogRange?.error == nil)
        await state.consume(catalogPage(current, snapshot: "new", revision: 2, sessions: [session("first")]))
        #expect(state.catalogRange?.error == "invalid_page")
        #expect(state.catalogRange?.sessions.map(\.sessionId) == ["first"])
        state.refresh(["catalog"])
        await catalog(state, sent, revision: 3, snapshotId: "third")
        await state.consume(catalogPage(sent.last, snapshot: "third", revision: 3, sessions: []))
        #expect(state.catalogRange?.error == "invalid_page")
    }

    @Test func scopeErrorsAndDiagnosticFailuresAreCorrelated() async {
        let (state, sent) = setup()
        var agent = snapshot(sent, domains: [domain("identity")]); agent["scope"] = "agent"
        #expect(await !state.consume(agent))
        state.readDiagnostics()
        await state.consume(["type": "diagnostics.page", "requestId": sent.last["requestId"]!, "error": "source_unavailable"])
        #expect(state.diagnosticsError == "source_unavailable")
        #expect(!state.diagnosticsLoading)
    }

    @Test func invalidCatalogDoesNotAdvanceBaselineAndRefreshCanRetryAFailedCursor() async {
        let (state, sent) = setup()
        await catalog(state, sent)
        await state.consume(catalogPage(sent.last, sessions: [session("first")]))
        #expect(state.catalogRange?.error == "invalid_page")
        state.refresh(["catalog"]); await catalog(state, sent)
        #expect(state.catalogRange?.error == nil)
        #expect(sent.last["type"] as? String == "agent.state.range.request")
        let request = sent.values.last { $0["type"] as? String == "agent.state.request" }!
        await state.consume(["type": "agent.state.snapshot", "requestId": request["requestId"]!, "scope": "host", "modelEpoch": "model-a", "stateFormat": request["stateFormat"] ?? NSNull(),
            "domains": [domain("catalog", revision: 2, value: ["totalSessions": 0, "sessions": [session("bad")], "truncated": false])], "missing": [], "truncated": false])
        #expect(state.domains["catalog"]?.revision == 1)
        #expect(state.modelError != nil)
    }

    @Test func hostModelGenerationCanChangeOnAnAuthenticatedReady() async {
        let (state, sent) = setup()
        await installProviders(state, sent)
        let old = snapshot(sent, domains: [domain("providers", revision: 99, value: providers())])
        #expect(state.beginEpoch("next"))
        await state.consume(snapshot(sent, domains: [domain("providers", value: providers(enabled: "team"), epoch: "next")], epoch: "next"))
        await state.consume(old)
        #expect(state.domains["providers"]?.modelEpoch == "next")
        #expect(state.providers.first(where: \.enabled)?.id == "team")
        #expect(!state.beginEpoch("model-a"))
    }
}

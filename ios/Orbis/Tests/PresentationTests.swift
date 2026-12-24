// Orbis 测试用途（场景与判定见本文件断言）：
// - 防止目录、会话与消息投影改变身份、排序、阅读锚点或状态表达。
import Foundation
import Testing
import Combine

struct CatalogAnchorTests {
    @Test func insertedRowsAndAnotherPromotedRowRetainTheAnchor() {
        #expect(!catalogAnchorMoved(previous: ["a", "b", "c", "d"], current: ["new", "a", "b", "c", "d"], anchor: "c"))
        #expect(!catalogAnchorMoved(previous: ["a", "b", "c", "d"], current: ["d", "a", "b", "c"], anchor: "c"))
    }
    @Test func aPromotedOrRemovedAnchorKeepsThePixelOffset() {
        #expect(catalogAnchorMoved(previous: ["a", "b", "c", "d"], current: ["c", "a", "b", "d"], anchor: "c"))
        #expect(catalogAnchorMoved(previous: ["a", "b", "c"], current: ["a", "b"], anchor: "c"))
    }
    @Test func anotherRowsDemotionDoesNotMoveTheReadingAnchor() {
        #expect(!catalogAnchorMoved(previous: ["c", "a", "b"], current: ["a", "b", "c"], anchor: "b", updated: ["c"]))
        #expect(catalogAnchorMoved(previous: ["a", "b", "c"], current: ["b", "a", "c"], anchor: "b", updated: ["b"]))
    }
}
@testable import OrbisCore

@Suite("Android presentation parity")
struct PresentationTests {
    // Faster input must advance visible Markdown and coalesce while the parser is busy.
    @Test @MainActor func continuousMarkdownPublishesCompletedWorkAndOnlyParsesTheLatestWaitingInput() async {
        let started = AsyncStream<Void>.makeStream()
        let release = DispatchSemaphore(value: 0)
        let worker = MarkdownParsingWorker(cache: MarkdownDocumentCache(), parse: { text in
            if text == "first streaming document" {
                started.continuation.yield(())
                #expect(release.wait(timeout: .now() + 30) == .success)
            }
            return PreparedMarkdownDocument(text)
        })
        let preparation = MarkdownPreparation(text: "", interval: 0, resolve: { await worker.resolve($0) })
        var published: [String] = []
        let observer = preparation.$prepared.sink { if let value = $0 { published.append(value.text) } }
        preparation.update("first streaming document", streaming: true)
        var events = started.stream.makeAsyncIterator()
        _ = await events.next()
        preparation.update("intermediate streaming document", streaming: true)
        preparation.update("latest streaming document", streaming: true)
        release.signal()
        await preparation.waitForPending()
        #expect(published == ["first streaming document", "latest streaming document"])
        #expect(preparation.prepared?.text == "latest streaming document")
        preparation.update("", streaming: false)
        await preparation.waitForPending()
        #expect(preparation.prepared?.document.length == 0)
        withExtendedLifetime(observer) {}
    }

    @Test func connectionProtocolReportsWebSocketWhenConnected() {
        #expect(connectionProtocolText(connected: true) == "WS")
        #expect(connectionProtocolText(connected: false) == "暂不可用")
    }

    @Test func connectionLatencyRequiresAConnectedValidSampleAndRoundsMilliseconds() {
        #expect(connectionLatencyText(42, connected: false) == "暂不可用")
        for missing: Double? in [nil, -1, Double.infinity, Double.nan] {
            #expect(connectionLatencyText(missing, connected: true) == "暂不可用")
        }
        #expect(connectionLatencyText(0, connected: true) == "0 ms")
        #expect(connectionLatencyText(8.5, connected: true) == "9 ms")
        #expect(connectionLatencyText(42.4, connected: true) == "42 ms")
    }
    @Test func providerFilterUsesNativeIdentityAndKeepsUnknownSeparate() {
        var first = session("a"), other = session("b"), unknown = session("c")
        first.modelProvider = "native-a"; other.modelProvider = "native-b"; unknown.modelProvider = nil
        let options = sessionProviderOptions([first, other, unknown], kind: "codex", current: "native-a")
        #expect(options.map(\.key) == ["current", "all", "provider:native-b", "unknown"])
        #expect(matchesSessionProvider(first, filter: "current", current: "native-a"))
        #expect(!matchesSessionProvider(first, filter: "current", current: nil))
        #expect(!matchesSessionProvider(unknown, filter: "current", current: nil))
        #expect(matchesSessionProvider(other, filter: "provider:native-b", current: "native-a"))
        #expect(matchesSessionProvider(unknown, filter: "unknown", current: "native-a"))
        #expect(matchesSessionProvider(unknown, filter: "all", current: nil))
    }
    private func session(_ id: String, cwd: String = "/project", kind: String = "codex", name: String? = nil,
                         firstMessage: String? = "第一句。第二句", archived: Bool = false) -> SessionSummary {
        SessionSummary(sessionId: id, name: name, cwd: cwd, firstMessage: firstMessage, createdAt: 0, modifiedAt: 1, messageCount: 1, agentKind: kind, archived: archived)
    }
    @Test func titlePrecedenceMatchesAndroidAndUsesOnlyUserContent() {
        let runtime = RuntimeSummary(runtimeId: "runtime", name: "Agent", cwd: "/repo", status: "idle", sessionId: "session", sessionName: "电脑标题")
        #expect(sessionTitle(runtime: runtime, session: session("session", name: "目录标题")) == "电脑标题")
        #expect(sessionTitle(runtime: nil, session: session("session", name: "目录标题")) == "目录标题")
        #expect(sessionTitle(runtime: nil, session: session("session")) == "第一句。")
        let unnamed = RuntimeSummary(runtimeId: "runtime", name: "Codex", cwd: "/repo", status: "idle", sessionId: "session")
        #expect(sessionTitle(runtime: unnamed, session: session("session", firstMessage: nil), messages: [
            ChatMessage(messageId: "assistant", role: "assistant", content: [ChatContent(type: "text", text: "助手开场", toolName: nil, artifact: nil)], timestamp: 0, isError: nil),
            ChatMessage(messageId: "user", role: "user", content: [ChatContent(type: "text", text: "首条用户请求！后续", toolName: nil, artifact: nil)], timestamp: 1, isError: nil),
        ]) == "首条用户请求！")
        let clearedRuntime = RuntimeSummary(runtimeId: "runtime", name: "Codex", cwd: "/repo", status: "idle", sessionId: "session", sessionName: "")
        #expect(sessionTitle(runtime: clearedRuntime, session: session("session", name: "旧目录标题", firstMessage: nil), messages: [
            ChatMessage(messageId: "user", role: "user", content: [ChatContent(type: "text", text: "清除后的消息兜底", toolName: nil, artifact: nil)], timestamp: 1, isError: nil),
        ]) == "清除后的消息兜底")
        let assistant = ChatMessage(messageId: "a", role: "assistant", content: [ChatContent(type: "text", text: "不要用助手开场命名", toolName: nil, artifact: nil)], timestamp: 0, isError: nil)
        #expect(sessionTitle(runtime: runtimeWithoutTitle, session: nil, messages: [assistant]) == "session")
    }
    /// ADR-0098 TITLE-03 / TITLE-06: single-field local cache across all agents, unified Codex directory routing, and explicit clear persistence.
    @Test func localTitleCacheAcrossAgentsUnifiedCodexAndExplicitClear() async throws {
        let worker = SessionCatalogPreparationWorker()
        // Remote payload with injected cachedDisplayName must be stripped and rebuilt from authoritative metadata.
        var remote = session("s", kind: "codex", name: "Codex 原生标题", firstMessage: "首条消息。")
        remote.cachedDisplayName = "远程伪造缓存"
        let initial = await worker.merge(current: [], incoming: [remote], completeKinds: ["codex"], retained: [], cacheLoaded: true)
        let saved = try #require(initial.index["s"])
        #expect(saved.cachedDisplayName == "Codex 原生标题")

        // Sparse update preserves native name and cached title; later user messages never override cached title.
        let sparseIncoming = session("s", kind: "codex", name: nil, firstMessage: nil)
        let sparse = await worker.merge(current: initial.sessions, incoming: [sparseIncoming], completeKinds: ["codex"], retained: [], cacheLoaded: true)
        let sparseRow = try #require(sparse.index["s"])
        #expect(sparseRow.name == "Codex 原生标题")
        #expect(sparseRow.cachedDisplayName == "Codex 原生标题")
        let laterUser = ChatMessage(messageId: "u", role: "user", content: [ChatContent(type: "text", text: "后续消息不得覆盖缓存", toolName: nil, artifact: nil)], timestamp: 2, isError: nil)
        #expect(sessionTitle(runtime: nil, session: sparseRow, messages: [laterUser]) == "Codex 原生标题")

        // Legacy persisted row without cachedDisplayName hydrates on cold load without reading transcripts.
        let legacyRow = session("legacy", kind: "claude", name: nil, firstMessage: "旧版缓存首句。第二句")
        let hydrated = await worker.merge(current: [], incoming: [legacyRow], completeKinds: [], retained: [], cacheLoaded: true, replacing: true, fromLocalCache: true)
        #expect(hydrated.index["legacy"]?.cachedDisplayName == "旧版缓存首句。")
        #expect(sessionTitle(runtime: nil, session: hydrated.index["legacy"], messages: [laterUser]) == "旧版缓存首句。")

        // Unified Codex HomeCardWorker routes preview capture and cached lookup via directorySessionId.
        let catalogId = "codex-history:" + String(repeating: "b", count: 64)
        let codexRow = session(catalogId, kind: "codex", name: nil, firstMessage: nil)
        let codexRuntime = RuntimeSummary(runtimeId: "codex:thread-1", name: "Codex", cwd: "/project", status: "idle",
                                          sessionId: "thread-1", agentKind: "codex", codexCatalogId: catalogId)
        let firstQuestion = ChatMessage(messageId: "q1", role: "user",
                                        content: [ChatContent(type: "text", text: "统一目录首句提问。后续", toolName: nil, artifact: nil)],
                                        timestamp: 1, isError: nil)
        let homeWorker = HomeCardWorker()
        let firstHome = await homeWorker.resolve(runtimes: [codexRuntime], sessions: [catalogId: codexRow],
                                                 messages: [codexRuntime.runtimeId: [firstQuestion]], pending: [:])
        #expect(firstHome.cards.first?.title == "统一目录首句提问。")
        #expect(firstHome.capturedPreviews == [catalogId: "统一目录首句提问。"])
        let codexCached = await worker.merge(current: [codexRow], incoming: [], completeKinds: [], retained: [], cacheLoaded: true, previewTitles: firstHome.capturedPreviews)
        let codexCachedRow = try #require(codexCached.index[catalogId])
        #expect(codexCachedRow.cachedDisplayName == "统一目录首句提问。")
        let secondHome = await homeWorker.resolve(runtimes: [codexRuntime], sessions: [catalogId: codexCachedRow],
                                                  messages: [codexRuntime.runtimeId: [laterUser]], pending: [:])
        #expect(secondHome.cards.first?.title == "统一目录首句提问。")
        #expect(secondHome.capturedPreviews.isEmpty)

        // Explicit clear without firstMessage clears both native and stale cached title, never resurrects offline, and accepts later history preview.
        let noPreview = session("clear-s", kind: "codex", name: "旧原生名", firstMessage: nil)
        let seeded = await worker.merge(current: [], incoming: [noPreview], completeKinds: ["codex"], retained: [], cacheLoaded: true)
        let clearedRuntime = RuntimeSummary(runtimeId: "r-clear", name: "Codex", cwd: "/project", status: "idle",
                                            sessionId: "clear-s", sessionName: "", agentKind: "codex")
        let cleared = await worker.merge(current: seeded.sessions, incoming: [], completeKinds: [], retained: [], cacheLoaded: true, identity: clearedRuntime)
        let clearedRow = try #require(cleared.index["clear-s"])
        #expect(clearedRow.name == "")
        #expect(clearedRow.cachedDisplayName == nil)
        #expect(sessionTitle(runtime: nil, session: clearedRow) == "clear-s")
        let previewApplied = await worker.merge(current: cleared.sessions, incoming: [], completeKinds: [], retained: [], cacheLoaded: true, previewTitles: ["clear-s": "清除后读到的首句。"])
        let previewRow = try #require(previewApplied.index["clear-s"])
        #expect(previewRow.cachedDisplayName == "清除后读到的首句。")
        #expect(sessionTitle(runtime: nil, session: previewRow, messages: [laterUser]) == "清除后读到的首句。")
    }
    @Test func liveToolsAreMaterializedIntoTheAssistantTurnByOrder() {
        func tool(_ id: String, order: Int64) -> ToolSummary {
            ToolSummary(tool: ToolIdentity(agent: ToolAgent(hostId: "h", agentKind: "codex", sessionId: "s"), toolCallId: id), order: order,
                        toolName: "shell", phase: "finished", isError: nil, inputSummary: nil, resultSummary: nil, errorSummary: nil)
        }
        func text(_ id: String, _ role: String = "assistant") -> ChatMessage {
            ChatMessage(messageId: id, role: role, content: [ChatContent(type: "text", text: id, toolName: nil, artifact: nil)], timestamp: 0, isError: nil)
        }
        let persisted = ChatMessage(messageId: "old", role: "assistant", content: [
            ChatContent(type: "tool_call", text: nil, toolName: "shell", artifact: nil, toolCallId: "inline"),
        ], timestamp: 0, isError: nil)
        let messages = [text("history", "user"), persisted, text("prompt", "user"), text("answer")]
        let result = materializeLiveTools(messages, tools: [tool("second", order: 2), tool("inline", order: 0), tool("first", order: 1)],
                                          liveOrders: ["prompt": 0, "answer": 3])
        #expect(result.map(\.messageId) == ["history", "old", "prompt", "tool-live:first", "tool-live:second", "answer"])
        #expect(result[3].content.first?.summary?.tool?.toolCallId == "first")
        let rows = chatRows(result)
        #expect(rows.count == 4 && rows[3].id == "tool-card:first" && rows[3].messages.map(\.messageId) == ["tool-live:first", "tool-live:second", "answer"])
        #expect(materializeLiveTools(messages, tools: [], liveOrders: ["answer": 3]) == messages)
    }

    private var runtimeWithoutTitle: RuntimeSummary { RuntimeSummary(runtimeId: "runtime", name: "Agent", cwd: "/repo", status: "idle", sessionId: "session") }

    @Test func previewsHaveAndroidLengthWhitespaceAndSentenceRules() {
        #expect(sessionMessagePreview("\n第一行\n第二行") == "第一行")
        #expect(sessionMessagePreview(" What   happened? More text") == "What happened?")
        #expect(sessionMessagePreview(String(repeating: "字", count: 60)) == String(repeating: "字", count: 39) + "…")
    }

    @Test func directorySearchFilterAndArchiveComposeWithoutLosingPaths() {
        let values = [session("1", cwd: "D:\\Work\\Orbis", name: "聊天布局"), session("2", cwd: "/Projects/site", kind: "pi", name: "Home"), session("3", archived: true)]
        #expect(sessionDirectories(values, query: "orbis", kind: nil, archived: false, title: { $0.name ?? "" }).first?.sessions.map(\.sessionId) == ["1"])
        #expect(sessionDirectories(values, query: "home", kind: "codex", archived: false, title: { $0.name ?? "" }).isEmpty)
        #expect(sessionDirectories(values, query: "", kind: nil, archived: true, title: { $0.name ?? "" }).first?.sessions.map(\.sessionId) == ["3"])
        #expect(directoryTitle("D:\\Work\\Orbis") == "Orbis")
    }

    @Test func directoriesSortByMostRecentSessionAndExpandOneAtATime() {
        func at(_ id: String, _ cwd: String, _ modified: Int64) -> SessionSummary {
            var value = session(id, cwd: cwd); value.modifiedAt = modified; return value
        }
        let values = [at("old", "/a", 10), at("new", "/b", 30), at("mid", "/a", 20), at("tie", "/c", 30)]
        let directories = sessionDirectories(values, query: "", kind: nil, archived: false, title: { $0.name ?? "" })
        #expect(directories.map(\.path) == ["/b", "/c", "/a"])
        #expect(directories.last?.sessions.map(\.sessionId) == ["mid", "old"])
        #expect(directories.last?.modifiedAt == 20)
        #expect(defaultExpandedDirectory(directories, preferred: "/a") == "/a")
        #expect(defaultExpandedDirectory(directories, preferred: "/gone") == "/b")
        #expect(defaultExpandedDirectory(directories, preferred: nil) == "/b")
        #expect(defaultExpandedDirectory([], preferred: "/a") == nil)
        // S50 / SC71: match Android's three-session preview before expanding older rows.
        #expect(directorySessionPreviewLimit == 3)
    }

    @Test func windowsDriveLetterCaseVariantsMergeIntoOneCanonicalDirectory() {
        var agy = session("agy:1", cwd: "d:\\Projects\\OrbisApp", kind: "agy", name: "AGY CLI")
        agy.modifiedAt = 200
        var agyDesktop = session("agy-desktop:1", cwd: "d:/projects/orbisapp/", kind: "agyDesktop", name: "AGY Desktop")
        agyDesktop.modifiedAt = 150
        var codex = session("codex:1", cwd: "D:\\Projects\\OrbisApp", kind: "codex", name: "Codex")
        codex.modifiedAt = 100
        let directories = sessionDirectories([agy, agyDesktop, codex], query: "", kind: nil, archived: false, title: { $0.name ?? "" })
        #expect(directories.count == 1)
        #expect(directories.first?.path == "D:\\Projects\\OrbisApp")
        #expect(directories.first?.id == "d:\\projects\\orbisapp")
        #expect(directories.first?.sessions.map(\.sessionId) == ["agy:1", "agy-desktop:1", "codex:1"])
        #expect(defaultExpandedDirectory(directories, preferred: "d:\\Projects\\OrbisApp") == "D:\\Projects\\OrbisApp")
        #expect(directoryTotalForPath(["D:\\Projects\\OrbisApp": 6, "d:\\Projects\\OrbisApp": 7], cwd: "D:\\Projects\\OrbisApp") == 13)
        #expect(directoryTotalForPath(["D:\\Projects\\OrbisApp": 7], cwd: "D:\\Projects\\OrbisApp") == 7)
    }

    /// Host 的 runtime 元数据不带 agentKind：Codex 不能因为缺字段被显示成 Pi。
    @Test func runtimeAgentKindComesFromCatalogThenHostRuntimeIds() {
        #expect(resolvedAgentKind(runtimeId: "codex:thread-1", declared: nil, catalogKind: nil) == "codex")
        #expect(resolvedAgentKind(runtimeId: "codex", declared: nil, catalogKind: nil) == "codex")
        #expect(resolvedAgentKind(runtimeId: "codex-desktop:t", declared: nil, catalogKind: nil) == "codexDesktop")
        #expect(resolvedAgentKind(runtimeId: "dsh:abc", declared: nil, catalogKind: nil) == "dsh")
        // ADR-0076: the Desktop entry is a separate namespace, never folded into the Web one.
        #expect(resolvedAgentKind(runtimeId: "dsh-desktop:abc", declared: nil, catalogKind: nil) == "dshDesktop")
        #expect(resolvedAgentKind(runtimeId: "claude:9f3c-session", declared: nil, catalogKind: nil) == "claude")
        #expect(resolvedAgentKind(runtimeId: "7d0c4f1e-uuid", declared: nil, catalogKind: "pi") == "pi")
        #expect(resolvedAgentKind(runtimeId: "7d0c4f1e-uuid", declared: nil, catalogKind: "codex") == "codex")
        #expect(resolvedAgentKind(runtimeId: "7d0c4f1e-uuid", declared: nil, catalogKind: nil) == nil)
        #expect(resolvedAgentKind(runtimeId: "7d0c4f1e-uuid", declared: nil, catalogKind: "") == nil)
        #expect(resolvedAgentKind(runtimeId: "codex:x", declared: "dsh", catalogKind: "pi") == "dsh")
        #expect(runtimeAgentKind("codexDesktop") == nil)
        #expect(runtimeAgentKind("codex-desktopish") == nil)
        #expect(runtimeAgentKind("dsh") == nil)
        #expect(runtimeAgentKind("claude") == nil)
    }

    @Test func remotePathsUseComputerSeparatorsAndRootEntriesVerbatim() {
        #expect(remoteBrowsePath(parent: nil, name: "D:\\") == "D:\\")
        #expect(remoteBrowsePath(parent: "D:\\Work", name: "Orbis") == "D:\\Work\\Orbis")
        #expect(remoteBrowsePath(parent: "/Users/me", name: "Orbis") == "/Users/me/Orbis")
        #expect(remoteBrowsePath(parent: "C:\\", name: "Work") == "C:\\Work")
        #expect(remoteBrowsePath(parent: "/", name: "tmp") == "/tmp")
    }

    @Test func sessionKeysIsolateHostsPairingsAndSessionTransitions() {
        func host(_ id: String, device: String = "d") -> HostPairing { HostPairing(hostId: id, hostName: "电脑", hostPub: "pub", pskRoot: "root", relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: device, credential: "local-test"), lan: []) }
        var runtime = runtimeWithoutTitle
        let key = localSessionKey(host: host("a"), runtime: runtime)
        #expect(key != localSessionKey(host: host("b"), runtime: runtime))
        #expect(key != localSessionKey(host: host("a", device: "new"), runtime: runtime))
        runtime.sessionId = "next"
        #expect(key != localSessionKey(host: host("a"), runtime: runtime))

        let catalogId = "codex-history:" + String(repeating: "a", count: 64)
        let terminal = RuntimeSummary(runtimeId: "codex:thread", name: "Codex", cwd: "/repo", status: "idle",
            sessionId: "thread", agentKind: "codex", codexCatalogId: catalogId)
        let desktop = RuntimeSummary(runtimeId: "codex-desktop:thread", name: "Codex", cwd: "/repo", status: "idle",
            sessionId: "codex-desktop:thread", agentKind: "codexDesktop", codexCatalogId: catalogId)
        #expect(localSessionKey(host: host("a"), runtime: terminal) == localSessionKey(host: host("a"), runtime: desktop))
        var otherStore = desktop
        otherStore.codexCatalogId = "codex-history:" + String(repeating: "b", count: 64)
        #expect(localSessionKey(host: host("a"), runtime: terminal) != localSessionKey(host: host("a"), runtime: otherStore))
    }

    @Test func launchRuntimeResolutionUsesCatalogAndSelectedModeWhenNativeIdsCollide() {
        let selectedCatalog = "codex-history:" + String(repeating: "a", count: 64)
        let otherCatalog = "codex-history:" + String(repeating: "b", count: 64)
        let terminal = RuntimeSummary(runtimeId: "codex:same-thread", name: "Codex", cwd: "/repo", status: "idle",
            sessionId: "same-thread", agentKind: "codex", codexCatalogId: selectedCatalog)
        let desktop = RuntimeSummary(runtimeId: "codex-desktop:same-thread", name: "Codex", cwd: "/repo", status: "idle",
            sessionId: "same-thread", agentKind: "codexDesktop", codexCatalogId: otherCatalog)
        #expect(runtimeMatchesLaunch(terminal, sessionId: "same-thread", codexCatalogId: selectedCatalog,
            launchMode: .desktop, agentKind: "codexDesktop" ) == false)
        #expect(runtimeMatchesLaunch(desktop, sessionId: "same-thread", codexCatalogId: selectedCatalog,
            launchMode: .desktop, agentKind: "codexDesktop" ) == false)

        let selectedDesktop = RuntimeSummary(runtimeId: "codex-desktop:selected", name: "Codex", cwd: "/repo", status: "idle",
            sessionId: "same-thread", agentKind: "codexDesktop", codexCatalogId: selectedCatalog)
        #expect(runtimeMatchesLaunch(selectedDesktop, sessionId: "same-thread", codexCatalogId: selectedCatalog,
            launchMode: .desktop, agentKind: "codexDesktop"))
        #expect(!runtimeMatchesLaunch(selectedDesktop, sessionId: "same-thread", codexCatalogId: selectedCatalog,
            launchMode: .terminal, agentKind: "codex"))
    }

    @Test func fencedCodeStaysVerbatimEvenWhileStreaming() {
        let blocks = markdownBlocks("正文\n```swift\nlet value = \"**literal**\"\n\n  indent\n```\n结尾")
        #expect(blocks.count == 3)
        #expect(blocks[1].kind == .code("swift"))
        #expect(blocks[1].text == "let value = \"**literal**\"\n\n  indent")
        let unfinished = markdownBlocks("~~~sh\necho 'hello'\n")
        #expect(unfinished.first?.kind == .code("sh"))
        #expect(unfinished.first?.text == "echo 'hello'\n")
    }
    @Test func markdownTablesKeepEscapedPipesAndSoftParagraphs() {
        let sections = markdownTextSections("第一行\n软换行\n\n| 名称 | 状态 |\n| :--- | ---: |\n| a\\|b | **完成** |\n\n小标题\n===")
        #expect(sections.count == 3)
        #expect(sections[0].kind == .paragraph)
        #expect(sections[0].text == "第一行\n软换行")
        #expect(sections[1].kind == .table)
        #expect(sections[1].rows.count == 2)
        #expect(sections[1].rows[1][0] == "a\\|b")
        #expect(sections[2].text == "# 小标题")
    }

    @Test func contextRailRequiresKnownWindowAndFallsBackToTokens() {
        #expect(contextUsagePercent(nil) == nil)
        #expect(contextUsagePercent(RuntimeContextUsage(tokens: 30, contextWindow: nil, percent: 50)) == nil)
        #expect(contextUsagePercent(RuntimeContextUsage(tokens: 30, contextWindow: 120, percent: nil)) == 25)
        #expect(contextUsagePercent(RuntimeContextUsage(tokens: 300, contextWindow: 120, percent: nil)) == 100)
        #expect(runtimeStatusTitle("unknown") == "状态待核对")
        #expect(queueStateTitle("accepted") == "已排队")
        #expect(queueStateTitle("not_cancelable") == "无法撤回")
        let features = deviceAgentFeatures([
            "hostFeatures": ["device.features", "state.compact-bootstrap.v1", "claude.send-now.v1"]
        ])
        #expect(features.contains("state.compact-bootstrap.v1"))
        #expect(features.contains("claude.send-now.v1"))
    }

    @Test @MainActor func ordinaryInteractionDraftsRestoreWhileSecretsStayInMemory() throws {
        let suite = "orbis-interaction-test-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        let request = InteractionRequest(runtimeId: "r", requestId: "q", extensionId: "e", kind: "questionnaire", title: "问题", description: nil, expiresAt: 9_999_999_999_999, options: nil, placeholder: nil, initialValue: nil, minLength: nil, maxLength: nil, minSelections: nil, maxSelections: nil, secret: true, confirmLabel: nil, cancelLabel: nil, argumentSummary: nil, externalUrl: nil,
            questions: [.init(id: "public", header: nil, question: "普通回答", options: [], multiSelect: false, allowOther: true, allowNotes: true, secret: false), .init(id: "private", header: nil, question: "保密回答", options: [], multiSelect: false, allowOther: true, allowNotes: true, secret: true)])
        let cache = InteractionDraftCache(preferences: preferences)
        let legacyDraft = Data(#"{"input":"","choices":[],"answers":{},"other":{},"notes":{}}"#.utf8)
        #expect(try JSONDecoder().decode(InteractionDraftValue.self, from: legacyDraft).questionPage == nil)
        let draft = InteractionDraftValue(input: "secret-input", choices: ["one"], answers: ["public": ["normal"], "private": ["secret-choice"]], other: ["public": "普通文本", "private": "secret-other"], notes: ["private": "secret-note"], questionPage: 1)
        cache.save(draft, for: "host/session/request", request: request)
        #expect(cache.value(for: "host/session/request", request: request) == draft)
        let restored = InteractionDraftCache(preferences: preferences).value(for: "host/session/request", request: request)
        #expect(restored.input.isEmpty); #expect(restored.answers["public"] == ["normal"])
        #expect(restored.other["public"] == "普通文本"); #expect(restored.questionPage == 1); #expect(restored.answers["private"] == nil)
        #expect(restored.other["private"] == nil); #expect(restored.notes["private"] == nil)
        let bytes = try #require(preferences.data(forKey: "orbis.interactionDrafts.v1"))
        #expect(!String(decoding: bytes, as: UTF8.self).contains("secret"))
        func host(_ id: String, device: String = "device") -> HostPairing {
            HostPairing(hostId: id, hostName: id, hostPub: "pub", pskRoot: "root", relay: RelayCredential(relayUrl: "wss://relay.test", deviceId: device, credential: "credential"), lan: [])
        }
        let first = interactionDraftKey(host: host("a"), sessionId: "s", request: request)
        let second = interactionDraftKey(host: host("b"), sessionId: "s", request: request)
        #expect(first != second)
        #expect(first != interactionDraftKey(host: host("a"), sessionId: "other", request: request))
        #expect(first != interactionDraftKey(host: host("a", device: "repaired"), sessionId: "s", request: request))
        cache.save(InteractionDraftValue(other: ["public": "电脑 A"]), for: first, request: request)
        cache.save(InteractionDraftValue(other: ["public": "电脑 B"]), for: second, request: request)
        let fresh = InteractionDraftCache(preferences: preferences)
        #expect(fresh.value(for: first, request: request).other["public"] == "电脑 A")
        #expect(fresh.value(for: second, request: request).other["public"] == "电脑 B")
    }

    @Test func assistantCardsCoalesceToolAndProseStepsIndependentlyOfNativeTurnBoundaries() {
        func message(_ id: String, _ role: String) -> ChatMessage {
            ChatMessage(messageId: id, role: role, content: [ChatContent(type: "text", text: id, toolName: nil, artifact: nil)], timestamp: 0, isError: nil)
        }
        let messages = [message("user", "user"), message("first", "assistant"), message("tool", "tool"), message("next", "assistant"), message("last", "assistant")]
        #expect(chatRows(messages).map { $0.messages.map(\.messageId) } == [["user"], ["first", "tool", "next", "last"]])
        #expect(chatRows(messages, turnIdsByMessageId: ["first": "turn-a", "next": "turn-b"]).map { $0.messages.map(\.messageId) } == [["user"], ["first", "tool", "next", "last"]])
    }

    @Test @MainActor func independentInteractionCachesMergeWithoutRemovingOtherRuntimesDrafts() throws {
        let suite = "orbis-interaction-merge-" + UUID().uuidString
        let preferences = try #require(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        let data = try JSONSerialization.data(withJSONObject: ["runtimeId": "r", "requestId": "q", "extensionId": "e", "kind": "input", "title": "Input", "expiresAt": 9_999_999_999_999])
        let request = try JSONDecoder().decode(InteractionRequest.self, from: data)
        let first = InteractionDraftCache(preferences: preferences), second = InteractionDraftCache(preferences: preferences)
        first.save(InteractionDraftValue(input: "First"), for: "runtime-a", request: request)
        second.save(InteractionDraftValue(input: "Second"), for: "runtime-b", request: request)
        first.save(InteractionDraftValue(input: "First revised"), for: "runtime-a", request: request)
        let restored = InteractionDraftCache(preferences: preferences)
        #expect(restored.value(for: "runtime-a", request: request).input == "First revised")
        #expect(restored.value(for: "runtime-b", request: request).input == "Second")
    }

    @Test func questionnaireSubmitUsesTheSameConstraintsAsTheCommandBoundary() throws {
        let data = try JSONSerialization.data(withJSONObject: ["runtimeId": "r", "requestId": "q", "extensionId": "e", "kind": "questionnaire", "title": "Question", "expiresAt": 9_999_999_999_999,
            "questions": [["id": "one", "question": "Choose", "options": [["value": "a", "label": "A"]], "multiSelect": false, "allowOther": true, "allowNotes": true]]])
        let request = try JSONDecoder().decode(InteractionRequest.self, from: data)
        var draft = InteractionDraftValue(answers: ["one": ["a"]], other: ["one": "custom"])
        #expect(!request.acceptsResponse(draft.response(for: request)))
        draft.answers = [:]
        #expect(request.acceptsResponse(draft.response(for: request)))
        draft.notes["one"] = String(repeating: "a", count: 4_001)
        #expect(!request.acceptsResponse(draft.response(for: request)))
        draft.notes["one"] = "valid"
        draft.other["one"] = "  "
        #expect(!request.acceptsResponse(draft.response(for: request)))
    }

    @Test func legacyToolArgumentsAndResultsStayAssociatedWithoutDuplicatingRows() {
        let block = ChatContent(type: "tool_call", text: nil, toolName: nil, artifact: nil, toolCallId: "tool", arguments: .object(["line": .integer(9_007_199_254_740_993)]))
        let call = ChatMessage(messageId: "call", role: "assistant", content: [block], timestamp: 0, isError: nil, toolName: "read")
        let result = ChatMessage(messageId: "result", role: "tool", content: [ChatContent(type: "text", text: "done", toolName: nil, artifact: nil)], timestamp: 1, isError: nil, toolCallId: "tool", toolName: "read")
        let presentation = chatPresentation([call, result, call])
        #expect(presentation.messages.map(\.messageId) == ["call"])
        #expect(presentation.toolResults["tool"] == result)
        #expect(toolArgumentsText(block)?.contains("9007199254740993") == true)
        #expect(fullMessageText(call).contains("[工具] read"))
        #expect(desktopAttachTitle(nil) == "未知")
        #expect(desktopAttachTitle("closed") == "未接入")
        #expect(desktopAttachTitle("unsupported") == "不可用")
    }

    @Test func sessionListTimeUsesChineseRelativeWordsAndOnlyTagsAForeignProvider() {
        var calendar = Calendar(identifier: .gregorian); calendar.timeZone = TimeZone(identifier: "Asia/Shanghai")!
        let now = calendar.date(from: DateComponents(year: 2026, month: 10, day: 29, hour: 18))!
        func ms(_ month: Int, _ day: Int, _ year: Int = 2026, hour: Int = 9) -> Int64 {
            Int64(calendar.date(from: DateComponents(year: year, month: month, day: day, hour: hour, minute: 5))!.timeIntervalSince1970 * 1000)
        }
        #expect(sessionTimeTitle(ms(10, 29), now: now, calendar: calendar) == "今天 09:05")
        #expect(sessionTimeTitle(ms(10, 28), now: now, calendar: calendar) == "昨天 09:05")
        #expect(sessionTimeTitle(ms(3, 2), now: now, calendar: calendar) == "3月2日")
        #expect(sessionTimeTitle(ms(12, 31, 2025), now: now, calendar: calendar) == "2025年12月31日")
        var codex = session("a"); codex.modelProvider = "team"
        #expect(sessionOtherProvider(codex, current: "openai") == "team")
        #expect(sessionOtherProvider(codex, current: "team") == nil)
        #expect(sessionOtherProvider(codex, current: nil) == nil)
        #expect(sessionOtherProvider(session("p", kind: "pi"), current: "openai") == nil)
        #expect(deliveryTitle("steer") == "插入当前任务" && deliveryTitle("followUp") == "完成后发送")
        #expect(slashSourceTitle("builtin") == nil && slashSourceTitle("extension") == "扩展")
    }

    @Test func transcriptGroupsRowsOnceAndKeepsEachRowsToolResultsAndTimings() {
        func text(_ id: String, _ role: String) -> ChatMessage {
            ChatMessage(messageId: id, role: role, content: [ChatContent(type: "text", text: id, toolName: nil, artifact: nil)], timestamp: 0, isError: nil)
        }
        let call = ChatMessage(messageId: "call", role: "assistant", content: [ChatContent(type: "tool_call", text: nil, toolName: "read", artifact: nil, toolCallId: "tool")], timestamp: 0, isError: nil)
        let result = ChatMessage(messageId: "result", role: "tool", content: [ChatContent(type: "text", text: "done", toolName: nil, artifact: nil)], timestamp: 1, isError: nil, toolCallId: "tool", toolName: "read")
        let timing = SessionTurnTiming(turnId: "turn", startedAt: 1, durationMs: 2, turnIndex: nil, messageId: "a2")
        let transcript = ChatTranscript(messages: [text("u1", "user"), call, result, text("a2", "assistant"), text("u2", "user")], turnTimings: ["turn": timing])
        #expect(transcript.rows.map(\.id) == ["u1", "tool-card:tool", "u2"])
        #expect(transcript.firstMessageId == "u1")
        #expect(transcript.toolResultsByRow["tool-card:tool"]?["tool"] == result)
        #expect(transcript.toolResultsByRow["u2"] == nil)
        #expect(transcript.timingsByRow["tool-card:tool"] == [timing])
        #expect(ChatTranscript.empty.rows.isEmpty)
    }

    @Test func boundedProseCardsKeepOwnCopyTimingAndStableRowsWhenHistoryIsPrepended() {
        func text(_ index: Int) -> ChatMessage {
            ChatMessage(messageId: "m\(index)", role: "assistant", content: [ChatContent(type: "text", text: "message \(index)", toolName: nil, artifact: nil)], timestamp: 0, isError: nil)
        }
        let messages = (0..<13).map(text)
        let timing = SessionTurnTiming(turnId: "turn", startedAt: 1, durationMs: 2, turnIndex: nil, messageId: "m12")
        let first = ChatTranscript(messages: messages, turnTimings: ["turn": timing])
        #expect(first.rows.map { $0.messages.count } == [4, 4, 4, 1])
        #expect(first.rows.flatMap(\.messages) == messages)
        #expect(first.rows.allSatisfy { $0.copyMessages == nil })
        #expect(first.rows.allSatisfy { $0.copyText == $0.messages.map(\.text).joined(separator: "\n\n") })
        #expect(first.timingsByRow == ["m12": [timing]])
        let prefixed = ChatTranscript(messages: [text(-2), text(-1)] + messages,
                                      turnTimings: ["turn": timing], previousRows: first.rows)
        #expect(prefixed.rows.map(\.id) == ["m-2"] + first.rows.map(\.id))
        #expect(prefixed.rows.flatMap(\.messages) == [text(-2), text(-1)] + messages)
    }

    @Test func markdownDocumentsArePreparedOnceAndRetainLinkText() async {
        let source = "**prepared** [link](https://example.com)"
        let first = await MarkdownDocuments.resolve(source)
        let second = await MarkdownDocuments.resolve(source)
        #expect(first === second)
        #expect(first.rows.count == 1)
        guard case .text(let rendered) = first.rows[0].kind else {
            Issue.record("Expected one prepared Markdown text row")
            return
        }
        #expect(String(rendered.characters) == "prepared link")
        #expect(rendered.runs.contains { $0.link != nil })
    }

    @Test func transcriptWorkerPrewarmsRecentAssistantMarkdownOffMain() async {
        let token = UUID().uuidString
        let oldText = "old-unwarmed-\(token)"
        let recentText = "recent-warmed-\(token)"
        let thinkingText = "thinking-unwarmed-\(token)"
        var messages: [ChatMessage] = [
            ChatMessage(messageId: "m-old", role: "assistant",
                        content: [ChatContent(type: "text", text: oldText, toolName: nil, artifact: nil)],
                        timestamp: 0, isError: nil)
        ]
        for index in 0..<24 {
            messages.append(ChatMessage(messageId: "u-\(index)", role: "user",
                content: [ChatContent(type: "text", text: "user-\(index)-\(token)", toolName: nil, artifact: nil)],
                timestamp: Int64(index + 1), isError: nil))
        }
        messages.append(ChatMessage(messageId: "m-recent", role: "assistant",
            content: [ChatContent(type: "thinking", text: thinkingText, toolName: nil, artifact: nil),
                      ChatContent(type: "text", text: recentText, toolName: nil, artifact: nil)],
            timestamp: 100, isError: nil))
        #expect(MarkdownDocuments.cached(recentText) == nil)
        let worker = ChatTranscriptWorker()
        _ = await worker.publish(identity: "session-\(token)", input: ChatPublicationInput(messages: messages, timings: [:]))
        #expect(MarkdownDocuments.cached(recentText) != nil)
        #expect(MarkdownDocuments.cached(oldText) == nil)
        #expect(MarkdownDocuments.cached(thinkingText) == nil)
    }

    @Test func projectionBatchMatchesSequentialReplacementRemovalAndReinsertion() {
        func message(_ id: Int, _ text: String) -> ChatMessage {
            ChatMessage(messageId: "m\(id)", role: "assistant", content: [ChatContent(type: "text", text: text, toolName: nil, artifact: nil)], timestamp: 0, isError: nil)
        }
        var expected = (0..<3000).map { message($0, "old") }
        var batch = ChatMessageBatch(expected)
        for id in [2000, 4, 2999, 0, 3050, 17] {
            let next = message(id, "changed")
            if let index = expected.firstIndex(where: { $0.messageId == next.messageId }) { expected[index] = next }
            else { expected.append(next) }
            batch.upsert(next)
        }
        for id in [4, 3050, 2000] {
            expected.removeAll { $0.messageId == "m\(id)" }; batch.remove("m\(id)")
            let next = message(id, "reinserted")
            expected.append(next); batch.upsert(next)
        }
        #expect(batch.messages == expected)
        // Duplicate inputs retain the previous first-slot replacement/all-slot removal semantics.
        var duplicates = ChatMessageBatch([message(1, "a"), message(1, "b")])
        duplicates.upsert(message(1, "c"))
        #expect(duplicates.messages == [message(1, "c"), message(1, "b")])
        duplicates.remove("m1")
        #expect(duplicates.messages.isEmpty)
    }

    @Test func base64URLDecodesBytewiseAndRejectsMalformedInput() throws {
        let data = Data((0..<255).map(UInt8.init))
        #expect(try Base64URL.decode(Base64URL.encode(data)) == data)
        #expect(try Base64URL.decode("-_8") == Data([0xFB, 0xFF]))
        for bad in ["", "abc=", "ab+c", "a", "abcde", "中文"] { #expect(throws: Base64URLError.self) { try Base64URL.decode(bad) } }
    }

    @Test func unifiedCodexEvictsPhantomNullAgentDuplicatesAndEnforcesPiEnablement() async {
        let catalogA = "codex-history:" + String(repeating: "a", count: 64)
        let catalogB = "codex-history:" + String(repeating: "b", count: 64)
        let canonicalA = SessionSummary(sessionId: catalogA, name: "项目A会话", cwd: "/repo/project-a",
                                        createdAt: 100, modifiedAt: 200, messageCount: 5, agentKind: "codex")
        let phantomDesktop = SessionSummary(sessionId: "codex-desktop:thread-a", name: "项目A会话", cwd: "/repo/project-a",
                                            createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: nil, cachedDisplayName: "项目A会话")
        let canonicalB = SessionSummary(sessionId: catalogB, name: "项目B会话", cwd: "/repo/project-b",
                                        createdAt: 150, modifiedAt: 250, messageCount: 3, agentKind: "codex")
        let phantomBare = SessionSummary(sessionId: "019c-bare-thread-b", name: "项目B会话", cwd: "/repo/project-b",
                                         createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: nil, cachedDisplayName: "项目B会话")
        let orphanStub = SessionSummary(sessionId: "019c-orphan-stub", name: "旧改名前标题", cwd: "/repo/project-b",
                                        createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: nil, cachedDisplayName: "旧改名前标题")
        let untitledPiStub = SessionSummary(sessionId: "untitled-pi-stub", name: nil, cwd: "/repo/project-a",
                                            createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: nil)
        let activeOnlinePiStub = SessionSummary(sessionId: "online-pi-same-title", name: "项目A会话", cwd: "/repo/project-a",
                                                createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: nil, cachedDisplayName: "项目A会话")
        let legacyUntypedPi = SessionSummary(sessionId: "legacy-pi-1", name: "旧版无类型会话", cwd: "/repo/project-a",
                                             createdAt: 50, modifiedAt: 80, messageCount: 2, agentKind: nil)
        let realPi = SessionSummary(sessionId: "real-pi-1", name: "真正的 Pi 会话", cwd: "/repo/project-a",
                                    createdAt: 90, modifiedAt: 180, messageCount: 2, agentKind: "pi")

        let prepWorker = SessionCatalogPreparationWorker()
        let hydrated = await prepWorker.merge(
            current: [],
            incoming: [canonicalA, phantomDesktop, canonicalB, phantomBare, orphanStub, untitledPiStub, activeOnlinePiStub, legacyUntypedPi, realPi],
            completeKinds: [],
            retained: ["019c-bare-thread-b", "019c-orphan-stub", "legacy-pi-1"],
            onlineDirectoryIds: ["online-pi-same-title"],
            cacheLoaded: true,
            replacing: true,
            unifiedCodex: true,
            fromLocalCache: true
        )
        #expect(hydrated.index["codex-desktop:thread-a"]?.agentKind == "codexDesktop")
        #expect(hydrated.index["019c-bare-thread-b"] == nil)
        // Untitled Pi stub in a directory whose Codex sessions all have titles is preserved until complete catalog arrives.
        #expect(hydrated.index["untitled-pi-stub"] != nil)
        // Active online Pi stub is protected by onlineDirectoryIds even when sharing cwd + title with a Codex session.
        #expect(hydrated.index["online-pi-same-title"] != nil)
        #expect(hydrated.index["real-pi-1"]?.agentKind == "pi")

        // Pre-codexCatalogId online Codex runtime and untyped stubs never surface as duplicate Pi rows in unified mode.
        let preUnifiedRuntime = RuntimeSummary(runtimeId: "codex-desktop:live-1", name: "Codex Desktop", cwd: "/repo/project-a",
                                               status: "idle", sessionId: "codex-desktop:live-1", sessionName: "项目A会话")
        let onlinePiRuntime = RuntimeSummary(runtimeId: "7d0c4f1e-pi", name: "Pi", cwd: "/repo/project-a",
                                             status: "idle", sessionId: "online-pi-same-title", sessionName: "项目A会话")
        let catalogWorker = SessionDirectoryCatalogWorker()
        let directoryCatalog = await catalogWorker.resolve(
            sessions: hydrated.sessions,
            runtimes: [preUnifiedRuntime, onlinePiRuntime],
            messages: [:],
            archived: [:],
            unifiedCodex: true
        )
        #expect(!directoryCatalog.sessions.contains { $0.sessionId == "codex-desktop:thread-a" || $0.sessionId == "019c-bare-thread-b" })
        #expect(directoryCatalog.runtimeBySession["codex-desktop:live-1"] == nil)
        #expect(directoryCatalog.runtimeBySession["online-pi-same-title"]?.runtimeId == "7d0c4f1e-pi")

        // Disabling Pi in enabledAgentKinds hides untyped (nil -> Pi fallback) rows as well.
        let directoryWorker = SessionDirectoryWorker()
        let codexOnlyFilter = SessionDirectoryFilter(
            hostId: "host-1",
            catalogRevision: UUID(),
            query: "",
            kind: nil,
            archived: false,
            provider: "all",
            currentProvider: nil,
            language: "zh",
            enabledAgentKinds: ["codex"]
        )
        let projected = await directoryWorker.resolve(catalog: directoryCatalog, filter: codexOnlyFilter)
        #expect(Set(projected.sessions.map(\.sessionId)) == Set([catalogA, catalogB]))

        // Filtering explicitly by kind == "pi" matches legacy untyped Pi rows alongside explicit Pi rows.
        let piFilter = SessionDirectoryFilter(
            hostId: "host-1",
            catalogRevision: UUID(),
            query: "",
            kind: "pi",
            archived: false,
            provider: "all",
            currentProvider: nil,
            language: "zh",
            enabledAgentKinds: ["pi", "codex"]
        )
        let piProjected = await directoryWorker.resolve(catalog: directoryCatalog, filter: piFilter)
        #expect(piProjected.sessions.contains { $0.sessionId == "legacy-pi-1" })
        #expect(piProjected.sessions.contains { $0.sessionId == "real-pi-1" })
        #expect(piProjected.sessions.contains { $0.sessionId == "online-pi-same-title" })

        // Complete HostState.catalog with only Codex complete evicts offline unverified runtime stubs (even if in retained)
        // and 0-timestamp codexDesktop placeholders, while protecting onlineDirectoryIds and non-zero legacy/real Pi rows.
        let synced = await prepWorker.merge(
            current: hydrated.sessions,
            incoming: [canonicalA, canonicalB],
            completeKinds: ["codex"],
            retained: ["019c-orphan-stub", "legacy-pi-1", "online-pi-same-title"],
            onlineDirectoryIds: ["online-pi-same-title"],
            cacheLoaded: true,
            unifiedCodex: true,
            keepOtherCodexView: true
        )
        #expect(synced.index["019c-orphan-stub"] == nil)
        #expect(synced.index["untitled-pi-stub"] == nil)
        #expect(synced.index["codex-desktop:thread-a"] == nil)
        #expect(synced.index["online-pi-same-title"] != nil)
        #expect(synced.index["legacy-pi-1"] != nil)
        #expect(synced.index["real-pi-1"] != nil)

        // Identity arriving with codexCatalogId in unified mode migrates title from residual wire placeholder and removes the placeholder.
        let catalogC = "codex-history:" + String(repeating: "c", count: 64)
        let residualWire = SessionSummary(sessionId: "019c-cold-cli", name: nil, cwd: "/repo/project-c",
                                          createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: "codex",
                                          cachedDisplayName: "冷启动迁移标题")
        let identityRuntime = RuntimeSummary(runtimeId: "codex:019c-cold-cli", name: "Codex", cwd: "/repo/project-c",
                                             status: "idle", sessionId: "019c-cold-cli", agentKind: "codex",
                                             codexCatalogId: catalogC)
        let afterIdentity = await prepWorker.merge(
            current: synced.sessions + [residualWire],
            incoming: [],
            completeKinds: [],
            retained: [],
            onlineDirectoryIds: [catalogC],
            supersededWireIds: ["019c-cold-cli"],
            cacheLoaded: true,
            identity: identityRuntime,
            unifiedCodex: true
        )
        #expect(afterIdentity.index["019c-cold-cli"] == nil)
        #expect(afterIdentity.index[catalogC]?.cachedDisplayName == "冷启动迁移标题")
    }

}

#if DEBUG
import CryptoKit
import Foundation
import SwiftUI
import UIKit

/// MATH-01: offline production renderer fixture for both themes, tables and streamed completion.
struct MathRenderingPreview: View {
    @EnvironmentObject private var store: OrbisStore
    @Environment(\.colorScheme) private var scheme
    @State private var completed = false
    private var source: String {
        #"""
        **相邻变化** \(\Delta S=S_B-S_A\) 与参考值。

        \[
        \begin{aligned}\text{相邻变化：}\quad &\hat d_t=g_\theta(X_t)-g_\theta(X_{t-1})\\
        \text{相对基线：}\quad &\hat R_t=g_\theta(X_t)-g_\theta(X_0)\end{aligned}
        \]

        | 方式 | 公式 |
        |---|---|
        | 加权分 | \(\sum w_i R_i/15+|x|\) |

        \[\begin{pmatrix}1&2\\3&4\end{pmatrix}\]

        """# + (completed ? #"完整 \(\frac{a}{b}\)，回退 \(\unknownCommand{x}\)"# : #"未完成 \(\frac{a}"#)
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Button("Complete") { completed = true }.accessibilityIdentifier("math-complete")
                MarkdownMessage(text: source, streaming: !completed).environment(\.orbisFileActions, store.transfers)
            }.padding(20)
        }.background(OrbisPalette(scheme).base).foregroundStyle(OrbisPalette(scheme).text)
    }
}

/// Uses production buttons with no network or navigation, for cancellation and frame review.
struct ActionFeedbackPreview: View {
    @Environment(\.colorScheme) private var scheme
    @State private var count = 0
    @State private var enabled = true
    private let symbols = ["gearshape", "clock.arrow.circlepath", "arrow.clockwise", "arrow.down.to.line"]
    private let labels = ["设置", "历史", "刷新", "下载"]
    var body: some View {
        VStack(spacing: 32) {
            Text("\(count)").accessibilityIdentifier("feedback-count")
            HStack(spacing: 12) {
                ForEach(symbols.indices, id: \.self) { index in
                    OrbisIconButton(symbol: symbols[index], label: labels[index]) { count += 1 }
                        .disabled(!enabled)
                }
            }
            Button(enabled ? "禁用按钮" : "启用按钮") { enabled.toggle() }
            Spacer().frame(height: 160)
        }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(OrbisPalette(scheme).base)
    }
}

private struct PreviewRevealTimeKey: EnvironmentKey {
    static let defaultValue: TimeInterval? = nil
}

extension EnvironmentValues {
    var previewRevealTime: TimeInterval? {
        get { self[PreviewRevealTimeKey.self] }
        set { self[PreviewRevealTimeKey.self] = newValue }
    }
}

/// Drives the production renderer at exact instants, including across newly mounted blocks.
struct StreamingRevealPreview: View {
    @EnvironmentObject private var store: OrbisStore
    @State private var stage = 0
    private var text: String {
        "BASE" + (stage >= 1 ? String(repeating: "A", count: 70) : "") +
            (stage >= 2 ? "\n\nSECOND\n\n- THIRD\n\n```text\nFOURTH\n```" : "")
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            Button("下一帧 \(stage)") { stage = min(5, stage + 1) }
                .accessibilityIdentifier("reveal-next-frame")
            MarkdownMessage(text: text, streaming: stage < 4)
                .environment(\.orbisFileActions, store.transfers)
                .environment(\.previewRevealTime, [0, 1, 1.05, 1.08, 1.2, 2][stage])
            Spacer()
        }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Color.white).foregroundStyle(Color.black)
    }
}

/// Production reply surface in an isolated fixture, with explicit append / rewrite / remount.
struct ReplyCardMotionPreview: View {
    @EnvironmentObject private var store: OrbisStore
    @Environment(\.colorScheme) private var scheme
    @State private var text = "FIRST"
    @State private var showNew = false
    @State private var arrivals = ReplyCardArrivals()
    @State private var expanded = false
    @StateObject private var disclosureFrames = PreviewLayoutFrameProbe()
    private var measuresDisclosure: Bool { ProcessInfo.processInfo.arguments.contains("--preview-reply-disclosure") }
    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                Button("Append") {
                    if measuresDisclosure { disclosureFrames.begin() }
                    text += "\nSECOND\nTHIRD\nFOURTH"
                }.accessibilityIdentifier("reply-append")
                Button("Rewrite") { text = "REWRITTEN" }.accessibilityIdentifier("reply-rewrite")
                Button("New") {
                    let now = ProcessInfo.processInfo.systemUptime
                    arrivals.observe(rows: [], ready: true, following: true, now: now)
                    arrivals.observe(rows: [("new", ["new"])], ready: true, following: true, now: now)
                    showNew = true
                }.accessibilityIdentifier("reply-new")
            }
            if measuresDisclosure {
                Button("Toggle tool") { disclosureFrames.begin(); expanded.toggle() }
                    .accessibilityIdentifier("reply-disclosure-toggle")
                Text(disclosureFrames.report).font(.system(size: 1)).frame(height: 1)
                    .accessibilityIdentifier("reply-disclosure-frames")
            }
            VStack(alignment: .leading, spacing: 12) {
                Text("ANCHOR").accessibilityIdentifier("reply-anchor")
                if measuresDisclosure {
                    // Couple the source and natural-size update in this layout fixture;
                    // Markdown parsing/reveal has its own asynchronous presentation tests.
                    Text(text)
                } else {
                    MarkdownMessage(text: text, streaming: true)
                }
                if measuresDisclosure {
                    OrbisCollapse(expanded: expanded) {
                        Text((1...8).map { "Tool output \($0)" }.joined(separator: "\n"))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
                .modifier(OrbisReplyCard(id: "old", parts: [.init(id: "text", text: text)], live: true, arrivals: nil))
                .background { if measuresDisclosure { PreviewLayoutFrameView(probe: disclosureFrames) } }
                .accessibilityElement(children: .contain).accessibilityIdentifier("reply-card")
            if showNew {
                VStack(alignment: .leading) { Text("NEW FIRST\nNEW SECOND\nNEW THIRD") }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .modifier(OrbisReplyCard(id: "new", parts: [.init(id: "new", text: "new")], live: true, arrivals: arrivals))
                    .accessibilityElement(children: .contain).accessibilityIdentifier("reply-new-card")
            }
            Spacer()
        }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(OrbisPalette(scheme).base)
            .environment(\.orbisFileActions, store.transfers)
    }
}

/// CHAT-PAGING-08: feed exact pull values without XCTest releasing the pointer
/// before inspecting the threshold. Use the same progress pill as the transcript.
struct HistoryStatusMotionPreview: View {
    @Environment(\.colorScheme) private var scheme
    @State private var stage = 0
    @StateObject private var frames = PreviewLayoutFrameProbe()
    private let progress: [CGFloat] = [0.25, 0.7, 1, 0.7, 1, 1]
    private let narrow = ProcessInfo.processInfo.arguments.contains("--preview-narrow-history-status")

    var body: some View {
        VStack(spacing: 20) {
            Button("Advance history status") {
                frames.begin()
                stage += 1
            }.disabled(stage == progress.count - 1)
                .accessibilityIdentifier("history-motion-advance")
            Text(frames.report).font(.system(size: 1)).frame(height: 1)
                .accessibilityIdentifier("history-motion-frames")
            ChatHistoryProgress(loading: stage == progress.count - 1, pullProgress: { progress[stage] })
                .background { PreviewLayoutFrameView(probe: frames) }
                .frame(width: narrow ? 150 : nil)
            Spacer()
        }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(OrbisPalette(scheme).base)
    }
}

/// Sample actual laid-out bounds across an animation (SC89, CHAT-PAGING-08).
/// XCTest waits for idle after a tap, so endpoint snapshots alone miss a jump or reversal.
private final class PreviewLayoutFrameProbe: NSObject, ObservableObject {
    @Published private(set) var report = "idle"
    weak var view: UIView?
    private var link: CADisplayLink?
    private var samples: [[Double]] = []
    private var generation = 0

    func begin() {
        link?.invalidate()
        generation += 1
        let current = generation
        report = "recording"
        samples = []; sample()
        let link = CADisplayLink(target: self, selector: #selector(sample))
        link.add(to: .main, forMode: .common)
        self.link = link
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            guard let self, self.generation == current else { return }
            self.sample(); self.link?.invalidate(); self.link = nil
            if let data = try? JSONSerialization.data(withJSONObject: self.samples),
               let text = String(data: data, encoding: .utf8) { self.report = text }
        }
    }

    @objc private func sample() {
        guard let view, view.window != nil else { return }
        let frame = view.convert(view.bounds, to: nil)
        samples.append([Double(frame.minY), Double(frame.width), Double(frame.height)])
    }
}

private struct PreviewLayoutFrameView: UIViewRepresentable {
    let probe: PreviewLayoutFrameProbe
    func makeUIView(context: Context) -> UIView {
        let view = UIView(); view.isUserInteractionEnabled = false
        probe.view = view
        return view
    }
    func updateUIView(_ view: UIView, context: Context) { probe.view = view }
}

@MainActor
enum PreviewViewportUpdates {
    static var schedule: (() -> Void)?
    static var advance: (() -> Void)?
    static var changeList: ((String) -> Void)?
}

/// SC90: record the native viewport during the real jump button action. Publishing
/// only after sampling avoids adding per-frame SwiftUI updates to the measured path.
@MainActor
final class PreviewChatScrollProbe: NSObject, ObservableObject {
    static let shared = PreviewChatScrollProbe()
    static let enabled = ProcessInfo.processInfo.arguments.contains("--preview-scroll-frames") || PreviewChatAnchorCandidate.enabled
    @Published private(set) var report = "idle"
    weak var scroll: UIScrollView?
    var nativeCells: (() -> [String: [Double]])?
    var nativeQuestionAnimationStarted: ((ChatViewportPolicy.Request) -> Void)?
    var nativeAnimationIsRunning: (() -> Bool)?
    private weak var flight: MessageSendFlight?
    private var link: CADisplayLink?
    private var samples: [[String: Any]] = []
    private var started: CFTimeInterval = 0
    private var generation = 0
    private var requestPreemption: [String: Any]?

    func bind(flight: MessageSendFlight) {
        guard Self.enabled else { return }
        self.flight = flight
    }

    // IOS-CHAT-13: XCUI waits for native animations before its next tap. Schedule
    // the second real policy action while the first native animator is running.
    func armQuestionPreemption(_ controller: ChatViewportController) {
        guard ProcessInfo.processInfo.arguments.contains("--preview-question-preemption") else { return }
        nativeQuestionAnimationStarted = { [weak self, weak controller] request in
            guard let self, let controller, controller.owns(request), let flight = self.flight else { return }
            self.nativeQuestionAnimationStarted = nil
            self.begin(flight: flight)
            let current = self.generation
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self, weak controller] in
                guard let self, let controller, self.generation == current,
                      controller.owns(request), let scroll = self.scroll else { return }
                let oldAnimating = self.nativeAnimationIsRunning?() ?? false
                let issuedAt = CACurrentMediaTime() - self.started
                let issuedOffset = scroll.layer.presentation()?.bounds.origin.y ?? scroll.contentOffset.y
                controller.update { $0.jumpToLatest() }
                self.requestPreemption = ["issuedAt": issuedAt, "issuedOffset": Double(issuedOffset),
                    "oldAnimating": oldAnimating, "questionSequence": request.sequence,
                    "latestSequence": controller.request?.sequence ?? -1,
                    "contextGeneration": request.contextGeneration,
                    "latestContextGeneration": controller.request?.contextGeneration ?? -1]
                self.sample()
            }
        }
    }

    var diagnosticRows: [String: [Double]] {
        guard let scroll else { return [:] }
        let viewport = scroll.convert(scroll.bounds, to: nil)
        var frames: [String: [Double]] = [:]
        for (id, anchor) in flight?.targets ?? [:] where frames.count < 24 {
            let frame = anchor.frame
            if frame.intersects(viewport) {
                frames[id] = [Double(frame.minY), Double(frame.height)]
            }
        }
        return frames
    }

    func beginBound() {
        guard let flight else { return }
        begin(flight: flight)
    }

    func begin(flight: MessageSendFlight) {
        guard ProcessInfo.processInfo.arguments.contains("--preview-scroll-frames") else { return }
        self.flight = flight
        link?.invalidate(); generation += 1
        let current = generation
        report = "recording"; samples = []; requestPreemption = nil; started = CACurrentMediaTime(); sample()
        let link = CADisplayLink(target: self, selector: #selector(sample))
        link.add(to: .main, forMode: .common); self.link = link
        if ProcessInfo.processInfo.arguments.contains("--preview-jump-updates") {
            Task { @MainActor [weak self] in
                for _ in 0..<3 {
                    try? await Task.sleep(nanoseconds: 80_000_000)
                    guard self?.generation == current else { return }
                    PreviewViewportUpdates.advance?()
                }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self, self.generation == current else { return }
            self.sample(); self.link?.invalidate(); self.link = nil
            if let data = try? JSONSerialization.data(withJSONObject: self.samples),
               let text = String(data: data, encoding: .utf8) { self.report = text }
        }
    }

    @objc private func sample() {
        guard let scroll, scroll.window != nil else { return }
        let offset = scroll.layer.presentation()?.bounds.origin.y ?? scroll.contentOffset.y
        let bottom = scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height
        var frames: [String: [Double]] = [:]
        let viewport = scroll.convert(scroll.bounds, to: nil)
        // Reuse the production row anchors; adding background views per lazy row
        // would change the hierarchy being measured and its accessibility behavior.
        for (id, anchor) in flight?.targets ?? [:] {
            let frame = anchor.frame
            if frame.intersects(viewport) {
                frames[id] = [Double(frame.minY), Double(frame.width), Double(frame.height)]
            }
        }
        var frame: [String: Any] = ["time": CACurrentMediaTime() - started, "offset": Double(offset), "bottom": Double(bottom),
                        "width": Double(scroll.bounds.width), "height": Double(scroll.bounds.height), "rows": frames,
                        "cells": nativeCells?() ?? [:]]
        frame["safeArea"] = [Double(scroll.safeAreaInsets.top), Double(scroll.safeAreaInsets.left),
                             Double(scroll.safeAreaInsets.bottom), Double(scroll.safeAreaInsets.right)]
        frame["adjustedInsets"] = [Double(scroll.adjustedContentInset.top), Double(scroll.adjustedContentInset.left),
                                   Double(scroll.adjustedContentInset.bottom), Double(scroll.adjustedContentInset.right)]
        if let requestPreemption { frame["requestPreemption"] = requestPreemption }
        samples.append(frame)
    }
}

/// IOS-CHAT-06: exactly one candidate per run, with a baseline if arguments are
/// ambiguous. These switches and fixtures do not exist in Release builds.
enum PreviewChatAnchorCandidate: String {
    case baseline, readingTop = "reading-top", unboundReading = "unbound-reading", belowOnly = "below-only"

    private static let arguments = ProcessInfo.processInfo.arguments
    static let enabled = arguments.contains("--preview-anchor-diagnostics") ||
        arguments.contains { $0.hasPrefix("--preview-anchor-candidate=") }
    static let selected: Self = {
        let values = arguments.filter { $0.hasPrefix("--preview-anchor-candidate=") }
        guard values.count == 1, let value = values[0].split(separator: "=", maxSplits: 1).last,
              let candidate = Self(rawValue: String(value)) else { return .baseline }
        return candidate
    }()
}

/// Captures only the opted-in native scroll view. It never changes its offset,
/// bindings or content, and publishes a report only after the sample window.
@MainActor
final class PreviewChatAnchorDiagnostics: ObservableObject {
    static let shared = PreviewChatAnchorDiagnostics()
    @Published private(set) var report = "idle"
    private var following: Bool?
    private var positionState = "unreported"
    private var samples: [[String: Any]] = []
    private var sourceSequence = 0
    private var started: TimeInterval?
    private var task: Task<Void, Never>?
    private weak var viewport: ChatViewportController?

    func viewportStopped(_ controller: ChatViewportController) {
        guard PreviewChatAnchorCandidate.enabled else { return }
        viewport = controller
        record("interaction.idle")
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(50))
            guard let self, !Task.isCancelled else { return }
            self.record("interaction.after.50ms")
            self.publish()
        }
    }

    func positionChanged(following: Bool, state: @autoclosure () -> String) {
        guard PreviewChatAnchorCandidate.enabled else { return }
        let state = state()
        guard self.following != following || positionState != state else { return }
        self.following = following; positionState = state
        record("position")
    }

    func sourceWillUpdate() {
        guard PreviewChatAnchorCandidate.enabled else { return }
        task?.cancel(); task = nil
        sourceSequence += 1
        record("source.before")
    }

    func sourceDidUpdate() {
        guard PreviewChatAnchorCandidate.enabled else { return }
        record("source.enqueued")
        let generation = sourceSequence
        task = Task { [weak self] in
            await Task.yield()
            guard let self, !Task.isCancelled, self.sourceSequence == generation else { return }
            self.record("source.afterYield")
            for (delay, label) in [(16, "16ms"), (34, "50ms"), (150, "200ms"), (300, "500ms")] {
                do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
                guard !Task.isCancelled, self.sourceSequence == generation else { return }
                self.record("source.after.\(label)")
            }
            self.publish()
            self.task = nil
        }
    }

    private func publish() {
        if let data = try? JSONSerialization.data(withJSONObject: samples, options: [.sortedKeys]),
           let report = String(data: data, encoding: .utf8) { self.report = report }
    }

    private func record(_ reason: String) {
        guard let scroll = PreviewChatScrollProbe.shared.scroll else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if started == nil { started = now }
        samples.append(["reason": reason, "sequence": sourceSequence, "time": now - (started ?? now),
                        "candidate": PreviewChatAnchorCandidate.selected.rawValue,
                        "offset": Double(scroll.contentOffset.y), "contentHeight": Double(scroll.contentSize.height),
                        "viewportHeight": Double(scroll.bounds.height),
                        "clipsToBounds": scroll.clipsToBounds,
                        "insetTop": Double(scroll.adjustedContentInset.top),
                        "insetBottom": Double(scroll.adjustedContentInset.bottom),
                        "following": following.map { $0 as Any } ?? NSNull(),
                        "position": positionState,
                        "policy": viewport.map { controller in
                            ["mode": String(describing: controller.policy.mode),
                             "hasPositioned": controller.policy.hasPositioned,
                             "hasBrowsed": controller.policy.hasBrowsed,
                             "towardEarlier": controller.policy.lastScrollTowardEarlier,
                             "questionOutside": controller.policy.questionOutsideViewport,
                             "questionID": controller.readingQuestion?.messageId ?? "",
                             "hasVisibleRows": controller.readingRowID != nil,
                             "showReminder": controller.showQuestionReminder] as [String: Any]
                        } ?? [:],
                        "tracking": scroll.isTracking, "dragging": scroll.isDragging,
                        "decelerating": scroll.isDecelerating,
                        "rows": PreviewChatScrollProbe.shared.diagnosticRows])
        if samples.count > 256 { samples.removeFirst(samples.count - 256) }
    }
}

struct PreviewChatAnchorDiagnosticReport: View {
    @ObservedObject private var diagnostics = PreviewChatAnchorDiagnostics.shared
    var body: some View {
        Text(diagnostics.report).font(.system(size: 1)).foregroundStyle(.clear)
            .accessibilityIdentifier("preview-anchor-diagnostics")
            .accessibilityLabel("anchor-diagnostics").accessibilityValue(diagnostics.report)
            .allowsHitTesting(false)
    }
}

@MainActor
final class PreviewHomeRefreshProbe: ObservableObject {
    static let shared = PreviewHomeRefreshProbe()
    @Published var reads = 0
}

struct PreviewHomeRefreshReport: View {
    @ObservedObject private var probe = PreviewHomeRefreshProbe.shared
    var body: some View {
        Text(String(probe.reads)).font(.system(size: 1)).foregroundStyle(.clear)
            .accessibilityIdentifier("preview-home-model-reads")
            .allowsHitTesting(false)
    }
}

// Explicit launch arguments opt into isolated, in-memory fixtures for UI review.
// They never read Keychain, connect to a real Host, or persist preview content.
@MainActor
func makePreviewStore(screen: String) -> OrbisStore {
    PreviewHomeRefreshProbe.shared.reads = 0
    ChatLifecycleProbe.shared.reset()
    PreviewHistoryPrependProbe.shared.reset()
    let transport = PreviewTransport(screen: screen)
    PreviewViewportUpdates.schedule = screen == "viewport" && (ProcessInfo.processInfo.arguments.contains("--preview-viewport-drag") || ChatLifecycleProbe.enabled)
        ? { [weak transport] in transport?.scheduleViewportBatch() } : nil
    PreviewViewportUpdates.advance = screen == "viewport" ? { [weak transport] in transport?.advanceViewport() }
        : screen == "changes" && ProcessInfo.processInfo.arguments.contains("--preview-change-anchor-handoff")
        ? { [weak transport] in transport?.handOffChangeAnchor() } : nil
    // `--preview-hosts=2` pairs a second computer, to review how several computers are switched.
    let twoHosts = ProcessInfo.processInfo.arguments.contains("--preview-hosts=2")
    // PERF-12: persist like the shipping app (`UserDefaults.standard`) so a profile includes what a
    // keystroke's draft write triggers; preview drafts start empty and files stay temporary.
    let standardPreferences = ProcessInfo.processInfo.arguments.contains("--preview-standard-preferences")
    if standardPreferences { UserDefaults.standard.removeObject(forKey: "orbis.sessionDrafts") }
    let browserPreferences = screen == "downloads" && ProcessInfo.processInfo.arguments.contains("--preview-download-browser")
    let unifiedPhantomPreview = ProcessInfo.processInfo.arguments.contains("--preview-unified-codex-phantom-regression")
    let phantomSuite = "orbis.preview.unified-codex-phantom"
    let preferences = unifiedPhantomPreview ? UserDefaults(suiteName: phantomSuite)
        : browserPreferences ? UserDefaults(suiteName: "orbis.preview.download-browser")
        : (standardPreferences ? UserDefaults.standard : nil)
    if browserPreferences { preferences?.removePersistentDomain(forName: "orbis.preview.download-browser") }
    let previewSecure = PreviewStorage(empty: screen == "pairing", twoHosts: twoHosts)
    if unifiedPhantomPreview {
        preferences?.removePersistentDomain(forName: phantomSuite)
        if let host = previewSecure.hosts.first, let preferences {
            let catalogA = "codex-history:" + String(repeating: "a", count: 64)
            let catalogB = "codex-history:" + String(repeating: "b", count: 64)
            let catalogC = "codex-history:" + String(repeating: "c", count: 64)
            let polluted: [SessionSummary] = [
                SessionSummary(sessionId: catalogA, name: "项目A会话", cwd: "/Projects/orbis", createdAt: 100, modifiedAt: 500,
                               messageCount: 5, agentKind: "codex", modelProvider: "openai", codexLaunchModes: [.desktop, .terminal]),
                SessionSummary(sessionId: "codex-desktop:thread-a", name: "项目A会话", cwd: "/Projects/orbis", createdAt: 0, modifiedAt: 0,
                               messageCount: 0, agentKind: nil, cachedDisplayName: "项目A会话"),
                SessionSummary(sessionId: catalogB, name: "升级数据库索引", cwd: "/Projects/orbis", createdAt: 150, modifiedAt: 450,
                               messageCount: 4, agentKind: "codex", modelProvider: "openai", codexLaunchModes: [.desktop]),
                SessionSummary(sessionId: "019c-bare-thread-b", name: "升级数据库索引", cwd: "/Projects/orbis", createdAt: 0, modifiedAt: 0,
                               messageCount: 0, agentKind: nil, cachedDisplayName: "升级数据库索引"),
                SessionSummary(sessionId: catalogC, name: "双模式恢复验证", cwd: "/Projects/orbis", createdAt: 120, modifiedAt: 420,
                               messageCount: 3, agentKind: "codex", modelProvider: "openai", codexLaunchModes: [.desktop, .terminal]),
                SessionSummary(sessionId: "019c-orphan-stub", name: "旧改名前孤儿残影", cwd: "/Projects/orbis", createdAt: 0, modifiedAt: 0,
                               messageCount: 0, agentKind: nil, cachedDisplayName: "旧改名前孤儿残影"),
                SessionSummary(sessionId: "legacy-pi-1", name: "旧版无类型 Pi 会话", cwd: "/Projects/orbis", createdAt: 50, modifiedAt: 300,
                               messageCount: 2, agentKind: nil),
                SessionSummary(sessionId: "real-pi-1", name: "真正的 Pi 会话", cwd: "/Projects/orbis", createdAt: 90, modifiedAt: 350,
                               messageCount: 2, agentKind: "pi"),
            ]
            if let encoded = try? JSONEncoder().encode(polluted) {
                preferences.set(encoded, forKey: "orbis.sessionDirectory." + hostKeyPrefix(host))
            }
        }
    }
    let store = OrbisStore(secure: previewSecure, preferences: preferences,
                           transferRoot: preferences == nil ? nil : FileManager.default.temporaryDirectory.appendingPathComponent("orbis-preview-" + UUID().uuidString),
                           transportFactory: { pairing in pairing.hostId == "preview-host" ? transport : PreviewTransport(screen: screen, variant: 1) },
                           followsSharedDisplaySettings: preferences == nil)
    PreviewViewportUpdates.changeList = { [weak store, weak transport] operation in
        transport?.changeList(operation)
        store?.refresh()
    }
    if screen == "slash" {
        Task { @MainActor in
            for _ in 0..<10 where store.selectedRuntime == nil { await Task.yield() }
            if let runtime = store.selectedRuntime { store.saveDraft("/", for: runtime) }
        }
    }
    if ProcessInfo.processInfo.arguments.contains("--preview-long-composer-draft") {
        // IOS-CHAT-03: exercise the real six-line editor with a long Chinese draft
        // without making keyboard injection part of the layout measurement interval.
        Task { @MainActor in
            for _ in 0..<100 where store.selectedRuntime?.sessionId == nil { try? await Task.sleep(nanoseconds: 50_000_000) }
            if let runtime = store.selectedRuntime { store.saveDraft(String(repeating: "跨平台会话输入保持稳定，", count: 24), for: runtime) }
        }
    }
    transport.launchGate = { [weak store] in
        // LAUNCH-FIRST-01 queues the draft's first message immediately on launch;
        // wait until a follow-up message is sent while launching before coming online.
        (store?.pendingSends.items.filter { if case .waiting = $0.state { return true }; return false }.count ?? 0) >= 2
    }
    if screen == "chat" || ProcessInfo.processInfo.arguments.contains("--preview-host-bot"),
       let mode = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--preview-upload-waiting") }) {
        // 夹具（ADR-0049 §6.1–§6.2）：输入框挂一个正在上传的图片；带着它发出消息后推进进度，
        // 再完成上传（`--preview-upload-waiting`）或失败（`--preview-upload-waiting=fail`）。
        Task { @MainActor in await previewUploadWhileWaiting(store, failing: mode.hasSuffix("=fail")) }
    }
    if screen == "chat", ProcessInfo.processInfo.arguments.contains("--preview-model-switch") {
        // 夹具：聊天页稳定后切换模型；电脑端只回执、不改模型领域，选择保持“切换中”（ADR-0049 §6.7）。
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            store.executeSlash("model", args: "model-a")
        }
    }
    if ProcessInfo.processInfo.arguments.contains("--preview-f4-banner") ||
       ProcessInfo.processInfo.arguments.contains("--preview-f3-toast") {
        let showBanner = ProcessInfo.processInfo.arguments.contains("--preview-f4-banner")
        let showToast = ProcessInfo.processInfo.arguments.contains("--preview-f3-toast")
        Task { @MainActor in
            // `device.ready` clears recovered banners. Inject only after it publishes the preview runtime.
            for _ in 0..<100 where store.selectedRuntime == nil { try? await Task.sleep(for: .milliseconds(50)) }
            guard store.selectedRuntime != nil else { return }
            if showBanner {
                store.presentFeedback(.banner, L10n.tr("这台手机的配对已失效"), condition: .pairing, action: .pair)
            }
            if showToast {
                store.presentFeedback(.toast, L10n.tr("草稿已保留"), action: .restoreDraft)
            }
        }
    }
    if ProcessInfo.processInfo.arguments.contains("--preview-offline-downloads") {
        let hostId = previewSecure.hosts.first?.hostId ?? "preview-host"
        let baseDir = "/Projects/orbis/outputs"
        store.transfers.previewSeedCompletedDownload(
            id: "offline-dashboard",
            hostId: hostId,
            sourcePath: "\(baseDir)/dashboard.html",
            name: "dashboard.html",
            data: Data(PreviewTransport.sharedWorkspaceDashboardHTML.utf8)
        )
        store.transfers.previewSeedCompletedDownload(
            id: "offline-walkthrough",
            hostId: hostId,
            sourcePath: "\(baseDir)/walkthrough.md",
            name: "walkthrough.md",
            data: Data(PreviewTransport.sharedWorkspaceWalkthroughMD.utf8)
        )
        store.transfers.previewSeedCompletedDownload(
            id: "offline-styles",
            hostId: hostId,
            sourcePath: "\(baseDir)/styles.css",
            name: "styles.css",
            data: Data(PreviewTransport.sharedWorkspaceDashboardCSS.utf8)
        )
        store.transfers.previewSeedCompletedDownload(
            id: "offline-chart",
            hostId: hostId,
            sourcePath: "\(baseDir)/chart.png",
            name: "chart.png",
            data: PreviewTransport.sharedWorkspaceChartPNG
        )
        store.transfers.previewSeedCompletedDownload(
            id: "offline-detail",
            hostId: hostId,
            sourcePath: "\(baseDir)/detail.md",
            name: "detail.md",
            data: Data(PreviewTransport.sharedWorkspaceDetailMD.utf8)
        )
        store.transfers.previewSeedCompletedDownload(
            id: "offline-plain",
            hostId: hostId,
            sourcePath: "\(baseDir)/standalone.txt",
            name: "standalone.txt",
            data: Data("Plain offline note without dependencies.".utf8)
        )
    }
    if PreviewHistoryPrependProbe.enabled { PreviewHistoryPrependProbe.shared.bind(store.chatScreens) }
    return store
}

/// IOS-CHAT-13: hold a real history response until the test records a native text
/// anchor, then observe the Store's acknowledgement of that exact sync operation.
@MainActor
private final class PreviewHistoryPrependProbe: ObservableObject {
    static let shared = PreviewHistoryPrependProbe()
    static var enabled: Bool { ProcessInfo.processInfo.arguments.contains("--preview-history-prepend") }
    @Published private(set) var report = ""
    private(set) weak var screenModel: ChatScreenModel?
    private var pending: (() -> Void)?
    private var requests = 0
    private var responses = 0
    private var syncId = "none"
    private var beforeEntryId = "none"
    private var targetLeafId = "none"
    private var ackSyncId = "none"
    private var ack = "none"
    private var responseRange = "none"
    private var responseMode = "none"
    private var responseSelection = "none"
    private var responseCount = 0
    private var error = "none"
    var canDeliver: Bool { pending != nil }

    func bind(_ model: ChatScreenModel) { screenModel = model }
    func reset() {
        screenModel = nil
        pending = nil; requests = 0; responses = 0; syncId = "none"
        beforeEntryId = "none"; targetLeafId = "none"; ackSyncId = "none"; ack = "none"
        responseRange = "none"; responseMode = "none"; responseSelection = "none"; responseCount = 0; error = "none"
        publish()
    }
    func queued(_ command: [String: Any], deliver: @escaping () -> Void) {
        requests += 1
        guard requests == 1, let id = command["syncId"] as? String, !id.isEmpty,
              command["range"] as? String == "history", command["sessionId"] as? String == "session-1",
              let before = command["beforeEntryId"] as? String, before == "history-entry-21",
              let target = command["targetLeafId"] as? String, target == "history-entry-32" else {
            error = "unexpected-history-request"; publish(); return
        }
        syncId = id; beforeEntryId = before; targetLeafId = target; pending = deliver; publish()
    }
    func deliver() {
        guard let deliver = pending else { return }
        pending = nil
        PreviewChatScrollProbe.shared.beginBound()
        deliver()
        publish()
    }
    func responded(_ snapshot: [String: Any]) {
        responses += 1
        responseRange = snapshot["range"] as? String ?? "none"
        responseMode = snapshot["mode"] as? String ?? "none"
        responseSelection = snapshot["selection"] == nil ? "absent" : "present"
        responseCount = (snapshot["entries"] as? [[String: Any]])?.count ?? 0
        if snapshot["syncId"] as? String != syncId { error = "response-sync-mismatch" }
        publish()
    }
    func acknowledged(_ command: [String: Any]) {
        guard command["syncId"] as? String == syncId else { return }
        ackSyncId = command["syncId"] as? String ?? "none"
        ack = command["result"] as? String ?? "missing"
        publish()
    }
    private func publish() {
        report = "requests=\(requests);responses=\(responses);before=\(beforeEntryId);target=\(targetLeafId);sync=\(syncId);ackSync=\(ackSyncId);ack=\(ack);range=\(responseRange);mode=\(responseMode);selection=\(responseSelection);entries=\(responseCount);error=\(error)"
    }
}

private struct PreviewHistoryPrependControl: View {
    @ObservedObject private var probe = PreviewHistoryPrependProbe.shared
    var body: some View {
        // Read the same observed regional value as ChatTranscriptView. A Store
        // acknowledgement can precede its async projection and screen publication.
        let rows = probe.screenModel?.transcript.transcript.rows ?? []
        let messageIds = rows.flatMap { $0.messages.map(\.messageId) }
        let published = ";publishedRows=\(rows.count);publishedMessages=\(messageIds.count);publishedHistory20=\(messageIds.contains("history-message-20"))"
        Button("Deliver older page") { probe.deliver() }
            .font(.system(size: 10)).frame(minHeight: 44)
            .accessibilityIdentifier("preview-history-deliver")
            .accessibilityValue(probe.report + published)
            .disabled(!probe.canDeliver)
    }
}

@MainActor
private func previewUploadWhileWaiting(_ store: OrbisStore, failing: Bool) async {
    for _ in 0..<100 where store.selectedRuntime?.sessionId == nil { try? await Task.sleep(nanoseconds: 50_000_000) }
    guard let runtime = store.selectedRuntime, let hostId = store.selectedHostId else { return }
    let id = UUID().uuidString
    let url = store.transfers.previewStagingURL(id)
    let image = UIGraphicsImageRenderer(size: CGSize(width: 120, height: 120)).pngData { context in
        UIColor(red: 0.36, green: 0.55, blue: 0.95, alpha: 1).setFill(); context.fill(CGRect(x: 0, y: 0, width: 120, height: 120))
        UIColor(red: 0.98, green: 0.78, blue: 0.32, alpha: 1).setFill(); context.cgContext.fillEllipse(in: CGRect(x: 30, y: 30, width: 60, height: 60))
    }
    try? image.write(to: url)
    let size: Int64 = 4_200_000
    store.transfers.previewBeginUpload(FileTransfer(id: id, hostKey: store.transfers.hostKey, hostId: hostId, runtimeId: runtime.runtimeId,
        sessionId: runtime.sessionId, direction: "upload", name: "截图.png", size: size, received: size / 10,
        sha256: SHA256.hash(data: image).map { String(format: "%02x", $0) }.joined(),
        localPath: url.path, remotePath: "/Projects/orbis/.orbis-uploads/aaaa", status: "uploading"))
    // 等用户带着它发出消息，再推进；没有发出则一直停在上传中。
    while !store.pendingSends.items.contains(where: { $0.uploadIds.contains(id) }) { try? await Task.sleep(nanoseconds: 200_000_000) }
    for step in 1...3 {
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        store.transfers.previewProgress(id, received: size * Int64(step * 3) / 10)
    }
    // 失败路径要演示“后一条不越过前一条”：等用户再发一条纯文本（最多 60 秒）再让上传失败。
    for _ in 0..<300 where failing && !store.pendingSends.items.contains(where: { $0.uploadIds.isEmpty }) {
        try? await Task.sleep(nanoseconds: 200_000_000)
    }
    // 留足时间让审阅 / 自动化看到后一条排在前一条之后。
    try? await Task.sleep(nanoseconds: failing ? 4_000_000_000 : 1_500_000_000)
    if failing { store.transfers.previewFailUpload(id, message: "网络中断") }
    else { store.transfers.previewFinishUpload(id, remotePath: "/Projects/orbis/.orbis-uploads/aaaa/截图.png") }
}

private final class PreviewStorage: SecureStorage {
    var hosts: [HostPairing]
    init(empty: Bool, twoHosts: Bool = false) {
        let longHostName = ProcessInfo.processInfo.arguments.contains("--preview-bot-sidebar-long")
        hosts = empty ? [] : [HostPairing(hostId: "preview-host", hostName: longHostName ? "MacBook Pro M4 Max · 设计与研发主力工作站" : "工作电脑", hostPub: Base64URL.encode(Data(repeating: 2, count: 32)),
            pskRoot: Base64URL.encode(Data(repeating: 1, count: 32)), relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "preview-device", credential: "preview-only"), lan: [])]
        if twoHosts && !empty {
            hosts.append(HostPairing(hostId: "preview-host-2", hostName: "家里的电脑", hostPub: Base64URL.encode(Data(repeating: 4, count: 32)),
                pskRoot: Base64URL.encode(Data(repeating: 3, count: 32)), relay: RelayCredential(relayUrl: "wss://relay.example", deviceId: "preview-device-2", credential: "preview-only"), lan: []))
        }
    }
    func deviceIdentity() throws -> DeviceIdentity { .generate() }
    func savePairings(_ pairings: [HostPairing]) throws { hosts = pairings }
    func pairings() -> [HostPairing] { hosts }
}

@MainActor
private final class PreviewTransport: OrbisTransport {
    let screen: String
    /// 0 is the main fixture computer; 1 is a second computer with its own sessions.
    let variant: Int
    init(screen: String, variant: Int = 0) { self.screen = screen; self.variant = variant }
    var receive: (([String: Any], String?) -> Void)?
    var sequence = 0
    private var archivedSessionIds: Set<String> = []
    private var providerRevision = 1
    /// Each repeated subscription read reports one point less, so a refresh is observable.
    private var quotaReads = 0
    private var viewportTail = 0
    private var viewportSeeded = false
    private var fullEntryFailed = false
    private var viewportUpdates: Task<Void, Never>?
    private var viewportRows: Bool { ProcessInfo.processInfo.arguments.contains("--preview-viewport-rows") }
    private var keyboardStream: Bool { ProcessInfo.processInfo.arguments.contains("--preview-keyboard-stream") }
    private var keyboardLive: [[String: Any]] {
        guard keyboardStream else { return [] }
        let text = (1...80).map { "生成中正文 \($0)" } + (0..<viewportTail).map { "生成尾部 \($0 + 1)" }
        return [["message": message("keyboard-live", role: "assistant", text: text.joined(separator: "\n\n")),
                 "finished": false, "contentComplete": true]]
    }
    private var sourceSequence = 1
    private var homeReplayScheduled = false
    private var homeReadFailed = false
    private var listMutation = ""
    private var claudeIdentityStage = 0
    private var claudeIdentity: Bool { ProcessInfo.processInfo.arguments.contains("--preview-claude-identity") }
    private var historyPrepend: Bool { screen == "tool" && PreviewHistoryPrependProbe.enabled }
    /// IOS-CHAT-13-R5: prose after a tool call splits the final reply; its anchors move to the new card.
    private var changeAnchorHandedOff = false

    func changeList(_ operation: String) {
        listMutation = operation
        if operation == "insert" && screen != "drawer" {
            receive?(["type": "runtime.online", "runtime": ["runtimeId": "preview-new", "sessionId": "session-new",
                "sessionName": "新插入的会话", "name": "Codex", "cwd": "/Projects/orbis", "status": "idle", "agentKind": "codex"]], "ctl")
        } else if operation == "remove" && screen != "drawer" {
            receive?(["type": "runtime.offline", "runtimeId": "preview-codex"], "ctl")
        }
    }
    /// Messages sent from the composer in this preview; source checkpoints keep them after a re-sync.
    private var sentMessages: [[String: Any]] = []
    /// `--preview-launch-slow` 启动成功后上线的 Runtime → Session。
    private var launchedSessions: [String: String] = [:]
    /// `--preview-chat-image-thumbnails` 全屏预览传输缓存与校验状态。
    private var previewImageTransfers: [String: Data] = [:]
    private var chatImageThumbnailsFixture: Bool { ProcessInfo.processInfo.arguments.contains("--preview-chat-image-thumbnails") }
    /// `--preview-launch-slow`：启动页上已有等待中的消息时为 true。
    var launchGate: (() -> Bool)?
    /// `--preview-close=drop`：模拟断线与重连（同一配对、同一连接代次的回调）。
    private var dropConnection: (() -> Void)?
    private var reconnect: (() -> Void)?
    /// `--preview-send=pi` answers after a delay with a different id; `fail` rejects the send (ADR-0049).
    private var sendMode: String { ProcessInfo.processInfo.arguments.first { $0.hasPrefix("--preview-send=") }.map { String($0.dropFirst(15)) } ?? "codex" }
    private var slowSync: Bool { ProcessInfo.processInfo.arguments.contains("--preview-slow-sync") }
    private var compacting: Bool { ProcessInfo.processInfo.arguments.contains("--preview-compacting") }
    private var modelName: String { slowSync ? "A very long model name that needs truncation" : "GPT-5.4" }
    private var enabledProviders: [String: Set<String>] = ["codex": ["official"], "pi": ["official"], "claude": ["official"], "dsh": ["official"]]
    private var extensionRevision = 1
    private var mcpEnabledTargets: [String: Set<String>] = [
        "github": ["claude", "codex"],
        "remote-docs": ["claude"]
    ]
    private var skillEnabledTargets: [String: Set<String>] = [
        "orbis-release": ["claude", "codex", "pi"]
    ]
    private var extensionDrifted = true
    private var closedWorkbenchItems: Set<String> = []
    private var resolvedAsyncDecisionIds: Set<String> = []
    private var closedWorkbenchRecords: Set<String> = []
    private var botRevision = 1
    private var botActiveId = "default"
    private var botSoul = "优先在隔离分支完成改动并验证。"
    private var botMemory = "仓库根目录位于 /Projects/orbis。"
    private var botSessionId = "bot-session-1"
    private var botEnginesById: [String: String] = [
        "default": "claude",
        "reviewer": "codex",
        "design-guard": "orbis",
        "release-ops": "pi",
    ]
    private var botSchedules: [[String: Any]] = {
        guard ProcessInfo.processInfo.arguments.contains("--preview-bot-schedules") else { return [] }
        return [
            [
                "id": "sched-morning",
                "name": "晨间单测巡检",
                "enabled": true,
                "triggerKind": "recurring",
                "expression": "0 9 * * 1-5",
                "onceAt": NSNull(),
                "timezone": TimeZone.current.identifier,
                "preset": "weekdays",
                "hour": 9,
                "minute": 0,
                "actionKind": "foreman",
                "prompt": "检查 main 分支单测与脏工作树",
                "precheckCommand": "git status --porcelain | grep -q .",
                "nextRunAt": Int64(1800000000000),
                "lastRunAt": Int64(1799913600000),
                "lastRunStatus": "succeeded",
                "consecutiveFailures": 0,
                "recentRuns": [
                    [
                        "runId": "run-1",
                        "trigger": "scheduled",
                        "status": "succeeded",
                        "scheduledFor": Int64(1799913600000),
                        "startedAt": Int64(1799913601000),
                        "finishedAt": Int64(1799913615000),
                        "summary": "全部单测通过",
                    ],
                ],
                "createdAt": Int64(1799000000000),
                "updatedAt": Int64(1799913615000),
            ],
        ]
    }()
    private var resourceOrphanCleaned = false
    private var workspaceRenames: [String: String] = [:]
    private var previewDownloadPayloads: [String: Data] = [:]
    private var resourceTerminatedIds: Set<String> = []
    fileprivate static let sharedWorkspaceChartPNG: Data = {
        UIGraphicsImageRenderer(size: CGSize(width: 560, height: 320)).pngData { ctx in
            let bounds = CGRect(x: 0, y: 0, width: 560, height: 320)
            UIColor(red: 0.95, green: 0.97, blue: 0.99, alpha: 1).setFill()
            ctx.fill(bounds)

            let cardRect = CGRect(x: 20, y: 18, width: 520, height: 284)
            let cardPath = UIBezierPath(roundedRect: cardRect, cornerRadius: 18)
            UIColor.white.setFill()
            cardPath.fill()
            UIColor(red: 0.86, green: 0.89, blue: 0.94, alpha: 1).setStroke()
            cardPath.lineWidth = 1.5
            cardPath.stroke()

            let title = "Q4 吞吐与延迟趋势 (ms / req)" as NSString
            title.draw(at: CGPoint(x: 42, y: 34), withAttributes: [
                .font: UIFont.boldSystemFont(ofSize: 16),
                .foregroundColor: UIColor(red: 0.11, green: 0.15, blue: 0.24, alpha: 1),
            ])

            let plotLeft: CGFloat = 58
            let plotRight: CGFloat = 516
            let plotTop: CGFloat = 76
            let plotBottom: CGFloat = 258
            let plotHeight = plotBottom - plotTop

            let cg = ctx.cgContext
            cg.setStrokeColor(UIColor(red: 0.90, green: 0.92, blue: 0.96, alpha: 1).cgColor)
            cg.setLineWidth(1)
            for step in 1...3 {
                let y = plotBottom - plotHeight * CGFloat(step) / 4.0
                cg.move(to: CGPoint(x: plotLeft, y: y))
                cg.addLine(to: CGPoint(x: plotRight, y: y))
            }
            cg.strokePath()

            cg.setStrokeColor(UIColor(red: 0.36, green: 0.42, blue: 0.52, alpha: 1).cgColor)
            cg.setLineWidth(2)
            cg.move(to: CGPoint(x: plotLeft, y: plotTop - 4))
            cg.addLine(to: CGPoint(x: plotLeft, y: plotBottom))
            cg.addLine(to: CGPoint(x: plotRight, y: plotBottom))
            cg.strokePath()

            let bars: [(label: String, value: String, ratio: CGFloat, color: UIColor)] = [
                ("W1", "68", 0.42, UIColor(red: 0.25, green: 0.43, blue: 0.92, alpha: 1)),
                ("W2", "74", 0.56, UIColor(red: 0.31, green: 0.46, blue: 0.95, alpha: 1)),
                ("W3", "82", 0.70, UIColor(red: 0.08, green: 0.62, blue: 0.58, alpha: 1)),
                ("W4", "89", 0.80, UIColor(red: 0.05, green: 0.70, blue: 0.63, alpha: 1)),
                ("W5", "94", 0.88, UIColor(red: 0.94, green: 0.60, blue: 0.12, alpha: 1)),
                ("W6", "99", 0.95, UIColor(red: 0.96, green: 0.48, blue: 0.10, alpha: 1)),
            ]
            let barWidth: CGFloat = 46
            let spacing: CGFloat = 24
            let startX: CGFloat = plotLeft + 24
            for (idx, bar) in bars.enumerated() {
                let x = startX + CGFloat(idx) * (barWidth + spacing)
                let h = plotHeight * bar.ratio
                let rect = CGRect(x: x, y: plotBottom - h, width: barWidth, height: h)
                let path = UIBezierPath(roundedRect: rect, byRoundingCorners: [.topLeft, .topRight], cornerRadii: CGSize(width: 8, height: 8))
                bar.color.setFill()
                path.fill()
                (bar.value as NSString).draw(at: CGPoint(x: x + 12, y: rect.minY - 18), withAttributes: [
                    .font: UIFont.boldSystemFont(ofSize: 12),
                    .foregroundColor: bar.color,
                ])
                (bar.label as NSString).draw(at: CGPoint(x: x + 12, y: plotBottom + 8), withAttributes: [
                    .font: UIFont.systemFont(ofSize: 12, weight: .medium),
                    .foregroundColor: UIColor(red: 0.36, green: 0.42, blue: 0.52, alpha: 1),
                ])
            }
        }
    }()
    private var previewWorkspaceChartPNG: Data { Self.sharedWorkspaceChartPNG }
    fileprivate static var sharedWorkspaceDashboardHTML: String {
        """
        <!DOCTYPE html>
        <html lang="zh-CN">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Orbis Q4 性能分析报告</title>
          <link rel="stylesheet" href="./styles.css">
        </head>
        <body>
          <div class="container">
            <header class="hero">
              <span class="badge">LIVE PREVIEW · LOCAL ASSETS</span>
              <h1>Orbis Q4 性能分析报告</h1>
              <p class="subtitle">工作区离线安全沙箱已加载本地样式表与指标图表</p>
            </header>
            <section class="metrics">
              <div class="card">
                <div class="label">请求成功率</div>
                <div class="value accent">99.4% 成功率</div>
                <div class="delta">+1.2% 环比提升</div>
              </div>
              <div class="card">
                <div class="label">端到端中位延迟</div>
                <div class="value teal">42ms 延迟</div>
                <div class="delta">-18ms 路由优化</div>
              </div>
            </section>
            <section class="chart-panel">
              <h2>周度吞吐与延迟趋势</h2>
              <img src="./chart.png" alt="Metrics Chart">
              <p class="caption">本地依赖：./styles.css · ./chart.png</p>
            </section>
          </div>
        </body>
        </html>
        """
    }
    private var previewWorkspaceDashboardHTML: String { Self.sharedWorkspaceDashboardHTML }
    fileprivate static var sharedWorkspaceDashboardCSS: String {
        """
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
          font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
          background: #f2f5fb;
          color: #182033;
          padding: 16px;
          line-height: 1.5;
        }
        .container { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
        .hero {
          background: linear-gradient(135deg, #4338ca 0%, #6366f1 55%, #0ea5e9 100%);
          color: #ffffff;
          padding: 20px;
          border-radius: 18px;
          box-shadow: 0 10px 24px rgba(67, 56, 202, 0.25);
        }
        .badge {
          display: inline-block;
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.06em;
          background: rgba(255, 255, 255, 0.22);
          padding: 4px 10px;
          border-radius: 999px;
          margin-bottom: 10px;
        }
        .hero h1 { font-size: 22px; font-weight: 700; margin-bottom: 6px; }
        .subtitle { font-size: 13px; opacity: 0.92; }
        .metrics { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
        .card {
          background: #ffffff;
          border-radius: 16px;
          padding: 16px;
          box-shadow: 0 6px 18px rgba(15, 23, 42, 0.08);
          border: 1px solid rgba(99, 102, 241, 0.14);
        }
        .card .label { font-size: 12px; color: #64748b; margin-bottom: 6px; }
        .card .value { font-size: 20px; font-weight: 800; margin-bottom: 4px; }
        .card .value.accent { color: #4338ca; }
        .card .value.teal { color: #0f766e; }
        .card .delta { font-size: 12px; color: #16a34a; font-weight: 600; }
        .chart-panel {
          background: #ffffff;
          border-radius: 16px;
          padding: 16px;
          box-shadow: 0 6px 18px rgba(15, 23, 42, 0.08);
        }
        .chart-panel h2 { font-size: 15px; font-weight: 700; margin-bottom: 12px; color: #1e293b; }
        .chart-panel img {
          width: 100%;
          height: auto;
          display: block;
          border-radius: 12px;
          border: 1px solid #e2e8f0;
        }
        .caption { margin-top: 8px; font-size: 12px; color: #64748b; }
        """
    }
    private var previewWorkspaceDashboardCSS: String { Self.sharedWorkspaceDashboardCSS }
    fileprivate static var sharedWorkspaceWalkthroughMD: String {
        """
        # 工作区文件导航说明

        本地架构图表自动按相对路径加载：

        ![性能架构图](./chart.png)

        - 支持 HTML / Markdown 依赖扫描与一键下载
        - 点击相对链接直接跳转：[详细设计文档](./detail.md)
        """
    }
    private var previewWorkspaceWalkthroughMD: String { Self.sharedWorkspaceWalkthroughMD }
    fileprivate static var sharedWorkspaceDetailMD: String {
        """
        # 详细设计文档

        你已通过 Markdown 相对链接在工作区内完成跳转。点击左上角返回键可回到上一篇文档，再次返回进入目录。
        """
    }
    private var previewWorkspaceDetailMD: String { Self.sharedWorkspaceDetailMD }
    private func previewWorkspaceParentPath(of path: String) -> String? {
        if path.isEmpty || path == "/" { return nil }
        let parent = (path as NSString).deletingLastPathComponent
        return parent.isEmpty ? "/" : parent
    }
    private func previewWorkspaceEntries(for resolvedPath: String, nowMs: Int64, sort: String?) -> [[String: Any]] {
        let workspaceNav = ProcessInfo.processInfo.arguments.contains("--preview-workspace-nav")
        let baseEntries: [[String: Any]]
        if resolvedPath == "/" {
            baseEntries = [
                ["name": "Projects", "path": "/Projects", "kind": "directory", "sizeBytes": 0, "modifiedAtMs": nowMs - 3_600_000, "previewKind": "none"],
                ["name": "Users", "path": "/Users", "kind": "directory", "sizeBytes": 0, "modifiedAtMs": nowMs - 86_400_000, "previewKind": "none"],
            ]
        } else if resolvedPath == "/Projects" {
            baseEntries = [
                ["name": "orbis", "path": "/Projects/orbis", "kind": "directory", "sizeBytes": 0, "modifiedAtMs": nowMs - 60_000, "previewKind": "none"],
            ]
        } else if resolvedPath == "/Users" {
            baseEntries = [
                ["name": "demo", "path": "/Users/demo", "kind": "directory", "sizeBytes": 0, "modifiedAtMs": nowMs - 86_400_000, "previewKind": "none"],
            ]
        } else if resolvedPath == "/Users/demo" {
            baseEntries = [
                ["name": "Desktop", "path": "/Users/demo/Desktop", "kind": "directory", "sizeBytes": 0, "modifiedAtMs": nowMs - 86_400_000, "previewKind": "none"],
                ["name": "README.md", "path": "/Users/demo/README.md", "kind": "file", "sizeBytes": 2480, "modifiedAtMs": nowMs - 86_400_000, "mimeType": "text/markdown", "previewKind": "text"],
            ]
        } else if resolvedPath == "/Users/demo/Desktop" {
            baseEntries = [
                ["name": "notes.txt", "path": "/Users/demo/Desktop/notes.txt", "kind": "file", "sizeBytes": 512, "modifiedAtMs": nowMs - 3_600_000, "mimeType": "text/plain", "previewKind": "text"],
            ]
        } else if resolvedPath == "/Users/demo/Downloads" {
            baseEntries = (1...2500).map { idx in
                let num = String(format: "%04d", idx)
                return [
                    "name": "build-\(num).log",
                    "path": "/Users/demo/Downloads/build-\(num).log",
                    "kind": "file",
                    "sizeBytes": 4096 + (idx % 64) * 128,
                    "modifiedAtMs": nowMs - Int64(idx) * 15_000,
                    "mimeType": "text/plain; charset=utf-8",
                    "previewKind": "text",
                ]
            }
        } else if resolvedPath.hasSuffix("/outputs") {
            if workspaceNav {
                let html = previewWorkspaceDashboardHTML
                let css = previewWorkspaceDashboardCSS
                let md = previewWorkspaceWalkthroughMD
                let detailMd = previewWorkspaceDetailMD
                let chartPng = previewWorkspaceChartPNG
                baseEntries = [
                    ["name": "archive.zip", "path": "\(resolvedPath)/archive.zip", "kind": "file", "sizeBytes": 3_200_000, "modifiedAtMs": nowMs - 600_000, "mimeType": "application/zip", "previewKind": "none"],
                    ["name": "chart.png", "path": "\(resolvedPath)/chart.png", "kind": "file", "sizeBytes": chartPng.count, "modifiedAtMs": nowMs - 25_000, "mimeType": "image/png", "previewKind": "image"],
                    ["name": "dashboard.html", "path": "\(resolvedPath)/dashboard.html", "kind": "file", "sizeBytes": html.utf8.count, "modifiedAtMs": nowMs - 10_000, "mimeType": "text/html; charset=utf-8", "previewKind": "html"],
                    ["name": "detail.md", "path": "\(resolvedPath)/detail.md", "kind": "file", "sizeBytes": detailMd.utf8.count, "modifiedAtMs": nowMs - 180_000, "mimeType": "text/markdown", "previewKind": "text"],
                    ["name": "metrics-big.json", "path": "\(resolvedPath)/metrics-big.json", "kind": "file", "sizeBytes": 2_450_000, "modifiedAtMs": nowMs - 90_000, "mimeType": "application/json", "previewKind": "text"],
                    ["name": "styles.css", "path": "\(resolvedPath)/styles.css", "kind": "file", "sizeBytes": css.utf8.count, "modifiedAtMs": nowMs - 45_000, "mimeType": "text/css; charset=utf-8", "previewKind": "text"],
                    ["name": "walkthrough.md", "path": "\(resolvedPath)/walkthrough.md", "kind": "file", "sizeBytes": md.utf8.count, "modifiedAtMs": nowMs - 15_000, "mimeType": "text/markdown", "previewKind": "text"],
                ]
            } else {
                baseEntries = [
                    ["name": "dark-mode.png", "path": "\(resolvedPath)/dark-mode.png", "kind": "file", "sizeBytes": 142_800, "modifiedAtMs": nowMs - 120_000, "mimeType": "image/png", "previewKind": "image"],
                    ["name": "notes.md", "path": "\(resolvedPath)/notes.md", "kind": "file", "sizeBytes": 1260, "modifiedAtMs": nowMs - 300_000, "mimeType": "text/markdown", "previewKind": "text"],
                ]
            }
        } else {
            baseEntries = [
                ["name": "outputs", "path": "\(resolvedPath)/outputs", "kind": "directory", "sizeBytes": 0, "modifiedAtMs": nowMs - 180_000, "previewKind": "none", "itemCount": workspaceNav ? 7 : 2],
                ["name": "home-preview.png", "path": "\(resolvedPath)/home-preview.png", "kind": "file", "sizeBytes": 184_320, "modifiedAtMs": nowMs - 60_000, "mimeType": "image/png", "previewKind": "image"],
                ["name": "spec.md", "path": "\(resolvedPath)/spec.md", "kind": "file", "sizeBytes": 3420, "modifiedAtMs": nowMs - 720_000, "mimeType": "text/markdown", "previewKind": "text"],
                ["name": "report.pdf", "path": "\(resolvedPath)/report.pdf", "kind": "file", "sizeBytes": 48_120, "modifiedAtMs": nowMs - 2_100_000, "mimeType": "application/pdf", "previewKind": "pdf"],
                ["name": "SharedWorkspace.swift", "path": "\(resolvedPath)/SharedWorkspace.swift", "kind": "file", "sizeBytes": 6120, "modifiedAtMs": nowMs - 7_200_000, "mimeType": "text/x-swift", "previewKind": "text"],
            ]
        }
        let mappedEntries: [[String: Any]] = baseEntries.map { item in
            guard let origPath = item["path"] as? String, let newName = workspaceRenames[origPath] else { return item }
            var copy = item
            let dir = (origPath as NSString).deletingLastPathComponent
            copy["name"] = newName
            copy["path"] = dir == "/" ? "/\(newName)" : "\(dir)/\(newName)"
            return copy
        }
        if sort == "modified" {
            return mappedEntries.sorted { lhs, rhs in
                let lDir = (lhs["kind"] as? String) == "directory"
                let rDir = (rhs["kind"] as? String) == "directory"
                if lDir != rDir { return lDir }
                let lMod = (lhs["modifiedAtMs"] as? Int64) ?? 0
                let rMod = (rhs["modifiedAtMs"] as? Int64) ?? 0
                if lMod != rMod { return lMod > rMod }
                return ((lhs["name"] as? String) ?? "").localizedCaseInsensitiveCompare((rhs["name"] as? String) ?? "") == .orderedAscending
            }
        }
        return mappedEntries
    }
    private func previewWorkspaceDownloadData(for path: String) -> Data {
        if path.hasSuffix("/dashboard.html") || path.hasSuffix(".html") {
            return Data(previewWorkspaceDashboardHTML.utf8)
        }
        if path.hasSuffix("/styles.css") || path.hasSuffix(".css") {
            return Data(previewWorkspaceDashboardCSS.utf8)
        }
        if path.hasSuffix("/chart.png") {
            return previewWorkspaceChartPNG
        }
        if path.hasSuffix("/walkthrough.md") {
            return Data(previewWorkspaceWalkthroughMD.utf8)
        }
        if path.hasSuffix("/detail.md") {
            return Data(previewWorkspaceDetailMD.utf8)
        }
        return Data("{\"status\":\"ok\",\"path\":\"\(path)\"}".utf8)
    }
    private func previewBotSummaries() -> [[String: Any]] {
        let args = ProcessInfo.processInfo.arguments
        let multiEngine = args.contains("--preview-bot-multi-engine")
        guard multiEngine || args.contains("--preview-bot-sidebar") || args.contains("--preview-bot-sidebar-long") else {
            return []
        }
        var list: [[String: Any]] = [
            [
                "id": "default",
                "name": "Orbis Bot",
                "specialty": "电脑常驻总管",
                "avatarId": "mochi",
                "enabled": true,
                "status": "idle",
                "runtimeId": "preview-codex",
                "sessionId": botSessionId,
                "homeDir": "/Projects/.orbis-bot",
                "runningCount": 1,
                "needsYouCount": 0,
                "isDefault": true,
                "projectDirs": [] as [String],
            ],
            [
                "id": "reviewer",
                "name": "审查助手",
                "specialty": "严查边界条件与回归",
                "avatarId": "loupe",
                "enabled": true,
                "status": "needs_you",
                "runtimeId": "orbis-bot:reviewer",
                "homeDir": "/Projects/.orbis-bot/reviewer",
                "runningCount": 0,
                "needsYouCount": 2,
                "isDefault": false,
                "projectDirs": ["/Projects/orbis"],
            ],
            [
                "id": "design-guard",
                "name": "跨平台设计规范与回归质量守护总管 Bot",
                "specialty": "跨端视觉一致性与交互规范",
                "avatarId": "boba",
                "enabled": true,
                "status": "running",
                "runtimeId": "orbis-bot:design-guard",
                "homeDir": "/Projects/.orbis-bot/design-guard",
                "runningCount": 2,
                "needsYouCount": 0,
                "isDefault": false,
                "projectDirs": ["/Projects/orbis-mobile-design-system", "/Projects/website"],
            ],
            [
                "id": "release-ops",
                "name": "发版巡检",
                "specialty": "签名与构建检查",
                "avatarId": "rocket",
                "enabled": false,
                "status": "idle",
                "runtimeId": "orbis-bot:release-ops",
                "homeDir": "/Projects/.orbis-bot/release-ops",
                "runningCount": 0,
                "needsYouCount": 0,
                "isDefault": false,
                "projectDirs": ["/Projects/release-pipeline"],
            ],
        ]
        if multiEngine {
            list = list.map { row in
                var copy = row
                let id = (row["id"] as? String) ?? "default"
                copy["engineKind"] = botEnginesById[id] ?? "orbis"
                return copy
            }
        }
        if args.contains("--preview-bot-sidebar-long") {
            list += [
                ["id": "docs-keeper", "name": "文档与架构守护者", "avatarId": "cloud", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:docs", "runningCount": 0, "needsYouCount": 0, "isDefault": false, "projectDirs": ["/Projects/orbis/docs"]],
                ["id": "perf-watch", "name": "性能剖析与主线程监控", "avatarId": "pixel", "enabled": true, "status": "running", "runtimeId": "orbis-bot:perf", "runningCount": 1, "needsYouCount": 0, "isDefault": false, "projectDirs": ["/Projects/orbis-bench"]],
                ["id": "i18n-sync", "name": "多语言文案同步助手", "avatarId": "sprout", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:i18n", "runningCount": 0, "needsYouCount": 1, "isDefault": false, "projectDirs": ["/Projects/orbis/localization"]],
                ["id": "qa-runner", "name": "移动端 UI 回归巡检机器人", "avatarId": "pebble", "enabled": true, "status": "idle", "runtimeId": "orbis-bot:qa", "runningCount": 0, "needsYouCount": 0, "isDefault": false, "projectDirs": ["/Projects/orbis-qa"]],
            ]
        }
        return list
    }
    private func previewBotSnapshot() -> [String: Any] {
        let bots = previewBotSummaries()
        let activeBot = bots.first(where: { ($0["id"] as? String) == botActiveId }) ?? bots.first
        var snapshot: [String: Any] = [
            "botId": botActiveId,
            "isDefault": (activeBot?["isDefault"] as? Bool) ?? true,
            "avatarId": (activeBot?["avatarId"] as? String) ?? "mochi",
            "bots": bots,
            "revision": botRevision,
            "enabled": true,
            "name": (activeBot?["name"] as? String) ?? "Orbis Bot",
            "homeDir": "/Projects/.orbis-bot",
            "worktreeRoot": "/Projects/worktrees",
            "sessionId": botSessionId,
            "runtimeId": "preview-codex",
            "status": "needs_you",
            "soul": botSoul,
            "memory": botMemory,
            "modelId": NSNull(),
            "modelLabel": "Claude Sonnet 4.5",
            "modelReady": true,
            "availableModels": [
                [
                    "id": "orbis-claude/claude-sonnet-4-5",
                    "provider": "orbis-claude",
                    "providerLabel": "Claude · LinkBus",
                    "modelId": "claude-sonnet-4-5",
                    "label": "Claude Sonnet 4.5"
                ],
                [
                    "id": "openai-codex/gpt-5.2-codex",
                    "provider": "openai-codex",
                    "providerLabel": "Codex · ChatGPT Pro",
                    "modelId": "gpt-5.2-codex",
                    "label": "GPT-5.2 Codex"
                ],
                [
                    "id": "deepseek/deepseek-v4-pro",
                    "provider": "deepseek",
                    "providerLabel": "DeepSeek",
                    "modelId": "deepseek-v4-pro",
                    "label": "DeepSeek V4 Pro"
                ]
            ],
            "availableAgents": ["claude", "codex", "pi"],
            "thinkingLevel": "high",
            "runningCount": 2,
            "needsYouCount": 1,
            "collabGroups": [
                [
                    "groupId": "cg-preview-dag",
                    "title": "多 Agent 协作画布双端联调",
                    "mode": "dag",
                    "status": "running",
                    "repoPath": "/Projects/orbis",
                    "maxRounds": 3,
                    "currentRound": 1,
                    "nodes": [
                        [
                            "nodeId": "proto",
                            "title": "协议扩展",
                            "role": "implementer",
                            "agentKind": "codex",
                            "status": "completed",
                            "layer": 0,
                            "dependsOn": [],
                            "joinMode": "all",
                            "branch": "bot/dag-proto",
                            "round": 1,
                            "summary": "host-bot.ts 与单测全绿",
                            "diffAdditions": 118,
                            "diffDeletions": 12,
                            "updatedAt": 1793232010000,
                        ],
                        [
                            "nodeId": "ios",
                            "itemId": "dispatch-2",
                            "title": "iOS 视图",
                            "role": "implementer",
                            "agentKind": "claude",
                            "status": "running",
                            "layer": 1,
                            "dependsOn": ["proto"],
                            "joinMode": "all",
                            "branch": "bot/dag-ios",
                            "round": 1,
                            "activitySummary": "正在渲染微缩拓扑带与交互画布",
                            "diffAdditions": 246,
                            "diffDeletions": 18,
                            "updatedAt": 1793232030000,
                        ],
                        [
                            "nodeId": "android",
                            "title": "Android 视图",
                            "role": "implementer",
                            "agentKind": "pi",
                            "status": "running",
                            "layer": 1,
                            "dependsOn": ["proto"],
                            "joinMode": "all",
                            "branch": "bot/dag-android",
                            "round": 1,
                            "activitySummary": "正在联调 Compose 画布",
                            "diffAdditions": 212,
                            "diffDeletions": 9,
                            "updatedAt": 1793232035000,
                        ],
                        [
                            "nodeId": "integrate",
                            "title": "汇聚集成",
                            "role": "integrator",
                            "agentKind": "codex",
                            "status": "queued",
                            "layer": 2,
                            "dependsOn": ["ios", "android"],
                            "joinMode": "all",
                            "round": 1,
                            "activitySummary": "等待前置双端节点全部完成",
                            "updatedAt": 1793232035000,
                        ],
                    ],
                    "edges": [
                        ["fromNodeId": "proto", "toNodeId": "ios", "kind": "depends_on", "active": true],
                        ["fromNodeId": "proto", "toNodeId": "android", "kind": "depends_on", "active": true],
                        ["fromNodeId": "ios", "toNodeId": "integrate", "kind": "depends_on", "active": false],
                        ["fromNodeId": "android", "toNodeId": "integrate", "kind": "depends_on", "active": false],
                    ],
                    "sharedArtifacts": [
                        [
                            "id": "art-1",
                            "nodeId": "proto",
                            "kind": "contract",
                            "summary": "协议层已冻结 collabGroups 与多模式编排字段",
                            "files": ["packages/protocol/src/host-bot.ts"],
                            "createdAt": 1793232010000,
                        ],
                    ],
                    "createdAt": 1793231950000,
                    "updatedAt": 1793232035000,
                ],
            ],
            "settledRecords": [
                [
                    "id": "settled-1",
                    "origin": "dispatched",
                    "title": "清理旧版协议分流",
                    "summary": "20 项单测通过",
                    "settledAt": 1793231800000,
                    "worktreeCleaned": true,
                ]
            ],
            "items": [
                [
                    "id": "dispatch-1",
                    "origin": "dispatched",
                    "round": 2,
                    "title": "修复资源管理内存采样",
                    "repoPath": "/Projects/orbis",
                    "cwd": "/Projects/worktrees/fix-resources",
                    "branch": "fix/resources",
                    "agentKind": "dsh",
                    "sessionId": "session-3",
                    "runtimeId": "preview-dsh",
                    "status": "needs_you",
                    "summary": "等待确认执行清理脚本",
                    "pendingPrompt": "是否允许执行清理脚本",
                    "pendingAction": [
                        "requestId": "act-preview-1",
                        "kind": "approval",
                        "title": "允许执行清理脚本",
                        "prompt": "需要在隔离工作树执行清理校验",
                    ],
                    "createdAt": 1793232000000,
                    "updatedAt": 1793232050000,
                ],
                [
                    "id": "dispatch-2",
                    "origin": "watched",
                    "title": "补齐移动端回归用例",
                    "repoPath": "/Projects/website",
                    "cwd": "/Projects/website",
                    "branch": "feat/ui-tests",
                    "agentKind": "pi",
                    "sessionId": "session-2",
                    "runtimeId": "preview-pi",
                    "status": "running",
                    "summary": "正在编译 iOS 测试包",
                    "createdAt": 1793231900000,
                    "updatedAt": 1793232020000,
                ],
            ],
        ]
        if ProcessInfo.processInfo.arguments.contains("--preview-workbench-close") {
            snapshot["collabGroups"] = []
            var items = snapshot["items"] as! [[String: Any]]
            // Exercise swipe and mixed selection with old group IDs but no matching groups.
            items[0]["pipelineGroupId"] = "legacy"
            items.append(["id": "finished", "title": "没有原会话的任务", "status": "completed",
                          "agentKind": "pi", "cwd": "/test", "repoPath": "/test", "pipelineGroupId": "legacy"])
            snapshot["items"] = items.filter { !closedWorkbenchItems.contains($0["id"] as! String) }
            let archive = [["id": "first", "title": "已归档的任务"], ["id": "finished", "title": "同名结项记录"]]
            snapshot["settledRecords"] = archive.filter { !closedWorkbenchRecords.contains($0["id"]!) }
            snapshot["deskDigest"] = ["externalSessions": [["runtimeId": "discover", "agentKind": "pi",
                                        "title": "未跟踪会话", "status": "running", "cwd": "/test"]]]
        }
        if ProcessInfo.processInfo.arguments.contains("--preview-bot-multi-engine") {
            snapshot["engineKind"] = botEnginesById[botActiveId] ?? "orbis"
            snapshot["availableEngines"] = [
                ["kind": "orbis", "label": "Orbis Bot", "ready": true],
                ["kind": "claude", "label": "Claude Code", "ready": true],
                ["kind": "codex", "label": "Codex", "ready": true],
                ["kind": "agy", "label": "Antigravity", "ready": false, "reason": "待登录"],
                ["kind": "pi", "label": "Pi", "ready": false, "reason": "未安装"],
            ]
            snapshot["knownDirectories"] = ["/Projects/orbis", "/Projects/api-server", "/Projects/web-app"]
        }
        if ProcessInfo.processInfo.arguments.contains("--preview-bot-async-decisions") {
            snapshot["status"] = "running"
            snapshot["runningCount"] = 1
            snapshot["needsYouCount"] = 0
            snapshot["items"] = []
            snapshot["collabGroups"] = []
            let cards: [[String: Any]] = [
                [
                    "decisionId": "dec-scope",
                    "title": "是否同步修改 Android 端",
                    "prompt": "我先排查并修复 iOS 端核心逻辑，你顺手定一下要不要同步改 Android 端",
                    "selectionMode": "single",
                    "allowCustomInput": true,
                    "defaultHint": "默认先修 iOS 端",
                    "createdAt": 1793232000000,
                    "updatedAt": 1793232000000,
                    "options": [
                        ["id": "both", "label": "双端一起改", "recommended": true, "tone": "primary"],
                        ["id": "ios_only", "label": "先只改 iOS"],
                    ],
                ],
                [
                    "decisionId": "dec-extras",
                    "title": "顺带收尾加餐项",
                    "prompt": "核心改动跑起来了，下面几项要顺带一起做吗",
                    "selectionMode": "multi",
                    "allowCustomInput": true,
                    "createdAt": 1793232010000,
                    "updatedAt": 1793232010000,
                    "options": [
                        ["id": "unit", "label": "补单元测试", "description": "覆盖状态机与多端边界用例", "recommended": true, "tone": "primary"],
                        ["id": "doc", "label": "更新说明文档", "description": "同步协议与交互细节"],
                    ],
                ],
            ]
            snapshot["asyncDecisions"] = cards.filter {
                guard let id = $0["decisionId"] as? String else { return false }
                return !resolvedAsyncDecisionIds.contains(id)
            }
        }
        if !ProcessInfo.processInfo.arguments.contains("--preview-bot-legacy-no-schedules") {
            snapshot["schedules"] = botSchedules
        }
        return snapshot
    }
    private func previewResourcesSnapshot() -> [String: Any] {
        var processes: [[String: Any]] = [
            [
                "id": "proc-1",
                "pid": 3101,
                "ppid": 1002,
                "label": "vite dev",
                "command": "node vite --port 5173",
                "cwd": "/Projects/orbis",
                "agentKind": "codex",
                "sessionId": "session-1",
                "sessionTitle": "对齐移动端的使用体验",
                "kind": "terminal",
                "isOrphan": false,
                "pidCount": 2,
                "cpuPercent": 3.1,
                "memoryBytes": Int64(210_000_000),
                "canTerminate": true,
            ],
            [
                "id": "proc-2",
                "pid": 3102,
                "ppid": 1,
                "label": "orphan worker",
                "command": "python3 worker.py",
                "cwd": "/Projects/website",
                "kind": "terminal",
                "isOrphan": true,
                "pidCount": 1,
                "cpuPercent": 0.8,
                "memoryBytes": Int64(140_000_000),
                "canTerminate": true,
            ],
        ]
        processes.removeAll { row in
            let id = row["id"] as? String ?? ""
            let orphan = row["isOrphan"] as? Bool ?? false
            return resourceTerminatedIds.contains(id) || (resourceOrphanCleaned && orphan)
        }
        let orphanCount = processes.filter { ($0["isOrphan"] as? Bool) == true }.count
        return [
            "timestamp": Int64(1793232060000),
            "platform": "darwin",
            "summary": [
                "metricKind": "footprint",
                "trackedBytes": Int64(2_420_000_000),
                "totalBytes": Int64(34_359_738_368),
                "availableBytes": Int64(14_200_000_000),
                "usedBytes": Int64(20_159_738_368),
                "usedRatio": 0.586,
                "cpuCores": 12,
                "totalCpuPercent": 18.4,
                "loadAvg1m": 2.35,
                "ownerSplit": [
                    "hostBytes": Int64(420_000_000),
                    "agentBytes": Int64(1_650_000_000),
                    "terminalBytes": Int64(350_000_000),
                ],
            ],
            "hostSelf": [
                "total": ["pid": 1001, "pidCount": 4, "cpuPercent": 2.4, "memoryBytes": Int64(420_000_000)],
                "history": [Int64(380_000_000), Int64(400_000_000), Int64(410_000_000), Int64(420_000_000)],
                "ui": ["pid": 1001, "pidCount": 1, "cpuPercent": 1.2, "memoryBytes": Int64(220_000_000)],
                "core": ["pid": 1002, "pidCount": 1, "cpuPercent": 0.9, "memoryBytes": Int64(160_000_000)],
                "helpers": ["pid": NSNull(), "pidCount": 2, "cpuPercent": 0.3, "memoryBytes": Int64(40_000_000)],
            ],
            "workspaces": [
                [
                    "id": "ws-orbis",
                    "cwd": "/Projects/orbis",
                    "name": "orbis",
                    "isUnattributed": false,
                    "cpuPercent": 9.2,
                    "memoryBytes": Int64(1_120_000_000),
                    "history": [Int64(980_000_000), Int64(1_050_000_000), Int64(1_120_000_000)],
                    "sessions": [
                        [
                            "id": "sess-1",
                            "runtimeId": "preview-codex",
                            "sessionId": "session-1",
                            "agentKind": "codex",
                            "title": "对齐移动端的使用体验",
                            "cwd": "/Projects/orbis",
                            "status": "running",
                            "pid": 2101,
                            "pidCount": 2,
                            "cpuPercent": 6.1,
                            "memoryBytes": Int64(910_000_000),
                            "canTerminate": true,
                            "terminateMode": "process",
                        ],
                    ],
                    "processes": processes.filter { ($0["cwd"] as? String) == "/Projects/orbis" },
                ],
                [
                    "id": "ws-website",
                    "cwd": "/Projects/website",
                    "name": "website",
                    "isUnattributed": false,
                    "cpuPercent": 14.8,
                    "memoryBytes": Int64(640_000_000),
                    "history": [Int64(520_000_000), Int64(590_000_000), Int64(640_000_000)],
                    "sessions": [
                        [
                            "id": "sess-2",
                            "runtimeId": "preview-pi",
                            "sessionId": "session-2",
                            "agentKind": "pi",
                            "title": "梳理项目中的页面结构",
                            "cwd": "/Projects/website",
                            "status": "idle",
                            "pid": 2201,
                            "pidCount": 1,
                            "cpuPercent": 14.0,
                            "memoryBytes": Int64(500_000_000),
                            "canTerminate": true,
                            "terminateMode": "process",
                        ],
                    ],
                    "processes": processes.filter { ($0["cwd"] as? String) == "/Projects/website" },
                ],
            ],
            "sharedServices": [
                [
                    "id": "svc-codex",
                    "agentKind": "codex",
                    "label": "Codex 共享服务",
                    "pid": 1500,
                    "pidCount": 1,
                    "status": "running",
                    "cpuPercent": 1.1,
                    "memoryBytes": Int64(180_000_000),
                    "canTerminate": true,
                    "canRestart": true,
                ],
            ],
            "processes": processes,
            "orphanCount": orphanCount,
        ]
    }
    private func previewExtensionsSnapshot() -> [String: Any] {
        let allTargets = ["claude", "codex", "dsh", "pi", "opencode", "kimiCode", "hermes", "agy"]
        let targetsMeta: [[String: Any]] = allTargets.map { target in
            [
                "target": target,
                "installed": true,
                "remote": false,
                "supportsMcp": true,
                "supportsSkills": true,
                "mcpReloadEffect": "next_session",
                "skillReloadEffect": "next_session",
            ]
        }
        func bindings(for enabledSet: Set<String>, driftedTarget: String?) -> [[String: Any]] {
            allTargets.map { target in
                let on = enabledSet.contains(target)
                let state = !on ? "disabled" : (extensionDrifted && target == driftedTarget ? "drifted" : "synced")
                return ["target": target, "enabled": on, "state": state]
            }
        }
        return [
            "revision": extensionRevision,
            "skillDeployMode": "auto",
            "targets": targetsMeta,
            "mcpServers": [
                [
                    "id": "github",
                    "name": "GitHub MCP",
                    "transport": "stdio",
                    "endpointSummary": "npx -y @modelcontextprotocol/server-github",
                    "envKeys": ["GITHUB_PERSONAL_ACCESS_TOKEN"],
                    "headerKeys": [],
                    "description": "仓库与 Issue 检索",
                    "source": "cc-switch",
                    "origin": "user",
                    "targets": bindings(for: mcpEnabledTargets["github"] ?? [], driftedTarget: "codex"),
                ],
                [
                    "id": "remote-docs",
                    "name": "Docs Gateway",
                    "transport": "http",
                    "endpointSummary": "https://mcp.example/sse",
                    "envKeys": [],
                    "headerKeys": ["Authorization"],
                    "description": "文档查询网关",
                    "source": "manual",
                    "origin": "user",
                    "targets": bindings(for: mcpEnabledTargets["remote-docs"] ?? [], driftedTarget: nil),
                ],
                [
                    "id": "node_repl",
                    "name": "Codex Node REPL",
                    "transport": "stdio",
                    "endpointSummary": "node_repl",
                    "envKeys": [],
                    "headerKeys": [],
                    "description": "Codex 桌面端内置运行时桥接",
                    "source": "cc-switch",
                    "origin": "builtin",
                    "targets": bindings(for: ["codex"], driftedTarget: "codex"),
                ],
            ],
            "skills": [
                [
                    "id": "orbis-release",
                    "directory": "orbis-release",
                    "name": "Orbis Release",
                    "description": "整理客户端发版与合规构建",
                    "source": "native-import",
                    "origin": "user",
                    "targets": bindings(for: skillEnabledTargets["orbis-release"] ?? [], driftedTarget: "pi"),
                ],
            ],
            "unmanaged": [
                [
                    "kind": "skill",
                    "target": "openclaw",
                    "id": "browser-helper",
                    "name": "Browser Helper",
                    "origin": "user",
                    "description": "OpenClaw 原生目录扩展",
                ],
                [
                    "kind": "skill",
                    "target": "codex",
                    "id": "skill-creator",
                    "name": "Skill Creator",
                    "origin": "builtin",
                    "description": "Codex 系统内置技能",
                ],
            ],
        ]
    }
    func pair(qr: PairingQR, deviceName: String, identity: DeviceIdentity, completion: @escaping (Result<HostPairing, Error>) -> Void) { completion(.failure(PairingError.invalidQR)) }
    func disconnect() { viewportUpdates?.cancel(); viewportUpdates = nil }
    func connect(pairing: HostPairing, identity: DeviceIdentity, receive: @escaping ([String: Any], String?) -> Void, state: @escaping (ConnectionState, String?) -> Void) {
        self.receive = receive
        reconnect = { [weak self] in self?.connect(pairing: pairing, identity: identity, receive: receive, state: state) }
        dropConnection = { state(.connecting, nil) }
        if ProcessInfo.processInfo.arguments.contains("--preview-unified-codex-phantom-offline")
            || ProcessInfo.processInfo.arguments.contains("--preview-offline-downloads") {
            state(.connecting, nil)
            return
        }
        state(.secured, nil)
        Task { @MainActor in
            if ProcessInfo.processInfo.arguments.contains("--preview-bot-startup") {
                // Secured is intentionally visible to the store before device.ready.
                try? await Task.sleep(for: .seconds(1))
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-home-staged") {
                try? await Task.sleep(nanoseconds: 8_000_000_000)
            }
            if self.variant == 1 {
                receive(["type": "device.ready", "protocolVersion": orbisProtocolVersion, "modelEpoch": "preview-model-2", "notificationEpoch": "preview-notices-2", "runtimes": [
                    ["runtimeId": "home-pi", "sessionId": "home-session-1", "sessionName": "整理家庭照片脚本", "name": "Pi", "cwd": "/Users/home/scripts", "status": "idle", "agentKind": "pi"]
                ], "agents": ["pi"], "launchableAgents": ["pi"]], "ctl")
                receive(["type": "device.path", "path": "lan", "rttMs": 8], "ctl")
                return
            }
            let unifiedPhantomPreview = ProcessInfo.processInfo.arguments.contains("--preview-unified-codex-phantom-regression")
            var runtimes: [[String: Any]] = unifiedPhantomPreview ? [
                // Pre-identity handshake frames: omit agentKind and codexCatalogId.
                ["runtimeId": "codex:019c-cli", "sessionId": "019c-cli", "sessionName": "项目A会话", "name": "Codex", "cwd": "/Projects/orbis", "status": "idle"],
                ["runtimeId": "codex-desktop:019c-desk", "sessionId": "codex-desktop:019c-desk", "sessionName": "升级数据库索引", "name": "Codex Desktop", "cwd": "/Projects/orbis", "status": "running"],
                ["runtimeId": "7d0c4f1e-pi-live", "sessionId": "online-pi-untitled", "name": "Pi", "cwd": "/Projects/orbis", "status": "idle"],
            ] : [
                ["runtimeId": "preview-codex", "sessionId": "session-1", "sessionName": "对齐移动端的使用体验", "name": "Codex", "cwd": "/Projects/orbis", "status": "idle", "agentKind": "codex",
                 "model": ["provider": "openai", "id": "gpt-5.4", "name": self.modelName], "thinkingLevel": "high", "contextUsage": ["tokens": 24000, "contextWindow": 128000, "percent": 18.75],
                 "permissionManagement": ["summary": "工作区写入", "details": "允许在工作区中编辑文件，需要时请求确认。", "tone": "restricted", "settings": []]],
                ["runtimeId": "preview-pi", "sessionId": "session-2", "sessionName": "梳理项目中的页面结构", "name": "Pi", "cwd": "/Projects/website", "status": "running", "agentKind": "pi"],
                ["runtimeId": "preview-dsh", "sessionId": "session-3", "sessionName": "检查服务端连接状态", "name": "DeepSeek", "cwd": "/Projects/orbis", "status": "idle", "agentKind": "dsh"]
            ]
            if self.claudeIdentity {
                runtimes[0]["agentKind"] = "claude"
                runtimes[0]["name"] = "Claude Code"
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-bot-sidebar-long") {
                runtimes += [
                    ["runtimeId": "preview-claude-long", "sessionId": "session-claude-long",
                     "sessionName": "重构跨平台侧栏信息分组与安全区适配细节", "name": "Claude Code",
                     "cwd": "/Projects/orbis-mobile-design-system", "status": "running", "agentKind": "claude"],
                    ["runtimeId": "preview-kimi-1", "sessionId": "session-kimi-1",
                     "sessionName": "排查离线缓存索引重建耗时", "name": "Kimi Code",
                     "cwd": "/Projects/orbis-core", "status": "idle", "agentKind": "kimiCode"],
                ]
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-home-long-list") {
                runtimes += (4...15).map { index in
                    ["runtimeId": "preview-scroll-\(index)", "sessionId": "session-\(index)",
                     "sessionName": "滚动测试会话 \(index)", "name": "Codex", "cwd": "/Projects/orbis",
                     "status": "idle", "agentKind": "codex"]
                }
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-background-tasks") { runtimes[0]["agentKind"] = "claude"; runtimes[0]["name"] = "Claude Code" }
            if ProcessInfo.processInfo.arguments.contains("--preview-bot-multi-engine") {
                runtimes[0]["agentKind"] = "pi"
                runtimes[0]["name"] = "Orbis Bot"
                runtimes[0]["model"] = ["provider": "claude", "id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5"]
                runtimes[0]["permissionManagement"] = [
                    "summary": "手动审批",
                    "details": "每次敏感操作均需确认",
                    "tone": "restricted",
                    "settings": [
                        [
                            "id": "permissionMode",
                            "label": "权限模式",
                            "currentValue": "default",
                            "options": [
                                ["value": "default", "label": "手动审批", "description": "敏感工具调用前请求确认"],
                                ["value": "acceptEdits", "label": "允许编辑", "description": "自动允许工作区文件修改"],
                                ["value": "bypassPermissions", "label": "跳过权限检查", "description": "完全放行本会话工具调用"],
                            ],
                        ]
                    ],
                ]
            }
            let launchableDshOnly = ProcessInfo.processInfo.arguments.contains("--preview-launchable-dsh")
            let managedDial = ProcessInfo.processInfo.arguments.contains("--preview-agent-enablement")
            let managedExtensions = ProcessInfo.processInfo.arguments.contains("--preview-agent-extensions")
            let providerAgents = unifiedPhantomPreview ? ["pi", "codex", "codexDesktop"]
                : managedDial ? ["codex", "codexDesktop", "kimiCode", "kimiCodeDesktop"]
                : screen == "providers" ? ["pi", "codex", "claude", "dsh"] : ["pi", "codex", "dsh"]
            var ready: [String: Any] = ["type": "device.ready", "protocolVersion": orbisProtocolVersion, "modelEpoch": "preview-model", "notificationEpoch": "preview-notices", "runtimes": runtimes,
                     "sessionConfiguration": ProcessInfo.processInfo.arguments.contains("--preview-permission-options") ? 1 : 0,
                     "agents": launchableDshOnly ? ["pi"] : providerAgents,
                     "launchableAgents": unifiedPhantomPreview ? ["pi", "codex", "codexDesktop"] : launchableDshOnly ? ["pi", "dsh"] : managedDial ? ["codex", "codexDesktop", "kimiCode", "kimiCodeDesktop", "pi"] : ProcessInfo.processInfo.arguments.contains("--preview-draft-desktop-only") ? ["codexDesktop"] : ProcessInfo.processInfo.arguments.contains("--preview-draft-desktop") ? ["pi", "codex", "codexDesktop", "dsh"] : ["pi", "codex", "dsh"]]
            var negotiatedFeatures: [String] = []
            if unifiedPhantomPreview {
                negotiatedFeatures.append(codexUnifiedHistoryFeature)
            }
            if managedDial {
                negotiatedFeatures += ["agent.enablement.v1", "agent.kimiCode", "agent.kimiCodeDesktop"]
            }
            if managedExtensions {
                negotiatedFeatures.append("agent.extensions.v1")
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace") {
                negotiatedFeatures.append(hostSharedWorkspaceFeature)
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-host-bot") {
                negotiatedFeatures.append(hostBotFeature)
                if !ProcessInfo.processInfo.arguments.contains("--preview-bot-legacy-no-schedules") {
                    negotiatedFeatures.append(hostBotSchedulesFeature)
                }
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-host-resources") {
                negotiatedFeatures.append(hostResourcesFeature)
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-remote-desktop") {
                negotiatedFeatures.append(hostRemoteDesktopFeature)
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-session-p2p") {
                negotiatedFeatures.append(hostSessionP2PFeature)
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-agy-desktop-legacy-no-archive") {
                negotiatedFeatures += [agyFeature, agyDesktopFeature]
            } else if ProcessInfo.processInfo.arguments.contains("--preview-agy-desktop-archive") {
                negotiatedFeatures += [agyFeature, agyDesktopFeature, agyDesktopArchiveFeature]
            }
            if chatImageThumbnailsFixture {
                ready["deviceId"] = "preview-device"
                negotiatedFeatures += [ChatFilePreview.nativeFeature, ChatImageThumbnails.feature]
            }
            if !negotiatedFeatures.isEmpty {
                ready["hostFeatures"] = negotiatedFeatures
                ready["deviceFeatures"] = negotiatedFeatures
            }
            receive(ready, "ctl")
            if ProcessInfo.processInfo.arguments.contains("--preview-host-bot"),
               !ProcessInfo.processInfo.arguments.contains("--preview-bot-startup"),
               !ProcessInfo.processInfo.arguments.contains("--preview-bot-cold-failure") {
                receive(["type": "host.bot.snapshot", "requestId": "preview-bot-init", "snapshot": self.previewBotSnapshot()], "ctl")
            }
            var path: [String: Any] = ["type": "device.path", "path": "relay"]
            if !ProcessInfo.processInfo.arguments.contains("--preview-no-rtt") { path["rttMs"] = 42 }
            receive(path, "ctl")
            // V21: the top session goes away while the reader is scrolled further down the list.
            if ProcessInfo.processInfo.arguments.contains("--preview-home-remove-later") {
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 7_000_000_000)
                    self?.receive?(["type": "runtime.offline", "runtimeId": "preview-codex"], "ctl")
                }
            }
            var previewCommands: [[String: Any]] = [
                ["name": "quit", "source": "builtin", "description": "关闭会话"],
                ["name": "model", "source": "builtin", "description": "切换当前模型", "argument": ["kind": "select", "required": true, "options": ProcessInfo.processInfo.arguments.contains("--preview-bot-multi-engine") ? [
                    ["value": "claude-sonnet-4-5", "label": "Claude Sonnet 4.5"],
                    ["value": "claude-opus-4-5", "label": "Claude Opus 4.5"],
                    ["value": "claude-haiku-4-5", "label": "Claude Haiku 4.5"],
                ] : [["value": "model-a", "label": "默认模型"]]]],
                ["name": "compact", "source": "builtin", "description": "压缩会话上下文"],
                ["name": "tree", "source": "builtin", "description": "历史与分支", "argument": ["kind": "tree", "required": true, "options": self.treeOptions]]
            ]
            if ProcessInfo.processInfo.arguments.contains("--preview-bot-multi-engine") {
                previewCommands.insert(
                    ["name": "thinking", "source": "builtin", "description": "思考深度", "argument": ["kind": "select", "required": true, "options": [
                        ["value": "low", "label": "低"],
                        ["value": "medium", "label": "中"],
                        ["value": "high", "label": "高"],
                        ["value": "max", "label": "极高"],
                    ]]],
                    at: 2
                )
            }
            self.event(["type": "runtime.capabilities", "capabilities": ["commands": previewCommands]])
            for runtime in runtimes.compactMap({ $0["runtimeId"] as? String }) where runtime != "preview-codex" {
                self.event(["type": "runtime.capabilities", "capabilities": ["commands": [
                    ["name": "quit", "source": "builtin", "description": "关闭会话"]
                ]]], runtimeId: runtime)
            }
        }
    }
    func event(_ event: [String: Any], runtimeId: String = "preview-codex") {
        sequence += 1
        receive?(["type": "runtime.event", "runtimeId": runtimeId, "sequence": sequence, "event": event], "msg")
    }
    private func replyHistoryPrepend(_ command: [String: Any], runtime: String) {
        let older = command["range"] as? String == "history"
        let indices = older ? 1...20 : 21...32
        let messages: [[String: Any]] = indices.map { index in
            var item = message("history-message-\(index)", role: index.isMultiple(of: 2) ? "assistant" : "user", text: "历史分页阅读锚点 \(index)")
            // Separate native text elements make the anchor independent of a tall
            // message's complete accessibility label and keep several rows visible.
            item["content"] = [["type": "text", "text": "历史分页阅读锚点 \(index)"],
                ["type": "text", "text": "历史正文 \(index)：保留当前阅读内容。\n继续核对同一段消息的布局和位置。\n历史分页只在上方补齐更早的记录。"]]
            return item
        }
        let entries: [[String: Any]] = zip(indices, messages).map { index, item in
            ["entryId": "history-entry-\(index)", "parentId": index == 1 ? NSNull() : "history-entry-\(index - 1)" as Any,
             "type": "message", "timestamp": "2026-10-29T00:00:00.000Z", "data": ["message": item]]
        }
        let display: [[String: Any]] = zip(indices, messages).map { index, item in
            ["displayId": "history-entry-\(index)", "entryId": "history-entry-\(index)", "kind": "message", "message": item]
        }
        var snapshot: [String: Any] = ["type": "session.snapshot", "sessionId": command["sessionId"]!, "syncId": command["syncId"]!,
            "range": older ? "history" : "preview", "mode": older ? "prepend" : "replace", "entries": entries,
            "source": ["epoch": "preview-history-prepend-source", "seq": 1, "ready": true],
            "hasOlder": !older, "complete": true, "rangeStatus": older ? "complete" : "older_available",
            "display": ["projectionVersion": 3, "entries": display]]
        if older {
            snapshot["beforeEntryId"] = command["beforeEntryId"]
            snapshot["targetLeafId"] = command["targetLeafId"]
            let response = snapshot
            PreviewHistoryPrependProbe.shared.queued(command) { [weak self] in
                PreviewHistoryPrependProbe.shared.responded(response)
                self?.event(response, runtimeId: runtime)
            }
        } else {
            snapshot["selection"] = "snapshot"
            snapshot["cursor"] = ["leafId": "history-entry-32"]
            snapshot["checkpoint"] = ["checkpointId": "preview-history-prepend-checkpoint", "head": ["leafId": "history-entry-32"],
                "headCompleteness": "complete", "inventoryComplete": true]
            snapshot["live"] = ["complete": true, "messages": [], "tools": []]
            event(snapshot, runtimeId: runtime)
        }
    }
    /// Replay the Host's complete inventories at controlled UI-test boundaries.
    private func replyClaudeIdentity(_ command: [String: Any], runtime: String) {
        let stage = min(claudeIdentityStage, 2)
        claudeIdentityStage += 1
        let user = message("identity-user", role: "user", text: "检查 Claude 消息交接")
        let answer = message("identity-answer", role: "assistant", text: "CLAUDE_IDENTITY_REPLY")
        let next = message("identity-next", role: "assistant", text: "CLAUDE_IDENTITY_NEXT")
        let canonical = [user] + (stage > 0 ? [answer] : []) + (stage > 1 ? [next] : [])
        let entries: [[String: Any]] = canonical.enumerated().map { index, item in
            ["entryId": item["messageId"]!, "parentId": index == 0 ? NSNull() : canonical[index - 1]["messageId"]!,
             "type": "message", "timestamp": "2026-10-31T00:00:00.000Z", "data": ["message": item]]
        }
        let display = canonical.map { ["displayId": $0["messageId"]!, "entryId": $0["messageId"]!, "kind": "message", "message": $0] as [String: Any] }
        var streamed = stage == 0 ? answer : next
        streamed["messageId"] = stage == 0 ? "native-turn:0" : "next-turn:0"
        let live: [[String: Any]] = stage < 2 ? [["message": streamed, "finished": false, "contentComplete": true]] : []
        let seq = claudeIdentityStage
        event(["type": "session.snapshot", "sessionId": command["sessionId"]!, "syncId": command["syncId"]!,
               "range": "preview", "mode": "replace", "selection": "snapshot", "cursor": ["leafId": canonical.last!["messageId"]!],
               "entries": entries, "display": ["projectionVersion": 3, "entries": display],
               "source": ["epoch": "claude-identity", "seq": seq, "ready": true],
               "checkpoint": ["checkpointId": "identity-\(seq)", "head": ["leafId": canonical.last!["messageId"]!], "headCompleteness": "complete", "inventoryComplete": true],
               "live": ["complete": true, "messages": live, "tools": []], "hasOlder": false, "complete": true, "rangeStatus": "complete"], runtimeId: runtime)
    }

    private func appendViewportContent() {
        PreviewChatAnchorDiagnostics.shared.sourceWillUpdate()
        defer { PreviewChatAnchorDiagnostics.shared.sourceDidUpdate() }
        ChatLifecycleProbe.shared.sourceUpdated()
        viewportTail += 1
        let base = sourceSequence
        sourceSequence += 1
        // The below-only candidate publishes only the new tail entries. The
        // baseline keeps replacing the growing reply and prior fixture rows.
        let changed = PreviewChatAnchorCandidate.selected == .belowOnly
            ? Array(messages.enumerated().suffix(2))
            : Array(messages.enumerated().dropFirst())
        let entries: [[String: Any]] = changed.map { index, message in
            ["entryId": "node-\(index + 1)", "parentId": "node-\(index)", "type": "message",
             "timestamp": "2026-10-29T00:00:00.000Z", "data": ["message": message]]
        }
        let display: [[String: Any]] = changed.map { index, message in
            ["displayId": "node-\(index + 1)", "entryId": "node-\(index + 1)", "kind": "message", "message": message]
        }
        event(["type": "session.patch", "sessionId": "session-1", "baseSeq": base, "seq": sourceSequence,
               "source": ["epoch": "preview-source", "seq": sourceSequence, "ready": true],
               "head": ["leafId": "node-\(messages.count)"], "headCompleteness": "complete",
               "entries": entries, "display": ["projectionVersion": 3, "entries": display],
               "live": ["complete": true, "messages": keyboardLive, "tools": []]])
    }
    func handOffChangeAnchor() {
        changeAnchorHandedOff = true
        let index = messages.count - 1
        let base = sourceSequence
        sourceSequence += 1
        let entry: [String: Any] = ["entryId": "node-\(index + 1)", "parentId": "node-\(index)", "type": "message",
                                    "timestamp": "2026-10-29T00:00:00.000Z", "data": ["message": messages[index]]]
        event(["type": "session.patch", "sessionId": "session-1", "baseSeq": base, "seq": sourceSequence,
               "source": ["epoch": "preview-source", "seq": sourceSequence, "ready": true],
               "head": ["leafId": "node-\(messages.count)"], "headCompleteness": "complete", "entries": [entry],
               "display": ["projectionVersion": 3, "entries": [["displayId": "node-\(index + 1)", "entryId": "node-\(index + 1)",
                                                                 "kind": "message", "message": messages[index]]]],
               "live": ["complete": true, "messages": [], "tools": []]])
    }
    func advanceViewport() {
        appendViewportContent()
        if keyboardStream { scheduleViewportBatch() }
    }
    func scheduleViewportBatch() {
        viewportUpdates?.cancel()
        viewportUpdates = Task { @MainActor [weak self] in
            do {
                let keyboard = ProcessInfo.processInfo.arguments.contains("--preview-keyboard-stream")
                try await Task.sleep(nanoseconds: keyboard ? 100_000_000 : 2_000_000_000)
                for _ in 0..<(keyboard ? 120 : 6) {
                    guard let self else { return }
                    self.appendViewportContent()
                    try await Task.sleep(nanoseconds: 100_000_000)
                }
            } catch { }
        }
    }
    // S54 / SC78: isolated native draft flow, including a real save acknowledgement.
    private var configurationValues: [String: Any] = ["model": "gpt-5.4", "thinking": "high",
        "permissions": ["sandbox": "workspaceWrite", "network": "restricted", "approvals": "on-request", "approval-reviewer": "user"]]
    private var permissionOptions: [[String: Any]] { [
        ["id": "sandbox", "label": "文件访问范围", "currentValue": "workspaceWrite", "options": [
            ["value": "readOnly", "label": "只读", "description": "允许读取文件；写入需要额外授权。"],
            ["value": "workspaceWrite", "label": "工作区可写"], ["value": "dangerFullAccess", "label": "完全访问"]]],
        ["id": "network", "label": "网络访问", "currentValue": "restricted", "options": [
            ["value": "restricted", "label": "限制联网"], ["value": "enabled", "label": "允许联网"]]],
        ["id": "approvals", "label": "何时申请审批", "currentValue": "on-request", "options": [
            ["value": "on-request", "label": "按需询问"], ["value": "never", "label": "不申请审批"]]],
        ["id": "approval-reviewer", "label": "谁来处理审批", "currentValue": "user", "options": [
            ["value": "user", "label": "由我处理"], ["value": "guardian_subagent", "label": "自动审查"]]]
    ] }

    func send(_ object: [String: Any]) -> Bool {
        if ProcessInfo.processInfo.arguments.contains("--preview-home-refresh-probe"),
           object["type"] as? String == "agent.state.request", object["scope"] as? String == "agent",
           object["runtimeId"] as? String == "preview-codex" {
            PreviewHomeRefreshProbe.shared.reads += 1
        }
        if (object["command"] as? [String: Any])?["type"] as? String == "session.sync" {
            ChatEntryProbe.shared.sentSync()
        }
        Task { @MainActor in
            if ProcessInfo.processInfo.arguments.contains("--preview-home-staged"), object["type"] as? String == "agent.state.request", object["scope"] as? String == "agent" {
                let delay: UInt64 = object["sessionId"] as? String == "replacement" ? 6 : object["runtimeId"] as? String == "preview-dsh" ? 3 : 1
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-bot-startup"), object["type"] as? String == "host.bot.read" {
                try? await Task.sleep(for: .seconds(1))
            }
            if slowSync, (object["command"] as? [String: Any])?["type"] as? String == "session.sync" {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
            self.reply(object)
        }
        return true
    }
    private func reply(_ object: [String: Any]) {
        if variant == 1 {
            if object["type"] as? String == "session.list" {
                receive?(["type": "session.list.result", "requestId": object["requestId"]!, "sessions": [
                    ["sessionId": "home-session-1", "name": "整理家庭照片脚本", "cwd": "/Users/home/scripts", "createdAt": 1793145600000,
                     "modifiedAt": 1793232000000, "messageCount": 4, "agentKind": "pi", "archived": false]], "currentProviders": []], "ctl")
            }
            return
        }
        if ProcessInfo.processInfo.arguments.contains("--preview-permission-options"),
           ["session.configuration.read", "session.configuration.save"].contains(object["type"] as? String ?? "") {
            if let values = object["values"] as? [String: Any] { configurationValues = values }
            receive?(["type": "session.configuration.result", "requestId": object["requestId"]!,
                "agentKind": object["agentKind"] ?? "codex", "cwd": object["cwd"] ?? "/Projects/orbis", "binding": "quiet-ui", "revision": 1,
                "values": configurationValues, "catalog": ["binding": "quiet-ui", "defaults": configurationValues,
                    "models": [["value": "gpt-5.4", "label": "GPT-5.4", "thinking": [["value": "high", "label": "高"]]]],
                    "permissions": permissionOptions]], "ctl")
            return
        }
        if object["type"] as? String == "session.list" {
            let names = ["对齐移动端的使用体验", "梳理项目中的页面结构", "检查服务端连接状态", "优化聊天滚动与输入体验", "整理测试结果", "添加扫码配对", "检查深色模式"]
            let longDirectory = ProcessInfo.processInfo.arguments.contains("--preview-long-directory") || ProcessInfo.processInfo.arguments.contains("--preview-home-long-list")
            let drawerLayout = ProcessInfo.processInfo.arguments.contains("--preview-drawer-layout")
            let manyDirectories = ProcessInfo.processInfo.arguments.contains("--preview-many-directories")
            let windowsDriveCase = ProcessInfo.processInfo.arguments.contains("--preview-windows-drive-case")
            var sessions: [[String: Any]] = (1...(longDirectory ? 25 : 7)).map { index -> [String: Any] in
                let agent = windowsDriveCase
                    ? (index % 3 == 1 ? "agy" : index % 3 == 2 ? "agyDesktop" : "codex")
                    : (index == 2 ? "pi" : index == 3 ? "dsh" : "codex")
                let layoutTitle = index == 4 ? "这是一个需要换行并且超过两行后显示省略号的很长会话标题，用来检查侧边栏卡片是否始终等高" : "短标题"
                let layoutRow = drawerLayout && (index == 4 || index == 5)
                let rowCwd: String
                if windowsDriveCase {
                    rowCwd = index % 3 == 1 ? "d:\\Projects\\OrbisApp" : index % 3 == 2 ? "d:/projects/orbisapp/" : "D:\\Projects\\OrbisApp"
                } else if manyDirectories {
                    rowCwd = "/Projects/test-\(index)"
                } else {
                    rowCwd = index == 2 ? "/Projects/website" : "/Projects/orbis"
                }
                return ["sessionId": "session-\(index)", "name": layoutRow ? layoutTitle : index <= names.count ? names[index - 1] : "较早会话 \(index)",
                 "cwd": rowCwd, "createdAt": 1793145600000, "modifiedAt": 1793232000000 - index * 100000 + (layoutRow ? 1000000 : 0) + (listMutation == "promote" && index == 15 ? 10000000 : 0),
                 "messageCount": 12, "agentKind": agent, "archived": archivedSessionIds.contains("session-\(index)"), "modelProvider": index == 4 ? "team" : "openai"]
            }
            if listMutation == "insert" {
                sessions.insert(["sessionId": "session-new", "name": "新插入的会话", "cwd": manyDirectories ? "/Projects/new" : "/Projects/orbis",
                    "createdAt": 1793232000001, "modifiedAt": 1793232000001, "messageCount": 0, "agentKind": "codex"], at: 0)
            } else if listMutation == "remove" { sessions.removeAll { $0["sessionId"] as? String == "session-1" } }
            receive?(["type": "session.list.result", "requestId": object["requestId"]!, "sessions": sessions,
                      "currentProviders": [["agentKind": "codex", "provider": "openai"], ["agentKind": "codexDesktop", "provider": "openai"]]], "ctl")
        } else if object["type"] as? String == "session.archive", let id = object["sessionId"] as? String,
                  let archived = object["archived"] as? Bool {
            if archived { archivedSessionIds.insert(id) } else { archivedSessionIds.remove(id) }
            receive?(["type": "session.archive.changed", "requestId": object["requestId"]!,
                      "sessionId": id, "agentKind": object["agentKind"]!, "archived": archived], "ctl")
        } else if object["type"] as? String == "session.activate", ProcessInfo.processInfo.arguments.contains("--preview-launch-fail") {
            // 夹具：Host 明确拒绝启动（ADR-0049 §6.8 的失败原位路径）。默认不回复，停在“启动中”。
            let requestId = object["requestId"]!
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                self?.receive?(["type": "protocol.error", "requestId": requestId, "code": "agent_unavailable", "message": "对应的 agent 后端未就绪"], "ctl")
            }
        } else if object["type"] as? String == "session.activate", ProcessInfo.processInfo.arguments.contains("--preview-launch-slow") {
            // 夹具：启动约 3 秒后成功（ADR-0049 §6.8 的成功路径）：Runtime 先上线，再回复同一 requestId 的 session.activated。
            let requestId = object["requestId"]!
            let target = object["target"] as? [String: Any] ?? [:]
            let session = target["type"] as? String == "resume" ? target["sessionId"] as? String ?? "session-launched" : "session-launched"
            let cwd = target["cwd"] as? String ?? "/Projects/orbis"
            Task { @MainActor [weak self] in
                // 等启动页上有一条等待会话启动的消息（最多 60 秒），再过 3 秒上线，演示启动中发送与输入焦点交接。
                for _ in 0..<300 where self?.launchGate?() == false { try? await Task.sleep(nanoseconds: 200_000_000) }
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard let self else { return }
                self.launchedSessions["preview-launched"] = session
                self.receive?(["type": "runtime.online", "runtime": ["runtimeId": "preview-launched", "sessionId": session,
                    "sessionName": "刚启动的会话", "name": "Pi", "cwd": cwd, "status": "idle", "agentKind": "pi"]], "ctl")
                self.receive?(["type": "session.activated", "requestId": requestId, "sessionId": session], "ctl")
            }
        } else if object["type"] as? String == "notification.sync", let runtime = object["runtimeId"] as? String {
            let notices: [[String: Any]] = screen == "queue" || screen == "notices" ? [["notificationId": "preview-notice", "producerEpoch": "preview-producer", "code": "test_ready", "occurrenceId": "preview-occurrence", "scope": [:], "severity": "warning", "message": "模型服务等待恢复，电脑端会继续核对。", "lifecycle": "condition", "createdAt": 1793232000000, "updatedAt": 1793232000000, "verification": "unknown"]] : []
            receive?(["type": "notification.snapshot", "protocolVersion": orbisProtocolVersion, "hostEpoch": "preview-notices", "runtimeId": runtime, "sessionId": runtime == "preview-codex" ? "session-1" : runtime == "preview-pi" ? "session-2" : "session-3", "revision": 1, "complete": true, "verification": notices.isEmpty ? "confirmed" : "unknown", "notifications": notices], "ctl")
        } else if object["type"] as? String == "notification.dismiss", let runtime = object["runtimeId"] as? String {
            receive?(["type": "notification.snapshot", "protocolVersion": orbisProtocolVersion, "hostEpoch": "preview-notices", "runtimeId": runtime, "sessionId": "session-1", "revision": 2, "complete": true, "verification": "confirmed", "notifications": []], "ctl")
        } else if object["type"] as? String == "agent.state.request", object["scope"] as? String == "agent" {
            let runtime = object["runtimeId"] as? String ?? "preview-codex", session = object["sessionId"] as? String ?? "session-1"
            if ProcessInfo.processInfo.arguments.contains("--preview-home-read-failure"), runtime == "preview-pi", !homeReadFailed {
                homeReadFailed = true
                receive?(["type": "protocol.error", "requestId": object["requestId"]!, "message": "会话状态读取失败，请重试"], "ctl")
                return
            }
            // Cards are already published; a replaced session then fails its first read in the background.
            if ProcessInfo.processInfo.arguments.contains("--preview-home-background-failure") {
                if session == "replacement-pi", !homeReadFailed {
                    homeReadFailed = true
                    receive?(["type": "protocol.error", "requestId": object["requestId"]!, "message": "会话状态读取失败，请重试"], "ctl")
                    return
                }
                if runtime == "preview-dsh", !homeReplayScheduled {
                    homeReplayScheduled = true
                    Task { @MainActor [weak self] in
                        try? await Task.sleep(nanoseconds: 2_000_000_000)
                        self?.receive?(["type": "runtime.online", "runtime": ["runtimeId": "preview-pi", "sessionId": "replacement-pi", "name": "Pi",
                                                                              "cwd": "/Projects/website", "status": "running", "agentKind": "pi"]], "ctl")
                    }
                }
            }
            // 交互由 agent.state 的 interactions 领域持有（持有后旧的 interaction.requested 事件被忽略），夹具请求须放在这里。
            func previewInteractions(_ runtime: String) -> [String: Any] {
                guard runtime == "preview-codex" else { return [:] }
                let expires = Int64(Date().timeIntervalSince1970 * 1000) + 300000
                var rows: [[String: Any]] = []
                if screen == "approval" {
                    rows.append(["runtimeId": runtime, "requestId": "preview-approval", "extensionId": "preview", "kind": "confirm", "title": "允许执行验证命令？", "description": "Agent 请求运行项目的测试，以检查本次修改。", "argumentSummary": "swift test --package-path ios/Orbis", "expiresAt": expires])
                }
                if screen == "interactions" {
                    if ProcessInfo.processInfo.arguments.contains("--preview-questionnaire") {
                        let firstOptions: [[String: Any]] = (1...12).map { index in
                            ["value": "choice-\(index)", "label": "长选项 \(index)", "description": "用于验证回答卡片在内容超出可视区域时仍可独立滚动。"]
                        }
                        var questions: [[String: Any]] = [
                            ["id": "preference", "header": "偏好", "question": "请选择一个偏好", "options": firstOptions,
                             "multiSelect": false, "allowOther": true, "allowNotes": true, "secret": false],
                            ["id": "details", "header": "补充", "question": "是否还需要补充说明？", "options": [
                                ["value": "yes", "label": "需要", "description": "继续填写补充说明。"],
                                ["value": "no", "label": "不需要", "description": "无需填写其他内容。"],
                             ], "multiSelect": false, "allowOther": false, "allowNotes": false, "secret": false],
                        ]
                        if ProcessInfo.processInfo.arguments.contains("--preview-questionnaire-single") {
                            questions = Array(questions.prefix(1))
                        }
                        rows.append(["runtimeId": runtime, "requestId": "preview-questionnaire", "extensionId": "preview",
                                     "kind": "questionnaire", "title": "回答问题", "expiresAt": expires, "questions": questions])
                    } else {
                        for (id, title, kind) in [("draft-one", "填写验证说明", "input"), ("draft-two", "确认下一步", "confirm")] {
                            rows.append(["runtimeId": runtime, "requestId": id, "extensionId": "preview", "kind": kind, "title": title, "placeholder": "输入验证说明", "expiresAt": expires])
                        }
                    }
                }
                return Dictionary(uniqueKeysWithValues: rows.map { ($0["requestId"] as! String, $0) })
            }
            let unifiedPhantomPreview = ProcessInfo.processInfo.arguments.contains("--preview-unified-codex-phantom-regression")
            let epoch = variant == 1 ? "preview-model-2" : "preview-model"
            let kind: String = {
                if unifiedPhantomPreview {
                    if runtime == "codex:019c-cli" { return "codex" }
                    if runtime == "codex-desktop:019c-desk" { return "codexDesktop" }
                    if runtime == "7d0c4f1e-pi-live" { return "pi" }
                }
                return object["agentKind"] as? String ?? "codex"
            }()
            let titles = ["preview-codex": "对齐移动端的使用体验", "preview-pi": "梳理项目中的页面结构",
                          "preview-dsh": "检查服务端连接状态", "home-pi": "整理家庭照片脚本",
                          "codex:019c-cli": "项目A会话", "codex-desktop:019c-desk": "升级数据库索引"]
            let cwd = variant == 1 ? "/Users/home/scripts" : runtime == "preview-pi" ? "/Projects/website" : "/Projects/orbis"
            let supported = ["identity", "interactions", "execution", "model", "context"]
            let requested = object["domains"] as? [String] ?? supported
            let domains = supported.filter { requested.contains($0) }.map { name -> [String: Any] in
                var value: [String: Any] = name == "identity" ? {
                    var identityValue: [String: Any] = ["runtimeId": runtime, "sessionId": session,
                        "name": agentTitle(kind), "cwd": cwd, "agentKind": kind]
                    if !(unifiedPhantomPreview && runtime == "7d0c4f1e-pi-live") {
                        identityValue["sessionName"] = session == "replacement" ? "已完整切换的会话" : titles[runtime] ?? "滚动测试会话 \(session)"
                    }
                    if unifiedPhantomPreview && runtime == "codex:019c-cli" {
                        identityValue["codexCatalogId"] = "codex-history:" + String(repeating: "a", count: 64)
                    } else if unifiedPhantomPreview && runtime == "codex-desktop:019c-desk" {
                        identityValue["codexCatalogId"] = "codex-history:" + String(repeating: "b", count: 64)
                    }
                    return identityValue
                }() :
                    name == "interactions" ? previewInteractions(runtime) : name == "execution" ? ["phase": unifiedPhantomPreview && runtime == "codex-desktop:019c-desk" ? "running" : "idle", "waitingFor": [], "retry": "unavailable", "compaction": compacting && runtime == "preview-codex" ? ["phase": "running"] : "unavailable", "turn": ["turnId": "preview-turn", "startedAt": 1793232000000, "durationMs": 3240]] : name == "model" ? ["provider": "openai", "id": "gpt-5.4", "name": modelName, "thinkingLevel": "high"] : ["tokens": 24000, "contextWindow": 128000, "percent": 18.75]
                if name == "execution", keyboardStream, runtime == "preview-codex" { value["phase"] = "running" }
                if ProcessInfo.processInfo.arguments.contains("--preview-current-turn"), runtime == "preview-codex" {
                    if name == "execution" { value["phase"] = "running" }
                    if name == "model", !ProcessInfo.processInfo.arguments.contains("--preview-old-turn-host") {
                        value["currentTurnSupported"] = true
                        let unchanged = ProcessInfo.processInfo.arguments.contains("--preview-unchanged-turn")
                        let currentModel = unchanged ? ["provider": "openai", "id": "gpt-5.4"] :
                            ["provider": "openai", "id": "gpt-5.3", "name": "GPT-5.3"]
                        value["currentTurn"] = ["turnId": "preview-turn", "model": currentModel, "thinkingLevel": unchanged ? "high" : "medium"]
                    }
                }
                if name == "execution", runtime == "preview-codex", ProcessInfo.processInfo.arguments.contains("--preview-background-tasks") {
                    let partial = ProcessInfo.processInfo.arguments.contains("--preview-background-incomplete")
                    value["tasks"] = ["availability": partial ? "unknown" : "ready", "truncated": partial, "items": [
                        ["id": "review", "title": "检查代码", "kind": "Explore", "status": partial ? "completed" : "running"],
                        ["id": "tests", "title": "运行测试", "kind": "general-purpose", "status": partial ? "completed" : "running", "parentId": "review"]
                    ]]
                }
                return ["domain": name, "modelEpoch": epoch, "revision": 1, "availability": "ready", "completeness": "complete", "projectionComplete": true,
                        "source": ["producer": "host", "sourceId": "preview-host", "sourceEpoch": "preview-source", "sourceRevision": 1], "checkedAt": 1793232000000, "value": value]
            }
            // SC54–59 fixtures obey the same bounded domain/format contract as a Host.
            var snapshot: [String: Any] = ["type": "agent.state.snapshot", "requestId": object["requestId"]!, "scope": "agent", "runtimeId": runtime, "sessionId": session, "agentKind": kind, "modelEpoch": epoch, "domains": domains, "missing": requested.filter { !supported.contains($0) }.map { ["domain": $0, "reason": "no_state"] }, "truncated": false]
            if let format = object["stateFormat"] { snapshot["stateFormat"] = format }
            receive?(snapshot, "ctl")
            if ProcessInfo.processInfo.arguments.contains("--preview-home-staged"), runtime == "preview-dsh", !homeReplayScheduled {
                homeReplayScheduled = true
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                    guard let self else { return }
                    self.receive?(["type": "runtime.online", "runtime": ["runtimeId": "preview-codex", "sessionId": "replacement", "name": "Agent", "cwd": "", "status": "unknown"]], "ctl")
                    self.receive?(["type": "device.path", "path": "lan", "rttMs": 8], "ctl")
                }
            }
            if ProcessInfo.processInfo.arguments.contains("--preview-home-replay"), !homeReplayScheduled {
                homeReplayScheduled = true
                Task { @MainActor [weak self] in
                    do { try await Task.sleep(nanoseconds: 2_000_000_000) } catch { return }
                    guard let self else { return }
                    let stubs: [[String: Any]] = [("preview-codex", "session-1"), ("preview-pi", "session-2"), ("preview-dsh", "session-3")].map { id, session in
                        ["runtimeId": id, "sessionId": session, "name": "Agent", "cwd": "", "status": "unknown"]
                    }
                    self.receive?(["type": "device.ready", "modelEpoch": "preview-model", "runtimes": stubs], "ctl")
                    self.receive?(["type": "runtime.online", "runtime": stubs[0]], "ctl")
                    self.event(["type": "runtime.metadata", "metadata": ["cwd": "", "name": "Agent", "status": "unknown"]])
                    self.receive?(["type": "device.path", "path": "lan", "rttMs": 8], "ctl")
                }
            }
        } else if object["type"] as? String == "agent.state.request", object["scope"] as? String == "device" {
            let names = object["domains"] as? [String] ?? []
            receive?(["type": "agent.state.snapshot", "requestId": object["requestId"]!, "scope": "device", "modelEpoch": "preview-model", "domains": [], "missing": names.map { ["domain": $0, "reason": "no_state"] }, "truncated": false], "ctl")
        } else if object["type"] as? String == "agent.state.request" {
            let requested = object["domains"] as? [String] ?? HostState.domainNames
            let domains = requested.map { name -> [String: Any] in
                ["domain": name, "modelEpoch": "preview-model", "revision": name == "providers" ? providerRevision : 1,
                 "availability": "ready", "completeness": "complete", "projectionComplete": true,
                 "source": ["producer": "host", "sourceId": "preview-host", "sourceEpoch": "preview-source", "sourceRevision": 1],
                 "checkedAt": 1793232000000, "value": domainValue(name)]
            }
            var snapshot: [String: Any] = ["type": "agent.state.snapshot", "requestId": object["requestId"]!, "scope": "host", "modelEpoch": "preview-model", "domains": domains, "missing": [], "truncated": false]
            if let format = object["stateFormat"] { snapshot["stateFormat"] = format }
            receive?(snapshot, "ctl")
        } else if object["type"] as? String == "provider.subscription", let kind = object["kind"] as? String {
            let used = quotaReads; quotaReads += 1
            let failQuota = ProcessInfo.processInfo.arguments.contains("--preview-quota-error") && used == 1
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(failQuota ? 150 : 900))
                if failQuota {
                    self?.receive?(["type": "provider.subscription.result", "requestId": object["requestId"]!, "kind": kind, "id": object["id"]!,
                        "error": "登录已过期，请重新登录电脑端"], "ctl")
                } else {
                    self?.receive?(["type": "provider.subscription.result", "requestId": object["requestId"]!, "kind": kind, "id": object["id"]!,
                        "quota": ["checkedAt": 1793232000000, "windows": [
                            ["name": "five_hour", "remainingPercent": (kind == "codex" ? 82 : 64) - used, "resetsAt": 1793242000000],
                            ["name": "seven_day", "remainingPercent": kind == "codex" ? 35 : 18, "resetsAt": 1793432000000]]]], "ctl")
                }
            }
        } else if object["type"] as? String == "agent.enablement.read" {
            let agents: [[String: Any]] = [
                ["kind": "codex", "label": "Codex CLI", "enabled": true],
                ["kind": "codexDesktop", "label": "Codex Desktop", "enabled": true],
                ["kind": "kimiCode", "label": "Kimi Code Web", "enabled": true],
                ["kind": "kimiCodeDesktop", "label": "Kimi Code 桌面版", "enabled": true],
                ["kind": "pi", "label": "Pi", "enabled": false]
            ]
            receive?(["type": "agent.enablement.snapshot", "requestId": object["requestId"]!,
                      "snapshot": ["revision": 1, "agents": agents]], "ctl")
        } else if object["type"] as? String == "agent.extensions.read" {
            receive?(["type": "agent.extensions.snapshot", "requestId": object["requestId"]!,
                      "snapshot": previewExtensionsSnapshot()], "ctl")
        } else if object["type"] as? String == "agent.extensions.mcp.toggle",
                  let serverId = object["serverId"] as? String,
                  let target = object["target"] as? String,
                  let enabled = object["enabled"] as? Bool {
            if enabled { mcpEnabledTargets[serverId, default: []].insert(target) }
            else { mcpEnabledTargets[serverId, default: []].remove(target) }
            extensionRevision += 1
            receive?(["type": "agent.extensions.result", "requestId": object["requestId"]!,
                      "status": "applied", "snapshot": previewExtensionsSnapshot()], "ctl")
        } else if object["type"] as? String == "agent.extensions.skill.toggle",
                  let skillId = object["skillId"] as? String,
                  let target = object["target"] as? String,
                  let enabled = object["enabled"] as? Bool {
            if enabled { skillEnabledTargets[skillId, default: []].insert(target) }
            else { skillEnabledTargets[skillId, default: []].remove(target) }
            extensionRevision += 1
            receive?(["type": "agent.extensions.result", "requestId": object["requestId"]!,
                      "status": "applied", "snapshot": previewExtensionsSnapshot()], "ctl")
        } else if object["type"] as? String == "agent.extensions.resync" {
            extensionDrifted = false
            extensionRevision += 1
            receive?(["type": "agent.extensions.result", "requestId": object["requestId"]!,
                      "status": "applied", "message": "已重新同步 2 项扩展配置",
                      "snapshot": previewExtensionsSnapshot()], "ctl")
        } else if ProcessInfo.processInfo.arguments.contains("--preview-bot-cold-failure"),
                  let type = object["type"] as? String, ["host.bot.read", "host.bot.open"].contains(type) {
            if type == "host.bot.open" {
                receive?(["type": "protocol.error", "requestId": object["requestId"]!, "code": "bot_operation_failed",
                          "message": "Preview: Bot unavailable"], "ctl")
            }
        } else if object["type"] as? String == "host.bot.read" {
            receive?(["type": "host.bot.snapshot", "requestId": object["requestId"]!,
                      "snapshot": previewBotSnapshot()], "ctl")
        } else if object["type"] as? String == "host.bot.select" {
            if let botId = object["botId"] as? String, !botId.isEmpty { botActiveId = botId }
            botRevision += 1
            receive?(["type": "host.bot.result", "requestId": object["requestId"]!,
                      "snapshot": previewBotSnapshot()], "ctl")
        } else if object["type"] as? String == "host.bot.open" {
            receive?(["type": "host.bot.result", "requestId": object["requestId"]!,
                      "snapshot": previewBotSnapshot(),
                      "activated": ["sessionId": botSessionId, "runtimeId": "preview-codex"]], "ctl")
        } else if object["type"] as? String == "host.bot.configure" {
            if let soul = object["soul"] as? String { botSoul = soul }
            if let memory = object["memory"] as? String { botMemory = memory }
            if let engineKind = object["engineKind"] as? String, !engineKind.isEmpty {
                botEnginesById[botActiveId] = engineKind
            }
            botRevision += 1
            receive?(["type": "host.bot.result", "requestId": object["requestId"]!,
                      "status": "applied", "snapshot": previewBotSnapshot()], "ctl")
        } else if object["type"] as? String == "host.bot.reset" {
            botRevision += 1
            botSessionId = "bot-session-\(botRevision)"
            receive?(["type": "host.bot.result", "requestId": object["requestId"]!,
                      "snapshot": previewBotSnapshot()], "ctl")
        } else if object["type"] as? String == "host.bot.control", object["action"] as? String == "close_workbench_cards",
                  let targets = object["targets"] as? [[String: String]] {
            for target in targets {
                if target["kind"] == "settled" { closedWorkbenchRecords.insert(target["itemId"]!) }
                else { closedWorkbenchItems.insert(target["itemId"]!) }
            }
            botRevision += 1
            receive?(["type": "host.bot.result", "requestId": object["requestId"]!,
                      "status": "applied", "snapshot": previewBotSnapshot()], "ctl")
        } else if object["type"] as? String == "host.bot.decision.respond",
                  let decisionId = object["decisionId"] as? String {
            resolvedAsyncDecisionIds.insert(decisionId)
            botRevision += 1
            let action = object["action"] as? String ?? "select"
            var reply: [String: Any] = [
                "type": "host.bot.result",
                "requestId": object["requestId"]!,
                "status": "applied",
                "snapshot": previewBotSnapshot(),
            ]
            if action != "dismiss" {
                reply["message"] = "已收到选择，将在当前步骤后生效"
            }
            receive?(reply, "ctl")
        } else if ["host.bot.watch", "host.bot.respond", "host.bot.control"].contains(object["type"] as? String ?? "") {
            if object["type"] as? String == "host.bot.control", let action = object["action"] as? String {
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                if action == "upsert_schedule", let input = object["schedule"] as? [String: Any] {
                    let id = (input["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? ("sched-" + UUID().uuidString.prefix(8))
                    let existingIdx = botSchedules.firstIndex { ($0["id"] as? String) == id }
                    var row = existingIdx.map { botSchedules[$0] } ?? [
                        "id": id,
                        "enabled": true,
                        "timezone": TimeZone.current.identifier,
                        "nextRunAt": nowMs + 3_600_000,
                        "createdAt": nowMs,
                    ]
                    for (k, v) in input {
                        if v is NSNull { row.removeValue(forKey: k) }
                        else { row[k] = v }
                    }
                    row["id"] = id
                    row["updatedAt"] = nowMs
                    if row["preset"] == nil { row["preset"] = (row["triggerKind"] as? String) == "once" ? "once" : "custom" }
                    if row["timezone"] == nil { row["timezone"] = TimeZone.current.identifier }
                    if let existingIdx { botSchedules[existingIdx] = row }
                    else { botSchedules.append(row) }
                } else if action == "toggle_schedule", let sid = object["scheduleId"] as? String, let en = object["enabled"] as? Bool {
                    if let idx = botSchedules.firstIndex(where: { ($0["id"] as? String) == sid }) {
                        botSchedules[idx]["enabled"] = en
                        if en {
                            botSchedules[idx].removeValue(forKey: "autoDisabledReason")
                            botSchedules[idx]["consecutiveFailures"] = 0
                        }
                        botSchedules[idx]["updatedAt"] = nowMs
                    }
                } else if action == "delete_schedule", let sid = object["scheduleId"] as? String {
                    botSchedules.removeAll { ($0["id"] as? String) == sid }
                } else if action == "run_schedule_now", let sid = object["scheduleId"] as? String {
                    if let idx = botSchedules.firstIndex(where: { ($0["id"] as? String) == sid }) {
                        var runs = (botSchedules[idx]["recentRuns"] as? [[String: Any]]) ?? []
                        runs.insert([
                            "runId": "run-" + UUID().uuidString.prefix(8),
                            "trigger": "manual",
                            "status": "succeeded",
                            "scheduledFor": nowMs,
                            "startedAt": nowMs,
                            "finishedAt": nowMs + 100,
                        ], at: 0)
                        botSchedules[idx]["recentRuns"] = Array(runs.prefix(10))
                        botSchedules[idx]["lastRunAt"] = nowMs
                        botSchedules[idx]["lastRunStatus"] = "succeeded"
                        botSchedules[idx]["updatedAt"] = nowMs
                    }
                }
            }
            botRevision += 1
            receive?(["type": "host.bot.result", "requestId": object["requestId"]!,
                      "status": "applied", "snapshot": previewBotSnapshot()], "ctl")
        } else if object["type"] as? String == "host.resources.read" {
            receive?(["type": "host.resources.snapshot", "requestId": object["requestId"]!,
                      "snapshot": previewResourcesSnapshot()], "ctl")
        } else if object["type"] as? String == "host.resources.action" {
            if let action = object["action"] as? [String: Any], let kind = action["kind"] as? String {
                if kind == "cleanup_orphans" {
                    resourceOrphanCleaned = true
                } else if kind == "terminate_process", let tid = action["targetId"] as? String {
                    resourceTerminatedIds.insert(tid)
                } else if kind == "terminate_processes", let targets = action["targets"] as? [[String: Any]] {
                    for item in targets { if let tid = item["targetId"] as? String { resourceTerminatedIds.insert(tid) } }
                }
            }
            receive?(["type": "host.resources.result", "requestId": object["requestId"]!,
                      "ok": true, "snapshot": previewResourcesSnapshot()], "ctl")
        } else if ["host.desktop.state.read", "host.desktop.start", "host.desktop.configure"].contains(object["type"] as? String ?? "") {
            let sid = (object["sessionId"] as? String) ?? "orbis-desktop:preview-session-0001"
            var state: [String: Any] = [
                "type": "host.desktop.state",
                "platform": "darwin",
                "policy": ["enabled": true, "allowInput": true],
                "permissions": ["screenRecording": "granted", "accessibility": "granted"],
                "displays": [
                    ["id": "1", "name": "Built-in Retina Display", "width": 1440, "height": 900, "physicalWidth": 2880, "physicalHeight": 1800, "scaleFactor": 2.0, "originX": 0, "originY": 0, "isPrimary": true],
                    ["id": "2", "name": "Studio Display", "width": 2560, "height": 1440, "physicalWidth": 5120, "physicalHeight": 2880, "scaleFactor": 2.0, "originX": 1440, "originY": 0, "isPrimary": false],
                ],
                "supportedCodecs": ["h264", "jpeg"],
                "activeSessionId": (object["type"] as? String) == "host.desktop.state.read" ? NSNull() : sid,
                "activeDisplayId": (object["displayId"] as? String) ?? "1",
                "activeCodec": "h264",
                "transportMode": "e2ee",
                "targetBitrateKbps": 1200,
                "targetFps": 24,
                "uploadDirectory": "/Users/demo/Downloads/Orbis",
            ]
            if let reqId = object["requestId"] as? String {
                state["requestId"] = reqId
            }
            receive?(state, "ctl")
            if (object["type"] as? String) == "host.desktop.start",
               ProcessInfo.processInfo.arguments.contains("--preview-rd-live-frames") {
                let fmt = UIGraphicsImageRendererFormat.default()
                fmt.scale = 1
                let img = UIGraphicsImageRenderer(size: CGSize(width: 640, height: 360), format: fmt).image { ctx in
                    UIColor(red: 0.04, green: 0.11, blue: 0.28, alpha: 1).setFill()
                    ctx.fill(CGRect(x: 0, y: 0, width: 640, height: 360))
                    UIColor(red: 0.96, green: 0.14, blue: 0.16, alpha: 1).setFill()
                    ctx.fill(CGRect(x: 280, y: 140, width: 80, height: 80))
                }
                if let jpeg = img.jpegData(compressionQuality: 0.92),
                   let media = try? RemoteDesktopMediaFrame(
                       codec: .jpeg, keyframe: true, width: 640, height: 360,
                       scalePercent: 100, seq: 1, timestampMs: 16, data: jpeg
                   ).encode(),
                   let chunk = try? ArtifactChunk(
                       runtimeId: remoteDesktopBinaryRuntimeId, transferId: sid, offset: 0, bytes: media
                   ).encoded() {
                    receive?(["type": "_artifact.chunk", "data": chunk], "bulk")
                }
            }
        } else if object["type"] as? String == "host.desktop.stop" {
            if let sid = object["sessionId"] as? String {
                receive?(["type": "host.desktop.ended", "sessionId": sid, "reason": "stopped"], "ctl")
            }
        } else if object["type"] as? String == "file.upload.init",
                  let reqId = object["requestId"] as? String,
                  reqId.hasPrefix("host-desktop:upload:") {
            let fileName = (object["fileName"] as? String) ?? "upload.png"
            let size = (object["size"] as? Int) ?? (object["size"] as? Int64).map(Int.init) ?? 0
            let sha = (object["sha256"] as? String) ?? String(repeating: "a", count: 64)
            let uploadId = "preview-rd-upload-" + UUID().uuidString.lowercased()
            receive?(["type": "file.upload.ready", "protocolVersion": orbisProtocolVersion, "requestId": reqId, "uploadId": uploadId, "chunkSize": 65536, "receivedBytes": 0], "ctl")
            receive?(["type": "file.upload.finished", "protocolVersion": orbisProtocolVersion, "uploadId": uploadId, "path": "/Users/demo/Downloads/Orbis/\(fileName)", "size": size, "sha256": sha], "ctl")
        } else if object["type"] as? String == "host.desktop.clipboard" {
            let sid = (object["sessionId"] as? String) ?? "orbis-desktop:preview-session-0001"
            let reqId = (object["requestId"] as? String) ?? "preview-clip"
            let action = (object["action"] as? String) ?? "read"
            var reply: [String: Any] = ["type": "host.desktop.clipboard.result", "requestId": reqId, "sessionId": sid, "ok": true]
            if action == "read" {
                reply["text"] = "Orbis Remote Desktop Preview"
            } else if action == "write_files" {
                reply["paths"] = (object["paths"] as? [String]) ?? []
                reply["pasted"] = (object["paste"] as? Bool) ?? true
            }
            receive?(reply, "ctl")
        } else if object["type"] as? String == "provider.switch", let kind = object["kind"] as? String, let id = object["id"] as? String {
            if kind == "pi" {
                if object["enabled"] as? Bool == true { enabledProviders[kind, default: []].insert(id) }
                else { enabledProviders[kind, default: []].remove(id) }
            } else { enabledProviders[kind] = [id] }
            providerRevision += 1
            receive?(["type": "provider.result", "requestId": object["requestId"]!, "kind": kind,
                      "notice": kind == "pi" ? "显式供应商已更新；已有 Pi 请重新打开，再用 /model 选择模型。" : "供应商已切换；请重新打开会话。独立终端也需重启。"], "ctl")
        } else if object["type"] as? String == "diagnostics.request" {
            let next = object["cursor"] == nil
            let records: [[String: Any]] = next ? [
                ["recordId": "preview-log-1", "hostId": "preview-host", "category": "连接", "severity": "info", "message": "安全通道已建立", "at": 1793232000000],
                ["recordId": "preview-log-2", "hostId": "preview-host", "category": "会话目录", "severity": "info", "message": "已核对三个后端的会话目录", "at": 1793232000100]
            ] : [["recordId": "preview-log-3", "hostId": "preview-host", "category": "供应商", "severity": "info", "message": "供应商配置读取完成", "at": 1793232000200]]
            receive?(["type": "diagnostics.page", "requestId": object["requestId"]!,
                      "page": ["records": records, "nextCursor": next ? "preview-next" as Any : NSNull(), "truncated": false]], "ctl")
        } else if object["type"] as? String == "host.shared_workspace.roots.read", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace") {
            receive?(["type": "host.shared_workspace.roots.result", "requestId": object["requestId"]!, "ok": true,
                      "roots": [
                        ["kind": "home", "name": "主目录", "path": "/Users/demo"],
                        ["kind": "desktop", "name": "桌面", "path": "/Users/demo/Desktop"],
                        ["kind": "downloads", "name": "下载", "path": "/Users/demo/Downloads"],
                        ["kind": "root", "name": "/", "path": "/"]
                      ]], "ctl")
        } else if object["type"] as? String == "host.shared_workspace.list", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace") {
            let rawPath = (object["path"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedPath = rawPath.isEmpty ? "/Projects/orbis" : rawPath
            let parentPath = previewWorkspaceParentPath(of: resolvedPath)
            let query = (object["query"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let sort = (object["sort"] as? String) == "modified" ? "modified" : "name"
            let offset = max(0, swOptionalInt(object["offset"]) ?? 0)
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let mappedEntries = previewWorkspaceEntries(for: resolvedPath, nowMs: nowMs, sort: sort)
            let allMatching = query.isEmpty ? mappedEntries : mappedEntries.filter { (($0["name"] as? String) ?? "").lowercased().contains(query) }
            let totalEntries = allMatching.count
            let pageEntries = Array(allMatching.dropFirst(min(offset, totalEntries)).prefix(200))
            let truncated = (offset + pageEntries.count) < totalEntries
            var payload: [String: Any] = [
                "type": "host.shared_workspace.list.result",
                "requestId": object["requestId"]!,
                "ok": true,
                "path": resolvedPath,
                "entries": pageEntries,
                "totalEntries": totalEntries,
                "sort": sort,
            ]
            if let parentPath { payload["parentPath"] = parentPath }
            if !query.isEmpty { payload["query"] = query }
            if offset > 0 { payload["offset"] = offset }
            if truncated { payload["truncated"] = true }
            receive?(payload, "ctl")
        } else if object["type"] as? String == "host.shared_workspace.locate", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace") {
            let rawPath = (object["path"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawCwd = (object["cwd"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let baseCwd = rawCwd.isEmpty ? "/Projects/orbis" : rawCwd
            let sort = (object["sort"] as? String) == "modified" ? "modified" : "name"
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let resolvedPath: String
            if messageFileReferenceId(rawPath) != nil {
                resolvedPath = "/Projects/orbis/outputs/dashboard.html"
            } else {
                let parsed = parseMarkdownFileLinkTarget(rawPath)?.path ?? rawPath
                let cleaned = parsed.count > 1 && parsed.hasSuffix("/") ? String(parsed.dropLast()) : parsed
                if cleaned.isEmpty {
                    resolvedPath = baseCwd
                } else if cleaned.hasPrefix("/") {
                    resolvedPath = sharedWorkspaceResolveRelativePath(baseDir: "/", relativePath: cleaned)
                } else {
                    resolvedPath = sharedWorkspaceResolveRelativePath(baseDir: baseCwd, relativePath: cleaned)
                }
            }
            let knownDirectories: Set<String> = [
                "/", "/Projects", "/Projects/orbis", "/Projects/orbis/outputs",
                "/Users", "/Users/demo", "/Users/demo/Desktop", "/Users/demo/Downloads",
            ]
            if knownDirectories.contains(resolvedPath) {
                let allEntries = previewWorkspaceEntries(for: resolvedPath, nowMs: nowMs, sort: sort)
                let pageEntries = Array(allEntries.prefix(200))
                var payload: [String: Any] = [
                    "type": "host.shared_workspace.locate.result",
                    "requestId": object["requestId"]!,
                    "ok": true,
                    "kind": "directory",
                    "resolvedPath": resolvedPath,
                    "directoryPath": resolvedPath,
                    "entries": pageEntries,
                    "totalEntries": allEntries.count,
                    "truncated": pageEntries.count < allEntries.count,
                    "sort": sort,
                ]
                if let parentPath = previewWorkspaceParentPath(of: resolvedPath) { payload["parentPath"] = parentPath }
                receive?(payload, "ctl")
            } else {
                let dirPath = sharedWorkspaceParentDirectory(of: resolvedPath)
                let parentEntries = previewWorkspaceEntries(for: dirPath, nowMs: nowMs, sort: sort)
                if let entry = parentEntries.first(where: { ($0["path"] as? String) == resolvedPath }) {
                    let pageEntries = Array(parentEntries.prefix(200))
                    var payload: [String: Any] = [
                        "type": "host.shared_workspace.locate.result",
                        "requestId": object["requestId"]!,
                        "ok": true,
                        "kind": "file",
                        "resolvedPath": resolvedPath,
                        "directoryPath": dirPath,
                        "entry": entry,
                        "entries": pageEntries,
                        "totalEntries": parentEntries.count,
                        "truncated": pageEntries.count < parentEntries.count,
                        "sort": sort,
                    ]
                    if let parentOfParent = previewWorkspaceParentPath(of: dirPath) { payload["parentPath"] = parentOfParent }
                    receive?(payload, "ctl")
                } else {
                    receive?(["type": "host.shared_workspace.locate.result", "requestId": object["requestId"]!,
                              "ok": false, "directoryPath": dirPath, "error": "路径不存在"], "ctl")
                }
            }
        } else if object["type"] as? String == "host.shared_workspace.dependencies", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace") {
            let filePath = (object["path"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let dir = sharedWorkspaceParentDirectory(of: filePath)
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            let dependencies: [[String: Any]]
            let totalBytes: Int64
            if filePath.hasSuffix("/dashboard.html") {
                let cssSize = previewWorkspaceDashboardCSS.utf8.count
                let chartSize = previewWorkspaceChartPNG.count
                let bigJsonSize = 2_450_000
                dependencies = [
                    [
                        "reference": "./styles.css",
                        "path": "\(dir)/styles.css",
                        "name": "styles.css",
                        "kind": "style",
                        "mimeType": "text/css; charset=utf-8",
                        "sizeBytes": cssSize,
                        "modifiedAtMs": nowMs - 45_000,
                        "exists": true,
                        "tooLargeForInline": false,
                    ],
                    [
                        "reference": "./chart.png",
                        "path": "\(dir)/chart.png",
                        "name": "chart.png",
                        "kind": "image",
                        "mimeType": "image/png",
                        "sizeBytes": chartSize,
                        "modifiedAtMs": nowMs - 25_000,
                        "exists": true,
                        "tooLargeForInline": false,
                    ],
                    [
                        "reference": "./metrics-big.json",
                        "path": "\(dir)/metrics-big.json",
                        "name": "metrics-big.json",
                        "kind": "data",
                        "mimeType": "application/json",
                        "sizeBytes": bigJsonSize,
                        "modifiedAtMs": nowMs - 90_000,
                        "exists": true,
                        "tooLargeForInline": true,
                    ],
                    [
                        "reference": "./missing-logo.svg",
                        "path": "\(dir)/missing-logo.svg",
                        "name": "missing-logo.svg",
                        "kind": "image",
                        "mimeType": "image/svg+xml",
                        "sizeBytes": 0,
                        "modifiedAtMs": 0,
                        "exists": false,
                        "tooLargeForInline": false,
                    ],
                ]
                totalBytes = Int64(cssSize + chartSize + bigJsonSize)
            } else if filePath.hasSuffix("/walkthrough.md") {
                let chartSize = previewWorkspaceChartPNG.count
                let detailSize = previewWorkspaceDetailMD.utf8.count
                dependencies = [
                    [
                        "reference": "./chart.png",
                        "path": "\(dir)/chart.png",
                        "name": "chart.png",
                        "kind": "image",
                        "mimeType": "image/png",
                        "sizeBytes": chartSize,
                        "modifiedAtMs": nowMs - 25_000,
                        "exists": true,
                        "tooLargeForInline": false,
                    ],
                    [
                        "reference": "./detail.md",
                        "path": "\(dir)/detail.md",
                        "name": "detail.md",
                        "kind": "document",
                        "mimeType": "text/markdown",
                        "sizeBytes": detailSize,
                        "modifiedAtMs": nowMs - 180_000,
                        "exists": true,
                        "tooLargeForInline": false,
                    ],
                ]
                totalBytes = Int64(chartSize + detailSize)
            } else {
                dependencies = []
                totalBytes = 0
            }
            receive?([
                "type": "host.shared_workspace.dependencies.result",
                "requestId": object["requestId"]!,
                "ok": true,
                "path": filePath,
                "dependencies": dependencies,
                "totalBytes": totalBytes,
                "truncated": false,
            ], "ctl")
        } else if object["type"] as? String == "host.shared_workspace.read_file", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace") {
            let filePath = object["path"] as? String ?? "/Projects/orbis/spec.md"
            let name = (filePath as NSString).lastPathComponent
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            if filePath.hasSuffix("/metrics-big.json") {
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!,
                          "ok": false, "tooLarge": true, "path": filePath, "name": name,
                          "mimeType": "application/json", "previewKind": "text",
                          "sizeBytes": 2_450_000, "modifiedAtMs": nowMs - 90_000], "ctl")
            } else if filePath.hasSuffix("/missing-logo.svg") {
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!,
                          "ok": false, "path": filePath, "name": name, "error": "File not found"], "ctl")
            } else if filePath.hasSuffix("/dashboard.html") || filePath.hasSuffix(".html") {
                let html = previewWorkspaceDashboardHTML
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!, "ok": true,
                          "path": filePath, "name": name, "mimeType": "text/html; charset=utf-8", "previewKind": "html",
                          "sizeBytes": html.utf8.count, "modifiedAtMs": nowMs - 10_000, "encoding": "utf8", "content": html], "ctl")
            } else if filePath.hasSuffix("/styles.css") || filePath.hasSuffix(".css") {
                let css = previewWorkspaceDashboardCSS
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!, "ok": true,
                          "path": filePath, "name": name, "mimeType": "text/css; charset=utf-8", "previewKind": "text",
                          "sizeBytes": css.utf8.count, "modifiedAtMs": nowMs - 45_000, "encoding": "utf8", "content": css], "ctl")
            } else if filePath.hasSuffix("/chart.png") {
                let chartPng = previewWorkspaceChartPNG
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!, "ok": true,
                          "path": filePath, "name": name, "mimeType": "image/png", "previewKind": "image",
                          "sizeBytes": chartPng.count, "modifiedAtMs": nowMs - 25_000, "encoding": "base64", "content": chartPng.base64EncodedString()], "ctl")
            } else if filePath.hasSuffix(".png") {
                let isDark = filePath.contains("dark")
                let pngData = UIGraphicsImageRenderer(size: CGSize(width: 480, height: 320)).pngData { ctx in
                    (isDark ? UIColor(red: 0.14, green: 0.15, blue: 0.17, alpha: 1) : UIColor(red: 0.90, green: 0.92, blue: 0.95, alpha: 1)).setFill()
                    ctx.fill(CGRect(x: 0, y: 0, width: 480, height: 320))
                    let cardRect = CGRect(x: 40, y: 40, width: 400, height: 240)
                    let path = UIBezierPath(roundedRect: cardRect, cornerRadius: 24)
                    (isDark ? UIColor(red: 0.20, green: 0.22, blue: 0.26, alpha: 1) : UIColor(red: 0.94, green: 0.95, blue: 0.97, alpha: 1)).setFill()
                    path.fill()
                    UIColor(red: 0.24, green: 0.48, blue: 0.88, alpha: 1).setFill()
                    UIBezierPath(roundedRect: CGRect(x: 72, y: 76, width: 120, height: 24), cornerRadius: 12).fill()
                    UIColor(red: 0.36, green: 0.68, blue: 0.52, alpha: 1).setFill()
                    UIBezierPath(roundedRect: CGRect(x: 72, y: 124, width: 336, height: 112), cornerRadius: 16).fill()
                }
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!, "ok": true,
                          "path": filePath, "name": name, "mimeType": "image/png", "previewKind": "image",
                          "sizeBytes": pngData.count, "modifiedAtMs": nowMs - 60_000, "encoding": "base64", "content": pngData.base64EncodedString()], "ctl")
            } else if filePath.hasSuffix(".pdf") {
                let pdfData = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 595, height: 842)).pdfData { ctx in
                    for page in 1...2 {
                        ctx.beginPage()
                        let title = "Orbis Workspace Review — Page \(page)" as NSString
                        title.draw(at: CGPoint(x: 48, y: 64), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 22)])
                        let body = "第 \(page) 页：用于验证移动端工作区 PDFKit 原生连续滚动与缩放预览。" as NSString
                        body.draw(at: CGPoint(x: 48, y: 112), withAttributes: [.font: UIFont.systemFont(ofSize: 15)])
                    }
                }
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!, "ok": true,
                          "path": filePath, "name": name, "mimeType": "application/pdf", "previewKind": "pdf",
                          "sizeBytes": pdfData.count, "modifiedAtMs": nowMs - 2_100_000, "encoding": "base64", "content": pdfData.base64EncodedString()], "ctl")
            } else if filePath.hasSuffix("/walkthrough.md") {
                let md = previewWorkspaceWalkthroughMD
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!, "ok": true,
                          "path": filePath, "name": name, "mimeType": "text/markdown", "previewKind": "text",
                          "sizeBytes": md.utf8.count, "modifiedAtMs": nowMs - 15_000, "encoding": "utf8", "content": md], "ctl")
            } else if filePath.hasSuffix("/detail.md") {
                let md = previewWorkspaceDetailMD
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!, "ok": true,
                          "path": filePath, "name": name, "mimeType": "text/markdown", "previewKind": "text",
                          "sizeBytes": md.utf8.count, "modifiedAtMs": nowMs - 180_000, "encoding": "utf8", "content": md], "ctl")
            } else {
                let text = filePath.hasSuffix(".md")
                    ? "# 工作区设计说明\n\n- **半屏轻扫**：边看聊天边预览电脑产物\n- **沉浸预览**：支持图片双指缩放、PDF 连续翻页、Markdown 渲染\n- **围绕文件提问**：底栏直接 `@path` 发给 Codex，无需切回对话"
                    : "import SwiftUI\n\nstruct WorkspacePreview {\n    let feature = \"host.workspace.v1\"\n}"
                receive?(["type": "host.shared_workspace.read_file.result", "requestId": object["requestId"]!, "ok": true,
                          "path": filePath, "name": name, "mimeType": "text/plain", "previewKind": "text",
                          "sizeBytes": text.utf8.count, "modifiedAtMs": nowMs - 720_000, "encoding": "utf8", "content": text], "ctl")
            }
        } else if object["type"] as? String == "file.thumbnail.read", chatImageThumbnailsFixture {
            let requestId = object["requestId"] as? String ?? "thumb:preview"
            let key = (object["referenceId"] as? String) ?? (object["artifactId"] as? String) ?? ""
            let maxPx = min(ChatImageThumbnails.maxPx, max(64, (object["maxPx"] as? NSNumber)?.intValue ?? ChatImageThumbnails.defaultMaxPx))
            if key == Self.thumbRefHuge {
                receive?(["type": "file.thumbnail.result", "protocolVersion": orbisProtocolVersion, "requestId": requestId,
                          "ok": false, "reason": "too_large", "originalSizeBytes": 20_000_000], "bulk")
                return
            }
            // Excess 5th+ images must never be requested; abort preview fixture if one ever slips through.
            if key == Self.thumbRefUser5 || key == Self.thumbRefOut5 {
                fatalError("Unexpected thumbnail request for excess capped image: \(key)")
            }
            let spec = Self.previewThumbnailSpec(for: key)
            let data = Self.renderPreviewCardImage(width: min(maxPx, spec.width), height: min(maxPx, spec.height),
                                                   title: spec.title, subtitle: spec.subtitle, accent: spec.color, jpeg: true)
            let sha = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            receive?(["type": "file.thumbnail.result", "protocolVersion": orbisProtocolVersion, "requestId": requestId,
                      "ok": true, "mimeType": "image/jpeg", "width": min(maxPx, spec.width), "height": min(maxPx, spec.height),
                      "originalSizeBytes": 420_000, "sizeBytes": data.count, "sha256": sha,
                      "data": data.base64EncodedString()], "bulk")
        } else if object["type"] as? String == "artifact.read", chatImageThumbnailsFixture,
                  let transferId = object["transferId"] as? String,
                  let body = previewImageTransfers[transferId.lowercased()] {
            if let encoded = try? ArtifactChunk(runtimeId: "preview-host", transferId: transferId, offset: 0, bytes: body).encoded() {
                receive?(["type": "_artifact.chunk", "data": encoded], "bulk")
            }
        } else if object["type"] as? String == "host.shared_workspace.rename", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace") {
            let oldPath = object["path"] as? String ?? "/Projects/orbis/spec.md"
            let parent = (oldPath as NSString).deletingLastPathComponent
            let newName = object["newName"] as? String ?? "renamed.md"
            workspaceRenames[oldPath] = newName
            receive?(["type": "host.shared_workspace.rename.result", "requestId": object["requestId"]!, "ok": true,
                      "path": oldPath, "newPath": "\(parent)/\(newName)"], "ctl")
        } else if object["type"] as? String == "artifact.read", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace"),
                  let transferId = object["transferId"] as? String,
                  let data = previewDownloadPayloads[transferId],
                  let offset = sessionInteger(object["offset"]),
                  let length = sessionInteger(object["length"]).map(Int.init) {
            let start = Int(offset)
            let end = min(data.count, start + length)
            if start >= 0, end > start,
               let chunk = try? ArtifactChunk(runtimeId: "preview-host", transferId: transferId, offset: offset, bytes: Data(data[start..<end])).encoded() {
                receive?(["type": "_artifact.chunk", "data": chunk], "ctl")
            }
        } else if object["type"] as? String == "artifact.done", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace"),
                  let transferId = object["transferId"] as? String {
            previewDownloadPayloads.removeValue(forKey: transferId)
        } else if object["type"] as? String == "session.browse" {
            let path = object["path"] as? String
            if ProcessInfo.processInfo.arguments.contains("--preview-chat-path-mention") {
                let entries: [[String: Any]] = path == "/Projects/orbis" ? [
                    ["name": "ios", "isDir": true, "hasSessions": false],
                    ["name": "README.md", "isDir": false, "hasSessions": false],
                    ["name": "Package.swift", "isDir": false, "hasSessions": false]
                ] : [["name": "orbis", "isDir": true, "hasSessions": true]]
                receive?(["type": "session.browse.result", "requestId": object["requestId"]!, "path": path ?? "/Projects", "parent": "/Projects", "entries": entries], "ctl")
            } else if screen == "downloads" && ProcessInfo.processInfo.arguments.contains("--preview-download-browser") {
                if path == "/missing" {
                    receive?(["type": "protocol.error", "requestId": object["requestId"]!, "code": "session_request_failed", "message": "目录不可读"], "ctl")
                } else {
                    let entries: [[String: Any]] = path == "/Projects/releases" ?
                        ["report.zip", "notes.txt"].map { ["name": $0, "isDir": false, "hasSessions": false] } :
                        [["name": path == nil ? "/Projects" : "releases", "isDir": true, "hasSessions": false]]
                    var result: [String: Any] = ["type": "session.browse.result", "requestId": object["requestId"]!, "path": path ?? "", "entries": entries]
                    if path == "/Projects/releases" { result["parent"] = "/Projects" }
                    receive?(result, "ctl")
                }
            } else {
                receive?(["type": "session.browse.result", "requestId": object["requestId"]!, "path": path ?? "/Projects", "parent": "/",
                          "entries": [["name": "orbis", "isDir": true, "hasSessions": true], ["name": "website", "isDir": true, "hasSessions": true], ["name": "experiments", "isDir": true, "hasSessions": false]]], "ctl")
            }
        } else if object["type"] as? String == "runtime.git.request" {
            ChatLifecycleProbe.shared.gitRequested()
            receive?(["type": "runtime.git", "requestId": object["requestId"]!, "runtimeId": object["runtimeId"]!, "sessionId": "session-1", "cwd": "/Projects/orbis", "branch": "main"], "ctl")
            // The regular Git poll only reports Git facts. A single initial seed and the
            // explicit preview control own source updates, independently of test duration.
            if screen == "viewport", !viewportSeeded {
                viewportSeeded = true
                advanceViewport()
            }
        } else if let command = object["command"] as? [String: Any], let type = command["type"] as? String {
            let runtime = object["runtimeId"] as? String ?? "preview-codex"
            if type == "session.sync" {
                if historyPrepend {
                    replyHistoryPrepend(command, runtime: runtime)
                    return
                }
                if claudeIdentity {
                    replyClaudeIdentity(command, runtime: runtime)
                    return
                }
                let messages = self.messages + sentMessages
                let entries: [[String: Any]] = messages.enumerated().map { index, message in
                    ["entryId": "node-\(index + 1)", "parentId": index == 0 ? NSNull() : "node-\(index)" as Any, "type": "message", "timestamp": "2026-10-29T00:00:00.000Z", "data": ["message": message]]
                }
                let display: [[String: Any]] = messages.enumerated().map { ["displayId": "node-\($0.offset + 1)", "entryId": "node-\($0.offset + 1)", "kind": "message", "message": $0.element] }
                event(["type": "session.snapshot", "sessionId": command["sessionId"]!, "syncId": command["syncId"]!, "range": "preview", "mode": "replace", "selection": "snapshot", "cursor": ["leafId": "node-\(messages.count)"], "entries": entries,
                       "source": ["epoch": "preview-source", "seq": sourceSequence, "ready": true], "checkpoint": ["checkpointId": "preview-checkpoint", "head": ["leafId": "node-\(messages.count)"], "headCompleteness": "complete", "inventoryComplete": true],
                       "live": ["complete": true, "messages": keyboardLive, "tools": []], "hasOlder": false, "complete": true, "rangeStatus": "complete", "display": ["projectionVersion": 3, "entries": display]], runtimeId: runtime)
                if screen == "queue" { event(["type": "message.queued", "queueId": "preview-queue", "text": "接着检查 iOS 的历史同步和文件传输。", "delivery": "followUp", "state": "accepted"], runtimeId: runtime) }
            } else if type == "session.snapshot.ack", historyPrepend {
                PreviewHistoryPrependProbe.shared.acknowledged(command)
            } else if type == "session.changes.list" {
                let rows = screen == "changes" ? [changeSummary] : []
                event(["type": "session.changes.summaries", "requestId": command["requestId"]!, "runtimeId": runtime,
                       "agent": command["agent"]!, "summaries": rows, "nextCursor": NSNull()], runtimeId: runtime)
            } else if type == "session.changes.read", screen == "changes" {
                event(["type": "session.changes.page", "requestId": command["requestId"]!, "runtimeId": runtime,
                       "agent": command["agent"]!, "changeSetId": "preview-change-set", "manifestVersion": 1,
                       "files": changeFiles, "totalCount": changeFiles.count, "nextCursor": NSNull()], runtimeId: runtime)
            } else if type == "session.change.detail.read", screen == "changes" {
                let file = command["fileId"] as? String ?? ""
                TurnChangesPreviewProbe.shared.record(file)
                let next = command["cursor"] as? String == "next"
                // The first range is taller than the viewer, so pulls past the diff's top are exercised.
                let body = (3...72).map { " context line \($0)\n" }.joined()
                let content = file == "change-1" ? (next ? "+CHANGE_FIRST_MORE\n" : "--- a/src/Feature.d.ts\n+++ b/src/Feature.d.ts\n@@ -1,72 +1,72 @@\n-old value\n+CHANGE_FIRST\n context\n" + body) :
                    "--- /dev/null\n+++ b/README.md\n@@ -0,0 +1 @@\n+CHANGE_SECOND\n"
                event(["type": "session.change.detail.page", "requestId": command["requestId"]!, "runtimeId": runtime,
                    "agent": command["agent"]!, "changeSetId": command["changeSetId"]!, "manifestVersion": command["manifestVersion"]!,
                    "fileId": file, "contentVersion": command["contentVersion"]!, "viewerId": command["viewerId"]!,
                    "readId": "preview-read-" + file, "text": content, "nextCursor": file == "change-1" && !next ? "next" as Any : NSNull(),
                    "eof": file != "change-1" || next], runtimeId: runtime)
            } else if type == "session.tool.content.read" {
                let text = "Reading project files...\nSources checked: 18\nNo errors found.\nValidation completed successfully.\n"
                let offset = (command["offset"] as? NSNumber)?.intValue ?? 0
                let end = min(text.utf8.count, offset + 48)
                let content = String(decoding: Array(text.utf8)[offset..<end], as: UTF8.self)
                let page: [String: Any] = ["type": "session.tool.content.page", "requestId": command["requestId"]!, "runtimeId": runtime,
                    "locator": command["locator"]!, "read": ["readId": "preview-read", "contentEpoch": "preview-content", "throughOffset": text.utf8.count],
                    "format": "text", "representation": "utf8-fragment", "fromOffset": offset, "throughOffset": end,
                    "availableFromOffset": 0, "availableThroughOffset": text.utf8.count, "observedThroughOffset": text.utf8.count, "contentFinal": true,
                    "text": content, "nextCursor": end < text.utf8.count ? end as Any : NSNull(), "gaps": []]
                event(page, runtimeId: runtime)
            } else if type == "session.entry.request" {
                if ProcessInfo.processInfo.arguments.contains("--preview-full-entry-retry"), !fullEntryFailed {
                    fullEntryFailed = true
                    event(["type": "session.entry.result", "requestId": command["requestId"]!, "entryId": command["entryId"]!, "error": "完整内容读取失败，请重试。"], runtimeId: runtime)
                    return
                }
                let index = command["entryId"] as? String == "node-1" ? 0 : 1
                let full = screen == "truncated" ? message("truncated-message", role: "assistant", text: "完整返回内容：这条消息已按需从电脑取回。") : ProcessInfo.processInfo.arguments.contains("--preview-history-artifact") ? messages.last! : messages[index]
                event(["type": "session.entry.result", "requestId": command["requestId"]!, "entryId": command["entryId"]!, "entry": ["data": ["message": full]]], runtimeId: runtime)
            } else if type == "interaction.respond", ProcessInfo.processInfo.arguments.contains("--preview-respond-reject") {
                // 夹具：Host 明确拒绝回答（ADR-0049 §6.5 的恢复路径）。默认不回复，停在处理中。
                let commandId = object["commandId"]!
                Task { @MainActor in
                    // 3 秒：留出足够时间观察处理中的原位摘要（XCUITest 约 1 秒轮询一次）。
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                    self.event(["type": "command.result", "commandId": commandId, "ok": false, "status": "failure", "error": "请求已被电脑端处理"], runtimeId: runtime)
                }
            } else if type == "user_message.cancel" {
                event(["type": "message.queued", "queueId": command["messageId"]!, "text": "接着检查 iOS 的历史同步和文件传输。", "delivery": "followUp", "state": "cancelled"], runtimeId: runtime)
                event(["type": "command.result", "commandId": object["commandId"]!, "ok": true], runtimeId: runtime)
            } else if type == "user_message", let sentText = command["text"] as? String, let clientId = command["messageId"] as? String {
                let commandId = object["commandId"]!
                // 与各后端一样把附件路径写进用户消息，审阅时能看出正文与附件一起提交（ADR-0055 §5）。
                let attachments = command["attachments"] as? [String] ?? []
                let text = attachments.isEmpty ? sentText : sentText + "\n\n" + attachments.map { "附件：" + $0 }.joined(separator: "\n")
                let mode = sendMode
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: mode == "codex" ? 0 : 400_000_000)
                    if mode == "queue" {
                        self.event(["type": "message.queued", "queueId": clientId, "text": text, "delivery": "followUp", "state": "accepted"], runtimeId: runtime)
                        self.event(["type": "command.result", "commandId": commandId, "ok": true, "status": "success"], runtimeId: runtime)
                        return
                    }
                    if mode == "unknown" {
                        self.event(["type": "command.result", "commandId": commandId, "ok": false, "status": "unconfirmed", "error": "原生提交结果待核对"], runtimeId: runtime)
                        return
                    }
                    if mode == "fail" {
                        self.event(["type": "command.result", "commandId": commandId, "ok": false, "status": "failure", "error": "runtime_busy"], runtimeId: runtime)
                        return
                    }
                    if mode == "pi" {
                        self.event(["type": "command.result", "commandId": commandId, "ok": true, "status": "pending"], runtimeId: runtime)
                        // Long enough for UI automation to observe the pending row before the Host commits it.
                        try? await Task.sleep(nanoseconds: 3_600_000_000)
                    }
                    self.event(["type": "command.result", "commandId": commandId, "ok": true, "status": "success"], runtimeId: runtime)
                    self.commitSent(text: text, clientId: clientId, runtime: runtime)
                    if ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace") {
                        try? await Task.sleep(nanoseconds: 800_000_000)
                        let parent = "node-\(self.messages.count + self.sentMessages.count)"
                        let replyId = "node-\(self.messages.count + self.sentMessages.count + 1)"
                        let replyMsg = self.message(replyId, role: "assistant", text: "已检查 home-preview.png：圆角 24pt 与外阴影层次一致，可直接进入下一轮。")
                        self.sentMessages.append(replyMsg)
                        let base = self.sourceSequence
                        self.sourceSequence += 1
                        self.event(["type": "session.patch", "sessionId": self.launchedSessions[runtime] ?? "session-1", "baseSeq": base, "seq": self.sourceSequence,
                                    "source": ["epoch": "preview-source", "seq": self.sourceSequence, "ready": true],
                                    "head": ["leafId": replyId], "headCompleteness": "complete",
                                    "entries": [["entryId": replyId, "parentId": parent, "type": "message", "timestamp": "2026-10-29T00:00:05.000Z", "data": ["message": replyMsg]]],
                                    "display": ["projectionVersion": 3, "entries": [["displayId": replyId, "entryId": replyId, "kind": "message", "message": replyMsg]]],
                                    "live": ["complete": true, "messages": [], "tools": []]], runtimeId: runtime)
                    }
                }
            } else if (type == "file.download" || type == "artifact.download"), chatImageThumbnailsFixture {
                let commandId = object["commandId"] as? String ?? ""
                let transferId = UUID().uuidString.lowercased()
                let ref = command["path"] as? String
                let artifactId = command["artifactId"] as? String
                let key = ref ?? artifactId ?? ""
                let spec = Self.previewThumbnailSpec(for: key)
                let fullPng = Self.renderPreviewCardImage(width: 720, height: 480, title: spec.title + " · 原图",
                                                          subtitle: "Full-res verified preview", accent: spec.color, jpeg: false)
                previewImageTransfers[transferId] = fullPng
                let sha = SHA256.hash(data: fullPng).map { String(format: "%02x", $0) }.joined()
                var reply: [String: Any] = [
                    "type": "file.preview.started", "protocolVersion": orbisProtocolVersion, "runtimeId": "preview-host",
                    "commandId": commandId, "transferId": transferId,
                    "format": (command["previewFormat"] as? String) ?? "png",
                    "size": fullPng.count, "sha256": sha,
                ]
                if let ref {
                    reply["referenceId"] = ref
                    reply["artifactId"] = UUID().uuidString.lowercased()
                } else if let artifactId {
                    reply["artifactId"] = artifactId
                }
                receive?(reply, "ctl")
            } else if type == "slash.execute" {
                // `--preview-close=slow` confirms /quit after a delay; `fail` rejects it (ADR-0049 §5).
                let close = ProcessInfo.processInfo.arguments.first { $0.hasPrefix("--preview-close=") }.map { String($0.dropFirst(16)) }
                guard command["name"] as? String == "quit", let close else {
                    event(["type": "command.result", "commandId": object["commandId"]!, "ok": true], runtimeId: runtime)
                    if command["name"] as? String == "quit" { receive?(["type": "runtime.offline", "runtimeId": runtime], "ctl") }
                    return
                }
                let commandId = object["commandId"]!
                if close == "drop" {
                    // 夹具（V11 r27）：关闭命令写入后断线、没有回执；3 秒后重连，新连接的权威在线列表里会话仍在。
                    Task { @MainActor [weak self] in
                        try? await Task.sleep(nanoseconds: 1_000_000_000)
                        self?.dropConnection?()
                        try? await Task.sleep(nanoseconds: 3_000_000_000)
                        self?.reconnect?()
                    }
                    return
                }
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                    if close == "fail" {
                        self.event(["type": "command.result", "commandId": commandId, "ok": false, "status": "failure", "error": "进程仍在运行"], runtimeId: runtime)
                        return
                    }
                    self.event(["type": "command.result", "commandId": commandId, "ok": true], runtimeId: runtime)
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                    self.receive?(["type": "runtime.offline", "runtimeId": runtime], "ctl")
                }
            } else if type == "file.download", ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace"),
                      let commandId = object["commandId"] as? String {
                let rawPath = command["path"] as? String ?? "/Projects/orbis/outputs/dashboard.html"
                let resolvedPath = messageFileReferenceId(rawPath) != nil ? "/Projects/orbis/outputs/dashboard.html" : rawPath
                let name = (resolvedPath as NSString).lastPathComponent
                let data = previewWorkspaceDownloadData(for: resolvedPath)
                let sha256 = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
                let transferId = "preview-dl-" + UUID().uuidString
                previewDownloadPayloads[transferId] = data
                receive?([
                    "type": "artifact.started",
                    "commandId": commandId,
                    "transferId": transferId,
                    "offset": 0,
                    "artifact": [
                        "fileName": name.isEmpty ? "file.dat" : name,
                        "size": data.count,
                        "sha256": sha256,
                    ],
                ], "ctl")
            }
        }
    }
    private func domainValue(_ name: String) -> [String: Any] {
        switch name {
        case "identity": return ["hostId": "preview-host", "hostName": "工作电脑", "protocolVersion": orbisProtocolVersion]
        case "providers":
            let rows: [[String: Any]] = ["pi", "codex", "claude", "dsh"].map { kind in
                let profiles: [[String: Any]] = [("official", "官方服务"), ("team", "团队供应商")].map { id, title in
                    ["id": id, "name": title, "enabled": enabledProviders[kind]?.contains(id) == true,
                     "globalDefault": kind == "pi" && id == "official", "mode": kind == "pi" ? "additive" : "exclusive",
                     "official": id == "official", "subscriptionSupported": id == "official" && ["codex", "claude"].contains(kind)]
                }
                return ["agentKind": kind, "availability": "ready", "current": enabledProviders[kind]?.sorted().first as Any,
                        "modelProvider": "openai", "profiles": profiles,
                        "profilesTruncated": ProcessInfo.processInfo.arguments.contains("--preview-provider-problem"),
                        "authenticated": true, "switching": false, "usage": ["availability": "unknown", "detail": NSNull()],
                        "authentication": ["availability": "ready", "method": "api_key", "credentialPresent": true, "bindingReady": true, "verified": NSNull()],
                        "health": ["availability": "unknown", "circuits": []]]
            }
            return ["providers": rows, "checkedAt": 1793232000000]
        case "diagnostics": return ["records": 3, "dropped": 0, "persistFailures": 0, "checkedAt": 1793232000000]
        case "catalog":
            if ProcessInfo.processInfo.arguments.contains("--preview-unified-codex-phantom-regression") {
                let catalogA = "codex-history:" + String(repeating: "a", count: 64)
                let catalogB = "codex-history:" + String(repeating: "b", count: 64)
                let catalogC = "codex-history:" + String(repeating: "c", count: 64)
                let sessions: [[String: Any]] = [
                    ["sessionId": catalogA, "name": "项目A会话", "cwd": "/Projects/orbis", "createdAt": 100, "modifiedAt": 500,
                     "messageCount": 5, "agentKind": "codex", "modelProvider": "openai", "codexLaunchModes": ["desktop", "terminal"]],
                    ["sessionId": catalogB, "name": "升级数据库索引", "cwd": "/Projects/orbis", "createdAt": 150, "modifiedAt": 450,
                     "messageCount": 4, "agentKind": "codex", "modelProvider": "openai", "codexLaunchModes": ["desktop"]],
                    ["sessionId": catalogC, "name": "双模式恢复验证", "cwd": "/Projects/orbis", "createdAt": 120, "modifiedAt": 420,
                     "messageCount": 3, "agentKind": "codex", "modelProvider": "openai", "codexLaunchModes": ["desktop", "terminal"]],
                ]
                // Omit "pi" from complete backends to verify offline 0-timestamp orphan stubs are evicted while legacy/real Pi rows survive.
                return ["sessions": sessions, "totalSessions": 3, "truncated": false, "nextCursor": NSNull(),
                        "backends": [["kind": "codex", "ready": true, "complete": true]]]
            }
            return ["totalSessions": 7, "truncated": false, "nextCursor": NSNull(),
                    "backends": ["pi", "codex", "dsh"].map { ["kind": $0, "ready": true, "complete": true] }]
        case "backends":
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--preview-unified-codex-phantom-regression") {
                let agents = ["pi", "codex", "codexDesktop"]
                return ["backends": agents.map { ["kind": $0, "ready": true] }, "agents": agents, "launchableAgents": agents,
                        "codexDesktop": ["state": "ready", "reason": NSNull()]]
            }
            let openCodeReady = arguments.contains("--preview-opencode-ready")
            let openCodeIncompatible = arguments.contains("--preview-opencode-incompatible")
            let managedDial = arguments.contains("--preview-agent-enablement")
            let baseAgents = managedDial ? ["codex", "codexDesktop", "kimiCode", "kimiCodeDesktop"]
                : screen == "providers" ? ["pi", "codex", "claude", "dsh"] : ["pi", "codex", "dsh"]
            let agents = baseAgents + (openCodeReady ? ["opencode"] : [])
            let launchable = managedDial ? ["codex", "codexDesktop", "kimiCode", "kimiCodeDesktop", "pi"]
                : arguments.contains("--preview-draft-desktop-only") ? ["codexDesktop"]
                : arguments.contains("--preview-draft-desktop") ? ["pi", "codex", "codexDesktop", "dsh"] : agents
            var rows: [[String: Any]] = baseAgents.map { ["kind": $0, "ready": true] }
            if openCodeReady {
                rows.append(["kind": "opencode", "ready": true])
            } else if openCodeIncompatible {
                rows.append(["kind": "opencode", "ready": false, "reason": "unsupported_version"])
            }
            return ["backends": rows, "agents": agents, "launchableAgents": launchable,
                    "codexDesktop": ["state": "closed", "reason": "Codex Desktop 未打开"]]
        case "management": return ["lifecycle": "running", "platform": "darwin", "nodeVersion": "v24"]
        default: return [:]
        }
    }
    /// The Host commits the prompt as a canonical entry whose id differs from the App id but declares it.
    private func commitSent(text: String, clientId: String, runtime: String) {
        let parent = "node-\(messages.count + sentMessages.count)"
        let entryId = "node-\(messages.count + sentMessages.count + 1)"
        var sent = message(entryId, role: "user", text: text); sent["clientMessageId"] = clientId
        sentMessages.append(sent)
        let base = sourceSequence
        sourceSequence += 1
        event(["type": "session.patch", "sessionId": launchedSessions[runtime] ?? "session-1", "baseSeq": base, "seq": sourceSequence,
               "source": ["epoch": "preview-source", "seq": sourceSequence, "ready": true],
               "head": ["leafId": entryId], "headCompleteness": "complete",
               "entries": [["entryId": entryId, "parentId": parent, "type": "message", "timestamp": "2026-10-29T00:00:00.000Z", "data": ["message": sent]]],
               "display": ["projectionVersion": 3, "entries": [["displayId": entryId, "entryId": entryId, "kind": "message", "message": sent]]],
               "live": ["complete": true, "messages": [], "tools": []]], runtimeId: runtime)
    }
    private func message(_ id: String, role: String, text: String) -> [String: Any] {
        ["messageId": id, "role": role, "timestamp": 1793232000000, "content": [["type": "text", "text": text]]]
    }
    private var changeFiles: [[String: Any]] {
        let files: [[String: Any]] = [
            ["fileId": "change-1", "path": "src/VeryLongUnicode模块👩🏽‍💻FileNameWithManySectionsAndPreservedCompoundExtension.d.ts", "changeKind": "modified", "fileKind": "text", "additions": 2, "deletions": 1, "beforeBytes": 20, "afterBytes": 36, "contentVersion": "version-1", "detail": "available"],
            ["fileId": "change-2", "path": "README.md", "changeKind": "added", "fileKind": "text", "additions": 1, "deletions": 0, "beforeBytes": NSNull(), "afterBytes": 16, "contentVersion": "version-2", "detail": "available"],
            ["fileId": "change-3", "path": "assets/logo.png", "changeKind": "deleted", "fileKind": "binary", "additions": NSNull(), "deletions": NSNull(), "beforeBytes": 4096, "afterBytes": NSNull(), "contentVersion": "version-3", "detail": "binary"]
        ]
        guard ProcessInfo.processInfo.arguments.contains("--preview-many-files") else { return files }
        return files + (4...6).map { index in
            ["fileId": "change-\(index)", "path": "src/file-\(index).swift", "changeKind": "modified",
             "fileKind": "text", "additions": 1, "deletions": 0, "contentVersion": "version-\(index)", "detail": "available"]
        }
    }
    private var changeSummary: [String: Any] {
        let native = ProcessInfo.processInfo.arguments.contains("--preview-native-file-changes")
        return ["projectionVersion": 1, "agent": ["hostId": "preview-host", "agentKind": "codex", "sessionId": "session-1"],
         "reviewTurnId": "preview-review", "sourceTurnIds": ["preview-native-turn"], "changeSetId": "preview-change-set", "manifestVersion": 1, "revision": 1,
         "anchorEntryId": ProcessInfo.processInfo.arguments.contains("--preview-long-transcript") ? "node-82" : "node-2", "startedAt": 1793232000000, "finishedAt": 1793232001000, "state": "ready", "outcome": "completed",
         "coverage": "partial", "scope": native ? "native-file-tools" : "git-visible-files", "attribution": native ? "native-tool" : "workspace-window", "reasons": native ? ["native-file-tools-only"] : ["external-writes-possible"], "fileCount": changeFiles.count,
         "addedFiles": 1, "modifiedFiles": 1, "deletedFiles": 1, "additions": NSNull(), "deletions": NSNull(), "preview": Array(changeFiles.prefix(4))]
    }
    private var recycleHistory: [[String: Any]] {
        (1...40).flatMap { index in
            [message("recycle-user-\(index)", role: "user", text: "检查第 \(index) 个源文件。"),
             message("recycle-reply-\(index)", role: "assistant", text: String(repeating: "已检查源文件并保留历史。", count: 12))]
        }
    }
    private var messages: [[String: Any]] {
        if chatImageThumbnailsFixture {
            func refBlock(_ name: String, _ id: String, purpose: String? = nil) -> [String: Any] {
                var block: [String: Any] = [
                    "type": "render", "renderKind": "file_reference", "text": name,
                    "file": ["fileName": name, "referenceId": id],
                ]
                if let purpose { block["purpose"] = purpose }
                return block
            }
            return [
                [
                    "messageId": "thumb-user-batch", "role": "user", "timestamp": 1793232000000,
                    "content": [
                        ["type": "text", "text": "发了 5 张截图和 1 份 PDF，前 4 张看缩略图，第 5 张不加载缩略图："],
                        refBlock("user-1.png", Self.thumbRefUser1),
                        refBlock("notes.pdf", Self.thumbRefPdf),
                        refBlock("user-2.jpg", Self.thumbRefUser2),
                        refBlock("user-3.webp", Self.thumbRefUser3),
                        refBlock("user-4.png", Self.thumbRefUser4),
                        refBlock("user-5.png", Self.thumbRefUser5),
                    ],
                ],
                [
                    "messageId": "thumb-assistant-batch", "role": "assistant", "timestamp": 1793232000001,
                    "content": [
                        ["type": "text", "text": "已输出 5 张效果图（前 4 张展示缩略图，第 5 张保留紧凑文件行）：\n- `outputs/out-1.png` ~ `outputs/out-5.png`"],
                        refBlock("out-1.png", Self.thumbRefOut1, purpose: "output"),
                        refBlock("out-2.jpg", Self.thumbRefOut2, purpose: "output"),
                        refBlock("out-3.webp", Self.thumbRefOut3, purpose: "output"),
                        ["type": "artifact", "artifact": ["artifactId": Self.thumbArtOut4, "fileName": "out-4.png",
                                                          "mimeType": "image/png", "size": 312_000, "sha256": String(repeating: "4", count: 64)]],
                        refBlock("out-5.png", Self.thumbRefOut5, purpose: "output"),
                    ],
                ],
                [
                    "messageId": "thumb-user-huge", "role": "user", "timestamp": 1793232000002,
                    "content": [
                        ["type": "text", "text": "这张超大图超过 16 MiB 上限，应自动降级为普通文件卡片："],
                        refBlock("huge.png", Self.thumbRefHuge),
                    ],
                ],
            ]
        }
        if screen == "changes" {
            // Five steps make two cards. An older Host anchored the summary on the first step
            // (node-2); it follows the card holding that step, not the turn's last card.
            let history = ProcessInfo.processInfo.arguments.contains("--preview-long-transcript") ? recycleHistory : []
            if !history.isEmpty {
                // Isolate cell reuse from the existing multi-row summary-anchor fixture.
                let reply: [String: Any] = changeAnchorHandedOff
                    ? ["messageId": "m2", "role": "assistant", "timestamp": 1793232000000, "content": [
                        ["type": "text", "text": "已完成本轮文件修改。"],
                        ["type": "tool_call", "toolCallId": "handoff-tool", "toolName": "read", "arguments": ["path": "/repo/README.md"]],
                        ["type": "text", "text": "工具调用后的补充说明。"]]]
                    : message("m2", role: "assistant", text: "已完成本轮文件修改。")
                return history + [message("m1", role: "user", text: "查看这轮的文件变化"), reply]
            }
            return history + [message("m1", role: "user", text: "查看这轮的文件变化"), message("m2", role: "assistant", text: "先检查改动范围。"),
                    message("m3", role: "assistant", text: "正在更新组件。"), message("m4", role: "assistant", text: "正在运行测试。"),
                    message("m5", role: "assistant", text: "测试通过。"), message("m6", role: "assistant", text: "已完成本轮文件修改。")]
        }
        if screen == "entry" {
            let longTurn = ProcessInfo.processInfo.arguments.contains("--preview-entry-long-turn")
            let history = (1...80).flatMap { index in
                [message("entry-user-\(index)", role: "user", text: "检查第 \(index) 个文件"),
                 message("entry-reply-\(index)", role: "assistant", text: String(repeating: "检查完成，缓存的历史不应阻塞再次进入。\n\n", count: 8))]
            }
            let turn = (1...(longTurn ? 80 : 1)).map { index in
                message("entry-step-\(index)", role: "assistant", text: "步骤 \(index)\n\n**验证**源文件、布局与工具执行状态。\n\n保持完整正文和原有阅读位置。")
            }
            return history + [message("entry-question", role: "user", text: "检查长轮次的进入性能")] + turn +
                [message("entry-latest", role: "assistant", text: "ENTRY_LATEST")]
        }
        if screen == "truncated" {
            return [["messageId": "truncated-message", "role": "assistant", "timestamp": 1793232000000,
                "content": [["type": "text", "text": "这条消息的线路投影只保留了前半部分。", "truncated": true, "originalBytes": 2048],
                    ["type": "tool_call", "toolCallId": "legacy-tool", "toolName": "read", "arguments": ["path": "/repo/source.swift", "limit": 40]]]],
                ["messageId": "legacy-result", "role": "tool", "toolCallId": "legacy-tool", "toolName": "read", "timestamp": 1793232000001,
                 "content": [["type": "text", "text": "已完成工具参数验证。"]]]]
        }
        if screen == "viewport" {
            if ProcessInfo.processInfo.arguments.contains("--preview-viewport-rich-content") {
                let code = "native_horizontal_code_start_" + String(repeating: "abcdefghij_", count: 16)
                let rich = "原生行横向阅读锚点\n\n```text\n" + code + "\n```\n\n"
                    + "| 横向表格起点 | 第二列 | 第三列 | 横向表格终点 |\n| --- | --- | --- | --- |\n| 内容一 | 内容二 | 内容三 | 内容四 |"
                return [message("native-rich-user", role: "user", text: "检查代码与表格横向阅读"),
                    message("native-rich-assistant", role: "assistant", text: rich)]
            }
            let paragraphs = (1...80).map { "阅读锚点 \($0)" }
            let question = ProcessInfo.processInfo.arguments.contains("--preview-question-reminder")
                ? "帮我比较这两种实现的阅读体验，保留滚动位置、消息身份和现有动效。\n也请考虑长问题、附件、连续追问和 👩🏽‍💻 的显示。"
                : "检查长回复滚动"
            let belowOnly = PreviewChatAnchorCandidate.selected == .belowOnly
            let tail = belowOnly ? [] : (0..<viewportTail).map { "新增尾部 \($0 + 1)" }
            let appended: [[String: Any]] = (viewportRows || belowOnly) ? (0..<viewportTail).flatMap { index in
                // E2 retains its original latest question. A system row splits
                // cards without appending to the long reply or adding a question.
                [message("viewport-user-\(index)", role: viewportRows ? "user" : "system", text: "新增消息 \(index)"),
                 ["messageId": "viewport-tool-\(index)", "role": "assistant", "timestamp": 1793232000001,
                  "content": [["type": "tool_call", "toolCallId": "viewport-call-\(index)", "toolName": "ViewportTool",
                               "arguments": ["command": "echo viewport"]]]]]
            } : []
            return [message("viewport-user", role: "user", text: question),
                    message("viewport-assistant", role: "assistant", text: (paragraphs + tail).joined(separator: "\n\n"))] + appended
        }
        if screen == "tool", ProcessInfo.processInfo.arguments.contains("--preview-math-row") {
            return recycleHistory + [message("math-question", role: "user", text: "检查公式回收后的高度"),
                message("math-recycled", role: "assistant", text: #"公式复用锚点 \(\frac{1}{2}+\sum_{i=1}^{n}i\)"#)]
        }
        if screen == "tool" {
            let longTranscript = ProcessInfo.processInfo.arguments.contains("--preview-long-transcript")
            let result = longTranscript ? (1...32).map { "工具输出第 \($0) 行：检查源文件与布局，保留展开位置。" }.joined(separator: "\n") : "已检查 18 个源文件"
            let summary: [String: Any] = ["projectionVersion": 1, "tool": ["agent": ["hostId": "preview-host", "agentKind": "codex", "sessionId": "session-1"], "toolCallId": "preview-tool"],
                "toolName": "read", "phase": "finished", "order": 1, "contents": [["part": "output", "format": "text", "availability": "readable", "readCapability": "range"]],
                "resultSummary": ["text": result, "omitted": false, "originalBytes": result.utf8.count]]
            let history = longTranscript ? (1...40).flatMap { index in
                [message("tool-user-\(index)", role: "user", text: "检查第 \(index) 个源文件。"),
                 message("tool-assistant-\(index)", role: "assistant", text: "第 \(index) 个源文件检查完成。\n\n" + String(repeating: "历史消息用于验证懒加载后的首次定位。", count: 8))]
            } : []
            let names = ProcessInfo.processInfo.arguments.contains("--preview-tool-group") ? ["read", "search", "exec"] : ["read"]
            let calls: [[String: Any]] = names.enumerated().map { index, name in
                var value = summary
                value["toolName"] = name
                let callID = index == 0 ? "preview-tool" : "preview-tool-\(index)"
                var locator = summary["tool"] as? [String: Any] ?? [:]
                locator["toolCallId"] = callID; value["tool"] = locator
                return ["type": "tool_call", "toolCallId": callID, "toolName": name, "summary": value]
            }
            let processBlocks: [[String: Any]] = if ProcessInfo.processInfo.arguments.contains("--preview-tool-thinking-loop") {
                [["type": "thinking", "text": "先定位入口与类型定义。\n再按目录收敛需要检查的源文件范围，避免无关扫描。"],
                 ["type": "text", "text": "我先看现有目录结构与分组逻辑，再做统一收敛。"]] +
                    Array(calls.prefix(2)) +
                    [["type": "thinking", "text": "核对检索结果并运行回归脚本。"]] +
                    Array(calls.dropFirst(2))
            } else {
                calls
            }
            let transcript = history + [message("m1", role: "user", text: "检查项目中的源文件。"), ["messageId": "m2", "role": "assistant", "timestamp": 1793232000001,
                "content": processBlocks + [["type": "text", "text": "源文件检查完成。展开工具可查看摘要和按需读取完整输出。"]]]]
            if ProcessInfo.processInfo.arguments.contains("--preview-above-viewport-disclosure") {
                return transcript + [message("native-reader-user", role: "user", text: "上方展开阅读锚点"),
                    message("native-reader-reply", role: "assistant", text: (1...24).map { "保留阅读正文 \($0)" }.joined(separator: "\n\n"))]
            }
            return transcript
        }
        if ProcessInfo.processInfo.arguments.contains("--preview-workspace-nav") {
            let agyText = """
            已完成新版分析仪表盘与说明文档，可直接点击打开或在工作区查看整组产物：

            - 交互报告：[dashboard.html](file:///Projects/orbis/outputs/dashboard.html#L10-L20)
            - 架构说明：[walkthrough.md](file:///Projects/orbis/outputs/walkthrough.md)
            - 指标图表：[chart.png](outputs/chart.png)
            - 核心代码：[SharedWorkspace.swift](SharedWorkspace.swift)
            """
            return [
                message("ws-nav-user", role: "user", text: "生成新版分析仪表盘与说明文档，并汇总所有产物链接。"),
                [
                    "messageId": "ws-nav-agy",
                    "role": "assistant",
                    "timestamp": 1793232000001,
                    "content": [
                        ["type": "text", "text": agyText],
                        [
                            "type": "render",
                            "renderKind": "file_reference",
                            "purpose": "output",
                            "text": "dashboard.html",
                            "file": [
                                "fileName": "dashboard.html",
                                "referenceId": "orbis-message-file:" + String(repeating: "a", count: 64),
                            ],
                        ],
                    ],
                ],
            ]
        }
        let base = [message("m1", role: "user", text: "把 iOS 的 UI 和交互体验对齐到 Android，一个页面一个页面做。"),
         ["messageId": "m2", "role": "assistant", "timestamp": 1793232000001, "content": [
            ["type": "thinking", "text": "先确认两端已有的页面和交互，再逐页对齐视觉、导航和状态反馈。"],
            ["type": "text", "text": "已经梳理了两端的页面结构。接下来按顺序处理：\n\n- 配对与扫码\n- 会话主页和目录\n- 聊天、历史与分支\n\n统一浅色、深色配色和控件的按压反馈。"]]],
         message("m3", role: "user", text: "聊天输入和滚动也要保持一致。"),
         message("m4", role: "assistant", text: "阅读旧消息时会保留当前位置，点击右下角按钮可以跳回最新消息。\n\n```swift\nlet followsLatest = isNearBottom\nif followsLatest {\n    scrollToLatest()\n}\n```\n\n**草稿按电脑和会话隔离**，返回目录后仍会保留。")]
        let historyPrefix = (screen == "approval" && ProcessInfo.processInfo.arguments.contains("--preview-long-transcript")) ? recycleHistory : []
        return historyPrefix + base
            // M16: a file the reply produced, to download from the chat.
            + (ProcessInfo.processInfo.arguments.contains("--preview-chat-artifact") ? [["messageId": "m5", "role": "assistant", "timestamp": 1793232000002,
                "content": [["type": "artifact", "artifact": ["artifactId": "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "fileName": "report.pdf",
                                                              "mimeType": "application/pdf", "size": 1024, "sha256": String(repeating: "a", count: 64)]]]]] : [])
    }
    private static let thumbRefUser1 = "orbis-message-file:" + String(repeating: "1", count: 64)
    private static let thumbRefUser2 = "orbis-message-file:" + String(repeating: "2", count: 64)
    private static let thumbRefUser3 = "orbis-message-file:" + String(repeating: "3", count: 64)
    private static let thumbRefUser4 = "orbis-message-file:" + String(repeating: "4", count: 64)
    private static let thumbRefUser5 = "orbis-message-file:" + String(repeating: "5", count: 64)
    private static let thumbRefPdf   = "orbis-message-file:" + String(repeating: "f", count: 64)
    private static let thumbRefOut1  = "orbis-message-file:" + String(repeating: "a", count: 64)
    private static let thumbRefOut2  = "orbis-message-file:" + String(repeating: "b", count: 64)
    private static let thumbRefOut3  = "orbis-message-file:" + String(repeating: "c", count: 64)
    private static let thumbArtOut4  = "11111111-2222-4333-8444-555555555554"
    private static let thumbRefOut5  = "orbis-message-file:" + String(repeating: "e", count: 64)
    private static let thumbRefHuge  = "orbis-message-file:" + String(repeating: "9", count: 64)

    private static func previewThumbnailSpec(for key: String) -> (width: Int, height: Int, title: String, subtitle: String, color: UIColor) {
        switch key {
        case thumbRefUser1: (240, 160, "USER 1", "PNG 16:10", UIColor(red: 0.16, green: 0.56, blue: 0.54, alpha: 1))
        case thumbRefUser2: (160, 220, "USER 2", "JPG Portrait", UIColor(red: 0.84, green: 0.36, blue: 0.28, alpha: 1))
        case thumbRefUser3: (200, 200, "USER 3", "WebP Square", UIColor(red: 0.45, green: 0.32, blue: 0.78, alpha: 1))
        case thumbRefUser4: (240, 150, "USER 4", "PNG Landscape", UIColor(red: 0.20, green: 0.46, blue: 0.86, alpha: 1))
        case thumbRefOut1:  (240, 160, "OUT 1", "Assistant PNG", UIColor(red: 0.18, green: 0.62, blue: 0.40, alpha: 1))
        case thumbRefOut2:  (160, 220, "OUT 2", "Assistant JPG", UIColor(red: 0.86, green: 0.54, blue: 0.16, alpha: 1))
        case thumbRefOut3:  (200, 200, "OUT 3", "Assistant WebP", UIColor(red: 0.30, green: 0.36, blue: 0.76, alpha: 1))
        case thumbArtOut4:  (240, 150, "OUT 4", "Artifact PNG", UIColor(red: 0.26, green: 0.34, blue: 0.44, alpha: 1))
        default:            (240, 160, "IMAGE", "Preview", UIColor(red: 0.25, green: 0.50, blue: 0.80, alpha: 1))
        }
    }

    private static func renderPreviewCardImage(width: Int, height: Int, title: String, subtitle: String, accent: UIColor, jpeg: Bool) -> Data {
        let size = CGSize(width: width, height: height)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        let image = renderer.image { ctx in
            accent.setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            UIColor.white.withAlphaComponent(0.16).setFill()
            UIBezierPath(roundedRect: CGRect(x: 12, y: 12, width: size.width - 24, height: size.height - 24), cornerRadius: 16).fill()
            let titleAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.boldSystemFont(ofSize: max(16, size.width * 0.11)),
                .foregroundColor: UIColor.white,
            ]
            let subAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: max(11, size.width * 0.065), weight: .medium),
                .foregroundColor: UIColor.white.withAlphaComponent(0.9),
            ]
            (title as NSString).draw(at: CGPoint(x: 22, y: size.height * 0.32), withAttributes: titleAttrs)
            (subtitle as NSString).draw(at: CGPoint(x: 22, y: size.height * 0.58), withAttributes: subAttrs)
        }
        return (jpeg ? image.jpegData(compressionQuality: 0.72) : image.pngData()) ?? Data()
    }

    private var treeOptions: [[String: Any]] {
        let labels = ["对齐 iOS 与 Android 的体验", "梳理页面和交互", "输入和滚动也要一致", "保留阅读位置与会话草稿"]
        return (1...4).map { index -> [String: Any] in
            let parent: Any = index > 1 ? "node-\(index - 1)" : NSNull()
            let tree: [String: Any] = ["parentId": parent, "entryType": "message", "role": index % 2 == 1 ? "user" : "assistant", "defaultHidden": false, "isCurrent": index == 4, "isOnActivePath": true]
            return ["value": "node-\(index)", "label": labels[index - 1], "tree": tree]
        }
    }
}

/// Records inside the app: XCTest waits for idle before its next input, which
/// otherwise hides the unresponsive interval after a swipe has visually ended.
@MainActor
final class PageReturnProbe: ObservableObject {
    static let shared = PageReturnProbe()
    static let enabled = ProcessInfo.processInfo.arguments.contains("--measure-page-return")
    @Published private(set) var report = "idle"
    private var start: TimeInterval?
    private var count = 0
    func begin() {
        guard Self.enabled else { return }
        start = ProcessInfo.processInfo.systemUptime
    }
    func committed() {
        guard Self.enabled, let start else { return }
        self.start = nil; count += 1
        report = String(format: "count=%d;commitMs=%.1f", count,
                        (ProcessInfo.processInfo.systemUptime - start) * 1000)
        NSLog("OrbisPageReturn %@", report)
    }
}

struct PageReturnReport: View {
    @ObservedObject private var probe = PageReturnProbe.shared
    var body: some View {
        Text(probe.report).font(.system(size: 10))
            .accessibilityIdentifier("page-return-metrics").allowsHitTesting(false)
    }
}

/// PERF-10: frame pacing of one page motion, from a main-thread display link. A push records how
/// long its page took to build before the slide started (`startMs`), then only the slide; a drag
/// or return records from its start. A stalled main thread shows as a gap longer than 1.5 frames.
@MainActor
final class PageMotionProbe: NSObject, ObservableObject {
    static let shared = PageMotionProbe()
    static let enabled = ProcessInfo.processInfo.arguments.contains("--measure-page-motion")
    static let repeatAppearance = ProcessInfo.processInfo.arguments.contains("--preview-repeat-page-appearance")
    @Published private(set) var report = "idle"
    private var link: CADisplayLink?
    private var began: TimeInterval = 0
    private var startMs: Double = 0
    private var last: CFTimeInterval = 0
    private var frames = 0
    private var long = 0
    private var maxGap: CFTimeInterval = 0
    private var count = 0
    // IOS-CHAT-10-R1: correlate callbacks without altering the measured frame interval.
    func event(_ name: String, token: Int, phase: String, offset: CGFloat, id: UUID?, details: String = "") {
        guard Self.enabled else { return }
        NSLog("OrbisPageMotionEvent %@", "event=\(name) token=\(token) phase=\(phase) offset=\(offset) id=\(id?.uuidString ?? "nil") \(details)")
    }
    func flight(_ flying: Bool) {
        guard Self.enabled else { return }
        if flying {
            guard link == nil else { return }
            began = ProcessInfo.processInfo.systemUptime; startMs = 0
            resetFrames()
            let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
            link.add(to: .main, forMode: .common)
            self.link = link
        } else {
            guard let link else { return }
            link.invalidate(); self.link = nil; count += 1
            report = String(format: "count=%d;startMs=%.1f;frames=%d;long=%d;maxGapMs=%.1f",
                            count, startMs, frames, long, maxGap * 1000)
            NSLog("OrbisPageMotion %@", report)
        }
    }
    func animationStarted() {
        guard Self.enabled, link != nil else { return }
        startMs = (ProcessInfo.processInfo.systemUptime - began) * 1000
        resetFrames()
    }
    private func resetFrames() { last = 0; frames = 0; long = 0; maxGap = 0 }
    @objc private func tick(_ link: CADisplayLink) {
        if last > 0 {
            let gap = link.timestamp - last
            maxGap = max(maxGap, gap)
            if gap > (link.targetTimestamp - link.timestamp) * 1.5 { long += 1 }
        }
        last = link.timestamp; frames += 1
    }
}

struct PageMotionReport: View {
    @ObservedObject private var probe = PageMotionProbe.shared
    var body: some View {
        Text(probe.report).font(.system(size: 10))
            .accessibilityIdentifier("page-motion-metrics").allowsHitTesting(false)
    }
}

/// IOS-CHAT-01: opt-in body-evaluation counts without publishing into the measured view tree.
@MainActor
final class ChatUpdateProbe {
    enum Region: String, CaseIterable {
        case navigation, page, header, transcript, composer, notices, workspace, row, markdown
        case nativeRow, nativeAuxiliary, nativeReconfigure, nativeSnapshot, nativeMeasure, nativeInputs
    }
    static let shared = ChatUpdateProbe()
    static let enabled = ProcessInfo.processInfo.arguments.contains("--probe-chat-updates")
    private var counts: [Region: Int] = [:]
    func rendered(_ region: Region, count: Int = 1) {
        guard Self.enabled else { return }
        counts[region, default: 0] += count
    }
    var report: String {
        Region.allCases.map { "\($0.rawValue)=\(counts[$0, default: 0])" }.joined(separator: ";")
    }
}

/// Poll inside a separate subtree: publishing the counters would itself invalidate the measured page.
struct ChatUpdateReport: View {
    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.1)) { _ in
            Text(ChatUpdateProbe.shared.report).font(.system(size: 1)).frame(height: 1)
                .accessibilityIdentifier("chat-update-report").allowsHitTesting(false)
        }
    }
}

/// IOS-CHAT-05: record actual wire requests and source deliveries without making
/// the measured chat observe a test counter. The report owns its own timeline.
final class ChatLifecycleProbe {
    static let shared = ChatLifecycleProbe()
    static let enabled = ProcessInfo.processInfo.arguments.contains("--probe-chat-lifecycle")
    var gitActive = false
    var visualActive = false
    private var acquiredCount = 0
    private var releasedCount = 0
    private var gitCount = 0
    private var coveredGitCount = 0
    private var hiddenSourceCount = 0
    private var arrivalCount = 0
    func reset() {
        gitActive = false; visualActive = false
        acquiredCount = 0; releasedCount = 0; gitCount = 0; coveredGitCount = 0; hiddenSourceCount = 0; arrivalCount = 0
    }
    func acquired() { if Self.enabled { acquiredCount += 1 } }
    func released() { if Self.enabled { releasedCount += 1 } }
    func gitRequested() {
        guard Self.enabled else { return }
        gitCount += 1
        if !gitActive { coveredGitCount += 1 }
    }
    func sourceUpdated() { if Self.enabled && !visualActive { hiddenSourceCount += 1 } }
    func arrivalClaimed() { if Self.enabled { arrivalCount += 1 } }
    var report: String {
        "acquired=\(acquiredCount);released=\(releasedCount);git=\(gitCount);coveredGit=\(coveredGitCount);hiddenSource=\(hiddenSourceCount);arrivals=\(arrivalCount)"
    }
}

struct ChatLifecycleReport: View {
    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.1)) { _ in
            Text(ChatLifecycleProbe.shared.report).font(.system(size: 1)).frame(height: 1)
                .accessibilityIdentifier("chat-lifecycle-report").allowsHitTesting(false)
        }
    }
}

/// A local source trigger keeps the measured page/navigation free of test-control state.
struct PreviewChatSourceControl: View {
    @State private var requests = 0
    var body: some View {
        VStack {
            Button {
                PreviewViewportUpdates.advance?()
                requests += 1
            } label: { Text("Source update").font(.system(size: 10)).frame(minWidth: 44, minHeight: 44) }
                .accessibilityIdentifier("preview-chat-source-update").accessibilityValue(String(requests))
            if ChatLifecycleProbe.enabled {
                Button("Delayed source batch") { PreviewViewportUpdates.schedule?() }
                    .font(.system(size: 10)).frame(minHeight: 44).accessibilityIdentifier("preview-chat-source-batch")
            }
        }
    }
}

/// IOS-CHAT-03: records actual calls to the styled TextField LayoutSubview. These
/// are proposal-boundary calls, not counts of TextKit work or physical keystrokes.
/// No observable state, text, or per-frame publication enters the measured tree.
final class ChatComposerLayoutProbe {
    static let shared = ChatComposerLayoutProbe()
    static let enabled = ProcessInfo.processInfo.arguments.contains("--probe-composer-layout")

    private struct Sample: Encodable {
        let rowSize: CGSize
        let leading: CGRect
        let editor: CGRect
        let trailing: CGRect
        let editorProposalWidth: CGFloat?
    }
    private struct Report: Encodable {
        var requests = 0
        var constrainedHeightRequests = 0
        var parentHeightProposals: [String] = []
        var cacheHits = 0
        var invalidations = 0
        var measurements = 0
        var idealMeasurements = 0
        var placements = 0
        var invalidHeightProposals = 0
        var invalidSizes = 0
        var samples: [Sample] = []
    }
    private var metrics = Report()
    private var sampleIndex = 0

    func reset() { metrics = Report(); sampleIndex = 0 }
    func requested(_ proposal: ProposedViewSize) {
        guard Self.enabled else { return }
        metrics.requests += 1
        if proposal.height != nil { metrics.constrainedHeightRequests += 1 }
        let height = proposal.height.map { String(describing: $0) } ?? "nil"
        if metrics.parentHeightProposals.count < 16, !metrics.parentHeightProposals.contains(height) {
            metrics.parentHeightProposals.append(height)
        }
    }
    func invalidated() {
        guard Self.enabled else { return }
        metrics.invalidations += 1
    }
    func cacheHit() {
        guard Self.enabled else { return }
        metrics.cacheHits += 1
    }
    func measured(_ proposal: ProposedViewSize, size: CGSize) {
        guard Self.enabled else { return }
        metrics.measurements += 1
        if proposal.width == nil { metrics.idealMeasurements += 1 }
        if proposal.height != nil { metrics.invalidHeightProposals += 1 }
        if !size.width.isFinite || !size.height.isFinite || size.width < 0 || size.height < 0 { metrics.invalidSizes += 1 }
    }
    func placed(_ geometry: ChatComposerRowGeometry, in bounds: CGRect, editorProposal: ProposedViewSize) {
        guard Self.enabled else { return }
        metrics.placements += 1
        if editorProposal.height != nil { metrics.invalidHeightProposals += 1 }
        guard bounds.width.isFinite, bounds.height.isFinite else { metrics.invalidSizes += 1; return }
        let dy = bounds.height - geometry.size.height
        let sample = Sample(rowSize: bounds.size, leading: geometry.leading.offsetBy(dx: 0, dy: dy),
                            editor: geometry.editor.offsetBy(dx: 0, dy: dy), trailing: geometry.trailing.offsetBy(dx: 0, dy: dy),
                            editorProposalWidth: editorProposal.width)
        // Fixed storage bounds profiling overhead even during a long input session.
        if metrics.samples.count < 64 { metrics.samples.append(sample) }
        else { metrics.samples[sampleIndex % 64] = sample }
        sampleIndex += 1
    }
    var report: String {
        guard let data = try? JSONEncoder().encode(metrics) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }
}

/// Export only on an explicit action after the interval. Capturing mutates this
/// control's own state; measuring never schedules a SwiftUI update.
struct PreviewComposerLayoutControl: View {
    @State private var report = "idle"
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Button("Reset layout") { ChatComposerLayoutProbe.shared.reset(); report = "recording" }
                    .accessibilityIdentifier("preview-composer-layout-reset")
                Button("Capture layout") { report = ChatComposerLayoutProbe.shared.report }
                    .accessibilityIdentifier("preview-composer-layout-capture")
            }.font(.system(size: 10)).frame(minHeight: 44)
            Text(report).font(.system(size: 1)).frame(height: 1)
                .accessibilityIdentifier("composer-layout-report").allowsHitTesting(false)
        }
    }
}

/// The entry draw callback measures app rendering, not source-sync latency or the display's
/// physical presentation time. No message text or identity is recorded.
@MainActor
final class ChatEntryProbe: ObservableObject {
    static let shared = ChatEntryProbe()
    static let enabled = ProcessInfo.processInfo.arguments.contains("--measure-chat-entry")
    @Published private(set) var report = "idle"
    @Published private(set) var syncRequests = 0
    private var start: TimeInterval?
    private var selectionMs: Double = 0
    private var recorded = false
    private var generation = 0
    func sentSync() { if Self.enabled { syncRequests += 1 } }
    func begin() {
        guard Self.enabled else { return }
        generation += 1; recorded = false; selectionMs = 0
        start = ProcessInfo.processInfo.systemUptime
    }
    func selected() {
        guard Self.enabled, let start else { return }
        selectionMs = (ProcessInfo.processInfo.systemUptime - start) * 1000
    }
    func drew() {
        guard Self.enabled, let start, !recorded else { return }
        recorded = true
        let value = String(format: "entry=%d selectionMs=%.1f drawMs=%.1f", generation, selectionMs,
                           (ProcessInfo.processInfo.systemUptime - start) * 1000)
        DispatchQueue.main.async { self.report = value; NSLog("OrbisChatEntry %@", value) }
    }
}

struct ChatEntryDrawProbe: UIViewRepresentable {
    final class ProbeView: UIView {
        override func draw(_ rect: CGRect) { ChatEntryProbe.shared.drew() }
    }
    func makeUIView(context: Context) -> ProbeView {
        let view = ProbeView(); view.isOpaque = false; view.backgroundColor = .clear
        return view
    }
    func updateUIView(_ view: ProbeView, context: Context) {}
}

struct ChatEntryReport: View {
    @ObservedObject private var probe = ChatEntryProbe.shared
    var body: some View {
        VStack {
            Text(probe.report).accessibilityIdentifier("chat-entry-metrics")
            Text(String(probe.syncRequests)).accessibilityIdentifier("chat-entry-sync-count")
        }.font(.system(size: 12)).allowsHitTesting(false)
    }
}

/// M14: what assistive technologies can reach. XCUITest's snapshot also lists subtrees SwiftUI
/// hides from accessibility (inactive root tabs, pages covered by another page), so UI tests read
/// this walk of the key window's accessibility containers instead. Each line is
/// `identifier|label` of one reachable element.
enum AccessibilityReachProbe {
    static let enabled = ProcessInfo.processInfo.arguments.contains("--probe-accessibility-reach")

    @MainActor static func reachable() -> [String] {
        guard let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
            .flatMap(\.windows).first(where: \.isKeyWindow) else { return [] }
        var lines: [String] = []
        var budget = 4_000
        walk(window, into: &lines, budget: &budget)
        return lines
    }

    /// XCUITest can report a retained hidden TextField as hittable. Inspect the
    /// actual native responder separately; this also works with a hardware keyboard.
    @MainActor static func nativeTextInputFocused() -> Bool {
        guard let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
            .flatMap(\.windows).first(where: \.isKeyWindow) else { return false }
        var budget = 4_000
        func focused(_ view: UIView) -> Bool {
            guard budget > 0 else { return false }
            budget -= 1
            if view.isFirstResponder && view is UITextInput { return true }
            return view.subviews.contains(where: focused)
        }
        return focused(window)
    }

    @MainActor private static func walk(_ item: Any, into lines: inout [String], budget: inout Int) {
        guard budget > 0, let object = item as? NSObject else { return }
        budget -= 1
        if object.accessibilityElementsHidden { return }
        if let view = object as? UIView, view.isHidden || view.alpha < 0.01 { return }
        if object.isAccessibilityElement {
            // SwiftUI's accessibility nodes answer the selector without declaring the protocol.
            let selector = NSSelectorFromString("accessibilityIdentifier")
            let identifier = object.responds(to: selector)
                ? (object.perform(selector)?.takeUnretainedValue() as? String ?? "") : ""
            if identifier != "accessibility-reach" { lines.append(identifier + "|" + (object.accessibilityLabel ?? "")) }
            return
        }
        if let elements = object.accessibilityElements {
            for element in elements { walk(element, into: &lines, budget: &budget) }
            return
        }
        let count = object.accessibilityElementCount()
        if count > 0 && count != NSNotFound {
            for index in 0..<count {
                if let element = object.accessibilityElement(at: index) { walk(element, into: &lines, budget: &budget) }
            }
            return
        }
        if let view = object as? UIView {
            for subview in view.subviews { walk(subview, into: &lines, budget: &budget) }
        }
    }
}

struct AccessibilityReachReport: View {
    @State private var report = ""
    var body: some View {
        Text(" ").font(.system(size: 1)).frame(width: 1, height: 1)
            .accessibilityIdentifier("accessibility-reach").accessibilityValue(report)
            .allowsHitTesting(false)
            .task {
                var sample = 0
                while !Task.isCancelled {
                    sample += 1
                    report = (AccessibilityReachProbe.reachable() + [
                        "nativeTextInputFocused|\(AccessibilityReachProbe.nativeTextInputFocused())",
                        "nativeTextInputSample|\(sample)"
                    ]).joined(separator: "\n")
                    try? await Task.sleep(nanoseconds: 250_000_000)
                }
            }
    }
}
#endif

import Foundation
import SwiftUI

/// IOS-CHAT-09: production views keep stable, small diagnostic call sites.
/// Release has empty implementations for all DEBUG probes and UI.
enum ChatDebugProbes {
    @MainActor static func bindNativeTranscript(_ collection: UICollectionView,
        animationIsRunning: @escaping () -> Bool) {
        #if DEBUG
        guard PreviewChatScrollProbe.enabled else { return }
        PreviewChatScrollProbe.shared.scroll = collection
        PreviewChatScrollProbe.shared.nativeAnimationIsRunning = { [weak collection] in
            collection?.window != nil && animationIsRunning()
        }
        PreviewChatScrollProbe.shared.nativeCells = { [weak collection] in
            guard let collection, collection.window != nil else { return [:] }
            var frames: [String: [Double]] = [:]
            for path in collection.indexPathsForVisibleItems {
                guard let cell = collection.cellForItem(at: path) as? NativeTranscriptCell,
                      let id = cell.representedID, cell.frame.intersects(collection.bounds) else { continue }
                let frame = collection.convert(cell.frame, to: nil)
                frames[id] = [Double(frame.minY), Double(frame.width), Double(frame.height)]
                if let reader = cell.geometry.currentLargestReaderFrame {
                    frames["#reader:" + id] = [Double(reader.minY), Double(reader.width), Double(reader.height)]
                }
                if let presented = cell.layer.presentation(), let windowLayer = collection.window?.layer.presentation() {
                    let rect = presented.convert(presented.bounds, to: windowLayer)
                    frames["#presentation:" + id] = [Double(rect.minY), Double(rect.width), Double(rect.height)]
                }
            }
            return frames
        }
        #endif
    }
    @MainActor static func unbindNativeTranscript(_ collection: UICollectionView?) {
        #if DEBUG
        guard let collection, PreviewChatScrollProbe.shared.scroll === collection else { return }
        PreviewChatScrollProbe.shared.scroll = nil
        PreviewChatScrollProbe.shared.nativeCells = nil
        PreviewChatScrollProbe.shared.nativeAnimationIsRunning = nil
        #endif
    }
    @MainActor static func pageMotionEvent(_ name: String, token: Int, phase: @autoclosure () -> String,
        offset: CGFloat, id: UUID?, details: @autoclosure () -> String = "") {
        #if DEBUG
        guard PageMotionProbe.enabled else { return }
        PageMotionProbe.shared.event(name, token: token, phase: phase(), offset: offset, id: id, details: details())
        #endif
    }
    @MainActor static func pageAnimationStarted() {
        #if DEBUG
        PageMotionProbe.shared.animationStarted()
        if ProcessInfo.processInfo.arguments.contains("--preview-entry-frames") {
            PreviewChatScrollProbe.shared.beginBound()
        }
        #endif
    }
    @MainActor static func pageMotionFlight(_ active: Bool) {
        #if DEBUG
        PageMotionProbe.shared.flight(active)
        #endif
    }
    @MainActor static func pageReturnBegan() {
        #if DEBUG
        PageReturnProbe.shared.begin()
        #endif
    }
    @MainActor static func pageReturnCommitted() {
        #if DEBUG
        PageReturnProbe.shared.committed()
        #endif
    }
    @MainActor static var repeatPageAppearance: Bool {
        #if DEBUG
        PageMotionProbe.repeatAppearance
        #else
        false
        #endif
    }
    @MainActor static func nativeContentBuilt(message: Bool) {
        #if DEBUG
        ChatUpdateProbe.shared.rendered(message ? .nativeRow : .nativeAuxiliary)
        #endif
    }
    @MainActor static func nativeReconfigured(count: Int) {
        #if DEBUG
        ChatUpdateProbe.shared.rendered(.nativeReconfigure, count: count)
        #endif
    }
    @MainActor static func nativeSnapshotApplied() {
        #if DEBUG
        ChatUpdateProbe.shared.rendered(.nativeSnapshot)
        #endif
    }
    @MainActor static func nativeInputsCompared(rows: Int) {
        #if DEBUG
        ChatUpdateProbe.shared.rendered(.nativeInputs, count: rows)
        #endif
    }
    @MainActor static func nativeMeasured() {
        #if DEBUG
        ChatUpdateProbe.shared.rendered(.nativeMeasure)
        #endif
    }
    @MainActor static func armQuestionPreemption(_ controller: ChatViewportController) {
        #if DEBUG
        PreviewChatScrollProbe.shared.armQuestionPreemption(controller)
        #endif
    }
    @MainActor static func viewportStopped(_ controller: ChatViewportController) {
        #if DEBUG
        PreviewChatAnchorDiagnostics.shared.viewportStopped(controller)
        #endif
    }
    @MainActor static func rendered(_ region: ChatSchedulingTrace.Region) {
        #if DEBUG
        let mapped: ChatUpdateProbe.Region
        switch region {
        case .navigation: mapped = .navigation
        case .page: mapped = .page
        case .header: mapped = .header
        case .transcript: mapped = .transcript
        case .composer: mapped = .composer
        case .notices: mapped = .notices
        case .workspace: mapped = .workspace
        case .row: mapped = .row
        case .markdown: mapped = .markdown
        }
        ChatUpdateProbe.shared.rendered(mapped)
        #endif
    }

    static var gitPollInterval: Duration {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--preview-fast-git-poll") { return .milliseconds(350) }
        #endif
        return .seconds(15)
    }
    static func gitPolling() {
        #if DEBUG
        ChatLifecycleProbe.shared.gitActive = true
        #endif
    }
    static func interestAcquired() {
        #if DEBUG
        ChatLifecycleProbe.shared.acquired()
        #endif
    }
    static func interestReleased() {
        #if DEBUG
        ChatLifecycleProbe.shared.released()
        #endif
    }
    @MainActor static func beginScroll(flight: MessageSendFlight) {
        #if DEBUG
        PreviewChatScrollProbe.shared.begin(flight: flight)
        #endif
    }
    @MainActor static func advanceViewport() {
        #if DEBUG
        PreviewViewportUpdates.advance?()
        PreviewViewportUpdates.schedule?()
        #endif
    }
    static func composerInvalidated() {
        #if DEBUG
        ChatComposerLayoutProbe.shared.invalidated()
        #endif
    }
    static func composerRequested(_ proposal: ProposedViewSize) {
        #if DEBUG
        ChatComposerLayoutProbe.shared.requested(proposal)
        #endif
    }
    static func composerPlaced(_ geometry: ChatComposerRowGeometry, in bounds: CGRect, editorProposal: ProposedViewSize) {
        #if DEBUG
        ChatComposerLayoutProbe.shared.placed(geometry, in: bounds, editorProposal: editorProposal)
        #endif
    }
    static func composerCacheHit() {
        #if DEBUG
        ChatComposerLayoutProbe.shared.cacheHit()
        #endif
    }
    static func composerMeasured(_ proposal: ProposedViewSize, size: CGSize) {
        #if DEBUG
        ChatComposerLayoutProbe.shared.measured(proposal, size: size)
        #endif
    }
    static var unbindReadingPosition: Bool {
        #if DEBUG
        PreviewChatAnchorCandidate.selected == .unboundReading
        #else
        false
        #endif
    }
    static var readingSizeChangeAnchor: UnitPoint? {
        #if DEBUG
        PreviewChatAnchorCandidate.selected == .readingTop ? .top : nil
        #else
        nil
        #endif
    }
}

struct ChatRevealPreviewTime: DynamicProperty {
    #if DEBUG
    @Environment(\.previewRevealTime) private var time
    var value: TimeInterval? { time }
    #else
    var value: TimeInterval? { nil }
    #endif
}

struct ChatKeyboardResizeProbe: ViewModifier {
    let focused: Bool
    func body(content: Content) -> some View {
        #if DEBUG
        content.padding(.bottom, ProcessInfo.processInfo.arguments.contains("--preview-keyboard-resize") && focused ? 300 : 0)
        #else
        content
        #endif
    }
}

struct ChatPageDiagnostics: ViewModifier {
    let composerFocused: Bool
    let gitActive: Bool
    let visualActive: Bool
    let sendFlight: MessageSendFlight
    func body(content: Content) -> some View {
        #if DEBUG
        content
            .onChange(of: gitActive, initial: true) { _, active in ChatLifecycleProbe.shared.gitActive = active }
            .onChange(of: visualActive, initial: true) { _, active in ChatLifecycleProbe.shared.visualActive = active }
            .onAppear { PreviewChatScrollProbe.shared.bind(flight: sendFlight) }
            .overlay(alignment: .top) {
                if ProcessInfo.processInfo.arguments.contains("--preview-screen=changes") { TurnChangesRequestProbeView() }
            }
            .background { if ChatEntryProbe.enabled { ChatEntryDrawProbe().allowsHitTesting(false) } }
            .overlay(alignment: .topLeading) { if ChatUpdateProbe.enabled { ChatUpdateReport() } }
            .overlay(alignment: .bottomLeading) { if ChatLifecycleProbe.enabled { ChatLifecycleReport() } }
            .overlay(alignment: .topTrailing) {
                if ProcessInfo.processInfo.arguments.contains("--preview-source-controls") { PreviewChatSourceControl().padding(.top, 60) }
            }
            .overlay(alignment: .topLeading) {
                if ChatComposerLayoutProbe.enabled { PreviewComposerLayoutControl().padding(.top, 60) }
            }
            .overlay(alignment: .bottomTrailing) {
                if PreviewChatAnchorCandidate.enabled { PreviewChatAnchorDiagnosticReport() }
            }
            .overlay(alignment: .topTrailing) {
                if PreviewHistoryPrependProbe.enabled { PreviewHistoryPrependControl().padding(.top, 60) }
            }
        #else
        content
        #endif
    }
}

struct ChatTitleDiagnostics: ViewModifier {
    let value: String
    #if DEBUG
    @ObservedObject private var scrollProbe = PreviewChatScrollProbe.shared
    #endif
    func body(content: Content) -> some View {
        #if DEBUG
        content.accessibilityValue(PreviewChatScrollProbe.enabled ? scrollProbe.report : value)
        #else
        content.accessibilityValue(value)
        #endif
    }
}

struct ChatToolReplacementProbe: ViewModifier {
    let token: ToolContentReader.PresentationToken
    let onReplace: () -> Void
    func body(content: Content) -> some View {
        #if DEBUG
        content.overlay(alignment: .topTrailing) {
            if ProcessInfo.processInfo.arguments.contains("--preview-replace-detail") {
                Button("Replace detail", action: onReplace).font(.system(size: 10)).frame(minHeight: 44)
                    .accessibilityIdentifier("preview-detail-replace")
                    .accessibilityValue(String(describing: token))
            }
        }
        #else
        content
        #endif
    }
}

/// IOS-CHAT-13-R4: change a real disclosure whose header is above the viewport.
/// The test control changes only the same page-owned state as the normal button.
struct ChatAboveViewportDisclosureProbe: ViewModifier {
    let interactions: ChatTranscriptInteractionState
    let viewport: ChatViewportController
    func body(content: Content) -> some View {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--preview-above-viewport-disclosure") {
            content.overlay(alignment: .topTrailing) {
                Button("Toggle preceding disclosure") {
                    viewport.disclosureBegan()
                    PreviewChatScrollProbe.shared.beginBound()
                    interactions.row("tool-card:preview-tool").disclosure("tool-group").expanded.toggle()
                }.font(.system(size: 10)).frame(minHeight: 44)
                    .accessibilityIdentifier("preview-above-disclosure")
            }
        } else { content }
        #else
        content
        #endif
    }
}

@available(iOS 18.0, *)
struct ChatNativeAnchorProbe: ViewModifier {
    let position: ScrollPosition
    let following: Bool
    func body(content: Content) -> some View {
        #if DEBUG
        let sample = ChatNativeAnchorSample(position: position, following: following)
        content.onChange(of: sample, initial: true) { _, sample in
            PreviewChatAnchorDiagnostics.shared.positionChanged(following: sample.following, state: sample.description)
        }
        #else
        content
        #endif
    }
}

#if DEBUG
@available(iOS 18.0, *)
private struct ChatNativeAnchorSample: Equatable {
    let following: Bool
    let userPositioned: Bool
    let point: CGPoint?
    let edge: Edge?
    let id: String?
    init(position: ScrollPosition, following: Bool) {
        self.following = following; userPositioned = position.isPositionedByUser
        point = position.point; edge = position.edge; id = position.viewID(type: String.self)
    }
    var description: String {
        "user=\(userPositioned);point=\(String(describing: point));edge=\(String(describing: edge));id=\(id ?? "nil")"
    }
}
#endif

#if DEBUG
@MainActor
final class TurnChangesPreviewProbe: ObservableObject {
    static let shared = TurnChangesPreviewProbe()
    @Published private(set) var counts: [String: Int] = [:]
    func record(_ file: String) { counts[file, default: 0] += 1 }
}
struct TurnChangesRequestProbeView: View {
    @EnvironmentObject private var store: OrbisStore
    var body: some View {
        TurnChangesRequestReport(changes: store.activeConnection.turnFileChanges,
                                 transcript: store.chatScreens.transcript.transcript)
    }
}
private struct TurnChangesRequestReport: View {
    @ObservedObject private var probe = TurnChangesPreviewProbe.shared
    @ObservedObject var changes: TurnFileChanges
    let transcript: ChatTranscript
    var body: some View {
        Text("reads=" + (1...3).map { String(probe.counts["change-\($0)"] ?? 0) }.joined(separator: ","))
            .font(.orbisCaption(mono: true)).accessibilityIdentifier("change-detail-requests").allowsHitTesting(false)
            .accessibilityValue("summaries=\(changes.summaries.count);agent=\(String(describing: changes.summaryProjectionAgent));anchors=\(String(describing: transcript.changeAnchorsByRow[transcript.rows.last?.id ?? ""]))")
    }
}

struct RemoteDesktopPreview: View {
    @EnvironmentObject private var store: OrbisStore
    @StateObject private var previewDesktop = RemoteDesktopController()
    @State private var seeded = false

    @StateObject private var overlay = OrbisOverlay()
    private var args: [String] { ProcessInfo.processInfo.arguments }

    var body: some View {
        RemoteDesktopView(
            onBack: {},
            previewMode: true,
            previewDesktop: previewDesktop,
            initialImmersive: args.contains("--preview-immersive"),
            initialSettingsOpen: args.contains("--preview-settings"),
            initialGesturesOpen: args.contains("--preview-gestures"),
            initialHudVisible: !args.contains("--preview-hud-hidden"),
            initialKeysVisible: args.contains("--preview-keys") || args.contains("--preview-symbols"),
            initialShortcutsVisible: args.contains("--preview-shortcuts"),
            initialSymbolLayer: args.contains("--preview-symbols"),
            initialZoomScale: args.contains("--preview-zoom") ? 1.8 : 1.0
        )
        .environmentObject(store)
        .environment(\.orbisAppearance, args.contains("--preview-sage") ? OrbisAppearance.sage.rawValue : OrbisAppearance.mist.rawValue)
        .orbisOverlayHost(overlay)
        .onAppear {
            guard !seeded else { return }
            seeded = true
            seedPreviewSession()
        }
    }

    private func seedPreviewSession() {
        let desktop = previewDesktop
        let sid = "orbis-desktop:preview-session"
        let hostPlatform = args.contains("--preview-win32") ? "win32" : "darwin"
        desktop.send = { _ in true }
        if args.contains("--preview-empty") {
            desktop.consumeState([
                "type": "host.desktop.state",
                "protocolVersion": 19,
                "platform": hostPlatform,
                "helperAvailable": true,
                "permissions": [
                    "screenRecording": "granted",
                    "accessibility": "granted",
                ],
                "policy": [
                    "enabled": false,
                    "allowInput": false,
                    "mcpMode": "view_only",
                ],
                "displays": [],
            ])
            return
        }
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": 19,
            "platform": hostPlatform,
            "helperAvailable": true,
            "permissions": [
                "screenRecording": "granted",
                "accessibility": "granted",
            ],
            "policy": [
                "enabled": true,
                "allowInput": true,
                "mcpMode": "view_only",
            ],
            "displays": [
                [
                    "id": "display-1",
                    "name": "Studio Display",
                    "width": 2560,
                    "height": 1440,
                    "scale": 2.0,
                    "isPrimary": true,
                ],
                [
                    "id": "display-2",
                    "name": "Built-in Retina",
                    "width": 1728,
                    "height": 1117,
                    "scale": 2.0,
                    "isPrimary": false,
                ],
            ],
            "activeDisplayId": "display-1",
            "activeSessionId": sid,
            "activeCodec": "h264",
            "transportMode": "udp_p2p",
        ])

        _ = desktop.startSession(displayId: "display-1")
        let activeSid = desktop.activeSessionId ?? sid
        desktop.consumeState([
            "type": "host.desktop.state",
            "protocolVersion": 19,
            "platform": hostPlatform,
            "helperAvailable": true,
            "permissions": [
                "screenRecording": "granted",
                "accessibility": "granted",
            ],
            "policy": [
                "enabled": true,
                "allowInput": true,
                "mcpMode": "view_only",
            ],
            "displays": [
                [
                    "id": "display-1",
                    "name": "Studio Display",
                    "width": 2560,
                    "height": 1440,
                    "scale": 2.0,
                    "isPrimary": true,
                ],
                [
                    "id": "display-2",
                    "name": "Built-in Retina",
                    "width": 1728,
                    "height": 1117,
                    "scale": 2.0,
                    "isPrimary": false,
                ],
            ],
            "activeDisplayId": "display-1",
            "activeSessionId": activeSid,
            "activeCodec": "h264",
            "transportMode": "udp_p2p",
        ])

        if args.contains("--preview-view-only") {
            desktop.setControlEnabled(false)
        } else if args.contains("--preview-control") {
            desktop.setControlEnabled(true)
        }
        if args.contains("--preview-direct") {
            desktop.setPointerMode(.direct)
        }
        if args.contains("--preview-armed") {
            desktop.toggleModifier(.meta)
            desktop.toggleModifier(.shift)
        }
        if args.contains("--preview-locked") {
            desktop.toggleLockModifier(.ctrl)
            desktop.toggleModifier(.shift)
        }

        if let jpegData = Self.makeSyntheticDesktopJPEG(width: 1280, height: 720) {
            let mediaFrame = RemoteDesktopMediaFrame(
                codec: .jpeg,
                keyframe: true,
                width: 1280,
                height: 720,
                scalePercent: 100,
                seq: 1,
                timestampMs: 16,
                data: jpegData
            )
            if let encoded = try? mediaFrame.encode() {
                let chunk = ArtifactChunk(
                    runtimeId: "host:desktop",
                    transferId: activeSid,
                    offset: 0,
                    bytes: encoded
                )
                desktop.consumeArtifactChunk(chunk)
            }
        }

        desktop.consumeCursor([
            "type": "host.desktop.cursor",
            "sessionId": activeSid,
            "displayId": "display-1",
            "normX": 620.0,
            "normY": 440.0,
            "shape": "arrow",
            "visible": true,
        ])
    }

    private static func makeSyntheticDesktopJPEG(width: Int, height: Int) -> Data? {
        let size = CGSize(width: width, height: height)
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        let img = renderer.image { ctx in
            let cg = ctx.cgContext
            let colors = [
                UIColor(red: 0.11, green: 0.15, blue: 0.24, alpha: 1).cgColor,
                UIColor(red: 0.17, green: 0.22, blue: 0.34, alpha: 1).cgColor,
                UIColor(red: 0.09, green: 0.12, blue: 0.19, alpha: 1).cgColor,
            ] as CFArray
            if let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 0.55, 1]) {
                cg.drawLinearGradient(grad, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            }

            UIColor(white: 0.07, alpha: 0.85).setFill()
            cg.fill(CGRect(x: 0, y: 0, width: size.width, height: 30))
            let menuAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 13, weight: .semibold),
                .foregroundColor: UIColor(white: 0.92, alpha: 1),
            ]
            NSString(string: "   Orbis Host   File   Edit   View   Window").draw(at: CGPoint(x: 16, y: 7), withAttributes: menuAttrs)
            NSString(string: "P2P · H.264   15:24").draw(at: CGPoint(x: size.width - 160, y: 7), withAttributes: menuAttrs)

            let winRect = CGRect(x: 72, y: 58, width: size.width - 144, height: size.height - 130)
            let winPath = UIBezierPath(roundedRect: winRect, cornerRadius: 14)
            UIColor(red: 0.10, green: 0.12, blue: 0.16, alpha: 0.96).setFill()
            winPath.fill()
            UIColor(white: 1.0, alpha: 0.12).setStroke()
            winPath.lineWidth = 1.5
            winPath.stroke()

            let barRect = CGRect(x: winRect.minX, y: winRect.minY, width: winRect.width, height: 36)
            UIColor(red: 0.14, green: 0.16, blue: 0.21, alpha: 1).setFill()
            UIBezierPath(roundedRect: barRect, byRoundingCorners: [.topLeft, .topRight], cornerRadii: CGSize(width: 14, height: 14)).fill()
            for (idx, color) in [UIColor.systemRed, UIColor.systemYellow, UIColor.systemGreen].enumerated() {
                color.setFill()
                cg.fillEllipse(in: CGRect(x: winRect.minX + 16 + CGFloat(idx * 20), y: winRect.minY + 12, width: 12, height: 12))
            }
            NSString(string: "RemoteDesktopView.swift — Orbis").draw(
                at: CGPoint(x: winRect.midX - 110, y: winRect.minY + 10),
                withAttributes: [.font: UIFont.monospacedSystemFont(ofSize: 13, weight: .medium), .foregroundColor: UIColor(white: 0.85, alpha: 1)]
            )

            let sideRect = CGRect(x: winRect.minX, y: winRect.minY + 36, width: 220, height: winRect.height - 36)
            UIColor(red: 0.08, green: 0.10, blue: 0.14, alpha: 1).setFill()
            cg.fill(sideRect)
            let files = ["packages/protocol", "  remote-desktop.ts", "packages/host", "  remote-desktop-manager.ts", "  remote-desktop-udp.ts", "ios/Orbis", "  RemoteDesktop.swift", "  RemoteDesktopView.swift", "android/app", "  RemoteDesktopScreen.kt"]
            for (i, line) in files.enumerated() {
                let isSelected = line.contains("RemoteDesktopView.swift")
                if isSelected {
                    UIColor(red: 0.22, green: 0.44, blue: 0.86, alpha: 0.35).setFill()
                    cg.fill(CGRect(x: sideRect.minX + 8, y: sideRect.minY + 14 + CGFloat(i * 28), width: sideRect.width - 16, height: 24))
                }
                NSString(string: line).draw(
                    at: CGPoint(x: sideRect.minX + 16, y: sideRect.minY + 18 + CGFloat(i * 28)),
                    withAttributes: [
                        .font: UIFont.monospacedSystemFont(ofSize: 12, weight: isSelected ? .semibold : .regular),
                        .foregroundColor: isSelected ? UIColor.white : UIColor(white: 0.72, alpha: 1),
                    ]
                )
            }

            let codeLines = [
                "struct RemoteDesktopView: View {",
                "    @ObservedObject var desktop: RemoteDesktopController",
                "    // Hardware VideoToolbox zero-copy H.264 playback",
                "    var body: some View {",
                "        GeometryReader { geo in",
                "            let isImmersive = geo.size.width > geo.size.height",
                "            if isImmersive { immersiveLayout() }",
                "            else { portraitLayout() }",
                "        }",
                "    }",
                "}",
            ]
            for (i, line) in codeLines.enumerated() {
                let color: UIColor = line.contains("//") ? UIColor(red: 0.45, green: 0.72, blue: 0.56, alpha: 1) : UIColor(red: 0.88, green: 0.91, blue: 0.97, alpha: 1)
                NSString(string: String(format: "%2d  %@", i + 1, line)).draw(
                    at: CGPoint(x: sideRect.maxX + 24, y: sideRect.minY + 24 + CGFloat(i * 28)),
                    withAttributes: [.font: UIFont.monospacedSystemFont(ofSize: 15, weight: .regular), .foregroundColor: color]
                )
            }

            let termRect = CGRect(x: sideRect.maxX + 16, y: winRect.maxY - 170, width: winRect.width - 236, height: 154)
            UIColor(red: 0.06, green: 0.08, blue: 0.11, alpha: 1).setFill()
            UIBezierPath(roundedRect: termRect, cornerRadius: 10).fill()
            let termLines = [
                "$ vitest run remote-desktop-manager.test.ts",
                "✓ 33 passed (33)  ·  H.264 IDR/P-frame verified",
                "$ orbis-desktop-helper --self-test-encode",
                "{\"ok\":true,\"codec\":\"h264\",\"width\":640,\"height\":360}",
            ]
            for (i, line) in termLines.enumerated() {
                let c: UIColor = line.hasPrefix("✓") ? UIColor(red: 0.30, green: 0.85, blue: 0.50, alpha: 1) : UIColor(white: 0.82, alpha: 1)
                NSString(string: line).draw(
                    at: CGPoint(x: termRect.minX + 16, y: termRect.minY + 16 + CGFloat(i * 28)),
                    withAttributes: [.font: UIFont.monospacedSystemFont(ofSize: 13, weight: .medium), .foregroundColor: c]
                )
            }

            let dockRect = CGRect(x: (size.width - 360) / 2, y: size.height - 56, width: 360, height: 44)
            UIColor(white: 1.0, alpha: 0.16).setFill()
            UIBezierPath(roundedRect: dockRect, cornerRadius: 14).fill()
            let dockColors: [UIColor] = [.systemBlue, .systemTeal, .systemIndigo, .systemOrange, .systemGreen, .systemPink, .systemPurple]
            for (i, col) in dockColors.enumerated() {
                col.setFill()
                UIBezierPath(roundedRect: CGRect(x: dockRect.minX + 18 + CGFloat(i * 48), y: dockRect.minY + 7, width: 30, height: 30), cornerRadius: 8).fill()
            }
        }
        return img.jpegData(compressionQuality: 0.88)
    }
}
#endif

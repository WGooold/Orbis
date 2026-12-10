import SwiftUI
import WebKit

/// A local math-bearing paragraph/cell. Prose elsewhere keeps native Text rendering.
struct MathFragment: View {
    let html: String
    let source: AttributedString
    var size: CGFloat = OrbisTextSize.body
    var bold = false
    var color: Color
    var alignment = "left"
    var clock = RevealClock(known: 0)
    var base = 0
    var now: TimeInterval = .greatestFiniteMagnitude
    @Environment(\.chatNativeCellGeometry) private var cellGeometry
    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var scheme
    @Environment(\.displayScale) private var displayScale
    @ScaledMetric(relativeTo: .body) private var scale: CGFloat = 1
    @State private var content: MathWebContent?
    @State private var revision = ""
    @State private var measured: MathFragmentMeasurement?
    @State private var renderedRevision: String?
    @State private var failed = false

    var body: some View {
        let settings = MathRenderSettings(html: html, size: size * scale, bold: bold,
            color: color.mathCSS, linkColor: OrbisPalette(scheme).accent.mathCSS, alignment: alignment)
        let hasMeasurement = measured?.settings == settings
        let rendered = content?.settings == settings && renderedRevision == content?.id && hasMeasurement && !failed
        MathFragmentLayout(settings: settings, displayScale: displayScale, measured: measured, failed: failed) {
            Text(source).reveal(clock, base: base, now: now).textSelection(.enabled)
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .topLeading)
                .clipped().opacity(rendered ? 0 : 1).accessibilityHidden(rendered)
            MathWebSurface(content: content?.settings == settings ? content : nil,
                resolvedHeight: hasMeasurement ? measured?.height : nil,
                clock: clock, base: base, now: now, length: String(source.characters).utf16.count,
                onSize: { id, webWidth, nativeWidth, value in
                    guard id == revision, content?.settings == settings,
                          webWidth.isFinite, webWidth > 0, nativeWidth.isFinite, nativeWidth > 0,
                          abs(webWidth - nativeWidth) <= 1.5,
                          value.isFinite, (1...32768).contains(value) else { return }
                    let webKey = MathFragmentMeasurementKey(settings: settings, width: webWidth, displayScale: displayScale)
                    let nativeKey = MathFragmentMeasurementKey(settings: settings, width: nativeWidth, displayScale: displayScale)
                    let previousHeight = MathFragmentLayout.resolvedHeight(
                        settings: settings, displayScale: displayScale, measured: measured, failed: failed, width: nativeWidth)
                    MathFragmentMeasurements.shared.insert(value, for: webKey)
                    if nativeKey != webKey {
                        MathFragmentMeasurements.shared.insert(value, for: nativeKey)
                    }
                    let next = MathFragmentMeasurement(settings: settings, nativeKey: nativeKey, webKey: webKey,
                                                       width: nativeWidth, height: value)
                    let changed = measured != next || renderedRevision != id
                    var transaction = Transaction(animation: nil)
                    transaction.disablesAnimations = true
                    withTransaction(transaction) {
                        measured = next
                        renderedRevision = id
                    }
                    if previousHeight != value {
                        let cell = cellGeometry
                        cell?.invalidateHostedContentSize()
                        DispatchQueue.main.async { cell?.invalidateHostedContentSize() }
                    }
                }, onFailure: {
                    guard !failed else { return }
                    var transaction = Transaction(animation: nil)
                    transaction.disablesAnimations = true
                    withTransaction(transaction) { failed = true }
                    let cell = cellGeometry
                    cell?.invalidateHostedContentSize()
                    DispatchQueue.main.async { cell?.invalidateHostedContentSize() }
                }, onLink: { target in
                    guard let url = URL(string: target), !["javascript", "data", "vbscript", "orbis-math"].contains(url.scheme?.lowercased() ?? "") else { return }
                    openURL(url)
                }).opacity(rendered ? 1 : 0).accessibilityHidden(!rendered)
        }.frame(maxWidth: .infinity, alignment: .leading)
            .task(id: settings) {
                let id = UUID().uuidString
                revision = id
                failed = false
                let next = await Task.detached(priority: .userInitiated) { settings.prepare(id: id) }.value
                guard !Task.isCancelled, revision == id else { return }
                content = next
            }
    }
}

private extension Color {
    var mathCSS: String {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        UIColor(self).getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        return String(format: "#%02x%02x%02x", Int(red * 255), Int(green * 255), Int(blue * 255))
    }
}

private struct MathFragmentMeasurement: Equatable {
    let settings: MathRenderSettings
    let nativeKey: MathFragmentMeasurementKey
    let webKey: MathFragmentMeasurementKey
    let width: CGFloat
    let height: CGFloat
}

/// Resolve width during sizing, before the first recycled frame. A geometry
/// callback would restore the height one layout late and move the reading anchor.
private struct MathFragmentLayout: Layout {
    let settings: MathRenderSettings
    let displayScale: CGFloat
    let measured: MathFragmentMeasurement?
    let failed: Bool

    static func resolvedHeight(settings: MathRenderSettings, displayScale: CGFloat,
                               measured: MathFragmentMeasurement?, failed: Bool, width: CGFloat) -> CGFloat? {
        guard !failed, width.isFinite, width > 0 else { return nil }
        let key = MathFragmentMeasurementKey(settings: settings, width: width, displayScale: displayScale)
        if let measured, measured.settings == settings,
           measured.nativeKey == key || measured.webKey == key || abs(measured.width - width) <= 1.5 {
            return measured.height
        }
        return MathFragmentMeasurements.shared.height(for: key)
    }

    private func height(width: CGFloat) -> CGFloat? {
        Self.resolvedHeight(settings: settings, displayScale: displayScale,
                            measured: measured, failed: failed, width: width)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? max(0, $0) : nil }
            ?? subviews[0].sizeThatFits(.unspecified).width
        return CGSize(width: width, height: height(width: width) ??
            subviews[0].sizeThatFits(.init(width: width, height: nil)).height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        // The fallback keeps its natural measurement on a miss. A cache hit reserves
        // the final height while WebKit starts, without flashing raw formula text.
        subviews[0].place(at: bounds.origin, proposal: .init(width: bounds.width,
            height: height(width: bounds.width) == nil ? bounds.height : 0))
        subviews[1].place(at: bounds.origin, proposal: .init(width: bounds.width, height: bounds.height))
    }
}

private extension MathRenderSettings {
    func prepare(id: String) -> MathWebContent? {
        let value: [String: Any] = ["revision": id, "html": html, "fontSize": size, "lineHeight": 1.5,
            "bold": bold, "color": color, "linkColor": linkColor, "align": alignment, "selectable": true]
        guard let data = try? JSONSerialization.data(withJSONObject: value),
              let json = String(data: data, encoding: .utf8) else { return nil }
        return MathWebContent(id: id, settings: self, script: "OrbisMathView.update(" + json + ")")
    }
}
private struct MathWebContent: Sendable { let id: String; let settings: MathRenderSettings; let script: String }

private final class MathWebView: WKWebView {
    var onLayoutSizeChange: ((CGSize) -> Void)?
    private var lastReportedSize: CGSize = .zero

    override var bounds: CGRect {
        didSet {
            if bounds.size != oldValue.size { syncViewportIfNeeded() }
        }
    }

    override var frame: CGRect {
        didSet {
            if frame.size != oldValue.size { syncViewportIfNeeded() }
        }
    }

    override func layoutSubviews() {
        if scrollView.frame != bounds { scrollView.frame = bounds }
        super.layoutSubviews()
        reportLayoutSizeIfNeeded()
    }

    private func syncViewportIfNeeded() {
        if scrollView.frame != bounds { scrollView.frame = bounds }
        setNeedsLayout()
        scrollView.setNeedsLayout()
        reportLayoutSizeIfNeeded()
    }

    private func reportLayoutSizeIfNeeded() {
        let size = bounds.size
        guard size.width.isFinite, size.height.isFinite, size != lastReportedSize else { return }
        lastReportedSize = size
        onLayoutSizeChange?(size)
    }
}

private struct MathWebSurface: UIViewRepresentable {
    let content: MathWebContent?
    let resolvedHeight: CGFloat?
    let clock: RevealClock
    let base: Int
    let now: TimeInterval
    let length: Int
    let onSize: (String, CGFloat, CGFloat, CGFloat) -> Void
    let onFailure: () -> Void
    let onLink: (String) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> MathWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = MathWebStore.data
        configuration.setURLSchemeHandler(MathAssetHandler(), forURLScheme: "orbis-math")
        configuration.userContentController.add(context.coordinator, name: "math")
        let view = MathWebView(frame: .zero, configuration: configuration)
        view.isOpaque = false; view.backgroundColor = .clear; view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false
        view.scrollView.contentInsetAdjustmentBehavior = .never
        view.navigationDelegate = context.coordinator
        context.coordinator.view = view
        view.onLayoutSizeChange = { [weak coordinator = context.coordinator] size in
            coordinator?.boundsDidChange(size)
        }
        view.load(URLRequest(url: URL(string: "orbis-math://bundle/index.html")!))
        return view
    }
    func updateUIView(_ view: MathWebView, context: Context) {
        context.coordinator.parent = self
        if view.scrollView.frame != view.bounds {
            view.scrollView.frame = view.bounds
            view.setNeedsLayout()
            view.scrollView.setNeedsLayout()
        }
        context.coordinator.send()
    }
    static func dismantleUIView(_ view: MathWebView, coordinator: Coordinator) {
        coordinator.stopped = true; coordinator.view = nil
        view.onLayoutSizeChange = nil
        view.stopLoading(); view.navigationDelegate = nil
        view.configuration.userContentController.removeScriptMessageHandler(forName: "math")
    }
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        var parent: MathWebSurface
        weak var view: MathWebView?
        var ready = false, stopped = false, failed = false
        var sent = ""
        var revealKey = ""
        var lastAcceptedNativeWidth: Double = 0
        var remeasureScheduled = false
        var remeasureRetries = 0
        init(_ parent: MathWebSurface) { self.parent = parent }
        func send() {
            guard ready, !stopped, !failed, let content = parent.content else { return }
            let key = "\(content.id):\(parent.base):\(parent.clock.known):\(parent.clock.settledBelow)"
            guard sent != content.id || revealKey != key else { return }
            let revisionChanged = sent != content.id
            var script = revisionChanged ? content.script + ";" : ""
            let from = max(0, parent.length - 128, parent.clock.settledBelow - parent.base)
            let known = max(0, min(parent.length, parent.clock.known - parent.base))
            let value: Any
            if parent.now == .greatestFiniteMagnitude || from >= parent.length { value = NSNull() }
            else {
                let delays: [Double] = (from..<max(from, known)).map { offset in
                    let global = offset + parent.base
                    guard let segment = parent.clock.segments.last(where: { $0.start <= global }) else { return -120 }
                    return (segment.startTime(global) - parent.now) * 1000
                }
                value = ["from": from, "known": known, "delays": delays]
            }
            guard let data = try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed),
                  let json = String(data: data, encoding: .utf8) else { return }
            script += "OrbisMathView.reveal(" + json + ")"
            sent = content.id; revealKey = key
            if revisionChanged {
                lastAcceptedNativeWidth = 0
                remeasureRetries = 0
            }
            view?.evaluateJavaScript(script) { [weak self] _, error in
                if error != nil { self?.fail() }
            }
        }
        func boundsDidChange(_ size: CGSize) {
            guard size.width > 0 else { return }
            if abs(Double(size.width) - lastAcceptedNativeWidth) > 0.5 {
                requestRemeasure(resetRetries: true)
            }
        }
        func requestRemeasure(resetRetries: Bool) {
            if resetRetries { remeasureRetries = 0 }
            guard ready, !stopped, !failed, !remeasureScheduled, remeasureRetries < 20 else { return }
            remeasureScheduled = true
            remeasureRetries += 1
            let delay: DispatchTimeInterval = resetRetries ? .milliseconds(8) : .milliseconds(16)
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self else { return }
                self.remeasureScheduled = false
                guard self.ready, !self.stopped, !self.failed,
                      let view = self.view, view.bounds.width > 0, !self.sent.isEmpty else { return }
                view.evaluateJavaScript("OrbisMathView.remeasure()", completionHandler: nil)
            }
        }
        func fail() {
            guard !stopped else { return }
            failed = true
            parent.onFailure()
        }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard !stopped, !failed, message.frameInfo.isMainFrame,
                  message.frameInfo.request.url?.scheme == "orbis-math",
                  let value = message.body as? [String: Any] else { return }
            switch value["type"] as? String {
            case "ready": ready = true; send()
            case "size":
                if let id = value["revision"] as? String, let height = value["height"] as? Double,
                   let width = value["width"] as? Double {
                    let nativeWidth = Double(view?.bounds.width ?? 0)
                    if nativeWidth > 0 && abs(width - nativeWidth) <= 1.5 {
                        remeasureRetries = 0
                        lastAcceptedNativeWidth = nativeWidth
                        parent.onSize(id, CGFloat(width), CGFloat(nativeWidth), CGFloat(height))
                    } else {
                        requestRemeasure(resetRetries: false)
                    }
                }
            case "link":
                if let link = value["value"] as? String, link.count <= 4096 { parent.onLink(link) }
            case "failure": fail()
            default: break
            }
        }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.request.url?.absoluteString == "orbis-math://bundle/index.html" && !ready ? .allow : .cancel)
        }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail() }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail() }
    }
}

private enum MathWebStore {
    // All fragments share one process/data store; no persistent cookies or web storage.
    static let data = WKWebsiteDataStore.nonPersistent()
}

private final class MathAssetHandler: NSObject, WKURLSchemeHandler {
    private let queue = DispatchQueue(label: "orbis.math.assets", qos: .userInitiated)
    private var active: Set<ObjectIdentifier> = []
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, url.host == "bundle", let root = MathResources.root else {
            task.didFailWithError(URLError(.fileDoesNotExist)); return
        }
        let path = String(url.path.dropFirst())
        let allowed = ["index.html", "view.js", "view.css", "katex.min.js", "katex.min.css"]
        guard allowed.contains(path) || path.range(of: #"^fonts/[A-Za-z0-9_-]+\.woff2$"#, options: .regularExpression) != nil else {
            task.didFailWithError(URLError(.noPermissionsToReadFile)); return
        }
        let id = ObjectIdentifier(task)
        active.insert(id)
        queue.async { [weak self] in
            let data = try? Data(contentsOf: root.appendingPathComponent(path))
            DispatchQueue.main.async {
                guard let self, self.active.remove(id) != nil else { return }
                guard let data else { task.didFailWithError(URLError(.fileDoesNotExist)); return }
                let mime = ["html": "text/html", "js": "application/javascript", "css": "text/css", "woff2": "font/woff2"][url.pathExtension] ?? "application/octet-stream"
                task.didReceive(URLResponse(url: url, mimeType: mime, expectedContentLength: data.count, textEncodingName: "utf-8"))
                task.didReceive(data); task.didFinish()
            }
        }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { active.remove(ObjectIdentifier(task)) }
}

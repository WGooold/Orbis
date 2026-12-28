import Foundation

enum RelayMessage: Sendable {
    case string(String), data(Data)

    init?(_ message: URLSessionWebSocketTask.Message) {
        switch message {
        case .string(let text): self = .string(text)
        case .data(let data): self = .data(data)
        @unknown default: return nil
        }
    }

    fileprivate var webSocketMessage: URLSessionWebSocketTask.Message {
        switch self {
        case .string(let text): return .string(text)
        case .data(let data): return .data(data)
        }
    }
}

/// One pre-auth WebSocket attempt.
@MainActor protocol RelaySocketConnection: AnyObject {
    var supportsHistoryStreams: Bool { get }
    var isProbingForeground: Bool { get }
    var onProbeVerified: (() -> Void)? { get set }
    func start()
    @discardableResult func send(_ message: RelayMessage, completionHandler: @escaping @Sendable (Error?) -> Void) -> Bool
    func receive(completionHandler: @escaping @Sendable (Result<RelayMessage, Error>) -> Void)
    func cancel()
    func cancelAndWait() async
    func setBusinessReady(_ ready: Bool)
    func probeLiveness(timeoutSeconds: Double)
}

extension RelaySocketConnection {
    var supportsHistoryStreams: Bool { false }
    var isProbingForeground: Bool { false }
    var onProbeVerified: (() -> Void)? {
        get { nil }
        set {}
    }
    func cancelAndWait() async { cancel() }
    func setBusinessReady(_ ready: Bool) {}
    func probeLiveness(timeoutSeconds: Double) {}
}

/// SDK-specific WS lifecycle stays inside the adapter, including close acknowledgement.
@MainActor protocol RelayWebSocket: AnyObject {
    var isProbingForeground: Bool { get }
    var onProbeVerified: (() -> Void)? { get set }
    func start()
    func send(_ message: RelayMessage, completionHandler: @escaping @Sendable (Error?) -> Void)
    func receive(completionHandler: @escaping @Sendable (Result<RelayMessage, Error>) -> Void)
    func cancel()
    func cancelAndWait() async
    func probeLiveness(timeoutSeconds: Double)
}

extension RelayWebSocket {
    var isProbingForeground: Bool { false }
    var onProbeVerified: (() -> Void)? {
        get { nil }
        set {}
    }
    func cancelAndWait() async { cancel() }
    func probeLiveness(timeoutSeconds: Double) {}
}

@MainActor private final class SystemRelayWebSocket: NSObject, RelayWebSocket, URLSessionWebSocketDelegate {
    private static let maxFrame = 2 * 1024 * 1024
    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private let onOpen: () -> Void
    private let onClose: (Error?) -> Void
    private var invalidated = false
    private var inboundEventSeq: UInt64 = 0
    private var probeBaselineSeq: UInt64 = 0
    private(set) var isProbingForeground = false
    var onProbeVerified: (() -> Void)?
    private var closeWaiters: [CheckedContinuation<Void, Never>] = []

    init(url: URL, configuration: URLSessionConfiguration, onOpen: @escaping () -> Void, onClose: @escaping (Error?) -> Void) {
        self.onOpen = onOpen; self.onClose = onClose
        super.init()
        let effectiveConfig = (configuration.copy() as? URLSessionConfiguration) ?? configuration
        if effectiveConfig.timeoutIntervalForRequest > 10 {
            effectiveConfig.timeoutIntervalForRequest = 10
        }
        let session = URLSession(configuration: effectiveConfig, delegate: self, delegateQueue: nil)
        self.session = session
        let task = session.webSocketTask(with: url)
        task.maximumMessageSize = Self.maxFrame
        self.task = task
    }

    func start() { task?.resume() }

    private func noteInboundVerified() {
        inboundEventSeq &+= 1
        if isProbingForeground && inboundEventSeq != probeBaselineSeq {
            isProbingForeground = false
            onProbeVerified?()
        }
    }

    func cancel() {
        isProbingForeground = false
        let old = task; task = nil
        old?.cancel(with: .goingAway, reason: nil)
        session?.invalidateAndCancel(); session = nil
    }

    func cancelAndWait() async {
        cancel()
        if !invalidated { await withCheckedContinuation { closeWaiters.append($0) } }
    }

    nonisolated func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
        Task { @MainActor in
            self.invalidated = true
            self.isProbingForeground = false
            let waiters = self.closeWaiters; self.closeWaiters = []
            waiters.forEach { $0.resume() }
        }
    }

    func send(_ message: RelayMessage, completionHandler: @escaping @Sendable (Error?) -> Void) {
        guard let task else { completionHandler(URLError(.notConnectedToInternet)); return }
        task.send(message.webSocketMessage, completionHandler: completionHandler)
    }

    func receive(completionHandler: @escaping @Sendable (Result<RelayMessage, Error>) -> Void) {
        guard let task else { completionHandler(.failure(URLError(.notConnectedToInternet))); return }
        task.receive { [weak self] result in
            if case .success = result {
                Task { @MainActor [weak self] in self?.noteInboundVerified() }
            }
            completionHandler(result.flatMap { message in
                guard let value = RelayMessage(message) else { return .failure(URLError(.cannotParseResponse)) }
                return .success(value)
            })
        }
    }

    func probeLiveness(timeoutSeconds: Double) {
        guard let probedTask = task, !invalidated else { return }
        let seqBefore = inboundEventSeq
        probeBaselineSeq = seqBefore
        isProbingForeground = true
        probedTask.sendPing { [weak self, weak probedTask] error in
            Task { @MainActor in
                guard let self, let probedTask, self.task === probedTask, !self.invalidated else { return }
                if let error {
                    self.isProbingForeground = false
                    self.onClose(error)
                } else {
                    self.noteInboundVerified()
                }
            }
        }
        Task { @MainActor [weak self, weak probedTask] in
            let ns = UInt64(max(0.15, timeoutSeconds) * 1_000_000_000)
            do { try await Task.sleep(nanoseconds: ns) } catch { return }
            guard let self, let probedTask, self.task === probedTask, !self.invalidated else { return }
            if self.inboundEventSeq == seqBefore {
                self.isProbingForeground = false
                self.onClose(URLError(.timedOut))
            }
        }
    }

    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        Task { @MainActor in
            if self.task === webSocketTask {
                self.noteInboundVerified()
                self.onOpen()
            }
        }
    }

    nonisolated func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        Task { @MainActor in
            if self.task === webSocketTask {
                self.isProbingForeground = false
                self.onClose(nil)
            }
        }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        Task { @MainActor in
            if self.task === task {
                self.isProbingForeground = false
                self.onClose(error)
            }
        }
    }
}

/// WebSocket-only Relay connection owner.
@MainActor
final class RelaySocket: RelaySocketConnection {
    typealias WebSocketFactory = (URL, URLSessionConfiguration, @escaping () -> Void, @escaping (Error?) -> Void) -> any RelayWebSocket
    private let url: URL
    private let onOpen: (any RelaySocketConnection) -> Void
    private let onClose: (any RelaySocketConnection, Error?) -> Void
    private let configuration: URLSessionConfiguration
    private let makeWebSocket: WebSocketFactory
    private var ws: (any RelayWebSocket)?
    private var stopped = false
    private var opened = false
    var isProbingForeground: Bool {
        !stopped && (ws?.isProbingForeground ?? false)
    }
    var onProbeVerified: (() -> Void)? {
        didSet {
            ws?.onProbeVerified = onProbeVerified
        }
    }

    init(url: URL, configuration: URLSessionConfiguration = .default,
         makeWebSocket: WebSocketFactory? = nil,
         onOpen: @escaping (any RelaySocketConnection) -> Void,
         onClose: @escaping (any RelaySocketConnection, Error?) -> Void) {
        self.url = url
        self.configuration = configuration
        self.makeWebSocket = makeWebSocket ?? { SystemRelayWebSocket(url: $0, configuration: $1, onOpen: $2, onClose: $3) }
        self.onOpen = onOpen
        self.onClose = onClose
    }

    func start() {
        guard !stopped, ws == nil else { return }
        let socket = makeWebSocket(url, configuration, { [weak self] in
            guard let self, !self.stopped, !self.opened else { return }
            self.opened = true
            self.onOpen(self)
        }, { [weak self] error in
            guard let self, !self.stopped else { return }
            self.stopped = true
            let old = self.ws; self.ws = nil
            old?.cancel()
            self.onClose(self, error)
        })
        socket.onProbeVerified = onProbeVerified
        ws = socket
        socket.start()
    }

    @discardableResult func send(_ message: RelayMessage, completionHandler: @escaping @Sendable (Error?) -> Void) -> Bool {
        guard !stopped, let ws else {
            completionHandler(URLError(.notConnectedToInternet))
            return false
        }
        ws.send(message, completionHandler: completionHandler)
        return true
    }

    func receive(completionHandler: @escaping @Sendable (Result<RelayMessage, Error>) -> Void) {
        guard !stopped, let ws else {
            completionHandler(.failure(URLError(.notConnectedToInternet)))
            return
        }
        ws.receive(completionHandler: completionHandler)
    }

    func cancel() {
        stopped = true
        let old = ws; ws = nil
        old?.cancel()
    }

    func cancelAndWait() async {
        stopped = true
        let old = ws; ws = nil
        await old?.cancelAndWait()
    }

    func probeLiveness(timeoutSeconds: Double) {
        guard !stopped else { return }
        ws?.probeLiveness(timeoutSeconds: timeoutSeconds)
    }
}

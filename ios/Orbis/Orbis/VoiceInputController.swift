import Foundation

/// IOS-VOICE-01: each recognition update is a replacement of the current utterance,
/// not an addition to it. Empty late results must not erase the last usable text.
struct VoiceDictationDraft: Equatable {
    let original: String
    private(set) var transcript = ""

    var text: String { replacingTranscript(with: transcript) }

    mutating func update(_ candidate: String) {
        let text = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { transcript = text }
    }

    func replacingTranscript(with text: String) -> String {
        guard !text.isEmpty else { return original }
        let separator = original.isEmpty || original.hasSuffix("\n") ? "" : "\n"
        return original + separator + text
    }
}

// MARK: - RD-VOICE-01: Remote Desktop 1st-Level Voice Input Model

enum RemoteDesktopVoiceAnchor: String, Equatable {
    case rightEdge
    case leftEdge
    case bottomDock
    case topHud
}

enum RemoteDesktopVoiceCommitIntent: String, Equatable {
    case inject
    case injectAndEnter
    case stageInQuickText
    case cancel
}

enum RemoteDesktopVoiceCaptureMode: String, Equatable {
    case hold
    case handsFree
}

func resolveRemoteDesktopVoiceHoldIntent(
    dx: Double,
    dy: Double,
    anchor: RemoteDesktopVoiceAnchor,
    threshold: Double = 36.0
) -> RemoteDesktopVoiceCommitIntent {
    let dist = hypot(dx, dy)
    guard dist >= threshold else { return .inject }
    let absX = abs(dx)
    let absY = abs(dy)

    switch anchor {
    case .rightEdge:
        if dy <= -threshold && absY >= absX * 0.75 { return .injectAndEnter }
        if dx <= -threshold && absX > absY * 0.75 { return .stageInQuickText }
        if dy >= threshold && absY >= absX * 0.75 { return .cancel }
        return .inject
    case .leftEdge:
        if dy <= -threshold && absY >= absX * 0.75 { return .injectAndEnter }
        if dx >= threshold && absX > absY * 0.75 { return .stageInQuickText }
        if dy >= threshold && absY >= absX * 0.75 { return .cancel }
        return .inject
    case .bottomDock:
        if dy <= -threshold && absY >= absX * 0.75 { return .injectAndEnter }
        if dx <= -threshold && absX > absY * 0.75 { return .stageInQuickText }
        if (dy >= threshold && absY >= absX * 0.75) || (dx >= threshold * 1.15 && absX > absY * 0.75) {
            return .cancel
        }
        return .inject
    case .topHud:
        if dx >= threshold && absX >= absY * 0.75 { return .injectAndEnter }
        if dx <= -threshold && absX >= absY * 0.75 { return .stageInQuickText }
        if dy >= threshold && absY > absX * 0.75 { return .cancel }
        return .inject
    }
}

private func isAsciiWordBoundaryScalar(_ scalar: UnicodeScalar) -> Bool {
    let v = scalar.value
    return (v >= 0x30 && v <= 0x39)
        || (v >= 0x41 && v <= 0x5A)
        || (v >= 0x61 && v <= 0x7A)
        || v == 0x2E || v == 0x2C || v == 0x3A || v == 0x3B || v == 0x29 || v == 0x5D
}

private func isAsciiWordStartScalar(_ scalar: UnicodeScalar) -> Bool {
    let v = scalar.value
    return (v >= 0x30 && v <= 0x39)
        || (v >= 0x41 && v <= 0x5A)
        || (v >= 0x61 && v <= 0x7A)
}

func joinRemoteDesktopVoiceSegments(_ segments: [String]) -> String {
    var output = ""
    for raw in segments {
        let piece = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !piece.isEmpty else { continue }
        if output.isEmpty {
            output = piece
            continue
        }
        if let prev = output.unicodeScalars.last,
           let next = piece.unicodeScalars.first,
           isAsciiWordBoundaryScalar(prev) && isAsciiWordStartScalar(next) {
            output += " " + piece
        } else {
            output += piece
        }
    }
    return output
}

func dropLastRemoteDesktopGrapheme(_ text: String) -> String {
    let normalized = text
        .replacingOccurrences(of: "\r\n", with: "\n")
        .replacingOccurrences(of: "\r", with: "\n")
    guard !normalized.isEmpty else { return "" }
    return String(normalized.dropLast())
}

/// Two-stage progressive key-repeat cadence for Remote Desktop zero-keyboard editing:
/// - 0ms: 300ms initial dead-zone guard against accidental edge brushes
/// - <1300ms: 95ms single-character cadence trackable across network frame latency
/// - >=1300ms: 40ms accelerated sweep stopping immediately on finger release
func remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: Int) -> Int {
    if holdElapsedMs <= 0 {
        return 300
    } else if holdElapsedMs < 1300 {
        return 95
    } else {
        return 40
    }
}

struct RemoteDesktopVoiceBackspaceOutcome: Equatable {
    let deleted: Bool
    let consumedActivePartial: Bool
}

struct RemoteDesktopVoiceSegmentAccumulator: Equatable {
    private(set) var committedSegments: [String] = []
    private(set) var livePartial: String = ""

    var combinedTranscript: String {
        var parts = committedSegments
        if !livePartial.isEmpty {
            parts.append(livePartial)
        }
        return joinRemoteDesktopVoiceSegments(parts)
    }

    var cleanedTranscript: String {
        let raw = combinedTranscript
        guard !raw.isEmpty else { return "" }
        return VoiceTextCleanupRules.clean(raw)
    }

    mutating func updatePartial(_ candidate: String) {
        let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            livePartial = trimmed
        }
    }

    @discardableResult
    mutating func commitSegment(_ finalCandidate: String? = nil) -> Bool {
        let candidate = finalCandidate?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let resolved = candidate.isEmpty ? livePartial : candidate
        livePartial = ""
        guard !resolved.isEmpty else { return false }
        committedSegments.append(resolved)
        return true
    }

    mutating func deleteLastGrapheme() -> RemoteDesktopVoiceBackspaceOutcome {
        let hadActivePartial = !livePartial.isEmpty
        let current = cleanedTranscript
        guard !current.isEmpty else {
            reset()
            return RemoteDesktopVoiceBackspaceOutcome(deleted: false, consumedActivePartial: false)
        }
        let remaining = dropLastRemoteDesktopGrapheme(current)
        reset()
        if !remaining.isEmpty {
            committedSegments.append(remaining)
        }
        return RemoteDesktopVoiceBackspaceOutcome(deleted: true, consumedActivePartial: hadActivePartial)
    }

    mutating func reset() {
        committedSegments.removeAll()
        livePartial = ""
    }
}

struct RemoteDesktopVoiceUndoReceipt: Equatable {
    let text: String
    let backspaceCount: Int
    let enterAppended: Bool

    var canBackspaceUndo: Bool {
        !enterAppended && backspaceCount > 0
    }

    var canAppendEnter: Bool {
        !enterAppended
    }

    var canCopyText: Bool {
        !text.isEmpty
    }

    func applyingManualBackspace() -> RemoteDesktopVoiceUndoReceipt {
        guard !enterAppended, backspaceCount > 0 else { return self }
        let trimmed = dropLastRemoteDesktopGrapheme(text)
        return RemoteDesktopVoiceUndoReceipt(
            text: trimmed,
            backspaceCount: max(0, backspaceCount - 1),
            enterAppended: enterAppended
        )
    }

    static func make(injectedText: String, enterAppended: Bool) -> RemoteDesktopVoiceUndoReceipt? {
        let normalized = injectedText
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        guard !normalized.isEmpty else { return nil }
        return RemoteDesktopVoiceUndoReceipt(
            text: normalized,
            backspaceCount: normalized.count,
            enterAppended: enterAppended
        )
    }
}

#if os(iOS)
import AVFoundation
import Observation
import Speech

@MainActor
@Observable
final class VoiceInputController {
    private(set) var isListening = false
    private(set) var isFinishing = false
    private(set) var draft: VoiceDictationDraft?
    private(set) var draftRevision = 0
    private(set) var errorMessage: String?
    var isActive: Bool { draft != nil }

    private var recognitionID: UUID?
    private var authorizationTask: Task<Void, Never>?
    private var finishTimeout: Task<Void, Never>?
    private var audioSessionActive = false
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var onComplete: ((VoiceDictationDraft) -> Void)?

    func start(draft original: String, onComplete: @escaping (VoiceDictationDraft) -> Void) {
        guard !isActive else { return }
        let id = UUID()
        recognitionID = id
        draft = VoiceDictationDraft(original: original)
        errorMessage = nil
        self.onComplete = onComplete

        authorizationTask = Task { [weak self] in
            guard let self else { return }
            let speechStatus = await Self.requestSpeechAuthorization()
            guard !Task.isCancelled else { return }
            guard speechStatus == .authorized else {
                self.fail(speechStatus == .denied || speechStatus == .restricted
                          ? "请在系统设置中允许麦克风和语音识别"
                          : "语音识别暂不可用")
                return
            }

            let microphoneGranted = await Self.requestMicrophonePermission()
            guard !Task.isCancelled else { return }
            guard microphoneGranted else {
                self.fail("请在系统设置中允许麦克风和语音识别")
                return
            }

            do {
                try self.beginRecognition(id: id)
            } catch {
                self.fail("语音输入失败，请重试")
            }
        }
    }

    @discardableResult
    func stop() -> VoiceDictationDraft? {
        guard isListening, let id = recognitionID else { return nil }
        isListening = false
        isFinishing = true
        stopCapture()
        recognitionRequest?.endAudio()
        // Give Speech a brief chance to deliver its final revision. Some sessions
        // never send a terminal callback; keep the last usable text in that case.
        finishTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(1)) } catch { return }
            guard let self, self.recognitionID == id else { return }
            self.completeRecognition(failed: false)
        }
        return draft
    }

    func cancel() {
        recognitionID = nil
        onComplete = nil
        authorizationTask?.cancel()
        authorizationTask = nil
        finishTimeout?.cancel()
        finishTimeout = nil
        stopCapture()
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        recognizer = nil
        if draft?.transcript.isEmpty == false { draftRevision &+= 1 }
        draft = nil
        isListening = false
        isFinishing = false
        if audioSessionActive {
            audioSessionActive = false
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        }
    }

    private func stopCapture() {
        guard let engine = audioEngine else { return }
        audioEngine = nil
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
    }

    private func beginRecognition(id: UUID) throws {
        guard let recognizer = SFSpeechRecognizer(locale: Locale.current), recognizer.isAvailable else {
            fail("此设备暂不支持语音识别")
            return
        }
        self.recognizer = recognizer

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        // Prefer private, local processing whenever this locale supports it. The system may
        // otherwise use Apple's speech-recognition service; Info.plist explains this to users.
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        recognitionRequest = request

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
        try session.setActive(true)
        audioSessionActive = true

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { throw VoiceInputFailure.noInput }
        input.installTap(onBus: 0, bufferSize: 1_024, format: format) { buffer, _ in
            request.append(buffer)
        }
        engine.prepare()
        audioEngine = engine
        try engine.start()
        isListening = true

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal == true
            let failed = error != nil
            Task { @MainActor [weak self] in
                guard let self, self.recognitionID == id, var updated = self.draft else { return }
                if let text {
                    updated.update(text)
                    if updated != self.draft {
                        self.draft = updated
                        self.draftRevision &+= 1
                    }
                }
                if isFinal || failed { self.completeRecognition(failed: failed) }
            }
        }
    }

    private func completeRecognition(failed: Bool) {
        let completed = draft
        let callback = onComplete
        cancel()
        if let completed, !completed.transcript.isEmpty {
            callback?(completed)
        } else if failed {
            errorMessage = "未听清，请再试一次"
        }
    }

    private func fail(_ message: String) {
        cancel()
        errorMessage = message
    }

    fileprivate static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
    }

    fileprivate static func requestMicrophonePermission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }
}

/// Dedicated Remote Desktop voice controller supporting zero-keyboard Hold-to-Talk + Slide-Intent
/// and Hands-Free continuous dictation while preserving `.playAndRecord` compatibility with
/// Remote Desktop audio playback.
@MainActor
@Observable
final class RemoteDesktopVoiceController {
    private(set) var isListening = false
    private(set) var isFinishing = false
    private(set) var captureMode: RemoteDesktopVoiceCaptureMode = .hold
    private(set) var holdIntent: RemoteDesktopVoiceCommitIntent = .inject
    private(set) var accumulator = RemoteDesktopVoiceSegmentAccumulator()
    private(set) var errorMessage: String?

    var isActive: Bool { sessionID != nil }
    var liveDisplayText: String { accumulator.cleanedTranscript }

    private final class AudioRequestBox: @unchecked Sendable {
        private let lock = NSLock()
        private var current: SFSpeechAudioBufferRecognitionRequest?

        func set(_ next: SFSpeechAudioBufferRecognitionRequest?) {
            lock.lock()
            current = next
            lock.unlock()
        }

        func append(_ buffer: AVAudioPCMBuffer) {
            lock.lock()
            let target = current
            lock.unlock()
            target?.append(buffer)
        }
    }

    private var sessionID: UUID?
    private var segmentToken = UUID()
    private var pendingCommitIntent: RemoteDesktopVoiceCommitIntent = .inject
    private var authorizationTask: Task<Void, Never>?
    private var finishTimeout: Task<Void, Never>?
    private var audioEngine: AVAudioEngine?
    private let requestBox = AudioRequestBox()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var duckingArmed = false
    private var onCommit: ((String, RemoteDesktopVoiceCommitIntent) -> Void)?
    private var onAudioDuckingChanged: ((Bool) -> Void)?

    static var hasImmediatePermissions: Bool {
        SFSpeechRecognizer.authorizationStatus() == .authorized
            && AVAudioApplication.shared.recordPermission == .granted
    }

    func start(
        mode: RemoteDesktopVoiceCaptureMode,
        onAudioDuckingChanged: @escaping (Bool) -> Void,
        onCommit: @escaping (String, RemoteDesktopVoiceCommitIntent) -> Void
    ) {
        guard !isActive else { return }
        let id = UUID()
        sessionID = id
        captureMode = mode
        holdIntent = .inject
        pendingCommitIntent = .inject
        accumulator.reset()
        errorMessage = nil
        self.onCommit = onCommit
        self.onAudioDuckingChanged = onAudioDuckingChanged

        authorizationTask = Task { [weak self] in
            guard let self, self.sessionID == id else { return }
            let speechStatus = await VoiceInputController.requestSpeechAuthorization()
            guard !Task.isCancelled, self.sessionID == id else { return }
            guard speechStatus == .authorized else {
                self.fail(speechStatus == .denied || speechStatus == .restricted
                          ? "请在系统设置中允许麦克风和语音识别"
                          : "语音识别暂不可用")
                return
            }

            let micGranted = await VoiceInputController.requestMicrophonePermission()
            guard !Task.isCancelled, self.sessionID == id else { return }
            guard micGranted else {
                self.fail("请在系统设置中允许麦克风和语音识别")
                return
            }

            do {
                try self.beginCapture(id: id)
            } catch {
                self.fail("语音输入失败，请重试")
            }
        }
    }

    func promoteToHandsFree() {
        guard isActive, !isFinishing else { return }
        captureMode = .handsFree
        holdIntent = .inject
    }

    @discardableResult
    func backspaceLiveTranscript() -> Bool {
        guard isActive, !isFinishing else { return false }
        let outcome = accumulator.deleteLastGrapheme()
        if outcome.deleted && outcome.consumedActivePartial,
           isListening,
           let id = sessionID,
           let activeRecognizer = recognizer,
           activeRecognizer.isAvailable {
            startRecognitionSegment(sessionId: id, recognizer: activeRecognizer)
        }
        return outcome.deleted
    }

    @discardableResult
    func updateHoldDrag(dx: CGFloat, dy: CGFloat, anchor: RemoteDesktopVoiceAnchor) -> Bool {
        guard isActive, captureMode == .hold, !isFinishing else { return false }
        let resolved = resolveRemoteDesktopVoiceHoldIntent(dx: Double(dx), dy: Double(dy), anchor: anchor)
        if resolved != holdIntent {
            holdIntent = resolved
            return true
        }
        return false
    }

    func finish(intent: RemoteDesktopVoiceCommitIntent) {
        guard let id = sessionID else { return }
        if intent == .cancel {
            cancel()
            return
        }
        guard !isFinishing else { return }
        pendingCommitIntent = intent
        if !isListening {
            // Permission or engine start had not completed yet before release.
            let existing = accumulator.cleanedTranscript
            let callback = onCommit
            cancel()
            if !existing.isEmpty {
                callback?(existing, intent)
            }
            return
        }
        isListening = false
        isFinishing = true
        stopAudioEngine()
        recognitionRequest?.endAudio()
        finishTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(750)) } catch { return }
            guard let self, self.sessionID == id else { return }
            self.completeSession(failed: false)
        }
    }

    func cancel() {
        sessionID = nil
        onCommit = nil
        authorizationTask?.cancel()
        authorizationTask = nil
        finishTimeout?.cancel()
        finishTimeout = nil
        stopAudioEngine()
        requestBox.set(nil)
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        recognizer = nil
        accumulator.reset()
        isListening = false
        isFinishing = false
        holdIntent = .inject
        setDucking(false)
        onAudioDuckingChanged = nil
    }

    func clearError() {
        errorMessage = nil
    }

    private func setDucking(_ active: Bool) {
        guard duckingArmed != active else { return }
        duckingArmed = active
        onAudioDuckingChanged?(active)
    }

    private func stopAudioEngine() {
        requestBox.set(nil)
        guard let engine = audioEngine else { return }
        audioEngine = nil
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
    }

    private func beginCapture(id: UUID) throws {
        guard let recognizer = SFSpeechRecognizer(locale: Locale.current), recognizer.isAvailable else {
            fail("此设备暂不支持语音识别")
            return
        }
        self.recognizer = recognizer
        setDucking(true)

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord,
            mode: .measurement,
            options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, .duckOthers]
        )
        try session.setActive(true)

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { throw VoiceInputFailure.noInput }
        let box = requestBox
        input.installTap(onBus: 0, bufferSize: 1_024, format: format) { buffer, _ in
            box.append(buffer)
        }
        engine.prepare()
        audioEngine = engine
        try engine.start()
        isListening = true
        startRecognitionSegment(sessionId: id, recognizer: recognizer)
    }

    private func startRecognitionSegment(sessionId: UUID, recognizer: SFSpeechRecognizer) {
        let segId = UUID()
        segmentToken = segId
        recognitionTask?.cancel()

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        recognitionRequest = request
        requestBox.set(request)

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal == true
            let failed = error != nil
            Task { @MainActor [weak self] in
                guard let self, self.sessionID == sessionId, self.segmentToken == segId else { return }
                if let text {
                    self.accumulator.updatePartial(text)
                }
                if self.isFinishing {
                    if isFinal || failed {
                        self.completeSession(failed: failed)
                    }
                    return
                }
                if isFinal {
                    _ = self.accumulator.commitSegment(text)
                    if self.isListening, let activeRecognizer = self.recognizer, activeRecognizer.isAvailable {
                        self.startRecognitionSegment(sessionId: sessionId, recognizer: activeRecognizer)
                    } else {
                        self.completeSession(failed: false)
                    }
                } else if failed {
                    let hadSegment = self.accumulator.commitSegment(text)
                    if hadSegment, self.isListening, let activeRecognizer = self.recognizer, activeRecognizer.isAvailable {
                        self.startRecognitionSegment(sessionId: sessionId, recognizer: activeRecognizer)
                    } else {
                        self.completeSession(failed: true)
                    }
                }
            }
        }
    }

    private func completeSession(failed: Bool) {
        _ = accumulator.commitSegment()
        let cleaned = accumulator.cleanedTranscript
        let intent = pendingCommitIntent
        let callback = onCommit
        let showMissedSpeech = failed || captureMode == .handsFree
        cancel()
        if !cleaned.isEmpty && intent != .cancel {
            callback?(cleaned, intent)
        } else if showMissedSpeech {
            errorMessage = "未听清，请再试一次"
        }
    }

    private func fail(_ message: String) {
        cancel()
        errorMessage = message
    }
}

private enum VoiceInputFailure: Error {
    case noInput
}
#endif

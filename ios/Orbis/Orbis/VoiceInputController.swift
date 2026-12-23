import Foundation

/// IOS-VOICE-01 / ADR-0124: each recognition update replaces the current utterance at its anchored
/// insertion point. Empty late results never erase the last usable text. When `cursorUTF16` is supplied
/// by the live editor, speech splices inline with smart CJK/ASCII word-boundary spacing instead of forcing `\n`.
struct VoiceDictationDraft: Equatable {
    let original: String
    let cursorUTF16: Int?
    private(set) var transcript = ""

    init(original: String, cursorUTF16: Int? = nil) {
        self.original = original
        if let cursorUTF16 {
            self.cursorUTF16 = min(max(0, cursorUTF16), original.utf16.count)
        } else {
            self.cursorUTF16 = nil
        }
    }

    var text: String { replacingTranscript(with: transcript) }

    var cursorAfterTranscript: Int {
        cursorAfterTranscript(for: transcript)
    }

    mutating func update(_ candidate: String) {
        let text = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { transcript = text }
    }

    func replacingTranscript(with text: String) -> String {
        splice(with: text).combined
    }

    func cursorAfterTranscript(for text: String) -> Int {
        splice(with: text).cursorUTF16
    }

    private func splice(with text: String) -> (combined: String, cursorUTF16: Int) {
        let piece = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !piece.isEmpty else {
            return (original, cursorUTF16 ?? original.utf16.count)
        }
        guard let anchor = cursorUTF16 else {
            let separator = original.isEmpty || original.hasSuffix("\n") ? "" : "\n"
            let out = original + separator + piece
            return (out, out.utf16.count)
        }

        let utf16 = original.utf16
        let clamped = min(max(0, anchor), utf16.count)
        let splitIdx = utf16.index(utf16.startIndex, offsetBy: clamped)
        let prefix = String(utf16[..<splitIdx]) ?? ""
        let suffix = String(utf16[splitIdx...]) ?? ""

        let leadSpace: String = {
            guard let prev = prefix.unicodeScalars.last,
                  let first = piece.unicodeScalars.first,
                  !CharacterSet.whitespacesAndNewlines.contains(prev),
                  isAsciiWordBoundaryScalar(prev) && isAsciiWordStartScalar(first) else {
                return ""
            }
            return " "
        }()

        let trailSpace: String = {
            guard let last = piece.unicodeScalars.last,
                  let next = suffix.unicodeScalars.first,
                  !CharacterSet.whitespacesAndNewlines.contains(next),
                  isAsciiWordBoundaryScalar(last) && isAsciiWordStartScalar(next) else {
                return ""
            }
            return " "
        }()

        let headAndPiece = prefix + leadSpace + piece
        return (headAndPiece + trailSpace + suffix, headAndPiece.utf16.count)
    }
}

/// Maps raw microphone dBFS (roughly -52..-10 dBFS) to a normalized [0, 1] visual meter level.
func normalizeVoiceRmsLevel(dBFS: Float) -> Float {
    guard dBFS.isFinite else { return 0 }
    let floorDb: Float = -52
    let ceilDb: Float = -11
    let clamped = min(max(dBFS, floorDb), ceilDb)
    return (clamped - floorDb) / (ceilDb - floorDb)
}

/// Asymmetric attack/release smoothing so voice bars react crisply on speech onset and settle smoothly.
func smoothVoiceAudioLevel(previous: Float, target: Float) -> Float {
    let clampedTarget = min(max(target, 0), 1)
    let alpha: Float = clampedTarget > previous ? 0.52 : 0.24
    return previous + (clampedTarget - previous) * alpha
}

enum OrbisVoiceLanguage: String, Equatable, CaseIterable {
    case chinese = "zh-CN"
    case english = "en-US"
    case system = "system"

    private static let storageKey = "orbis.voice.language.v1"

    var badge: String {
        switch self {
        case .chinese: return "中"
        case .english: return "EN"
        case .system: return "Auto"
        }
    }

    var accessibilityKey: String {
        switch self {
        case .chinese: return "识别语言：中文"
        case .english: return "识别语言：英语"
        case .system: return "识别语言：跟随系统"
        }
    }

    func next() -> OrbisVoiceLanguage {
        switch self {
        case .chinese: return .english
        case .english: return .system
        case .system: return .chinese
        }
    }

    func resolvedLocaleTag(systemTag: String = Locale.current.identifier) -> String {
        switch self {
        case .chinese:
            return "zh-CN"
        case .english:
            return "en-US"
        case .system:
            let normalized = systemTag
                .replacingOccurrences(of: "_", with: "-")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return normalized.isEmpty ? "zh-CN" : normalized
        }
    }

    static func fromStorageId(_ raw: String?) -> OrbisVoiceLanguage {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines) {
        case OrbisVoiceLanguage.english.rawValue:
            return .english
        case OrbisVoiceLanguage.system.rawValue:
            return .system
        default:
            return .chinese
        }
    }

    static func load(defaults: UserDefaults = .standard) -> OrbisVoiceLanguage {
        fromStorageId(defaults.string(forKey: storageKey))
    }

    static func save(_ language: OrbisVoiceLanguage, defaults: UserDefaults = .standard) {
        defaults.set(language.rawValue, forKey: storageKey)
    }
}

private let defaultDeveloperVoiceHints: [String] = [
    "Orbis",
    "OrbisHost",
    "agyDesktop",
    "Gemini Web",
    "geminiWeb",
    "Chrome",
    "Codex",
    "Claude",
    "git",
    "commit",
    "branch",
    "worktree",
    "merge",
    "rebase",
    "pull request",
    "TypeScript",
    "JavaScript",
    "Swift",
    "Kotlin",
    "Python",
    "Rust",
    "Docker",
    "SSH",
    "localhost",
    "README.md",
    "package.json",
    "Cargo.toml",
    "gradle",
    "xcodebuild",
    "npm",
    "pnpm",
]

func buildOrbisVoiceContextualStrings(
    extraHints: [String] = [],
    maxCount: Int = 80
) -> [String] {
    guard maxCount > 0 else { return [] }
    var result: [String] = []
    var seen = Set<String>()

    func addToken(_ raw: String) {
        guard result.count < maxCount else { return }
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasPrefix("/") {
            cleaned.removeFirst()
        }
        guard cleaned.count >= 2, cleaned.count <= 48 else { return }
        if seen.insert(cleaned).inserted {
            result.append(cleaned)
        }
    }

    for hint in extraHints {
        let trimmed = hint.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { continue }
        if !trimmed.contains("/") && !trimmed.contains("\\") {
            addToken(trimmed)
        } else {
            let parts = trimmed
                .split(whereSeparator: { $0 == "/" || $0 == "\\" })
                .map(String.init)
                .filter { !$0.isEmpty }
            for suffixPart in parts.suffix(2) {
                addToken(suffixPart)
            }
        }
    }

    for term in defaultDeveloperVoiceHints {
        addToken(term)
    }
    return result
}

// MARK: - RD-VOICE-01 & VOICE-V2: Shared Dual-Mode Gesture & Segment Model

let remoteDesktopVoiceTapMaxMs: Int = 340
let remoteDesktopVoiceTapMaxDistPt: Double = 24.0
let remoteDesktopVoiceCancelThresholdPt: Double = 64.0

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

enum ChatVoiceHoldAction: String, Equatable {
    case dropToDraft
    case cancel
    case sendDirect
}

func resolveChatVoiceHoldAction(
    dx: Double,
    dy: Double,
    fromFullWidthBar: Bool = true,
    allowDirectSend: Bool = true
) -> ChatVoiceHoldAction {
    if dx <= -46 || (dy <= -58 && dx <= (fromFullWidthBar ? -14 : -28)) {
        return .cancel
    }
    if allowDirectSend {
        if fromFullWidthBar {
            if dx >= 46 || (dy <= -58 && dx >= 18) {
                return .sendDirect
            }
        } else {
            if dx >= 38 || (dy <= -50 && dx > -24) {
                return .sendDirect
            }
        }
    }
    return .dropToDraft
}

func shouldPromoteRemoteDesktopVoiceTapToHandsFree(
    elapsedMs: Int,
    maxDistPt: Double
) -> Bool {
    elapsedMs <= remoteDesktopVoiceTapMaxMs && maxDistPt < remoteDesktopVoiceTapMaxDistPt
}

func resolveRemoteDesktopVoiceHoldIntent(
    dx: Double,
    dy: Double,
    anchor: RemoteDesktopVoiceAnchor,
    threshold: Double = remoteDesktopVoiceCancelThresholdPt
) -> RemoteDesktopVoiceCommitIntent {
    let _ = anchor
    let dist = hypot(dx, dy)
    return dist >= threshold ? .cancel : .inject
}

func resolveRemoteDesktopHoldBarIntent(
    dx: Double,
    dy: Double,
    dockSide: Int = 1
) -> RemoteDesktopVoiceCommitIntent {
    let inwardDx = dockSide >= 0 ? -dx : dx
    if inwardDx >= 46.0 || dy >= 52.0 {
        return .cancel
    }
    if dy <= -42.0 || inwardDx <= -46.0 {
        return .injectAndEnter
    }
    return .inject
}

fileprivate func isAsciiWordBoundaryScalar(_ scalar: UnicodeScalar) -> Bool {
    let v = scalar.value
    return (v >= 0x30 && v <= 0x39)
        || (v >= 0x41 && v <= 0x5A)
        || (v >= 0x61 && v <= 0x7A)
        || v == 0x2E || v == 0x2C || v == 0x3A || v == 0x3B || v == 0x29 || v == 0x5D
}

fileprivate func isAsciiWordStartScalar(_ scalar: UnicodeScalar) -> Bool {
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

/// Thread-safe audio tap relay that feeds Apple's Speech request while measuring RMS audio level
/// and optionally downsampling 16kHz Int16 mono PCM in-memory for optional Cloud Voice BYOK.
private final class OrbisSpeechTapBox: @unchecked Sendable {
    private let lock = NSLock()
    private var current: SFSpeechAudioBufferRecognitionRequest?
    private var recordPCM16 = false
    private var pcm16Samples: [Int16] = []
    private var resamplePhase: Double = 0
    private var lastMeterDispatchTime: CFAbsoluteTime = 0
    private let maxSamples = 16_000 * 90 // 90s cap (~2.8 MB max RAM, zero disk persistence)
    var onMeterLevel: (@Sendable (Float) -> Void)?

    func configure(request: SFSpeechAudioBufferRecognitionRequest?, captureCloudPCM: Bool) {
        lock.lock()
        current = request
        recordPCM16 = captureCloudPCM
        lock.unlock()
    }

    func resetCapture(captureCloudPCM: Bool) {
        lock.lock()
        recordPCM16 = captureCloudPCM
        pcm16Samples.removeAll(keepingCapacity: false)
        resamplePhase = 0
        lock.unlock()
    }

    func clearRequest() {
        lock.lock()
        current = nil
        lock.unlock()
    }

    func consumeRecordedWav() -> Data? {
        lock.lock()
        let samples = pcm16Samples
        pcm16Samples.removeAll(keepingCapacity: false)
        resamplePhase = 0
        lock.unlock()
        guard samples.count >= 2_400 else { return nil } // >= 150ms
        return OrbisVoiceWavEncoder.encode16kMonoPCM(samples)
    }

    func clearAll() {
        lock.lock()
        current = nil
        recordPCM16 = false
        pcm16Samples.removeAll(keepingCapacity: false)
        resamplePhase = 0
        lock.unlock()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let target = current
        let wantPCM = recordPCM16
        lock.unlock()

        target?.append(buffer)

        let frameCount = Int(buffer.frameLength)
        guard frameCount > 0, let channelData = buffer.floatChannelData else { return }
        let ch0 = channelData[0]

        var sumSq: Float = 0
        let strideStep = max(1, frameCount / 256)
        var counted = 0
        var idx = 0
        while idx < frameCount {
            let v = ch0[idx]
            sumSq += v * v
            counted += 1
            idx += strideStep
        }
        let rms = counted > 0 ? sqrt(sumSq / Float(counted)) : 0
        let db = rms > 1e-6 ? 20 * log10(rms) : -60
        let level = normalizeVoiceRmsLevel(dBFS: db)

        let now = CFAbsoluteTimeGetCurrent()
        var meterCallback: (@Sendable (Float) -> Void)?
        lock.lock()
        if now - lastMeterDispatchTime >= 0.045 {
            lastMeterDispatchTime = now
            meterCallback = onMeterLevel
        }
        if wantPCM && pcm16Samples.count < maxSamples {
            let sr = buffer.format.sampleRate
            if sr > 0 {
                let ratio = sr / 16_000.0
                var pos = resamplePhase
                while Int(pos) < frameCount && pcm16Samples.count < maxSamples {
                    let s = max(-1.0, min(1.0, ch0[Int(pos)]))
                    pcm16Samples.append(Int16(s * 32767.0))
                    pos += ratio
                }
                resamplePhase = pos - Double(frameCount)
                if resamplePhase < 0 { resamplePhase = 0 }
            }
        }
        lock.unlock()

        meterCallback?(level)
    }
}

private func resolveBestSpeechRecognizer(for language: OrbisVoiceLanguage) -> SFSpeechRecognizer? {
    let primaryTag = language.resolvedLocaleTag()
    var candidates: [Locale] = [Locale(identifier: primaryTag)]
    switch language {
    case .chinese:
        candidates.append(Locale(identifier: "zh_CN"))
        candidates.append(Locale(identifier: "zh-Hans-CN"))
    case .english:
        candidates.append(Locale(identifier: "en_US"))
    case .system:
        break
    }
    candidates.append(Locale.current)

    for locale in candidates {
        if let candidate = SFSpeechRecognizer(locale: locale), candidate.isAvailable {
            return candidate
        }
    }
    for locale in candidates {
        if let candidate = SFSpeechRecognizer(locale: locale) {
            return candidate
        }
    }
    return nil
}

private func configureBestSpeechRecognitionRequest(
    _ request: SFSpeechAudioBufferRecognitionRequest,
    recognizer: SFSpeechRecognizer,
    contextualStrings: [String],
    forceOfflineFallback: Bool
) {
    request.shouldReportPartialResults = true
    request.taskHint = .dictation
    request.requiresOnDeviceRecognition = forceOfflineFallback && recognizer.supportsOnDeviceRecognition
    if #available(iOS 16.0, *) {
        request.addsPunctuation = true
    }
    if !contextualStrings.isEmpty {
        request.contextualStrings = contextualStrings
    }
}

@MainActor
@Observable
final class VoiceInputController {
    private(set) var isListening = false
    private(set) var isFinishing = false
    private(set) var captureMode: RemoteDesktopVoiceCaptureMode = .hold
    private(set) var holdIntent: RemoteDesktopVoiceCommitIntent = .inject
    private(set) var holdAction: ChatVoiceHoldAction = .dropToDraft
    private(set) var audioLevel: Float = 0
    private(set) var elapsedSeconds: Int = 0
    private(set) var draft: VoiceDictationDraft?
    private(set) var draftRevision = 0
    private(set) var errorMessage: String?
    private(set) var canRetryFailedCloud = false
    private(set) var language: OrbisVoiceLanguage = OrbisVoiceLanguage.load()
    var isActive: Bool { draft != nil }

    static var hasImmediatePermissions: Bool {
        SFSpeechRecognizer.authorizationStatus() == .authorized
            && AVAudioApplication.shared.recordPermission == .granted
    }

    static func prewarmPermissionsIfNeeded() {
        guard !hasImmediatePermissions else { return }
        Task { @MainActor in
            _ = await requestMicrophonePermission()
            if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
                _ = await requestSpeechAuthorization()
            }
        }
    }

    private var recognitionID: UUID?
    private var segmentToken = UUID()
    private var accumulator = RemoteDesktopVoiceSegmentAccumulator()
    private var contextualStrings: [String] = []
    private var workspaceContext: OrbisVoiceWorkspaceContext = .empty
    private var activeCloudCredentials: OrbisCloudVoiceStoredCredentials?
    private var forceOfflineFallback = false
    private var authorizationTask: Task<Void, Never>?
    private var finishTimeout: Task<Void, Never>?
    private var elapsedTimerTask: Task<Void, Never>?
    private var audioSessionActive = false
    private var audioEngine: AVAudioEngine?
    private let tapBox = OrbisSpeechTapBox()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var onComplete: ((VoiceDictationDraft, VoiceWorkspaceAlignOutcome) -> Void)?

    // ADR-0124: Zero-disk 25KB retry buffer for transient cloud network blips
    private var retryCloudWavData: Data?
    private var retryFallbackLocalText: String?
    private var retryBaseDraft: VoiceDictationDraft?
    private var retryWorkspaceContext: OrbisVoiceWorkspaceContext = .empty
    private var retryCallback: ((VoiceDictationDraft, VoiceWorkspaceAlignOutcome) -> Void)?

    @discardableResult
    func cycleLanguage() -> OrbisVoiceLanguage {
        let next = language.next()
        language = next
        OrbisVoiceLanguage.save(next)
        if isListening, let id = recognitionID {
            _ = accumulator.commitSegment()
            syncDraftFromAccumulator()
            forceOfflineFallback = false
            if let nextRecognizer = resolveBestSpeechRecognizer(for: next), nextRecognizer.isAvailable {
                recognizer = nextRecognizer
                startRecognitionSegment(sessionId: id, recognizer: nextRecognizer)
            }
        }
        return next
    }

    func start(
        draft original: String,
        cursorUTF16: Int? = nil,
        mode: RemoteDesktopVoiceCaptureMode = .handsFree,
        contextualHints: [String] = [],
        workspaceContext: OrbisVoiceWorkspaceContext = .empty,
        onComplete: @escaping (VoiceDictationDraft, VoiceWorkspaceAlignOutcome) -> Void
    ) {
        guard !isActive else { return }
        clearRetryBuffer()
        let id = UUID()
        recognitionID = id
        captureMode = mode
        holdIntent = .inject
        audioLevel = 0
        elapsedSeconds = 0
        accumulator.reset()
        forceOfflineFallback = false
        language = OrbisVoiceLanguage.load()
        self.workspaceContext = workspaceContext
        let combinedHints = workspaceContext.files + workspaceContext.branches + contextualHints
        contextualStrings = buildOrbisVoiceContextualStrings(extraHints: combinedHints)
        if let creds = try? SecureStore.shared.cloudVoiceCredentials(),
           creds.config.isUsable,
           !creds.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            activeCloudCredentials = creds
        } else {
            activeCloudCredentials = nil
        }
        draft = VoiceDictationDraft(original: original, cursorUTF16: cursorUTF16)
        errorMessage = nil
        self.onComplete = onComplete

        tapBox.onMeterLevel = { [weak self] level in
            Task { @MainActor [weak self] in
                guard let self, self.isListening else { return }
                self.audioLevel = smoothVoiceAudioLevel(previous: self.audioLevel, target: level)
            }
        }

        authorizationTask = Task { [weak self] in
            guard let self, self.recognitionID == id else { return }
            let microphoneGranted = await Self.requestMicrophonePermission()
            guard !Task.isCancelled, self.recognitionID == id else { return }
            guard microphoneGranted else {
                self.fail("请在系统设置中允许麦克风和语音识别")
                return
            }

            if self.activeCloudCredentials == nil {
                let speechStatus = await Self.requestSpeechAuthorization()
                guard !Task.isCancelled, self.recognitionID == id else { return }
                guard speechStatus == .authorized else {
                    self.fail(speechStatus == .denied || speechStatus == .restricted
                              ? "请在系统设置中允许麦克风和语音识别"
                              : "语音识别暂不可用")
                    return
                }
            } else if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
                _ = await Self.requestSpeechAuthorization()
            }

            do {
                try self.beginRecognition(id: id)
            } catch {
                self.fail("语音输入失败，请重试")
            }
        }
    }

    /// Legacy overload retained for binary/callsite compatibility.
    func start(
        draft original: String,
        contextualHints: [String] = [],
        onComplete: @escaping (VoiceDictationDraft) -> Void
    ) {
        start(draft: original, cursorUTF16: nil, mode: .handsFree, contextualHints: contextualHints) { completed, _ in
            onComplete(completed)
        }
    }

    func promoteToHandsFree() {
        guard isActive, !isFinishing else { return }
        captureMode = .handsFree
        holdIntent = .inject
        holdAction = .dropToDraft
    }

    @discardableResult
    func updateHoldDrag(
        dx: CGFloat,
        dy: CGFloat,
        fromFullWidthBar: Bool = true,
        allowDirectSend: Bool = true
    ) -> Bool {
        guard isActive, captureMode == .hold, !isFinishing else { return false }
        let nextAction = resolveChatVoiceHoldAction(
            dx: Double(dx),
            dy: Double(dy),
            fromFullWidthBar: fromFullWidthBar,
            allowDirectSend: allowDirectSend
        )
        let nextIntent: RemoteDesktopVoiceCommitIntent = (nextAction == .cancel) ? .cancel : .inject
        let changed = (nextAction != holdAction) || (nextIntent != holdIntent)
        holdAction = nextAction
        holdIntent = nextIntent
        return changed
    }

    @discardableResult
    func stop() -> VoiceDictationDraft? {
        guard let id = recognitionID else { return nil }
        if !isListening {
            let snap = draft
            cancel()
            return snap
        }
        isListening = false
        isFinishing = true
        audioLevel = 0
        elapsedTimerTask?.cancel()
        elapsedTimerTask = nil
        stopCapture()
        recognitionRequest?.endAudio()

        if let creds = activeCloudCredentials, let wavData = tapBox.consumeRecordedWav() {
            let baseDraft = draft
            let localSnap = accumulator.combinedTranscript
            let wsCtx = workspaceContext
            let hints = contextualStrings
            let cb = onComplete
            finishTimeout = Task { [weak self] in
                guard let self, self.recognitionID == id else { return }
                do {
                    let outcome = try await OrbisCloudVoiceClient.transcribeAndAlign(
                        wavData: wavData,
                        credentials: creds,
                        workspaceContext: wsCtx,
                        hintTerms: hints
                    )
                    guard self.recognitionID == id else { return }
                    var finishedDraft = baseDraft ?? VoiceDictationDraft(original: "")
                    finishedDraft.update(outcome.text)
                    self.cancel()
                    cb?(finishedDraft, outcome)
                } catch {
                    guard self.recognitionID == id else { return }
                    // Preserve the 25KB audio buffer in RAM so the user can retry in 1 tap or use local speech
                    self.cancel()
                    if let baseDraft {
                        self.retryCloudWavData = wavData
                        self.retryFallbackLocalText = localSnap.isEmpty ? nil : localSnap
                        self.retryBaseDraft = baseDraft
                        self.retryWorkspaceContext = wsCtx
                        self.retryCallback = cb
                        self.canRetryFailedCloud = true
                    }
                    self.errorMessage = "云语音连接超时，可点重转"
                }
            }
            return draft
        }

        finishTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(650)) } catch { return }
            guard let self, self.recognitionID == id else { return }
            self.completeRecognition(failed: false)
        }
        return draft
    }

    func retryFailedCloudUtterance() {
        guard let wavData = retryCloudWavData,
              let baseDraft = retryBaseDraft,
              let cb = retryCallback,
              let creds = try? SecureStore.shared.cloudVoiceCredentials(),
              creds.config.isUsable else {
            useLocalFallbackForFailedCloud()
            return
        }
        let wsCtx = retryWorkspaceContext
        let hints = buildOrbisVoiceContextualStrings(extraHints: wsCtx.files + wsCtx.branches)
        isFinishing = true
        errorMessage = nil
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let outcome = try await OrbisCloudVoiceClient.transcribeAndAlign(
                    wavData: wavData,
                    credentials: creds,
                    workspaceContext: wsCtx,
                    hintTerms: hints
                )
                self.isFinishing = false
                self.clearRetryBuffer()
                var finishedDraft = baseDraft
                finishedDraft.update(outcome.text)
                cb(finishedDraft, outcome)
            } catch {
                self.isFinishing = false
                self.errorMessage = "重转仍超时，请检查网络或密钥"
            }
        }
    }

    func useLocalFallbackForFailedCloud() {
        guard let localText = retryFallbackLocalText, !localText.isEmpty,
              let baseDraft = retryBaseDraft,
              let cb = retryCallback else {
            clearRetryBuffer()
            errorMessage = nil
            return
        }
        let outcome = VoiceWorkspaceAligner.align(localText, context: retryWorkspaceContext)
        var finished = baseDraft
        finished.update(outcome.text)
        clearRetryBuffer()
        errorMessage = nil
        cb(finished, outcome)
    }

    func clearRetryBuffer() {
        retryCloudWavData = nil
        retryFallbackLocalText = nil
        retryBaseDraft = nil
        retryCallback = nil
        canRetryFailedCloud = false
    }

    func clearError() {
        errorMessage = nil
        clearRetryBuffer()
    }

    func cancel() {
        recognitionID = nil
        onComplete = nil
        authorizationTask?.cancel()
        authorizationTask = nil
        finishTimeout?.cancel()
        finishTimeout = nil
        elapsedTimerTask?.cancel()
        elapsedTimerTask = nil
        stopCapture()
        tapBox.clearAll()
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        recognizer = nil
        accumulator.reset()
        if draft?.transcript.isEmpty == false { draftRevision &+= 1 }
        draft = nil
        isListening = false
        isFinishing = false
        audioLevel = 0
        elapsedSeconds = 0
        holdIntent = .inject
        holdAction = .dropToDraft
        if audioSessionActive {
            audioSessionActive = false
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        }
    }

    private func stopCapture() {
        tapBox.clearRequest()
        guard let engine = audioEngine else { return }
        audioEngine = nil
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
    }

    private func syncDraftFromAccumulator() {
        guard var updated = draft else { return }
        let combined = accumulator.combinedTranscript
        if !combined.isEmpty {
            updated.update(combined)
            if updated != draft {
                draft = updated
                draftRevision &+= 1
            }
        }
    }

    private func beginRecognition(id: UUID) throws {
        let canUseAppleSpeech = SFSpeechRecognizer.authorizationStatus() == .authorized
        let resolvedRecognizer = canUseAppleSpeech ? resolveBestSpeechRecognizer(for: language) : nil
        if activeCloudCredentials == nil {
            guard let resolvedRecognizer, resolvedRecognizer.isAvailable else {
                fail("此设备暂不支持语音识别")
                return
            }
        }
        self.recognizer = (resolvedRecognizer?.isAvailable == true) ? resolvedRecognizer : nil

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .measurement, options: [.duckOthers])
        try session.setActive(true)
        audioSessionActive = true

        tapBox.resetCapture(captureCloudPCM: activeCloudCredentials != nil)

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { throw VoiceInputFailure.noInput }
        let box = tapBox
        input.installTap(onBus: 0, bufferSize: 1_024, format: format) { buffer, _ in
            box.append(buffer)
        }
        engine.prepare()
        audioEngine = engine
        try engine.start()
        isListening = true

        elapsedTimerTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let self, self.recognitionID == id, self.isListening else { return }
                self.elapsedSeconds += 1
            }
        }

        if let activeRecognizer = self.recognizer {
            startRecognitionSegment(sessionId: id, recognizer: activeRecognizer)
        }
    }

    private func startRecognitionSegment(sessionId: UUID, recognizer: SFSpeechRecognizer) {
        let segId = UUID()
        segmentToken = segId
        recognitionTask?.cancel()

        let request = SFSpeechAudioBufferRecognitionRequest()
        configureBestSpeechRecognitionRequest(
            request,
            recognizer: recognizer,
            contextualStrings: contextualStrings,
            forceOfflineFallback: forceOfflineFallback
        )
        recognitionRequest = request
        tapBox.configure(request: request, captureCloudPCM: activeCloudCredentials != nil)

        recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal == true
            let failed = error != nil
            Task { @MainActor [weak self] in
                guard let self, self.recognitionID == sessionId, self.segmentToken == segId else { return }
                if let text {
                    self.accumulator.updatePartial(text)
                    self.syncDraftFromAccumulator()
                }
                if self.isFinishing {
                    if self.activeCloudCredentials == nil && (isFinal || failed) {
                        self.completeRecognition(failed: failed)
                    }
                    return
                }
                if isFinal {
                    _ = self.accumulator.commitSegment(text)
                    self.syncDraftFromAccumulator()
                    if self.isListening, let activeRecognizer = self.recognizer, activeRecognizer.isAvailable {
                        self.startRecognitionSegment(sessionId: sessionId, recognizer: activeRecognizer)
                    } else if self.activeCloudCredentials == nil {
                        self.completeRecognition(failed: false)
                    }
                } else if failed {
                    let hadSegment = self.accumulator.commitSegment(text)
                    self.syncDraftFromAccumulator()
                    if self.isListening, let activeRecognizer = self.recognizer, activeRecognizer.isAvailable {
                        if !self.forceOfflineFallback && activeRecognizer.supportsOnDeviceRecognition {
                            self.forceOfflineFallback = true
                            self.startRecognitionSegment(sessionId: sessionId, recognizer: activeRecognizer)
                        } else if self.captureMode == .hold || hadSegment || !self.accumulator.combinedTranscript.isEmpty {
                            // Never cut off an active Hold session or multi-sentence pause when SFSpeechRecognizer times out!
                            self.startRecognitionSegment(sessionId: sessionId, recognizer: activeRecognizer)
                        } else if self.activeCloudCredentials == nil {
                            self.completeRecognition(failed: true)
                        }
                    } else if self.activeCloudCredentials == nil {
                        self.completeRecognition(failed: true)
                    }
                }
            }
        }
    }

    private func completeRecognition(failed: Bool) {
        _ = accumulator.commitSegment()
        syncDraftFromAccumulator()
        let rawTranscript = draft?.transcript ?? ""
        let outcome = VoiceWorkspaceAligner.align(rawTranscript, context: workspaceContext)
        var completed = draft
        if !outcome.text.isEmpty {
            completed?.update(outcome.text)
        }
        let callback = onComplete
        cancel()
        if let completed, !completed.transcript.isEmpty {
            callback?(completed, outcome)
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

/// Dedicated Remote Desktop voice controller supporting zero-keyboard Hold-to-Talk,
/// Hands-Free continuous dictation, live RMS waveform meter, workspace symbol alignment,
/// and optional isolated Cloud Voice BYOK.
@MainActor
@Observable
final class RemoteDesktopVoiceController {
    private(set) var isListening = false
    private(set) var isFinishing = false
    private(set) var captureMode: RemoteDesktopVoiceCaptureMode = .hold
    private(set) var holdIntent: RemoteDesktopVoiceCommitIntent = .inject
    private(set) var audioLevel: Float = 0
    private(set) var accumulator = RemoteDesktopVoiceSegmentAccumulator()
    private(set) var errorMessage: String?
    private(set) var language: OrbisVoiceLanguage = OrbisVoiceLanguage.load()

    var isActive: Bool { sessionID != nil }
    var liveDisplayText: String { accumulator.cleanedTranscript }

    private var sessionID: UUID?
    private var segmentToken = UUID()
    private var contextualStrings: [String] = []
    private var workspaceContext: OrbisVoiceWorkspaceContext = .empty
    private var activeCloudCredentials: OrbisCloudVoiceStoredCredentials?
    private var forceOfflineFallback = false
    private var pendingCommitIntent: RemoteDesktopVoiceCommitIntent = .inject
    private var authorizationTask: Task<Void, Never>?
    private var finishTimeout: Task<Void, Never>?
    private var audioEngine: AVAudioEngine?
    private let tapBox = OrbisSpeechTapBox()
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var duckingArmed = false
    private var onCommit: ((String, RemoteDesktopVoiceCommitIntent) -> Void)?
    private var onAudioDuckingChanged: ((Bool) -> Void)?

    static var hasImmediatePermissions: Bool {
        let micOk = AVAudioApplication.shared.recordPermission == .granted
        if let creds = try? SecureStore.shared.cloudVoiceCredentials(),
           creds.config.isUsable, !creds.apiKey.isEmpty {
            return micOk
        }
        return SFSpeechRecognizer.authorizationStatus() == .authorized && micOk
    }

    @discardableResult
    func cycleLanguage() -> OrbisVoiceLanguage {
        let next = language.next()
        language = next
        OrbisVoiceLanguage.save(next)
        if isListening, !isFinishing, let id = sessionID {
            _ = accumulator.commitSegment()
            forceOfflineFallback = false
            if let nextRecognizer = resolveBestSpeechRecognizer(for: next), nextRecognizer.isAvailable {
                recognizer = nextRecognizer
                startRecognitionSegment(sessionId: id, recognizer: nextRecognizer)
            }
        }
        return next
    }

    func start(
        mode: RemoteDesktopVoiceCaptureMode,
        contextualHints: [String] = [],
        workspaceContext: OrbisVoiceWorkspaceContext = .empty,
        onAudioDuckingChanged: @escaping (Bool) -> Void,
        onCommit: @escaping (String, RemoteDesktopVoiceCommitIntent) -> Void
    ) {
        guard !isActive else { return }
        let id = UUID()
        sessionID = id
        captureMode = mode
        holdIntent = .inject
        audioLevel = 0
        pendingCommitIntent = .inject
        forceOfflineFallback = false
        language = OrbisVoiceLanguage.load()
        self.workspaceContext = workspaceContext
        contextualStrings = buildOrbisVoiceContextualStrings(extraHints: workspaceContext.files + workspaceContext.branches + contextualHints)
        if let creds = try? SecureStore.shared.cloudVoiceCredentials(),
           creds.config.isUsable,
           !creds.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            activeCloudCredentials = creds
        } else {
            activeCloudCredentials = nil
        }
        accumulator.reset()
        errorMessage = nil
        self.onCommit = onCommit
        self.onAudioDuckingChanged = onAudioDuckingChanged

        tapBox.onMeterLevel = { [weak self] level in
            Task { @MainActor [weak self] in
                guard let self, self.isListening else { return }
                self.audioLevel = smoothVoiceAudioLevel(previous: self.audioLevel, target: level)
            }
        }

        authorizationTask = Task { [weak self] in
            guard let self, self.sessionID == id else { return }
            let micGranted = await VoiceInputController.requestMicrophonePermission()
            guard !Task.isCancelled, self.sessionID == id else { return }
            guard micGranted else {
                self.fail("请在系统设置中允许麦克风和语音识别")
                return
            }

            if self.activeCloudCredentials == nil {
                let speechStatus = await VoiceInputController.requestSpeechAuthorization()
                guard !Task.isCancelled, self.sessionID == id else { return }
                guard speechStatus == .authorized else {
                    self.fail(speechStatus == .denied || speechStatus == .restricted
                              ? "请在系统设置中允许麦克风和语音识别"
                              : "语音识别暂不可用")
                    return
                }
            } else if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
                _ = await VoiceInputController.requestSpeechAuthorization()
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

    @discardableResult
    func updateHoldBarDrag(dx: CGFloat, dy: CGFloat, dockSide: Int = 1) -> Bool {
        guard isActive, captureMode == .hold, !isFinishing else { return false }
        let resolved = resolveRemoteDesktopHoldBarIntent(dx: Double(dx), dy: Double(dy), dockSide: dockSide)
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
            let existing = VoiceWorkspaceAligner.align(accumulator.cleanedTranscript, context: workspaceContext).text
            let callback = onCommit
            cancel()
            if !existing.isEmpty {
                callback?(existing, intent)
            }
            return
        }
        isListening = false
        isFinishing = true
        audioLevel = 0
        stopAudioEngine()
        recognitionRequest?.endAudio()

        if let creds = activeCloudCredentials, let wavData = tapBox.consumeRecordedWav() {
            let wsCtx = workspaceContext
            let hints = contextualStrings
            let fallbackLocal = accumulator.cleanedTranscript
            let callback = onCommit
            finishTimeout = Task { [weak self] in
                guard let self, self.sessionID == id else { return }
                do {
                    let outcome = try await OrbisCloudVoiceClient.transcribeAndAlign(
                        wavData: wavData,
                        credentials: creds,
                        workspaceContext: wsCtx,
                        hintTerms: hints
                    )
                    guard self.sessionID == id else { return }
                    self.cancel()
                    if !outcome.text.isEmpty {
                        callback?(outcome.text, intent)
                    }
                } catch {
                    guard self.sessionID == id else { return }
                    self.cancel()
                    let fallbackAligned = VoiceWorkspaceAligner.align(fallbackLocal, context: wsCtx).text
                    if !fallbackAligned.isEmpty {
                        callback?(fallbackAligned, intent)
                    } else {
                        self.errorMessage = "云语音连接超时，请重试"
                    }
                }
            }
            return
        }

        finishTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(650)) } catch { return }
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
        tapBox.clearAll()
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest = nil
        recognizer = nil
        accumulator.reset()
        isListening = false
        isFinishing = false
        audioLevel = 0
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
        tapBox.clearRequest()
        guard let engine = audioEngine else { return }
        audioEngine = nil
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
    }

    private func beginCapture(id: UUID) throws {
        let canUseAppleSpeech = SFSpeechRecognizer.authorizationStatus() == .authorized
        let resolvedRecognizer = canUseAppleSpeech ? resolveBestSpeechRecognizer(for: language) : nil
        if activeCloudCredentials == nil {
            guard let resolvedRecognizer, resolvedRecognizer.isAvailable else {
                fail("此设备暂不支持语音识别")
                return
            }
        }
        self.recognizer = (resolvedRecognizer?.isAvailable == true) ? resolvedRecognizer : nil
        setDucking(true)

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord,
            mode: .measurement,
            options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP, .duckOthers]
        )
        try session.setActive(true)

        tapBox.resetCapture(captureCloudPCM: activeCloudCredentials != nil)

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { throw VoiceInputFailure.noInput }
        let box = tapBox
        input.installTap(onBus: 0, bufferSize: 1_024, format: format) { buffer, _ in
            box.append(buffer)
        }
        engine.prepare()
        audioEngine = engine
        try engine.start()
        isListening = true
        if let activeRecognizer = self.recognizer {
            startRecognitionSegment(sessionId: id, recognizer: activeRecognizer)
        }
    }

    private func startRecognitionSegment(sessionId: UUID, recognizer: SFSpeechRecognizer) {
        let segId = UUID()
        segmentToken = segId
        recognitionTask?.cancel()

        let request = SFSpeechAudioBufferRecognitionRequest()
        configureBestSpeechRecognitionRequest(
            request,
            recognizer: recognizer,
            contextualStrings: contextualStrings,
            forceOfflineFallback: forceOfflineFallback
        )
        recognitionRequest = request
        tapBox.configure(request: request, captureCloudPCM: activeCloudCredentials != nil)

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
                    if self.activeCloudCredentials == nil && (isFinal || failed) {
                        self.completeSession(failed: failed)
                    }
                    return
                }
                if isFinal {
                    _ = self.accumulator.commitSegment(text)
                    if self.isListening, let activeRecognizer = self.recognizer, activeRecognizer.isAvailable {
                        self.startRecognitionSegment(sessionId: sessionId, recognizer: activeRecognizer)
                    } else if self.activeCloudCredentials == nil {
                        self.completeSession(failed: false)
                    }
                } else if failed {
                    let hadSegment = self.accumulator.commitSegment(text)
                    if self.isListening, let activeRecognizer = self.recognizer, activeRecognizer.isAvailable {
                        if !self.forceOfflineFallback && activeRecognizer.supportsOnDeviceRecognition {
                            self.forceOfflineFallback = true
                            self.startRecognitionSegment(sessionId: sessionId, recognizer: activeRecognizer)
                        } else if self.captureMode == .hold || hadSegment || !self.accumulator.combinedTranscript.isEmpty {
                            self.startRecognitionSegment(sessionId: sessionId, recognizer: activeRecognizer)
                        } else if self.activeCloudCredentials == nil {
                            self.completeSession(failed: true)
                        }
                    } else if self.activeCloudCredentials == nil {
                        self.completeSession(failed: true)
                    }
                }
            }
        }
    }

    private func completeSession(failed: Bool) {
        _ = accumulator.commitSegment()
        let aligned = VoiceWorkspaceAligner.align(accumulator.cleanedTranscript, context: workspaceContext).text
        let intent = pendingCommitIntent
        let callback = onCommit
        let showMissedSpeech = failed || captureMode == .handsFree
        cancel()
        if !aligned.isEmpty && intent != .cancel {
            callback?(aligned, intent)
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

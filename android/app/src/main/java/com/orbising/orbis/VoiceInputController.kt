package com.orbising.orbis

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.text.BreakIterator
import java.util.Locale
import kotlin.math.hypot

internal enum class VoiceCapturePhase { Idle, Listening, Finishing }

internal enum class OrbisVoiceLanguage(
    val storageId: String,
    val badge: String,
    val accessibilityKey: String,
) {
    Chinese("zh-CN", "中", "识别语言：中文"),
    English("en-US", "EN", "识别语言：英语"),
    System("system", "Auto", "识别语言：跟随系统");

    fun next(): OrbisVoiceLanguage = when (this) {
        Chinese -> English
        English -> System
        System -> Chinese
    }

    fun resolvedLocaleTag(systemTag: String = Locale.getDefault().toLanguageTag()): String = when (this) {
        Chinese -> "zh-CN"
        English -> "en-US"
        System -> systemTag.trim().ifEmpty { "zh-CN" }
    }

    companion object {
        private const val PREFS_NAME = "orbis_voice_prefs"
        private const val KEY_LANGUAGE = "orbis.voice.language.v1"

        fun fromStorageId(raw: String?): OrbisVoiceLanguage = when (raw?.trim()) {
            English.storageId -> English
            System.storageId -> System
            else -> Chinese
        }

        fun load(context: Context): OrbisVoiceLanguage {
            val raw = runCatching {
                context.applicationContext
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .getString(KEY_LANGUAGE, Chinese.storageId)
            }.getOrNull()
            return fromStorageId(raw)
        }

        fun save(context: Context, language: OrbisVoiceLanguage) {
            runCatching {
                context.applicationContext
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_LANGUAGE, language.storageId)
                    .apply()
            }
        }
    }
}

private val DEFAULT_DEVELOPER_VOICE_HINTS = listOf(
    "Orbis",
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
)

internal fun buildOrbisVoiceContextualStrings(
    extraHints: List<String> = emptyList(),
    maxCount: Int = 80,
): List<String> {
    if (maxCount <= 0) return emptyList()
    val seen = LinkedHashSet<String>()
    fun addToken(raw: String) {
        if (seen.size >= maxCount) return
        val cleaned = raw.trim().trimStart('/')
        if (cleaned.length < 2 || cleaned.length > 48) return
        seen.add(cleaned)
    }

    for (hint in extraHints) {
        val trimmed = hint.trim()
        if (trimmed.isEmpty()) continue
        if (!trimmed.contains('/') && !trimmed.contains('\\')) {
            addToken(trimmed)
        } else {
            val parts = trimmed.split('/', '\\').filter { it.isNotBlank() }
            parts.takeLast(2).forEach(::addToken)
        }
    }
    for (term in DEFAULT_DEVELOPER_VOICE_HINTS) {
        addToken(term)
    }
    return seen.toList()
}

private fun isNetworkSpeechError(error: Int): Boolean =
    error == SpeechRecognizer.ERROR_NETWORK ||
        error == SpeechRecognizer.ERROR_NETWORK_TIMEOUT ||
        error == SpeechRecognizer.ERROR_SERVER

private fun createBestSpeechRecognizer(
    appContext: Context,
    preferOfflineFallback: Boolean,
): Pair<SpeechRecognizer, Boolean> {
    val canOnDevice = VoiceInputController.hasOnDeviceRecognition(appContext)
    val standardAvailable = SpeechRecognizer.isRecognitionAvailable(appContext)
    val useOnDevice = canOnDevice && (preferOfflineFallback || !standardAvailable)
    val instance = if (useOnDevice) {
        SpeechRecognizer.createOnDeviceSpeechRecognizer(appContext)
    } else {
        SpeechRecognizer.createSpeechRecognizer(appContext)
    }
    return instance to useOnDevice
}

private fun buildBestSpeechRecognizerIntent(
    languageTag: String,
    preferOfflineFallback: Boolean,
): Intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
    putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
    putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
    putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, languageTag)
    putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
    putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
    // Widen VAD silence thresholds so natural thinking pauses do not prematurely chop utterances.
    putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 4500L)
    putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 3000L)
    putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 15000L)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
    }
    if (preferOfflineFallback) {
        putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
    }
}

/**
 * Continuous multi-segment system speech-recognition controller for the chat composer.
 * Uses the system's full hybrid speech engine by default (falling back to on-device only when
 * offline), defaults to Chinese (zh-CN) with one-tap language switching, and stays open across
 * thinking pauses until the user taps Stop.
 */
internal class VoiceInputController(context: Context) : RecognitionListener {
    companion object {
        fun hasOnDeviceRecognition(context: Context): Boolean =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
    }

    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val accumulator = RemoteDesktopVoiceSegmentAccumulator()

    private var recognizer: SpeechRecognizer? = null
    private var onComplete: ((String) -> Unit)? = null
    private var sessionEpoch: Int = 0
    private var consecutiveEmptySegments: Int = 0
    private var busyRetryPending: Boolean = false
    private var offlineFallbackActive: Boolean = false

    private val finishFallbackRunnable = Runnable {
        if (phase == VoiceCapturePhase.Finishing) {
            completeSession(error = null)
        }
    }

    var phase by mutableStateOf(VoiceCapturePhase.Idle)
        private set
    var transcript by mutableStateOf("")
        private set
    var errorKey by mutableStateOf<String?>(null)
        private set
    var isOnDevice by mutableStateOf(false)
        private set
    var language by mutableStateOf(OrbisVoiceLanguage.load(appContext))
        private set

    fun cycleLanguage(): OrbisVoiceLanguage {
        val next = language.next()
        language = next
        OrbisVoiceLanguage.save(appContext, next)
        if (phase == VoiceCapturePhase.Listening) {
            accumulator.commitSegment()
            transcript = accumulator.combinedTranscript
            offlineFallbackActive = false
            destroyRecognizer()
            scheduleNextSegment(20L)
        }
        return next
    }

    fun start(onComplete: (String) -> Unit) {
        if (phase != VoiceCapturePhase.Idle) return
        sessionEpoch++
        accumulator.reset()
        consecutiveEmptySegments = 0
        busyRetryPending = false
        offlineFallbackActive = false
        transcript = ""
        errorKey = null
        language = OrbisVoiceLanguage.load(appContext)
        this.onComplete = onComplete
        phase = VoiceCapturePhase.Listening
        startRecognizerSegment(sessionEpoch)
    }

    fun stop() {
        if (phase != VoiceCapturePhase.Listening) return
        phase = VoiceCapturePhase.Finishing
        mainHandler.removeCallbacks(finishFallbackRunnable)
        mainHandler.postDelayed(finishFallbackRunnable, 750L)
        try {
            if (recognizer != null) {
                recognizer?.stopListening()
            } else {
                completeSession(error = null)
            }
        } catch (_: RuntimeException) {
            completeSession(error = "语音输入失败，请重试")
        }
    }

    fun destroy() {
        sessionEpoch++
        mainHandler.removeCallbacksAndMessages(null)
        destroyRecognizer()
        accumulator.reset()
        onComplete = null
        phase = VoiceCapturePhase.Idle
        transcript = ""
    }

    private fun destroyRecognizer() {
        val current = recognizer ?: return
        recognizer = null
        try {
            current.cancel()
        } catch (_: RuntimeException) {
        }
        try {
            current.destroy()
        } catch (_: RuntimeException) {
        }
    }

    private fun startRecognizerSegment(expectedEpoch: Int) {
        if (sessionEpoch != expectedEpoch || phase != VoiceCapturePhase.Listening) return
        destroyRecognizer()
        try {
            val (instance, onDevice) = createBestSpeechRecognizer(appContext, offlineFallbackActive)
            isOnDevice = onDevice
            recognizer = instance.also { it.setRecognitionListener(this) }
            val intent = buildBestSpeechRecognizerIntent(
                languageTag = language.resolvedLocaleTag(),
                preferOfflineFallback = offlineFallbackActive && !onDevice,
            )
            recognizer?.startListening(intent)
        } catch (_: RuntimeException) {
            completeSession(error = "语音识别暂不可用")
        }
    }

    private fun scheduleNextSegment(delayMs: Long = 35L) {
        val epoch = sessionEpoch
        mainHandler.postDelayed({
            if (sessionEpoch == epoch && phase == VoiceCapturePhase.Listening) {
                startRecognizerSegment(epoch)
            }
        }, delayMs)
    }

    override fun onReadyForSpeech(params: Bundle?) {
        busyRetryPending = false
    }

    override fun onBeginningOfSpeech() {
        busyRetryPending = false
    }

    override fun onRmsChanged(rmsdB: Float) = Unit
    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() = Unit
    override fun onEvent(eventType: Int, params: Bundle?) = Unit

    override fun onPartialResults(partialResults: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val candidate = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
            ?.firstOrNull().orEmpty()
        if (candidate.isNotBlank()) {
            accumulator.updatePartial(candidate)
            transcript = accumulator.combinedTranscript
        }
    }

    override fun onResults(results: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val result = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
            ?.firstOrNull()?.takeIf(String::isNotBlank)
        val added = accumulator.commitSegment(result)
        transcript = accumulator.combinedTranscript

        if (phase == VoiceCapturePhase.Finishing) {
            completeSession(error = null)
            return
        }

        if (added) {
            consecutiveEmptySegments = 0
        } else {
            consecutiveEmptySegments++
        }
        if (consecutiveEmptySegments >= 10) {
            completeSession(error = "未听清，请再试一次")
            return
        }
        scheduleNextSegment(25L)
    }

    override fun onError(error: Int) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val added = accumulator.commitSegment()
        transcript = accumulator.combinedTranscript

        if (!offlineFallbackActive && isNetworkSpeechError(error) && hasOnDeviceRecognition(appContext)) {
            offlineFallbackActive = true
            if (phase == VoiceCapturePhase.Listening) {
                scheduleNextSegment(35L)
                return
            }
        }

        if (phase == VoiceCapturePhase.Finishing) {
            val message = when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "未听清，请再试一次"
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "请在系统设置中允许麦克风权限"
                else -> "语音输入失败，请重试"
            }
            completeSession(error = message)
            return
        }

        when (error) {
            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                if (added) consecutiveEmptySegments = 0 else consecutiveEmptySegments++
                if (consecutiveEmptySegments >= 10) {
                    completeSession(error = "未听清，请再试一次")
                } else {
                    scheduleNextSegment(40L)
                }
            }
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> {
                if (!busyRetryPending) {
                    busyRetryPending = true
                    scheduleNextSegment(140L)
                } else {
                    completeSession(error = "语音输入失败，请重试")
                }
            }
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                completeSession(error = "请在系统设置中允许麦克风权限")
            }
            else -> {
                completeSession(error = "语音输入失败，请重试")
            }
        }
    }

    private fun completeSession(error: String?) {
        mainHandler.removeCallbacks(finishFallbackRunnable)
        accumulator.commitSegment()
        val recognized = accumulator.combinedTranscript.trim()
        val callback = onComplete

        sessionEpoch++
        destroyRecognizer()
        accumulator.reset()
        phase = VoiceCapturePhase.Idle
        transcript = recognized
        errorKey = error?.takeIf { recognized.isEmpty() }
        onComplete = null
        if (recognized.isNotEmpty()) {
            callback?.invoke(recognized)
        }
    }
}

// ── RD-VOICE-01: Remote Desktop 1st-Level Voice Input Model & Continuous Controller ──

internal const val REMOTE_DESKTOP_VOICE_TAP_MAX_MS = 340L
internal const val REMOTE_DESKTOP_VOICE_TAP_MAX_DIST_DP = 24f
internal const val REMOTE_DESKTOP_VOICE_CANCEL_THRESHOLD_DP = 64f

internal enum class RemoteDesktopVoiceAnchor {
    RightEdge,
    LeftEdge,
    BottomDock,
    TopHud,
}

internal enum class RemoteDesktopVoiceCommitIntent {
    Inject,
    InjectAndEnter,
    StageInQuickText,
    Cancel,
}

internal enum class RemoteDesktopVoiceCaptureMode {
    Hold,
    HandsFree,
}

internal fun shouldPromoteRemoteDesktopVoiceTapToHandsFree(
    elapsedMs: Long,
    maxDistDp: Float,
): Boolean = elapsedMs <= REMOTE_DESKTOP_VOICE_TAP_MAX_MS && maxDistDp < REMOTE_DESKTOP_VOICE_TAP_MAX_DIST_DP

/**
 * Simplified zero-mis-tap Hold gesture resolution:
 * - Releasing near the mic button (< 64dp) ALWAYS safely injects text without pressing Enter.
 * - Dragging far away (>= 64dp in any direction) cancels capture cleanly.
 * Explicit actions ([取消], [转快发], [上屏], [↵], [⌫]) live as clear tappable buttons on the Hands-Free / receipt capsule.
 */
internal fun resolveRemoteDesktopVoiceHoldIntent(
    dx: Float,
    dy: Float,
    @Suppress("UNUSED_PARAMETER") anchor: RemoteDesktopVoiceAnchor,
    threshold: Float = REMOTE_DESKTOP_VOICE_CANCEL_THRESHOLD_DP,
): RemoteDesktopVoiceCommitIntent {
    val dist = hypot(dx, dy)
    return if (dist >= threshold) {
        RemoteDesktopVoiceCommitIntent.Cancel
    } else {
        RemoteDesktopVoiceCommitIntent.Inject
    }
}

private fun isAsciiWordBoundaryChar(ch: Char): Boolean =
    ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z' ||
        ch == '.' || ch == ',' || ch == ':' || ch == ';' || ch == ')' || ch == ']'

private fun isAsciiWordStartChar(ch: Char): Boolean =
    ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z'

internal fun joinRemoteDesktopVoiceSegments(segments: List<String>): String {
    val out = StringBuilder()
    for (raw in segments) {
        val piece = raw.trim()
        if (piece.isEmpty()) continue
        if (out.isEmpty()) {
            out.append(piece)
            continue
        }
        val prev = out[out.length - 1]
        val next = piece[0]
        if (isAsciiWordBoundaryChar(prev) && isAsciiWordStartChar(next)) {
            out.append(' ')
        }
        out.append(piece)
    }
    return out.toString()
}

internal fun countRemoteDesktopGraphemeBackspaces(text: String): Int {
    val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
    if (normalized.isEmpty()) return 0
    val iterator = BreakIterator.getCharacterInstance(Locale.ROOT)
    iterator.setText(normalized)
    var count = 0
    var boundary = iterator.first()
    while (boundary != BreakIterator.DONE) {
        val next = iterator.next()
        if (next != BreakIterator.DONE) {
            count++
        }
        boundary = next
    }
    return count
}

internal fun dropLastRemoteDesktopGrapheme(text: String): String {
    val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
    if (normalized.isEmpty()) return ""
    val iterator = BreakIterator.getCharacterInstance(Locale.ROOT)
    iterator.setText(normalized)
    val end = iterator.last()
    if (end <= 0) return ""
    val prev = iterator.previous()
    if (prev == BreakIterator.DONE || prev <= 0) return ""
    return normalized.substring(0, prev)
}

/**
 * Two-stage progressive key-repeat cadence for Remote Desktop zero-keyboard editing:
 * - 0ms: 300ms initial dead-zone guard against accidental edge brushes
 * - <1300ms: 95ms single-character cadence trackable across network frame latency
 * - >=1300ms: 40ms accelerated sweep stopping immediately on finger release
 */
internal fun remoteDesktopProgressiveRepeatDelayMs(holdElapsedMs: Long): Long = when {
    holdElapsedMs <= 0L -> 300L
    holdElapsedMs < 1300L -> 95L
    else -> 40L
}

internal data class RemoteDesktopVoiceBackspaceOutcome(
    val deleted: Boolean,
    val consumedActivePartial: Boolean,
)

internal class RemoteDesktopVoiceSegmentAccumulator {
    private val committed = ArrayList<String>()
    var livePartial: String = ""
        private set

    val committedSegments: List<String>
        get() = committed.toList()

    val combinedTranscript: String
        get() {
            val all = if (livePartial.isNotEmpty()) committed + livePartial else committed
            return joinRemoteDesktopVoiceSegments(all)
        }

    val cleanedTranscript: String
        get() {
            val raw = combinedTranscript
            return if (raw.isEmpty()) "" else VoiceTextCleanupRules.clean(raw)
        }

    fun updatePartial(candidate: String) {
        val trimmed = candidate.trim()
        if (trimmed.isNotEmpty()) {
            livePartial = trimmed
        }
    }

    fun commitSegment(finalCandidate: String? = null): Boolean {
        val candidate = finalCandidate?.trim().orEmpty()
        val resolved = candidate.ifEmpty { livePartial }
        livePartial = ""
        if (resolved.isEmpty()) return false
        committed.add(resolved)
        return true
    }

    fun deleteLastGrapheme(): RemoteDesktopVoiceBackspaceOutcome {
        val hadActivePartial = livePartial.isNotEmpty()
        val current = cleanedTranscript
        if (current.isEmpty()) {
            reset()
            return RemoteDesktopVoiceBackspaceOutcome(deleted = false, consumedActivePartial = false)
        }
        val remaining = dropLastRemoteDesktopGrapheme(current)
        reset()
        if (remaining.isNotEmpty()) {
            committed.add(remaining)
        }
        return RemoteDesktopVoiceBackspaceOutcome(deleted = true, consumedActivePartial = hadActivePartial)
    }

    fun reset() {
        committed.clear()
        livePartial = ""
    }
}

internal data class RemoteDesktopVoiceUndoReceipt(
    val text: String,
    val backspaceCount: Int,
    val enterAppended: Boolean,
) {
    val canBackspaceUndo: Boolean
        get() = !enterAppended && backspaceCount > 0

    val canAppendEnter: Boolean
        get() = !enterAppended

    val canCopyText: Boolean
        get() = text.isNotEmpty()

    fun applyingManualBackspace(): RemoteDesktopVoiceUndoReceipt {
        if (enterAppended || backspaceCount <= 0) return this
        val trimmed = dropLastRemoteDesktopGrapheme(text)
        return copy(
            text = trimmed,
            backspaceCount = (backspaceCount - 1).coerceAtLeast(0),
        )
    }

    companion object {
        fun create(injectedText: String, enterAppended: Boolean): RemoteDesktopVoiceUndoReceipt? {
            val normalized = injectedText.replace("\r\n", "\n").replace('\r', '\n')
            if (normalized.isEmpty()) return null
            return RemoteDesktopVoiceUndoReceipt(
                text = normalized,
                backspaceCount = countRemoteDesktopGraphemeBackspaces(normalized),
                enterAppended = enterAppended,
            )
        }
    }
}

/**
 * Continuous multi-segment SpeechRecognizer controller for Remote Desktop 1st-level voice input.
 * Uses the system's full hybrid speech engine by default (falling back to on-device only when
 * offline), defaults to Chinese (zh-CN) with one-tap language switching, keeps listening across
 * natural thinking pauses, mutes remote PC audio bleed during capture, and flushes cleanly on release.
 */
internal class RemoteDesktopVoiceController(context: Context) : RecognitionListener {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val accumulator = RemoteDesktopVoiceSegmentAccumulator()

    private var recognizer: SpeechRecognizer? = null
    private var sessionEpoch: Int = 0
    private var consecutiveEmptySegments: Int = 0
    private var busyRetryPending: Boolean = false
    private var offlineFallbackActive: Boolean = false
    private var duckingArmed: Boolean = false
    private var pendingCommitIntent: RemoteDesktopVoiceCommitIntent = RemoteDesktopVoiceCommitIntent.Inject
    private var onCommit: ((String, RemoteDesktopVoiceCommitIntent) -> Unit)? = null
    private var onAudioDuckingChanged: ((Boolean) -> Unit)? = null

    private val finishFallbackRunnable = Runnable {
        if (phase == VoiceCapturePhase.Finishing) {
            completeSession(error = null)
        }
    }

    var phase by mutableStateOf(VoiceCapturePhase.Idle)
        private set
    var captureMode by mutableStateOf(RemoteDesktopVoiceCaptureMode.Hold)
        private set
    var holdIntent by mutableStateOf(RemoteDesktopVoiceCommitIntent.Inject)
        private set
    var liveDisplayText by mutableStateOf("")
        private set
    var errorKey by mutableStateOf<String?>(null)
        private set
    var isOnDevice by mutableStateOf(false)
        private set
    var language by mutableStateOf(OrbisVoiceLanguage.load(appContext))
        private set

    val isActive: Boolean
        get() = phase != VoiceCapturePhase.Idle

    fun cycleLanguage(): OrbisVoiceLanguage {
        val next = language.next()
        language = next
        OrbisVoiceLanguage.save(appContext, next)
        if (phase == VoiceCapturePhase.Listening) {
            accumulator.commitSegment()
            liveDisplayText = accumulator.cleanedTranscript
            offlineFallbackActive = false
            destroyRecognizer()
            scheduleNextSegment(20L)
        }
        return next
    }

    fun start(
        mode: RemoteDesktopVoiceCaptureMode,
        onAudioDuckingChanged: (Boolean) -> Unit,
        onCommit: (String, RemoteDesktopVoiceCommitIntent) -> Unit,
    ) {
        if (phase != VoiceCapturePhase.Idle) return
        sessionEpoch++
        accumulator.reset()
        consecutiveEmptySegments = 0
        busyRetryPending = false
        offlineFallbackActive = false
        captureMode = mode
        holdIntent = RemoteDesktopVoiceCommitIntent.Inject
        pendingCommitIntent = RemoteDesktopVoiceCommitIntent.Inject
        liveDisplayText = ""
        errorKey = null
        language = OrbisVoiceLanguage.load(appContext)
        this.onAudioDuckingChanged = onAudioDuckingChanged
        this.onCommit = onCommit
        setDucking(true)
        phase = VoiceCapturePhase.Listening
        startRecognizerSegment(sessionEpoch)
    }

    fun promoteToHandsFree() {
        if (phase == VoiceCapturePhase.Listening) {
            captureMode = RemoteDesktopVoiceCaptureMode.HandsFree
            holdIntent = RemoteDesktopVoiceCommitIntent.Inject
        }
    }

    fun backspaceLiveTranscript(): Boolean {
        if (phase != VoiceCapturePhase.Listening) return false
        val outcome = accumulator.deleteLastGrapheme()
        liveDisplayText = accumulator.cleanedTranscript
        if (outcome.deleted && outcome.consumedActivePartial) {
            destroyRecognizer()
            scheduleNextSegment(15L)
        }
        return outcome.deleted
    }

    fun updateHoldDrag(dx: Float, dy: Float, anchor: RemoteDesktopVoiceAnchor): Boolean {
        if (phase != VoiceCapturePhase.Listening || captureMode != RemoteDesktopVoiceCaptureMode.Hold) {
            return false
        }
        val next = resolveRemoteDesktopVoiceHoldIntent(dx = dx, dy = dy, anchor = anchor)
        if (next != holdIntent) {
            holdIntent = next
            return true
        }
        return false
    }

    fun finish(intent: RemoteDesktopVoiceCommitIntent) {
        if (phase == VoiceCapturePhase.Idle) return
        if (intent == RemoteDesktopVoiceCommitIntent.Cancel) {
            cancel()
            return
        }
        if (phase == VoiceCapturePhase.Finishing) return
        pendingCommitIntent = intent
        phase = VoiceCapturePhase.Finishing
        mainHandler.removeCallbacks(finishFallbackRunnable)
        mainHandler.postDelayed(finishFallbackRunnable, 700L)
        try {
            if (recognizer != null) {
                recognizer?.stopListening()
            } else {
                completeSession(error = null)
            }
        } catch (_: RuntimeException) {
            completeSession(error = "语音输入失败，请重试")
        }
    }

    fun cancel() {
        sessionEpoch++
        mainHandler.removeCallbacksAndMessages(null)
        destroyRecognizer()
        accumulator.reset()
        liveDisplayText = ""
        holdIntent = RemoteDesktopVoiceCommitIntent.Inject
        phase = VoiceCapturePhase.Idle
        onCommit = null
        setDucking(false)
        onAudioDuckingChanged = null
    }

    fun clearError() {
        errorKey = null
    }

    fun destroy() {
        cancel()
    }

    private fun setDucking(active: Boolean) {
        if (duckingArmed == active) return
        duckingArmed = active
        onAudioDuckingChanged?.invoke(active)
    }

    private fun destroyRecognizer() {
        val current = recognizer ?: return
        recognizer = null
        try {
            current.cancel()
        } catch (_: RuntimeException) {
        }
        try {
            current.destroy()
        } catch (_: RuntimeException) {
        }
    }

    private fun startRecognizerSegment(expectedEpoch: Int) {
        if (sessionEpoch != expectedEpoch || phase != VoiceCapturePhase.Listening) return
        destroyRecognizer()
        try {
            val (instance, onDevice) = createBestSpeechRecognizer(appContext, offlineFallbackActive)
            isOnDevice = onDevice
            recognizer = instance.also { it.setRecognitionListener(this) }
            val intent = buildBestSpeechRecognizerIntent(
                languageTag = language.resolvedLocaleTag(),
                preferOfflineFallback = offlineFallbackActive && !onDevice,
            )
            recognizer?.startListening(intent)
        } catch (_: RuntimeException) {
            completeSession(error = "语音识别暂不可用")
        }
    }

    private fun scheduleNextSegment(delayMs: Long = 35L) {
        val epoch = sessionEpoch
        mainHandler.postDelayed({
            if (sessionEpoch == epoch && phase == VoiceCapturePhase.Listening) {
                startRecognizerSegment(epoch)
            }
        }, delayMs)
    }

    override fun onReadyForSpeech(params: Bundle?) {
        busyRetryPending = false
    }

    override fun onBeginningOfSpeech() {
        busyRetryPending = false
    }

    override fun onRmsChanged(rmsdB: Float) = Unit
    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() = Unit
    override fun onEvent(eventType: Int, params: Bundle?) = Unit

    override fun onPartialResults(partialResults: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val candidate = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
            ?.firstOrNull().orEmpty()
        if (candidate.isNotBlank()) {
            accumulator.updatePartial(candidate)
            liveDisplayText = accumulator.cleanedTranscript
        }
    }

    override fun onResults(results: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val segment = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
            ?.firstOrNull()?.takeIf(String::isNotBlank)
        val added = accumulator.commitSegment(segment)
        liveDisplayText = accumulator.cleanedTranscript

        if (phase == VoiceCapturePhase.Finishing) {
            completeSession(error = null)
            return
        }

        if (added) {
            consecutiveEmptySegments = 0
        } else {
            consecutiveEmptySegments++
        }
        if (consecutiveEmptySegments >= 10) {
            completeSession(error = "未听清，请再试一次")
            return
        }
        scheduleNextSegment(25L)
    }

    override fun onError(error: Int) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val added = accumulator.commitSegment()
        liveDisplayText = accumulator.cleanedTranscript

        if (!offlineFallbackActive && isNetworkSpeechError(error) && VoiceInputController.hasOnDeviceRecognition(appContext)) {
            offlineFallbackActive = true
            if (phase == VoiceCapturePhase.Listening) {
                scheduleNextSegment(35L)
                return
            }
        }

        if (phase == VoiceCapturePhase.Finishing) {
            val message = when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "未听清，请再试一次"
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "请在系统设置中允许麦克风权限"
                else -> "语音输入失败，请重试"
            }
            completeSession(error = message)
            return
        }

        when (error) {
            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                if (added) consecutiveEmptySegments = 0 else consecutiveEmptySegments++
                if (consecutiveEmptySegments >= 10) {
                    completeSession(error = "未听清，请再试一次")
                } else {
                    scheduleNextSegment(40L)
                }
            }
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> {
                if (!busyRetryPending) {
                    busyRetryPending = true
                    scheduleNextSegment(140L)
                } else {
                    completeSession(error = "语音输入失败，请重试")
                }
            }
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
                completeSession(error = "请在系统设置中允许麦克风权限")
            }
            else -> {
                completeSession(error = "语音输入失败，请重试")
            }
        }
    }

    private fun completeSession(error: String?) {
        mainHandler.removeCallbacks(finishFallbackRunnable)
        accumulator.commitSegment()
        val cleaned = accumulator.cleanedTranscript
        val intent = pendingCommitIntent
        val callback = onCommit
        val showMissedSpeech = error != null && (error != "未听清，请再试一次" || captureMode == RemoteDesktopVoiceCaptureMode.HandsFree)

        sessionEpoch++
        destroyRecognizer()
        accumulator.reset()
        phase = VoiceCapturePhase.Idle
        liveDisplayText = ""
        holdIntent = RemoteDesktopVoiceCommitIntent.Inject
        onCommit = null
        setDucking(false)
        onAudioDuckingChanged = null

        if (cleaned.isNotEmpty() && intent != RemoteDesktopVoiceCommitIntent.Cancel) {
            errorKey = null
            callback?.invoke(cleaned, intent)
        } else if (showMissedSpeech) {
            errorKey = error
        }
    }
}

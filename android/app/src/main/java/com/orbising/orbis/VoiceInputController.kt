package com.orbising.orbis

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.text.BreakIterator
import java.util.Locale
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

internal enum class VoiceCapturePhase { Idle, Listening, Finishing }

/**
 * Cursor-anchored live dictation buffer for Chat Composer (ADR-0124).
 * When [cursorUtf16] is provided by the active editor, recognized speech splices inline with
 * smart ASCII/CJK word-boundary spacing instead of forcing a newline at the end of the draft.
 */
internal data class VoiceDictationDraft(
    val original: String,
    val cursorUtf16: Int? = null,
    val transcript: String = "",
) {
    private val clampedAnchor: Int? = cursorUtf16?.coerceIn(0, original.length)

    val text: String
        get() = splice(transcript).first

    val cursorAfterTranscript: Int
        get() = splice(transcript).second

    val prefixBeforeSpeech: String
        get() {
            val anchor = clampedAnchor
            if (anchor == null) {
                if (original.isEmpty()) return ""
                return if (original.endsWith("\n")) original else "$original\n"
            }
            val prefix = original.substring(0, anchor)
            val piece = transcript.trim()
            val leadSpace = if (
                piece.isNotEmpty() &&
                prefix.isNotEmpty() &&
                !prefix.last().isWhitespace() &&
                isAsciiWordBoundaryChar(prefix.last()) &&
                isAsciiWordStartChar(piece.first())
            ) {
                " "
            } else {
                ""
            }
            return prefix + leadSpace
        }

    val suffixAfterSpeech: String
        get() {
            val anchor = clampedAnchor ?: return ""
            val suffix = original.substring(anchor)
            val piece = transcript.trim()
            val trailSpace = if (
                piece.isNotEmpty() &&
                suffix.isNotEmpty() &&
                !suffix.first().isWhitespace() &&
                isAsciiWordBoundaryChar(piece.last()) &&
                isAsciiWordStartChar(suffix.first())
            ) {
                " "
            } else {
                ""
            }
            return trailSpace + suffix
        }

    fun updating(candidate: String): VoiceDictationDraft {
        val trimmed = candidate.trim()
        return if (trimmed.isEmpty()) this else copy(transcript = trimmed)
    }

    fun replacingTranscript(replacement: String): String = splice(replacement).first

    fun cursorAfterTranscript(replacement: String): Int = splice(replacement).second

    private fun splice(rawPiece: String): Pair<String, Int> {
        val piece = rawPiece.trim()
        if (piece.isEmpty()) {
            return original to (clampedAnchor ?: original.length)
        }
        val anchor = clampedAnchor
        if (anchor == null) {
            val separator = if (original.isEmpty() || original.endsWith("\n")) "" else "\n"
            val combined = original + separator + piece
            return combined to combined.length
        }
        val prefix = original.substring(0, anchor)
        val suffix = original.substring(anchor)
        val leadSpace = if (
            prefix.isNotEmpty() &&
            !prefix.last().isWhitespace() &&
            isAsciiWordBoundaryChar(prefix.last()) &&
            isAsciiWordStartChar(piece.first())
        ) {
            " "
        } else {
            ""
        }
        val trailSpace = if (
            suffix.isNotEmpty() &&
            !suffix.first().isWhitespace() &&
            isAsciiWordBoundaryChar(piece.last()) &&
            isAsciiWordStartChar(suffix.first())
        ) {
            " "
        } else {
            ""
        }
        val headAndPiece = prefix + leadSpace + piece
        return (headAndPiece + trailSpace + suffix) to headAndPiece.length
    }
}

internal fun normalizeVoiceRmsLevel(dBfs: Float): Float {
    if (!dBfs.isFinite()) return 0f
    val floorDb = -52f
    val ceilDb = -11f
    val clamped = dBfs.coerceIn(floorDb, ceilDb)
    return (clamped - floorDb) / (ceilDb - floorDb)
}

internal fun normalizeSpeechRecognizerRms(rmsdB: Float): Float {
    if (!rmsdB.isFinite()) return 0f
    val floorDb = -2f
    val ceilDb = 10f
    val clamped = rmsdB.coerceIn(floorDb, ceilDb)
    return (clamped - floorDb) / (ceilDb - floorDb)
}

internal fun smoothVoiceAudioLevel(previous: Float, target: Float): Float {
    val clamped = target.coerceIn(0f, 1f)
    val alpha = if (clamped > previous) 0.52f else 0.24f
    return previous + (clamped - previous) * alpha
}

/**
 * Auto-ranging acoustic voiceprint meter across heterogeneous Android OEM RecognitionServices:
 * - Adapts online across negative dBFS (-55..0), AOSP relative dB (-2..+10), and 0..30 / 0..100 integer scales.
 * - Synthesizes natural syllable-cadence energy impulses when an OEM service streams text partials
 *   without emitting dynamic [RecognitionListener.onRmsChanged] samples, decaying smoothly on 90ms ticks.
 */
internal class OrbisAdaptiveVoiceMeter {
    private var noiseFloor = Float.NaN
    private var speechPeak = Float.NaN
    private var firstRmsValue = Float.NaN
    private var sawDynamicRms = false
    private var lastDynamicRmsAtMs = -10_000L
    private var syntheticImpulse = 0f
    private var smoothedLevel = 0f

    val currentLevel: Float
        get() = smoothedLevel

    fun reset(initialLevel: Float = 0.06f) {
        noiseFloor = Float.NaN
        speechPeak = Float.NaN
        firstRmsValue = Float.NaN
        sawDynamicRms = false
        lastDynamicRmsAtMs = -10_000L
        syntheticImpulse = initialLevel.coerceIn(0f, 1f)
        smoothedLevel = syntheticImpulse
    }

    fun onRmsSample(rmsdB: Float, nowMs: Long): Float {
        if (!rmsdB.isFinite()) return smoothedLevel
        val sample = rmsdB.coerceIn(-90f, 120f)
        if (firstRmsValue.isNaN()) {
            firstRmsValue = sample
        } else if (abs(sample - firstRmsValue) >= 0.35f) {
            sawDynamicRms = true
        }

        if (noiseFloor.isNaN()) {
            when {
                sample < -5f -> {
                    noiseFloor = sample.coerceAtLeast(-68f)
                    speechPeak = (sample + 18f).coerceAtMost(-4f)
                }
                sample > 14f -> {
                    noiseFloor = min(sample, 4f)
                    speechPeak = max(sample * 1.25f, 28f)
                }
                else -> {
                    noiseFloor = min(sample, -1.0f)
                    speechPeak = max(sample + 6.0f, 8.5f)
                }
            }
        } else {
            noiseFloor = if (sample < noiseFloor) {
                noiseFloor + (sample - noiseFloor) * 0.38f
            } else {
                noiseFloor + (sample - noiseFloor) * 0.022f
            }
            speechPeak = if (sample > speechPeak) {
                speechPeak + (sample - speechPeak) * 0.52f
            } else {
                val minAllowedPeak = noiseFloor + minimumDynamicSpan(noiseFloor, speechPeak)
                max(minAllowedPeak, speechPeak - (speechPeak - sample) * 0.015f)
            }
        }

        val minSpan = minimumDynamicSpan(noiseFloor, speechPeak)
        val effectivePeak = max(speechPeak, noiseFloor + minSpan)
        val rawLinear = ((sample - noiseFloor) / (effectivePeak - noiseFloor)).coerceIn(0f, 1f)
        val gatedLinear = ((rawLinear - 0.08f) / 0.92f).coerceIn(0f, 1f)
        val perceptual = if (gatedLinear <= 0.01f) 0f else gatedLinear.pow(0.74f).coerceIn(0f, 1f)

        if (sawDynamicRms) {
            lastDynamicRmsAtMs = nowMs
        }
        val target = if (sawDynamicRms) {
            max(perceptual, syntheticImpulse * 0.55f)
        } else {
            syntheticImpulse
        }
        syntheticImpulse *= 0.86f
        smoothedLevel = smoothVoiceAudioLevel(smoothedLevel, target)
        return smoothedLevel
    }

    fun onSpeechActivity(deltaChars: Int = 1, nowMs: Long): Float {
        val boost = (0.48f + min(deltaChars.coerceAtLeast(1), 6) * 0.075f).coerceIn(0.48f, 0.94f)
        syntheticImpulse = max(syntheticImpulse, boost)
        val rmsRecentlyActive = sawDynamicRms && (nowMs - lastDynamicRmsAtMs) <= 220L
        val target = if (rmsRecentlyActive) {
            max(smoothedLevel, boost * 0.62f)
        } else {
            syntheticImpulse
        }
        smoothedLevel = smoothVoiceAudioLevel(smoothedLevel, target)
        return smoothedLevel
    }

    fun onTickDecay(nowMs: Long): Float {
        syntheticImpulse = (syntheticImpulse * 0.72f).let { if (it < 0.02f) 0f else it }
        val rmsSilent = !sawDynamicRms || (nowMs - lastDynamicRmsAtMs) > 180L
        if (rmsSilent) {
            val target = max(0.02f, syntheticImpulse)
            smoothedLevel = smoothVoiceAudioLevel(smoothedLevel, target)
        }
        return smoothedLevel
    }

    private fun minimumDynamicSpan(floor: Float, peak: Float): Float = when {
        floor < -8f -> max(11f, abs(floor) * 0.22f)
        peak > 16f -> max(18f, peak * 0.45f)
        else -> 4.2f
    }
}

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
    "OrbisHost",
    "agyDesktop",
    "geminiWeb",
    "Gemini Web",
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
            addToken(trimmed)
            val parts = trimmed.split('/', '\\').filter { it.isNotBlank() }
            parts.takeLast(2).forEach(::addToken)
        }
    }
    for (term in DEFAULT_DEVELOPER_VOICE_HINTS) {
        addToken(term)
    }
    return seen.toList()
}

private const val EXTRA_BIASING_STRINGS_KEY = "android.speech.extra.BIASING_STRINGS"
private const val EXTRA_UNSTABLE_TEXT_KEY = "android.speech.extra.UNSTABLE_TEXT"
private const val EXTRA_DICTATION_MODE_KEY = "android.speech.extra.DICTATION_MODE"
private const val OEM_NEXT_UTTERANCE_DELAY_MS = 140L
private const val OEM_SEGMENT_RELEASE_DELAY_MS = 260L
private const val OEM_READY_WATCHDOG_MS = 2600L

internal data class LiveSpeechPartialParts(
    val stable: String,
    val unstable: String,
    val combined: String,
) {
    val isNotBlank: Boolean
        get() = combined.isNotBlank()
}

internal fun joinLiveStableAndUnstable(rawStable: String, rawUnstable: String): LiveSpeechPartialParts {
    val stable = rawStable.trim()
    val unstable = rawUnstable.trim()
    if (stable.isEmpty() && unstable.isEmpty()) {
        return LiveSpeechPartialParts("", "", "")
    }
    if (stable.isEmpty()) {
        return LiveSpeechPartialParts("", unstable, unstable)
    }
    if (unstable.isEmpty() || stable == unstable || stable.endsWith(unstable)) {
        return LiveSpeechPartialParts(stable, "", stable)
    }
    if (unstable.startsWith(stable)) {
        val tail = unstable.removePrefix(stable).trimStart()
        return LiveSpeechPartialParts(stable, tail, unstable)
    }
    val sep = if (isAsciiWordBoundaryChar(stable.last()) && isAsciiWordStartChar(unstable.first())) " " else ""
    return LiveSpeechPartialParts(stable, unstable, "$stable$sep$unstable")
}

private fun extractSpeechBundleFirstString(bundle: Bundle?, key: String): String {
    if (bundle == null || !bundle.containsKey(key)) return ""
    bundle.getStringArrayList(key)?.firstOrNull { !it.isNullOrBlank() }?.let { return it }
    bundle.getStringArray(key)?.firstOrNull { !it.isNullOrBlank() }?.let { return it }
    bundle.getCharSequenceArrayList(key)?.firstOrNull { !it.isNullOrBlank() }?.let { return it.toString() }
    bundle.getCharSequence(key)?.toString()?.takeIf { it.isNotBlank() }?.let { return it }
    return ""
}

private fun extractRecognitionPartsString(bundle: Bundle?): String {
    if (bundle == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return ""
    if (!bundle.containsKey(SpeechRecognizer.RECOGNITION_PARTS)) return ""
    val parts = runCatching {
        bundle.getParcelableArrayList(
            SpeechRecognizer.RECOGNITION_PARTS,
            android.speech.RecognitionPart::class.java,
        )
    }.getOrNull() ?: return ""
    if (parts.isEmpty()) return ""
    val pieces = parts.mapNotNull { part ->
        (part.formattedText ?: part.rawText)?.takeIf { it.isNotBlank() }
    }
    return joinRemoteDesktopVoiceSegments(pieces)
}

internal fun extractLiveSpeechPartialParts(bundle: Bundle?): LiveSpeechPartialParts {
    if (bundle == null) return LiveSpeechPartialParts("", "", "")
    val stablePrimary = extractSpeechBundleFirstString(bundle, SpeechRecognizer.RESULTS_RECOGNITION)
        .ifBlank { extractRecognitionPartsString(bundle) }
    val unstableTail = extractSpeechBundleFirstString(bundle, EXTRA_UNSTABLE_TEXT_KEY)
        .ifBlank { extractSpeechBundleFirstString(bundle, "unstable_text") }
        .ifBlank { extractSpeechBundleFirstString(bundle, "partial_results") }
        .ifBlank { extractSpeechBundleFirstString(bundle, "partial_text") }
    return joinLiveStableAndUnstable(stablePrimary, unstableTail)
}

internal enum class ChatVoiceHoldAction {
    DropToDraft,
    Cancel,
    SendDirect,
}

internal fun resolveChatVoiceHoldAction(
    dxDp: Float,
    dyDp: Float,
    fromFullWidthBar: Boolean = true,
    allowDirectSend: Boolean = true,
): ChatVoiceHoldAction {
    if (dxDp <= -46f || (dyDp <= -58f && dxDp <= (if (fromFullWidthBar) -14f else -28f))) {
        return ChatVoiceHoldAction.Cancel
    }
    if (allowDirectSend) {
        if (fromFullWidthBar) {
            if (dxDp >= 46f || (dyDp <= -58f && dxDp >= 18f)) {
                return ChatVoiceHoldAction.SendDirect
            }
        } else {
            if (dxDp >= 38f || (dyDp <= -50f && dxDp > -24f)) {
                return ChatVoiceHoldAction.SendDirect
            }
        }
    }
    return ChatVoiceHoldAction.DropToDraft
}

internal fun resolveRemoteDesktopHoldBarIntent(
    dxDp: Float,
    dyDp: Float,
    dockSide: Int = 1,
): RemoteDesktopVoiceCommitIntent {
    val inwardDx = if (dockSide >= 0) -dxDp else dxDp
    if (inwardDx >= 46f || dyDp >= 52f) {
        return RemoteDesktopVoiceCommitIntent.Cancel
    }
    if (dyDp <= -42f || inwardDx <= -46f) {
        return RemoteDesktopVoiceCommitIntent.InjectAndEnter
    }
    return RemoteDesktopVoiceCommitIntent.Inject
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
    callingPackage: String,
    languageTag: String,
    preferOfflineFallback: Boolean,
    contextualStrings: List<String> = emptyList(),
    compatMinimalIntent: Boolean = false,
): Intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
    putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, callingPackage)
    putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
    putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
    putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, languageTag)
    putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
    putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
    if (!compatMinimalIntent) {
        putExtra(EXTRA_DICTATION_MODE_KEY, true)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 5000L)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 3500L)
        putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 20000L)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // FORMATTING_OPTIMIZE_LATENCY streams partial tokens immediately as each syllable is spoken,
            // whereas FORMATTING_OPTIMIZE_QUALITY holds tokens back until full sentence boundaries!
            putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_LATENCY)
            if (contextualStrings.isNotEmpty()) {
                putStringArrayListExtra(EXTRA_BIASING_STRINGS_KEY, ArrayList(contextualStrings.take(64)))
            }
        }
    }
    if (preferOfflineFallback) {
        putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
    }
}

/**
 * Zero-disk in-memory 16kHz mono PCM capture used strictly when the user opts into isolated Cloud Voice BYOK.
 * Computes live RMS dBFS every ~40ms for the 4-bar waveform and caps audio at 90s (~2.88 MB RAM).
 */
private class OrbisInMemoryPcmRecorder(
    private val onLevel: (Float) -> Unit,
) {
    companion object {
        private const val SAMPLE_RATE = 16_000
        private const val MAX_SAMPLES = SAMPLE_RATE * 90
    }

    @Volatile
    private var running = false
    private var record: AudioRecord? = null
    private var thread: Thread? = null
    private val lock = Any()
    private var buffer = ShortArray(SAMPLE_RATE * 12)
    private var size = 0

    @SuppressLint("MissingPermission")
    fun start(): Boolean {
        stopAndReset()
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) return false
        val rec = runCatching {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                max(minBuf * 2, 2560),
            )
        }.getOrNull() ?: return false
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            runCatching { rec.release() }
            return false
        }
        val started = runCatching {
            rec.startRecording()
            rec.recordingState == AudioRecord.RECORDSTATE_RECORDING
        }.getOrDefault(false)
        if (!started) {
            runCatching { rec.release() }
            return false
        }
        record = rec
        running = true
        thread = Thread({
            val chunk = ShortArray(640) // 40ms @ 16kHz
            while (running) {
                val n = runCatching { rec.read(chunk, 0, chunk.size) }.getOrDefault(-1)
                if (n <= 0) continue
                var sumSq = 0.0
                for (i in 0 until n) {
                    val v = chunk[i] / 32768.0
                    sumSq += v * v
                }
                val rms = sqrt(sumSq / n.toDouble()).toFloat()
                val db = if (rms > 1e-5f) (20.0 * log10(rms.toDouble())).toFloat() else -60f
                onLevel(normalizeVoiceRmsLevel(db))
                synchronized(lock) {
                    val writable = min(n, MAX_SAMPLES - size)
                    if (writable > 0) {
                        if (size + writable > buffer.size) {
                            val nextCap = min(MAX_SAMPLES, max(buffer.size * 2, size + writable))
                            buffer = buffer.copyOf(nextCap)
                        }
                        System.arraycopy(chunk, 0, buffer, size, writable)
                        size += writable
                    }
                }
            }
        }, "orbis-cloud-voice-pcm").apply {
            isDaemon = true
            start()
        }
        return true
    }

    fun stopAndTakeWav(): ByteArray? {
        running = false
        val rec = record
        record = null
        runCatching { rec?.stop() }
        runCatching { thread?.join(350L) }
        thread = null
        runCatching { rec?.release() }
        val samples = synchronized(lock) {
            val out = if (size > 0) buffer.copyOf(size) else ShortArray(0)
            size = 0
            out
        }
        return if (samples.size >= 1600) OrbisVoiceWavEncoder.encode16kMonoPcm(samples) else null
    }

    fun stopAndReset() {
        running = false
        val rec = record
        record = null
        runCatching { rec?.stop() }
        runCatching { thread?.join(200L) }
        thread = null
        runCatching { rec?.release() }
        synchronized(lock) { size = 0 }
    }
}

/**
 * Unified Dual-Mode (Hold + Tap-to-HandsFree) voice-input controller for Chat Composer (ADR-0124).
 * - Default ($0, 0 MB): System hybrid SpeechRecognizer with workspace biasing strings + <0.5ms VoiceWorkspaceAligner.
 * - Optional isolated Cloud Voice BYOK: In-memory 16kHz WAV -> Keep-Alive HTTPS `/audio/transcriptions` +
 *   conditional self-correction + in-memory retry buffer so speech is never lost on transient network timeouts.
 */
internal class VoiceInputController(context: Context) : RecognitionListener {
    companion object {
        fun hasOnDeviceRecognition(context: Context): Boolean =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
    }

    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val accumulator = RemoteDesktopVoiceSegmentAccumulator()
    private val voiceMeter = OrbisAdaptiveVoiceMeter()
    private var lastMeteredPreviewLength = 0

    private var recognizer: SpeechRecognizer? = null
    private var pcmRecorder: OrbisInMemoryPcmRecorder? = null
    private var cloudJob: Job? = null
    private var activeCloudCredentials: OrbisCloudVoiceStoredCredentials? = null
    private var activeWorkspaceContext: OrbisVoiceWorkspaceContext = OrbisVoiceWorkspaceContext.Empty
    private var activeContextualStrings: List<String> = emptyList()
    private var dictationDraft = VoiceDictationDraft("")
    private var onLiveDraft: ((String, Int) -> Unit)? = null
    private var onComplete: ((VoiceWorkspaceAlignOutcome, String, Int, String) -> Unit)? = null
    private var pendingAfterCommit: (() -> Unit)? = null

    private var lastRetryWavBytes: ByteArray? = null
    private var lastRetryDraft = VoiceDictationDraft("")
    private var lastRetryContext: OrbisVoiceWorkspaceContext = OrbisVoiceWorkspaceContext.Empty
    private var lastRetryHints: List<String> = emptyList()
    private var lastRetryOnComplete: ((VoiceWorkspaceAlignOutcome, String, Int, String) -> Unit)? = null

    private var sessionEpoch: Int = 0
    private var sessionStartedAtMs: Long = 0L
    private var lastSpeechActivityMs: Long = 0L
    private var consecutiveEmptySegments: Int = 0
    private var transientErrorCount: Int = 0
    private var fallbackLocaleOverride: String? = null
    private var offlineFallbackActive: Boolean = false
    private var compatMinimalIntent: Boolean = false
    private var everReadyInSession: Boolean = false
    private var pendingSegmentRunnable: Runnable? = null
    private var readyWatchdogRunnable: Runnable? = null

    private val elapsedTicker = object : Runnable {
        override fun run() {
            if (phase == VoiceCapturePhase.Listening) {
                val now = SystemClock.uptimeMillis()
                elapsedSeconds = ((now - sessionStartedAtMs) / 1000L).toInt().coerceAtLeast(0)
                if (activeCloudCredentials == null) {
                    audioLevel = voiceMeter.onTickDecay(now)
                } else {
                    audioLevel = smoothVoiceAudioLevel(audioLevel, 0.03f)
                }
                mainHandler.postDelayed(this, 90L)
            }
        }
    }

    private val finishFallbackRunnable = Runnable {
        if (phase == VoiceCapturePhase.Finishing && activeCloudCredentials == null) {
            completeRecognizerSession(error = null)
        }
    }

    var phase by mutableStateOf(VoiceCapturePhase.Idle)
        private set
    var captureMode by mutableStateOf(RemoteDesktopVoiceCaptureMode.Hold)
        private set
    var holdAction by mutableStateOf(ChatVoiceHoldAction.DropToDraft)
        private set
    val holdCancelArmed: Boolean
        get() = holdAction == ChatVoiceHoldAction.Cancel
    val holdSendArmed: Boolean
        get() = holdAction == ChatVoiceHoldAction.SendDirect
    var transcript by mutableStateOf("")
        private set
    var liveDraftPrefix by mutableStateOf("")
        private set
    var liveDraftSuffix by mutableStateOf("")
        private set
    var liveUnstableTail by mutableStateOf("")
        private set
    var errorKey by mutableStateOf<String?>(null)
        private set
    var isOnDevice by mutableStateOf(false)
        private set
    var usingCloudVoice by mutableStateOf(false)
        private set
    var audioLevel by mutableFloatStateOf(0f)
        private set
    var elapsedSeconds by mutableIntStateOf(0)
        private set
    var canRetryCloudVoice by mutableStateOf(false)
        private set
    var language by mutableStateOf(OrbisVoiceLanguage.load(appContext))
        private set

    val isActive: Boolean
        get() = phase != VoiceCapturePhase.Idle

    fun cycleLanguage(): OrbisVoiceLanguage {
        val next = language.next()
        language = next
        OrbisVoiceLanguage.save(appContext, next)
        if (phase == VoiceCapturePhase.Listening && activeCloudCredentials == null) {
            accumulator.commitSegment()
            transcript = accumulator.alignedTranscript(activeWorkspaceContext)
            lastSpeechActivityMs = SystemClock.uptimeMillis()
            transientErrorCount = 0
            fallbackLocaleOverride = null
            offlineFallbackActive = false
            tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
        }
        return next
    }

    fun start(
        mode: RemoteDesktopVoiceCaptureMode = RemoteDesktopVoiceCaptureMode.Hold,
        originalText: String = "",
        cursorUtf16: Int? = null,
        workspaceContext: OrbisVoiceWorkspaceContext = OrbisVoiceWorkspaceContext.Empty,
        extraHints: List<String> = emptyList(),
        onLiveDraft: ((text: String, cursorUtf16: Int) -> Unit)? = null,
        onComplete: (outcome: VoiceWorkspaceAlignOutcome, finalDraft: String, finalCursorUtf16: Int, rawDraft: String) -> Unit,
    ) {
        if (phase != VoiceCapturePhase.Idle) return
        sessionEpoch++
        cloudJob?.cancel()
        cancelPendingSegmentTimers()
        clearRetryBuffer()
        accumulator.reset()
        consecutiveEmptySegments = 0
        transientErrorCount = 0
        fallbackLocaleOverride = null
        offlineFallbackActive = false
        compatMinimalIntent = false
        everReadyInSession = false
        pendingAfterCommit = null
        captureMode = mode
        holdAction = ChatVoiceHoldAction.DropToDraft
        transcript = ""
        errorKey = null
        voiceMeter.reset(0.06f)
        lastMeteredPreviewLength = 0
        audioLevel = voiceMeter.currentLevel
        elapsedSeconds = 0
        val now = SystemClock.uptimeMillis()
        sessionStartedAtMs = now
        lastSpeechActivityMs = now
        language = OrbisVoiceLanguage.load(appContext)

        dictationDraft = VoiceDictationDraft(original = originalText, cursorUtf16 = cursorUtf16)
        liveDraftPrefix = dictationDraft.prefixBeforeSpeech
        liveDraftSuffix = dictationDraft.suffixAfterSpeech
        liveUnstableTail = ""
        activeWorkspaceContext = workspaceContext
        activeContextualStrings = buildOrbisVoiceContextualStrings(
            extraHints = workspaceContext.files + workspaceContext.branches + extraHints,
        )
        this.onLiveDraft = onLiveDraft
        this.onComplete = onComplete

        val storedCloud = OrbisCloudVoiceStore.load(appContext)
            ?.takeIf { it.config.isUsable && it.apiKey.isNotBlank() }
        activeCloudCredentials = storedCloud
        usingCloudVoice = storedCloud != null
        phase = VoiceCapturePhase.Listening
        mainHandler.removeCallbacks(elapsedTicker)
        mainHandler.postDelayed(elapsedTicker, 90L)

        if (storedCloud != null) {
            val recorder = OrbisInMemoryPcmRecorder { targetLevel ->
                mainHandler.post {
                    if (phase == VoiceCapturePhase.Listening) {
                        audioLevel = smoothVoiceAudioLevel(audioLevel, targetLevel)
                    }
                }
            }
            if (recorder.start()) {
                pcmRecorder = recorder
                return
            }
            // Hardware AudioRecord busy/unavailable: gracefully fall back to OS SpeechRecognizer
            activeCloudCredentials = null
            usingCloudVoice = false
        }
        startFreshRecognizerSegment(sessionEpoch)
    }

    fun promoteToHandsFree() {
        if (phase == VoiceCapturePhase.Listening) {
            captureMode = RemoteDesktopVoiceCaptureMode.HandsFree
            holdAction = ChatVoiceHoldAction.DropToDraft
            lastSpeechActivityMs = SystemClock.uptimeMillis()
        }
    }

    fun updateHoldDrag(
        dxDp: Float,
        dyDp: Float,
        fromFullWidthBar: Boolean = true,
        allowDirectSend: Boolean = true,
    ): Boolean {
        if (phase != VoiceCapturePhase.Listening || captureMode != RemoteDesktopVoiceCaptureMode.Hold) {
            return false
        }
        val next = resolveChatVoiceHoldAction(
            dxDp = dxDp,
            dyDp = dyDp,
            fromFullWidthBar = fromFullWidthBar,
            allowDirectSend = allowDirectSend,
        )
        if (next != holdAction) {
            holdAction = next
            return true
        }
        return false
    }

    fun stop(onAfterCommit: (() -> Unit)? = null) {
        if (phase != VoiceCapturePhase.Listening) return
        if (holdCancelArmed && captureMode == RemoteDesktopVoiceCaptureMode.Hold) {
            cancel()
            return
        }
        cancelPendingSegmentTimers()
        pendingAfterCommit = onAfterCommit
        phase = VoiceCapturePhase.Finishing
        audioLevel = 0f
        mainHandler.removeCallbacks(elapsedTicker)

        val cloudCreds = activeCloudCredentials
        val recorder = pcmRecorder
        if (cloudCreds != null && recorder != null) {
            pcmRecorder = null
            val epoch = sessionEpoch
            val draftSnap = dictationDraft
            val ctxSnap = activeWorkspaceContext
            val hintsSnap = activeContextualStrings
            val completeCb = onComplete
            cloudJob = scope.launch {
                val wav = kotlinx.coroutines.withContext(Dispatchers.IO) { recorder.stopAndTakeWav() }
                if (sessionEpoch != epoch) return@launch
                if (wav == null) {
                    finishIdleWithError("未听清，请再试一次")
                    return@launch
                }
                runCloudTranscription(
                    epoch = epoch,
                    wav = wav,
                    credentials = cloudCreds,
                    draftSnap = draftSnap,
                    workspaceContext = ctxSnap,
                    hints = hintsSnap,
                    completeCb = completeCb,
                )
            }
            return
        }

        mainHandler.removeCallbacks(finishFallbackRunnable)
        mainHandler.postDelayed(finishFallbackRunnable, 700L)
        try {
            if (recognizer != null) {
                recognizer?.stopListening()
            } else {
                completeRecognizerSession(error = null)
            }
        } catch (_: RuntimeException) {
            completeRecognizerSession(error = null)
        }
    }

    fun retryCloudTranscription() {
        if (phase != VoiceCapturePhase.Idle) return
        val wav = lastRetryWavBytes ?: return
        val storedCloud = OrbisCloudVoiceStore.load(appContext)
            ?.takeIf { it.config.isUsable && it.apiKey.isNotBlank() }
        if (storedCloud == null) {
            clearRetryBuffer()
            errorKey = "云语音密钥未配置"
            return
        }
        sessionEpoch++
        val epoch = sessionEpoch
        errorKey = null
        usingCloudVoice = true
        phase = VoiceCapturePhase.Finishing
        val draftSnap = lastRetryDraft
        val ctxSnap = lastRetryContext
        val hintsSnap = lastRetryHints
        val completeCb = lastRetryOnComplete
        cloudJob = scope.launch {
            runCloudTranscription(
                epoch = epoch,
                wav = wav,
                credentials = storedCloud,
                draftSnap = draftSnap,
                workspaceContext = ctxSnap,
                hints = hintsSnap,
                completeCb = completeCb,
            )
        }
    }

    fun dismissError() {
        errorKey = null
        clearRetryBuffer()
    }

    fun cancel() {
        val restoreCb = onLiveDraft
        val restoreText = dictationDraft.original
        val restoreCursor = dictationDraft.cursorUtf16 ?: restoreText.length
        val hadTranscript = dictationDraft.transcript.isNotEmpty()

        sessionEpoch++
        cloudJob?.cancel()
        cloudJob = null
        cancelPendingSegmentTimers()
        mainHandler.removeCallbacksAndMessages(null)
        pcmRecorder?.stopAndReset()
        pcmRecorder = null
        destroyRecognizer()
        accumulator.reset()
        clearRetryBuffer()
        activeCloudCredentials = null
        onLiveDraft = null
        onComplete = null
        pendingAfterCommit = null
        holdAction = ChatVoiceHoldAction.DropToDraft
        audioLevel = 0f
        elapsedSeconds = 0
        phase = VoiceCapturePhase.Idle
        transcript = ""
        liveDraftPrefix = ""
        liveDraftSuffix = ""
        liveUnstableTail = ""
        errorKey = null

        if (hadTranscript) {
            restoreCb?.invoke(restoreText, restoreCursor)
        }
    }

    fun destroy() {
        cancel()
        scope.cancel()
    }

    private suspend fun runCloudTranscription(
        epoch: Int,
        wav: ByteArray,
        credentials: OrbisCloudVoiceStoredCredentials,
        draftSnap: VoiceDictationDraft,
        workspaceContext: OrbisVoiceWorkspaceContext,
        hints: List<String>,
        completeCb: ((VoiceWorkspaceAlignOutcome, String, Int, String) -> Unit)?,
    ) {
        try {
            val outcome = OrbisCloudVoiceClient.transcribeAndAlign(
                wavData = wav,
                credentials = credentials,
                workspaceContext = workspaceContext,
                hintTerms = hints,
            )
            if (sessionEpoch != epoch) return
            val afterCb = pendingAfterCommit
            clearRetryBuffer()
            activeCloudCredentials = null
            onLiveDraft = null
            onComplete = null
            pendingAfterCommit = null
            phase = VoiceCapturePhase.Idle
            transcript = outcome.text
            errorKey = null
            val finalDraft = draftSnap.replacingTranscript(outcome.text)
            val finalCursor = draftSnap.cursorAfterTranscript(outcome.text)
            val rawDraft = draftSnap.replacingTranscript(outcome.rawTranscript)
            completeCb?.invoke(outcome, finalDraft, finalCursor, rawDraft)
            afterCb?.invoke()
        } catch (_: Throwable) {
            if (sessionEpoch != epoch) return
            lastRetryWavBytes = wav
            lastRetryDraft = draftSnap
            lastRetryContext = workspaceContext
            lastRetryHints = hints
            lastRetryOnComplete = completeCb
            canRetryCloudVoice = true
            activeCloudCredentials = null
            onLiveDraft = null
            onComplete = null
            pendingAfterCommit = null
            phase = VoiceCapturePhase.Idle
            errorKey = "云语音连接超时，可点重转"
        }
    }

    private fun clearRetryBuffer() {
        lastRetryWavBytes = null
        lastRetryOnComplete = null
        canRetryCloudVoice = false
    }

    private fun finishIdleWithError(message: String?) {
        sessionEpoch++
        activeCloudCredentials = null
        onLiveDraft = null
        onComplete = null
        pendingAfterCommit = null
        audioLevel = 0f
        phase = VoiceCapturePhase.Idle
        errorKey = message
    }

    private fun cancelPendingSegmentTimers() {
        pendingSegmentRunnable?.let(mainHandler::removeCallbacks)
        pendingSegmentRunnable = null
        readyWatchdogRunnable?.let(mainHandler::removeCallbacks)
        readyWatchdogRunnable = null
    }

    private fun armReadyWatchdog(expectedEpoch: Int) {
        readyWatchdogRunnable?.let(mainHandler::removeCallbacks)
        val watchdog = Runnable {
            readyWatchdogRunnable = null
            if (sessionEpoch == expectedEpoch && phase == VoiceCapturePhase.Listening) {
                tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
            }
        }
        readyWatchdogRunnable = watchdog
        mainHandler.postDelayed(watchdog, OEM_READY_WATCHDOG_MS)
    }

    private fun markSegmentAlive() {
        readyWatchdogRunnable?.let(mainHandler::removeCallbacks)
        readyWatchdogRunnable = null
        everReadyInSession = true
        transientErrorCount = 0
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

    private fun startFreshRecognizerSegment(expectedEpoch: Int) {
        if (sessionEpoch != expectedEpoch || phase != VoiceCapturePhase.Listening) return
        cancelPendingSegmentTimers()
        destroyRecognizer()
        val instance = try {
            val (created, onDevice) = createBestSpeechRecognizer(appContext, offlineFallbackActive)
            isOnDevice = onDevice
            created.also { it.setRecognitionListener(this) }
        } catch (_: RuntimeException) {
            if (offlineFallbackActive) {
                offlineFallbackActive = false
                tearDownAndScheduleNextSegment(delayMs = 300L)
            } else if (captureMode == RemoteDesktopVoiceCaptureMode.Hold || everReadyInSession || accumulator.combinedTranscript.isNotBlank()) {
                tearDownAndScheduleNextSegment(delayMs = 450L)
            } else {
                completeRecognizerSession(error = "语音识别暂不可用")
            }
            return
        }
        recognizer = instance
        try {
            val localeTag = fallbackLocaleOverride ?: language.resolvedLocaleTag()
            val intent = buildBestSpeechRecognizerIntent(
                callingPackage = appContext.packageName,
                languageTag = localeTag,
                preferOfflineFallback = offlineFallbackActive && !isOnDevice,
                contextualStrings = activeContextualStrings,
                compatMinimalIntent = compatMinimalIntent,
            )
            instance.startListening(intent)
            armReadyWatchdog(expectedEpoch)
        } catch (_: RuntimeException) {
            compatMinimalIntent = true
            offlineFallbackActive = false
            tearDownAndScheduleNextSegment(delayMs = 320L)
        }
    }

    private fun tearDownAndScheduleNextSegment(delayMs: Long = OEM_SEGMENT_RELEASE_DELAY_MS) {
        val epoch = sessionEpoch
        cancelPendingSegmentTimers()
        // Immediately destroy the finished/faulted SpeechRecognizer BEFORE waiting [delayMs]
        // so Xiaomi HyperOS / Chinese OEM RecognitionServices unbind and release AudioRecord
        // over Binder IPC during the cooldown rather than colliding 0ms before startListening().
        destroyRecognizer()
        val next = Runnable {
            pendingSegmentRunnable = null
            if (sessionEpoch == epoch && phase == VoiceCapturePhase.Listening) {
                startFreshRecognizerSegment(epoch)
            }
        }
        pendingSegmentRunnable = next
        mainHandler.postDelayed(next, delayMs)
    }

    private fun publishLiveRecognizerPreview() {
        val livePreview = accumulator.livePreviewTranscript(activeWorkspaceContext)
        liveUnstableTail = accumulator.liveUnstableTail
        if (livePreview.isNotEmpty()) {
            transcript = livePreview
            dictationDraft = dictationDraft.updating(livePreview)
            liveDraftPrefix = dictationDraft.prefixBeforeSpeech
            liveDraftSuffix = dictationDraft.suffixAfterSpeech
            onLiveDraft?.invoke(dictationDraft.text, dictationDraft.cursorAfterTranscript)
        } else {
            transcript = ""
            liveDraftPrefix = dictationDraft.prefixBeforeSpeech
            liveDraftSuffix = dictationDraft.suffixAfterSpeech
        }
    }

    private fun hasExceededHandsFreeQuietWindow(): Boolean {
        if (captureMode == RemoteDesktopVoiceCaptureMode.Hold) return false
        return SystemClock.uptimeMillis() - lastSpeechActivityMs >= 90_000L
    }

    override fun onReadyForSpeech(params: Bundle?) {
        markSegmentAlive()
    }

    override fun onBeginningOfSpeech() {
        markSegmentAlive()
        val now = SystemClock.uptimeMillis()
        lastSpeechActivityMs = now
        if (phase == VoiceCapturePhase.Listening) {
            audioLevel = voiceMeter.onSpeechActivity(deltaChars = 2, nowMs = now)
        }
    }

    override fun onRmsChanged(rmsdB: Float) {
        if (phase == VoiceCapturePhase.Listening) {
            val now = SystemClock.uptimeMillis()
            val metered = voiceMeter.onRmsSample(rmsdB, now)
            if (metered > 0.14f) {
                markSegmentAlive()
                lastSpeechActivityMs = now
            }
            audioLevel = metered
        }
    }

    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() = Unit

    override fun onEvent(eventType: Int, params: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null || params == null) return
        val parts = extractLiveSpeechPartialParts(params)
        if (parts.isNotBlank) {
            markSegmentAlive()
            val now = SystemClock.uptimeMillis()
            lastSpeechActivityMs = now
            accumulator.updatePartialParts(parts)
            val totalLen = accumulator.combinedTranscript.length
            val delta = (totalLen - lastMeteredPreviewLength).coerceAtLeast(1)
            lastMeteredPreviewLength = totalLen
            if (phase == VoiceCapturePhase.Listening) {
                audioLevel = voiceMeter.onSpeechActivity(deltaChars = delta, nowMs = now)
            }
            publishLiveRecognizerPreview()
        }
    }

    override fun onPartialResults(partialResults: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val parts = extractLiveSpeechPartialParts(partialResults)
        if (parts.isNotBlank) {
            markSegmentAlive()
            val now = SystemClock.uptimeMillis()
            lastSpeechActivityMs = now
            accumulator.updatePartialParts(parts)
            val totalLen = accumulator.combinedTranscript.length
            val delta = (totalLen - lastMeteredPreviewLength).coerceAtLeast(1)
            lastMeteredPreviewLength = totalLen
            if (phase == VoiceCapturePhase.Listening) {
                audioLevel = voiceMeter.onSpeechActivity(deltaChars = delta, nowMs = now)
            }
            publishLiveRecognizerPreview()
        }
    }

    override fun onSegmentResults(segmentResults: Bundle) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val parts = extractLiveSpeechPartialParts(segmentResults)
        if (parts.isNotBlank) {
            markSegmentAlive()
            val now = SystemClock.uptimeMillis()
            lastSpeechActivityMs = now
            accumulator.commitSegment(parts.combined)
            val totalLen = accumulator.combinedTranscript.length
            val delta = (totalLen - lastMeteredPreviewLength).coerceAtLeast(1)
            lastMeteredPreviewLength = totalLen
            if (phase == VoiceCapturePhase.Listening) {
                audioLevel = voiceMeter.onSpeechActivity(deltaChars = delta, nowMs = now)
            }
            publishLiveRecognizerPreview()
        }
    }

    override fun onResults(results: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        markSegmentAlive()
        val result = extractLiveSpeechPartialParts(results).combined.takeIf(String::isNotBlank)
        val added = accumulator.commitSegment(result)
        publishLiveRecognizerPreview()

        if (phase == VoiceCapturePhase.Finishing) {
            completeRecognizerSession(error = null)
            return
        }

        if (added) {
            consecutiveEmptySegments = 0
            lastSpeechActivityMs = SystemClock.uptimeMillis()
        } else {
            consecutiveEmptySegments++
        }
        if (hasExceededHandsFreeQuietWindow() && accumulator.combinedTranscript.isBlank()) {
            completeRecognizerSession(error = "未听清，请再试一次")
            return
        }
        // Fast 140ms two-phase handoff after clean utterance end: old recognizer destroyed at T=0ms,
        // next segment starts seamlessly at T=+140ms across breathing pauses.
        tearDownAndScheduleNextSegment(delayMs = OEM_NEXT_UTTERANCE_DELAY_MS)
    }

    override fun onError(error: Int) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        cancelPendingSegmentTimers()
        val added = accumulator.commitSegment()
        publishLiveRecognizerPreview()
        if (added) {
            lastSpeechActivityMs = SystemClock.uptimeMillis()
        }

        if (phase == VoiceCapturePhase.Finishing) {
            val message = when (error) {
                SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "未听清，请再试一次"
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "请在系统设置中允许麦克风权限"
                else -> "语音输入失败，请重试"
            }
            completeRecognizerSession(error = message)
            return
        }

        if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
            completeRecognizerSession(error = "请在系统设置中允许麦克风权限")
            return
        }

        if (!offlineFallbackActive && isNetworkSpeechError(error) && hasOnDeviceRecognition(appContext)) {
            offlineFallbackActive = true
            tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
            return
        }

        when (error) {
            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                if (added) consecutiveEmptySegments = 0 else consecutiveEmptySegments++
                if (hasExceededHandsFreeQuietWindow() && accumulator.combinedTranscript.isBlank()) {
                    completeRecognizerSession(error = "未听清，请再试一次")
                } else {
                    tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
                }
            }
            12, 13 -> {
                // ERROR_LANGUAGE_NOT_SUPPORTED (12) / ERROR_LANGUAGE_UNAVAILABLE (13) on OEM ROMs
                offlineFallbackActive = false
                compatMinimalIntent = true
                if (fallbackLocaleOverride == null) {
                    fallbackLocaleOverride = Locale.getDefault().toLanguageTag().ifBlank { "zh-CN" }
                    tearDownAndScheduleNextSegment(delayMs = 280L)
                } else if (captureMode == RemoteDesktopVoiceCaptureMode.Hold || everReadyInSession || accumulator.combinedTranscript.isNotBlank()) {
                    tearDownAndScheduleNextSegment(delayMs = 500L)
                } else {
                    completeRecognizerSession(error = "语音识别暂不可用")
                }
            }
            else -> {
                // Chinese OEM SpeechServices (Xiaomi MiBrain, HarmonyOS, ColorOS, OriginOS)
                // emit ERROR_CLIENT (5), ERROR_AUDIO (3), ERROR_RECOGNIZER_BUSY (8),
                // ERROR_TOO_MANY_REQUESTS (10), or ERROR_SERVER_DISCONNECTED (11) across pauses.
                // NEVER auto-close an active Hold session or a session that has already started!
                transientErrorCount++
                if (!everReadyInSession) {
                    compatMinimalIntent = true
                }
                if (offlineFallbackActive) {
                    offlineFallbackActive = false
                }
                val mustKeepSessionAlive = captureMode == RemoteDesktopVoiceCaptureMode.Hold ||
                    everReadyInSession ||
                    accumulator.combinedTranscript.isNotBlank()
                if (mustKeepSessionAlive || transientErrorCount <= 10) {
                    val backoffMs = (300L + transientErrorCount * 140L).coerceAtMost(900L)
                    tearDownAndScheduleNextSegment(delayMs = backoffMs)
                } else {
                    completeRecognizerSession(error = "语音识别暂不可用")
                }
            }
        }
    }

    private fun completeRecognizerSession(error: String?) {
        cancelPendingSegmentTimers()
        mainHandler.removeCallbacks(finishFallbackRunnable)
        mainHandler.removeCallbacks(elapsedTicker)
        accumulator.commitSegment()
        val recognizedRaw = accumulator.combinedTranscript.trim()
        val draftSnap = dictationDraft
        val ctxSnap = activeWorkspaceContext
        val callback = onComplete
        val afterCb = pendingAfterCommit
        val showMissedSpeech = error != null &&
            (error != "未听清，请再试一次" || captureMode == RemoteDesktopVoiceCaptureMode.HandsFree)

        sessionEpoch++
        destroyRecognizer()
        accumulator.reset()
        phase = VoiceCapturePhase.Idle
        holdAction = ChatVoiceHoldAction.DropToDraft
        audioLevel = 0f
        liveUnstableTail = ""
        onLiveDraft = null
        onComplete = null
        pendingAfterCommit = null

        if (recognizedRaw.isNotEmpty()) {
            val outcome = VoiceWorkspaceAligner.align(recognizedRaw, ctxSnap)
            transcript = outcome.text
            errorKey = null
            val finalDraft = draftSnap.replacingTranscript(outcome.text)
            val finalCursor = draftSnap.cursorAfterTranscript(outcome.text)
            val rawDraft = draftSnap.replacingTranscript(outcome.rawTranscript)
            callback?.invoke(outcome, finalDraft, finalCursor, rawDraft)
            afterCb?.invoke()
        } else {
            transcript = ""
            errorKey = error?.takeIf { showMissedSpeech }
        }
    }
}

// ── Shared Voice Gesture Modifier & Live 4-Bar Waveform (Chat + Remote Desktop) ──

internal data class OrbisVoiceGestureCallbacks(
    val onPressStart: () -> Unit,
    val onPressDrag: (dxDp: Float, dyDp: Float) -> Unit,
    val onPressRelease: (elapsedMs: Long, maxDistDp: Float, dxDp: Float, dyDp: Float) -> Unit,
    val onPressCancel: () -> Unit,
)

internal data class OrbisVoiceTapOrHoldCallbacks(
    val onTap: () -> Unit,
    val onHoldStart: () -> Unit,
    val onHoldDrag: (dxDp: Float, dyDp: Float) -> Unit,
    val onHoldRelease: (dxDp: Float, dyDp: Float) -> Unit,
    val onHoldCancel: () -> Unit,
)

@Composable
internal fun Modifier.orbisVoiceTapOrHoldGesture(
    enabled: Boolean = true,
    holdThresholdMs: Long = 190L,
    callbacks: OrbisVoiceTapOrHoldCallbacks,
): Modifier {
    if (!enabled) return this
    val density = LocalDensity.current.density.coerceAtLeast(1f)
    val latestCallbacks by rememberUpdatedState(callbacks)
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    return this.pointerInput(density, holdThresholdMs) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            down.consume()
            val startPos = down.position
            var maxDistDp = 0f
            var lastDxDp = 0f
            var lastDyDp = 0f
            var holdActivated = false
            var gestureActive = true
            val holdRunnable = Runnable {
                if (gestureActive && !holdActivated && maxDistDp < 24f) {
                    holdActivated = true
                    latestCallbacks.onHoldStart()
                }
            }
            mainHandler.postDelayed(holdRunnable, holdThresholdMs)
            var releasedCleanly = false
            try {
                while (true) {
                    val event = awaitPointerEvent()
                    val tracked = event.changes.firstOrNull { it.id == down.id } ?: event.changes.firstOrNull()
                    if (tracked == null || !tracked.pressed) {
                        tracked?.consume()
                        releasedCleanly = true
                        break
                    }
                    val deltaPx = tracked.position - startPos
                    val dxDp = deltaPx.x / density
                    val dyDp = deltaPx.y / density
                    lastDxDp = dxDp
                    lastDyDp = dyDp
                    val distDp = hypot(dxDp, dyDp)
                    if (distDp > maxDistDp) {
                        maxDistDp = distDp
                    }
                    tracked.consume()
                    if (holdActivated) {
                        latestCallbacks.onHoldDrag(dxDp, dyDp)
                    } else if (distDp >= 26f) {
                        mainHandler.removeCallbacks(holdRunnable)
                    }
                }
            } finally {
                gestureActive = false
                mainHandler.removeCallbacks(holdRunnable)
                if (holdActivated) {
                    if (releasedCleanly) {
                        latestCallbacks.onHoldRelease(lastDxDp, lastDyDp)
                    } else {
                        latestCallbacks.onHoldCancel()
                    }
                } else if (releasedCleanly && maxDistDp < 24f) {
                    latestCallbacks.onTap()
                }
            }
        }
    }
}

@Composable
internal fun Modifier.orbisVoiceGesture(
    enabled: Boolean = true,
    callbacks: OrbisVoiceGestureCallbacks,
): Modifier {
    if (!enabled) return this
    val density = LocalDensity.current.density.coerceAtLeast(1f)
    val latestCallbacks by rememberUpdatedState(callbacks)
    return this.pointerInput(density) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            down.consume()
            val downAt = SystemClock.uptimeMillis()
            val startPos = down.position
            var maxDistDp = 0f
            var lastDxDp = 0f
            var lastDyDp = 0f
            latestCallbacks.onPressStart()
            var releasedCleanly = false
            try {
                while (true) {
                    val event = awaitPointerEvent()
                    val tracked = event.changes.firstOrNull { it.id == down.id } ?: event.changes.firstOrNull()
                    if (tracked == null || !tracked.pressed) {
                        tracked?.consume()
                        releasedCleanly = true
                        break
                    }
                    val deltaPx = tracked.position - startPos
                    val dxDp = deltaPx.x / density
                    val dyDp = deltaPx.y / density
                    lastDxDp = dxDp
                    lastDyDp = dyDp
                    val distDp = hypot(dxDp, dyDp)
                    if (distDp > maxDistDp) {
                        maxDistDp = distDp
                    }
                    tracked.consume()
                    latestCallbacks.onPressDrag(dxDp, dyDp)
                }
            } finally {
                val elapsed = (SystemClock.uptimeMillis() - downAt).coerceAtLeast(0L)
                if (releasedCleanly) {
                    latestCallbacks.onPressRelease(elapsed, maxDistDp, lastDxDp, lastDyDp)
                } else {
                    latestCallbacks.onPressCancel()
                }
            }
        }
    }
}

@Composable
internal fun OrbisVoiceWaveformBars(
    level: Float,
    color: Color,
    modifier: Modifier = Modifier,
    barWidth: Dp = 2.6.dp,
    barSpacing: Dp = 2.2.dp,
    height: Dp = 15.dp,
) {
    val weights = rememberVoiceBarWeights()
    val clamped = level.coerceIn(0f, 1f)
    val totalWidth = barWidth * 4 + barSpacing * 3
    Canvas(modifier = modifier.size(width = totalWidth, height = height)) {
        val w = barWidth.toPx()
        val gap = barSpacing.toPx()
        val maxH = size.height
        val minH = maxH * 0.24f
        for (i in 0 until 4) {
            val scaled = (clamped * weights[i]).coerceIn(0f, 1f)
            val barH = (minH + (maxH - minH) * scaled).coerceIn(minH, maxH)
            val x = i * (w + gap)
            val y = (maxH - barH) * 0.5f
            drawRoundRect(
                color = color,
                topLeft = Offset(x, y),
                size = Size(w, barH),
                cornerRadius = CornerRadius(w * 0.5f, w * 0.5f),
            )
        }
    }
}

private fun rememberVoiceBarWeights(): FloatArray = floatArrayOf(0.62f, 1.0f, 0.84f, 0.54f)

/**
 * ADR-0125 Tactile Porcelain & Living Ink 60fps Center-Outward Propagating Voiceprint.
 * - Pure Living Ink capsule bars ("彩色只上墨", Hard Invariant #1: zero background oval/neon glow).
 * - Center-outward acoustic ring buffer (36ms shift cadence + formant micro-variance) so every spoken
 *   syllable visibly ripples outward across the recessed porcelain acoustic chamber.
 * - Strict Reduce Motion & zero-background-compute compliance (Hard Invariants #3 & #4).
 */
@Composable
internal fun OrbisLiveVoiceWave(
    level: Float,
    color: Color,
    modifier: Modifier = Modifier,
    active: Boolean = true,
    barCount: Int = 24,
    barWidth: Dp = 3.0.dp,
    barSpacing: Dp = 2.6.dp,
    height: Dp = 28.dp,
) {
    val safeCount = barCount.coerceIn(6, 32)
    val halfSlots = (safeCount + 1) / 2
    val clampedTarget = level.coerceIn(0f, 1f)
    val latestTarget by rememberUpdatedState(clampedTarget)
    val animationsEnabled = remember(active) { ValueAnimator.areAnimatorsEnabled() }
    val history = remember(safeCount) { FloatArray(halfSlots) }
    var phaseSec by remember { mutableFloatStateOf(0f) }
    var smoothedIn by remember { mutableFloatStateOf(0f) }

    LaunchedEffect(active, animationsEnabled, safeCount) {
        if (!active || !animationsEnabled) {
            smoothedIn = 0f
            history.fill(0f)
            return@LaunchedEffect
        }
        var startNs = 0L
        var lastShiftNs = 0L
        while (true) {
            withFrameNanos { nowNs ->
                if (startNs == 0L) startNs = nowNs
                val tSec = ((nowNs - startNs) / 1_000_000_000.0).toFloat()
                val target = latestTarget
                val attack = if (target > smoothedIn) 0.56f else 0.22f
                smoothedIn += (target - smoothedIn) * attack
                if (lastShiftNs == 0L || nowNs - lastShiftNs >= 36_000_000L) {
                    for (s in halfSlots - 1 downTo 1) {
                        history[s] = history[s - 1] * 0.94f
                    }
                    history[0] = if (smoothedIn > 0.05f) {
                        (smoothedIn * (0.76f + 0.24f * sin(tSec * 19.5f) * cos(tSec * 11.3f))).coerceIn(0f, 1f)
                    } else {
                        0f
                    }
                    lastShiftNs = nowNs
                }
                phaseSec = tSec
            }
        }
    }

    val totalWidth = barWidth * safeCount + barSpacing * (safeCount - 1)
    Canvas(modifier = modifier.size(width = totalWidth, height = height)) {
        val w = barWidth.toPx()
        val gap = barSpacing.toPx()
        val maxH = size.height
        val minH = max(w, maxH * 0.14f)
        val center = (safeCount - 1) * 0.5f
        val maxDist = max(1f, center)
        val animPhase = phaseSec

        for (i in 0 until safeCount) {
            val dist = abs(i - center)
            val normDist = (dist / maxDist).coerceIn(0f, 1f)
            val envelope = exp(-1.55f * normDist * normDist)
            val slot = dist.toInt().coerceIn(0, halfSlots - 1)

            val fraction = if (!active) {
                0.14f
            } else if (!animationsEnabled) {
                (0.16f + clampedTarget * envelope * 0.80f).coerceIn(0.14f, 1.0f)
            } else {
                val histVal = history[slot]
                val formantVariance = 0.82f + 0.18f * cos(animPhase * 14.0f + i * 1.37f)
                val idleBreath = 0.14f + 0.045f * envelope * (0.5f + 0.5f * sin(animPhase * 2.8f - normDist * 2.2f))
                val voiceRidge = histVal * envelope * formantVariance * 0.96f
                (idleBreath + voiceRidge).coerceIn(0.14f, 1.0f)
            }

            val barH = (minH + (maxH - minH) * fraction).coerceIn(minH, maxH)
            val x = i * (w + gap)
            val y = (maxH - barH) * 0.5f
            val barAlpha = (0.38f + 0.62f * fraction).coerceIn(0.36f, 1.0f)
            drawRoundRect(
                color = color.copy(alpha = barAlpha),
                topLeft = Offset(x, y),
                size = Size(w, barH),
                cornerRadius = CornerRadius(w * 0.5f, w * 0.5f),
            )
        }
    }
}

/**
 * 60fps adaptive progressive character streamer for live voice dictation drafts.
 * When OEM SpeechServices deliver partial results in 3–7 character WebSocket packets,
 * reveals newly appended characters smoothly (~20ms/char, auto-accelerating when backlog > 4
 * so visual lag never exceeds ~90ms) alongside a breathing live cursor state.
 */
@Composable
internal fun rememberSmoothStreamingVoiceText(
    targetText: String,
    active: Boolean,
): Pair<String, Boolean> {
    if (!active) return targetText to false
    val latestTarget by rememberUpdatedState(targetText)
    var displayed by remember { mutableStateOf(targetText) }
    var caretVisible by remember { mutableStateOf(true) }

    LaunchedEffect(active) {
        var lastAdvanceNs = 0L
        var startNs = 0L
        while (true) {
            withFrameNanos { nowNs ->
                if (startNs == 0L) startNs = nowNs
                val goal = latestTarget
                if (goal.isEmpty()) {
                    displayed = ""
                    val elapsedMs = (nowNs - startNs) / 1_000_000L
                    caretVisible = ((elapsedMs / 460L) % 2L) == 0L
                    return@withFrameNanos
                }
                // Reconcile ASR hypothesis revisions immediately up to common prefix
                if (!goal.startsWith(displayed)) {
                    val limit = min(displayed.length, goal.length)
                    var common = 0
                    while (common < limit && displayed[common] == goal[common]) {
                        common++
                    }
                    if (common > 0 && Character.isHighSurrogate(goal[common - 1])) {
                        common--
                    }
                    displayed = goal.substring(0, common)
                }
                val backlog = goal.length - displayed.length
                if (backlog <= 0) {
                    val elapsedMs = (nowNs - startNs) / 1_000_000L
                    caretVisible = ((elapsedMs / 460L) % 2L) == 0L
                } else {
                    caretVisible = true
                    val stepIntervalNs = when {
                        backlog > 10 -> 5_000_000L
                        backlog > 5 -> 11_000_000L
                        else -> 20_000_000L
                    }
                    if (lastAdvanceNs == 0L || nowNs - lastAdvanceNs >= stepIntervalNs) {
                        val stepChars = when {
                            backlog > 18 -> 4
                            backlog > 10 -> 2
                            else -> 1
                        }
                        var nextEnd = (displayed.length + stepChars).coerceAtMost(goal.length)
                        if (nextEnd < goal.length && nextEnd > 0 && Character.isHighSurrogate(goal[nextEnd - 1])) {
                            nextEnd = (nextEnd + 1).coerceAtMost(goal.length)
                        }
                        displayed = goal.substring(0, nextEnd)
                        lastAdvanceNs = nowNs
                    }
                }
            }
        }
    }
    return displayed to caretVisible
}

@Composable
internal fun OrbisLiveVoiceDraftPreview(
    spokenText: String,
    prefixText: String = "",
    suffixText: String = "",
    unstableTailLength: Int = 0,
    placeholderText: String,
    active: Boolean,
    textColor: Color,
    mutedColor: Color,
    accentColor: Color,
    modifier: Modifier = Modifier,
    textStyle: TextStyle = MaterialTheme.typography.bodyMedium,
    maxHeight: Dp = 124.dp,
) {
    val (smoothSpoken, caretVisible) = rememberSmoothStreamingVoiceText(spokenText, active)
    val scrollState = rememberScrollState()
    LaunchedEffect(smoothSpoken.length, prefixText.length) {
        if (scrollState.maxValue > 0) {
            scrollState.scrollTo(scrollState.maxValue)
        }
    }

    val caretColor = accentColor.copy(alpha = if (!active) 0f else if (caretVisible) 0.92f else 0.14f)
    val annotated = buildAnnotatedString {
        val hasAnyContent = prefixText.isNotEmpty() || smoothSpoken.isNotEmpty() || suffixText.isNotEmpty()
        if (!hasAnyContent) {
            withStyle(SpanStyle(color = mutedColor)) {
                append(placeholderText)
            }
            if (active) {
                append(" ")
                withStyle(SpanStyle(color = caretColor, fontWeight = FontWeight.Bold)) {
                    append("▍")
                }
            }
        } else {
            if (prefixText.isNotEmpty()) {
                withStyle(SpanStyle(color = mutedColor)) {
                    append(prefixText)
                }
            }
            if (smoothSpoken.isNotEmpty()) {
                val tailCount = unstableTailLength.coerceIn(0, smoothSpoken.length)
                val stableCut = (smoothSpoken.length - tailCount).coerceAtLeast(0)
                if (stableCut > 0) {
                    withStyle(SpanStyle(color = textColor, fontWeight = FontWeight.Medium)) {
                        append(smoothSpoken.substring(0, stableCut))
                    }
                }
                if (stableCut < smoothSpoken.length) {
                    withStyle(SpanStyle(color = accentColor, fontWeight = FontWeight.Medium)) {
                        append(smoothSpoken.substring(stableCut))
                    }
                }
            }
            if (active) {
                withStyle(SpanStyle(color = caretColor, fontWeight = FontWeight.Bold)) {
                    append("▍")
                }
            }
            if (suffixText.isNotEmpty()) {
                withStyle(SpanStyle(color = mutedColor)) {
                    append(suffixText)
                }
            }
        }
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 38.dp, max = maxHeight)
            .verticalScroll(scrollState),
    ) {
        Text(
            text = annotated,
            modifier = Modifier.fillMaxWidth(),
            style = textStyle,
        )
    }
}

// ── RD-VOICE-01 / ADR-0124: Remote Desktop 1st-Level Voice Input Model & Continuous Controller ──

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

internal fun isAsciiWordBoundaryChar(ch: Char): Boolean =
    ch in '0'..'9' || ch in 'A'..'Z' || ch in 'a'..'z' ||
        ch == '.' || ch == ',' || ch == ':' || ch == ';' || ch == ')' || ch == ']'

internal fun isAsciiWordStartChar(ch: Char): Boolean =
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

private fun isGraphemeTrailingExtendOrModifier(cp: Int): Boolean {
    if (cp == 0x200D || cp == 0x20E3) return true
    if (cp in 0xFE00..0xFE0F || cp in 0xE0100..0xE01EF) return true
    if (cp in 0x1F3FB..0x1F3FF || cp in 0xE0020..0xE007F) return true
    return when (Character.getType(cp).toByte()) {
        Character.NON_SPACING_MARK,
        Character.COMBINING_SPACING_MARK,
        Character.ENCLOSING_MARK,
        -> true
        else -> false
    }
}

private fun isRegionalIndicatorCodePoint(cp: Int): Boolean = cp in 0x1F1E6..0x1F1FF

/**
 * Coalesces raw [BreakIterator] character boundaries so UAX #29 GB11 ZWJ emoji sequences,
 * skin-tone modifiers, variation selectors, keycaps, and regional-indicator flag pairs
 * stay a single extended grapheme cluster on pre-JDK-20 JVMs (e.g. CI JDK 17) and older Android ICU.
 */
internal fun coalesceExtendedGraphemeBoundaries(normalized: String, rawBoundaries: IntArray): IntArray {
    if (normalized.isEmpty()) return intArrayOf(0)
    val out = IntArray(rawBoundaries.size + 2)
    var size = 0
    out[size++] = 0
    for (idx in rawBoundaries) {
        if (idx <= 0 || idx >= normalized.length) continue
        if (idx <= out[size - 1]) continue
        val prevCp = Character.codePointBefore(normalized, idx)
        val nextCp = Character.codePointAt(normalized, idx)
        if (prevCp == 0x200D || isGraphemeTrailingExtendOrModifier(nextCp)) {
            continue
        }
        if (isRegionalIndicatorCodePoint(prevCp) && isRegionalIndicatorCodePoint(nextCp)) {
            var riRun = 0
            var cursor = idx
            while (cursor > 0) {
                val cp = Character.codePointBefore(normalized, cursor)
                if (!isRegionalIndicatorCodePoint(cp)) break
                riRun++
                cursor -= Character.charCount(cp)
            }
            if (riRun % 2 == 1) continue
        }
        out[size++] = idx
    }
    if (out[size - 1] != normalized.length) {
        out[size++] = normalized.length
    }
    return out.copyOf(size)
}

internal fun remoteDesktopGraphemeBoundaries(normalized: String): IntArray {
    if (normalized.isEmpty()) return intArrayOf(0)
    val iterator = BreakIterator.getCharacterInstance(Locale.ROOT)
    iterator.setText(normalized)
    val raw = ArrayList<Int>(normalized.length + 1)
    var boundary = iterator.first()
    while (boundary != BreakIterator.DONE) {
        raw.add(boundary)
        boundary = iterator.next()
    }
    val arr = IntArray(raw.size)
    for (i in raw.indices) arr[i] = raw[i]
    return coalesceExtendedGraphemeBoundaries(normalized, arr)
}

internal fun countRemoteDesktopGraphemeBackspaces(text: String): Int {
    val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
    if (normalized.isEmpty()) return 0
    return (remoteDesktopGraphemeBoundaries(normalized).size - 1).coerceAtLeast(0)
}

internal fun dropLastRemoteDesktopGrapheme(text: String): String {
    val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
    if (normalized.isEmpty()) return ""
    val boundaries = remoteDesktopGraphemeBoundaries(normalized)
    if (boundaries.size <= 2) return ""
    val prev = boundaries[boundaries.size - 2]
    return if (prev <= 0) "" else normalized.substring(0, prev)
}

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
    var liveStablePartial: String = ""
        private set
    var liveUnstableTail: String = ""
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

    fun alignedTranscript(context: OrbisVoiceWorkspaceContext = OrbisVoiceWorkspaceContext.Empty): String {
        val raw = combinedTranscript
        return if (raw.isEmpty()) "" else VoiceWorkspaceAligner.align(raw, context).text
    }

    /**
     * Preserves every live in-flight syllable in [liveUnstableTail] without stripping unfinished
     * partial words via filler regexes, while still aligning already-stabilized clauses.
     */
    fun livePreviewTranscript(context: OrbisVoiceWorkspaceContext = OrbisVoiceWorkspaceContext.Empty): String {
        val stablePieces = if (liveStablePartial.isNotEmpty()) committed + liveStablePartial else committed
        val stableCombined = joinRemoteDesktopVoiceSegments(stablePieces)
        val alignedStable = if (stableCombined.isEmpty()) {
            ""
        } else {
            VoiceWorkspaceAligner.align(stableCombined, context).text
        }
        val tail = liveUnstableTail.trim()
        if (tail.isEmpty()) return alignedStable
        if (alignedStable.isEmpty()) return tail
        val sep = if (isAsciiWordBoundaryChar(alignedStable.last()) && isAsciiWordStartChar(tail.first())) " " else ""
        return "$alignedStable$sep$tail"
    }

    fun updatePartial(candidate: String) {
        val trimmed = candidate.trim()
        if (trimmed.isNotEmpty()) {
            livePartial = trimmed
            liveStablePartial = trimmed
            liveUnstableTail = ""
        }
    }

    fun updatePartialParts(parts: LiveSpeechPartialParts) {
        if (parts.isNotBlank) {
            livePartial = parts.combined
            liveStablePartial = parts.stable
            liveUnstableTail = parts.unstable
        }
    }

    fun commitSegment(finalCandidate: String? = null): Boolean {
        val candidate = finalCandidate?.trim().orEmpty()
        val resolved = candidate.ifEmpty { livePartial }
        livePartial = ""
        liveStablePartial = ""
        liveUnstableTail = ""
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
        liveStablePartial = ""
        liveUnstableTail = ""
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
 * Continuous multi-segment voice controller for Remote Desktop 1st-level voice input (ADR-0124).
 * Supports both Free OS SpeechRecognizer (with biasing strings + workspace alignment) and optional
 * isolated Cloud Voice BYOK, with live 4-bar RMS waveform metering and remote PC audio ducking.
 */
internal class RemoteDesktopVoiceController(context: Context) : RecognitionListener {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val accumulator = RemoteDesktopVoiceSegmentAccumulator()
    private val voiceMeter = OrbisAdaptiveVoiceMeter()
    private var lastMeteredPreviewLength = 0

    private var recognizer: SpeechRecognizer? = null
    private var pcmRecorder: OrbisInMemoryPcmRecorder? = null
    private var cloudJob: Job? = null
    private var activeCloudCredentials: OrbisCloudVoiceStoredCredentials? = null
    private var activeWorkspaceContext: OrbisVoiceWorkspaceContext = OrbisVoiceWorkspaceContext.Empty
    private var activeContextualStrings: List<String> = emptyList()

    private var sessionEpoch: Int = 0
    private var lastSpeechActivityMs: Long = 0L
    private var consecutiveEmptySegments: Int = 0
    private var transientErrorCount: Int = 0
    private var fallbackLocaleOverride: String? = null
    private var offlineFallbackActive: Boolean = false
    private var compatMinimalIntent: Boolean = false
    private var everReadyInSession: Boolean = false
    private var pendingSegmentRunnable: Runnable? = null
    private var readyWatchdogRunnable: Runnable? = null
    private var duckingArmed: Boolean = false
    private var pendingCommitIntent: RemoteDesktopVoiceCommitIntent = RemoteDesktopVoiceCommitIntent.Inject
    private var onCommit: ((String, RemoteDesktopVoiceCommitIntent) -> Unit)? = null
    private var onAudioDuckingChanged: ((Boolean) -> Unit)? = null

    private val meterDecayTicker = object : Runnable {
        override fun run() {
            if (phase == VoiceCapturePhase.Listening) {
                val now = SystemClock.uptimeMillis()
                audioLevel = if (activeCloudCredentials == null) {
                    voiceMeter.onTickDecay(now)
                } else {
                    smoothVoiceAudioLevel(audioLevel, 0.03f)
                }
                mainHandler.postDelayed(this, 90L)
            }
        }
    }

    private val finishFallbackRunnable = Runnable {
        if (phase == VoiceCapturePhase.Finishing && activeCloudCredentials == null) {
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
    var audioLevel by mutableFloatStateOf(0f)
        private set
    var language by mutableStateOf(OrbisVoiceLanguage.load(appContext))
        private set

    val isActive: Boolean
        get() = phase != VoiceCapturePhase.Idle

    fun cycleLanguage(): OrbisVoiceLanguage {
        val next = language.next()
        language = next
        OrbisVoiceLanguage.save(appContext, next)
        if (phase == VoiceCapturePhase.Listening && activeCloudCredentials == null) {
            accumulator.commitSegment()
            liveDisplayText = accumulator.alignedTranscript(activeWorkspaceContext)
            lastSpeechActivityMs = SystemClock.uptimeMillis()
            transientErrorCount = 0
            fallbackLocaleOverride = null
            offlineFallbackActive = false
            tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
        }
        return next
    }

    fun start(
        mode: RemoteDesktopVoiceCaptureMode,
        workspaceContext: OrbisVoiceWorkspaceContext = OrbisVoiceWorkspaceContext.Empty,
        extraHints: List<String> = emptyList(),
        onAudioDuckingChanged: (Boolean) -> Unit,
        onCommit: (String, RemoteDesktopVoiceCommitIntent) -> Unit,
    ) {
        if (phase != VoiceCapturePhase.Idle) return
        sessionEpoch++
        cloudJob?.cancel()
        cancelPendingSegmentTimers()
        accumulator.reset()
        consecutiveEmptySegments = 0
        transientErrorCount = 0
        fallbackLocaleOverride = null
        lastSpeechActivityMs = SystemClock.uptimeMillis()
        offlineFallbackActive = false
        compatMinimalIntent = false
        everReadyInSession = false
        captureMode = mode
        holdIntent = RemoteDesktopVoiceCommitIntent.Inject
        pendingCommitIntent = RemoteDesktopVoiceCommitIntent.Inject
        liveDisplayText = ""
        errorKey = null
        voiceMeter.reset(0.06f)
        lastMeteredPreviewLength = 0
        audioLevel = voiceMeter.currentLevel
        language = OrbisVoiceLanguage.load(appContext)
        activeWorkspaceContext = workspaceContext
        activeContextualStrings = buildOrbisVoiceContextualStrings(
            extraHints = workspaceContext.files + workspaceContext.branches + extraHints,
        )
        this.onAudioDuckingChanged = onAudioDuckingChanged
        this.onCommit = onCommit
        setDucking(true)

        val storedCloud = OrbisCloudVoiceStore.load(appContext)
            ?.takeIf { it.config.isUsable && it.apiKey.isNotBlank() }
        activeCloudCredentials = storedCloud
        phase = VoiceCapturePhase.Listening
        mainHandler.removeCallbacks(meterDecayTicker)
        mainHandler.postDelayed(meterDecayTicker, 90L)

        if (storedCloud != null) {
            val recorder = OrbisInMemoryPcmRecorder { targetLevel ->
                mainHandler.post {
                    if (phase == VoiceCapturePhase.Listening) {
                        audioLevel = smoothVoiceAudioLevel(audioLevel, targetLevel)
                    }
                }
            }
            if (recorder.start()) {
                pcmRecorder = recorder
                return
            }
            activeCloudCredentials = null
        }
        startFreshRecognizerSegment(sessionEpoch)
    }

    fun promoteToHandsFree() {
        if (phase == VoiceCapturePhase.Listening) {
            captureMode = RemoteDesktopVoiceCaptureMode.HandsFree
            holdIntent = RemoteDesktopVoiceCommitIntent.Inject
            lastSpeechActivityMs = SystemClock.uptimeMillis()
        }
    }

    fun backspaceLiveTranscript(): Boolean {
        if (phase != VoiceCapturePhase.Listening || activeCloudCredentials != null) return false
        val outcome = accumulator.deleteLastGrapheme()
        liveDisplayText = accumulator.alignedTranscript(activeWorkspaceContext)
        if (outcome.deleted && outcome.consumedActivePartial) {
            tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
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

    fun updateHoldBarDrag(dx: Float, dy: Float, dockSide: Int = 1): Boolean {
        if (phase != VoiceCapturePhase.Listening || captureMode != RemoteDesktopVoiceCaptureMode.Hold) {
            return false
        }
        val next = resolveRemoteDesktopHoldBarIntent(dxDp = dx, dyDp = dy, dockSide = dockSide)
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
        cancelPendingSegmentTimers()
        pendingCommitIntent = intent
        phase = VoiceCapturePhase.Finishing
        audioLevel = 0f
        mainHandler.removeCallbacks(meterDecayTicker)

        val cloudCreds = activeCloudCredentials
        val recorder = pcmRecorder
        if (cloudCreds != null && recorder != null) {
            pcmRecorder = null
            val epoch = sessionEpoch
            val ctxSnap = activeWorkspaceContext
            val hintsSnap = activeContextualStrings
            val callback = onCommit
            cloudJob = scope.launch {
                val wav = kotlinx.coroutines.withContext(Dispatchers.IO) { recorder.stopAndTakeWav() }
                if (sessionEpoch != epoch) return@launch
                activeCloudCredentials = null
                phase = VoiceCapturePhase.Idle
                liveDisplayText = ""
                holdIntent = RemoteDesktopVoiceCommitIntent.Inject
                onCommit = null
                setDucking(false)
                onAudioDuckingChanged = null
                if (wav == null) {
                    if (captureMode == RemoteDesktopVoiceCaptureMode.HandsFree) {
                        errorKey = "未听清，请再试一次"
                    }
                    return@launch
                }
                try {
                    val outcome = OrbisCloudVoiceClient.transcribeAndAlign(
                        wavData = wav,
                        credentials = cloudCreds,
                        workspaceContext = ctxSnap,
                        hintTerms = hintsSnap,
                    )
                    if (sessionEpoch != epoch) return@launch
                    if (outcome.text.isNotEmpty() && intent != RemoteDesktopVoiceCommitIntent.Cancel) {
                        errorKey = null
                        callback?.invoke(outcome.text, intent)
                    }
                } catch (_: Throwable) {
                    if (sessionEpoch == epoch) {
                        errorKey = "语音输入失败，请重试"
                    }
                }
            }
            return
        }

        mainHandler.removeCallbacks(finishFallbackRunnable)
        mainHandler.postDelayed(finishFallbackRunnable, 700L)
        try {
            if (recognizer != null) {
                recognizer?.stopListening()
            } else {
                completeSession(error = null)
            }
        } catch (_: RuntimeException) {
            completeSession(error = null)
        }
    }

    fun cancel() {
        sessionEpoch++
        cloudJob?.cancel()
        cloudJob = null
        cancelPendingSegmentTimers()
        mainHandler.removeCallbacksAndMessages(null)
        pcmRecorder?.stopAndReset()
        pcmRecorder = null
        activeCloudCredentials = null
        destroyRecognizer()
        accumulator.reset()
        liveDisplayText = ""
        audioLevel = 0f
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
        scope.cancel()
    }

    private fun setDucking(active: Boolean) {
        if (duckingArmed == active) return
        duckingArmed = active
        onAudioDuckingChanged?.invoke(active)
    }

    private fun cancelPendingSegmentTimers() {
        pendingSegmentRunnable?.let(mainHandler::removeCallbacks)
        pendingSegmentRunnable = null
        readyWatchdogRunnable?.let(mainHandler::removeCallbacks)
        readyWatchdogRunnable = null
    }

    private fun armReadyWatchdog(expectedEpoch: Int) {
        readyWatchdogRunnable?.let(mainHandler::removeCallbacks)
        val watchdog = Runnable {
            readyWatchdogRunnable = null
            if (sessionEpoch == expectedEpoch && phase == VoiceCapturePhase.Listening) {
                tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
            }
        }
        readyWatchdogRunnable = watchdog
        mainHandler.postDelayed(watchdog, OEM_READY_WATCHDOG_MS)
    }

    private fun markSegmentAlive() {
        readyWatchdogRunnable?.let(mainHandler::removeCallbacks)
        readyWatchdogRunnable = null
        everReadyInSession = true
        transientErrorCount = 0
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

    private fun startFreshRecognizerSegment(expectedEpoch: Int) {
        if (sessionEpoch != expectedEpoch || phase != VoiceCapturePhase.Listening) return
        cancelPendingSegmentTimers()
        destroyRecognizer()
        val instance = try {
            val (created, onDevice) = createBestSpeechRecognizer(appContext, offlineFallbackActive)
            isOnDevice = onDevice
            created.also { it.setRecognitionListener(this) }
        } catch (_: RuntimeException) {
            if (offlineFallbackActive) {
                offlineFallbackActive = false
                tearDownAndScheduleNextSegment(delayMs = 300L)
            } else if (captureMode == RemoteDesktopVoiceCaptureMode.Hold || everReadyInSession || accumulator.combinedTranscript.isNotBlank()) {
                tearDownAndScheduleNextSegment(delayMs = 450L)
            } else {
                completeSession(error = "语音识别暂不可用")
            }
            return
        }
        recognizer = instance
        try {
            val localeTag = fallbackLocaleOverride ?: language.resolvedLocaleTag()
            val intent = buildBestSpeechRecognizerIntent(
                callingPackage = appContext.packageName,
                languageTag = localeTag,
                preferOfflineFallback = offlineFallbackActive && !isOnDevice,
                contextualStrings = activeContextualStrings,
                compatMinimalIntent = compatMinimalIntent,
            )
            instance.startListening(intent)
            armReadyWatchdog(expectedEpoch)
        } catch (_: RuntimeException) {
            compatMinimalIntent = true
            offlineFallbackActive = false
            tearDownAndScheduleNextSegment(delayMs = 320L)
        }
    }

    private fun tearDownAndScheduleNextSegment(delayMs: Long = OEM_SEGMENT_RELEASE_DELAY_MS) {
        val epoch = sessionEpoch
        cancelPendingSegmentTimers()
        destroyRecognizer()
        val next = Runnable {
            pendingSegmentRunnable = null
            if (sessionEpoch == epoch && phase == VoiceCapturePhase.Listening) {
                startFreshRecognizerSegment(epoch)
            }
        }
        pendingSegmentRunnable = next
        mainHandler.postDelayed(next, delayMs)
    }

    private fun hasExceededHandsFreeQuietWindow(): Boolean {
        if (captureMode == RemoteDesktopVoiceCaptureMode.Hold) return false
        return SystemClock.uptimeMillis() - lastSpeechActivityMs >= 90_000L
    }

    override fun onReadyForSpeech(params: Bundle?) {
        markSegmentAlive()
    }

    override fun onBeginningOfSpeech() {
        markSegmentAlive()
        val now = SystemClock.uptimeMillis()
        lastSpeechActivityMs = now
        if (phase == VoiceCapturePhase.Listening) {
            audioLevel = voiceMeter.onSpeechActivity(deltaChars = 2, nowMs = now)
        }
    }

    override fun onRmsChanged(rmsdB: Float) {
        if (phase == VoiceCapturePhase.Listening) {
            val now = SystemClock.uptimeMillis()
            val metered = voiceMeter.onRmsSample(rmsdB, now)
            if (metered > 0.14f) {
                markSegmentAlive()
                lastSpeechActivityMs = now
            }
            audioLevel = metered
        }
    }

    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() = Unit

    override fun onEvent(eventType: Int, params: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null || params == null) return
        val parts = extractLiveSpeechPartialParts(params)
        if (parts.isNotBlank) {
            markSegmentAlive()
            val now = SystemClock.uptimeMillis()
            lastSpeechActivityMs = now
            accumulator.updatePartialParts(parts)
            val totalLen = accumulator.combinedTranscript.length
            val delta = (totalLen - lastMeteredPreviewLength).coerceAtLeast(1)
            lastMeteredPreviewLength = totalLen
            if (phase == VoiceCapturePhase.Listening) {
                audioLevel = voiceMeter.onSpeechActivity(deltaChars = delta, nowMs = now)
            }
            liveDisplayText = accumulator.livePreviewTranscript(activeWorkspaceContext)
        }
    }

    override fun onPartialResults(partialResults: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val parts = extractLiveSpeechPartialParts(partialResults)
        if (parts.isNotBlank) {
            markSegmentAlive()
            val now = SystemClock.uptimeMillis()
            lastSpeechActivityMs = now
            accumulator.updatePartialParts(parts)
            val totalLen = accumulator.combinedTranscript.length
            val delta = (totalLen - lastMeteredPreviewLength).coerceAtLeast(1)
            lastMeteredPreviewLength = totalLen
            if (phase == VoiceCapturePhase.Listening) {
                audioLevel = voiceMeter.onSpeechActivity(deltaChars = delta, nowMs = now)
            }
            liveDisplayText = accumulator.livePreviewTranscript(activeWorkspaceContext)
        }
    }

    override fun onSegmentResults(segmentResults: Bundle) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        val parts = extractLiveSpeechPartialParts(segmentResults)
        if (parts.isNotBlank) {
            markSegmentAlive()
            val now = SystemClock.uptimeMillis()
            lastSpeechActivityMs = now
            accumulator.commitSegment(parts.combined)
            val totalLen = accumulator.combinedTranscript.length
            val delta = (totalLen - lastMeteredPreviewLength).coerceAtLeast(1)
            lastMeteredPreviewLength = totalLen
            if (phase == VoiceCapturePhase.Listening) {
                audioLevel = voiceMeter.onSpeechActivity(deltaChars = delta, nowMs = now)
            }
            liveDisplayText = accumulator.livePreviewTranscript(activeWorkspaceContext)
        }
    }

    override fun onResults(results: Bundle?) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        markSegmentAlive()
        val segment = extractLiveSpeechPartialParts(results).combined.takeIf(String::isNotBlank)
        val added = accumulator.commitSegment(segment)
        liveDisplayText = accumulator.livePreviewTranscript(activeWorkspaceContext)

        if (phase == VoiceCapturePhase.Finishing) {
            completeSession(error = null)
            return
        }

        if (added) {
            consecutiveEmptySegments = 0
            lastSpeechActivityMs = SystemClock.uptimeMillis()
        } else {
            consecutiveEmptySegments++
        }
        if (hasExceededHandsFreeQuietWindow() && accumulator.combinedTranscript.isBlank()) {
            completeSession(error = "未听清，请再试一次")
            return
        }
        tearDownAndScheduleNextSegment(delayMs = OEM_NEXT_UTTERANCE_DELAY_MS)
    }

    override fun onError(error: Int) {
        if (phase == VoiceCapturePhase.Idle || recognizer == null) return
        cancelPendingSegmentTimers()
        val added = accumulator.commitSegment()
        liveDisplayText = accumulator.alignedTranscript(activeWorkspaceContext)
        if (added) {
            lastSpeechActivityMs = SystemClock.uptimeMillis()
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

        if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
            completeSession(error = "请在系统设置中允许麦克风权限")
            return
        }

        if (!offlineFallbackActive && isNetworkSpeechError(error) && VoiceInputController.hasOnDeviceRecognition(appContext)) {
            offlineFallbackActive = true
            tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
            return
        }

        when (error) {
            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
                if (added) consecutiveEmptySegments = 0 else consecutiveEmptySegments++
                if (hasExceededHandsFreeQuietWindow() && accumulator.combinedTranscript.isBlank()) {
                    completeSession(error = "未听清，请再试一次")
                } else {
                    tearDownAndScheduleNextSegment(delayMs = OEM_SEGMENT_RELEASE_DELAY_MS)
                }
            }
            12, 13 -> {
                offlineFallbackActive = false
                compatMinimalIntent = true
                if (fallbackLocaleOverride == null) {
                    fallbackLocaleOverride = Locale.getDefault().toLanguageTag().ifBlank { "zh-CN" }
                    tearDownAndScheduleNextSegment(delayMs = 280L)
                } else if (captureMode == RemoteDesktopVoiceCaptureMode.Hold || everReadyInSession || accumulator.combinedTranscript.isNotBlank()) {
                    tearDownAndScheduleNextSegment(delayMs = 500L)
                } else {
                    completeSession(error = "语音识别暂不可用")
                }
            }
            else -> {
                transientErrorCount++
                if (!everReadyInSession) {
                    compatMinimalIntent = true
                }
                if (offlineFallbackActive) {
                    offlineFallbackActive = false
                }
                val mustKeepAlive = captureMode == RemoteDesktopVoiceCaptureMode.Hold ||
                    everReadyInSession ||
                    accumulator.combinedTranscript.isNotBlank()
                if (mustKeepAlive || transientErrorCount <= 10) {
                    val backoffMs = (300L + transientErrorCount * 140L).coerceAtMost(900L)
                    tearDownAndScheduleNextSegment(delayMs = backoffMs)
                } else {
                    completeSession(error = "语音识别暂不可用")
                }
            }
        }
    }

    private fun completeSession(error: String?) {
        cancelPendingSegmentTimers()
        mainHandler.removeCallbacks(finishFallbackRunnable)
        mainHandler.removeCallbacks(meterDecayTicker)
        accumulator.commitSegment()
        val aligned = accumulator.alignedTranscript(activeWorkspaceContext)
        val intent = pendingCommitIntent
        val callback = onCommit
        val showMissedSpeech = error != null &&
            (error != "未听清，请再试一次" || captureMode == RemoteDesktopVoiceCaptureMode.HandsFree)

        sessionEpoch++
        destroyRecognizer()
        accumulator.reset()
        phase = VoiceCapturePhase.Idle
        liveDisplayText = ""
        audioLevel = 0f
        holdIntent = RemoteDesktopVoiceCommitIntent.Inject
        onCommit = null
        setDucking(false)
        onAudioDuckingChanged = null

        if (aligned.isNotEmpty() && intent != RemoteDesktopVoiceCommitIntent.Cancel) {
            errorKey = null
            callback?.invoke(aligned, intent)
        } else if (showMissedSpeech) {
            errorKey = error
        }
    }
}

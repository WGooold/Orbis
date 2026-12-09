package com.orbising.orbis

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore

/** Only remove standalone interjections. Otherwise leave punctuation, whitespace and wording intact. */
internal object VoiceTextCleanupRules {
    private val chinese = Regex("(?:^|(?<=[，,。！？；;：:\\s]))(?:呃+|嗯+|唔+)(?:[，,、][ \\t]*|[ \\t]+|$)")
    private val english = Regex("(?<![\\p{L}\\p{N}_])(?:um+|uh+|erm+|hmm+)(?:[,，][ \\t]*|[ \\t]+|$)", RegexOption.IGNORE_CASE)
    fun clean(input: String): String = input.replace(chinese, "").replace(english, "").trim().ifEmpty { input }
}

internal fun purgeRetiredVoiceCleanupCredentials(context: Context) {
    runCatching { AtomicFile(File(context.noBackupFilesDir, "voice-cleanup-api.v1")).delete() }
    runCatching {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (ks.containsAlias("orbis.voice.cleanup.api.v1")) ks.deleteEntry("orbis.voice.cleanup.api.v1")
    }
}

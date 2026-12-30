package com.orbising.orbis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ComposerPredictionsTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun negotiatesComposerPredictionsBasedOnPreferenceAndAck() {
        val offer: JsonObject = buildJsonObject {
            put("dshDesktop", "closed")
            put("hostFeatures", buildJsonArray {
                add(kotlinx.serialization.json.JsonPrimitive("device.features"))
                add(kotlinx.serialization.json.JsonPrimitive(DEVICE_FEATURE_PROMPT_SUGGESTIONS))
            })
        }
        assertTrue(
            DEVICE_FEATURE_PROMPT_SUGGESTIONS in requestedAgentFeatures(
                offer,
                enablePromptSuggestions = true,
            ),
        )
        assertTrue(
            requestedAgentFeatures(
                offer,
                enablePromptSuggestions = false,
            ).isEmpty(),
        )

        val acked: JsonObject = buildJsonObject {
            put("dshDesktop", "closed")
            put("hostFeatures", buildJsonArray {
                add(kotlinx.serialization.json.JsonPrimitive("device.features"))
                add(kotlinx.serialization.json.JsonPrimitive(DEVICE_FEATURE_PROMPT_SUGGESTIONS))
            })
            put("deviceFeatures", buildJsonArray {
                add(kotlinx.serialization.json.JsonPrimitive(DEVICE_FEATURE_PROMPT_SUGGESTIONS))
            })
        }
        assertTrue(requestedAgentFeatures(acked, enablePromptSuggestions = true).isEmpty())
        val revoke = requestedAgentFeatures(acked, enablePromptSuggestions = false)
        assertTrue(revoke.isNotEmpty())
        assertFalse(DEVICE_FEATURE_PROMPT_SUGGESTIONS in revoke)
    }

    @Test
    fun decodesProjectsAndGatesPromptSuggestionsCleanly() {
        val raw = """
            {
              "runtimeId": "codex:thr-1",
              "name": "Codex",
              "cwd": "/repo",
              "status": "idle",
              "sessionId": "thr-1",
              "promptSuggestion": {
                "turnId": "turn-7",
                "text": "运行测试验证兼容性"
              }
            }
        """.trimIndent()
        val decoded = json.decodeFromString<RuntimeSummary>(raw)
        assertEquals(PromptSuggestion("turn-7", "运行测试验证兼容性"), decoded.promptSuggestion)

        val clearedRaw = """
            {
              "runtimeId": "codex:thr-1",
              "name": "Codex",
              "cwd": "/repo",
              "status": "running",
              "sessionId": "thr-1"
            }
        """.trimIndent()
        val cleared = json.decodeFromString<RuntimeSummary>(clearedRaw)
        assertNull(cleared.carryingComposerStatus(decoded).promptSuggestion)

        val ownedPrevious = decoded.copy(domainAvailability = mapOf("identity" to "ready"))
        assertEquals(
            PromptSuggestion("turn-7", "运行测试验证兼容性"),
            cleared.carryingComposerStatus(ownedPrevious).promptSuggestion,
        )

        val sample = PromptSuggestion("turn-7", "运行测试验证兼容性")
        assertEquals(
            sample,
            visiblePromptSuggestion(
                runtimeStatus = "idle",
                suggestion = sample,
                showPromptSuggestions = true,
                currentDraft = "",
                hasAttachments = false,
                hasPendingSend = false,
                isVoiceActive = false,
                dismissedTurnId = null,
            ),
        )
        assertNull(
            visiblePromptSuggestion(
                runtimeStatus = "running",
                suggestion = sample,
                showPromptSuggestions = true,
                currentDraft = "",
                hasAttachments = false,
                hasPendingSend = false,
                isVoiceActive = false,
                dismissedTurnId = null,
            ),
        )
        assertNull(
            visiblePromptSuggestion(
                runtimeStatus = "idle",
                suggestion = sample,
                showPromptSuggestions = true,
                currentDraft = " ",
                hasAttachments = false,
                hasPendingSend = false,
                isVoiceActive = false,
                dismissedTurnId = null,
            ),
        )
        assertNull(
            visiblePromptSuggestion(
                runtimeStatus = "idle",
                suggestion = sample,
                showPromptSuggestions = true,
                currentDraft = "",
                hasAttachments = false,
                hasPendingSend = false,
                isVoiceActive = false,
                dismissedTurnId = "turn-7",
            ),
        )
    }
}

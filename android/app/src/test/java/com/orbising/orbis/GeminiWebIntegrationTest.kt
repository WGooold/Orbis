package com.orbising.orbis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class GeminiWebIntegrationTest {
    private fun json(input: String) = Json.parseToJsonElement(input) as JsonObject

    @Test fun featureOnlyFlowsWhenHostAdvertisesItAndRequiresAcknowledgement() {
        val old = json("""{"hostFeatures":["device.features"],"dshDesktop":null}""")
        val offer = json("""{"hostFeatures":["device.features","$GEMINI_WEB_FEATURE"],"dshDesktop":null}""")
        val ack = json("""{"hostFeatures":["device.features","$GEMINI_WEB_FEATURE"],"deviceFeatures":["$GEMINI_WEB_FEATURE"],"dshDesktop":null}""")
        assertFalse(GEMINI_WEB_FEATURE in deviceAgentFeatures(old))
        assertTrue(GEMINI_WEB_FEATURE in requestedAgentFeatures(offer))
        assertFalse(readyAdmitsGeminiWeb(offer))
        assertTrue(readyAdmitsGeminiWeb(ack))
        assertTrue(requestedAgentFeatures(ack).isEmpty())

        val base = RemoteState(e2eReady = true, sessionConfigurationSupported = true, launchableAgents = setOf(GEMINI_WEB_KIND))
        assertFalse(base.canLaunchGeminiWeb())
        assertTrue(base.copy(geminiWebNegotiated = true).canLaunchGeminiWeb())
    }

    @Test fun attachFactsRejectInvalidValues() {
        assertTrue(GeminiWebAttach("attached", "ok", port = 19_231, activeTabs = 1).valid)
        assertFalse(GeminiWebAttach("unexpected", "bad").valid)
        assertFalse(GeminiWebAttach("blocked", "sign in", port = 0).valid)
    }
}

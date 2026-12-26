package com.orbising.orbis

import android.content.Context
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.unit.LayoutDirection
import androidx.lifecycle.ViewModelStore
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Real Android 15 Emulator Full-Spectrum Multi-Network P2P & Live File-Download E2E Harness (`S1..S9`).
 *
 * Driven by `scripts/test-p2p-android-emulator.mjs` via `-e harnessUrl http://<lanIp>:<port>`,
 * exercising real `RemoteApp` Compose UI + `RemoteViewModel` + `RelayClient` + `SessionP2pTransport`
 * + `PullDownloads` + `ArtifactDownloadStore` with isolated storage (`IsolatedTestApplication`) and
 * real Android-disk SHA-256 verification.
 */
@RunWith(AndroidJUnit4::class)
class SessionP2pMultiNetworkLiveE2EInstrumentedTest {
    @get:Rule
    val compose = createComposeRule()

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun runsAllMultiNetworkSessionP2pScenariosAgainstLiveHostTestbed() {
        val args = InstrumentationRegistry.getArguments()
        val rawHarnessUrl = args.getString("harnessUrl")?.trim()?.trimEnd('/')
        assumeTrue("Requires -e harnessUrl http://<host>:<port>", !rawHarnessUrl.isNullOrEmpty())
        val harnessBase = rawHarnessUrl!!

        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val baseContext = ApplicationProvider.getApplicationContext<Context>()
        val app = IsolatedTestApplication(baseContext, prefix = "p2p-multi-net")
        val owner = ViewModelStore()
        lateinit var model: RemoteViewModel

        try {
            instrumentation.runOnMainSync {
                model = RemoteViewModel(app)
                owner.put("p2p-multi-net", model)
            }
            compose.setContent {
                OrbisTheme(manageWindow = false) {
                    val state by model.state.collectAsState()
                    val homeUi by model.homeUi.collectAsState()
                    val pairingError by model.pairingError.collectAsState()
                    val pairingInProgress by model.pairingInProgress.collectAsState()
                    val feedbackGeometry = remember { FeedbackGeometry() }
                    CompositionLocalProvider(
                        LocalLayoutDirection provides LayoutDirection.Ltr,
                        LocalFeedbackGeometry provides feedbackGeometry,
                        LocalToolDetailAction provides { runtime, summary, part ->
                            model.openToolDetail(runtime, summary, part)
                        },
                        LocalToolContentAvailable provides (state.connection == RelayConnection.ONLINE),
                    ) {
                        Box(Modifier.fillMaxSize().orbisCeramicGrainOverlay(LocalOrbisDarkTheme.current)) {
                            RemoteApp(
                                state = state,
                                hosts = homeUi.hosts,
                                pairingError = pairingError,
                                pairingInProgress = pairingInProgress,
                                model = model,
                                homeUi = homeUi,
                            )
                        }
                    }
                }
            }
            compose.waitForIdle()
            instrumentation.runOnMainSync { model.setFeedbackVisible(true) }

            val nextUrl = "$harnessBase/next"
            val resultUrl = "$harnessBase/result"

            while (true) {
                val cmd = httpGetJson(nextUrl)
                if (cmd == null) {
                    Thread.sleep(150)
                    continue
                }
                val op = cmd["op"]?.jsonPrimitive?.contentOrNull ?: "noop"
                if (op == "noop") {
                    Thread.sleep(100)
                    continue
                }
                val cmdId = cmd["id"]?.jsonPrimitive?.contentOrNull ?: "unknown"
                if (op == "finish") {
                    httpPostJson(
                        resultUrl,
                        buildJsonObject {
                            put("id", cmdId)
                            put("ok", true)
                        },
                    )
                    break
                }
                val reply = executeHarnessOp(cmdId, op, cmd, model, app, instrumentation)
                httpPostJson(resultUrl, reply)
            }
        } finally {
            runCatching { instrumentation.runOnMainSync { owner.clear() } }
            app.dispose()
        }
    }

    private fun executeHarnessOp(
        id: String,
        op: String,
        payload: JsonObject,
        model: RemoteViewModel,
        app: IsolatedTestApplication,
        instrumentation: android.app.Instrumentation,
    ): JsonObject {
        return when (op) {
            "status" -> {
                val st = model.state.value
                buildJsonObject {
                    put("id", id)
                    put("ok", true)
                    put("selectedHostId", st.hostId)
                    put("activePath", st.path ?: "relay")
                    put("transfersConnected", st.e2eReady && st.connection == RelayConnection.ONLINE)
                    put("pairedHostIds", JsonArray(model.hosts.value.map { JsonPrimitive(it.hostId) }))
                }
            }
            "set_foreground" -> {
                val visible = payload["visible"]?.jsonPrimitive?.booleanOrNull ?: true
                instrumentation.runOnMainSync {
                    model.setFeedbackVisible(visible)
                }
                compose.waitForIdle()
                val st = model.state.value
                buildJsonObject {
                    put("id", id)
                    put("ok", true)
                    put("visible", visible)
                    put("activePath", st.path ?: "relay")
                }
            }
            "select_host" -> {
                val hostId = payload["hostId"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (hostId.isBlank()) {
                    return buildJsonObject {
                        put("id", id)
                        put("ok", false)
                        put("error", "missing_hostId")
                    }
                }
                instrumentation.runOnMainSync { model.selectHost(hostId) }
                Thread.sleep(100)
                val st = model.state.value
                buildJsonObject {
                    put("id", id)
                    put("ok", st.hostId == hostId)
                    put("selectedHostId", st.hostId)
                    put("activePath", st.path ?: "relay")
                }
            }
            "unpair" -> {
                val targetHostId = payload["hostId"]?.jsonPrimitive?.contentOrNull
                instrumentation.runOnMainSync {
                    if (!targetHostId.isNullOrBlank()) {
                        model.unpair(targetHostId)
                    } else {
                        model.hosts.value.map { it.hostId }.forEach { model.unpair(it) }
                    }
                }
                Thread.sleep(220)
                compose.waitForIdle()
                buildJsonObject {
                    put("id", id)
                    put("ok", true)
                    put("pairedHostIds", JsonArray(model.hosts.value.map { JsonPrimitive(it.hostId) }))
                }
            }
            "pair" -> {
                val rawQr = payload["qr"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val parsed = parsePairingQrV2(rawQr)
                    ?: return buildJsonObject {
                        put("id", id)
                        put("ok", false)
                        put("error", "invalid_qr")
                    }
                if (model.hosts.value.any { it.hostId == parsed.hostId }) {
                    instrumentation.runOnMainSync { model.unpair(parsed.hostId) }
                    Thread.sleep(180)
                }
                val waitStart = System.currentTimeMillis()
                while (model.pairingInProgress.value && System.currentTimeMillis() - waitStart < 10_000L) {
                    Thread.sleep(50)
                }
                instrumentation.runOnMainSync {
                    model.setFeedbackVisible(true)
                    model.pair(parsed.relayUrl, parsed.code, rawQr)
                }
                val pairDeadline = System.currentTimeMillis() + 25_000L
                while (System.currentTimeMillis() < pairDeadline) {
                    if (!model.pairingInProgress.value) {
                        val err = model.pairingError.value
                        if (err != null) {
                            return buildJsonObject {
                                put("id", id)
                                put("ok", false)
                                put("error", err)
                            }
                        }
                        if (model.hosts.value.any { it.hostId == parsed.hostId }) break
                    }
                    Thread.sleep(50)
                }
                instrumentation.runOnMainSync { model.selectHost(parsed.hostId) }
                val readyDeadline = System.currentTimeMillis() + 25_000L
                while (System.currentTimeMillis() < readyDeadline) {
                    val st = model.state.value
                    if (st.hostId == parsed.hostId && st.e2eReady && st.connection == RelayConnection.ONLINE) {
                        break
                    }
                    Thread.sleep(50)
                }
                compose.waitForIdle()
                val st = model.state.value
                val ready = st.hostId == parsed.hostId && st.e2eReady && st.connection == RelayConnection.ONLINE
                buildJsonObject {
                    put("id", id)
                    put("ok", ready)
                    put("hostId", parsed.hostId)
                    put("activePath", st.path ?: "relay")
                    put("transfersConnected", ready)
                    if (!ready) put("error", "e2e_not_ready_after_pair")
                }
            }
            "download" -> {
                val remotePath = payload["remotePath"]?.jsonPrimitive?.contentOrNull.orEmpty().trim()
                if (remotePath.isEmpty()) {
                    return buildJsonObject {
                        put("id", id)
                        put("ok", false)
                        put("error", "missing_remotePath")
                    }
                }
                val timeoutMs = (payload["timeoutMs"]?.jsonPrimitive?.intOrNull ?: 90_000).toLong()
                val readyWait = System.currentTimeMillis() + 10_000L
                while (System.currentTimeMillis() < readyWait) {
                    val st = model.state.value
                    if (st.e2eReady && st.connection == RelayConnection.ONLINE) break
                    Thread.sleep(50)
                }
                val hostId = model.state.value.hostId
                    ?: return buildJsonObject {
                        put("id", id)
                        put("ok", false)
                        put("error", "no_active_host")
                    }
                val expectedTaskId = fileDownloadTaskId(hostId, remotePath)
                if (model.state.value.downloads.containsKey(expectedTaskId)) {
                    instrumentation.runOnMainSync { model.deleteDownloads(setOf(expectedTaskId)) }
                    Thread.sleep(60)
                }

                val observedPaths = ArrayList<String>(4)
                fun recordPath() {
                    val cur = model.state.value.path ?: "relay"
                    if (observedPaths.lastOrNull() != cur) observedPaths.add(cur)
                }
                recordPath()
                val startNs = System.nanoTime()
                var queuedOk = false
                instrumentation.runOnMainSync {
                    queuedOk = model.downloadFile(remotePath, fromSharedWorkspace = true)
                }
                if (!queuedOk) {
                    return buildJsonObject {
                        put("id", id)
                        put("ok", false)
                        put("error", "download_queue_rejected")
                    }
                }
                val deadlineNs = startNs + timeoutMs * 1_000_000L
                var settled: ArtifactDownload? = null
                while (System.nanoTime() < deadlineNs) {
                    recordPath()
                    val cur = model.state.value.downloads[expectedTaskId]
                    if (cur != null) {
                        settled = cur
                        if (cur.status !in setOf("queued", "downloading")) break
                    }
                    Thread.sleep(35)
                }
                val elapsedMs = ((System.nanoTime() - startNs) / 1_000_000.0).toInt().coerceAtLeast(1)
                recordPath()
                compose.waitForIdle()
                val finalTask = model.state.value.downloads[expectedTaskId] ?: settled
                    ?: return buildJsonObject {
                        put("id", id)
                        put("ok", false)
                        put("error", "download_task_missing")
                        put("elapsedMs", elapsedMs)
                    }
                val savedLocation = finalTask.savedLocation
                if (finalTask.status != "completed" || savedLocation.isNullOrBlank()) {
                    return buildJsonObject {
                        put("id", id)
                        put("ok", false)
                        put("status", finalTask.status)
                        put("error", finalTask.error ?: "download_not_completed:${finalTask.status}")
                        put("received", finalTask.receivedBytes)
                        put("size", finalTask.artifact?.size ?: 0L)
                        put("elapsedMs", elapsedMs)
                        put("observedPaths", JsonArray(observedPaths.map(::JsonPrimitive)))
                    }
                }
                val bytes = runBlocking {
                    readSavedLocationBytes(app, savedLocation, maxBytes = 64L * 1024L * 1024L)
                } ?: return buildJsonObject {
                    put("id", id)
                    put("ok", false)
                    put("error", "saved_location_read_failed:$savedLocation")
                    put("elapsedMs", elapsedMs)
                }
                val digestHex = MessageDigest.getInstance("SHA-256")
                    .digest(bytes)
                    .joinToString("") { "%02x".format(it) }
                val mibPerSec = ((bytes.size.toDouble() / (1024.0 * 1024.0)) / (elapsedMs.toDouble() / 1000.0))
                val roundedMibPerSec = kotlin.math.round(mibPerSec * 100.0) / 100.0
                buildJsonObject {
                    put("id", id)
                    put("ok", true)
                    put("status", finalTask.status)
                    put("size", bytes.size)
                    put("sha256", digestHex)
                    put("elapsedMs", elapsedMs)
                    put("mibPerSec", roundedMibPerSec)
                    put("finalActivePath", model.state.value.path ?: "relay")
                    put("observedPaths", JsonArray(observedPaths.map(::JsonPrimitive)))
                }
            }
            else -> buildJsonObject {
                put("id", id)
                put("ok", false)
                put("error", "unknown_op:$op")
            }
        }
    }

    private fun httpGetJson(urlString: String): JsonObject? {
        return runCatching {
            val conn = (URL(urlString).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 5_000
                readTimeout = 10_000
                useCaches = false
            }
            try {
                if (conn.responseCode != 200) return null
                val text = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                json.parseToJsonElement(text).jsonObject
            } finally {
                conn.disconnect()
            }
        }.getOrNull()
    }

    private fun httpPostJson(urlString: String, bodyObj: JsonObject) {
        val bytes = bodyObj.toString().toByteArray(Charsets.UTF_8)
        repeat(5) {
            val ok = runCatching {
                val conn = (URL(urlString).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 5_000
                    readTimeout = 10_000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    setFixedLengthStreamingMode(bytes.size)
                }
                try {
                    conn.outputStream.use { it.write(bytes) }
                    conn.responseCode in 200..299
                } finally {
                    conn.disconnect()
                }
            }.getOrDefault(false)
            if (ok) return
            Thread.sleep(100)
        }
    }
}

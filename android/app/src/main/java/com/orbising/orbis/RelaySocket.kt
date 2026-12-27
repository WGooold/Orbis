package com.orbising.orbis

import kotlinx.coroutines.CompletableDeferred
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString

/** A single pre-auth WebSocket attempt. */
internal interface RelaySocketConnection {
    val supportsHistoryStreams: Boolean get() = false
    val isRealNetworkSocket: Boolean get() = false
    fun start()
    fun queueSize(): Long
    fun send(text: String): Boolean
    fun close(code: Int = 1000, reason: String? = null): Boolean
    fun cancel()
    suspend fun cancelAndJoin() { cancel() }
    fun setBusinessReady(ready: Boolean) {}
}

internal interface RelaySocketListener {
    fun onOpen(connection: RelaySocketConnection) {}
    fun onMessage(connection: RelaySocketConnection, text: String) {}
    fun onBinaryMessage(connection: RelaySocketConnection, bytes: ByteArray) {}
    fun onClosed(connection: RelaySocketConnection, code: Int, reason: String) {}
    fun onFailure(connection: RelaySocketConnection, error: Throwable) {}
}

/** WebSocket-only Relay connection owner. */
internal class RelaySocket(
    private val http: OkHttpClient,
    private val originalRequest: Request,
    private val listener: RelaySocketListener,
    private val wsFactory: (Request, WebSocketListener) -> WebSocket = http::newWebSocket,
) : RelaySocketConnection {
    override val isRealNetworkSocket: Boolean get() = true
    private enum class State { NEW, CONNECTING, OPEN, CLOSED }
    private val lock = Any()
    private var state = State.NEW
    private var ws: WebSocket? = null
    private var wsStarted = false
    private val wsStopped = CompletableDeferred<Unit>()

    override fun start() {
        synchronized(lock) {
            if (state != State.NEW) return
            state = State.CONNECTING
            wsStarted = true
            ws = wsFactory(originalRequest, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    val accepted = synchronized(lock) {
                        if (ws !== webSocket || state != State.CONNECTING) false
                        else {
                            state = State.OPEN
                            true
                        }
                    }
                    if (accepted) listener.onOpen(this@RelaySocket)
                    else webSocket.cancel()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val active = synchronized(lock) { ws === webSocket && state == State.OPEN }
                    if (active) listener.onMessage(this@RelaySocket, text)
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    val active = synchronized(lock) { ws === webSocket && state == State.OPEN }
                    if (active) listener.onBinaryMessage(this@RelaySocket, bytes.toByteArray())
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(code, reason)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    val notify = synchronized(lock) {
                        if (ws !== webSocket || state == State.CLOSED) false
                        else {
                            state = State.CLOSED
                            ws = null
                            true
                        }
                    }
                    wsStopped.complete(Unit)
                    if (notify) listener.onClosed(this@RelaySocket, code, reason)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    val notify = synchronized(lock) {
                        if (ws !== webSocket || state == State.CLOSED) false
                        else {
                            state = State.CLOSED
                            ws = null
                            true
                        }
                    }
                    wsStopped.complete(Unit)
                    if (notify) listener.onFailure(this@RelaySocket, t)
                }
            })
        }
    }

    override fun queueSize(): Long = synchronized(lock) { ws?.queueSize() ?: 0L }

    override fun send(text: String): Boolean {
        val current = synchronized(lock) { if (state == State.OPEN) ws else null } ?: return false
        return current.send(text)
    }

    override fun close(code: Int, reason: String?): Boolean {
        val current = synchronized(lock) {
            if (state == State.CLOSED) return false
            state = State.CLOSED
            ws.also { ws = null }
        }
        return current?.close(code, reason) ?: false
    }

    override fun cancel() {
        val current = synchronized(lock) {
            state = State.CLOSED
            ws.also { ws = null }
        }
        current?.cancel()
        if (!wsStarted) wsStopped.complete(Unit)
    }

    override suspend fun cancelAndJoin() {
        cancel()
        wsStopped.await()
    }
}

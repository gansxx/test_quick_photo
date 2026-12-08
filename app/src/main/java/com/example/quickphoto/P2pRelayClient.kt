package com.example.quickphoto

import android.net.Uri
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class P2pRelayClient(
  private val config: ServerConfig,
  private val deviceId: String,
  private val timeoutSeconds: Int,
  private val sink: P2pOutputSink,
  private val autoAcceptProvider: () -> Boolean,
  private val onConnectionChange: (Boolean) -> Unit,
  private val onStateChange: (P2pActiveTransfer?) -> Unit
) {
  private val stopped = AtomicBoolean(false)
  private val client: OkHttpClient = createTransferHttpClient(timeoutSeconds)
    .newBuilder()
    .pingInterval(20, TimeUnit.SECONDS)
    .build()

  @Volatile private var socket: WebSocket? = null
  @Volatile private var handler: P2pReceiveSessionHandler? = null
  @Volatile private var reconnectThread: Thread? = null

  fun start() {
    connect()
  }

  private fun connect() {
    if (stopped.get()) return
    val url = "ws://${config.host}:${config.port}/api/p2p/relay?role=receiver&deviceId=${Uri.encode(deviceId)}"
    val request = Request.Builder().url(url).build()

    val session = P2pReceiveSessionHandler(
      mode = "relay",
      sink = sink,
      autoAcceptProvider = autoAcceptProvider,
      sendTextFn = { text -> socket?.send(text) },
      onStateChange = onStateChange
    )
    handler = session

    val listener = object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        socket = webSocket
        onConnectionChange(true)
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        session.onTextMessage(text)
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
        session.onBinaryMessage(bytes.toByteArray())
      }

      override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
        if (socket === webSocket) socket = null
        onConnectionChange(false)
        session.onDisconnected()
        scheduleReconnect()
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        if (socket === webSocket) socket = null
        onConnectionChange(false)
        session.onDisconnected()
        scheduleReconnect()
      }
    }

    socket = client.newWebSocket(request, listener)
  }

  private fun scheduleReconnect() {
    if (stopped.get()) return
    val t = Thread({
      try {
        Thread.sleep(3000)
        if (!stopped.get()) {
          connect()
        }
      } catch (_: InterruptedException) {
        // stopped
      }
    }, "qp-p2p-relay-reconnect")
    t.isDaemon = true
    reconnectThread = t
    t.start()
  }

  fun acceptIncoming(transferId: String) {
    handler?.acceptIncoming(transferId)
  }

  fun rejectIncoming(transferId: String) {
    handler?.rejectIncoming(transferId)
  }

  fun togglePause() {
    handler?.togglePause()
  }

  fun cancelTransfer() {
    handler?.cancelTransfer()
  }

  fun clearFinished() {
    handler?.clearFinished()
  }

  fun stop() {
    stopped.set(true)
    reconnectThread?.interrupt()
    handler?.onDisconnected()
    runCatching { socket?.close(1000, "stopped") }
    socket = null
  }
}

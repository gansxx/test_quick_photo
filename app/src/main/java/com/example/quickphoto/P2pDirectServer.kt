package com.example.quickphoto

import java.io.BufferedInputStream
import java.io.DataInputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.Collections
import java.util.concurrent.atomic.AtomicBoolean

enum class P2pTransferPhase {
  OFFERING,
  RECEIVING,
  PAUSED,
  COMPLETED,
  CANCELLED,
  ERROR
}

data class P2pActiveTransfer(
  val transferId: String,
  val name: String,
  val totalBytes: Long,
  val receivedBytes: Long,
  val mimeType: String,
  val mode: String,
  val phase: P2pTransferPhase,
  val speedBps: Long = 0L,
  val windowBytes: Int = P2P_DEFAULT_WINDOW_BYTES,
  val paused: Boolean = false,
  val savedPath: String? = null,
  val errorMessage: String? = null
)

interface P2pWritableTarget {
  val outputStream: OutputStream
  fun finalizeTarget(): String
  fun abortTarget()
}

interface P2pOutputSink {
  fun open(name: String, mimeType: String): P2pWritableTarget?
}

class P2pReceiveSessionHandler(
  private val mode: String,
  private val sink: P2pOutputSink,
  private val autoAcceptProvider: () -> Boolean,
  private val sendTextFn: (String) -> Unit,
  private val onStateChange: (P2pActiveTransfer?) -> Unit
) {
  private val stateLock = Any()
  private var current: P2pActiveTransfer? = null
  private var target: P2pWritableTarget? = null
  private var lastAckedBytes = 0L
  private var speedWindowStartMs = 0L
  private var speedWindowBytes = 0L
  private var lastUiEmitMs = 0L

  private fun emit(state: P2pActiveTransfer?, force: Boolean = true) {
    val now = System.currentTimeMillis()
    if (!force && now - lastUiEmitMs < 100L) return
    lastUiEmitMs = now
    onStateChange(state)
  }

  private fun sendJson(fields: Map<String, Any?>) {
    runCatching { sendTextFn(encodeJsonObject(fields)) }
  }

  private fun sendJsonAsync(fields: Map<String, Any?>, threadName: String = "qp-p2p-send") {
    Thread({ sendJson(fields) }, threadName).apply {
      isDaemon = true
      start()
    }
  }

  private fun sendAck(transferId: String, ackedBytes: Long, paused: Boolean) {
    lastAckedBytes = ackedBytes
    sendJson(
      mapOf(
        "type" to "ack",
        "transferId" to transferId,
        "ackedBytes" to ackedBytes,
        "windowBytes" to P2P_DEFAULT_WINDOW_BYTES,
        "paused" to paused
      )
    )
  }

  private fun sendAckAsync(transferId: String, ackedBytes: Long, paused: Boolean) {
    lastAckedBytes = ackedBytes
    sendJsonAsync(
      mapOf(
        "type" to "ack",
        "transferId" to transferId,
        "ackedBytes" to ackedBytes,
        "windowBytes" to P2P_DEFAULT_WINDOW_BYTES,
        "paused" to paused
      ),
      "qp-p2p-ack"
    )
  }

  private fun openSinkAndAccept(offering: P2pActiveTransfer) {
    val opened = sink.open(offering.name, offering.mimeType)
    if (opened == null) {
      synchronized(stateLock) {
        if (current?.transferId != offering.transferId) return
        current = offering.copy(phase = P2pTransferPhase.ERROR, errorMessage = "无法创建本地接收文件")
        emit(current, force = true)
      }
      sendJson(
        mapOf(
          "type" to "error",
          "transferId" to offering.transferId,
          "message" to "无法创建本地接收文件"
        )
      )
      return
    }

    val stillOffering = synchronized(stateLock) {
      val cur = current
      if (cur == null || cur.transferId != offering.transferId || cur.phase != P2pTransferPhase.OFFERING) {
        false
      } else {
        target = opened
        speedWindowStartMs = System.currentTimeMillis()
        speedWindowBytes = 0L
        current = cur.copy(phase = P2pTransferPhase.RECEIVING)
        emit(current, force = true)
        true
      }
    }

    if (!stillOffering) {
      opened.abortTarget()
      return
    }

    sendJson(
      mapOf(
        "type" to "accept",
        "transferId" to offering.transferId,
        "windowBytes" to P2P_DEFAULT_WINDOW_BYTES,
        "chunkSize" to P2P_DEFAULT_CHUNK_SIZE
      )
    )
  }

  fun onTextMessage(raw: String) {
    val msg = parseFlatJsonObject(raw)
    val type = msg["type"] ?: return
    when (type) {
      "offer" -> handleOffer(msg)
      "control" -> handleControl(msg)
      "eof" -> handleEof(msg)
      "error" -> handlePeerError(msg)
    }
  }

  private fun handleOffer(msg: Map<String, String>) {
    val transferId = msg["transferId"]?.takeIf { it.isNotBlank() } ?: return
    val name = msg["name"]?.takeIf { it.isNotBlank() } ?: "file.bin"
    val size = msg["size"]?.toLongOrNull() ?: -1L
    val mimeType = msg["mimeType"]?.takeIf { it.isNotBlank() } ?: "application/octet-stream"

    if (size <= 0L) {
      sendJson(mapOf("type" to "reject", "transferId" to transferId, "reason" to "文件大小无效"))
      return
    }

    val existing = synchronized(stateLock) { current }
    if (existing != null &&
      (existing.phase == P2pTransferPhase.OFFERING ||
        existing.phase == P2pTransferPhase.RECEIVING ||
        existing.phase == P2pTransferPhase.PAUSED)
    ) {
      sendJson(mapOf("type" to "reject", "transferId" to transferId, "reason" to "接收端正忙"))
      return
    }

    val offering = P2pActiveTransfer(
      transferId = transferId,
      name = name,
      totalBytes = size,
      receivedBytes = 0L,
      mimeType = mimeType,
      mode = mode,
      phase = P2pTransferPhase.OFFERING
    )

    synchronized(stateLock) {
      current = offering
      target = null
      lastAckedBytes = 0L
      speedWindowStartMs = System.currentTimeMillis()
      speedWindowBytes = 0L
    }

    if (autoAcceptProvider()) {
      openSinkAndAccept(offering)
    } else {
      emit(offering, force = true)
    }
  }

  fun onBinaryMessage(frame: ByteArray) {
    val offset = decodeChunkOffset(frame)
    val payloadLen = frame.size - 8
    val stateSnapshot: P2pActiveTransfer
    val activeTarget: P2pWritableTarget

    synchronized(stateLock) {
      val cur = current ?: return
      if (cur.phase != P2pTransferPhase.RECEIVING && cur.phase != P2pTransferPhase.PAUSED) return
      val tgt = target ?: return
      if (offset == null || payloadLen < 0 || offset != cur.receivedBytes) {
        tgt.abortTarget()
        target = null
        val err = cur.copy(phase = P2pTransferPhase.ERROR, errorMessage = "分片偏移校验失败")
        current = err
        emit(err, force = true)
        sendJson(mapOf("type" to "error", "transferId" to cur.transferId, "message" to "分片偏移校验失败"))
        return
      }
      stateSnapshot = cur
      activeTarget = tgt
    }

    try {
      if (payloadLen > 0) {
        activeTarget.outputStream.write(frame, 8, payloadLen)
      }
    } catch (err: Throwable) {
      synchronized(stateLock) {
        activeTarget.abortTarget()
        target = null
        val errState = stateSnapshot.copy(
          phase = P2pTransferPhase.ERROR,
          errorMessage = "写入存储失败：${err.message ?: "IO 错误"}"
        )
        current = errState
        emit(errState, force = true)
      }
      sendJson(
        mapOf(
          "type" to "error",
          "transferId" to stateSnapshot.transferId,
          "message" to "写入本地存储失败"
        )
      )
      return
    }

    var shouldAck = false
    var updatedState: P2pActiveTransfer? = null
    synchronized(stateLock) {
      val cur = current ?: return
      if (cur.transferId != stateSnapshot.transferId) return
      val nextReceived = cur.receivedBytes + payloadLen
      speedWindowBytes += payloadLen
      val now = System.currentTimeMillis()
      val elapsedMs = now - speedWindowStartMs
      val nextSpeed = if (elapsedMs >= 400L) {
        val inst = (speedWindowBytes * 1000L) / elapsedMs
        speedWindowStartMs = now
        speedWindowBytes = 0L
        if (cur.speedBps > 0L) (cur.speedBps * 2 + inst * 3) / 5 else inst
      } else {
        cur.speedBps
      }

      val next = cur.copy(receivedBytes = nextReceived, speedBps = nextSpeed)
      current = next
      updatedState = next
      if (nextReceived - lastAckedBytes >= P2P_ACK_STEP_BYTES || nextReceived >= next.totalBytes) {
        shouldAck = true
      }
    }

    updatedState?.let {
      if (shouldAck) {
        sendAck(it.transferId, it.receivedBytes, it.paused)
      }
      emit(it, force = shouldAck)
    }
  }

  private fun handleControl(msg: Map<String, String>) {
    val transferId = msg["transferId"] ?: return
    val action = msg["action"] ?: return
    synchronized(stateLock) {
      val cur = current ?: return
      if (cur.transferId != transferId) return
      when (action) {
        "pause" -> {
          current = cur.copy(phase = P2pTransferPhase.PAUSED)
          emit(current, force = true)
        }
        "resume" -> {
          current = cur.copy(
            phase = if (cur.paused) P2pTransferPhase.PAUSED else P2pTransferPhase.RECEIVING
          )
          emit(current, force = true)
        }
        "cancel" -> {
          target?.abortTarget()
          target = null
          current = cur.copy(phase = P2pTransferPhase.CANCELLED, errorMessage = "发送端已取消传输")
          emit(current, force = true)
        }
      }
    }
  }

  private fun handleEof(msg: Map<String, String>) {
    val transferId = msg["transferId"] ?: return
    val cur: P2pActiveTransfer
    val tgt: P2pWritableTarget
    synchronized(stateLock) {
      val state = current ?: return
      if (state.transferId != transferId) return
      cur = state
      tgt = target ?: return
    }

    if (cur.receivedBytes != cur.totalBytes) {
      synchronized(stateLock) {
        tgt.abortTarget()
        target = null
        current = cur.copy(
          phase = P2pTransferPhase.ERROR,
          errorMessage = "文件完整性校验失败 (${cur.receivedBytes}/${cur.totalBytes})"
        )
        emit(current, force = true)
      }
      sendJson(mapOf("type" to "error", "transferId" to transferId, "message" to "接收字节数不完整"))
      return
    }

    try {
      val savedPath = tgt.finalizeTarget()
      synchronized(stateLock) {
        target = null
        current = cur.copy(
          phase = P2pTransferPhase.COMPLETED,
          savedPath = savedPath,
          paused = false
        )
        emit(current, force = true)
      }
      sendJson(
        mapOf(
          "type" to "complete",
          "transferId" to transferId,
          "receivedBytes" to cur.receivedBytes,
          "savedPath" to savedPath
        )
      )
    } catch (err: Throwable) {
      synchronized(stateLock) {
        tgt.abortTarget()
        target = null
        current = cur.copy(
          phase = P2pTransferPhase.ERROR,
          errorMessage = "保存文件失败：${err.message ?: "IO 错误"}"
        )
        emit(current, force = true)
      }
      sendJson(mapOf("type" to "error", "transferId" to transferId, "message" to "完成保存失败"))
    }
  }

  private fun handlePeerError(msg: Map<String, String>) {
    val transferId = msg["transferId"]
    val message = msg["message"] ?: "对端发生错误"
    synchronized(stateLock) {
      val cur = current ?: return
      if (transferId != null && cur.transferId != transferId) return
      target?.abortTarget()
      target = null
      current = cur.copy(phase = P2pTransferPhase.ERROR, errorMessage = message)
      emit(current, force = true)
    }
  }

  fun acceptIncoming(transferId: String) {
    val offering = synchronized(stateLock) {
      val cur = current ?: return
      if (cur.transferId != transferId || cur.phase != P2pTransferPhase.OFFERING) return
      cur
    }
    Thread({ openSinkAndAccept(offering) }, "qp-p2p-accept-open").apply {
      isDaemon = true
      start()
    }
  }

  fun rejectIncoming(transferId: String) {
    val rejected = synchronized(stateLock) {
      val cur = current ?: return
      if (cur.transferId != transferId || cur.phase != P2pTransferPhase.OFFERING) return
      current = cur.copy(phase = P2pTransferPhase.CANCELLED, errorMessage = "已拒绝接收")
      emit(current, force = true)
      true
    }
    if (rejected) {
      sendJsonAsync(
        mapOf("type" to "reject", "transferId" to transferId, "reason" to "用户拒绝接收"),
        "qp-p2p-reject"
      )
    }
  }

  fun togglePause() {
    val updated = synchronized(stateLock) {
      val cur = current ?: return
      if (cur.phase != P2pTransferPhase.RECEIVING && cur.phase != P2pTransferPhase.PAUSED) return
      val nextPaused = !cur.paused
      val next = cur.copy(
        paused = nextPaused,
        phase = if (nextPaused) P2pTransferPhase.PAUSED else P2pTransferPhase.RECEIVING
      )
      current = next
      next
    }
    sendAckAsync(updated.transferId, updated.receivedBytes, updated.paused)
    emit(updated, force = true)
  }

  fun cancelTransfer() {
    val tid = synchronized(stateLock) {
      val cur = current ?: return
      target?.abortTarget()
      target = null
      current = cur.copy(phase = P2pTransferPhase.CANCELLED, errorMessage = "已取消接收")
      emit(current, force = true)
      cur.transferId
    }
    sendJsonAsync(
      mapOf("type" to "control", "transferId" to tid, "action" to "cancel"),
      "qp-p2p-cancel"
    )
  }

  fun clearFinished() {
    synchronized(stateLock) {
      val phase = current?.phase ?: return
      if (phase == P2pTransferPhase.COMPLETED ||
        phase == P2pTransferPhase.CANCELLED ||
        phase == P2pTransferPhase.ERROR
      ) {
        current = null
        emit(null, force = true)
      }
    }
  }

  fun onDisconnected() {
    synchronized(stateLock) {
      val cur = current ?: return
      if (cur.phase == P2pTransferPhase.RECEIVING ||
        cur.phase == P2pTransferPhase.PAUSED ||
        cur.phase == P2pTransferPhase.OFFERING
      ) {
        target?.abortTarget()
        target = null
        current = cur.copy(phase = P2pTransferPhase.ERROR, errorMessage = "连接已断开")
        emit(current, force = true)
      }
    }
  }
}

class P2pDirectServer(
  private val sink: P2pOutputSink,
  private val autoAcceptProvider: () -> Boolean,
  private val onStateChange: (P2pActiveTransfer?) -> Unit
) {
  private val serverSocket = ServerSocket(0)
  private val running = AtomicBoolean(true)
  private val sessionLock = Any()
  @Volatile private var activeHandler: P2pReceiveSessionHandler? = null
  @Volatile private var latestState: P2pActiveTransfer? = null

  val port: Int get() = serverSocket.localPort

  init {
    Thread({
      while (running.get()) {
        val socket = try {
          serverSocket.accept()
        } catch (_: Throwable) {
          break
        }
        Thread({ handleClientSocket(socket) }, "qp-p2p-conn").apply {
          isDaemon = true
          start()
        }
      }
    }, "qp-p2p-accept").apply {
      isDaemon = true
      start()
    }
  }

  private fun publishState(state: P2pActiveTransfer?) {
    latestState = state
    onStateChange(state)
  }

  private fun handleClientSocket(socket: Socket) {
    try {
      socket.tcpNoDelay = true
      socket.soTimeout = 0
      val rawIn = BufferedInputStream(socket.getInputStream(), 64 * 1024)
      val out = socket.getOutputStream()
      val headerBlock = readHttpHeaderBlock(rawIn) ?: return

      val lines = headerBlock.split("\r\n")
      val requestLine = lines.firstOrNull().orEmpty()
      val parts = requestLine.split(" ")
      val method = parts.getOrNull(0)?.uppercase().orEmpty()
      val path = parts.getOrNull(1).orEmpty()
      val headers = LinkedHashMap<String, String>()
      for (line in lines.drop(1)) {
        val idx = line.indexOf(':')
        if (idx > 0) {
          headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
        }
      }

      if (method == "OPTIONS") {
        out.write(
          (
            "HTTP/1.1 204 No Content\r\n" +
              "Access-Control-Allow-Origin: *\r\n" +
              "Access-Control-Allow-Methods: GET, OPTIONS\r\n" +
              "Access-Control-Allow-Headers: *\r\n" +
              "Access-Control-Allow-Private-Network: true\r\n" +
              "Connection: close\r\n\r\n"
            ).toByteArray(StandardCharsets.US_ASCII)
        )
        out.flush()
        return
      }

      if (method == "GET" && path.startsWith("/p2p/ping")) {
        val body = "{\"ok\":true,\"port\":$port}".toByteArray(StandardCharsets.UTF_8)
        out.write(
          (
            "HTTP/1.1 200 OK\r\n" +
              "Content-Type: application/json\r\n" +
              "Content-Length: ${body.size}\r\n" +
              "Access-Control-Allow-Origin: *\r\n" +
              "Access-Control-Allow-Private-Network: true\r\n" +
              "Connection: close\r\n\r\n"
            ).toByteArray(StandardCharsets.US_ASCII)
        )
        out.write(body)
        out.flush()
        return
      }

      val upgrade = headers["upgrade"]?.lowercase()
      val wsKey = headers["sec-websocket-key"]
      if (upgrade != "websocket" || wsKey.isNullOrBlank() || !path.startsWith("/p2p")) {
        out.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
        out.flush()
        return
      }

      val acceptKey = computeWebSocketAcceptKey(wsKey)
      out.write(
        (
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Accept: $acceptKey\r\n" +
            "Access-Control-Allow-Origin: *\r\n\r\n"
          ).toByteArray(StandardCharsets.US_ASCII)
      )
      out.flush()

      val writeLock = Any()
      val handler = P2pReceiveSessionHandler(
        mode = "direct",
        sink = sink,
        autoAcceptProvider = autoAcceptProvider,
        sendTextFn = { text ->
          writeWsFrame(out, writeLock, 0x1, text.toByteArray(StandardCharsets.UTF_8))
        },
        onStateChange = ::publishState
      )
      synchronized(sessionLock) {
        activeHandler = handler
      }

      val dataIn = DataInputStream(rawIn)
      try {
        while (running.get() && !socket.isClosed) {
          val msg = readWsMessage(dataIn) { pingPayload ->
            writeWsFrame(out, writeLock, 0xA, pingPayload)
          } ?: break

          when (msg.opcode) {
            0x1 -> handler.onTextMessage(String(msg.payload, StandardCharsets.UTF_8))
            0x2 -> handler.onBinaryMessage(msg.payload)
          }
        }
      } finally {
        handler.onDisconnected()
        synchronized(sessionLock) {
          if (activeHandler === handler) {
            activeHandler = null
          }
        }
      }
    } catch (_: Throwable) {
      // connection closed
    } finally {
      runCatching { socket.close() }
    }
  }

  fun acceptIncoming(transferId: String) {
    activeHandler?.acceptIncoming(transferId)
  }

  fun rejectIncoming(transferId: String) {
    activeHandler?.rejectIncoming(transferId)
  }

  fun togglePause() {
    activeHandler?.togglePause()
  }

  fun cancelTransfer() {
    activeHandler?.cancelTransfer()
  }

  fun clearFinished() {
    activeHandler?.clearFinished()
    if (latestState?.phase == P2pTransferPhase.COMPLETED ||
      latestState?.phase == P2pTransferPhase.CANCELLED ||
      latestState?.phase == P2pTransferPhase.ERROR
    ) {
      publishState(null)
    }
  }

  fun stop() {
    running.set(false)
    activeHandler?.cancelTransfer()
    runCatching { serverSocket.close() }
  }
}

fun getLocalLanIpv4Addresses(): List<String> {
  val ips = ArrayList<String>()
  runCatching {
    for (ni in Collections.list(NetworkInterface.getNetworkInterfaces())) {
      if (!ni.isUp || ni.isLoopback || ni.isVirtual) continue
      for (addr in Collections.list(ni.inetAddresses)) {
        if (addr is Inet4Address && !addr.isLoopbackAddress) {
          addr.hostAddress?.let { ips.add(it) }
        }
      }
    }
  }
  return ips.distinct()
}

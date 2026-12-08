package com.example.quickphoto

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.random.Random

class P2pDirectServerTest {
  @Test
  fun protocolHelpersRoundTrip() {
    val accept = computeWebSocketAcceptKey("dGhlIHNhbXBsZSBub25jZQ==")
    assertEquals("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", accept)

    val payload = byteArrayOf(1, 2, 3, 4)
    val offset = 0x0000000102030405L
    val frame = encodeChunkFrame(offset, payload)
    assertEquals(12, frame.size)
    assertEquals(offset, decodeChunkOffset(frame))

    val json = encodeJsonObject(
      mapOf(
        "type" to "offer",
        "transferId" to "t-123",
        "name" to "hello \"world\".bin",
        "size" to 1048576L,
        "paused" to false
      )
    )
    val parsed = parseFlatJsonObject(json)
    assertEquals("offer", parsed["type"])
    assertEquals("t-123", parsed["transferId"])
    assertEquals("hello \"world\".bin", parsed["name"])
    assertEquals("1048576", parsed["size"])
    assertEquals("false", parsed["paused"])
  }

  @Test
  fun directWebSocketStreamsAndVerifiesSha256() {
    val tempDir = Files.createTempDirectory("qp-p2p-test").toFile()
    val sink = object : P2pOutputSink {
      override fun open(name: String, mimeType: String): P2pWritableTarget {
        val outFile = File(tempDir, name)
        val fos = FileOutputStream(outFile)
        return object : P2pWritableTarget {
          override val outputStream: OutputStream = fos
          override fun finalizeTarget(): String {
            fos.close()
            return outFile.absolutePath
          }
          override fun abortTarget() {
            runCatching { fos.close() }
            outFile.delete()
          }
        }
      }
    }

    val server = P2pDirectServer(sink = sink, autoAcceptProvider = { true }, onStateChange = {})
    try {
      val totalBytes = 1536 * 1024 // 1.5 MB
      val payload = Random(42).nextBytes(totalBytes)
      val expectedDigest = MessageDigest.getInstance("SHA-256").digest(payload)

      val acceptLatch = CountDownLatch(1)
      val completeLatch = CountDownLatch(1)
      val ackCount = AtomicInteger(0)
      val ackedBytes = AtomicLong(0L)
      val windowBytes = AtomicInteger(P2P_DEFAULT_WINDOW_BYTES)
      val errorMsg = AtomicReference<String?>(null)

      val client = OkHttpClient()
      val ws = client.newWebSocket(
        Request.Builder().url("ws://127.0.0.1:${server.port}/p2p").build(),
        object : WebSocketListener() {
          override fun onMessage(webSocket: WebSocket, text: String) {
            val msg = parseFlatJsonObject(text)
            when (msg["type"]) {
              "accept" -> {
                msg["windowBytes"]?.toIntOrNull()?.let { windowBytes.set(it) }
                acceptLatch.countDown()
              }
              "ack" -> {
                ackCount.incrementAndGet()
                msg["ackedBytes"]?.toLongOrNull()?.let { ackedBytes.set(it) }
              }
              "complete" -> completeLatch.countDown()
              "error", "reject" -> {
                errorMsg.set(msg["message"] ?: msg["reason"] ?: "error")
                acceptLatch.countDown()
                completeLatch.countDown()
              }
            }
          }

          override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            errorMsg.set(t.message)
            acceptLatch.countDown()
            completeLatch.countDown()
          }
        }
      )

      val transferId = "transfer-unit-1"
      ws.send(
        encodeJsonObject(
          mapOf(
            "type" to "offer",
            "transferId" to transferId,
            "name" to "sample.bin",
            "size" to totalBytes.toLong(),
            "mimeType" to "application/octet-stream",
            "chunkSize" to P2P_DEFAULT_CHUNK_SIZE
          )
        )
      )

      assertTrue("Timed out waiting for accept", acceptLatch.await(10, TimeUnit.SECONDS))
      assertEquals(null, errorMsg.get())

      var offset = 0
      while (offset < totalBytes) {
        val len = minOf(P2P_DEFAULT_CHUNK_SIZE, totalBytes - offset)
        while ((offset.toLong() - ackedBytes.get()) + len > windowBytes.get()) {
          Thread.sleep(5)
        }
        val slice = payload.copyOfRange(offset, offset + len)
        val frame = encodeChunkFrame(offset.toLong(), slice)
        assertTrue(ws.send(frame.toByteString()))
        offset += len
      }

      ws.send(
        encodeJsonObject(
          mapOf(
            "type" to "eof",
            "transferId" to transferId,
            "totalBytes" to totalBytes.toLong()
          )
        )
      )

      assertTrue("Timed out waiting for complete", completeLatch.await(15, TimeUnit.SECONDS))
      assertEquals(null, errorMsg.get())
      assertTrue("Expected at least 2 flow-control acks", ackCount.get() >= 2)

      val savedBytes = File(tempDir, "sample.bin").readBytes()
      val actualDigest = MessageDigest.getInstance("SHA-256").digest(savedBytes)
      assertArrayEquals(expectedDigest, actualDigest)

      ws.close(1000, "done")
      client.dispatcher.executorService.shutdown()
    } finally {
      server.stop()
      tempDir.deleteRecursively()
    }
  }
}

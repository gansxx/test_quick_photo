package com.example.quickphoto

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.OutputStream
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64

const val P2P_DEFAULT_CHUNK_SIZE = 256 * 1024
const val P2P_DEFAULT_WINDOW_BYTES = 4 * 1024 * 1024
const val P2P_ACK_STEP_BYTES = 512 * 1024
const val P2P_MAX_FRAME_BYTES = 16 * 1024 * 1024
private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

data class WsMessage(val opcode: Int, val payload: ByteArray)

fun computeWebSocketAcceptKey(secWebSocketKey: String): String {
  val digest = MessageDigest.getInstance("SHA-1")
    .digest((secWebSocketKey.trim() + WS_GUID).toByteArray(StandardCharsets.US_ASCII))
  return Base64.getEncoder().encodeToString(digest)
}

fun encodeChunkFrame(offset: Long, data: ByteArray, length: Int = data.size): ByteArray {
  val safeLen = length.coerceIn(0, data.size)
  val out = ByteArray(8 + safeLen)
  for (i in 0 until 8) {
    out[i] = ((offset ushr ((7 - i) * 8)) and 0xffL).toByte()
  }
  System.arraycopy(data, 0, out, 8, safeLen)
  return out
}

fun decodeChunkOffset(frame: ByteArray): Long? {
  if (frame.size < 8) return null
  var offset = 0L
  for (i in 0 until 8) {
    offset = (offset shl 8) or (frame[i].toLong() and 0xffL)
  }
  return offset
}

fun escapeJsonString(value: String): String {
  val sb = StringBuilder(value.length + 2)
  sb.append('"')
  for (ch in value) {
    when (ch) {
      '"' -> sb.append("\\\"")
      '\\' -> sb.append("\\\\")
      '\b' -> sb.append("\\b")
      '\u000C' -> sb.append("\\f")
      '\n' -> sb.append("\\n")
      '\r' -> sb.append("\\r")
      '\t' -> sb.append("\\t")
      else -> {
        if (ch.code < 0x20) {
          sb.append(String.format("\\u%04x", ch.code))
        } else {
          sb.append(ch)
        }
      }
    }
  }
  sb.append('"')
  return sb.toString()
}

fun encodeJsonObject(fields: Map<String, Any?>): String {
  val sb = StringBuilder("{")
  var first = true
  for ((k, v) in fields) {
    if (v == null) continue
    if (!first) sb.append(',')
    first = false
    sb.append(escapeJsonString(k)).append(':')
    when (v) {
      is String -> sb.append(escapeJsonString(v))
      is Boolean -> sb.append(if (v) "true" else "false")
      is Number -> sb.append(v.toString())
      else -> sb.append(escapeJsonString(v.toString()))
    }
  }
  sb.append('}')
  return sb.toString()
}

fun parseFlatJsonObject(raw: String): Map<String, String> {
  val s = raw.trim()
  if (s.length < 2 || s[0] != '{' || s[s.length - 1] != '}') return emptyMap()
  val result = LinkedHashMap<String, String>()
  var i = 1
  val end = s.length - 1

  fun skipWs() {
    while (i < end && s[i].isWhitespace()) i++
  }

  fun readQuoted(): String? {
    if (i >= end || s[i] != '"') return null
    i++
    val sb = StringBuilder()
    while (i < end) {
      val ch = s[i++]
      if (ch == '"') return sb.toString()
      if (ch == '\\' && i < end) {
        val esc = s[i++]
        when (esc) {
          '"', '\\', '/' -> sb.append(esc)
          'b' -> sb.append('\b')
          'f' -> sb.append('\u000C')
          'n' -> sb.append('\n')
          'r' -> sb.append('\r')
          't' -> sb.append('\t')
          'u' -> {
            if (i + 4 <= end) {
              val hex = s.substring(i, i + 4).toIntOrNull(16)
              if (hex != null) {
                sb.append(hex.toChar())
                i += 4
              }
            }
          }
          else -> sb.append(esc)
        }
      } else {
        sb.append(ch)
      }
    }
    return null
  }

  while (i < end) {
    skipWs()
    if (i < end && s[i] == ',') {
      i++
      skipWs()
    }
    if (i >= end) break
    val key = readQuoted() ?: break
    skipWs()
    if (i >= end || s[i] != ':') break
    i++
    skipWs()
    if (i >= end) break
    val value = if (s[i] == '"') {
      readQuoted() ?: break
    } else {
      val start = i
      while (i < end && s[i] != ',' && !s[i].isWhitespace()) i++
      s.substring(start, i)
    }
    result[key] = value
    skipWs()
    if (i < end && s[i] == ',') i++
  }
  return result
}

fun readHttpHeaderBlock(input: BufferedInputStream, maxBytes: Int = 16 * 1024): String? {
  val out = ByteArrayOutputStream(512)
  var state = 0
  while (out.size() < maxBytes) {
    val b = input.read()
    if (b < 0) return if (out.size() == 0) null else out.toString(StandardCharsets.UTF_8.name())
    out.write(b)
    state = when (state) {
      0 -> if (b == '\r'.code) 1 else 0
      1 -> if (b == '\n'.code) 2 else if (b == '\r'.code) 1 else 0
      2 -> if (b == '\r'.code) 3 else 0
      3 -> if (b == '\n'.code) return out.toString(StandardCharsets.UTF_8.name()) else if (b == '\r'.code) 1 else 0
      else -> 0
    }
  }
  return null
}

fun readWsMessage(input: DataInputStream, onPing: (ByteArray) -> Unit): WsMessage? {
  var fragOpcode = -1
  var fragStream: ByteArrayOutputStream? = null

  while (true) {
    val b0: Int
    val b1: Int
    try {
      b0 = input.readUnsignedByte()
      b1 = input.readUnsignedByte()
    } catch (_: EOFException) {
      return null
    }

    val fin = (b0 and 0x80) != 0
    val opcode = b0 and 0x0F
    val masked = (b1 and 0x80) != 0
    var len = (b1 and 0x7F).toLong()

    if (len == 126L) {
      len = input.readUnsignedShort().toLong()
    } else if (len == 127L) {
      len = input.readLong()
    }
    if (len < 0 || len > P2P_MAX_FRAME_BYTES) {
      throw IllegalStateException("WebSocket frame too large: $len")
    }

    val maskKey = if (masked) ByteArray(4).also { input.readFully(it) } else null
    val payload = ByteArray(len.toInt())
    input.readFully(payload)
    if (maskKey != null) {
      for (idx in payload.indices) {
        payload[idx] = (payload[idx].toInt() xor maskKey[idx and 3].toInt()).toByte()
      }
    }

    when (opcode) {
      0x8 -> return null
      0x9 -> {
        onPing(payload)
        continue
      }
      0xA -> continue
      0x0 -> {
        val stream = fragStream ?: throw IllegalStateException("Unexpected continuation frame")
        if (stream.size() + payload.size > P2P_MAX_FRAME_BYTES) {
          throw IllegalStateException("Fragmented message too large")
        }
        stream.write(payload)
        if (fin) {
          val full = stream.toByteArray()
          val op = fragOpcode
          fragOpcode = -1
          fragStream = null
          return WsMessage(op, full)
        }
      }
      0x1, 0x2 -> {
        if (fin) {
          return WsMessage(opcode, payload)
        }
        fragOpcode = opcode
        fragStream = ByteArrayOutputStream(payload.size).apply { write(payload) }
      }
      else -> throw IllegalStateException("Unsupported WebSocket opcode: $opcode")
    }
  }
}

fun writeWsFrame(
  output: OutputStream,
  writeLock: Any,
  opcode: Int,
  payload: ByteArray
) {
  val len = payload.size
  val header = when {
    len < 126 -> byteArrayOf((0x80 or (opcode and 0x0F)).toByte(), len.toByte())
    len <= 0xFFFF -> byteArrayOf(
      (0x80 or (opcode and 0x0F)).toByte(),
      126.toByte(),
      ((len ushr 8) and 0xFF).toByte(),
      (len and 0xFF).toByte()
    )
    else -> {
      val lenLong = len.toLong()
      ByteArray(10).apply {
        this[0] = (0x80 or (opcode and 0x0F)).toByte()
        this[1] = 127.toByte()
        for (i in 0 until 8) {
          this[2 + i] = ((lenLong ushr ((7 - i) * 8)) and 0xFFL).toByte()
        }
      }
    }
  }
  synchronized(writeLock) {
    output.write(header)
    if (len > 0) {
      output.write(payload)
    }
    output.flush()
  }
}

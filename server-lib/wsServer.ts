import crypto from "node:crypto"
import { EventEmitter } from "node:events"
import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
const MAX_FRAME_BYTES = 16 * 1024 * 1024

export class SimpleWebSocket extends EventEmitter {
  private readonly socket: Duplex
  private buffer: Buffer = Buffer.alloc(0)
  private fragOpcode: number | null = null
  private fragChunks: Buffer[] = []
  private fragTotalBytes = 0
  private closed = false

  constructor(socket: Duplex, head?: Buffer) {
    super()
    this.socket = socket
    if ("setNoDelay" in socket && typeof (socket as { setNoDelay?: (b: boolean) => void }).setNoDelay === "function") {
      ;(socket as { setNoDelay: (b: boolean) => void }).setNoDelay(true)
    }

    socket.on("data", (chunk: Buffer) => {
      this.onData(chunk)
    })
    socket.on("drain", () => {
      this.emit("drain")
    })
    socket.on("error", (err) => {
      if (!this.closed) {
        this.emit("error", err)
      }
      this.cleanup(1006, "socket error")
    })
    socket.on("close", () => {
      this.cleanup(1000, "closed")
    })

    if (head && head.length > 0) {
      queueMicrotask(() => this.onData(head))
    }
  }

  get isOpen(): boolean {
    return !this.closed && this.socket.writable
  }

  get bufferedAmount(): number {
    return this.socket.writableLength
  }

  pause(): void {
    this.socket.pause()
  }

  resume(): void {
    this.socket.resume()
  }

  sendText(text: string): boolean {
    return this.sendFrame(0x1, Buffer.from(text, "utf8"))
  }

  sendBinary(data: Buffer): boolean {
    return this.sendFrame(0x2, data)
  }

  sendPong(payload: Buffer = Buffer.alloc(0)): boolean {
    return this.sendFrame(0xa, payload.subarray(0, 125))
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return
    const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 120)
    const payload = Buffer.alloc(2 + reasonBuf.length)
    payload.writeUInt16BE(code, 0)
    reasonBuf.copy(payload, 2)
    try {
      if (this.socket.writable) {
        this.sendFrame(0x8, payload)
        this.socket.end()
      }
    } catch {
      // ignore close write errors
    }
    this.cleanup(code, reason)
  }

  private sendFrame(opcode: number, payload: Buffer): boolean {
    if (this.closed || !this.socket.writable) return false
    const len = payload.length
    let header: Buffer
    if (len < 126) {
      header = Buffer.allocUnsafe(2)
      header[0] = 0x80 | (opcode & 0x0f)
      header[1] = len
    } else if (len <= 0xffff) {
      header = Buffer.allocUnsafe(4)
      header[0] = 0x80 | (opcode & 0x0f)
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.allocUnsafe(10)
      header[0] = 0x80 | (opcode & 0x0f)
      header[1] = 127
      header.writeUInt32BE(Math.floor(len / 0x100000000), 2)
      header.writeUInt32BE(len >>> 0, 6)
    }
    const frame = Buffer.concat([header, payload])
    return this.socket.write(frame)
  }

  private cleanup(code: number, reason: string): void {
    if (this.closed) return
    this.closed = true
    this.buffer = Buffer.alloc(0)
    this.fragChunks = []
    this.fragTotalBytes = 0
    this.emit("close", code, reason)
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])

    while (this.buffer.length >= 2 && !this.closed) {
      const b0 = this.buffer[0]
      const b1 = this.buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return
        payloadLen = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return
        const hi = this.buffer.readUInt32BE(2)
        const lo = this.buffer.readUInt32BE(6)
        payloadLen = hi * 0x100000000 + lo
        offset = 10
      }

      if (!Number.isSafeInteger(payloadLen) || payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, "frame too large")
        return
      }

      const maskLen = masked ? 4 : 0
      const totalFrameLen = offset + maskLen + payloadLen
      if (this.buffer.length < totalFrameLen) return

      let payload: Buffer
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4)
        payload = Buffer.allocUnsafe(payloadLen)
        const src = this.buffer.subarray(offset + 4, totalFrameLen)
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = src[i] ^ mask[i & 3]
        }
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, totalFrameLen))
      }

      this.buffer = this.buffer.subarray(totalFrameLen)
      this.handleFrame(fin, opcode, payload)
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : ""
      this.close(code, reason)
      return
    }
    if (opcode === 0x9) {
      this.sendPong(payload)
      return
    }
    if (opcode === 0xa) {
      return
    }

    if (opcode === 0x0) {
      if (this.fragOpcode === null) {
        this.close(1002, "unexpected continuation frame")
        return
      }
      this.fragTotalBytes += payload.length
      if (this.fragTotalBytes > MAX_FRAME_BYTES) {
        this.close(1009, "message too large")
        return
      }
      this.fragChunks.push(payload)
      if (fin) {
        const full = Buffer.concat(this.fragChunks)
        const kind = this.fragOpcode
        this.fragOpcode = null
        this.fragChunks = []
        this.fragTotalBytes = 0
        this.dispatchMessage(kind, full)
      }
      return
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this.fragOpcode = opcode
        this.fragChunks = [payload]
        this.fragTotalBytes = payload.length
      } else {
        this.dispatchMessage(opcode, payload)
      }
      return
    }

    this.close(1002, `unsupported opcode ${opcode}`)
  }

  private dispatchMessage(opcode: number, payload: Buffer): void {
    if (opcode === 0x1) {
      this.emit("text", payload.toString("utf8"))
    } else if (opcode === 0x2) {
      this.emit("binary", payload)
    }
  }
}

export function upgradeToWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer
): SimpleWebSocket | null {
  const upgradeHeader = String(req.headers.upgrade ?? "").toLowerCase()
  const keyHeader = req.headers["sec-websocket-key"]
  const key = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader
  if (upgradeHeader !== "websocket" || !key) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
    socket.destroy()
    return null
  }

  const accept = crypto
    .createHash("sha1")
    .update(key.trim() + WS_GUID)
    .digest("base64")

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n")
  )

  return new SimpleWebSocket(socket, head)
}

import type { IncomingMessage } from "node:http"
import type { Duplex } from "node:stream"
import { type SimpleWebSocket, upgradeToWebSocket } from "./wsServer.ts"

const RELAY_BACKPRESSURE_LIMIT = 4 * 1024 * 1024

const receivers = new Map<string, SimpleWebSocket>()
const activeSenders = new Map<string, SimpleWebSocket>()

export function isRelayDeviceConnected(deviceId: string): boolean {
  const ws = receivers.get(deviceId)
  return Boolean(ws && ws.isOpen)
}

export function listRelayDeviceIds(): string[] {
  const ids: string[] = []
  for (const [id, ws] of receivers.entries()) {
    if (ws.isOpen) ids.push(id)
  }
  return ids
}

function pipeWithBackpressure(src: SimpleWebSocket, dst: SimpleWebSocket) {
  const forwardText = (text: string) => {
    if (!dst.isOpen) {
      src.close(1011, "peer disconnected")
      return
    }
    const ok = dst.sendText(text)
    if (!ok || dst.bufferedAmount > RELAY_BACKPRESSURE_LIMIT) {
      src.pause()
    }
  }

  const forwardBinary = (buf: Buffer) => {
    if (!dst.isOpen) {
      src.close(1011, "peer disconnected")
      return
    }
    const ok = dst.sendBinary(buf)
    if (!ok || dst.bufferedAmount > RELAY_BACKPRESSURE_LIMIT) {
      src.pause()
    }
  }

  const onDrain = () => {
    if (src.isOpen) {
      src.resume()
    }
  }

  src.on("text", forwardText)
  src.on("binary", forwardBinary)
  dst.on("drain", onDrain)

  return () => {
    src.off("text", forwardText)
    src.off("binary", forwardBinary)
    dst.off("drain", onDrain)
  }
}

export function handleP2pRelayUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer
): boolean {
  const rawUrl = req.url ?? ""
  const url = new URL(rawUrl, "http://localhost")
  if (url.pathname !== "/api/p2p/relay") {
    return false
  }

  const ws = upgradeToWebSocket(req, socket, head)
  if (!ws) return true

  const role = url.searchParams.get("role") ?? ""

  if (role === "receiver") {
    const deviceId = (url.searchParams.get("deviceId") ?? "").trim()
    if (!/^[a-f0-9-]{16,64}$/i.test(deviceId)) {
      ws.sendText(JSON.stringify({ type: "error", message: "Invalid deviceId" }))
      ws.close(1008, "invalid deviceId")
      return true
    }

    const previous = receivers.get(deviceId)
    if (previous && previous !== ws) {
      previous.close(1000, "replaced by new receiver connection")
    }
    receivers.set(deviceId, ws)

    ws.on("close", () => {
      if (receivers.get(deviceId) === ws) {
        receivers.delete(deviceId)
      }
      const pairedSender = activeSenders.get(deviceId)
      if (pairedSender && pairedSender.isOpen) {
        pairedSender.sendText(
          JSON.stringify({ type: "error", message: "接收端已断开连接" })
        )
        pairedSender.close(1011, "receiver disconnected")
      }
    })
    return true
  }

  if (role === "sender") {
    const targetDeviceId = (url.searchParams.get("targetDeviceId") ?? "").trim()
    const receiver = receivers.get(targetDeviceId)
    if (!receiver || !receiver.isOpen) {
      ws.sendText(
        JSON.stringify({
          type: "error",
          message: "目标设备未建立 P2P 接收通道，请在客户端打开应用或接收界面",
        })
      )
      ws.close(1008, "target offline")
      return true
    }

    const existingSender = activeSenders.get(targetDeviceId)
    if (existingSender && existingSender.isOpen) {
      ws.sendText(
        JSON.stringify({
          type: "error",
          message: "目标设备正在接收另一份传输，请稍后再试",
        })
      )
      ws.close(1008, "receiver busy")
      return true
    }

    activeSenders.set(targetDeviceId, ws)
    const detachForward = pipeWithBackpressure(ws, receiver)
    const detachReverse = pipeWithBackpressure(receiver, ws)

    let cleaned = false
    const cleanupPair = () => {
      if (cleaned) return
      cleaned = true
      detachForward()
      detachReverse()
      if (activeSenders.get(targetDeviceId) === ws) {
        activeSenders.delete(targetDeviceId)
      }
      if (receiver.isOpen) {
        receiver.resume()
      }
    }

    ws.on("close", () => {
      cleanupPair()
      // Notify receiver if a transfer was abruptly interrupted? Only if sender disconnected unexpectedly;
      // receiver cleans up incomplete transfer on next offer or error. Send control cancel if still open?
      // Better: let receiver detect unexpected drop only via explicit cancel or timeout; actually we don't want
      // to close receiver's persistent socket, so sending a soft error if transfer active isn't needed on normal close.
    })
    receiver.on("close", cleanupPair)
    return true
  }

  ws.sendText(JSON.stringify({ type: "error", message: "Unknown relay role" }))
  ws.close(1008, "unknown role")
  return true
}

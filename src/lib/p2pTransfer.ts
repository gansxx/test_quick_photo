import type { ServerConfig } from "./serverConfig"
import { buildApiUrl } from "./serverConfig"
import type { RemoteDevice } from "./types"

export const P2P_DEFAULT_CHUNK_SIZE = 256 * 1024 // 256 KB
export const P2P_DEFAULT_WINDOW_BYTES = 4 * 1024 * 1024 // 4 MB
export const P2P_ACK_STEP_BYTES = 512 * 1024 // 512 KB
export const P2P_SOCKET_BUFFER_LIMIT = 2 * 1024 * 1024 // 2 MB

export type P2pTransportMode = "direct" | "relay"

export type P2pPhase =
  | "connecting"
  | "waiting_accept"
  | "transferring"
  | "paused"
  | "completed"
  | "cancelled"
  | "error"

export interface P2pTransferSnapshot {
  transferId: string
  name: string
  mode: P2pTransportMode
  endpointLabel: string
  phase: P2pPhase
  sentBytes: number
  ackedBytes: number
  totalBytes: number
  inFlightBytes: number
  windowBytes: number
  speedBps: number
  etaSeconds: number | null
  localPaused: boolean
  remotePaused: boolean
  savedPath?: string
  error?: string
}

export interface P2pTransferHandle {
  pause: () => void
  resume: () => void
  cancel: () => void
  promise: Promise<P2pTransferSnapshot>
}

export interface P2pIncomingSnapshot {
  transferId: string
  name: string
  mimeType: string
  receivedBytes: number
  totalBytes: number
  windowBytes: number
  speedBps: number
  phase: P2pPhase
  paused: boolean
  error?: string
}

function buildRelayWsUrl(config: ServerConfig, query: Record<string, string>): string {
  const qs = new URLSearchParams(query).toString()
  const built = buildApiUrl(config, `/api/p2p/relay?${qs}`)
  if (built.startsWith("/")) {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
    return `${proto}//${window.location.host}${built}`
  }
  return built.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://")
}

function buildDirectWsCandidates(device: RemoteDevice): { url: string; label: string }[] {
  if (typeof window !== "undefined" && window.location.protocol === "https:") {
    return []
  }
  const port = device.p2pPort
  const addresses = device.p2pAddresses ?? []
  if (!port || port <= 0 || addresses.length === 0) return []
  return addresses.map((ip) => ({
    url: `ws://${ip}:${port}/p2p`,
    label: `${ip}:${port}`,
  }))
}

function openWebSocketWithTimeout(url: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    let settled = false
    const ws = new WebSocket(url)
    ws.binaryType = "arraybuffer"

    const timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      try {
        ws.close()
      } catch {
        // ignore
      }
      reject(new Error(`连接超时 (${url})`))
    }, timeoutMs)

    ws.onopen = () => {
      if (settled) {
        ws.close()
        return
      }
      settled = true
      window.clearTimeout(timer)
      resolve(ws)
    }

    ws.onerror = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      reject(new Error(`无法连接 ${url}`))
    }

    ws.onclose = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      reject(new Error(`连接被关闭 ${url}`))
    }
  })
}

async function connectSenderWebSocket(
  config: ServerConfig,
  device: RemoteDevice
): Promise<{ ws: WebSocket; mode: P2pTransportMode; endpointLabel: string }> {
  const candidates = buildDirectWsCandidates(device)
  for (const candidate of candidates) {
    try {
      const ws = await openWebSocketWithTimeout(candidate.url, 2500)
      return { ws, mode: "direct", endpointLabel: `LAN 直连 (${candidate.label})` }
    } catch {
      // try next candidate IP
    }
  }

  const relayUrl = buildRelayWsUrl(config, {
    role: "sender",
    targetDeviceId: device.id,
  })
  const ws = await openWebSocketWithTimeout(relayUrl, 5000)
  return { ws, mode: "relay", endpointLabel: "零落盘内存直通流" }
}

function encodeChunkFrame(offset: number, chunkBytes: Uint8Array): Uint8Array {
  const frame = new Uint8Array(8 + chunkBytes.length)
  const view = new DataView(frame.buffer)
  view.setBigUint64(0, BigInt(offset), false)
  frame.set(chunkBytes, 8)
  return frame
}

function decodeChunkOffset(buf: ArrayBuffer): { offset: number; payload: Uint8Array } | null {
  if (buf.byteLength < 8) return null
  const view = new DataView(buf)
  const offset = Number(view.getBigUint64(0, false))
  return { offset, payload: new Uint8Array(buf, 8) }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

export function startP2pFileSend(options: {
  config: ServerConfig
  device: RemoteDevice
  file: File
  maxBytesPerSec?: number
  onUpdate: (snapshot: P2pTransferSnapshot) => void
}): P2pTransferHandle {
  const { config, device, file, maxBytesPerSec = 0, onUpdate } = options
  const transferId = crypto.randomUUID()

  let ws: WebSocket | null = null
  let cancelled = false
  let localPaused = false
  let remotePaused = false
  let chunkSize = P2P_DEFAULT_CHUNK_SIZE
  let windowBytes = P2P_DEFAULT_WINDOW_BYTES
  let sentBytes = 0
  let ackedBytes = 0
  let phase: P2pPhase = "connecting"
  let mode: P2pTransportMode = "direct"
  let endpointLabel = "正在探测直连通道…"
  let savedPath: string | undefined
  let errorMsg: string | undefined

  let speedWindowStart = performance.now()
  let speedWindowBytes = 0
  let speedBps = 0

  let pumpWake: (() => void) | null = null
  const wakePump = () => {
    const fn = pumpWake
    pumpWake = null
    fn?.()
  }

  const emitSnapshot = () => {
    const inFlightBytes = Math.max(0, sentBytes - ackedBytes)
    const remaining = Math.max(0, file.size - ackedBytes)
    const etaSeconds =
      speedBps > 0 && remaining > 0 ? Math.ceil(remaining / speedBps) : remaining === 0 ? 0 : null
    const snapshot: P2pTransferSnapshot = {
      transferId,
      name: file.name,
      mode,
      endpointLabel,
      phase,
      sentBytes,
      ackedBytes,
      totalBytes: file.size,
      inFlightBytes,
      windowBytes,
      speedBps,
      etaSeconds,
      localPaused,
      remotePaused,
      savedPath,
      error: errorMsg,
    }
    onUpdate(snapshot)
    return snapshot
  }

  const updateSpeed = (deltaBytes: number) => {
    if (deltaBytes <= 0) return
    speedWindowBytes += deltaBytes
    const now = performance.now()
    const elapsedMs = now - speedWindowStart
    if (elapsedMs >= 400) {
      const instant = (speedWindowBytes * 1000) / elapsedMs
      speedBps = speedBps > 0 ? speedBps * 0.4 + instant * 0.6 : instant
      speedWindowStart = now
      speedWindowBytes = 0
    }
  }

  const sendControl = (action: "pause" | "resume" | "cancel") => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify({ type: "control", transferId, action }))
  }

  const promise = (async (): Promise<P2pTransferSnapshot> => {
    emitSnapshot()
    try {
      const conn = await connectSenderWebSocket(config, device)
      ws = conn.ws
      mode = conn.mode
      endpointLabel = conn.endpointLabel

      if (cancelled) {
        ws.close(1000, "cancelled")
        phase = "cancelled"
        return emitSnapshot()
      }

      let acceptResolve: (() => void) | null = null
      let acceptReject: ((err: Error) => void) | null = null
      let completeResolve: (() => void) | null = null
      let completeReject: ((err: Error) => void) | null = null

      const acceptPromise = new Promise<void>((resolve, reject) => {
        acceptResolve = resolve
        acceptReject = reject
      })
      const completePromise = new Promise<void>((resolve, reject) => {
        completeResolve = resolve
        completeReject = reject
      })

      ws.onmessage = (event) => {
        if (typeof event.data !== "string") return
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(event.data) as Record<string, unknown>
        } catch {
          return
        }
        const type = String(msg.type ?? "")
        if (type === "accept") {
          if (typeof msg.windowBytes === "number" && msg.windowBytes >= 256 * 1024) {
            windowBytes = msg.windowBytes
          }
          if (typeof msg.chunkSize === "number" && msg.chunkSize >= 64 * 1024) {
            chunkSize = Math.min(1024 * 1024, msg.chunkSize)
          }
          phase = localPaused ? "paused" : "transferring"
          emitSnapshot()
          acceptResolve?.()
        } else if (type === "reject") {
          const err = new Error(String(msg.reason || "接收端拒绝接收文件"))
          acceptReject?.(err)
          completeReject?.(err)
        } else if (type === "ack") {
          const acked = Number(msg.ackedBytes ?? 0)
          if (Number.isFinite(acked) && acked > ackedBytes) {
            const delta = acked - ackedBytes
            ackedBytes = Math.min(file.size, acked)
            updateSpeed(delta)
          }
          if (typeof msg.windowBytes === "number" && msg.windowBytes >= 256 * 1024) {
            windowBytes = msg.windowBytes
          }
          if (typeof msg.paused === "boolean") {
            remotePaused = msg.paused
            phase = localPaused || remotePaused ? "paused" : "transferring"
          }
          emitSnapshot()
          wakePump()
        } else if (type === "control") {
          const action = String(msg.action ?? "")
          if (action === "pause") {
            remotePaused = true
            phase = "paused"
            emitSnapshot()
          } else if (action === "resume") {
            remotePaused = false
            phase = localPaused ? "paused" : "transferring"
            emitSnapshot()
            wakePump()
          } else if (action === "cancel") {
            cancelled = true
            const err = new Error("接收端已取消传输")
            acceptReject?.(err)
            completeReject?.(err)
            wakePump()
          }
        } else if (type === "complete") {
          ackedBytes = file.size
          savedPath = typeof msg.savedPath === "string" ? msg.savedPath : undefined
          phase = "completed"
          emitSnapshot()
          completeResolve?.()
        } else if (type === "error") {
          const err = new Error(String(msg.message || "对端发生错误"))
          acceptReject?.(err)
          completeReject?.(err)
          wakePump()
        }
      }

      ws.onerror = () => {
        const err = new Error("P2P 连接异常中断")
        acceptReject?.(err)
        completeReject?.(err)
        wakePump()
      }

      ws.onclose = () => {
        if (phase !== "completed" && !cancelled) {
          const err = new Error(errorMsg || "P2P 连接已断开")
          acceptReject?.(err)
          completeReject?.(err)
          wakePump()
        }
      }

      phase = "waiting_accept"
      emitSnapshot()
      ws.send(
        JSON.stringify({
          type: "offer",
          transferId,
          name: file.name,
          size: file.size,
          mimeType: file.type || "application/octet-stream",
          chunkSize,
        })
      )

      await acceptPromise

      speedWindowStart = performance.now()
      speedWindowBytes = 0
      let nextAllowedSendAt = performance.now()

      while (sentBytes < file.size) {
        if (cancelled) {
          throw new Error("已取消传输")
        }
        const nextLen = Math.min(chunkSize, file.size - sentBytes)
        const inFlight = sentBytes - ackedBytes

        if (
          localPaused ||
          remotePaused ||
          inFlight + nextLen > windowBytes ||
          (ws && ws.bufferedAmount > P2P_SOCKET_BUFFER_LIMIT)
        ) {
          await new Promise<void>((resolve) => {
            pumpWake = resolve
            window.setTimeout(resolve, 30)
          })
          continue
        }

        if (maxBytesPerSec > 0) {
          const now = performance.now()
          if (now < nextAllowedSendAt) {
            await sleep(Math.min(100, nextAllowedSendAt - now))
            continue
          }
          nextAllowedSendAt = Math.max(now, nextAllowedSendAt) + (nextLen / maxBytesPerSec) * 1000
        }

        const slice = file.slice(sentBytes, sentBytes + nextLen)
        const buf = new Uint8Array(await slice.arrayBuffer())
        if (cancelled) throw new Error("已取消传输")
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          throw new Error("P2P 连接已断开")
        }

        const frame = encodeChunkFrame(sentBytes, buf)
        ws.send(frame)
        sentBytes += nextLen
        emitSnapshot()
      }

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "eof", transferId, totalBytes: file.size }))
      }
      await completePromise

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "done")
      }
      return emitSnapshot()
    } catch (err: unknown) {
      errorMsg = err instanceof Error ? err.message : "传输失败"
      phase = cancelled ? "cancelled" : "error"
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "ended")
      }
      return emitSnapshot()
    }
  })()

  return {
    pause: () => {
      if (phase === "completed" || phase === "cancelled" || phase === "error") return
      localPaused = true
      phase = "paused"
      sendControl("pause")
      emitSnapshot()
    },
    resume: () => {
      if (phase === "completed" || phase === "cancelled" || phase === "error") return
      localPaused = false
      phase = remotePaused ? "paused" : "transferring"
      sendControl("resume")
      emitSnapshot()
      wakePump()
    },
    cancel: () => {
      cancelled = true
      phase = "cancelled"
      errorMsg = "已取消传输"
      sendControl("cancel")
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "cancelled")
      }
      wakePump()
      emitSnapshot()
    },
    promise,
  }
}

export interface WebP2pReceiverHandle {
  pause: () => void
  resume: () => void
  cancel: () => void
  close: () => void
}

export function createWebP2pReceiver(options: {
  config: ServerConfig
  deviceId: string
  onConnectionChange: (connected: boolean) => void
  onTransferUpdate: (incoming: P2pIncomingSnapshot | null) => void
  onCompletedBlob: (name: string, mimeType: string, blob: Blob) => void
}): WebP2pReceiverHandle {
  const { config, deviceId, onConnectionChange, onTransferUpdate, onCompletedBlob } = options
  let disposed = false
  let ws: WebSocket | null = null
  let reconnectTimer: number | null = null
  let reconnectDelay = 1000

  let activeTransferId: string | null = null
  let activeName = ""
  let activeMime = "application/octet-stream"
  let activeTotal = 0
  let activeReceived = 0
  let activePaused = false
  let lastAckedBytes = 0
  let chunks: Uint8Array<ArrayBuffer>[] = []
  let speedStart = performance.now()
  let speedBytes = 0
  let speedBps = 0

  const resetActive = () => {
    activeTransferId = null
    activeName = ""
    activeMime = "application/octet-stream"
    activeTotal = 0
    activeReceived = 0
    activePaused = false
    lastAckedBytes = 0
    chunks = []
    speedBps = 0
  }

  const emitIncoming = (phase: P2pPhase, error?: string) => {
    if (!activeTransferId) {
      onTransferUpdate(null)
      return
    }
    onTransferUpdate({
      transferId: activeTransferId,
      name: activeName,
      mimeType: activeMime,
      receivedBytes: activeReceived,
      totalBytes: activeTotal,
      windowBytes: P2P_DEFAULT_WINDOW_BYTES,
      speedBps,
      phase,
      paused: activePaused,
      error,
    })
  }

  const sendAck = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN || !activeTransferId) return
    lastAckedBytes = activeReceived
    ws.send(
      JSON.stringify({
        type: "ack",
        transferId: activeTransferId,
        ackedBytes: activeReceived,
        windowBytes: P2P_DEFAULT_WINDOW_BYTES,
        paused: activePaused,
      })
    )
  }

  const connect = () => {
    if (disposed) return
    const url = buildRelayWsUrl(config, { role: "receiver", deviceId })
    const socket = new WebSocket(url)
    socket.binaryType = "arraybuffer"
    ws = socket

    socket.onopen = () => {
      reconnectDelay = 1000
      onConnectionChange(true)
    }

    socket.onmessage = (event) => {
      if (typeof event.data === "string") {
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(event.data) as Record<string, unknown>
        } catch {
          return
        }
        const type = String(msg.type ?? "")
        if (type === "offer") {
          resetActive()
          activeTransferId = String(msg.transferId ?? crypto.randomUUID())
          activeName = String(msg.name ?? "file.bin")
          activeMime = String(msg.mimeType ?? "application/octet-stream")
          activeTotal = Number(msg.size ?? 0)
          speedStart = performance.now()
          speedBytes = 0
          socket.send(
            JSON.stringify({
              type: "accept",
              transferId: activeTransferId,
              windowBytes: P2P_DEFAULT_WINDOW_BYTES,
              chunkSize: P2P_DEFAULT_CHUNK_SIZE,
            })
          )
          emitIncoming("transferring")
        } else if (type === "control" && String(msg.transferId ?? "") === activeTransferId) {
          const action = String(msg.action ?? "")
          if (action === "pause") {
            activePaused = true
            emitIncoming("paused")
          } else if (action === "resume") {
            activePaused = false
            emitIncoming("transferring")
          } else if (action === "cancel") {
            emitIncoming("cancelled", "发送端已取消传输")
            resetActive()
          }
        } else if (type === "eof" && String(msg.transferId ?? "") === activeTransferId) {
          if (activeReceived !== activeTotal) {
            socket.send(
              JSON.stringify({
                type: "error",
                transferId: activeTransferId,
                message: `接收字节数不一致 (${activeReceived}/${activeTotal})`,
              })
            )
            emitIncoming("error", "文件大小校验失败")
            resetActive()
            return
          }
          const blob = new Blob(chunks, { type: activeMime })
          const completedName = activeName
          const completedMime = activeMime
          socket.send(
            JSON.stringify({
              type: "complete",
              transferId: activeTransferId,
              receivedBytes: activeReceived,
              savedPath: `浏览器下载/${completedName}`,
            })
          )
          emitIncoming("completed")
          onCompletedBlob(completedName, completedMime, blob)
          resetActive()
        }
      } else if (event.data instanceof ArrayBuffer && activeTransferId) {
        const parsed = decodeChunkOffset(event.data)
        if (!parsed || parsed.offset !== activeReceived) {
          socket.send(
            JSON.stringify({
              type: "error",
              transferId: activeTransferId,
              message: "分片偏移顺序错误",
            })
          )
          emitIncoming("error", "分片偏移顺序错误")
          resetActive()
          return
        }
        const copy = new Uint8Array(parsed.payload.length)
        copy.set(parsed.payload)
        chunks.push(copy)
        activeReceived += copy.byteLength
        speedBytes += copy.byteLength

        const now = performance.now()
        const elapsed = now - speedStart
        if (elapsed >= 400) {
          const instant = (speedBytes * 1000) / elapsed
          speedBps = speedBps > 0 ? speedBps * 0.4 + instant * 0.6 : instant
          speedStart = now
          speedBytes = 0
        }

        if (activeReceived - lastAckedBytes >= P2P_ACK_STEP_BYTES || activeReceived >= activeTotal) {
          sendAck()
        }
        emitIncoming(activePaused ? "paused" : "transferring")
      }
    }

    socket.onclose = () => {
      onConnectionChange(false)
      if (activeTransferId) {
        emitIncoming("error", "P2P 连接中断")
        resetActive()
      }
      if (!disposed) {
        reconnectTimer = window.setTimeout(() => {
          reconnectDelay = Math.min(5000, reconnectDelay * 2)
          connect()
        }, reconnectDelay)
      }
    }

    socket.onerror = () => {
      socket.close()
    }
  }

  connect()

  return {
    pause: () => {
      if (!activeTransferId || !ws || ws.readyState !== WebSocket.OPEN) return
      activePaused = true
      sendAck()
      emitIncoming("paused")
    },
    resume: () => {
      if (!activeTransferId || !ws || ws.readyState !== WebSocket.OPEN) return
      activePaused = false
      sendAck()
      emitIncoming("transferring")
    },
    cancel: () => {
      if (!activeTransferId || !ws || ws.readyState !== WebSocket.OPEN) return
      ws.send(JSON.stringify({ type: "control", transferId: activeTransferId, action: "cancel" }))
      emitIncoming("cancelled", "已取消接收")
      resetActive()
    },
    close: () => {
      disposed = true
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer)
      }
      ws?.close(1000, "unmount")
    },
  }
}

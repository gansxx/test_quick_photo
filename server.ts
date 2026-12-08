import express, { type NextFunction, type Request, type Response } from "express"
import multer from "multer"
import crypto from "node:crypto"
import dgram from "node:dgram"
import { createReadStream } from "node:fs"
import os from "node:os"
import path from "node:path"
import { mkdir, stat, unlink } from "node:fs/promises"
import { cleanupJpgFiles, contentTypeFor, isSafeFilename, listUploadedFiles } from "./server-lib/files.ts"
import { saveFileFromPath, savePhotoFromPath } from "./server-lib/upload.ts"
import { getLatestClipboard, listClipboardHistory, setClipboard } from "./server-lib/clipboard.ts"
import {
  acknowledgeDelivery,
  createDeliveryFromBuffer,
  createDeliveryFromFile,
  getDelivery,
  heartbeatDevice,
  inbox,
  listDevices,
  waitForInboxUpdate,
} from "./server-lib/transfers.ts"
import {
  abortChunkSession,
  completeChunkSession,
  initChunkSession,
  saveChunkPart,
} from "./server-lib/chunkedUpload.ts"
import { handleP2pRelayUpgrade, isRelayDeviceConnected } from "./server-lib/p2pRelay.ts"
import { getDataDir, getServerSettings, type ServerSettings, updateServerSettings } from "./server-lib/settings.ts"

const DEFAULT_PORT = 5008
const PORT = Number(
  process.env.QUICK_PHOTO_PORT ?? process.env.DEFAULT_APP_PORT ?? DEFAULT_PORT
)
const DISCOVERY_PORT = 45879
const DISCOVERY_REQUEST = "DISCOVER_QUICK_PHOTO"

function debugLog(scope: string, message: string, detail?: unknown) {
  const ts = new Date().toISOString()
  if (detail !== undefined) {
    console.log(`[${ts}] [${scope}] ${message}`, detail)
  } else {
    console.log(`[${ts}] [${scope}] ${message}`)
  }
}

function debugError(scope: string, message: string, err?: unknown) {
  const ts = new Date().toISOString()
  if (err !== undefined) {
    console.error(`[${ts}] [${scope}] ERROR: ${message}`, err)
  } else {
    console.error(`[${ts}] [${scope}] ERROR: ${message}`)
  }
}

process.on("uncaughtException", (err) => {
  debugError("process", "Uncaught exception", err)
})

process.on("unhandledRejection", (reason) => {
  debugError("process", "Unhandled promise rejection", reason)
})

const MAX_UPLOAD_BYTES = Number(
  process.env.QUICK_PHOTO_MAX_FILE_SIZE_BYTES ?? 4 * 1024 * 1024 * 1024
)

const app = express()
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const tmpDir = path.join(getDataDir(), "uploads", ".tmp")
      mkdir(tmpDir, { recursive: true })
        .then(() => cb(null, tmpDir))
        .catch((err) => cb(err as Error, tmpDir))
    },
    filename: (_req, file, cb) => {
      const safeExt = path.extname(file.originalname || "").replace(/[^a-zA-Z0-9.]/g, "").slice(0, 16)
      cb(null, `upload_${Date.now()}_${crypto.randomUUID()}${safeExt}`)
    },
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES },
})

app.use(express.json({ limit: "10mb" }))

app.use((req, res, next) => {
  const start = Date.now()
  res.setHeader("Access-Control-Allow-Origin", "*")
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS")
  res.setHeader("Access-Control-Allow-Headers", "Content-Type")

  const shouldLog =
    req.originalUrl.startsWith("/api") ||
    (!req.originalUrl.startsWith("/@") &&
      !req.originalUrl.startsWith("/node_modules/") &&
      !req.originalUrl.startsWith("/src/"))

  if (shouldLog) {
    res.on("finish", () => {
      const durationMs = Date.now() - start
      debugLog(
        "http",
        `${req.method} ${req.originalUrl} -> ${res.statusCode} (${durationMs}ms) from ${req.ip}`
      )
    })
  }
  next()
})

app.options("/api/{*path}", (_, res) => {
  res.status(204).end()
})

app.get("/api/health", (_, res) => {
  res.json({
    ok: true,
    service: "quick-photo",
    timestamp: new Date().toISOString(),
  })
})

app.get("/api/discover", (req, res) => {
  const addresses = getLanIPv4Addresses()
  const reqHost = req.hostname || "localhost"
  res.json({
    ok: true,
    service: "quick-photo",
    host: addresses[0] || reqHost,
    addresses,
    port: PORT,
  })
})

app.post("/api/upload", upload.single("photo"), async (req, res, next) => {
  const file = req.file
  if (!file) {
    res.status(400).json({ error: "请以 photo 字段提交图片" })
    return
  }
  try {
    const result = await savePhotoFromPath({
      filePath: file.path,
      size: file.size,
      mimeType: file.mimetype || "image/jpeg",
    })
    res.status(result.status).json(result.body)
  } catch (err) {
    await unlink(file.path).catch(() => undefined)
    next(err)
  }
})

app.post("/api/upload-file", upload.single("file"), async (req, res, next) => {
  const file = req.file
  if (!file) {
    res.status(400).json({ error: "请以 file 字段提交文件" })
    return
  }
  try {
    const result = await saveFileFromPath({
      filePath: file.path,
      size: file.size,
      originalName: file.originalname || "upload.bin",
      mimeType: file.mimetype || "application/octet-stream",
    })
    res.status(result.status).json(result.body)
  } catch (err) {
    await unlink(file.path).catch(() => undefined)
    next(err)
  }
})

app.get("/api/files", async (_, res) => {
  res.json({ files: await listUploadedFiles() })
})

app.get("/api/files/:name", async (req, res) => {
  const name = req.params.name
  if (!isSafeFilename(name)) {
    res.status(404).send("Not found")
    return
  }
  const filePath = path.join(getDataDir(), "uploads", name)
  try {
    const info = await stat(filePath)
    res.setHeader("Content-Type", contentTypeFor(name))
    res.setHeader("Content-Length", String(info.size))
    res.setHeader("Cache-Control", "private, max-age=3600")
    const stream = createReadStream(filePath)
    stream.on("error", () => {
      if (!res.headersSent) res.status(404).send("Not found")
      else res.destroy()
    })
    stream.pipe(res)
  } catch {
    res.status(404).send("Not found")
  }
})

app.get("/api/clipboard", async (_, res) => {
  const [latest, history] = await Promise.all([
    getLatestClipboard(),
    listClipboardHistory(),
  ])
  res.json({ ok: true, clipboard: latest, history })
})

app.post("/api/clipboard", async (req, res) => {
  try {
    const body = (req.body ?? {}) as { text?: string; source?: string; deviceId?: string }
    const text = String(body.text ?? "")
    const source = String(body.source ?? "Web")
    const deviceId = body.deviceId ? String(body.deviceId) : undefined

    if (!text.trim()) {
      res.status(400).json({ ok: false, error: "剪贴板文本不能为空" })
      return
    }

    const saved = await setClipboard(text, source, deviceId)

    if (deviceId) {
      try {
        await createDeliveryFromBuffer({
          buffer: Buffer.from(text, "utf8"),
          originalName: `clipboard_${Date.now()}.txt`,
          mimeType: "text/plain; charset=utf-8",
          deviceId,
        })
      } catch (err) {
        console.warn("Failed to create device delivery for clipboard:", err)
      }
    }

    res.status(201).json({ ok: true, clipboard: saved })
  } catch (err: unknown) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : "未知错误",
    })
  }
})

function normalizeClientIpv4(raw?: string | null): string | null {
  if (!raw) return null
  const stripped = raw.trim().replace(/^::ffff:/i, "")
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(stripped) || stripped.startsWith("127.")) {
    return null
  }
  return stripped
}

app.get("/api/devices", async (_, res) => {
  const devices = (await listDevices()).map((device) => ({
    ...device,
    relayConnected: isRelayDeviceConnected(device.id),
  }))
  res.json({ devices })
})

app.post("/api/devices", async (req, res) => {
  try {
    const body = (req.body ?? {}) as {
      id?: string
      name?: string
      platform?: string
      p2pHost?: string
      p2pPort?: number
      p2pAddresses?: string[]
      p2pDirect?: boolean
    }
    const observedIp = normalizeClientIpv4(req.socket.remoteAddress)
    const reportedAddresses = [
      ...(observedIp ? [observedIp] : []),
      ...(body.p2pHost ? [String(body.p2pHost)] : []),
      ...(Array.isArray(body.p2pAddresses) ? body.p2pAddresses.map(String) : []),
    ]
    const device = await heartbeatDevice({
      id: body.id ?? "",
      name: body.name ?? "",
      platform: body.platform ? String(body.platform) : undefined,
      p2pPort: typeof body.p2pPort === "number" ? body.p2pPort : undefined,
      p2pAddresses: reportedAddresses,
      p2pDirect: typeof body.p2pDirect === "boolean" ? body.p2pDirect : undefined,
    })
    res.json({
      device: {
        ...device,
        relayConnected: isRelayDeviceConnected(device.id),
      },
    })
  } catch (err) {
    debugError("api/devices", "Device heartbeat failed", err)
    res.status(400).json({ error: "设备登记失败" })
  }
})

app.get("/api/devices/:id/inbox", async (req, res) => {
  res.json({ deliveries: await inbox(req.params.id) })
})

app.get("/api/devices/:id/events", async (req, res) => {
  res.setHeader("Cache-Control", "no-store")
  res.json({ hasUpdates: await waitForInboxUpdate(req.params.id) })
})

app.get("/api/devices/:id/inbox/:token", async (req, res) => {
  const { id, token } = req.params
  const delivery = await getDelivery(id, token)
  if (!delivery) {
    res.status(404).send("Not found")
    return
  }
  const filePath = path.join(getDataDir(), "uploads", delivery.filename)
  try {
    const info = await stat(filePath)
    const downloadName = delivery.displayName || delivery.filename
    const asciiFallback = downloadName.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "_")
    res.setHeader("Content-Type", delivery.contentType)
    res.setHeader("Content-Length", String(info.size))
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`
    )
    const stream = createReadStream(filePath)
    stream.on("error", () => {
      if (!res.headersSent) res.status(404).send("Not found")
      else res.destroy()
    })
    stream.pipe(res)
  } catch {
    res.status(404).send("Not found")
  }
})

app.delete("/api/devices/:id/inbox/:token", async (req, res) => {
  const { id, token } = req.params
  const ack = await acknowledgeDelivery(id, token)
  res.status(ack ? 204 : 404).end()
})

const rawChunkParser = express.raw({
  type: "application/octet-stream",
  limit: "20mb",
})

function registerChunkRoutes(prefix: "/api/send" | "/api/upload-file", kind: "send" | "upload-file") {
  app.post(`${prefix}/init`, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        deviceId?: string
        filename?: string
        mimeType?: string
        totalBytes?: number
        totalChunks?: number
      }
      const result = await initChunkSession({
        kind,
        deviceId: body.deviceId ? String(body.deviceId) : undefined,
        filename: String(body.filename ?? "file.bin"),
        mimeType: body.mimeType ? String(body.mimeType) : undefined,
        totalBytes: Number(body.totalBytes ?? 0),
        totalChunks: Number(body.totalChunks ?? 0),
      })
      res.status(result.status).json(result.body)
    } catch (err) {
      next(err)
    }
  })

  app.post(`${prefix}/chunk/:uploadId/:index`, rawChunkParser, async (req, res, next) => {
    try {
      const uploadId = String(req.params.uploadId ?? "")
      const index = Number.parseInt(String(req.params.index ?? ""), 10)
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
      const result = await saveChunkPart(uploadId, index, data)
      res.status(result.status).json(result.body)
    } catch (err) {
      next(err)
    }
  })

  app.post(`${prefix}/complete`, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { uploadId?: string }
      const result = await completeChunkSession(String(body.uploadId ?? ""))
      res.status(result.status).json(result.body)
    } catch (err) {
      next(err)
    }
  })

  app.delete(`${prefix}/chunk/:uploadId`, async (req, res) => {
    await abortChunkSession(String(req.params.uploadId ?? ""))
    res.status(204).end()
  })
}

registerChunkRoutes("/api/send", "send")
registerChunkRoutes("/api/upload-file", "upload-file")

app.post("/api/send", upload.single("file"), async (req, res, next) => {
  const file = req.file
  const deviceId = String((req.body as { deviceId?: string } | undefined)?.deviceId ?? "")
  if (!file) {
    res.status(400).json({ error: "请选择要发送的文件" })
    return
  }
  try {
    const result = await createDeliveryFromFile({
      filePath: file.path,
      size: file.size,
      originalName: file.originalname || "file.bin",
      mimeType: file.mimetype || "application/octet-stream",
      deviceId,
    })
    res.status(result.status).json(result.body)
  } catch (err) {
    await unlink(file.path).catch(() => undefined)
    next(err)
  }
})

app.get("/api/settings", async (_, res) => {
  const settings = await getServerSettings()
  res.json({ ok: true, settings })
})

app.post("/api/settings", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Partial<ServerSettings>
    const settings = await updateServerSettings({
      copyUploadedImageToClipboard: body.copyUploadedImageToClipboard,
      autoDeleteJpgEnabled: body.autoDeleteJpgEnabled,
      autoDeleteJpgMaxCount: body.autoDeleteJpgMaxCount,
      autoDeleteJpgMaxAgeHours: body.autoDeleteJpgMaxAgeHours,
    })
    const cleanup = settings.autoDeleteJpgEnabled
      ? await cleanupJpgFiles().catch(() => null)
      : null
    res.json({ ok: true, settings, ...(cleanup ? { cleanup } : {}) })
  } catch (err: unknown) {
    res.status(400).json({
      ok: false,
      error: err instanceof Error ? err.message : "保存配置失败",
    })
  }
})

app.post("/api/files/cleanup-jpg", async (_, res) => {
  try {
    const result = await cleanupJpgFiles({ force: true })
    res.json({ ok: true, ...result })
  } catch (err: unknown) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : "清理 JPG 文件失败",
    })
  }
})

app.all("/api/{*path}", (_, res) => {
  res.status(404).json({ ok: false, error: "API 路由不存在" })
})

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (!req.originalUrl.startsWith("/api")) {
    next(err)
    return
  }
  debugError("api", `Unhandled API error on ${req.method} ${req.originalUrl}`, err)
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({
        ok: false,
        error: `文件体积超出服务器限制（上限 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB）`,
      })
      return
    }
    res.status(400).json({ ok: false, error: `上传解析失败：${err.message}` })
    return
  }
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ ok: false, error: "请求体 JSON 格式无效" })
    return
  }
  res.status(500).json({
    ok: false,
    error: err instanceof Error ? err.message : "服务器内部错误",
  })
})

function getLanIPv4Addresses(): string[] {
  const interfaces = os.networkInterfaces()
  const addresses: string[] = []
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal) {
        addresses.push(entry.address)
      }
    }
  }
  return addresses
}

function startUdpDiscovery() {
  try {
    const socket = dgram.createSocket("udp4")
    socket.on("error", (err) => {
      debugError("udp", `Discovery socket error on UDP:${DISCOVERY_PORT}`, err)
      socket.close()
    })
    socket.on("message", (message, remote) => {
      const text = message.toString()
      if (text !== DISCOVERY_REQUEST) return
      debugLog("udp", `Discovery request from ${remote.address}:${remote.port}`)
      const payload = JSON.stringify({ service: "quick-photo", port: PORT })
      socket.send(Buffer.from(payload), remote.port, remote.address, (err) => {
        if (err) {
          debugError("udp", `Failed to reply to ${remote.address}:${remote.port}`, err)
        }
      })
    })
    socket.bind(DISCOVERY_PORT, () => {
      try {
        socket.setBroadcast(true)
      } catch (err) {
        debugError("udp", "Failed to enable broadcast flag", err)
      }
      debugLog("udp", `Discovery socket listening on UDP 0.0.0.0:${DISCOVERY_PORT}`)
    })
  } catch (err) {
    debugError("udp", "Failed to initialize UDP discovery", err)
  }
}

async function startServer() {
  const isProd =
    process.env.NODE_ENV === "production" || process.argv.includes("--prod")
  const portSource = process.env.QUICK_PHOTO_PORT
    ? "QUICK_PHOTO_PORT"
    : process.env.DEFAULT_APP_PORT
      ? "DEFAULT_APP_PORT"
      : `default(${DEFAULT_PORT})`

  debugLog("startup", "Initializing Quick Photo server", {
    port: PORT,
    portSource,
    mode: isProd ? "production" : "development",
    dataDir: getDataDir(),
    cwd: process.cwd(),
    nodeVersion: process.version,
  })

  if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) {
    debugError("startup", `Invalid PORT value: ${PORT} (from ${portSource})`)
    process.exit(1)
  }

  let viteServer: { close: () => Promise<void> } | null = null

  if (!isProd) {
    debugLog("vite", "Creating Vite dev middleware server...")
    const { createServer: createViteServer } = await import("vite")
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    })
    viteServer = vite
    app.use(vite.middlewares)
    debugLog("vite", "Vite middleware ready")
  } else {
    const distDir = path.join(process.cwd(), "dist")
    debugLog("static", `Serving production build from ${distDir}`)
    app.use(express.static(distDir))
    app.get("/{*path}", (_, res) => {
      res.sendFile(path.join(distDir, "index.html"))
    })
  }

  const server = app.listen(PORT, "0.0.0.0", (err?: Error) => {
    if (err) {
      const code = (err as NodeJS.ErrnoException).code
      debugError(
        "http",
        `Failed to bind HTTP server on 0.0.0.0:${PORT} (code=${code ?? "UNKNOWN"})`,
        err
      )
      if (code === "EACCES") {
        debugError(
          "http",
          `Port ${PORT} is denied by OS (on Windows, check 'netsh interface ipv4 show excludedportrange protocol=tcp' — Hyper-V/WSL2 often reserves 3000). Try setting QUICK_PHOTO_PORT=3800.`
        )
      } else if (code === "EADDRINUSE") {
        debugError("http", `Port ${PORT} is already in use by another process.`)
      }
      void viteServer?.close().finally(() => process.exit(1))
      if (!viteServer) process.exit(1)
      return
    }

    const addr = server.address()
    server.requestTimeout = 0
    const lanAddresses = getLanIPv4Addresses()
    debugLog("http", `Quick Photo server listening on http://0.0.0.0:${PORT}`, {
      address: addr,
      localUrl: `http://localhost:${PORT}`,
      lanUrls: lanAddresses.map((ip) => `http://${ip}:${PORT}`),
    })

    startUdpDiscovery()
    void cleanupJpgFiles().catch((cleanupErr) => {
      debugError("cleanup", "Initial JPG cleanup failed", cleanupErr)
    })
    const timer = setInterval(() => {
      void cleanupJpgFiles().catch((cleanupErr) => {
        debugError("cleanup", "Scheduled JPG cleanup failed", cleanupErr)
      })
    }, 10 * 60 * 1000)
    timer.unref()
  })

  server.on("upgrade", (req, socket, head) => {
    const rawUrl = req.url ?? ""
    if (rawUrl.startsWith("/api/p2p/relay")) {
      handleP2pRelayUpgrade(req, socket, head)
    }
  })

  server.on("error", (err: NodeJS.ErrnoException) => {
    debugError("http", `HTTP server runtime error on port ${PORT}`, err)
  })
}

startServer()

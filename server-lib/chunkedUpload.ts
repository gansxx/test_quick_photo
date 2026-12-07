import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import crypto from "node:crypto"
import { getDataDir } from "./settings.ts"
import { createDeliveryFromFile, isDeviceOnline } from "./transfers.ts"
import { saveFileFromPath } from "./upload.ts"

export const CHUNK_SIZE = 5 * 1024 * 1024 // 5 MB

export type ChunkSessionKind = "send" | "upload-file"

interface ChunkSessionMeta {
  uploadId: string
  kind: ChunkSessionKind
  deviceId?: string
  originalName: string
  mimeType: string
  totalBytes: number
  totalChunks: number
  createdAt: string
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isValidUploadId(uploadId: string): boolean {
  return UUID_REGEX.test(uploadId)
}

function sessionDir(uploadId: string, base?: string): string {
  return path.join(getDataDir(base), "uploads", ".tmp", `chunks_${uploadId}`)
}

function partPath(dir: string, index: number): string {
  return path.join(dir, `part_${String(index).padStart(6, "0")}`)
}

async function readMeta(dir: string): Promise<ChunkSessionMeta | null> {
  try {
    const raw = await readFile(path.join(dir, "meta.json"), "utf8")
    return JSON.parse(raw) as ChunkSessionMeta
  } catch {
    return null
  }
}

export async function initChunkSession(
  params: {
    kind: ChunkSessionKind
    deviceId?: string
    filename: string
    mimeType?: string
    totalBytes: number
    totalChunks: number
  },
  base?: string
) {
  if (!Number.isFinite(params.totalBytes) || params.totalBytes <= 0) {
    return { status: 400, body: { ok: false, error: "请选择要发送的文件" } }
  }
  if (!Number.isInteger(params.totalChunks) || params.totalChunks <= 0 || params.totalChunks > 20000) {
    return { status: 400, body: { ok: false, error: "分片数量无效" } }
  }
  if (params.kind === "send") {
    if (!params.deviceId || !(await isDeviceOnline(params.deviceId, base))) {
      return {
        status: 404,
        body: { ok: false, error: "目标设备不在线，请在客户端打开接收文件页" },
      }
    }
  }

  const uploadId = crypto.randomUUID()
  const dir = sessionDir(uploadId, base)
  await mkdir(dir, { recursive: true })
  const meta: ChunkSessionMeta = {
    uploadId,
    kind: params.kind,
    deviceId: params.deviceId,
    originalName: params.filename || "file.bin",
    mimeType: params.mimeType || "application/octet-stream",
    totalBytes: params.totalBytes,
    totalChunks: params.totalChunks,
    createdAt: new Date().toISOString(),
  }
  await writeFile(path.join(dir, "meta.json"), JSON.stringify(meta))
  return {
    status: 201,
    body: { ok: true, uploadId, chunkSize: CHUNK_SIZE },
  }
}

export async function saveChunkPart(
  uploadId: string,
  index: number,
  data: Buffer,
  base?: string
) {
  if (!isValidUploadId(uploadId)) {
    return { status: 400, body: { ok: false, error: "无效的 uploadId" } }
  }
  const dir = sessionDir(uploadId, base)
  const meta = await readMeta(dir)
  if (!meta) {
    return { status: 404, body: { ok: false, error: "上传会话不存在或已过期" } }
  }
  if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) {
    return { status: 400, body: { ok: false, error: `分片索引无效: ${index}` } }
  }
  if (!Buffer.isBuffer(data) || data.length === 0) {
    return { status: 400, body: { ok: false, error: "分片数据不能为空" } }
  }

  await writeFile(partPath(dir, index), data)
  return { status: 200, body: { ok: true, index, bytes: data.length } }
}

function appendFileToStream(srcPath: string, dest: ReturnType<typeof createWriteStream>): Promise<void> {
  return new Promise((resolve, reject) => {
    const src = createReadStream(srcPath)
    src.on("error", reject)
    src.on("end", resolve)
    src.pipe(dest, { end: false })
  })
}

export async function completeChunkSession(uploadId: string, base?: string) {
  if (!isValidUploadId(uploadId)) {
    return { status: 400, body: { ok: false, error: "无效的 uploadId" } }
  }
  const dir = sessionDir(uploadId, base)
  const meta = await readMeta(dir)
  if (!meta) {
    return { status: 404, body: { ok: false, error: "上传会话不存在或已过期" } }
  }

  let assembledBytes = 0
  for (let i = 0; i < meta.totalChunks; i++) {
    try {
      const info = await stat(partPath(dir, i))
      assembledBytes += info.size
    } catch {
      return { status: 400, body: { ok: false, error: `缺少分片 #${i}` } }
    }
  }

  const tmpDir = path.join(getDataDir(base), "uploads", ".tmp")
  await mkdir(tmpDir, { recursive: true })
  const assembledPath = path.join(tmpDir, `assembled_${uploadId}`)

  try {
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(assembledPath)
      out.on("error", reject)
      out.on("finish", resolve)
      ;(async () => {
        for (let i = 0; i < meta.totalChunks; i++) {
          await appendFileToStream(partPath(dir, i), out)
        }
        out.end()
      })().catch((err) => {
        out.destroy()
        reject(err)
      })
    })

    await rm(dir, { recursive: true, force: true }).catch(() => undefined)

    if (meta.kind === "send") {
      return await createDeliveryFromFile(
        {
          filePath: assembledPath,
          size: assembledBytes,
          originalName: meta.originalName,
          mimeType: meta.mimeType,
          deviceId: meta.deviceId ?? "",
        },
        base
      )
    }

    return await saveFileFromPath(
      {
        filePath: assembledPath,
        size: assembledBytes,
        originalName: meta.originalName,
        mimeType: meta.mimeType,
      },
      base
    )
  } catch (err) {
    await rm(assembledPath, { force: true }).catch(() => undefined)
    throw err
  }
}

export async function abortChunkSession(uploadId: string, base?: string) {
  if (!isValidUploadId(uploadId)) return
  await rm(sessionDir(uploadId, base), { recursive: true, force: true }).catch(() => undefined)
}

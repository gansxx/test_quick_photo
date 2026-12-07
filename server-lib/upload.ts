import { copyFile, mkdir, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import crypto from "node:crypto"
import { cleanupJpgFiles } from "./files.ts"
import { copyImageFileToSystemClipboard, getDataDir, getServerSettings } from "./settings.ts"

async function moveFile(src: string, dest: string) {
  try {
    await rename(src, dest)
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
      await copyFile(src, dest)
      await unlink(src).catch(() => undefined)
    } else {
      throw err
    }
  }
}

async function finalizePhotoSave(
  filePath: string,
  filename: string,
  bytes: number,
  mimeType: string,
  resolvedBase: string,
  copyImageFn = copyImageFileToSystemClipboard
) {
  const settings = await getServerSettings(resolvedBase)
  let copiedToClipboard = false
  let clipboardError: string | undefined
  if (settings.copyUploadedImageToClipboard) {
    const clipResult = await copyImageFn(filePath, mimeType || "image/jpeg")
    copiedToClipboard = clipResult.copied
    clipboardError = clipResult.error
  }

  const cleanup = settings.autoDeleteJpgEnabled
    ? await cleanupJpgFiles({ baseDirectory: resolvedBase }).catch(() => null)
    : null

  return {
    status: 201,
    body: {
      ok: true,
      filename,
      bytes,
      copyUploadedImageToClipboard: settings.copyUploadedImageToClipboard,
      copiedToClipboard,
      ...(clipboardError ? { clipboardError } : {}),
      ...(cleanup && cleanup.deletedCount > 0
        ? { autoDeletedJpgCount: cleanup.deletedCount }
        : {}),
    },
  }
}

export async function savePhotoBuffer(
  params: {
    buffer: Buffer
    mimeType: string
  },
  baseDirectory?: string,
  copyImageFn = copyImageFileToSystemClipboard
) {
  if (!params.buffer || params.buffer.length === 0 || !params.mimeType.startsWith("image/")) {
    return { status: 400, body: { error: "请以 photo 字段提交图片" } }
  }
  const resolvedBase = getDataDir(baseDirectory)
  const ext = params.mimeType === "image/png" ? "png" : params.mimeType === "image/webp" ? "webp" : "jpg"
  const filename = `quick_photo_${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomUUID().slice(0, 8)}.${ext}`
  const uploadDir = path.join(resolvedBase, "uploads")
  await mkdir(uploadDir, { recursive: true })
  const filePath = path.join(uploadDir, filename)
  await writeFile(filePath, params.buffer)

  return finalizePhotoSave(filePath, filename, params.buffer.length, params.mimeType, resolvedBase, copyImageFn)
}

export async function savePhotoFromPath(
  params: {
    filePath: string
    size: number
    mimeType: string
  },
  baseDirectory?: string,
  copyImageFn = copyImageFileToSystemClipboard
) {
  if (!params.filePath || params.size <= 0 || !params.mimeType.startsWith("image/")) {
    if (params.filePath) await unlink(params.filePath).catch(() => undefined)
    return { status: 400, body: { error: "请以 photo 字段提交图片" } }
  }
  const resolvedBase = getDataDir(baseDirectory)
  const ext = params.mimeType === "image/png" ? "png" : params.mimeType === "image/webp" ? "webp" : "jpg"
  const filename = `quick_photo_${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomUUID().slice(0, 8)}.${ext}`
  const uploadDir = path.join(resolvedBase, "uploads")
  await mkdir(uploadDir, { recursive: true })
  const destPath = path.join(uploadDir, filename)
  await moveFile(params.filePath, destPath)

  return finalizePhotoSave(destPath, filename, params.size, params.mimeType, resolvedBase, copyImageFn)
}

export async function saveFileBuffer(
  params: {
    buffer: Buffer
    originalName: string
    mimeType: string
  },
  baseDirectory?: string
) {
  if (!params.buffer || params.buffer.length === 0) {
    return { status: 400, body: { error: "请以 file 字段提交文件" } }
  }
  const original =
    params.originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-120) || "upload.bin"
  const filename = `file_${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomUUID().slice(0, 8)}_${original}`
  const uploadDir = path.join(getDataDir(baseDirectory), "uploads")
  await mkdir(uploadDir, { recursive: true })
  await writeFile(path.join(uploadDir, filename), params.buffer)
  return {
    status: 201,
    body: {
      ok: true,
      filename,
      bytes: params.buffer.length,
      contentType: params.mimeType || "application/octet-stream",
    },
  }
}

export async function saveFileFromPath(
  params: {
    filePath: string
    size: number
    originalName: string
    mimeType: string
  },
  baseDirectory?: string
) {
  if (!params.filePath || params.size <= 0) {
    if (params.filePath) await unlink(params.filePath).catch(() => undefined)
    return { status: 400, body: { error: "请以 file 字段提交文件" } }
  }
  const original =
    params.originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-120) || "upload.bin"
  const filename = `file_${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomUUID().slice(0, 8)}_${original}`
  const uploadDir = path.join(getDataDir(baseDirectory), "uploads")
  await mkdir(uploadDir, { recursive: true })
  await moveFile(params.filePath, path.join(uploadDir, filename))
  return {
    status: 201,
    body: {
      ok: true,
      filename,
      bytes: params.size,
      contentType: params.mimeType || "application/octet-stream",
    },
  }
}

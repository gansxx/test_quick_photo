import { readdir, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { getDataDir, getServerSettings } from "./settings.ts"

const safeFilename = /^[^/\\]+$/

export type UploadedFile = {
  name: string
  bytes: number
  modifiedAt: string
  contentType: string
}

export type JpgCleanupResult = {
  deleted: string[]
  deletedCount: number
  kept: number
  skipped: boolean
}

export function isPhotoFilename(name: string) {
  return safeFilename.test(name) && /\.(jpe?g|png|webp)$/i.test(name)
}

export function isSafeFilename(name: string) {
  return (
    safeFilename.test(name) &&
    name === path.basename(name) &&
    !name.startsWith(".") &&
    !name.startsWith("delivery_")
  )
}

export function isJpgFilename(name: string) {
  return isSafeFilename(name) && /\.jpe?g$/i.test(name)
}

export function contentTypeFor(name: string) {
  const extension = name.split(".").pop()?.toLowerCase()
  return (
    (
      {
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        webp: "image/webp",
        pdf: "application/pdf",
        txt: "text/plain; charset=utf-8",
      } as Record<string, string>
    )[extension ?? ""] ?? "application/octet-stream"
  )
}

export async function listUploadedFiles(baseDirectory?: string): Promise<UploadedFile[]> {
  const dir = path.join(getDataDir(baseDirectory), "uploads")
  const names = (await readdir(dir).catch(() => [] as string[])).filter(isSafeFilename)
  const files = await Promise.all(
    names.map(async (name) => {
      const info = await stat(path.join(dir, name))
      return {
        name,
        bytes: info.size,
        modifiedAt: info.mtime.toISOString(),
        contentType: contentTypeFor(name),
      }
    })
  )
  return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
}

export async function cleanupJpgFiles(options?: {
  baseDirectory?: string
  force?: boolean
}): Promise<JpgCleanupResult> {
  const baseDirectory = getDataDir(options?.baseDirectory)
  const settings = await getServerSettings(baseDirectory)
  const dir = path.join(baseDirectory, "uploads")
  const jpgNames = (await readdir(dir).catch(() => [] as string[])).filter(isJpgFilename)

  if (!settings.autoDeleteJpgEnabled && !options?.force) {
    return { deleted: [], deletedCount: 0, kept: jpgNames.length, skipped: true }
  }

  if (settings.autoDeleteJpgMaxCount <= 0 && settings.autoDeleteJpgMaxAgeHours <= 0) {
    return { deleted: [], deletedCount: 0, kept: jpgNames.length, skipped: true }
  }

  const entries: { name: string; mtimeMs: number }[] = []
  for (const name of jpgNames) {
    try {
      const info = await stat(path.join(dir, name))
      entries.push({ name, mtimeMs: info.mtimeMs })
    } catch {
      // Ignore files removed concurrently
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const now = Date.now()
  const maxAgeMs =
    settings.autoDeleteJpgMaxAgeHours > 0
      ? settings.autoDeleteJpgMaxAgeHours * 3_600_000
      : 0

  const toDeleteNames = new Set<string>()
  const surviving: { name: string; mtimeMs: number }[] = []

  for (const entry of entries) {
    if (maxAgeMs > 0 && now - entry.mtimeMs > maxAgeMs) {
      toDeleteNames.add(entry.name)
    } else {
      surviving.push(entry)
    }
  }

  if (
    settings.autoDeleteJpgMaxCount > 0 &&
    surviving.length > settings.autoDeleteJpgMaxCount
  ) {
    for (const excess of surviving.slice(settings.autoDeleteJpgMaxCount)) {
      toDeleteNames.add(excess.name)
    }
  }

  const deleted: string[] = []
  for (const name of toDeleteNames) {
    try {
      await unlink(path.join(dir, name))
      deleted.push(name)
    } catch {
      // Ignore files removed concurrently or locked
    }
  }

  return {
    deleted,
    deletedCount: deleted.length,
    kept: Math.max(0, entries.length - deleted.length),
    skipped: false,
  }
}

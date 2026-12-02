import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import crypto from "node:crypto"
import { getDataDir } from "./settings.ts"

export type ClipboardItem = {
  id: string
  text: string
  source: string
  deviceId?: string
  updatedAt: string
}

type ClipboardState = {
  latest: ClipboardItem | null
  history: ClipboardItem[]
}

const STATE_FILE = ".quick-photo-clipboard.json"
const MAX_HISTORY = 30

async function readState(base?: string): Promise<ClipboardState> {
  const target = path.join(getDataDir(base), "uploads", STATE_FILE)
  try {
    const raw = await readFile(target, "utf8")
    const parsed = JSON.parse(raw) as Partial<ClipboardState>
    return {
      latest: parsed.latest ?? null,
      history: Array.isArray(parsed.history) ? parsed.history : [],
    }
  } catch {
    return { latest: null, history: [] }
  }
}

async function writeState(state: ClipboardState, base?: string) {
  const dir = path.join(getDataDir(base), "uploads")
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, STATE_FILE), JSON.stringify(state))
}

export async function getLatestClipboard(base?: string): Promise<ClipboardItem | null> {
  const state = await readState(base)
  return state.latest
}

export async function listClipboardHistory(base?: string): Promise<ClipboardItem[]> {
  const state = await readState(base)
  return state.history || []
}

export async function setClipboard(
  text: string,
  source = "Web",
  deviceId?: string,
  base?: string
): Promise<ClipboardItem> {
  const cleanText = text.trim()
  if (!cleanText) {
    throw new Error("剪贴板内容不能为空")
  }
  const state = await readState(base)
  const item: ClipboardItem = {
    id: crypto.randomUUID(),
    text: cleanText,
    source: source.slice(0, 80) || "Unknown",
    deviceId: deviceId?.slice(0, 80),
    updatedAt: new Date().toISOString(),
  }
  state.latest = item
  state.history = [
    item,
    ...(state.history || []).filter((h) => h.text !== cleanText),
  ].slice(0, MAX_HISTORY)
  await writeState(state, base)
  return item
}

import { copyFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import crypto from "node:crypto"
import { getDataDir } from "./settings.ts"

export type RemoteDevice = {
  id: string
  name: string
  lastSeen: string
  platform?: string
  p2pPort?: number
  p2pAddresses?: string[]
  p2pDirect?: boolean
  relayConnected?: boolean
}
export type Delivery = {
  token: string
  deviceId: string
  filename: string
  displayName: string
  contentType: string
  bytes: number
  createdAt: string
}

type TransferState = { devices: RemoteDevice[]; deliveries: Delivery[] }

const STATE_FILE = ".quick-photo-transfers.json"
const ACTIVE_FOR_MS = 90_000

let stateLock: Promise<void> = Promise.resolve()

function withStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = stateLock.then(fn, fn)
  stateLock = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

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

async function readState(base?: string): Promise<TransferState> {
  const target = path.join(getDataDir(base), "uploads", STATE_FILE)
  try {
    const raw = await readFile(target, "utf8")
    const parsed = JSON.parse(raw) as Partial<TransferState>
    return {
      devices: Array.isArray(parsed.devices) ? parsed.devices : [],
      deliveries: Array.isArray(parsed.deliveries) ? parsed.deliveries : [],
    }
  } catch {
    return { devices: [], deliveries: [] }
  }
}

async function writeState(state: TransferState, base?: string) {
  const dir = path.join(getDataDir(base), "uploads")
  await mkdir(dir, { recursive: true })
  const target = path.join(dir, STATE_FILE)
  const tmp = `${target}.${crypto.randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify(state))
  await rename(tmp, target)
}

function prune(state: TransferState) {
  const now = Date.now()
  state.devices = state.devices.filter((device) => now - Date.parse(device.lastSeen) < ACTIVE_FOR_MS)
  return state
}

export interface HeartbeatDeviceParams {
  id: string
  name: string
  platform?: string
  p2pPort?: number
  p2pAddresses?: string[]
  p2pDirect?: boolean
}

export async function heartbeatDevice(params: HeartbeatDeviceParams, base?: string) {
  const { id, name, platform, p2pPort, p2pAddresses, p2pDirect } = params
  if (!/^[a-f0-9-]{16,64}$/i.test(id)) throw new Error("Invalid device id")
  return withStateLock(async () => {
    const state = prune(await readState(base))
    const validPort =
      typeof p2pPort === "number" && Number.isInteger(p2pPort) && p2pPort > 0 && p2pPort <= 65535
        ? p2pPort
        : undefined
    const cleanAddresses = Array.isArray(p2pAddresses)
      ? Array.from(
          new Set(
            p2pAddresses
              .map((ip) => String(ip).trim())
              .filter((ip) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && !ip.startsWith("127."))
          )
        ).slice(0, 8)
      : undefined
    const device: RemoteDevice = {
      id,
      name: name.slice(0, 80) || "Web Client",
      lastSeen: new Date().toISOString(),
      ...(platform ? { platform: platform.slice(0, 24) } : {}),
      ...(validPort ? { p2pPort: validPort } : {}),
      ...(cleanAddresses && cleanAddresses.length > 0 ? { p2pAddresses: cleanAddresses } : {}),
      ...(typeof p2pDirect === "boolean" ? { p2pDirect } : {}),
    }
    state.devices = [...state.devices.filter((item) => item.id !== id), device]
    await writeState(state, base)
    return device
  })
}

export async function listDevices(base?: string) {
  return withStateLock(async () => {
    const state = prune(await readState(base))
    await writeState(state, base)
    return state.devices.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
  })
}

export async function isDeviceOnline(deviceId: string, base?: string): Promise<boolean> {
  if (!deviceId) return false
  const devices = await listDevices(base)
  return devices.some((d) => d.id === deviceId)
}

function sanitizeDisplayName(originalName: string): string {
  return originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-120) || "file.bin"
}

export async function createDeliveryFromBuffer(
  params: {
    buffer: Buffer
    originalName: string
    mimeType: string
    deviceId: string
  },
  base?: string
) {
  if (!params.buffer || params.buffer.length === 0) {
    return { status: 400, body: { error: "请选择要发送的文件" } }
  }
  const original = sanitizeDisplayName(params.originalName)
  const token = crypto.randomUUID()
  const filename = `delivery_${token}_${original}`
  const dir = path.join(getDataDir(base), "uploads")

  return withStateLock(async () => {
    const state = prune(await readState(base))
    if (!state.devices.some((device) => device.id === params.deviceId)) {
      return {
        status: 404,
        body: { error: "目标设备不在线，请在客户端打开接收文件页" },
      }
    }
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, filename), params.buffer)
    const delivery: Delivery = {
      token,
      deviceId: params.deviceId,
      filename,
      displayName: original,
      contentType: params.mimeType || "application/octet-stream",
      bytes: params.buffer.length,
      createdAt: new Date().toISOString(),
    }
    state.deliveries.push(delivery)
    await writeState(state, base)
    return { status: 201, body: { ok: true, delivery } }
  })
}

export async function createDeliveryFromFile(
  params: {
    filePath: string
    size: number
    originalName: string
    mimeType: string
    deviceId: string
  },
  base?: string
) {
  if (!params.filePath || params.size <= 0) {
    if (params.filePath) await unlink(params.filePath).catch(() => undefined)
    return { status: 400, body: { error: "请选择要发送的文件" } }
  }
  const original = sanitizeDisplayName(params.originalName)
  const token = crypto.randomUUID()
  const filename = `delivery_${token}_${original}`
  const dir = path.join(getDataDir(base), "uploads")

  return withStateLock(async () => {
    const state = prune(await readState(base))
    if (!state.devices.some((device) => device.id === params.deviceId)) {
      await unlink(params.filePath).catch(() => undefined)
      return {
        status: 404,
        body: { error: "目标设备不在线，请在客户端打开接收文件页" },
      }
    }
    await mkdir(dir, { recursive: true })
    await moveFile(params.filePath, path.join(dir, filename))
    const delivery: Delivery = {
      token,
      deviceId: params.deviceId,
      filename,
      displayName: original,
      contentType: params.mimeType || "application/octet-stream",
      bytes: params.size,
      createdAt: new Date().toISOString(),
    }
    state.deliveries.push(delivery)
    await writeState(state, base)
    return { status: 201, body: { ok: true, delivery } }
  })
}

export async function inbox(deviceId: string, base?: string) {
  return (await readState(base)).deliveries.filter((delivery) => delivery.deviceId === deviceId)
}

export async function waitForInboxUpdate(deviceId: string, base?: string) {
  const deadline = Date.now() + 25_000
  do {
    if ((await inbox(deviceId, base)).length > 0) return true
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  } while (Date.now() < deadline)
  return false
}

export async function getDelivery(deviceId: string, token: string, base?: string) {
  return (await inbox(deviceId, base)).find((delivery) => delivery.token === token)
}

export async function acknowledgeDelivery(deviceId: string, token: string, base?: string) {
  return withStateLock(async () => {
    const state = await readState(base)
    const target = state.deliveries.find(
      (delivery) => delivery.deviceId === deviceId && delivery.token === token
    )
    const count = state.deliveries.length
    state.deliveries = state.deliveries.filter(
      (delivery) => !(delivery.deviceId === deviceId && delivery.token === token)
    )
    await writeState(state, base)
    if (target) {
      await unlink(path.join(getDataDir(base), "uploads", target.filename)).catch(() => undefined)
    }
    return count !== state.deliveries.length
  })
}

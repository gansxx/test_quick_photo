import { useCallback, useEffect, useRef, useState } from "react"
import { Copy, Download, Inbox, Pause, Play, RefreshCw, Wifi, X } from "lucide-react"
import type { ReceiveSaveLocation, RemoteDelivery } from "../lib/types"
import type { ServerConfig } from "../lib/serverConfig"
import { buildApiUrl, formatFileBytes, formatServerDisplay, serverTestStatus } from "../lib/serverConfig"
import { DebugLogger } from "../lib/debugLogger"
import { downloadBlobWithProgress, readJsonResponse, type TransferProgress } from "../lib/transfer"
import {
  createWebP2pReceiver,
  type P2pIncomingSnapshot,
  type WebP2pReceiverHandle,
} from "../lib/p2pTransfer"

interface InboxPanelProps {
  config: ServerConfig | null
  deviceId: string
  deviceName: string
  onDeviceNameChange: (name: string) => void
  saveLocation: ReceiveSaveLocation
}

export function InboxPanel({
  config,
  deviceId,
  deviceName,
  onDeviceNameChange,
  saveLocation,
}: InboxPanelProps) {
  const [deliveries, setDeliveries] = useState<RemoteDelivery[]>([])
  const [status, setStatus] = useState("正在登记设备并等待接收文件…")
  const [loading, setLoading] = useState(false)
  const [downloadingToken, setDownloadingToken] = useState<string | null>(null)
  const [downloadProgress, setDownloadProgress] = useState<TransferProgress | null>(null)
  const [p2pConnected, setP2pConnected] = useState(false)
  const [p2pIncoming, setP2pIncoming] = useState<P2pIncomingSnapshot | null>(null)
  const [previewText, setPreviewText] = useState<{ name: string; text: string } | null>(null)
  const activeRef = useRef(true)
  const p2pReceiverRef = useRef<WebP2pReceiverHandle | null>(null)

  const refreshInbox = useCallback(async () => {
    if (!config) {
      setStatus("服务器地址或端口无效")
      return
    }
    setLoading(true)
    try {
      const regRes = await fetch(buildApiUrl(config, "/api/devices"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: deviceId, name: deviceName, platform: "web" }),
      })
      if (!regRes.ok) {
        const errParsed = await readJsonResponse<{ error?: string }>(regRes)
        throw new Error(errParsed.data?.error || errParsed.errorText || `设备登记 HTTP ${regRes.status}`)
      }
      const inboxRes = await fetch(
        buildApiUrl(config, `/api/devices/${encodeURIComponent(deviceId)}/inbox`)
      )
      const inboxParsed = await readJsonResponse<{ deliveries?: RemoteDelivery[]; error?: string }>(inboxRes)
      if (!inboxRes.ok || !inboxParsed.data) {
        throw new Error(inboxParsed.data?.error || inboxParsed.errorText || `HTTP ${inboxRes.status}`)
      }
      const list = inboxParsed.data.deliveries ?? []
      if (activeRef.current) {
        setDeliveries(list)
        setStatus(`设备已在线（${deviceName}）· 已读取 ${list.length} 个待接收文件`)
      }
    } catch (err: unknown) {
      if (activeRef.current) {
        setStatus(`读取失败：${err instanceof Error ? err.message : "网络错误"}`)
      }
    } finally {
      if (activeRef.current) setLoading(false)
    }
  }, [config, deviceId, deviceName])

  useEffect(() => {
    activeRef.current = true
    void refreshInbox()

    if (!config) return
    const controller = new AbortController()

    async function pollEvents() {
      while (activeRef.current && !controller.signal.aborted && config) {
        try {
          const res = await fetch(
            buildApiUrl(config, `/api/devices/${encodeURIComponent(deviceId)}/events`),
            { signal: controller.signal }
          )
          if (res.ok) {
            const payload = (await res.json()) as { hasUpdates?: boolean }
            if (payload.hasUpdates && activeRef.current) {
              await refreshInbox()
            }
          } else {
            await new Promise((r) => setTimeout(r, 3000))
          }
        } catch {
          if (controller.signal.aborted) break
          await new Promise((r) => setTimeout(r, 3000))
        }
      }
    }

    void pollEvents()
    return () => {
      activeRef.current = false
      controller.abort()
    }
  }, [config, deviceId, refreshInbox])

  useEffect(() => {
    if (!config) return
    const receiver = createWebP2pReceiver({
      config,
      deviceId,
      onConnectionChange: (connected) => {
        if (activeRef.current) setP2pConnected(connected)
      },
      onTransferUpdate: (incoming) => {
        if (!activeRef.current) return
        setP2pIncoming(incoming)
        if (incoming?.phase === "completed") {
          setStatus(`P2P 零落盘接收完成：${incoming.name}`)
        } else if (incoming?.phase === "error" && incoming.error) {
          setStatus(`P2P 接收失败：${incoming.error}`)
        }
      },
      onCompletedBlob: (name, mimeType, blob) => {
        if (saveLocation === "app_storage" && mimeType.startsWith("text/")) {
          void blob.text().then((text) => setPreviewText({ name, text }))
          return
        }
        const objectUrl = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = objectUrl
        a.download = name
        document.body.appendChild(a)
        a.click()
        a.remove()
        URL.revokeObjectURL(objectUrl)
      },
    })
    p2pReceiverRef.current = receiver
    const heartbeatTimer = window.setInterval(() => {
      void fetch(buildApiUrl(config, "/api/devices"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: deviceId, name: deviceName, platform: "web" }),
      }).catch(() => undefined)
    }, 30_000)
    return () => {
      window.clearInterval(heartbeatTimer)
      receiver.close()
      p2pReceiverRef.current = null
      setP2pConnected(false)
    }
  }, [config, deviceId, deviceName, saveLocation])

  const handleTestConnection = async () => {
    if (!config) {
      setStatus("服务器地址或端口无效")
      return
    }
    setStatus("正在测试连接…")
    try {
      const res = await fetch(buildApiUrl(config, "/api/health"))
      setStatus(serverTestStatus(res.status))
    } catch (err: unknown) {
      setStatus(`无法连接服务器：${err instanceof Error ? err.message : "网络错误"}`)
    }
  }

  const handleDownloadAndAck = async (delivery: RemoteDelivery) => {
    if (!config || downloadingToken) return
    const displayName = delivery.displayName || delivery.filename
    setDownloadingToken(delivery.token)
    setDownloadProgress({ loaded: 0, total: delivery.bytes, percent: 0 })
    setStatus(`正在接收 ${displayName}（0%）…`)
    try {
      const url = buildApiUrl(
        config,
        `/api/devices/${encodeURIComponent(deviceId)}/inbox/${encodeURIComponent(delivery.token)}`
      )
      const blob = await downloadBlobWithProgress(url, delivery.bytes, (progress) => {
        setDownloadProgress(progress)
        if (progress.percent !== null) {
          setStatus(
            `正在接收 ${displayName}（${progress.percent}% · ${formatFileBytes(progress.loaded)} / ${formatFileBytes(progress.total)}）…`
          )
        }
      })

      if (saveLocation === "system_downloads" || !delivery.contentType.startsWith("text/")) {
        const objectUrl = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = objectUrl
        a.download = displayName
        document.body.appendChild(a)
        a.click()
        a.remove()
        URL.revokeObjectURL(objectUrl)
      } else {
        const text = await blob.text()
        setPreviewText({ name: displayName, text })
      }

      await fetch(url, { method: "DELETE" })
      DebugLogger.log(`Received and acknowledged ${displayName}`)
      setStatus(`已接收并保存 ${displayName}`)
      await refreshInbox()
    } catch (err: unknown) {
      setStatus(`接收失败：${err instanceof Error ? err.message : "网络错误"}`)
    } finally {
      setDownloadingToken(null)
      setDownloadProgress(null)
    }
  }

  const handleCopyTextDelivery = async (delivery: RemoteDelivery) => {
    if (!config) return
    setStatus("正在读取文本…")
    try {
      const url = buildApiUrl(
        config,
        `/api/devices/${encodeURIComponent(deviceId)}/inbox/${encodeURIComponent(delivery.token)}`
      )
      const res = await fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      await navigator.clipboard.writeText(text)
      setPreviewText({ name: delivery.displayName || delivery.filename, text })
      setStatus("已复制到本地剪贴板")
      DebugLogger.log(`Copied delivery text from ${delivery.filename}`)
    } catch (err: unknown) {
      setStatus(`读取或复制文本失败：${err instanceof Error ? err.message : "网络错误"}`)
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">接收服务器文件</h1>
            <p className="mt-1 text-sm text-slate-600">
              保持本页面开启即可自动维持在线状态；当电脑或服务端向此设备定向推送文件或剪贴板文本时，将实时刷新收件箱。
            </p>
            <p className="mt-1 font-mono text-xs text-slate-500">
              服务器：{config ? formatServerDisplay(config) : "未配置"} · 设备 ID：{deviceId.slice(0, 8)}
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleTestConnection}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <Wifi className="h-3.5 w-3.5" />
              测试连接
            </button>
            <button
              type="button"
              onClick={() => void refreshInbox()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              刷新文件
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
            <span>本机设备名称：</span>
            <input
              type="text"
              value={deviceName}
              onChange={(e) => onDeviceNameChange(e.target.value)}
              maxLength={40}
              className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-900 focus:border-blue-500 focus:outline-none"
            />
          </label>
          <span className="text-xs text-slate-500">{status}</span>
          <span
            className={`ml-auto inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              p2pConnected ? "bg-emerald-50 text-emerald-700" : "bg-slate-200 text-slate-600"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                p2pConnected ? "bg-emerald-500" : "bg-slate-400"
              }`}
            />
            {p2pConnected ? "P2P 零落盘通道就绪" : "P2P 通道连接中"}
          </span>
        </div>

        {p2pIncoming && (
          <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50/60 p-4 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-900">
                P2P 实时接收：{p2pIncoming.name}
              </span>
              <span className="text-slate-600 tabular-nums">
                {p2pIncoming.speedBps > 0
                  ? `${(p2pIncoming.speedBps / 1024 / 1024).toFixed(2)} MB/s`
                  : p2pIncoming.phase === "paused"
                    ? "已暂停"
                    : "接收中…"}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-blue-100">
              <div
                className="h-full rounded-full bg-blue-600 transition-all duration-150"
                style={{
                  width: `${
                    p2pIncoming.totalBytes > 0
                      ? Math.min(
                          100,
                          Math.round((p2pIncoming.receivedBytes / p2pIncoming.totalBytes) * 100)
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 tabular-nums">
              <span>
                {formatFileBytes(p2pIncoming.receivedBytes)} /{" "}
                {formatFileBytes(p2pIncoming.totalBytes)} · 流控窗口{" "}
                {formatFileBytes(p2pIncoming.windowBytes)}
              </span>
              {(p2pIncoming.phase === "transferring" || p2pIncoming.phase === "paused") && (
                <div className="flex items-center gap-1.5">
                  {p2pIncoming.paused ? (
                    <button
                      type="button"
                      onClick={() => p2pReceiverRef.current?.resume()}
                      className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                    >
                      <Play className="h-3 w-3" />
                      继续
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => p2pReceiverRef.current?.pause()}
                      className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                    >
                      <Pause className="h-3 w-3" />
                      暂停
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => p2pReceiverRef.current?.cancel()}
                    className="inline-flex items-center gap-1 rounded border border-red-200 bg-white px-2 py-0.5 text-[11px] font-medium text-red-600 hover:bg-red-50"
                  >
                    <X className="h-3 w-3" />
                    取消
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {previewText && (
          <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50/50 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-900">
                已接收文本：{previewText.name}
              </span>
              <button
                type="button"
                onClick={() => setPreviewText(null)}
                className="text-xs text-slate-500 hover:text-slate-900"
              >
                收起
              </button>
            </div>
            <pre className="mt-2 max-h-40 overflow-y-auto rounded border border-slate-200 bg-white p-3 text-xs text-slate-800 whitespace-pre-wrap break-all">
              {previewText.text}
            </pre>
          </div>
        )}

        <div className="mt-5">
          {deliveries.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 bg-slate-50 px-6 py-12 text-center">
              <Inbox className="h-8 w-8 text-slate-400" />
              <p className="mt-3 text-sm font-medium text-slate-700">收件箱暂无待接收文件</p>
              <p className="mt-1 text-xs text-slate-500">
                可在“服务端文件”或“剪贴板”页选择目标设备（{deviceName}）向此收件箱推送内容。
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-200 rounded-xl border border-slate-200">
              {deliveries.map((item) => {
                const name = item.displayName || item.filename
                const isText =
                  item.contentType.startsWith("text/") ||
                  name.toLowerCase().endsWith(".txt") ||
                  name.toLowerCase().includes("clipboard")
                return (
                  <div
                    key={item.token}
                    className="flex flex-wrap items-center justify-between gap-4 p-4"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-900">{name}</p>
                      <p className="mt-1 text-xs text-slate-500 tabular-nums">
                        {formatFileBytes(item.bytes)} · {item.contentType}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {isText && (
                        <button
                          type="button"
                          onClick={() => void handleCopyTextDelivery(item)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
                        >
                          <Copy className="h-3.5 w-3.5" />
                          复制文本
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleDownloadAndAck(item)}
                        disabled={downloadingToken !== null}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap shrink-0"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {downloadingToken === item.token ? "接收中…" : "接收并保存"}
                      </button>
                    </div>
                    {downloadingToken === item.token && downloadProgress && (
                      <div className="w-full space-y-1">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                          <div
                            className="h-full rounded-full bg-blue-600 transition-all duration-150"
                            style={{ width: `${downloadProgress.percent ?? 0}%` }}
                          />
                        </div>
                        <div className="flex justify-between text-[11px] text-slate-500 tabular-nums">
                          <span>
                            {formatFileBytes(downloadProgress.loaded)}
                            {downloadProgress.total > 0
                              ? ` / ${formatFileBytes(downloadProgress.total)}`
                              : ""}
                          </span>
                          <span>
                            {downloadProgress.percent !== null
                              ? `${downloadProgress.percent}%`
                              : "接收中…"}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

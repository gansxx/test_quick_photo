import { useCallback, useEffect, useRef, useState } from "react"
import { Copy, Download, ExternalLink, Image as ImageIcon, Pause, Play, RefreshCw, Search, Send, X } from "lucide-react"
import type { RemoteDevice, ServerSettings, UploadedFile } from "../lib/types"
import type { ServerConfig } from "../lib/serverConfig"
import { buildApiUrl, formatFileBytes } from "../lib/serverConfig"
import { convertImageToPngBlob } from "../lib/imageProcessing"
import { readJsonResponse } from "../lib/transfer"
import {
  type P2pTransferHandle,
  type P2pTransferSnapshot,
  startP2pFileSend,
} from "../lib/p2pTransfer"

interface ServerFilesPanelProps {
  config: ServerConfig | null
}

type FileFilter = "all" | "images" | "other"

export function ServerFilesPanel({ config }: ServerFilesPanelProps) {
  const [files, setFiles] = useState<UploadedFile[]>([])
  const [devices, setDevices] = useState<RemoteDevice[]>([])
  const [serverSettings, setServerSettings] = useState<ServerSettings>({
    copyUploadedImageToClipboard: true,
    autoDeleteJpgEnabled: false,
    autoDeleteJpgMaxCount: 50,
    autoDeleteJpgMaxAgeHours: 24,
  })
  const [loading, setLoading] = useState(false)
  const [refreshingDevices, setRefreshingDevices] = useState(false)
  const [settingsStatus, setSettingsStatus] = useState<string | null>(null)
  const [sendStatus, setSendStatus] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [p2pSnapshot, setP2pSnapshot] = useState<P2pTransferSnapshot | null>(null)
  const [maxSpeedMbps, setMaxSpeedMbps] = useState<number>(0)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [filter, setFilter] = useState<FileFilter>("all")
  const [selectedDeviceId, setSelectedDeviceId] = useState("")
  const [sendFile, setSendFile] = useState<File | null>(null)
  const sendFileInputRef = useRef<HTMLInputElement | null>(null)
  const p2pHandleRef = useRef<P2pTransferHandle | null>(null)

  const syncDevicesList = useCallback((list: RemoteDevice[]) => {
    setDevices(list)
    setSelectedDeviceId((prev) => {
      if (list.length === 0) return ""
      return list.some((d) => d.id === prev) ? prev : list[0].id
    })
  }, [])

  const refreshDevices = useCallback(async () => {
    if (!config) return
    setRefreshingDevices(true)
    try {
      const res = await fetch(buildApiUrl(config, "/api/devices"))
      const parsed = await readJsonResponse<{ devices?: RemoteDevice[]; error?: string }>(res)
      if (parsed.ok && parsed.data) {
        syncDevicesList(parsed.data.devices ?? [])
      }
    } finally {
      setRefreshingDevices(false)
    }
  }, [config, syncDevicesList])

  const refreshAll = useCallback(async () => {
    if (!config) return
    setLoading(true)
    try {
      const [filesRes, devicesRes, settingsRes] = await Promise.all([
        fetch(buildApiUrl(config, "/api/files")),
        fetch(buildApiUrl(config, "/api/devices")),
        fetch(buildApiUrl(config, "/api/settings")),
      ])
      if (filesRes.ok) {
        const parsed = await readJsonResponse<{ files?: UploadedFile[] }>(filesRes)
        if (parsed.data) setFiles(parsed.data.files ?? [])
      }
      if (devicesRes.ok) {
        const parsed = await readJsonResponse<{ devices?: RemoteDevice[] }>(devicesRes)
        if (parsed.data) syncDevicesList(parsed.data.devices ?? [])
      }
      if (settingsRes.ok) {
        const parsed = await readJsonResponse<{ settings?: ServerSettings }>(settingsRes)
        if (parsed.data?.settings) setServerSettings(parsed.data.settings)
      }
    } finally {
      setLoading(false)
    }
  }, [config, syncDevicesList])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  useEffect(() => {
    return () => {
      p2pHandleRef.current?.cancel()
    }
  }, [])

  const handleToggleCopyImage = async (checked: boolean) => {
    if (!config) return
    setServerSettings((prev) => ({ ...prev, copyUploadedImageToClipboard: checked }))
    setSettingsStatus("正在保存设置…")
    try {
      const res = await fetch(buildApiUrl(config, "/api/settings"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ copyUploadedImageToClipboard: checked }),
      })
      const parsed = await readJsonResponse<{
        ok?: boolean
        settings?: ServerSettings
        error?: string
      }>(res)
      const result = parsed.data
      if (res.ok && result?.ok && result.settings) {
        setServerSettings(result.settings)
        setSettingsStatus(
          result.settings.copyUploadedImageToClipboard
            ? "已开启：客户端上传图片时自动复制到服务端系统剪贴板"
            : "已关闭：客户端上传图片时不自动复制到系统剪贴板"
        )
      } else {
        setSettingsStatus(`保存失败：${result?.error || parsed.errorText || res.status}`)
      }
    } catch (err: unknown) {
      setSettingsStatus(`请求失败：${err instanceof Error ? err.message : "网络错误"}`)
    }
  }

  const formatDeviceRouteLabel = (device: RemoteDevice) => {
    if (device.p2pPort && device.p2pAddresses && device.p2pAddresses.length > 0) {
      return `${device.name} · LAN 直连 (${device.p2pAddresses[0]}:${device.p2pPort})`
    }
    if (device.relayConnected) {
      return `${device.name} · 零落盘内存流`
    }
    return `${device.name} · 在线待命`
  }

  const formatSpeed = (bps: number) => {
    if (bps <= 0) return "0 KB/s"
    if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`
    return `${(bps / 1024 / 1024).toFixed(2)} MB/s`
  }

  const handleSendToDevice = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!config || !sendFile || !selectedDeviceId || sending) return
    const targetDevice = devices.find((d) => d.id === selectedDeviceId)
    if (!targetDevice) {
      setSendStatus("未找到目标设备，请先刷新设备列表")
      return
    }
    setSending(true)
    setSendStatus("正在建立点对点直连通道…")
    const handle = startP2pFileSend({
      config,
      device: targetDevice,
      file: sendFile,
      maxBytesPerSec: maxSpeedMbps > 0 ? maxSpeedMbps * 1024 * 1024 : 0,
      onUpdate: (snap) => {
        setP2pSnapshot(snap)
        if (snap.phase === "waiting_accept") {
          setSendStatus(`已通过「${snap.endpointLabel}」连接，等待对端确认接收…`)
        } else if (snap.phase === "transferring") {
          const pct = snap.totalBytes > 0 ? Math.round((snap.ackedBytes / snap.totalBytes) * 100) : 100
          setSendStatus(`点对点传输中（${snap.endpointLabel} · ${pct}%）`)
        } else if (snap.phase === "paused") {
          setSendStatus(snap.remotePaused ? "接收端请求暂停传输（流量控制）" : "传输已暂停")
        }
      },
    })
    p2pHandleRef.current = handle
    try {
      const finalSnap = await handle.promise
      if (finalSnap.phase === "completed") {
        setSendStatus(
          `点对点直传完成（${finalSnap.endpointLabel}）：${finalSnap.savedPath || sendFile.name}`
        )
        setSendFile(null)
        if (sendFileInputRef.current) {
          sendFileInputRef.current.value = ""
        }
      } else if (finalSnap.phase === "cancelled") {
        setSendStatus("已取消本次点对点传输")
      } else {
        setSendStatus(`传输失败：${finalSnap.error || "连接中断"}`)
      }
    } finally {
      p2pHandleRef.current = null
      setSending(false)
    }
  }

  const fileUrl = (name: string) => {
    if (!config) return `/api/files/${encodeURIComponent(name)}`
    const path = `/api/files/${encodeURIComponent(name)}`
    const built = buildApiUrl(config, path)
    return built.startsWith("/") ? `${window.location.origin}${built}` : built
  }

  const handleCopyText = async (name: string, markdown = false) => {
    const url = fileUrl(name)
    await navigator.clipboard.writeText(markdown ? `![${name}](${url})` : url)
    setCopiedKey(`${name}:${markdown ? "markdown" : "url"}`)
  }

  const handleCopyImage = async (name: string) => {
    try {
      const url = fileUrl(name)
      const pngBlob = await convertImageToPngBlob(url)
      if (typeof ClipboardItem !== "undefined") {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })])
        setCopiedKey(`${name}:image`)
        return
      }
    } catch {
      // Fallback to copying URL
    }
    await handleCopyText(name, false)
  }

  const filteredFiles = files.filter((file) => {
    const isImage = file.contentType.startsWith("image/")
    if (filter === "images" && !isImage) return false
    if (filter === "other" && isImage) return false
    if (searchQuery.trim()) {
      return file.name.toLowerCase().includes(searchQuery.trim().toLowerCase())
    }
    return true
  })

  return (
    <div className="space-y-6">
      {/* Top two cards: Server Setting + Targeted Send */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="text-base font-semibold text-slate-900">服务端接收设置</h2>
          <label className="mt-4 flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              checked={serverSettings.copyUploadedImageToClipboard}
              onChange={(e) => void handleToggleCopyImage(e.target.checked)}
              className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span className="text-sm font-medium text-slate-800">
              客户端上传图片时，自动将图片复制到服务端系统剪贴板
            </span>
          </label>
          <p className="mt-2 text-xs text-slate-500">
            开启后，当手机或网页通过 <code className="rounded bg-slate-100 px-1 py-0.5">POST /api/upload</code> 上传图片时，服务端会自动写入系统剪贴板。
          </p>
          <p className="mt-2 text-xs text-slate-600">
            JPG 自动清理：
            {serverSettings.autoDeleteJpgEnabled
              ? `已开启（最多保留 ${serverSettings.autoDeleteJpgMaxCount === 0 ? "不限" : `${serverSettings.autoDeleteJpgMaxCount} 张`}，最长保留 ${serverSettings.autoDeleteJpgMaxAgeHours === 0 ? "不限" : `${serverSettings.autoDeleteJpgMaxAgeHours} 小时`}）`
              : "未开启"}
            ，可在「设置」面板调整。
          </p>
          {settingsStatus && (
            <p className="mt-2.5 text-xs text-blue-700">{settingsStatus}</p>
          )}
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-slate-900">点对点直连传输（P2P）</h2>
            <div className="flex items-center gap-2.5">
              <span className="text-xs text-slate-500 tabular-nums">
                {devices.length} 台设备在线
              </span>
              <button
                type="button"
                onClick={() => void refreshDevices()}
                disabled={refreshingDevices}
                title="探测新在线设备"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3 w-3 ${refreshingDevices ? "animate-spin" : ""}`} />
                刷新设备
              </button>
            </div>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            文件不经服务端磁盘落盘，优先局域网点对点直连 Android 端，不支持直连时自动切换零落盘内存流并启用滑动窗口流控。
          </p>
          <form onSubmit={handleSendToDevice} className="mt-4 flex flex-wrap items-center gap-2.5">
            <input
              ref={sendFileInputRef}
              type="file"
              onChange={(e) => setSendFile(e.target.files?.[0] ?? null)}
              disabled={sending}
              required
              className="max-w-full flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 file:mr-2.5 file:rounded file:border-0 file:bg-slate-100 file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-slate-700 disabled:opacity-60"
            />
            <select
              value={selectedDeviceId}
              onChange={(e) => setSelectedDeviceId(e.target.value)}
              disabled={devices.length === 0 || sending}
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700 focus:border-blue-500 focus:outline-none disabled:opacity-60"
            >
              {devices.length === 0 ? (
                <option value="">暂无在线设备</option>
              ) : (
                devices.map((device) => (
                  <option key={device.id} value={device.id}>
                    {formatDeviceRouteLabel(device)}
                  </option>
                ))
              )}
            </select>
            <select
              value={maxSpeedMbps}
              onChange={(e) => setMaxSpeedMbps(Number(e.target.value))}
              disabled={sending}
              title="发送端流量整形限速"
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs text-slate-700 focus:border-blue-500 focus:outline-none disabled:opacity-60"
            >
              <option value={0}>不限速</option>
              <option value={5}>限速 5 MB/s</option>
              <option value={20}>限速 20 MB/s</option>
              <option value={50}>限速 50 MB/s</option>
            </select>
            <button
              type="submit"
              disabled={devices.length === 0 || !sendFile || sending}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              <Send className="h-3.5 w-3.5" />
              {sending ? "传输中…" : "直连发送"}
            </button>
          </form>
          {p2pSnapshot && (sending || p2pSnapshot.phase === "completed" || p2pSnapshot.phase === "error") && (
            <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-800">
                  <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[11px] font-semibold text-blue-800">
                    {p2pSnapshot.mode === "direct" ? "LAN 直连 P2P" : "零落盘内存流"}
                  </span>
                  <span className="truncate max-w-[200px]">{p2pSnapshot.name}</span>
                </span>
                <span className="text-[11px] text-slate-500 tabular-nums">
                  {formatSpeed(p2pSnapshot.speedBps)}
                  {p2pSnapshot.etaSeconds !== null && sending
                    ? ` · 剩余 ${p2pSnapshot.etaSeconds}s`
                    : ""}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                <div
                  className={`h-full rounded-full transition-all duration-150 ${
                    p2pSnapshot.phase === "error"
                      ? "bg-red-500"
                      : p2pSnapshot.phase === "completed"
                        ? "bg-emerald-600"
                        : "bg-blue-600"
                  }`}
                  style={{
                    width: `${
                      p2pSnapshot.totalBytes > 0
                        ? Math.min(
                            100,
                            Math.round((p2pSnapshot.ackedBytes / p2pSnapshot.totalBytes) * 100)
                          )
                        : 0
                    }%`,
                  }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 tabular-nums">
                <span>
                  已确认 {formatFileBytes(p2pSnapshot.ackedBytes)} /{" "}
                  {formatFileBytes(p2pSnapshot.totalBytes)} · 流控在途{" "}
                  {formatFileBytes(p2pSnapshot.inFlightBytes)} /{" "}
                  {formatFileBytes(p2pSnapshot.windowBytes)}
                </span>
                {sending && (
                  <div className="flex items-center gap-1.5">
                    {p2pSnapshot.localPaused ? (
                      <button
                        type="button"
                        onClick={() => p2pHandleRef.current?.resume()}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                      >
                        <Play className="h-3 w-3" />
                        继续
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => p2pHandleRef.current?.pause()}
                        className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                      >
                        <Pause className="h-3 w-3" />
                        暂停
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => p2pHandleRef.current?.cancel()}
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
          {sendStatus && <p className="mt-2.5 text-xs text-blue-700">{sendStatus}</p>}
        </section>
      </div>

      {/* Received Files Section */}
      <section className="rounded-xl border border-slate-200 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-100 pb-4">
          <div>
            <h1 className="text-xl font-semibold text-slate-900">
              已接收文件（<span className="tabular-nums">{files.length}</span>）
            </h1>
            <p className="mt-1 text-xs text-slate-500">
              支持查看原图、复制图片到剪贴板、复制直链与 Markdown 图片链接。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜索文件名…"
                className="w-44 rounded-lg border border-slate-200 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-800 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1">
              {(
                [
                  { id: "all", label: "全部" },
                  { id: "images", label: "图片" },
                  { id: "other", label: "文件" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setFilter(item.id)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    filter === item.id
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => void refreshAll()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              刷新
            </button>
          </div>
        </div>

        {filteredFiles.length === 0 ? (
          <div className="mt-6 rounded-xl border border-dashed border-slate-200 bg-slate-50 px-6 py-12 text-center">
            <ImageIcon className="mx-auto h-8 w-8 text-slate-400" />
            <p className="mt-3 text-sm font-medium text-slate-700">
              {files.length === 0 ? "尚未收到文件" : "没有匹配筛选条件的文件"}
            </p>
            <p className="mt-1 text-xs text-slate-500">
              在“拍摄上传”页拍照或上传文件后，文件会立即出现在此处。
            </p>
          </div>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2">
            {filteredFiles.map((file) => {
              const url = fileUrl(file.name)
              const isImage = file.contentType.startsWith("image/")
              const copiedThis = copiedKey?.startsWith(`${file.name}:`)
              return (
                <article
                  key={file.name}
                  className="flex gap-4 rounded-xl border border-slate-200 bg-white p-4"
                >
                  {isImage && (
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer"
                      className="h-24 w-32 shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-slate-100"
                    >
                      <img
                        src={url}
                        alt={file.name}
                        className="h-full w-full object-cover"
                        referrerPolicy="no-referrer"
                      />
                    </a>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="break-all text-sm font-medium text-slate-900">{file.name}</p>
                    <p className="mt-1 text-xs text-slate-500 tabular-nums">
                      {formatFileBytes(file.bytes)} · {new Date(file.modifiedAt).toLocaleString()}
                    </p>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
                      >
                        {isImage ? (
                          <ExternalLink className="h-3 w-3" />
                        ) : (
                          <Download className="h-3 w-3" />
                        )}
                        {isImage ? "查看原图" : "下载文件"}
                      </a>
                      {isImage && (
                        <button
                          type="button"
                          onClick={() => void handleCopyImage(file.name)}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
                        >
                          <Copy className="h-3 w-3" />
                          复制图片
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleCopyText(file.name, false)}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
                      >
                        复制链接
                      </button>
                      {isImage && (
                        <button
                          type="button"
                          onClick={() => void handleCopyText(file.name, true)}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 whitespace-nowrap shrink-0"
                        >
                          复制 Markdown
                        </button>
                      )}
                    </div>
                    {copiedThis && (
                      <p className="mt-2 text-xs font-medium text-emerald-700">已复制到剪贴板</p>
                    )}
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}

export interface TransferProgress {
  loaded: number
  total: number
  percent: number | null
}

export interface SafeJsonResult<T> {
  ok: boolean
  status: number
  data: T | null
  rawText: string
  errorText: string | null
}

export function parseJsonSafely<T>(rawText: string, status: number): {
  data: T | null
  errorText: string | null
} {
  const trimmed = rawText.trim()
  if (!trimmed) {
    return {
      data: null,
      errorText: status >= 200 && status < 300 ? null : `HTTP ${status}（空响应）`,
    }
  }
  try {
    return { data: JSON.parse(trimmed) as T, errorText: null }
  } catch {
    const snippet = trimmed.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)
    return {
      data: null,
      errorText: snippet ? `HTTP ${status}：${snippet}` : `HTTP ${status}（非 JSON 响应）`,
    }
  }
}

export async function readJsonResponse<T>(res: Response): Promise<SafeJsonResult<T>> {
  const rawText = await res.text()
  const parsed = parseJsonSafely<T>(rawText, res.status)
  return {
    ok: res.ok,
    status: res.status,
    data: parsed.data,
    rawText,
    errorText: parsed.errorText,
  }
}

export function uploadFormWithProgress<T = { ok?: boolean; error?: string }>(
  url: string,
  formData: FormData,
  onProgress?: (progress: TransferProgress) => void
): Promise<SafeJsonResult<T>> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open("POST", url)

    xhr.upload.onprogress = (event) => {
      if (!onProgress) return
      const total = event.lengthComputable ? event.total : 0
      const percent =
        total > 0 ? Math.min(100, Math.round((event.loaded / total) * 100)) : null
      onProgress({ loaded: event.loaded, total, percent })
    }

    xhr.onload = () => {
      const rawText = xhr.responseText ?? ""
      const parsed = parseJsonSafely<T>(rawText, xhr.status)
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        data: parsed.data,
        rawText,
        errorText: parsed.errorText,
      })
    }

    xhr.onerror = () => {
      reject(new Error("网络连接失败或服务器中断连接"))
    }

    xhr.onabort = () => {
      reject(new Error("传输已取消"))
    }

    xhr.send(formData)
  })
}

const DEFAULT_CHUNK_SIZE = 5 * 1024 * 1024 // 5 MB
const CHUNK_CONCURRENCY = 3

function uploadRawChunk(
  url: string,
  chunk: Blob,
  onChunkProgress: (loaded: number) => void
): Promise<SafeJsonResult<{ ok?: boolean; error?: string }>> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open("POST", url)
    xhr.setRequestHeader("Content-Type", "application/octet-stream")

    xhr.upload.onprogress = (event) => {
      onChunkProgress(Math.min(chunk.size, event.loaded))
    }

    xhr.onload = () => {
      const rawText = xhr.responseText ?? ""
      const parsed = parseJsonSafely<{ ok?: boolean; error?: string }>(rawText, xhr.status)
      if (xhr.status >= 200 && xhr.status < 300) {
        onChunkProgress(chunk.size)
      }
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        data: parsed.data,
        rawText,
        errorText: parsed.errorText,
      })
    }

    xhr.onerror = () => reject(new Error("网络连接失败或服务器中断连接"))
    xhr.onabort = () => reject(new Error("传输已取消"))
    xhr.send(chunk)
  })
}

export async function uploadFileSmartWithProgress<T = { ok?: boolean; error?: string }>(options: {
  endpointPrefix: string
  file: File
  fieldName?: string
  deviceId?: string
  onProgress?: (progress: TransferProgress) => void
}): Promise<SafeJsonResult<T>> {
  const { endpointPrefix, file, fieldName = "file", deviceId, onProgress } = options

  if (file.size <= DEFAULT_CHUNK_SIZE) {
    const form = new FormData()
    form.append(fieldName, file, file.name)
    if (deviceId !== undefined) {
      form.append("deviceId", deviceId)
    }
    return uploadFormWithProgress<T>(endpointPrefix, form, onProgress)
  }

  let chunkSize = DEFAULT_CHUNK_SIZE
  const initialTotalChunks = Math.ceil(file.size / chunkSize)
  const initRes = await fetch(`${endpointPrefix}/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      deviceId,
      filename: file.name,
      mimeType: file.type || "application/octet-stream",
      totalBytes: file.size,
      totalChunks: initialTotalChunks,
    }),
  })
  const initParsed = await readJsonResponse<{
    ok?: boolean
    uploadId?: string
    chunkSize?: number
    error?: string
  }>(initRes)
  if (!initParsed.ok || !initParsed.data?.uploadId) {
    return {
      ok: false,
      status: initParsed.status,
      data: initParsed.data as T | null,
      rawText: initParsed.rawText,
      errorText: initParsed.data?.error || initParsed.errorText || `HTTP ${initParsed.status}`,
    }
  }

  const uploadId = initParsed.data.uploadId
  if (initParsed.data.chunkSize && initParsed.data.chunkSize > 0) {
    chunkSize = initParsed.data.chunkSize
  }
  const totalChunks = Math.ceil(file.size / chunkSize)
  const chunkLoaded = new Array<number>(totalChunks).fill(0)

  const reportOverall = () => {
    if (!onProgress) return
    const loaded = chunkLoaded.reduce((acc, v) => acc + v, 0)
    const percent = Math.min(100, Math.round((loaded / file.size) * 100))
    onProgress({ loaded, total: file.size, percent })
  }

  let nextIndex = 0
  let firstError: string | null = null

  const worker = async () => {
    while (true) {
      if (firstError) return
      const index = nextIndex++
      if (index >= totalChunks) return

      const start = index * chunkSize
      const end = Math.min(file.size, start + chunkSize)
      const slice = file.slice(start, end)
      const chunkUrl = `${endpointPrefix}/chunk/${encodeURIComponent(uploadId)}/${index}`

      let lastErr = ""
      let succeeded = false
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await uploadRawChunk(chunkUrl, slice, (loaded) => {
            chunkLoaded[index] = loaded
            reportOverall()
          })
          if (res.ok) {
            succeeded = true
            break
          }
          lastErr = res.data?.error || res.errorText || `分片 #${index} HTTP ${res.status}`
        } catch (err: unknown) {
          lastErr = err instanceof Error ? err.message : "网络错误"
        }
      }
      if (!succeeded) {
        firstError = lastErr || `分片 #${index} 上传失败`
        return
      }
    }
  }

  try {
    const workers = Array.from({ length: Math.min(CHUNK_CONCURRENCY, totalChunks) }, () => worker())
    await Promise.all(workers)
    if (firstError) {
      await fetch(`${endpointPrefix}/chunk/${encodeURIComponent(uploadId)}`, {
        method: "DELETE",
      }).catch(() => undefined)
      return {
        ok: false,
        status: 500,
        data: null,
        rawText: firstError,
        errorText: firstError,
      }
    }

    const completeRes = await fetch(`${endpointPrefix}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uploadId }),
    })
    return await readJsonResponse<T>(completeRes)
  } catch (err: unknown) {
    await fetch(`${endpointPrefix}/chunk/${encodeURIComponent(uploadId)}`, {
      method: "DELETE",
    }).catch(() => undefined)
    throw err
  }
}

export async function downloadBlobWithProgress(
  url: string,
  fallbackTotalBytes: number,
  onProgress?: (progress: TransferProgress) => void
): Promise<Blob> {
  const res = await fetch(url)
  if (!res.ok) {
    const errText = await res.text().catch(() => "")
    const parsed = parseJsonSafely<{ error?: string }>(errText, res.status)
    throw new Error(parsed.data?.error || parsed.errorText || `HTTP ${res.status}`)
  }

  const contentLength = Number(res.headers.get("Content-Length") || 0)
  const total = contentLength > 0 ? contentLength : Math.max(0, fallbackTotalBytes)

  if (!res.body) {
    const blob = await res.blob()
    onProgress?.({ loaded: blob.size, total: total || blob.size, percent: 100 })
    return blob
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let loaded = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(new Uint8Array(value))
      loaded += value.byteLength
      const effectiveTotal = total > 0 ? total : 0
      const percent =
        effectiveTotal > 0 ? Math.min(100, Math.round((loaded / effectiveTotal) * 100)) : null
      onProgress?.({ loaded, total: effectiveTotal, percent })
    }
  }

  const contentType = res.headers.get("Content-Type") || "application/octet-stream"
  return new Blob(chunks, { type: contentType })
}

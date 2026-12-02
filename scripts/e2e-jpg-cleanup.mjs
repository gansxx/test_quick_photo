import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const TSX_CLI = path.join(ROOT_DIR, "node_modules", "tsx", "dist", "cli.mjs")
const SERVER_TS = path.join(ROOT_DIR, "server.ts")

async function waitForReady(baseUrl, logsRef) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${baseUrl}/api/health`)
      if (res.ok) return
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`Server at ${baseUrl} did not become ready.\nLogs:\n${logsRef.text}`)
}

async function uploadJpg(baseUrl, label) {
  const form = new FormData()
  const blob = new Blob([Buffer.from(`fake-jpeg-${label}`)], { type: "image/jpeg" })
  form.append("photo", blob, `${label}.jpg`)
  const res = await fetch(`${baseUrl}/api/upload`, { method: "POST", body: form })
  assert.equal(res.status, 201, `Expected 201 from /api/upload, got ${res.status}`)
  return res.json()
}

async function uploadTxt(baseUrl, name) {
  const form = new FormData()
  const blob = new Blob([Buffer.from("hello quick-photo")], { type: "text/plain" })
  form.append("file", blob, name)
  const res = await fetch(`${baseUrl}/api/upload-file`, { method: "POST", body: form })
  assert.equal(res.status, 201, `Expected 201 from /api/upload-file, got ${res.status}`)
  return res.json()
}

async function runSuite({ mode, port }) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), `qp-e2e-${mode}-`))
  const baseUrl = `http://127.0.0.1:${port}`
  const args = mode === "prod" ? [TSX_CLI, SERVER_TS, "--prod"] : [TSX_CLI, SERVER_TS]
  const env = {
    ...process.env,
    QUICK_PHOTO_PORT: String(port),
    QUICK_PHOTO_DATA_DIR: dataDir,
    NODE_ENV: mode === "prod" ? "production" : "development",
  }

  const child = spawn(process.execPath, args, {
    cwd: ROOT_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const logsRef = { text: "" }
  child.stdout.on("data", (d) => (logsRef.text += d.toString()))
  child.stderr.on("data", (d) => (logsRef.text += d.toString()))

  try {
    await waitForReady(baseUrl, logsRef)

    // 1. Web page responds
    const htmlRes = await fetch(`${baseUrl}/`)
    assert.equal(htmlRes.status, 200, `[${mode}] GET / should return 200`)
    const html = await htmlRes.text()
    assert.match(html, /<div id="root"/i, `[${mode}] GET / should serve app HTML`)

    // 2. Initial server settings
    const s0 = await (await fetch(`${baseUrl}/api/settings`)).json()
    assert.equal(s0.ok, true)
    assert.equal(s0.settings.autoDeleteJpgEnabled, false)
    assert.equal(s0.settings.autoDeleteJpgMaxCount, 50)
    assert.equal(s0.settings.autoDeleteJpgMaxAgeHours, 24)

    // Disable clipboard copy during E2E test
    const sClip = await (
      await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ copyUploadedImageToClipboard: false }),
      })
    ).json()
    assert.equal(sClip.ok, true)
    assert.equal(sClip.settings.copyUploadedImageToClipboard, false)

    // 3. Upload 3 JPGs + 1 non-JPG
    const u1 = await uploadJpg(baseUrl, "p1")
    await new Promise((r) => setTimeout(r, 25))
    const u2 = await uploadJpg(baseUrl, "p2")
    await new Promise((r) => setTimeout(r, 25))
    const u3 = await uploadJpg(baseUrl, "p3")
    const uTxt = await uploadTxt(baseUrl, "note.txt")
    assert.ok(u1.filename.endsWith(".jpg"))
    assert.ok(u2.filename.endsWith(".jpg"))
    assert.ok(u3.filename.endsWith(".jpg"))
    assert.ok(uTxt.filename.endsWith("_note.txt"))

    const list1 = await (await fetch(`${baseUrl}/api/files`)).json()
    assert.equal(list1.files.length, 4, `[${mode}] Expected 4 files before cleanup`)

    // 4. Enable auto-delete maxCount=2 via POST /api/settings
    const sEnable = await (
      await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          autoDeleteJpgEnabled: true,
          autoDeleteJpgMaxCount: 2,
          autoDeleteJpgMaxAgeHours: 24,
        }),
      })
    ).json()
    assert.equal(sEnable.ok, true)
    assert.equal(sEnable.settings.autoDeleteJpgEnabled, true)
    assert.equal(sEnable.cleanup.deletedCount, 1)
    assert.equal(sEnable.cleanup.kept, 2)

    // 5. Uploading a 3rd JPG automatically triggers cleanup
    const u4 = await uploadJpg(baseUrl, "p4")
    assert.equal(u4.autoDeletedJpgCount, 1)
    const list2 = await (await fetch(`${baseUrl}/api/files`)).json()
    const jpgs2 = list2.files.filter((f) => f.name.endsWith(".jpg"))
    const txts2 = list2.files.filter((f) => f.name.endsWith("_note.txt"))
    assert.equal(jpgs2.length, 2, `[${mode}] Should keep at most 2 JPGs`)
    assert.equal(txts2.length, 1, `[${mode}] Non-JPG file must be preserved`)

    // 6. Age one JPG past maxAgeHours and call POST /api/files/cleanup-jpg
    const uploadsDir = path.join(dataDir, "uploads")
    const jpgOnDisk = (await readdir(uploadsDir)).filter((f) => f.endsWith(".jpg")).sort()
    assert.equal(jpgOnDisk.length, 2)
    const oldTime = new Date(Date.now() - 30 * 3_600_000)
    await utimes(path.join(uploadsDir, jpgOnDisk[0]), oldTime, oldTime)

    const cleanupRes = await fetch(`${baseUrl}/api/files/cleanup-jpg`, { method: "POST" })
    assert.equal(cleanupRes.status, 200)
    const cleanupText = await cleanupRes.text()
    assert.ok(cleanupText.trim().length > 0, `[${mode}] cleanup-jpg must return non-empty JSON`)
    const cleanupJson = JSON.parse(cleanupText)
    assert.equal(cleanupJson.ok, true)
    assert.equal(cleanupJson.deletedCount, 1)
    assert.equal(cleanupJson.kept, 1)
    assert.equal(cleanupJson.skipped, false)

    // 7. Devices & clipboard endpoints work cleanly under isolated QUICK_PHOTO_DATA_DIR
    const devicesRes = await fetch(`${baseUrl}/api/devices`)
    assert.equal(devicesRes.status, 200)
    const devicesJson = await devicesRes.json()
    assert.deepEqual(devicesJson, { devices: [] })

    const clipRes = await fetch(`${baseUrl}/api/clipboard`)
    assert.equal(clipRes.status, 200)
    const clipJson = await clipRes.json()
    assert.equal(clipJson.ok, true)
    assert.equal(clipJson.clipboard, null)
    assert.deepEqual(clipJson.history, [])

    // 8. Unknown /api/* route must return valid JSON 404 (never empty Vite body)
    const notFoundRes = await fetch(`${baseUrl}/api/nonexistent-endpoint`, { method: "POST" })
    assert.equal(notFoundRes.status, 404)
    const notFoundText = await notFoundRes.text()
    const notFoundJson = JSON.parse(notFoundText)
    assert.equal(notFoundJson.ok, false)

    console.log(`[E2E ${mode}] All checks passed!`)
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 400))
    await rm(dataDir, { recursive: true, force: true })
  }
}

async function main() {
  await runSuite({ mode: "dev", port: 3196 })
  await runSuite({ mode: "prod", port: 3197 })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

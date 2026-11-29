import { execFileSync } from "node:child_process"
import { appendFileSync, writeFileSync } from "node:fs"
import path from "node:path"

function parseArgs(argv) {
  const opts = {
    sha: "",
    repo: "",
    delaySec: 0,
    timeoutSec: 900,
    pollSec: 15,
    logFile: "",
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") opts.help = true
    else if (arg === "--sha") opts.sha = argv[++i] || ""
    else if (arg === "--repo") opts.repo = argv[++i] || ""
    else if (arg === "--delay") opts.delaySec = Math.max(0, Number(argv[++i] || 0))
    else if (arg === "--timeout") opts.timeoutSec = Math.max(30, Number(argv[++i] || 900))
    else if (arg === "--poll") opts.pollSec = Math.max(5, Number(argv[++i] || 15))
    else if (arg === "--log") opts.logFile = argv[++i] || ""
  }
  return opts
}

function resolveRepoSlug() {
  const remoteUrl = execFileSync("git", ["remote", "get-url", "origin"], {
    encoding: "utf8",
  }).trim()
  const match = remoteUrl.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i)
  if (!match) {
    throw new Error(`Unable to parse GitHub owner/repo from origin: ${remoteUrl}`)
  }
  return match[1]
}

function resolveHeadSha() {
  return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchJson(url) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "quick-photo-action-watcher",
  }
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(url, { headers })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`GitHub API ${res.status} for ${url}: ${body.slice(0, 200)}`)
  }
  return res.json()
}

function makeLogger(logFile) {
  if (logFile) {
    writeFileSync(logFile, "", "utf8")
  }
  return (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`
    console.log(line)
    if (logFile) {
      appendFileSync(logFile, `${line}\n`, "utf8")
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(
      "Usage: node scripts/watch-github-action.mjs [--sha <commit>] [--repo <owner/repo>] [--delay <sec>] [--timeout <sec>] [--poll <sec>] [--log <file>]"
    )
    return
  }

  const repo = opts.repo || resolveRepoSlug()
  const sha = opts.sha || resolveHeadSha()
  const log = makeLogger(opts.logFile ? path.resolve(opts.logFile) : "")

  log(`Watching GitHub Actions for ${repo} @ ${sha}`)
  if (opts.delaySec > 0) {
    log(`Waiting ${opts.delaySec}s before initial poll...`)
    await sleep(opts.delaySec * 1000)
  }

  const deadline = Date.now() + opts.timeoutSec * 1000
  let targetRun = null

  while (Date.now() < deadline) {
    try {
      const runsData = await fetchJson(
        `https://api.github.com/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=10`
      )
      const runs = runsData.workflow_runs || []
      if (runs.length > 0) {
        targetRun = runs[0]
        log(
          `Run #${targetRun.run_number} (${targetRun.name}): status=${targetRun.status}, conclusion=${targetRun.conclusion ?? "pending"} | ${targetRun.html_url}`
        )
        if (targetRun.status === "completed") {
          break
        }
      } else {
        log(`No workflow run found yet for ${sha.slice(0, 8)}...`)
      }
    } catch (err) {
      log(`Poll warning: ${err instanceof Error ? err.message : String(err)}`)
    }
    await sleep(opts.pollSec * 1000)
  }

  if (!targetRun) {
    log("Timed out waiting for GitHub Actions run to appear.")
    process.exitCode = 1
    return
  }

  if (targetRun.status !== "completed") {
    log(`Timed out waiting for run #${targetRun.run_number} to complete (last status=${targetRun.status}).`)
    process.exitCode = 1
    return
  }

  try {
    const jobsData = await fetchJson(
      `https://api.github.com/repos/${repo}/actions/runs/${targetRun.id}/jobs`
    )
    for (const job of jobsData.jobs || []) {
      log(`Job "${job.name}": ${job.status} / ${job.conclusion}`)
      for (const step of job.steps || []) {
        if (step.conclusion && step.conclusion !== "success" && step.conclusion !== "skipped") {
          log(`  Failed step #${step.number} "${step.name}": ${step.conclusion}`)
        }
      }
    }
  } catch (err) {
    log(`Could not fetch job details: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (targetRun.conclusion === "success") {
    log(`SUCCESS: GitHub Actions run #${targetRun.run_number} passed (${targetRun.html_url})`)
  } else {
    log(`FAILURE: GitHub Actions run #${targetRun.run_number} ended with "${targetRun.conclusion}" (${targetRun.html_url})`)
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

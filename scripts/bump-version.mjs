import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, appendFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export function parseSemver(raw) {
  const clean = String(raw || "").trim().replace(/^v/i, "")
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

export function formatSemver(parts) {
  return `${parts[0]}.${parts[1]}.${parts[2]}`
}

export function computeNextRelease(options) {
  const pkgParts = parseSemver(options.packageVersion)
  if (!pkgParts) {
    throw new Error(`Invalid package.json version: ${options.packageVersion}`)
  }

  let baseParts = pkgParts
  for (const tag of options.tags || []) {
    const tagParts = parseSemver(tag)
    if (tagParts && compareSemver(tagParts, baseParts) > 0) {
      baseParts = tagParts
    }
  }

  const nextParts = [baseParts[0], baseParts[1], baseParts[2] + 1]
  const nextVersion = formatSemver(nextParts)
  const nextTag = `v${nextVersion}`
  const baseBuild = Math.max(
    Number(options.gradleVersionCode || 0),
    Number(options.appUpdateBuild || 0),
    1
  )
  const nextBuildCode = baseBuild + 1

  return {
    baseVersion: formatSemver(baseParts),
    nextVersion,
    nextTag,
    nextBuildCode,
  }
}

function getGitTags(rootDir) {
  try {
    const out = execFileSync("git", ["tag", "-l", "v*"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function readRepoState(rootDir) {
  const pkgPath = path.join(rootDir, "package.json")
  const gradlePath = path.join(rootDir, "app", "build.gradle.kts")
  const appUpdatePath = path.join(rootDir, "src", "lib", "appUpdate.ts")

  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  const gradleRaw = readFileSync(gradlePath, "utf8")
  const appUpdateRaw = readFileSync(appUpdatePath, "utf8")

  const gradleCodeMatch = gradleRaw.match(/versionCode\s*=\s*(\d+)/)
  const gradleNameMatch = gradleRaw.match(/versionName\s*=\s*"([^"]+)"/)
  const appBuildMatch = appUpdateRaw.match(/export const APP_BUILD\s*=\s*(\d+)/)
  const appVerMatch = appUpdateRaw.match(/export const APP_VERSION\s*=\s*"([^"]+)"/)

  if (!gradleCodeMatch || !gradleNameMatch) {
    throw new Error("Could not find versionCode/versionName in app/build.gradle.kts")
  }
  if (!appBuildMatch || !appVerMatch) {
    throw new Error("Could not find APP_VERSION/APP_BUILD in src/lib/appUpdate.ts")
  }

  return {
    pkgPath,
    gradlePath,
    appUpdatePath,
    pkg,
    gradleRaw,
    appUpdateRaw,
    gradleVersionCode: Number(gradleCodeMatch[1]),
    gradleVersionName: gradleNameMatch[1],
    appUpdateBuild: Number(appBuildMatch[1]),
    appUpdateVersion: appVerMatch[1],
  }
}

function applyReleaseVersion(rootDir, plan) {
  const state = readRepoState(rootDir)

  state.pkg.version = plan.nextVersion
  writeFileSync(state.pkgPath, `${JSON.stringify(state.pkg, null, 2)}\n`, "utf8")

  const nextGradle = state.gradleRaw
    .replace(/versionCode\s*=\s*\d+/, `versionCode = ${plan.nextBuildCode}`)
    .replace(/versionName\s*=\s*"[^"]+"/, `versionName = "${plan.nextVersion}"`)
  writeFileSync(state.gradlePath, nextGradle, "utf8")

  const nextAppUpdate = state.appUpdateRaw
    .replace(/export const APP_VERSION\s*=\s*"[^"]+"/, `export const APP_VERSION = "${plan.nextVersion}"`)
    .replace(/export const APP_BUILD\s*=\s*\d+/, `export const APP_BUILD = ${plan.nextBuildCode}`)
  writeFileSync(state.appUpdatePath, nextAppUpdate, "utf8")
}

function runSelfTest() {
  const r1 = computeNextRelease({
    packageVersion: "1.2.5",
    tags: [],
    gradleVersionCode: 7,
    appUpdateBuild: 7,
  })
  if (r1.nextVersion !== "1.2.6" || r1.nextTag !== "v1.2.6" || r1.nextBuildCode !== 8) {
    throw new Error(`Unexpected r1: ${JSON.stringify(r1)}`)
  }
  const r2 = computeNextRelease({
    packageVersion: "1.2.5",
    tags: ["v1.2.5", "v1.2.9", "v1.2.10", "invalid"],
    gradleVersionCode: 10,
    appUpdateBuild: 12,
  })
  if (r2.nextVersion !== "1.2.11" || r2.nextTag !== "v1.2.11" || r2.nextBuildCode !== 13) {
    throw new Error(`Unexpected r2: ${JSON.stringify(r2)}`)
  }
  console.log("bump-version self-test passed")
}

function main() {
  const args = process.argv.slice(2)
  if (args.includes("--test")) {
    runSelfTest()
    return
  }

  const apply = args.includes("--apply")
  const dryRun = args.includes("--dry-run") || !apply
  const ghOutIdx = args.indexOf("--github-output")
  const githubOutputPath = ghOutIdx >= 0 ? args[ghOutIdx + 1] : undefined

  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  const state = readRepoState(rootDir)
  const tags = getGitTags(rootDir)
  const plan = computeNextRelease({
    packageVersion: state.pkg.version,
    tags,
    gradleVersionCode: state.gradleVersionCode,
    appUpdateBuild: state.appUpdateBuild,
  })

  if (apply && !args.includes("--dry-run")) {
    applyReleaseVersion(rootDir, plan)
  }

  if (githubOutputPath) {
    appendFileSync(
      githubOutputPath,
      `version=${plan.nextVersion}\ntag=${plan.nextTag}\nbuild_code=${plan.nextBuildCode}\n`,
      "utf8"
    )
  }

  console.log(
    JSON.stringify(
      {
        mode: dryRun && !apply ? "dry-run" : "apply",
        previousPackageVersion: state.pkg.version,
        previousBuildCode: Math.max(state.gradleVersionCode, state.appUpdateBuild),
        ...plan,
      },
      null,
      2
    )
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

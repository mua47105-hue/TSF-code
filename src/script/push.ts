#!/usr/bin/env bun

// Builds the production Windows app and publishes it to GitLab, which is the update feed every
// installed FocusCode checks. Run it through push.bat at the repository root.
//
//   push.bat                  build and publish the next patch version
//   push.bat --version 2.3.0  publish a specific version
//   push.bat --no-build       publish the installer already in packages/desktop/dist
//   push.bat --dry-run        build and write latest.yml, upload nothing
//   push.bat --token <token>  GitLab token instead of GITLAB_TOKEN or .release-token

import { $ } from "bun"
import { exists, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

const src = path.resolve(import.meta.dir, "..")
const repo = path.dirname(src)
const desktop = path.join(src, "packages", "desktop")
const dist = path.join(desktop, "dist")
const installer = path.join(dist, "focuscode-desktop-win-x64.exe")
const blockmap = `${installer}.blockmap`
const feedFile = path.join(dist, "latest.yml")
const tokenFile = path.join(repo, ".release-token")

const gitlab = "https://gitlab.com"
const projectId = "89241932"
const api = `${gitlab}/api/v4/projects/${projectId}`
const project = "focuscoderr-group/focuscode"
const permalink = `${gitlab}/${project}/-/releases/permalink/latest/downloads`
const packageName = "focuscode-desktop"
const tokenUrl = `${gitlab}/${project}/-/settings/access_tokens`

// A proxy configured for the desktop app must not sit between this script and GitLab.
for (const key of [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "FOCUSCODE_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
])
  delete process.env[key]

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    version: { type: "string" },
    token: { type: "string" },
    "no-build": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  strict: true,
  allowPositionals: false,
})

if (values.help) {
  console.log(help())
  process.exit(0)
}

if (process.platform !== "win32") throw new Error("push.bat publishes the Windows x64 build and must run on Windows.")

const version = values.version ?? (await nextVersion())

if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
  throw new Error(`Invalid version "${version}". Use MAJOR.MINOR.PATCH, for example 2.2.6.`)

const requested = parseVersion(version)

if (!requested) throw new Error(`Invalid version "${version}".`)

const token =
  values.token ?? process.env.GITLAB_TOKEN ?? ((await exists(tokenFile)) ? (await Bun.file(tokenFile).text()).trim() : "")

if (!values["dry-run"] && !token) {
  console.error(missingToken())
  process.exit(1)
}

if (token && !values["dry-run"]) await requireToken(token)

if (!values["dry-run"]) {
  const latest = await latestReleaseVersion()
  if (latest && compareVersion(requested, latest) < 0)
    throw new Error(
      `Version ${version} is older than the latest release ${latest.major}.${latest.minor}.${latest.patch}. ` +
        "Pass a newer --version.",
    )
}

if (!values["no-build"]) {
  console.log(`\nBuilding FocusCode ${version}...`)
  await $`bun run --cwd packages/cli build --skip-install`
    .cwd(src)
    .env(shellEnv({ OPENCODE_CHANNEL: "latest", OPENCODE_VERSION: version, OPENCODE_TARGET: "windows-x64-baseline" }))
  await $`bun run --cwd packages/desktop build`
    .cwd(src)
    .env(shellEnv({ OPENCODE_CHANNEL: "prod", OPENCODE_VERSION: version }))
  await $`bunx electron-builder --win --x64 --publish never --config electron-builder.config.ts`
    .cwd(desktop)
    .env(shellEnv({ OPENCODE_CHANNEL: "prod", OPENCODE_VERSION: version }))
}

if (!(await exists(installer)))
  throw new Error(`Missing ${installer}. Run without --no-build so the installer is built first.`)

// Publishing an installer that reports another version makes the app install an older build and then
// see the feed's version again, updating forever. --no-build trusts whatever is in dist, so check it.
const built = parseVersion((await installerVersion(installer)).split(".").slice(0, 3).join("."))

if (!built || compareVersion(built, requested) !== 0)
  throw new Error(
    `${path.basename(installer)} reports version ${(await installerVersion(installer)) || "unknown"}, ` +
      `but ${version} is being published. Rebuild without --no-build, or pass the installer's version.`,
  )

const installerSize = (await stat(installer)).size
const installerSha = await sha512(installer)
const installerUrl = packageUrl(version, path.basename(installer))
const blockmapUrl = packageUrl(version, path.basename(blockmap))
const feedUrl = packageUrl(version, "latest.yml")

// Absolute, versioned package URLs keep a client that fetched an older feed from being handed a newer
// installer mid-download. The permalink only serves this file; the file itself never changes.
await Bun.write(feedFile, latestYml(version, installerUrl, installerSize, installerSha))

console.log(`\nInstaller  ${installer} (${formatBytes(installerSize)})`)
console.log(`Feed       ${feedFile}`)
console.log(`Versioned  ${installerUrl}`)

if (values["dry-run"]) {
  console.log(`\nDry run: nothing was uploaded. The feed is at ${feedFile}.`)
  process.exit(0)
}

await clearPackage(version)

const work = await mkdtemp(path.join(tmpdir(), "focuscode-push-"))

try {
  const curlConfig = path.join(work, "curl.conf")
  await Bun.write(
    curlConfig,
    [
      `header = "PRIVATE-TOKEN: ${token}"`,
      'noproxy = "*"',
      "fail-with-body",
      "show-error",
      "retry = 3",
      "retry-delay = 3",
      "connect-timeout = 30",
      "",
    ].join("\n"),
  )

  for (const file of [installer, blockmap, feedFile]) {
    const name = path.basename(file)
    console.log(`\nUploading ${name} (${formatBytes((await stat(file)).size)})...`)
    await $`curl.exe --config ${curlConfig} --progress-bar --upload-file ${file} --url ${packageUrl(version, name)}`
  }
} finally {
  await rm(work, { recursive: true, force: true })
}

const tag = `v${version}`
const existing = await apiResponse(token, `/releases/${encodeURIComponent(tag)}`, {}, true)

if (existing.ok) await apiResponse(token, `/releases/${encodeURIComponent(tag)}`, { method: "DELETE" })

await apiResponse(token, "/releases", {
  method: "POST",
  body: JSON.stringify({
    tag_name: tag,
    name: `FocusCode ${version}`,
    description: `FocusCode desktop ${version} for Windows x64.`,
    ref: "main",
    assets: {
      links: [
        {
          name: `FocusCode-${version}-win-x64.exe`,
          url: installerUrl,
          filepath: `/${path.basename(installer)}`,
          link_type: "package",
        },
        {
          name: "latest.yml",
          url: feedUrl,
          filepath: "/latest.yml",
          link_type: "other",
        },
        {
          name: "blockmap",
          url: blockmapUrl,
          filepath: `/${path.basename(blockmap)}`,
          link_type: "other",
        },
      ],
    },
  }),
})

console.log("\nVerifying the public update feed...")

const publicFeed = await fetchPublic(`${permalink}/latest.yml`)

if (!publicFeed.ok) throw new Error(`The public feed returned HTTP ${publicFeed.status}: ${await publicFeed.text()}`)

const publicText = await publicFeed.text()

if (!publicText.includes(`version: ${version}`) || !publicText.includes(installerSha))
  throw new Error(`The public feed does not serve version ${version}:\n${publicText}`)

const publicInstaller = await fetchPublic(installerUrl, { method: "HEAD" })

if (!publicInstaller.ok) throw new Error(`The public installer returned HTTP ${publicInstaller.status}.`)

const publicSize = Number(publicInstaller.headers.get("content-length"))

if (publicSize > 0 && publicSize !== installerSize)
  throw new Error(`The public installer is ${publicSize} bytes, expected ${installerSize}.`)

console.log(`
Published FocusCode ${version}
  Release    ${gitlab}/${project}/-/releases/${tag}
  Feed       ${permalink}/latest.yml
  Installer  ${installer}

Every FocusCode that already uses the new feed picks this up on its next start,
or within 10 minutes while it runs. The old portable build in build\\ ignores this
feed: run the installer above once to move it onto the self-updating install.`)

function help() {
  return `FocusCode release push

Builds the production Windows app, packages the NSIS installer and publishes it to
GitLab so every installed FocusCode updates itself.

Usage:
  push.bat                     build and publish the next patch version
  push.bat --version 2.3.0     publish a specific version
  push.bat --no-build          publish the existing installer without rebuilding
  push.bat --dry-run           build and write latest.yml, upload nothing
  push.bat --token <token>     GitLab token instead of GITLAB_TOKEN or .release-token

One-time setup:
  1. Create a project access token with the api scope:
       ${tokenUrl}
  2. Save it in ${tokenFile} (one line, nothing else).

The first install is manual: run packages\\desktop\\dist\\focuscode-desktop-win-x64.exe
once. After that, the installed app updates from GitLab automatically.`
}

function missingToken() {
  return `No GitLab token.

Create a project access token with the api scope:
  ${tokenUrl}

Save it in ${tokenFile} (one line), set GITLAB_TOKEN, or pass --token.`
}

async function requireToken(value: string) {
  const headers = { "PRIVATE-TOKEN": value }
  const user = await fetch(`${api}/user`, { headers })

  if (!user.ok) {
    console.error(`GitLab rejected the token (HTTP ${user.status}).\n\n${missingToken()}`)
    process.exit(1)
  }

  const self = await fetch(`${api}/personal_access_tokens/self`, { headers })

  if (!self.ok) return

  const body: unknown = await self.json()

  if (isRecord(body) && Array.isArray(body.scopes) && !body.scopes.includes("api")) {
    console.error(`The token has the scopes ${body.scopes.join(", ")}, but publishing needs api.\n\n${missingToken()}`)
    process.exit(1)
  }
}

async function nextVersion() {
  const local = [
    await packageVersion(path.join(src, "package.json")),
    await packageVersion(path.join(desktop, "package.json")),
  ]
  const tags = await releaseTags()
  const versions = [...local, ...tags].flatMap((value) => {
    const parsed = typeof value === "string" ? parseVersion(value) : undefined
    return parsed ? [parsed] : []
  })
  const latest = versions.reduce(
    (current, value) => (compareVersion(value, current) > 0 ? value : current),
    { major: 0, minor: 0, patch: 0 },
  )

  return `${latest.major}.${latest.minor}.${latest.patch + 1}`
}

async function packageVersion(file: string) {
  const body: unknown = await Bun.file(file).json()

  if (!isRecord(body) || typeof body.version !== "string") throw new Error(`No version in ${file}.`)

  return body.version
}

async function releaseTags() {
  const response = await fetch(`${api}/releases?per_page=100`, { headers: { "User-Agent": "FocusCode-push" } })

  if (!response.ok) throw new Error(`Could not list releases: HTTP ${response.status}.`)

  const body: unknown = await response.json()

  if (!Array.isArray(body)) return []

  return body.flatMap((item) => (isRecord(item) && typeof item.tag_name === "string" ? [item.tag_name] : []))
}

async function latestReleaseVersion() {
  const versions = (await releaseTags()).flatMap((tag) => {
    const version = parseVersion(tag)
    return version ? [version] : []
  })

  return versions.reduce<Version | undefined>(
    (latest, value) => (!latest || compareVersion(value, latest) > 0 ? value : latest),
    undefined,
  )
}

function parseVersion(value: string) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value.trim())

  if (!match) return undefined

  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

function compareVersion(left: Version, right: Version) {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function clearPackage(version: string) {
  const query = new URLSearchParams({
    package_type: "generic",
    package_name: packageName,
    package_version: version,
  })
  const body: unknown = await apiJson(token, `/packages?${query}`)

  if (!Array.isArray(body)) return

  for (const item of body) {
    if (!isRecord(item) || typeof item.id !== "number") continue
    await apiResponse(token, `/packages/${item.id}`, { method: "DELETE" })
  }
}

async function apiJson(token: string, route: string): Promise<unknown> {
  const response = await apiResponse(token, route)

  return response.status === 204 ? undefined : response.json()
}

async function apiResponse(token: string, route: string, init: RequestInit = {}, allowFailure = false) {
  const headers = new Headers(init.headers)
  headers.set("PRIVATE-TOKEN", token)
  if (init.body) headers.set("Content-Type", "application/json")

  const response = await fetch(`${api}${route}`, { ...init, headers })

  if (allowFailure || response.ok) return response

  throw new Error(`${init.method ?? "GET"} ${route} failed: HTTP ${response.status}\n${await response.text()}`)
}

function packageUrl(version: string, name: string) {
  return `${api}/packages/generic/${packageName}/${version}/${name}`
}

async function installerVersion(file: string) {
  const command = `(Get-Item -LiteralPath '${file.replaceAll("'", "''")}').VersionInfo.ProductVersion`

  return (await $`powershell.exe -NoProfile -NonInteractive -Command ${command}`.text()).trim()
}

// A brand-new release can take a moment to resolve through the permalink.
async function fetchPublic(url: string, init: RequestInit = {}) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { ...init, headers: { "User-Agent": "FocusCode-push", ...init.headers } })
    if (response.ok || attempt === 5) return response
    await Bun.sleep(2000)
  }
}

async function sha512(file: string) {
  const hash = new Bun.CryptoHasher("sha512")

  for await (const chunk of Bun.file(file).stream()) hash.update(chunk)

  return hash.digest("base64")
}

function latestYml(version: string, url: string, size: number, sha: string) {
  return (
    [
      `version: ${version}`,
      "files:",
      `  - url: ${quote(url)}`,
      `    sha512: ${quote(sha)}`,
      `    size: ${size}`,
      `path: ${quote(path.basename(installer))}`,
      `sha512: ${quote(sha)}`,
      `releaseDate: ${quote(new Date().toISOString())}`,
    ].join("\n") + "\n"
  )
}

function quote(value: string) {
  return JSON.stringify(value)
}

function shellEnv(extra: Record<string, string>) {
  return { ...process.env, ...extra }
}

function formatBytes(bytes: number) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

type Version = {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

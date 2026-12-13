import { createHash } from "node:crypto"
import { once } from "node:events"
import { createReadStream, createWriteStream, existsSync, readFileSync, readdirSync } from "node:fs"
import { chmod, copyFile, mkdir, mkdtemp, open, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { createGunzip, createInflateRaw } from "node:zlib"
import type { Config } from "../config"
import { engineInfo, findEngine, managedOpencodePath } from "../engine/opencode"
import { color, type Logger } from "../log"
import { displayPath } from "../paths"
import { fileExists, runProcess, which } from "../process"

export { managedOpencodePath }

const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org"
const GITHUB_LATEST_API = "https://api.github.com/repos/anomalyco/opencode/releases/latest"

export type EngineCommandInput = {
  config: Config
  log: Logger
  json: boolean
  action?: string
  force?: boolean
  signal?: AbortSignal
  proxy?: string | null
  positionals?: string[]
}

export type EngineInstallResult = {
  path: string
  version: string
  source: string
  alreadyInstalled: boolean
}

type CandidateSource = {
  label: string
  kind: "npm" | "github" | "direct"
  url: string
}

type FetchArchiveResult = {
  archivePath: string
  shasum?: string
  integrity?: string
}

function validateHttpUrl(raw: string, label: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`${label} is not a valid URL: ${raw}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http: or https: (got ${parsed.protocol})`)
  }
  return parsed.toString()
}

function npmRegistryBase(): string {
  const raw = process.env.FOCUSCODE_NPM_REGISTRY?.trim() || DEFAULT_NPM_REGISTRY
  return validateHttpUrl(raw, "FOCUSCODE_NPM_REGISTRY").replace(/\/+$/, "")
}

function normalizedPlatform(): "darwin" | "linux" | "windows" | null {
  if (process.platform === "darwin") return "darwin"
  if (process.platform === "linux") return "linux"
  if (process.platform === "win32") return "windows"
  return null
}

function normalizedArch(): "x64" | "arm64" | null {
  if (process.arch === "x64") return "x64"
  if (process.arch === "arm64") return "arm64"
  return null
}

async function detectAvx2(platform: "darwin" | "linux" | "windows", arch: "x64" | "arm64"): Promise<boolean> {
  if (arch !== "x64") return false
  if (platform === "linux") {
    try {
      const cpuinfo = readFileSync("/proc/cpuinfo", "utf8")
      return /(^|\s)avx2(\s|$)/i.test(cpuinfo)
    } catch {
      return false
    }
  }
  if (platform === "darwin") {
    try {
      const sysctl = which("sysctl") ?? (fileExists("/usr/sbin/sysctl") ? "/usr/sbin/sysctl" : null)
      if (!sysctl) return false
      const res = await runProcess([sysctl, "-n", "hw.optional.avx2_0"], { timeoutMs: 2_000 })
      return res.code === 0 && res.stdout.trim() === "1"
    } catch {
      return false
    }
  }
  return true
}

async function detectMusl(platform: "darwin" | "linux" | "windows"): Promise<boolean> {
  if (platform !== "linux") return false
  if (existsSync("/etc/alpine-release")) return true
  try {
    const libs = readdirSync("/lib")
    if (libs.some((name) => name.startsWith("ld-musl-"))) return true
  } catch {}
  try {
    const ldd = which("ldd")
    if (!ldd) return false
    const res = await runProcess([ldd, "--version"], { timeoutMs: 2_000 })
    return `${res.stdout}${res.stderr}`.toLowerCase().includes("musl")
  } catch {
    return false
  }
}

async function buildCandidateSources(): Promise<CandidateSource[]> {
  const overrideUrl = process.env.FOCUSCODE_ENGINE_URL?.trim()
  if (overrideUrl) {
    const validated = validateHttpUrl(overrideUrl, "FOCUSCODE_ENGINE_URL")
    return [{ label: validated, kind: "direct", url: validated }]
  }

  const platform = normalizedPlatform()
  const arch = normalizedArch()
  if (!platform || !arch) {
    throw new Error(`unsupported platform ${process.platform}-${process.arch} for opencode auto-install`)
  }

  const [avx2, musl] = await Promise.all([detectAvx2(platform, arch), detectMusl(platform)])
  const baseline = arch === "x64" && !avx2
  const suffixes: string[] = []

  if (platform === "linux") {
    if (musl) {
      if (arch === "x64") {
        suffixes.push(
          ...(baseline
            ? ["linux-x64-baseline-musl", "linux-x64-musl", "linux-x64-baseline", "linux-x64"]
            : ["linux-x64-musl", "linux-x64-baseline-musl", "linux-x64", "linux-x64-baseline"]),
        )
      } else {
        suffixes.push("linux-arm64-musl", "linux-arm64")
      }
    } else if (arch === "x64") {
      suffixes.push(
        ...(baseline
          ? ["linux-x64-baseline", "linux-x64", "linux-x64-baseline-musl", "linux-x64-musl"]
          : ["linux-x64", "linux-x64-baseline", "linux-x64-musl", "linux-x64-baseline-musl"]),
      )
    } else {
      suffixes.push("linux-arm64", "linux-arm64-musl")
    }
  } else if (platform === "darwin") {
    if (arch === "x64") {
      suffixes.push(...(baseline ? ["darwin-x64-baseline", "darwin-x64"] : ["darwin-x64", "darwin-x64-baseline"]))
    } else {
      suffixes.push("darwin-arm64")
    }
  } else {
    suffixes.push(arch === "x64" ? (baseline ? "windows-x64-baseline" : "windows-x64") : "windows-arm64")
  }

  const registry = npmRegistryBase()
  const sources: CandidateSource[] = []

  for (const suffix of suffixes) {
    const pkg = `@opencode/cli-${suffix}`
    sources.push({
      label: `npm:${pkg}`,
      kind: "npm",
      url: `${registry}/${pkg}/latest`,
    })
  }

  const ghExt = platform === "linux" ? "tar.gz" : "zip"
  for (const suffix of suffixes) {
    const asset = `opencode-${suffix}.${ghExt}`
    sources.push({
      label: `github:${asset}`,
      kind: "github",
      url: `https://github.com/anomalyco/opencode/releases/latest/download/${asset}`,
    })
  }

  for (const suffix of suffixes) {
    const pkg = `opencode-${suffix}`
    sources.push({
      label: `npm:${pkg}`,
      kind: "npm",
      url: `${registry}/${pkg}/latest`,
    })
  }

  return sources
}

async function fetchWithProxy(
  url: string,
  options: { proxy?: string | null; signal?: AbortSignal; timeoutMs?: number },
): Promise<Response> {
  const safeUrl = validateHttpUrl(url, "download URL")
  const timeoutSignal = options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined
  const signals = [options.signal, timeoutSignal].filter((item): item is AbortSignal => item !== undefined)
  const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals)

  const init: RequestInit & { proxy?: string } = {
    headers: { "User-Agent": "focuscode-cli", Accept: "*/*" },
    redirect: "follow",
    signal,
  }
  if (options.proxy) init.proxy = options.proxy

  const response = await fetch(safeUrl, init)
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${safeUrl}`)
  }
  return response
}

async function downloadToFile(
  url: string,
  destPath: string,
  options: { proxy?: string | null; signal?: AbortSignal; shasum?: string; integrity?: string },
): Promise<void> {
  const response = await fetchWithProxy(url, {
    proxy: options.proxy,
    signal: options.signal,
    timeoutMs: 180_000,
  })
  if (!response.body) {
    throw new Error(`empty response body from ${url}`)
  }

  const sha1 = options.shasum ? createHash("sha1") : null
  const sha512 = options.integrity?.startsWith("sha512-") ? createHash("sha512") : null
  const writer = createWriteStream(destPath)

  try {
    const reader = response.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      sha1?.update(buf)
      sha512?.update(buf)
      if (!writer.write(buf)) {
        await once(writer, "drain")
      }
    }
    writer.end()
    await once(writer, "finish")
  } catch (error) {
    writer.destroy()
    throw error
  }

  if (sha1 && options.shasum) {
    const actual = sha1.digest("hex")
    if (actual !== options.shasum.toLowerCase()) {
      throw new Error(`sha1 mismatch for ${url} (expected ${options.shasum}, got ${actual})`)
    }
  }
  if (sha512 && options.integrity) {
    const expected = options.integrity.slice("sha512-".length)
    const actual = sha512.digest("base64")
    if (actual !== expected) {
      throw new Error(`sha512 integrity mismatch for ${url}`)
    }
  }
}

function readTarString(buf: Buffer, start: number, end: number): string {
  const slice = buf.subarray(start, end)
  const nul = slice.indexOf(0)
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8")
}

function readTarOctal(buf: Buffer, start: number, end: number): number {
  const raw = readTarString(buf, start, end).trim()
  if (!raw) return 0
  const value = Number.parseInt(raw, 8)
  return Number.isFinite(value) && value >= 0 ? value : 0
}

function parsePaxHeaders(raw: string): { path?: string; size?: number } {
  const result: { path?: string; size?: number } = {}
  let offset = 0
  while (offset < raw.length) {
    const space = raw.indexOf(" ", offset)
    if (space <= offset) break
    const len = Number.parseInt(raw.slice(offset, space), 10)
    if (!Number.isFinite(len) || len <= 0) break
    const record = raw.slice(space + 1, offset + len)
    const eq = record.indexOf("=")
    if (eq > 0) {
      const key = record.slice(0, eq)
      const val = record.slice(eq + 1).replace(/\n$/, "")
      if (key === "path") result.path = val
      else if (key === "size") {
        const parsed = Number.parseInt(val, 10)
        if (Number.isFinite(parsed) && parsed >= 0) result.size = parsed
      }
    }
    offset += len
  }
  return result
}

function isSafeArchivePath(entryPath: string): boolean {
  if (!entryPath || entryPath.includes("\0") || entryPath.includes("\\") || entryPath.startsWith("/")) {
    return false
  }
  const trimmed = entryPath.replace(/^\.\//, "")
  if (!trimmed) return false
  const parts = trimmed.split("/")
  for (const part of parts) {
    if (!part || part === "." || part === "..") return false
  }
  return true
}

function isTargetBinaryEntry(entryPath: string, expectedNames: Set<string>): boolean {
  if (!isSafeArchivePath(entryPath)) return false
  const normalized = entryPath.replace(/^\.\//, "")
  const name = basename(normalized)
  if (!expectedNames.has(name)) return false
  // Match package/bin/opencode, bin/opencode, or top-level opencode.
  return normalized === name || normalized.endsWith(`/bin/${name}`) || normalized.startsWith("bin/")
}

async function extractBinaryFromTarGz(
  archivePath: string,
  outputPath: string,
  expectedNames: Set<string>,
): Promise<boolean> {
  const input = createReadStream(archivePath)
  const gunzip = createGunzip()
  input.on("error", (err) => gunzip.destroy(err))
  input.pipe(gunzip)

  let mode: "header" | "file" | "meta" | "skip" = "header"
  let remaining = 0
  let pad = 0
  let headerChunks: Buffer[] = []
  let headerBytes = 0
  let metaChunks: Buffer[] = []
  let metaType = ""
  let writer: ReturnType<typeof createWriteStream> | null = null
  let found = false
  let nextPath: string | null = null
  let nextSize: number | null = null

  const closeWriter = async () => {
    if (!writer) return
    const current = writer
    writer = null
    current.end()
    await once(current, "finish")
  }

  try {
    for await (const rawChunk of gunzip as AsyncIterable<Buffer>) {
      let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      let offset = 0

      while (offset < chunk.length) {
        if (mode === "header") {
          const need = 512 - headerBytes
          const take = Math.min(need, chunk.length - offset)
          headerChunks.push(chunk.subarray(offset, offset + take))
          headerBytes += take
          offset += take
          if (headerBytes < 512) continue

          const hdr = headerChunks.length === 1 ? headerChunks[0]! : Buffer.concat(headerChunks, 512)
          headerChunks = []
          headerBytes = 0

          if (hdr.every((byte) => byte === 0)) {
            if (found) {
              await closeWriter()
              return true
            }
            continue
          }

          const rawName = readTarString(hdr, 0, 100)
          const rawPrefix = readTarString(hdr, 345, 500)
          const typeflag = hdr[156] === 0 ? "0" : String.fromCharCode(hdr[156]!)
          const size = nextSize ?? readTarOctal(hdr, 124, 136)
          const fullName = nextPath ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName)
          nextPath = null
          nextSize = null
          pad = (512 - (size % 512)) % 512

          if ((typeflag === "x" || typeflag === "L") && size <= 65_536) {
            metaType = typeflag
            metaChunks = []
            if (size === 0) {
              mode = pad > 0 ? "skip" : "header"
              remaining = pad
            } else {
              mode = "meta"
              remaining = size
            }
          } else if ((typeflag === "0" || typeflag === "\0") && !found && isTargetBinaryEntry(fullName, expectedNames)) {
            if (size === 0) {
              await writeFile(outputPath, "")
              found = true
              mode = pad > 0 ? "skip" : "header"
              remaining = pad
            } else {
              writer = createWriteStream(outputPath, { mode: 0o755 })
              mode = "file"
              remaining = size
            }
          } else {
            const totalSkip = size + pad
            if (totalSkip > 0) {
              mode = "skip"
              remaining = totalSkip
            } else {
              mode = "header"
            }
          }
          continue
        }

        const take = Math.min(remaining, chunk.length - offset)
        const slice = chunk.subarray(offset, offset + take)
        offset += take
        remaining -= take

        if (mode === "file" && writer) {
          if (!writer.write(slice)) {
            await once(writer, "drain")
          }
          if (remaining === 0) {
            await closeWriter()
            found = true
            if (pad > 0) {
              mode = "skip"
              remaining = pad
              pad = 0
            } else {
              mode = "header"
            }
          }
        } else if (mode === "meta") {
          metaChunks.push(slice)
          if (remaining === 0) {
            const metaText = Buffer.concat(metaChunks).toString("utf8")
            metaChunks = []
            if (metaType === "L") {
              nextPath = metaText.replace(/\0+$/, "")
            } else if (metaType === "x") {
              const pax = parsePaxHeaders(metaText)
              if (pax.path) nextPath = pax.path
              if (pax.size !== undefined) nextSize = pax.size
            }
            if (pad > 0) {
              mode = "skip"
              remaining = pad
              pad = 0
            } else {
              mode = "header"
            }
          }
        } else if (mode === "skip") {
          if (remaining === 0) {
            mode = "header"
          }
        }
      }
    }
    await closeWriter()
    return found
  } finally {
    if (writer) {
      writer.destroy()
      writer = null
    }
    input.destroy()
    gunzip.destroy()
  }
}

type ZipTargetEntry = {
  method: number
  compressedSize: number
  localHeaderOffset: number
}

async function findSafeZipBinaryEntry(
  archivePath: string,
  expectedNames: Set<string>,
): Promise<ZipTargetEntry | null> {
  const info = await stat(archivePath)
  const fileSize = info.size
  if (fileSize < 22) throw new Error("zip archive is too small")

  const handle = await open(archivePath, "r")
  try {
    const tailLen = Math.min(fileSize, 65_557)
    const tailBuf = Buffer.alloc(tailLen)
    await handle.read(tailBuf, 0, tailLen, fileSize - tailLen)

    let eocdPos = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20)
        if (i + 22 + commentLen === tailLen) {
          eocdPos = i
          break
        }
      }
    }
    if (eocdPos === -1) throw new Error("zip end-of-central-directory record not found")

    const totalEntries = tailBuf.readUInt16LE(eocdPos + 10)
    const cdSize = tailBuf.readUInt32LE(eocdPos + 12)
    const cdOffset = tailBuf.readUInt32LE(eocdPos + 16)
    if (cdOffset + cdSize > fileSize || cdSize > 32 * 1024 * 1024) {
      throw new Error("zip central directory bounds are invalid")
    }

    const cd = Buffer.alloc(cdSize)
    await handle.read(cd, 0, cdSize, cdOffset)

    let pos = 0
    let match: ZipTargetEntry | null = null
    for (let idx = 0; idx < totalEntries && pos + 46 <= cd.length; idx++) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error("corrupt zip central directory header")
      }
      const versionMadeBy = cd.readUInt16LE(pos + 4)
      const method = cd.readUInt16LE(pos + 10)
      const compressedSize = cd.readUInt32LE(pos + 20)
      const nameLen = cd.readUInt16LE(pos + 28)
      const extraLen = cd.readUInt16LE(pos + 30)
      const commentLen = cd.readUInt16LE(pos + 32)
      const externalAttrs = cd.readUInt32LE(pos + 38)
      const localHeaderOffset = cd.readUInt32LE(pos + 42)
      const nameEnd = pos + 46 + nameLen
      if (nameEnd > cd.length) throw new Error("truncated zip entry filename")

      const entryName = cd.subarray(pos + 46, nameEnd).toString("utf8")
      pos = nameEnd + extraLen + commentLen

      const isDir = entryName.endsWith("/")
      if (!isDir && !isSafeArchivePath(entryName)) {
        throw new Error(`unsafe zip entry path rejected: ${entryName}`)
      }
      const unixHost = (versionMadeBy >>> 8) === 3 || (versionMadeBy >>> 8) === 19
      const unixMode = (externalAttrs >>> 16) & 0o170000
      const isSymlink = unixHost && unixMode === 0o120000
      if (isSymlink) continue

      if (!isDir && !match && isTargetBinaryEntry(entryName, expectedNames)) {
        match = { method, compressedSize, localHeaderOffset }
      }
    }
    return match
  } finally {
    await handle.close()
  }
}

async function extractBinaryFromZip(
  archivePath: string,
  outputPath: string,
  expectedNames: Set<string>,
  _signal?: AbortSignal,
): Promise<boolean> {
  const entry = await findSafeZipBinaryEntry(archivePath, expectedNames)
  if (!entry) return false
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`unsupported zip compression method ${entry.method}`)
  }

  const handle = await open(archivePath, "r")
  let dataOffset = 0
  try {
    const lfh = Buffer.alloc(30)
    const { bytesRead } = await handle.read(lfh, 0, 30, entry.localHeaderOffset)
    if (bytesRead < 30 || lfh.readUInt32LE(0) !== 0x04034b50) {
      throw new Error("corrupt zip local file header")
    }
    const nameLen = lfh.readUInt16LE(26)
    const extraLen = lfh.readUInt16LE(28)
    dataOffset = entry.localHeaderOffset + 30 + nameLen + extraLen
  } finally {
    await handle.close()
  }

  if (entry.compressedSize === 0) {
    await writeFile(outputPath, "")
    return true
  }

  const input = createReadStream(archivePath, {
    start: dataOffset,
    end: dataOffset + entry.compressedSize - 1,
  })
  const writer = createWriteStream(outputPath, { mode: 0o755 })
  const source: NodeJS.ReadableStream =
    entry.method === 8
      ? (() => {
          const inflate = createInflateRaw()
          input.on("error", (err) => inflate.destroy(err))
          return input.pipe(inflate)
        })()
      : input

  try {
    for await (const rawChunk of source as AsyncIterable<Buffer>) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      if (!writer.write(chunk)) {
        await once(writer, "drain")
      }
    }
    writer.end()
    await once(writer, "finish")
    return true
  } finally {
    input.destroy()
    if ("destroy" in source && typeof source.destroy === "function") source.destroy()
    writer.destroy()
  }
}

async function isGzipFile(path: string): Promise<boolean> {
  try {
    const handle = await import("node:fs/promises").then((fs) => fs.open(path, "r"))
    try {
      const buf = Buffer.alloc(4)
      const { bytesRead } = await handle.read(buf, 0, 4, 0)
      return bytesRead >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

async function isZipFile(path: string): Promise<boolean> {
  try {
    const handle = await import("node:fs/promises").then((fs) => fs.open(path, "r"))
    try {
      const buf = Buffer.alloc(4)
      const { bytesRead } = await handle.read(buf, 0, 4, 0)
      return bytesRead >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

async function resolveDownloadInfo(
  candidate: CandidateSource,
  options: { proxy?: string | null; signal?: AbortSignal },
): Promise<{ tarballUrl: string; shasum?: string; integrity?: string }> {
  if (candidate.kind !== "npm") {
    return { tarballUrl: candidate.url }
  }
  const res = await fetchWithProxy(candidate.url, {
    proxy: options.proxy,
    signal: options.signal,
    timeoutMs: 20_000,
  })
  const metadata = (await res.json()) as {
    dist?: { tarball?: string; shasum?: string; integrity?: string }
  }
  if (!metadata.dist?.tarball) {
    throw new Error(`npm metadata for ${candidate.label} did not include dist.tarball`)
  }
  return {
    tarballUrl: validateHttpUrl(metadata.dist.tarball, `${candidate.label} tarball`),
    shasum: metadata.dist.shasum,
    integrity: metadata.dist.integrity,
  }
}

async function verifyInstalledBinary(path: string, signal?: AbortSignal): Promise<string | null> {
  try {
    await chmod(path, 0o755)
    const res = await runProcess([path, "--version"], { timeoutMs: 10_000, signal })
    if (res.code !== 0) return null
    const version = res.stdout.trim().split(/\r?\n/)[0]?.replace(/^opencode\s*/i, "").trim()
    return version || "unknown"
  } catch {
    return null
  }
}

export async function installManagedEngine(options: {
  config?: Config
  log?: Logger
  force?: boolean
  signal?: AbortSignal
  proxy?: string | null
}): Promise<EngineInstallResult> {
  const target = managedOpencodePath()
  if (!options.force && fileExists(target)) {
    const existing = await verifyInstalledBinary(target, options.signal)
    if (existing) {
      return { path: target, version: existing, source: "existing", alreadyInstalled: true }
    }
  }

  const targetDir = dirname(target)
  await mkdir(targetDir, { recursive: true })

  const proxy = options.proxy !== undefined ? options.proxy : options.config?.proxy ?? null
  const candidates = await buildCandidateSources()
  const expectedNames = new Set([process.platform === "win32" ? "opencode.exe" : "opencode"])
  const stageDir = await mkdtemp(join(tmpdir(), "focuscode-engine-dl-"))
  const stagingBinary = join(targetDir, `.opencode.staging.${process.pid}.${Date.now()}`)
  const errors: string[] = []

  try {
    for (const candidate of candidates) {
      if (options.signal?.aborted) {
        throw new Error("installation aborted")
      }
      try {
        options.log?.step(`fetching ${candidate.label}`)
        const download: FetchArchiveResult = {
          archivePath: join(stageDir, "download.bin"),
        }
        const resolved = await resolveDownloadInfo(candidate, { proxy, signal: options.signal })
        download.shasum = resolved.shasum
        download.integrity = resolved.integrity

        await downloadToFile(resolved.tarballUrl, download.archivePath, {
          proxy,
          signal: options.signal,
          shasum: download.shasum,
          integrity: download.integrity,
        })

        let extracted = false
        if (await isGzipFile(download.archivePath)) {
          extracted = await extractBinaryFromTarGz(download.archivePath, stagingBinary, expectedNames)
        } else if (await isZipFile(download.archivePath)) {
          extracted = await extractBinaryFromZip(download.archivePath, stagingBinary, expectedNames, options.signal)
        } else {
          await copyFile(download.archivePath, stagingBinary)
          extracted = true
        }

        if (!extracted || !fileExists(stagingBinary)) {
          throw new Error(`opencode binary not found inside ${candidate.label}`)
        }

        const version = await verifyInstalledBinary(stagingBinary, options.signal)
        if (!version) {
          throw new Error(`downloaded binary from ${candidate.label} failed --version check`)
        }

        await rename(stagingBinary, target)
        await chmod(target, 0o755)
        return { path: target, version, source: candidate.label, alreadyInstalled: false }
      } catch (error) {
        await rm(stagingBinary, { force: true }).catch(() => undefined)
        const message = error instanceof Error ? error.message : String(error)
        errors.push(`${candidate.label}: ${message}`)
        options.log?.debug(`engine install candidate failed (${candidate.label}): ${message}`)
      }
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
    await rm(stagingBinary, { force: true }).catch(() => undefined)
  }

  throw new Error(
    `failed to install opencode (${errors.slice(0, 3).join("; ") || "no matching release found"}). ` +
      `Check network/proxy or check ${GITHUB_LATEST_API}.`,
  )
}

export async function commandEngine(input: EngineCommandInput): Promise<number> {
  const action = (input.action ?? input.positionals?.[0] ?? "status").trim().toLowerCase()

  if (action === "path") {
    const active = findEngine(input.config)
    const managed = managedOpencodePath()
    if (input.json) {
      console.log(
        JSON.stringify(
          {
            installed: active !== null,
            path: active,
            managedPath: managed,
          },
          null,
          2,
        ),
      )
      return active ? 0 : 1
    }
    if (!active) {
      input.log.error("opencode is not installed; run `focuscode engine install`")
      return 1
    }
    console.log(active)
    return 0
  }

  if (action === "status") {
    const activePath = findEngine(input.config)
    const managedPath = managedOpencodePath()
    const managedInstalled = fileExists(managedPath)
    const activeInfo = activePath ? await engineInfo(activePath) : null
    const managedVersion =
      managedInstalled && activePath === managedPath && activeInfo
        ? activeInfo.version
        : managedInstalled
          ? (await engineInfo(managedPath)).version
          : null

    if (input.json) {
      console.log(
        JSON.stringify(
          {
            installed: activePath !== null,
            engine: input.config.engine,
            platform: `${process.platform}-${process.arch}`,
            activePath,
            activeVersion: activeInfo?.version ?? null,
            managedPath,
            managedInstalled,
            managedVersion,
          },
          null,
          2,
        ),
      )
      return 0
    }

    const rows: [string, string][] = [
      ["status", activeInfo ? color.green(`installed (${activeInfo.version})`) : color.yellow("not installed")],
      ["mode", input.config.engine],
      ["platform", `${process.platform}-${process.arch}`],
      ["active", activePath ? displayPath(activePath) : "none"],
      [
        "managed",
        managedInstalled
          ? `${displayPath(managedPath)} (${managedVersion ?? "unknown"})`
          : `${displayPath(managedPath)} (not installed)`,
      ],
    ]
    for (const [label, value] of rows) {
      console.log(`${color.dim(label.padEnd(10))} ${value}`)
    }
    if (!activeInfo) {
      console.log(`\nRun ${color.cyan("focuscode engine install")} to install opencode automatically.`)
    }
    return 0
  }

  if (action === "install") {
    try {
      const result = await installManagedEngine({
        config: input.config,
        log: input.log,
        force: input.force,
        signal: input.signal,
        proxy: input.proxy,
      })
      if (input.json) {
        console.log(JSON.stringify({ ok: true, ...result }, null, 2))
      } else if (result.alreadyInstalled) {
        input.log.ok(
          `opencode ${result.version} is already installed at ${displayPath(result.path)} (pass --force to reinstall)`,
        )
      } else {
        input.log.ok(`installed opencode ${result.version} to ${displayPath(result.path)} (${result.source})`)
      }
      return 0
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (input.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
      else input.log.error(message)
      return 1
    }
  }

  const message = `unknown engine action "${action}" (expected status, install, or path)`
  if (input.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
  else input.log.error(message)
  return 1
}

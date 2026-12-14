import { spawn } from "node:child_process"
import { closeSync, openSync } from "node:fs"
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { createConnection, createServer, isIPv4, isIPv6 } from "node:net"
import { basename, join } from "node:path"
import type { Config } from "../config"
import { CancelledError } from "../errors"
import type { Logger } from "../log"
import { stateDir } from "../paths"
import { fileExists, runProcess, sleep, tail, which } from "../process"
import type { Trace } from "../upstream"
import type { RotationEngine } from "./reset"

const CANDIDATES = ["/usr/local/bin/tor", "/opt/homebrew/bin/tor", "/usr/bin/tor", "/opt/local/bin/tor"]
const MAX_TOR_LOG_BYTES = 1_048_576
const TAIL_READ_BYTES = 16_384
const NEWNYM_MIN_INTERVAL_MS = 10_500
const NEWNYM_SETTLE_MS = 1_200
const NYM_USER_RE = /^nym(\d+)$/

let globalNewNymGeneration = 0

export type TorMeta = {
  pid: number
  httpPort: number
  controlPort: number
  proxy: string
  dataDir: string
  cookiePath: string
  logPath: string
  startedAt: number
  isolated?: boolean
}

export function findTor(): string | null {
  const override = process.env.TOR_BINARY
  // An explicit override wins even when it does not resolve: that is how rotation is disabled.
  if (override !== undefined) return fileExists(override) ? override : null
  for (const path of CANDIDATES) if (fileExists(path)) return path
  return which("tor")
}

export function torInstallHint(): string {
  if (process.platform === "darwin") return "brew install tor"
  return "sudo apt install tor   # or: sudo dnf install tor / sudo pacman -S tor"
}

function pidPath(): string {
  return join(stateDir(), "tor.pid")
}

function metaPath(): string {
  return join(stateDir(), "tor.meta.json")
}

function logPath(): string {
  return join(stateDir(), "tor.log")
}

function proxyUrl(port: number, generation?: number): string {
  if (generation && generation > 0) {
    return `http://nym${generation}:x@127.0.0.1:${port}`
  }
  return `http://127.0.0.1:${port}`
}

export function parseNewNymGeneration(proxy: string | null | undefined): number {
  if (!proxy) return 0
  try {
    const url = new URL(proxy)
    if (url.password === "x") {
      const match = NYM_USER_RE.exec(url.username)
      if (match) return Number(match[1])
    }
  } catch {
    // ignore invalid proxy URLs
  }
  return 0
}

async function updateTorMetaProxy(pid: number, proxy: string): Promise<void> {
  try {
    const meta = await readTorMeta()
    if (!meta || meta.pid !== pid) return
    const next: TorMeta = { ...meta, proxy }
    await writeFile(metaPath(), JSON.stringify(next, null, 2) + "\n", "utf8")
  } catch {
    // Non-fatal: active in-memory instance and state.json already carry the updated proxy.
  }
}

async function readPid(path = pidPath()): Promise<number | null> {
  try {
    const pid = Number((await readFile(path, "utf8")).trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

export async function readTorMeta(): Promise<TorMeta | null> {
  try {
    const raw = await readFile(metaPath(), "utf8")
    const parsed = JSON.parse(raw) as Partial<TorMeta>
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.httpPort === "number" &&
      typeof parsed.controlPort === "number" &&
      typeof parsed.cookiePath === "string" &&
      typeof parsed.dataDir === "string"
    ) {
      return parsed as TorMeta
    }
    return null
  } catch {
    return null
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function isTorProcess(pid: number): Promise<boolean> {
  const result = await runProcess(["ps", "-p", String(pid), "-o", "comm=,args="], { timeoutMs: 3_000 }).catch(
    () => null,
  )
  if (result && result.code === 0) {
    const line = result.stdout.trim()
    if (!line) return false
    const comm = line.split(/\s+/)[0] ?? ""
    if (basename(comm).toLowerCase() === "tor") return true
    if (line.includes("--HTTPTunnelPort") && /(?:^|\s|\/)tor(?:\s|$)/i.test(line)) return true
    return false
  }
  try {
    const cmdline = (await readFile(`/proc/${pid}/cmdline`, "utf8")).replace(/\0+/g, " ").trim()
    const comm = cmdline.split(/\s+/)[0] ?? ""
    return basename(comm).toLowerCase() === "tor"
  } catch {
    return false
  }
}

export async function isPortFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.unref()
    server.once("error", () => resolve(false))
    server.listen(port, host, () => {
      server.close(() => resolve(true))
    })
  })
}

export async function findFreePort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once("error", reject)
    server.listen(0, host, () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close((err) => {
        if (err) reject(err)
        else if (port > 0) resolve(port)
        else reject(new Error("failed to allocate free port"))
      })
    })
  })
}

async function terminateTorPid(pid: number, log?: Logger): Promise<boolean> {
  if (!alive(pid)) return false
  if (!(await isTorProcess(pid))) {
    log?.debug(`ignoring stale tor pid ${pid} (process is not tor)`)
    return false
  }
  let stopped = false
  try {
    process.kill(-pid, "SIGTERM")
    stopped = true
  } catch {
    try {
      process.kill(pid, "SIGTERM")
      stopped = true
    } catch {
      // already gone
    }
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    if (!alive(pid)) break
    await sleep(250)
  }
  if (alive(pid)) {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // ignore
      }
    }
  }
  if (stopped) log?.debug(`stopped tor pid ${pid}`)
  return stopped
}

export async function stopTor(log?: Logger): Promise<boolean> {
  const pid = await readPid()
  if (!pid) {
    await rm(metaPath(), { force: true }).catch(() => undefined)
    return false
  }
  if (!alive(pid)) {
    await rm(pidPath(), { force: true }).catch(() => undefined)
    await rm(metaPath(), { force: true }).catch(() => undefined)
    return false
  }
  const stopped = await terminateTorPid(pid, log)
  await rm(pidPath(), { force: true }).catch(() => undefined)
  await rm(metaPath(), { force: true }).catch(() => undefined)
  return stopped
}

async function rotateLogIfNeeded(path = logPath()): Promise<void> {
  try {
    const info = await stat(path)
    if (info.size > MAX_TOR_LOG_BYTES) {
      await rename(path, `${path}.1`)
    }
  } catch {
    // missing or unreadable; openSync will create a fresh file
  }
}

async function readLogTail(lines = 12, path = logPath()): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(path, "r")
    const info = await handle.stat()
    if (info.size === 0) return ""
    const length = Math.min(info.size, TAIL_READ_BYTES)
    const offset = Math.max(0, info.size - length)
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buffer, 0, length, offset)
    return tail(buffer.subarray(0, bytesRead).toString("utf8"), lines)
  } catch {
    return ""
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export function normalizeRawIp(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed
  if (isIPv4(unbracketed) || isIPv6(unbracketed)) return unbracketed
  return null
}

export function formatExcludeExitNodes(ips: Iterable<string> | undefined): string[] {
  if (!ips) return []
  const valid: string[] = []
  const seen = new Set<string>()
  for (const raw of ips) {
    const normalized = normalizeRawIp(raw)
    if (!normalized) continue
    const formatted = isIPv6(normalized) ? `[${normalized}]` : normalized
    if (seen.has(formatted)) continue
    seen.add(formatted)
    valid.push(formatted)
    if (valid.length >= 64) break
  }
  return valid
}

/**
 * Sends Tor ControlPort commands using CookieAuthentication and returns one response block per command.
 */
export async function sendTorControl(
  controlPort: number,
  cookiePath: string,
  commands: string[],
  timeoutMs = 5_000,
): Promise<string[]> {
  const cookie = await readFile(cookiePath)
  const hex = cookie.toString("hex")
  const allCommands = [`AUTHENTICATE ${hex}`, ...commands, "QUIT"]

  return new Promise<string[]>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: controlPort })
    let buffer = ""
    let commandIndex = 0
    const replies: string[] = []
    let settled = false

    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(replies)
    }

    const timer = setTimeout(() => finish(new Error(`tor ControlPort timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()

    const sendNext = () => {
      if (commandIndex >= allCommands.length) {
        finish()
        return
      }
      socket.write(`${allCommands[commandIndex]}\r\n`)
    }

    socket.on("connect", () => {
      sendNext()
    })

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      while (true) {
        const idx = buffer.indexOf("\n")
        if (idx === -1) break
        const line = buffer.slice(0, idx).replace(/\r$/, "")
        buffer = buffer.slice(idx + 1)
        if (!line) continue

        // Final line of a Tor reply has format "<3-digit code> <message>" (space after code).
        const match = /^(\d{3})([ +-])(.*)$/.exec(line)
        if (!match) continue
        if (match[2] === " ") {
          const code = Number(match[1])
          const currentCmd = allCommands[commandIndex] ?? ""
          if (code >= 400) {
            finish(new Error(`tor control command "${currentCmd.split(" ")[0]}" failed: ${line}`))
            return
          }
          if (commandIndex > 0 && currentCmd !== "QUIT") {
            replies.push(line)
          }
          commandIndex++
          if (currentCmd === "QUIT" || commandIndex >= allCommands.length) {
            finish()
            return
          }
          sendNext()
        }
      }
    })

    socket.on("error", (error) => finish(error))
    socket.on("close", () => {
      if (!settled) finish()
    })
  })
}

export async function torNewNym(options: {
  controlPort: number
  cookiePath: string
  excludeIps?: string[]
  strictExclude?: boolean
  log?: Logger
  timeoutMs?: number
}): Promise<boolean> {
  const commands: string[] = []
  const excluded = formatExcludeExitNodes(options.excludeIps)
  if (excluded.length > 0) {
    commands.push(`SETCONF ExcludeExitNodes=${excluded.join(",")}`)
  }
  commands.push("SIGNAL NEWNYM")
  try {
    await sendTorControl(options.controlPort, options.cookiePath, commands, options.timeoutMs ?? 5_000)
    return true
  } catch (error) {
    if (excluded.length > 0) {
      if (options.strictExclude) {
        options.log?.warn(
          `tor ControlPort SETCONF ExcludeExitNodes failed (${(error as Error).message}); refusing unexcluded NEWNYM`,
        )
        return false
      }
      // Optional legacy fallback when strictExclude is false.
      try {
        await sendTorControl(options.controlPort, options.cookiePath, ["SIGNAL NEWNYM"], options.timeoutMs ?? 5_000)
        return true
      } catch (inner) {
        options.log?.debug(`tor ControlPort NEWNYM failed: ${(inner as Error).message}`)
        return false
      }
    }
    options.log?.debug(`tor ControlPort NEWNYM failed: ${(error as Error).message}`)
    return false
  }
}

export type TorStartOptions = {
  port: number
  log: Logger
  trace: (proxy: string | null) => Promise<Trace | null>
  timeoutMs?: number
  signal?: AbortSignal
  controlPort?: number
  excludeIps?: string[]
  isolate?: boolean
  forceRestart?: boolean
}

/**
 * Starts a private Tor instance with an HTTP tunnel port, ControlPort with cookie auth, and a fresh
 * data directory, then waits until the tunnel actually reaches the network. If the configured
 * `port` is already occupied by another running Tor or external process, safely falls back to an
 * isolated temp directory and ephemeral free ports instead of killing the sibling instance.
 */
export async function startTor(
  options: TorStartOptions,
): Promise<{ proxy: string; pid: number; trace: Trace; controlPort: number; dataDir: string; cookiePath: string; isolated: boolean }> {
  if (options.signal?.aborted) throw new CancelledError()
  const binary = findTor()
  if (!binary) throw new Error(`tor not found (${torInstallHint()})`)

  await mkdir(stateDir(), { recursive: true })

  let isolated = options.isolate === true
  if (!isolated) {
    const existingPid = await readPid()
    if (existingPid && alive(existingPid)) {
      if (options.forceRestart !== false) {
        await stopTor(options.log)
      } else {
        isolated = true
      }
    } else if (existingPid) {
      await rm(pidPath(), { force: true }).catch(() => undefined)
      await rm(metaPath(), { force: true }).catch(() => undefined)
    }
  }

  let httpPort = options.port
  if (!isolated) {
    const portFree = await isPortFree(httpPort)
    if (!portFree) {
      options.log.debug(`tor port ${httpPort} is already in use; starting isolated Tor instance on a free port`)
      isolated = true
    }
  }

  if (isolated) {
    httpPort = await findFreePort()
  }

  const controlPort = options.controlPort ?? (await findFreePort())
  const dataDir = isolated ? await mkdtemp(join(stateDir(), "tor-")) : join(stateDir(), "tor")
  if (!isolated) {
    await rm(dataDir, { recursive: true, force: true })
    await mkdir(dataDir, { recursive: true })
  }

  const cookiePath = join(dataDir, "control_auth_cookie")
  const instanceLogPath = isolated ? join(dataDir, "tor.log") : logPath()
  const instancePidPath = isolated ? join(dataDir, "tor.pid") : pidPath()
  if (!isolated) await rotateLogIfNeeded(instanceLogPath)

  const excluded = formatExcludeExitNodes(options.excludeIps)
  const torArgs = [
    "--HTTPTunnelPort",
    String(httpPort),
    "--SocksPort",
    "0",
    "--ControlPort",
    String(controlPort),
    "--CookieAuthentication",
    "1",
    "--CookieAuthFile",
    cookiePath,
    "--DataDirectory",
    dataDir,
    "--MaxCircuitDirtiness",
    "30",
    "--Log",
    "notice stdout",
  ]
  if (excluded.length > 0) {
    torArgs.push("--ExcludeExitNodes", excluded.join(","), "--StrictNodes", "0")
  }

  const proxy = proxyUrl(httpPort)
  const fd = openSync(instanceLogPath, "a")
  const child = spawn(binary, torArgs, { detached: true, stdio: ["ignore", fd, fd] })
  closeSync(fd)
  child.unref()

  const pid = child.pid
  if (!pid) throw new Error("tor did not start")
  await writeFile(instancePidPath, String(pid), "utf8")

  const meta: TorMeta = {
    pid,
    httpPort,
    controlPort,
    proxy,
    dataDir,
    cookiePath,
    logPath: instanceLogPath,
    startedAt: Date.now(),
    isolated,
  }
  if (!isolated) {
    await writeFile(metaPath(), JSON.stringify(meta, null, 2) + "\n", "utf8").catch(() => undefined)
  }

  options.log.step(
    `tor started (pid ${pid}, HTTP tunnel ${proxy}, control ${controlPort}${isolated ? ", isolated" : ""}); bootstrapping...`,
  )

  const stopStarted = async () => {
    await terminateTorPid(pid, options.log)
    await rm(instancePidPath, { force: true }).catch(() => undefined)
    if (isolated) {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
    } else {
      await rm(metaPath(), { force: true }).catch(() => undefined)
    }
  }

  const timeout = options.timeoutMs ?? 120_000
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      await stopStarted()
      throw new CancelledError()
    }
    if (!alive(pid)) {
      const detail = await readLogTail(12, instanceLogPath)
      await rm(instancePidPath, { force: true }).catch(() => undefined)
      if (!isolated) await rm(metaPath(), { force: true }).catch(() => undefined)
      if (isolated) await rm(dataDir, { recursive: true, force: true }).catch(() => undefined)
      throw new Error(`tor exited during bootstrap${detail ? `:\n${detail}` : ""}`)
    }
    const trace = await options.trace(proxy)
    if (options.signal?.aborted) {
      await stopStarted()
      throw new CancelledError()
    }
    if (trace?.ip) {
      options.log.ok(`tor tunnel is up: ${trace.ip}${trace.loc ? ` (${trace.loc})` : ""}`)
      return { proxy, pid, trace, controlPort, dataDir, cookiePath, isolated }
    }
    await sleep(1_500)
  }

  const detail = await readLogTail(12, instanceLogPath)
  await stopStarted()
  throw new Error(`tor did not deliver a tunnel within ${Math.round(timeout / 1000)}s${detail ? `:\n${detail}` : ""}`)
}

export class TorEngine implements RotationEngine {
  readonly name = "tor" as const
  private instance: {
    pid: number
    proxy: string
    httpPort: number
    controlPort: number
    cookiePath: string
    dataDir: string
    isolated: boolean
  } | null = null
  private lastNewNymAt = 0
  private nymGeneration = 0
  private excludedIps = new Set<string>()
  private lastTorIp: string | null = null
  private failedNewNymStreak = 0
  private newNymMinIntervalMs: number
  private newNymSettleMs: number

  constructor(
    private config: Config,
    private log: Logger,
    private trace: (proxy: string | null) => Promise<Trace | null>,
    initialExcludedIps?: Iterable<string>,
    options?: { newNymMinIntervalMs?: number; newNymSettleMs?: number },
  ) {
    this.newNymMinIntervalMs = options?.newNymMinIntervalMs ?? NEWNYM_MIN_INTERVAL_MS
    this.newNymSettleMs = options?.newNymSettleMs ?? NEWNYM_SETTLE_MS
    if (initialExcludedIps) {
      for (const ip of initialExcludedIps) {
        const normalized = normalizeRawIp(ip)
        if (normalized) this.excludedIps.add(normalized)
      }
    }
  }

  excludedIpsSnapshot(maxEntries = 64): string[] {
    const list = [...this.excludedIps]
    return list.length > maxEntries ? list.slice(-maxEntries) : list
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    const binary = findTor()
    if (!binary) return { ok: false, detail: `tor not found (${torInstallHint()})` }
    return { ok: true, detail: binary }
  }

  activeInfo(): { pid: number; proxy: string; dataDir: string; controlPort: number; isolated: boolean } | null {
    if (!this.instance) return null
    return {
      pid: this.instance.pid,
      proxy: this.instance.proxy,
      dataDir: this.instance.dataDir,
      controlPort: this.instance.controlPort,
      isolated: this.instance.isolated,
    }
  }

  private async resolveLiveControlInstance(): Promise<typeof this.instance> {
    if (this.instance && alive(this.instance.pid) && fileExists(this.instance.cookiePath)) {
      return this.instance
    }
    const meta = await readTorMeta()
    if (
      meta &&
      alive(meta.pid) &&
      (await isTorProcess(meta.pid)) &&
      fileExists(meta.cookiePath)
    ) {
      this.instance = {
        pid: meta.pid,
        proxy: meta.proxy,
        httpPort: meta.httpPort,
        controlPort: meta.controlPort,
        cookiePath: meta.cookiePath,
        dataDir: meta.dataDir,
        isolated: meta.isolated === true,
      }
      return this.instance
    }
    return null
  }

  private async tryNewNymRotation(
    inst: NonNullable<typeof this.instance>,
    context?: {
      beforeIp?: string
      beforeProxy?: string | null
      excludeIps?: Iterable<string>
      temporaryExcludeIps?: Iterable<string>
      signal?: AbortSignal
    },
  ): Promise<{ proxy: string; ip: string } | null> {
    const sinceLast = Date.now() - this.lastNewNymAt
    if (this.lastNewNymAt > 0 && sinceLast < this.newNymMinIntervalMs) {
      const waitMs = this.newNymMinIntervalMs - sinceLast
      this.log.debug(`waiting ${Math.ceil(waitMs / 1000)}s for Tor NEWNYM circuit cooldown`)
      const end = Date.now() + waitMs
      while (Date.now() < end) {
        if (context?.signal?.aborted) throw new CancelledError()
        await sleep(Math.min(500, end - Date.now()))
      }
    }

    const effectiveExcludes = new Set<string>(this.excludedIps)
    if (context?.temporaryExcludeIps) {
      for (const ip of context.temporaryExcludeIps) {
        const normalized = normalizeRawIp(ip)
        if (normalized) effectiveExcludes.add(normalized)
      }
    }

    this.log.step(`tor ControlPort SIGNAL NEWNYM on ${inst.proxy} (excluding ${effectiveExcludes.size} IP(s))`)
    const ok = await torNewNym({
      controlPort: inst.controlPort,
      cookiePath: inst.cookiePath,
      excludeIps: [...effectiveExcludes],
      strictExclude: true,
      log: this.log,
    })
    if (!ok) return null
    this.lastNewNymAt = Date.now()

    // Rotate proxy auth userinfo on every NEWNYM so Bun's fetch pool opens a fresh CONNECT socket
    // and Tor's HTTP tunnel (IsolateProxyAuth default) assigns a new circuit immediately.
    const bumpGeneration = (): string => {
      const nextGen =
        Math.max(
          globalNewNymGeneration,
          this.nymGeneration,
          parseNewNymGeneration(inst.proxy),
          parseNewNymGeneration(context?.beforeProxy),
        ) + 1
      globalNewNymGeneration = nextGen
      this.nymGeneration = nextGen
      const nextProxy = proxyUrl(inst.httpPort, nextGen)
      inst.proxy = nextProxy
      return nextProxy
    }

    let isolatedProxy = bumpGeneration()
    if (this.newNymSettleMs > 0) await sleep(this.newNymSettleMs)
    const deadline = Date.now() + 14_000
    while (Date.now() < deadline) {
      if (context?.signal?.aborted) throw new CancelledError()
      if (!alive(inst.pid)) return null
      const traced = await this.trace(isolatedProxy)
      if (traced?.ip) {
        const isBefore = context?.beforeIp && traced.ip === context.beforeIp
        const isExcluded = effectiveExcludes.has(traced.ip)
        if (!isBefore && !isExcluded) {
          if (!inst.isolated) {
            await updateTorMetaProxy(inst.pid, isolatedProxy)
          }
          this.log.ok(`tor NEWNYM switched exit: ${traced.ip}${traced.loc ? ` (${traced.loc})` : ""}`)
          return { proxy: isolatedProxy, ip: traced.ip }
        }
        // Avoid pinning a rejected exit in Bun's pooled CONNECT tunnel on subsequent trace polls.
        isolatedProxy = bumpGeneration()
      }
      await sleep(this.newNymSettleMs > 0 ? this.newNymSettleMs : 50)
    }
    return null
  }

  async rotate(context?: {
    beforeIp?: string
    beforeProxy?: string | null
    excludeIps?: Iterable<string>
    temporaryExcludeIps?: Iterable<string>
    log?: Logger
    signal?: AbortSignal
  }): Promise<{ proxy: string | null; ip?: string }> {
    if (this.lastTorIp) {
      const normalized = normalizeRawIp(this.lastTorIp)
      if (normalized) this.excludedIps.add(normalized)
    }
    if (context?.excludeIps) {
      for (const ip of context.excludeIps) {
        const normalized = normalizeRawIp(ip)
        if (normalized) this.excludedIps.add(normalized)
      }
    }
    // Keep persistent exclusions bounded to the 64 most recent IPs.
    if (this.excludedIps.size > 64) {
      const trimmed = [...this.excludedIps].slice(-64)
      this.excludedIps = new Set(trimmed)
    }

    const startExcludes = new Set<string>(this.excludedIps)
    if (context?.temporaryExcludeIps) {
      for (const ip of context.temporaryExcludeIps) {
        const normalized = normalizeRawIp(ip)
        if (normalized) startExcludes.add(normalized)
      }
    }

    const live = await this.resolveLiveControlInstance()
    if (live && this.failedNewNymStreak < 2) {
      const switched = await this.tryNewNymRotation(live, context)
      if (switched) {
        this.failedNewNymStreak = 0
        this.lastTorIp = switched.ip
        return switched
      }
      this.failedNewNymStreak++
      this.log.warn("tor NEWNYM did not yield a fresh exit; restarting Tor with a clean data directory")
      await this.stopOwnedInstance()
    } else if (live) {
      await this.stopOwnedInstance()
    }

    const started = await startTor({
      port: this.config.tor.httpPort,
      log: this.log,
      trace: this.trace,
      signal: context?.signal,
      excludeIps: [...startExcludes],
      forceRestart: true,
    })
    this.failedNewNymStreak = 0
    this.lastNewNymAt = Date.now()
    this.lastTorIp = started.trace.ip
    this.instance = {
      pid: started.pid,
      proxy: started.proxy,
      httpPort: new URL(started.proxy).port ? Number(new URL(started.proxy).port) : this.config.tor.httpPort,
      controlPort: started.controlPort,
      cookiePath: started.cookiePath,
      dataDir: started.dataDir,
      isolated: started.isolated,
    }
    return { proxy: started.proxy, ip: started.trace.ip }
  }

  private async stopOwnedInstance(): Promise<void> {
    const inst = this.instance
    this.instance = null
    if (!inst) {
      await stopTor(this.log)
      return
    }
    if (inst.isolated) {
      await terminateTorPid(inst.pid, this.log)
      await rm(inst.dataDir, { recursive: true, force: true }).catch(() => undefined)
      return
    }
    await stopTor(this.log)
  }

  async cleanup(reason?: "retry" | "abort" | "done"): Promise<void> {
    if (reason === "retry" && this.instance && alive(this.instance.pid)) {
      // Keep the ControlPort Tor daemon running across retries so the next attempt can run NEWNYM.
      return
    }
    await this.stopOwnedInstance()
  }
}

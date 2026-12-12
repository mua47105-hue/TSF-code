import { spawn } from "node:child_process"
import { closeSync, openSync } from "node:fs"
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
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

function logPath(): string {
  return join(stateDir(), "tor.log")
}

function proxyUrl(port: number): string {
  return `http://127.0.0.1:${port}`
}

async function readPid(): Promise<number | null> {
  try {
    const pid = Number((await readFile(pidPath(), "utf8")).trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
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

export async function stopTor(log?: Logger): Promise<boolean> {
  const pid = await readPid()
  if (!pid) return false
  if (!alive(pid)) {
    await rm(pidPath(), { force: true })
    return false
  }
  if (!(await isTorProcess(pid))) {
    log?.debug(`ignoring stale tor.pid ${pid} (process is not tor)`)
    await rm(pidPath(), { force: true })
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
  await rm(pidPath(), { force: true })
  if (stopped) log?.debug(`stopped tor pid ${pid}`)
  return stopped
}

async function rotateLogIfNeeded(): Promise<void> {
  const path = logPath()
  try {
    const info = await stat(path)
    if (info.size > MAX_TOR_LOG_BYTES) {
      await rename(path, `${path}.1`)
    }
  } catch {
    // missing or unreadable; openSync will create a fresh file
  }
}

async function readLogTail(lines = 12): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    const path = logPath()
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

export type TorStartOptions = {
  port: number
  log: Logger
  trace: (proxy: string | null) => Promise<Trace | null>
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * Starts a private Tor instance with an HTTP tunnel port and a fresh data directory, then waits
 * until the tunnel actually reaches the network. A fresh data directory forces a new exit
 * identity; the app's windows script restarts tor for the same reason.
 */
export async function startTor(options: TorStartOptions): Promise<{ proxy: string; pid: number; trace: Trace }> {
  if (options.signal?.aborted) throw new CancelledError()
  const binary = findTor()
  if (!binary) throw new Error(`tor not found (${torInstallHint()})`)

  await stopTor(options.log)
  const dataDir = join(stateDir(), "tor")
  await rm(dataDir, { recursive: true, force: true })
  await mkdir(dataDir, { recursive: true })
  await mkdir(stateDir(), { recursive: true })
  await rotateLogIfNeeded()

  const proxy = proxyUrl(options.port)
  const fd = openSync(logPath(), "a")
  const child = spawn(
    binary,
    [
      "--HTTPTunnelPort",
      String(options.port),
      "--SocksPort",
      "0",
      "--DataDirectory",
      dataDir,
      "--MaxCircuitDirtiness",
      "30",
      "--Log",
      "notice stdout",
    ],
    { detached: true, stdio: ["ignore", fd, fd] },
  )
  closeSync(fd)
  child.unref()

  const pid = child.pid
  if (!pid) throw new Error("tor did not start")
  await writeFile(pidPath(), String(pid), "utf8")
  options.log.step(`tor started (pid ${pid}, HTTP tunnel ${proxy}); bootstrapping...`)

  const timeout = options.timeoutMs ?? 120_000
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      await stopTor(options.log)
      throw new CancelledError()
    }
    if (!alive(pid)) {
      const detail = await readLogTail()
      await rm(pidPath(), { force: true })
      throw new Error(`tor exited during bootstrap${detail ? `:\n${detail}` : ""}`)
    }
    const trace = await options.trace(proxy)
    if (options.signal?.aborted) {
      await stopTor(options.log)
      throw new CancelledError()
    }
    if (trace?.ip) {
      options.log.ok(`tor tunnel is up: ${trace.ip}${trace.loc ? ` (${trace.loc})` : ""}`)
      return { proxy, pid, trace }
    }
    await sleep(1_500)
  }

  const detail = await readLogTail()
  await stopTor(options.log)
  throw new Error(`tor did not deliver a tunnel within ${Math.round(timeout / 1000)}s${detail ? `:\n${detail}` : ""}`)
}

export class TorEngine implements RotationEngine {
  readonly name = "tor" as const

  constructor(
    private config: Config,
    private log: Logger,
    private trace: (proxy: string | null) => Promise<Trace | null>,
  ) {}

  async available(): Promise<{ ok: boolean; detail: string }> {
    const binary = findTor()
    if (!binary) return { ok: false, detail: `tor not found (${torInstallHint()})` }
    return { ok: true, detail: binary }
  }

  async rotate(context?: { beforeIp?: string; log?: Logger; signal?: AbortSignal }): Promise<{ proxy: string | null; ip?: string }> {
    const started = await startTor({
      port: this.config.tor.httpPort,
      log: this.log,
      trace: this.trace,
      signal: context?.signal,
    })
    return { proxy: started.proxy, ip: started.trace.ip }
  }

  async cleanup(): Promise<void> {
    await stopTor(this.log)
  }
}

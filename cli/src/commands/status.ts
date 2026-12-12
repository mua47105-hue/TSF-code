import { readFile } from "node:fs/promises"
import { platform, release, arch } from "node:os"
import { join } from "node:path"
import { redactProxy } from "../client"
import type { Config } from "../config"
import type { Logger } from "../log"
import { configPath, dataDir, displayPath, logPath, stateDir, statePath } from "../paths"
import { formatWindow, type State } from "../state"
import { findWarpCli, isWarpCoolingDown, warpStatus } from "../egress/warp"
import { findTor } from "../egress/tor"
import { proxyHealthKey } from "../egress/pool"
import { isFocuscodeDaemonProcess } from "../proxy"
import { listSessions } from "../agent/session"
import { engineEnabled, engineInfo, findEngine, stripEngineModelPrefix } from "../engine/opencode"
import { VERSION } from "../version"

type DaemonStatus = {
  running: boolean
  pid: number | null
  host?: string
  port?: number
  startedAt?: number
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function readDaemonStatus(name: "proxy" | "gateway"): Promise<DaemonStatus> {
  const dir = stateDir()
  let pid: number | null = null
  let host: string | undefined
  let port: number | undefined
  let startedAt: number | undefined

  try {
    const raw = await readFile(join(dir, `${name}.json`), "utf8")
    const parsed = JSON.parse(raw) as { pid?: number; host?: string; port?: number; startedAt?: number }
    if (typeof parsed.pid === "number") pid = parsed.pid
    if (typeof parsed.host === "string") host = parsed.host
    if (typeof parsed.port === "number") port = parsed.port
    if (typeof parsed.startedAt === "number") startedAt = parsed.startedAt
  } catch {
    // Fall back to plain PID file if present.
  }

  if (pid === null) {
    try {
      const rawPid = Number((await readFile(join(dir, `${name}.pid`), "utf8")).trim())
      if (Number.isInteger(rawPid) && rawPid > 0) pid = rawPid
    } catch {
      // Not running.
    }
  }

  const running = pid !== null && pidAlive(pid) && (await isFocuscodeDaemonProcess(pid, name))
  return {
    running,
    pid: running ? pid : null,
    ...(running && host ? { host } : {}),
    ...(running && port ? { port } : {}),
    ...(running && startedAt ? { startedAt } : {}),
  }
}

export async function commandStatus(input: {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
}): Promise<number> {
  const [sessions, warpCli, proxyDaemon, gatewayDaemon] = await Promise.all([
    listSessions(),
    Promise.resolve(findWarpCli()),
    readDaemonStatus("proxy"),
    readDaemonStatus("gateway"),
  ])
  const warp = warpCli ? await warpStatus() : { cli: null, connected: false, detail: "not installed" }
  const warpCooldown = isWarpCoolingDown(input.state)
  const tor = findTor()
  const usingEngine = engineEnabled(input.config)
  const enginePath = usingEngine ? findEngine(input.config) : null
  const engine = enginePath ? await engineInfo(enginePath) : null
  const safeProxy = redactProxy(input.proxy)

  const now = Date.now()
  const poolEntries = (input.config.proxyPool ?? []).map((entry) => {
    const key = proxyHealthKey(entry)
    const health = input.state.egressHealth?.[key]
    const cooldownMs =
      health?.cooldownUntil && Number.isFinite(Date.parse(health.cooldownUntil))
        ? Math.max(0, Date.parse(health.cooldownUntil) - now)
        : 0
    return {
      proxy: redactProxy(entry) ?? entry,
      coolingDown: cooldownMs > 0,
      cooldownUntil: cooldownMs > 0 ? health?.cooldownUntil ?? null : null,
      failures: health?.failures ?? 0,
      ip: health?.ip ?? null,
    }
  })

  const payload = {
    version: VERSION,
    platform: `${platform()} ${release()} ${arch()}`,
    paths: {
      config: configPath(),
      state: statePath(),
      data: dataDir(),
      log: logPath(),
    },
    engine: usingEngine
      ? engine
        ? { transport: "opencode", path: engine.path, version: engine.version }
        : { transport: "opencode", path: null, version: null, installed: false }
      : { transport: "http" },
    proxy: safeProxy,
    proxyPool: poolEntries,
    proxyServer: {
      configured: input.config.proxyServer,
      active: proxyDaemon,
    },
    gatewayServer: {
      configured: { host: input.config.gateway.host, port: input.config.gateway.port },
      active: gatewayDaemon,
    },
    egress: input.state.egress ? { ...input.state.egress, proxy: redactProxy(input.state.egress.proxy) } : null,
    quota: input.state.quota,
    resetAt: input.state.resetAt,
    failedResetAt: input.state.failedResetAt,
    verifiedAt: input.state.verifiedAt,
    warpCooldownUntil: warpCooldown.cooling ? warpCooldown.until : null,
    warpCooldownRemainingMs: warpCooldown.remainingMs,
    model: stripEngineModelPrefix(input.config.model ?? input.config.models[0] ?? "big-pickle"),
    models: input.config.models,
    autoReset: input.config.autoReset,
    maxRotations: input.config.maxRotations,
    continuous: input.config.continuous,
    egressTools: {
      warp: {
        cli: warp.cli,
        connected: warp.connected,
        detail: warp.detail,
        coolingDown: warpCooldown.cooling,
        cooldownUntil: warpCooldown.cooling ? warpCooldown.until : null,
      },
      tor: { binary: tor },
    },
    sessions: sessions.length,
    torProcess: input.state.tor ? { ...input.state.tor, proxy: redactProxy(input.state.tor.proxy) } : null,
  }

  if (input.json) {
    console.log(JSON.stringify(payload, null, 2))
    return 0
  }

  console.log(`focuscode       ${VERSION}`)
  console.log(`platform        ${payload.platform}`)
  console.log(`model           ${payload.model}`)
  console.log(
    `engine          ${
      usingEngine ? (engine ? `opencode ${engine.version} · ${engine.path}` : "opencode (not installed)") : "http (gateway direct)"
    }`,
  )
  console.log(
    `auto-reset      ${input.config.autoReset ? "on" : "off"} (maxRotations=${input.config.maxRotations}, continuous=${input.config.continuous ? "on" : "off"})`,
  )
  console.log(`proxy           ${safeProxy ?? "none (direct)"}`)
  if (poolEntries.length > 0) {
    const cooling = poolEntries.filter((entry) => entry.coolingDown).length
    console.log(`proxy pool      ${poolEntries.length} configured (${poolEntries.length - cooling} healthy, ${cooling} cooling)`)
  } else {
    console.log("proxy pool      none")
  }
  console.log(
    `proxy server    ${
      proxyDaemon.running
        ? `running on http://${proxyDaemon.host ?? input.config.proxyServer.host}:${proxyDaemon.port ?? input.config.proxyServer.port} (pid ${proxyDaemon.pid})`
        : `stopped (configured ${input.config.proxyServer.host}:${input.config.proxyServer.port})`
    }`,
  )
  if (gatewayDaemon.running) {
    console.log(
      `gateway         running on http://${gatewayDaemon.host ?? input.config.gateway.host}:${gatewayDaemon.port ?? input.config.gateway.port} (pid ${gatewayDaemon.pid})`,
    )
  }
  if (input.state.egress)
    console.log(
      `egress          ${input.state.egress.ip}${input.state.egress.loc ? ` (${input.state.egress.loc}${input.state.egress.colo ? `/${input.state.egress.colo}` : ""})` : ""} · ${input.state.egress.kind}`,
    )
  if (input.state.quota)
    console.log(
      `last quota      ${input.state.quota.state} (HTTP ${input.state.quota.status}) · ${timeAgo(input.state.quota.checkedAt)}`,
    )
  if (input.state.resetAt) console.log(`free window     ${formatWindow(input.state.resetAt)}`)
  if (input.state.failedResetAt) console.log(`last reset      failed ${timeAgo(input.state.failedResetAt)}`)
  const warpSuffix = warpCooldown.cooling
    ? ` (cooling down ${Math.ceil(warpCooldown.remainingMs / 60_000)}m)`
    : warp.connected
      ? " (connected)"
      : ""
  console.log(`warp            ${warp.cli ? `${warp.cli}${warpSuffix}` : "not installed"}`)
  console.log(`tor             ${tor ?? "not installed"}`)
  console.log(`sessions        ${sessions.length}`)
  console.log(`config          ${displayPath(configPath())}`)
  console.log(`state           ${displayPath(statePath())}`)
  return 0
}

function timeAgo(at: number): string {
  const delta = Math.max(0, Date.now() - at)
  if (delta < 60_000) return `${Math.round(delta / 1000)}s ago`
  if (delta < 3_600_000) return `${Math.round(delta / 60_000)}m ago`
  return `${Math.round(delta / 3_600_000)}h ago`
}

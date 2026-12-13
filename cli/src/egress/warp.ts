import type { Config } from "../config"
import type { Logger } from "../log"
import { fileExists, runProcess, which, tail } from "../process"
import { loadState, updateState, type State } from "../state"
import type { RotationEngine } from "./reset"

const MAC_CANDIDATES = [
  "/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli",
  "/usr/local/bin/warp-cli",
  "/opt/homebrew/bin/warp-cli",
]
const LINUX_CANDIDATES = ["/usr/bin/warp-cli", "/usr/local/bin/warp-cli", "/snap/bin/warp-cli"]

const WARP_BACKOFF_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000]

export function findWarpCli(): string | null {
  const override = process.env.WARP_CLI
  // An explicit override wins even when it does not resolve: that is how rotation is disabled.
  if (override !== undefined) return fileExists(override) ? override : null
  const candidates = process.platform === "darwin" ? MAC_CANDIDATES : LINUX_CANDIDATES
  for (const path of candidates) if (fileExists(path)) return path
  return which("warp-cli")
}

type WarpSettings = {
  operationMode?: string
  proxyPort?: number
}

export async function warpSettings(cli: string): Promise<WarpSettings> {
  const result = await runProcess([cli, "--accept-tos", "--no-ansi", "-j", "settings"], { timeoutMs: 20_000 })
  if (result.code !== 0) throw new Error(`warp-cli settings failed: ${tail(result.stderr || result.stdout)}`)
  const parsed = JSON.parse(result.stdout) as { settings?: Record<string, unknown> } & Record<string, unknown>
  const settings = (parsed.settings ?? parsed) as Record<string, unknown>
  return {
    operationMode: typeof settings.operation_mode === "string" ? settings.operation_mode : undefined,
    proxyPort: typeof settings.proxy_port === "number" ? settings.proxy_port : undefined,
  }
}

export async function warpManaged(cli: string): Promise<boolean> {
  const result = await runProcess([cli, "--accept-tos", "--no-ansi", "-j", "registration", "show"], {
    timeoutMs: 20_000,
  })
  if (result.code !== 0) return false
  try {
    const parsed = JSON.parse(result.stdout) as { managed?: boolean }
    return parsed.managed === true
  } catch {
    return false
  }
}

async function hasWarpRegistration(cli: string): Promise<boolean> {
  const result = await runProcess([cli, "--accept-tos", "--no-ansi", "-j", "registration", "show"], {
    timeoutMs: 15_000,
  }).catch(() => null)
  if (!result || result.code !== 0) return false
  const out = result.stdout.trim()
  if (!out) return false
  try {
    const parsed = JSON.parse(out) as Record<string, unknown>
    return Boolean(
      typeof parsed.id === "string" ||
        typeof parsed.device_id === "string" ||
        typeof parsed.public_key === "string" ||
        (typeof parsed.account === "object" && parsed.account !== null),
    )
  } catch {
    return !/missing|no registration|not registered/i.test(out)
  }
}

async function warp(args: string[], timeoutMs: number): Promise<string> {
  const cli = findWarpCli()
  if (!cli) throw new Error("warp-cli not found")
  const result = await runProcess([cli, "--accept-tos", "--no-ansi", ...args], { timeoutMs })
  if (result.timedOut) throw new Error(`warp-cli ${args.join(" ")} timed out after ${timeoutMs / 1000}s`)
  if (result.code !== 0)
    throw new Error(`warp-cli ${args.join(" ")} failed: ${tail(result.stderr || result.stdout)}`)
  return result.stdout
}

export function isWarpRateLimited(message: string): boolean {
  return /rate[- ]?limit|too many requests|429|quota|try again later|temporarily unavailable|registration refused|api error/i.test(
    message,
  )
}

export function warpCooldownMs(failures: number): number {
  const idx = Math.max(0, Math.min(WARP_BACKOFF_MS.length - 1, Math.trunc(failures) - 1))
  return WARP_BACKOFF_MS[idx]
}

export function isWarpCoolingDown(
  state: Pick<State, "warpCooldownUntil">,
  now = Date.now(),
): { cooling: boolean; until: string | null; remainingMs: number } {
  const until = state.warpCooldownUntil ?? null
  if (!until) return { cooling: false, until: null, remainingMs: 0 }
  const untilMs = Date.parse(until)
  if (!Number.isFinite(untilMs) || untilMs <= now) {
    return { cooling: false, until: null, remainingMs: 0 }
  }
  return { cooling: true, until, remainingMs: untilMs - now }
}

export async function recordWarpCooldown(): Promise<{ until: string; failures: number; cooldownMs: number }> {
  let failures = 1
  let cooldownMs = WARP_BACKOFF_MS[0]
  let until = new Date(Date.now() + cooldownMs).toISOString()

  await updateState((state) => {
    failures = (state.warpConsecutiveFailures ?? 0) + 1
    cooldownMs = warpCooldownMs(failures)
    until = new Date(Date.now() + cooldownMs).toISOString()
    state.warpConsecutiveFailures = failures
    state.warpCooldownUntil = until
  })

  return { until, failures, cooldownMs }
}

export async function clearWarpCooldown(): Promise<void> {
  await updateState((state) => {
    state.warpCooldownUntil = null
    state.warpConsecutiveFailures = 0
  })
}

function formatDurationShort(ms: number): string {
  const secs = Math.max(1, Math.ceil(ms / 1000))
  if (secs < 60) return `${secs}s`
  const mins = Math.ceil(secs / 60)
  return `${mins}m`
}

async function ensureWarpProxyMode(
  cli: string,
  preferredPort: number,
  log: Logger,
  allowTunnelFallback = false,
): Promise<{ mode: string; proxy: string | null }> {
  const settings = await warpSettings(cli).catch(() => ({}) as WarpSettings)
  let mode = settings.operationMode?.trim().toLowerCase()
  let port = settings.proxyPort ?? preferredPort

  // Always prefer local proxy mode on macOS & Linux so rotation does not disrupt system routes.
  if (mode !== "proxy") {
    log.step(`WARP is in ${settings.operationMode ?? "unknown"} mode; switching to local proxy mode on port ${preferredPort}`)
    let switched = false
    try {
      await warp(["mode", "proxy"], 30_000)
      switched = true
      try {
        await warp(["proxy", "port", String(preferredPort)], 30_000)
      } catch {
        // Older clients keep default port 40000; read it back instead of failing.
      }
    } catch (error) {
      log.debug(`WARP mode proxy switch failed: ${(error as Error).message}`)
    }
    if (switched) {
      const refreshed = await warpSettings(cli).catch(() => ({}) as WarpSettings)
      mode = refreshed.operationMode?.trim().toLowerCase() ?? "proxy"
      port = refreshed.proxyPort ?? preferredPort
    }
  } else if (port !== preferredPort) {
    try {
      await warp(["proxy", "port", String(preferredPort)], 20_000)
      const refreshed = await warpSettings(cli).catch(() => ({}) as WarpSettings)
      port = refreshed.proxyPort ?? port
    } catch {
      // Keep existing proxy port if changing it fails.
    }
  }

  if (mode !== "proxy") {
    if (!allowTunnelFallback) {
      throw new Error(
        `WARP proxy mode could not be configured (current mode: ${mode ?? "unknown"}); refusing system-wide VPN fallback`,
      )
    }
    log.warn(`WARP proxy mode unavailable (mode: ${mode ?? "unknown"}); falling back to system-wide VPN tunnel mode`)
    return { mode: mode ?? "unknown", proxy: null }
  }

  return { mode: "proxy", proxy: `http://127.0.0.1:${port}` }
}

export type WarpEngineOptions = {
  allowTunnelFallback?: boolean
}

function isExistingRegistrationError(message: string): boolean {
  return /already\s*(registered|exists)|registration\s+already|delete\s+(the\s+)?(current\s+)?registration/i.test(
    message,
  )
}

/**
 * Rotates WARP cleanly using proxy mode when possible, preferring non-destructive reconnect/key-rotation
 * before touching registrations, and recording exponential backoff (`2m -> 5m -> 15m`) on rate limits.
 */
export class WarpEngine implements RotationEngine {
  readonly name = "warp" as const
  private cli: string | null
  private triedExistingRegistration = false

  constructor(
    private config: Config,
    private log: Logger,
    private options: WarpEngineOptions = {},
  ) {
    this.cli = findWarpCli()
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    this.cli = findWarpCli()
    if (!this.cli) {
      return {
        ok: false,
        detail:
          process.platform === "darwin"
            ? "warp-cli not found (install Cloudflare WARP: brew install --cask cloudflare-warp)"
            : "warp-cli not found (install Cloudflare WARP: https://pkg.cloudflareclient.com)",
      }
    }
    const state = await loadState()
    const cooldown = isWarpCoolingDown(state)
    if (cooldown.cooling) {
      return {
        ok: false,
        detail: `WARP cooling down for ${formatDurationShort(cooldown.remainingMs)} (until ${cooldown.until})`,
      }
    }
    return { ok: true, detail: this.cli }
  }

  async rotate(context: {
    beforeIp?: string
    beforeProxy?: string | null
    allowTunnelFallback?: boolean
  }): Promise<{ proxy: string | null; ip?: string }> {
    const cli = this.cli ?? findWarpCli()
    if (!cli) throw new Error("warp-cli not found")
    this.cli = cli

    const state = await loadState()
    const cooldown = isWarpCoolingDown(state)
    if (cooldown.cooling) {
      throw new Error(`WARP is cooling down for ${formatDurationShort(cooldown.remainingMs)} after rate limiting`)
    }

    if (await warpManaged(cli)) {
      throw new Error("this WARP registration is managed by an organization and cannot be rotated")
    }

    const allowTunnelFallback =
      context.allowTunnelFallback ??
      this.options.allowTunnelFallback ??
      Boolean((this.config.warp as { allowTunnelFallback?: boolean }).allowTunnelFallback)
    const { proxy } = await ensureWarpProxyMode(cli, this.config.warp.proxyPort, this.log, allowTunnelFallback)
    const status = await warpStatus()
    const hadRegistration = await hasWarpRegistration(cli)

    // Non-destructive fast path: on the first attempt with an existing registration, try
    // connecting or rotating tunnel keys + reconnecting before deleting any registration.
    const wasUsingThisWarpProxy =
      (proxy && context.beforeProxy === proxy) || (!proxy && status.connected)
    if (!this.triedExistingRegistration && hadRegistration) {
      this.triedExistingRegistration = true
      try {
        if (status.connected || wasUsingThisWarpProxy) {
          this.log.step("rotating WARP tunnel keys non-destructively...")
          if (status.connected) await warp(["disconnect"], 45_000).catch(() => undefined)
          await warp(["tunnel", "rotate-keys"], 20_000).catch(() => undefined)
        } else {
          this.log.step("connecting existing WARP registration in proxy mode...")
        }
        await warp(["connect"], 45_000)
        await clearWarpCooldown().catch(() => undefined)
        return { proxy }
      } catch (error) {
        const msg = (error as Error).message
        if (isWarpRateLimited(msg)) {
          const cd = await recordWarpCooldown()
          throw new Error(`WARP connect rate-limited; cooling down for ${formatDurationShort(cd.cooldownMs)}`)
        }
        this.log.debug(`WARP non-destructive rotation failed (${msg}); attempting new registration`)
      }
    }

    this.triedExistingRegistration = true

    if (status.connected) {
      await warp(["disconnect"], 45_000).catch(() => undefined)
    }

    try {
      await warp(["registration", "new"], 90_000)
    } catch (error) {
      const msg = (error as Error).message
      if (isWarpRateLimited(msg)) {
        const cd = await recordWarpCooldown()
        throw new Error(
          `Cloudflare rate-limited WARP registration; cooling down for ${formatDurationShort(cd.cooldownMs)} (${msg})`,
        )
      }
      if (!hadRegistration || !isExistingRegistrationError(msg)) {
        throw new Error(`WARP registration failed: ${msg}`)
      }
      // Existing registration blocks `registration new` locally; delete only now and re-register.
      await warp(["registration", "delete"], 45_000).catch(() => {
        this.log.debug("no stored WARP registration to delete")
      })
      try {
        await warp(["registration", "new"], 90_000)
      } catch (innerError) {
        const innerMsg = (innerError as Error).message
        if (isWarpRateLimited(innerMsg)) {
          const cd = await recordWarpCooldown()
          throw new Error(
            `Cloudflare rate-limited WARP registration; cooling down for ${formatDurationShort(cd.cooldownMs)} (${innerMsg})`,
          )
        }
        throw new Error(`WARP registration failed: ${innerMsg}`)
      }
    }

    try {
      await warp(["connect"], 60_000)
      void context.beforeIp
      await clearWarpCooldown().catch(() => undefined)
      return { proxy }
    } catch (error) {
      const msg = (error as Error).message
      if (isWarpRateLimited(msg)) {
        const cd = await recordWarpCooldown()
        throw new Error(`WARP connect rate-limited; cooling down for ${formatDurationShort(cd.cooldownMs)} (${msg})`)
      }
      throw new Error(`WARP refused to connect after a fresh registration: ${msg}`)
    }
  }

  async cleanup(): Promise<void> {
    // A WARP tunnel/proxy is kept: the system or proxy daemon may rely on it.
  }
}

export async function warpStatus(): Promise<{ cli: string | null; connected: boolean; detail: string }> {
  const cli = findWarpCli()
  if (!cli) return { cli: null, connected: false, detail: "not installed" }
  const result = await runProcess([cli, "--accept-tos", "--no-ansi", "status"], { timeoutMs: 20_000 })
  const text = `${result.stdout}\n${result.stderr}`
  const connected = !/\bdisconnected\b/i.test(text) && /\bconnected\b/i.test(text)
  return { cli, connected, detail: text.trim().split(/\r?\n/)[0] ?? "" }
}

/** Install hint used by doctor/reset output; never escalates on its own. */
export function warpInstallHint(): string {
  if (process.platform === "darwin") return "brew install --cask cloudflare-warp"
  return "curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | sudo gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg && echo 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ bookworm main' | sudo tee /etc/apt/sources.list.d/cloudflare-client.list && sudo apt update && sudo apt install cloudflare-warp"
}

export function warpProxyHint(port: number): string {
  return `warp-cli --accept-tos mode proxy && warp-cli --accept-tos proxy port ${port} && warp-cli --accept-tos connect`
}

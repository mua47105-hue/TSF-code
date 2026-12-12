import type { Config } from "../config"
import type { Logger } from "../log"
import { runProcess, which, fileExists, sleep, tail } from "../process"
import type { RotationEngine } from "./reset"

const MAC_CANDIDATES = [
  "/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli",
  "/usr/local/bin/warp-cli",
  "/opt/homebrew/bin/warp-cli",
]
const LINUX_CANDIDATES = ["/usr/bin/warp-cli", "/usr/local/bin/warp-cli", "/snap/bin/warp-cli"]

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

async function warp(args: string[], timeoutMs: number): Promise<string> {
  const cli = findWarpCli()
  if (!cli) throw new Error("warp-cli not found")
  const result = await runProcess([cli, "--accept-tos", "--no-ansi", ...args], { timeoutMs })
  if (result.timedOut) throw new Error(`warp-cli ${args.join(" ")} timed out after ${timeoutMs / 1000}s`)
  if (result.code !== 0)
    throw new Error(`warp-cli ${args.join(" ")} failed: ${tail(result.stderr || result.stdout)}`)
  return result.stdout
}

/** Implements the same disconnect → registration delete → registration new → connect ladder as the app. */
export class WarpEngine implements RotationEngine {
  readonly name = "warp" as const
  private cli: string | null

  constructor(
    private config: Config,
    private log: Logger,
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
    return { ok: true, detail: this.cli }
  }

  async rotate(context: { beforeIp?: string }): Promise<{ proxy: string | null; ip?: string }> {
    const cli = this.cli
    if (!cli) throw new Error("warp-cli not found")
    if (await warpManaged(cli))
      throw new Error("this WARP registration is managed by an organization and cannot be rotated")

    const settings = await warpSettings(cli).catch(() => ({}) as WarpSettings)
    let mode = settings.operationMode?.trim().toLowerCase()
    let port = settings.proxyPort ?? this.config.warp.proxyPort

    if (mode !== "proxy" && mode !== "warp") {
      this.log.step(`WARP is in ${settings.operationMode ?? "unknown"} mode; switching to local proxy mode on port ${port}`)
      await warp(["mode", "proxy"], 30_000)
      try {
        await warp(["proxy", "port", String(port)], 30_000)
      } catch {
        // Older clients keep 40000; read it back instead of failing.
      }
      const refreshed = await warpSettings(cli).catch(() => ({}) as WarpSettings)
      mode = refreshed.operationMode?.trim().toLowerCase() ?? "proxy"
      port = refreshed.proxyPort ?? port
    }

    const proxy = mode === "proxy" ? `http://127.0.0.1:${port}` : null

    await warp(["disconnect"], 45_000).catch(() => undefined)
    try {
      await warp(["registration", "delete"], 45_000)
    } catch {
      this.log.debug("no stored WARP registration to delete")
    }

    let created = false
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await warp(["registration", "new"], 90_000)
        created = true
        break
      } catch (error) {
        this.log.warn(`WARP registration attempt ${attempt} failed: ${(error as Error).message}`)
        if (attempt < 2) await sleep(8_000)
      }
    }
    if (!created) throw new Error("Cloudflare refused a new WARP registration (often rate-limited; try later)")

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await warp(["connect"], 60_000)
        void context.beforeIp
        return { proxy }
      } catch (error) {
        this.log.warn(`WARP connect attempt ${attempt} failed: ${(error as Error).message}`)
        if (attempt < 2) await sleep(4_000)
      }
    }
    throw new Error("WARP refused to connect after a fresh registration")
  }

  async cleanup(): Promise<void> {
    // A WARP tunnel is kept: the system needs connectivity after a reset.
  }
}

export async function warpStatus(): Promise<{ cli: string | null; connected: boolean; detail: string }> {
  const cli = findWarpCli()
  if (!cli) return { cli: null, connected: false, detail: "not installed" }
  const result = await runProcess([cli, "--accept-tos", "--no-ansi", "status"], { timeoutMs: 20_000 })
  const text = `${result.stdout}\n${result.stderr}`
  return { cli, connected: /Connected/i.test(text), detail: text.trim().split(/\r?\n/)[0] ?? "" }
}

/** Install hint used by doctor/reset output; never escalates on its own. */
export function warpInstallHint(): string {
  if (process.platform === "darwin") return "brew install --cask cloudflare-warp"
  return "curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | sudo gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg && echo 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ bookworm main' | sudo tee /etc/apt/sources.list.d/cloudflare-client.list && sudo apt update && sudo apt install cloudflare-warp"
}

export function warpProxyHint(port: number): string {
  return `warp-cli --accept-tos mode proxy && warp-cli --accept-tos proxy port ${port} && warp-cli --accept-tos connect`
}

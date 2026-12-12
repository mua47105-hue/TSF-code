import { platform, release, arch } from "node:os"
import { redactProxy } from "../client"
import type { Config } from "../config"
import type { Logger } from "../log"
import { configPath, dataDir, displayPath, logPath, statePath } from "../paths"
import { formatWindow, type State } from "../state"
import { findWarpCli, warpStatus } from "../egress/warp"
import { findTor } from "../egress/tor"
import { listSessions } from "../agent/session"
import { engineEnabled, engineInfo, findEngine, stripEngineModelPrefix } from "../engine/opencode"
import { VERSION } from "../version"

export async function commandStatus(input: {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
}): Promise<number> {
  const sessions = await listSessions()
  const warpCli = findWarpCli()
  const warp = warpCli ? await warpStatus() : { cli: null, connected: false, detail: "not installed" }
  const tor = findTor()
  const usingEngine = engineEnabled(input.config)
  const enginePath = usingEngine ? findEngine(input.config) : null
  const engine = enginePath ? await engineInfo(enginePath) : null
  const safeProxy = redactProxy(input.proxy)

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
    egress: input.state.egress ? { ...input.state.egress, proxy: redactProxy(input.state.egress.proxy) } : null,
    quota: input.state.quota,
    resetAt: input.state.resetAt,
    failedResetAt: input.state.failedResetAt,
    verifiedAt: input.state.verifiedAt,
    model: stripEngineModelPrefix(input.config.model ?? input.config.models[0] ?? "big-pickle"),
    models: input.config.models,
    autoReset: input.config.autoReset,
    egressTools: {
      warp: { cli: warp.cli, connected: warp.connected, detail: warp.detail },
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
  console.log(`auto-reset      ${input.config.autoReset ? "on" : "off"}`)
  console.log(`proxy           ${safeProxy ?? "none (direct)"}`)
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
  console.log(`warp            ${warp.cli ? `${warp.cli}${warp.connected ? " (connected)" : ""}` : "not installed"}`)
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

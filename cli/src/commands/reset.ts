import { redactProxy } from "../client"
import type { Config } from "../config"
import type { Logger } from "../log"
import { formatWindow, type State } from "../state"
import { createRuntime } from "../runtime"
import { resetNow } from "../egress/service"
import { findWarpCli, isWarpCoolingDown, warpInstallHint, warpProxyHint } from "../egress/warp"
import { findTor, torInstallHint } from "../egress/tor"
import { stripEngineModelPrefix } from "../engine/opencode"

export type ResetInput = {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
  warpOnly: boolean
  torOnly: boolean
  force?: boolean
  model?: string
  attempts?: { warp?: number; tor?: number }
  signal?: AbortSignal
}

export async function commandReset(input: ResetInput): Promise<number> {
  const targetModel = input.model?.trim()
    ? stripEngineModelPrefix(input.model)
    : input.config.model
      ? stripEngineModelPrefix(input.config.model)
      : null

  const runtime = await createRuntime({
    config: input.config,
    state: input.state,
    proxy: input.proxy,
    log: input.log,
  })

  const safeInputProxy = redactProxy(input.proxy)
  if (!input.json) {
    input.log.info(`${safeInputProxy ? `current proxy: ${safeInputProxy}` : "current route: direct"}`)
    if (targetModel) input.log.info(`target model:  ${targetModel}`)
    if ((input.config.proxyPool?.length ?? 0) > 0) {
      input.log.info(`proxy pool:    ${input.config.proxyPool.length} configured`)
    }
    if (!findWarpCli() && !findTor() && (input.config.proxyPool?.length ?? 0) === 0) {
      input.log.warn("neither WARP, Tor, nor proxyPool is configured")
      input.log.info(`  WARP: ${warpInstallHint()}`)
      input.log.info(`  Tor:  ${torInstallHint()}`)
    }
  }

  const started = Date.now()
  const outcome = await resetNow({
    config: runtime.config,
    state: runtime.state,
    proxy: runtime.proxy,
    log: input.log,
    warpOnly: input.warpOnly,
    torOnly: input.torOnly,
    force: input.force,
    model: targetModel,
    attempts: input.attempts,
    signal: input.signal,
  })
  if (outcome.ok) runtime.proxy = outcome.proxy
  const elapsed = Math.round((Date.now() - started) / 1000)

  const safeOutcomeProxy = redactProxy(outcome.proxy)

  if (input.json) {
    const redactedState = {
      ...runtime.state,
      proxy: redactProxy(runtime.state.proxy),
      egress: runtime.state.egress
        ? { ...runtime.state.egress, proxy: redactProxy(runtime.state.egress.proxy) }
        : null,
      tor: runtime.state.tor ? { ...runtime.state.tor, proxy: redactProxy(runtime.state.tor.proxy) } : null,
    }
    console.log(
      JSON.stringify(
        {
          ok: outcome.ok,
          model: targetModel,
          engine: outcome.engine,
          ip: outcome.ip,
          proxy: safeOutcomeProxy,
          attempts: outcome.attempts,
          elapsed,
          probe: outcome.probe,
          resetAt: outcome.resetAt,
          warpCooldownUntil: runtime.state.warpCooldownUntil ?? null,
          state: redactedState,
        },
        null,
        2,
      ),
    )
    return outcome.ok ? 0 : 1
  }

  if (outcome.ok) {
    input.log.info("")
    input.log.ok(
      outcome.engine
        ? `free usage restored via ${outcome.engine}${outcome.ip ? ` on ${outcome.ip}` : ""}${targetModel ? ` (${targetModel})` : ""}`
        : `free usage already works${targetModel ? ` (${targetModel})` : ""}; no rotation was needed`,
    )
    if (safeOutcomeProxy) input.log.info(`proxy: ${safeOutcomeProxy}`)
    else input.log.info("proxy: none (WARP tunnel mode)")
    if (outcome.engine === "tor") input.log.info("tor keeps running in the background for later requests")
    input.log.info(`took ${elapsed}s`)
    return 0
  }

  input.log.info("")
  input.log.error(`free usage could not be restored${targetModel ? ` for ${targetModel}` : ""} on any available address`)
  if (outcome.probe) {
    input.log.info(
      `last probe: ${outcome.probe.state}${outcome.probe.status ? ` (HTTP ${outcome.probe.status})` : ""}${
        outcome.probe.retryAfter ? `, retry-after ${outcome.probe.retryAfter}s` : ""
      }`,
    )
  }
  if (outcome.resetAt) input.log.info(`the free window is expected to reopen: ${formatWindow(outcome.resetAt)}`)
  const warpCooldown = isWarpCoolingDown(runtime.state)
  if (warpCooldown.cooling) {
    input.log.info(`WARP cooldown: ${Math.ceil(warpCooldown.remainingMs / 60_000)}m remaining (until ${warpCooldown.until})`)
  }
  if (!findWarpCli()) input.log.info(`install WARP: ${warpInstallHint()}`)
  if (findWarpCli() && !warpCooldown.cooling) input.log.info(`WARP proxy mode: ${warpProxyHint(input.config.warp.proxyPort)}`)
  if (!findTor()) input.log.info(`install Tor: ${torInstallHint()}`)
  input.log.info("Try again in a few minutes: Cloudflare rotates the free window between exits.")
  return 1
}

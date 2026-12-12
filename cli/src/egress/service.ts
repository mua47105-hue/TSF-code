import { join } from "node:path"
import { redactProxy } from "../client"
import type { Config } from "../config"
import type { Logger } from "../log"
import type { State } from "../state"
import { nextUtcMidnight, saveState } from "../state"
import { stateDir } from "../paths"
import {
  chatModels,
  fetchCatalog,
  probeAny,
  traceEgress,
  type Catalog,
  type ModelInfo,
  type ProbeResult,
  type Trace,
} from "../upstream"
import { engineEnabled, engineQuotaProbe } from "../engine/opencode"
import { WarpEngine } from "./warp"
import { TorEngine, stopTor } from "./tor"
import { rotateEgress, type RotateOutcome } from "./reset"

export type QuotaCheck = {
  probe: ProbeResult | null
  trace: Trace | null
  catalog: Catalog | null
  candidates: string[]
}

export async function candidateModels(config: Config, proxy: string | null, signal?: AbortSignal): Promise<{
  candidates: string[]
  catalog: Catalog | null
}> {
  const catalog = await fetchCatalog({ config, proxy, signal })
  const free = chatModels(catalog).map((model: ModelInfo) => model.id)
  const ordered = [
    ...(config.model ? [config.model] : []),
    ...config.models,
    ...free,
  ]
  const candidates = [...new Set(ordered)].slice(0, 8)
  return { candidates: candidates.length > 0 ? candidates : config.models, catalog }
}

export function probeWithCandidates(
  config: Config,
  candidates: string[],
  signal?: AbortSignal,
): (proxy: string | null) => Promise<ProbeResult | null> {
  return (proxy) => probeAny(candidates, { config, proxy, signal }, Math.min(5, candidates.length))
}

export function traceWith(proxy: string | null, signal?: AbortSignal): Promise<Trace | null> {
  return traceEgress({ proxy, signal })
}

export function proxyKind(proxy: string | null, config: Config, state?: State): "direct" | "tor" | "proxy" {
  if (!proxy) return "direct"
  if (state?.tor?.proxy && proxy === state.tor.proxy) return "tor"
  try {
    const url = new URL(proxy)
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80
    if (
      port === config.tor.httpPort &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1" || url.hostname === "[::1]")
    ) {
      return "tor"
    }
  } catch {
    if (proxy.includes(`:${config.tor.httpPort}`)) return "tor"
  }
  return "proxy"
}

export async function checkQuota(options: {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  signal?: AbortSignal
  persist?: boolean
}): Promise<QuotaCheck> {
  const { config, state, proxy, log } = options
  const persist = options.persist ?? true
  const { candidates, catalog } = await candidateModels(config, proxy, options.signal)
  const trace = await traceWith(proxy, options.signal)
  const probe = probeWithCandidates(config, candidates, options.signal)(proxy)
  const result = await probe

  if (persist) {
    state.quota = result
      ? {
          state: result.state,
          status: result.status,
          model: result.model,
          retryAfter: result.retryAfter,
          checkedAt: result.at,
        }
      : null
    if (result?.state === "ok") {
      state.verifiedAt = Date.now()
      state.resetAt = null
      state.failedResetAt = null
      state.egress = trace
        ? {
            ip: trace.ip,
            loc: trace.loc,
            colo: trace.colo,
            warp: trace.warp,
            kind: proxyKind(proxy, config, state),
            proxy,
          }
        : state.egress
    } else if (result?.state === "exhausted") {
      state.resetAt = result.retryAfter ? Date.now() + result.retryAfter * 1000 : nextUtcMidnight()
    }
    await saveState(state)
  }
  if (trace) log.debug(`egress ${trace.ip}${trace.loc ? ` ${trace.loc}` : ""}${proxy ? ` via ${redactProxy(proxy)}` : ""}`)
  return { probe: result, trace, catalog, candidates }
}

export async function resetNow(options: {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  warpOnly?: boolean
  torOnly?: boolean
  signal?: AbortSignal
  attempts?: { warp?: number; tor?: number }
}): Promise<RotateOutcome> {
  const { config, state, log } = options
  const { candidates, catalog } = await candidateModels(config, options.proxy, options.signal)
  if (catalog?.source === "fallback") log.debug(`catalog unavailable: ${catalog.error ?? "unknown"}`)

  // In engine mode only the client can say whether the tier answers on an address.
  const probe = engineEnabled(config)
    ? engineQuotaProbe(config, { candidates, signal: options.signal, timeoutMs: 60_000 })
    : probeWithCandidates(config, candidates, options.signal)
  const trace = (proxy: string | null) => traceWith(proxy, options.signal)

  const engines = [
    ...(options.torOnly ? [] : [new WarpEngine(config, log)]),
    ...(options.warpOnly ? [] : [new TorEngine(config, log, trace)]),
  ]

  const outcome = await rotateEgress({
    engines,
    probe,
    trace,
    beforeProxy: options.proxy,
    log,
    verifyAttempts: config.reset.verifyAttempts,
    attemptsByEngine: {
      warp: options.attempts?.warp ?? config.reset.warpAttempts,
      tor: options.attempts?.tor ?? config.reset.torAttempts,
    },
    signal: options.signal,
  })

  if (outcome.ok) {
    state.proxy = outcome.proxy
    state.egress = {
      ip: outcome.ip ?? "",
      kind: outcome.engine === "warp" ? "warp" : outcome.engine === "tor" ? "tor" : "direct",
      proxy: outcome.proxy,
    }
    state.verifiedAt = Date.now()
    state.quota = outcome.probe
      ? {
          state: outcome.probe.state,
          status: outcome.probe.status,
          model: outcome.probe.model,
          retryAfter: outcome.probe.retryAfter,
          checkedAt: outcome.probe.at,
        }
      : state.quota
    state.resetAt = null
    state.failedResetAt = null
    if (outcome.engine === "warp") {
      await stopTor(log)
      state.tor = null
    }
    if (outcome.engine === "tor") {
      const pid = await readTorPid()
      if (pid) {
        state.tor = {
          pid,
          proxy: outcome.proxy ?? `http://127.0.0.1:${config.tor.httpPort}`,
          dataDir: join(stateDir(), "tor"),
          startedAt: Date.now(),
        }
      }
    }
    const traced = await traceWith(outcome.proxy, options.signal)
    if (traced) {
      state.egress = {
        ip: traced.ip,
        loc: traced.loc,
        colo: traced.colo,
        warp: traced.warp,
        kind: outcome.engine === "warp" ? "warp" : outcome.engine === "tor" ? "tor" : "direct",
        proxy: outcome.proxy,
      }
    }
  } else {
    state.failedResetAt = Date.now()
    state.resetAt = outcome.resetAt
    state.quota = outcome.probe
      ? {
          state: outcome.probe.state,
          status: outcome.probe.status,
          model: outcome.probe.model,
          retryAfter: outcome.probe.retryAfter,
          checkedAt: outcome.probe.at,
        }
      : state.quota
    // Do not leave a Tor tunnel that is proven limited: the machine keeps its normal route.
    await stopTor(log).catch(() => undefined)
    state.tor = null
  }

  await saveState(state)
  return outcome
}

async function readTorPid(): Promise<number | null> {
  try {
    const text = await Bun.file(join(stateDir(), "tor.pid")).text()
    const pid = Number(text.trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

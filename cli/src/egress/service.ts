import { join } from "node:path"
import { redactProxy } from "../client"
import type { Config } from "../config"
import { silentLogger, type Logger } from "../log"
import type { State } from "../state"
import { loadState, nextUtcMidnight, updateState } from "../state"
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
import { engineEnabled, engineQuotaProbe, stripEngineModelPrefix } from "../engine/opencode"
import { EgressPool, proxyHealthKey, stripTorNymAuth } from "./pool"
import { WarpEngine, clearWarpCooldown } from "./warp"
import { TorEngine, normalizeRawIp, readTorMeta, stopTor } from "./tor"
import { rotateEgress, type RotateOutcome, type RotationEngine } from "./reset"

export type QuotaCheck = {
  probe: ProbeResult | null
  trace: Trace | null
  catalog: Catalog | null
  candidates: string[]
}

export type ResetOptions = {
  config: Config
  state?: State
  proxy?: string | null
  log?: Logger
  model?: string | null
  seenIps?: Set<string>
  pool?: EgressPool
  warpOnly?: boolean
  torOnly?: boolean
  force?: boolean
  verifyAttempts?: number
  strictVerify?: boolean
  waitOnExhausted?: boolean
  maxWaitMs?: number
  signal?: AbortSignal
  attempts?: { warp?: number; tor?: number; pool?: number }
}

class ProxyPoolEngine implements RotationEngine {
  readonly name = "pool" as const
  private tried = new Set<string>()

  constructor(
    private pool: EgressPool,
    beforeProxy: string | null,
  ) {
    if (beforeProxy) this.tried.add(beforeProxy)
  }

  async available(): Promise<{ ok: boolean; detail: string }> {
    const total = this.pool.poolProxies().length
    if (total === 0) return { ok: false, detail: "proxyPool is empty" }
    const next = this.pool.nextHealthyPoolProxy({ exclude: this.tried })
    if (!next) return { ok: false, detail: "all proxyPool proxies are cooling down or already tried" }
    const healthyCount = this.pool
      .poolProxies()
      .filter((proxy) => !this.tried.has(proxy) && !this.pool.isCoolingDown(proxy)).length
    return { ok: true, detail: `${healthyCount}/${total} healthy proxy(s) in pool` }
  }

  async rotate(): Promise<{ proxy: string | null; ip?: string }> {
    const next = this.pool.nextHealthyPoolProxy({ exclude: this.tried })
    if (!next) throw new Error("no healthy proxies remaining in proxyPool")
    this.tried.add(next)
    return { proxy: next }
  }

  async cleanup(): Promise<void> {
    // Upstream pool proxies are stateless URLs.
  }
}

let rotationQueue: Promise<void> = Promise.resolve()

async function serializeRotation<T>(fn: () => Promise<T>): Promise<T> {
  const prev = rotationQueue
  let release!: () => void
  rotationQueue = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    return await fn()
  } finally {
    release()
  }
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
  if (!proxy || !proxy.trim()) return "direct"
  const canonical = stripTorNymAuth(proxy)
  if (state?.tor?.proxy && canonical === stripTorNymAuth(state.tor.proxy)) return "tor"
  try {
    const url = new URL(canonical)
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80
    if (
      port === config.tor.httpPort &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1" || url.hostname === "[::1]")
    ) {
      return "tor"
    }
  } catch {
    if (canonical.includes(`:${config.tor.httpPort}`)) return "tor"
  }
  return "proxy"
}

export async function checkQuota(options: {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  model?: string | null
  signal?: AbortSignal
  persist?: boolean
}): Promise<QuotaCheck> {
  const { config, state, proxy, log } = options
  const persist = options.persist ?? true
  const exactModel = options.model?.trim() ? stripEngineModelPrefix(options.model) : null
  const { candidates, catalog } = exactModel
    ? { candidates: [exactModel], catalog: null }
    : await candidateModels(config, proxy, options.signal)
  const trace = await traceWith(proxy, options.signal)
  const result = await probeWithCandidates(config, candidates, options.signal)(proxy)

  if (persist) {
    const apply = (target: State) => {
      target.quota = result
        ? {
            state: result.state,
            status: result.status,
            model: result.model,
            retryAfter: result.retryAfter,
            checkedAt: result.at,
          }
        : null
      if (result?.state === "ok") {
        target.verifiedAt = Date.now()
        target.resetAt = null
        target.failedResetAt = null
        target.egress = trace
          ? {
              ip: trace.ip,
              loc: trace.loc,
              colo: trace.colo,
              warp: trace.warp,
              kind: proxyKind(proxy, config, target),
              proxy,
            }
          : target.egress
      } else if (result?.state === "exhausted") {
        target.resetAt = result.retryAfter ? Date.now() + result.retryAfter * 1000 : nextUtcMidnight()
      }
    }
    apply(state)
    const saved = await updateState(apply)
    Object.assign(state, saved)
  }
  if (trace) log.debug(`egress ${trace.ip}${trace.loc ? ` ${trace.loc}` : ""}${proxy ? ` via ${redactProxy(proxy)}` : ""}`)
  return { probe: result, trace, catalog, candidates }
}

export async function resetNow(options: ResetOptions): Promise<RotateOutcome> {
  return serializeRotation(async () => {
    const { config } = options
    const log = options.log ?? silentLogger
    const state = options.state ?? (await loadState())
    const beforeProxy = options.proxy !== undefined ? options.proxy : (state.proxy ?? config.proxy ?? null)

    const requestedModel = options.model?.trim() || config.model?.trim() || null
    const exactModel = requestedModel ? stripEngineModelPrefix(requestedModel) : null

    let candidates: string[]
    let catalog: Catalog | null = null
    if (exactModel) {
      // Strictly verify the exact requested model without falling back to other models.
      candidates = [exactModel]
    } else {
      const resolved = await candidateModels(config, beforeProxy, options.signal)
      candidates = resolved.candidates
      catalog = resolved.catalog
    }
    if (catalog?.source === "fallback") log.debug(`catalog unavailable: ${catalog.error ?? "unknown"}`)

    // In engine mode only the client can say whether the tier answers on an address.
    const probe = engineEnabled(config)
      ? engineQuotaProbe(config, {
          targetModel: exactModel ?? undefined,
          candidates,
          isolatedXdg: true,
          signal: options.signal,
          timeoutMs: 60_000,
        })
      : probeWithCandidates(config, candidates, options.signal)
    const trace = (proxy: string | null) => traceWith(proxy, options.signal)

    const pool =
      options.pool ??
      new EgressPool({
        config,
        state,
        persist: true,
        seenIps: options.seenIps,
      })

    const persistedTorExcludes = new Set<string>()
    for (const ip of state.torExcludedIps ?? []) {
      const normalized = normalizeRawIp(ip)
      if (normalized) persistedTorExcludes.add(normalized)
    }

    const warpEngine = options.torOnly ? null : new WarpEngine(config, log)
    const torEngine = options.warpOnly ? null : new TorEngine(config, log, trace, persistedTorExcludes)
    const engines: RotationEngine[] = [
      ...(options.warpOnly || options.torOnly || pool.poolProxies().length === 0
        ? []
        : [new ProxyPoolEngine(pool, beforeProxy)]),
      ...(warpEngine ? [warpEngine] : []),
      ...(torEngine ? [torEngine] : []),
    ]

    const outcome = await rotateEgress({
      engines,
      probe,
      trace,
      beforeProxy,
      beforeProxyIsTor: proxyKind(beforeProxy, config, state) === "tor",
      log,
      model: exactModel,
      seenIps: options.seenIps,
      torExcludedIps: persistedTorExcludes,
      pool,
      force: options.force,
      waitOnExhausted: options.waitOnExhausted,
      maxWaitMs: options.maxWaitMs,
      verifyAttempts: options.verifyAttempts ?? config.reset.verifyAttempts,
      strictVerify: options.strictVerify,
      attemptsByEngine: {
        pool: options.attempts?.pool ?? Math.max(1, pool.poolProxies().length),
        warp: options.attempts?.warp ?? config.reset.warpAttempts,
        tor: options.attempts?.tor ?? config.reset.torAttempts,
      },
      signal: options.signal,
    })

    const traced = outcome.ok ? (outcome.trace ?? (await traceWith(outcome.proxy, options.signal))) : null
    const torActive = torEngine?.activeInfo() ?? null
    const torMeta = outcome.ok && outcome.engine === "tor" ? await readTorMeta() : null
    const matchedMeta =
      torMeta && outcome.proxy && proxyHealthKey(torMeta.proxy) === proxyHealthKey(outcome.proxy) ? torMeta : null
    const torPid =
      outcome.ok && outcome.engine === "tor"
        ? (torActive?.pid ?? matchedMeta?.pid ?? (await readTorPid()))
        : null

    if (outcome.ok && outcome.engine === "warp") {
      await stopTor(log).catch(() => undefined)
      await clearWarpCooldown().catch(() => undefined)
    } else if (!outcome.ok) {
      // Do not leave a primary Tor tunnel that is proven limited, while preserving any sibling isolated Tor.
      await torEngine?.cleanup("abort").catch(() => undefined)
      if (!torActive?.isolated) {
        const primaryMeta = await readTorMeta()
        if (!primaryMeta || (beforeProxy !== null && proxyHealthKey(primaryMeta.proxy) === proxyHealthKey(beforeProxy))) {
          await stopTor(log).catch(() => undefined)
        }
      }
    }

    const applyOutcome = (target: State) => {
      if (outcome.ok) {
        const kind =
          outcome.engine === "warp"
            ? "warp"
            : outcome.engine === "tor"
              ? "tor"
              : outcome.engine === "pool"
                ? "proxy"
                : proxyKind(outcome.proxy, config, target)
        target.proxy = outcome.proxy
        target.egress = traced
          ? {
              ip: traced.ip,
              loc: traced.loc,
              colo: traced.colo,
              warp: traced.warp,
              kind,
              proxy: outcome.proxy,
            }
          : {
              ip: outcome.ip ?? "",
              kind,
              proxy: outcome.proxy,
            }
        target.verifiedAt = Date.now()
        target.quota = outcome.probe
          ? {
              state: outcome.probe.state,
              status: outcome.probe.status,
              model: outcome.probe.model,
              retryAfter: outcome.probe.retryAfter,
              checkedAt: outcome.probe.at,
            }
          : target.quota
        target.resetAt = null
        target.failedResetAt = null
        if (outcome.engine === "warp") {
          target.tor = null
          target.warpCooldownUntil = null
          target.warpConsecutiveFailures = 0
        }
        if (outcome.engine === "tor" && torPid) {
          target.tor = {
            pid: torPid,
            proxy: outcome.proxy ?? torActive?.proxy ?? matchedMeta?.proxy ?? `http://127.0.0.1:${config.tor.httpPort}`,
            dataDir: torActive?.dataDir ?? matchedMeta?.dataDir ?? join(stateDir(), "tor"),
            startedAt: matchedMeta?.startedAt ?? Date.now(),
            ...((torActive?.controlPort ?? matchedMeta?.controlPort)
              ? { controlPort: torActive?.controlPort ?? matchedMeta?.controlPort }
              : {}),
          }
        }
      } else {
        target.failedResetAt = Date.now()
        target.resetAt = outcome.resetAt
        target.quota = outcome.probe
          ? {
              state: outcome.probe.state,
              status: outcome.probe.status,
              model: outcome.probe.model,
              retryAfter: outcome.probe.retryAfter,
              checkedAt: outcome.probe.at,
            }
          : target.quota
        const landed = outcome.lastEgress
        if (landed && landed.ip && landed.engine !== "tor") {
          const landedKind = landed.engine === "warp" ? "warp" : "proxy"
          target.egress = landed.trace
            ? {
                ip: landed.trace.ip,
                loc: landed.trace.loc,
                colo: landed.trace.colo,
                warp: landed.trace.warp,
                kind: landedKind,
                proxy: landed.proxy,
              }
            : {
                ip: landed.ip,
                kind: landedKind,
                proxy: landed.proxy,
              }
        }
        if (!torActive?.isolated) {
          if (target.proxy && proxyKind(target.proxy, config, target) === "tor") {
            target.proxy = null
          }
          target.tor = null
        }
      }
      const dirty = pool.dirtySnapshot()
      if (Object.keys(dirty).length > 0) {
        target.egressHealth = { ...(target.egressHealth ?? {}), ...dirty }
      }
      target.exhaustedIps = pool.mergeExhaustedIpsInto(target.exhaustedIps)
      const combinedTorExcludes = new Set<string>()
      for (const ip of target.torExcludedIps ?? []) {
        const normalized = normalizeRawIp(ip)
        if (normalized) combinedTorExcludes.add(normalized)
      }
      for (const ip of persistedTorExcludes) {
        const normalized = normalizeRawIp(ip)
        if (normalized) combinedTorExcludes.add(normalized)
      }
      if (torEngine) {
        for (const ip of torEngine.excludedIpsSnapshot()) combinedTorExcludes.add(ip)
      }
      target.torExcludedIps = [...combinedTorExcludes].slice(-64)
    }

    applyOutcome(state)
    const saved = await updateState(applyOutcome)
    Object.assign(state, saved)
    return outcome
  })
}

export async function rotate(options: ResetOptions): Promise<RotateOutcome> {
  return resetNow(options)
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

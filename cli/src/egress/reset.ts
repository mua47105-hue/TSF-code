import { CancelledError } from "../errors"
import type { Logger } from "../log"
import { sleep } from "../process"
import { nextUtcMidnight } from "../state"
import type { ProbeResult, Trace } from "../upstream"
import type { EgressPool } from "./pool"

export type EngineAvailability = { ok: boolean; detail: string }

export type RotationEngineName = "pool" | "warp" | "tor"

export type RotationResult = {
  /** null means the engine changed the system route (WARP tunnel mode), so requests stay direct. */
  proxy: string | null
  ip?: string
}

export interface RotationEngine {
  readonly name: RotationEngineName
  available(): Promise<EngineAvailability>
  rotate(context: {
    beforeIp?: string
    beforeProxy?: string | null
    excludeIps?: Iterable<string>
    temporaryExcludeIps?: Iterable<string>
    allowTunnelFallback?: boolean
    log: Logger
    signal?: AbortSignal
  }): Promise<RotationResult>
  cleanup(reason?: "retry" | "abort" | "done"): Promise<void>
}

export type RotateOptions = {
  engines: RotationEngine[]
  /** Probe the real API through a proxy (or directly with null). */
  probe: (proxy: string | null) => Promise<ProbeResult | null>
  trace: (proxy: string | null) => Promise<Trace | null>
  /** The proxy in use before the reset. */
  beforeProxy: string | null
  log: Logger
  verifyAttempts?: number
  strictVerify?: boolean
  force?: boolean
  attemptsByEngine: Partial<Record<RotationEngineName, number>>
  signal?: AbortSignal
  /** How long to wait for the trace address to change after a rotation. */
  changeTimeoutMs?: number
  /** Exact target model being verified (informational & strict probe alignment). */
  model?: string | null
  /** True when beforeProxy is already a Tor tunnel so its IP can be excluded on next Tor circuit. */
  beforeProxyIsTor?: boolean
  /** Exhausted IPs already seen; skipped without probing unless all candidates are exhausted. */
  seenIps?: Set<string>
  /** Burned Tor exit IPs shared with caller for persistence across CLI invocations. */
  torExcludedIps?: Set<string>
  /** Optional proxy health/cooldown pool. */
  pool?: EgressPool
  /** Wait and retry once if all engines report rate-limited with a bounded retryAfter. */
  waitOnExhausted?: boolean
  /** Cap for waitOnExhausted sleep in milliseconds (default 60_000). */
  maxWaitMs?: number
}

export type LandedEgress = {
  proxy: string | null
  ip: string
  engine: RotationEngineName
  trace: Trace | null
}

export type RotateOutcome = {
  ok: boolean
  proxy: string | null
  ip: string | null
  engine: string | null
  probe: ProbeResult | null
  attempts: number
  initial: ProbeResult | null
  resetAt: number | null
  trace?: Trace | null
  lastEgress?: LandedEgress | null
}

/**
 * Verifies a rotated egress route. Defaults to a single clean pass (`attempts = 1`);
 * when `attempts >= 2` or `strict` is true, requires 2 successful answers while allowing
 * transient limited answers between them, and still stops early on an initial exhausted/region/auth.
 */
export async function confirmQuota(
  probe: (proxy: string | null) => Promise<ProbeResult | null>,
  proxy: string | null,
  attempts = 1,
  signal?: AbortSignal,
  strict = false,
): Promise<{ ok: boolean; last: ProbeResult | null; successes: number }> {
  let successes = 0
  let last: ProbeResult | null = null
  const total = strict ? Math.max(2, attempts) : Math.max(1, attempts)
  const needed = strict || total >= 2 ? 2 : 1
  for (let attempt = 1; attempt <= total; attempt++) {
    if (signal?.aborted) break
    const result = await probe(proxy)
    if (result) last = result
    if (result?.state === "ok") {
      successes++
      if (successes >= needed) return { ok: true, last, successes }
      continue
    }
    // Stop early if the very first probe already reports exhausted/region/auth: retrying will not pass.
    if (
      successes === 0 &&
      (result?.state === "exhausted" || result?.state === "region" || result?.state === "auth")
    ) {
      return { ok: false, last, successes }
    }
    if (attempt < total) continue
  }
  return { ok: false, last, successes }
}

/**
 * Walks the configured engine ladder (`pool` -> `warp` -> `tor`), skipping cooling-down or
 * already-seen exhausted IPs and verifying the exact target model before accepting a route.
 */
export async function rotateEgress(options: RotateOptions): Promise<RotateOutcome> {
  const { log } = options
  const attemptsTotal = { value: 0 }
  let last: ProbeResult | null = null
  const seenIps = options.seenIps ?? new Set<string>()
  if (options.pool) {
    for (const ip of options.pool.seenExhaustedIps) seenIps.add(ip)
  }

  let initial: ProbeResult | null = null
  if (!options.force) {
    initial = await options.probe(options.beforeProxy)
    last = initial
    if (initial?.state === "ok") {
      log.ok("free usage already works on the current address; nothing to rotate")
      await options.pool?.recordHealthy(options.beforeProxy).catch(() => undefined)
      return {
        ok: true,
        proxy: options.beforeProxy,
        ip: null,
        engine: null,
        probe: initial,
        attempts: 0,
        initial,
        resetAt: null,
      }
    }
    if (initial?.state === "exhausted") {
      log.step(
        `current address is rate-limited${initial.retryAfter ? ` (retry-after ${initial.retryAfter}s)` : ""}; rotating`,
      )
    } else if (initial) {
      log.step(`current address answered ${initial.state}${initial.status ? ` (HTTP ${initial.status})` : ""}; rotating`)
    }
  } else {
    log.step("forcing egress rotation...")
  }

  // Trace the starting egress once before rotating; re-tracing a stopped proxy on every attempt wastes 15s.
  const initialTrace = await options.trace(options.beforeProxy)
  const fallbackTrace = !initialTrace && options.beforeProxy ? await options.trace(null) : null
  const beforeIp = initialTrace?.ip ?? fallbackTrace?.ip
  const torExcludedIps = options.torExcludedIps ?? new Set<string>()
  if (beforeIp && initial && (initial.state === "exhausted" || initial.state === "region")) {
    seenIps.add(beforeIp)
    if (options.beforeProxyIsTor) torExcludedIps.add(beforeIp)
    await options.pool
      ?.recordExhausted(options.beforeProxy, { ip: beforeIp, retryAfterSec: initial.retryAfter })
      .catch(() => undefined)
  }

  const verifyAttempts = options.verifyAttempts ?? 1
  const lastLandedBox: { value: LandedEgress | null } = { value: null }

  const runPass = async (): Promise<RotateOutcome | null> => {
    for (let engineIdx = 0; engineIdx < options.engines.length; engineIdx++) {
      const engine = options.engines[engineIdx]
      if (options.signal?.aborted) break
      const availability = await engine.available()
      if (!availability.ok) {
        log.warn(`${engine.name}: ${availability.detail}`)
        continue
      }

      const attempts = Math.max(1, options.attemptsByEngine[engine.name] ?? 3)
      const hasMoreEngines = engineIdx < options.engines.length - 1
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (options.signal?.aborted) break
        const hasMoreAttemptsOnEngine = attempt < attempts
        attemptsTotal.value++
        log.step(`${engine.name} attempt ${attempt}/${attempts}${availability.detail ? ` (${availability.detail})` : ""}`)

        let rotated: RotationResult
        try {
          const temporaryExcludeIps =
            engine.name === "tor" && options.beforeProxyIsTor && beforeIp && !torExcludedIps.has(beforeIp)
              ? [beforeIp]
              : undefined
          rotated = await engine.rotate({
            beforeIp,
            beforeProxy: options.beforeProxy,
            excludeIps: engine.name === "tor" ? torExcludedIps : seenIps,
            temporaryExcludeIps,
            log,
            signal: options.signal,
          })
        } catch (error) {
          if (options.signal?.aborted) break
          const message = (error as Error).message
          log.warn(`${engine.name}: ${message}`)
          await engine.cleanup("abort").catch(() => undefined)
          if (/managed|cooling down|rate[- ]?limit/i.test(message)) break
          continue
        }

        // Wait for the trace address to actually change; a fresh registration that lands on the
        // same address is not a reset.
        const changed = await waitForChange(
          options.trace,
          rotated.proxy,
          beforeIp,
          options.changeTimeoutMs ?? 30_000,
          options.signal,
        )
        const observedIp = changed?.ip ?? rotated.ip ?? null
        if (observedIp && (!beforeIp || observedIp !== beforeIp || changed?.ip)) {
          lastLandedBox.value = {
            proxy: rotated.proxy,
            ip: observedIp,
            engine: engine.name,
            trace: changed,
          }
        }
        if (beforeIp && observedIp && observedIp === beforeIp) {
          if (engine.name === "tor") torExcludedIps.add(observedIp)
          log.warn(`${engine.name}: the address did not change (${observedIp}); rotating again`)
          await engine.cleanup(hasMoreAttemptsOnEngine ? "retry" : "abort").catch(() => undefined)
          continue
        }
        if (observedIp && seenIps.has(observedIp) && (hasMoreAttemptsOnEngine || hasMoreEngines)) {
          if (engine.name === "tor") torExcludedIps.add(observedIp)
          log.warn(`${engine.name}: egress ${observedIp} was already seen exhausted; skipping probe`)
          await engine.cleanup(hasMoreAttemptsOnEngine ? "retry" : "abort").catch(() => undefined)
          continue
        }
        if (changed) {
          log.step(`${engine.name} egress: ${changed.ip}${changed.loc ? ` (${changed.loc}/${changed.colo ?? ""})` : ""}`)
        }

        log.step(
          `checking free usage on the new address${options.model ? ` for ${options.model}` : ""}...`,
        )
        const confirmed = await confirmQuota(
          options.probe,
          rotated.proxy,
          verifyAttempts,
          options.signal,
          options.strictVerify,
        )
        if (confirmed.last) last = confirmed.last
        if (confirmed.ok) {
          log.ok(`free usage works on ${observedIp ?? rotated.proxy ?? "the new route"}`)
          await options.pool?.recordHealthy(rotated.proxy, { ip: observedIp }).catch(() => undefined)
          return {
            ok: true,
            proxy: rotated.proxy,
            ip: observedIp,
            engine: engine.name,
            probe: confirmed.last,
            attempts: attemptsTotal.value,
            initial,
            resetAt: null,
            trace: changed,
            lastEgress: lastLandedBox.value,
          }
        }

        if (
          observedIp &&
          (confirmed.last?.state === "exhausted" || confirmed.last?.state === "region")
        ) {
          seenIps.add(observedIp)
          if (engine.name === "tor") torExcludedIps.add(observedIp)
          await options.pool
            ?.recordExhausted(rotated.proxy, {
              ip: observedIp,
              retryAfterSec: confirmed.last?.retryAfter,
            })
            .catch(() => undefined)
        } else if (rotated.proxy) {
          if (observedIp && engine.name === "tor") torExcludedIps.add(observedIp)
          await options.pool
            ?.recordExhausted(rotated.proxy, {
              ip: observedIp,
              retryAfterSec: confirmed.last?.retryAfter,
            })
            .catch(() => undefined)
        }

        log.warn(
          `${engine.name}: still ${confirmed.last?.state ?? "unverified"}${
            confirmed.last?.retryAfter ? ` (retry-after ${confirmed.last.retryAfter}s)` : ""
          }`,
        )
        await engine.cleanup(hasMoreAttemptsOnEngine ? "retry" : "abort").catch(() => undefined)
      }
    }
    return null
  }

  const firstPass = await runPass()
  if (firstPass) return firstPass

  if (options.waitOnExhausted && !options.signal?.aborted) {
    const maxWaitMs = Math.max(1_000, options.maxWaitMs ?? 60_000)
    const retryWaitMs =
      last?.retryAfter && last.retryAfter > 0
        ? Math.min(maxWaitMs, last.retryAfter * 1000)
        : Math.min(maxWaitMs, 15_000)
    log.step(`all rotation engines exhausted; waiting ${Math.ceil(retryWaitMs / 1000)}s before retrying...`)
    await sleepAbortable(retryWaitMs, options.signal)
    if (!options.signal?.aborted) {
      const retryPass = await runPass()
      if (retryPass) return retryPass
    }
  }

  const retryAfter = last?.retryAfter ?? null
  return {
    ok: false,
    proxy: options.beforeProxy,
    ip: lastLandedBox.value?.ip ?? null,
    engine: null,
    probe: last,
    attempts: attemptsTotal.value,
    initial,
    resetAt: retryAfter ? Date.now() + retryAfter * 1000 : nextUtcMidnight(),
    trace: lastLandedBox.value?.trace ?? null,
    lastEgress: lastLandedBox.value,
  }
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new CancelledError()
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new CancelledError()
    await sleep(Math.min(500, deadline - Date.now()))
  }
}

async function waitForChange(
  trace: (proxy: string | null) => Promise<Trace | null>,
  proxy: string | null,
  beforeIp: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Trace | null> {
  const deadline = Date.now() + timeoutMs
  let last: Trace | null = null
  while (Date.now() < deadline) {
    if (signal?.aborted) break
    last = await trace(proxy)
    if (last?.ip) {
      if (beforeIp) {
        if (last.ip !== beforeIp) return last
      } else if (proxy !== null || last.warp !== "off") {
        return last
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 750))
  }
  return last
}

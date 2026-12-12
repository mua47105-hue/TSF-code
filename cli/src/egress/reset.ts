import type { Logger } from "../log"
import type { ProbeResult, Trace } from "../upstream"
import { nextUtcMidnight } from "../state"

export type EngineAvailability = { ok: boolean; detail: string }

export type RotationResult = {
  /** null means the engine changed the system route (WARP tunnel mode), so requests stay direct. */
  proxy: string | null
  ip?: string
}

export interface RotationEngine {
  readonly name: "warp" | "tor"
  available(): Promise<EngineAvailability>
  rotate(context: { beforeIp?: string; log: Logger; signal?: AbortSignal }): Promise<RotationResult>
  cleanup(): Promise<void>
}

export type RotateOptions = {
  engines: RotationEngine[]
  /** Probe the real API through a proxy (or directly with null). */
  probe: (proxy: string | null) => Promise<ProbeResult | null>
  trace: (proxy: string | null) => Promise<Trace | null>
  /** The proxy in use before the reset. */
  beforeProxy: string | null
  log: Logger
  verifyAttempts: number
  attemptsByEngine: Partial<Record<"warp" | "tor", number>>
  signal?: AbortSignal
  /** How long to wait for the trace address to change after a rotation. */
  changeTimeoutMs?: number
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
}

/**
 * Confirmation follows the desktop's ConfirmUsage: require two successful answers, and do not
 * let limited answers between successes erase them.
 */
export async function confirmQuota(
  probe: (proxy: string | null) => Promise<ProbeResult | null>,
  proxy: string | null,
  attempts: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; last: ProbeResult | null; successes: number }> {
  let successes = 0
  let last: ProbeResult | null = null
  for (let attempt = 1; attempt <= Math.max(2, attempts); attempt++) {
    if (signal?.aborted) break
    const result = await probe(proxy)
    if (result) last = result
    if (result?.state === "ok") {
      successes++
      if (successes >= 2) return { ok: true, last, successes }
      continue
    }
    // An unreachable or malformed probe is still a failure for reset purposes, but the next
    // attempt may catch the tunnel one second after it came up.
    if (attempt < attempts) continue
  }
  return { ok: false, last, successes }
}

/**
 * The Linux/macOS equivalent of the Windows reset console: verify the current address, then walk
 * the engine ladder (WARP, then Tor), rotating and re-verifying until free usage answers.
 */
export async function rotateEgress(options: RotateOptions): Promise<RotateOutcome> {
  const { log } = options
  const attemptsTotal = { value: 0 }
  let last: ProbeResult | null = null

  const initial = await options.probe(options.beforeProxy)
  last = initial
  if (initial?.state === "ok") {
    log.ok("free usage already works on the current address; nothing to rotate")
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

  // Trace the starting egress once before rotating; re-tracing a stopped proxy on every attempt wastes 15s.
  const initialTrace = await options.trace(options.beforeProxy)
  const fallbackTrace = !initialTrace && options.beforeProxy ? await options.trace(null) : null
  const beforeIp = initialTrace?.ip ?? fallbackTrace?.ip

  for (const engine of options.engines) {
    if (options.signal?.aborted) break
    const availability = await engine.available()
    if (!availability.ok) {
      log.warn(`${engine.name}: ${availability.detail}`)
      continue
    }

    const attempts = Math.max(1, options.attemptsByEngine[engine.name] ?? 3)
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (options.signal?.aborted) break
      attemptsTotal.value++
      log.step(`${engine.name} attempt ${attempt}/${attempts}${availability.detail ? ` (${availability.detail})` : ""}`)

      let rotated: RotationResult
      try {
        rotated = await engine.rotate({ beforeIp, log, signal: options.signal })
      } catch (error) {
        if (options.signal?.aborted) break
        const message = (error as Error).message
        log.warn(`${engine.name}: ${message}`)
        await engine.cleanup().catch(() => undefined)
        if (/managed/i.test(message)) break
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
      if (beforeIp && changed && changed.ip === beforeIp) {
        log.warn(`${engine.name}: the address did not change (${changed.ip}); rotating again`)
        await engine.cleanup().catch(() => undefined)
        continue
      }
      if (changed) log.step(`${engine.name} egress: ${changed.ip}${changed.loc ? ` (${changed.loc}/${changed.colo ?? ""})` : ""}`)

      log.step("checking free usage on the new address...")
      const confirmed = await confirmQuota(options.probe, rotated.proxy, options.verifyAttempts, options.signal)
      last = confirmed.last
      if (confirmed.ok) {
        log.ok(`free usage works on ${changed?.ip ?? rotated.proxy ?? "the new route"}`)
        return {
          ok: true,
          proxy: rotated.proxy,
          ip: changed?.ip ?? rotated.ip ?? null,
          engine: engine.name,
          probe: confirmed.last,
          attempts: attemptsTotal.value,
          initial,
          resetAt: null,
        }
      }

      log.warn(
        `${engine.name}: still ${confirmed.last?.state ?? "unverified"}${
          confirmed.last?.retryAfter ? ` (retry-after ${confirmed.last.retryAfter}s)` : ""
        }`,
      )
      await engine.cleanup().catch(() => undefined)
    }
  }

  const retryAfter = last?.retryAfter ?? null
  return {
    ok: false,
    proxy: options.beforeProxy,
    ip: null,
    engine: null,
    probe: last,
    attempts: attemptsTotal.value,
    initial,
    resetAt: retryAfter ? Date.now() + retryAfter * 1000 : nextUtcMidnight(),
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

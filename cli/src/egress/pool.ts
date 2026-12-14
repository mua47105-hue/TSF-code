import type { Config } from "../config"
import { updateState, type EgressHealthEntry, type State } from "../state"
import { normalizeProxy } from "../transport"

export type ProxyHealth = EgressHealthEntry

export type EgressPoolOptions = {
  config?: Config
  proxyPool?: string[]
  warpProxy?: string | null
  torProxy?: string | null
  state?: State
  persist?: boolean
  baseCooldownMs?: number
  maxCooldownMs?: number
  seenIps?: Iterable<string>
}

const DIRECT_KEY = "direct"
const DEFAULT_BASE_COOLDOWN_MS = 60_000
const DEFAULT_MAX_COOLDOWN_MS = 15 * 60_000
const MAX_PERSISTED_EXHAUSTED_IPS = 256
const MAX_IP_COOLDOWN_MS = 24 * 60 * 60_000
const NYM_USER_RE = /^nym\d+$/
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

/** Strips Tor stream-isolation credentials (`nym<N>:x@`) on loopback proxies so all generations share one key. */
export function stripTorNymAuth(proxy: string): string {
  const normalized = normalizeProxy(proxy)
  try {
    const url = new URL(normalized)
    const hostname = url.hostname.toLowerCase()
    if (LOOPBACK_HOSTS.has(hostname) && NYM_USER_RE.test(url.username) && url.password === "x") {
      const host = hostname === "localhost" ? "127.0.0.1" : url.hostname
      const port = url.port ? `:${url.port}` : ""
      const path = url.pathname && url.pathname !== "/" ? url.pathname : ""
      return `${url.protocol}//${host}${port}${path}${url.search}${url.hash}`
    }
  } catch {
    // Fall back to normalized string when proxy is not a valid URL.
  }
  return normalized
}

export function pruneExhaustedIps(
  entries: Record<string, string> | undefined,
  now = Date.now(),
  maxEntries = MAX_PERSISTED_EXHAUSTED_IPS,
): Record<string, string> {
  if (!entries) return {}
  const active: Array<[string, string, number]> = []
  for (const [rawIp, iso] of Object.entries(entries)) {
    const ip = rawIp.trim()
    if (!ip || typeof iso !== "string") continue
    const until = Date.parse(iso)
    if (!Number.isFinite(until) || until <= now) continue
    active.push([ip, new Date(until).toISOString(), until])
  }
  if (active.length > maxEntries) {
    active.sort((a, b) => b[2] - a[2])
    active.length = maxEntries
  }
  const pruned: Record<string, string> = {}
  for (const [ip, iso] of active) pruned[ip] = iso
  return pruned
}

export function proxyHealthKey(proxy: string | null): string {
  if (!proxy || !proxy.trim()) return DIRECT_KEY
  return stripTorNymAuth(proxy)
}

export class EgressPool {
  readonly seenExhaustedIps: Set<string>
  private poolList: string[] = []
  private warpProxy: string | null = null
  private torProxy: string | null = null
  private health = new Map<string, ProxyHealth>()
  private exhaustedIpExpiries = new Map<string, string>()
  private clearedIps = new Set<string>()
  private dirtyKeys = new Set<string>()
  private lastTriedAt = new Map<string, number>()
  private persist: boolean
  private baseCooldownMs: number
  private maxCooldownMs: number

  constructor(options: EgressPoolOptions = {}) {
    this.persist = options.persist ?? false
    this.baseCooldownMs = Math.max(1_000, options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS)
    this.maxCooldownMs = Math.max(this.baseCooldownMs, options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS)
    this.seenExhaustedIps = new Set(options.seenIps ?? [])

    const rawPool = options.proxyPool ?? options.config?.proxyPool ?? []
    this.setPoolProxies(rawPool)
    if (options.warpProxy !== undefined) this.setWarpProxy(options.warpProxy)
    if (options.torProxy !== undefined) this.setTorProxy(options.torProxy)
    if (options.state) this.loadFromState(options.state)
  }

  setPoolProxies(proxies: string[]): void {
    const seen = new Set<string>()
    const normalized: string[] = []
    for (const raw of proxies) {
      if (typeof raw !== "string" || !raw.trim()) continue
      const url = normalizeProxy(raw)
      if (!seen.has(url)) {
        seen.add(url)
        normalized.push(url)
      }
    }
    this.poolList = normalized
  }

  setWarpProxy(proxy: string | null): void {
    this.warpProxy = proxy && proxy.trim() ? normalizeProxy(proxy) : null
  }

  setTorProxy(proxy: string | null): void {
    this.torProxy = proxy && proxy.trim() ? normalizeProxy(proxy) : null
  }

  poolProxies(): string[] {
    return [...this.poolList]
  }

  loadFromState(state: State, now = Date.now()): void {
    if (state.egressHealth) {
      for (const [key, entry] of Object.entries(state.egressHealth)) {
        if (!entry) continue
        this.health.set(key, { ...entry })
      }
    }
    const validIps = pruneExhaustedIps(state.exhaustedIps, now)
    for (const [ip, iso] of Object.entries(validIps)) {
      this.exhaustedIpExpiries.set(ip, iso)
      this.seenExhaustedIps.add(ip)
    }
  }

  markIpExhausted(
    ip: string,
    details: { retryAfterSec?: number | null; cooldownMs?: number } = {},
  ): void {
    const clean = ip?.trim()
    if (!clean) return
    this.clearedIps.delete(clean)
    this.seenExhaustedIps.add(clean)
    const now = Date.now()
    let ttlMs = details.cooldownMs
    if (ttlMs === undefined) {
      if (details.retryAfterSec !== undefined && details.retryAfterSec !== null && details.retryAfterSec > 0) {
        ttlMs = Math.min(MAX_IP_COOLDOWN_MS, Math.max(1_000, details.retryAfterSec * 1000))
      } else {
        ttlMs = this.maxCooldownMs
      }
    }
    const iso = new Date(now + Math.max(1_000, ttlMs)).toISOString()
    this.exhaustedIpExpiries.set(clean, iso)
  }

  hasSeenExhaustedIp(ip: string | null | undefined, now = Date.now()): boolean {
    if (!ip) return false
    const clean = ip.trim()
    if (!clean) return false
    const expiryIso = this.exhaustedIpExpiries.get(clean)
    if (expiryIso) {
      const until = Date.parse(expiryIso)
      if (!Number.isFinite(until) || until <= now) {
        this.exhaustedIpExpiries.delete(clean)
        this.seenExhaustedIps.delete(clean)
        return false
      }
    }
    return this.seenExhaustedIps.has(clean)
  }

  exhaustedIpsSnapshot(now = Date.now()): Record<string, string> {
    const raw: Record<string, string> = {}
    for (const [ip, iso] of this.exhaustedIpExpiries.entries()) raw[ip] = iso
    const pruned = pruneExhaustedIps(raw, now)
    // Sync internal maps with pruned set so stale entries do not accumulate in memory.
    for (const ip of this.exhaustedIpExpiries.keys()) {
      if (!Object.hasOwn(pruned, ip)) {
        this.exhaustedIpExpiries.delete(ip)
        this.seenExhaustedIps.delete(ip)
      }
    }
    return pruned
  }

  mergeExhaustedIpsInto(existing: Record<string, string> | undefined, now = Date.now()): Record<string, string> {
    const merged: Record<string, string> = { ...pruneExhaustedIps(existing, now) }
    for (const ip of this.clearedIps) delete merged[ip]
    const mine = this.exhaustedIpsSnapshot(now)
    for (const [ip, iso] of Object.entries(mine)) {
      const prev = merged[ip]
      if (!prev || Date.parse(iso) > Date.parse(prev)) merged[ip] = iso
    }
    return pruneExhaustedIps(merged, now)
  }

  getHealth(proxy: string | null): ProxyHealth | undefined {
    return this.health.get(proxyHealthKey(proxy))
  }

  snapshot(): Record<string, ProxyHealth> {
    const out: Record<string, ProxyHealth> = {}
    for (const [key, entry] of this.health.entries()) {
      out[key] = { ...entry }
    }
    return out
  }

  dirtySnapshot(): Record<string, ProxyHealth> {
    const out: Record<string, ProxyHealth> = {}
    for (const key of this.dirtyKeys) {
      const entry = this.health.get(key)
      if (entry) out[key] = { ...entry }
    }
    return out
  }

  cooldownRemainingMs(proxy: string | null, now = Date.now()): number {
    const entry = this.health.get(proxyHealthKey(proxy))
    if (!entry?.cooldownUntil) return 0
    const until = Date.parse(entry.cooldownUntil)
    if (!Number.isFinite(until)) return 0
    return Math.max(0, until - now)
  }

  isCoolingDown(proxy: string | null, now = Date.now()): boolean {
    return this.cooldownRemainingMs(proxy, now) > 0
  }

  async recordExhausted(
    proxy: string | null,
    details: { ip?: string | null; retryAfterSec?: number | null; cooldownMs?: number } = {},
  ): Promise<void> {
    const key = proxyHealthKey(proxy)
    const now = Date.now()
    const prev = this.health.get(key)
    const failures = (prev?.failures ?? 0) + 1
    let cooldownMs = details.cooldownMs
    if (cooldownMs === undefined) {
      if (details.retryAfterSec !== undefined && details.retryAfterSec !== null && details.retryAfterSec > 0) {
        cooldownMs = Math.min(Math.max(this.maxCooldownMs, 30 * 60_000), details.retryAfterSec * 1000)
      } else {
        cooldownMs = Math.min(this.maxCooldownMs, this.baseCooldownMs * 2 ** (failures - 1))
      }
    }
    const next: ProxyHealth = {
      ...prev,
      failures,
      cooldownUntil: new Date(now + Math.max(1_000, cooldownMs)).toISOString(),
    }
    if (details.ip && details.ip.trim()) {
      next.ip = details.ip.trim()
      this.markIpExhausted(next.ip, {
        retryAfterSec: details.retryAfterSec,
        cooldownMs: details.cooldownMs ?? cooldownMs,
      })
    }
    this.health.set(key, next)
    this.dirtyKeys.add(key)
    this.lastTriedAt.set(key, now)

    if (this.persist) {
      await updateState((state) => {
        state.egressHealth = { ...(state.egressHealth ?? {}), [key]: next }
        state.exhaustedIps = this.mergeExhaustedIpsInto(state.exhaustedIps, now)
      }).catch(() => undefined)
    }
  }

  async recordHealthy(proxy: string | null, details: { ip?: string | null } = {}): Promise<void> {
    const key = proxyHealthKey(proxy)
    const now = Date.now()
    const prev = this.health.get(key)
    const ip = details.ip && details.ip.trim() ? details.ip.trim() : prev?.ip
    if (ip) {
      this.seenExhaustedIps.delete(ip)
      this.exhaustedIpExpiries.delete(ip)
      this.clearedIps.add(ip)
    }

    const next: ProxyHealth = {
      ...(ip ? { ip } : {}),
      failures: 0,
      lastOkAt: new Date(now).toISOString(),
    }
    this.health.set(key, next)
    this.dirtyKeys.add(key)
    this.lastTriedAt.set(key, now)

    if (this.persist) {
      await updateState((state) => {
        state.egressHealth = { ...(state.egressHealth ?? {}), [key]: next }
        state.exhaustedIps = this.mergeExhaustedIpsInto(state.exhaustedIps, now)
      }).catch(() => undefined)
    }
  }

  nextHealthyPoolProxy(options: { exclude?: Iterable<string | null>; now?: number } = {}): string | null {
    return this.nextHealthyProxy({ ...options, poolOnly: true })
  }

  nextHealthyProxy(
    options: {
      exclude?: Iterable<string | null>
      poolOnly?: boolean
      now?: number
    } = {},
  ): string | null {
    const now = options.now ?? Date.now()
    const excluded = new Set<string>()
    if (options.exclude) {
      for (const item of options.exclude) excluded.add(proxyHealthKey(item))
    }

    const candidates: string[] = [...this.poolList]
    if (!options.poolOnly) {
      if (this.warpProxy && !candidates.includes(this.warpProxy)) candidates.push(this.warpProxy)
      if (this.torProxy && !candidates.includes(this.torProxy)) candidates.push(this.torProxy)
    }

    const available = candidates.filter((proxy) => {
      const key = proxyHealthKey(proxy)
      if (excluded.has(key)) return false
      return !this.isCoolingDown(proxy, now)
    })
    if (available.length === 0) return null

    // Prefer proxies whose last known IP is not in seenExhaustedIps (ignoring expired entries).
    const freshIpCandidates = available.filter((proxy) => {
      const knownIp = this.health.get(proxyHealthKey(proxy))?.ip
      return !knownIp || !this.hasSeenExhaustedIp(knownIp, now)
    })
    const pool = freshIpCandidates.length > 0 ? freshIpCandidates : available

    // Pick the least-recently-tried candidate (preserving pool order for untried proxies).
    let best = pool[0]
    let bestTime = this.lastTriedAt.get(proxyHealthKey(best)) ?? 0
    for (let i = 1; i < pool.length; i++) {
      const candidate = pool[i]
      const triedAt = this.lastTriedAt.get(proxyHealthKey(candidate)) ?? 0
      if (triedAt < bestTime) {
        best = candidate
        bestTime = triedAt
      }
    }
    this.lastTriedAt.set(proxyHealthKey(best), now)
    return best
  }
}

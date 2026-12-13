import { readFile, writeFile, rename, mkdir, rm, open, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { statePath } from "./paths"

export type QuotaRecord = {
  state: string
  status: number
  model: string | null
  retryAfter: number | null
  checkedAt: number
}

export type EgressRecord = {
  ip: string
  loc?: string
  colo?: string
  warp?: string
  kind: "direct" | "warp" | "tor" | "proxy"
  proxy: string | null
}

export type TorRecord = {
  pid: number
  proxy: string
  dataDir: string
  startedAt: number
  controlPort?: number
}

export type EgressHealthEntry = {
  ip?: string
  cooldownUntil?: string
  failures?: number
  lastOkAt?: string
}

export type State = {
  /** The proxy the reset flow proved to work. Cleared when a direct connection is proven. */
  proxy: string | null
  egress: EgressRecord | null
  verifiedAt: number | null
  quota: QuotaRecord | null
  /** When the free window is expected to reopen (UTC midnight, or `retry-after`). */
  resetAt: number | null
  /** Timestamp of the last reset that could not restore free usage. */
  failedResetAt: number | null
  tor: TorRecord | null
  /** ISO timestamp until which WARP registration/connect should be skipped after rate limiting. */
  warpCooldownUntil?: string | null
  /** Consecutive WARP rate-limit/failure count used for exponential backoff. */
  warpConsecutiveFailures?: number
  /** Per-egress health & cooldown tracking keyed by normalized proxy URL or "direct". */
  egressHealth?: Record<string, EgressHealthEntry>
  /** Exhausted egress IPs mapped to ISO cooldown/expiry timestamps across CLI runs. */
  exhaustedIps?: Record<string, string>
  /** Burned Tor exit IPs remembered across CLI runs (bounded/pruned). */
  torExcludedIps?: string[]
  updatedAt: number
}

export const EMPTY_STATE: State = {
  proxy: null,
  egress: null,
  verifiedAt: null,
  quota: null,
  resetAt: null,
  failedResetAt: null,
  tor: null,
  warpCooldownUntil: null,
  warpConsecutiveFailures: 0,
  egressHealth: {},
  exhaustedIps: {},
  torExcludedIps: [],
  updatedAt: 0,
}

const LOCK_TIMEOUT_MS = 10_000
const STALE_LOCK_MS = 30_000

let processMutex: Promise<void> = Promise.resolve()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function tryBreakStaleLock(lockPath: string): Promise<boolean> {
  let stale = false
  try {
    const info = await stat(lockPath)
    const ageMs = Date.now() - info.mtimeMs
    if (ageMs > STALE_LOCK_MS) {
      stale = true
    } else if (ageMs > 500) {
      try {
        const raw = await readFile(lockPath, "utf8")
        const parsed = JSON.parse(raw) as { pid?: number }
        if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
          stale = true
        }
      } catch {
        // Lockfile may be mid-write by another process; do not remove prematurely.
      }
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
  if (!stale) return false

  // Atomically rename before unlinking so two waiters cannot break a third waiter's newly created lock.
  const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomUUID()}`
  try {
    await rename(lockPath, stalePath)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
  }
  await rm(stalePath, { force: true }).catch(() => {})
  return true
}

async function withStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = processMutex
  let releaseMutex!: () => void
  processMutex = new Promise<void>((resolve) => {
    releaseMutex = resolve
  })
  await prev

  const path = statePath()
  const dir = dirname(path)
  const lockPath = join(dir, "state.json.lock")
  await mkdir(dir, { recursive: true })

  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let acquired = false
  try {
    while (Date.now() < deadline) {
      try {
        const handle = await open(lockPath, "wx")
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8")
        } finally {
          await handle.close()
        }
        acquired = true
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== "EEXIST") throw error
        if (await tryBreakStaleLock(lockPath)) continue
        const jitter = 15 + Math.floor(Math.random() * 25)
        await new Promise((resolve) => setTimeout(resolve, jitter))
      }
    }
    if (!acquired) {
      throw new Error(`timed out waiting for state lock: ${lockPath}`)
    }
    return await fn()
  } finally {
    if (acquired) {
      await rm(lockPath, { force: true }).catch(() => {})
    }
    releaseMutex()
  }
}

async function readStateFile(): Promise<State> {
  try {
    const text = await readFile(statePath(), "utf8")
    const parsed = JSON.parse(text)
    if (!isRecord(parsed)) return structuredClone(EMPTY_STATE)
    return { ...structuredClone(EMPTY_STATE), ...parsed } as State
  } catch {
    return structuredClone(EMPTY_STATE)
  }
}

async function writeStateAtomic(state: State): Promise<void> {
  const path = statePath()
  await mkdir(dirname(path), { recursive: true })
  state.updatedAt = Date.now()
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(state, null, 2) + "\n", "utf8")
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export async function loadState(): Promise<State> {
  return readStateFile()
}

export async function saveState(state: State): Promise<void> {
  await withStateLock(() => writeStateAtomic(state))
}

/**
 * Atomically reads, mutates, and persists `state.json` under a cross-process lockfile.
 * Returning a new State replaces the loaded one; returning void persists in-place mutations.
 */
export async function updateState(fn: (state: State) => State | void | Promise<State | void>): Promise<State> {
  return withStateLock(async () => {
    const current = await readStateFile()
    const maybeNext = await fn(current)
    const next = maybeNext ?? current
    await writeStateAtomic(next)
    return next
  })
}

/** The next UTC midnight, which is when the gateway's free window rolls over. */
export function nextUtcMidnight(from = Date.now()): number {
  const date = new Date(from)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
}

export function formatWindow(resetAt: number | null | undefined, now = Date.now()): string {
  if (!resetAt) return "unknown"
  const delta = Math.max(0, resetAt - now)
  const hours = Math.floor(delta / 3_600_000)
  const minutes = Math.floor((delta % 3_600_000) / 60_000)
  const stamp = new Date(resetAt).toISOString().replace(".000Z", "Z")
  return `${stamp} (in ${hours}h ${minutes}m)`
}

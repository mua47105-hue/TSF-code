import { readFile, writeFile, rename, mkdir, rm } from "node:fs/promises"
import { dirname } from "node:path"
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
  updatedAt: 0,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function loadState(): Promise<State> {
  try {
    const text = await readFile(statePath(), "utf8")
    const parsed = JSON.parse(text)
    if (!isRecord(parsed)) return { ...EMPTY_STATE }
    return { ...EMPTY_STATE, ...parsed } as State
  } catch {
    return { ...EMPTY_STATE }
  }
}

export async function saveState(state: State): Promise<void> {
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

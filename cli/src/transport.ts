import type { Config } from "./config"
import type { State } from "./state"
import { clientHeaders } from "./client"
import { normalizeApiKey, resolveApiKey, resolveApiKeySync } from "./commands/auth"

export { resolveApiKey, resolveApiKeySync }

export type ProxySource = {
  config: Config
  state: State
  /** --proxy value from the command line. */
  override?: string | null
  /** --direct disables every proxy source. */
  direct?: boolean
}

/**
 * Resolution order: explicit flag, the proxy the reset flow proved, user config, environment.
 * `--direct` wins over all of them.
 */
export function resolveProxy(source: ProxySource): string | null {
  if (source.direct) return null
  if (source.override) return normalizeProxy(source.override)
  if (source.state.proxy) return normalizeProxy(source.state.proxy)
  if (source.config.proxy) return normalizeProxy(source.config.proxy)
  const env = process.env.FOCUSCODE_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy
  if (env) return normalizeProxy(env)
  return null
}

export function normalizeProxy(value: string): string {
  const trimmed = value.trim()
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  return `http://${trimmed}`
}

export type Transport = {
  proxy: string | null
  timeoutMs?: number
  signal?: AbortSignal
}

export type FetchInit = RequestInit & { proxy?: string }

/** Bun's fetch accepts a per-request proxy; both HTTP proxies (WARP, Tor HTTP tunnel) work. */
export async function httpFetch(url: string, init: FetchInit = {}, transport: Transport): Promise<Response> {
  const signal = combineSignals(transport.timeoutMs, transport.signal)
  const options: FetchInit = { ...init, signal }
  if (transport.proxy) options.proxy = transport.proxy
  return fetch(url, options)
}

function combineSignals(timeoutMs: number | undefined, signal: AbortSignal | undefined): AbortSignal | undefined {
  const signals = [signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined].filter(
    (item): item is AbortSignal => item !== undefined,
  )
  if (signals.length === 0) return undefined
  if (signals.length === 1) return signals[0]
  return AbortSignal.any(signals)
}

export function upstreamHeaders(config: Config, extra: Record<string, string> = {}): Record<string, string> {
  const apiKey = resolveApiKeySync(config) ?? (normalizeApiKey(config.apiKey) || "public")
  return {
    Authorization: `Bearer ${apiKey}`,
    "User-Agent": config.userAgent,
    Accept: "application/json",
    ...clientHeaders(),
    ...extra,
  }
}

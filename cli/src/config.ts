import { randomUUID } from "node:crypto"
import { readFile, writeFile, rename, mkdir, rm } from "node:fs/promises"
import { dirname } from "node:path"
import { configPath } from "./paths"
import { DEFAULT_USER_AGENT } from "./version"

export const DEFAULT_BASE_URL = "https://opencode.ai/inference/openai/v1"
export const DEFAULT_CATALOG_URL = "https://opencode.ai/inference/v1/models"

/**
 * Preference order mirrors the app's signed-out default (packages/core/src/model.ts
 * PREFERRED_FREE): put the capable general models first so a fresh install starts on one.
 */
export const DEFAULT_MODELS = [
  "big-pickle",
  "deepseek-v4.1-flash-free",
  "iceman-free",
  "hy4-flash-free",
  "mimo-v2.6-flash-free",
  "nemotron-3.5-super-vl-free",
  "nemotron-3.5-lightning-free",
  "flint-v1.1-free",
  "seaglass-alpha-free",
  "muse-ember-1.1-free",
  "subq-savant-1.4-free",
]

export type Config = {
  baseUrl: string
  catalogUrl: string
  apiKey: string
  userAgent: string
  /** Explicit model id. `null` resolves from the catalog using `models` order. */
  model: string | null
  /** Preferred free models, tried in order. */
  models: string[]
  /** Manual proxy fallback. State from `reset` takes precedence unless `--proxy` or `--direct` is passed. */
  proxy: string | null
  /** Ordered list of upstream proxy URLs tried before WARP/Tor during egress rotation. */
  proxyPool: string[]
  /** Maximum egress rotations per turn/run before giving up (0..100). */
  maxRotations: number
  /** Keep waiting/retrying across cooldowns when all rotation engines are exhausted. */
  continuous: boolean
  /** Local forward HTTP/CONNECT proxy daemon settings (`focuscode proxy`). */
  proxyServer: { host: string; port: number }
  /** Rotate the egress automatically when a free-limit error is hit. */
  autoReset: boolean
  /**
   * Model transport. `opencode` drives the installed OpenCode client, which is the only
   * client the free gateway serves; `http` talks to the gateway directly and needs a key.
   */
  engine: "opencode" | "http"
  /** Explicit path to the opencode binary. `null` searches PATH and the usual install dirs. */
  enginePath: string | null
  /** Automatically download/install the managed opencode engine when missing. */
  autoInstallEngine?: boolean
  /** Agent profile passed to the engine. */
  agent: string | null
  yolo: boolean
  maxSteps: number
  historyChars: number
  gateway: { host: string; port: number; key: string | null }
  reset: { warpAttempts: number; torAttempts: number; verifyAttempts: number }
  tor: { httpPort: number }
  warp: { proxyPort: number }
  critic: { enabled: boolean; repair: boolean }
}

export const DEFAULTS: Config = {
  baseUrl: DEFAULT_BASE_URL,
  catalogUrl: DEFAULT_CATALOG_URL,
  apiKey: "public",
  userAgent: DEFAULT_USER_AGENT,
  model: null,
  models: DEFAULT_MODELS,
  proxy: null,
  proxyPool: [],
  maxRotations: 6,
  continuous: false,
  proxyServer: { host: "127.0.0.1", port: 4020 },
  autoReset: true,
  engine: "opencode",
  enginePath: null,
  autoInstallEngine: false,
  agent: null,
  yolo: false,
  maxSteps: 24,
  historyChars: 400_000,
  gateway: { host: "127.0.0.1", port: 4010, key: null },
  reset: { warpAttempts: 3, torAttempts: 3, verifyAttempts: 1 },
  tor: { httpPort: 9250 },
  warp: { proxyPort: 40000 },
  critic: { enabled: false, repair: false },
}

export class ConfigError extends Error {}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function merge<T extends Record<string, unknown>>(base: T, next: unknown): T {
  if (!isRecord(next)) return { ...base }
  const result: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(next)) {
    if (FORBIDDEN_KEYS.has(key) || !Object.hasOwn(base, key)) continue
    const current = (base as Record<string, unknown>)[key]
    result[key] = isRecord(current) && isRecord(value) ? merge(current, value) : value
  }
  return result as T
}

export async function loadConfig(): Promise<Config> {
  const path = configPath()
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch {
    return structuredClone(DEFAULTS)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new ConfigError(`config is not valid JSON: ${path} (${(error as Error).message})`)
  }
  const merged = merge(DEFAULTS as unknown as Record<string, unknown>, parsed) as unknown as Config
  if (!Array.isArray(merged.models)) merged.models = [...DEFAULT_MODELS]
  merged.models = merged.models.filter((item): item is string => typeof item === "string" && item.length > 0)
  if (!Array.isArray(merged.proxyPool)) merged.proxyPool = [...DEFAULTS.proxyPool]
  merged.proxyPool = merged.proxyPool
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim())
    .filter((item) => isValidProxyUrl(item))
  merged.maxRotations = clampInt(merged.maxRotations, 0, 100, DEFAULTS.maxRotations)
  if (typeof merged.continuous !== "boolean") merged.continuous = DEFAULTS.continuous
  merged.proxyServer = isRecord(merged.proxyServer)
    ? {
        host:
          typeof merged.proxyServer.host === "string" && merged.proxyServer.host.trim().length > 0
            ? merged.proxyServer.host.trim()
            : DEFAULTS.proxyServer.host,
        port: clampInt(merged.proxyServer.port, 1, 65535, DEFAULTS.proxyServer.port),
      }
    : { ...DEFAULTS.proxyServer }
  if (merged.engine !== "http" && merged.engine !== "opencode") merged.engine = DEFAULTS.engine
  if (typeof merged.enginePath !== "string" || merged.enginePath.trim() === "") merged.enginePath = null
  if (typeof merged.autoInstallEngine !== "boolean") merged.autoInstallEngine = DEFAULTS.autoInstallEngine
  if (typeof merged.agent !== "string" || merged.agent.trim() === "") merged.agent = null
  if (typeof merged.autoReset !== "boolean") merged.autoReset = DEFAULTS.autoReset
  if (typeof merged.yolo !== "boolean") merged.yolo = DEFAULTS.yolo
  merged.maxSteps = clampInt(merged.maxSteps, 1, 200, DEFAULTS.maxSteps)
  merged.historyChars = clampInt(merged.historyChars, 20_000, 2_000_000, DEFAULTS.historyChars)
  merged.gateway.port = clampInt(merged.gateway.port, 1, 65535, DEFAULTS.gateway.port)
  merged.tor.httpPort = clampInt(merged.tor.httpPort, 1, 65535, DEFAULTS.tor.httpPort)
  merged.warp.proxyPort = clampInt(merged.warp.proxyPort, 1, 65535, DEFAULTS.warp.proxyPort)
  merged.reset.warpAttempts = clampInt(merged.reset.warpAttempts, 1, 50, DEFAULTS.reset.warpAttempts)
  merged.reset.torAttempts = clampInt(merged.reset.torAttempts, 1, 50, DEFAULTS.reset.torAttempts)
  merged.reset.verifyAttempts = clampInt(merged.reset.verifyAttempts, 1, 50, DEFAULTS.reset.verifyAttempts)
  merged.critic = isRecord(merged.critic)
    ? {
        enabled: typeof merged.critic.enabled === "boolean" ? merged.critic.enabled : DEFAULTS.critic.enabled,
        repair: typeof merged.critic.repair === "boolean" ? merged.critic.repair : DEFAULTS.critic.repair,
      }
    : { ...DEFAULTS.critic }
  return merged
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

export async function saveConfig(config: Config): Promise<string> {
  const path = configPath()
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(config, null, 2) + "\n", "utf8")
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  return path
}

/** Dotted key access for `focuscode config get/set`. */
export function getKey(config: Config, key: string): unknown {
  let current: unknown = config
  for (const part of key.split(".")) {
    if (FORBIDDEN_KEYS.has(part)) return undefined
    if (!isRecord(current) && !Array.isArray(current)) return undefined
    if (Array.isArray(current)) {
      const index = Number(part)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined
      current = current[index]
      continue
    }
    if (!Object.hasOwn(current, part)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

type KeyValidator = (raw: string, parsed: unknown) => unknown

function expectBool(key: string): KeyValidator {
  return (_raw, parsed) => {
    if (typeof parsed !== "boolean") throw new ConfigError(`${key} must be a boolean (true or false)`)
    return parsed
  }
}

function expectInt(key: string, min: number, max: number): KeyValidator {
  return (_raw, parsed) => {
    if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new ConfigError(`${key} must be an integer between ${min} and ${max}`)
    }
    return parsed
  }
}

function expectNonEmptyString(key: string): KeyValidator {
  return (_raw, parsed) => {
    if (typeof parsed !== "string" || parsed.trim().length === 0) {
      throw new ConfigError(`${key} must be a non-empty string`)
    }
    return parsed.trim()
  }
}

function expectHttpUrl(key: string): KeyValidator {
  return (_raw, parsed) => {
    if (typeof parsed !== "string" || parsed.trim().length === 0) {
      throw new ConfigError(`${key} must be an http(s) URL`)
    }
    try {
      const url = new URL(parsed.trim())
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ConfigError(`${key} must use http:// or https://`)
      }
      return parsed.trim()
    } catch (error) {
      if (error instanceof ConfigError) throw error
      throw new ConfigError(`${key} must be a valid URL`)
    }
  }
}

const PROXY_PROTOCOLS = new Set(["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5h:"])

function isValidProxyUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return PROXY_PROTOCOLS.has(url.protocol) && Boolean(url.hostname)
  } catch {
    return false
  }
}

function validateProxyUrl(raw: string, key: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new ConfigError(`${key} entries must be non-empty proxy URLs`)
  if (!isValidProxyUrl(trimmed)) {
    throw new ConfigError(`${key} entry must be a valid http(s):// or socks:// URL with a host: ${trimmed}`)
  }
  return trimmed
}

function expectNullableString(key: string, allowNumeric = false): KeyValidator {
  return (raw, parsed) => {
    if (parsed === null) return null
    if (allowNumeric && typeof parsed === "number") return raw.trim()
    if (typeof parsed !== "string" || parsed.trim().length === 0) {
      throw new ConfigError(`${key} must be a non-empty string or null`)
    }
    return parsed.trim()
  }
}

const KEY_VALIDATORS: Record<string, KeyValidator> = {
  baseUrl: expectHttpUrl("baseUrl"),
  catalogUrl: expectHttpUrl("catalogUrl"),
  apiKey: (raw, parsed) => {
    if (typeof parsed === "number") return raw.trim()
    if (typeof parsed !== "string" || parsed.trim().length === 0) {
      throw new ConfigError("apiKey must be a non-empty string")
    }
    return parsed.trim()
  },
  userAgent: expectNonEmptyString("userAgent"),
  model: expectNullableString("model"),
  models: (_raw, parsed) => {
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || item.trim().length === 0)) {
      throw new ConfigError("models must be a JSON array of non-empty strings")
    }
    return parsed.map((item) => item.trim())
  },
  proxy: expectNullableString("proxy"),
  proxyPool: (_raw, parsed) => {
    const items = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "string"
        ? parsed.trim() === ""
          ? []
          : parsed.split(",").map((item) => item.trim())
        : null
    if (!items || items.some((item) => typeof item !== "string")) {
      throw new ConfigError("proxyPool must be a JSON array or comma-separated list of proxy URLs")
    }
    return items.map((item) => validateProxyUrl(item, "proxyPool"))
  },
  maxRotations: expectInt("maxRotations", 0, 100),
  continuous: expectBool("continuous"),
  "proxyServer.host": expectNonEmptyString("proxyServer.host"),
  "proxyServer.port": expectInt("proxyServer.port", 1, 65535),
  autoReset: expectBool("autoReset"),
  engine: (_raw, parsed) => {
    if (parsed !== "opencode" && parsed !== "http") {
      throw new ConfigError('engine must be "opencode" or "http"')
    }
    return parsed
  },
  enginePath: expectNullableString("enginePath"),
  autoInstallEngine: expectBool("autoInstallEngine"),
  agent: expectNullableString("agent"),
  yolo: expectBool("yolo"),
  maxSteps: expectInt("maxSteps", 1, 200),
  historyChars: expectInt("historyChars", 20_000, 2_000_000),
  "gateway.host": expectNonEmptyString("gateway.host"),
  "gateway.port": expectInt("gateway.port", 1, 65535),
  "gateway.key": expectNullableString("gateway.key", true),
  "reset.warpAttempts": expectInt("reset.warpAttempts", 1, 50),
  "reset.torAttempts": expectInt("reset.torAttempts", 1, 50),
  "reset.verifyAttempts": expectInt("reset.verifyAttempts", 1, 50),
  "tor.httpPort": expectInt("tor.httpPort", 1, 65535),
  "warp.proxyPort": expectInt("warp.proxyPort", 1, 65535),
  "critic.enabled": expectBool("critic.enabled"),
  "critic.repair": expectBool("critic.repair"),
}

export function setKey(config: Config, key: string, raw: string): void {
  const parts = key.split(".")
  if (parts.length === 0 || parts.some((part) => !part || FORBIDDEN_KEYS.has(part))) {
    throw new ConfigError(`unknown config path: ${key}`)
  }
  let current: Record<string, unknown> = config as unknown as Record<string, unknown>
  for (const part of parts.slice(0, -1)) {
    if (!Object.hasOwn(current, part)) throw new ConfigError(`unknown config path: ${key}`)
    const next = current[part]
    if (!isRecord(next)) throw new ConfigError(`unknown config path: ${key}`)
    current = next
  }
  const last = parts[parts.length - 1]
  if (!Object.hasOwn(current, last)) throw new ConfigError(`unknown config path: ${key}`)
  const parsed = parseValue(raw)
  const existing = current[last]
  if (isRecord(existing)) {
    if (!isRecord(parsed)) {
      throw new ConfigError(`${key} must be a JSON object`)
    }
    const updated: Record<string, unknown> = { ...existing }
    for (const [subKey, subVal] of Object.entries(parsed)) {
      if (FORBIDDEN_KEYS.has(subKey) || !Object.hasOwn(existing, subKey)) {
        throw new ConfigError(`unknown config path: ${key}.${subKey}`)
      }
      const subPath = `${key}.${subKey}`
      const subValidator = KEY_VALIDATORS[subPath]
      const subRaw = typeof subVal === "string" ? subVal : JSON.stringify(subVal)
      updated[subKey] = subValidator ? subValidator(subRaw, subVal) : subVal
    }
    current[last] = updated
    return
  }
  const validator = KEY_VALIDATORS[key]
  current[last] = validator ? validator(raw, parsed) : parsed
}

function parseValue(raw: string): unknown {
  if (raw === "true") return true
  if (raw === "false") return false
  if (raw === "null") return null
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw)
  if (raw.startsWith("[") || raw.startsWith("{")) {
    try {
      return JSON.parse(raw)
    } catch {
      return raw
    }
  }
  return raw
}

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { maskSecret } from "../client"
import type { Config } from "../config"
import { color, type Logger } from "../log"
import { configDir, configPath, displayPath } from "../paths"

export { maskSecret }

export type AuthData = {
  apiKey: string
  updatedAt?: string
}

export type ApiKeySource = "env" | "auth.json" | "config" | "none"

export type ResolvedApiKey = {
  apiKey: string | null
  source: ApiKeySource
}

export type AuthCommandInput = {
  config: Config
  log: Logger
  json: boolean
  action?: string
  key?: string
  login?: boolean
  proxy?: string | null
  positionals?: string[]
}

export function authPath(): string {
  return join(configDir(), "auth.json")
}

export function normalizeApiKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.toLowerCase() === "public") return null
  return trimmed
}

function parseAuthContent(raw: string): AuthData | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const key = normalizeApiKey(record.apiKey ?? record.key ?? record.token)
  if (!key) return null
  const updatedAt = typeof record.updatedAt === "string" ? record.updatedAt : undefined
  return { apiKey: key, ...(updatedAt ? { updatedAt } : {}) }
}

export async function loadAuth(): Promise<AuthData | null> {
  try {
    const raw = await readFile(authPath(), "utf8")
    return parseAuthContent(raw)
  } catch {
    return null
  }
}

export function loadAuthSync(): AuthData | null {
  try {
    const raw = readFileSync(authPath(), "utf8")
    return parseAuthContent(raw)
  } catch {
    return null
  }
}

export async function saveAuth(apiKey: string): Promise<string> {
  const normalized = normalizeApiKey(apiKey)
  if (!normalized) {
    throw new Error('API key cannot be empty or "public"')
  }
  const dir = configDir()
  const target = authPath()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, `.auth.${process.pid}.${Date.now()}.tmp`)
  const payload = JSON.stringify({ apiKey: normalized, updatedAt: new Date().toISOString() }, null, 2) + "\n"
  try {
    await writeFile(temp, payload, { encoding: "utf8", mode: 0o600 })
    await chmod(temp, 0o600)
    await rename(temp, target)
    await chmod(target, 0o600)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
  return target
}

export async function clearAuth(): Promise<boolean> {
  try {
    await rm(authPath())
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false
    throw error
  }
}

function configFallbackKey(config?: Config): string | null {
  if (!config) return null
  // loadConfig() copies OPENCODE_API_KEY into config.apiKey; env is checked separately first.
  return normalizeApiKey(config.apiKey)
}

export async function resolveApiKeyInfo(config: Config): Promise<ResolvedApiKey> {
  const fromEnv = normalizeApiKey(process.env.OPENCODE_API_KEY)
  if (fromEnv) return { apiKey: fromEnv, source: "env" }

  const stored = await loadAuth()
  if (stored?.apiKey) return { apiKey: stored.apiKey, source: "auth.json" }

  const fromConfig = configFallbackKey(config)
  if (fromConfig) return { apiKey: fromConfig, source: "config" }

  return { apiKey: null, source: "none" }
}

export async function resolveApiKey(config: Config): Promise<string | null> {
  const resolved = await resolveApiKeyInfo(config)
  return resolved.apiKey
}

export function resolveApiKeySync(config?: Config): string | null {
  const fromEnv = normalizeApiKey(process.env.OPENCODE_API_KEY)
  if (fromEnv) return fromEnv

  const stored = loadAuthSync()
  if (stored?.apiKey) return stored.apiKey

  return configFallbackKey(config)
}

async function promptSecret(prompt: string): Promise<string | null> {
  const stdin = process.stdin
  const out = process.stderr
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return null

  const wasRaw = Boolean(stdin.isRaw)
  out.write(prompt)

  return new Promise<string | null>((resolve) => {
    let value = ""
    let skippingEscape = false

    const cleanup = () => {
      stdin.removeListener("data", onData)
      try {
        stdin.setRawMode(wasRaw)
      } catch {}
      stdin.pause()
    }

    const finish = (result: string | null) => {
      cleanup()
      out.write("\n")
      resolve(result)
    }

    const eraseChars = (count: number) => {
      if (count <= 0) return
      out.write("\b \b".repeat(count))
    }

    const onData = (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8")
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!
        if (skippingEscape) {
          // End CSI / bracketed paste sequences on final byte (@-~) or ~.
          const code = ch.charCodeAt(0)
          if (code >= 0x40 && code <= 0x7e) skippingEscape = false
          continue
        }
        if (ch === "\u001b") {
          skippingEscape = true
          continue
        }
        if (ch === "\u0003") {
          finish(null)
          return
        }
        if (ch === "\u0004") {
          finish(value ? value.trim() : null)
          return
        }
        if (ch === "\r" || ch === "\n") {
          finish(value.trim())
          return
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1)
            eraseChars(1)
          }
          continue
        }
        if (ch === "\u0015") {
          if (value.length > 0) {
            eraseChars(value.length)
            value = ""
          }
          continue
        }
        if (ch.charCodeAt(0) >= 32) {
          value += ch
          out.write("*")
        }
      }
    }

    try {
      stdin.setRawMode(true)
    } catch {
      cleanup()
      resolve(null)
      return
    }
    stdin.resume()
    stdin.setEncoding("utf8")
    stdin.on("data", onData)
  })
}

async function readPipedKey(): Promise<string> {
  if (process.stdin.isTTY) return ""
  try {
    const text = await new Response(Bun.stdin.stream()).text()
    return text.trim().split(/\r?\n/)[0]?.trim() ?? ""
  } catch {
    return ""
  }
}

async function runAuthSet(input: AuthCommandInput, explicitKey?: string): Promise<number> {
  let rawKey = explicitKey
  if (rawKey === undefined) {
    if (process.stdin.isTTY && !input.json) {
      const entered = await promptSecret("Paste OpenCode API key/token: ")
      if (entered === null) {
        input.log.warn("cancelled")
        return 1
      }
      rawKey = entered
    } else {
      rawKey = await readPipedKey()
    }
  }

  const normalized = normalizeApiKey(rawKey)
  if (!normalized) {
    const message =
      explicitKey === undefined && !process.stdin.isTTY
        ? "no API key provided; run `focuscode auth set <key>` or run interactively in a TTY"
        : 'API key cannot be empty or "public"'
    if (input.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
    else input.log.error(message)
    return 1
  }

  const target = await saveAuth(normalized)
  const masked = maskSecret(normalized)
  const envOverrides = Boolean(normalizeApiKey(process.env.OPENCODE_API_KEY))
  if (input.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          path: target,
          maskedKey: masked,
          mode: input.config.engine,
          envOverrides,
        },
        null,
        2,
      ),
    )
  } else {
    input.log.ok(`saved API key (${masked}) to ${displayPath(target)} (0600)`)
    if (envOverrides) {
      input.log.warn("OPENCODE_API_KEY is set in the environment and takes precedence over auth.json")
    }
    input.log.info(
      `active engine mode: ${input.config.engine} (${
        input.config.engine === "http" ? "Authorization: Bearer ..." : "forwarded as OPENCODE_API_KEY"
      })`,
    )
  }
  return 0
}

async function runAuthStatus(input: AuthCommandInput): Promise<number> {
  const [resolved, stored] = await Promise.all([resolveApiKeyInfo(input.config), loadAuth()])
  const path = authPath()
  const modeDetail = resolved.apiKey
    ? input.config.engine === "http"
      ? "authenticated http (Bearer)"
      : "authenticated opencode (OPENCODE_API_KEY)"
    : "signed-out free tier (public)"

  if (input.json) {
    console.log(
      JSON.stringify(
        {
          authenticated: Boolean(resolved.apiKey),
          source: resolved.source,
          maskedKey: resolved.apiKey ? maskSecret(resolved.apiKey) : null,
          engine: input.config.engine,
          mode: modeDetail,
          authPath: path,
          authFileExists: stored !== null,
          updatedAt: stored?.updatedAt ?? null,
        },
        null,
        2,
      ),
    )
    return 0
  }

  const rows: [string, string][] = [
    ["status", resolved.apiKey ? color.green("authenticated") : color.dim("signed-out (public free tier)")],
    ["source", resolved.source],
    ["key", resolved.apiKey ? maskSecret(resolved.apiKey) : "none (using Bearer public)"],
    ["engine", `${input.config.engine} · ${modeDetail}`],
    ["auth file", `${displayPath(path)}${stored ? "" : " (not present)"}`],
  ]
  if (resolved.source === "config") {
    rows.push(["config file", displayPath(configPath())])
  }
  for (const [label, value] of rows) {
    console.log(`${color.dim(label.padEnd(11))} ${value}`)
  }
  return 0
}

async function runAuthClear(input: AuthCommandInput): Promise<number> {
  const removed = await clearAuth()
  const remaining = await resolveApiKeyInfo(input.config)
  const path = authPath()

  if (input.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          cleared: removed,
          path,
          remainingSource: remaining.source,
          remainingMaskedKey: remaining.apiKey ? maskSecret(remaining.apiKey) : null,
        },
        null,
        2,
      ),
    )
    return 0
  }

  if (removed) {
    input.log.ok(`removed stored API key from ${displayPath(path)}`)
  } else {
    input.log.info(`no stored API key at ${displayPath(path)}`)
  }
  if (remaining.source === "env") {
    input.log.warn("OPENCODE_API_KEY is still set in your environment")
  } else if (remaining.source === "config") {
    input.log.warn(`apiKey is still set in ${displayPath(configPath())}`)
  }
  return 0
}

async function runAuthLogin(input: AuthCommandInput): Promise<number> {
  const { engineEnv, findEngine } = await import("../engine/opencode")
  const binary = findEngine(input.config)
  if (!binary) {
    const message =
      'opencode binary is not installed; run `focuscode engine install` for OAuth login, or `focuscode auth set` to paste an API key.'
    if (input.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
    else input.log.error(message)
    return 1
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const message =
      'interactive `opencode auth login` requires a TTY; run `focuscode auth set <key>` to store an API key non-interactively.'
    if (input.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
    else input.log.error(message)
    return 1
  }

  const proxy = input.proxy !== undefined ? input.proxy : input.config.proxy
  const env = engineEnv(proxy ?? null, undefined, { config: input.config })
  const code = await new Promise<number>((resolve) => {
    const child = spawn(binary, ["auth", "login"], {
      stdio: "inherit",
      env,
    })
    child.on("error", () => resolve(127))
    child.on("close", (exit) => resolve(exit ?? 1))
  })
  return code
}

export async function commandAuth(input: AuthCommandInput): Promise<number> {
  const rawAction = input.action ?? input.positionals?.[0]
  const keyArg = input.key ?? input.positionals?.[1]

  let action: string
  if (rawAction) {
    action = rawAction.trim().toLowerCase()
  } else if (input.login) {
    action = "login"
  } else if (keyArg !== undefined) {
    action = "set"
  } else if (process.stdin.isTTY && !input.json) {
    action = "set"
  } else {
    action = "status"
  }

  switch (action) {
    case "set":
      return runAuthSet(input, keyArg)
    case "status":
      return runAuthStatus(input)
    case "clear":
    case "logout":
    case "remove":
      return runAuthClear(input)
    case "login":
      return runAuthLogin(input)
    default: {
      const message = `unknown auth action "${action}" (expected set, status, clear, or login)`
      if (input.json) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
      else input.log.error(message)
      return 1
    }
  }
}

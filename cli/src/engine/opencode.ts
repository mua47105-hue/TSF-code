import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { createInterface } from "node:readline"
import { normalizeApiKey, resolveApiKey, resolveApiKeySync } from "../commands/auth"
import type { Config } from "../config"
import { CancelledError, FreeLimitError, UpstreamError } from "../errors"
import { dataDir } from "../paths"
import { fileExists } from "../process"
import type { ProbeResult } from "../upstream"

export const DEFAULT_ENGINE_TIMEOUT_MS = 300_000
export const DEFAULT_PROBE_TIMEOUT_MS = 60_000

export type EngineInfo = {
  path: string
  version: string
}

export type EngineTools = {
  name: string
  input: string
  output: string
  error: boolean
}

export type EngineUsage = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cost: number
}

export type EngineResult = {
  sessionId: string | null
  text: string
  tools: EngineTools[]
  usage: EngineUsage
}

export type EngineHooks = {
  onText?(delta: string): void
  onReasoning?(delta: string): void
  onTool?(tool: EngineTools): void
  onStep?(): void
  onSessionId?(sessionId: string): void
}

export type EngineRunInput = {
  config: Config
  cwd: string
  prompt: string
  model: string
  sessionId?: string | null
  agent?: string
  auto?: boolean
  proxy: string | null
  signal?: AbortSignal
  /** Hard cap on the child process. 0 means no cap. */
  timeoutMs?: number
  /** Mark the OpenCode session archived so internal probes/gateway runs do not pollute user sessions. */
  archived?: boolean
  /**
   * Isolate OpenCode's `XDG_DATA_HOME` per worker so parallel `--standalone` runs never contend on SQLite/server startup.
   * `true` creates an ephemeral temp dir cleaned up in `finally`; a string uses a persistent slot directory.
   */
  isolatedXdg?: boolean | string
  hooks?: EngineHooks
}

export type RunEngineInput = EngineRunInput

export function stripEngineModelPrefix(model: string): string {
  return model.replace(/^opencode\//, "")
}

export function formatEngineModel(model: string): string {
  return `opencode/${stripEngineModelPrefix(model)}`
}

export function managedOpencodePath(): string {
  const binary = process.platform === "win32" ? "opencode.exe" : "opencode"
  return join(dataDir(), "bin", binary)
}

export function candidatePaths(): string[] {
  const binary = process.platform === "win32" ? "opencode.exe" : "opencode"
  const paths = [managedOpencodePath()]
  if (process.platform !== "win32") {
    paths.push("/usr/local/bin/opencode", "/opt/homebrew/bin/opencode")
  }
  const home = process.env.HOME?.trim()
  if (home) {
    paths.push(join(home, ".opencode", "bin", binary), join(home, ".local", "bin", binary))
  }
  return [...new Set(paths)]
}

function onPath(binary: string): string | null {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = join(dir, binary)
    if (fileExists(candidate)) return candidate
  }
  return null
}

/** Locate the installed OpenCode client, which is the only client the free gateway serves. */
export function findEngine(config: Config): string | null {
  if (config.enginePath) {
    if (fileExists(config.enginePath)) return config.enginePath
    return null
  }
  const fromEnv = process.env.FOCUSCODE_OPENCODE
  if (fromEnv && fileExists(fromEnv)) return fromEnv
  const binary = process.platform === "win32" ? "opencode.exe" : "opencode"
  const fromPath = onPath(binary)
  if (fromPath) return fromPath
  for (const candidate of candidatePaths()) if (fileExists(candidate)) return candidate
  return null
}

export const findOpencode = findEngine

export async function engineInfo(path: string): Promise<EngineInfo> {
  const version = await new Promise<string>((resolve) => {
    const child = spawn(path, ["--version"], { stdio: ["ignore", "pipe", "ignore"] })
    let out = ""
    child.stdout?.on("data", (chunk) => (out += String(chunk)))
    child.on("error", () => resolve("unknown"))
    child.on("close", () => resolve(out.trim().split("\n")[0] || "unknown"))
    setTimeout(() => child.kill("SIGKILL"), 8000).unref?.()
  })
  return { path, version: version.replace(/^opencode\s*/i, "") || "unknown" }
}

export function engineEnabled(config: Config): boolean {
  return config.engine !== "http"
}

/** Proxy and auth environment for the child. A null proxy means direct, which must unset inherited values. */
export function engineEnv(
  proxy: string | null,
  xdgDataHome?: string,
  options?: { apiKey?: string | null; config?: Config },
): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const keys = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]
  for (const key of keys) delete env[key]
  if (proxy) {
    for (const key of keys.slice(0, 3)) env[key] = proxy
    env.NO_PROXY = "127.0.0.1,localhost,::1"
    env.no_proxy = env.NO_PROXY
  }
  if (xdgDataHome) {
    env.XDG_DATA_HOME = xdgDataHome
  }
  const apiKey = normalizeApiKey(options?.apiKey) ?? resolveApiKeySync(options?.config)
  if (apiKey) {
    env.OPENCODE_API_KEY = apiKey
  } else if (env.OPENCODE_API_KEY !== undefined && !normalizeApiKey(env.OPENCODE_API_KEY)) {
    delete env.OPENCODE_API_KEY
  }
  env.OPENCODE_DISABLE_AUTOUPDATE = "1"
  return env
}

function segmentText(part: Record<string, unknown>, state: { id: string; length: number }): string {
  const id = typeof part.id === "string" ? part.id : ""
  const text = typeof part.text === "string" ? part.text : ""
  if (!text) return ""
  // Parts without an id cannot be de-duplicated; emit them whole rather than guess.
  if (!id) return text
  if (id === state.id) {
    if (text.length <= state.length) return ""
    const delta = text.slice(state.length)
    state.length = text.length
    return delta
  }
  state.id = id
  state.length = text.length
  return text
}

function isLimitText(value: string): boolean {
  return (
    value.includes("Free usage limit reached") ||
    value.includes("FreeUsageLimitError") ||
    value.includes("provider.free-limit") ||
    value.includes("QuotaExceeded")
  )
}

function emptyUsage(): EngineUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
}

function addUsage(total: EngineUsage, raw: unknown): void {
  if (typeof raw !== "object" || raw === null) return
  const value = raw as Record<string, unknown>
  const num = (input: unknown) => (typeof input === "number" && Number.isFinite(input) ? input : 0)
  total.input += num(value.input)
  total.output += num(value.output)
  total.reasoning += num(value.reasoning)
  const cache = (value.cache ?? {}) as Record<string, unknown>
  total.cacheRead += num(cache.read)
  total.cacheWrite += num(cache.write)
}

export async function runEngine(input: EngineRunInput): Promise<EngineResult> {
  if (input.signal?.aborted) throw new CancelledError()
  const binary = findEngine(input.config)
  if (!binary) throw new UpstreamError("the opencode client is not installed", 0, "")

  const args = ["run", "--standalone", "--format", "json", "--model", formatEngineModel(input.model)]
  if (input.archived) args.push("--archived")
  if (input.agent) args.push("--agent", input.agent)
  if (input.auto) args.push("--auto")
  if (input.sessionId) args.push("--session", input.sessionId)
  // `--` keeps a prompt that starts with a dash from being parsed as a flag.
  args.push("--", input.prompt)

  let xdgDataHome: string | undefined
  let ephemeralXdgDir: string | null = null
  if (typeof input.isolatedXdg === "string" && input.isolatedXdg.trim()) {
    xdgDataHome = input.isolatedXdg.trim()
    await mkdir(xdgDataHome, { recursive: true })
  } else if (input.isolatedXdg === true) {
    ephemeralXdgDir = await mkdtemp(join(tmpdir(), "focuscode-xdg-"))
    xdgDataHome = ephemeralXdgDir
  }

  const apiKey = await resolveApiKey(input.config)

  try {
    const child = spawn(binary, args, {
      cwd: input.cwd,
      env: engineEnv(input.proxy, xdgDataHome, { apiKey, config: input.config }),
      stdio: ["ignore", "pipe", "pipe"],
    })

    const result: EngineResult = { sessionId: null, text: "", tools: [], usage: emptyUsage() }
    const textState = { id: "", length: 0 }
    const reasoningState = { id: "", length: 0 }
    let stderr = ""
    // Held in an object so assignments from the stream callback are visible after the await.
    const diagnostics: {
      limit: { body: string; retryAfter: number | null } | null
      failure: { type: string; message: string } | null
    } = {
      limit: null,
      failure: null,
    }

    let killTimer: ReturnType<typeof setTimeout> | null = null
    const kill = () => {
      try {
        child.kill("SIGTERM")
      } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL")
          } catch {}
        }, 4000)
        killTimer.unref?.()
      }
    }
    if (input.signal) {
      if (input.signal.aborted) kill()
      else input.signal.addEventListener("abort", kill, { once: true })
    }
    const timeoutMs = input.timeoutMs ?? DEFAULT_ENGINE_TIMEOUT_MS
    let timedOut = false
    const timeout =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            kill()
          }, timeoutMs)
        : null
    timeout?.unref?.()

    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 65_536) stderr = stderr.slice(-32_768)
    })

    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })
    lines.on("line", (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      if (!trimmed.startsWith("{")) {
        // Human-readable diagnostics (the client prints these on some failures).
        if (isLimitText(trimmed)) {
          diagnostics.limit = { body: trimmed, retryAfter: diagnostics.limit?.retryAfter ?? null }
        }
        return
      }
      let event: Record<string, unknown>
      try {
        event = JSON.parse(trimmed) as Record<string, unknown>
      } catch {
        if (isLimitText(trimmed)) {
          diagnostics.limit = { body: trimmed, retryAfter: diagnostics.limit?.retryAfter ?? null }
        }
        return
      }
      const sessionId = event.sessionID
      if (typeof sessionId === "string") {
        if (result.sessionId !== sessionId) input.hooks?.onSessionId?.(sessionId)
        result.sessionId = sessionId
      }
      if (event.type === "error") {
        const raw = (event.error ?? {}) as Record<string, unknown>
        const type = typeof raw.type === "string" ? raw.type : "error"
        const message = typeof raw.message === "string" ? raw.message : trimmed
        const response =
          typeof raw.response === "object" && raw.response !== null ? (raw.response as Record<string, unknown>) : null
        const responseBody = typeof response?.body === "string" ? response.body : ""
        const retryAfterMs =
          typeof raw.retryAfterMs === "number" && Number.isFinite(raw.retryAfterMs) ? raw.retryAfterMs : null
        const retryAfter =
          retryAfterMs !== null && retryAfterMs > 0
            ? Math.ceil(retryAfterMs / 1000)
            : typeof raw.retryAfter === "number" && Number.isFinite(raw.retryAfter) && raw.retryAfter > 0
              ? Math.ceil(raw.retryAfter)
              : null
        const body =
          responseBody && !message.includes(responseBody) ? `${type}: ${message}\n${responseBody}` : `${type}: ${message}`
        if (type === "provider.free-limit" || isLimitText(`${type} ${message} ${responseBody}`)) {
          diagnostics.limit = { body, retryAfter: retryAfter ?? diagnostics.limit?.retryAfter ?? null }
        } else {
          diagnostics.failure = { type, message }
        }
        return
      }
      const part = (event.part ?? {}) as Record<string, unknown>
      switch (event.type) {
        case "text": {
          const delta = segmentText(part, textState)
          if (delta) {
            result.text += delta
            input.hooks?.onText?.(delta)
          }
          break
        }
        case "reasoning": {
          const delta = segmentText(part, reasoningState)
          if (delta) input.hooks?.onReasoning?.(delta)
          break
        }
        case "tool_use": {
          const state = (part.state ?? {}) as Record<string, unknown>
          const tool: EngineTools = {
            name: typeof part.tool === "string" ? part.tool : "tool",
            input: JSON.stringify(state.input ?? {}),
            output: typeof state.output === "string" ? state.output : "",
            error: state.status === "error",
          }
          result.tools.push(tool)
          input.hooks?.onTool?.(tool)
          break
        }
        case "step_start":
          input.hooks?.onStep?.()
          break
        case "step_finish":
          addUsage(result.usage, part.tokens)
          if (typeof part.cost === "number") result.usage.cost += part.cost
          break
        default:
          break
      }
    })

    let code = 1
    try {
      code = await new Promise<number>((resolve) => {
        child.on("error", () => resolve(127))
        child.on("close", (exit) => resolve(exit ?? 1))
      })
    } finally {
      if (timeout) clearTimeout(timeout)
      if (killTimer) clearTimeout(killTimer)
      input.signal?.removeEventListener("abort", kill)
      lines.close()
    }

    if (input.signal?.aborted) throw new CancelledError()
    if (timedOut) {
      throw new UpstreamError(`opencode timed out after ${Math.round(timeoutMs / 1000)}s`, 504, stderr)
    }

    const combined = `${result.text}\n${stderr}`
    if (diagnostics.limit) throw new FreeLimitError(429, diagnostics.limit.body, diagnostics.limit.retryAfter)
    if (code !== 0 && isLimitText(combined)) {
      throw new FreeLimitError(429, combined, null)
    }
    if (diagnostics.failure)
      throw new UpstreamError(
        `${diagnostics.failure.type}: ${diagnostics.failure.message}`,
        502,
        diagnostics.failure.message,
      )
    if (code !== 0) {
      const detail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400)
      throw new UpstreamError(`opencode exited with code ${code}${detail ? `: ${detail}` : ""}`, code, stderr)
    }

    return result
  } finally {
    if (ephemeralXdgDir) {
      await rm(ephemeralXdgDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export type EngineProbeOptions = {
  signal?: AbortSignal
  timeoutMs?: number
  isolatedXdg?: boolean | string
}

/** One model's answer through the client, in the shape the raw-gateway probe returns. */
export async function probeEngineModel(
  config: Config,
  model: string,
  proxy: string | null,
  cwd: string = process.cwd(),
  options: EngineProbeOptions = {},
): Promise<ProbeResult> {
  const cleanModel = stripEngineModelPrefix(model)
  try {
    const result = await runEngine({
      config,
      cwd,
      prompt: "Reply with exactly OK and nothing else.",
      model: cleanModel,
      proxy,
      archived: true,
      isolatedXdg: options.isolatedXdg ?? true,
      timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      signal: options.signal,
    })
    return { state: "ok", status: 200, model: cleanModel, retryAfter: null, body: result.text.slice(0, 200), at: Date.now() }
  } catch (error) {
    if (error instanceof FreeLimitError) {
      return {
        state: "exhausted",
        status: 429,
        model: cleanModel,
        retryAfter: error.retryAfter,
        body: error.body.slice(0, 300),
        at: Date.now(),
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    return {
      state: message.includes("Model unavailable") ? "offline" : "error",
      status: error instanceof UpstreamError ? error.status : 0,
      model: cleanModel,
      retryAfter: null,
      body: message.slice(0, 300),
      at: Date.now(),
    }
  }
}

export type EngineQuotaProbeOptions = {
  cwd?: string
  /** Exact target model to probe; when set, never silently falls back to another model. */
  targetModel?: string
  candidates?: string[]
  signal?: AbortSignal
  timeoutMs?: number
  limit?: number
  stopOnExhausted?: boolean
  isolatedXdg?: boolean | string
}

/**
 * Quota verification through the client rather than the raw gateway. The gateway refuses
 * replays, so "does the free tier answer?" can only be answered by the client itself.
 */
export function engineQuotaProbe(
  config: Config,
  cwdOrOptions: string | EngineQuotaProbeOptions = process.cwd(),
  extraOptions: Omit<EngineQuotaProbeOptions, "cwd"> = {},
): (proxy: string | null) => Promise<ProbeResult | null> {
  const opts: EngineQuotaProbeOptions =
    typeof cwdOrOptions === "string" ? { cwd: cwdOrOptions, ...extraOptions } : cwdOrOptions
  const cwd = opts.cwd ?? process.cwd()
  const pinnedTarget = opts.targetModel ? stripEngineModelPrefix(opts.targetModel) : ""
  const rawCandidates = pinnedTarget
    ? [pinnedTarget]
    : opts.candidates?.length
      ? opts.candidates
      : [...(config.model ? [config.model] : []), ...config.models]
  const unique = [...new Set(rawCandidates.map(stripEngineModelPrefix).filter(Boolean))]
  const models = pinnedTarget
    ? [pinnedTarget]
    : (unique.length > 0 ? unique : ["big-pickle"]).slice(0, Math.max(1, opts.limit ?? 5))
  const stopOnExhausted = opts.stopOnExhausted ?? true

  return async (proxy) => {
    if (opts.signal?.aborted) return null
    if (!findEngine(config)) {
      return {
        state: "error",
        status: 0,
        model: models[0],
        retryAfter: null,
        body: "the opencode client is not installed",
        at: Date.now(),
      }
    }
    let last: ProbeResult | null = null
    let exhausted: ProbeResult | null = null
    for (const model of models) {
      if (opts.signal?.aborted) break
      const result = await probeEngineModel(config, model, proxy, cwd, {
        signal: opts.signal,
        timeoutMs: opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        isolatedXdg: opts.isolatedXdg ?? true,
      })
      last = result
      if (pinnedTarget) return result
      if (result.state === "ok") return result
      if (result.state === "exhausted" || result.state === "region" || result.state === "auth") {
        if (stopOnExhausted) return result
        exhausted ??= result
      }
    }
    return exhausted ?? last
  }
}

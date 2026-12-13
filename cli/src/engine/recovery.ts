import type { Config } from "../config"
import { CancelledError, FreeLimitError, ResetError, UpstreamError } from "../errors"
import { EgressPool } from "../egress/pool"
import { rotate } from "../egress/service"
import type { Logger } from "../log"
import type { Runtime } from "../runtime"
import type { State } from "../state"
import type { ChatMessage } from "../upstream"
import { runEngine, stripEngineModelPrefix, type EngineHooks, type EngineResult, type EngineTools } from "./opencode"

export type RecoveryResetOutcome = {
  ok: boolean
  proxy: string | null
  ip?: string | null
  engine?: string | null
  retryAfter?: number | null
  detail?: string
}

export type RecoveryCoordinator = {
  proxy: string | null
  seenIps: Set<string>
  rotate(
    failedProxy: string | null,
    runReset: (seenIps: Set<string>) => Promise<RecoveryResetOutcome>,
    signal?: AbortSignal,
  ): Promise<{ outcome: RecoveryResetOutcome; reusedExisting: boolean }>
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new CancelledError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CancelledError())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Coordinates egress rotations across concurrent workers so simultaneous 429s coalesce
 * onto a single rotation instead of tearing down a freshly rotated tunnel mid-flight.
 * An individual caller's AbortSignal only rejects that caller without aborting shared rotation.
 */
export function createRecoveryCoordinator(initialProxy: string | null = null): RecoveryCoordinator {
  const seenIps = new Set<string>()
  let active: Promise<RecoveryResetOutcome> | null = null
  const coordinator: RecoveryCoordinator = {
    proxy: initialProxy,
    seenIps,
    async rotate(failedProxy, runReset, signal) {
      if (signal?.aborted) throw new CancelledError()
      if (!active && coordinator.proxy !== failedProxy) {
        return {
          outcome: {
            ok: true,
            proxy: coordinator.proxy,
            detail: "adopted freshly rotated egress from sibling worker",
          },
          reusedExisting: true,
        }
      }
      const joinedExisting = Boolean(active)
      if (!active) {
        active = runReset(seenIps)
          .then((outcome) => {
            if (outcome.ok) {
              coordinator.proxy = outcome.proxy
            }
            if (outcome.ip) seenIps.add(outcome.ip)
            return outcome
          })
          .finally(() => {
            active = null
          })
      }
      const outcome = await raceWithAbort(active, signal)
      if (joinedExisting && outcome.ok && outcome.proxy !== failedProxy) {
        return { outcome, reusedExisting: true }
      }
      return { outcome, reusedExisting: false }
    },
  }
  return coordinator
}

export type EngineRecoveryInput = {
  config: Config
  state?: State
  runtime?: Runtime
  pool?: EgressPool
  cwd: string
  prompt: string
  model: string
  sessionId?: string | null
  sessionMessages?: ChatMessage[]
  agent?: string
  auto?: boolean
  proxy: string | null
  signal?: AbortSignal
  timeoutMs?: number
  archived?: boolean
  isolatedXdg?: boolean | string
  hooks?: EngineHooks
  log?: Logger
  maxRotations?: number
  continuous?: boolean
  autoReset?: boolean
  maxTransientRetries?: number
  backoffBaseMs?: number
  cooldownMaxSec?: number
  seenIps?: Set<string>
  coordinator?: RecoveryCoordinator
  attempts?: { warp?: number; tor?: number; pool?: number }
  reset?: (context: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => Promise<RecoveryResetOutcome>
  onProxyChange?: (proxy: string | null) => void
  onNotice?: (message: string) => void
}

export type EngineRecoveryResult = {
  result: EngineResult
  proxy: string | null
  rotationsUsed: number
  transientRetries: number
  continuousWaits: number
  usedEphemeralXdg: boolean
  lastIp: string | null
}

export type HttpRecoveryInput<T> = {
  config: Config
  state?: State
  runtime?: Runtime
  pool?: EgressPool
  log?: Logger
  model: string
  proxy: string | null
  signal?: AbortSignal
  maxRotations?: number
  continuous?: boolean
  autoReset?: boolean
  maxTransientRetries?: number
  backoffBaseMs?: number
  cooldownMaxSec?: number
  initialRotations?: number
  seenIps?: Set<string>
  coordinator?: RecoveryCoordinator
  attempts?: { warp?: number; tor?: number; pool?: number }
  reset?: (context: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => Promise<RecoveryResetOutcome>
  onProxyChange?: (proxy: string | null) => void
  onNotice?: (message: string) => void
  onFreeLimit?: (error: FreeLimitError) => void
  execute: (context: { proxy: string | null; attempt: number }) => Promise<T>
}

export type HttpRecoveryResult<T> = {
  result: T
  proxy: string | null
  rotationsUsed: number
  transientRetries: number
  continuousWaits: number
}

const STANDALONE_LOCK_PATTERNS = [
  "Standalone server exited before reporting readiness",
  "database is locked",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "resource temporarily unavailable",
]

const SESSION_MISSING_PATTERNS = [
  "session not found",
  "no such session",
  "unknown session",
]

const NON_TRANSIENT_PATTERNS = [
  "Model unavailable",
  "Model is unavailable",
  "provider.no-route",
  "Region not supported",
  "RegionError",
  "Unauthorized",
  "Forbidden",
  "Invalid API key",
]

const TRANSIENT_MESSAGE_PATTERNS = [
  "timed out",
  "timeout",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "socket hang up",
  "fetch failed",
  "network error",
  "502",
  "503",
  "504",
  "Bad Gateway",
  "Service Unavailable",
  "Gateway Timeout",
  "Internal Server Error",
]

export function isStandaloneStartupError(error: unknown): boolean {
  const text = errorText(error)
  return STANDALONE_LOCK_PATTERNS.some((pattern) => text.includes(pattern))
}

export function isSessionNotFoundError(error: unknown): boolean {
  const lower = errorText(error).toLowerCase()
  return SESSION_MISSING_PATTERNS.some((pattern) => lower.includes(pattern))
}

export function isTransientEngineError(error: unknown): boolean {
  if (error instanceof CancelledError || (error instanceof Error && error.name === "AbortError")) return false
  if (error instanceof FreeLimitError) return false
  if (isStandaloneStartupError(error)) return true
  const text = errorText(error)
  if (NON_TRANSIENT_PATTERNS.some((pattern) => text.includes(pattern))) return false
  if (error instanceof UpstreamError) {
    if (error.status === 504 || error.status === 503 || error.status === 500 || error.status === 408 || error.status === 0) {
      return true
    }
    if (error.status === 400 || error.status === 401 || error.status === 403 || error.status === 404) {
      return false
    }
    return TRANSIENT_MESSAGE_PATTERNS.some((pattern) => text.toLowerCase().includes(pattern.toLowerCase()))
  }
  return TRANSIENT_MESSAGE_PATTERNS.some((pattern) => text.toLowerCase().includes(pattern.toLowerCase()))
}

export function isTransientHttpError(error: unknown): boolean {
  if (error instanceof CancelledError || (error instanceof Error && error.name === "AbortError")) return false
  if (error instanceof FreeLimitError || error instanceof ResetError) return false
  const text = errorText(error)
  if (NON_TRANSIENT_PATTERNS.some((pattern) => text.includes(pattern))) return false
  if (error instanceof UpstreamError) {
    if (error.status === 400 || error.status === 401 || error.status === 403 || error.status === 404) return false
    return error.status === 0 || error.status === 408 || error.status >= 500
  }
  return true
}

function errorText(error: unknown): string {
  if (error instanceof UpstreamError) return `${error.message}\n${error.body}`
  if (error instanceof Error) return error.message
  return String(error)
}

function shortError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error)
  return msg.replace(/\s+/g, " ").trim().slice(0, 120)
}

/**
 * Reconstructs conversation history from FocusCode `Session.messages` when switching into a clean
 * `XDG_DATA_HOME` mid-session or when an OpenCode session DB entry is missing.
 */
export function buildSessionContextPrompt(
  messages: ChatMessage[],
  currentPrompt: string,
  maxChars = 120_000,
): string {
  const trimmedCurrent = currentPrompt.trim()
  let prior = [...messages]
  const last = prior[prior.length - 1]
  if (last && last.role === "user" && last.content.trim() === trimmedCurrent) {
    prior = prior.slice(0, -1)
  }
  if (prior.length === 0) return currentPrompt

  const formatted: string[] = []
  for (const msg of prior) {
    if (msg.role === "system") continue
    if (msg.role === "user") {
      if (msg.content.trim()) formatted.push(`User:\n${msg.content.trim()}`)
      continue
    }
    if (msg.role === "assistant") {
      const parts: string[] = []
      if (msg.content?.trim()) parts.push(msg.content.trim())
      if (msg.tool_calls?.length) {
        for (const call of msg.tool_calls) {
          parts.push(`[tool_call ${call.function.name}: ${call.function.arguments.slice(0, 400)}]`)
        }
      }
      if (parts.length > 0) formatted.push(`Assistant:\n${parts.join("\n")}`)
      continue
    }
    if (msg.role === "tool") {
      const snippet = msg.content.trim().slice(0, 1_500)
      if (snippet) formatted.push(`Tool (${msg.tool_call_id}):\n${snippet}`)
    }
  }

  if (formatted.length === 0) return currentPrompt

  const budget = Math.max(4_000, maxChars - currentPrompt.length - 512)
  const kept: string[] = []
  let used = 0
  for (let i = formatted.length - 1; i >= 0; i--) {
    const entry = formatted[i]
    if (used + entry.length + 2 > budget && kept.length > 0) break
    kept.unshift(entry)
    used += entry.length + 2
  }

  return [
    "Continue the ongoing conversation below. Preserve all prior facts, constraints, and decisions.",
    "",
    "--- CONVERSATION HISTORY ---",
    kept.join("\n\n"),
    "",
    "--- CURRENT USER REQUEST ---",
    currentPrompt,
  ].join("\n")
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new CancelledError()
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new CancelledError())
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function jitteredBackoffMs(attempt: number, baseMs = 750): number {
  const jitter = 0.75 + Math.random() * 0.5
  return Math.max(1, Math.round(baseMs * 2 ** Math.max(0, attempt - 1) * jitter))
}

const DEFAULT_COOLDOWN_MAX_SEC = 900

function boundedCooldownSec(retryAfter: number | null | undefined, waitIndex: number, maxSec: number): number {
  const cap = Math.max(1, maxSec)
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    const requested = Math.ceil(retryAfter)
    if (requested <= cap) return requested
    const scaled = 120 * 2 ** Math.min(waitIndex, 3)
    return Math.min(cap, scaled)
  }
  const backoff = 15 * 2 ** Math.min(waitIndex, 6)
  return Math.max(1, Math.min(cap, backoff))
}

export type StreamRetryTracker = {
  beginAttempt: () => void
  markAttemptFailed: () => void
  onText: (delta: string) => void
  onReasoning: (delta: string) => void
  isDedupeResolved: () => boolean
}

/**
 * Deduplicates streamed text and reasoning across mid-turn retries without duplicating
 * partial prefixes on divergence or losing memory across multiple failed retries.
 */
export function createStreamRetryTracker(options: {
  onText?: (delta: string) => void
  onReasoning?: (delta: string) => void
  onNotice?: (message: string) => void
}): StreamRetryTracker {
  let previouslyStreamedText = ""
  let attemptText = ""
  let dedupeMode = false
  let dedupeResolved = false
  let bufferedDivergeNotice = false

  let previouslyStreamedReasoning = ""
  let attemptReasoning = ""
  let reasoningDedupeMode = false
  let reasoningDedupeResolved = false

  const beginAttempt = () => {
    attemptText = ""
    dedupeMode = previouslyStreamedText.length > 0
    dedupeResolved = !dedupeMode
    bufferedDivergeNotice = false

    attemptReasoning = ""
    reasoningDedupeMode = previouslyStreamedReasoning.length > 0
    reasoningDedupeResolved = !reasoningDedupeMode
  }

  const markAttemptFailed = () => {
    if (attemptText.length > 0) {
      if (!dedupeMode || dedupeResolved) {
        previouslyStreamedText = attemptText
      }
    }
    if (attemptReasoning.length > 0) {
      if (!reasoningDedupeMode || reasoningDedupeResolved) {
        previouslyStreamedReasoning = attemptReasoning
      }
    }
  }

  const onText = (delta: string) => {
    if (!delta) return
    attemptText += delta
    if (!dedupeMode || dedupeResolved) {
      options.onText?.(delta)
      return
    }
    if (previouslyStreamedText.startsWith(attemptText)) {
      // Still inside the already-streamed prefix.
      return
    }
    if (attemptText.startsWith(previouslyStreamedText)) {
      dedupeResolved = true
      const tail = attemptText.slice(previouslyStreamedText.length)
      if (tail) options.onText?.(tail)
      return
    }
    // Diverged from previously streamed text: separate cleanly so we never concatenate onto a mismatched prefix.
    dedupeResolved = true
    if (!bufferedDivergeNotice) {
      bufferedDivergeNotice = true
      options.onNotice?.("retrying response after interruption...")
    }
    const separator = previouslyStreamedText.endsWith("\n\n")
      ? ""
      : previouslyStreamedText.endsWith("\n")
        ? "\n"
        : "\n\n"
    options.onText?.(`${separator}${attemptText}`)
  }

  const onReasoning = (delta: string) => {
    if (!delta) return
    attemptReasoning += delta
    if (!reasoningDedupeMode || reasoningDedupeResolved) {
      options.onReasoning?.(delta)
      return
    }
    if (previouslyStreamedReasoning.startsWith(attemptReasoning)) {
      return
    }
    if (attemptReasoning.startsWith(previouslyStreamedReasoning)) {
      reasoningDedupeResolved = true
      const tail = attemptReasoning.slice(previouslyStreamedReasoning.length)
      if (tail) options.onReasoning?.(tail)
      return
    }
    reasoningDedupeResolved = true
    const separator = previouslyStreamedReasoning.endsWith("\n") ? "" : "\n"
    options.onReasoning?.(`${separator}${attemptReasoning}`)
  }

  return {
    beginAttempt,
    markAttemptFailed,
    onText,
    onReasoning,
    isDedupeResolved: () => dedupeResolved,
  }
}

/**
 * Prevents duplicate streamed output on mid-turn retries:
 * - On an initial clean attempt, all text/reasoning/tools stream live.
 * - If a failed attempt already emitted output, a retry suppresses any identical leading
 *   prefix and only emits new text, or separates cleanly if output diverged.
 */
function createRetryAwareHooks(
  base: EngineHooks | undefined,
  onNotice?: (message: string) => void,
): {
  hooks: EngineHooks | undefined
  beginAttempt: () => void
  markAttemptFailed: () => void
  lastSessionId: () => string | null
} {
  let activeSessionId: string | null = null
  const emittedToolKeys = new Set<string>()
  let attemptToolKeys = new Set<string>()
  let hadPriorTools = false

  const streamTracker = createStreamRetryTracker({
    onText: base?.onText ? (delta) => base.onText?.(delta) : undefined,
    onReasoning: base?.onReasoning ? (delta) => base.onReasoning?.(delta) : undefined,
    onNotice,
  })

  const beginAttempt = () => {
    hadPriorTools = emittedToolKeys.size > 0
    attemptToolKeys = new Set<string>()
    streamTracker.beginAttempt()
  }

  const markAttemptFailed = () => {
    streamTracker.markAttemptFailed()
    for (const key of attemptToolKeys) emittedToolKeys.add(key)
  }

  if (!base) {
    return {
      hooks: {
        onSessionId: (id) => {
          activeSessionId = id
        },
      },
      beginAttempt,
      markAttemptFailed,
      lastSessionId: () => activeSessionId,
    }
  }

  const hooks: EngineHooks = {
    onSessionId: (id) => {
      activeSessionId = id
      base.onSessionId?.(id)
    },
    onStep: () => {
      base.onStep?.()
    },
    onReasoning: streamTracker.onReasoning,
    onTool: (tool: EngineTools) => {
      const key = `${tool.name}:${tool.input}:${tool.output}`
      attemptToolKeys.add(key)
      if (hadPriorTools && emittedToolKeys.has(key)) return
      base.onTool?.(tool)
    },
    onText: streamTracker.onText,
  }

  return {
    hooks,
    beginAttempt,
    markAttemptFailed,
    lastSessionId: () => activeSessionId,
  }
}

export function fromRuntimeReset(
  runtime: Runtime,
  attempts?: { warp?: number; tor?: number },
): (context: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => Promise<RecoveryResetOutcome> {
  return async ({ model, seenIps, signal }) => {
    const outcome = await runtime.reset({
      model,
      seenIps,
      attempts,
      signal,
    })
    return {
      ok: outcome.ok,
      proxy: outcome.proxy,
      ip: outcome.ip,
      engine: outcome.engine,
      retryAfter: outcome.probe?.retryAfter ?? null,
      detail: outcome.probe ? `free usage is still ${outcome.probe.state}` : "no probe result",
    }
  }
}

async function defaultResetCall(options: {
  config: Config
  state?: State
  runtime?: Runtime
  pool?: EgressPool
  proxy: string | null
  log?: Logger
  model: string
  seenIps: Set<string>
  attempts?: { warp?: number; tor?: number; pool?: number }
  signal?: AbortSignal
  reset?: (context: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => Promise<RecoveryResetOutcome>
}): Promise<RecoveryResetOutcome> {
  if (options.reset) {
    return options.reset({ model: options.model, seenIps: options.seenIps, signal: options.signal })
  }
  if (options.runtime) {
    const outcome = await options.runtime.reset({
      model: options.model,
      seenIps: options.seenIps,
      attempts: options.attempts,
      signal: options.signal,
    })
    return {
      ok: outcome.ok,
      proxy: outcome.proxy,
      ip: outcome.ip,
      engine: outcome.engine,
      retryAfter: outcome.probe?.retryAfter ?? null,
      detail: outcome.probe ? `free usage is still ${outcome.probe.state}` : "no probe result",
    }
  }
  if (options.state) {
    const outcome = await rotate({
      config: options.config,
      state: options.state,
      proxy: options.proxy,
      log: options.log,
      model: options.model,
      seenIps: options.seenIps,
      pool: options.pool,
      attempts: options.attempts,
      signal: options.signal,
    })
    return {
      ok: outcome.ok,
      proxy: outcome.proxy,
      ip: outcome.ip,
      engine: outcome.engine,
      retryAfter: outcome.probe?.retryAfter ?? null,
      detail: outcome.probe ? `free usage is still ${outcome.probe.state}` : "no probe result",
    }
  }
  return { ok: false, proxy: options.proxy, detail: "no rotation handler configured" }
}

/**
 * Unified 3-layer autonomous recovery orchestrator for `runEngine`.
 * CRITICAL INVARIANT: Never switches to a different model — strictly preserves `input.model`.
 */
export async function executeEngineWithRecovery(input: EngineRecoveryInput): Promise<EngineRecoveryResult> {
  const cleanModel = stripEngineModelPrefix(input.model)
  const maxRotations = Math.max(0, input.maxRotations ?? input.config.maxRotations ?? 6)
  const continuous = input.continuous ?? input.config.continuous ?? false
  const autoReset = input.autoReset ?? input.config.autoReset ?? true
  const maxTransientRetries = Math.max(0, input.maxTransientRetries ?? 2)
  const backoffBaseMs = input.backoffBaseMs ?? 750
  const cooldownMaxSec = input.cooldownMaxSec ?? DEFAULT_COOLDOWN_MAX_SEC
  const seenIps = input.coordinator?.seenIps ?? input.seenIps ?? new Set<string>()
  const pool =
    input.pool ??
    (input.state || input.runtime
      ? new EgressPool({ config: input.config, state: input.state ?? input.runtime?.state, persist: false, seenIps })
      : undefined)

  let currentProxy = input.coordinator ? input.coordinator.proxy : input.proxy
  let currentSessionId = input.sessionId ?? null
  let currentIsolatedXdg: boolean | string | undefined = input.isolatedXdg
  let transientRetries = 0
  let rotationsUsed = 0
  let continuousWaits = 0
  let lastIp: string | null = null

  const tracker = createRetryAwareHooks(input.hooks, input.onNotice)

  const performReset = async (failedProxy: string | null): Promise<RecoveryResetOutcome> => {
    const runReset = (sharedSeenIps: Set<string>, resetSignal?: AbortSignal) =>
      defaultResetCall({
        config: input.config,
        state: input.state,
        runtime: input.runtime,
        pool,
        proxy: failedProxy,
        log: input.log,
        model: cleanModel,
        seenIps: sharedSeenIps,
        attempts: input.attempts,
        signal: resetSignal,
        reset: input.reset,
      })

    if (input.coordinator) {
      // Do not pass a single caller's AbortSignal into the shared rotation; only reject that caller if it aborts.
      const coordinated = await input.coordinator.rotate(
        failedProxy,
        (sharedSeenIps) => runReset(sharedSeenIps, undefined),
        input.signal,
      )
      return coordinated.outcome
    }
    const outcome = await runReset(seenIps, input.signal)
    if (outcome.ip) seenIps.add(outcome.ip)
    return outcome
  }

  while (true) {
    if (input.signal?.aborted) throw new CancelledError()

    const useIsolatedContext = currentSessionId === null && Boolean(input.sessionMessages?.length)
    const effectivePrompt = useIsolatedContext
      ? buildSessionContextPrompt(input.sessionMessages!, input.prompt, input.config.historyChars)
      : input.prompt

    tracker.beginAttempt()
    try {
      const result = await runEngine({
        config: input.config,
        cwd: input.cwd,
        prompt: effectivePrompt,
        model: cleanModel,
        sessionId: currentSessionId,
        agent: input.agent,
        auto: input.auto,
        proxy: currentProxy,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
        archived: input.archived,
        isolatedXdg: currentIsolatedXdg,
        hooks: tracker.hooks,
      })

      return {
        result,
        proxy: currentProxy,
        rotationsUsed,
        transientRetries,
        continuousWaits,
        usedEphemeralXdg: currentIsolatedXdg === true,
        lastIp,
      }
    } catch (error) {
      if (error instanceof CancelledError || (error instanceof Error && error.name === "AbortError") || input.signal?.aborted) {
        throw error instanceof CancelledError ? error : new CancelledError()
      }

      tracker.markAttemptFailed()
      // Preserve discovered engine session ID when staying on the same XDG_DATA_HOME.
      const seenSessionId = tracker.lastSessionId()
      if (seenSessionId && currentIsolatedXdg !== true) {
        currentSessionId = seenSessionId
      }

      // Layer 2 & Layer 3: FreeLimitError -> egress rotation (strictly same model) -> continuous cooldown.
      if (error instanceof FreeLimitError) {
        if (!autoReset) throw error

        if (rotationsUsed < maxRotations) {
          rotationsUsed++
          input.onNotice?.(`free usage limit on ${cleanModel}; rotating egress (${rotationsUsed}/${maxRotations})...`)
          const failedProxy = currentProxy
          const outcome = await performReset(failedProxy)
          if (outcome.ok) {
            currentProxy = outcome.proxy
            lastIp = outcome.ip ?? lastIp
            input.onProxyChange?.(currentProxy)
            transientRetries = 0
            input.onNotice?.(`rotated to ${outcome.ip ?? outcome.proxy ?? "new egress"}; retrying ${cleanModel}`)
            continue
          }
          if (!continuous) {
            throw error
          }
          const waitSec = boundedCooldownSec(outcome.retryAfter ?? error.retryAfter, continuousWaits, cooldownMaxSec)
          continuousWaits++
          input.onNotice?.(
            `all egress rotations exhausted for ${cleanModel}; waiting ${waitSec}s cooldown (continuous mode)...`,
          )
          await sleepWithAbort(waitSec * 1000, input.signal)
          rotationsUsed = Math.max(0, maxRotations - 1)
          continue
        }

        if (continuous) {
          const waitSec = boundedCooldownSec(error.retryAfter, continuousWaits, cooldownMaxSec)
          continuousWaits++
          input.onNotice?.(
            `reached ${maxRotations} rotation(s) for ${cleanModel}; waiting ${waitSec}s cooldown (continuous mode)...`,
          )
          await sleepWithAbort(waitSec * 1000, input.signal)
          rotationsUsed = Math.max(0, maxRotations - 1)
          continue
        }

        throw error
      }

      // Missing/corrupted engine session: drop engineId and reconstruct from FocusCode Session.messages.
      if (isSessionNotFoundError(error) && currentSessionId !== null) {
        currentSessionId = null
        input.onNotice?.("engine session unavailable; reconstructing context from local session history...")
        continue
      }

      // Layer 1: Transient startup / network / 5xx errors with jittered backoff & isolated XDG fallback.
      if (isTransientEngineError(error) && transientRetries < maxTransientRetries) {
        transientRetries++
        if (isStandaloneStartupError(error) && !currentIsolatedXdg) {
          currentIsolatedXdg = true
          currentSessionId = null
          input.onNotice?.("opencode startup lock detected; retrying with isolated XDG_DATA_HOME...")
          continue
        }
        const delayMs = jitteredBackoffMs(transientRetries, backoffBaseMs)
        input.onNotice?.(
          `transient engine error (${shortError(error)}); retrying in ${(delayMs / 1000).toFixed(1)}s (${transientRetries}/${maxTransientRetries})...`,
        )
        await sleepWithAbort(delayMs, input.signal)
        continue
      }

      // Never switch models silently on Model unavailable / provider.no-route / permanent errors.
      throw error
    }
  }
}

/**
 * Unified 3-layer autonomous recovery orchestrator for direct HTTP upstream calls.
 * CRITICAL INVARIANT: Never switches to a different model — strictly preserves `input.model`.
 */
export async function executeHttpWithRecovery<T>(input: HttpRecoveryInput<T>): Promise<HttpRecoveryResult<T>> {
  const cleanModel = stripEngineModelPrefix(input.model)
  const maxRotations = Math.max(0, input.maxRotations ?? input.config.maxRotations ?? 6)
  const continuous = input.continuous ?? input.config.continuous ?? false
  const autoReset = input.autoReset ?? input.config.autoReset ?? true
  const maxTransientRetries = Math.max(0, input.maxTransientRetries ?? 2)
  const backoffBaseMs = input.backoffBaseMs ?? 1_000
  const cooldownMaxSec = input.cooldownMaxSec ?? DEFAULT_COOLDOWN_MAX_SEC
  const seenIps = input.coordinator?.seenIps ?? input.seenIps ?? new Set<string>()
  const pool =
    input.pool ??
    (input.state || input.runtime
      ? new EgressPool({ config: input.config, state: input.state ?? input.runtime?.state, persist: false, seenIps })
      : undefined)

  let currentProxy = input.coordinator ? input.coordinator.proxy : input.proxy
  let transientRetries = 0
  let rotationsUsed = 0
  let totalRotations = input.initialRotations ?? 0
  let continuousWaits = 0
  let attempt = 0

  const performReset = async (failedProxy: string | null): Promise<RecoveryResetOutcome> => {
    const runReset = (sharedSeenIps: Set<string>, resetSignal?: AbortSignal) =>
      defaultResetCall({
        config: input.config,
        state: input.state,
        runtime: input.runtime,
        pool,
        proxy: failedProxy,
        log: input.log,
        model: cleanModel,
        seenIps: sharedSeenIps,
        attempts: input.attempts,
        signal: resetSignal,
        reset: input.reset,
      })

    if (input.coordinator) {
      // Do not pass a single caller's AbortSignal into the shared rotation; only reject that caller if it aborts.
      const coordinated = await input.coordinator.rotate(
        failedProxy,
        (sharedSeenIps) => runReset(sharedSeenIps, undefined),
        input.signal,
      )
      return coordinated.outcome
    }
    const outcome = await runReset(seenIps, input.signal)
    if (outcome.ip) seenIps.add(outcome.ip)
    return outcome
  }

  while (true) {
    if (input.signal?.aborted) throw new CancelledError()
    attempt++

    try {
      const result = await input.execute({ proxy: currentProxy, attempt })
      return {
        result,
        proxy: currentProxy,
        rotationsUsed,
        transientRetries,
        continuousWaits,
      }
    } catch (error) {
      if (error instanceof CancelledError || (error instanceof Error && error.name === "AbortError") || input.signal?.aborted) {
        throw error instanceof CancelledError ? error : new CancelledError()
      }

      if (error instanceof FreeLimitError) {
        if (!autoReset) {
          throw new ResetError(
            `${error.message} Automatic rotation is disabled (config autoReset=false).`,
            error.retryAfter,
          )
        }

        if (totalRotations < maxRotations) {
          totalRotations++
          rotationsUsed++
          input.onFreeLimit?.(error)
          input.onNotice?.(`rotating the egress (attempt ${totalRotations}/${maxRotations})...`)
          const outcome = await performReset(currentProxy)
          if (outcome.ok) {
            currentProxy = outcome.proxy
            input.onProxyChange?.(currentProxy)
            transientRetries = 0
            continue
          }
          if (!continuous) {
            throw new ResetError(
              `${outcome.detail ?? "free usage could not be restored on any available address"}${
                error.retryAfter ? ` (retry-after ${error.retryAfter}s)` : ""
              }`,
              error.retryAfter,
            )
          }
          const waitSec = boundedCooldownSec(outcome.retryAfter ?? error.retryAfter, continuousWaits, cooldownMaxSec)
          continuousWaits++
          input.onNotice?.(
            `all egress rotations exhausted for ${cleanModel}; waiting ${waitSec}s cooldown (continuous mode)...`,
          )
          await sleepWithAbort(waitSec * 1000, input.signal)
          totalRotations = Math.max(0, maxRotations - 1)
          continue
        }

        if (continuous) {
          const waitSec = boundedCooldownSec(error.retryAfter, continuousWaits, cooldownMaxSec)
          continuousWaits++
          input.onNotice?.(
            `reached ${maxRotations} rotation(s) for ${cleanModel}; waiting ${waitSec}s cooldown (continuous mode)...`,
          )
          await sleepWithAbort(waitSec * 1000, input.signal)
          totalRotations = Math.max(0, maxRotations - 1)
          continue
        }

        throw new ResetError(error.message, error.retryAfter)
      }

      if (isTransientHttpError(error) && transientRetries < maxTransientRetries) {
        transientRetries++
        const delayMs = jitteredBackoffMs(transientRetries, backoffBaseMs)
        input.onNotice?.(`request failed (${shortError(error)}); retrying...`)
        await sleepWithAbort(delayMs, input.signal)
        continue
      }

      throw error
    }
  }
}

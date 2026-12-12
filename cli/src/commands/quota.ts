import { redactProxy } from "../client"
import type { Config } from "../config"
import { FreeLimitError, UpstreamError } from "../errors"
import type { Logger } from "../log"
import { formatWindow, nextUtcMidnight, updateState, type State } from "../state"
import { checkQuota, proxyKind } from "../egress/service"
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  engineEnabled,
  engineInfo,
  findEngine,
  runEngine,
  stripEngineModelPrefix,
} from "../engine/opencode"
import { defaultModel } from "../runtime"

export async function commandQuota(input: {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
  live: boolean
  model?: string
  signal?: AbortSignal
}): Promise<number> {
  const usingEngine = engineEnabled(input.config)
  const requestedModel = input.model?.trim() ? stripEngineModelPrefix(input.model) : undefined
  const check = await checkQuota({
    config: input.config,
    state: input.state,
    proxy: input.proxy,
    log: input.log,
    model: requestedModel,
    signal: input.signal,
    persist: !usingEngine,
  })
  const probe = check.probe
  const safeProxy = redactProxy(input.proxy)

  const enginePath = usingEngine ? findEngine(input.config) : null
  const engine = enginePath ? await engineInfo(enginePath) : null
  const liveModel = stripEngineModelPrefix(requestedModel ?? input.config.model ?? defaultModel(input.config))

  let live: {
    ok: boolean
    detail: string
    session?: string | null
    chars?: number
    state?: string
    status?: number
    retryAfter?: number | null
    body?: string | null
  } | null = null

  if (input.live && usingEngine) {
    if (!enginePath) {
      live = {
        ok: false,
        detail: "the opencode client is not installed",
        state: "error",
        status: 0,
        retryAfter: null,
        body: "the opencode client is not installed",
      }
    } else {
      try {
        const result = await runEngine({
          config: input.config,
          cwd: process.cwd(),
          prompt: "Reply with exactly OK and nothing else.",
          model: liveModel,
          proxy: input.proxy,
          archived: true,
          isolatedXdg: true,
          timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
          signal: input.signal,
        })
        const now = Date.now()
        const applyOk = (target: State) => {
          target.quota = {
            state: "ok",
            status: 200,
            model: liveModel,
            retryAfter: null,
            checkedAt: now,
          }
          target.verifiedAt = now
          target.resetAt = null
          target.failedResetAt = null
          if (check.trace) {
            target.egress = {
              ip: check.trace.ip,
              loc: check.trace.loc,
              colo: check.trace.colo,
              warp: check.trace.warp,
              kind: proxyKind(input.proxy, input.config, target),
              proxy: input.proxy,
            }
          }
        }
        applyOk(input.state)
        const saved = await updateState(applyOk)
        Object.assign(input.state, saved)
        const detail = result.text.trim().slice(0, 40) || "(empty)"
        live = {
          ok: true,
          detail,
          session: result.sessionId,
          chars: result.usage.output,
          state: "ok",
          status: 200,
          retryAfter: null,
          body: detail,
        }
      } catch (error) {
        const now = Date.now()
        const detail = error instanceof Error ? error.message : String(error)
        if (error instanceof FreeLimitError) {
          const applyLimit = (target: State) => {
            target.quota = {
              state: "exhausted",
              status: 429,
              model: liveModel,
              retryAfter: error.retryAfter,
              checkedAt: now,
            }
            target.resetAt = error.retryAfter ? now + error.retryAfter * 1000 : nextUtcMidnight(now)
          }
          applyLimit(input.state)
          const saved = await updateState(applyLimit)
          Object.assign(input.state, saved)
          live = {
            ok: false,
            detail,
            state: "exhausted",
            status: 429,
            retryAfter: error.retryAfter,
            body: error.body,
          }
        } else {
          const status = error instanceof UpstreamError ? error.status : 0
          const applyErr = (target: State) => {
            target.quota = {
              state: "error",
              status,
              model: liveModel,
              retryAfter: null,
              checkedAt: now,
            }
          }
          applyErr(input.state)
          const saved = await updateState(applyErr)
          Object.assign(input.state, saved)
          live = {
            ok: false,
            detail,
            state: "error",
            status,
            retryAfter: null,
            body: detail,
          }
        }
      }
    }
  }

  const verdict = live ? (live.ok ? "available" : "blocked") : probe?.state === "ok" ? "ok" : "unknown"
  const effectiveState = live ? (live.state ?? (live.ok ? "ok" : "error")) : (probe?.state ?? "unknown")
  const effectiveStatus = live ? (live.status ?? (live.ok ? 200 : 0)) : (probe?.status ?? 0)
  const effectiveModel = live ? liveModel : (probe?.model ?? null)
  const effectiveRetryAfter = live ? (live.retryAfter ?? null) : (probe?.retryAfter ?? null)
  const effectiveBody = live ? (live.body ?? null) : (probe?.body ?? null)

  if (input.json) {
    console.log(
      JSON.stringify(
        {
          engine: usingEngine
            ? engine
              ? { path: engine.path, version: engine.version, transport: "opencode" }
              : { path: null, version: null, transport: "opencode", installed: false }
            : { transport: "http" },
          live: live
            ? { ok: live.ok, detail: live.detail, session: live.session, chars: live.chars }
            : null,
          verdict,
          proxy: safeProxy,
          egress: check.trace,
          model: effectiveModel,
          state: effectiveState,
          status: effectiveStatus,
          retryAfter: effectiveRetryAfter,
          resetAt: input.state.resetAt,
          body: effectiveBody,
          candidates: check.candidates,
        },
        null,
        2,
      ),
    )
    if (live) return live.ok ? 0 : 2
    return probe?.state === "ok" ? 0 : 2
  }

  const trace = check.trace
    ? `${check.trace.ip}${check.trace.loc ? ` (${check.trace.loc}${check.trace.colo ? `/${check.trace.colo}` : ""})` : ""}`
    : "unknown"
  console.log(`egress      ${trace}${safeProxy ? ` via ${safeProxy}` : " (direct)"}`)
  console.log(
    `engine      ${
      usingEngine ? (engine ? `opencode ${engine.version} · ${engine.path}` : "opencode (not installed)") : "http (gateway direct)"
    }`,
  )
  console.log(`model       ${effectiveModel ?? liveModel}`)

  if (live) console.log(`app check   ${live.ok ? "answered" : "failed"}${live.detail ? ` · ${live.detail}` : ""}`)
  console.log(`address     ${probe ? `${probe.state} (HTTP ${probe.status})` : "unreachable"}`)
  if (effectiveRetryAfter) console.log(`retry-after ${effectiveRetryAfter}s`)
  if (input.state.resetAt) console.log(`free window ${formatWindow(input.state.resetAt)}`)

  if (live?.ok) {
    console.log("free usage works through the opencode client")
    return 0
  }
  if (live && !live.ok) {
    input.log.info("")
    input.log.info(
      `The client could not answer. Run \`focuscode reset${requestedModel ? ` -m ${requestedModel}` : ""}\` to rotate the egress, then retry.`,
    )
    return 2
  }
  if (probe?.state === "ok") console.log("this address is not rate-limited (the client decides what it will serve)")
  else {
    input.log.info("")
    input.log.info(
      usingEngine
        ? "`quota --probe` asks the installed client for a real answer; `focuscode reset` rotates the address."
        : "The HTTP gateway refused the request. Run `focuscode reset` to rotate the address.",
    )
    return 2
  }
  return 0
}

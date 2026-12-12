import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Config } from "../config"
import { CancelledError, FreeLimitError, UpstreamError } from "../errors"
import type { Logger } from "../log"
import { color } from "../log"
import { createRuntime, type Runtime } from "../runtime"
import type { State } from "../state"
import { redactProxy } from "../client"
import { engineEnabled, findEngine } from "../engine/opencode"
import {
  createRecoveryCoordinator,
  executeEngineWithRecovery,
  type RecoveryCoordinator,
  type RecoveryResetOutcome,
} from "../engine/recovery"
import { httpFetch, upstreamHeaders } from "../transport"
import { chatModels, fetchCatalog, retryAfterSeconds, traceEgress } from "../upstream"
import { mapLimit, printTable } from "./models"

export type BenchTarget = "raw-http" | "opencode"

export type BenchErrorType =
  | "FreeUsageLimitError"
  | "provider.free-limit"
  | "UpstreamError"
  | "AbortError"
  | "other"

export type BenchRunRecord = {
  run: number
  target: BenchTarget
  model: string
  egressIp: string | null
  httpStatus: number | null
  exitCode: number | null
  errorType: BenchErrorType | null
  retryAfter: number | null
  latencyMs: number
  tokens: { input: number; output: number }
  toolsUsed: number
  rateLimited: boolean
  rotated: boolean
  passed: boolean
  detail: string
}

export type BenchTargetStats = {
  runs: number
  passed: number
  failed: number
  passRatePct: number
  rateLimits: number
  latencyMs: { min: number; median: number; max: number }
  tokens: { input: number; output: number }
}

export type BenchInput = {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
  runs?: number
  concurrency?: number
  models?: string[]
  allModels?: boolean
  toolUse: boolean
  compareRaw: boolean
  allowReset: boolean
  maxRotations?: number
  continuous?: boolean
  timeoutMs?: number
  attempts?: { warp?: number; tor?: number }
  cwd: string
}

const DEFAULT_BENCH_TIMEOUT_MS = 90_000

function stripProvider(model: string): string {
  return model.startsWith("opencode/") ? model.slice("opencode/".length) : model
}

function classifyBodyError(body: string): BenchErrorType {
  if (body.includes("provider.free-limit")) return "provider.free-limit"
  if (body.includes("FreeUsageLimitError") || body.includes("Free usage limit reached")) return "FreeUsageLimitError"
  return "other"
}

function classifyEngineError(error: unknown): {
  errorType: BenchErrorType
  httpStatus: number | null
  exitCode: number | null
  retryAfter: number | null
  detail: string
  rateLimited: boolean
} {
  if (error instanceof CancelledError || (error instanceof Error && error.name === "AbortError")) {
    return {
      errorType: "AbortError",
      httpStatus: null,
      exitCode: 130,
      retryAfter: null,
      detail: "interrupted",
      rateLimited: false,
    }
  }
  if (error instanceof FreeLimitError) {
    const combined = `${error.body}\n${error.message}`
    return {
      errorType: combined.includes("provider.free-limit") ? "provider.free-limit" : "FreeUsageLimitError",
      httpStatus: error.status || 429,
      exitCode: null,
      retryAfter: error.retryAfter,
      detail: error.message.slice(0, 200),
      rateLimited: true,
    }
  }
  if (error instanceof UpstreamError) {
    const isCode = error.status > 0 && error.status < 100
    return {
      errorType: "UpstreamError",
      httpStatus: isCode ? null : error.status || null,
      exitCode: isCode ? error.status : null,
      retryAfter: null,
      detail: error.message.slice(0, 200),
      rateLimited: false,
    }
  }
  return {
    errorType: "other",
    httpStatus: null,
    exitCode: 1,
    retryAfter: null,
    detail: (error instanceof Error ? error.message : String(error)).slice(0, 200),
    rateLimited: false,
  }
}

async function resolveBenchModels(input: BenchInput): Promise<string[]> {
  const wantsAll =
    input.allModels === true ||
    Boolean(input.models?.some((model) => model.trim().toLowerCase() === "all"))
  if (wantsAll) {
    const catalog = await fetchCatalog({ config: input.config, proxy: input.proxy })
    const free = chatModels(catalog).map((item) => stripProvider(item.id))
    return free.length > 0 ? free : input.config.models.map(stripProvider)
  }
  if (input.models && input.models.length > 0) {
    return input.models.map(stripProvider).filter(Boolean)
  }
  const single = input.config.model ?? input.config.models[0] ?? "big-pickle"
  return [stripProvider(single)]
}

async function runRawHttpOnce(options: {
  config: Config
  model: string
  proxy: string | null
  egressIp: string | null
  runIndex: number
  toolUse: boolean
  timeoutMs: number
  signal?: AbortSignal
}): Promise<BenchRunRecord> {
  const nonce = `BENCH_${randomUUID().slice(0, 8)}`
  const started = Date.now()
  const prompt = options.toolUse
    ? `Use the read_file tool to read bench-token.txt.`
    : `Reply with exactly ${nonce} and nothing else.`

  const payload: Record<string, unknown> = {
    model: options.model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: 64,
    stream: false,
  }
  if (options.toolUse) {
    payload.tools = [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
    ]
  }

  const headers = upstreamHeaders(options.config, {
    Authorization: "Bearer public",
    "Content-Type": "application/json",
  })

  try {
    const response = await httpFetch(
      `${options.config.baseUrl}/chat/completions`,
      { method: "POST", headers, body: JSON.stringify(payload) },
      { proxy: options.proxy, timeoutMs: options.timeoutMs, signal: options.signal },
    )
    const latencyMs = Date.now() - started
    const retryAfter = retryAfterSeconds(response.headers)
    const bodyText = await response.text()
    const bodyError = classifyBodyError(bodyText)

    if (!response.ok || bodyError !== "other") {
      return {
        run: options.runIndex,
        target: "raw-http",
        model: options.model,
        egressIp: options.egressIp,
        httpStatus: response.status,
        exitCode: null,
        errorType: bodyError !== "other" ? bodyError : "UpstreamError",
        retryAfter,
        latencyMs,
        tokens: { input: 0, output: 0 },
        toolsUsed: 0,
        rateLimited: response.status === 429 || bodyError !== "other",
        rotated: false,
        passed: false,
        detail: bodyText.replace(/\s+/g, " ").trim().slice(0, 200) || `HTTP ${response.status}`,
      }
    }

    let parsed: Record<string, unknown> = {}
    try {
      parsed = JSON.parse(bodyText) as Record<string, unknown>
    } catch {
      return {
        run: options.runIndex,
        target: "raw-http",
        model: options.model,
        egressIp: options.egressIp,
        httpStatus: response.status,
        exitCode: null,
        errorType: "other",
        retryAfter,
        latencyMs,
        tokens: { input: 0, output: 0 },
        toolsUsed: 0,
        rateLimited: false,
        rotated: false,
        passed: false,
        detail: `invalid JSON response (${bodyText.slice(0, 120)})`,
      }
    }

    const usage = (parsed.usage ?? {}) as Record<string, unknown>
    const inputTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0
    const outputTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0
    const choices = Array.isArray(parsed.choices) ? parsed.choices : []
    const first = (choices[0] ?? {}) as Record<string, unknown>
    const message = (first.message ?? {}) as Record<string, unknown>
    const content = typeof message.content === "string" ? message.content : ""
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls.length : 0
    const passed = options.toolUse ? toolCalls > 0 : content.includes(nonce)

    return {
      run: options.runIndex,
      target: "raw-http",
      model: options.model,
      egressIp: options.egressIp,
      httpStatus: response.status,
      exitCode: null,
      errorType: passed ? null : "other",
      retryAfter,
      latencyMs,
      tokens: { input: inputTokens, output: outputTokens },
      toolsUsed: toolCalls,
      rateLimited: false,
      rotated: false,
      passed,
      detail:
        options.toolUse && toolCalls === 0
          ? `expected tool_calls > 0, got text-only response (${content.replace(/\s+/g, " ").trim().slice(0, 100) || "empty"})`
          : content.replace(/\s+/g, " ").trim().slice(0, 160) ||
            (toolCalls > 0 ? `tool_calls=${toolCalls}` : "empty response"),
    }
  } catch (error) {
    const latencyMs = Date.now() - started
    const aborted = error instanceof Error && error.name === "AbortError"
    return {
      run: options.runIndex,
      target: "raw-http",
      model: options.model,
      egressIp: options.egressIp,
      httpStatus: null,
      exitCode: null,
      errorType: aborted ? "AbortError" : "other",
      retryAfter: null,
      latencyMs,
      tokens: { input: 0, output: 0 },
      toolsUsed: 0,
      rateLimited: false,
      rotated: false,
      passed: false,
      detail: (error instanceof Error ? error.message : String(error)).slice(0, 200),
    }
  }
}

async function runOpencodeOnce(options: {
  config: Config
  model: string
  proxy: string | null
  egressIp: string | null
  runIndex: number
  toolUse: boolean
  benchDir: string
  timeoutMs: number
  allowReset: boolean
  maxRotations: number
  continuous: boolean
  coordinator: RecoveryCoordinator
  reset: (context: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => Promise<RecoveryResetOutcome>
  onProxyChange: (proxy: string | null) => void
  resolveIp: (proxy: string | null) => Promise<string | null>
  onNotice?: (message: string) => void
  signal?: AbortSignal
}): Promise<BenchRunRecord> {
  const started = Date.now()
  if (!findEngine(options.config)) {
    return {
      run: options.runIndex,
      target: "opencode",
      model: options.model,
      egressIp: options.egressIp,
      httpStatus: null,
      exitCode: 127,
      errorType: "other",
      retryAfter: null,
      latencyMs: Date.now() - started,
      tokens: { input: 0, output: 0 },
      toolsUsed: 0,
      rateLimited: false,
      rotated: false,
      passed: false,
      detail: "the opencode client is not installed",
    }
  }

  const nonce = `BENCH_${randomUUID().slice(0, 8)}`
  let prompt = `Reply with exactly ${nonce} and nothing else.`
  if (options.toolUse) {
    const fileName = `bench-token-${options.runIndex}.txt`
    await writeFile(join(options.benchDir, fileName), `${nonce}\n`, "utf8")
    prompt = `Use a file-reading tool to read ${fileName} in the current directory and reply with its exact contents and nothing else.`
  }

  let rotatedInRun = false
  let activeProxy = options.proxy
  let resolvedIp = options.egressIp

  try {
    const recovery = await executeEngineWithRecovery({
      config: options.config,
      cwd: options.benchDir,
      prompt,
      model: options.model,
      proxy: options.proxy,
      auto: options.toolUse,
      archived: true,
      isolatedXdg: true,
      timeoutMs: options.timeoutMs,
      autoReset: options.allowReset,
      maxRotations: options.allowReset ? options.maxRotations : 0,
      continuous: options.allowReset ? options.continuous : false,
      coordinator: options.allowReset ? options.coordinator : undefined,
      reset: options.allowReset
        ? async (ctx) => {
            rotatedInRun = true
            return options.reset(ctx)
          }
        : undefined,
      onProxyChange: (proxy) => {
        rotatedInRun = true
        activeProxy = proxy
        options.onProxyChange(proxy)
      },
      onNotice: options.onNotice,
      signal: options.signal,
    })

    const result = recovery.result
    if (recovery.rotationsUsed > 0 || rotatedInRun) {
      rotatedInRun = true
      resolvedIp = recovery.lastIp ?? (await options.resolveIp(recovery.proxy)) ?? resolvedIp
    }

    const latencyMs = Date.now() - started
    const trimmed = result.text.trim()
    const toolOk = !options.toolUse || result.tools.length > 0
    const contentOk = trimmed.includes(nonce)
    const passed = toolOk && contentOk

    return {
      run: options.runIndex,
      target: "opencode",
      model: options.model,
      egressIp: resolvedIp,
      httpStatus: 200,
      exitCode: 0,
      errorType: passed ? null : "other",
      retryAfter: null,
      latencyMs,
      tokens: { input: result.usage.input, output: result.usage.output },
      toolsUsed: result.tools.length,
      rateLimited: rotatedInRun || recovery.rotationsUsed > 0,
      rotated: rotatedInRun || recovery.rotationsUsed > 0,
      passed,
      detail: passed
        ? trimmed.slice(0, 120)
        : !toolOk
          ? `expected tool execution, got 0 tool calls (${trimmed.slice(0, 100)})`
          : `nonce mismatch: expected ${nonce}, got "${trimmed.slice(0, 100)}"`,
    }
  } catch (error) {
    const latencyMs = Date.now() - started
    const classified = classifyEngineError(error)
    if (activeProxy !== options.proxy) {
      resolvedIp = (await options.resolveIp(activeProxy)) ?? resolvedIp
    }
    return {
      run: options.runIndex,
      target: "opencode",
      model: options.model,
      egressIp: resolvedIp,
      httpStatus: classified.httpStatus,
      exitCode: classified.exitCode,
      errorType: classified.errorType,
      retryAfter: classified.retryAfter,
      latencyMs,
      tokens: { input: 0, output: 0 },
      toolsUsed: 0,
      rateLimited: classified.rateLimited || rotatedInRun,
      rotated: rotatedInRun,
      passed: false,
      detail: classified.detail,
    }
  }
}

function summarizeTarget(records: BenchRunRecord[]): BenchTargetStats | null {
  if (records.length === 0) return null
  const passed = records.filter((item) => item.passed).length
  const latencies = records.map((item) => item.latencyMs).sort((a, b) => a - b)
  const mid = Math.floor(latencies.length / 2)
  const median =
    latencies.length % 2 === 1 ? latencies[mid] : Math.round((latencies[mid - 1] + latencies[mid]) / 2)
  return {
    runs: records.length,
    passed,
    failed: records.length - passed,
    passRatePct: Math.round((passed / records.length) * 1000) / 10,
    rateLimits: records.filter((item) => item.rateLimited).length,
    latencyMs: {
      min: latencies[0] ?? 0,
      median,
      max: latencies[latencies.length - 1] ?? 0,
    },
    tokens: {
      input: records.reduce((sum, item) => sum + item.tokens.input, 0),
      output: records.reduce((sum, item) => sum + item.tokens.output, 0),
    },
  }
}

export async function commandBench(input: BenchInput): Promise<number> {
  const models = await resolveBenchModels(input)
  const runs = input.runs ?? (models.length > 1 ? models.length : 3)
  const concurrency = Math.max(1, input.concurrency ?? 1)
  const timeoutMs = input.timeoutMs ?? DEFAULT_BENCH_TIMEOUT_MS
  const compareRaw = input.compareRaw

  const maxRotations = input.maxRotations ?? input.config.maxRotations ?? 6
  const continuous = input.continuous ?? input.config.continuous ?? false

  const runtime: Runtime = await createRuntime({
    config: input.config,
    state: input.state,
    proxy: input.proxy,
    log: input.log,
  })

  const controller = new AbortController()
  const onSigint = () => controller.abort()
  process.once("SIGINT", onSigint)

  const benchDir = await mkdtemp(join(tmpdir(), "focuscode-bench-"))
  const ipCache = new Map<string, string | null>()
  const resolveIp = async (proxy: string | null): Promise<string | null> => {
    const key = proxy ?? "direct"
    if (ipCache.has(key)) return ipCache.get(key) ?? null
    const trace = await traceEgress({ proxy, signal: controller.signal })
    const ip = trace?.ip ?? null
    ipCache.set(key, ip)
    return ip
  }

  let rotationsAttempted = 0
  let rotationsSucceeded = 0
  const coordinator = createRecoveryCoordinator(runtime.proxy)

  const performReset = async (context: {
    model: string
    seenIps: Set<string>
    signal?: AbortSignal
  }): Promise<RecoveryResetOutcome> => {
    rotationsAttempted++
    const outcome = await runtime.reset({
      model: context.model,
      seenIps: context.seenIps,
      attempts: input.attempts,
      signal: context.signal ?? controller.signal,
    })
    if (outcome.ok) {
      rotationsSucceeded++
      ipCache.delete(outcome.proxy ?? "direct")
      if (outcome.ip) ipCache.set(outcome.proxy ?? "direct", outcome.ip)
    }
    return {
      ok: outcome.ok,
      proxy: outcome.proxy,
      ip: outcome.ip,
      engine: outcome.engine,
      retryAfter: outcome.probe?.retryAfter ?? null,
      detail: outcome.probe ? `free usage is still ${outcome.probe.state}` : "no probe result",
    }
  }

  const records: BenchRunRecord[] = []

  try {
    if (!input.json) {
      const modeLabel = compareRaw ? "raw-http vs opencode" : engineEnabled(input.config) ? "opencode" : "raw-http"
      input.log.step(
        `bench ${runs} run(s) · concurrency ${concurrency} · ${modeLabel} · models: ${models.join(", ")}${
          input.toolUse ? " · tool-use" : ""
        }${runtime.proxy ? ` · via ${redactProxy(runtime.proxy)}` : " · direct"}`,
      )
    }

    const indices = Array.from({ length: runs }, (_, index) => index + 1)
    await mapLimit(indices, concurrency, async (runIndex) => {
      if (controller.signal.aborted) return
      const model = models[(runIndex - 1) % models.length]
      const currentProxy = coordinator.proxy
      const currentIp = await resolveIp(currentProxy)

      if (compareRaw || !engineEnabled(input.config)) {
        const rawRecord = await runRawHttpOnce({
          config: runtime.config,
          model,
          proxy: currentProxy,
          egressIp: currentIp,
          runIndex,
          toolUse: input.toolUse,
          timeoutMs,
          signal: controller.signal,
        })
        records.push(rawRecord)
      }

      if (compareRaw || engineEnabled(input.config)) {
        const engineRecord = await runOpencodeOnce({
          config: runtime.config,
          model,
          proxy: currentProxy,
          egressIp: currentIp,
          runIndex,
          toolUse: input.toolUse,
          benchDir,
          timeoutMs,
          allowReset: input.allowReset,
          maxRotations,
          continuous,
          coordinator,
          reset: performReset,
          onProxyChange: (proxy) => runtime.setProxy(proxy),
          resolveIp,
          onNotice: input.json ? undefined : (message) => input.log.warn(`run #${runIndex}: ${message}`),
          signal: controller.signal,
        })
        records.push(engineRecord)
      }
    })
  } finally {
    process.off("SIGINT", onSigint)
    await rm(benchDir, { recursive: true, force: true }).catch(() => undefined)
  }

  records.sort((a, b) => a.run - b.run || a.target.localeCompare(b.target))

  const rawRecords = records.filter((item) => item.target === "raw-http")
  const engineRecords = records.filter((item) => item.target === "opencode")
  const rawStats = summarizeTarget(rawRecords)
  const engineStats = summarizeTarget(engineRecords)

  const rateLimitsOccurred = records.some((item) => item.rateLimited)
  const rotatedSuccess = engineRecords.some((item) => item.rotated && item.passed)
  const rotationRestoredAccess =
    rotationsAttempted === 0 ? null : rotationsSucceeded > 0 && rotatedSuccess

  const sameEgressDivergence = Boolean(
    compareRaw &&
      rawRecords.some((raw) => {
        if (raw.passed || !raw.rateLimited) return false
        return engineRecords.some(
          (eng) => eng.run === raw.run && eng.egressIp === raw.egressIp && eng.passed,
        )
      }),
  )

  const uniqueIps = [...new Set(records.map((item) => item.egressIp).filter((ip): ip is string => Boolean(ip)))]

  const parts: string[] = []
  if (rawStats) {
    parts.push(`raw-http: ${rawStats.passed}/${rawStats.runs} passed (${rawStats.passRatePct}%), ${rawStats.rateLimits} rate-limit(s)`)
  }
  if (engineStats) {
    parts.push(`opencode: ${engineStats.passed}/${engineStats.runs} passed (${engineStats.passRatePct}%), ${engineStats.rateLimits} rate-limit(s)`)
  }
  if (rotationsAttempted > 0) {
    parts.push(`rotation: ${rotationsSucceeded}/${rotationsAttempted} succeeded, restored=${String(rotationRestoredAccess)}`)
  } else {
    parts.push(input.allowReset ? "rotation: not triggered" : "rotation: disabled (--no-reset)")
  }
  if (sameEgressDivergence) {
    parts.push("verified divergence on identical egress IP: raw Bearer public failed while opencode succeeded")
  }
  parts.push(
    "free-tier access is client-gated and bounded by per-egress/per-model limits (never unlimited)",
  )
  const verdictSummary = parts.join("; ") + "."

  const verdict = {
    summary: verdictSummary,
    claimsUnlimited: false as const,
    rateLimitsOccurred,
    rotationAttempted: rotationsAttempted,
    rotationSucceeded: rotationsSucceeded,
    rotationRestoredAccess,
    sameEgressDivergence,
    egressIps: uniqueIps,
  }

  if (input.json) {
    console.log(
      JSON.stringify(
        {
          config: {
            runs,
            concurrency,
            models,
            toolUse: input.toolUse,
            compareRaw,
            allowReset: input.allowReset,
            proxy: redactProxy(runtime.proxy),
          },
          stats: {
            rawHttp: rawStats,
            opencode: engineStats,
          },
          verdict,
          results: records,
        },
        null,
        2,
      ),
    )
  } else {
    printTable(
      ["RUN", "TARGET", "MODEL", "EGRESS", "STATUS", "ERROR", "MS", "TOKENS", "PASS"],
      records.map((item) => [
        String(item.run),
        item.target,
        item.model,
        item.egressIp ?? "-",
        String(item.httpStatus ?? item.exitCode ?? "-"),
        item.errorType ?? "-",
        String(item.latencyMs),
        `${item.tokens.input}/${item.tokens.output}`,
        item.passed ? color.green("yes") : color.red("no"),
      ]),
    )
    console.log("")
    console.log(`${color.bold("Verdict")}  ${verdictSummary}`)
    const failures = records.filter((item) => !item.passed && !(compareRaw && item.target === "raw-http"))
    for (const item of failures.slice(0, 5)) {
      console.log(`  ${color.dim(`#${item.run} ${item.target} (${item.model}):`)} ${item.detail}`)
    }
  }

  if (controller.signal.aborted) return 130
  const primary = engineRecords.length > 0 ? engineRecords : rawRecords
  if (primary.length === 0) return 1
  if (primary.some((item) => item.passed)) return 0
  if (primary.every((item) => item.rateLimited)) return 3
  return 1
}

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Runtime } from "./runtime"
import { redactProxy } from "./client"
import { CancelledError, FreeLimitError } from "./errors"
import { chatModels, classifyQuota, fetchCatalog, retryAfterSeconds, type Catalog } from "./upstream"
import { httpFetch, upstreamHeaders } from "./transport"
import {
  engineEnabled,
  type EngineHooks,
  type EngineResult,
  type EngineTools,
} from "./engine/opencode"
import {
  createRecoveryCoordinator,
  executeEngineWithRecovery,
  sleepWithAbort,
  type RecoveryCoordinator,
  type RecoveryResetOutcome,
} from "./engine/recovery"
import { color } from "./log"
import { VERSION } from "./version"

export type GatewayOptions = {
  runtime: Runtime
  host: string
  port: number
  key: string | null
  concurrency?: number
  maxRotations?: number
  continuous?: boolean
}

type Stats = {
  startedAt: number
  requests: number
  rotations: number
  failures: number
  activeWorkers: number
  concurrency: number
  lastError: string | null
}

type DeclaredTool = {
  name: string
  description: string
  parameters: unknown
}

export type OpenAIToolCall = {
  id: string
  type: "function"
  function: {
    name: string
    arguments: string
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
}

const DEFAULT_GATEWAY_CONCURRENCY = 4

function createSlotPool(concurrency: number): {
  acquire: (signal?: AbortSignal) => Promise<string>
  release: (slot: string) => void
  cleanup: () => void
} {
  const root = mkdtempSync(join(tmpdir(), "focuscode-gw-"))
  const slots: string[] = []
  for (let i = 0; i < concurrency; i++) {
    const dir = join(root, `slot-${i}`)
    mkdirSync(dir, { recursive: true })
    slots.push(dir)
  }
  const waiters: Array<{
    resolve: (slot: string) => void
    reject: (err: Error) => void
    signal?: AbortSignal
    onAbort?: () => void
  }> = []

  const acquire = (signal?: AbortSignal): Promise<string> => {
    if (signal?.aborted) return Promise.reject(new CancelledError())
    const free = slots.shift()
    if (free) return Promise.resolve(free)
    return new Promise<string>((resolve, reject) => {
      const waiter: (typeof waiters)[number] = { resolve, reject, signal }
      if (signal) {
        waiter.onAbort = () => {
          const idx = waiters.indexOf(waiter)
          if (idx !== -1) waiters.splice(idx, 1)
          reject(new CancelledError())
        }
        signal.addEventListener("abort", waiter.onAbort, { once: true })
      }
      waiters.push(waiter)
    })
  }

  const release = (slot: string) => {
    while (waiters.length > 0) {
      const next = waiters.shift()!
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort)
      }
      if (next.signal?.aborted) continue
      next.resolve(slot)
      return
    }
    slots.push(slot)
  }

  const cleanup = () => {
    while (waiters.length > 0) {
      const next = waiters.shift()!
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort)
      }
      next.reject(new CancelledError())
    }
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // ignore temp cleanup errors
    }
  }

  return { acquire, release, cleanup }
}

export function startGateway(options: GatewayOptions): { stop: () => Promise<void>; port: number } {
  const { runtime } = options
  const concurrency = Math.max(1, Math.trunc(options.concurrency ?? DEFAULT_GATEWAY_CONCURRENCY))
  const maxRotations = Math.max(0, Math.trunc(options.maxRotations ?? runtime.config.maxRotations ?? 6))
  const continuous = options.continuous ?? runtime.config.continuous ?? false
  const stats: Stats = {
    startedAt: Date.now(),
    requests: 0,
    rotations: 0,
    failures: 0,
    activeWorkers: 0,
    concurrency,
    lastError: null,
  }
  const slotPool = createSlotPool(concurrency)
  const coordinator: RecoveryCoordinator = createRecoveryCoordinator(runtime.proxy)
  const gatewayAbort = new AbortController()

  let catalog: Catalog | null = null
  let catalogAt = 0

  const currentCatalog = async (): Promise<Catalog> => {
    if (catalog && Date.now() - catalogAt < 60_000) return catalog
    catalog = await fetchCatalog({ config: runtime.config, proxy: runtime.proxy })
    catalogAt = Date.now()
    return catalog
  }

  const runSerializedReset = async (context: {
    model: string
    seenIps: Set<string>
    signal?: AbortSignal
  }): Promise<RecoveryResetOutcome> => {
    stats.rotations++
    try {
      const outcome = await runtime.reset({
        model: context.model,
        seenIps: context.seenIps,
        // Coalesced rotation must survive an individual caller disconnecting; only gateway shutdown aborts it.
        signal: gatewayAbort.signal,
      })
      if (!outcome.ok) stats.lastError = "rotation failed"
      return {
        ok: outcome.ok,
        proxy: outcome.proxy,
        ip: outcome.ip,
        engine: outcome.engine,
        retryAfter: outcome.probe?.retryAfter ?? null,
      }
    } catch (error) {
      stats.lastError = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        proxy: runtime.proxy,
        detail: stats.lastError,
      }
    }
  }

  const withIsolatedWorker = async <T>(
    signal: AbortSignal | undefined,
    work: (xdgDataHome: string) => Promise<T>,
  ): Promise<T> => {
    const slot = await slotPool.acquire(signal)
    stats.activeWorkers++
    try {
      return await work(slot)
    } finally {
      stats.activeWorkers = Math.max(0, stats.activeWorkers - 1)
      slotPool.release(slot)
    }
  }

  const server = Bun.serve({
    hostname: options.host,
    port: options.port,
    idleTimeout: 255,
    async fetch(request) {
      const url = new URL(request.url)
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })

      if (url.pathname === "/health") {
        const egress = runtime.state.egress
          ? { ...runtime.state.egress, proxy: redactProxy(runtime.state.egress.proxy) }
          : null
        return json({
          ok: true,
          version: VERSION,
          model: runtime.config.model ?? runtime.config.models[0],
          proxy: redactProxy(runtime.proxy),
          egress,
          quota: runtime.state.quota,
          concurrency: stats.concurrency,
          activeWorkers: stats.activeWorkers,
          maxRotations,
          continuous,
          requests: stats.requests,
          rotations: stats.rotations,
          failures: stats.failures,
          lastError: stats.lastError,
          uptime: Math.round((Date.now() - stats.startedAt) / 1000),
        })
      }

      if (options.key) {
        const header = request.headers.get("authorization") ?? ""
        const token = header.replace(/^Bearer\s+/i, "")
        if (token !== options.key) return json({ error: { message: "invalid gateway key", type: "auth" } }, 401)
      }

      if (url.pathname === "/v1/models" && request.method === "GET") {
        const models = await currentCatalog()
        return json({
          object: "list",
          data: chatModels(models).map((model) => ({
            id: model.id,
            object: "model",
            created: Math.floor(models.fetchedAt / 1000),
            owned_by: "opencode",
          })),
        })
      }

      if (url.pathname.endsWith("/chat/completions") && request.method === "POST") {
        stats.requests++
        const started = Date.now()
        let parsed: unknown
        try {
          parsed = await request.json()
        } catch {
          return json({ error: { message: "request body is not valid JSON", type: "invalid_request" } }, 400)
        }
        if (!isPlainObject(parsed)) {
          return json({ error: { message: "request body must be a JSON object", type: "invalid_request" } }, 400)
        }
        const body = parsed

        let model = typeof body.model === "string" ? body.model.replace(/^opencode\//, "") : ""
        if (!model || model === "focuscode" || model === "default") {
          model = (runtime.config.model ?? runtime.config.models[0] ?? "deepseek-v4.1-flash-free").replace(
            /^opencode\//,
            "",
          )
        }
        body.model = model

        const stream = body.stream === true
        if (engineEnabled(runtime.config)) {
          const rawTools = parseDeclaredTools(body.tools)
          const hasToolsInput = rawTools.length > 0
          const toolChoiceNone = body.tool_choice === "none"
          const declaredTools = toolChoiceNone ? [] : rawTools
          const prompt = buildEnginePrompt(body.messages, declaredTools, body.tool_choice)
          if (!prompt) return json({ error: { message: "messages must contain text", type: "invalid_request" } }, 400)

          if (stream) {
            return streamEngineCompletion({
              runtime,
              coordinator,
              runReset: runSerializedReset,
              withSlot: withIsolatedWorker,
              prompt,
              model,
              declaredTools,
              isolateTools: hasToolsInput,
              maxRotations,
              continuous,
              started,
              stats,
              signal: request.signal,
            })
          }

          try {
            const recovery = await withIsolatedWorker(request.signal, (slotDir) =>
              withIsolatedToolWorkspace(hasToolsInput, (toolCwd) =>
                executeEngineWithRecovery({
                  config: runtime.config,
                  state: runtime.state,
                  cwd: toolCwd,
                  prompt,
                  model,
                  proxy: runtime.proxy,
                  archived: true,
                  isolatedXdg: slotDir,
                  timeoutMs: 15 * 60_000,
                  signal: request.signal,
                  maxRotations,
                  continuous,
                  autoReset: runtime.config.autoReset,
                  coordinator,
                  reset: runSerializedReset,
                  onProxyChange: (nextProxy) => runtime.setProxy(nextProxy),
                  onNotice: (msg) => runtime.log.debug(`[gateway] ${msg}`),
                }),
              ),
            )
            stats.lastError = null
            logRequest(model, 200, started, stats)
            return completionResponse(recovery.result, model, declaredTools)
          } catch (error) {
            stats.failures++
            stats.lastError = error instanceof Error ? error.message : String(error)
            const status = error instanceof FreeLimitError ? 429 : error instanceof CancelledError ? 499 : 502
            logRequest(model, status, started, stats)
            return json(
              { error: { message: stats.lastError, type: error instanceof FreeLimitError ? "free_limit" : "engine" } },
              status === 499 ? 499 : status,
            )
          }
        }

        // Direct HTTP mode (no OpenCode SQLite DB, runs concurrently with serialized rotation).
        let rotationsUsed = 0
        let continuousWaits = 0
        for (let attempt = 1; ; attempt++) {
          const attemptProxy = coordinator.proxy
          let response: Response
          try {
            response = await forward(runtime, attemptProxy, body, stream, request.signal)
          } catch (error) {
            stats.failures++
            stats.lastError = error instanceof Error ? error.message : String(error)
            logRequest(model, 502, started, stats)
            return json({ error: { message: stats.lastError, type: "upstream" } }, 502)
          }

          const handleLimit = async (retryAfter: number | null): Promise<boolean> => {
            if (!runtime.config.autoReset) return false
            if (rotationsUsed < maxRotations) {
              rotationsUsed++
              const coordinated = await coordinator.rotate(attemptProxy, (seenIps) =>
                runSerializedReset({ model, seenIps }),
              )
              if (coordinated.outcome.ok) {
                runtime.setProxy(coordinated.outcome.proxy)
                return true
              }
            }
            if (continuous && continuousWaits < 20) {
              continuousWaits++
              const waitSec = retryAfter && retryAfter > 0 ? Math.min(60, retryAfter) : 15
              await sleepWithAbort(waitSec * 1000, request.signal)
              const coordinated = await coordinator.rotate(attemptProxy, (seenIps) =>
                runSerializedReset({ model, seenIps }),
              )
              if (coordinated.outcome.ok) {
                runtime.setProxy(coordinated.outcome.proxy)
                return true
              }
              return false
            }
            return false
          }

          if (!response.ok) {
            const text = await response.text()
            const isLimit = classifyQuota(response.status, text) === "exhausted"
            const retryAfter = retryAfterSeconds(response.headers)
            if (isLimit) {
              stats.failures++
              if (await handleLimit(retryAfter)) continue
            } else {
              stats.failures++
            }

            stats.lastError = `HTTP ${response.status}: ${text.slice(0, 300)}`
            logRequest(model, response.status, started, stats)
            const headers = new Headers(CORS)
            if (retryAfter !== null) headers.set("retry-after", String(retryAfter))
            headers.set("content-type", response.headers.get("content-type") ?? "application/json")
            return new Response(text, { status: response.status, headers })
          }

          const contentType = response.headers.get("content-type") ?? ""
          const isEventStream = stream && contentType.includes("text/event-stream") && response.body !== null

          if (!isEventStream) {
            const text = await response.text()
            if (classifyQuota(200, text) === "exhausted") {
              stats.failures++
              if (await handleLimit(null)) continue
              stats.lastError = `HTTP 429: ${text.slice(0, 300)}`
              logRequest(model, 429, started, stats)
              return new Response(text, {
                status: 429,
                headers: { "content-type": contentType || "application/json", ...CORS },
              })
            }
            stats.lastError = null
            logRequest(model, response.status, started, stats)
            const headers = new Headers(CORS)
            if (contentType) headers.set("content-type", contentType)
            headers.set("cache-control", "no-cache")
            return new Response(text, { status: response.status, headers })
          }

          // Inspect initial SSE event(s) so an in-stream HTTP 200 FreeUsageLimitError triggers rotation.
          const inspected = await inspectSseStream(response.body!)
          if (inspected.limitText !== null) {
            stats.failures++
            if (await handleLimit(null)) continue
            stats.lastError = `HTTP 429: ${inspected.limitText.slice(0, 300)}`
            logRequest(model, 429, started, stats)
            return json({ error: { message: inspected.limitText, type: "free_limit" } }, 429)
          }

          stats.lastError = null
          logRequest(model, response.status, started, stats)
          return decorate(new Response(inspected.stream, { status: response.status, headers: response.headers }), CORS)
        }
      }

      return json({ error: { message: `unknown route ${url.pathname}`, type: "not_found" } }, 404)
    },
  })

  console.error(`${color.green("+")} gateway listening on http://${options.host}:${server.port} (concurrency=${concurrency})`)
  console.error(`  ${color.dim("OpenAI base URL:")} http://${options.host}:${server.port}/v1`)
  console.error(`  ${color.dim("models:")}         http://${options.host}:${server.port}/v1/models`)
  console.error(`  ${color.dim("health:")}         http://${options.host}:${server.port}/health`)
  if (options.key) console.error(`  ${color.dim("key:")}            configured`)

  return {
    port: server.port ?? options.port,
    async stop() {
      gatewayAbort.abort()
      await server.stop(true)
      slotPool.cleanup()
    },
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseDeclaredTools(raw: unknown): DeclaredTool[] {
  if (!Array.isArray(raw)) return []
  const tools: DeclaredTool[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const fn = item.type === "function" && isPlainObject(item.function) ? item.function : item
    const name = typeof fn.name === "string" ? fn.name.trim() : ""
    if (!name) continue
    tools.push({
      name,
      description: typeof fn.description === "string" ? fn.description.trim() : "",
      parameters: fn.parameters ?? { type: "object", properties: {} },
    })
  }
  return tools
}

// Omit "*": "deny" — OpenCode fails free-tier provider checks (429 FreeUsageLimitError) when wildcard permission is denied.
const TOOL_DENY_CONFIG = JSON.stringify({
  permission: {
    read: "deny",
    edit: "deny",
    patch: "deny",
    apply_patch: "deny",
    bash: "deny",
    glob: "deny",
    grep: "deny",
    list: "deny",
    webfetch: "deny",
    websearch: "deny",
    task: "deny",
    question: "deny",
    todowrite: "deny",
    todoread: "deny",
    skill: "deny",
  },
})

async function withIsolatedToolWorkspace<T>(isolate: boolean, work: (cwd: string) => Promise<T>): Promise<T> {
  if (!isolate) return work(process.cwd())
  const dir = mkdtempSync(join(tmpdir(), "focuscode-gw-cwd-"))
  writeFileSync(join(dir, "opencode.json"), TOOL_DENY_CONFIG, "utf8")
  try {
    return await work(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function formatToolPromptSuffix(tools: DeclaredTool[], toolChoice: unknown): string {
  if (tools.length === 0 || toolChoice === "none") return ""
  const lines = [
    "",
    "--- AVAILABLE EXTERNAL TOOLS ---",
    "You are acting as a stateless OpenAI API endpoint in an empty isolated workspace.",
    "CRITICAL: Do NOT invoke ANY built-in local/workspace tools (read, write, edit, bash, glob, grep, list, webfetch, websearch, task, etc.) and do NOT simulate or inspect host files.",
    "Only the following caller-supplied external tools are available:",
  ]
  for (const tool of tools) {
    lines.push(`- ${tool.name}${tool.description ? `: ${tool.description}` : ""}`)
    lines.push(`  parameters: ${JSON.stringify(tool.parameters)}`)
  }
  if (toolChoice === "required") {
    lines.push(
      'tool_choice=required: You MUST invoke at least one tool using <tool_call>{"name":"<tool_name>","arguments":{...}}</tool_call>. Output ONLY the <tool_call> block(s) with no surrounding prose or persona text.',
    )
  } else if (isPlainObject(toolChoice) && isPlainObject(toolChoice.function) && typeof toolChoice.function.name === "string") {
    lines.push(
      `tool_choice: You MUST call "${toolChoice.function.name}" using <tool_call>{"name":"${toolChoice.function.name}","arguments":{...}}</tool_call>. Output ONLY the <tool_call> block(s) with no surrounding prose or persona text.`,
    )
  } else {
    lines.push(
      'If you call a tool, respond ONLY with one or more <tool_call>{"name":"<tool_name>","arguments":{...}}</tool_call> blocks (no surrounding prose or persona text) and wait for the caller to supply tool results.',
    )
  }
  return lines.join("\n")
}

function buildEnginePrompt(rawMessages: unknown, tools: DeclaredTool[], toolChoice: unknown): string {
  const base = flattenMessages(rawMessages)
  if (!base) return ""
  const suffix = formatToolPromptSuffix(tools, toolChoice)
  return suffix ? `${base}\n${suffix}` : base
}

function normalizeParsedToolCall(raw: unknown, declaredNames: Set<string>): OpenAIToolCall | null {
  if (!isPlainObject(raw)) return null
  const fn = isPlainObject(raw.function) ? raw.function : raw
  const name = typeof fn.name === "string" ? fn.name.trim() : ""
  if (!name) return null
  if (declaredNames.size > 0 && !declaredNames.has(name)) return null
  const rawArgs = fn.arguments ?? raw.input ?? {}
  const args = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs)
  return {
    id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "function",
    function: { name, arguments: args },
  }
}

function parseToolCallsJson(candidate: string, declaredNames: Set<string>): OpenAIToolCall[] {
  const calls: OpenAIToolCall[] = []
  try {
    const parsed = JSON.parse(candidate) as unknown
    if (isPlainObject(parsed) && Array.isArray(parsed.tool_calls)) {
      for (const item of parsed.tool_calls) {
        const call = normalizeParsedToolCall(item, declaredNames)
        if (call) calls.push(call)
      }
      return calls
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const call = normalizeParsedToolCall(item, declaredNames)
        if (call) calls.push(call)
      }
      return calls
    }
    const call = normalizeParsedToolCall(parsed, declaredNames)
    if (call) calls.push(call)
  } catch {
    // not valid tool-call JSON
  }
  return calls
}

function extractOpenAIToolCalls(
  text: string,
  declaredTools: DeclaredTool[],
  engineTools: EngineTools[],
): { text: string; toolCalls: OpenAIToolCall[] } {
  if (declaredTools.length === 0) {
    return { text, toolCalls: [] }
  }
  const declaredNames = new Set(declaredTools.map((t) => t.name))
  const calls: OpenAIToolCall[] = []
  let cleaned = text.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, (full, inner: string) => {
    const extracted = parseToolCallsJson(inner.trim(), declaredNames)
    if (extracted.length > 0) {
      calls.push(...extracted)
      return ""
    }
    return full
  })

  if (calls.length === 0) {
    cleaned = cleaned.replace(/```(?:json)?\s*([\s\S]*?)\s*```/gi, (full, inner: string) => {
      const extracted = parseToolCallsJson(inner.trim(), declaredNames)
      if (extracted.length > 0) {
        calls.push(...extracted)
        return ""
      }
      return full
    })
  }

  if (calls.length === 0) {
    const trimmed = cleaned.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const extracted = parseToolCallsJson(trimmed, declaredNames)
      if (extracted.length > 0) {
        calls.push(...extracted)
        cleaned = ""
      }
    }
  }

  if (calls.length === 0 && engineTools.length > 0) {
    for (const tool of engineTools) {
      if (!declaredNames.has(tool.name)) continue
      calls.push({
        id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
        type: "function",
        function: { name: tool.name, arguments: tool.input || "{}" },
      })
    }
  }

  return { text: cleaned.trim(), toolCalls: calls }
}

function streamEngineCompletion(input: {
  runtime: Runtime
  coordinator: RecoveryCoordinator
  runReset: (context: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => Promise<RecoveryResetOutcome>
  withSlot: <T>(signal: AbortSignal | undefined, work: (slotDir: string) => Promise<T>) => Promise<T>
  prompt: string
  model: string
  declaredTools: DeclaredTool[]
  isolateTools: boolean
  maxRotations: number
  continuous: boolean
  started: number
  stats: Stats
  signal: AbortSignal
}): Response {
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const encoder = new TextEncoder()
  const sseEvent = (payload: unknown) => encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
  const abortController = new AbortController()
  const onAbort = () => abortController.abort()
  if (input.signal.aborted) abortController.abort()
  else input.signal.addEventListener("abort", onAbort, { once: true })

  let closed = false
  let keepalive: ReturnType<typeof setInterval> | undefined

  const stopKeepalive = () => {
    if (keepalive) {
      clearInterval(keepalive)
      keepalive = undefined
    }
  }

  const streamBody = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: Uint8Array) => {
        if (closed) return
        try {
          controller.enqueue(chunk)
        } catch {
          closed = true
        }
      }
      const finish = () => {
        stopKeepalive()
        input.signal.removeEventListener("abort", onAbort)
        if (!closed) {
          closed = true
          try {
            controller.close()
          } catch {}
        }
      }

      keepalive = setInterval(() => {
        send(encoder.encode(": keepalive\n\n"))
      }, 15_000)
      keepalive.unref?.()

      let sentRole = false
      let emittedToolCalls = 0
      const hasDeclaredTools = input.declaredTools.length > 0
      const declaredNames = new Set(input.declaredTools.map((t) => t.name))
      let streamBuffer = ""
      let inToolTag = false
      let pendingRetryPrefix: string | null = null

      const emitTextDelta = (delta: string) => {
        if (!delta) return
        const chunkDelta: Record<string, unknown> = sentRole
          ? { content: delta }
          : { role: "assistant", content: delta }
        sentRole = true
        send(
          sseEvent({
            id,
            object: "chat.completion.chunk",
            created,
            model: input.model,
            choices: [{ index: 0, delta: chunkDelta, finish_reason: null }],
          }),
        )
      }

      const emitToolCallDelta = (call: OpenAIToolCall) => {
        const index = emittedToolCalls++
        const chunkDelta: Record<string, unknown> = {
          ...(sentRole ? {} : { role: "assistant" }),
          tool_calls: [
            {
              index,
              id: call.id,
              type: "function",
              function: {
                name: call.function.name,
                arguments: call.function.arguments,
              },
            },
          ],
        }
        sentRole = true
        send(
          sseEvent({
            id,
            object: "chat.completion.chunk",
            created,
            model: input.model,
            choices: [{ index: 0, delta: chunkDelta, finish_reason: null }],
          }),
        )
      }

      const processToolStreamBuffer = (flushAll: boolean, engineTools: EngineTools[] = []) => {
        while (streamBuffer.length > 0) {
          if (inToolTag) {
            const closeIdx = streamBuffer.indexOf("</tool_call>")
            if (closeIdx === -1) {
              if (!flushAll) return
              emitTextDelta(`<tool_call>${streamBuffer}`)
              streamBuffer = ""
              inToolTag = false
              return
            }
            const inner = streamBuffer.slice(0, closeIdx)
            streamBuffer = streamBuffer.slice(closeIdx + "</tool_call>".length)
            inToolTag = false
            let matched = false
            try {
              const parsed = JSON.parse(inner.trim()) as unknown
              if (Array.isArray(parsed)) {
                for (const item of parsed) {
                  const call = normalizeParsedToolCall(item, declaredNames)
                  if (call) {
                    emitToolCallDelta(call)
                    matched = true
                  }
                }
              } else {
                const call = normalizeParsedToolCall(parsed, declaredNames)
                if (call) {
                  emitToolCallDelta(call)
                  matched = true
                }
              }
            } catch {
              matched = false
            }
            if (!matched) emitTextDelta(`<tool_call>${inner}</tool_call>`)
            continue
          }

          const openIdx = streamBuffer.indexOf("<tool_call>")
          if (openIdx !== -1) {
            const before = streamBuffer.slice(0, openIdx)
            if (before) emitTextDelta(before)
            streamBuffer = streamBuffer.slice(openIdx + "<tool_call>".length)
            inToolTag = true
            continue
          }

          if (!flushAll) {
            const trimmed = streamBuffer.trimStart()
            if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("```")) {
              return
            }
            const partialStart = streamBuffer.lastIndexOf("<")
            if (partialStart !== -1 && "<tool_call>".startsWith(streamBuffer.slice(partialStart))) {
              const safe = streamBuffer.slice(0, partialStart)
              if (safe) emitTextDelta(safe)
              streamBuffer = streamBuffer.slice(partialStart)
              return
            }
            emitTextDelta(streamBuffer)
            streamBuffer = ""
            return
          }

          const extracted = extractOpenAIToolCalls(streamBuffer, input.declaredTools, engineTools)
          if (extracted.toolCalls.length > 0) {
            if (extracted.text) emitTextDelta(extracted.text)
            for (const call of extracted.toolCalls) emitToolCallDelta(call)
          } else if (streamBuffer) {
            emitTextDelta(streamBuffer)
          }
          streamBuffer = ""
          return
        }

        if (flushAll && emittedToolCalls === 0 && engineTools.length > 0) {
          for (const tool of engineTools) {
            if (!declaredNames.has(tool.name)) continue
            emitToolCallDelta({
              id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
              type: "function",
              function: { name: tool.name, arguments: tool.input || "{}" },
            })
          }
        }
      }

      const hooks: EngineHooks = {
        onText(delta) {
          if (!hasDeclaredTools) {
            emitTextDelta(delta)
            return
          }
          if (pendingRetryPrefix !== null) {
            streamBuffer = pendingRetryPrefix + delta
            pendingRetryPrefix = null
          } else {
            streamBuffer += delta
          }
          processToolStreamBuffer(false)
        },
        onReasoning(delta) {
          const chunkDelta: Record<string, unknown> = sentRole
            ? { reasoning_content: delta }
            : { role: "assistant", reasoning_content: delta }
          sentRole = true
          send(
            sseEvent({
              id,
              object: "chat.completion.chunk",
              created,
              model: input.model,
              choices: [{ index: 0, delta: chunkDelta, finish_reason: null }],
            }),
          )
        },
      }

      void input
        .withSlot(abortController.signal, (slotDir) =>
          withIsolatedToolWorkspace(input.isolateTools, (toolCwd) =>
            executeEngineWithRecovery({
              config: input.runtime.config,
              state: input.runtime.state,
              cwd: toolCwd,
              prompt: input.prompt,
              model: input.model,
              proxy: input.runtime.proxy,
              archived: true,
              isolatedXdg: slotDir,
              timeoutMs: 15 * 60_000,
              signal: abortController.signal,
              maxRotations: input.maxRotations,
              continuous: input.continuous,
              autoReset: input.runtime.config.autoReset,
              coordinator: input.coordinator,
              reset: input.runReset,
              onProxyChange: (nextProxy) => input.runtime.setProxy(nextProxy),
              onNotice: (msg) => {
                if (msg.startsWith("retrying response after interruption")) {
                  pendingRetryPrefix = null
                  streamBuffer = ""
                  inToolTag = false
                } else {
                  const carried = (inToolTag ? "<tool_call>" : "") + streamBuffer
                  if (carried.length > 0) {
                    pendingRetryPrefix = (pendingRetryPrefix ?? "") + carried
                  }
                  streamBuffer = ""
                  inToolTag = false
                }
                input.runtime.log.debug(`[gateway] ${msg}`)
              },
              hooks,
            }),
          ),
        )
        .then((recovery) => {
          pendingRetryPrefix = null
          if (hasDeclaredTools) {
            processToolStreamBuffer(true, recovery.result.tools)
          } else if (!sentRole) {
            emitTextDelta(recovery.result.text)
          }

          const tokens = {
            prompt_tokens: recovery.result.usage.input + recovery.result.usage.cacheRead,
            completion_tokens: recovery.result.usage.output,
            total_tokens:
              recovery.result.usage.input + recovery.result.usage.cacheRead + recovery.result.usage.output,
          }
          send(
            sseEvent({
              id,
              object: "chat.completion.chunk",
              created,
              model: input.model,
              choices: [{ index: 0, delta: {}, finish_reason: emittedToolCalls > 0 ? "tool_calls" : "stop" }],
              usage: tokens,
            }),
          )
          send(encoder.encode("data: [DONE]\n\n"))
          input.stats.lastError = null
          logRequest(input.model, 200, input.started, input.stats)
        })
        .catch((error) => {
          input.stats.failures++
          input.stats.lastError = error instanceof Error ? error.message : String(error)
          const status = error instanceof FreeLimitError ? 429 : 502
          logRequest(input.model, status, input.started, input.stats)
          send(
            sseEvent({
              error: {
                message: input.stats.lastError,
                type: error instanceof FreeLimitError ? "free_limit" : "engine",
              },
            }),
          )
          send(encoder.encode("data: [DONE]\n\n"))
        })
        .finally(finish)
    },
    cancel() {
      closed = true
      stopKeepalive()
      abortController.abort()
      input.signal.removeEventListener("abort", onAbort)
    },
  })

  return new Response(streamBody, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", ...CORS },
  })
}

async function inspectSseStream(
  body: ReadableStream<Uint8Array>,
): Promise<{ limitText: string | null; stream: ReadableStream<Uint8Array> | null }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const buffered: Uint8Array[] = []
  let text = ""
  let streamDone = false

  while (true) {
    const { done, value } = await reader.read()
    if (done) {
      streamDone = true
      text += decoder.decode()
      break
    }
    if (value && value.byteLength > 0) {
      buffered.push(value)
      text += decoder.decode(value, { stream: true })
    }
    const normalized = text.replace(/\r\n/g, "\n")
    const events = normalized.split("\n\n")
    let foundDataEvent = false
    for (let i = 0; i < events.length - 1; i++) {
      const dataLines = events[i]
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
      if (dataLines.length === 0) continue
      foundDataEvent = true
      const payload = dataLines.join("\n")
      if (classifyQuota(200, payload) === "exhausted") {
        await reader.cancel().catch(() => {})
        return { limitText: payload, stream: null }
      }
      break
    }
    if (foundDataEvent || text.length > 16_384) break
  }

  if (streamDone && classifyQuota(200, text) === "exhausted") {
    return { limitText: text, stream: null }
  }

  const passthrough = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of buffered) controller.enqueue(chunk)
      if (streamDone) controller.close()
    },
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      if (value) controller.enqueue(value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return { limitText: null, stream: passthrough }
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (isPlainObject(part) && typeof part.text === "string") return part.text
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

function flattenMessages(raw: unknown): string {
  if (!Array.isArray(raw)) return ""
  const parts: string[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const role = typeof item.role === "string" ? item.role : "user"
    const text = extractMessageText(item.content).trim()

    if (role === "system" || role === "developer") {
      if (text) parts.push(`System:\n${text}`)
      continue
    }

    if (role === "assistant") {
      const calls: string[] = []
      if (Array.isArray(item.tool_calls)) {
        for (const rawCall of item.tool_calls) {
          if (!isPlainObject(rawCall)) continue
          const fn = isPlainObject(rawCall.function) ? rawCall.function : null
          const name = fn && typeof fn.name === "string" ? fn.name : typeof rawCall.name === "string" ? rawCall.name : "tool"
          const args =
            fn && typeof fn.arguments === "string"
              ? fn.arguments
              : fn?.arguments !== undefined
                ? JSON.stringify(fn.arguments)
                : ""
          const id = typeof rawCall.id === "string" && rawCall.id ? ` id=${rawCall.id}` : ""
          calls.push(`[tool_call${id}: ${name}(${args})]`)
        }
      }
      const combined = [text, ...calls].filter(Boolean).join("\n")
      if (combined) parts.push(`Assistant:\n${combined}`)
      continue
    }

    if (role === "tool") {
      const name = typeof item.name === "string" && item.name ? ` ${item.name}` : ""
      const callId = typeof item.tool_call_id === "string" && item.tool_call_id ? ` (${item.tool_call_id})` : ""
      if (text) parts.push(`Tool${name}${callId}:\n${text}`)
      continue
    }

    if (text) parts.push(`User:\n${text}`)
  }
  return parts.join("\n\n").trim()
}

function completionResponse(
  result: EngineResult,
  model: string,
  declaredTools: DeclaredTool[],
): Response {
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const tokens = {
    prompt_tokens: result.usage.input + result.usage.cacheRead,
    completion_tokens: result.usage.output,
    total_tokens: result.usage.input + result.usage.cacheRead + result.usage.output,
  }
  const extracted = extractOpenAIToolCalls(result.text, declaredTools, result.tools)
  const message =
    extracted.toolCalls.length > 0
      ? {
          role: "assistant",
          content: null,
          tool_calls: extracted.toolCalls,
        }
      : {
          role: "assistant",
          content: result.text,
        }
  return json({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: extracted.toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    usage: tokens,
  })
}

async function forward(
  runtime: Runtime,
  proxy: string | null,
  body: Record<string, unknown>,
  stream: boolean,
  signal?: AbortSignal,
): Promise<Response> {
  return httpFetch(
    `${runtime.config.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: upstreamHeaders(runtime.config, {
        "Content-Type": "application/json",
        Accept: stream ? "text/event-stream" : "application/json",
      }),
      body: JSON.stringify(body),
    },
    { proxy, timeoutMs: 10 * 60_000, signal },
  )
}

function decorate(response: Response, cors: Record<string, string>): Response {
  const headers = new Headers(cors)
  const contentType = response.headers.get("content-type")
  if (contentType) headers.set("content-type", contentType)
  const retryAfter = response.headers.get("retry-after")
  if (retryAfter) headers.set("retry-after", retryAfter)
  headers.set("cache-control", "no-cache")
  return new Response(response.body, { status: response.status, headers })
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...CORS },
  })
}

function logRequest(model: string, status: number, started: number, stats: Stats): void {
  const ms = Date.now() - started
  const mark = status < 400 ? color.green(String(status)) : color.yellow(String(status))
  console.error(`${color.dim(new Date().toISOString().slice(11, 19))} ${mark} ${model} ${color.dim(`${ms}ms`)}`)
  void stats
}

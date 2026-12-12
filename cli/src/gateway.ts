import type { Runtime } from "./runtime"
import { redactProxy } from "./client"
import { FreeLimitError } from "./errors"
import { chatModels, classifyQuota, fetchCatalog, retryAfterSeconds, type Catalog } from "./upstream"
import { httpFetch, upstreamHeaders } from "./transport"
import { engineEnabled, runEngine } from "./engine/opencode"
import { color } from "./log"
import { VERSION } from "./version"

export type GatewayOptions = {
  runtime: Runtime
  host: string
  port: number
  key: string | null
}

type Stats = {
  startedAt: number
  requests: number
  rotations: number
  failures: number
  lastError: string | null
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
}

export function startGateway(options: GatewayOptions): { stop: () => Promise<void>; port: number } {
  const { runtime } = options
  const stats: Stats = { startedAt: Date.now(), requests: 0, rotations: 0, failures: 0, lastError: null }
  let catalog: Catalog | null = null
  let catalogAt = 0
  let rotation: Promise<boolean> | null = null
  let engineQueue: Promise<unknown> = Promise.resolve()

  /**
   * Each engine run is a full client process. Serializing them keeps concurrent gateway
   * requests from racing on the client's state database, which is shared per user.
   */
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = engineQueue.then(work, work)
    engineQueue = next.catch(() => {})
    return next
  }

  const currentCatalog = async (): Promise<Catalog> => {
    if (catalog && Date.now() - catalogAt < 60_000) return catalog
    catalog = await fetchCatalog({ config: runtime.config, proxy: runtime.proxy })
    catalogAt = Date.now()
    return catalog
  }

  const rotate = async (): Promise<boolean> => {
    if (!rotation) {
      stats.rotations++
      rotation = runtime
        .reset()
        .then((outcome) => outcome.ok)
        .catch(() => false)
        .finally(() => {
          rotation = null
        })
    }
    const ok = await rotation
    if (!ok) stats.lastError = "rotation failed"
    return ok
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
        if (!model || model === "focuscode" || model === "default")
          model = (runtime.config.model ?? runtime.config.models[0] ?? "deepseek-v4.1-flash-free").replace(/^opencode\//, "")
        body.model = model

        const stream = body.stream === true
        if (engineEnabled(runtime.config)) {
          const prompt = flattenMessages(body.messages)
          if (!prompt) return json({ error: { message: "messages must contain text", type: "invalid_request" } }, 400)

          if (stream) {
            return streamEngineCompletion({
              runtime,
              serialized,
              rotate,
              prompt,
              model,
              started,
              stats,
              signal: request.signal,
            })
          }

          return await serialized(async () => {
            for (let attempt = 1; ; attempt++) {
              try {
                const result = await runEngine({
                  config: runtime.config,
                  cwd: process.cwd(),
                  prompt,
                  model,
                  proxy: runtime.proxy,
                  archived: true,
                  timeoutMs: 15 * 60_000,
                  signal: request.signal,
                })
                stats.lastError = null
                logRequest(model, 200, started, stats)
                return completionResponse(result.text, result.usage, model)
              } catch (error) {
                if (error instanceof FreeLimitError && runtime.config.autoReset && attempt <= 2) {
                  stats.failures++
                  if (await rotate()) continue
                }
                stats.failures++
                stats.lastError = error instanceof Error ? error.message : String(error)
                const status = error instanceof FreeLimitError ? 429 : 502
                logRequest(model, status, started, stats)
                return json(
                  { error: { message: stats.lastError, type: error instanceof FreeLimitError ? "free_limit" : "engine" } },
                  status,
                )
              }
            }
          })
        }

        return await serialized(async () => {
          for (let attempt = 1; ; attempt++) {
            let response: Response
            try {
              response = await forward(runtime, body, stream, request.signal)
            } catch (error) {
              stats.failures++
              stats.lastError = error instanceof Error ? error.message : String(error)
              logRequest(model, 502, started, stats)
              return json({ error: { message: stats.lastError, type: "upstream" } }, 502)
            }

            if (!response.ok) {
              const text = await response.text()
              const isLimit = classifyQuota(response.status, text) === "exhausted"
              if (isLimit && runtime.config.autoReset && attempt <= 2) {
                stats.failures++
                if (await rotate()) continue
              }

              stats.failures++
              stats.lastError = `HTTP ${response.status}: ${text.slice(0, 300)}`
              logRequest(model, response.status, started, stats)
              const headers = new Headers(CORS)
              const retryAfter = retryAfterSeconds(response.headers)
              if (retryAfter !== null) headers.set("retry-after", String(retryAfter))
              headers.set("content-type", response.headers.get("content-type") ?? "application/json")
              return new Response(text, { status: response.status, headers })
            }

            const contentType = response.headers.get("content-type") ?? ""
            const isEventStream = stream && contentType.includes("text/event-stream") && response.body !== null

            if (!isEventStream) {
              const text = await response.text()
              if (classifyQuota(200, text) === "exhausted") {
                if (runtime.config.autoReset && attempt <= 2) {
                  stats.failures++
                  if (await rotate()) continue
                }
                stats.failures++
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
              if (runtime.config.autoReset && attempt <= 2) {
                stats.failures++
                if (await rotate()) continue
              }
              stats.failures++
              stats.lastError = `HTTP 429: ${inspected.limitText.slice(0, 300)}`
              logRequest(model, 429, started, stats)
              return json({ error: { message: inspected.limitText, type: "free_limit" } }, 429)
            }

            stats.lastError = null
            logRequest(model, response.status, started, stats)
            return decorate(new Response(inspected.stream, { status: response.status, headers: response.headers }), CORS)
          }
        })
      }

      return json({ error: { message: `unknown route ${url.pathname}`, type: "not_found" } }, 404)
    },
  })

  console.error(`${color.green("+")} gateway listening on http://${options.host}:${server.port}`)
  console.error(`  ${color.dim("OpenAI base URL:")} http://${options.host}:${server.port}/v1`)
  console.error(`  ${color.dim("models:")}         http://${options.host}:${server.port}/v1/models`)
  console.error(`  ${color.dim("health:")}         http://${options.host}:${server.port}/health`)
  if (options.key) console.error(`  ${color.dim("key:")}            configured`)

  return {
    port: server.port ?? options.port,
    async stop() {
      await server.stop(true)
    },
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function streamEngineCompletion(input: {
  runtime: Runtime
  serialized: <T>(work: () => Promise<T>) => Promise<T>
  rotate: () => Promise<boolean>
  prompt: string
  model: string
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

      void input
        .serialized(async () => {
          for (let attempt = 1; ; attempt++) {
            let sentRole = false
            try {
              const result = await runEngine({
                config: input.runtime.config,
                cwd: process.cwd(),
                prompt: input.prompt,
                model: input.model,
                proxy: input.runtime.proxy,
                archived: true,
                timeoutMs: 15 * 60_000,
                signal: abortController.signal,
                hooks: {
                  onText(delta) {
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
                },
              })

              if (!sentRole) {
                send(
                  sseEvent({
                    id,
                    object: "chat.completion.chunk",
                    created,
                    model: input.model,
                    choices: [{ index: 0, delta: { role: "assistant", content: result.text }, finish_reason: null }],
                  }),
                )
              }

              const tokens = {
                prompt_tokens: result.usage.input + result.usage.cacheRead,
                completion_tokens: result.usage.output,
                total_tokens: result.usage.input + result.usage.cacheRead + result.usage.output,
              }
              send(
                sseEvent({
                  id,
                  object: "chat.completion.chunk",
                  created,
                  model: input.model,
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: tokens,
                }),
              )
              send(encoder.encode("data: [DONE]\n\n"))
              input.stats.lastError = null
              logRequest(input.model, 200, input.started, input.stats)
              break
            } catch (error) {
              if (!sentRole && error instanceof FreeLimitError && input.runtime.config.autoReset && attempt <= 2) {
                input.stats.failures++
                if (await input.rotate()) continue
              }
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
              break
            }
          }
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
    // Inspect all complete SSE frames received so far (last segment may be incomplete).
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
  text: string,
  usage: { input: number; output: number; cacheRead: number },
  model: string,
): Response {
  const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const tokens = {
    prompt_tokens: usage.input + usage.cacheRead,
    completion_tokens: usage.output,
    total_tokens: usage.input + usage.cacheRead + usage.output,
  }
  return json({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: tokens,
  })
}

async function forward(
  runtime: Runtime,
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
    { proxy: runtime.proxy, timeoutMs: 10 * 60_000, signal },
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
}

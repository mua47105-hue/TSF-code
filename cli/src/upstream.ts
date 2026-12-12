import { FreeLimitError, UpstreamError } from "./errors"
import { httpFetch, upstreamHeaders, type Transport } from "./transport"
import { DEFAULT_MODELS, type Config } from "./config"

export type ModelInfo = {
  id: string
  name: string
  type: string
  free: boolean
  tools: boolean
  reasoning: boolean
  context: number
  output: number
  releaseDate?: string
}

export type Catalog = {
  fetchedAt: number
  models: ModelInfo[]
  source: "live" | "fallback"
  error?: string
}

export type QuotaState =
  | "ok"
  | "exhausted"
  | "region"
  | "offline"
  | "auth"
  | "rate"
  | "unavailable"
  | "unreachable"
  | "error"

export type ProbeResult = {
  state: QuotaState
  status: number
  model: string
  retryAfter: number | null
  body: string
  at: number
}

export type Trace = {
  ip: string
  loc?: string
  colo?: string
  warp?: string
  raw: Record<string, string>
}

export type ToolCall = {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[]; reasoning_content?: string }
  | { role: "tool"; tool_call_id: string; content: string }

export type Usage = {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  [key: string]: unknown
}

export type Completion = {
  content: string
  reasoning: string
  toolCalls: ToolCall[]
  finishReason: string | null
  usage: Usage | null
  model: string | null
}

export type StreamHandlers = {
  onText?: (delta: string, full: string) => void
  onReasoning?: (delta: string, full: string) => void
  onToolCall?: (call: ToolCall, delta: string) => void
}

type UpstreamOptions = {
  config: Config
  proxy: string | null
  signal?: AbortSignal
}

export function isFreeModel(model: {
  type?: string
  cost?: { text?: { input?: { price?: number }; output?: { price?: number } } }
}): boolean {
  if ((model.type ?? "chat") !== "chat") return false
  const input = model.cost?.text?.input?.price
  const output = model.cost?.text?.output?.price
  return input === 0 && output === 0
}

export async function fetchCatalog(options: UpstreamOptions): Promise<Catalog> {
  const fetchedAt = Date.now()
  try {
    const response = await httpFetch(
      options.config.catalogUrl,
      { headers: upstreamHeaders(options.config), method: "GET" },
      { proxy: options.proxy, timeoutMs: 25_000, signal: options.signal },
    )
    const text = await response.text()
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
    const parsed = JSON.parse(text) as { data?: unknown[] }
    if (!Array.isArray(parsed.data)) throw new Error("catalog response has no data array")
    const models = parsed.data.flatMap((item) => normalizeModel(item))
    if (models.length === 0) throw new Error("catalog has no usable models")
    return { fetchedAt, models, source: "live" }
  } catch (error) {
    return {
      fetchedAt,
      models: fallbackModels(),
      source: "fallback",
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function normalizeModel(item: unknown): ModelInfo[] {
  if (typeof item !== "object" || item === null) return []
  const model = item as Record<string, unknown>
  if (typeof model.id !== "string" || model.id.length === 0) return []
  const type = typeof model.type === "string" ? model.type : "chat"
  const cost = model.cost as { text?: { input?: { price?: number }; output?: { price?: number } } } | undefined
  const capabilities = model.capabilities as { tools?: { supported?: boolean }; reasoning?: { supported?: boolean } } | undefined
  const limit = model.limit as { context?: number; output?: number } | undefined
  return [
    {
      id: model.id,
      name: typeof model.name === "string" ? model.name : model.id,
      type,
      free: isFreeModel({ type, cost }),
      tools: capabilities?.tools?.supported === true,
      reasoning: capabilities?.reasoning?.supported === true,
      context: typeof limit?.context === "number" ? limit.context : 0,
      output: typeof limit?.output === "number" ? limit.output : 0,
      releaseDate: typeof model.release_date === "string" ? model.release_date : undefined,
    },
  ]
}

function fallbackModels(): ModelInfo[] {
  return DEFAULT_MODELS.map((id) => ({
    id,
    name: id,
    type: "chat",
    free: true,
    tools: true,
    reasoning: /pickle|deepseek|nemotron/.test(id),
    context: 0,
    output: 0,
  }))
}

export function chatModels(catalog: Catalog): ModelInfo[] {
  return catalog.models.filter((model) => model.free && model.type === "chat")
}

export function retryAfterSeconds(headers: Headers): number | null {
  const raw = headers.get("retry-after")
  if (!raw) return null
  const seconds = Number(raw.trim())
  if (Number.isFinite(seconds)) return Math.max(0, Math.trunc(seconds))
  const date = Date.parse(raw)
  if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000))
  return null
}

export function classifyQuota(status: number, body: string): QuotaState {
  if (status === 200) return body.includes("FreeUsageLimitError") ? "exhausted" : "ok"
  if (body.includes("FreeUsageLimitError")) return "exhausted"
  if (body.includes("RegionError") || body.includes("Region not supported")) return "region"
  if (body.includes("Model is unavailable")) return "offline"
  if (status === 401 || status === 403) return "auth"
  if (status === 429) return "rate"
  if (status >= 500) return "unavailable"
  if (status === 0) return "unreachable"
  return "error"
}

export async function probeModel(model: string, options: UpstreamOptions): Promise<ProbeResult> {
  const body = JSON.stringify({
    model,
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 1,
    stream: false,
  })
  let status = 0
  let text = ""
  let retryAfter: number | null = null
  try {
    const response = await httpFetch(
      `${options.config.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: upstreamHeaders(options.config, { "Content-Type": "application/json" }),
        body,
      },
      { proxy: options.proxy, timeoutMs: 90_000, signal: options.signal },
    )
    status = response.status
    retryAfter = retryAfterSeconds(response.headers)
    text = (await response.text()).slice(0, 4_000)
  } catch (error) {
    text = error instanceof Error ? error.message : String(error)
  }
  return {
    state: classifyQuota(status, text),
    status,
    model,
    retryAfter,
    body: text,
    at: Date.now(),
  }
}

/**
 * Probes models in order until one gives a meaningful answer. The free window is tied to the
 * egress address, so an `exhausted` answer ends the search; `offline` models are skipped.
 */
export async function probeAny(
  models: string[],
  options: UpstreamOptions,
  limit = 3,
): Promise<ProbeResult | null> {
  let last: ProbeResult | null = null
  for (const model of models.slice(0, Math.max(1, limit))) {
    const result = await probeModel(model, options)
    last = result
    if (result.state === "ok" || result.state === "exhausted" || result.state === "region" || result.state === "auth")
      return result
  }
  return last
}

export async function traceEgress(options: { proxy: string | null; signal?: AbortSignal }): Promise<Trace | null> {
  try {
    const response = await httpFetch(
      "https://www.cloudflare.com/cdn-cgi/trace",
      { headers: { "User-Agent": "focuscode-cli" } },
      { proxy: options.proxy, timeoutMs: 15_000, signal: options.signal },
    )
    if (!response.ok) return null
    const raw: Record<string, string> = {}
    for (const line of (await response.text()).split(/\r?\n/)) {
      const index = line.indexOf("=")
      if (index > 0) raw[line.slice(0, index)] = line.slice(index + 1)
    }
    if (!raw.ip) return null
    return { ip: raw.ip, loc: raw.loc, colo: raw.colo, warp: raw.warp, raw }
  } catch {
    return null
  }
}

export async function* readSse(response: Response): AsyncGenerator<string> {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let data: string[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index: number
    while ((index = buffer.indexOf("\n")) >= 0) {
      let line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      if (line === "") {
        if (data.length > 0) {
          yield data.join("\n")
          data = []
        }
        continue
      }
      if (line.startsWith(":")) continue
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
    }
  }
  if (buffer.length > 0 && buffer.startsWith("data:")) data.push(buffer.slice(5).replace(/^ /, ""))
  if (data.length > 0) yield data.join("\n")
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string")
          return part.text
        return ""
      })
      .join("")
  }
  return ""
}

/**
 * One streaming chat-completions call. Throws FreeLimitError when the gateway refuses the
 * egress, so callers can rotate and retry the same logical step.
 */
export async function streamChat(
  input: {
    model: string
    messages: ChatMessage[]
    tools?: unknown[]
    temperature?: number
    maxTokens?: number
  },
  options: UpstreamOptions,
  handlers: StreamHandlers = {},
): Promise<Completion> {
  const body: Record<string, unknown> = {
    model: input.model,
    messages: input.messages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (input.tools && input.tools.length > 0) body.tools = input.tools
  if (input.temperature !== undefined) body.temperature = input.temperature
  if (input.maxTokens !== undefined) body.max_tokens = input.maxTokens

  const response = await httpFetch(
    `${options.config.baseUrl}/chat/completions`,
    {
      method: "POST",
      headers: upstreamHeaders(options.config, {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      }),
      body: JSON.stringify(body),
    },
    { proxy: options.proxy, timeoutMs: 10 * 60_000, signal: options.signal },
  )

  if (!response.ok) {
    const text = (await response.text()).slice(0, 8_000)
    const retryAfter = retryAfterSeconds(response.headers)
    const state = classifyQuota(response.status, text)
    if (state === "exhausted") throw new FreeLimitError(response.status, text, retryAfter)
    throw new UpstreamError(
      `upstream returned HTTP ${response.status}: ${text.slice(0, 300)}`,
      response.status,
      text,
    )
  }

  const completion: Completion = {
    content: "",
    reasoning: "",
    toolCalls: [],
    finishReason: null,
    usage: null,
    model: input.model,
  }
  const calls = new Map<number, ToolCall>()

  for await (const data of readSse(response)) {
    if (data === "[DONE]") break
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(data)
    } catch {
      continue
    }

    if (typeof payload.error === "object" && payload.error !== null) {
      const text = JSON.stringify(payload.error)
      if (text.includes("FreeUsageLimitError")) throw new FreeLimitError(200, text, null)
      throw new UpstreamError(`upstream stream error: ${text.slice(0, 300)}`, 200, text)
    }
    if (payload.type === "error") {
      const text = JSON.stringify(payload)
      if (text.includes("FreeUsageLimitError")) throw new FreeLimitError(200, text, null)
      throw new UpstreamError(`upstream stream error: ${text.slice(0, 300)}`, 200, text)
    }

    if (typeof payload.usage === "object" && payload.usage !== null) completion.usage = payload.usage as Usage
    if (typeof payload.model === "string") completion.model = payload.model

    const choices = payload.choices
    if (!Array.isArray(choices) || choices.length === 0) continue
    const choice = choices[0] as Record<string, unknown>
    if (typeof choice.finish_reason === "string") completion.finishReason = choice.finish_reason
    const delta = choice.delta as Record<string, unknown> | undefined
    if (!delta) continue

    const reasoning = contentText(delta.reasoning_content ?? delta.reasoning)
    if (reasoning) {
      completion.reasoning += reasoning
      handlers.onReasoning?.(reasoning, completion.reasoning)
    }

    const text = contentText(delta.content)
    if (text) {
      completion.content += text
      handlers.onText?.(text, completion.content)
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls) {
        if (typeof raw !== "object" || raw === null) continue
        const item = raw as Record<string, unknown>
        const index = typeof item.index === "number" ? item.index : calls.size
        const existing = calls.get(index) ?? {
          id: "",
          type: "function" as const,
          function: { name: "", arguments: "" },
        }
        if (typeof item.id === "string" && item.id) existing.id = item.id
        const fn = item.function as Record<string, unknown> | undefined
        if (fn) {
          if (typeof fn.name === "string" && fn.name) existing.function.name = fn.name
          if (typeof fn.arguments === "string" && fn.arguments) existing.function.arguments += fn.arguments
        }
        calls.set(index, existing)
        handlers.onToolCall?.(existing, typeof fn?.arguments === "string" ? fn.arguments : "")
      }
    }
  }

  completion.toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)
  for (const call of completion.toolCalls) {
    if (!call.id) call.id = `call_${Math.random().toString(36).slice(2, 10)}`
  }
  return completion
}

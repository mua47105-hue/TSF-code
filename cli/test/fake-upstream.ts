export type FakeServer = {
  url: string
  port: number
  stop: () => Promise<void>
}

export function startFakeServer(handler: (request: Request) => Response | Promise<Response>): FakeServer {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  return {
    url: `http://127.0.0.1:${server.port}`,
    port: server.port ?? 0,
    stop: () => server.stop(true),
  }
}

export function sse(events: unknown[], options: { chunkSize?: number; done?: boolean } = {}): Response {
  const encoder = new TextEncoder()
  const lines = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")
  const final = options.done === false ? lines : lines + "data: [DONE]\n\n"
  const chunkSize = options.chunkSize ?? final.length
  const chunks: Uint8Array[] = []
  for (let index = 0; index < final.length; index += chunkSize) {
    chunks.push(encoder.encode(final.slice(index, index + chunkSize)))
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  return new Response(stream, { headers: { "content-type": "text/event-stream" } })
}

export function chatDelta(content: string | null, extras: Record<string, unknown> = {}) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    model: "test-model",
    choices: [{ index: 0, delta: { content, ...extras }, finish_reason: null }],
  }
}

export function chatDone(reason = "stop") {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    model: "test-model",
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }
}

export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })
}

export const FREE_LIMIT = {
  type: "error",
  error: {
    type: "FreeUsageLimitError",
    message: "Free usage limit reached.",
  },
}

import { describe, expect, test } from "bun:test"
import { readSse, streamChat, classifyQuota, retryAfterSeconds, isFreeModel } from "../src/upstream"
import { startFakeServer, sse, chatDelta, chatDone, FREE_LIMIT, json } from "./fake-upstream"
import { DEFAULTS } from "../src/config"
import { FreeLimitError, UpstreamError } from "../src/errors"

const config = { ...DEFAULTS, baseUrl: "http://placeholder", catalogUrl: "http://placeholder/models" }

describe("quota classification", () => {
  test("classifies the gateway's free-limit refusal", () => {
    expect(classifyQuota(429, JSON.stringify(FREE_LIMIT))).toBe("exhausted")
    expect(classifyQuota(200, JSON.stringify(FREE_LIMIT))).toBe("exhausted")
  })

  test("classifies region, offline, auth, rate, and unreachable", () => {
    expect(classifyQuota(403, '{"type":"error","error":{"type":"RegionError"}}')).toBe("region")
    expect(classifyQuota(400, "Model is unavailable")).toBe("offline")
    expect(classifyQuota(401, "bad key")).toBe("auth")
    expect(classifyQuota(429, "slow down")).toBe("rate")
    expect(classifyQuota(503, "down")).toBe("unavailable")
    expect(classifyQuota(0, "ECONNREFUSED")).toBe("unreachable")
  })

  test("reads retry-after as seconds or HTTP date", () => {
    const headers = new Headers({ "retry-after": "120" })
    expect(retryAfterSeconds(headers)).toBe(120)
    const date = new Headers({ "retry-after": new Date(Date.now() + 60_000).toUTCString() })
    const parsed = retryAfterSeconds(date)
    expect(parsed).not.toBeNull()
    expect(parsed!).toBeGreaterThanOrEqual(59)
    expect(parsed!).toBeLessThanOrEqual(61)
    expect(retryAfterSeconds(new Headers())).toBeNull()
  })

  test("only zero-cost chat models are free", () => {
    expect(isFreeModel({ type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } })).toBe(true)
    expect(isFreeModel({ type: "chat", cost: { text: { input: { price: 1 }, output: { price: 0 } } } })).toBe(false)
    expect(isFreeModel({ type: "image", cost: { text: { input: { price: 0 }, output: { price: 0 } } } })).toBe(false)
  })
})

describe("SSE parsing", () => {
  test("reassembles events across arbitrary chunk boundaries", async () => {
    const server = startFakeServer(() =>
      sse([chatDelta("he"), chatDelta("llo"), chatDone()], { chunkSize: 7 }),
    )
    try {
      const completion = await streamChat(
        { model: "test-model", messages: [{ role: "user", content: "hi" }] },
        { config: { ...config, baseUrl: server.url, apiKey: "public" }, proxy: null },
      )
      expect(completion.content).toBe("hello")
      expect(completion.finishReason).toBe("stop")
      expect(completion.usage?.total_tokens).toBe(15)
    } finally {
      await server.stop()
    }
  })

  test("accumulates reasoning and streamed tool-call arguments", async () => {
    const events = [
      { choices: [{ index: 0, delta: { reasoning_content: "think" }, finish_reason: null }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"comm' } },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: 'and":"echo hi"}' } }] },
            finish_reason: "tool_calls",
          },
        ],
      },
    ]
    const server = startFakeServer(() => sse(events))
    try {
      const completion = await streamChat(
        { model: "test-model", messages: [{ role: "user", content: "hi" }] },
        { config: { ...config, baseUrl: server.url }, proxy: null },
      )
      expect(completion.reasoning).toBe("think")
      expect(completion.toolCalls).toHaveLength(1)
      expect(completion.toolCalls[0].function.name).toBe("bash")
      expect(JSON.parse(completion.toolCalls[0].function.arguments)).toEqual({ command: "echo hi" })
      expect(completion.finishReason).toBe("tool_calls")
    } finally {
      await server.stop()
    }
  })

  test("exposes readSse as an async iterator", async () => {
    const response = sse([chatDelta("a"), chatDelta("b")])
    const seen: string[] = []
    for await (const data of readSse(response)) seen.push(data)
    expect(seen).toHaveLength(3)
    expect(seen.at(-1)).toBe("[DONE]")
  })
})

describe("stream failures", () => {
  test("throws FreeLimitError on a 429 free usage refusal", async () => {
    const server = startFakeServer(() => json(FREE_LIMIT, 429))
    try {
      const promise = streamChat(
        { model: "test-model", messages: [{ role: "user", content: "hi" }] },
        { config: { ...config, baseUrl: server.url }, proxy: null },
      )
      await expect(promise).rejects.toBeInstanceOf(FreeLimitError)
    } finally {
      await server.stop()
    }
  })

  test("throws UpstreamError for other HTTP failures", async () => {
    const server = startFakeServer(() => json({ error: { message: "bad" } }, 500))
    try {
      const promise = streamChat(
        { model: "test-model", messages: [{ role: "user", content: "hi" }] },
        { config: { ...config, baseUrl: server.url }, proxy: null },
      )
      await expect(promise).rejects.toBeInstanceOf(UpstreamError)
    } finally {
      await server.stop()
    }
  })

  test("surfaces an error event inside a 200 stream", async () => {
    const server = startFakeServer(() => sse([FREE_LIMIT]))
    try {
      const promise = streamChat(
        { model: "test-model", messages: [{ role: "user", content: "hi" }] },
        { config: { ...config, baseUrl: server.url }, proxy: null },
      )
      await expect(promise).rejects.toBeInstanceOf(FreeLimitError)
    } finally {
      await server.stop()
    }
  })
})

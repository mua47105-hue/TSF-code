import { describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { startGateway } from "../src/gateway"
import type { Runtime } from "../src/runtime"
import { DEFAULTS } from "../src/config"
import type { State } from "../src/state"
import { silentLogger } from "../src/log"
import { startFakeServer, sse, chatDelta, chatDone, FREE_LIMIT, json } from "./fake-upstream"

function fakeRuntime(
  baseUrl: string,
  overrides: {
    reset?: () => Promise<unknown>
    key?: string | null
    catalogUrl?: string
    enginePath?: string
    proxy?: string | null
    egressProxy?: string | null
    autoReset?: boolean
  } = {},
): Runtime {
  const state = {
    proxy: overrides.proxy ?? null,
    egress: overrides.egressProxy
      ? { ip: "198.51.100.1", kind: "tor", proxy: overrides.egressProxy }
      : null,
    quota: null,
    resetAt: null,
    failedResetAt: null,
    verifiedAt: null,
    tor: null,
  } as unknown as State
  return {
    config: {
      ...DEFAULTS,
      engine: overrides.enginePath ? "opencode" : "http",
      enginePath: overrides.enginePath ?? null,
      autoReset: overrides.autoReset ?? DEFAULTS.autoReset,
      baseUrl,
      catalogUrl: overrides.catalogUrl ?? `${baseUrl}/models`,
      model: "test-model",
      gateway: { host: "127.0.0.1", port: 0, key: overrides.key ?? null },
    },
    state,
    proxy: overrides.proxy ?? null,
    log: silentLogger,
    save: async () => {},
    setProxy: () => {},
    reset: (overrides.reset as Runtime["reset"]) ?? (async () => ({ ok: true, proxy: null })),
  }
}

describe("gateway", () => {
  test("proxies a chat completion and rotates once on a free-limit refusal", async () => {
    let calls = 0
    let rotations = 0
    const upstream = startFakeServer(() => {
      calls++
      if (calls === 1) return json(FREE_LIMIT, 429)
      return sse([chatDelta("gateway "), chatDelta("ok"), chatDone()])
    })
    const gateway = startGateway({
      runtime: fakeRuntime(upstream.url, {
        reset: async () => {
          rotations++
          return { ok: true, proxy: null }
        },
      }),
      host: "127.0.0.1",
      port: 0,
      key: null,
    })

    try {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }], stream: true }),
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).toContain('"content":"gateway "')
      expect(text).toContain("[DONE]")
      expect(response.headers.get("access-control-allow-origin")).toBe("*")
      expect(rotations).toBe(1)
      expect(calls).toBe(2)

      const health = await (await fetch(`http://127.0.0.1:${gateway.port}/health`)).json() as {
        ok: boolean
        rotations: number
        requests: number
      }
      expect(health.ok).toBe(true)
      expect(health.rotations).toBe(1)
      expect(health.requests).toBe(1)
    } finally {
      await gateway.stop()
      await upstream.stop()
    }
  })

  test("lists free models and enforces an optional key", async () => {
    const upstream = startFakeServer(() =>
      json({
        object: "list",
        data: [
          { id: "free-chat", name: "Free Chat", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
          { id: "paid-chat", name: "Paid Chat", type: "chat", cost: { text: { input: { price: 1 }, output: { price: 1 } } } },
        ],
      }),
    )
    const gateway = startGateway({ runtime: fakeRuntime(upstream.url, { key: "secret" }), host: "127.0.0.1", port: 0, key: "secret" })

    try {
      const denied = await fetch(`http://127.0.0.1:${gateway.port}/v1/models`)
      expect(denied.status).toBe(401)

      const models = await (
        await fetch(`http://127.0.0.1:${gateway.port}/v1/models`, { headers: { authorization: "Bearer secret" } })
      ).json() as { data: { id: string }[] }
      expect(models.data.map((model) => model.id)).toEqual(["free-chat"])

      const options = await fetch(`http://127.0.0.1:${gateway.port}/v1/models`, { method: "OPTIONS" })
      expect(options.status).toBe(204)
    } finally {
      await gateway.stop()
      await upstream.stop()
    }
  })

  test("serializes concurrent engine requests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "focuscode-gateway-engine-"))
    const binary = join(dir, "opencode")
    const log = join(dir, "engine.log")
    await writeFile(
      binary,
      `#!${process.execPath}
import { appendFileSync } from "node:fs"
const target = process.env.FAKE_GW_LOG
if (target) appendFileSync(target, \`START \${Date.now()}\\n\`)
await Bun.sleep(250)
if (target) appendFileSync(target, \`END \${Date.now()}\\n\`)
console.log(JSON.stringify({ type: "text", sessionID: "ses_gw", part: { id: "t1", text: "ok" } }))
console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_gw", part: { tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }))
`,
      "utf8",
    )
    await chmod(binary, 0o755)
    process.env.FAKE_GW_LOG = log

    const gateway = startGateway({
      runtime: fakeRuntime("http://127.0.0.1:9", { enginePath: binary }),
      host: "127.0.0.1",
      port: 0,
      key: null,
    })

    try {
      const call = () =>
        fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
        })
      const [first, second] = await Promise.all([call(), call()])
      expect(first.status).toBe(200)
      expect(second.status).toBe(200)

      const events = (await readFile(log, "utf8")).trim().split("\n")
      expect(events).toHaveLength(4)
      const stamps = events.map((line) => {
        const [kind, at] = line.split(" ")
        expect(["START", "END"]).toContain(kind)
        return Number(at)
      })
      const [start1, end1, start2, end2] = stamps as [number, number, number, number]
      expect(end1).toBeGreaterThanOrEqual(start1)
      expect(start2).toBeGreaterThanOrEqual(end1)
      expect(end2).toBeGreaterThanOrEqual(start2)
    } finally {
      delete process.env.FAKE_GW_LOG
      await gateway.stop()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test("serializes rotation with engine requests and retries after FreeLimitError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "focuscode-gateway-rot-"))
    const binary = join(dir, "opencode")
    const timeline: string[] = []
    let count = 0
    await writeFile(
      binary,
      `#!${process.execPath}
const proxy = process.env.HTTPS_PROXY || "direct"
if (proxy === "direct") {
  console.log(JSON.stringify({ type: "error", sessionID: "ses_1", error: { type: "provider.free-limit", message: "Free usage limit reached." } }))
  process.exit(0)
}
console.log(JSON.stringify({ type: "text", sessionID: "ses_2", part: { id: "t1", text: "after-" + proxy } }))
console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_2", part: { tokens: { input: 2, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }))
`,
      "utf8",
    )
    await chmod(binary, 0o755)

    const runtime = fakeRuntime("http://127.0.0.1:9", {
      enginePath: binary,
      reset: async () => {
        count++
        timeline.push(`ROTATE_START_${count}`)
        await Bun.sleep(150)
        runtime.proxy = "http://127.0.0.1:9999"
        timeline.push(`ROTATE_END_${count}`)
        return { ok: true, proxy: runtime.proxy }
      },
    })
    const gateway = startGateway({ runtime, host: "127.0.0.1", port: 0, key: null })

    try {
      const call = () =>
        fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
        })
      const [first, second] = await Promise.all([call(), call()])
      expect(first.status).toBe(200)
      expect(second.status).toBe(200)
      const body1 = (await first.json()) as { choices: { message: { content: string } }[] }
      const body2 = (await second.json()) as { choices: { message: { content: string } }[] }
      expect(body1.choices[0].message.content).toBe("after-http://127.0.0.1:9999")
      expect(body2.choices[0].message.content).toBe("after-http://127.0.0.1:9999")
      expect(count).toBe(1)
      expect(timeline).toEqual(["ROTATE_START_1", "ROTATE_END_1"])
    } finally {
      await gateway.stop()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test("streams incremental SSE deltas and preserves roles/tools in opencode mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "focuscode-gateway-sse-"))
    const binary = join(dir, "opencode")
    const promptFile = join(dir, "prompt.txt")
    await writeFile(
      binary,
      `#!${process.execPath}
import { writeFileSync } from "node:fs"
const args = process.argv.slice(2)
const prompt = args[args.indexOf("--") + 1] ?? ""
writeFileSync(process.env.FAKE_PROMPT_OUT, prompt, "utf8")
console.log(JSON.stringify({ type: "reasoning", sessionID: "ses_sse", part: { id: "r1", text: "think " } }))
await Bun.sleep(40)
console.log(JSON.stringify({ type: "text", sessionID: "ses_sse", part: { id: "t1", text: "alpha " } }))
await Bun.sleep(40)
console.log(JSON.stringify({ type: "text", sessionID: "ses_sse", part: { id: "t1", text: "alpha beta" } }))
console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_sse", part: { tokens: { input: 5, output: 3, reasoning: 1, cache: { read: 2, write: 0 } }, cost: 0 } }))
`,
      "utf8",
    )
    await chmod(binary, 0o755)
    process.env.FAKE_PROMPT_OUT = promptFile

    const gateway = startGateway({
      runtime: fakeRuntime("http://127.0.0.1:9", { enginePath: binary }),
      host: "127.0.0.1",
      port: 0,
      key: null,
    })

    try {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "test-model",
          stream: true,
          messages: [
            { role: "system", content: "Be concise." },
            { role: "user", content: "Check a.txt" },
            {
              role: "assistant",
              content: "Reading file",
              tool_calls: [{ id: "call_9", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
            },
            { role: "tool", name: "read", tool_call_id: "call_9", content: "hello file" },
          ],
        }),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain("text/event-stream")
      const sseText = await response.text()
      const events = sseText
        .split("\n\n")
        .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
        .map((line) => JSON.parse(line.slice(6)) as {
          choices: { delta: { role?: string; content?: string; reasoning_content?: string }; finish_reason: string | null }[]
          usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
        })

      expect(events.length).toBeGreaterThanOrEqual(4)
      expect(events[0].choices[0].delta.role).toBe("assistant")
      expect(events.map((e) => e.choices[0].delta.reasoning_content ?? "").join("")).toBe("think ")
      expect(events.map((e) => e.choices[0].delta.content ?? "").join("")).toBe("alpha beta")
      const final = events.at(-1)!
      expect(final.choices[0].finish_reason).toBe("stop")
      expect(final.usage).toEqual({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 })
      expect(sseText).toContain("data: [DONE]")

      const capturedPrompt = await readFile(promptFile, "utf8")
      expect(capturedPrompt).toContain("System:\nBe concise.")
      expect(capturedPrompt).toContain("User:\nCheck a.txt")
      expect(capturedPrompt).toContain('Assistant:\nReading file\n[tool_call id=call_9: read({"path":"a.txt"})]')
      expect(capturedPrompt).toContain("Tool read (call_9):\nhello file")
    } finally {
      delete process.env.FAKE_PROMPT_OUT
      await gateway.stop()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test("rejects non-object JSON bodies with 400 and redacts proxy credentials in /health", async () => {
    const gateway = startGateway({
      runtime: fakeRuntime("http://127.0.0.1:9", {
        proxy: "http://alice:secret@127.0.0.1:9250",
        egressProxy: "http://bob:hunter2@127.0.0.1:9250",
      }),
      host: "127.0.0.1",
      port: 0,
      key: null,
    })

    try {
      for (const badBody of ["null", "[1,2,3]", '"just a string"', "42"]) {
        const res = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: badBody,
        })
        expect(res.status).toBe(400)
        const err = (await res.json()) as { error: { type: string } }
        expect(err.error.type).toBe("invalid_request")
      }

      const healthRes = await fetch(`http://127.0.0.1:${gateway.port}/health`)
      expect(healthRes.status).toBe(200)
      const health = (await healthRes.json()) as { proxy: string | null; egress: { proxy: string | null } | null }
      const raw = JSON.stringify(health)
      expect(raw).not.toContain("alice")
      expect(raw).not.toContain("secret")
      expect(raw).not.toContain("bob")
      expect(raw).not.toContain("hunter2")
      expect(health.proxy).toContain("***@127.0.0.1:9250")
      expect(health.egress?.proxy).toContain("***@127.0.0.1:9250")
    } finally {
      await gateway.stop()
    }
  })

  test("detects HTTP 200 FreeUsageLimitError inside SSE stream and rotates", async () => {
    let calls = 0
    let rotations = 0
    const upstream = startFakeServer(() => {
      calls++
      if (calls === 1) return sse([FREE_LIMIT])
      return sse([chatDelta("stream recovered"), chatDone()])
    })
    const gateway = startGateway({
      runtime: fakeRuntime(upstream.url, {
        reset: async () => {
          rotations++
          return { ok: true, proxy: null }
        },
      }),
      host: "127.0.0.1",
      port: 0,
      key: null,
    })

    try {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }], stream: true }),
      })
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).toContain("stream recovered")
      expect(rotations).toBe(1)
      expect(calls).toBe(2)
    } finally {
      await gateway.stop()
      await upstream.stop()
    }
  })
})

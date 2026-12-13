import { describe, expect, test } from "bun:test"
import { chmod, exists, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { startGateway } from "../src/gateway"
import { findFreePort } from "../src/egress/tor"
import type { Runtime } from "../src/runtime"
import { DEFAULTS } from "../src/config"
import type { State } from "../src/state"
import { silentLogger } from "../src/log"
import { startFakeServer, sse, chatDelta, chatDone, FREE_LIMIT, json } from "./fake-upstream"

const CLI = join(import.meta.dir, "..", "src", "index.ts")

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

  test("runs concurrent engine requests in parallel with isolated XDG_DATA_HOME slots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "focuscode-gateway-engine-"))
    const binary = join(dir, "opencode")
    const log = join(dir, "engine.log")
    await writeFile(
      binary,
      `#!${process.execPath}
import { appendFileSync } from "node:fs"
const target = process.env.FAKE_GW_LOG
const xdg = process.env.XDG_DATA_HOME ?? ""
if (target) appendFileSync(target, \`START \${Date.now()} \${xdg}\\n\`)
await Bun.sleep(600)
if (target) appendFileSync(target, \`END \${Date.now()} \${xdg}\\n\`)
console.log(JSON.stringify({ type: "text", sessionID: "ses_gw", part: { id: "t1", text: xdg } }))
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
      concurrency: 3,
    })

    try {
      const call = () =>
        fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }] }),
        })
      const responses = await Promise.all([call(), call(), call()])
      for (const res of responses) expect(res.status).toBe(200)
      const bodies = await Promise.all(
        responses.map((res) => res.json() as Promise<{ choices: { message: { content: string } }[] }>),
      )
      const xdgHomes = bodies.map((b) => b.choices[0].message.content)
      expect(xdgHomes.every((p) => p.length > 0)).toBe(true)
      expect(new Set(xdgHomes).size).toBe(3)

      const events = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => {
          const [kind, at, xdg] = line.split(" ")
          return { kind, at: Number(at), xdg }
        })
      expect(events).toHaveLength(6)
      const firstEndIndex = events.findIndex((e) => e.kind === "END")
      // Concurrent execution overlaps: multiple START events occur before the first END.
      expect(firstEndIndex).toBeGreaterThanOrEqual(2)
      const startTimes = events.filter((e) => e.kind === "START").map((e) => e.at)
      const endTimes = events.filter((e) => e.kind === "END").map((e) => e.at)
      expect(Math.max(...startTimes)).toBeLessThan(Math.min(...endTimes) + 250)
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

  test("extracts OpenAI tool_calls in both JSON and SSE streaming modes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "focuscode-gateway-tools-"))
    const binary = join(dir, "opencode")
    const promptOut = join(dir, "prompt.txt")
    await writeFile(
      binary,
      `#!${process.execPath}
import { writeFileSync } from "node:fs"
const args = process.argv.slice(2)
const prompt = args[args.indexOf("--") + 1] ?? ""
writeFileSync(process.env.FAKE_TOOLS_PROMPT, prompt, "utf8")
if (prompt.includes("STREAM_CASE")) {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_t1", part: { id: "t1", text: "Checking weather. " } }))
  await Bun.sleep(20)
  console.log(JSON.stringify({ type: "text", sessionID: "ses_t1", part: { id: "t1", text: "Checking weather. <tool_call>{\\"name\\":\\"get_weather\\"," } }))
  await Bun.sleep(20)
  console.log(JSON.stringify({ type: "text", sessionID: "ses_t1", part: { id: "t1", text: "Checking weather. <tool_call>{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"Paris\\"}}</tool_call>" } }))
} else {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_t2", part: { id: "t1", text: "<tool_call>{\\"name\\":\\"get_weather\\",\\"arguments\\":{\\"city\\":\\"Tokyo\\"}}</tool_call>" } }))
}
console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_t1", part: { tokens: { input: 4, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }))
`,
      "utf8",
    )
    await chmod(binary, 0o755)
    process.env.FAKE_TOOLS_PROMPT = promptOut

    const tools = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Look up weather",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      },
    ]

    const gateway = startGateway({
      runtime: fakeRuntime("http://127.0.0.1:9", { enginePath: binary }),
      host: "127.0.0.1",
      port: 0,
      key: null,
    })

    try {
      // Non-streaming JSON tool_calls
      const jsonRes = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "test-model",
          tools,
          tool_choice: "required",
          messages: [{ role: "user", content: "Weather in Tokyo?" }],
        }),
      })
      expect(jsonRes.status).toBe(200)
      const jsonBody = (await jsonRes.json()) as {
        choices: {
          finish_reason: string
          message: {
            role: string
            content: string | null
            tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[]
          }
        }[]
      }
      expect(jsonBody.choices[0].finish_reason).toBe("tool_calls")
      expect(jsonBody.choices[0].message.content).toBeNull()
      expect(jsonBody.choices[0].message.tool_calls).toHaveLength(1)
      expect(jsonBody.choices[0].message.tool_calls![0].function.name).toBe("get_weather")
      expect(JSON.parse(jsonBody.choices[0].message.tool_calls![0].function.arguments)).toEqual({ city: "Tokyo" })

      const capturedPrompt = await readFile(promptOut, "utf8")
      expect(capturedPrompt).toContain("--- AVAILABLE EXTERNAL TOOLS ---")
      expect(capturedPrompt).toContain("get_weather")
      expect(capturedPrompt).toContain("tool_choice=required")

      // Streaming SSE tool_calls
      const sseRes = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "test-model",
          stream: true,
          tools,
          messages: [{ role: "user", content: "STREAM_CASE Paris" }],
        }),
      })
      expect(sseRes.status).toBe(200)
      const sseText = await sseRes.text()
      const chunks = sseText
        .split("\n\n")
        .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
        .map((line) => JSON.parse(line.slice(6)) as {
          choices: {
            delta: {
              content?: string
              tool_calls?: { index: number; id: string; type: string; function: { name: string; arguments: string } }[]
            }
            finish_reason: string | null
          }[]
        })

      expect(chunks.map((c) => c.choices[0].delta.content ?? "").join("")).toBe("Checking weather. ")
      const toolChunk = chunks.find((c) => (c.choices[0].delta.tool_calls?.length ?? 0) > 0)
      expect(toolChunk).toBeDefined()
      expect(toolChunk!.choices[0].delta.tool_calls![0].function.name).toBe("get_weather")
      expect(JSON.parse(toolChunk!.choices[0].delta.tool_calls![0].function.arguments)).toEqual({ city: "Paris" })
      expect(chunks.at(-1)!.choices[0].finish_reason).toBe("tool_calls")
      expect(sseText).toContain("data: [DONE]")
    } finally {
      delete process.env.FAKE_TOOLS_PROMPT
      await gateway.stop()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test("gateway --daemon writes gateway.pid/gateway.json metadata and supports status/stop", async () => {
    const dir = await mkdtemp(join(tmpdir(), "focuscode-gateway-daemon-"))
    const home = join(dir, "home")
    const configDir = join(home, ".config", "focuscode")
    const stateDirPath = join(home, ".local", "state", "focuscode")
    await mkdir(configDir, { recursive: true })
    await writeFile(
      join(configDir, "config.json"),
      JSON.stringify({ engine: "http", baseUrl: "http://127.0.0.1:9/v1", catalogUrl: "http://127.0.0.1:9/models" }),
      "utf8",
    )

    const port = await findFreePort("127.0.0.1")
    const runDaemonCli = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, "run", CLI, ...args], {
        cwd: dir,
        env: {
          PATH: process.env.PATH ?? "",
          TMPDIR: process.env.TMPDIR ?? tmpdir(),
          NO_COLOR: "1",
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_STATE_HOME: join(home, ".local", "state"),
          XDG_DATA_HOME: join(home, ".local", "share"),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { code, stdout, stderr }
    }

    try {
      const started = await runDaemonCli([
        "gateway",
        "start",
        "--daemon",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--concurrency",
        "2",
        "--max-rotations",
        "3",
        "--json",
      ])
      expect(started.code).toBe(0)
      const startJson = JSON.parse(started.stdout) as { ok: boolean; running: boolean; pid: number; port: number }
      expect(startJson.ok).toBe(true)
      expect(startJson.running).toBe(true)
      expect(startJson.port).toBe(port)

      const pidText = (await readFile(join(stateDirPath, "gateway.pid"), "utf8")).trim()
      expect(Number(pidText)).toBe(startJson.pid)
      const meta = JSON.parse(await readFile(join(stateDirPath, "gateway.json"), "utf8")) as {
        pid: number
        host: string
        port: number
        startedAt: number
      }
      expect(meta.pid).toBe(startJson.pid)
      expect(meta.host).toBe("127.0.0.1")
      expect(meta.port).toBe(port)
      expect(meta.startedAt).toBeGreaterThan(0)

      const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as {
        ok: boolean
        concurrency: number
        maxRotations: number
      }
      expect(health.ok).toBe(true)
      expect(health.concurrency).toBe(2)
      expect(health.maxRotations).toBe(3)

      const status = await runDaemonCli(["gateway", "status", "--host", "127.0.0.1", "--port", String(port), "--json"])
      expect(status.code).toBe(0)
      const statusJson = JSON.parse(status.stdout) as { running: boolean; pid: number }
      expect(statusJson.running).toBe(true)
      expect(statusJson.pid).toBe(startJson.pid)

      const stopped = await runDaemonCli(["gateway", "stop", "--json"])
      expect(stopped.code).toBe(0)
      const stopJson = JSON.parse(stopped.stdout) as { ok: boolean; stopped: boolean; pid: number }
      expect(stopJson.ok).toBe(true)
      expect(stopJson.stopped).toBe(true)
      expect(stopJson.pid).toBe(startJson.pid)

      const statusAfter = await runDaemonCli(["gateway", "status", "--host", "127.0.0.1", "--port", String(port), "--json"])
      expect(statusAfter.code).toBe(1)
      expect((JSON.parse(statusAfter.stdout) as { running: boolean }).running).toBe(false)
    } finally {
      await runDaemonCli(["gateway", "stop", "--json"]).catch(() => undefined)
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test("enforces tool_choice: 'none', isolates OpenAI tools workspace, sets content: null, and supports fenced JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "focuscode-gateway-iso-"))
    const binary = join(dir, "opencode")
    const captureFile = join(dir, "captures.jsonl")
    await writeFile(
      binary,
      `#!${process.execPath}
import { appendFileSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
const args = process.argv.slice(2)
const prompt = args[args.indexOf("--") + 1] ?? ""
const cwd = process.cwd()
const entries = readdirSync(cwd)
let opencodeCfg = null
try { opencodeCfg = JSON.parse(readFileSync(join(cwd, "opencode.json"), "utf8")) } catch {}
appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ cwd, entries, opencodeCfg, prompt }) + "\\n")

if (prompt.includes("FENCED_PROSE_CASE")) {
  console.log(JSON.stringify({
    type: "text",
    sessionID: "ses_iso_1",
    part: { id: "t1", text: 'Thinking first.\\n\`\`\`json\\n{"name":"lookup","arguments":{"q":"docs"}}\\n\`\`\`' }
  }))
} else {
  console.log(JSON.stringify({
    type: "text",
    sessionID: "ses_iso_2",
    part: { id: "t1", text: '<tool_call>{"name":"lookup","arguments":{"q":"ignored"}}</tool_call> plain answer' }
  }))
}
console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_iso", part: { tokens: { input: 3, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }))
`,
      "utf8",
    )
    await chmod(binary, 0o755)

    const tools = [
      {
        type: "function",
        function: {
          name: "lookup",
          description: "Search docs",
          parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        },
      },
    ]

    const gateway = startGateway({
      runtime: fakeRuntime("http://127.0.0.1:9", { enginePath: binary }),
      host: "127.0.0.1",
      port: 0,
      key: null,
    })

    try {
      // 1) OpenAI tools: [...] runs in an isolated empty temp workspace with opencode.json denying built-in tools
      //    and sets message.content = null when tool_calls are present (even if model emitted prose + fenced JSON).
      const toolRes = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "test-model",
          tools,
          messages: [{ role: "user", content: "FENCED_PROSE_CASE" }],
        }),
      })
      expect(toolRes.status).toBe(200)
      const toolJson = (await toolRes.json()) as {
        choices: {
          finish_reason: string
          message: { role: string; content: string | null; tool_calls?: { function: { name: string; arguments: string } }[] }
        }[]
      }
      expect(toolJson.choices[0].finish_reason).toBe("tool_calls")
      expect(toolJson.choices[0].message.content).toBeNull()
      expect(toolJson.choices[0].message.tool_calls).toHaveLength(1)
      expect(toolJson.choices[0].message.tool_calls![0].function.name).toBe("lookup")
      expect(JSON.parse(toolJson.choices[0].message.tool_calls![0].function.arguments)).toEqual({ q: "docs" })

      // 2) tool_choice: "none" omits external tool instructions and never returns tool_calls.
      const noneRes = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "test-model",
          tools,
          tool_choice: "none",
          messages: [{ role: "user", content: "NONE_CASE" }],
        }),
      })
      expect(noneRes.status).toBe(200)
      const noneJson = (await noneRes.json()) as {
        choices: { finish_reason: string; message: { content: string | null; tool_calls?: unknown[] } }[]
      }
      expect(noneJson.choices[0].finish_reason).toBe("stop")
      expect(noneJson.choices[0].message.tool_calls).toBeUndefined()
      expect(noneJson.choices[0].message.content).toContain("plain answer")

      const captures = (await readFile(captureFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) =>
          JSON.parse(line) as {
            cwd: string
            entries: string[]
            opencodeCfg: { permission?: Record<string, string> } | null
            prompt: string
          },
        )
      expect(captures).toHaveLength(2)

      // Workspace isolation assertions
      expect(captures[0]!.cwd).toContain("focuscode-gw-cwd-")
      expect(captures[0]!.entries).toEqual(["opencode.json"])
      expect(captures[0]!.opencodeCfg?.permission?.["*"]).toBeUndefined()
      expect(captures[0]!.opencodeCfg?.permission?.bash).toBe("deny")
      expect(captures[0]!.opencodeCfg?.permission?.read).toBe("deny")
      expect(captures[0]!.opencodeCfg?.permission?.skill).toBe("deny")
      expect(captures[0]!.prompt).toContain("Do NOT invoke ANY built-in local/workspace tools")
      // Temp workspace is cleaned up after request completes
      expect(await exists(captures[0]!.cwd)).toBe(false)

      // tool_choice: "none" must not include external tool declaration prompt
      expect(captures[1]!.prompt).not.toContain("--- AVAILABLE EXTERNAL TOOLS ---")
    } finally {
      await gateway.stop()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test("resets streamBuffer/inToolTag on SSE retry (both diverged and matching prefix)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "focuscode-gateway-sse-retry-"))
    const binary = join(dir, "opencode")
    await writeFile(
      binary,
      `#!${process.execPath}
const args = process.argv.slice(2)
const prompt = args[args.indexOf("--") + 1] ?? ""
const proxy = process.env.HTTPS_PROXY || "direct"
if (prompt.includes("DIVERGE_CASE")) {
  if (proxy === "direct") {
    // Emit unclosed <tool_call> tag then hit FreeUsageLimitError
    console.log(JSON.stringify({ type: "text", sessionID: "ses_r1", part: { id: "t1", text: 'Hold on <tool_call>{"name":"lookup","arg' } }))
    console.log(JSON.stringify({ type: "error", sessionID: "ses_r1", error: { type: "provider.free-limit", message: "Free usage limit reached." } }))
    process.exit(0)
  }
  // Retry emits completely different non-tool text
  console.log(JSON.stringify({ type: "text", sessionID: "ses_r2", part: { id: "t2", text: "Recovered cleanly without tool." } }))
  console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_r2", part: { tokens: { input: 2, output: 3, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }))
  process.exit(0)
}
if (proxy === "direct") {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_m1", part: { id: "t1", text: 'Wait <tool_call>{"name":"lookup",' } }))
  console.log(JSON.stringify({ type: "error", sessionID: "ses_m1", error: { type: "provider.free-limit", message: "Free usage limit reached." } }))
  process.exit(0)
}
console.log(JSON.stringify({ type: "text", sessionID: "ses_m2", part: { id: "t1", text: 'Wait <tool_call>{"name":"lookup","arguments":{"q":"ok"}}</tool_call>' } }))
console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_m2", part: { tokens: { input: 2, output: 3, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }))
`,
      "utf8",
    )
    await chmod(binary, 0o755)

    const tools = [
      {
        type: "function",
        function: {
          name: "lookup",
          description: "Search",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      },
    ]

    // 1) Diverged retry: unclosed <tool_call> from failed attempt must not corrupt retry output
    const runtime1 = fakeRuntime("http://127.0.0.1:9", {
      enginePath: binary,
      reset: async () => {
        runtime1.proxy = "http://127.0.0.1:9111"
        return { ok: true, proxy: runtime1.proxy }
      },
    })
    const gw1 = startGateway({ runtime: runtime1, host: "127.0.0.1", port: 0, key: null })
    try {
      const res = await fetch(`http://127.0.0.1:${gw1.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "test-model",
          stream: true,
          tools,
          messages: [{ role: "user", content: "DIVERGE_CASE" }],
        }),
      })
      expect(res.status).toBe(200)
      const sseText = await res.text()
      const events = sseText
        .split("\n\n")
        .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
        .map((l) => JSON.parse(l.slice(6)) as { choices: { delta: { content?: string; tool_calls?: unknown[] }; finish_reason: string | null }[] })
      const content = events.map((e) => e.choices[0].delta.content ?? "").join("")
      expect(content).toContain("Recovered cleanly without tool.")
      expect(content).not.toContain('"name":"lookup","arg')
      expect(events.at(-1)!.choices[0].finish_reason).toBe("stop")
    } finally {
      await gw1.stop()
    }

    // 2) Matching prefix retry: partial unclosed <tool_call> prefix carried cleanly without duplicating
    const runtime2 = fakeRuntime("http://127.0.0.1:9", {
      enginePath: binary,
      reset: async () => {
        runtime2.proxy = "http://127.0.0.1:9112"
        return { ok: true, proxy: runtime2.proxy }
      },
    })
    const gw2 = startGateway({ runtime: runtime2, host: "127.0.0.1", port: 0, key: null })
    try {
      const res = await fetch(`http://127.0.0.1:${gw2.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "test-model",
          stream: true,
          tools,
          messages: [{ role: "user", content: "MATCH_CASE" }],
        }),
      })
      expect(res.status).toBe(200)
      const sseText = await res.text()
      const events = sseText
        .split("\n\n")
        .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
        .map((l) =>
          JSON.parse(l.slice(6)) as {
            choices: {
              delta: { content?: string; tool_calls?: { function: { name: string; arguments: string } }[] }
              finish_reason: string | null
            }[]
          },
        )
      const toolChunk = events.find((e) => (e.choices[0].delta.tool_calls?.length ?? 0) > 0)
      expect(toolChunk).toBeDefined()
      expect(toolChunk!.choices[0].delta.tool_calls![0].function.name).toBe("lookup")
      expect(JSON.parse(toolChunk!.choices[0].delta.tool_calls![0].function.arguments)).toEqual({ q: "ok" })
      expect(events.at(-1)!.choices[0].finish_reason).toBe("tool_calls")
    } finally {
      await gw2.stop()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20_000)

  test("http mode continuous returns false when rotation fails instead of spinning", async () => {
    let upstreamCalls = 0
    let resetCalls = 0
    const upstream = startFakeServer(() => {
      upstreamCalls++
      return new Response(JSON.stringify(FREE_LIMIT), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "1" },
      })
    })
    const gateway = startGateway({
      runtime: fakeRuntime(upstream.url, {
        reset: async () => {
          resetCalls++
          return { ok: false, proxy: null }
        },
      }),
      host: "127.0.0.1",
      port: 0,
      key: null,
      maxRotations: 0,
      continuous: true,
    })

    try {
      const response = await fetch(`http://127.0.0.1:${gateway.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }], stream: false }),
      })
      expect(response.status).toBe(429)
      expect(resetCalls).toBe(1)
      expect(upstreamCalls).toBe(1)
    } finally {
      await gateway.stop()
      await upstream.stop()
    }
  }, 15_000)
})

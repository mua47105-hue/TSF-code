import { describe, expect, test, beforeEach, afterEach } from "bun:test"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DEFAULTS } from "../src/config"
import {
  engineEnabled,
  engineEnv,
  engineQuotaProbe,
  findEngine,
  probeEngineModel,
  runEngine,
} from "../src/engine/opencode"
import { FreeLimitError, UpstreamError } from "../src/errors"

let dir = ""
let binary = ""

const script = `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("2.5.1"); process.exit(0) }
const session = "ses_fake0123456789abcdef"
if (process.env.FAKE_LIMIT === "1") {
  console.log(JSON.stringify({ type: "error", sessionID: session, error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } }))
  process.exit(0)
}
if (process.env.FAKE_PROVIDER_LIMIT === "1") {
  console.log(JSON.stringify({
    type: "error",
    sessionID: session,
    error: {
      type: "provider.free-limit",
      message: "Limit reached on current egress",
      retryAfterMs: 12_500,
      response: { body: JSON.stringify({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } }) },
    },
  }))
  process.exit(0)
}
if (process.env.FAKE_PARTIAL_CRASH === "1") {
  console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: "partial output before crash" } }))
  console.error("fatal: segmentation fault")
  process.exit(2)
}
if (process.env.FAKE_ECHO_ARGS === "1") {
  console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: JSON.stringify(args) } }))
  process.exit(0)
}
if (process.env.FAKE_CANDIDATE_FALLBACK === "1") {
  const model = args[args.indexOf("--model") + 1]
  if (model === "opencode/bad-model") {
    console.log(JSON.stringify({ type: "error", sessionID: session, error: { type: "provider.no-route", message: "Model unavailable: opencode/bad-model" } }))
    process.exit(0)
  }
  console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: "OK" } }))
  process.exit(0)
}
if (process.env.FAKE_ERROR === "1") {
  console.log(JSON.stringify({ type: "error", sessionID: session, error: { type: "provider.no-route", message: "Model unavailable: opencode/nope" } }))
  process.exit(0)
}
if (process.env.FAKE_TEXT_LIMIT === "1") {
  console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "p1", text: "Free usage limit reached." } }))
  process.exit(0)
}
if (process.env.FAKE_REASONING === "1") {
  console.log(JSON.stringify({ type: "reasoning", sessionID: session, part: { id: "r1", text: "think " } }))
  console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: "hello" } }))
  console.log(JSON.stringify({ type: "reasoning", sessionID: session, part: { id: "r1", text: "think more" } }))
  console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: "hello world" } }))
  process.exit(0)
}
if (process.env.FAKE_DASH === "1") {
  const prompt = args[args.indexOf("--") + 1] ?? ""
  console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: prompt } }))
  process.exit(0)
}
const model = args[args.indexOf("--model") + 1]
console.log(JSON.stringify({ type: "step_start", sessionID: session, part: { id: "s1" } }))
console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: "hello " } }))
console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: "hello world" } }))
console.log(JSON.stringify({ type: "tool_use", sessionID: session, part: { tool: "read", state: { status: "completed", input: { path: "a.txt" }, output: "alpha" } } }))
console.log(JSON.stringify({ type: "step_finish", sessionID: session, part: { tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 3, write: 0 } }, cost: 0, reason: "stop" } }))
console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t2", text: " second" } }))
`

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "focuscode-engine-"))
  binary = join(dir, "opencode")
  await writeFile(binary, script, "utf8")
  await chmod(binary, 0o755)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const config = () => ({ ...structuredClone(DEFAULTS), enginePath: binary })

describe("engine", () => {
  test("findEngine honours an explicit path", () => {
    expect(findEngine(config())).toBe(binary)
    expect(findEngine({ ...config(), enginePath: join(dir, "missing") })).toBeNull()
  })

  test("engineEnabled defaults on and can be switched to http", () => {
    expect(engineEnabled(config())).toBe(true)
    expect(engineEnabled({ ...config(), engine: "http" })).toBe(false)
  })

  test("engineEnv clears inherited proxies when direct", () => {
    const previous = { ...process.env }
    process.env.HTTPS_PROXY = "http://127.0.0.1:9"
    const direct = engineEnv(null)
    expect(direct.HTTPS_PROXY).toBeUndefined()
    const proxied = engineEnv("http://127.0.0.1:9250")
    expect(proxied.HTTPS_PROXY).toBe("http://127.0.0.1:9250")
    expect(proxied.NO_PROXY).toContain("127.0.0.1")
    process.env = previous
  })

  test("runEngine parses text, tools, usage, and the session id", async () => {
    const deltas: string[] = []
    const tools: string[] = []
    const result = await runEngine({
      config: config(),
      cwd: dir,
      prompt: "hi",
      model: "big-pickle",
      proxy: null,
      hooks: { onText: (d) => deltas.push(d), onTool: (t) => tools.push(t.name) },
    })
    expect(result.sessionId).toBe("ses_fake0123456789abcdef")
    expect(result.text).toBe("hello world second")
    expect(deltas.join("")).toBe("hello world second")
    expect(result.tools).toHaveLength(1)
    expect(result.tools[0]?.output).toBe("alpha")
    expect(tools).toEqual(["read"])
    expect(result.usage).toEqual({ input: 10, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 0, cost: 0 })
  }, 20_000)

  test("runEngine maps a free-limit answer to FreeLimitError", async () => {
    process.env.FAKE_LIMIT = "1"
    try {
      await expect(runEngine({ config: config(), cwd: dir, prompt: "hi", model: "big-pickle", proxy: null })).rejects.toBeInstanceOf(
        FreeLimitError,
      )
    } finally {
      delete process.env.FAKE_LIMIT
    }
  }, 20_000)

  test("model text that merely mentions the limit is not an error", async () => {
    process.env.FAKE_TEXT_LIMIT = "1"
    try {
      const result = await runEngine({ config: config(), cwd: dir, prompt: "hi", model: "big-pickle", proxy: null })
      expect(result.text).toBe("Free usage limit reached.")
    } finally {
      delete process.env.FAKE_TEXT_LIMIT
    }
  }, 20_000)

  test("a provider error event is an UpstreamError, not an empty success", async () => {
    process.env.FAKE_ERROR = "1"
    try {
      await expect(runEngine({ config: config(), cwd: dir, prompt: "hi", model: "nope", proxy: null })).rejects.toBeInstanceOf(
        UpstreamError,
      )
    } finally {
      delete process.env.FAKE_ERROR
    }
  }, 20_000)

  test("reasoning deltas are tracked separately from text deltas", async () => {
    process.env.FAKE_REASONING = "1"
    try {
      const reasoning: string[] = []
      const result = await runEngine({
        config: config(),
        cwd: dir,
        prompt: "hi",
        model: "big-pickle",
        proxy: null,
        hooks: { onReasoning: (delta) => reasoning.push(delta) },
      })
      expect(result.text).toBe("hello world")
      expect(reasoning.join("")).toBe("think more")
    } finally {
      delete process.env.FAKE_REASONING
    }
  }, 20_000)

  test("a dash-leading prompt survives argument parsing", async () => {
    process.env.FAKE_DASH = "1"
    try {
      const result = await runEngine({
        config: config(),
        cwd: dir,
        prompt: "-dash prompt preserved",
        model: "big-pickle",
        proxy: null,
      })
      expect(result.text).toBe("-dash prompt preserved")
    } finally {
      delete process.env.FAKE_DASH
    }
  }, 20_000)

  test("captures retryAfterMs and provider.free-limit details into FreeLimitError", async () => {
    process.env.FAKE_PROVIDER_LIMIT = "1"
    try {
      let caught: unknown
      try {
        await runEngine({ config: config(), cwd: dir, prompt: "hi", model: "big-pickle", proxy: null })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(FreeLimitError)
      const limit = caught as FreeLimitError
      expect(limit.retryAfter).toBe(13)
      expect(limit.body).toContain("provider.free-limit")
      expect(limit.body).toContain("FreeUsageLimitError")
      expect(limit.message).toContain("Free usage limit reached for this egress address.")
      expect(limit.message).toContain("retrying in 13s")
    } finally {
      delete process.env.FAKE_PROVIDER_LIMIT
    }
  }, 20_000)

  test("non-zero exit fails with UpstreamError even when partial stdout was emitted", async () => {
    process.env.FAKE_PARTIAL_CRASH = "1"
    try {
      let caught: unknown
      try {
        await runEngine({ config: config(), cwd: dir, prompt: "hi", model: "big-pickle", proxy: null })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(UpstreamError)
      const err = caught as UpstreamError
      expect(err.status).toBe(2)
      expect(err.message).toContain("exited with code 2")
      expect(err.message).toContain("segmentation fault")
    } finally {
      delete process.env.FAKE_PARTIAL_CRASH
    }
  }, 20_000)

  test("passes --archived flag when archived is true and in probeEngineModel", async () => {
    process.env.FAKE_ECHO_ARGS = "1"
    try {
      const result = await runEngine({
        config: config(),
        cwd: dir,
        prompt: "hi",
        model: "opencode/big-pickle",
        proxy: null,
        archived: true,
      })
      const args = JSON.parse(result.text) as string[]
      expect(args).toContain("--archived")
      expect(args).toContain("opencode/big-pickle")

      const probed = await probeEngineModel(config(), "opencode/big-pickle", null, dir)
      expect(probed.state).toBe("ok")
      expect(probed.model).toBe("big-pickle")
      const probeArgs = JSON.parse(probed.body) as string[]
      expect(probeArgs).toContain("--archived")
    } finally {
      delete process.env.FAKE_ECHO_ARGS
    }
  }, 20_000)

  test("engineQuotaProbe falls back from offline candidates to the next working model", async () => {
    process.env.FAKE_CANDIDATE_FALLBACK = "1"
    try {
      const probe = engineQuotaProbe(config(), {
        cwd: dir,
        candidates: ["opencode/bad-model", "good-model"],
      })
      const result = await probe(null)
      expect(result).not.toBeNull()
      expect(result?.state).toBe("ok")
      expect(result?.model).toBe("good-model")
    } finally {
      delete process.env.FAKE_CANDIDATE_FALLBACK
    }
  }, 20_000)

  test("engineQuotaProbe returns last ProbeResult instead of null when all candidates fail", async () => {
    process.env.FAKE_ERROR = "1"
    try {
      const probe = engineQuotaProbe(config(), {
        cwd: dir,
        candidates: ["nope-a", "nope-b"],
      })
      const result = await probe(null)
      expect(result).not.toBeNull()
      expect(result?.state).toBe("offline")
      expect(result?.model).toBe("nope-b")
    } finally {
      delete process.env.FAKE_ERROR
    }
  }, 20_000)
})

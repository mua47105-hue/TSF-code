import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmod, exists, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DEFAULTS, type Config } from "../src/config"
import { commandRun } from "../src/commands/run"
import {
  buildSessionContextPrompt,
  createRecoveryCoordinator,
  createStreamRetryTracker,
  executeEngineWithRecovery,
  executeHttpWithRecovery,
} from "../src/engine/recovery"
import { loadSession } from "../src/agent/session"
import { CancelledError, FreeLimitError, ResetError, UpstreamError } from "../src/errors"
import { silentLogger } from "../src/log"
import type { State } from "../src/state"
import { startFakeServer, sse, chatDelta, chatDone, FREE_LIMIT, json } from "./fake-upstream"

let root = ""
let fakeEngine = ""
let prevStateHome: string | undefined
let prevDataHome: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "focuscode-recovery-"))
  prevStateHome = process.env.XDG_STATE_HOME
  prevDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_STATE_HOME = join(root, "state")
  process.env.XDG_DATA_HOME = join(root, "data")
  await mkdir(join(root, "state", "focuscode"), { recursive: true })
  await mkdir(join(root, "data", "focuscode"), { recursive: true })

  fakeEngine = join(root, "opencode")
  await writeFile(
    fakeEngine,
    `#!${process.execPath}
import { appendFileSync, writeFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("2.5.1"); process.exit(0) }
const model = args[args.indexOf("--model") + 1] ?? ""
const prompt = args[args.indexOf("--") + 1] ?? ""
const sessionIdx = args.indexOf("--session")
const sessionArg = sessionIdx !== -1 ? args[sessionIdx + 1] : null
const proxy = process.env.HTTPS_PROXY || "direct"
const xdg = process.env.XDG_DATA_HOME || ""

if (process.env.FAKE_REC_LOG) {
  appendFileSync(process.env.FAKE_REC_LOG, JSON.stringify({ model, proxy, xdg, sessionArg, prompt }) + "\\n")
}

const mode = process.env.FAKE_REC_MODE || "ok"

if (mode === "strict-429-always") {
  console.log(JSON.stringify({ type: "error", sessionID: "ses_lim", error: { type: "provider.free-limit", message: "Free usage limit reached.", retryAfterMs: 1000 } }))
  process.exit(0)
}

if (mode === "strict-429-until-proxy") {
  if (proxy !== (process.env.FAKE_REC_GOOD_PROXY || "http://127.0.0.1:9001")) {
    console.log(JSON.stringify({ type: "error", sessionID: "ses_lim", error: { type: "provider.free-limit", message: "Free usage limit reached.", retryAfterMs: 1000 } }))
    process.exit(0)
  }
  console.log(JSON.stringify({ type: "text", sessionID: "ses_ok", part: { id: "t1", text: "ok:" + model + ":" + proxy } }))
  process.exit(0)
}

if (mode === "no-route") {
  console.log(JSON.stringify({ type: "error", sessionID: "ses_nr", error: { type: "provider.no-route", message: "Model unavailable: " + model } }))
  process.exit(0)
}

if (mode === "startup-lock") {
  if (!xdg.includes("focuscode-xdg-")) {
    console.error("Error: Standalone server exited before reporting readiness (SQLITE_BUSY)")
    process.exit(1)
  }
  if (process.env.FAKE_REC_XDG_CAPTURE) {
    writeFileSync(process.env.FAKE_REC_XDG_CAPTURE, xdg, "utf8")
  }
  console.log(JSON.stringify({ type: "text", sessionID: "ses_iso", part: { id: "t1", text: "recovered-isolated" } }))
  process.exit(0)
}

if (mode === "session-missing") {
  if (sessionArg === "ses_missing") {
    console.error("session not found: ses_missing")
    process.exit(1)
  }
  console.log(JSON.stringify({ type: "text", sessionID: "ses_rebuilt", part: { id: "t1", text: "rebuilt-ok" } }))
  process.exit(0)
}

if (mode === "dedupe-retry") {
  if (proxy === "direct") {
    console.log(JSON.stringify({ type: "text", sessionID: "ses_d1", part: { id: "t1", text: "Hello " } }))
    console.log(JSON.stringify({ type: "error", sessionID: "ses_d1", error: { type: "provider.free-limit", message: "Free usage limit reached." } }))
    process.exit(0)
  }
  console.log(JSON.stringify({ type: "text", sessionID: "ses_d1", part: { id: "t1", text: "Hello world!" } }))
  process.exit(0)
}

if (mode === "critic-repair-limit") {
  if (prompt.includes("--- CRITIC FINDINGS TO FIX ---")) {
    console.log(JSON.stringify({ type: "error", sessionID: "ses_cr", error: { type: "provider.free-limit", message: "Free usage limit reached." } }))
    process.exit(0)
  }
  if (prompt.includes("Verify the primary assistant response")) {
    console.log(JSON.stringify({ type: "text", sessionID: "ses_cv", part: { id: "t1", text: JSON.stringify({ verdict: "FAIL", findings: ["bad math"] }) } }))
    process.exit(0)
  }
  console.log(JSON.stringify({ type: "text", sessionID: "ses_p", part: { id: "t1", text: "primary answer" } }))
  process.exit(0)
}

if (mode === "critic-repair-empty") {
  if (prompt.includes("--- CRITIC FINDINGS TO FIX ---")) {
    console.log(JSON.stringify({ type: "text", sessionID: "ses_cr", part: { id: "t1", text: "   " } }))
    process.exit(0)
  }
  if (prompt.includes("Verify the primary assistant response")) {
    console.log(JSON.stringify({ type: "text", sessionID: "ses_cv", part: { id: "t1", text: JSON.stringify({ verdict: "FAIL", findings: ["incomplete"] }) } }))
    process.exit(0)
  }
  console.log(JSON.stringify({ type: "text", sessionID: "ses_p", part: { id: "t1", text: "primary answer" } }))
  process.exit(0)
}

if (mode === "diverge-retry") {
  if (proxy === "direct") {
    console.log(JSON.stringify({ type: "text", sessionID: "ses_div", part: { id: "t1", text: "Draft prefix alpha" } }))
    console.log(JSON.stringify({ type: "error", sessionID: "ses_div", error: { type: "provider.free-limit", message: "Free usage limit reached." } }))
    process.exit(0)
  }
  console.log(JSON.stringify({ type: "text", sessionID: "ses_div", part: { id: "t2", text: "Draft completely new reply" } }))
  process.exit(0)
}

if (mode === "with-tools") {
  console.log(JSON.stringify({ type: "tool_use", sessionID: "ses_tools", part: { tool: "read", state: { status: "completed", input: { path: "README.md" }, output: "readme body" } } }))
  console.log(JSON.stringify({ type: "tool_use", sessionID: "ses_tools", part: { tool: "bash", state: { status: "error", input: { command: "false" }, output: "exit 1" } } }))
  console.log(JSON.stringify({ type: "text", sessionID: "ses_tools", part: { id: "t1", text: "Finished tools." } }))
  process.exit(0)
}

if (mode === "critic-fail-only") {
  if (prompt.includes("Verify the primary assistant response")) {
    console.log(JSON.stringify({ type: "text", sessionID: "ses_cf", part: { id: "t1", text: JSON.stringify({ verdict: "FAIL", findings: ["missing edge case"] }) } }))
    process.exit(0)
  }
  console.log(JSON.stringify({ type: "text", sessionID: "ses_cf", part: { id: "t1", text: "incomplete answer" } }))
  process.exit(0)
}

console.log(JSON.stringify({ type: "text", sessionID: "ses_ok", part: { id: "t1", text: "ok" } }))
`,
    "utf8",
  )
  await chmod(fakeEngine, 0o755)
})

afterEach(async () => {
  delete process.env.FAKE_REC_MODE
  delete process.env.FAKE_REC_LOG
  delete process.env.FAKE_REC_GOOD_PROXY
  delete process.env.FAKE_REC_XDG_CAPTURE
  if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = prevStateHome
  if (prevDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = prevDataHome
  await rm(root, { recursive: true, force: true })
})

function engineCfg(overrides: Partial<Config> = {}): Config {
  return {
    ...structuredClone(DEFAULTS),
    engine: "opencode",
    enginePath: fakeEngine,
    model: "fallback-other-model",
    models: ["fallback-other-model", "another-free-model"],
    ...overrides,
  }
}

function emptyState(): State {
  return {
    proxy: null,
    egress: null,
    verifiedAt: null,
    quota: null,
    resetAt: null,
    failedResetAt: null,
    tor: null,
    updatedAt: 0,
  }
}

describe("executeEngineWithRecovery & executeHttpWithRecovery", () => {
  test("strictly preserves requested model on 429 and provider.no-route (never switches models)", async () => {
    const logPath = join(root, "calls.jsonl")
    process.env.FAKE_REC_LOG = logPath
    process.env.FAKE_REC_MODE = "strict-429-until-proxy"
    process.env.FAKE_REC_GOOD_PROXY = "http://127.0.0.1:9001"

    const resetModels: string[] = []
    let rotations = 0
    const res = await executeEngineWithRecovery({
      config: engineCfg(),
      cwd: root,
      prompt: "hello",
      model: "pinned-user-model",
      proxy: null,
      maxRotations: 3,
      backoffBaseMs: 5,
      reset: async ({ model }) => {
        rotations++
        resetModels.push(model)
        return {
          ok: true,
          proxy: rotations === 1 ? "http://127.0.0.1:9000" : "http://127.0.0.1:9001",
          ip: `198.51.100.${rotations}`,
        }
      },
    })

    expect(res.result.text).toBe("ok:opencode/pinned-user-model:http://127.0.0.1:9001")
    expect(res.rotationsUsed).toBe(2)
    expect(resetModels).toEqual(["pinned-user-model", "pinned-user-model"])

    const logged = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { model: string })
    expect(logged.every((entry) => entry.model === "opencode/pinned-user-model")).toBe(true)

    // Permanent provider.no-route must throw UpstreamError without rotating or switching models.
    process.env.FAKE_REC_MODE = "no-route"
    let noRouteResets = 0
    await expect(
      executeEngineWithRecovery({
        config: engineCfg(),
        cwd: root,
        prompt: "hello",
        model: "pinned-user-model",
        proxy: null,
        maxRotations: 3,
        reset: async () => {
          noRouteResets++
          return { ok: true, proxy: "http://127.0.0.1:9001" }
        },
      }),
    ).rejects.toBeInstanceOf(UpstreamError)
    expect(noRouteResets).toBe(0)
  }, 20_000)

  test("retries startup lock with isolated XDG_DATA_HOME, reconstructs context, and cleans up temp dir", async () => {
    const logPath = join(root, "lock-calls.jsonl")
    const capturePath = join(root, "captured-xdg.txt")
    process.env.FAKE_REC_LOG = logPath
    process.env.FAKE_REC_MODE = "startup-lock"
    process.env.FAKE_REC_XDG_CAPTURE = capturePath

    const notices: string[] = []
    const res = await executeEngineWithRecovery({
      config: engineCfg(),
      cwd: root,
      prompt: "what is next?",
      model: "pinned-model",
      sessionId: "ses_prior",
      sessionMessages: [
        { role: "user", content: "remember code 42" },
        { role: "assistant", content: "I will remember 42." },
        { role: "user", content: "what is next?" },
      ],
      proxy: null,
      backoffBaseMs: 5,
      onNotice: (m) => notices.push(m),
    })

    expect(res.result.text).toBe("recovered-isolated")
    expect(res.usedEphemeralXdg).toBe(true)
    expect(res.transientRetries).toBe(1)
    expect(notices.some((n) => n.includes("isolated XDG_DATA_HOME"))).toBe(true)

    const usedXdg = (await readFile(capturePath, "utf8")).trim()
    expect(usedXdg).toContain("focuscode-xdg-")
    // Ephemeral XDG dir is removed in runEngine's finally block.
    expect(await exists(usedXdg)).toBe(false)

    const calls = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { sessionArg: string | null; prompt: string })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.sessionArg).toBe("ses_prior")
    expect(calls[1]!.sessionArg).toBeNull()
    expect(calls[1]!.prompt).toContain("remember code 42")
    expect(calls[1]!.prompt).toContain("I will remember 42.")
    expect(calls[1]!.prompt).toContain("what is next?")
  }, 20_000)

  test("deduplicates mid-turn streamed text on retry after FreeLimitError", async () => {
    process.env.FAKE_REC_MODE = "dedupe-retry"
    const streamed: string[] = []

    const res = await executeEngineWithRecovery({
      config: engineCfg(),
      cwd: root,
      prompt: "greet",
      model: "pinned-model",
      proxy: null,
      hooks: {
        onText: (delta) => streamed.push(delta),
      },
      reset: async () => ({ ok: true, proxy: "http://127.0.0.1:9009", ip: "198.51.100.9" }),
    })

    expect(res.result.text).toBe("Hello world!")
    expect(streamed.join("")).toBe("Hello world!")
  }, 20_000)

  test("coalesces concurrent rotations via createRecoveryCoordinator and enforces maxRotations", async () => {
    process.env.FAKE_REC_MODE = "strict-429-until-proxy"
    process.env.FAKE_REC_GOOD_PROXY = "http://127.0.0.1:9111"

    const coordinator = createRecoveryCoordinator(null)
    let resetCalls = 0
    const reset = async ({ seenIps }: { model: string; seenIps: Set<string> }) => {
      resetCalls++
      await Bun.sleep(80)
      seenIps.add("198.51.100.1")
      return { ok: true, proxy: "http://127.0.0.1:9111", ip: "198.51.100.2" }
    }

    const [a, b] = await Promise.all([
      executeEngineWithRecovery({
        config: engineCfg(),
        cwd: root,
        prompt: "one",
        model: "pinned-model",
        proxy: null,
        coordinator,
        isolatedXdg: true,
        reset,
      }),
      executeEngineWithRecovery({
        config: engineCfg(),
        cwd: root,
        prompt: "two",
        model: "pinned-model",
        proxy: null,
        coordinator,
        isolatedXdg: true,
        reset,
      }),
    ])

    expect(resetCalls).toBe(1)
    expect(a.proxy).toBe("http://127.0.0.1:9111")
    expect(b.proxy).toBe("http://127.0.0.1:9111")
    expect(coordinator.seenIps.has("198.51.100.1")).toBe(true)
    expect(coordinator.seenIps.has("198.51.100.2")).toBe(true)

    // maxRotations enforcement in executeEngineWithRecovery
    process.env.FAKE_REC_MODE = "strict-429-always"
    let cappedResets = 0
    await expect(
      executeEngineWithRecovery({
        config: engineCfg(),
        cwd: root,
        prompt: "three",
        model: "pinned-model",
        proxy: null,
        maxRotations: 2,
        continuous: false,
        reset: async () => {
          cappedResets++
          return { ok: true, proxy: `http://127.0.0.1:${9200 + cappedResets}`, ip: `198.51.100.${10 + cappedResets}` }
        },
      }),
    ).rejects.toBeInstanceOf(FreeLimitError)
    expect(cappedResets).toBe(2)

    // maxRotations enforcement in executeHttpWithRecovery
    let httpResets = 0
    await expect(
      executeHttpWithRecovery({
        config: engineCfg({ engine: "http" }),
        model: "pinned-model",
        proxy: null,
        maxRotations: 2,
        continuous: false,
        reset: async () => {
          httpResets++
          return { ok: true, proxy: `http://127.0.0.1:${9300 + httpResets}` }
        },
        execute: async () => {
          throw new FreeLimitError(429, "limit", 5)
        },
      }),
    ).rejects.toBeInstanceOf(ResetError)
    expect(httpResets).toBe(2)
  }, 20_000)

  test("continuous mode performs bounded cooldown wait and respects AbortSignal", async () => {
    // 1) Engine continuous cooldown waits once (bounded to 1s) then succeeds after cooldown.
    process.env.FAKE_REC_MODE = "strict-429-until-proxy"
    process.env.FAKE_REC_GOOD_PROXY = "http://127.0.0.1:9444"

    let engineRotations = 0
    const engineRes = await executeEngineWithRecovery({
      config: engineCfg(),
      cwd: root,
      prompt: "wait",
      model: "pinned-model",
      proxy: null,
      maxRotations: 1,
      continuous: true,
      cooldownMaxSec: 1,
      reset: async () => {
        engineRotations++
        if (engineRotations === 1) return { ok: false, proxy: null, retryAfter: 1 }
        return { ok: true, proxy: "http://127.0.0.1:9444", ip: "198.51.100.44" }
      },
    })
    expect(engineRes.continuousWaits).toBe(1)
    expect(engineRes.proxy).toBe("http://127.0.0.1:9444")

    // 2) HTTP continuous cooldown aborts promptly via AbortSignal.
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 120)
    await expect(
      executeHttpWithRecovery({
        config: engineCfg({ engine: "http" }),
        model: "pinned-model",
        proxy: null,
        maxRotations: 0,
        continuous: true,
        cooldownMaxSec: 30,
        signal: controller.signal,
        execute: async () => {
          throw new FreeLimitError(429, "limit", 30)
        },
      }),
    ).rejects.toBeInstanceOf(CancelledError)

    // 3) HTTP continuous cooldown succeeds after bounded wait + transient retry.
    let httpAttempts = 0
    const httpRes = await executeHttpWithRecovery({
      config: engineCfg({ engine: "http" }),
      model: "pinned-model",
      proxy: null,
      maxRotations: 1,
      continuous: true,
      cooldownMaxSec: 1,
      backoffBaseMs: 5,
      reset: async () => ({ ok: false, proxy: null, retryAfter: 1 }),
      execute: async () => {
        httpAttempts++
        if (httpAttempts === 1) throw new FreeLimitError(429, "limit", 1)
        if (httpAttempts === 2) throw new UpstreamError("bad gateway", 502, "bad gateway")
        return "http-recovered"
      },
    })
    expect(httpRes.result).toBe("http-recovered")
    expect(httpRes.continuousWaits).toBe(1)
    expect(httpRes.transientRetries).toBe(1)
  }, 20_000)

  test("reconstructs FocusCode Session.messages context on missing engine session", async () => {
    const prompt = buildSessionContextPrompt(
      [
        { role: "system", content: "ignored" },
        { role: "user", content: "first question" },
        {
          role: "assistant",
          content: "running tool",
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }],
        },
        { role: "tool", tool_call_id: "c1", content: "file-body" },
        { role: "user", content: "current question" },
      ],
      "current question",
    )
    expect(prompt).toContain("--- CONVERSATION HISTORY ---")
    expect(prompt).toContain("first question")
    expect(prompt).toContain("[tool_call read:")
    expect(prompt).toContain("Tool (c1):\nfile-body")
    expect(prompt).toContain("--- CURRENT USER REQUEST ---\ncurrent question")
    // Duplicate trailing current user prompt should not appear twice inside history.
    expect(prompt.indexOf("current question")).toBe(prompt.lastIndexOf("current question"))

    const logPath = join(root, "session-missing.jsonl")
    process.env.FAKE_REC_LOG = logPath
    process.env.FAKE_REC_MODE = "session-missing"

    const res = await executeEngineWithRecovery({
      config: engineCfg(),
      cwd: root,
      prompt: "current question",
      model: "pinned-model",
      sessionId: "ses_missing",
      sessionMessages: [
        { role: "user", content: "prior fact alpha" },
        { role: "assistant", content: "noted alpha" },
        { role: "user", content: "current question" },
      ],
      proxy: null,
    })

    expect(res.result.text).toBe("rebuilt-ok")
    const calls = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { sessionArg: string | null; prompt: string })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.sessionArg).toBe("ses_missing")
    expect(calls[1]!.sessionArg).toBeNull()
    expect(calls[1]!.prompt).toContain("prior fact alpha")
    expect(calls[1]!.prompt).toContain("noted alpha")
  }, 20_000)

  test("--critic-repair failure exits non-zero (3 on rate limit, 1 on repair error) in engine & http modes", async () => {
    const origLog = console.log
    const origErr = console.error
    console.log = () => {}
    console.error = () => {}

    try {
      // Engine mode: repair hits FreeLimitError -> exit code 3
      process.env.FAKE_REC_MODE = "critic-repair-limit"
      const codeLimit = await commandRun({
        config: engineCfg({ autoReset: false }),
        state: emptyState(),
        proxy: null,
        log: silentLogger,
        json: true,
        quiet: true,
        yolo: false,
        cwd: root,
        model: "pinned-model",
        continueSession: false,
        maxSteps: 3,
        critic: true,
        criticRepair: true,
        prompt: ["solve", "this"],
      })
      expect(codeLimit).toBe(3)

      // Engine mode: repair returns empty output -> exit code 1
      process.env.FAKE_REC_MODE = "critic-repair-empty"
      const codeEmpty = await commandRun({
        config: engineCfg({ autoReset: false }),
        state: emptyState(),
        proxy: null,
        log: silentLogger,
        json: true,
        quiet: true,
        yolo: false,
        cwd: root,
        model: "pinned-model",
        continueSession: false,
        maxSteps: 3,
        critic: true,
        criticRepair: true,
        prompt: ["solve", "this"],
      })
      expect(codeEmpty).toBe(1)

      // HTTP mode: repair returns 429 -> exit code 3
      let httpStep = 0
      const server = startFakeServer(() => {
        httpStep++
        if (httpStep === 1) return sse([chatDelta("draft answer"), chatDone()])
        if (httpStep === 2) return sse([chatDelta('{"verdict":"FAIL","findings":["wrong"]}'), chatDone()])
        return json(FREE_LIMIT, 429)
      })
      try {
        const httpLimit = await commandRun({
          config: engineCfg({
            engine: "http",
            baseUrl: `${server.url}/v1`,
            catalogUrl: `${server.url}/models`,
            autoReset: false,
          }),
          state: emptyState(),
          proxy: null,
          log: silentLogger,
          json: true,
          quiet: true,
          yolo: false,
          cwd: root,
          model: "pinned-model",
          continueSession: false,
          maxSteps: 3,
          critic: true,
          criticRepair: true,
          prompt: ["solve", "http"],
        })
        expect(httpLimit).toBe(3)
      } finally {
        await server.stop()
      }
    } finally {
      console.log = origLog
      console.error = origErr
    }
  }, 20_000)

  test("createStreamRetryTracker separates diverged prefixes cleanly and preserves multi-retry memory", async () => {
    const emitted: string[] = []
    const reasoningEmitted: string[] = []
    const notices: string[] = []
    const tracker = createStreamRetryTracker({
      onText: (d) => emitted.push(d),
      onReasoning: (d) => reasoningEmitted.push(d),
      onNotice: (m) => notices.push(m),
    })

    // Attempt 1 emits partial text & reasoning, then fails.
    tracker.beginAttempt()
    tracker.onReasoning("plan a")
    tracker.onText("Hello world")
    tracker.markAttemptFailed()

    // Attempt 2 matches "Hello " then diverges to "Hello there", and fails too.
    tracker.beginAttempt()
    tracker.onReasoning("plan b")
    tracker.onText("Hello ")
    expect(emitted.join("")).toBe("Hello world")
    tracker.onText("there")
    expect(notices).toEqual(["retrying response after interruption..."])
    expect(emitted.join("")).toBe("Hello world\n\nHello there")
    expect(reasoningEmitted.join("")).toBe("plan a\nplan b")
    tracker.markAttemptFailed()

    // Attempt 3 extends Attempt 2 ("Hello there" -> "Hello there again") without repeating Attempt 2.
    tracker.beginAttempt()
    tracker.onText("Hello there")
    expect(emitted.join("")).toBe("Hello world\n\nHello there")
    tracker.onText(" again")
    expect(emitted.join("")).toBe("Hello world\n\nHello there again")

    // Integration with executeEngineWithRecovery on diverged retry.
    process.env.FAKE_REC_MODE = "diverge-retry"
    const engineStreamed: string[] = []
    const engineNotices: string[] = []
    const res = await executeEngineWithRecovery({
      config: engineCfg(),
      cwd: root,
      prompt: "diverge",
      model: "pinned-model",
      proxy: null,
      onNotice: (m) => engineNotices.push(m),
      hooks: { onText: (d) => engineStreamed.push(d) },
      reset: async () => ({ ok: true, proxy: "http://127.0.0.1:9010", ip: "198.51.100.10" }),
    })
    expect(res.result.text).toBe("Draft completely new reply")
    expect(engineStreamed.join("")).toBe("Draft prefix alpha\n\nDraft completely new reply")
    expect(engineNotices.some((n) => n.includes("retrying response after interruption"))).toBe(true)
  }, 20_000)

  test("engineTurn persists result.tools into Session.messages and --critic without --critic-repair exits 1 on FAIL", async () => {
    const capturedJson: string[] = []
    const origLog = console.log
    const origErr = console.error
    console.log = (chunk?: unknown) => capturedJson.push(String(chunk ?? ""))
    console.error = () => {}

    try {
      // 1) engineTurn saves result.tools into Session.messages
      process.env.FAKE_REC_MODE = "with-tools"
      const toolsCode = await commandRun({
        config: engineCfg({ autoReset: false }),
        state: emptyState(),
        proxy: null,
        log: silentLogger,
        json: true,
        quiet: true,
        yolo: true,
        cwd: root,
        sessionId: "ses_local_tools_test",
        model: "pinned-model",
        continueSession: false,
        maxSteps: 3,
        critic: false,
        criticRepair: false,
        prompt: ["inspect", "readme"],
      })
      expect(toolsCode).toBe(0)

      const savedSession = await loadSession("ses_local_tools_test")
      expect(savedSession).not.toBeNull()
      const roles = savedSession!.messages.map((m) => m.role)
      expect(roles).toEqual(["user", "assistant", "tool", "tool", "assistant"])
      const toolCallsMsg = savedSession!.messages[1] as { role: "assistant"; content: null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] }
      expect(toolCallsMsg.content).toBeNull()
      expect(toolCallsMsg.tool_calls).toHaveLength(2)
      expect(toolCallsMsg.tool_calls![0]!.function.name).toBe("read")
      expect(JSON.parse(toolCallsMsg.tool_calls![0]!.function.arguments)).toEqual({ path: "README.md" })
      const firstToolMsg = savedSession!.messages[2] as { role: "tool"; tool_call_id: string; content: string }
      expect(firstToolMsg.tool_call_id).toBe(toolCallsMsg.tool_calls![0]!.id)
      expect(firstToolMsg.content).toBe("readme body")
      const secondToolMsg = savedSession!.messages[3] as { role: "tool"; content: string }
      expect(secondToolMsg.content).toBe("[error] exit 1")
      expect(savedSession!.messages[4]).toEqual({ role: "assistant", content: "Finished tools." })

      // 2) --critic without --critic-repair exits 1 on FAIL in engine mode
      capturedJson.length = 0
      process.env.FAKE_REC_MODE = "critic-fail-only"
      const engineFailCode = await commandRun({
        config: engineCfg({ autoReset: false }),
        state: emptyState(),
        proxy: null,
        log: silentLogger,
        json: true,
        quiet: true,
        yolo: true,
        cwd: root,
        model: "pinned-model",
        continueSession: false,
        maxSteps: 3,
        critic: true,
        criticRepair: false,
        prompt: ["answer"],
      })
      expect(engineFailCode).toBe(1)
      const enginePayload = JSON.parse(capturedJson.join("\n")) as {
        code: number
        error: string
        critic: { passed: boolean; verdict: string }
      }
      expect(enginePayload.code).toBe(1)
      expect(enginePayload.critic.passed).toBe(false)
      expect(enginePayload.critic.verdict).toBe("FAIL")

      // 3) --critic without --critic-repair exits 1 on FAIL in http mode
      capturedJson.length = 0
      let step = 0
      const server = startFakeServer(() => {
        step++
        if (step === 1) return sse([chatDelta("draft"), chatDone()])
        return sse([chatDelta('{"verdict":"FAIL","findings":["unverified"]}'), chatDone()])
      })
      try {
        const httpFailCode = await commandRun({
          config: engineCfg({
            engine: "http",
            baseUrl: `${server.url}/v1`,
            catalogUrl: `${server.url}/models`,
            autoReset: false,
          }),
          state: emptyState(),
          proxy: null,
          log: silentLogger,
          json: true,
          quiet: true,
          yolo: true,
          cwd: root,
          model: "pinned-model",
          continueSession: false,
          maxSteps: 3,
          critic: true,
          criticRepair: false,
          prompt: ["answer", "http"],
        })
        expect(httpFailCode).toBe(1)
        const httpPayload = JSON.parse(capturedJson.join("\n")) as {
          code: number
          critic: { passed: boolean; verdict: string }
        }
        expect(httpPayload.code).toBe(1)
        expect(httpPayload.critic.passed).toBe(false)
      } finally {
        await server.stop()
      }
    } finally {
      console.log = origLog
      console.error = origErr
    }
  }, 20_000)
})

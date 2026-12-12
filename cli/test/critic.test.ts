import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DEFAULTS, type Config } from "../src/config"
import { parseCriticVerdict, runCritic } from "../src/commands/critic"
import { startFakeServer, sse, chatDelta, chatDone, json } from "./fake-upstream"

let dir = ""
let fakeEngine = ""

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "focuscode-critic-"))
  fakeEngine = join(dir, "opencode")
  await writeFile(
    fakeEngine,
    `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("2.5.1"); process.exit(0) }
const prompt = args[args.indexOf("--") + 1] ?? ""
if (process.env.FAKE_CRITIC_MODE === "bad-json") {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_c1", part: { id: "t1", text: "not json at all" } }))
  process.exit(0)
}
if (process.env.FAKE_CRITIC_MODE === "crash") {
  console.error("engine crashed")
  process.exit(2)
}
if (process.env.FAKE_CRITIC_MODE === "check-archived") {
  const archived = args.includes("--archived")
  console.log(JSON.stringify({
    type: "text",
    sessionID: "ses_c2",
    part: { id: "t1", text: JSON.stringify({ verdict: archived ? "PASS" : "FAIL", findings: archived ? [] : ["missing --archived"] }) },
  }))
  process.exit(0)
}
if (prompt.includes("--- CRITIC FINDINGS TO FIX ---")) {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_c3", part: { id: "t1", text: "repaired engine answer" } }))
  process.exit(0)
}
if (prompt.includes("repaired engine answer")) {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_c4", part: { id: "t1", text: JSON.stringify({ verdict: "PASS", findings: [] }) } }))
  process.exit(0)
}
console.log(JSON.stringify({ type: "text", sessionID: "ses_c5", part: { id: "t1", text: JSON.stringify({ verdict: "FAIL", findings: ["stale answer"] }) } }))
`,
    "utf8",
  )
  await chmod(fakeEngine, 0o755)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function httpConfig(url: string): Config {
  return {
    ...structuredClone(DEFAULTS),
    engine: "http",
    baseUrl: url,
    catalogUrl: `${url}/models`,
    model: "test-model",
    models: ["test-model"],
  }
}

function engineConfig(): Config {
  return {
    ...structuredClone(DEFAULTS),
    engine: "opencode",
    enginePath: fakeEngine,
    model: "test-model",
    models: ["test-model"],
  }
}

describe("parseCriticVerdict", () => {
  test("parses strict and fenced PASS/FAIL JSON and rejects malformed output", () => {
    expect(parseCriticVerdict('{"verdict":"PASS","findings":[]}')).toEqual({
      ok: true,
      verdict: "PASS",
      findings: [],
    })
    expect(
      parseCriticVerdict('Here is the verdict:\n```json\n{"verdict":"fail","findings":["missing edge case"]}\n```'),
    ).toEqual({
      ok: true,
      verdict: "FAIL",
      findings: ["missing edge case"],
    })
    expect(parseCriticVerdict('{"verdict":"FAIL","findings":[]}')).toEqual({
      ok: true,
      verdict: "FAIL",
      findings: ["critic returned FAIL without detailed findings"],
    })
    expect(parseCriticVerdict("   ").ok).toBe(false)
    expect(parseCriticVerdict("LGTM!").ok).toBe(false)
    expect(parseCriticVerdict('{"verdict":"MAYBE","findings":[]}').ok).toBe(false)
  })
})

describe("runCritic", () => {
  test("returns PASS without repair when primary response passes", async () => {
    const server = startFakeServer(() =>
      sse([chatDelta('{"verdict":"PASS","findings":[]}'), chatDone()]),
    )
    try {
      const outcome = await runCritic({
        config: httpConfig(server.url),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "What is 2+2?",
        response: "4",
        repair: true,
      })
      expect(outcome.finalText).toBe("4")
      expect(outcome.report).toEqual({
        passed: true,
        verdict: "PASS",
        findings: [],
        repaired: false,
      })
    } finally {
      await server.stop()
    }
  })

  test("returns FAIL without modifying response when repair is false", async () => {
    const server = startFakeServer(() =>
      sse([chatDelta('{"verdict":"FAIL","findings":["answer is incomplete"]}'), chatDone()]),
    )
    try {
      const outcome = await runCritic({
        config: httpConfig(server.url),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "Explain",
        response: "short",
        repair: false,
      })
      expect(outcome.finalText).toBe("short")
      expect(outcome.report).toEqual({
        passed: false,
        verdict: "FAIL",
        findings: ["answer is incomplete"],
        repaired: false,
      })
    } finally {
      await server.stop()
    }
  })

  test("runs repair pass and re-verifies when repair is true", async () => {
    let calls = 0
    const server = startFakeServer(async (req) => {
      calls++
      const body = (await req.json()) as { messages: { content: string }[] }
      const userPrompt = body.messages.at(-1)?.content ?? ""
      if (userPrompt.includes("--- CRITIC FINDINGS TO FIX ---")) {
        return sse([chatDelta("4 (verified)"), chatDone()])
      }
      if (userPrompt.includes("4 (verified)")) {
        return sse([chatDelta('{"verdict":"PASS","findings":[]}'), chatDone()])
      }
      return sse([chatDelta('{"verdict":"FAIL","findings":["wrong number 5"]}'), chatDone()])
    })
    try {
      const outcome = await runCritic({
        config: httpConfig(server.url),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "What is 2+2?",
        response: "5",
        repair: true,
      })
      expect(calls).toBe(3)
      expect(outcome.finalText).toBe("4 (verified)")
      expect(outcome.report).toEqual({
        passed: true,
        verdict: "PASS",
        findings: [],
        repaired: true,
      })
    } finally {
      await server.stop()
    }
  })

  test("returns ERROR verdict on malformed critic JSON or HTTP request failure", async () => {
    const badJsonServer = startFakeServer(() => sse([chatDelta("not valid json"), chatDone()]))
    try {
      const badJson = await runCritic({
        config: httpConfig(badJsonServer.url),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "hi",
        response: "hello",
        repair: true,
      })
      expect(badJson.finalText).toBe("hello")
      expect(badJson.report.passed).toBe(false)
      expect(badJson.report.verdict).toBe("ERROR")
      expect(badJson.report.repaired).toBe(false)
      expect(badJson.report.error).toContain("not a valid PASS/FAIL JSON verdict")
    } finally {
      await badJsonServer.stop()
    }

    const failServer = startFakeServer(() => json({ error: { message: "upstream boom" } }, 500))
    try {
      const failed = await runCritic({
        config: httpConfig(failServer.url),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "hi",
        response: "hello",
        repair: false,
      })
      expect(failed.finalText).toBe("hello")
      expect(failed.report.passed).toBe(false)
      expect(failed.report.verdict).toBe("ERROR")
      expect(failed.report.error).toContain("500")
    } finally {
      await failServer.stop()
    }
  })

  test("works with opencode engine, passes --archived, and returns ERROR on bad JSON or crash", async () => {
    process.env.FAKE_CRITIC_MODE = "check-archived"
    try {
      const archivedOk = await runCritic({
        config: engineConfig(),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "hi",
        response: "ok",
        repair: false,
      })
      expect(archivedOk.report.verdict).toBe("PASS")
      expect(archivedOk.report.passed).toBe(true)

      process.env.FAKE_CRITIC_MODE = "bad-json"
      const badJson = await runCritic({
        config: engineConfig(),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "hi",
        response: "ok",
        repair: false,
      })
      expect(badJson.report.verdict).toBe("ERROR")
      expect(badJson.report.passed).toBe(false)

      process.env.FAKE_CRITIC_MODE = "crash"
      const crashed = await runCritic({
        config: engineConfig(),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "hi",
        response: "ok",
        repair: false,
      })
      expect(crashed.report.verdict).toBe("ERROR")
      expect(crashed.report.passed).toBe(false)

      delete process.env.FAKE_CRITIC_MODE
      const repaired = await runCritic({
        config: engineConfig(),
        cwd: dir,
        model: "test-model",
        proxy: null,
        prompt: "hi",
        response: "stale",
        repair: true,
      })
      expect(repaired.finalText).toBe("repaired engine answer")
      expect(repaired.report).toEqual({
        passed: true,
        verdict: "PASS",
        findings: [],
        repaired: true,
      })
    } finally {
      delete process.env.FAKE_CRITIC_MODE
    }
  }, 20_000)
})

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DEFAULTS } from "../src/config"
import { commandQuota } from "../src/commands/quota"
import { silentLogger } from "../src/log"
import { loadState, type State } from "../src/state"
import { startFakeServer, FREE_LIMIT, json } from "./fake-upstream"

let root = ""
let fakeEngine = ""
let prevStateHome: string | undefined
let prevFetch: typeof globalThis.fetch

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "focuscode-quota-"))
  prevStateHome = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = join(root, "state")

  fakeEngine = join(root, "opencode")
  await writeFile(
    fakeEngine,
    `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("2.5.1"); process.exit(0) }
if (process.env.FAKE_QUOTA_LIMIT === "1") {
  console.log(JSON.stringify({
    type: "error",
    sessionID: "ses_q1",
    error: { type: "provider.free-limit", message: "Free usage limit reached.", retryAfterMs: 30_000 },
  }))
  process.exit(0)
}
console.log(JSON.stringify({ type: "text", sessionID: "ses_q2", part: { id: "t1", text: "OK" } }))
console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_q2", part: { tokens: { input: 2, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }))
`,
    "utf8",
  )
  await chmod(fakeEngine, 0o755)

  prevFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes("cloudflare.com/cdn-cgi/trace")) {
      return new Response("ip=198.51.100.77\nloc=US\ncolo=SJC\nwarp=off\n", { status: 200 })
    }
    return prevFetch(input, init)
  }) as typeof fetch
})

afterAll(async () => {
  globalThis.fetch = prevFetch
  if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = prevStateHome
  await rm(root, { recursive: true, force: true })
})

describe("quota --probe", () => {
  test("updates state.json to ok without poisoning it from raw 429 when opencode succeeds", async () => {
    const server = startFakeServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") {
        return json({
          object: "list",
          data: [{ id: "big-pickle", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } }],
        })
      }
      return new Response(JSON.stringify(FREE_LIMIT), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "72000" },
      })
    })

    const originalLog = console.log
    let captured = ""
    console.log = (chunk?: unknown) => {
      captured += `${String(chunk ?? "")}\n`
    }

    try {
      const state: State = {
        proxy: null,
        egress: null,
        quota: null,
        resetAt: null,
        failedResetAt: null,
        verifiedAt: null,
        tor: null,
        updatedAt: 0,
      }
      const config = {
        ...structuredClone(DEFAULTS),
        engine: "opencode" as const,
        enginePath: fakeEngine,
        baseUrl: `${server.url}/v1`,
        catalogUrl: `${server.url}/models`,
        model: "big-pickle",
        models: ["big-pickle"],
      }

      const code = await commandQuota({
        config,
        state,
        proxy: null,
        log: silentLogger,
        json: true,
        live: true,
      })

      expect(code).toBe(0)
      const output = JSON.parse(captured) as { verdict: string; state: string; live: { ok: boolean } }
      expect(output.verdict).toBe("available")
      expect(output.state).toBe("ok")
      expect(output.live.ok).toBe(true)

      const persisted = await loadState()
      expect(persisted.quota?.state).toBe("ok")
      expect(persisted.quota?.status).toBe(200)
      expect(persisted.resetAt).toBeNull()
      expect(persisted.verifiedAt).not.toBeNull()
      expect(persisted.egress?.ip).toBe("198.51.100.77")

      const rawState = await readFile(join(root, "state", "focuscode", "state.json"), "utf8")
      expect(JSON.parse(rawState).quota.state).toBe("ok")
    } finally {
      console.log = originalLog
      await server.stop()
    }
  }, 20_000)

  test("records exhausted state when live opencode probe hits FreeLimitError", async () => {
    process.env.FAKE_QUOTA_LIMIT = "1"
    const server = startFakeServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") {
        return json({
          object: "list",
          data: [{ id: "big-pickle", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } }],
        })
      }
      return json(FREE_LIMIT, 429)
    })

    const originalLog = console.log
    let captured = ""
    console.log = (chunk?: unknown) => {
      captured += `${String(chunk ?? "")}\n`
    }

    try {
      const state: State = {
        proxy: null,
        egress: null,
        quota: null,
        resetAt: null,
        failedResetAt: null,
        verifiedAt: null,
        tor: null,
        updatedAt: 0,
      }
      const config = {
        ...structuredClone(DEFAULTS),
        engine: "opencode" as const,
        enginePath: fakeEngine,
        baseUrl: `${server.url}/v1`,
        catalogUrl: `${server.url}/models`,
        model: "big-pickle",
        models: ["big-pickle"],
      }

      const code = await commandQuota({
        config,
        state,
        proxy: null,
        log: silentLogger,
        json: true,
        live: true,
      })

      expect(code).toBe(2)
      const output = JSON.parse(captured) as { verdict: string; state: string; retryAfter: number | null }
      expect(output.verdict).toBe("blocked")
      expect(output.state).toBe("exhausted")
      expect(output.retryAfter).toBe(30)

      const persisted = await loadState()
      expect(persisted.quota?.state).toBe("exhausted")
      expect(persisted.resetAt).not.toBeNull()
    } finally {
      delete process.env.FAKE_QUOTA_LIMIT
      console.log = originalLog
      await server.stop()
    }
  }, 20_000)
})

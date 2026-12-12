import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod as chmodP, mkdir as mkdirP, mkdtemp as mkdtempP, rm as rmP, writeFile as writeFileP } from "node:fs/promises"
import * as http from "node:http"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DEFAULTS } from "../src/config"
import { commandBench } from "../src/commands/bench"
import { silentLogger } from "../src/log"
import type { State } from "../src/state"
import { startFakeServer, FREE_LIMIT, json } from "./fake-upstream"

const CLI = join(import.meta.dir, "..", "src", "index.ts")
let root = ""
let home = ""
let project = ""
let fakeEngine = ""

const fakeEngineScript = `#!${process.execPath}
import { readFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("2.5.1"); process.exit(0) }
const prompt = args[args.indexOf("--") + 1] ?? ""
const fileMatch = /bench-token-\\d+\\.txt/.exec(prompt)
let text = ""
if (fileMatch && args.includes("--auto")) {
  const token = readFileSync(fileMatch[0], "utf8").trim()
  console.log(JSON.stringify({
    type: "tool_use",
    sessionID: "ses_bench",
    part: { tool: "read", state: { status: "completed", input: { path: fileMatch[0] }, output: token } },
  }))
  text = token
} else {
  const nonceMatch = /BENCH_[a-f0-9-]+/i.exec(prompt)
  text = nonceMatch ? nonceMatch[0] : "NO_NONCE"
}
console.log(JSON.stringify({ type: "text", sessionID: "ses_bench", part: { id: "t1", text } }))
console.log(JSON.stringify({
  type: "step_finish",
  sessionID: "ses_bench",
  part: { tokens: { input: 11, output: 4, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 },
}))
`

async function startLocalOnlyProxy(): Promise<{ url: string; stop: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const target = req.url ?? ""
    if (!target.startsWith("http://127.0.0.1:")) {
      res.writeHead(502)
      res.end("blocked non-local request")
      return
    }
    const parsed = new URL(target)
    const upstreamReq = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstreamReq.on("error", () => {
      res.writeHead(502)
      res.end("proxy upstream error")
    })
    req.pipe(upstreamReq)
  })
  // Reject CONNECT tunnels (e.g. cloudflare trace) immediately so zero live network calls occur.
  server.on("connect", (_req, socket) => {
    socket.destroy()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}`,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

beforeAll(async () => {
  root = await mkdtempP(join(tmpdir(), "focuscode-bench-test-"))
  home = join(root, "home")
  project = join(root, "project")
  fakeEngine = join(root, "opencode")
  await mkdirP(join(home, ".config", "focuscode"), { recursive: true })
  await mkdirP(project, { recursive: true })
  await writeFileP(fakeEngine, fakeEngineScript, "utf8")
  await chmodP(fakeEngine, 0o755)
})

afterAll(async () => {
  await rmP(root, { recursive: true, force: true })
})

describe("bench", () => {
  test("commandBench compares raw-http 429 vs opencode --tool-use on identical egress", async () => {
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("cloudflare.com/cdn-cgi/trace")) {
        return new Response("ip=198.51.100.42\nloc=US\ncolo=SJC\nwarp=off\n", { status: 200 })
      }
      return prevFetch(input, init)
    }) as typeof fetch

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
      const code = await commandBench({
        config: {
          ...structuredClone(DEFAULTS),
          engine: "opencode",
          enginePath: fakeEngine,
          baseUrl: `${server.url}/v1`,
          catalogUrl: `${server.url}/models`,
          model: "big-pickle",
          models: ["big-pickle"],
        },
        state,
        proxy: null,
        log: silentLogger,
        json: true,
        runs: 2,
        concurrency: 1,
        models: ["big-pickle"],
        toolUse: true,
        compareRaw: true,
        allowReset: false,
        cwd: project,
      })

      expect(code).toBe(0)
      const payload = JSON.parse(captured) as {
        stats: {
          rawHttp: { runs: number; passed: number; rateLimits: number }
          opencode: { runs: number; passed: number; rateLimits: number }
        }
        verdict: {
          claimsUnlimited: boolean
          sameEgressDivergence: boolean
          egressIps: string[]
        }
        results: { target: string; toolsUsed: number; passed: boolean; errorType: string | null }[]
      }

      expect(payload.stats.rawHttp.runs).toBe(2)
      expect(payload.stats.rawHttp.passed).toBe(0)
      expect(payload.stats.rawHttp.rateLimits).toBe(2)
      expect(payload.stats.opencode.runs).toBe(2)
      expect(payload.stats.opencode.passed).toBe(2)
      expect(payload.verdict.claimsUnlimited).toBe(false)
      expect(payload.verdict.sameEgressDivergence).toBe(true)
      expect(payload.verdict.egressIps).toEqual(["198.51.100.42"])
      expect(payload.results.filter((r) => r.target === "opencode").every((r) => r.toolsUsed === 1 && r.passed)).toBe(true)
    } finally {
      console.log = originalLog
      globalThis.fetch = prevFetch
      await server.stop()
    }
  }, 20_000)

  test("focuscode bench --compare-raw --tool-use --json runs end-to-end via CLI", async () => {
    const proxy = await startLocalOnlyProxy()
    const gateway = startFakeServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") {
        return json({
          object: "list",
          data: [{ id: "big-pickle", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } }],
        })
      }
      return json(FREE_LIMIT, 429)
    })

    await writeFileP(
      join(home, ".config", "focuscode", "config.json"),
      JSON.stringify(
        {
          baseUrl: `${gateway.url}/v1`,
          catalogUrl: `${gateway.url}/models`,
          engine: "opencode",
          enginePath: fakeEngine,
          model: "big-pickle",
          models: ["big-pickle"],
        },
        null,
        2,
      ) + "\n",
    )

    try {
      const proc = Bun.spawn(
        [
          process.execPath,
          "run",
          CLI,
          "bench",
          "--runs",
          "1",
          "--compare-raw",
          "--tool-use",
          "--no-reset",
          "--proxy",
          proxy.url,
          "--json",
        ],
        {
          cwd: project,
          env: {
            PATH: process.env.PATH ?? "",
            TMPDIR: process.env.TMPDIR ?? "/tmp",
            NO_COLOR: "1",
            HOME: home,
            XDG_CONFIG_HOME: join(home, ".config"),
            XDG_STATE_HOME: join(home, ".local", "state"),
            XDG_DATA_HOME: join(home, ".local", "share"),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(stderr).toBe("")
      expect(code).toBe(0)
      const parsed = JSON.parse(stdout) as {
        config: { toolUse: boolean; compareRaw: boolean }
        stats: { rawHttp: { rateLimits: number }; opencode: { passed: number } }
        verdict: { claimsUnlimited: boolean; sameEgressDivergence: boolean }
        results: { target: string; toolsUsed: number; passed: boolean }[]
      }
      expect(parsed.config.toolUse).toBe(true)
      expect(parsed.config.compareRaw).toBe(true)
      expect(parsed.stats.rawHttp.rateLimits).toBe(1)
      expect(parsed.stats.opencode.passed).toBe(1)
      expect(parsed.verdict.claimsUnlimited).toBe(false)
      expect(parsed.verdict.sameEgressDivergence).toBe(true)
      expect(parsed.results.find((r) => r.target === "opencode")?.toolsUsed).toBe(1)
    } finally {
      await gateway.stop()
      await proxy.stop()
    }
  }, 40_000)

  test("focuscode bench -m <model> honors -m when --models is omitted", async () => {
    await writeFileP(
      join(home, ".config", "focuscode", "config.json"),
      JSON.stringify(
        {
          baseUrl: "http://127.0.0.1:9/v1",
          catalogUrl: "http://127.0.0.1:9/models",
          engine: "opencode",
          enginePath: fakeEngine,
          model: "big-pickle",
          models: ["big-pickle"],
        },
        null,
        2,
      ) + "\n",
    )

    const proc = Bun.spawn(
      [
        process.execPath,
        "run",
        CLI,
        "bench",
        "-m",
        "deepseek-v4.1-flash-free",
        "--runs",
        "1",
        "--no-reset",
        "--json",
      ],
      {
        cwd: project,
        env: {
          PATH: process.env.PATH ?? "",
          TMPDIR: process.env.TMPDIR ?? "/tmp",
          NO_COLOR: "1",
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_STATE_HOME: join(home, ".local", "state"),
          XDG_DATA_HOME: join(home, ".local", "share"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(stderr).toBe("")
    expect(code).toBe(0)
    const parsed = JSON.parse(stdout) as {
      config: { models: string[] }
      results: { model: string; passed: boolean }[]
    }
    expect(parsed.config.models).toEqual(["deepseek-v4.1-flash-free"])
    expect(parsed.results).toHaveLength(1)
    expect(parsed.results[0]?.model).toBe("deepseek-v4.1-flash-free")
    expect(parsed.results[0]?.passed).toBe(true)
  }, 20_000)
})

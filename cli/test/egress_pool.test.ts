import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmod, exists, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:net"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { commandModels } from "../src/commands/models"
import { commandReset } from "../src/commands/reset"
import { ConfigError, DEFAULTS, loadConfig, setKey, type Config } from "../src/config"
import { EgressPool, proxyHealthKey, pruneExhaustedIps } from "../src/egress/pool"
import { confirmQuota, rotateEgress, type RotationEngine } from "../src/egress/reset"
import { proxyKind, resetNow, rotate } from "../src/egress/service"
import {
  formatExcludeExitNodes,
  parseNewNymGeneration,
  readTorMeta,
  sendTorControl,
  TorEngine,
  torNewNym,
} from "../src/egress/tor"
import {
  clearWarpCooldown,
  isWarpCoolingDown,
  isWarpRateLimited,
  recordWarpCooldown,
  warpCooldownMs,
  WarpEngine,
  warpStatus,
} from "../src/egress/warp"
import { silentLogger } from "../src/log"
import { EMPTY_STATE, loadState, updateState, type State } from "../src/state"
import { startProxyServer } from "../src/proxy"
import { startFakeServer, json } from "./fake-upstream"

let root = ""
let prevStateHome: string | undefined
let prevConfigHome: string | undefined
let prevWarpCli: string | undefined
let prevTorBin: string | undefined
let prevFetch: typeof globalThis.fetch

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "focuscode-egress-"))
  prevStateHome = process.env.XDG_STATE_HOME
  prevConfigHome = process.env.XDG_CONFIG_HOME
  prevWarpCli = process.env.WARP_CLI
  prevTorBin = process.env.TOR_BINARY
  prevFetch = globalThis.fetch

  process.env.XDG_STATE_HOME = join(root, "state")
  process.env.XDG_CONFIG_HOME = join(root, "config")
  await mkdir(join(root, "state", "focuscode"), { recursive: true })
  await mkdir(join(root, "config", "focuscode"), { recursive: true })
})

afterEach(async () => {
  globalThis.fetch = prevFetch
  if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = prevStateHome
  if (prevConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = prevConfigHome
  if (prevWarpCli === undefined) delete process.env.WARP_CLI
  else process.env.WARP_CLI = prevWarpCli
  if (prevTorBin === undefined) delete process.env.TOR_BINARY
  else process.env.TOR_BINARY = prevTorBin
  await rm(root, { recursive: true, force: true })
})

describe("updateState lock safety", () => {
  test("preserves all concurrent in-process and cross-process state updates without leaving lockfiles", async () => {
    await Promise.all(
      Array.from({ length: 15 }, () =>
        updateState((s) => {
          s.warpConsecutiveFailures = (s.warpConsecutiveFailures ?? 0) + 1
        }),
      ),
    )

    const afterInProcess = await loadState()
    expect(afterInProcess.warpConsecutiveFailures).toBe(15)
    expect(await exists(join(root, "state", "focuscode", "state.json.lock"))).toBe(false)

    // Cross-process concurrent updates via Bun.spawn
    const stateModulePath = join(import.meta.dir, "..", "src", "state.ts")
    const workerScript = join(root, "state-worker.ts")
    await writeFile(
      workerScript,
      `import { updateState } from ${JSON.stringify(stateModulePath)}
const workerId = process.argv[2]
for (let i = 0; i < 5; i++) {
  await updateState((s) => {
    s.warpConsecutiveFailures = (s.warpConsecutiveFailures ?? 0) + 1
    s.egressHealth = { ...(s.egressHealth ?? {}), [\`w-\${workerId}-\${i}\`]: { failures: i } }
  })
}
`,
      "utf8",
    )

    const procs = Array.from({ length: 4 }, (_, idx) =>
      Bun.spawn([process.execPath, "run", workerScript, String(idx)], {
        env: {
          PATH: process.env.PATH ?? "",
          TMPDIR: process.env.TMPDIR ?? tmpdir(),
          XDG_STATE_HOME: join(root, "state"),
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    )
    const codes = await Promise.all(procs.map((p) => p.exited))
    expect(codes).toEqual([0, 0, 0, 0])

    const finalState = await loadState()
    expect(finalState.warpConsecutiveFailures).toBe(35)
    expect(Object.keys(finalState.egressHealth ?? {})).toHaveLength(20)
    expect(await exists(join(root, "state", "focuscode", "state.json.lock"))).toBe(false)
  }, 20_000)
})

describe("EgressPool & rotateEgress", () => {
  test("tracks cooldowns, seenExhaustedIps, least-recently-tried selection, and state persistence", async () => {
    const pool = new EgressPool({
      proxyPool: ["http://127.0.0.1:8001", "http://127.0.0.1:8002", "http://127.0.0.1:8003"],
      warpProxy: "http://127.0.0.1:40000",
      persist: true,
      baseCooldownMs: 5_000,
      maxCooldownMs: 60_000,
    })

    // First selection rotates in order.
    expect(pool.nextHealthyPoolProxy({ now: 1000 })).toBe("http://127.0.0.1:8001")
    expect(pool.nextHealthyPoolProxy({ now: 1001 })).toBe("http://127.0.0.1:8002")
    expect(pool.nextHealthyPoolProxy({ now: 1002 })).toBe("http://127.0.0.1:8003")

    // Mark 8001 exhausted with IP; 8002 cooling down; 8003 healthy.
    await pool.recordExhausted("http://127.0.0.1:8001", { ip: "198.51.100.1", retryAfterSec: 30 })
    await pool.recordExhausted("http://127.0.0.1:8002", { ip: "198.51.100.2", cooldownMs: 10_000 })
    expect(pool.hasSeenExhaustedIp("198.51.100.1")).toBe(true)
    expect(pool.isCoolingDown("http://127.0.0.1:8001")).toBe(true)
    expect(pool.cooldownRemainingMs("http://127.0.0.1:8001")).toBeGreaterThan(10_000)

    expect(pool.nextHealthyPoolProxy()).toBe("http://127.0.0.1:8003")
    await pool.recordExhausted("http://127.0.0.1:8003", { ip: "198.51.100.3", cooldownMs: 10_000 })
    expect(pool.nextHealthyPoolProxy()).toBeNull()
    // WARP proxy is still available when poolOnly is false.
    expect(pool.nextHealthyProxy({ poolOnly: false })).toBe("http://127.0.0.1:40000")

    await pool.recordHealthy("http://127.0.0.1:8001", { ip: "198.51.100.1" })
    expect(pool.hasSeenExhaustedIp("198.51.100.1")).toBe(false)
    expect(pool.isCoolingDown("http://127.0.0.1:8001")).toBe(false)

    const persisted = await loadState()
    expect(persisted.egressHealth?.["http://127.0.0.1:8001"]?.failures).toBe(0)
    expect(persisted.egressHealth?.["http://127.0.0.1:8002"]?.failures).toBe(1)
  })

  test("confirmQuota exits early on initial exhausted/region/auth and rotateEgress skips seenIps", async () => {
    let probeCount = 0
    const early = await confirmQuota(
      async () => {
        probeCount++
        return { state: "exhausted", status: 429, model: "m", retryAfter: 10, body: "", at: Date.now() }
      },
      null,
      3,
    )
    expect(early.ok).toBe(false)
    expect(probeCount).toBe(1)

    let attempt = 0
    const probedProxies: Array<string | null> = []
    const fakeEngine: RotationEngine = {
      name: "pool",
      async available() {
        return { ok: true, detail: "2 proxies" }
      },
      async rotate() {
        attempt++
        if (attempt === 1) return { proxy: "http://127.0.0.1:7001", ip: "198.51.100.77" }
        return { proxy: "http://127.0.0.1:7002", ip: "203.0.113.88" }
      },
      async cleanup() {},
    }

    const outcome = await rotateEgress({
      engines: [fakeEngine],
      probe: async (proxy) => {
        probedProxies.push(proxy)
        return {
          state: proxy === "http://127.0.0.1:7002" ? "ok" : "exhausted",
          status: proxy === "http://127.0.0.1:7002" ? 200 : 429,
          model: "pinned",
          retryAfter: null,
          body: "",
          at: Date.now(),
        }
      },
      trace: async (proxy) => ({
        ip: proxy === null ? "198.51.100.1" : proxy.includes("7001") ? "198.51.100.77" : "203.0.113.88",
        raw: {},
      }),
      beforeProxy: null,
      log: silentLogger,
      verifyAttempts: 2,
      attemptsByEngine: { pool: 2 },
      seenIps: new Set(["198.51.100.77"]),
      changeTimeoutMs: 50,
    })

    expect(outcome.ok).toBe(true)
    expect(outcome.proxy).toBe("http://127.0.0.1:7002")
    // 7001 had a seenIp, so it must never have been probed.
    expect(probedProxies).not.toContain("http://127.0.0.1:7001")
  })

  test("rotateEgress excludes non-Tor ISP IPv6 from Tor excludeIps unless beforeProxyIsTor is true", async () => {
    const receivedExcludes: string[][] = []
    const makeTor = (): RotationEngine => ({
      name: "tor",
      async available() {
        return { ok: true, detail: "tor" }
      },
      async rotate(ctx) {
        receivedExcludes.push([...(ctx.excludeIps ?? [])])
        return { proxy: "http://127.0.0.1:9250", ip: "198.51.100.99" }
      },
      async cleanup() {},
    })

    await rotateEgress({
      engines: [makeTor()],
      probe: async (proxy) => ({
        state: proxy ? "ok" : "exhausted",
        status: proxy ? 200 : 429,
        model: "m",
        retryAfter: null,
        body: "",
        at: Date.now(),
      }),
      trace: async (proxy) => ({
        ip: proxy ? "198.51.100.99" : "2409:40e1:107a:bbc5::1",
        raw: {},
      }),
      beforeProxy: null,
      beforeProxyIsTor: false,
      log: silentLogger,
      verifyAttempts: 2,
      attemptsByEngine: { tor: 1 },
      changeTimeoutMs: 50,
    })

    await rotateEgress({
      engines: [makeTor()],
      probe: async (proxy) => ({
        state: proxy === "http://127.0.0.1:9250" ? "ok" : "exhausted",
        status: proxy === "http://127.0.0.1:9250" ? 200 : 429,
        model: "m",
        retryAfter: null,
        body: "",
        at: Date.now(),
      }),
      trace: async (proxy) => ({
        ip: proxy === "http://127.0.0.1:9250" ? "198.51.100.99" : "198.51.100.55",
        raw: {},
      }),
      beforeProxy: "http://127.0.0.1:9251",
      beforeProxyIsTor: true,
      log: silentLogger,
      verifyAttempts: 2,
      attemptsByEngine: { tor: 1 },
      changeTimeoutMs: 50,
    })

    expect(receivedExcludes[0]).toEqual([])
    expect(receivedExcludes[1]).toEqual(["198.51.100.55"])
  })
})

describe("mock Tor ControlPort", () => {
  test("sends AUTHENTICATE, bracketed SETCONF ExcludeExitNodes, and SIGNAL NEWNYM", async () => {
    expect(
      formatExcludeExitNodes(["198.51.100.5", "2409:40e1:107a:bbc5::1", "[2001:db8::1]", "bad;SIGNAL SHUTDOWN"]),
    ).toEqual(["198.51.100.5", "[2409:40e1:107a:bbc5::1]", "[2001:db8::1]"])

    const cookiePath = join(root, "control_auth_cookie")
    const cookieBytes = Buffer.from("0123456789abcdef0123456789abcdef", "utf8")
    await writeFile(cookiePath, cookieBytes)

    const received: string[] = []
    let rejectSetConf = false
    const server: Server = createServer((socket) => {
      let buf = ""
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8")
        while (true) {
          const idx = buf.indexOf("\n")
          if (idx === -1) break
          const line = buf.slice(0, idx).replace(/\r$/, "")
          buf = buf.slice(idx + 1)
          received.push(line)
          if (line.startsWith("SETCONF ") && rejectSetConf) {
            socket.write("552 Unrecognized option\r\n")
          } else if (line === "QUIT") {
            socket.write("250 closing connection\r\n")
            socket.end()
          } else {
            socket.write("250 OK\r\n")
          }
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const controlPort = (server.address() as { port: number }).port

    try {
      const ok = await torNewNym({
        controlPort,
        cookiePath,
        excludeIps: ["198.51.100.5", "bad;SIGNAL SHUTDOWN", "2001:db8::1"],
        log: silentLogger,
      })
      expect(ok).toBe(true)
      expect(received).toEqual([
        `AUTHENTICATE ${cookieBytes.toString("hex")}`,
        "SETCONF ExcludeExitNodes=198.51.100.5,[2001:db8::1]",
        "SIGNAL NEWNYM",
        "QUIT",
      ])

      // Verify fallback to plain SIGNAL NEWNYM if SETCONF fails.
      received.length = 0
      rejectSetConf = true
      const okFallback = await torNewNym({
        controlPort,
        cookiePath,
        excludeIps: ["198.51.100.5"],
        log: silentLogger,
      })
      expect(okFallback).toBe(true)
      expect(received).toContain("SIGNAL NEWNYM")

      // Direct sendTorControl command error check.
      await expect(sendTorControl(controlPort, cookiePath, ["SETCONF BadOpt=1"])).rejects.toThrow("552")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe("WARP rate-limit cooldown backoff", () => {
  test("detects rate limits, applies 2m -> 5m -> 15m backoff, and blocks WarpEngine during cooldown", async () => {
    expect(isWarpRateLimited("API error: 429 Too Many Requests")).toBe(true)
    expect(isWarpRateLimited("connected")).toBe(false)
    expect(warpCooldownMs(1)).toBe(2 * 60_000)
    expect(warpCooldownMs(2)).toBe(5 * 60_000)
    expect(warpCooldownMs(3)).toBe(15 * 60_000)
    expect(warpCooldownMs(10)).toBe(15 * 60_000)

    const fakeWarp = join(root, "warp-cli")
    await writeFile(
      fakeWarp,
      `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes("settings")) {
  console.log(JSON.stringify({ settings: { operation_mode: "proxy", proxy_port: 40000 } }))
  process.exit(0)
}
if (args.includes("registration") && args.includes("show")) {
  console.log(JSON.stringify({ managed: false }))
  process.exit(0)
}
if (args.includes("status")) {
  console.log("Status update: Disconnected")
  process.exit(0)
}
if (args.includes("registration") && args.includes("delete")) {
  process.exit(0)
}
if (args.includes("registration") && args.includes("new")) {
  console.error("Error: API error: too many requests (429)")
  process.exit(1)
}
process.exit(0)
`,
      "utf8",
    )
    await chmod(fakeWarp, 0o755)
    process.env.WARP_CLI = fakeWarp

    const warpEngine = new WarpEngine(structuredClone(DEFAULTS), silentLogger)
    expect((await warpEngine.available()).ok).toBe(true)

    await expect(warpEngine.rotate({ beforeProxy: null })).rejects.toThrow("cooling down")

    const state = await loadState()
    expect(state.warpConsecutiveFailures).toBe(1)
    expect(isWarpCoolingDown(state).cooling).toBe(true)
    const avail = await warpEngine.available()
    expect(avail.ok).toBe(false)
    expect(avail.detail).toContain("cooling down")

    // Escalate cooldown and then clear it.
    const second = await recordWarpCooldown()
    expect(second.failures).toBe(2)
    expect(second.cooldownMs).toBe(5 * 60_000)
    await clearWarpCooldown()
    expect(isWarpCoolingDown(await loadState()).cooling).toBe(false)
  }, 20_000)
})

describe("rotate(..., { model }) & models --probe", () => {
  test("rotate strictly probes the exact requested model and persists pool result", async () => {
    const fakeEngine = join(root, "opencode")
    const probedModels: string[] = []
    const modelLog = join(root, "rotate-models.txt")
    await writeFile(
      fakeEngine,
      `#!${process.execPath}
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("2.5.1"); process.exit(0) }
const model = args[args.indexOf("--model") + 1] ?? ""
const proxy = process.env.HTTPS_PROXY || "direct"
appendFileSync(${JSON.stringify(modelLog)}, JSON.stringify({ model, proxy }) + "\\n")
if (proxy === "http://127.0.0.1:8123") {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_ok", part: { id: "t1", text: "OK" } }))
  process.exit(0)
}
console.log(JSON.stringify({ type: "error", sessionID: "ses_lim", error: { type: "provider.free-limit", message: "Free usage limit reached." } }))
process.exit(0)
`,
      "utf8",
    )
    await chmod(fakeEngine, 0o755)
    process.env.WARP_CLI = join(root, "no-warp")
    process.env.TOR_BINARY = join(root, "no-tor")

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("cloudflare.com/cdn-cgi/trace")) {
        const proxy = (init as { proxy?: string } | undefined)?.proxy
        const ip = proxy === "http://127.0.0.1:8123" ? "203.0.113.123" : "198.51.100.1"
        return new Response(`ip=${ip}\nloc=US\ncolo=SJC\nwarp=off\n`, { status: 200 })
      }
      return prevFetch(input, init)
    }) as typeof fetch

    const cfg: Config = {
      ...structuredClone(DEFAULTS),
      engine: "opencode",
      enginePath: fakeEngine,
      model: "other-default-model",
      models: ["other-default-model", "another-model"],
      proxyPool: ["http://127.0.0.1:8123"],
      reset: { warpAttempts: 1, torAttempts: 1, verifyAttempts: 2 },
    }
    const state = structuredClone(EMPTY_STATE)
    const outcome = await rotate({
      config: cfg,
      state,
      proxy: null,
      log: silentLogger,
      model: "exact-target-model",
    })

    expect(outcome.ok).toBe(true)
    expect(outcome.engine).toBe("pool")
    expect(outcome.proxy).toBe("http://127.0.0.1:8123")
    expect(outcome.ip).toBe("203.0.113.123")
    expect(state.quota?.model).toBe("exact-target-model")

    const entries = (await readFile(modelLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { model: string })
    for (const e of entries) probedModels.push(e.model)
    expect(probedModels.length).toBeGreaterThanOrEqual(3)
    expect(probedModels.every((m) => m === "opencode/exact-target-model")).toBe(true)
  }, 20_000)

  test("models --probe runs concurrent probes with isolated XDG_DATA_HOME per worker", async () => {
    const fakeEngine = join(root, "opencode")
    const probeLog = join(root, "probes.jsonl")
    await writeFile(
      fakeEngine,
      `#!${process.execPath}
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("2.5.1"); process.exit(0) }
const model = args[args.indexOf("--model") + 1] ?? ""
const xdg = process.env.XDG_DATA_HOME || ""
appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ event: "start", model, xdg, at: Date.now() }) + "\\n")
await Bun.sleep(250)
appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ event: "end", model, xdg, at: Date.now() }) + "\\n")
console.log(JSON.stringify({ type: "text", sessionID: "ses_p", part: { id: "t1", text: "OK" } }))
`,
      "utf8",
    )
    await chmod(fakeEngine, 0o755)

    const catalogServer = startFakeServer(() =>
      json({
        object: "list",
        data: [
          { id: "m1", name: "M1", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
          { id: "m2", name: "M2", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
          { id: "m3", name: "M3", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
          { id: "m4", name: "M4", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
          { id: "m5", name: "M5", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
        ],
      }),
    )

    const origLog = console.log
    let captured = ""
    console.log = (chunk?: unknown) => {
      captured += `${String(chunk ?? "")}\n`
    }

    try {
      const code = await commandModels({
        config: {
          ...structuredClone(DEFAULTS),
          engine: "opencode",
          enginePath: fakeEngine,
          catalogUrl: `${catalogServer.url}/models`,
        },
        state: structuredClone(EMPTY_STATE),
        proxy: null,
        log: silentLogger,
        json: true,
        all: false,
        probe: true,
      })
      expect(code).toBe(0)
      const parsed = JSON.parse(captured) as { models: { id: string; probe?: { state: string } }[] }
      expect(parsed.models).toHaveLength(5)
      expect(parsed.models.every((m) => m.probe?.state === "ok")).toBe(true)

      const events = (await readFile(probeLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: "start" | "end"; model: string; xdg: string })
      const starts = events.filter((e) => e.event === "start")
      expect(starts).toHaveLength(5)
      expect(starts.every((s) => s.xdg.includes("focuscode-xdg-"))).toBe(true)
      expect(new Set(starts.map((s) => s.xdg)).size).toBe(5)

      let active = 0
      let maxActive = 0
      for (const ev of events) {
        active += ev.event === "start" ? 1 : -1
        if (active > maxActive) maxActive = active
      }
      expect(maxActive).toBeGreaterThanOrEqual(2)
      expect(maxActive).toBeLessThanOrEqual(3)
    } finally {
      console.log = origLog
      await catalogServer.stop()
    }
  }, 20_000)
})

describe("config validation for proxyPool, maxRotations, continuous, and proxyServer", () => {
  test("validates setKey and loadConfig normalization/clamping", async () => {
    const cfg = structuredClone(DEFAULTS)

    setKey(cfg, "proxyPool", "http://127.0.0.1:8080, socks5://127.0.0.1:1080")
    expect(cfg.proxyPool).toEqual(["http://127.0.0.1:8080", "socks5://127.0.0.1:1080"])
    setKey(cfg, "proxyPool", '["https://proxy.local:8443"]')
    expect(cfg.proxyPool).toEqual(["https://proxy.local:8443"])
    setKey(cfg, "proxyPool", "")
    expect(cfg.proxyPool).toEqual([])
    expect(() => setKey(cfg, "proxyPool", "ftp://bad.local:21")).toThrow(ConfigError)

    setKey(cfg, "maxRotations", "12")
    expect(cfg.maxRotations).toBe(12)
    setKey(cfg, "maxRotations", "0")
    expect(cfg.maxRotations).toBe(0)
    expect(() => setKey(cfg, "maxRotations", "-1")).toThrow(ConfigError)
    expect(() => setKey(cfg, "maxRotations", "101")).toThrow(ConfigError)

    setKey(cfg, "continuous", "true")
    expect(cfg.continuous).toBe(true)
    setKey(cfg, "continuous", "false")
    expect(cfg.continuous).toBe(false)
    expect(() => setKey(cfg, "continuous", "yes")).toThrow(ConfigError)

    setKey(cfg, "proxyServer.host", "0.0.0.0")
    setKey(cfg, "proxyServer.port", "4021")
    expect(cfg.proxyServer).toEqual({ host: "0.0.0.0", port: 4021 })
    expect(() => setKey(cfg, "proxyServer.host", "   ")).toThrow(ConfigError)
    expect(() => setKey(cfg, "proxyServer.port", "0")).toThrow(ConfigError)
    expect(() => setKey(cfg, "proxyServer.port", "65536")).toThrow(ConfigError)

    // loadConfig normalizes & clamps out-of-range persisted values.
    await writeFile(
      join(root, "config", "focuscode", "config.json"),
      JSON.stringify({
        proxyPool: ["http://127.0.0.1:8080", "invalid-url", "socks5://127.0.0.1:1080"],
        maxRotations: 999,
        continuous: "not-bool",
        proxyServer: { host: "  ", port: 99999 },
      }),
      "utf8",
    )
    const loaded = await loadConfig()
    expect(loaded.proxyPool).toEqual(["http://127.0.0.1:8080", "socks5://127.0.0.1:1080"])
    expect(loaded.maxRotations).toBe(100)
    expect(loaded.continuous).toBe(false)
    expect(loaded.proxyServer).toEqual({ host: "127.0.0.1", port: 65535 })
  })
})

describe("persisted exhaustedIps, torExcludedIps, reset --force, and WARP fixes", () => {
  test("persists and prunes exhaustedIps across EgressPool instances and clears on recordHealthy", async () => {
    const now = Date.now()
    const many: Record<string, string> = {
      "198.51.100.250": new Date(now - 10_000).toISOString(), // expired
      "invalid-ip": "not-a-date",
    }
    for (let i = 0; i < 270; i++) {
      many[`10.0.${Math.floor(i / 250)}.${i % 250}`] = new Date(now + (i + 1) * 1_000).toISOString()
    }
    const pruned = pruneExhaustedIps(many, now)
    expect(Object.keys(pruned)).toHaveLength(256)
    expect(pruned["198.51.100.250"]).toBeUndefined()
    // Oldest active entries trimmed, newest kept.
    expect(pruned["10.0.0.0"]).toBeUndefined()
    expect(pruned["10.0.1.19"]).toBeDefined()

    const pool1 = new EgressPool({
      proxyPool: ["http://127.0.0.1:8001", "http://127.0.0.1:8002"],
      persist: true,
    })
    await pool1.recordExhausted("http://127.0.0.1:8001", { ip: "198.51.100.77", cooldownMs: 120_000 })
    const saved = await loadState()
    expect(saved.exhaustedIps?.["198.51.100.77"]).toBeString()

    // Reload into a brand-new pool instance across invocations.
    const pool2 = new EgressPool({
      proxyPool: ["http://127.0.0.1:8001", "http://127.0.0.1:8002"],
      state: saved,
      persist: true,
    })
    expect(pool2.hasSeenExhaustedIp("198.51.100.77")).toBe(true)

    await pool2.recordHealthy("http://127.0.0.1:8001", { ip: "198.51.100.77" })
    expect(pool2.hasSeenExhaustedIp("198.51.100.77")).toBe(false)
    const afterHeal = await loadState()
    expect(afterHeal.exhaustedIps?.["198.51.100.77"]).toBeUndefined()
  })

  test("persists torExcludedIps (bounded at 64), strictExclude refuses fallback, and failed reset updates state.egress.ip", async () => {
    const cookiePath = join(root, "tor_cookie")
    await writeFile(cookiePath, Buffer.from("0123456789abcdef0123456789abcdef", "utf8"))
    const cmds: string[] = []
    const server: Server = createServer((socket) => {
      let buf = ""
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8")
        while (true) {
          const idx = buf.indexOf("\n")
          if (idx === -1) break
          const line = buf.slice(0, idx).replace(/\r$/, "")
          buf = buf.slice(idx + 1)
          cmds.push(line)
          if (line.startsWith("SETCONF ")) {
            socket.write("552 Invalid IP\r\n")
          } else if (line === "QUIT") {
            socket.write("250 closing\r\n")
            socket.end()
          } else {
            socket.write("250 OK\r\n")
          }
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const controlPort = (server.address() as { port: number }).port

    try {
      const strictOk = await torNewNym({
        controlPort,
        cookiePath,
        excludeIps: ["198.51.100.5"],
        strictExclude: true,
        log: silentLogger,
      })
      expect(strictOk).toBe(false)
      expect(cmds).not.toContain("SIGNAL NEWNYM")
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    // resetNow persists torExcludedIps (capped at 64) and records lastEgress IP when rotation fails.
    process.env.WARP_CLI = join(root, "no-warp")
    process.env.TOR_BINARY = join(root, "no-tor")
    const fakeTorProxy = startProxyServer({
      runtime: {
        config: structuredClone(DEFAULTS),
        state: structuredClone(EMPTY_STATE),
        proxy: null,
        log: silentLogger,
        save: async () => {},
        setProxy: () => {},
        reset: async () => ({ ok: false, proxy: null, ip: null, engine: null, probe: null, attempts: 0, initial: null, resetAt: null }),
      },
      host: "127.0.0.1",
      port: 0,
    })
    const fakePoolProxy = startProxyServer({
      runtime: {
        config: structuredClone(DEFAULTS),
        state: structuredClone(EMPTY_STATE),
        proxy: null,
        log: silentLogger,
        save: async () => {},
        setProxy: () => {},
        reset: async () => ({ ok: false, proxy: null, ip: null, engine: null, probe: null, attempts: 0, initial: null, resetAt: null }),
      },
      host: "127.0.0.1",
      port: 0,
    })

    const seededExcludes = Array.from({ length: 70 }, (_, i) => `198.51.100.${i + 1}`)
    await updateState((s) => {
      s.torExcludedIps = seededExcludes
      s.tor = { pid: 999999, proxy: fakeTorProxy.url, dataDir: join(root, "tor"), startedAt: Date.now() }
    })

    const upstream = startFakeServer(() =>
      json({ error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } }, 429),
    )
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("cloudflare.com/cdn-cgi/trace")) {
        const proxy = (init as { proxy?: string } | undefined)?.proxy
        const ip = proxy === fakePoolProxy.url ? "203.0.113.200" : "198.51.100.99"
        return new Response(`ip=${ip}\nloc=US\ncolo=LAX\nwarp=off\n`, { status: 200 })
      }
      return prevFetch(input, init)
    }) as typeof fetch

    try {
      const state = await loadState()
      const cfg: Config = {
        ...structuredClone(DEFAULTS),
        engine: "http",
        baseUrl: `${upstream.url}/v1`,
        catalogUrl: `${upstream.url}/models`,
        model: "m1",
        proxyPool: [fakePoolProxy.url],
        reset: { warpAttempts: 1, torAttempts: 1, verifyAttempts: 1 },
      }
      const outcome = await resetNow({
        config: cfg,
        state,
        proxy: fakeTorProxy.url,
        log: silentLogger,
        model: "m1",
      })
      expect(outcome.ok).toBe(false)
      expect(outcome.ip).toBe("203.0.113.200")
      const finalState = await loadState()
      expect(finalState.torExcludedIps).toHaveLength(64)
      expect(finalState.torExcludedIps).toContain("198.51.100.99")
      expect(finalState.torExcludedIps![0]).toBe("198.51.100.8")
      expect(finalState.egress?.ip).toBe("203.0.113.200")
      expect(finalState.tor).toBeNull()
      expect(finalState.proxy).toBeNull()
    } finally {
      await fakeTorProxy.stop()
      await fakePoolProxy.stop()
      await upstream.stop()
    }
  }, 20_000)

  test("commandReset --force rotates even when current egress already works", async () => {
    process.env.WARP_CLI = join(root, "no-warp")
    process.env.TOR_BINARY = join(root, "no-tor")

    const fakePoolProxy = startProxyServer({
      runtime: {
        config: structuredClone(DEFAULTS),
        state: structuredClone(EMPTY_STATE),
        proxy: null,
        log: silentLogger,
        save: async () => {},
        setProxy: () => {},
        reset: async () => ({ ok: false, proxy: null, ip: null, engine: null, probe: null, attempts: 0, initial: null, resetAt: null }),
      },
      host: "127.0.0.1",
      port: 0,
    })
    const upstream = startFakeServer(() =>
      json({ choices: [{ message: { content: "ok" } }] }, 200),
    )
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("cloudflare.com/cdn-cgi/trace")) {
        const proxy = (init as { proxy?: string } | undefined)?.proxy
        const ip = proxy === fakePoolProxy.url ? "203.0.113.222" : "198.51.100.1"
        return new Response(`ip=${ip}\nloc=US\ncolo=SJC\nwarp=off\n`, { status: 200 })
      }
      return prevFetch(input, init)
    }) as typeof fetch

    const origLog = console.log
    const lines: string[] = []
    console.log = (chunk?: unknown) => lines.push(String(chunk ?? ""))

    try {
      const cfg: Config = {
        ...structuredClone(DEFAULTS),
        engine: "http",
        baseUrl: `${upstream.url}/v1`,
        catalogUrl: `${upstream.url}/models`,
        model: "m1",
        proxyPool: [fakePoolProxy.url],
        reset: { warpAttempts: 1, torAttempts: 1, verifyAttempts: 1 },
      }

      // Without --force: short-circuits with engine: null.
      const softCode = await commandReset({
        config: cfg,
        state: structuredClone(EMPTY_STATE),
        proxy: null,
        log: silentLogger,
        json: true,
        warpOnly: false,
        torOnly: false,
        force: false,
        model: "m1",
      })
      expect(softCode).toBe(0)
      const softJson = JSON.parse(lines.join("\n")) as { ok: boolean; engine: string | null; attempts: number }
      expect(softJson.ok).toBe(true)
      expect(softJson.engine).toBeNull()
      expect(softJson.attempts).toBe(0)

      // With --force: skips initial healthy check and rotates via pool.
      lines.length = 0
      const forceCode = await commandReset({
        config: cfg,
        state: structuredClone(EMPTY_STATE),
        proxy: null,
        log: silentLogger,
        json: true,
        warpOnly: false,
        torOnly: false,
        force: true,
        model: "m1",
      })
      expect(forceCode).toBe(0)
      const forceJson = JSON.parse(lines.join("\n")) as { ok: boolean; engine: string | null; proxy: string | null; ip: string | null; attempts: number }
      expect(forceJson.ok).toBe(true)
      expect(forceJson.engine).toBe("pool")
      expect(forceJson.proxy).toBe(fakePoolProxy.url)
      expect(forceJson.ip).toBe("203.0.113.222")
      expect(forceJson.attempts).toBe(1)
    } finally {
      console.log = origLog
      await fakePoolProxy.stop()
      await upstream.stop()
    }
  }, 20_000)

  test("warpStatus distinguishes Disconnected from Connected and WarpEngine prefers non-destructive rotation", async () => {
    const fakeWarp = join(root, "warp-cli")
    const callLog = join(root, "warp-calls.jsonl")
    await writeFile(
      fakeWarp,
      `#!${process.execPath}
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2).filter((a) => a !== "--accept-tos" && a !== "--no-ansi" && a !== "-j")
appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + "\\n")
if (args[0] === "status") {
  console.log("Status update: " + (process.env.FAKE_WARP_STATUS || "Disconnected"))
  process.exit(0)
}
if (args[0] === "settings") {
  const mode = process.env.FAKE_WARP_MODE || "proxy"
  console.log(JSON.stringify({ settings: { operation_mode: mode, proxy_port: 40000 } }))
  process.exit(0)
}
if (args[0] === "mode" && args[1] === "proxy") {
  if (process.env.FAKE_WARP_MODE_FAIL === "1") {
    console.error("mode switch unsupported")
    process.exit(1)
  }
  process.exit(0)
}
if (args[0] === "registration" && args[1] === "show") {
  console.log(JSON.stringify({ id: "reg-abc-123", managed: false }))
  process.exit(0)
}
process.exit(0)
`,
      "utf8",
    )
    await chmod(fakeWarp, 0o755)
    process.env.WARP_CLI = fakeWarp

    process.env.FAKE_WARP_STATUS = "Disconnected"
    expect((await warpStatus()).connected).toBe(false)

    process.env.FAKE_WARP_STATUS = "Connected"
    expect((await warpStatus()).connected).toBe(true)

    // Non-destructive rotation: disconnects, rotates tunnel keys, and reconnects without touching registration delete/new.
    const warpEngine = new WarpEngine(structuredClone(DEFAULTS), silentLogger)
    const rotated = await warpEngine.rotate({ beforeProxy: "http://127.0.0.1:40000" })
    expect(rotated.proxy).toBe("http://127.0.0.1:40000")

    const calls = (await readFile(callLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[])
    expect(calls.some((c) => c[0] === "tunnel" && c[1] === "rotate-keys")).toBe(true)
    expect(calls.some((c) => c[0] === "connect")).toBe(true)
    expect(calls.some((c) => c[0] === "registration" && c[1] === "delete")).toBe(false)
    expect(calls.some((c) => c[0] === "registration" && c[1] === "new")).toBe(false)

    // Refuses silent VPN tunnel fallback when proxy mode cannot be configured.
    process.env.FAKE_WARP_MODE = "warp"
    process.env.FAKE_WARP_MODE_FAIL = "1"
    try {
      await expect(warpEngine.rotate({ beforeProxy: null })).rejects.toThrow("refusing system-wide VPN fallback")
    } finally {
      delete process.env.FAKE_WARP_STATUS
      delete process.env.FAKE_WARP_MODE
      delete process.env.FAKE_WARP_MODE_FAIL
    }
  }, 20_000)

  test("TorEngine.rotate() bumps stream-isolation credentials on NEWNYM and proxyHealthKey/proxyKind normalize them", async () => {
    // 1. Verify proxyHealthKey normalization across Tor generations and preservation of non-Tor auth URLs.
    expect(proxyHealthKey("http://127.0.0.1:9250")).toBe("http://127.0.0.1:9250")
    expect(proxyHealthKey("http://nym1:x@127.0.0.1:9250")).toBe("http://127.0.0.1:9250")
    expect(proxyHealthKey("http://nym42:x@127.0.0.1:9250")).toBe("http://127.0.0.1:9250")
    expect(proxyHealthKey("http://nym7:x@localhost:9250")).toBe("http://127.0.0.1:9250")
    expect(proxyHealthKey("nym8:x@127.0.0.1:9250")).toBe("http://127.0.0.1:9250")
    expect(proxyHealthKey("http://user:pass@127.0.0.1:8080")).toBe("http://user:pass@127.0.0.1:8080")
    expect(proxyHealthKey("http://nym1:x@proxy.example.com:8080")).toBe("http://nym1:x@proxy.example.com:8080")

    const pool = new EgressPool({ persist: true })
    await pool.recordExhausted("http://nym1:x@127.0.0.1:9250", { ip: "198.51.100.10", cooldownMs: 60_000 })
    await pool.recordHealthy("http://nym2:x@127.0.0.1:9250", { ip: "198.51.100.11" })
    expect(Object.keys(pool.snapshot())).toEqual(["http://127.0.0.1:9250"])
    const savedState = await loadState()
    expect(Object.keys(savedState.egressHealth ?? {})).toEqual(["http://127.0.0.1:9250"])

    const cfgForKind: Config = { ...structuredClone(DEFAULTS), tor: { httpPort: 19250 } }
    expect(proxyKind("http://nym1:x@127.0.0.1:19250", cfgForKind)).toBe("tor")
    expect(proxyKind("http://nym3:x@localhost:19250", cfgForKind)).toBe("tor")
    const isolatedTorState = {
      ...structuredClone(EMPTY_STATE),
      tor: { pid: 123, proxy: "http://nym1:x@127.0.0.1:29250", dataDir: "/tmp/tor", startedAt: 1 },
    }
    expect(proxyKind("http://nym2:x@127.0.0.1:29250", cfgForKind, isolatedTorState)).toBe("tor")

    // 2. Verify TorEngine.rotate() bumps nym<gen>:x@ on NEWNYM and updates tor.meta.json + activeInfo.
    const stateRoot = join(root, "state", "focuscode")
    const torDataDir = join(stateRoot, "tor")
    await mkdir(torDataDir, { recursive: true })
    const cookiePath = join(torDataDir, "control_auth_cookie")
    await writeFile(cookiePath, Buffer.from("0123456789abcdef0123456789abcdef", "utf8"))

    const receivedCmds: string[][] = []
    let currentBatch: string[] = []
    const controlServer: Server = createServer((socket) => {
      let buf = ""
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8")
        while (true) {
          const idx = buf.indexOf("\n")
          if (idx === -1) break
          const line = buf.slice(0, idx).replace(/\r$/, "")
          buf = buf.slice(idx + 1)
          currentBatch.push(line)
          if (line === "QUIT") {
            receivedCmds.push(currentBatch)
            currentBatch = []
            socket.write("250 closing\r\n")
            socket.end()
          } else {
            socket.write("250 OK\r\n")
          }
        }
      })
    })
    await new Promise<void>((resolve) => controlServer.listen(0, "127.0.0.1", resolve))
    const controlPort = (controlServer.address() as { port: number }).port
    const httpPort = 19250

    // Spawn a harmless sleeper whose cmdline matches isTorProcess (`tor --HTTPTunnelPort ...`).
    const dummyTor = Bun.spawn(
      [process.execPath, "-e", "setInterval(() => {}, 1000)", "tor", "--HTTPTunnelPort", String(httpPort)],
      { stdout: "ignore", stderr: "ignore" },
    )
    const torPid = dummyTor.pid
    await writeFile(join(stateRoot, "tor.pid"), String(torPid), "utf8")
    await writeFile(
      join(stateRoot, "tor.meta.json"),
      JSON.stringify({
        pid: torPid,
        httpPort,
        controlPort,
        proxy: `http://127.0.0.1:${httpPort}`,
        dataDir: torDataDir,
        cookiePath,
        logPath: join(stateRoot, "tor.log"),
        startedAt: Date.now(),
        isolated: false,
      }),
      "utf8",
    )

    try {
      const tracedProxies: Array<string | null> = []
      const ipByGen = new Map<number, string>()
      let nextIpOctet = 11
      const traceFn = async (proxy: string | null) => {
        tracedProxies.push(proxy)
        const gen = parseNewNymGeneration(proxy)
        if (gen === 0) {
          // Simulate Bun's pooled pre-NEWNYM socket returning the stale IP if credentials did not rotate.
          return { ip: "198.51.100.10", loc: "US", raw: {} }
        }
        let ip = ipByGen.get(gen)
        if (!ip) {
          ip = `198.51.100.${nextIpOctet++}`
          ipByGen.set(gen, ip)
        }
        return { ip, loc: "DE", raw: {} }
      }

      const engine = new TorEngine(structuredClone(DEFAULTS), silentLogger, traceFn, [], {
        newNymMinIntervalMs: 0,
        newNymSettleMs: 0,
      })

      const r1 = await engine.rotate({
        beforeIp: "198.51.100.10",
        beforeProxy: `http://127.0.0.1:${httpPort}`,
        excludeIps: ["198.51.100.10"],
      })
      const g1 = parseNewNymGeneration(r1.proxy)
      expect(g1).toBeGreaterThanOrEqual(1)
      expect(r1.proxy).toBe(`http://nym${g1}:x@127.0.0.1:${httpPort}`)
      expect(r1.ip).toBe("198.51.100.11")
      expect(engine.activeInfo()?.proxy).toBe(r1.proxy ?? undefined)
      expect((await readTorMeta())?.proxy).toBe(r1.proxy ?? undefined)
      expect(tracedProxies[0]).toBe(r1.proxy)
      expect(receivedCmds[0]).toContain("SETCONF ExcludeExitNodes=198.51.100.10")
      expect(receivedCmds[0]).toContain("SIGNAL NEWNYM")

      const r2 = await engine.rotate({
        beforeIp: r1.ip,
        beforeProxy: r1.proxy,
      })
      const g2 = parseNewNymGeneration(r2.proxy)
      expect(g2).toBeGreaterThan(g1)
      expect(r2.proxy).toBe(`http://nym${g2}:x@127.0.0.1:${httpPort}`)
      expect(r2.ip).toBe("198.51.100.12")
      expect(engine.activeInfo()?.proxy).toBe(r2.proxy ?? undefined)
      expect((await readTorMeta())?.proxy).toBe(r2.proxy ?? undefined)
      expect(receivedCmds[1]).toContain("SETCONF ExcludeExitNodes=198.51.100.10,198.51.100.11")
      expect(receivedCmds[1]).toContain("SIGNAL NEWNYM")

      // A separate TorEngine instance (e.g. subsequent resetNow() in the same process) must keep advancing.
      const engine2 = new TorEngine(structuredClone(DEFAULTS), silentLogger, traceFn, [], {
        newNymMinIntervalMs: 0,
        newNymSettleMs: 0,
      })
      const r3 = await engine2.rotate({
        beforeIp: r2.ip,
        beforeProxy: r2.proxy,
        temporaryExcludeIps: ["198.51.100.12"],
      })
      const g3 = parseNewNymGeneration(r3.proxy)
      expect(g3).toBeGreaterThan(g2)
      expect(r3.proxy).toBe(`http://nym${g3}:x@127.0.0.1:${httpPort}`)
      expect(r3.ip).toBe("198.51.100.13")
    } finally {
      try {
        dummyTor.kill("SIGKILL")
      } catch {
        // already exited
      }
      await dummyTor.exited.catch(() => undefined)
      await new Promise<void>((resolve) => controlServer.close(() => resolve()))
    }
  }, 20_000)
})

import { describe, expect, test } from "bun:test"
import { DEFAULTS } from "../src/config"
import { confirmQuota, rotateEgress, type RotationEngine } from "../src/egress/reset"
import { proxyKind } from "../src/egress/service"
import { silentLogger } from "../src/log"
import type { State } from "../src/state"
import type { ProbeResult, Trace } from "../src/upstream"

function probe(state: ProbeResult["state"], ip = "1.1.1.1"): ProbeResult {
  return { state, status: state === "ok" ? 200 : 429, model: "test", retryAfter: state === "exhausted" ? 60 : null, body: "", at: Date.now() }
}

function engine(
  name: "warp" | "tor",
  options: {
    available?: boolean
    rotate?: () => Promise<{ proxy: string | null; ip?: string }>
  } = {},
): RotationEngine & { rotations: number; cleanups: number } {
  const value = {
    name,
    rotations: 0,
    cleanups: 0,
    async available() {
      return { ok: options.available ?? true, detail: "test" }
    },
    async rotate() {
      value.rotations++
      return options.rotate ? options.rotate() : { proxy: `http://${name}` }
    },
    async cleanup() {
      value.cleanups++
    },
  }
  return value
}

const trace = (proxy: string | null): Promise<Trace | null> =>
  Promise.resolve({
    ip: proxy ? "2.2.2.2" : "1.1.1.1",
    raw: {},
  })

describe("confirmQuota", () => {
  test("needs two successes and ignores a limited answer between them", async () => {
    const states: ProbeResult["state"][] = ["ok", "exhausted", "ok"]
    const result = await confirmQuota(async () => probe(states.shift() ?? "exhausted"), null, 3)
    expect(result.ok).toBe(true)
    expect(result.successes).toBe(2)
  })

  test("fails when every answer is limited", async () => {
    const result = await confirmQuota(async () => probe("exhausted"), null, 3)
    expect(result.ok).toBe(false)
    expect(result.last?.state).toBe("exhausted")
  })
})

describe("rotateEgress", () => {
  test("does not rotate when the current address already works", async () => {
    const warp = engine("warp")
    const outcome = await rotateEgress({
      engines: [warp],
      probe: async () => probe("ok"),
      trace,
      beforeProxy: null,
      log: silentLogger,
      verifyAttempts: 3,
      attemptsByEngine: { warp: 2 },
      changeTimeoutMs: 50,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.engine).toBe(null)
    expect(warp.rotations).toBe(0)
  })

  test("rotates with WARP and verifies before returning", async () => {
    const warp = engine("warp", { rotate: async () => ({ proxy: "http://warp" }) })
    const outcome = await rotateEgress({
      engines: [warp],
      probe: async (proxy) => probe(proxy === "http://warp" ? "ok" : "exhausted"),
      trace,
      beforeProxy: null,
      log: silentLogger,
      verifyAttempts: 3,
      attemptsByEngine: { warp: 2 },
      changeTimeoutMs: 50,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.engine).toBe("warp")
    expect(outcome.proxy).toBe("http://warp")
    expect(outcome.attempts).toBe(1)
  })

  test("falls through to Tor when WARP fails", async () => {
    const warp = engine("warp", {
      rotate: async () => {
        throw new Error("managed registration")
      },
    })
    const tor = engine("tor", { rotate: async () => ({ proxy: "http://tor" }) })
    const outcome = await rotateEgress({
      engines: [warp, tor],
      probe: async (proxy) => probe(proxy === "http://tor" ? "ok" : "exhausted"),
      trace,
      beforeProxy: null,
      log: silentLogger,
      verifyAttempts: 3,
      attemptsByEngine: { warp: 2, tor: 2 },
      changeTimeoutMs: 50,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.engine).toBe("tor")
    expect(warp.rotations).toBe(1)
    expect(tor.rotations).toBe(1)
  })

  test("retries a fresh exit that is still limited, then reports failure", async () => {
    const tor = engine("tor")
    const outcome = await rotateEgress({
      engines: [tor],
      probe: async () => probe("exhausted"),
      trace,
      beforeProxy: null,
      log: silentLogger,
      verifyAttempts: 2,
      attemptsByEngine: { tor: 2 },
      changeTimeoutMs: 50,
    })
    expect(outcome.ok).toBe(false)
    expect(tor.rotations).toBe(2)
    expect(tor.cleanups).toBe(2)
    expect(outcome.resetAt).toBeGreaterThan(Date.now())
    expect(outcome.probe?.retryAfter).toBe(60)
  })

  test("skips an unavailable engine", async () => {
    const warp = engine("warp", { available: false })
    const tor = engine("tor", { rotate: async () => ({ proxy: "http://tor" }) })
    const outcome = await rotateEgress({
      engines: [warp, tor],
      probe: async (proxy) => probe(proxy === "http://tor" ? "ok" : "exhausted"),
      trace,
      beforeProxy: null,
      log: silentLogger,
      verifyAttempts: 3,
      attemptsByEngine: { warp: 2, tor: 2 },
      changeTimeoutMs: 50,
    })
    expect(warp.rotations).toBe(0)
    expect(outcome.engine).toBe("tor")
  })

  test("retries transient WARP errors up to attemptsByEngine.warp and traces beforeProxy once", async () => {
    let warpCalls = 0
    let beforeProxyTraces = 0
    const warp = engine("warp", {
      rotate: async () => {
        warpCalls++
        if (warpCalls < 3) throw new Error("warp register timed out")
        return { proxy: null, ip: "3.3.3.3" }
      },
    })
    const outcome = await rotateEgress({
      engines: [warp],
      probe: async (proxy) => probe(proxy === null && warpCalls === 3 ? "ok" : "exhausted"),
      trace: async (proxy) => {
        if (proxy === "http://127.0.0.1:19999") {
          beforeProxyTraces++
          return null
        }
        return { ip: warpCalls >= 3 ? "3.3.3.3" : "1.1.1.1", warp: warpCalls >= 3 ? "on" : "off", raw: {} }
      },
      beforeProxy: "http://127.0.0.1:19999",
      log: silentLogger,
      verifyAttempts: 2,
      attemptsByEngine: { warp: 3 },
      changeTimeoutMs: 50,
    })
    expect(outcome.ok).toBe(true)
    expect(outcome.engine).toBe("warp")
    expect(warpCalls).toBe(3)
    expect(warp.cleanups).toBe(2)
    expect(beforeProxyTraces).toBe(1)
  })
})

describe("proxyKind", () => {
  test("recognizes direct, custom tor.httpPort, state.tor.proxy, and generic proxies", () => {
    const cfg = { ...structuredClone(DEFAULTS), tor: { httpPort: 19250 } }
    expect(proxyKind(null, cfg)).toBe("direct")
    expect(proxyKind("http://127.0.0.1:19250", cfg)).toBe("tor")
    expect(proxyKind("http://user:pass@localhost:19250", cfg)).toBe("tor")
    expect(proxyKind("http://127.0.0.1:9250", cfg)).toBe("proxy")
    const state = { tor: { pid: 123, proxy: "http://127.0.0.1:29250", dataDir: "/tmp/tor", startedAt: 1 } } as State
    expect(proxyKind("http://127.0.0.1:29250", cfg, state)).toBe("tor")
  })
})

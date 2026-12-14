import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createConnection, createServer, type Server } from "node:net"
import { join } from "node:path"
import { networkInterfaces, tmpdir } from "node:os"
import { commandOpencode } from "../src/commands/opencode"
import { commandProxy } from "../src/commands/proxy"
import { DEFAULTS, type Config } from "../src/config"
import { findFreePort } from "../src/egress/tor"
import { silentLogger } from "../src/log"
import { parseOpencodeArgs, UsageError } from "../src/options"
import { isSelfProxy, startProxyServer } from "../src/proxy"
import type { Runtime } from "../src/runtime"
import type { State } from "../src/state"
import { startFakeServer, json } from "./fake-upstream"

const CLI = join(import.meta.dir, "..", "src", "index.ts")

let root = ""
let prevStateHome: string | undefined
let prevConfigHome: string | undefined
let prevDataHome: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "focuscode-proxy-"))
  prevStateHome = process.env.XDG_STATE_HOME
  prevConfigHome = process.env.XDG_CONFIG_HOME
  prevDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_STATE_HOME = join(root, "state")
  process.env.XDG_CONFIG_HOME = join(root, "config")
  process.env.XDG_DATA_HOME = join(root, "data")
  await mkdir(join(root, "state", "focuscode"), { recursive: true })
  await mkdir(join(root, "config", "focuscode"), { recursive: true })
  await mkdir(join(root, "data", "focuscode"), { recursive: true })
})

afterEach(async () => {
  if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = prevStateHome
  if (prevConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = prevConfigHome
  if (prevDataHome === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = prevDataHome
  await rm(root, { recursive: true, force: true })
})

function fakeRuntime(overrides: {
  proxy?: string | null
  reset?: Runtime["reset"]
  config?: Partial<Config>
} = {}): Runtime {
  const state: State = {
    proxy: overrides.proxy ?? null,
    egress: overrides.proxy ? { ip: "198.51.100.1", kind: "proxy", proxy: overrides.proxy } : null,
    verifiedAt: null,
    quota: null,
    resetAt: null,
    failedResetAt: null,
    tor: null,
    updatedAt: 0,
  }
  const runtime: Runtime = {
    config: { ...structuredClone(DEFAULTS), ...(overrides.config ?? {}) },
    state,
    proxy: overrides.proxy ?? null,
    log: silentLogger,
    save: async () => {},
    setProxy: (next) => {
      runtime.proxy = next
      state.proxy = next
    },
    reset:
      overrides.reset ??
      (async () => ({
        ok: true,
        proxy: runtime.proxy,
        ip: "198.51.100.2",
        engine: "pool",
        probe: null,
        attempts: 1,
        initial: null,
        resetAt: null,
      })),
  }
  return runtime
}

function sendRawSocket(
  host: string,
  port: number,
  request: string,
  extraAfter200?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port })
    let data = ""
    let sentExtra = false
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`socket timeout; received: ${data}`))
    }, 5_000)

    socket.on("connect", () => {
      socket.write(request)
    })
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8")
      if (extraAfter200 && !sentExtra && data.includes("\r\n\r\n")) {
        sentExtra = true
        socket.write(extraAfter200)
      }
      if (extraAfter200 && sentExtra && data.includes("ECHO:")) {
        clearTimeout(timer)
        socket.end()
        resolve(data)
      }
    })
    socket.on("end", () => {
      clearTimeout(timer)
      resolve(data)
    })
    socket.on("error", (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

async function startTcpEchoServer(): Promise<{ port: number; stop: () => Promise<void> }> {
  const server: Server = createServer((sock) => {
    sock.on("data", (chunk) => {
      sock.write(`ECHO:${chunk.toString("utf8")}`)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address() as { port: number }
  return {
    port: addr.port,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe("startProxyServer", () => {
  test("serves /_focuscode/health (redacting creds) and coalesces /_focuscode/rotate", async () => {
    let resetCalls = 0
    const rotatedModels: Array<string | null | undefined> = []
    const runtime = fakeRuntime({
      proxy: "http://alice:supersecret@127.0.0.1:9999",
      reset: async (opts) => {
        resetCalls++
        rotatedModels.push(opts?.model)
        await Bun.sleep(60)
        runtime.setProxy("http://bob:hidden@127.0.0.1:8888")
        return {
          ok: true,
          proxy: "http://bob:hidden@127.0.0.1:8888",
          ip: "203.0.113.42",
          engine: "pool",
          probe: null,
          attempts: 1,
          initial: null,
          resetAt: null,
        }
      },
    })

    const proxy = startProxyServer({ runtime, host: "127.0.0.1", port: 0 })
    try {
      const healthRes = await fetch(`${proxy.url}/_focuscode/health`)
      expect(healthRes.status).toBe(200)
      const healthText = await healthRes.text()
      expect(healthText).not.toContain("alice")
      expect(healthText).not.toContain("supersecret")
      const health = JSON.parse(healthText) as { ok: boolean; proxy: string | null; port: number }
      expect(health.ok).toBe(true)
      expect(health.port).toBe(proxy.port)
      expect(health.proxy).toContain("***@127.0.0.1:9999")

      // Concurrent POST /_focuscode/rotate calls coalesce into a single reset.
      const [r1, r2] = await Promise.all([
        fetch(`${proxy.url}/_focuscode/rotate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "pinned-model" }),
        }),
        fetch(`${proxy.url}/_focuscode/rotate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "pinned-model" }),
        }),
      ])
      expect(r1.status).toBe(200)
      expect(r2.status).toBe(200)
      expect(resetCalls).toBe(1)
      expect(rotatedModels).toEqual(["pinned-model"])
      const body1 = (await r1.json()) as { ok: boolean; ip: string; proxy: string }
      expect(body1.ok).toBe(true)
      expect(body1.ip).toBe("203.0.113.42")
      expect(body1.proxy).toContain("***@127.0.0.1:8888")

      // Invalid JSON returns 400.
      const badJson = await fetch(`${proxy.url}/_focuscode/rotate`, { method: "POST", body: "{" })
      expect(badJson.status).toBe(400)
    } finally {
      await proxy.stop()
    }
  })

  test("tunnels direct CONNECT and chained HTTP proxy CONNECT with Proxy-Authorization", async () => {
    const echo = await startTcpEchoServer()

    // 1) Direct CONNECT tunnel
    const directRuntime = fakeRuntime({ proxy: null })
    const directProxy = startProxyServer({ runtime: directRuntime, host: "127.0.0.1", port: 0 })
    try {
      const directResult = await sendRawSocket(
        "127.0.0.1",
        directProxy.port,
        `CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\n\r\n`,
        "hello-direct",
      )
      expect(directResult).toContain("HTTP/1.1 200 Connection Established")
      expect(directResult).toContain("ECHO:hello-direct")
    } finally {
      await directProxy.stop()
    }

    // 2) Chained HTTP proxy CONNECT
    const seenHeaders: string[] = []
    const upstreamProxyServer: Server = createServer((clientSock) => {
      let buf = ""
      let targetSock: ReturnType<typeof createConnection> | null = null
      clientSock.on("data", (chunk) => {
        if (targetSock) {
          targetSock.write(chunk)
          return
        }
        buf += chunk.toString("utf8")
        const sep = buf.indexOf("\r\n\r\n")
        if (sep === -1) return
        const head = buf.slice(0, sep)
        const rest = buf.slice(sep + 4)
        seenHeaders.push(head)
        const firstLine = head.split("\r\n")[0] ?? ""
        const target = firstLine.split(" ")[1] ?? ""
        const [host, portStr] = target.split(":")
        targetSock = createConnection({ host: host!, port: Number(portStr) }, () => {
          clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n")
          if (rest) targetSock!.write(rest)
        })
        targetSock.on("data", (d) => clientSock.write(d))
        targetSock.on("end", () => clientSock.end())
        targetSock.on("error", () => clientSock.end())
      })
      clientSock.on("end", () => targetSock?.end())
      clientSock.on("error", () => targetSock?.destroy())
    })
    await new Promise<void>((resolve) => upstreamProxyServer.listen(0, "127.0.0.1", resolve))
    const upPort = (upstreamProxyServer.address() as { port: number }).port

    const chainedRuntime = fakeRuntime({ proxy: `http://user:pass@127.0.0.1:${upPort}` })
    const chainedProxy = startProxyServer({ runtime: chainedRuntime, host: "127.0.0.1", port: 0 })

    try {
      const chainedResult = await sendRawSocket(
        "127.0.0.1",
        chainedProxy.port,
        `CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\n\r\n`,
        "hello-chained",
      )
      expect(chainedResult).toContain("HTTP/1.1 200 Connection Established")
      expect(chainedResult).toContain("ECHO:hello-chained")
      expect(seenHeaders).toHaveLength(1)
      expect(seenHeaders[0]).toContain(`CONNECT 127.0.0.1:${echo.port} HTTP/1.1`)
      expect(seenHeaders[0]).toContain(`Proxy-Authorization: Basic ${Buffer.from("user:pass").toString("base64")}`)
    } finally {
      await chainedProxy.stop()
      await new Promise<void>((resolve) => upstreamProxyServer.close(() => resolve()))
      await echo.stop()
    }
  })

  test("forwards plain HTTP requests and rejects self-referential proxy loops", async () => {
    const target = startFakeServer(async (req) => {
      const url = new URL(req.url)
      const body = await req.text()
      return json({
        path: url.pathname + url.search,
        method: req.method,
        header: req.headers.get("x-test"),
        proxyAuth: req.headers.get("proxy-authorization"),
        body,
      })
    })

    const runtime = fakeRuntime({ proxy: null })
    const proxy = startProxyServer({ runtime, host: "127.0.0.1", port: 0 })

    try {
      // Point runtime.proxy to the proxy server itself to verify self-loop rejection.
      const selfUrl = `http://127.0.0.1:${proxy.port}`
      expect(isSelfProxy(selfUrl, "127.0.0.1", proxy.port)).toBe(true)
      expect(isSelfProxy(`http://localhost:${proxy.port}`, "0.0.0.0", proxy.port)).toBe(true)
      expect(isSelfProxy(`http://127.0.0.1:${proxy.port + 1}`, "127.0.0.1", proxy.port)).toBe(false)
      runtime.setProxy(selfUrl)

      const health = (await (await fetch(`${proxy.url}/_focuscode/health`)).json()) as { proxy: string | null }
      expect(health.proxy).toBeNull()

      // Direct CONNECT targeting the proxy's own port must be rejected with 403 Forbidden.
      const selfConnect = await sendRawSocket(
        "127.0.0.1",
        proxy.port,
        `CONNECT 127.0.0.1:${proxy.port} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\n\r\n`,
      )
      expect(selfConnect).toContain("403 Forbidden")

      // Plain HTTP forward through raw socket with Proxy-Authorization stripped as hop-by-hop.
      const payload = JSON.stringify({ hello: "world" })
      const rawRes = await sendRawSocket(
        "127.0.0.1",
        proxy.port,
        [
          `POST ${target.url}/items?a=1 HTTP/1.1`,
          `Host: 127.0.0.1:${target.port}`,
          "X-Test: yes",
          "Proxy-Authorization: Basic c2VjcmV0",
          `Content-Length: ${Buffer.byteLength(payload)}`,
          "Connection: close",
          "",
          payload,
        ].join("\r\n"),
      )
      const bodyPart = rawRes.split("\r\n\r\n")[1] ?? ""
      const parsed = JSON.parse(bodyPart) as {
        path: string
        method: string
        header: string
        proxyAuth: string | null
        body: string
      }
      expect(parsed.method).toBe("POST")
      expect(parsed.path).toBe("/items?a=1")
      expect(parsed.header).toBe("yes")
      expect(parsed.proxyAuth).toBeNull()
      expect(parsed.body).toBe(payload)
    } finally {
      await proxy.stop()
      await target.stop()
    }
  })

  test("invalidates stale activeTunnels via tunnelEpoch on /_focuscode/rotate and persists seenIps", async () => {
    const echo = await startTcpEchoServer()
    const seenSnapshots: string[][] = []
    let rotateCount = 0
    const runtime = fakeRuntime({
      proxy: null,
      reset: async (opts) => {
        seenSnapshots.push([...(opts?.seenIps ?? [])].sort())
        rotateCount++
        const ip = `203.0.113.${rotateCount}`
        runtime.setProxy(null)
        return {
          ok: true,
          proxy: null,
          ip,
          engine: "pool",
          probe: null,
          attempts: 1,
          initial: null,
          resetAt: null,
        }
      },
    })
    const proxy = startProxyServer({ runtime, host: "127.0.0.1", port: 0 })

    try {
      const sock = createConnection({ host: "127.0.0.1", port: proxy.port })
      let buf = ""
      let closedAfterRotate = false
      const closedPromise = new Promise<void>((resolve) => {
        sock.on("close", () => {
          closedAfterRotate = true
          resolve()
        })
      })

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("connect timeout")), 4_000)
        sock.on("connect", () => {
          sock.write(`CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\n\r\n`)
        })
        sock.on("data", (chunk) => {
          buf += chunk.toString("utf8")
          if (buf.includes("200 Connection Established") && !buf.includes("ECHO:")) {
            sock.write("ping-before-rotate")
          } else if (buf.includes("ECHO:ping-before-rotate")) {
            clearTimeout(timer)
            resolve()
          }
        })
        sock.on("error", (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })

      const beforeHealth = (await (await fetch(`${proxy.url}/_focuscode/health`)).json()) as { activeTunnels: number }
      expect(beforeHealth.activeTunnels).toBe(1)

      // Trigger first rotation -> must terminate stale CONNECT tunnel and record IP in seenIps.
      const rot1 = await fetch(`${proxy.url}/_focuscode/rotate`, { method: "POST" })
      expect(rot1.status).toBe(200)
      await Promise.race([
        closedPromise,
        Bun.sleep(2_000).then(() => {
          throw new Error("stale tunnel was not closed after /_focuscode/rotate")
        }),
      ])
      expect(closedAfterRotate).toBe(true)

      const afterHealth = (await (await fetch(`${proxy.url}/_focuscode/health`)).json()) as { activeTunnels: number }
      expect(afterHealth.activeTunnels).toBe(0)

      // Trigger second and third rotations -> seenIps persists across calls.
      const rot2 = await fetch(`${proxy.url}/_focuscode/rotate`, { method: "POST" })
      expect(rot2.status).toBe(200)
      const rot3 = await fetch(`${proxy.url}/_focuscode/rotate`, { method: "POST" })
      expect(rot3.status).toBe(200)
      expect(seenSnapshots).toEqual([[], ["203.0.113.1"], ["203.0.113.1", "203.0.113.2"]])

      // New tunnel after rotation succeeds cleanly.
      const afterTunnel = await sendRawSocket(
        "127.0.0.1",
        proxy.port,
        `CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\n\r\n`,
        "ping-after-rotate",
      )
      expect(afterTunnel).toContain("ECHO:ping-after-rotate")
    } finally {
      await proxy.stop()
      await echo.stop()
    }
  })

  test("tunnels SOCKS5 CONNECT with ATYP=0x01 (IPv4), ATYP=0x04 (IPv6), ATYP=0x03 (domain), and auth", async () => {
    const observedPackets: Array<{ atyp: number; addr: Buffer; port: number; user?: string; pass?: string }> = []
    const socksServer: Server = createServer((sock) => {
      let phase: "greeting" | "auth" | "connect" | "tunnel" = "greeting"
      let buf = Buffer.alloc(0)
      let creds: { user?: string; pass?: string } = {}
      sock.on("data", (chunk) => {
        const raw = typeof chunk === "string" ? Buffer.from(chunk) : chunk
        if (phase === "tunnel") {
          sock.write(Buffer.concat([Buffer.from("SOCKS:"), raw]))
          return
        }
        buf = Buffer.concat([buf, raw])
        if (phase === "greeting") {
          if (buf.byteLength < 2) return
          const nmethods = buf[1]!
          if (buf.byteLength < 2 + nmethods) return
          const methods = buf.subarray(2, 2 + nmethods)
          buf = buf.subarray(2 + nmethods)
          if (methods.includes(0x02)) {
            phase = "auth"
            sock.write(Buffer.from([0x05, 0x02]))
          } else {
            phase = "connect"
            sock.write(Buffer.from([0x05, 0x00]))
          }
        }
        if (phase === "auth" && buf.byteLength >= 2) {
          const ulen = buf[1]!
          if (buf.byteLength < 3 + ulen) return
          const plen = buf[2 + ulen]!
          if (buf.byteLength < 3 + ulen + plen) return
          creds = {
            user: buf.subarray(2, 2 + ulen).toString("utf8"),
            pass: buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8"),
          }
          buf = buf.subarray(3 + ulen + plen)
          phase = "connect"
          sock.write(Buffer.from([0x01, 0x00]))
        }
        if (phase === "connect" && buf.byteLength >= 4) {
          const atyp = buf[3]!
          let need = 0
          let addr = Buffer.alloc(0)
          let port = 0
          if (atyp === 0x01) {
            need = 10
            if (buf.byteLength < need) return
            addr = buf.subarray(4, 8)
            port = buf.readUInt16BE(8)
          } else if (atyp === 0x04) {
            need = 22
            if (buf.byteLength < need) return
            addr = buf.subarray(4, 20)
            port = buf.readUInt16BE(20)
          } else if (atyp === 0x03) {
            if (buf.byteLength < 5) return
            const len = buf[4]!
            need = 7 + len
            if (buf.byteLength < need) return
            addr = buf.subarray(5, 5 + len)
            port = buf.readUInt16BE(5 + len)
          }
          const rest = buf.subarray(need)
          observedPackets.push({ atyp, addr, port, ...creds })
          phase = "tunnel"
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
          if (rest.byteLength > 0) sock.write(Buffer.concat([Buffer.from("SOCKS:"), rest]))
        }
      })
    })
    await new Promise<void>((resolve) => socksServer.listen(0, "127.0.0.1", resolve))
    const socksPort = (socksServer.address() as { port: number }).port

    const runtime = fakeRuntime({ proxy: `socks5://suser:spass@127.0.0.1:${socksPort}` })
    const proxy = startProxyServer({ runtime, host: "127.0.0.1", port: 0 })

    const sendConnectAndVerify = (authority: string, payload: string) =>
      new Promise<string>((resolve, reject) => {
        const sock = createConnection({ host: "127.0.0.1", port: proxy.port })
        let data = ""
        let sentPayload = false
        const timer = setTimeout(() => {
          sock.destroy()
          reject(new Error(`socks tunnel timeout; got: ${data}`))
        }, 4_000)
        sock.on("connect", () => {
          sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
        })
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8")
          if (!sentPayload && data.includes("\r\n\r\n")) {
            sentPayload = true
            sock.write(payload)
          }
          if (data.includes(`SOCKS:${payload}`)) {
            clearTimeout(timer)
            sock.end()
            resolve(data)
          }
        })
        sock.on("error", (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })

    try {
      const r4 = await sendConnectAndVerify("192.0.2.55:443", "v4")
      expect(r4).toContain("SOCKS:v4")
      const r6 = await sendConnectAndVerify("[2001:db8::1]:8443", "v6")
      expect(r6).toContain("SOCKS:v6")
      const rDom = await sendConnectAndVerify("example.com:8080", "dom")
      expect(rDom).toContain("SOCKS:dom")

      expect(observedPackets).toHaveLength(3)
      expect(observedPackets[0]!.atyp).toBe(0x01)
      expect([...observedPackets[0]!.addr]).toEqual([192, 0, 2, 55])
      expect(observedPackets[0]!.port).toBe(443)
      expect(observedPackets[0]!.user).toBe("suser")
      expect(observedPackets[0]!.pass).toBe("spass")

      expect(observedPackets[1]!.atyp).toBe(0x04)
      expect(observedPackets[1]!.addr.byteLength).toBe(16)
      expect(observedPackets[1]!.addr.readUInt16BE(0)).toBe(0x2001)
      expect(observedPackets[1]!.addr.readUInt16BE(2)).toBe(0x0db8)
      expect(observedPackets[1]!.addr.readUInt16BE(14)).toBe(0x0001)
      expect(observedPackets[1]!.port).toBe(8443)

      expect(observedPackets[2]!.atyp).toBe(0x03)
      expect(observedPackets[2]!.addr.toString("utf8")).toBe("example.com")
      expect(observedPackets[2]!.port).toBe(8080)
    } finally {
      await proxy.stop()
      await new Promise<void>((resolve) => socksServer.close(() => resolve()))
    }
  })

  test("streams plain HTTP SSE responses incrementally without buffering full body", async () => {
    let releaseSecondChunk!: () => void
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve
    })

    const target = startFakeServer(() => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const enc = new TextEncoder()
          controller.enqueue(enc.encode("data: first\n\n"))
          await secondChunkGate
          controller.enqueue(enc.encode("data: second\n\ndata: [DONE]\n\n"))
          controller.close()
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      })
    })

    const proxy = startProxyServer({ runtime: fakeRuntime({ proxy: null }), host: "127.0.0.1", port: 0 })

    try {
      const sock = createConnection({ host: "127.0.0.1", port: proxy.port })
      let received = ""
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          releaseSecondChunk()
          sock.destroy()
          reject(new Error(`SSE first chunk did not stream incrementally; got: ${received}`))
        }, 4_000)
        sock.on("connect", () => {
          sock.write(
            `GET ${target.url}/events HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`,
          )
        })
        sock.on("data", (chunk) => {
          received += chunk.toString("utf8")
          if (received.includes("data: first")) {
            clearTimeout(timer)
            resolve()
          }
        })
        sock.on("error", (err) => {
          clearTimeout(timer)
          reject(err)
        })
      })

      // First chunk arrived while secondChunkGate is still blocking completion!
      expect(received).toContain("data: first")
      expect(received).not.toContain("data: second")
      releaseSecondChunk()

      await new Promise<void>((resolve) => {
        if (received.includes("data: [DONE]")) {
          resolve()
          return
        }
        sock.on("data", (chunk) => {
          received += chunk.toString("utf8")
          if (received.includes("data: [DONE]")) resolve()
        })
        sock.on("end", resolve)
      })
      expect(received).toContain("data: second")
      expect(received).toContain("data: [DONE]")
      sock.destroy()
    } finally {
      releaseSecondChunk()
      await proxy.stop()
      await target.stop()
    }
  })

  test("rejects non-loopback control requests with 403 unless controlToken Bearer matches", async () => {
    const nonLoopback = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address
    if (!nonLoopback) return

    const proxy = startProxyServer({
      runtime: fakeRuntime({ proxy: null }),
      host: "0.0.0.0",
      port: 0,
      controlToken: "top-secret-token",
    })
    try {
      const denied = await fetch(`http://${nonLoopback}:${proxy.port}/_focuscode/health`)
      expect(denied.status).toBe(403)
      const deniedJson = (await denied.json()) as { ok: boolean; error: string }
      expect(deniedJson.ok).toBe(false)
      expect(deniedJson.error).toContain("forbidden")

      const allowed = await fetch(`http://${nonLoopback}:${proxy.port}/_focuscode/health`, {
        headers: { authorization: "Bearer top-secret-token" },
      })
      expect(allowed.status).toBe(200)
      expect(((await allowed.json()) as { ok: boolean }).ok).toBe(true)
    } finally {
      await proxy.stop()
    }
  })
})

describe("commandProxy", () => {
  test("manages daemon lifecycle (start --daemon, status, stop) and rejects unknown actions", async () => {
    await expect(
      commandProxy({
        config: structuredClone(DEFAULTS),
        state: {
          proxy: null,
          egress: null,
          verifiedAt: null,
          quota: null,
          resetAt: null,
          failedResetAt: null,
          tor: null,
          updatedAt: 0,
        },
        proxy: null,
        log: silentLogger,
        json: true,
        host: "127.0.0.1",
        port: 4020,
        action: "bogus",
      }),
    ).rejects.toBeInstanceOf(UsageError)

    const port = await findFreePort("127.0.0.1")
    const runProxyCli = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, "run", CLI, ...args], {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          TMPDIR: process.env.TMPDIR ?? tmpdir(),
          NO_COLOR: "1",
          HOME: root,
          XDG_CONFIG_HOME: join(root, "config"),
          XDG_STATE_HOME: join(root, "state"),
          XDG_DATA_HOME: join(root, "data"),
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
      const started = await runProxyCli([
        "proxy",
        "start",
        "--daemon",
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--json",
      ])
      expect(started.code).toBe(0)
      const startJson = JSON.parse(started.stdout) as { ok: boolean; running: boolean; pid: number; port: number }
      expect(startJson.ok).toBe(true)
      expect(startJson.running).toBe(true)
      expect(startJson.port).toBe(port)

      const pidOnDisk = Number((await readFile(join(root, "state", "focuscode", "proxy.pid"), "utf8")).trim())
      expect(pidOnDisk).toBe(startJson.pid)
      const meta = JSON.parse(await readFile(join(root, "state", "focuscode", "proxy.json"), "utf8")) as {
        pid: number
        host: string
        port: number
      }
      expect(meta.pid).toBe(startJson.pid)
      expect(meta.port).toBe(port)

      const status = await runProxyCli(["proxy", "status", "--host", "127.0.0.1", "--port", String(port), "--json"])
      expect(status.code).toBe(0)
      expect((JSON.parse(status.stdout) as { running: boolean; pid: number }).running).toBe(true)

      const stopped = await runProxyCli(["proxy", "stop", "--json"])
      expect(stopped.code).toBe(0)
      const stopJson = JSON.parse(stopped.stdout) as { ok: boolean; stopped: boolean; pid: number }
      expect(stopJson.ok).toBe(true)
      expect(stopJson.stopped).toBe(true)
      expect(stopJson.pid).toBe(startJson.pid)

      const statusAfter = await runProxyCli(["proxy", "status", "--host", "127.0.0.1", "--port", String(port), "--json"])
      expect(statusAfter.code).toBe(1)
      expect((JSON.parse(statusAfter.stdout) as { running: boolean }).running).toBe(false)
    } finally {
      await runProxyCli(["proxy", "stop", "--json"]).catch(() => undefined)
    }
  }, 20_000)
})

describe("commandOpencode & parseOpencodeArgs", () => {
  test("parseOpencodeArgs extracts focuscode flags while forwarding native opencode flags and --", () => {
    const parsed = parseOpencodeArgs([
      "--model",
      "pinned-model",
      "--max-rotations=4",
      "--continuous",
      "run",
      "--format",
      "json",
      "--print-logs",
      "-s",
      "ses_existing",
      "--",
      "--weird-literal",
      "-dash-prompt",
    ])
    expect(parsed.flags).toEqual({
      model: "pinned-model",
      "max-rotations": "4",
      continuous: true,
    })
    expect(parsed.positionals).toEqual([
      "run",
      "--format",
      "json",
      "--print-logs",
      "-s",
      "ses_existing",
      "--weird-literal",
      "-dash-prompt",
    ])

    // --host and --port are parsed via OPENCODE_VALUED.
    const withHostPort = parseOpencodeArgs([
      "--host",
      "127.0.0.1",
      "--port=4321",
      "-m",
      "my-model",
      "--print-logs",
    ])
    expect(withHostPort.flags).toEqual({
      host: "127.0.0.1",
      port: "4321",
      model: "my-model",
    })
    expect(withHostPort.positionals).toEqual(["--print-logs"])
  })

  test("preserves -m in interactive TUI mode and strips -p/--prompt in buildContinueArgs", async () => {
    const fakeBin = join(root, "opencode")
    const invocationsFile = join(root, "tui-continue.jsonl")
    await writeFile(
      fakeBin,
      `#!${process.execPath}
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify(args) + "\\n")
if (process.env.FAKE_TUI_MODE === "1") {
  process.exit(0)
}
if (!args.includes("--session")) {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_strip_p", part: { id: "t1", text: "partial progress" } }))
  console.log(JSON.stringify({ type: "error", sessionID: "ses_strip_p", error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } }))
  process.exit(1)
}
console.log(JSON.stringify({ type: "text", sessionID: "ses_strip_p", part: { id: "t2", text: "done" } }))
process.exit(0)
`,
      "utf8",
    )
    await chmod(fakeBin, 0o755)

    // 1) Interactive mode (!isRunMode): -m / model is preserved alongside --standalone.
    process.env.FAKE_TUI_MODE = "1"
    const tuiCode = await commandOpencode({
      config: { ...structuredClone(DEFAULTS), enginePath: fakeBin },
      state: fakeRuntime().state,
      proxy: null,
      log: silentLogger,
      json: false,
      quiet: true,
      cwd: root,
      model: "tui-pinned-model",
      args: [],
    })
    expect(tuiCode).toBe(0)

    // 2) Run mode with -p: buildContinueArgs strips -p/--prompt when resuming with --session.
    delete process.env.FAKE_TUI_MODE
    const proxyRuntime = fakeRuntime({
      proxy: null,
      reset: async () => {
        proxyRuntime.setProxy("http://127.0.0.1:9999")
        return {
          ok: true,
          proxy: "http://127.0.0.1:9999",
          ip: "203.0.113.77",
          engine: "pool",
          probe: null,
          attempts: 1,
          initial: null,
          resetAt: null,
        }
      },
    })
    const proxyServer = startProxyServer({ runtime: proxyRuntime, host: "127.0.0.1", port: 0 })
    const origStdoutWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = (() => true) as typeof process.stdout.write
    try {
      const runCode = await commandOpencode({
        config: {
          ...structuredClone(DEFAULTS),
          enginePath: fakeBin,
          proxyServer: { host: "127.0.0.1", port: proxyServer.port },
        },
        state: proxyRuntime.state,
        proxy: null,
        log: silentLogger,
        json: false,
        quiet: true,
        cwd: root,
        model: "pinned-model",
        maxRotations: 2,
        args: ["run", "--format", "json", "-p", "initial prompt", "--prompt=dup"],
      })
      expect(runCode).toBe(0)
    } finally {
      process.stdout.write = origStdoutWrite
      await proxyServer.stop()
    }

    const recorded = (await readFile(invocationsFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[])
    expect(recorded).toHaveLength(3)
    // Interactive TUI invocation preserved --model opencode/tui-pinned-model.
    expect(recorded[0]).toContain("--standalone")
    expect(recorded[0]).toContain("--model")
    expect(recorded[0]).toContain("opencode/tui-pinned-model")
    // Resumed invocation stripped -p and --prompt=..., added --session ses_strip_p.
    expect(recorded[2]).toContain("--session")
    expect(recorded[2]).toContain("ses_strip_p")
    expect(recorded[2]).not.toContain("-p")
    expect(recorded[2]).not.toContain("initial prompt")
    expect(recorded[2]!.some((a) => a.startsWith("--prompt"))).toBe(false)
    expect(recorded[2]).toContain("Continue from where you left off.")
  }, 20_000)

  test("supports --print-env in shell and JSON modes", async () => {
    const port = await findFreePort("127.0.0.1")
    const cfg: Config = {
      ...structuredClone(DEFAULTS),
      proxyServer: { host: "127.0.0.1", port },
    }
    const emptyState: State = {
      proxy: null,
      egress: null,
      verifiedAt: null,
      quota: null,
      resetAt: null,
      failedResetAt: null,
      tor: null,
      updatedAt: 0,
    }

    const lines: string[] = []
    const origLog = console.log
    console.log = (chunk?: unknown) => lines.push(String(chunk ?? ""))
    try {
      const jsonCode = await commandOpencode({
        config: cfg,
        state: emptyState,
        proxy: null,
        log: silentLogger,
        json: true,
        quiet: true,
        cwd: root,
        printEnv: true,
        args: [],
      })
      expect(jsonCode).toBe(0)
      const parsed = JSON.parse(lines.join("\n")) as Record<string, unknown>
      expect(parsed.HTTP_PROXY).toBe(`http://127.0.0.1:${port}`)
      expect(parsed.HTTPS_PROXY).toBe(`http://127.0.0.1:${port}`)
      expect(parsed.ALL_PROXY).toBe(`http://127.0.0.1:${port}`)
      expect(parsed.NO_PROXY).toBe("127.0.0.1,localhost,::1")
      expect(parsed.running).toBe(false)

      lines.length = 0
      const shCode = await commandOpencode({
        config: cfg,
        state: emptyState,
        proxy: null,
        log: silentLogger,
        json: false,
        quiet: true,
        cwd: root,
        printEnv: true,
        args: [],
      })
      expect(shCode).toBe(0)
      expect(lines.join("\n")).toContain(`export HTTPS_PROXY="http://127.0.0.1:${port}"`)
    } finally {
      console.log = origLog
    }
  })

  test("autonomously rotates egress on FreeUsageLimitError and resumes with --session", async () => {
    const fakeBin = join(root, "opencode")
    const invocationsFile = join(root, "invocations.jsonl")
    await writeFile(
      fakeBin,
      `#!${process.execPath}
import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
const proxy = process.env.HTTPS_PROXY || ""
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({ args, proxy }) + "\\n")
const healthRes = await fetch(proxy + "/_focuscode/health")
const health = await healthRes.json()
if (!health.proxy || health.proxy.includes("9998")) {
  console.log(JSON.stringify({ type: "text", sessionID: "ses_auto_123", part: { id: "t1", text: "starting " } }))
  console.log(JSON.stringify({ type: "error", sessionID: "ses_auto_123", error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } }))
  process.exit(1)
}
console.log(JSON.stringify({ type: "text", sessionID: "ses_auto_123", part: { id: "t2", text: "finished" } }))
process.exit(0)
`,
      "utf8",
    )
    await chmod(fakeBin, 0o755)

    let rotations = 0
    const rotatedModels: Array<string | undefined> = []
    const proxyRuntime = fakeRuntime({
      proxy: "http://127.0.0.1:9998",
      reset: async (opts) => {
        rotations++
        rotatedModels.push(opts?.model ?? undefined)
        proxyRuntime.setProxy("http://127.0.0.1:9999")
        return {
          ok: true,
          proxy: "http://127.0.0.1:9999",
          ip: "203.0.113.88",
          engine: "pool",
          probe: null,
          attempts: 1,
          initial: null,
          resetAt: null,
        }
      },
    })
    const proxyServer = startProxyServer({ runtime: proxyRuntime, host: "127.0.0.1", port: 0 })

    // Silence child stdout forwarding during test assertion.
    const origStdoutWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = (() => true) as typeof process.stdout.write

    try {
      const cfg: Config = {
        ...structuredClone(DEFAULTS),
        enginePath: fakeBin,
        proxyServer: { host: "127.0.0.1", port: proxyServer.port },
      }
      const code = await commandOpencode({
        config: cfg,
        state: proxyRuntime.state,
        proxy: null,
        log: silentLogger,
        json: false,
        quiet: true,
        cwd: root,
        model: "pinned-model",
        maxRotations: 2,
        continuous: false,
        args: ["run", "--format", "json", "fix", "bug"],
      })

      expect(code).toBe(0)
      expect(rotations).toBe(1)
      expect(rotatedModels).toEqual(["pinned-model"])

      const invocations = (await readFile(invocationsFile, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; proxy: string })
      expect(invocations).toHaveLength(2)
      expect(invocations[0]!.proxy).toBe(proxyServer.url)
      expect(invocations[0]!.args).toContain("--standalone")
      expect(invocations[0]!.args).toContain("opencode/pinned-model")
      expect(invocations[1]!.args).toContain("--session")
      expect(invocations[1]!.args).toContain("ses_auto_123")
      expect(invocations[1]!.args).toContain("opencode/pinned-model")
    } finally {
      process.stdout.write = origStdoutWrite
      await proxyServer.stop()
    }
  }, 20_000)

  test("commandOpencode attaches to a running custom-port proxy daemon from proxy.json", async () => {
    const customPort = await findFreePort("127.0.0.1")
    const runOpencodeCli = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, "run", CLI, ...args], {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          TMPDIR: process.env.TMPDIR ?? tmpdir(),
          NO_COLOR: "1",
          HOME: root,
          XDG_CONFIG_HOME: join(root, "config"),
          XDG_STATE_HOME: join(root, "state"),
          XDG_DATA_HOME: join(root, "data"),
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
      const started = await runOpencodeCli([
        "proxy",
        "start",
        "--daemon",
        "--host",
        "127.0.0.1",
        "--port",
        String(customPort),
        "--json",
      ])
      expect(started.code).toBe(0)

      // Config still uses default port 4020, yet opencode --print-env discovers customPort via proxy.json.
      const envRes = await runOpencodeCli(["opencode", "--print-env", "--json"])
      expect(envRes.code).toBe(0)
      const envJson = JSON.parse(envRes.stdout) as {
        HTTP_PROXY: string
        HTTPS_PROXY: string
        ALL_PROXY: string
        running: boolean
      }
      expect(envJson.HTTP_PROXY).toBe(`http://127.0.0.1:${customPort}`)
      expect(envJson.HTTPS_PROXY).toBe(`http://127.0.0.1:${customPort}`)
      expect(envJson.ALL_PROXY).toBe(`http://127.0.0.1:${customPort}`)
      expect(envJson.running).toBe(true)

      // `tui` alias routes to commandOpencode and supports --host/--port.
      const tuiRes = await runOpencodeCli(["tui", "--host", "127.0.0.1", "--port", "4999", "--print-env", "--json"])
      expect(tuiRes.code).toBe(0)
      const tuiJson = JSON.parse(tuiRes.stdout) as { HTTPS_PROXY: string; running: boolean }
      expect(tuiJson.HTTPS_PROXY).toBe("http://127.0.0.1:4999")
      expect(tuiJson.running).toBe(false)
    } finally {
      await runOpencodeCli(["proxy", "stop", "--json"]).catch(() => undefined)
    }
  }, 20_000)

  test("commandOpencode in run mode completes without hanging when stdin is an open non-EOF pipe", async () => {
    const fakeBin = join(root, "opencode-stdin")
    await writeFile(
      fakeBin,
      `#!${process.execPath}
import { readFileSync } from "node:fs"
const stdinData = readFileSync(0, "utf8")
console.log(JSON.stringify({ type: "text", sessionID: "ses_non_eof", part: { id: "t1", text: "stdin_len:" + stdinData.length } }))
process.exit(0)
`,
      "utf8",
    )
    await chmod(fakeBin, 0o755)

    const unusedPort = await findFreePort("127.0.0.1")
    const runnerPath = join(root, "run-non-eof-stdin.ts")
    await writeFile(
      runnerPath,
      `import { commandOpencode } from ${JSON.stringify(join(import.meta.dir, "..", "src", "commands", "opencode.ts"))}
import { DEFAULTS } from ${JSON.stringify(join(import.meta.dir, "..", "src", "config.ts"))}
import { silentLogger } from ${JSON.stringify(join(import.meta.dir, "..", "src", "log.ts"))}

const code = await commandOpencode({
  config: {
    ...structuredClone(DEFAULTS),
    enginePath: ${JSON.stringify(fakeBin)},
    proxyServer: { host: "127.0.0.1", port: ${unusedPort} },
  },
  state: {
    proxy: null,
    egress: null,
    verifiedAt: null,
    quota: null,
    resetAt: null,
    failedResetAt: null,
    tor: null,
    updatedAt: 0,
  },
  proxy: null,
  log: silentLogger,
  json: false,
  quiet: true,
  cwd: ${JSON.stringify(root)},
  model: "pinned-model",
  args: ["run", "--format", "json", "hello"],
})
process.exit(code)
`,
      "utf8",
    )

    const proc = Bun.spawn([process.execPath, "run", runnerPath], {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        NO_COLOR: "1",
        HOME: root,
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_STATE_HOME: join(root, "state"),
        XDG_DATA_HOME: join(root, "data"),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })

    // Write to stdin without calling end() so the parent keeps the pipe open (non-EOF).
    proc.stdin.write("unclosed-stdin-payload\n")
    proc.stdin.flush()

    try {
      const code = await Promise.race([
        proc.exited,
        Bun.sleep(5_000).then(() => {
          proc.kill("SIGKILL")
          throw new Error("commandOpencode hung on open non-EOF stdin pipe")
        }),
      ])
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(stderr).toBe("")
      expect(code).toBe(0)
      expect(stdout).toContain("stdin_len:0")
    } finally {
      try {
        proc.stdin.end()
      } catch {}
    }
  }, 15_000)
})

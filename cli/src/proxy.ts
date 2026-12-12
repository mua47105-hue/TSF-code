import { spawn } from "node:child_process"
import { closeSync, openSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { redactProxy } from "./client"
import type { RotateOutcome } from "./egress/reset"
import { stateDir } from "./paths"
import { fileExists, runProcess, sleep } from "./process"
import type { Runtime, RuntimeResetOptions } from "./runtime"
import { httpFetch } from "./transport"
import { VERSION } from "./version"

const MAX_HEADER_BYTES = 64 * 1024
const MAX_BODY_BYTES = 16 * 1024 * 1024
const CONNECT_TIMEOUT_MS = 20_000
const PLAIN_HTTP_TIMEOUT_MS = 120_000

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

export type ProxyServerOptions = {
  runtime: Runtime
  host: string
  port: number
  maxRotations?: number
  continuous?: boolean
}

export type ProxyServerStats = {
  startedAt: number
  requests: number
  connects: number
  httpRequests: number
  activeTunnels: number
  rotations: number
  rotationFailures: number
  tunnelErrors: number
  lastError: string | null
}

export type ProxyServerHandle = {
  host: string
  port: number
  url: string
  stop: () => Promise<void>
}

export type ProxyRotateRequest = {
  model?: string
  warpOnly?: boolean
  torOnly?: boolean
  attempts?: { warp?: number; tor?: number }
  maxRotations?: number
  continuous?: boolean
}

type UpstreamSockData = {
  kind: "upstream"
  client: Bun.Socket<ClientSockData>
  handshake: boolean
  socksPhase?: "greeting" | "auth" | "connect"
  targetHost?: string
  targetPort?: number
  socksUser?: string
  socksPass?: string
  chunks: Buffer[]
  totalBytes: number
  pending: Buffer[]
  connectTimer?: ReturnType<typeof setTimeout>
  closed: boolean
}

type ClientSockData = {
  kind: "client"
  phase: "head" | "http_body" | "connecting" | "tunnel" | "closed"
  chunks: Buffer[]
  totalBytes: number
  pending: Buffer[]
  closeAfterFlush?: boolean
  earlyBody: Buffer[]
  upstream?: Bun.Socket<UpstreamSockData>
  tunnelCounted: boolean
  httpPending?: {
    method: string
    target: string
    headers: Record<string, string>
    contentLength: number
    chunked: boolean
  }
}

function enqueueWrite(socket: Bun.Socket<unknown>, queue: Buffer[], chunk: Uint8Array): void {
  if (chunk.byteLength === 0) return
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
  if (queue.length > 0) {
    queue.push(buf)
    return
  }
  const written = Math.max(0, socket.write(buf))
  if (written < buf.byteLength) {
    queue.push(buf.subarray(written))
  }
}

function flushQueue(
  socket: Bun.Socket<unknown>,
  queue: Buffer[],
  closeAfterFlush = false,
): void {
  while (queue.length > 0) {
    const head = queue[0]!
    const written = Math.max(0, socket.write(head))
    if (written === 0) break
    if (written < head.byteLength) {
      queue[0] = head.subarray(written)
      break
    }
    queue.shift()
  }
  if (queue.length === 0 && closeAfterFlush) {
    try {
      socket.end()
    } catch {
      // ignore
    }
  }
}

function writeTextAndClose(socket: Bun.Socket<ClientSockData>, text: string): void {
  if (socket.data.phase === "closed") return
  socket.data.phase = "closed"
  socket.data.closeAfterFlush = true
  enqueueWrite(socket, socket.data.pending, Buffer.from(text, "utf8"))
  if (socket.data.pending.length === 0) {
    try {
      socket.end()
    } catch {
      // ignore
    }
  }
}

function writeHttpResponseAndClose(
  socket: Bun.Socket<ClientSockData>,
  status: number,
  reason: string,
  headers: Record<string, string>,
  body: Uint8Array | string,
): void {
  if (socket.data.phase === "closed") return
  socket.data.phase = "closed"
  socket.data.closeAfterFlush = true
  const bodyBuf = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body)
  const lines = [`HTTP/1.1 ${status} ${reason}`]
  for (const [key, value] of Object.entries(headers)) {
    lines.push(`${key}: ${value}`)
  }
  lines.push(`Content-Length: ${bodyBuf.byteLength}`, "Connection: close", "", "")
  const headBuf = Buffer.from(lines.join("\r\n"), "utf8")
  const payload = Buffer.concat([headBuf, bodyBuf])
  try {
    enqueueWrite(socket, socket.data.pending, payload)
  } catch {
    // ignore
  }
  if (socket.data.pending.length === 0) {
    try {
      socket.end()
    } catch {
      // ignore
    }
  }
}

function jsonHttpResponse(socket: Bun.Socket<ClientSockData>, payload: unknown, status = 200): void {
  const reason = status === 200 ? "OK" : status === 400 ? "Bad Request" : status === 404 ? "Not Found" : "Bad Gateway"
  writeHttpResponseAndClose(
    socket,
    status,
    reason,
    {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    JSON.stringify(payload),
  )
}

export function connectHostForDisplay(host: string): string {
  const trimmed = host.trim()
  if (!trimmed || trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]") return "127.0.0.1"
  return trimmed
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "0.0.0.0"
}

export function isSelfProxy(proxyUrl: string | null, serverHost: string, serverPort: number): boolean {
  if (!proxyUrl || serverPort <= 0) return false
  try {
    const parsed = new URL(proxyUrl)
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80
    if (port !== serverPort) return false
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase()
    const listenHost = serverHost.replace(/^\[|\]$/g, "").toLowerCase()
    return host === listenHost || isLoopbackHost(host)
  } catch {
    return false
  }
}

function parseConnectTarget(target: string): { host: string; port: number } | null {
  const trimmed = target.trim()
  if (!trimmed) return null
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]")
    if (end === -1) return null
    const host = trimmed.slice(1, end)
    const rest = trimmed.slice(end + 1)
    const port = rest.startsWith(":") ? Number(rest.slice(1)) : 443
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  }
  const colon = trimmed.lastIndexOf(":")
  if (colon === -1) return { host: trimmed, port: 443 }
  const host = trimmed.slice(0, colon)
  const port = Number(trimmed.slice(colon + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function formatAuthority(host: string, port: number): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`
}

function parseHttpHead(headText: string): {
  method: string
  target: string
  version: string
  headers: Record<string, string>
} | null {
  const lines = headText.split(/\r?\n/)
  const first = lines.shift()
  if (!first) return null
  const match = /^([A-Za-z!#$%&'*+.^_`|~-]+)\s+(\S+)\s+(HTTP\/\d\.\d)$/.exec(first.trim())
  if (!match) return null
  const headers: Record<string, string> = {}
  for (const line of lines) {
    const idx = line.indexOf(":")
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const val = line.slice(idx + 1).trim()
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val
  }
  return { method: match[1]!.toUpperCase(), target: match[2]!, version: match[3]!, headers }
}

function decodeChunkedBody(buf: Buffer): { complete: boolean; body: Buffer } {
  let offset = 0
  const chunks: Buffer[] = []
  while (true) {
    const lineEnd = buf.indexOf("\r\n", offset)
    if (lineEnd === -1) return { complete: false, body: Buffer.alloc(0) }
    const sizeLine = buf.subarray(offset, lineEnd).toString("ascii").split(";")[0]!.trim()
    const size = Number.parseInt(sizeLine, 16)
    if (!Number.isFinite(size) || size < 0) return { complete: true, body: Buffer.concat(chunks) }
    offset = lineEnd + 2
    if (size === 0) {
      if (buf.byteLength < offset + 2) return { complete: false, body: Buffer.alloc(0) }
      return { complete: true, body: Buffer.concat(chunks) }
    }
    if (buf.byteLength < offset + size + 2) return { complete: false, body: Buffer.alloc(0) }
    chunks.push(buf.subarray(offset, offset + size))
    offset += size + 2
  }
}

function parseControlUrl(target: string, hostHeader: string | undefined, serverHost: string, serverPort: number): URL | null {
  if (target.startsWith("/_focuscode/")) {
    return new URL(target, `http://127.0.0.1:${serverPort}`)
  }
  if (target.startsWith("http://")) {
    try {
      const url = new URL(target)
      const port = url.port ? Number(url.port) : 80
      const listenHost = serverHost.replace(/^\[|\]$/g, "").toLowerCase()
      const urlHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase()
      if ((isLoopbackHost(urlHost) || urlHost === listenHost) && port === serverPort && url.pathname.startsWith("/_focuscode/")) {
        return url
      }
    } catch {
      return null
    }
  }
  void hostHeader
  return null
}

function buildSocksConnectPacket(host: string, port: number): Buffer {
  const hostBuf = Buffer.from(host, "utf8")
  if (hostBuf.byteLength > 255) throw new Error("hostname too long for SOCKS5")
  const packet = Buffer.allocUnsafe(7 + hostBuf.byteLength)
  packet[0] = 0x05 // VER
  packet[1] = 0x01 // CMD = CONNECT
  packet[2] = 0x00 // RSV
  packet[3] = 0x03 // ATYP = DOMAINNAME
  packet[4] = hostBuf.byteLength
  hostBuf.copy(packet, 5)
  packet.writeUInt16BE(port, 5 + hostBuf.byteLength)
  return packet
}

function socksResponseLength(buf: Buffer): number | null {
  if (buf.byteLength < 4) return null
  const atyp = buf[3]
  if (atyp === 0x01) return 10
  if (atyp === 0x04) return 22
  if (atyp === 0x03) {
    if (buf.byteLength < 5) return null
    return 7 + buf[4]!
  }
  return 6
}

/**
 * Starts a local HTTP + HTTPS `CONNECT` forward proxy server using raw Bun TCP sockets.
 * Because `CONNECT` creates a byte-transparent TCP tunnel, clients like `opencode` keep their
 * genuine TLS fingerprint directly to `opencode.ai`, while dynamic upstream rotation switches
 * WARP / Tor / proxyPool routes for all subsequent tunnels.
 */
export function startProxyServer(options: ProxyServerOptions): ProxyServerHandle {
  const { runtime } = options
  const maxRotations = Math.max(0, Math.trunc(options.maxRotations ?? runtime.config.maxRotations ?? 6))
  const continuous = options.continuous ?? runtime.config.continuous ?? false
  const stats: ProxyServerStats = {
    startedAt: Date.now(),
    requests: 0,
    connects: 0,
    httpRequests: 0,
    activeTunnels: 0,
    rotations: 0,
    rotationFailures: 0,
    tunnelErrors: 0,
    lastError: null,
  }

  const sockets = new Set<Bun.Socket<unknown>>()
  let activePort = options.port
  let rotationPromise: Promise<RotateOutcome> | null = null
  let stopping = false
  let warnedSelfLoop = false

  const effectiveUpstream = (): string | null => {
    const proxy = runtime.proxy
    if (!proxy) return null
    if (isSelfProxy(proxy, options.host, activePort)) {
      if (!warnedSelfLoop) {
        warnedSelfLoop = true
        runtime.log.warn(`ignoring self-referential proxy ${redactProxy(proxy)}; using direct egress`)
      }
      return null
    }
    return proxy
  }

  const triggerRotate = async (req: ProxyRotateRequest): Promise<RotateOutcome> => {
    const effectiveMaxRotations = req.maxRotations ?? maxRotations
    const effectiveContinuous = req.continuous ?? continuous
    if (effectiveMaxRotations <= 0 && !effectiveContinuous) {
      return {
        ok: false,
        proxy: runtime.proxy,
        ip: null,
        engine: null,
        probe: null,
        attempts: 0,
        initial: null,
        resetAt: null,
      }
    }
    if (!rotationPromise) {
      stats.rotations++
      const resetOptions: RuntimeResetOptions = {
        ...(req.model ? { model: req.model } : {}),
        ...(req.warpOnly ? { warpOnly: true } : {}),
        ...(req.torOnly ? { torOnly: true } : {}),
        ...(req.attempts ? { attempts: req.attempts } : {}),
        waitOnExhausted: effectiveContinuous,
      }
      rotationPromise = runtime
        .reset(resetOptions)
        .then((outcome) => {
          if (!outcome.ok) {
            stats.rotationFailures++
            stats.lastError = outcome.probe
              ? `rotation failed (${outcome.probe.state})`
              : "rotation failed"
          } else {
            stats.lastError = null
          }
          return outcome
        })
        .catch((error) => {
          stats.rotationFailures++
          stats.lastError = error instanceof Error ? error.message : String(error)
          return {
            ok: false,
            proxy: runtime.proxy,
            ip: null,
            engine: null,
            probe: null,
            attempts: 0,
            initial: null,
            resetAt: null,
          } satisfies RotateOutcome
        })
        .finally(() => {
          rotationPromise = null
        })
    }
    return rotationPromise
  }

  const cleanupClient = (client: Bun.Socket<ClientSockData>) => {
    sockets.delete(client)
    const data = client.data
    if (data.tunnelCounted) {
      data.tunnelCounted = false
      stats.activeTunnels = Math.max(0, stats.activeTunnels - 1)
    }
    data.phase = "closed"
    const up = data.upstream
    if (up) {
      data.upstream = undefined
      if (!up.data.closed) {
        up.data.closed = true
        if (up.data.connectTimer) clearTimeout(up.data.connectTimer)
        try {
          up.end()
        } catch {
          // ignore
        }
      }
    }
  }

  const cleanupUpstream = (up: Bun.Socket<UpstreamSockData>, errorMessage?: string) => {
    sockets.delete(up)
    const udata = up.data
    if (udata.closed) return
    udata.closed = true
    if (udata.connectTimer) {
      clearTimeout(udata.connectTimer)
      udata.connectTimer = undefined
    }
    const client = udata.client
    const wasHandshake = udata.handshake

    if (errorMessage) {
      stats.tunnelErrors++
      stats.lastError = errorMessage
    }

    if (client.data.phase !== "closed") {
      if (wasHandshake || client.data.phase === "connecting") {
        writeTextAndClose(client, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
      } else {
        try {
          client.end()
        } catch {
          // ignore
        }
      }
    }
  }

  const startConnectTunnel = (
    client: Bun.Socket<ClientSockData>,
    target: { host: string; port: number },
    early: Buffer,
  ) => {
    if (isSelfProxy(`http://${formatAuthority(target.host, target.port)}`, options.host, activePort)) {
      stats.requests++
      stats.connects++
      stats.tunnelErrors++
      stats.lastError = `refused self-referential CONNECT target (${formatAuthority(target.host, target.port)})`
      writeHttpResponseAndClose(
        client,
        403,
        "Forbidden",
        { "Content-Type": "text/plain" },
        stats.lastError,
      )
      return
    }
    stats.requests++
    stats.connects++
    stats.activeTunnels++
    client.data.tunnelCounted = true
    client.data.phase = "connecting"
    if (early.byteLength > 0) client.data.earlyBody.push(early)

    const upstreamUrlStr = effectiveUpstream()
    let connectHost = target.host
    let connectPort = target.port
    let useTls = false
    let httpProxyAuth: string | null = null
    let proxyMode: "direct" | "http" | "socks5" = "direct"
    let socksUser = ""
    let socksPass = ""

    if (upstreamUrlStr) {
      let parsed: URL
      try {
        parsed = new URL(upstreamUrlStr)
      } catch {
        stats.tunnelErrors++
        stats.lastError = `invalid upstream proxy URL: ${redactProxy(upstreamUrlStr)}`
        writeTextAndClose(client, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
        return
      }
      connectHost = parsed.hostname
      if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") {
        proxyMode = "socks5"
        connectPort = parsed.port ? Number(parsed.port) : 1080
        socksUser = decodeURIComponent(parsed.username)
        socksPass = decodeURIComponent(parsed.password)
      } else if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        proxyMode = "http"
        useTls = parsed.protocol === "https:"
        connectPort = parsed.port ? Number(parsed.port) : useTls ? 443 : 80
        if (parsed.username || parsed.password) {
          const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
          httpProxyAuth = `Basic ${Buffer.from(creds, "utf8").toString("base64")}`
        }
      } else {
        stats.tunnelErrors++
        stats.lastError = `unsupported upstream proxy protocol: ${parsed.protocol}`
        writeTextAndClose(client, "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
        return
      }
    }

    const upstreamInit: UpstreamSockData = {
      kind: "upstream",
      client,
      handshake: proxyMode !== "direct",
      socksPhase: proxyMode === "socks5" ? "greeting" : undefined,
      targetHost: target.host,
      targetPort: target.port,
      socksUser,
      socksPass,
      chunks: [],
      totalBytes: 0,
      pending: [],
      closed: false,
    }

    const connectTimer = setTimeout(() => {
      if (upstreamInit.closed) return
      const up = client.data.upstream
      stats.tunnelErrors++
      stats.lastError = `upstream connect timeout (${formatAuthority(connectHost, connectPort)})`
      if (up) {
        try {
          up.terminate()
        } catch {
          // ignore
        }
      }
      if (client.data.phase !== "closed") {
        writeTextAndClose(client, "HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n")
      }
    }, CONNECT_TIMEOUT_MS)
    connectTimer.unref?.()
    upstreamInit.connectTimer = connectTimer

    const socketHandlers: Bun.SocketHandler<UpstreamSockData> = {
      open(up) {
        sockets.add(up)
        if (stopping || client.data.phase === "closed") {
          up.data.closed = true
          clearTimeout(connectTimer)
          up.end()
          return
        }
        client.data.upstream = up

        if (proxyMode === "direct") {
          clearTimeout(connectTimer)
          up.data.connectTimer = undefined
          up.data.handshake = false
          client.data.phase = "tunnel"
          enqueueWrite(client, client.data.pending, Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n", "utf8"))
          for (const buf of client.data.earlyBody.splice(0)) {
            enqueueWrite(up, up.data.pending, buf)
          }
          return
        }

        if (proxyMode === "http") {
          const authority = formatAuthority(target.host, target.port)
          const reqLines = [
            `CONNECT ${authority} HTTP/1.1`,
            `Host: ${authority}`,
            "Proxy-Connection: Keep-Alive",
          ]
          if (httpProxyAuth) reqLines.push(`Proxy-Authorization: ${httpProxyAuth}`)
          reqLines.push("", "")
          enqueueWrite(up, up.data.pending, Buffer.from(reqLines.join("\r\n"), "utf8"))
          return
        }

        // SOCKS5 greeting
        const hasAuth = Boolean(up.data.socksUser || up.data.socksPass)
        const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00])
        enqueueWrite(up, up.data.pending, greeting)
      },
      data(up, raw) {
        if (up.data.closed || client.data.phase === "closed") return
        if (!up.data.handshake) {
          enqueueWrite(client, client.data.pending, raw)
          return
        }

        const chunk = Buffer.from(raw)
        up.data.chunks.push(chunk)
        up.data.totalBytes += chunk.byteLength
        if (up.data.totalBytes > MAX_HEADER_BYTES) {
          cleanupUpstream(up, "upstream proxy handshake header too large")
          return
        }
        const buf = Buffer.concat(up.data.chunks)

        if (proxyMode === "http") {
          const sep = buf.indexOf("\r\n\r\n")
          if (sep === -1) return
          clearTimeout(connectTimer)
          up.data.connectTimer = undefined

          const headText = buf.subarray(0, sep).toString("utf8")
          const rest = buf.subarray(sep + 4)
          up.data.chunks = []
          up.data.totalBytes = 0

          const statusLine = headText.split(/\r?\n/)[0] ?? ""
          const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine)
          const status = match ? Number(match[1]) : 0
          if (status < 200 || status >= 300) {
            cleanupUpstream(up, `upstream proxy refused CONNECT: ${statusLine || "unknown"}`)
            return
          }

          up.data.handshake = false
          client.data.phase = "tunnel"
          enqueueWrite(client, client.data.pending, Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n", "utf8"))
          if (rest.byteLength > 0) enqueueWrite(client, client.data.pending, rest)
          for (const earlyChunk of client.data.earlyBody.splice(0)) {
            enqueueWrite(up, up.data.pending, earlyChunk)
          }
          return
        }

        // SOCKS5 state machine
        if (up.data.socksPhase === "greeting") {
          if (buf.byteLength < 2) return
          const method = buf[1]
          const leftover = buf.subarray(2)
          up.data.chunks = leftover.byteLength > 0 ? [leftover] : []
          up.data.totalBytes = leftover.byteLength
          if (buf[0] !== 0x05 || method === 0xff) {
            cleanupUpstream(up, "SOCKS5 proxy rejected authentication methods")
            return
          }
          if (method === 0x02) {
            up.data.socksPhase = "auth"
            const userBuf = Buffer.from(up.data.socksUser ?? "", "utf8")
            const passBuf = Buffer.from(up.data.socksPass ?? "", "utf8")
            const auth = Buffer.allocUnsafe(3 + userBuf.byteLength + passBuf.byteLength)
            auth[0] = 0x01
            auth[1] = userBuf.byteLength
            userBuf.copy(auth, 2)
            auth[2 + userBuf.byteLength] = passBuf.byteLength
            passBuf.copy(auth, 3 + userBuf.byteLength)
            enqueueWrite(up, up.data.pending, auth)
            return
          }
          up.data.socksPhase = "connect"
          enqueueWrite(up, up.data.pending, buildSocksConnectPacket(up.data.targetHost!, up.data.targetPort!))
          return
        }

        if (up.data.socksPhase === "auth") {
          if (buf.byteLength < 2) return
          const ok = buf[1] === 0x00
          const leftover = buf.subarray(2)
          up.data.chunks = leftover.byteLength > 0 ? [leftover] : []
          up.data.totalBytes = leftover.byteLength
          if (!ok) {
            cleanupUpstream(up, "SOCKS5 proxy authentication failed")
            return
          }
          up.data.socksPhase = "connect"
          enqueueWrite(up, up.data.pending, buildSocksConnectPacket(up.data.targetHost!, up.data.targetPort!))
          return
        }

        if (up.data.socksPhase === "connect") {
          const respLen = socksResponseLength(buf)
          if (respLen === null || buf.byteLength < respLen) return
          clearTimeout(connectTimer)
          up.data.connectTimer = undefined
          const status = buf[1]
          const rest = buf.subarray(respLen)
          up.data.chunks = []
          up.data.totalBytes = 0
          if (buf[0] !== 0x05 || status !== 0x00) {
            cleanupUpstream(up, `SOCKS5 CONNECT failed with code ${status}`)
            return
          }
          up.data.handshake = false
          client.data.phase = "tunnel"
          enqueueWrite(client, client.data.pending, Buffer.from("HTTP/1.1 200 Connection Established\r\n\r\n", "utf8"))
          if (rest.byteLength > 0) enqueueWrite(client, client.data.pending, rest)
          for (const earlyChunk of client.data.earlyBody.splice(0)) {
            enqueueWrite(up, up.data.pending, earlyChunk)
          }
        }
      },
      drain(up) {
        flushQueue(up, up.data.pending)
      },
      close(up) {
        cleanupUpstream(up)
      },
      error(up, err) {
        cleanupUpstream(up, err instanceof Error ? err.message : String(err))
      },
      connectError(up, err) {
        cleanupUpstream(up, err instanceof Error ? err.message : String(err))
      },
    }

    void Bun.connect<UpstreamSockData>({
      hostname: connectHost,
      port: connectPort,
      ...(useTls ? { tls: true } : {}),
      data: upstreamInit,
      socket: socketHandlers,
    }).catch((err) => {
      cleanupUpstream(
        { data: upstreamInit } as Bun.Socket<UpstreamSockData>,
        err instanceof Error ? err.message : String(err),
      )
    })
  }

  const handleHttpRequest = async (
    client: Bun.Socket<ClientSockData>,
    method: string,
    target: string,
    headers: Record<string, string>,
    body: Buffer,
  ) => {
    const controlUrl = parseControlUrl(target, headers.host, options.host, activePort)
    if (controlUrl) {
      if (controlUrl.pathname === "/_focuscode/health" && method === "GET") {
        const egress = runtime.state.egress
          ? { ...runtime.state.egress, proxy: redactProxy(runtime.state.egress.proxy) }
          : null
        jsonHttpResponse(client, {
          ok: true,
          version: VERSION,
          host: options.host,
          port: activePort,
          proxy: redactProxy(effectiveUpstream()),
          egress,
          quota: runtime.state.quota,
          maxRotations,
          continuous,
          rotating: rotationPromise !== null,
          requests: stats.requests,
          connects: stats.connects,
          httpRequests: stats.httpRequests,
          activeTunnels: stats.activeTunnels,
          rotations: stats.rotations,
          rotationFailures: stats.rotationFailures,
          tunnelErrors: stats.tunnelErrors,
          lastError: stats.lastError,
          uptime: Math.round((Date.now() - stats.startedAt) / 1000),
        })
        return
      }

      if (controlUrl.pathname === "/_focuscode/rotate" && method === "POST") {
        let req: ProxyRotateRequest = {}
        const queryModel = controlUrl.searchParams.get("model")?.trim()
        if (queryModel) req.model = queryModel
        if (body.byteLength > 0) {
          try {
            const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>
            if (typeof parsed.model === "string" && parsed.model.trim()) req.model = parsed.model.trim()
            if (parsed.warpOnly === true) req.warpOnly = true
            if (parsed.torOnly === true) req.torOnly = true
            if (typeof parsed.maxRotations === "number" && Number.isInteger(parsed.maxRotations)) {
              req.maxRotations = parsed.maxRotations
            }
            if (typeof parsed.continuous === "boolean") req.continuous = parsed.continuous
            if (typeof parsed.attempts === "object" && parsed.attempts !== null) {
              const att = parsed.attempts as Record<string, unknown>
              req.attempts = {
                ...(typeof att.warp === "number" ? { warp: att.warp } : {}),
                ...(typeof att.tor === "number" ? { tor: att.tor } : {}),
              }
            }
          } catch {
            jsonHttpResponse(client, { ok: false, error: "invalid JSON body" }, 400)
            return
          }
        }

        const outcome = await triggerRotate(req)
        jsonHttpResponse(
          client,
          {
            ok: outcome.ok,
            engine: outcome.engine,
            ip: outcome.ip,
            proxy: redactProxy(outcome.proxy),
            attempts: outcome.attempts,
            probe: outcome.probe,
            resetAt: outcome.resetAt,
          },
          outcome.ok ? 200 : 502,
        )
        return
      }

      jsonHttpResponse(client, { ok: false, error: `unknown control route ${controlUrl.pathname}` }, 404)
      return
    }

    stats.requests++
    stats.httpRequests++

    let targetUrl: string
    if (/^https?:\/\//i.test(target)) {
      targetUrl = target
    } else if (headers.host) {
      targetUrl = `http://${headers.host}${target.startsWith("/") ? target : `/${target}`}`
    } else {
      writeHttpResponseAndClose(client, 400, "Bad Request", { "Content-Type": "text/plain" }, "Missing target host")
      return
    }

    const forwardHeaders = new Headers()
    for (const [key, value] of Object.entries(headers)) {
      if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue
      forwardHeaders.set(key, value)
    }

    const upstream = effectiveUpstream()
    try {
      const response = await httpFetch(
        targetUrl,
        {
          method,
          headers: forwardHeaders,
          body: method === "GET" || method === "HEAD" || body.byteLength === 0 ? undefined : new Uint8Array(body),
          redirect: "manual",
        },
        { proxy: upstream, timeoutMs: PLAIN_HTTP_TIMEOUT_MS },
      )
      const resBody = Buffer.from(await response.arrayBuffer())
      const outHeaders: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        const lower = key.toLowerCase()
        if (HOP_BY_HOP_HEADERS.has(lower)) return
        // Fetch transparently decodes compressed payloads; drop stale length/encoding headers.
        if (lower === "content-encoding" || lower === "content-length") return
        outHeaders[key] = value
      })
      writeHttpResponseAndClose(client, response.status, response.statusText || "OK", outHeaders, resBody)
    } catch (error) {
      stats.tunnelErrors++
      stats.lastError = error instanceof Error ? error.message : String(error)
      writeHttpResponseAndClose(client, 502, "Bad Gateway", { "Content-Type": "text/plain" }, stats.lastError)
    }
  }

  const listener = Bun.listen<ClientSockData>({
    hostname: options.host,
    port: options.port,
    socket: {
      open(client) {
        sockets.add(client)
        client.data = {
          kind: "client",
          phase: "head",
          chunks: [],
          totalBytes: 0,
          pending: [],
          earlyBody: [],
          tunnelCounted: false,
        }
      },
      data(client, raw) {
        const data = client.data
        if (data.phase === "closed") return
        if (data.phase === "tunnel") {
          if (data.upstream && !data.upstream.data.closed) {
            enqueueWrite(data.upstream, data.upstream.data.pending, raw)
          }
          return
        }
        if (data.phase === "connecting") {
          data.earlyBody.push(Buffer.from(raw))
          return
        }

        const chunk = Buffer.from(raw)
        data.chunks.push(chunk)
        data.totalBytes += chunk.byteLength

        if (data.phase === "http_body" && data.httpPending) {
          if (data.totalBytes > MAX_BODY_BYTES) {
            writeHttpResponseAndClose(client, 413, "Payload Too Large", { "Content-Type": "text/plain" }, "Body too large")
            return
          }
          const combined = Buffer.concat(data.chunks)
          if (data.httpPending.chunked) {
            const decoded = decodeChunkedBody(combined)
            if (!decoded.complete) return
            const pending = data.httpPending
            data.phase = "connecting"
            void handleHttpRequest(client, pending.method, pending.target, pending.headers, decoded.body)
            return
          }
          if (combined.byteLength >= data.httpPending.contentLength) {
            const body = combined.subarray(0, data.httpPending.contentLength)
            const pending = data.httpPending
            data.phase = "connecting"
            void handleHttpRequest(client, pending.method, pending.target, pending.headers, body)
          }
          return
        }

        if (data.totalBytes > MAX_HEADER_BYTES) {
          writeHttpResponseAndClose(
            client,
            431,
            "Request Header Fields Too Large",
            { "Content-Type": "text/plain" },
            "Headers too large",
          )
          return
        }

        const combined = Buffer.concat(data.chunks)
        const sep = combined.indexOf("\r\n\r\n")
        if (sep === -1) return

        const headText = combined.subarray(0, sep).toString("utf8")
        const rest = combined.subarray(sep + 4)
        const parsed = parseHttpHead(headText)
        if (!parsed) {
          writeHttpResponseAndClose(client, 400, "Bad Request", { "Content-Type": "text/plain" }, "Malformed HTTP request")
          return
        }

        if (parsed.method === "CONNECT") {
          const target = parseConnectTarget(parsed.target)
          if (!target) {
            writeHttpResponseAndClose(client, 400, "Bad Request", { "Content-Type": "text/plain" }, "Invalid CONNECT target")
            return
          }
          startConnectTunnel(client, target, rest)
          return
        }

        const transferEncoding = parsed.headers["transfer-encoding"]?.toLowerCase() ?? ""
        const chunked = transferEncoding.includes("chunked")
        const contentLength = Number(parsed.headers["content-length"] ?? "0")
        if (!chunked && (!Number.isInteger(contentLength) || contentLength < 0 || contentLength > MAX_BODY_BYTES)) {
          writeHttpResponseAndClose(client, 400, "Bad Request", { "Content-Type": "text/plain" }, "Invalid Content-Length")
          return
        }

        if (chunked) {
          const decoded = decodeChunkedBody(rest)
          if (decoded.complete) {
            data.phase = "connecting"
            void handleHttpRequest(client, parsed.method, parsed.target, parsed.headers, decoded.body)
            return
          }
          data.phase = "http_body"
          data.chunks = [Buffer.from(rest)]
          data.totalBytes = rest.byteLength
          data.httpPending = {
            method: parsed.method,
            target: parsed.target,
            headers: parsed.headers,
            contentLength: 0,
            chunked: true,
          }
          return
        }

        if (rest.byteLength >= contentLength) {
          data.phase = "connecting"
          void handleHttpRequest(client, parsed.method, parsed.target, parsed.headers, Buffer.from(rest.subarray(0, contentLength)))
          return
        }

        data.phase = "http_body"
        data.chunks = [Buffer.from(rest)]
        data.totalBytes = rest.byteLength
        data.httpPending = {
          method: parsed.method,
          target: parsed.target,
          headers: parsed.headers,
          contentLength,
          chunked: false,
        }
      },
      drain(client) {
        flushQueue(client, client.data.pending, client.data.closeAfterFlush === true)
      },
      close(client) {
        cleanupClient(client)
      },
      error(client) {
        cleanupClient(client)
      },
    },
  })

  activePort = listener.port ?? options.port
  const displayHost = connectHostForDisplay(options.host)
  const url = `http://${displayHost}:${activePort}`

  return {
    host: options.host,
    port: activePort,
    url,
    async stop() {
      stopping = true
      for (const sock of [...sockets]) {
        try {
          sock.terminate()
        } catch {
          try {
            sock.end()
          } catch {
            // ignore
          }
        }
      }
      sockets.clear()
      listener.stop(true)
    },
  }
}

export type DaemonMeta = {
  pid: number
  host: string
  port: number
  startedAt: number
}

export function daemonPidPath(name: "proxy" | "gateway"): string {
  return join(stateDir(), `${name}.pid`)
}

export function daemonMetaPath(name: "proxy" | "gateway"): string {
  return join(stateDir(), `${name}.json`)
}

export function daemonLogPath(name: "proxy" | "gateway"): string {
  return join(stateDir(), `${name}.log`)
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export async function readDaemonPid(name: "proxy" | "gateway"): Promise<number | null> {
  try {
    const raw = await readFile(daemonPidPath(name), "utf8")
    const pid = Number(raw.trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

export async function readDaemonMeta(name: "proxy" | "gateway"): Promise<DaemonMeta | null> {
  try {
    const raw = await readFile(daemonMetaPath(name), "utf8")
    const parsed = JSON.parse(raw) as Partial<DaemonMeta>
    if (typeof parsed.pid === "number" && typeof parsed.host === "string" && typeof parsed.port === "number") {
      return {
        pid: parsed.pid,
        host: parsed.host,
        port: parsed.port,
        startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      }
    }
  } catch {
    // ignore
  }
  return null
}

export async function writeDaemonFiles(name: "proxy" | "gateway", meta: DaemonMeta): Promise<void> {
  await mkdir(stateDir(), { recursive: true })
  await Promise.all([
    writeFile(daemonPidPath(name), `${meta.pid}\n`, "utf8"),
    writeFile(daemonMetaPath(name), JSON.stringify(meta, null, 2) + "\n", "utf8"),
  ])
}

export async function removeDaemonFiles(name: "proxy" | "gateway", expectedPid = process.pid): Promise<void> {
  const current = await readDaemonPid(name)
  if (current !== null && current !== expectedPid) return
  await Promise.all([
    rm(daemonPidPath(name), { force: true }).catch(() => undefined),
    rm(daemonMetaPath(name), { force: true }).catch(() => undefined),
  ])
}

export async function isFocuscodeDaemonProcess(pid: number, commandName: "proxy" | "gateway"): Promise<boolean> {
  const result = await runProcess(["ps", "-p", String(pid), "-o", "comm=,args="], { timeoutMs: 3_000 }).catch(
    () => null,
  )
  if (result && result.code === 0) {
    const line = result.stdout.trim().toLowerCase()
    if (!line) return false
    const comm = basename(line.split(/\s+/)[0] ?? "")
    if (comm.includes("focuscode") || line.includes("focuscode")) return true
    if ((comm === "bun" || comm === "node") && (line.includes(commandName) || line.includes("index.ts"))) return true
    return false
  }
  try {
    const cmdline = (await readFile(`/proc/${pid}/cmdline`, "utf8")).replace(/\0+/g, " ").trim().toLowerCase()
    return cmdline.includes("focuscode") || cmdline.includes(commandName)
  } catch {
    return false
  }
}

export async function stopDaemonProcess(name: "proxy" | "gateway"): Promise<{
  stopped: boolean
  pid: number | null
  staleCleared: boolean
}> {
  const pid = await readDaemonPid(name)
  if (!pid) return { stopped: false, pid: null, staleCleared: false }
  if (!isPidAlive(pid)) {
    await removeDaemonFiles(name, pid)
    return { stopped: false, pid: null, staleCleared: true }
  }
  if (!(await isFocuscodeDaemonProcess(pid, name))) {
    await removeDaemonFiles(name, pid)
    return { stopped: false, pid: null, staleCleared: true }
  }

  try {
    process.kill(pid, "SIGTERM")
  } catch {
    await removeDaemonFiles(name, pid)
    return { stopped: false, pid: null, staleCleared: true }
  }

  for (let i = 0; i < 25; i++) {
    if (!isPidAlive(pid)) break
    await sleep(200)
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // ignore
    }
  }
  await removeDaemonFiles(name, pid)
  return { stopped: true, pid, staleCleared: false }
}

export async function probeLocalHealth(url: string, timeoutMs = 1_500): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return null
    const parsed = (await response.json()) as unknown
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export function buildDaemonSpawnArgs(subcommandArgs: string[]): string[] {
  const script = process.argv[1]
  if (script && /\.(ts|js|mjs|mts)$/.test(script) && fileExists(script)) {
    return [process.execPath, "run", script, ...subcommandArgs]
  }
  return [process.execPath, ...subcommandArgs]
}

export async function spawnDetachedDaemon(input: {
  name: "proxy" | "gateway"
  args: string[]
  healthUrl: string
}): Promise<{ pid: number; health: Record<string, unknown> | null }> {
  await mkdir(stateDir(), { recursive: true })
  const cmd = buildDaemonSpawnArgs(input.args)
  const fd = openSync(daemonLogPath(input.name), "a")
  const child = spawn(cmd[0]!, cmd.slice(1), {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, NO_COLOR: "1" },
  })
  closeSync(fd)
  child.unref()

  const pid = child.pid
  if (!pid) throw new Error(`failed to spawn ${input.name} daemon`)

  let exited = false
  child.once("exit", () => {
    exited = true
  })

  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    if (exited || !isPidAlive(pid)) {
      throw new Error(`${input.name} daemon exited immediately; check ${daemonLogPath(input.name)}`)
    }
    const health = await probeLocalHealth(input.healthUrl, 1_000)
    if (health) {
      const recordedPid = await readDaemonPid(input.name)
      return { pid: recordedPid ?? pid, health }
    }
    await sleep(150)
  }

  throw new Error(`${input.name} daemon did not respond on ${input.healthUrl} within 8s`)
}

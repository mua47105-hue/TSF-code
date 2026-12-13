import { createHash, randomBytes } from "node:crypto"
import { realpathSync } from "node:fs"
import { spawnSync } from "node:child_process"

/**
 * Identity headers for the direct (`engine: "http"`) transport. Measured behavior: the free
 * gateway still refuses these requests, so they only help keyed gateway calls behave like the
 * app — one stable project id per checkout and one affinity per session, so prompt caching can
 * warm across steps.
 */
export type ClientIdentity = {
  project: string
  session: string
}

let identity: ClientIdentity = {
  project: projectIdFor(process.cwd()),
  session: newSessionId(),
}

export function configureClientIdentity(next: Partial<ClientIdentity>): ClientIdentity {
  identity = {
    project: next.project ?? identity.project,
    session: next.session ?? identity.session,
  }
  return identity
}

export function clientIdentity(): ClientIdentity {
  return identity
}

export function newSessionId(): string {
  return `ses_${randomBytes(32).toString("hex")}`
}

/** The affinity OpenCode sends; cache keys use the id without the `ses_` prefix. */
export function promptCacheKey(session: string): string {
  return /^ses_[0-9a-f]{64}$/.test(session) ? session.slice(4) : session
}

export function clientHeaders(): Record<string, string> {
  const current = identity
  return {
    "x-opencode-client": "opencode",
    "x-opencode-project": current.project,
    "x-opencode-session-id": current.session,
    "x-opencode-session": current.session,
    "x-session-affinity": current.session,
    "X-Session-Id": current.session,
  }
}

/**
 * Mirrors packages/core/src/project.ts: a checkout is identified by its normalized origin remote,
 * everything else by its resolved directory. Both are sha1 over the same prefixes the app uses.
 */
export function projectIdFor(cwd: string): string {
  const directory = resolveDirectory(cwd)
  const remote = gitRemote(directory)
  if (remote) return sha1(`git-remote:${remote}`)
  return sha1(`directory:${directory}`)
}

function resolveDirectory(cwd: string): string {
  try {
    return realpathSync(cwd)
  } catch {
    return cwd
  }
}

function gitRemote(cwd: string): string | null {
  const result = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd,
    encoding: "utf8",
    timeout: 4_000,
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (result.status !== 0 || !result.stdout) return null
  return normalizeRemote(result.stdout.trim())
}

export function normalizeRemote(value: string): string | null {
  if (!value || value.startsWith("file:")) return null
  const url = (() => {
    try {
      return new URL(value)
    } catch {
      return null
    }
  })()
  if (url) {
    if (url.protocol === "file:") return null
    return parts(url.hostname, url.pathname)
  }
  const scp = /^([^@/:]+@)?([^/:]+):(.+)$/.exec(value)
  if (scp) return parts(scp[2], scp[3])
  return null
}

function parts(host: string, name: string): string | null {
  const path = name
    .replace(/^\/+/, "")
    .replace(/\.git\/?$/, "")
    .replace(/\/+$/, "")
  if (!host || !path) return null
  return `${host.toLowerCase()}/${path}`
}

function sha1(value: string): string {
  return createHash("sha1").update(value).digest("hex")
}

/** Credentials in a Tor isolation URL are noise in output; keep host and port. */
export function redactProxy(proxy: string | null): string | null {
  if (!proxy) return proxy
  try {
    const url = new URL(proxy)
    if (url.hostname) {
      if (!url.username && !url.password) return proxy
      url.username = "***"
      url.password = ""
      return url.toString()
    }
  } catch {
    // fall through to schemeless user:pass@host:port redaction
  }
  return proxy.replace(/^([^/@]+):([^/@]+)@/, "***@").replace(/^([^/@]+)@/, "***@")
}

/** Mask an API key or bearer token for safe terminal/JSON display. */
export function maskSecret(secret: string): string {
  const value = secret.trim()
  if (!value) return ""
  if (value.length <= 8) return "*".repeat(Math.max(4, value.length))
  if (value.length < 14) return `${value.slice(0, 2)}...${value.slice(-2)}`
  return `${value.slice(0, 6)}...${value.slice(-4)}`
}

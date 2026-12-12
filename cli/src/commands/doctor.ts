import { platform, release, arch } from "node:os"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { redactProxy } from "../client"
import type { Config } from "../config"
import type { Logger } from "../log"
import { stateDir } from "../paths"
import { chatModels, fetchCatalog, probeModel, traceEgress } from "../upstream"
import { findWarpCli, warpStatus, warpInstallHint } from "../egress/warp"
import { findTor, torInstallHint } from "../egress/tor"
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  engineEnabled,
  engineInfo,
  findEngine,
  runEngine,
  stripEngineModelPrefix,
} from "../engine/opencode"
import { VERSION } from "../version"

export type Check = {
  name: string
  status: "ok" | "warn" | "fail"
  detail: string
}

export async function commandDoctor(input: {
  config: Config
  proxy: string | null
  log: Logger
  json: boolean
  /** Ask the gateway and the client for real model answers. */
  probe: boolean
  /** Skip every network call, including trace and catalog. */
  offline?: boolean
}): Promise<number> {
  const checks: Check[] = []
  const add = (name: string, status: Check["status"], detail: string) => checks.push({ name, status, detail })

  add("platform", ["darwin", "linux"].includes(process.platform) ? "ok" : "warn", `${platform()} ${release()} ${arch()}`)
  add("runtime", "ok", `bun ${Bun.version} · focuscode ${VERSION}`)

  const writable = await canWrite(stateDir())
  add("state dir", writable ? "ok" : "fail", `${stateDir()}${writable ? "" : " is not writable"}`)

  const warp = findWarpCli()
  if (warp) {
    const status = await warpStatus()
    add("warp", "ok", `${warp}${status.connected ? " (connected)" : " (disconnected)"}`)
  } else add("warp", "warn", `not installed · ${warpInstallHint()}`)

  const tor = findTor()
  add("tor", tor ? "ok" : "warn", tor ?? `not installed · ${torInstallHint()}`)

  const safeProxy = redactProxy(input.proxy)
  add("proxy", safeProxy ? "ok" : "warn", safeProxy ?? "none (direct)")

  const offline = input.offline === true
  const trace = offline ? null : await traceEgress({ proxy: input.proxy })
  add(
    "egress trace",
    offline ? "warn" : trace ? "ok" : "fail",
    offline ? "skipped (--offline)" : trace ? `${trace.ip}${trace.loc ? ` ${trace.loc}` : ""}` : "trace request failed",
  )

  const catalog = offline
    ? { fetchedAt: Date.now(), models: [], source: "fallback" as const, error: "skipped (--offline)" }
    : await fetchCatalog({ config: input.config, proxy: input.proxy })
  add(
    "catalog",
    offline ? "warn" : catalog.source === "live" ? "ok" : "fail",
    offline
      ? "skipped (--offline)"
      : catalog.source === "live"
        ? `${catalog.models.length} models (${chatModels(catalog).length} free chat)`
        : `fallback: ${catalog.error ?? "unreachable"}`,
  )

  const first = chatModels(catalog)[0]
  if (input.probe && !offline && first) {
    const probe = await probeModel(first.id, { config: input.config, proxy: input.proxy })
    add(
      engineEnabled(input.config) ? "raw gateway" : "free usage",
      probe.state === "ok" ? "ok" : probe.state === "exhausted" ? "warn" : "fail",
      `${probe.model}: ${probe.state}${probe.retryAfter ? ` (retry-after ${probe.retryAfter}s)` : ""}${
        engineEnabled(input.config) ? " · replays are refused; the app check below is decisive" : ""
      }`,
    )
  }

  if (engineEnabled(input.config)) {
    const binary = findEngine(input.config)
    if (!binary) {
      add("engine", "fail", "opencode not found · install: npm i -g @opencode/cli, or set enginePath")
    } else {
      const info = await engineInfo(binary)
      add("engine", "ok", `opencode ${info.version} · ${info.path}`)
      if (input.probe && !offline && first) {
        try {
          const result = await runEngine({
            config: input.config,
            cwd: process.cwd(),
            prompt: "Reply with exactly OK and nothing else.",
            model: stripEngineModelPrefix(input.config.model ?? first.id),
            proxy: input.proxy,
            archived: true,
            timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
          })
          add("app answer", "ok", `the client answered (${result.text.trim().slice(0, 32) || "empty"})`)
        } catch (error) {
          add("app answer", "warn", error instanceof Error ? error.message : String(error))
        }
      }
    }
  }

  const portFree = await canListen(input.config.gateway.port)
  add("gateway port", portFree ? "ok" : "warn", portFree ? `${input.config.gateway.port} is free` : `${input.config.gateway.port} is in use`)

  if (input.json) {
    console.log(JSON.stringify({ checks, proxy: safeProxy, trace }, null, 2))
  } else {
    for (const check of checks) {
      const mark = check.status === "ok" ? "+" : check.status === "warn" ? "!" : "x"
      console.log(`${mark} ${check.name.padEnd(13)} ${check.detail}`)
    }
    const failures = checks.filter((check) => check.status === "fail").length
    const warnings = checks.filter((check) => check.status === "warn").length
    console.log(`\n${checks.length - failures - warnings} ok · ${warnings} warning(s) · ${failures} failure(s)`)
  }

  return checks.some((check) => check.status === "fail") ? 1 : 0
}

async function canWrite(dir: string): Promise<boolean> {
  try {
    await import("node:fs/promises").then((fs) => fs.mkdir(dir, { recursive: true }))
    const probe = join(dir, `.write-test-${process.pid}`)
    await writeFile(probe, "ok")
    await rm(probe, { force: true })
    return true
  } catch {
    return false
  }
}

async function canListen(port: number): Promise<boolean> {
  try {
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response("ok") })
    await server.stop(true)
    return true
  } catch {
    return false
  }
}

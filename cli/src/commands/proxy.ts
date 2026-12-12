import { redactProxy } from "../client"
import type { Config } from "../config"
import type { Logger } from "../log"
import { color } from "../log"
import { UsageError } from "../options"
import {
  connectHostForDisplay,
  daemonLogPath,
  isFocuscodeDaemonProcess,
  isPidAlive,
  isSelfProxy,
  probeLocalHealth,
  readDaemonMeta,
  readDaemonPid,
  removeDaemonFiles,
  spawnDetachedDaemon,
  startProxyServer,
  stopDaemonProcess,
  writeDaemonFiles,
} from "../proxy"
import { createRuntime } from "../runtime"
import type { State } from "../state"

export type ProxyCommandInput = {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
  host: string
  port: number
  maxRotations?: number
  continuous?: boolean
  action?: string
  positionals?: string[]
  daemon?: boolean
}

export async function commandProxy(input: ProxyCommandInput): Promise<number> {
  const rawAction = input.action ?? input.positionals?.[0] ?? "start"
  const action = rawAction.trim().toLowerCase()
  const displayHost = connectHostForDisplay(input.host)
  const healthUrl = `http://${displayHost}:${input.port}/_focuscode/health`

  if (action === "status") {
    const pid = await readDaemonPid("proxy")
    const meta = await readDaemonMeta("proxy")
    const pidAlive = pid !== null && isPidAlive(pid) && (await isFocuscodeDaemonProcess(pid, "proxy"))
    if (pid !== null && !pidAlive) {
      await removeDaemonFiles("proxy", pid)
    }
    const probeHost = connectHostForDisplay(meta?.host ?? input.host)
    const probePort = meta?.port ?? input.port
    const probeUrl = `http://${probeHost}:${probePort}/_focuscode/health`
    const health = await probeLocalHealth(probeUrl)
    const running = health !== null || pidAlive

    if (input.json) {
      console.log(
        JSON.stringify(
          {
            running,
            pid: pidAlive ? pid : null,
            host: meta?.host ?? input.host,
            port: probePort,
            url: `http://${probeHost}:${probePort}`,
            health,
          },
          null,
          2,
        ),
      )
      return running ? 0 : 1
    }

    if (running) {
      const upstream = typeof health?.proxy === "string" ? health.proxy : "none (direct)"
      input.log.ok(
        `proxy running${pidAlive ? ` (pid ${pid})` : ""} on http://${probeHost}:${probePort} -> ${upstream}`,
      )
      return 0
    }
    input.log.info("proxy is not running")
    return 1
  }

  if (action === "stop") {
    const result = await stopDaemonProcess("proxy")
    if (input.json) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2))
      return 0
    }
    if (result.stopped) {
      input.log.ok(`stopped proxy (pid ${result.pid})`)
    } else if (result.staleCleared) {
      input.log.info("cleared stale proxy pid file (process was not running)")
    } else {
      input.log.info("proxy is not running")
    }
    return 0
  }

  if (action !== "start") {
    throw new UsageError(`unknown proxy action "${rawAction}" (expected start, stop, or status)`)
  }

  if (input.daemon) {
    const existingPid = await readDaemonPid("proxy")
    const existingMeta = await readDaemonMeta("proxy")
    const existingAlive =
      existingPid !== null && isPidAlive(existingPid) && (await isFocuscodeDaemonProcess(existingPid, "proxy"))
    const existingHealth = await probeLocalHealth(
      `http://${connectHostForDisplay(existingMeta?.host ?? input.host)}:${existingMeta?.port ?? input.port}/_focuscode/health`,
    )
    if (existingAlive && existingHealth) {
      const url = `http://${connectHostForDisplay(existingMeta?.host ?? input.host)}:${existingMeta?.port ?? input.port}`
      if (input.json) {
        console.log(JSON.stringify({ ok: true, running: true, alreadyRunning: true, pid: existingPid, url, health: existingHealth }, null, 2))
      } else {
        input.log.ok(`proxy already running (pid ${existingPid}) on ${url}`)
      }
      return 0
    }

    const args = ["proxy", "start", "--host", input.host, "--port", String(input.port)]
    const maxRotations = input.maxRotations ?? input.config.maxRotations
    const continuous = input.continuous ?? input.config.continuous
    args.push("--max-rotations", String(maxRotations))
    args.push(continuous ? "--continuous" : "--no-continuous")
    if (input.proxy && !isSelfProxy(input.proxy, input.host, input.port)) {
      args.push("--proxy", input.proxy)
    } else if (input.proxy === null && (input.state.proxy || input.config.proxy)) {
      args.push("--direct")
    }

    const spawned = await spawnDetachedDaemon({ name: "proxy", args, healthUrl })
    const url = `http://${displayHost}:${input.port}`
    if (input.json) {
      console.log(
        JSON.stringify(
          { ok: true, running: true, pid: spawned.pid, host: input.host, port: input.port, url, log: daemonLogPath("proxy"), health: spawned.health },
          null,
          2,
        ),
      )
    } else {
      input.log.ok(`proxy daemon started (pid ${spawned.pid}) on ${url}`)
      input.log.info(`  export HTTPS_PROXY=${url} HTTP_PROXY=${url} NO_PROXY=127.0.0.1,localhost,::1`)
      input.log.info(`  health: ${url}/_focuscode/health`)
      input.log.info(`  log:    ${daemonLogPath("proxy")}`)
    }
    return 0
  }

  const effectiveInitialProxy = isSelfProxy(input.proxy, input.host, input.port) ? null : input.proxy
  const runtime = await createRuntime({
    config: input.config,
    state: input.state,
    proxy: effectiveInitialProxy,
    log: input.log,
  })

  const server = startProxyServer({
    runtime,
    host: input.host,
    port: input.port,
    maxRotations: input.maxRotations ?? input.config.maxRotations,
    continuous: input.continuous ?? input.config.continuous,
  })

  await writeDaemonFiles("proxy", {
    pid: process.pid,
    host: input.host,
    port: server.port,
    startedAt: Date.now(),
  })

  if (input.json) {
    console.log(
      JSON.stringify({
        ok: true,
        pid: process.pid,
        host: input.host,
        port: server.port,
        url: server.url,
        proxy: redactProxy(runtime.proxy),
      }),
    )
  } else {
    console.error(`${color.green("+")} focuscode proxy listening on ${server.url} (Ctrl+C to stop)`)
    console.error(`  ${color.dim("upstream:")} ${redactProxy(runtime.proxy) ?? "none (direct)"}`)
    console.error(`  ${color.dim("health:")}   ${server.url}/_focuscode/health`)
    console.error(`  ${color.dim("rotate:")}   POST ${server.url}/_focuscode/rotate`)
    console.error(`  ${color.dim("env:")}      export HTTPS_PROXY=${server.url} HTTP_PROXY=${server.url} NO_PROXY=127.0.0.1,localhost,::1`)
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      process.off("SIGINT", shutdown)
      process.off("SIGTERM", shutdown)
      void server
        .stop()
        .catch(() => {})
        .finally(() => {
          void removeDaemonFiles("proxy", process.pid).finally(resolve)
        })
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)
  })
  return 0
}

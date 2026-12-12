import type { Config } from "../config"
import { startGateway } from "../gateway"
import type { Logger } from "../log"
import { UsageError } from "../options"
import {
  connectHostForDisplay,
  daemonLogPath,
  isFocuscodeDaemonProcess,
  isPidAlive,
  probeLocalHealth,
  readDaemonMeta,
  readDaemonPid,
  removeDaemonFiles,
  spawnDetachedDaemon,
  stopDaemonProcess,
  writeDaemonFiles,
} from "../proxy"
import { createRuntime } from "../runtime"
import type { State } from "../state"

export type GatewayCommandInput = {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json?: boolean
  host: string
  port: number
  key: string | null
  concurrency?: number
  maxRotations?: number
  continuous?: boolean
  action?: string
  positionals?: string[]
  daemon?: boolean
}

export async function commandGateway(input: GatewayCommandInput): Promise<number> {
  const rawAction = input.action ?? input.positionals?.[0] ?? "start"
  const action = rawAction.trim().toLowerCase()
  const displayHost = connectHostForDisplay(input.host)
  const healthUrl = `http://${displayHost}:${input.port}/health`
  const jsonOut = input.json === true

  if (action === "status") {
    const pid = await readDaemonPid("gateway")
    const meta = await readDaemonMeta("gateway")
    const pidAlive = pid !== null && isPidAlive(pid) && (await isFocuscodeDaemonProcess(pid, "gateway"))
    if (pid !== null && !pidAlive) {
      await removeDaemonFiles("gateway", pid)
    }
    const probeHost = connectHostForDisplay(meta?.host ?? input.host)
    const probePort = meta?.port ?? input.port
    const health = await probeLocalHealth(`http://${probeHost}:${probePort}/health`)
    const running = health !== null || pidAlive

    if (jsonOut) {
      console.log(
        JSON.stringify(
          {
            running,
            pid: pidAlive ? pid : null,
            host: meta?.host ?? input.host,
            port: probePort,
            url: `http://${probeHost}:${probePort}/v1`,
            health,
          },
          null,
          2,
        ),
      )
      return running ? 0 : 1
    }

    if (running) {
      input.log.ok(`gateway running${pidAlive ? ` (pid ${pid})` : ""} on http://${probeHost}:${probePort}/v1`)
      return 0
    }
    input.log.info("gateway is not running")
    return 1
  }

  if (action === "stop") {
    const result = await stopDaemonProcess("gateway")
    if (jsonOut) {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2))
      return 0
    }
    if (result.stopped) {
      input.log.ok(`stopped gateway (pid ${result.pid})`)
    } else if (result.staleCleared) {
      input.log.info("cleared stale gateway pid file (process was not running)")
    } else {
      input.log.info("gateway is not running")
    }
    return 0
  }

  if (action !== "start") {
    throw new UsageError(`unknown gateway action "${rawAction}" (expected start, stop, or status)`)
  }

  if (input.daemon) {
    const existingPid = await readDaemonPid("gateway")
    const existingMeta = await readDaemonMeta("gateway")
    const existingAlive =
      existingPid !== null && isPidAlive(existingPid) && (await isFocuscodeDaemonProcess(existingPid, "gateway"))
    const existingHealth = await probeLocalHealth(
      `http://${connectHostForDisplay(existingMeta?.host ?? input.host)}:${existingMeta?.port ?? input.port}/health`,
    )
    if (existingAlive && existingHealth) {
      const url = `http://${connectHostForDisplay(existingMeta?.host ?? input.host)}:${existingMeta?.port ?? input.port}/v1`
      if (jsonOut) {
        console.log(
          JSON.stringify({ ok: true, running: true, alreadyRunning: true, pid: existingPid, url, health: existingHealth }, null, 2),
        )
      } else {
        input.log.ok(`gateway already running (pid ${existingPid}) on ${url}`)
      }
      return 0
    }

    const args = ["gateway", "start", "--host", input.host, "--port", String(input.port)]
    if (input.key) args.push("--key", input.key)
    if (input.concurrency !== undefined) args.push("--concurrency", String(input.concurrency))
    if (input.maxRotations !== undefined) args.push("--max-rotations", String(input.maxRotations))
    if (input.continuous === true) args.push("--continuous")
    else if (input.continuous === false) args.push("--no-continuous")
    if (input.proxy) args.push("--proxy", input.proxy)
    else if (input.state.proxy || input.config.proxy) args.push("--direct")

    const spawned = await spawnDetachedDaemon({ name: "gateway", args, healthUrl })
    const url = `http://${displayHost}:${input.port}/v1`
    if (jsonOut) {
      console.log(
        JSON.stringify(
          { ok: true, running: true, pid: spawned.pid, host: input.host, port: input.port, url, log: daemonLogPath("gateway"), health: spawned.health },
          null,
          2,
        ),
      )
    } else {
      input.log.ok(`gateway daemon started (pid ${spawned.pid}) on ${url}`)
      input.log.info(`  log: ${daemonLogPath("gateway")}`)
    }
    return 0
  }

  const runtime = await createRuntime({
    config: input.config,
    state: input.state,
    proxy: input.proxy,
    log: input.log,
  })

  const gateway = startGateway({
    runtime,
    host: input.host,
    port: input.port,
    key: input.key,
    concurrency: input.concurrency,
    maxRotations: input.maxRotations,
    continuous: input.continuous,
  })

  await writeDaemonFiles("gateway", {
    pid: process.pid,
    host: input.host,
    port: gateway.port,
    startedAt: Date.now(),
  })

  if (jsonOut) {
    console.log(
      JSON.stringify({
        ok: true,
        pid: process.pid,
        host: input.host,
        port: gateway.port,
        url: `http://${displayHost}:${gateway.port}/v1`,
      }),
    )
  } else {
    input.log.info(`serving free models on http://${displayHost}:${gateway.port}/v1 (Ctrl+C to stop)`)
  }

  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop)
      process.off("SIGTERM", stop)
      void gateway
        .stop()
        .catch(() => {})
        .finally(() => {
          void removeDaemonFiles("gateway", process.pid).finally(resolve)
        })
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
  })
  return 0
}

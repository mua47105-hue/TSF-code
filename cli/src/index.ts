import { resolve } from "node:path"
import { arch, platform, release } from "node:os"
import { loadConfig, type Config } from "./config"
import { loadState } from "./state"
import { createLogger, color, type Logger } from "./log"
import {
  boolFlag,
  intFlag,
  intRangeFlag,
  optionalBoolFlag,
  parseArgs,
  parseOpencodeArgs,
  stringFlag,
  UsageError,
} from "./options"
import { resolveProxy } from "./transport"
import { engineEnabled, findEngine } from "./engine/opencode"
import { commandAuth } from "./commands/auth"
import { commandEngine, installManagedEngine } from "./commands/engine"
import { commandRun, commandChat } from "./commands/run"
import { commandModels } from "./commands/models"
import { commandQuota } from "./commands/quota"
import { commandReset } from "./commands/reset"
import { commandStatus } from "./commands/status"
import { commandDoctor } from "./commands/doctor"
import { commandGateway } from "./commands/gateway"
import { commandProxy } from "./commands/proxy"
import { commandOpencode } from "./commands/opencode"
import { commandConfig } from "./commands/config"
import { commandSessions } from "./commands/sessions"
import { commandBench } from "./commands/bench"
import { helpText } from "./help"
import { VERSION } from "./version"

const COMMANDS = new Set([
  "run",
  "chat",
  "auth",
  "engine",
  "models",
  "quota",
  "reset",
  "status",
  "doctor",
  "bench",
  "gateway",
  "proxy",
  "opencode",
  "tui",
  "config",
  "sessions",
  "help",
  "version",
])

const MISSING_ENGINE_MESSAGE = "opencode client binary was not found"
const MISSING_ENGINE_HINT =
  'Run "focuscode engine install" to download opencode automatically, or "focuscode auth set" with engine="http" to use an API key directly.'

async function ensureOpencodeEngine(input: {
  config: Config
  proxy: string | null
  log: Logger
  json: boolean
  requireEvenInHttpMode?: boolean
}): Promise<boolean> {
  if (!input.requireEvenInHttpMode && !engineEnabled(input.config)) return true
  if (findEngine(input.config)) return true
  if (input.config.autoInstallEngine) {
    try {
      const installed = await installManagedEngine({
        config: input.config,
        log: input.log,
        proxy: input.proxy,
      })
      if (!input.json) {
        input.log.ok(`installed opencode ${installed.version} to ${installed.path}`)
      }
      if (findEngine(input.config)) return true
    } catch (error) {
      if (!input.json) {
        input.log.warn(`auto-install failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  if (input.json) {
    console.log(JSON.stringify({ error: MISSING_ENGINE_MESSAGE, code: 1, hint: MISSING_ENGINE_HINT }, null, 2))
  } else {
    input.log.error(MISSING_ENGINE_MESSAGE)
    input.log.info(MISSING_ENGINE_HINT)
  }
  return false
}

function parseDaemonAction(cmd: string, value: string | undefined): "start" | "stop" | "status" | undefined {
  if (value === undefined) return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === "start" || normalized === "stop" || normalized === "status") return normalized
  throw new UsageError(`unknown ${cmd} subcommand "${value}" (expected start, stop, or status)`)
}

export async function main(argv: string[]): Promise<number> {
  const isOpencodeCmd = argv[0] === "opencode" || argv[0] === "tui"
  const { flags, positionals } = isOpencodeCmd ? parseOpencodeArgs(argv.slice(1)) : parseArgs(argv)

  if (boolFlag(flags, "version") || (!isOpencodeCmd && positionals[0] === "version")) {
    console.log(`focuscode ${VERSION} (${platform()} ${release()} ${arch()})`)
    return 0
  }
  if (!isOpencodeCmd && positionals[0] === "help") {
    const target = positionals[1]
    if (target && !COMMANDS.has(target)) throw new UsageError(`unknown command "${target}"`)
    process.stdout.write(helpText(target))
    return 0
  }
  if (boolFlag(flags, "help")) {
    const target = isOpencodeCmd
      ? argv[0] === "tui"
        ? "tui"
        : "opencode"
      : positionals[0] && COMMANDS.has(positionals[0])
        ? positionals[0]
        : undefined
    process.stdout.write(helpText(target))
    return 0
  }

  const json = boolFlag(flags, "json")
  const quiet = boolFlag(flags, "quiet")
  const log = createLogger({ quiet, json, debug: boolFlag(flags, "debug") })

  const command = isOpencodeCmd
    ? "opencode"
    : positionals[0] && COMMANDS.has(positionals[0])
      ? positionals.shift()!
      : "run"

  const config = await loadConfig()
  const resetFlag = optionalBoolFlag(flags, "reset")
  const noResetFlag = optionalBoolFlag(flags, "no-reset")
  if (resetFlag === true && noResetFlag === true) {
    throw new UsageError("--reset and --no-reset cannot be combined")
  }
  if (noResetFlag !== undefined) config.autoReset = !noResetFlag
  if (resetFlag !== undefined) config.autoReset = resetFlag

  const maxRotations = intRangeFlag(flags, "max-rotations", 0, 100) ?? config.maxRotations
  const continuousFlag = optionalBoolFlag(flags, "continuous")
  const noContinuousFlag = optionalBoolFlag(flags, "no-continuous")
  if (continuousFlag === true && noContinuousFlag === true) {
    throw new UsageError("--continuous and --no-continuous cannot be combined")
  }
  const continuous = noContinuousFlag !== undefined ? !noContinuousFlag : (continuousFlag ?? config.continuous)
  config.maxRotations = maxRotations
  config.continuous = continuous

  const state = await loadState()
  const proxy = resolveProxy({
    config,
    state,
    override: stringFlag(flags, "proxy"),
    direct: boolFlag(flags, "direct"),
  })
  const cwd = resolve(stringFlag(flags, "cwd") ?? process.cwd())

  const yolo = optionalBoolFlag(flags, "yolo") ?? config.yolo
  const criticRepair = optionalBoolFlag(flags, "critic-repair") ?? config.critic.repair
  const critic = optionalBoolFlag(flags, "critic") ?? (flags["critic-repair"] === true ? true : config.critic.enabled)
  const timeoutSec = intFlag(flags, "timeout")
  const timeoutMs = timeoutSec !== undefined ? timeoutSec * 1000 : undefined
  const attempts = {
    warp: intFlag(flags, "warp-attempts") ?? intFlag(flags, "attempts"),
    tor: intFlag(flags, "tor-attempts") ?? intFlag(flags, "attempts"),
  }

  switch (command) {
    case "auth": {
      return commandAuth({
        config,
        log,
        json,
        action: positionals[0],
        key: stringFlag(flags, "key"),
        proxy,
        positionals,
      })
    }
    case "engine": {
      return commandEngine({
        config,
        log,
        json,
        action: positionals[0],
        force: boolFlag(flags, "force"),
        proxy,
        positionals,
      })
    }
    case "models": {
      return commandModels({
        config,
        state,
        proxy,
        log,
        json,
        all: boolFlag(flags, "all"),
        probe: boolFlag(flags, "probe"),
      })
    }
    case "quota": {
      const probe = boolFlag(flags, "probe")
      if (probe && !(await ensureOpencodeEngine({ config, proxy, log, json }))) {
        return 1
      }
      return commandQuota({
        config,
        state,
        proxy,
        log,
        json,
        live: probe,
        model: stringFlag(flags, "model"),
      })
    }
    case "reset": {
      const warpOnly = boolFlag(flags, "warp-only")
      const torOnly = boolFlag(flags, "tor-only")
      if (warpOnly && torOnly) throw new UsageError("--warp-only and --tor-only cannot be combined")
      return commandReset({
        config,
        state,
        proxy,
        log,
        json,
        warpOnly,
        torOnly,
        force: boolFlag(flags, "force"),
        model: stringFlag(flags, "model"),
        attempts,
      })
    }
    case "status": {
      return commandStatus({ config, state, proxy, log, json })
    }
    case "doctor": {
      const offline = boolFlag(flags, "offline")
      return commandDoctor({
        config,
        proxy,
        log,
        json,
        offline,
        probe: boolFlag(flags, "probe") && !offline,
        model: stringFlag(flags, "model"),
      })
    }
    case "bench": {
      const modelsRaw = stringFlag(flags, "models")
      const singleModelRaw = stringFlag(flags, "model")
      if (modelsRaw !== undefined && singleModelRaw !== undefined) {
        throw new UsageError("--model and --models cannot be combined")
      }
      const models = modelsRaw
        ? modelsRaw
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean)
        : singleModelRaw !== undefined
          ? singleModelRaw.trim()
            ? [singleModelRaw.trim()]
            : []
          : undefined
      if (modelsRaw !== undefined && (!models || models.length === 0)) {
        throw new UsageError("--models requires at least one model id")
      }
      if (singleModelRaw !== undefined && (!models || models.length === 0)) {
        throw new UsageError("--model requires a non-empty model id")
      }
      const allowReset = resetFlag ?? (noResetFlag !== undefined ? !noResetFlag : config.autoReset)
      return commandBench({
        config,
        state,
        proxy,
        log,
        json,
        runs: intFlag(flags, "runs"),
        concurrency: intFlag(flags, "concurrency"),
        models,
        allModels: boolFlag(flags, "all-models"),
        toolUse: boolFlag(flags, "tool-use"),
        compareRaw: boolFlag(flags, "compare-raw"),
        allowReset,
        maxRotations,
        continuous,
        timeoutMs,
        attempts,
        cwd,
      })
    }
    case "gateway": {
      const action = parseDaemonAction("gateway", positionals[0])
      const rest = action ? positionals.slice(1) : positionals
      if ((action === undefined || action === "start") && !(await ensureOpencodeEngine({ config, proxy, log, json }))) {
        return 1
      }
      const port = intRangeFlag(flags, "port", 1, 65535) ?? config.gateway.port
      return commandGateway({
        config,
        state,
        proxy,
        log,
        json,
        host: stringFlag(flags, "host") ?? config.gateway.host,
        port,
        key: stringFlag(flags, "key") ?? config.gateway.key,
        concurrency: intFlag(flags, "concurrency"),
        maxRotations,
        continuous,
        action,
        positionals: rest,
        daemon: boolFlag(flags, "daemon"),
      })
    }
    case "proxy": {
      const action = parseDaemonAction("proxy", positionals[0])
      const rest = action ? positionals.slice(1) : positionals
      const port = intRangeFlag(flags, "port", 1, 65535) ?? config.proxyServer.port
      return commandProxy({
        config,
        state,
        proxy,
        log,
        json,
        host: stringFlag(flags, "host") ?? config.proxyServer.host,
        port,
        maxRotations,
        continuous,
        action,
        positionals: rest,
        daemon: boolFlag(flags, "daemon"),
      })
    }
    case "opencode": {
      const printEnv = boolFlag(flags, "print-env")
      if (!printEnv && !(await ensureOpencodeEngine({ config, proxy, log, json, requireEvenInHttpMode: true }))) {
        return 1
      }
      const explicitPort =
        stringFlag(flags, "port") !== undefined ? intRangeFlag(flags, "port", 1, 65535) : undefined
      return commandOpencode({
        config,
        state,
        proxy,
        log,
        json,
        quiet,
        cwd,
        model: stringFlag(flags, "model"),
        host: stringFlag(flags, "host"),
        port: explicitPort,
        maxRotations,
        continuous,
        attempts,
        printEnv,
        args: positionals,
      })
    }
    case "config": {
      if (positionals[0] === "config") positionals.shift()
      return commandConfig({ config, positionals, log, json })
    }
    case "sessions": {
      return commandSessions({ positionals, log, json })
    }
    case "chat": {
      if (!(await ensureOpencodeEngine({ config, proxy, log, json }))) {
        return 1
      }
      return commandChat({
        config,
        state,
        proxy,
        log,
        json,
        quiet,
        yolo,
        cwd,
        model: stringFlag(flags, "model"),
        sessionId: stringFlag(flags, "session"),
        continueSession: boolFlag(flags, "continue"),
        maxSteps: intFlag(flags, "max-steps") ?? config.maxSteps,
        maxRotations,
        continuous,
        attempts,
        critic,
        criticRepair,
        timeoutMs,
        prompt: positionals,
      })
    }
    case "run":
    default: {
      const prompt = [...positionals]
      const explicitPrompt = stringFlag(flags, "prompt")
      if (explicitPrompt) prompt.unshift(explicitPrompt)
      if (prompt.length === 0 && !process.stdin.isTTY && !explicitPrompt) {
        // commandRun reads stdin.
      }
      if (prompt.length === 0 && process.stdin.isTTY && !boolFlag(flags, "json")) {
        if (!(await ensureOpencodeEngine({ config, proxy, log, json }))) {
          return 1
        }
        return commandChat({
          config,
          state,
          proxy,
          log,
          json,
          quiet,
          yolo,
          cwd,
          model: stringFlag(flags, "model"),
          sessionId: stringFlag(flags, "session"),
          continueSession: boolFlag(flags, "continue"),
          maxSteps: intFlag(flags, "max-steps") ?? config.maxSteps,
          maxRotations,
          continuous,
          attempts,
          critic,
          criticRepair,
          timeoutMs,
          prompt: [],
        })
      }
      if (!(await ensureOpencodeEngine({ config, proxy, log, json }))) {
        return 1
      }
      return commandRun({
        config,
        state,
        proxy,
        log,
        json,
        quiet,
        yolo,
        cwd,
        model: stringFlag(flags, "model"),
        sessionId: stringFlag(flags, "session"),
        continueSession: boolFlag(flags, "continue"),
        maxSteps: intFlag(flags, "max-steps") ?? config.maxSteps,
        maxRotations,
        continuous,
        attempts,
        critic,
        criticRepair,
        timeoutMs,
        prompt,
      })
    }
  }
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      const code = error instanceof UsageError ? 2 : 1
      const wantsJson = process.argv.some((arg) => arg === "--json" || arg.startsWith("--json="))
      if (wantsJson) {
        console.log(JSON.stringify({ error: message, code }, null, 2))
        process.exitCode = code
        return
      }
      if (error instanceof UsageError) {
        console.error(`${color.red("x")} ${error.message}`)
        console.error(color.dim("Run `focuscode --help` for usage."))
        process.exitCode = 2
        return
      }
      console.error(`${color.red("x")} ${message}`)
      if (process.env.FOCUSCODE_DEBUG === "1" && error instanceof Error) console.error(error.stack)
      process.exitCode = 1
    })
}

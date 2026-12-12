import { resolve } from "node:path"
import { arch, platform, release } from "node:os"
import { loadConfig } from "./config"
import { loadState } from "./state"
import { createLogger, color } from "./log"
import { boolFlag, intFlag, intRangeFlag, optionalBoolFlag, parseArgs, stringFlag, UsageError } from "./options"
import { resolveProxy } from "./transport"
import { commandRun, commandChat } from "./commands/run"
import { commandModels } from "./commands/models"
import { commandQuota } from "./commands/quota"
import { commandReset } from "./commands/reset"
import { commandStatus } from "./commands/status"
import { commandDoctor } from "./commands/doctor"
import { commandGateway } from "./commands/gateway"
import { commandConfig } from "./commands/config"
import { commandSessions } from "./commands/sessions"
import { commandBench } from "./commands/bench"
import { helpText } from "./help"
import { VERSION } from "./version"

const COMMANDS = new Set([
  "run",
  "chat",
  "models",
  "quota",
  "reset",
  "status",
  "doctor",
  "bench",
  "gateway",
  "config",
  "sessions",
  "help",
  "version",
])

export async function main(argv: string[]): Promise<number> {
  const { flags, positionals } = parseArgs(argv)

  if (boolFlag(flags, "version") || positionals[0] === "version") {
    console.log(`focuscode ${VERSION} (${platform()} ${release()} ${arch()})`)
    return 0
  }
  if (positionals[0] === "help") {
    const target = positionals[1]
    if (target && !COMMANDS.has(target)) throw new UsageError(`unknown command "${target}"`)
    process.stdout.write(helpText(target))
    return 0
  }
  if (boolFlag(flags, "help")) {
    const target = positionals[0] && COMMANDS.has(positionals[0]) ? positionals[0] : undefined
    process.stdout.write(helpText(target))
    return 0
  }

  const json = boolFlag(flags, "json")
  const quiet = boolFlag(flags, "quiet")
  const log = createLogger({ quiet, json, debug: boolFlag(flags, "debug") })

  const command = positionals[0] && COMMANDS.has(positionals[0]) ? positionals.shift()! : "run"

  const config = await loadConfig()
  const resetFlag = optionalBoolFlag(flags, "reset")
  const noResetFlag = optionalBoolFlag(flags, "no-reset")
  if (resetFlag === true && noResetFlag === true) {
    throw new UsageError("--reset and --no-reset cannot be combined")
  }
  if (noResetFlag !== undefined) config.autoReset = !noResetFlag
  if (resetFlag !== undefined) config.autoReset = resetFlag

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
      return commandQuota({ config, state, proxy, log, json, live: boolFlag(flags, "probe") })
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
      })
    }
    case "bench": {
      const modelsRaw = stringFlag(flags, "models")
      const models = modelsRaw
        ? modelsRaw
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean)
        : undefined
      if (modelsRaw !== undefined && (!models || models.length === 0)) {
        throw new UsageError("--models requires at least one model id")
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
        toolUse: boolFlag(flags, "tool-use"),
        compareRaw: boolFlag(flags, "compare-raw"),
        allowReset,
        timeoutMs,
        attempts,
        cwd,
      })
    }
    case "gateway": {
      const port = intRangeFlag(flags, "port", 1, 65535) ?? config.gateway.port
      return commandGateway({
        config,
        state,
        proxy,
        log,
        host: stringFlag(flags, "host") ?? config.gateway.host,
        port,
        key: stringFlag(flags, "key") ?? config.gateway.key,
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
          attempts,
          critic,
          criticRepair,
          timeoutMs,
          prompt: [],
        })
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

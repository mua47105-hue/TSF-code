import { spawn } from "node:child_process"
import { open, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { redactProxy } from "../client"
import type { Config } from "../config"
import { findEngine, formatEngineModel, stripEngineModelPrefix } from "../engine/opencode"
import { sleepWithAbort } from "../engine/recovery"
import type { Logger } from "../log"
import {
  connectHostForDisplay,
  isFocuscodeDaemonProcess,
  isPidAlive,
  isSelfProxy,
  probeLocalHealth,
  readDaemonMeta,
  readDaemonPid,
  startProxyServer,
  type ProxyServerHandle,
} from "../proxy"
import { createRuntime, defaultModel } from "../runtime"
import type { State } from "../state"

export type OpencodeCommandInput = {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
  quiet: boolean
  cwd: string
  model?: string
  host?: string
  port?: number
  maxRotations?: number
  continuous?: boolean
  printEnv?: boolean
  args: string[]
}

const NON_SERVER_SUBCOMMANDS = new Set([
  "upgrade",
  "update",
  "uninstall",
  "auth",
  "mcp",
  "plugin",
  "models",
  "stats",
  "session",
  "service",
  "completions",
  "help",
  "version",
])

const OPENCODE_VALUED_FLAGS = new Set([
  "-m",
  "--model",
  "-s",
  "--session",
  "-f",
  "--file",
  "-p",
  "--prompt",
  "-w",
  "--worktree",
  "--agent",
  "--format",
  "--title",
  "--server",
  "--log-level",
  "--completions",
])

export function findOpencode(config: Config): string | null {
  return findEngine(config)
}

function opencodeLogFile(): string {
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(xdgData, "opencode", "log", "opencode.log")
}

function isFreeLimitText(text: string): boolean {
  return (
    text.includes("Free usage limit reached") ||
    text.includes("FreeUsageLimitError") ||
    text.includes("provider.free-limit") ||
    text.includes("AI.Error.QuotaExceeded") ||
    text.includes("utm_campaign=free-limit")
  )
}

function extractSessionId(text: string): string | null {
  let latest: string | null = null
  for (const match of text.matchAll(/\bsessionID=(ses_[A-Za-z0-9_-]+)/g)) {
    latest = match[1]!
  }
  for (const match of text.matchAll(/"sessionID"\s*:\s*"(ses_[A-Za-z0-9_-]+)"/g)) {
    latest = match[1]!
  }
  return latest
}

function extractRequestedModel(args: string[], fallbackModel: string): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--") break
    if ((arg === "-m" || arg === "--model") && i + 1 < args.length) {
      return stripEngineModelPrefix(args[i + 1]!)
    }
    if (arg.startsWith("--model=")) {
      return stripEngineModelPrefix(arg.slice("--model=".length))
    }
    if (arg.startsWith("-m=")) {
      return stripEngineModelPrefix(arg.slice("-m=".length))
    }
  }
  return stripEngineModelPrefix(fallbackModel)
}

function hasFlag(args: string[], names: string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break
    for (const name of names) {
      if (arg === name || arg.startsWith(`${name}=`)) return true
    }
  }
  return false
}

function prepareInitialArgs(args: string[], explicitModel?: string): string[] {
  const out = [...args]
  const first = out[0]
  const isRun = first === "run"
  const isHelpOrVersion = out.includes("--help") || out.includes("-h") || out.includes("--version") || out.includes("-v")
  const isNonServerSubcommand = first ? NON_SERVER_SUBCOMMANDS.has(first) : false

  if (explicitModel && !hasFlag(out, ["-m", "--model"])) {
    const formatted = formatEngineModel(explicitModel)
    if (isRun) {
      out.splice(1, 0, "--model", formatted)
    } else if (!isNonServerSubcommand && !isHelpOrVersion) {
      // Top-level opencode accepts --prompt/-s, whereas `run` accepts --model.
    }
  }

  if (!isHelpOrVersion && !isNonServerSubcommand && !hasFlag(out, ["--standalone", "--server"])) {
    if (isRun) {
      out.splice(1, 0, "--standalone")
    } else {
      out.unshift("--standalone")
    }
  }
  return out
}

function buildContinueArgs(
  originalArgs: string[],
  sessionId: string | null,
  hadProgress: boolean,
): string[] {
  const out: string[] = []
  let skipNext = false
  let inLiteral = false
  const trailingPositionals: string[] = []

  for (let i = 0; i < originalArgs.length; i++) {
    const arg = originalArgs[i]!
    if (inLiteral) {
      trailingPositionals.push(arg)
      continue
    }
    if (arg === "--") {
      inLiteral = true
      continue
    }
    if (skipNext) {
      skipNext = false
      continue
    }
    if (arg === "-s" || arg === "--session") {
      skipNext = true
      continue
    }
    if (arg.startsWith("--session=") || arg.startsWith("-s=")) continue
    if (arg === "--continue" || arg === "-c") continue
    if (i === 0 && arg === "run") {
      out.push("run")
      continue
    }
    if (OPENCODE_VALUED_FLAGS.has(arg)) {
      out.push(arg)
      if (i + 1 < originalArgs.length) {
        out.push(originalArgs[i + 1]!)
        skipNext = true
      }
      continue
    }
    if (arg.startsWith("-")) {
      out.push(arg)
      continue
    }
    trailingPositionals.push(arg)
  }

  if (out[0] !== "run") out.unshift("run")
  if (sessionId) {
    out.splice(1, 0, "--session", sessionId)
  } else {
    out.splice(1, 0, "--continue")
  }

  if (hadProgress) {
    out.push("--", "Continue from where you left off.")
  } else if (trailingPositionals.length > 0) {
    out.push("--", ...trailingPositionals)
  } else {
    out.push("--", "Continue.")
  }
  return out
}

function buildOpencodeEnv(proxyUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  env.HTTP_PROXY = proxyUrl
  env.HTTPS_PROXY = proxyUrl
  env.ALL_PROXY = proxyUrl
  env.http_proxy = proxyUrl
  env.https_proxy = proxyUrl
  env.all_proxy = proxyUrl
  env.NO_PROXY = "127.0.0.1,localhost,::1"
  env.no_proxy = env.NO_PROXY
  env.OPENCODE_DISABLE_AUTOUPDATE = "1"
  return env
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

async function readFileFromOffset(path: string, offset: number): Promise<{ text: string; nextOffset: number }> {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(path, "r")
    const info = await handle.stat()
    const start = info.size < offset ? 0 : offset
    const len = info.size - start
    if (len <= 0) return { text: "", nextOffset: info.size }
    const buf = Buffer.allocUnsafe(Math.min(len, 512 * 1024))
    const { bytesRead } = await handle.read(buf, 0, buf.byteLength, start)
    return {
      text: buf.subarray(0, bytesRead).toString("utf8"),
      nextOffset: start + bytesRead,
    }
  } catch {
    return { text: "", nextOffset: offset }
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function resolveRunningProxy(input: {
  config: Config
  host?: string
  port?: number
}): Promise<{
  proxyUrl: string
  host: string
  port: number
  health: Record<string, unknown> | null
}> {
  const explicitPort = input.port
  const explicitHost = input.host
  const defaultHost = connectHostForDisplay(explicitHost ?? input.config.proxyServer.host)
  const defaultPort = explicitPort ?? input.config.proxyServer.port
  const defaultUrl = `http://${defaultHost}:${defaultPort}`

  if (explicitPort === undefined && explicitHost === undefined) {
    const [pid, meta] = await Promise.all([readDaemonPid("proxy"), readDaemonMeta("proxy")])
    if (meta && pid !== null && isPidAlive(pid) && (await isFocuscodeDaemonProcess(pid, "proxy"))) {
      const metaHost = connectHostForDisplay(meta.host)
      const metaUrl = `http://${metaHost}:${meta.port}`
      const metaHealth = await probeLocalHealth(`${metaUrl}/_focuscode/health`, 1_000)
      if (metaHealth) {
        return { proxyUrl: metaUrl, host: metaHost, port: meta.port, health: metaHealth }
      }
    }
  }

  const defaultHealth = await probeLocalHealth(`${defaultUrl}/_focuscode/health`, 1_000)
  return { proxyUrl: defaultUrl, host: defaultHost, port: defaultPort, health: defaultHealth }
}

export async function commandOpencode(input: OpencodeCommandInput): Promise<number> {
  const resolvedProxy = await resolveRunningProxy({
    config: input.config,
    host: input.host,
    port: input.port,
  })
  const configuredProxyUrl = resolvedProxy.proxyUrl
  const runningHealth = resolvedProxy.health

  if (input.printEnv) {
    const noProxy = "127.0.0.1,localhost,::1"
    if (input.json) {
      console.log(
        JSON.stringify(
          {
            HTTP_PROXY: configuredProxyUrl,
            HTTPS_PROXY: configuredProxyUrl,
            ALL_PROXY: configuredProxyUrl,
            NO_PROXY: noProxy,
            running: runningHealth !== null,
          },
          null,
          2,
        ),
      )
      return 0
    }
    console.log(`export HTTP_PROXY="${configuredProxyUrl}"`)
    console.log(`export HTTPS_PROXY="${configuredProxyUrl}"`)
    console.log(`export ALL_PROXY="${configuredProxyUrl}"`)
    console.log(`export NO_PROXY="${noProxy}"`)
    if (!runningHealth && !input.quiet) {
      input.log.warn(`focuscode proxy is not running yet; start it with: focuscode proxy start --daemon`)
    }
    return 0
  }

  const binary = findOpencode(input.config)
  if (!binary) {
    input.log.error("opencode binary not found (install opencode or set config enginePath / FOCUSCODE_OPENCODE)")
    return 1
  }

  const effectiveInitialProxy = isSelfProxy(input.proxy, resolvedProxy.host, resolvedProxy.port)
    ? null
    : input.proxy

  const runtime = await createRuntime({
    config: input.config,
    state: input.state,
    proxy: effectiveInitialProxy,
    log: input.log,
  })

  let embeddedProxy: ProxyServerHandle | null = null
  let proxyUrl = configuredProxyUrl
  if (!runningHealth) {
    embeddedProxy = startProxyServer({
      runtime,
      host: resolvedProxy.host,
      port: 0,
    })
    proxyUrl = embeddedProxy.url
  }

  const maxRotations = Math.max(0, input.maxRotations ?? input.config.maxRotations ?? 6)
  const continuous = input.continuous ?? input.config.continuous ?? false
  const targetModel = extractRequestedModel(input.args, input.model ?? defaultModel(input.config))
  const seenIps = new Set<string>()
  let rotating = false

  const rotateEgress = async (): Promise<{ ok: boolean; ip: string | null; proxy: string | null }> => {
    if (rotating) return { ok: false, ip: null, proxy: runtime.proxy }
    rotating = true
    try {
      if (!embeddedProxy) {
        const res = await fetch(`${proxyUrl}/_focuscode/rotate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: targetModel }),
        })
        const data = (await res.json()) as { ok?: boolean; ip?: string | null; proxy?: string | null }
        if (data.ip) seenIps.add(data.ip)
        return { ok: data.ok === true, ip: data.ip ?? null, proxy: data.proxy ?? null }
      }
      const outcome = await runtime.reset({ model: targetModel, seenIps })
      if (outcome.ip) seenIps.add(outcome.ip)
      return { ok: outcome.ok, ip: outcome.ip, proxy: redactProxy(outcome.proxy) }
    } catch {
      return { ok: false, ip: null, proxy: runtime.proxy }
    } finally {
      rotating = false
    }
  }

  const abortController = new AbortController()
  const onSig = () => abortController.abort()
  process.on("SIGINT", onSig)
  process.on("SIGTERM", onSig)

  try {
    const launchArgs = prepareInitialArgs(input.args, input.model)
    const isRunMode = launchArgs[0] === "run"
    const logFile = opencodeLogFile()

    if (!isRunMode) {
      let logOffset = await fileSize(logFile)
      let lastAutoRotateAt = 0
      const watcher = setInterval(async () => {
        const chunk = await readFileFromOffset(logFile, logOffset)
        logOffset = chunk.nextOffset
        if (!chunk.text || !isFreeLimitText(chunk.text)) return
        if (Date.now() - lastAutoRotateAt < 15_000) return
        lastAutoRotateAt = Date.now()
        input.log.warn(`detected free usage limit in opencode log; rotating egress for ${targetModel}...`)
        const rotated = await rotateEgress()
        if (rotated.ok) {
          input.log.ok(`egress rotated${rotated.ip ? ` (${rotated.ip})` : ""}; retry your prompt in opencode`)
        } else {
          input.log.warn("egress rotation did not succeed; run `focuscode reset` or try again shortly")
        }
      }, 2_000)
      watcher.unref?.()

      try {
        if (abortController.signal.aborted) return 130
        const code = await new Promise<number>((resolve) => {
          const child = spawn(binary, launchArgs, {
            cwd: input.cwd,
            env: buildOpencodeEnv(proxyUrl),
            stdio: "inherit",
          })
          let killTimer: ReturnType<typeof setTimeout> | undefined
          const terminateChild = () => {
            try {
              child.kill("SIGTERM")
            } catch {}
            killTimer = setTimeout(() => {
              try {
                child.kill("SIGKILL")
              } catch {}
            }, 3_000)
            killTimer.unref?.()
          }
          abortController.signal.addEventListener("abort", terminateChild, { once: true })
          const finish = (exitCode: number) => {
            if (killTimer) clearTimeout(killTimer)
            abortController.signal.removeEventListener("abort", terminateChild)
            resolve(exitCode)
          }
          child.on("error", () => finish(127))
          child.on("close", (exitCode) => finish(abortController.signal.aborted ? 130 : (exitCode ?? 1)))
        })
        return code
      } finally {
        clearInterval(watcher)
      }
    }

    // Autonomous `opencode run` wrapper loop: detects free-limit errors and relaunches with --session / --continue.
    let currentArgs = launchArgs
    let rotationsUsed = 0
    let capturedSessionId: string | null = null
    let hadAnyProgress = false

    while (true) {
      if (abortController.signal.aborted) return 130
      let logOffset = await fileSize(logFile)
      let combinedOut = ""
      let sawLimit = false
      let sawAssistantText = false

      const code = await new Promise<number>((resolve) => {
        const child = spawn(binary, currentArgs, {
          cwd: input.cwd,
          env: buildOpencodeEnv(proxyUrl),
          stdio: ["inherit", "pipe", "pipe"],
        })

        let killTimer: ReturnType<typeof setTimeout> | undefined
        const terminateChild = () => {
          try {
            child.kill("SIGTERM")
          } catch {}
          killTimer = setTimeout(() => {
            try {
              child.kill("SIGKILL")
            } catch {}
          }, 3_000)
          killTimer.unref?.()
        }
        abortController.signal.addEventListener("abort", terminateChild, { once: true })

        const inspectChunk = (chunk: Buffer, targetStream: NodeJS.WriteStream) => {
          targetStream.write(chunk)
          const text = chunk.toString("utf8")
          combinedOut += text
          if (combinedOut.length > 131_072) combinedOut = combinedOut.slice(-65_536)
          const foundSession = extractSessionId(combinedOut)
          if (foundSession) capturedSessionId = foundSession
          if (isFreeLimitText(combinedOut)) sawLimit = true
          if (combinedOut.includes('"type":"text"') || combinedOut.includes('"type":"tool_use"')) {
            sawAssistantText = true
          }
        }

        const finish = (exitCode: number) => {
          if (killTimer) clearTimeout(killTimer)
          abortController.signal.removeEventListener("abort", terminateChild)
          resolve(exitCode)
        }

        child.stdout?.on("data", (chunk: Buffer) => inspectChunk(chunk, process.stdout))
        child.stderr?.on("data", (chunk: Buffer) => inspectChunk(chunk, process.stderr))
        child.on("error", () => finish(127))
        child.on("close", (exitCode) => finish(abortController.signal.aborted ? 130 : (exitCode ?? 1)))
      })

      if (abortController.signal.aborted) return 130

      const logDelta = await readFileFromOffset(logFile, logOffset)
      if (logDelta.text) {
        const foundSession = extractSessionId(logDelta.text)
        if (foundSession) capturedSessionId = foundSession
        if (isFreeLimitText(logDelta.text)) sawLimit = true
      }
      if (sawAssistantText) hadAnyProgress = true

      if (!sawLimit && code === 0) {
        return 0
      }

      if (!sawLimit) {
        return code || 1
      }

      if (!input.config.autoReset) {
        return 3
      }

      if (rotationsUsed >= maxRotations && !continuous) {
        input.log.error(`free usage limit reached for ${targetModel} after ${rotationsUsed} rotations`)
        return 3
      }

      rotationsUsed++
      input.log.warn(`opencode hit free usage limit on ${targetModel}; rotating egress (${rotationsUsed}/${maxRotations})...`)
      let rotated = await rotateEgress()
      while (!rotated.ok && continuous && !abortController.signal.aborted) {
        input.log.warn(`all egress engines busy/exhausted for ${targetModel}; waiting 20s before retrying...`)
        await sleepWithAbort(20_000, abortController.signal).catch(() => undefined)
        if (abortController.signal.aborted) return 130
        rotated = await rotateEgress()
      }

      if (!rotated.ok) {
        input.log.error(`egress rotation failed for ${targetModel}; cannot continue autonomously`)
        return 3
      }

      input.log.ok(
        `rotated egress${rotated.ip ? ` to ${rotated.ip}` : ""}; resuming opencode (${capturedSessionId ?? "--continue"})`,
      )
      currentArgs = buildContinueArgs(currentArgs, capturedSessionId, hadAnyProgress)
    }
  } finally {
    process.off("SIGINT", onSig)
    process.off("SIGTERM", onSig)
    if (embeddedProxy) await embeddedProxy.stop().catch(() => undefined)
  }
}

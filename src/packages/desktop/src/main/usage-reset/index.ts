export * as UsageReset from "./index"

import { execFile, spawn } from "node:child_process"
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import type { UsageResetResult } from "@opencode/app/desktop"
import { app } from "electron"
import { Option, Schema } from "effect"
import { UsageResetStarted } from "../../shared/ipc-rpc/events"
import { emitIpcEvent } from "../ipc-events"
import { getMainWindows } from "../windows"
import { consoleScript, type RestartCommand } from "./console-script"

const locate = promisify(execFile)


const Registration = Schema.fromJsonString(Schema.Struct({ managed: Schema.optionalKey(Schema.Boolean) }))

const Settings = Schema.fromJsonString(
  Schema.Struct({
    settings: Schema.Struct({
      operation_mode: Schema.optionalKey(Schema.String),
      proxy_port: Schema.optionalKey(Schema.Number),
    }),
  }),
)


const installed: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  win32: ["C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe"],
  darwin: [
    "/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli",
    "/usr/local/bin/warp-cli",
    "/opt/homebrew/bin/warp-cli",
  ],
  linux: ["/usr/bin/warp-cli", "/usr/local/bin/warp-cli"],
}


export async function resetUsage(options: { automatic?: boolean } = {}): Promise<UsageResetResult> {
  const cli = await resolveCli()

  if (process.platform !== "win32") {
    if (!cli) return { status: "missing" }
    if (await isManaged(cli)) return { status: "failed", reason: "managed" }
    return resetInPlace(cli)
  }

  // Windows never blocks on a missing install: the reset window downloads and registers Cloudflare WARP itself.
  if (cli && (await isManaged(cli))) return { status: "failed", reason: "managed" }

  try {
    openConsole(
      cli,
      probeCli(),
      await restartCommand(),
      cli ? await proxyPort(cli) : undefined,
      options.automatic === true,
      !cli,
    )
  } catch (error) {
    return {
      status: "failed",
      reason: "command",
      detail: error instanceof Error ? error.message : String(error),
    }
  }

  // Windows learn a reset is running only after the relaunch, so an unattended run must not read
  // as a dead prompt: emit before the app quits, while every window is still listening.
  const automatic = options.automatic === true

  getMainWindows().forEach((win) => emitIpcEvent(win.webContents, new UsageResetStarted({ automatic })))

  return { status: "started" }
}

async function resetInPlace(cli: string): Promise<UsageResetResult> {

  await run(cli, ["connect"], 30_000).catch(() => undefined)

  const previous = await egressAddress()


  await run(cli, ["disconnect"], 30_000).catch(() => undefined)

  try {
    await run(cli, ["registration", "new"], 60_000)
    await run(cli, ["connect"], 30_000)
  } catch (error) {
    return {
      status: "failed",
      reason: "command",
      detail: error instanceof Error ? error.message : String(error),
    }
  }

  const ip = await waitForAddress(previous)

  if (!ip) return { status: "failed", reason: "verify" }

  return previous ? { status: "done", ip, previous } : { status: "done", ip }
}


async function proxyPort(cli: string) {
  try {
    const decoded = Schema.decodeUnknownOption(Settings)(await run(cli, ["settings"], 15_000, true))

    if (Option.isSome(decoded) && decoded.value.settings.operation_mode === "proxy")
      return decoded.value.settings.proxy_port ?? 40000

    if (Option.isSome(decoded)) return undefined
  } catch {
  
  
  }

  return 40000
}

function openConsole(
  cli: string | undefined,
  probe: string | undefined,
  restart: RestartCommand,
  port: number | undefined,
  automatic: boolean,
  needsInstall: boolean,
) {
  const script = join(tmpdir(), `focuscode-usage-reset-${process.pid}.ps1`)

  
  writeFileSync(
    script,
    `\uFEFF${consoleScript({ cli, probe, restart, port, automatic, needsInstall, pid: process.pid })}`,
    "utf8",
  )

  const argv = [
    "-NoLogo",
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    ...(automatic ? ["-WindowStyle", "Hidden"] : []),
    "-File",
    script,
  ]

  // Both shapes go through the cmd start relay. Spawning powershell.exe directly with
  // `detached: true` gives it DETACHED_PROCESS and no console, and the console host then exits
  // with code 0 without running a single line of the script: FocusCode quit and never came back.
  // `start` gives the reset its own console, and the automatic shape hides that console.
  spawn("cmd.exe", ["/c", "start", "", "powershell.exe", ...argv], {
    cwd: process.cwd(),
    detached: true,
    stdio: "ignore",
    windowsHide: automatic,
  }).unref()
}

// The verifier is the same executable the app runs, staged under userData by DesktopCli. The newest
// stage wins; a development build without a staged CLI returns undefined and keeps the old behaviour.
function probeCli() {
  const root = join(app.getPath("userData"), "cli")

  if (!existsSync(root)) return undefined

  const staged = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const binary = join(root, entry.name, "opencode-cli.exe")
      return existsSync(binary) ? [{ binary, mtime: statSync(binary).mtimeMs }] : []
    })
    .sort((a, b) => b.mtime - a.mtime)

  return staged[0]?.binary
}


async function restartCommand(): Promise<RestartCommand> {
  if (app.isPackaged) {
    return { executable: process.execPath, args: process.argv.slice(1), directory: dirname(process.execPath) }
  }


  return {
    executable: await resolveBun(),
    args: ["run", "dev:desktop"],
    directory: resolve(app.getAppPath(), "../.."),
  }
}

async function resolveBun() {
  try {
    const { stdout } = await locate("where", ["bun"], { timeout: 10_000, windowsHide: true })

    return (
      stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) ?? "bun.exe"
    )
  } catch {
    return "bun.exe"
  }
}

async function resolveCli() {
  const override = process.env.WARP_CLI

  if (override && existsSync(override)) return override

  const known = installed[process.platform]?.find((path) => existsSync(path))

  if (known) return known

  try {
    const { stdout } = await locate(process.platform === "win32" ? "where" : "which", ["warp-cli"], {
      timeout: 10_000,
      windowsHide: true,
    })

    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean)
  } catch {
    return undefined
  }
}

async function isManaged(cli: string) {
  try {
    const decoded = Schema.decodeUnknownOption(Registration)(await run(cli, ["registration", "show"], 15_000, true))

    return Option.isSome(decoded) && decoded.value.managed === true
  } catch {
  
    return false
  }
}

async function waitForAddress(previous: string | undefined) {
  const deadline = Date.now() + 25_000
  let last: string | undefined

  while (Date.now() < deadline) {
    last = await egressAddress()

    if (last && last !== previous) return last

    await pause(500)
  }

  return last
}

async function egressAddress() {
  try {
    const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace", { signal: AbortSignal.timeout(8_000) })

    if (!response.ok) return undefined

    return /^ip=(.+)$/m.exec(await response.text())?.[1]?.trim()
  } catch {
    return undefined
  }
}

function run(executable: string, args: string[], timeout: number, json = false) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, ["--accept-tos", "--no-ansi", ...(json ? ["-j"] : []), ...args], {
      windowsHide: true,
     
      stdio: ["ignore", "pipe", "pipe"],
    })

    const output: string[] = []
    const errors: string[] = []
    const timer = setTimeout(() => child.kill(), timeout)

    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => output.push(chunk))
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => errors.push(chunk))

    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("close", (code, signal) => {
      clearTimeout(timer)

      if (code === 0) return resolve(output.join(""))

      reject(new Error(errors.join("").trim() || output.join("").trim() || String(signal ?? code)))
    })
  })
}

function pause(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

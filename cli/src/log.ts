import { appendFile, mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { logPath } from "./paths"

export type Logger = {
  step(message: string): void
  ok(message: string): void
  warn(message: string): void
  error(message: string): void
  info(message: string): void
  debug(message: string): void
}

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb"

const paint = (code: string, text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text)

export const color = {
  cyan: (text: string) => paint("36", text),
  green: (text: string) => paint("32", text),
  yellow: (text: string) => paint("33", text),
  red: (text: string) => paint("31", text),
  dim: (text: string) => paint("2", text),
  bold: (text: string) => paint("1", text),
}

let logFileReady: Promise<void> | undefined

async function writeLog(level: string, message: string): Promise<void> {
  try {
    const path = logPath()
    logFileReady ??= mkdir(dirname(path), { recursive: true }).then(() => undefined)
    await logFileReady
    const line = `${new Date().toISOString()} ${level.padEnd(5)} ${message}\n`
    await appendFile(path, line, "utf8")
  } catch {
    // Logging must never break the command.
  }
}

export type LoggerOptions = {
  quiet?: boolean
  json?: boolean
  debug?: boolean
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const emit = (level: string, message: string, output: (text: string) => void) => {
    void writeLog(level, message)
    if (!options.quiet && !options.json) output(message)
  }
  return {
    step: (message) => emit("STEP", `  ${color.dim(">")} ${message}`, (text) => console.error(text)),
    ok: (message) => emit("OK", `  ${color.green("+")} ${message}`, (text) => console.error(text)),
    warn: (message) => emit("WARN", `  ${color.yellow("!")} ${message}`, (text) => console.error(text)),
    error: (message) => emit("ERROR", `  ${color.red("x")} ${message}`, (text) => console.error(text)),
    info: (message) => emit("INFO", message, (text) => console.log(text)),
    debug: (message) => {
      if (options.debug) emit("DEBUG", color.dim(message), (text) => console.error(text))
    },
  }
}

export const silentLogger: Logger = {
  step: () => {},
  ok: () => {},
  warn: () => {},
  error: () => {},
  info: () => {},
  debug: () => {},
}

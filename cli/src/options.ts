export type FlagValue = string | boolean
export type Flags = Record<string, FlagValue | undefined>

export class UsageError extends Error {}

const BOOLEAN = new Set([
  "help",
  "version",
  "json",
  "quiet",
  "debug",
  "yolo",
  "reset",
  "no-reset",
  "direct",
  "continue",
  "probe",
  "all",
  "warp-only",
  "tor-only",
  "offline",
  "critic",
  "critic-repair",
  "tool-use",
  "compare-raw",
])

const VALUED = new Set([
  "model",
  "models",
  "proxy",
  "cwd",
  "session",
  "max-steps",
  "port",
  "host",
  "key",
  "attempts",
  "warp-attempts",
  "tor-attempts",
  "prompt",
  "runs",
  "concurrency",
  "timeout",
])

const ALIASES: Record<string, string> = {
  h: "help",
  v: "version",
  m: "model",
  s: "session",
  C: "cwd",
  c: "continue",
  y: "yolo",
  p: "port",
  q: "quiet",
}

export type Parsed = {
  flags: Flags
  positionals: string[]
}

export function parseArgs(argv: string[]): Parsed {
  const flags: Flags = {}
  const positionals: string[] = []
  let index = 0
  let literal = false

  while (index < argv.length) {
    const arg = argv[index++]
    if (literal) {
      positionals.push(arg)
      continue
    }
    if (arg === "--") {
      literal = true
      continue
    }
    if (arg === "-") {
      positionals.push(arg)
      continue
    }
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=")
      const rawName = equals === -1 ? arg.slice(2) : arg.slice(2, equals)
      const name = rawName.replace(/_/g, "-")
      if (BOOLEAN.has(name)) {
        if (equals !== -1) {
          const value = arg.slice(equals + 1).trim().toLowerCase()
          if (value === "true" || value === "1") flags[name] = true
          else if (value === "false" || value === "0") flags[name] = false
          else throw new UsageError(`--${name} takes a boolean value (true or false)`)
        } else flags[name] = true
        continue
      }
      if (VALUED.has(name)) {
        const value = equals === -1 ? argv[index++] : arg.slice(equals + 1)
        if (value === undefined) throw new UsageError(`--${name} needs a value`)
        flags[name] = value
        continue
      }
      throw new UsageError(`unknown option --${name}`)
    }
    if (arg.startsWith("-") && arg.length > 1) {
      const key = arg.slice(1)
      const name = ALIASES[key]
      if (!name) throw new UsageError(`unknown option -${key}`)
      if (BOOLEAN.has(name)) {
        flags[name] = true
        continue
      }
      const value = argv[index++]
      if (value === undefined) throw new UsageError(`-${key} needs a value`)
      flags[name] = value
      continue
    }
    positionals.push(arg)
  }

  return { flags, positionals }
}

export function stringFlag(flags: Flags, name: string): string | undefined {
  const value = flags[name]
  return typeof value === "string" ? value : undefined
}

export function boolFlag(flags: Flags, name: string): boolean {
  return flags[name] === true
}

export function optionalBoolFlag(flags: Flags, name: string): boolean | undefined {
  const value = flags[name]
  return typeof value === "boolean" ? value : undefined
}

export function intFlag(flags: Flags, name: string): number | undefined {
  const raw = stringFlag(flags, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new UsageError(`--${name} needs a positive integer`)
  return value
}

export function intRangeFlag(flags: Flags, name: string, min: number, max: number): number | undefined {
  const raw = stringFlag(flags, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new UsageError(`--${name} needs an integer between ${min} and ${max}`)
  }
  return value
}

import type { Config } from "../config"
import { ConfigError, DEFAULTS, getKey, saveConfig, setKey } from "../config"
import { maskSecret, redactProxy } from "../client"
import { configPath, displayPath } from "../paths"
import type { Logger } from "../log"

const UNSAFE_SEGMENTS = new Set(["__proto__", "constructor", "prototype"])

function isValidKeyPath(key: string): boolean {
  return key.length > 0 && key.split(".").every((part) => part.length > 0 && !UNSAFE_SEGMENTS.has(part))
}

function redactConfigForDisplay(config: Config): Config {
  const apiKey =
    config.apiKey && config.apiKey.trim().toLowerCase() !== "public"
      ? maskSecret(config.apiKey)
      : config.apiKey
  return {
    ...config,
    proxy: redactProxy(config.proxy),
    apiKey,
    gateway: {
      ...config.gateway,
      key: config.gateway.key ? maskSecret(config.gateway.key) : null,
    },
  }
}

export async function commandConfig(input: {
  config: Config
  positionals: string[]
  log: Logger
  json: boolean
}): Promise<number> {
  const [action = "list", ...rest] = input.positionals

  if (action === "path") {
    console.log(configPath())
    return 0
  }

  if (action === "list" || action === "show") {
    console.log(JSON.stringify(redactConfigForDisplay(input.config), null, 2))
    return 0
  }

  if (action === "get") {
    if (!rest[0]) {
      input.log.error("usage: focuscode config get <key>")
      return 1
    }
    if (!isValidKeyPath(rest[0])) {
      input.log.error(`unknown config path: ${rest[0]}`)
      return 1
    }
    const value = getKey(redactConfigForDisplay(input.config), rest[0])
    if (value === undefined) {
      input.log.error(`no config value at ${rest[0]}`)
      return 1
    }
    console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2))
    return 0
  }

  if (action === "set") {
    if (!rest[0] || rest[1] === undefined) {
      input.log.error("usage: focuscode config set <key> <value>")
      return 1
    }
    if (!isValidKeyPath(rest[0])) {
      input.log.error(`unknown config path: ${rest[0]}`)
      return 1
    }
    const rawValue = rest.slice(1).join(" ")
    if (rest[0] === "engine" && !["opencode", "http"].includes(rawValue.trim())) {
      input.log.error("engine must be \"opencode\" or \"http\"")
      return 1
    }
    try {
      setKey(input.config, rest[0], rawValue)
      const path = await saveConfig(input.config)
      input.log.ok(`updated ${rest[0]} in ${displayPath(path)}`)
      return 0
    } catch (error) {
      if (error instanceof ConfigError || error instanceof Error) {
        input.log.error(error.message)
        return 1
      }
      throw error
    }
  }

  if (action === "reset") {
    try {
      const path = await saveConfig(structuredClone(DEFAULTS))
      input.log.ok(`restored defaults in ${displayPath(path)}`)
      return 0
    } catch (error) {
      if (error instanceof ConfigError || error instanceof Error) {
        input.log.error(error.message)
        return 1
      }
      throw error
    }
  }

  input.log.error(`unknown config action "${action}" (list, get, set, path, reset)`)
  return 1
}

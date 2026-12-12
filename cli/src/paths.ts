import { homedir } from "node:os"
import { join } from "node:path"
import { mkdir } from "node:fs/promises"

export function configDir(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "focuscode")
}

export function stateDir(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "focuscode")
}

export function dataDir(): string {
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "focuscode")
}

export function configPath(): string {
  return join(configDir(), "config.json")
}

export function statePath(): string {
  return join(stateDir(), "state.json")
}

export function sessionsDir(): string {
  return join(dataDir(), "sessions")
}

export function logPath(): string {
  return join(stateDir(), "focuscode.log")
}

export function torDataDir(): string {
  return join(stateDir(), "tor")
}

export async function ensureDirs(): Promise<void> {
  await Promise.all([
    mkdir(configDir(), { recursive: true }),
    mkdir(stateDir(), { recursive: true }),
    mkdir(dataDir(), { recursive: true }),
    mkdir(sessionsDir(), { recursive: true }),
  ])
}

/** Home-relative display form, used by status output. */
export function displayPath(path: string): string {
  const home = homedir()
  return path.startsWith(home + "/") ? "~" + path.slice(home.length) : path
}

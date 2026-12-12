import type { Config } from "./config"
import type { Logger } from "./log"
import type { State } from "./state"
import { saveState } from "./state"
import { resetNow } from "./egress/service"
import type { RotateOutcome } from "./egress/reset"

export type Runtime = {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  /** Persist state after an external mutation. */
  save(): Promise<void>
  setProxy(proxy: string | null): void
  /** Rotate the egress and update `proxy` when it succeeds. */
  reset(options?: {
    warpOnly?: boolean
    torOnly?: boolean
    attempts?: { warp?: number; tor?: number }
    signal?: AbortSignal
  }): Promise<RotateOutcome>
}

export async function createRuntime(input: {
  config: Config
  state: State
  proxy: string | null
  log: Logger
}): Promise<Runtime> {
  const runtime: Runtime = {
    config: input.config,
    state: input.state,
    proxy: input.proxy,
    log: input.log,
    async save() {
      await saveState(runtime.state)
    },
    setProxy(proxy) {
      runtime.proxy = proxy
      runtime.state.proxy = proxy
    },
    async reset(options = {}) {
      const outcome = await resetNow({
        config: runtime.config,
        state: runtime.state,
        proxy: runtime.proxy,
        log: runtime.log,
        warpOnly: options.warpOnly,
        torOnly: options.torOnly,
        attempts: options.attempts,
        signal: options.signal,
      })
      if (outcome.ok) runtime.proxy = outcome.proxy
      return outcome
    },
  }
  return runtime
}

export function defaultModel(config: Config): string {
  if (config.model) return config.model
  return config.models[0] ?? "deepseek-v4.1-flash-free"
}

export function nextModel(config: Config, current: string): string | null {
  const index = config.models.indexOf(current)
  if (index === -1) return config.models[0] ?? null
  return config.models[index + 1] ?? null
}

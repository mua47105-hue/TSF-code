import type { Config } from "../config"
import type { Logger } from "../log"
import type { State } from "../state"
import { createRuntime } from "../runtime"
import { startGateway } from "../gateway"

export async function commandGateway(input: {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  host: string
  port: number
  key: string | null
}): Promise<number> {
  const runtime = await createRuntime({
    config: input.config,
    state: input.state,
    proxy: input.proxy,
    log: input.log,
  })

  const gateway = startGateway({ runtime, host: input.host, port: input.port, key: input.key })
  input.log.info(`serving free models on http://${input.host}:${gateway.port}/v1 (Ctrl+C to stop)`)

  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop)
      process.off("SIGTERM", stop)
      void gateway.stop().catch(() => {}).finally(resolve)
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
  })
  return 0
}

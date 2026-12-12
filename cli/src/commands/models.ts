import { redactProxy } from "../client"
import type { Config } from "../config"
import type { Logger } from "../log"
import type { State } from "../state"
import { chatModels, fetchCatalog, probeModel, type ProbeResult } from "../upstream"
import { DEFAULT_PROBE_TIMEOUT_MS, engineEnabled, findEngine, probeEngineModel } from "../engine/opencode"

export type ModelsInput = {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
  all: boolean
  probe: boolean
  signal?: AbortSignal
}

const ENGINE_PROBE_CONCURRENCY = 3

export async function commandModels(input: ModelsInput): Promise<number> {
  const catalog = await fetchCatalog({ config: input.config, proxy: input.proxy, signal: input.signal })
  if (catalog.source === "fallback")
    input.log.warn(`catalog unavailable (${catalog.error ?? "unknown"}); showing built-in model list`)

  const models = input.all
    ? catalog.models.filter((model) => model.free)
    : chatModels(catalog)

  if (models.length === 0) {
    input.log.error("the catalog returned no free models")
    return 1
  }

  const safeProxy = redactProxy(input.proxy)
  let probes: ProbeResult[] = []
  if (input.probe) {
    input.log.step(`probing ${models.length} model(s) through ${safeProxy ?? "direct"}...`)
    if (engineEnabled(input.config)) {
      // Each probe runs with an isolated temporary XDG_DATA_HOME so small concurrency avoids SQLite locks.
      if (findEngine(input.config)) {
        probes = await mapLimit(models, ENGINE_PROBE_CONCURRENCY, (model) =>
          probeEngineModel(input.config, model.id, input.proxy, process.cwd(), {
            timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
            isolatedXdg: true,
            signal: input.signal,
          }),
        )
      } else {
        probes = models.map((model) => ({
          state: "error" as const,
          status: 0,
          model: model.id,
          retryAfter: null,
          body: "the opencode client is not installed",
          at: Date.now(),
        }))
      }
    } else {
      probes = await mapLimit(models, 4, (model) =>
        probeModel(model.id, { config: input.config, proxy: input.proxy, signal: input.signal }),
      )
    }
  }

  if (input.json) {
    console.log(
      JSON.stringify(
        {
          source: catalog.source,
          proxy: safeProxy,
          models: models.map((model, index) => ({
            id: model.id,
            name: model.name,
            type: model.type,
            free: model.free,
            tools: model.tools,
            reasoning: model.reasoning,
            context: model.context,
            output: model.output,
            releaseDate: model.releaseDate,
            probe: probes[index] ?? undefined,
          })),
        },
        null,
        2,
      ),
    )
    return 0
  }

  const rows = models.map((model, index) => {
    const probe = probes[index]
    return [
      model.id,
      truncate(model.name, 30),
      model.tools ? "yes" : "no",
      model.context ? `${Math.round(model.context / 1000)}k` : "-",
      probe ? probeLabel(probe) : "",
    ]
  })
  const header = ["MODEL", "NAME", "TOOLS", "CTX", input.probe ? "QUOTA" : ""]
  printTable(header, rows)
  const probeSummary = input.probe
    ? ` · ${probes.filter((p) => p.state === "ok").length}/${probes.length} ok`
    : ""
  input.log.info(`\n${models.length} free ${input.all ? "" : "chat "}model(s) · catalog ${catalog.source}${probeSummary}`)
  return 0
}

function probeLabel(probe: ProbeResult): string {
  switch (probe.state) {
    case "ok":
      return "ok"
    case "exhausted":
      return "limit"
    case "offline":
      return "offline"
    case "region":
      return "region"
    case "auth":
      return "auth"
    case "rate":
      return "rate"
    case "unreachable":
      return "down"
    default:
      return probe.state
  }
}

function truncate(value: string, width: number): string {
  return value.length > width ? value.slice(0, width - 1) + "…" : value
}

export function printTable(header: string[], rows: string[][]): void {
  const widths = header.map((cell, index) => Math.max(cell.length, ...rows.map((row) => (row[index] ?? "").length)))
  const format = (row: string[]) =>
    row
      .map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index] + 2)))
      .join("")
      .trimEnd()
  console.log(format(header))
  console.log(widths.map((width) => "─".repeat(width)).join("  "))
  for (const row of rows) console.log(format(row))
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = index++
      if (current >= items.length) return
      results[current] = await fn(items[current], current)
    }
  })
  await Promise.all(workers)
  return results
}

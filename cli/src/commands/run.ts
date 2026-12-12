import { createInterface } from "node:readline/promises"
import { stdin, stdout } from "node:process"
import { resolve } from "node:path"
import type { Config } from "../config"
import type { Logger } from "../log"
import { color } from "../log"
import type { State } from "../state"
import { formatWindow } from "../state"
import { createRuntime, nextModel, type Runtime } from "../runtime"
import { CancelledError, FreeLimitError, ResetError, UpstreamError } from "../errors"
import { runAgent } from "../agent/loop"
import { latestSession, loadSession, newSession, saveSession, titleFrom, type Session } from "../agent/session"
import { Ui, spinner, type Renderer } from "../ui"
import type { ToolResult } from "../agent/tools"
import { chatModels, fetchCatalog } from "../upstream"
import { VERSION } from "../version"
import { configureClientIdentity, redactProxy } from "../client"
import { engineEnabled, findEngine, runEngine, type EngineResult } from "../engine/opencode"
import { formatCriticSummary, runCritic, type CriticReport, type CriticToolTrace } from "./critic"

export type RunInput = {
  config: Config
  state: State
  proxy: string | null
  log: Logger
  json: boolean
  quiet: boolean
  yolo: boolean
  cwd: string
  model?: string
  sessionId?: string
  continueSession: boolean
  maxSteps: number
  attempts?: { warp?: number; tor?: number }
  critic?: boolean
  criticRepair?: boolean
  timeoutMs?: number
  prompt: string[]
}

type Prepared = {
  ui: Ui
  runtime: Runtime
  session: Session
  model: string
  explicitModel: boolean
  yolo: boolean
}

const DEFAULT_TURN_TIMEOUT_MS = 10 * 60_000

function stripProvider(model: string): string {
  return model.startsWith("opencode/") ? model.slice("opencode/".length) : model
}

async function prepare(input: RunInput, interactive: boolean): Promise<Prepared> {
  const cwd = resolve(input.cwd)
  const explicitModel = input.model ? stripProvider(input.model) : null
  const fallbackModel = stripProvider(input.config.model ?? input.config.models[0] ?? "deepseek-v4.1-flash-free")
  let session: Session | null = null
  if (input.sessionId) {
    session = await loadSession(input.sessionId)
    if (!session) {
      session = newSession(cwd, explicitModel ?? fallbackModel)
      session.id = input.sessionId
      await saveSession(session)
    }
  } else if (input.continueSession) {
    session = await latestSession(cwd)
  }
  session ??= newSession(cwd, explicitModel ?? fallbackModel)
  session.cwd = cwd
  if (explicitModel) {
    session.model = explicitModel
  } else {
    session.model = session.model ? stripProvider(session.model) : fallbackModel
  }
  const resolvedModel = session.model
  configureClientIdentity({ session: session.id })

  const runtime = await createRuntime({ config: input.config, state: input.state, proxy: input.proxy, log: input.log })
  const ui = new Ui({ interactive })
  return { ui, runtime, session, model: resolvedModel, explicitModel: Boolean(explicitModel), yolo: input.yolo }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString("utf8").trim()
}

type Turn = {
  runtime: Runtime
  session: Session
  prompt: string
  model: string
  explicitModel?: boolean
  yolo: boolean
  renderer: Renderer
  signal?: AbortSignal
  timeoutMs?: number
  attempts?: { warp?: number; tor?: number }
  onModelChange?: (model: string) => void
}

/**
 * One agent turn through the installed client. The client owns the tool loop and the
 * transport the free gateway accepts; we own egress rotation, sessions, and rendering.
 */
async function engineTurn(input: Turn): Promise<EngineResult> {
  let model = input.model
  const triedModels = new Set<string>([model])
  let modelSwitches = 0
  let resets = 0

  while (true) {
    try {
      const result = await runEngine({
        config: input.runtime.config,
        cwd: input.session.cwd,
        prompt: input.prompt,
        model,
        sessionId: input.session.engineId ?? null,
        agent: input.runtime.config.agent ?? undefined,
        auto: input.yolo,
        proxy: input.runtime.proxy,
        signal: input.signal,
        timeoutMs: input.timeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
        hooks: {
          onText: (delta) => input.renderer.text(delta),
          onReasoning: (delta) => input.renderer.reasoning(delta),
          onTool: (tool) => {
            input.renderer.toolStart(tool.name, tool.input)
            input.renderer.toolEnd(tool.name, { content: tool.output || "(no output)", isError: tool.error })
          },
        },
      })
      input.renderer.endTurn()
      if (result.sessionId) input.session.engineId = result.sessionId
      input.session.messages.push({ role: "user", content: input.prompt })
      if (result.text.trim()) input.session.messages.push({ role: "assistant", content: result.text })
      input.session.title = input.session.title === "untitled" ? titleFrom(input.prompt) : input.session.title
      input.session.model = model
      return result
    } catch (error) {
      if (
        !input.explicitModel &&
        error instanceof UpstreamError &&
        modelSwitches < 2 &&
        (error.message.includes("Model unavailable") || error.message.includes("provider.no-route"))
      ) {
        let next = nextModel(input.runtime.config, model)
        while (next && triedModels.has(next)) {
          next = nextModel(input.runtime.config, next)
          if (next === model) break
        }
        if (next && !triedModels.has(next)) {
          triedModels.add(next)
          modelSwitches++
          input.renderer.notice(`model ${model} is unavailable; switching to ${next}`)
          model = next
          input.onModelChange?.(model)
          continue
        }
      }
      if (!(error instanceof FreeLimitError) || !input.runtime.config.autoReset || resets >= 2) throw error
      resets++
      input.renderer.notice("free usage is spent on this egress; rotating the address...")
      const outcome = await input.runtime.reset({ attempts: input.attempts, signal: input.signal })
      if (!outcome.ok) {
        input.renderer.notice(`rotation failed${outcome.probe ? `: free usage is still ${outcome.probe.state}` : ""}`)
      } else {
        input.renderer.notice(`rotated to ${outcome.ip ?? "a new address"}; retrying`)
      }
    }
  }
}

function replaceLastAssistant(session: Session, text: string): void {
  for (let i = session.messages.length - 1; i >= 0; i--) {
    const message = session.messages[i]
    if (message.role === "user") break
    if (message.role === "assistant") {
      session.messages[i] = { ...message, content: text }
      return
    }
  }
  session.messages.push({ role: "assistant", content: text })
}

function captureTools(base: Renderer, traces: CriticToolTrace[]): Renderer {
  let active: { name: string; arguments: string } | null = null
  return {
    text: (delta) => base.text(delta),
    reasoning: (delta) => base.reasoning(delta),
    toolStart: (name, argumentsText) => {
      active = { name, arguments: argumentsText }
      base.toolStart(name, argumentsText)
    },
    toolEnd: (name, result) => {
      if (active) {
        traces.push({ name: active.name, arguments: active.arguments, result: result.content, error: result.isError })
        active = null
      }
      base.toolEnd(name, result)
    },
    notice: (message) => base.notice(message),
    error: (message) => base.error(message),
    endTurn: () => base.endTurn(),
  }
}

export async function commandRun(input: RunInput): Promise<number> {
  let prompt = input.prompt.join(" ").trim()
  if (!prompt) prompt = await readStdin()
  if (!prompt) {
    const message = "no prompt given. Try: focuscode run \"explain this repository\""
    if (input.json) console.log(JSON.stringify({ error: message, code: 1 }, null, 2))
    else input.log.error(message)
    return 1
  }
  if (engineEnabled(input.config) && !findEngine(input.config)) {
    const message = "the opencode client is required for free models and was not found"
    if (input.json) {
      console.log(
        JSON.stringify(
          {
            error: message,
            code: 1,
            hint: "install it (npm i -g @opencode/cli) or set `focuscode config set enginePath /path/to/opencode`",
          },
          null,
          2,
        ),
      )
    } else {
      input.log.error(`${message}.`)
      input.log.info("install it (npm i -g @opencode/cli) or set `focuscode config set enginePath /path/to/opencode`.")
      input.log.info("to call the gateway directly with an API key instead: focuscode config set engine http")
    }
    return 1
  }

  const prepared = await prepare(input, stdin.isTTY)
  const { ui, runtime, session } = prepared
  const collector = input.json ? new CollectingRenderer() : null
  const baseRenderer = collector ?? ui.renderer()
  const toolTraces: CriticToolTrace[] = []
  const renderer = input.critic ? captureTools(baseRenderer, toolTraces) : baseRenderer

  if (!input.quiet && !input.json)
    input.log.step(`${prepared.model} · ${session.cwd}${runtime.proxy ? ` · via ${redactProxy(runtime.proxy)}` : ""}`)

  if (!prepared.yolo && !input.json && !input.quiet) {
    if (engineEnabled(runtime.config)) {
      renderer.notice(
        "running without --yolo; opencode tool approvals are non-interactive in JSON mode (pass --yolo to auto-approve)",
      )
    } else if (!stdin.isTTY) {
      renderer.notice("non-interactive stdin without --yolo; write/shell tool approvals will be denied")
    }
  }

  const controller = new AbortController()
  const onSigint = () => controller.abort()
  process.once("SIGINT", onSigint)
  const stopSignal = () => process.off("SIGINT", onSigint)

  try {
    if (engineEnabled(runtime.config)) {
      const result = await engineTurn({
        runtime,
        session,
        prompt,
        model: prepared.model,
        explicitModel: prepared.explicitModel,
        yolo: prepared.yolo,
        renderer,
        signal: controller.signal,
        timeoutMs: input.timeoutMs,
        attempts: input.attempts,
        onModelChange: (next) => {
          prepared.model = next
        },
      })
      await saveSession(session)

      let finalText = result.text
      let criticReport: CriticReport | undefined
      if (input.critic) {
        if (!input.json && !input.quiet) renderer.notice("running self-critic verification...")
        const outcome = await runCritic({
          config: runtime.config,
          cwd: session.cwd,
          model: prepared.model,
          proxy: runtime.proxy,
          prompt,
          response: result.text,
          tools: result.tools.map((tool) => ({
            name: tool.name,
            arguments: tool.input,
            result: tool.output,
            error: tool.error,
          })),
          repair: Boolean(input.criticRepair),
          signal: controller.signal,
          timeoutMs: input.timeoutMs,
          onNotice: (message) => {
            if (!input.json && !input.quiet) renderer.notice(message)
          },
          reset: () => runtime.reset({ attempts: input.attempts, signal: controller.signal }),
          onProxyChange: (proxy) => runtime.setProxy(proxy),
        })
        finalText = outcome.finalText
        criticReport = outcome.report
        if (criticReport.repaired) {
          replaceLastAssistant(session, finalText)
          await saveSession(session)
          if (!input.json) {
            console.log("")
            console.log(color.dim("repaired response:"))
            console.log(finalText)
          }
        }
        if (!input.json && !input.quiet) {
          console.log("")
          for (const line of formatCriticSummary(criticReport)) console.log(line)
        }
      }

      if (collector) {
        console.log(
          JSON.stringify(
            {
              session: result.sessionId ?? session.id,
              model: prepared.model,
              engine: "opencode",
              text: finalText,
              tools: result.tools,
              usage: result.usage,
              ...(criticReport ? { critic: criticReport } : {}),
              state: {
                proxy: redactProxy(runtime.proxy),
                egress: runtime.state.egress,
                quota: runtime.state.quota,
              },
            },
            null,
            2,
          ),
        )
      }
      return 0
    }

    const result = await runAgent({
      config: runtime.config,
      session,
      userInput: prompt,
      model: prepared.model,
      proxy: runtime.proxy,
      yolo: prepared.yolo,
      maxSteps: input.maxSteps,
      signal: controller.signal,
      renderer,
      ui,
      log: input.log,
      reset: async () => {
        const outcome = await runtime.reset({ attempts: input.attempts, signal: controller.signal })
        return {
          ok: outcome.ok,
          proxy: outcome.proxy,
          detail: outcome.probe ? `free usage is still ${outcome.probe.state}` : "no probe result",
        }
      },
      onProxyChange: (proxy) => runtime.setProxy(proxy),
      onModelChange: (model) => {
        prepared.model = model
      },
    })

    if (controller.signal.aborted) throw new CancelledError()

    let finalText = result.text
    let criticReport: CriticReport | undefined
    if (input.critic) {
      if (!input.json && !input.quiet) renderer.notice("running self-critic verification...")
      const outcome = await runCritic({
        config: runtime.config,
        cwd: session.cwd,
        model: result.model,
        proxy: runtime.proxy,
        prompt,
        response: result.text,
        tools: toolTraces,
        repair: Boolean(input.criticRepair),
        signal: controller.signal,
        timeoutMs: input.timeoutMs,
        onNotice: (message) => {
          if (!input.json && !input.quiet) renderer.notice(message)
        },
        reset: () => runtime.reset({ attempts: input.attempts, signal: controller.signal }),
        onProxyChange: (proxy) => runtime.setProxy(proxy),
      })
      finalText = outcome.finalText
      criticReport = outcome.report
      if (criticReport.repaired) {
        replaceLastAssistant(result.session, finalText)
        await saveSession(result.session)
        if (!input.json) {
          console.log("")
          console.log(color.dim("repaired response:"))
          console.log(finalText)
        }
      }
      if (!input.json && !input.quiet) {
        console.log("")
        for (const line of formatCriticSummary(criticReport)) console.log(line)
      }
    }

    if (collector) {
      console.log(
        JSON.stringify(
          {
            session: result.session.id,
            model: result.model,
            text: finalText,
            resets: result.resets,
            messages: result.session.messages,
            ...(criticReport ? { critic: criticReport } : {}),
            state: {
              proxy: redactProxy(runtime.proxy),
              egress: runtime.state.egress,
              quota: runtime.state.quota,
            },
          },
          null,
          2,
        ),
      )
    }
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code =
      error instanceof ResetError || error instanceof FreeLimitError
        ? 3
        : error instanceof Error && error.name === "AbortError"
          ? 130
          : 1
    if (collector) {
      console.log(
        JSON.stringify(
          {
            error: message,
            code,
            session: session.id,
            model: prepared.model,
            engine: engineEnabled(runtime.config) ? "opencode" : "http",
            retryAfter: error instanceof FreeLimitError || error instanceof ResetError ? error.retryAfter : null,
          },
          null,
          2,
        ),
      )
    } else if (error instanceof Error && error.name === "AbortError") {
      renderer.notice("interrupted")
    } else {
      renderer.error(message)
    }
    if (code === 3) {
      if (error instanceof FreeLimitError || error instanceof ResetError) {
        if (error.retryAfter) input.log.info(`retry after about ${error.retryAfter}s`)
      }
      input.log.info("Run `focuscode reset` to rotate the egress address, or retry later.")
    }
    return code
  } finally {
    stopSignal()
    ui.close()
  }
}

export async function commandChat(input: RunInput): Promise<number> {
  if (engineEnabled(input.config) && !findEngine(input.config)) {
    input.log.error("the opencode client is required for free models and was not found.")
    input.log.info("install it (npm i -g @opencode/cli) or set `focuscode config set enginePath /path/to/opencode`.")
    return 1
  }
  const prepared = await prepare(input, true)
  const { ui, runtime, session } = prepared
  const rl = createInterface({ input: stdin, output: stdout, terminal: true })
  ui.attach(rl)

  let model = prepared.model
  let explicitModel = prepared.explicitModel
  let yolo = prepared.yolo
  let active: AbortController | null = null

  const banner = () => {
    const via = engineEnabled(runtime.config) ? "free tier via opencode" : "free-tier OpenCode"
    console.log(`${color.bold("focuscode")} ${VERSION} ${color.dim(`· ${via}`)}`)
    console.log(`${color.dim("model")}    ${model}`)
    console.log(`${color.dim("cwd")}      ${session.cwd}`)
    console.log(`${color.dim("session")}  ${session.id}`)
    if (engineEnabled(runtime.config) && !yolo) {
      console.log(`${color.dim("tools")}    non-interactive in JSON mode (use /yolo to auto-approve)`)
    }
    console.log(color.dim(`/help for commands · /exit to quit`))
    console.log("")
  }

  const reset = async () => {
    const stop = spinner("rotating the egress (WARP, then Tor)...")
    try {
      const outcome = await runtime.reset({ attempts: input.attempts })
      return {
        ok: outcome.ok,
        proxy: outcome.proxy,
        detail: outcome.probe ? `free usage is still ${outcome.probe.state}` : "no probe result",
      }
    } finally {
      stop()
    }
  }

  const turn = async (text: string) => {
    active = new AbortController()
    const toolTraces: CriticToolTrace[] = []
    const renderer = input.critic ? captureTools(ui.renderer(), toolTraces) : ui.renderer()
    try {
      if (engineEnabled(runtime.config)) {
        const result = await engineTurn({
          runtime,
          session,
          prompt: text,
          model,
          explicitModel,
          yolo,
          renderer,
          signal: active.signal,
          timeoutMs: input.timeoutMs,
          attempts: input.attempts,
          onModelChange: (next) => {
            model = next
          },
        })
        await saveSession(session)

        if (input.critic) {
          renderer.notice("running self-critic verification...")
          const outcome = await runCritic({
            config: runtime.config,
            cwd: session.cwd,
            model,
            proxy: runtime.proxy,
            prompt: text,
            response: result.text,
            tools: result.tools.map((tool) => ({
              name: tool.name,
              arguments: tool.input,
              result: tool.output,
              error: tool.error,
            })),
            repair: Boolean(input.criticRepair),
            signal: active.signal,
            timeoutMs: input.timeoutMs,
            onNotice: (message) => renderer.notice(message),
            reset: () => runtime.reset({ attempts: input.attempts, signal: active?.signal }),
            onProxyChange: (proxy) => runtime.setProxy(proxy),
          })
          if (outcome.report.repaired) {
            replaceLastAssistant(session, outcome.finalText)
            await saveSession(session)
            console.log("")
            console.log(color.dim("repaired response:"))
            console.log(outcome.finalText)
          }
          console.log("")
          for (const line of formatCriticSummary(outcome.report)) console.log(line)
        }
        return
      }
      const result = await runAgent({
        config: runtime.config,
        session,
        userInput: text,
        model,
        proxy: runtime.proxy,
        yolo,
        maxSteps: input.maxSteps,
        signal: active.signal,
        renderer,
        ui,
        log: input.log,
        reset,
        onProxyChange: (proxy) => runtime.setProxy(proxy),
        onModelChange: (next) => {
          model = next
        },
      })
      model = result.model
      session.model = model
      await saveSession(session)

      if (input.critic) {
        renderer.notice("running self-critic verification...")
        const outcome = await runCritic({
          config: runtime.config,
          cwd: session.cwd,
          model,
          proxy: runtime.proxy,
          prompt: text,
          response: result.text,
          tools: toolTraces,
          repair: Boolean(input.criticRepair),
          signal: active.signal,
          timeoutMs: input.timeoutMs,
          onNotice: (message) => renderer.notice(message),
          reset: () => runtime.reset({ attempts: input.attempts, signal: active?.signal }),
          onProxyChange: (proxy) => runtime.setProxy(proxy),
        })
        if (outcome.report.repaired) {
          replaceLastAssistant(session, outcome.finalText)
          await saveSession(session)
          console.log("")
          console.log(color.dim("repaired response:"))
          console.log(outcome.finalText)
        }
        console.log("")
        for (const line of formatCriticSummary(outcome.report)) console.log(line)
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        ui.renderer().notice("interrupted")
        return
      }
      if (error instanceof ResetError || error instanceof FreeLimitError) {
        ui.renderer().error(error.message)
        if (error.retryAfter) console.log(color.dim(`retry after about ${error.retryAfter}s`))
        return
      }
      ui.renderer().error(error instanceof Error ? error.message : String(error))
    } finally {
      active = null
    }
  }

  banner()

  const onSigint = () => {
    if (active) {
      active.abort()
      return
    }
    rl.close()
  }
  rl.on("SIGINT", onSigint)

  const initialPrompt = input.prompt.join(" ").trim()
  if (initialPrompt) {
    console.log(`${color.cyan("›")} ${initialPrompt}`)
    await turn(initialPrompt)
    console.log("")
  }

  while (true) {
    let line: string
    try {
      line = await rl.question(color.cyan("› "))
    } catch {
      break
    }
    let eof = false
    while (line.endsWith("\\")) {
      try {
        const more = await rl.question(color.dim("… "))
        line = line.slice(0, -1) + "\n" + more
      } catch {
        eof = true
        break
      }
    }
    if (eof) break
    const text = line.trim()
    if (!text) continue

    if (text.startsWith("/")) {
      const [command, ...rest] = text.slice(1).split(/\s+/)
      switch (command) {
        case "exit":
        case "quit":
          rl.close()
          break
        case "help":
          console.log(
            [
              "/model [id]   show or switch the model",
              "/models       list free chat models",
              "/reset        rotate the egress now",
              "/status       show proxy, quota, and session",
              "/new          start a new session",
              "/yolo         toggle auto-approval for tools",
              "/session      show the current session id",
              "/clear        clear the terminal",
              "/exit, /quit  quit",
            ].join("\n"),
          )
          continue
        case "model":
          if (rest[0]) {
            model = stripProvider(rest[0])
            explicitModel = true
            session.model = model
            await saveSession(session)
            console.log(color.dim(`model: ${model}`))
          } else console.log(model)
          continue
        case "models": {
          const stop = spinner("loading the model catalog...")
          const catalog = await fetchCatalog({ config: runtime.config, proxy: runtime.proxy }).finally(stop)
          for (const item of chatModels(catalog)) console.log(`${item.id.padEnd(36)} ${item.name}`)
          continue
        }
        case "reset": {
          const outcome = await runtime.reset({ attempts: input.attempts })
          if (outcome.ok) console.log(color.green(`free usage restored${outcome.ip ? ` on ${outcome.ip}` : ""}`))
          else console.log(color.red("could not restore free usage"), outcome.probe?.state ?? "")
          continue
        }
        case "status":
          console.log(`model    ${model}`)
          console.log(`session  ${session.id}`)
          console.log(`proxy    ${redactProxy(runtime.proxy) ?? "direct"}`)
          console.log(`egress   ${runtime.state.egress?.ip ?? "unknown"}`)
          console.log(`quota    ${runtime.state.quota?.state ?? "unknown"}`)
          if (runtime.state.resetAt) console.log(`window   ${formatWindow(runtime.state.resetAt)}`)
          continue
        case "new":
          await saveSession(session)
          const fresh = newSession(session.cwd, model)
          Object.assign(session, fresh)
          session.engineId = null
          configureClientIdentity({ session: session.id })
          console.log(color.dim(`new session: ${session.id}`))
          continue
        case "yolo":
          yolo = !yolo
          console.log(color.dim(`auto-approve tools: ${yolo ? "on" : "off"}`))
          continue
        case "session":
          console.log(`${session.id} · ${session.title} · ${session.messages.length} message(s)`)
          continue
        case "clear":
          console.clear()
          banner()
          continue
        default:
          console.log(color.yellow(`unknown command /${command}`))
          continue
      }
      break
    }

    await turn(text)
    console.log("")
  }

  rl.off("SIGINT", onSigint)
  rl.close()
  ui.close()
  await saveSession(session)
  return 0
}

class CollectingRenderer implements Renderer {
  textContent = ""
  reasoningContent = ""
  errorMessage = ""
  tools: { name: string; arguments: string; result: string; error: boolean }[] = []
  private current: { name: string; arguments: string } | null = null

  text(delta: string): void {
    this.textContent += delta
  }
  reasoning(delta: string): void {
    this.reasoningContent += delta
  }
  toolStart(name: string, argumentsText: string): void {
    this.current = { name, arguments: argumentsText }
  }
  toolEnd(_name: string, result: ToolResult): void {
    if (this.current) this.tools.push({ ...this.current, result: result.content, error: result.isError })
    this.current = null
  }
  notice(_message: string): void {}
  error(message: string): void {
    this.errorMessage = message
  }
  endTurn(): void {}
}

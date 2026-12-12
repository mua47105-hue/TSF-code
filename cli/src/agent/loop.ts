import type { Config } from "../config"
import type { Logger } from "../log"
import { UpstreamError } from "../errors"
import {
  streamChat,
  type ChatMessage,
  type Completion,
  type ToolCall,
} from "../upstream"
import { TOOL_DEFINITIONS, executeTool } from "./tools"
import { systemPrompt } from "./prompt"
import { saveSession, titleFrom, type Session } from "./session"
import type { Renderer, Ui } from "../ui"
import { nextModel } from "../runtime"
import { executeHttpWithRecovery, type RecoveryResetOutcome } from "../engine/recovery"

export type AgentOptions = {
  config: Config
  session: Session
  userInput: string
  model: string
  proxy: string | null
  yolo: boolean
  maxSteps: number
  signal?: AbortSignal
  renderer: Renderer
  ui: Ui
  log: Logger
  /** Called when the egress needs rotating. Returns a working proxy or null. */
  reset: (context?: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => Promise<RecoveryResetOutcome>
  onProxyChange?: (proxy: string | null) => void
  onModelChange?: (model: string) => void
  maxResets?: number
  maxRotations?: number
  continuous?: boolean
  /** When true, never automatically switch away from the requested model. */
  strictModel?: boolean
}

export type AgentResult = {
  session: Session
  text: string
  model: string
  resets: number
}

export async function runAgent(options: AgentOptions): Promise<AgentResult> {
  const { config, session, renderer, ui } = options
  let model = options.model
  let proxy = options.proxy
  let toolsEnabled = true
  let resets = 0
  let modelSwitches = 0
  const maxRotations = options.maxResets ?? options.maxRotations ?? config.maxRotations ?? 6
  const continuous = options.continuous ?? config.continuous ?? false
  const seenIps = new Set<string>()

  session.messages.push({ role: "user", content: options.userInput })
  if (session.title === "untitled") session.title = titleFrom(options.userInput)
  if (!session.model) session.model = model
  await saveSession(session)

  let finalText = ""
  let steps = 0

  while (steps < options.maxSteps) {
    if (options.signal?.aborted) break
    steps++
    trimHistory(session, config.historyChars)

    let completion: Completion
    while (true) {
      const messages = apiMessages(session, systemPrompt({ cwd: session.cwd, model, yolo: options.yolo }))
      const tools = toolsEnabled ? [...TOOL_DEFINITIONS] : undefined
      let previouslyStreamed = ""
      let attemptStreamed = ""

      try {
        const recovery = await executeHttpWithRecovery({
          config,
          model,
          proxy,
          signal: options.signal,
          maxRotations,
          continuous,
          initialRotations: resets,
          seenIps,
          reset: (ctx) => options.reset(ctx),
          onProxyChange: (nextProxy) => {
            proxy = nextProxy
            options.onProxyChange?.(nextProxy)
          },
          onFreeLimit: (err) => {
            renderer.error(err.message)
          },
          onNotice: (message) => renderer.notice(message),
          execute: async ({ proxy: activeProxy }) => {
            if (attemptStreamed.length > 0) {
              previouslyStreamed = attemptStreamed.length >= previouslyStreamed.length ? attemptStreamed : previouslyStreamed
            }
            attemptStreamed = ""
            let forwarded = 0
            let dedupeResolved = previouslyStreamed.length === 0

            return await streamChat({ model, messages, tools }, { config, proxy: activeProxy, signal: options.signal }, {
              onText: (delta) => {
                attemptStreamed += delta
                if (dedupeResolved) {
                  forwarded += delta.length
                  renderer.text(delta)
                  return
                }
                if (previouslyStreamed.startsWith(attemptStreamed)) return
                if (attemptStreamed.startsWith(previouslyStreamed)) {
                  dedupeResolved = true
                  const tail = attemptStreamed.slice(previouslyStreamed.length)
                  forwarded += tail.length
                  if (tail) renderer.text(tail)
                  return
                }
                dedupeResolved = true
                const remaining = attemptStreamed.slice(forwarded)
                forwarded = attemptStreamed.length
                if (remaining) renderer.text(remaining)
              },
              onReasoning: (delta) => {
                if (dedupeResolved) renderer.reasoning(delta)
              },
            })
          },
        })
        completion = recovery.result
        proxy = recovery.proxy
        resets += recovery.rotationsUsed
        break
      } catch (error) {
        if (options.signal?.aborted) throw error

        if (error instanceof UpstreamError) {
          if (
            !options.strictModel &&
            config.model === null &&
            modelSwitches < 2 &&
            (error.status === 400 ||
              error.status === 404 ||
              error.message.includes("Model is unavailable") ||
              error.body.includes("Model is unavailable"))
          ) {
            const next = nextModel(config, model)
            if (next && next !== model) {
              modelSwitches++
              renderer.notice(`model ${model} is unavailable; switching to ${next}`)
              model = next
              options.onModelChange?.(model)
              continue
            }
          }
          if (toolsEnabled && (error.status === 400 || error.status === 404) && /tool/i.test(error.body)) {
            toolsEnabled = false
            renderer.notice("this model rejected tool calls; continuing in text-only mode")
            continue
          }
        }
        throw error
      }
    }

    const assistant: ChatMessage & { role: "assistant" } = {
      role: "assistant",
      content: completion.content || null,
      ...(completion.toolCalls.length > 0 ? { tool_calls: completion.toolCalls } : {}),
    }
    session.messages.push(assistant)
    await saveSession(session)

    if (completion.usage && options.log) {
      const total = completion.usage.total_tokens
      if (typeof total === "number") options.log.debug(`tokens: ${total}`)
    }

    if (completion.toolCalls.length === 0) {
      finalText = completion.content
      renderer.endTurn()
      break
    }

    renderer.endTurn()

    for (const call of completion.toolCalls) {
      if (options.signal?.aborted) break
      renderer.toolStart(call.function.name, call.function.arguments)
      const result = await executeTool(call.function.name, call.function.arguments, {
        cwd: session.cwd,
        yolo: options.yolo,
        ask: (question) => ui.confirm(question),
        signal: options.signal,
      })
      renderer.toolEnd(call.function.name, result)
      session.messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: result.content,
      })
    }
    await saveSession(session)

    if (completion.finishReason === "length") {
      renderer.notice("the model stopped because it reached its output limit")
    }
  }

  if (steps >= options.maxSteps) renderer.notice(`stopped after ${options.maxSteps} steps`)
  session.model = model
  await saveSession(session)
  return { session, text: finalText, model, resets }
}

function apiMessages(session: Session, system: string): ChatMessage[] {
  const history = session.messages.map((message) => {
    if (message.role === "assistant")
      return {
        role: "assistant" as const,
        content: message.content,
        ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
      }
    return message
  })
  return [{ role: "system", content: system }, ...history]
}

/**
 * Drops the oldest complete turn(s) when serialized history exceeds `limit`, preserving
 * valid user/assistant/tool alternation and never leaving orphaned tool results.
 */
export function trimHistory(session: Session, limit: number): void {
  const size = () => session.messages.reduce((total, message) => total + messageSize(message), 0)
  let current = size()
  if (current <= limit) return

  while (current > limit && session.messages.length > 1) {
    // Drop any leading orphaned non-user messages so history always starts on a user turn.
    const firstUser = session.messages.findIndex((message) => message.role === "user")
    if (firstUser > 0) {
      const removed = session.messages.splice(0, firstUser)
      current -= removed.reduce((total, message) => total + messageSize(message), 0)
      continue
    }

    // Drop the oldest complete user turn (user + assistant/tool messages) up to the next user turn.
    const nextUser = session.messages.findIndex((message, index) => index > 0 && message.role === "user")
    if (nextUser > 0) {
      const removed = session.messages.splice(0, nextUser)
      current -= removed.reduce((total, message) => total + messageSize(message), 0)
      continue
    }

    // Single-turn fallback: if one turn accumulated many tool steps, drop the oldest assistant+tool group after index 0.
    if (session.messages.length > 3 && session.messages[0]?.role === "user") {
      let nextGroup = 2
      while (nextGroup < session.messages.length && session.messages[nextGroup]?.role === "tool") {
        nextGroup++
      }
      if (nextGroup < session.messages.length) {
        const removed = session.messages.splice(1, nextGroup - 1)
        current -= removed.reduce((total, message) => total + messageSize(message), 0)
        continue
      }
    }

    break
  }
}

function messageSize(message: ChatMessage): number {
  let size = message.content?.length ?? 0
  if (message.role === "assistant" && message.tool_calls)
    size += message.tool_calls.reduce((total, call: ToolCall) => total + call.function.arguments.length + 100, 0)
  return size
}

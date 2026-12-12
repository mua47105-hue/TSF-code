import type { Config } from "../config"
import { CancelledError } from "../errors"
import { color } from "../log"
import { engineEnabled } from "../engine/opencode"
import {
  executeEngineWithRecovery,
  executeHttpWithRecovery,
  type RecoveryResetOutcome,
} from "../engine/recovery"
import { streamChat } from "../upstream"

export type CriticVerdict = "PASS" | "FAIL" | "ERROR"

export type CriticToolTrace = {
  name: string
  arguments: string
  result: string
  error: boolean
}

export type CriticReport = {
  passed: boolean
  verdict: CriticVerdict
  findings: string[]
  repaired: boolean
  error?: string
  repairError?: string
}

export type CriticInput = {
  config: Config
  cwd: string
  model: string
  proxy: string | null
  prompt: string
  response: string
  tools?: CriticToolTrace[]
  repair: boolean
  reverify?: boolean
  signal?: AbortSignal
  timeoutMs?: number
  maxRotations?: number
  continuous?: boolean
  maxTransientRetries?: number
  backoffBaseMs?: number
  onNotice?: (message: string) => void
  reset?: (context?: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => Promise<RecoveryResetOutcome>
  onProxyChange?: (proxy: string | null) => void
}

export type CriticOutcome = {
  finalText: string
  report: CriticReport
}

const DEFAULT_CRITIC_TIMEOUT_MS = 120_000
const CRITIC_SYSTEM_PROMPT =
  "You are a strict, honest verification critic. Do NOT invoke tools or modify files. Output only valid JSON."

type ParsedVerdict =
  | { ok: true; verdict: "PASS" | "FAIL"; findings: string[] }
  | { ok: false; error: string }

function truncateBlock(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars)}\n...[truncated ${value.length - maxChars} chars]`
}

function formatToolsSection(tools: CriticToolTrace[] | undefined): string {
  if (!tools || tools.length === 0) return "(none)"
  return tools
    .slice(0, 20)
    .map((tool, index) => {
      const status = tool.error ? "ERROR" : "OK"
      return [
        `${index + 1}. ${tool.name} [${status}]`,
        `   args: ${truncateBlock(tool.arguments, 500)}`,
        `   output: ${truncateBlock(tool.result || "(empty)", 1200)}`,
      ].join("\n")
    })
    .join("\n")
}

function buildCriticPrompt(input: { prompt: string; response: string; tools?: CriticToolTrace[] }): string {
  return [
    "Verify the primary assistant response below against the user prompt and observed tool outputs.",
    "Check strictly for:",
    "1. Factual, logical, or code/command correctness errors.",
    "2. Ignored user instructions, missing required parts, or unverified assumptions presented as fact.",
    "3. Any mismatch between tool outputs and claims in the response.",
    "",
    "Do NOT invoke tools or modify files. Respond ONLY with one JSON object and no surrounding prose:",
    '{"verdict":"PASS"|"FAIL","findings":["concrete finding 1"]}',
    'Use "PASS" only if the response is accurate, complete, and supported. Use "FAIL" if there are material errors, unsupported claims, or missing pieces.',
    "",
    "--- USER PROMPT ---",
    truncateBlock(input.prompt, 12_000),
    "",
    "--- TOOL EXECUTIONS ---",
    formatToolsSection(input.tools),
    "",
    "--- PRIMARY RESPONSE ---",
    truncateBlock(input.response || "(empty response)", 20_000),
  ].join("\n")
}

function buildRepairPrompt(input: {
  prompt: string
  response: string
  tools?: CriticToolTrace[]
  findings: string[]
}): string {
  return [
    "The verification critic flagged issues in the primary assistant response below.",
    "Produce a corrected, accurate, complete final answer to the original user prompt that resolves every finding.",
    "Do NOT invoke tools or modify files. Do NOT output JSON wrapper metadata unless the user prompt asked for JSON — output the final answer directly.",
    "",
    "--- USER PROMPT ---",
    truncateBlock(input.prompt, 12_000),
    "",
    "--- TOOL EXECUTIONS ---",
    formatToolsSection(input.tools),
    "",
    "--- PRIMARY RESPONSE ---",
    truncateBlock(input.response || "(empty response)", 16_000),
    "",
    "--- CRITIC FINDINGS TO FIX ---",
    input.findings.map((finding, index) => `${index + 1}. ${finding}`).join("\n"),
  ].join("\n")
}

export function parseCriticVerdict(raw: string): ParsedVerdict {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, error: "critic returned empty output" }

  const candidates: string[] = [trimmed]
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (fenced?.[1]) candidates.push(fenced[1].trim())
  const firstBrace = trimmed.indexOf("{")
  const lastBrace = trimmed.lastIndexOf("}")
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1))
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue
      const record = parsed as Record<string, unknown>
      if (typeof record.verdict !== "string") continue
      const normalized = record.verdict.trim().toUpperCase()
      if (normalized !== "PASS" && normalized !== "FAIL") continue

      let findings: string[] = []
      if (Array.isArray(record.findings)) {
        findings = record.findings
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      } else if (typeof record.findings === "string" && record.findings.trim()) {
        findings = [record.findings.trim()]
      }

      if (normalized === "FAIL" && findings.length === 0) {
        findings = ["critic returned FAIL without detailed findings"]
      }

      return { ok: true, verdict: normalized, findings }
    } catch {
      // Try next candidate slice.
    }
  }

  return {
    ok: false,
    error: `critic output was not a valid PASS/FAIL JSON verdict (${trimmed.slice(0, 160)})`,
  }
}

async function invokeModel(
  input: CriticInput,
  state: { proxy: string | null; seenIps: Set<string> },
  prompt: string,
): Promise<string> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_CRITIC_TIMEOUT_MS
  const resetHandler = input.reset
    ? (ctx: { model: string; seenIps: Set<string>; signal?: AbortSignal }) => input.reset!(ctx)
    : undefined

  if (engineEnabled(input.config)) {
    // `archived: true` + `isolatedXdg: true` keep internal critic/repair turns isolated and strictly on the same model.
    const recovery = await executeEngineWithRecovery({
      config: input.config,
      cwd: input.cwd,
      prompt,
      model: input.model,
      proxy: state.proxy,
      auto: false,
      archived: true,
      isolatedXdg: true,
      timeoutMs,
      signal: input.signal,
      maxRotations: input.maxRotations,
      continuous: input.continuous,
      maxTransientRetries: input.maxTransientRetries,
      backoffBaseMs: input.backoffBaseMs ?? 250,
      seenIps: state.seenIps,
      reset: resetHandler,
      onProxyChange: (proxy) => {
        state.proxy = proxy
        input.onProxyChange?.(proxy)
      },
      onNotice: input.onNotice,
    })
    state.proxy = recovery.proxy
    return recovery.result.text
  }

  const recovery = await executeHttpWithRecovery({
    config: input.config,
    model: input.model,
    proxy: state.proxy,
    signal: input.signal,
    maxRotations: input.maxRotations,
    continuous: input.continuous,
    maxTransientRetries: input.maxTransientRetries,
    backoffBaseMs: input.backoffBaseMs ?? 250,
    seenIps: state.seenIps,
    reset: resetHandler,
    onProxyChange: (proxy) => {
      state.proxy = proxy
      input.onProxyChange?.(proxy)
    },
    onNotice: input.onNotice,
    execute: async ({ proxy }) => {
      const httpSignal =
        timeoutMs > 0
          ? input.signal
            ? AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs)
          : input.signal
      const completion = await streamChat(
        {
          model: input.model,
          messages: [
            { role: "system", content: CRITIC_SYSTEM_PROMPT },
            { role: "user", content: prompt },
          ],
        },
        { config: input.config, proxy, signal: httpSignal },
      )
      return completion.content
    },
  })
  state.proxy = recovery.proxy
  return recovery.result
}

async function verifyOnce(
  input: CriticInput,
  state: { proxy: string | null; seenIps: Set<string> },
  responseText: string,
): Promise<ParsedVerdict> {
  const raw = await invokeModel(
    input,
    state,
    buildCriticPrompt({ prompt: input.prompt, response: responseText, tools: input.tools }),
  )
  return parseCriticVerdict(raw)
}

export async function runCritic(input: CriticInput): Promise<CriticOutcome> {
  const proxyState = { proxy: input.proxy, seenIps: new Set<string>() }

  let initial: ParsedVerdict
  try {
    initial = await verifyOnce(input, proxyState, input.response)
  } catch (error) {
    if (error instanceof CancelledError || (error instanceof Error && error.name === "AbortError")) {
      throw error
    }
    const message = error instanceof Error ? error.message : String(error)
    return {
      finalText: input.response,
      report: {
        passed: false,
        verdict: "ERROR",
        findings: [message],
        repaired: false,
        error: message,
      },
    }
  }

  if (!initial.ok) {
    return {
      finalText: input.response,
      report: {
        passed: false,
        verdict: "ERROR",
        findings: [initial.error],
        repaired: false,
        error: initial.error,
      },
    }
  }

  if (initial.verdict === "PASS") {
    return {
      finalText: input.response,
      report: {
        passed: true,
        verdict: "PASS",
        findings: initial.findings,
        repaired: false,
      },
    }
  }

  if (!input.repair) {
    return {
      finalText: input.response,
      report: {
        passed: false,
        verdict: "FAIL",
        findings: initial.findings,
        repaired: false,
      },
    }
  }

  input.onNotice?.(`critic found ${initial.findings.length} issue(s); running repair pass...`)
  let repairedText = ""
  try {
    repairedText = (
      await invokeModel(
        input,
        proxyState,
        buildRepairPrompt({
          prompt: input.prompt,
          response: input.response,
          tools: input.tools,
          findings: initial.findings,
        }),
      )
    ).trim()
  } catch (error) {
    if (error instanceof CancelledError || (error instanceof Error && error.name === "AbortError")) {
      throw error
    }
    const message = error instanceof Error ? error.message : String(error)
    return {
      finalText: input.response,
      report: {
        passed: false,
        verdict: "FAIL",
        findings: initial.findings,
        repaired: false,
        repairError: message,
      },
    }
  }

  if (!repairedText) {
    return {
      finalText: input.response,
      report: {
        passed: false,
        verdict: "FAIL",
        findings: initial.findings,
        repaired: false,
        repairError: "repair pass returned empty output",
      },
    }
  }

  if (input.reverify === false) {
    return {
      finalText: repairedText,
      report: {
        passed: false,
        verdict: "FAIL",
        findings: initial.findings,
        repaired: true,
      },
    }
  }

  input.onNotice?.("re-verifying repaired answer...")
  try {
    const reverified = await verifyOnce(input, proxyState, repairedText)
    if (!reverified.ok) {
      return {
        finalText: repairedText,
        report: {
          passed: false,
          verdict: "ERROR",
          findings: [reverified.error],
          repaired: true,
          error: reverified.error,
        },
      }
    }
    return {
      finalText: repairedText,
      report: {
        passed: reverified.verdict === "PASS",
        verdict: reverified.verdict,
        findings: reverified.verdict === "PASS" ? reverified.findings : reverified.findings,
        repaired: true,
      },
    }
  } catch (error) {
    if (error instanceof CancelledError || (error instanceof Error && error.name === "AbortError")) {
      throw error
    }
    const message = error instanceof Error ? error.message : String(error)
    return {
      finalText: repairedText,
      report: {
        passed: false,
        verdict: "ERROR",
        findings: [message],
        repaired: true,
        error: message,
      },
    }
  }
}

export function formatCriticSummary(report: CriticReport): string[] {
  const lines: string[] = []
  const badge =
    report.verdict === "PASS"
      ? color.green("PASS")
      : report.verdict === "FAIL"
        ? color.yellow("FAIL")
        : color.red("ERROR")
  const repairedNote = report.repaired ? " (repaired)" : ""
  lines.push(`${color.dim("critic")}   ${badge}${repairedNote}`)
  for (const finding of report.findings) {
    lines.push(`  - ${finding}`)
  }
  if (report.repairError) {
    lines.push(`  ! repair failed: ${report.repairError}`)
  }
  return lines
}

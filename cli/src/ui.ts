import { createInterface, type Interface } from "node:readline/promises"
import { stdin as input, stdout as output } from "node:process"
import { color } from "./log"
import type { ToolResult } from "./agent/tools"

export type Renderer = {
  text(delta: string): void
  reasoning(delta: string): void
  toolStart(name: string, argumentsText: string): void
  toolEnd(name: string, result: ToolResult): void
  notice(message: string): void
  error(message: string): void
  endTurn(): void
}

export type UiOptions = {
  interactive: boolean
  color?: boolean
}

export class Ui {
  private rl: Interface | null = null
  private ownsReadline = false
  private atLineStart = true
  private reasoningOpen = false
  private textOpen = false

  constructor(private options: UiOptions) {}

  attach(rl: Interface): void {
    this.rl = rl
  }

  async question(prompt: string): Promise<string> {
    if (!this.options.interactive) return ""
    if (!this.rl) {
      this.rl = createInterface({ input, output })
      this.ownsReadline = true
    }
    return this.rl.question(prompt)
  }

  async confirm(question: string): Promise<boolean> {
    if (!this.options.interactive || !process.stdin.isTTY) return false
    const answer = (await this.question(`${question.trimEnd()} ${color.dim("[y/N]")} `)).trim().toLowerCase()
    return answer === "y" || answer === "yes"
  }

  close(): void {
    if (this.rl && this.ownsReadline) {
      this.rl.close()
      this.rl = null
      this.ownsReadline = false
    }
  }

  renderer(): Renderer {
    return {
      text: (delta) => {
        this.closeReasoning()
        this.textOpen = true
        this.atLineStart = delta.endsWith("\n")
        output.write(delta)
      },
      reasoning: (delta) => {
        this.openReasoning()
        output.write(color.dim(delta))
        this.atLineStart = delta.endsWith("\n")
      },
      toolStart: (name, argumentsText) => {
        this.closeReasoning()
        if (!this.atLineStart) output.write("\n")
        const preview = compactArguments(name, argumentsText)
        output.write(`${color.cyan("●")} ${color.bold(name)}${preview ? ` ${color.dim(preview)}` : ""}\n`)
        this.atLineStart = true
        this.textOpen = false
      },
      toolEnd: (_name, result) => {
        const lines = result.content.split(/\r?\n/)
        const shown = lines.slice(0, 6)
        const body = shown.map((line) => `  ${line}`).join("\n")
        const more = lines.length > shown.length ? `\n  ${color.dim(`... ${lines.length - shown.length} more lines`)}` : ""
        output.write(`${result.isError ? color.yellow(body) : color.dim(body)}${more}\n`)
        this.atLineStart = true
      },
      notice: (message) => {
        this.closeReasoning()
        if (!this.atLineStart) output.write("\n")
        output.write(`${color.dim("·")} ${color.dim(message)}\n`)
        this.atLineStart = true
      },
      error: (message) => {
        this.closeReasoning()
        if (!this.atLineStart) output.write("\n")
        output.write(`${color.red("x")} ${message}\n`)
        this.atLineStart = true
      },
      endTurn: () => {
        this.closeReasoning()
        if (!this.atLineStart) output.write("\n")
        this.atLineStart = true
        this.textOpen = false
      },
    }
  }

  private openReasoning(): void {
    if (this.reasoningOpen) return
    if (!this.atLineStart) output.write("\n")
    output.write(color.dim("thinking: "))
    this.reasoningOpen = true
    this.atLineStart = false
  }

  private closeReasoning(): void {
    if (!this.reasoningOpen) return
    if (!this.atLineStart) output.write("\n")
    this.reasoningOpen = false
    this.atLineStart = true
  }
}

function compactArguments(name: string, text: string): string {
  try {
    const args = JSON.parse(text) as Record<string, unknown>
    if (name === "bash" && typeof args.command === "string") return args.command.replace(/\s+/g, " ").slice(0, 140)
    if (typeof args.path === "string") return args.path
    if (typeof args.pattern === "string") return args.pattern
    return ""
  } catch {
    return text.slice(0, 100)
  }
}

export function spinner(label: string): () => void {
  if (!process.stderr.isTTY || process.env.NO_COLOR) return () => {}
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
  let index = 0
  const timer = setInterval(() => {
    process.stderr.write(`\r${color.dim(frames[index++ % frames.length])} ${label}`)
  }, 90)
  return () => {
    clearInterval(timer)
    process.stderr.write("\r\x1b[2K")
  }
}

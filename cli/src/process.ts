import { statSync } from "node:fs"

export type RunResult = {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
  aborted?: boolean
}

export type RunOptions = {
  timeoutMs?: number
  cwd?: string
  env?: Record<string, string | undefined>
  input?: string
  signal?: AbortSignal
}

/** Runs a command without a shell, captures both streams, and enforces a timeout. */
export async function runProcess(cmd: string[], options: RunOptions = {}): Promise<RunResult> {
  if (options.signal?.aborted) {
    return { code: 130, stdout: "", stderr: "", timedOut: false, aborted: true }
  }

  const proc = Bun.spawn({
    cmd,
    cwd: options.cwd,
    env: options.env ?? (process.env as Record<string, string | undefined>),
    stdin: options.input === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })

  if (options.input !== undefined && proc.stdin) {
    proc.stdin.write(options.input)
    proc.stdin.end()
  }

  let timedOut = false
  let aborted = false
  let killTimer: ReturnType<typeof setTimeout> | undefined

  const terminate = () => {
    try {
      proc.kill("SIGTERM")
    } catch {
      // already gone
    }
    killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL")
      } catch {
        // already gone
      }
    }, 2_000)
    killTimer.unref?.()
  }

  const onAbort = () => {
    aborted = true
    terminate()
  }
  if (options.signal) {
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener("abort", onAbort, { once: true })
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : undefined
  const timeout = timeoutMs
    ? setTimeout(() => {
        timedOut = true
        terminate()
      }, timeoutMs)
    : undefined
  timeout?.unref?.()

  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const code = await proc.exited
    return { code, stdout, stderr, timedOut, ...(aborted ? { aborted: true } : {}) }
  } finally {
    if (timeout) clearTimeout(timeout)
    if (killTimer) clearTimeout(killTimer)
    options.signal?.removeEventListener("abort", onAbort)
  }
}

export function which(binary: string): string | null {
  return Bun.which(binary) ?? null
}

export function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

export function tail(text: string, lines = 8): string {
  return text
    .trim()
    .split(/\r?\n/)
    .slice(-lines)
    .join("\n")
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

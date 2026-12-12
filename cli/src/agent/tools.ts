import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { homedir } from "node:os"
import { runProcess } from "../process"

export type ToolContext = {
  cwd: string
  yolo: boolean
  ask: (question: string) => Promise<boolean>
  signal?: AbortSignal
}

export type ToolResult = { content: string; isError: boolean }

const MAX_OUTPUT = 40_000
const MAX_FILE = 2_000_000
const IGNORED = new Set(["node_modules", ".git", ".turbo", "dist", "build", "out", "target", ".venv", "__pycache__", ".cache"])

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "bash",
      description:
        "Run a shell command with bash and return its combined output. Use for builds, tests, git, and inspecting the system. Commands run in the session working directory.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The command to run." },
          timeout_ms: { type: "number", description: "Timeout in milliseconds (default 120000)." },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read",
      description: "Read a text file. Returns numbered lines. Use offset/limit for large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path, absolute or relative to the working directory." },
          offset: { type: "number", description: "1-based first line to read." },
          limit: { type: "number", description: "Maximum number of lines (default 2000)." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "Create or overwrite a file. Parent directories are created automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path." },
          content: { type: "string", description: "The complete file content." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description:
        "Replace an exact string in a file. Fails when the old string is missing or appears more than once unless replace_all is true.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path." },
          old_string: { type: "string", description: "Exact text to find." },
          new_string: { type: "string", description: "Replacement text." },
          replace_all: { type: "boolean", description: "Replace every occurrence." },
        },
        required: ["path", "old_string", "new_string"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      description: "Find files by glob pattern, for example '**/*.ts' or 'src/**/*.{js,json}'.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern." },
          path: { type: "string", description: "Directory to search (default: working directory)." },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search file contents with a regular expression and return matching lines.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regular expression." },
          path: { type: "string", description: "File or directory to search (default: working directory)." },
          include: { type: "string", description: "Only search files matching this glob, for example '*.ts'." },
          case_sensitive: { type: "boolean", description: "Match case sensitively (default false)." },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list",
      description: "List the entries of a directory.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Directory (default: working directory)." } },
        additionalProperties: false,
      },
    },
  },
] as const

export async function executeTool(name: string, rawArguments: string, ctx: ToolContext): Promise<ToolResult> {
  let args: Record<string, unknown>
  try {
    args = rawArguments.trim() ? JSON.parse(rawArguments) : {}
  } catch (error) {
    return { content: `Error: arguments are not valid JSON (${(error as Error).message})`, isError: true }
  }

  try {
    switch (name) {
      case "bash":
        return await bash(String(args.command ?? ""), args.timeout_ms, ctx)
      case "read":
        return await read(String(args.path ?? ""), Number(args.offset ?? 1), Number(args.limit ?? 2000), ctx)
      case "write":
        return await write(String(args.path ?? ""), String(args.content ?? ""), ctx)
      case "edit":
        return await edit(
          String(args.path ?? ""),
          String(args.old_string ?? ""),
          String(args.new_string ?? ""),
          args.replace_all === true,
          ctx,
        )
      case "glob":
        return await glob(String(args.pattern ?? ""), String(args.path ?? ctx.cwd), ctx)
      case "grep":
        return await grep(
          String(args.pattern ?? ""),
          String(args.path ?? ctx.cwd),
          args.include === undefined ? undefined : String(args.include),
          args.case_sensitive === true,
          ctx,
        )
      case "list":
        return await list(String(args.path ?? ctx.cwd), ctx)
      default:
        return { content: `Error: unknown tool "${name}"`, isError: true }
    }
  } catch (error) {
    return { content: `Error: ${(error as Error).message}`, isError: true }
  }
}

function expand(path: string): string {
  if (path === "~") return homedir()
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2))
  return path
}

function absolute(path: string, cwd: string): string {
  return isAbsolute(path) ? path : resolve(cwd, expand(path))
}

function display(path: string, cwd: string): string {
  const rel = relative(cwd, path)
  return rel && !rel.startsWith("..") ? rel : path
}

function baseName(path: string): string {
  const index = path.lastIndexOf("/")
  return index === -1 ? path : path.slice(index + 1)
}

function truncate(text: string, limit = MAX_OUTPUT): string {
  if (text.length <= limit) return text
  const head = Math.floor(limit * 0.65)
  const tail = limit - head - 80
  return `${text.slice(0, head)}\n... [${text.length - head - tail} characters omitted] ...\n${text.slice(-tail)}`
}

function parseTimeoutMs(raw: unknown, fallback = 120_000): number | null {
  if (raw === undefined || raw === null) return fallback
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw.trim())
        : NaN
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.min(600_000, Math.max(1_000, Math.trunc(value)))
}

async function bash(command: string, rawTimeoutMs: unknown, ctx: ToolContext): Promise<ToolResult> {
  if (!command.trim()) return { content: "Error: command is empty", isError: true }
  const timeout = parseTimeoutMs(rawTimeoutMs)
  if (timeout === null) {
    return { content: "Error: timeout_ms must be a positive number", isError: true }
  }
  if (ctx.signal?.aborted) return { content: "Error: command aborted", isError: true }
  if (!ctx.yolo && !(await ctx.ask(`Run shell command?\n\n  ${command.replace(/\n/g, "\n  ")}\n`)))
    return { content: "The user denied this command. Continue without running it.", isError: true }
  if (ctx.signal?.aborted) return { content: "Error: command aborted", isError: true }

  const result = await runProcess(["bash", "-lc", command], {
    cwd: ctx.cwd,
    timeoutMs: timeout,
    signal: ctx.signal,
    env: { ...process.env, PAGER: "cat", GIT_PAGER: "cat", NO_COLOR: "1" } as Record<string, string | undefined>,
  })
  const parts: string[] = []
  if (result.stdout.trim()) parts.push(result.stdout)
  if (result.stderr.trim()) parts.push(`${result.stdout.trim() ? "\n" : ""}[stderr]\n${result.stderr}`)
  if (result.aborted) parts.push("\n[command aborted]")
  if (result.timedOut) parts.push(`\n[command timed out after ${timeout}ms]`)
  if (result.code !== 0) parts.push(`\n[exit code ${result.code}]`)
  return {
    content: truncate(parts.join("").trim() || "(no output)"),
    isError: result.code !== 0 || result.timedOut || Boolean(result.aborted),
  }
}

async function read(path: string, offset: number, limit: number, ctx: ToolContext): Promise<ToolResult> {
  if (!path) return { content: "Error: path is required", isError: true }
  const target = absolute(path, ctx.cwd)
  const info = await stat(target)
  if (!info.isFile()) return { content: `Error: not a file: ${path}`, isError: true }
  if (info.size > MAX_FILE) return { content: `Error: file is too large (${info.size} bytes)`, isError: true }
  const text = await readFile(target, "utf8")
  if (text.includes("\u0000")) return { content: `Error: binary file: ${path}`, isError: true }
  const lines = text.split(/\r?\n/)
  const start = Math.max(1, Math.trunc(offset) || 1)
  const count = Math.min(5_000, Math.max(1, Math.trunc(limit) || 2000))
  const slice = lines.slice(start - 1, start - 1 + count)
  const width = String(start + slice.length - 1).length
  const body = slice.map((line, index) => `${String(start + index).padStart(width)}| ${line}`).join("\n")
  const suffix = start - 1 + count < lines.length ? `\n... (${lines.length} lines total)` : ""
  return { content: truncate(body + suffix), isError: false }
}

async function write(path: string, content: string, ctx: ToolContext): Promise<ToolResult> {
  if (!path) return { content: "Error: path is required", isError: true }
  const target = absolute(path, ctx.cwd)
  const preview = content.length > 400 ? `${content.slice(0, 400)}\n...` : content
  if (!ctx.yolo && !(await ctx.ask(`Write ${content.length} bytes to ${display(target, ctx.cwd)}?\n\n${preview}\n`)))
    return { content: "The user denied this write. Continue without writing it.", isError: true }
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, "utf8")
  return { content: `Wrote ${content.length} bytes to ${display(target, ctx.cwd)}`, isError: false }
}

async function edit(
  path: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!path) return { content: "Error: path is required", isError: true }
  if (!oldString) return { content: "Error: old_string is required", isError: true }
  const target = absolute(path, ctx.cwd)
  const text = await readFile(target, "utf8")
  const occurrences = text.split(oldString).length - 1
  if (occurrences === 0) return { content: `Error: old_string was not found in ${path}`, isError: true }
  if (occurrences > 1 && !replaceAll)
    return {
      content: `Error: old_string appears ${occurrences} times in ${path}; provide more context or set replace_all`,
      isError: true,
    }
  if (!ctx.yolo && !(await ctx.ask(`Edit ${display(target, ctx.cwd)} (replace ${occurrences} occurrence(s))?`)))
    return { content: "The user denied this edit. Continue without editing it.", isError: true }
  const next = replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, newString)
  await writeFile(target, next, "utf8")
  return { content: `Edited ${display(target, ctx.cwd)}`, isError: false }
}

async function glob(pattern: string, base: string, ctx: ToolContext): Promise<ToolResult> {
  if (!pattern) return { content: "Error: pattern is required", isError: true }
  const root = absolute(base, ctx.cwd)
  const matches: string[] = []
  for await (const match of new Bun.Glob(pattern).scan({ cwd: root, onlyFiles: true, dot: true })) {
    if (match.split("/").some((part) => IGNORED.has(part))) continue
    matches.push(match)
    if (matches.length >= 1_000) break
  }
  matches.sort()
  return { content: matches.length ? matches.join("\n") : "(no matches)", isError: false }
}

async function grep(
  pattern: string,
  base: string,
  include: string | undefined,
  caseSensitive: boolean,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!pattern) return { content: "Error: pattern is required", isError: true }
  let regex: RegExp
  try {
    regex = new RegExp(pattern, caseSensitive ? "" : "i")
  } catch (error) {
    return { content: `Error: invalid regular expression: ${(error as Error).message}`, isError: true }
  }
  const matcher = include ? new Bun.Glob(include) : null
  const matchesInclude = (file: string) =>
    !matcher || matcher.match(relative(root, file)) || matcher.match(baseName(file))
  const root = absolute(base, ctx.cwd)
  const info = await stat(root)
  const files: string[] = []
  if (info.isFile()) files.push(root)
  else await walk(root, files, 20, 5_000)

  const results: string[] = []
  for (const file of files) {
    if (!matchesInclude(file)) continue
    const fileInfo = await stat(file).catch(() => null)
    if (!fileInfo?.isFile() || fileInfo.size > MAX_FILE) continue
    const content = await readFile(file, "utf8").catch(() => "")
    if (!content || content.includes("\u0000")) continue
    const lines = content.split(/\r?\n/)
    for (let index = 0; index < lines.length; index++) {
      if (!regex.test(lines[index])) continue
      results.push(`${display(file, ctx.cwd)}:${index + 1}: ${lines[index].slice(0, 300)}`)
      if (results.length >= 250) break
    }
    if (results.length >= 250) break
  }
  return { content: results.length ? truncate(results.join("\n")) : "(no matches)", isError: false }
}

async function walk(dir: string, output: string[], depth: number, limit: number): Promise<void> {
  if (depth <= 0 || output.length >= limit) return
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (output.length >= limit) return
    if (entry.name.startsWith(".") && entry.name !== ".env.example") continue
    if (IGNORED.has(entry.name)) continue
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) await walk(path, output, depth - 1, limit)
    else if (entry.isFile()) output.push(path)
  }
}

async function list(path: string, ctx: ToolContext): Promise<ToolResult> {
  const target = absolute(path || ctx.cwd, ctx.cwd)
  const entries = await readdir(target, { withFileTypes: true })
  if (entries.length === 0) return { content: "(empty directory)", isError: false }
  const lines = entries
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
  return { content: lines.join("\n"), isError: false }
}

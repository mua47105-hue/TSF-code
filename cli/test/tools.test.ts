import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { executeTool, type ToolContext } from "../src/agent/tools"
import { runProcess } from "../src/process"

let dir = ""

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "focuscode-tools-"))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: dir,
    yolo: true,
    ask: async () => true,
    ...overrides,
  }
}

describe("tools", () => {
  test("write, read, edit, list, glob, and grep round-trip", async () => {
    const write = await executeTool("write", JSON.stringify({ path: "src/a.ts", content: "const a = 1\nconst b = 2\n" }), context())
    expect(write.isError).toBe(false)
    expect(await readFile(join(dir, "src/a.ts"), "utf8")).toContain("const b = 2")

    const read = await executeTool("read", JSON.stringify({ path: "src/a.ts", offset: 2, limit: 1 }), context())
    expect(read.content).toContain("2| const b = 2")

    const edit = await executeTool(
      "edit",
      JSON.stringify({ path: "src/a.ts", old_string: "const b = 2", new_string: "const b = 3" }),
      context(),
    )
    expect(edit.isError).toBe(false)
    expect(await readFile(join(dir, "src/a.ts"), "utf8")).toContain("const b = 3")

    const list = await executeTool("list", JSON.stringify({ path: "src" }), context())
    expect(list.content).toContain("a.ts")

    const glob = await executeTool("glob", JSON.stringify({ pattern: "**/*.ts" }), context())
    expect(glob.content).toContain("src/a.ts")

    const grep = await executeTool("grep", JSON.stringify({ pattern: "const b", include: "*.ts" }), context())
    expect(grep.content).toContain("src/a.ts:2")
  })

  test("edit refuses an ambiguous replacement", async () => {
    await executeTool("write", JSON.stringify({ path: "dup.txt", content: "x\nx\n" }), context())
    const result = await executeTool("edit", JSON.stringify({ path: "dup.txt", old_string: "x", new_string: "y" }), context())
    expect(result.isError).toBe(true)
    expect(result.content).toContain("appears 2 times")
  })

  test("bash captures stdout, stderr, and exit codes", async () => {
    const ok = await executeTool("bash", JSON.stringify({ command: "printf hello" }), context())
    expect(ok.content).toBe("hello")
    expect(ok.isError).toBe(false)

    const fail = await executeTool("bash", JSON.stringify({ command: "printf err >&2; exit 7" }), context())
    expect(fail.content).toContain("err")
    expect(fail.content).toContain("exit code 7")
    expect(fail.isError).toBe(true)
  })

  test("a denied write does not touch the filesystem", async () => {
    const denied = await executeTool(
      "write",
      JSON.stringify({ path: "denied.txt", content: "no" }),
      context({ yolo: false, ask: async () => false }),
    )
    expect(denied.isError).toBe(true)
    expect(await Bun.file(join(dir, "denied.txt")).exists()).toBe(false)
  })

  test("invalid JSON arguments fail cleanly", async () => {
    const result = await executeTool("read", "{oops", context())
    expect(result.isError).toBe(true)
    expect(result.content).toContain("not valid JSON")
  })

  test("bash rejects NaN and non-positive timeout_ms", async () => {
    for (const bad of ["abc", 0, -50, "", null]) {
      if (bad === null) continue
      const result = await executeTool("bash", JSON.stringify({ command: "echo hi", timeout_ms: bad }), context())
      expect(result.isError).toBe(true)
      expect(result.content).toContain("timeout_ms must be a positive number")
    }
  })

  test("bash and runProcess terminate promptly when AbortSignal aborts", async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 80)
    const result = await executeTool("bash", JSON.stringify({ command: "sleep 10" }), context({ signal: controller.signal }))
    expect(result.isError).toBe(true)
    expect(result.content).toContain("aborted")

    const preAborted = new AbortController()
    preAborted.abort()
    const fast = await runProcess(["sleep", "10"], { signal: preAborted.signal })
    expect(fast.aborted).toBe(true)
    expect(fast.code).toBe(130)

    const midController = new AbortController()
    setTimeout(() => midController.abort(), 60)
    const mid = await runProcess(["sleep", "10"], { signal: midController.signal, timeoutMs: Number.NaN })
    expect(mid.aborted).toBe(true)
    expect(mid.timedOut).toBe(false)
  }, 20_000)
})

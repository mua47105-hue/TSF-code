import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { deleteSession, latestSession, loadSession, newSession, saveSession } from "../src/agent/session"

let root = ""
let previousData = ""
let previousState = ""
let previousConfig = ""

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "focuscode-sessions-"))
  previousData = process.env.XDG_DATA_HOME ?? ""
  previousState = process.env.XDG_STATE_HOME ?? ""
  previousConfig = process.env.XDG_CONFIG_HOME ?? ""
  process.env.XDG_DATA_HOME = join(root, "data")
  process.env.XDG_STATE_HOME = join(root, "state")
  process.env.XDG_CONFIG_HOME = join(root, "cfg")
  await mkdir(join(root, "data", "focuscode", "sessions"), { recursive: true })
})

afterEach(async () => {
  process.env.XDG_DATA_HOME = previousData
  process.env.XDG_STATE_HOME = previousState
  process.env.XDG_CONFIG_HOME = previousConfig
  await rm(root, { recursive: true, force: true })
})

describe("session storage", () => {
  test("round-trips a normal session", async () => {
    const session = newSession(root, "test-model")
    session.messages.push({ role: "user", content: "hello" })
    await saveSession(session)
    const loaded = await loadSession(session.id)
    expect(loaded?.id).toBe(session.id)
    expect(loaded?.messages).toEqual([{ role: "user", content: "hello" }])
    expect(await deleteSession(session.id)).toBe(true)
    expect(await loadSession(session.id)).toBeNull()
  })

  test("rejects path-traversal ids everywhere", async () => {
    const bad = ["../x", "a/b", "..", ".", "a..b", "", "../../evil"]
    for (const id of bad) {
      const session = newSession(root, "test-model")
      session.id = id
      await expect(saveSession(session)).rejects.toThrow("invalid session id")
      expect(await loadSession(id)).toBeNull()
      expect(await deleteSession(id)).toBe(false)
    }
  })

  test("traversal attempts never touch a sentinel outside the sessions dir", async () => {
    const sentinel = join(root, "data", "focuscode", "evil.json")
    await writeFile(sentinel, "keep me\n", "utf8")
    expect(await deleteSession("../../evil")).toBe(false)
    await access(sentinel) // resolves: the sentinel is still there
  })

  test("latestSession(cwd) returns null when no session matches cwd", async () => {
    const dirA = join(root, "project-a")
    const dirB = join(root, "project-b")
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const sessionA = newSession(dirA, "test-model")
    await saveSession(sessionA)

    expect(await latestSession(dirB)).toBeNull()
    expect((await latestSession(dirA))?.id).toBe(sessionA.id)
    expect((await latestSession())?.id).toBe(sessionA.id)
  })
})

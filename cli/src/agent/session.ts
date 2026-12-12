import { readdir, readFile, rename, rm, writeFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { sessionsDir } from "../paths"
import { newSessionId } from "../client"
import type { ChatMessage } from "../upstream"

export type Session = {
  id: string
  title: string
  cwd: string
  model: string | null
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
  /** Session id owned by the engine, used to resume a conversation. */
  engineId?: string | null
}

export function newSession(cwd: string, model: string | null): Session {
  const now = Date.now()
  return {
    id: newSessionId(),
    title: "untitled",
    cwd,
    model,
    createdAt: now,
    updatedAt: now,
    messages: [],
  }
}

export function titleFrom(message: string): string {
  const line = message.replace(/\s+/g, " ").trim()
  return line.length > 70 ? line.slice(0, 67) + "..." : line || "untitled"
}

/** Session ids become filenames; anything path-like is rejected rather than normalized. */
function sessionPath(id: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id) || id === "." || id === ".." || id.includes("..")) {
    throw new Error(`invalid session id: ${id}`)
  }
  return join(sessionsDir(), `${id}.json`)
}

export async function saveSession(session: Session): Promise<string> {
  session.updatedAt = Date.now()
  await mkdir(sessionsDir(), { recursive: true })
  const path = sessionPath(session.id)
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(session, null, 2) + "\n", "utf8")
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
  return path
}

export async function loadSession(id: string): Promise<Session | null> {
  try {
    const text = await readFile(sessionPath(id), "utf8")
    return JSON.parse(text) as Session
  } catch {
    return null
  }
}

export async function listSessions(): Promise<Session[]> {
  const entries = await readdir(sessionsDir(), { withFileTypes: true }).catch(() => [])
  const sessions: Session[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    try {
      const parsed = JSON.parse(await readFile(join(sessionsDir(), entry.name), "utf8")) as Session
      if (parsed.id) sessions.push(parsed)
    } catch {
      // Ignore a half-written or hand-edited file.
    }
  }
  return sessions.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function latestSession(cwd?: string): Promise<Session | null> {
  const sessions = await listSessions()
  if (cwd) {
    const target = resolve(cwd)
    return sessions.find((session) => session.cwd === cwd || resolve(session.cwd) === target) ?? null
  }
  return sessions[0] ?? null
}

export async function deleteSession(id: string): Promise<boolean> {
  try {
    await rm(sessionPath(id))
    return true
  } catch {
    return false
  }
}

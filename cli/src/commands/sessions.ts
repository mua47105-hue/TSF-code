import { deleteSession, listSessions, loadSession } from "../agent/session"
import type { Logger } from "../log"
import { printTable } from "./models"

export async function commandSessions(input: {
  positionals: string[]
  log: Logger
  json: boolean
}): Promise<number> {
  const [action = "list", id] = input.positionals

  if (action === "list") {
    const sessions = await listSessions()
    if (input.json) {
      console.log(JSON.stringify(sessions, null, 2))
      return 0
    }
    if (sessions.length === 0) {
      input.log.info("no sessions yet")
      return 0
    }
    printTable(
      ["ID", "UPDATED", "MODEL", "CWD", "TITLE"],
      sessions.map((session) => [
        session.id,
        Number.isFinite(session.updatedAt)
          ? new Date(session.updatedAt).toISOString().slice(0, 16).replace("T", " ")
          : "-",
        session.model ?? "-",
        session.cwd,
        session.title,
      ]),
    )
    return 0
  }

  if (action === "show") {
    if (!id) {
      input.log.error("usage: focuscode sessions show <id>")
      return 1
    }
    const session = await loadSession(id)
    if (!session) {
      input.log.error(`no session ${id}`)
      return 1
    }
    console.log(JSON.stringify(session, null, 2))
    return 0
  }

  if (action === "rm" || action === "remove") {
    if (!id) {
      input.log.error("usage: focuscode sessions rm <id>")
      return 1
    }
    if (await deleteSession(id)) {
      input.log.ok(`removed ${id}`)
      return 0
    }
    input.log.error(`no session ${id}`)
    return 1
  }

  input.log.error(`unknown sessions action "${action}" (list, show, rm)`)
  return 1
}

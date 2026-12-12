import type { ServerApi } from "@/runtime/server/api"

/**
 * The instruction entry a jailbreak occupies on a session. One fixed key means
 * switching packs replaces the previous text instead of stacking copies.
 */
export const JailbreakEntryKey = "jailbreak"

/**
 * Writes the selected pack into a session's instructions, or removes it when
 * nothing is selected or auto-apply is off. Instruction entries render as
 * session context, so the text never appears as a chat message.
 */
export async function syncJailbreak(api: ServerApi, sessionID: string, content: string | undefined) {
  const entries = api.experimental.session.instructions.entry

  if (!content?.trim()) {
    await entries.remove({ sessionID, key: JailbreakEntryKey }).catch((error) => {
      console.warn("[jailbreak] failed to clear session instructions", error)
    })

    return
  }

  await entries.put({ sessionID, key: JailbreakEntryKey, value: content }).catch((error) => {
    console.warn("[jailbreak] failed to write session instructions", error)
  })
}

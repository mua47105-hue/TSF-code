import { createEffect } from "solid-js"
import { useServer } from "@/runtime/server/current"
import { useSettings } from "@/settings/model"
import { syncJailbreak } from "./sync"

/**
 * Keeps one open session's injected instructions in step with the selected
 * pack: it applies when the session opens and rewrites when the selection,
 * the pack text, or auto-apply changes.
 */
export function JailbreakAutoApply(props: { sessionID: string }) {
  const settings = useSettings()
  const server = useServer()

  createEffect(() => {
    const autoApply = settings.jailbreaks.autoApply()
    const pack = settings.jailbreaks.active()
    const content = autoApply ? pack?.content : undefined

    void syncJailbreak(server.ctx.sdk.api, props.sessionID, content)
  })

  return null
}

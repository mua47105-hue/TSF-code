import type { SessionModel } from "./model"
import type { Platform } from "@/runtime/platform/platform"
import { noticeUsageAutoContinue } from "@/runtime/persistence/usage-notice"

/**
 * An automatic usage reset kills the engine before its in-memory retry timer can fire, so a
 * failed turn has nothing left to resume it after the relaunch. The main process arms a marker
 * when the reset started; the first mounted session whose history ends in a limit failure admits
 * a synthetic continuation, the same input restart recovery uses, so a fresh execution starts
 * from the reloaded history. A synthetic notice is new work: re-admitting the original prompt is
 * idempotent and would leave the Session idle.
 */

const limitKinds = new Set(["provider.free-limit", "provider.go-limit"])

const markerLookback = 5 * 60_000

const continueAfterUsageReset =
  "The usage reset finished. Continue from where you left off without repeating completed work."

// One check per session per webview: two regions that mount before the first resume resolves
// must not both read the marker. The resume clears it, so a later boot re-checks freely.
const checked = new Set<string>()

export async function attemptUsageAutoContinue(input: {
  readonly platform: Platform
  readonly session: SessionModel
  readonly description: string
  readonly resume: (input: {
    readonly sessionID: string
    readonly text: string
    readonly description: string
  }) => Promise<unknown>
}): Promise<void> {
  const sessionID = input.session.identity.sessionID()

  if (!sessionID || checked.has(sessionID)) return
  checked.add(sessionID)

  // Set once a resumable turn is found: the failed toast only fires for a resume that was
  // identified and then failed, never for a window that mounted an unrelated session.
  let armed = false

  try {
    const get = input.platform?.getUsageAutoContinue

    if (!get) return

    const at = await get().catch(() => 0)

    if (!at) return

    const messages = input.session.history.messages()
    const failed = failedTurn(messages)

    // This window mounted a different session than the one that failed, or the turn already
    // continued. The marker stays armed so the interrupted session resumes on a later mount.
    if (!failed || !interrupted(failed) || !recent(failed, at)) return

    armed = true

    await input.resume({
      sessionID,
      text: continueAfterUsageReset,
      description: input.description,
    })

    // The toast is the only thing the relaunched app shows about the reset: the window that ran
    // the automatic reset is gone, so the resumed turn is what the user sees on boot.
    noticeUsageAutoContinue("resumed")

    await input.platform?.clearUsageAutoContinue?.()
  } catch {
    // A failed admission keeps the marker armed; the next boot of this session retries the step.
    // The error toast fires only when a resume was found and failed, not when none matched.
    if (armed) noticeUsageAutoContinue("failed")
  }
}

type DataMessage = ReturnType<SessionModel["history"]["messages"]>[number]

type FailedTurn = {
  readonly reversed: ReadonlyArray<DataMessage>
  readonly index: number
  readonly assistant: Extract<DataMessage, { type: "assistant" }>
}

function failedTurn(messages: ReadonlyArray<DataMessage>): FailedTurn | undefined {
  const reversed = [...messages].reverse()
  const index = reversed.findIndex((item) => item.type === "assistant" && limitKind(item.error?.type))
  const assistant = reversed[index]

  if (index < 0 || assistant?.type !== "assistant") return undefined

  return { reversed, index, assistant }
}

function interrupted(failed: FailedTurn) {
  // Input or work newer than the failure means this turn already continued, either because the
  // user retyped the prompt or because restart recovery resumed it. Continuing again would
  // duplicate work.
  return !failed.reversed.slice(0, failed.index).some((item) => item.type === "user" || item.type === "assistant")
}

function recent(failed: FailedTurn, at: number) {
  const completed = "completed" in failed.assistant.time ? failed.assistant.time.completed : undefined

  // The watcher arms the marker a poll interval after the provider reported the failure, so the
  // turn that triggered this reset completed seconds before the marker, never after it. The
  // lookback covers that delay and a slow log flush while still refusing a failure from an
  // earlier reset; the marker itself does not expire, so a late-opening session still resumes.
  return completed === undefined || completed >= at - markerLookback
}

function limitKind(type: unknown): type is string {
  return typeof type === "string" && limitKinds.has(type)
}

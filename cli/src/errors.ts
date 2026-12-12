export class FreeLimitError extends Error {
  readonly body: string
  readonly retryAfter: number | null
  readonly status: number
  constructor(status: number, body: string, retryAfter: number | null) {
    super(freeLimitMessage(body, retryAfter))
    this.name = "FreeLimitError"
    this.status = status
    this.body = body
    this.retryAfter = retryAfter
  }
}

export class UpstreamError extends Error {
  readonly status: number
  readonly body: string
  constructor(message: string, status: number, body: string) {
    super(message)
    this.name = "UpstreamError"
    this.status = status
    this.body = body
  }
}

/** The turn was cancelled by the operator; handlers match on the name, as with `AbortError`. */
export class CancelledError extends Error {
  constructor() {
    super("interrupted")
    this.name = "AbortError"
  }
}

export class ResetError extends Error {
  readonly retryAfter: number | null
  constructor(message: string, retryAfter: number | null = null) {
    super(message)
    this.name = "ResetError"
    this.retryAfter = retryAfter
  }
}

export function freeLimitMessage(body: string, retryAfter: number | null): string {
  const reset =
    retryAfter && retryAfter > 0
      ? ` The gateway suggests retrying in ${retryAfter}s (${new Date(Date.now() + retryAfter * 1000).toISOString()}).`
      : ""
  if (
    body.includes("FreeUsageLimitError") ||
    body.includes("provider.free-limit") ||
    body.includes("Free usage limit reached")
  )
    return `Free usage limit reached for this egress address.${reset} Run \`focuscode reset\` to rotate it.`
  return `Upstream refused the request with HTTP 429.${reset}`
}

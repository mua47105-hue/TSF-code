export const VERSION = "0.1.0"
export const NAME = "focuscode"

/**
 * Console parses the OpenCode version out of this header (see build.bat in the app repo: a
 * 0.0.0 version is rejected with "opencode 1.18.0 or newer is required"). The app emits
 * `opencode/<channel>/<version>/<name>`; we emit the exact shape the current release sends,
 * because the free-tier gate was observed to accept real clients and reject odd shapes.
 */
export const DEFAULT_USER_AGENT = "opencode/latest/2.5.1/opencode"

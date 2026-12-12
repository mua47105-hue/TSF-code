# FocusCode CLI — how it maps onto the app

This document records the parts of the FocusCode/OpenCode codebase the CLI reproduces, so the
tool is not guesswork.

## What the app does when signed out

- `packages/core/src/plugin/provider/opencode.ts` enables the `opencode` provider with
  `settings.apiKey = "public"` when no Console key or connection exists, and disables every
  model whose input cost is above zero. The surviving models are the free tier.
- The same plugin sets `User-Agent: opencode/<channel>/<version>/<name>` on every Console
  request. `build.bat` documents that Console reads that header and rejects free-tier clients
  older than 1.18.0.
- The free models are served as ordinary OpenAI-compatible chat completions from
  `https://opencode.ai/inference/openai/v1`, and the catalog is at
  `https://opencode.ai/inference/v1/models` (free entries have `cost.text.input.price = 0`).
- Quota refusal is HTTP 429 with `{"type":"error","error":{"type":"FreeUsageLimitError",...}}`
  and a `retry-after` header. `packages/core/src/session/to-session-error.ts` maps it to
  `provider.free-limit`. The window ends at UTC midnight.

## What "unlimited" means here

`tools/quota-router.ps1`, `packages/desktop/src/main/usage-reset/*`, and
`console-script.ts` rotate the public egress address, then verify with a real client probe:

- WARP: `warp-cli --accept-tos --no-ansi disconnect`, `registration delete`,
  `registration new`, `connect`; wait for the trace IP to change. A managed registration
  cannot be rotated (`registration show` → `"managed": true`).
- WARP proxy mode: `warp-cli settings -j` exposes `settings.operation_mode` and
  `settings.proxy_port` (default 40000); the desktop then sets `HTTPS_PROXY` to
  `http://127.0.0.1:<port>`.
- Tor fallback: run `tor --HTTPTunnelPort 9250 --SocksPort 0 --DataDirectory <state>/tor` and
  use `http://127.0.0.1:9250` as an HTTP proxy. A SOCKS5 proxy is explicitly avoided because it
  breaks the engine bridge.
- A changed IP is not proof: the gateway still answers `FreeUsageLimitError` on some fresh
  exits, so the desktop probes the real client in an isolated data directory and needs two
  successful answers out of three attempts (`ConfirmUsage`).
- A failed reset leaves `focuscode-usage-reset` in the state dir so the next start does not
  loop; a successful reset removes it.

## What the free gate actually checks (measured)

Replaying the client's own request does not work. On the same address, minutes apart:

| client | auth | body | result |
| --- | --- | --- | --- |
| `opencode run` | OAuth token + `x-opencode-org-id` | the client's own | 200 + completion |
| `curl` | same token + org | byte-identical body | 429 |
| Bun `fetch` (1.4.5) | same token + org | byte-identical body | 429 |
| Bun `fetch` inside the client process | same token + org | byte-identical body | 429 |
| `opencode run`, empty XDG root | `Bearer public` | same shape, random project id | 200 |

A local TLS sink captured the true wire for a clean profile: `accept`, `accept-encoding`,
`authorization: Bearer public`, `b3`, `connection: keep-alive`, `content-length`,
`content-type`, `traceparent`, the OpenCode user agent, and the `x-opencode-*` identity headers.
Reproducing that set exactly, with a real project id (sha1 of the cwd) and a real session id,
still returns 429. The gate therefore keys on the client's transport, not on anything the
request exposes.

## What the CLI does about it

The CLI drives the installed client instead of imitating it:

- `src/engine/opencode.ts` locates the binary, runs
  `opencode run --standalone --format json --model opencode/<id>` (with `stdio: ["ignore", "pipe", "pipe"]`,
  `--auto` when `--yolo` is set, `--archived` for internal probes/doctor/gateway/critic/bench,
  and `--` before the prompt), parses `step_start`, `text`, `reasoning`, `tool_use`, `step_finish`,
  and `error` events (preserving `retryAfterMs` and `response.body`), and returns text, tools,
  usage, and the session id.
- `src/commands/run.ts` renders those events, maps `FreeUsageLimitError` / `provider.free-limit` to
  `FreeLimitError`, runs the reset ladder (up to 2 rotations per turn) before retrying, and wires
  optional `--critic` / `--critic-repair` verification.
- `src/commands/critic.ts` runs an isolated verification pass (`archived: true`) against the user
  prompt, observed tool executions, and primary reply, returning an honest `PASS`, `FAIL`, or
  `ERROR` report and optionally running a repair pass (`--critic-repair`).
- `src/commands/bench.ts` (`focuscode bench`) measures `raw-http` vs `opencode` pass rates,
  latency, tokens, per-model divergence, tool-use checks, and rotation recovery on the live
  egress without claiming unconditional unlimited access.
- `src/commands/quota.ts` checks raw HTTP status without poisoning `state.json` when
  `config.engine === "opencode"`, and with `--probe` runs a live `opencode` probe (`--archived`)
  to record the real engine verdict (`ok` or `exhausted`) into `state.json`.
- `src/gateway.ts` serves `/v1/chat/completions` (JSON and real incremental SSE with keepalives),
  `/v1/models`, and redacted `/health`, serializing both engine/upstream calls and rotation
  retries (up to 2 rotations) across concurrent requests.
- Sessions keep the client's session id (`engineId`) so `--continue` and `chat` resume properly,
  and `latestSession(cwd)` scopes strictly to `cwd`.

`config.engine = "http"` keeps the old direct path for real API keys.

## Proxy precedence and reset ladder

- Proxy resolution (`src/transport.ts` `resolveProxy`): `--proxy` → `state.proxy` (proven by
  `reset`) → `config.proxy` → `FOCUSCODE_PROXY` / `HTTPS_PROXY`; `--direct` disables all of them.
- `src/egress/reset.ts` implements the WARP → Tor ladder with two-success verification (`engineQuotaProbe`
  across candidate models) on both platforms and keeps the working proxy in `state.json`.
- `--attempts`, `--warp-attempts`, and `--tor-attempts` are honoured by `run`, `chat`, `reset`,
  and `bench`.
- `src/egress/warp.ts` handles case-insensitive WARP mode detection (`proxy`/`warp`) and rejects
  managed organization registrations; `src/egress/tor.ts` verifies Tor PID ownership before
  cleanup and bounds `tor.log` reads. `src/egress/service.ts` matches Tor proxies against
  `config.tor.httpPort`.
- `WARP_CLI`/`TOR_BINARY` set to a missing path disables that engine, which also keeps tests
  hermetic.

Everything is standalone: no Electron app, and no Bun runtime once compiled. The OpenCode
client is required for the free tier because it is the only client the gateway serves, and free
quota remains bounded per model and per egress/workspace.

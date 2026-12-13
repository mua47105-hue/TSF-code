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

- `src/engine/opencode.ts` locates the binary (checking `config.enginePath`, `FOCUSCODE_OPENCODE`, `PATH`, `managedOpencodePath()` under `~/.local/share/focuscode/bin/`, `~/.opencode/bin/opencode`, etc.), runs
  `opencode run --standalone --format json --model opencode/<id>` (with `stdio: ["ignore", "pipe", "pipe"]`,
  `--auto` when `--yolo` is set, `--archived` for internal probes/doctor/gateway/critic/bench,
  and `--` before the prompt), parses `step_start`, `text`, `reasoning`, `tool_use`, `step_finish`,
  and `error` events (preserving `retryAfterMs` and `response.body`), and returns text, tools,
  usage, and the session id. Adding `isolatedXdg?: boolean | string` isolates `XDG_DATA_HOME`
  per concurrent worker so parallel `opencode --standalone` runs never collide on OpenCode's
  SQLite database (`Standalone server exited before reporting readiness`).
- `src/commands/engine.ts` (`focuscode engine [status|install|path]`) manages on-demand engine
  portability for fresh Linux sandboxes and macOS: `installManagedEngine()` downloads and extracts
  the official `@opencode/cli` / GitHub release archive in pure TypeScript (`node:zlib`) with SHA
  verification and `--version` check into `managedOpencodePath()` (`0755`), without requiring `npm`
  or `tar`. `config.autoInstallEngine` enables automatic bootstrap when missing.
- `src/commands/auth.ts` (`focuscode auth [set|status|clear|login]`) manages optional API keys:
  `resolveApiKey()` / `resolveApiKeySync()` check `OPENCODE_API_KEY` → `~/.config/focuscode/auth.json`
  (`0600`) → `config.apiKey` (ignoring `"public"` / empty). Stored keys are forwarded to both
  `upstreamHeaders()` (`http` mode) and `engineEnv()` (`OPENCODE_API_KEY` in `opencode` mode).
- `src/engine/recovery.ts` implements `executeEngineWithRecovery` and `executeHttpWithRecovery`:
  strictly keeps the requested model fixed (never silently switches models), retries transient
  startup/5xx/timeout errors with jittered backoff, serializes egress rotation up to
  `maxRotations`, reconstructs context from `Session.messages` if `XDG_DATA_HOME` rotates
  mid-session, and optionally waits across bounded cooldowns when `--continuous` is enabled.
- `src/commands/run.ts` renders those events, maps `FreeUsageLimitError` / `provider.free-limit` to
  `FreeLimitError`, delegates recovery to `executeEngineWithRecovery` (preserving pending chat
  turns and avoiding duplicate streamed output on mid-turn retry), and wires optional `--critic`
  / `--critic-repair` verification.
- `src/commands/critic.ts` runs an isolated verification pass (`isolatedXdg: true`, `archived: true`)
  against the user prompt, observed tool executions, and primary reply, returning an honest
  `PASS`, `FAIL`, or `ERROR` report and optionally running a same-model repair pass
  (`--critic-repair`) with autonomous recovery (never silently exiting `0` when repair fails).
- `src/commands/bench.ts` (`focuscode bench`) gives each concurrent worker an isolated
  `XDG_DATA_HOME` directory and measures `raw-http` vs `opencode` pass rates, latency, tokens,
  per-model divergence (`--models` / `--all-models`), tool-use checks, and autonomous rotation
  recovery on the live egress without claiming unconditional unlimited access.
- `src/commands/quota.ts` checks raw HTTP status without poisoning `state.json` when
  `config.engine === "opencode"`, and with `--probe` (and optional `-m <model>`) runs a live
  `opencode` probe (`--archived`) against that exact model to record the real engine verdict
  (`ok` or `exhausted`) into file-locked `state.json`.
- `src/proxy.ts` and `src/commands/proxy.ts` (`focuscode proxy [start|stop|status]`) implement a
  local HTTP + HTTPS `CONNECT` forward proxy daemon (`127.0.0.1:4020`) so native `opencode`
  preserves its genuine Bun TLS fingerprint directly to `opencode.ai` while upstream tunnels
  switch dynamically across `proxyPool`, WARP, and Tor via `POST /_focuscode/rotate` and
  expose redacted telemetry at `GET /_focuscode/health`.
- `src/commands/opencode.ts` (`focuscode opencode`, aliased as `focuscode tui`) launches native
  `opencode` wired with `HTTPS_PROXY`/`HTTP_PROXY` pointing at `focuscode proxy` (respecting
  `--host`/`--port` parsed via `OPENCODE_VALUED`, or printing exports via `--print-env`),
  detecting `provider.free-limit` / `FreeUsageLimitError` on non-interactive runs to rotate
  egress on the exact same model and relaunch with `--continue`.
- `src/gateway.ts` and `src/commands/gateway.ts` (`focuscode gateway [start|stop|status]`) serve
  `/v1/chat/completions` (JSON and real incremental SSE with keepalives), `/v1/models`, and
  redacted `/health` using concurrent isolated `XDG_DATA_HOME` worker slots (serializing only
  egress rotation), preserving OpenAI `tools`/`tool_calls`, and supporting `--daemon` PID
  management.
- Sessions keep the client's session id (`engineId`) so `--continue` and `chat` resume properly,
  and `latestSession(cwd)` scopes strictly to `cwd`.

`config.engine = "http"` keeps the old direct path for real API keys.

## Proxy precedence and reset ladder

- Proxy resolution (`src/transport.ts` `resolveProxy`): `--proxy` → `state.proxy` (proven by
  `reset`) → `config.proxy` → `FOCUSCODE_PROXY` / `HTTPS_PROXY`; `--direct` disables all of them.
- `src/state.ts` adds file-locked `updateState()` plus `warpCooldownUntil` and per-proxy
  `egressHealth` tracking so concurrent `focuscode` processes do not clobber `state.json`.
- `src/egress/pool.ts` (`EgressPool`) tracks per-proxy health, cooldowns, and `seenExhaustedIps`
  across `config.proxyPool`, WARP, and Tor.
- `src/egress/reset.ts` and `src/egress/service.ts` implement the strict same-model rotation
  ladder (`proxyPool` → WARP → Tor `ControlPort`) with real-client verification
  (`engineQuotaProbe` against the exact target model, skipping already-seen exhausted IPs unless
  the pool is exhausted; `focuscode reset --force` bypasses the healthy-proxy short-circuit).
- `--max-rotations`, `--continuous` / `--no-continuous`, `--attempts`, `--warp-attempts`, and
  `--tor-attempts` are honoured across the recovery/reset paths.
- `src/egress/warp.ts` handles case-insensitive WARP mode detection (`proxy`/`warp`), rejects
  managed organization registrations, and applies exponential cooldowns (`warpCooldownUntil`)
  on Cloudflare registration/connect rate limits instead of destructively deleting registrations.
- `src/egress/tor.ts` adds persistent `ControlPort` cookie authentication (`SIGNAL NEWNYM` and
  dynamic `ExcludeExitNodes` for burned exit IPs), isolated fallback ports/directories when
  another Tor instance is running, PID ownership checks before cleanup, and bounded `tor.log`
  reads. `src/egress/service.ts` matches Tor proxies against `config.tor.httpPort`.
- `WARP_CLI`/`TOR_BINARY` set to a missing path disables that engine, which also keeps tests
  hermetic.

Everything in `cli/` is standalone: no Electron app, and no Bun runtime once compiled. (The
gitignored `build/` directory at repo root holds legacy Windows-only artifacts separate from
`cli/`.) The OpenCode client is required for the signed-out free tier because it is the only
client the gateway serves (auto-installable via `focuscode engine install`), while `focuscode auth set`
+ `engine: "http"` supports direct API key usage without `opencode`. Free quota remains bounded per
model and per egress/workspace.

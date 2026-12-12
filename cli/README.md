# FocusCode CLI

A terminal front end for the free OpenCode model tier, on Linux and macOS. It runs the agent
through the installed OpenCode client — the only client the free gateway serves — and owns
what that client does not: egress rotation (WARP, then Tor), free-window tracking, sessions,
optional self-critic verification (`--critic`), empirical benchmarking (`bench`), a local
OpenAI-compatible gateway, and a single command surface.

No Electron app. One compiled binary; Bun (`1.4.5`) is only needed to build or test it.

```
focuscode                          interactive agent
focuscode "explain the auth flow"  one-shot run
focuscode run --critic "..."       verify response with a self-critic pass
focuscode run -m big-pickle "..."  pick a model
focuscode quota --probe            real answer through the client
focuscode reset                    rotate and verify
focuscode bench --compare-raw      empirical raw-HTTP vs opencode check
focuscode gateway                  local OpenAI-compatible endpoint
focuscode doctor                   installation and connectivity checks
```

## Install

```bash
# the engine: the official client, which the free tier requires
npm i -g @opencode/cli

# focuscode itself, with Bun installed
./install.sh                 # builds a standalone binary into ~/.local/bin/focuscode

# or build only
bash ./build.sh              # current machine
bash ./build.sh --all        # darwin-arm64, darwin-x64, linux-x64, linux-arm64
```

The build produces standalone binaries in `cli/dist/`. Copy `focuscode-<target>` anywhere and
run it; no runtime is required. During development, `bin/focuscode` runs the TypeScript source
with Bun.

## How the free tier actually works

The signed-out free tier is served **only to the OpenCode client**. Requests that carry the
same body, the same headers, the same OAuth token, and the same `Bearer public` credential —
replayed from curl, from Bun, or even from inside the client's own process — are answered with
`429 FreeUsageLimitError`, while the client's own model call on the same address can return a
completion. The gate is not the token, the project id, the session id, the body shape, or the
IP; it is the client's transport.

Free usage is still **metered**, not unconditionally unlimited:

- limits apply per egress/workspace and per model (for example, `big-pickle` can hit
  `provider.free-limit` while `seaglass-alpha-free` on the same IP still answers);
- windows reopen at UTC midnight (`retry-after` reports the remaining window);
- WARP rotation requires an unmanaged registration, and individual Tor exit nodes may already
  be rate-limited.

So focuscode does not pretend to be the client. It:

- finds the installed `opencode` binary (`PATH`, `FOCUSCODE_OPENCODE`, or `config.enginePath`);
- runs each turn as `opencode run --standalone --format json --model opencode/<id>`, which
  gives real streaming text, the client's own tool loop, token usage, and a resumable session id;
- rotates the egress (WARP, then Tor), verifies with real answers, and retries on the client's
  free-limit message;
- keeps its own sessions, config, state, self-critic pass, benchmark runner, and local gateway.

`focuscode config set engine http` switches to calling
`https://opencode.ai/inference/openai/v1/chat/completions` directly, which is only useful with a
real API key in `OPENCODE_API_KEY`.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the code paths.

## Reset prerequisites

`focuscode reset` uses whatever is installed; you only need one of these.

**WARP** (best on both platforms):

```bash
# macOS
brew install --cask cloudflare-warp

# Linux (Cloudflare's repository)
# https://pkg.cloudflareclient.com
```

A managed WARP registration (an organization login) cannot be rotated; the CLI detects this
and falls through to Tor. In proxy mode the CLI reads the port from
`warp-cli -j settings` (default 40000). In tunnel mode it needs no proxy at all. If WARP is
off, the reset switches it to proxy mode.

**Tor**:

```bash
brew install tor                 # macOS
sudo apt install tor             # Debian/Ubuntu
sudo dnf install tor             # Fedora
sudo pacman -S tor               # Arch
```

The CLI starts its own tor on port 9250 with `--SocksPort 0` and `--HTTPTunnelPort 9250`
(HTTP proxies are used because a SOCKS proxy breaks the OpenCode engine bridge — the same
reason `console-script.ts` uses an HTTP tunnel port). It does not touch a tor you started
yourself.

## Commands

### `focuscode` / `focuscode chat`

Interactive agent with streaming, reasoning display, tool calls, and sessions. Accepts an
optional initial prompt (`focuscode chat "summarize this repo"`).

```
/model [id]   show or switch model
/models       list free chat models
/reset        rotate the egress now
/status       proxy, egress, quota, window
/new          new session
/yolo         toggle auto-approval
/session      session id and title
/clear        clear the terminal
/exit, /quit  quit
/help         list slash commands
```

In the default `opencode` engine mode, tools are the OpenCode client's own (`bash`/`shell`,
`read`, `write`, `edit`, `glob`, `grep`, `list`, `webfetch`, etc.). FocusCode spawns `opencode`
non-interactively (`stdio: ["ignore", ...]`), so `--yolo` (or `/yolo` in chat, or `config.yolo`)
is required to pass `--auto` for writes and shell commands; without `--yolo`, the engine cannot
prompt on stdin. In direct `http` mode (`focuscode config set engine http`), interactive `chat`
prompts in the terminal before writes and shell commands unless `--yolo` is set, while
non-interactive `run` denies them by default. Use `--yolo=false` to override `config.yolo: true`.

### `focuscode run`

```bash
focuscode run "summarize this repo"
focuscode run --yolo "run the tests and fix the failures"
focuscode run --critic "audit auth.ts"
focuscode run --critic --critic-repair "write a safe parser"
echo "explain main.ts" | focuscode run
focuscode run --prompt "-dash-leading prompt"
focuscode run --json "what is 2+2"        # structured result (includes critic report if enabled)
focuscode run --session ses_abc "continue"
focuscode run --continue "..."
```

On `FreeUsageLimitError` / `provider.free-limit`, `run` prints the refusal, calls the reset
ladder (up to 2 rotations per turn), and retries. `--no-reset` turns that off; the command
exits 3 with the retry window.

**Self-critic (`--critic`, `--critic-repair`)**: `--critic` (or `critic.enabled`) runs a
post-turn verification pass against the prompt, observed tool outputs, and primary reply,
reporting `PASS`, `FAIL`, or `ERROR` with concrete findings. `--critic-repair` (or
`critic.repair`) runs a targeted repair pass when the critic returns `FAIL` and re-verifies.

### `focuscode models`

```bash
focuscode models                 # free chat models from the live catalog
focuscode models --all           # every zero-cost model (image, video, audio too)
focuscode models --probe         # add quota state per model (sequentially through engine)
focuscode models --json
```

The catalog is `https://opencode.ai/inference/v1/models`, filtered to `cost.text.input.price
= 0`. If it is unreachable, the built-in list is used and the source is reported.

### `focuscode quota`

```
egress      203.0.113.7 (IN/BOM)
engine      opencode 2.5.1 · /usr/local/bin/opencode
model       big-pickle
app check   answered · OK
address     exhausted (HTTP 429)
retry-after 33680s
free window 2026-12-12T00:00:00Z (in 9h 21m)
```

In default `opencode` mode, `quota` checks the raw gateway without poisoning `state.json`;
`quota --probe` asks `opencode` for a real answer (with `--archived`) and records the real
engine verdict (`ok` or `exhausted`) in `state.json`. Exit 0 when free usage works, 2 when
exhausted/blocked, 1 on error.

### `focuscode reset`

```
focuscode reset
focuscode reset --warp-only
focuscode reset --tor-only
focuscode reset --attempts 5
focuscode reset --warp-attempts 3 --tor-attempts 5
focuscode reset --json
```

Writes the proven proxy to state; later commands use it automatically. A successful reset
clears the failed-reset marker; a failed reset records it and reports the reopen time. If Tor
is the working engine it keeps running in the background and is stopped when a later reset
switches to WARP or fails.

### `focuscode bench`

Empirical end-to-end and quota benchmark (reports measured pass rates without claiming
unconditional unlimited access):

```bash
focuscode bench --compare-raw --runs 3
focuscode bench --models big-pickle,seaglass-alpha-free --runs 4 --concurrency 2
focuscode bench --tool-use --reset --attempts 2 --json
```

Options: `--runs <n>`, `--concurrency <n>`, `--models <csv|all>`, `--tool-use` (verifies tool
execution against a generated nonce file), `--compare-raw` (compares raw `Bearer public` HTTP
against `opencode` on the same egress IP), `--reset` / `--no-reset`, `--attempts <n>`,
`--timeout <sec>` (default `90`), `--proxy <url>`, `--direct`, and `--json`.

### `focuscode gateway`

A local OpenAI-compatible server backed by the free tier:

```bash
focuscode gateway --port 4010
# then:
curl http://127.0.0.1:4010/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"big-pickle","messages":[{"role":"user","content":"hi"}]}'
```

Endpoints: `POST /v1/chat/completions`, `GET /v1/models`, `GET /health` (proxy credentials are
redacted). In `opencode` mode, `stream: true` emits real incremental SSE deltas with periodic
keepalive comments; engine/upstream execution and rotation are serialized so concurrent
requests queue safely and up to 2 rotations + retries are attempted on free-limit errors. `--key`
requires a bearer token; the default binds to 127.0.0.1 only.

### `focuscode status`, `doctor`, `config`, `sessions`, `help`

`status` prints the resolved proxy (credentials redacted), last egress, quota record, reset
window, WARP/Tor availability, and paths. `doctor` checks the platform, state directory, WARP,
Tor, proxy, trace, catalog, the raw gateway, the engine, and (with `--probe`) a real answer
through the client (or `--offline` to skip network checks). `config list/get/set/path/reset`
inspects and validates `~/.config/focuscode/config.json`. `sessions list/show/rm` manages
transcripts. `focuscode help [command]` or `focuscode <command> --help` prints per-command help.

## Configuration

`~/.config/focuscode/config.json` (XDG-aware). Defaults:

```json
{
  "baseUrl": "https://opencode.ai/inference/openai/v1",
  "catalogUrl": "https://opencode.ai/inference/v1/models",
  "apiKey": "public",
  "userAgent": "opencode/latest/2.5.1/opencode",
  "model": null,
  "models": ["big-pickle", "deepseek-v4.1-flash-free", "..."],
  "proxy": null,
  "autoReset": true,
  "engine": "opencode",
  "enginePath": null,
  "agent": null,
  "yolo": false,
  "maxSteps": 24,
  "historyChars": 400000,
  "gateway": { "host": "127.0.0.1", "port": 4010, "key": null },
  "reset": { "warpAttempts": 3, "torAttempts": 3, "verifyAttempts": 3 },
  "tor": { "httpPort": 9250 },
  "warp": { "proxyPort": 40000 },
  "critic": { "enabled": false, "repair": false }
}
```

Proxy precedence: `--proxy` → state proxy proven by `reset` → `config.proxy` →
`FOCUSCODE_PROXY`/`HTTPS_PROXY`. `--direct` bypasses all of them.

`engine` chooses the transport: `opencode` (default) drives the installed client; `http` posts
to `baseUrl` directly and needs a real key in `OPENCODE_API_KEY`/`apiKey`. `enginePath` pins the
binary, `agent` selects the client's agent profile.

`OPENCODE_API_KEY`, when set, overrides `apiKey` from the config for the direct transport.

## Platform notes

- Linux and macOS only; legacy Windows desktop files live at the repository root.
- The binary is self-contained; `reset` shells out to `warp-cli`/`tor` only when you ask it to.
- State/logs live under `~/.local/state/focuscode`, sessions under
  `~/.local/share/focuscode`, config under `~/.config/focuscode`.

## Development

```bash
cd cli
bun install --frozen-lockfile
bunx tsc --noEmit
bun test
bun run src/index.ts --help
bash ./build.sh
```

Tests use local fake OpenAI/engine servers; no network or quota is consumed.

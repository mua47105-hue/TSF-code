# FocusCode CLI

A terminal front end for the free OpenCode model tier, on Linux and macOS. It runs the agent
through the installed OpenCode client — the only client the free gateway serves — and owns
what that client does not: strict same-model autonomous egress rotation (`proxyPool` → WARP →
Tor `ControlPort`), per-worker `XDG_DATA_HOME` isolation, a local HTTP/CONNECT proxy daemon
(`focuscode proxy`), an auto-recovering `opencode` wrapper (`focuscode opencode`), free-window
tracking, sessions, optional self-critic verification (`--critic`), empirical benchmarking
(`bench`), a concurrent OpenAI-compatible gateway, and a single command surface.

No Electron app. One compiled binary; Bun (`1.4.5`) is only needed to build or test it.

```
focuscode                          interactive agent
focuscode "explain the auth flow"  one-shot run
focuscode engine install           install managed opencode binary (~/.local/share/focuscode/bin/opencode)
focuscode auth set                 paste & store an OpenCode / platform API key (0600)
focuscode run -m deepseek-v4.1-flash-free --max-rotations 6 "..."  strict same-model recovery
focuscode run --critic "..."       verify response with a self-critic pass
focuscode quota -m big-pickle --probe  real answer through the client for one model
focuscode reset -m big-pickle      rotate and verify against that exact model
focuscode reset --force -m big-pickle  force rotation even when current proxy is healthy
focuscode proxy start --daemon     local HTTP/CONNECT forward proxy (port 4020)
focuscode opencode -m ... -- ...   launch native opencode with auto-rotation
focuscode tui -m ... -- ...        alias for `focuscode opencode`
focuscode bench --compare-raw      empirical raw-HTTP vs opencode check
focuscode gateway start --daemon   concurrent OpenAI-compatible endpoint
focuscode doctor                   installation and connectivity checks
```

## Install

```bash
# focuscode itself, with Bun installed
./install.sh                 # builds a standalone binary into ~/.local/bin/focuscode

# or build only
bash ./build.sh              # current machine
bash ./build.sh --all        # darwin-arm64, darwin-x64, linux-x64, linux-arm64

# the engine: install the managed opencode client on Linux sandboxes or macOS (no global npm needed)
focuscode engine install
# or install globally via npm:
npm i -g @opencode/cli
```

Note: A gitignored `build/` directory at the repo root holds legacy Windows artifacts (`focuscode.exe`, `focuscode.version`, `focuscode.brand`); Linux and macOS builds live exclusively under `cli/dist/` and `~/.local/bin/focuscode`.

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

- finds the installed `opencode` binary (`config.enginePath`, `FOCUSCODE_OPENCODE`, `PATH`, `~/.local/share/focuscode/bin/opencode` from `focuscode engine install`, or `~/.opencode/bin/opencode`);
- runs each turn as `opencode run --standalone --format json --model opencode/<id>`, isolating
  `XDG_DATA_HOME` per concurrent worker so parallel invocations never collide on OpenCode's
  SQLite database;
- rotates the egress (`config.proxyPool` → WARP with rate-limit cooldown tracking → persistent
  Tor `ControlPort` `NEWNYM` + `ExcludeExitNodes`), verifies strictly against the user's
  chosen model (never silently switching models), and retries on the client's free-limit
  message up to `--max-rotations` (plus bounded cooldown waiting with `--continuous`);
- keeps its own sessions, config, file-locked state, self-critic pass, benchmark runner,
  HTTP/CONNECT forward proxy daemon, `opencode` wrapper, and local gateway.

`focuscode auth set` stores an OpenCode / platform API key (with masked terminal paste) in `~/.config/focuscode/auth.json` (`0600`), and `OPENCODE_API_KEY` overrides it. Any stored non-`"public"` key is forwarded to both `opencode` mode (`OPENCODE_API_KEY`) and direct `http` mode (`focuscode config set engine http`, which talks to `https://opencode.ai/inference/openai/v1/chat/completions` directly without needing `opencode`).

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

The CLI manages a private Tor instance with `--SocksPort 0`, `--HTTPTunnelPort` (default
`9250`), and `--ControlPort` with cookie authentication so subsequent rotations can issue
`SIGNAL NEWNYM` and add burned exit IPs to `ExcludeExitNodes` without a full cold restart
(HTTP proxies are used because a SOCKS proxy breaks the OpenCode engine bridge). If another
`focuscode` Tor instance is already running, it falls back safely to an isolated data directory
and free port, and it does not touch a Tor daemon you started yourself.

**Custom proxy pool (`config.proxyPool`)**:

You can also configure one or more upstream proxies (`http://`, `https://`, or `socks5://`)
that are tried before WARP and Tor:

```bash
focuscode config set proxyPool "http://127.0.0.1:8080,http://127.0.0.1:8081"
```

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

On `FreeUsageLimitError` / `provider.free-limit`, `run` prints the refusal, calls the
autonomous recovery engine (`proxyPool` → WARP → Tor `ControlPort`, up to `--max-rotations`,
default `6`), and retries strictly on the **same model** (FocusCode never silently switches
your chosen model). `--continuous` keeps waiting across bounded cooldowns if every rotation
engine is temporarily exhausted; `--no-reset` disables automatic rotation and exits `3` with
the retry window. In `chat`, pending user turns are preserved and conversation context is
reconstructed if an isolated `XDG_DATA_HOME` identity switch is needed mid-session.

**Self-critic (`--critic`, `--critic-repair`)**: `--critic` (or `critic.enabled`) runs an
isolated post-turn verification pass against the prompt, observed tool outputs, and primary
reply, reporting `PASS`, `FAIL`, or `ERROR` with concrete findings. `--critic-repair` (or
`critic.repair`) runs a targeted repair pass on the exact same model when the critic returns
`FAIL` and re-verifies, returning a non-zero exit code if repair fails due to quota/upstream
errors.

### `focuscode models`

```bash
focuscode models                 # free chat models from the live catalog
focuscode models --all           # every zero-cost model (image, video, audio too)
focuscode models --probe         # probe models concurrently in isolated XDG dirs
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
`quota --probe` (or `quota -m deepseek-v4.1-flash-free --probe`) asks `opencode` for a real
answer against that exact target model (with `--archived`) and records the real engine verdict
(`ok` or `exhausted`) in `state.json`. Exit 0 when free usage works, 2 when exhausted/blocked,
1 on error.

### `focuscode reset`

```
focuscode reset
focuscode reset -m deepseek-v4.1-flash-free
focuscode reset --force
focuscode reset --warp-only
focuscode reset --tor-only
focuscode reset --attempts 5
focuscode reset --warp-attempts 3 --tor-attempts 5
focuscode reset --json
```

Tries healthy `config.proxyPool` entries, then WARP (respecting `warpCooldownUntil` backoff on
registration rate limits), then Tor (`ControlPort` `NEWNYM` excluding burned exit IPs, or a
fresh Tor instance) and probes strictly against `-m <model>` when specified. Pass `--force` to
rotate even when the active proxy still passes quota checks. Writes the proven
proxy to file-locked `state.json`; later commands use it automatically.

### `focuscode bench`

Empirical end-to-end and quota benchmark (reports measured pass rates without claiming
unconditional unlimited access):

```bash
focuscode bench --compare-raw --runs 3
focuscode bench --models big-pickle,deepseek-v4.1-flash-free --runs 4 --concurrency 2
focuscode bench --all-models --concurrency 3 --json
focuscode bench --tool-use --reset --max-rotations 6 --json
```

Concurrent workers run with isolated `XDG_DATA_HOME` directories so parallel `opencode`
processes never collide on OpenCode's SQLite DB. Options: `--runs <n>`, `--concurrency <n>`,
`-m`/`--model <id>`, `--models <csv|all>`, `--all-models`, `--tool-use` (verifies tool execution against a generated
nonce file), `--compare-raw` (compares raw `Bearer public` HTTP against `opencode` on the same
egress IP), `--reset` / `--no-reset`, `--max-rotations <n>`, `--continuous` / `--no-continuous`,
`--attempts <n>`, `--timeout <sec>` (default `90`), `--proxy <url>`, `--direct`, and `--json`.

### `focuscode proxy`, `focuscode opencode`, and `focuscode tui`

`focuscode proxy` runs a local HTTP + HTTPS `CONNECT` forward proxy daemon (`127.0.0.1:4020`)
so native `opencode` keeps its genuine TLS fingerprint directly to `opencode.ai` while upstream
tunnels switch dynamically across `proxyPool`, WARP, and Tor:

```bash
focuscode proxy start --daemon --port 4020
focuscode proxy status --json
focuscode proxy stop
```

Non-CONNECT requests to the proxy port expose control endpoints:
- `GET /_focuscode/health` — redacted active upstream egress and tunnel counters
- `POST /_focuscode/rotate` — triggers serialized egress rotation and switches subsequent tunnels

`focuscode opencode` (and its alias `focuscode tui`) launches the native `opencode` binary wired to an embedded or running
`focuscode proxy` (`HTTPS_PROXY`/`HTTP_PROXY=http://127.0.0.1:<port>`,
`NO_PROXY=127.0.0.1,localhost,::1`) and watches for `provider.free-limit` /
`FreeUsageLimitError` to trigger strict same-model rotation + `--continue` relaunch on
non-interactive runs:

```bash
focuscode opencode -m deepseek-v4.1-flash-free --max-rotations 6 -- run "explain this repo"
focuscode opencode --host 127.0.0.1 --port 4020 -- run "hello"
focuscode tui -m deepseek-v4.1-flash-free
focuscode opencode --print-env        # shell exports for restricted sandboxes or custom scripts
```

Note for sandboxes: if the environment does not have `opencode` preinstalled, run
`focuscode engine install` first (or use `focuscode auth set` + `focuscode config set engine http`).
If the sandbox restricts local daemon sockets, WARP, or Tor, use
`focuscode opencode --print-env` with an external `--proxy` / `config.proxyPool`, or run
`focuscode run --no-reset` for fail-fast exit `3` reporting.

### `focuscode engine` and `focuscode auth`

```bash
focuscode engine status               # show detected opencode binary, version, and managed path
focuscode engine install [--force]    # install official opencode binary into ~/.local/share/focuscode/bin/
focuscode engine path                 # print resolved opencode binary path

focuscode auth set [key]              # store API key in ~/.config/focuscode/auth.json (masked TTY paste if omitted)
focuscode auth status [--json]        # show credential source (OPENCODE_API_KEY / auth.json / config) & masked key
focuscode auth clear                  # remove stored API key from auth.json
focuscode auth login                  # launch `opencode auth login` interactively (or guide `auth set`)
```

### `focuscode gateway`

A local OpenAI-compatible server backed by the free tier:

```bash
focuscode gateway start --daemon --port 4010
# then:
curl http://127.0.0.1:4010/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"big-pickle","messages":[{"role":"user","content":"hi"}]}'
focuscode gateway status --json
focuscode gateway stop
```

Endpoints: `POST /v1/chat/completions`, `GET /v1/models`, `GET /health` (proxy credentials are
redacted). Concurrent requests run in isolated `XDG_DATA_HOME` worker slots (only egress
rotation is serialized), preserve OpenAI `tools` / `tool_calls`, emit real incremental SSE
deltas in `opencode` mode, and rotate egress up to `--max-rotations` (or wait with
`--continuous`) without ever switching the requested model. `--key` requires a bearer token;
the default binds to `127.0.0.1` only.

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
  "proxyPool": [],
  "maxRotations": 6,
  "continuous": false,
  "proxyServer": { "host": "127.0.0.1", "port": 4020 },
  "autoReset": true,
  "engine": "opencode",
  "enginePath": null,
  "autoInstallEngine": false,
  "agent": null,
  "yolo": false,
  "maxSteps": 24,
  "historyChars": 400000,
  "gateway": { "host": "127.0.0.1", "port": 4010, "key": null },
  "reset": { "warpAttempts": 3, "torAttempts": 3, "verifyAttempts": 1 },
  "tor": { "httpPort": 9250 },
  "warp": { "proxyPort": 40000 },
  "critic": { "enabled": false, "repair": false }
}
```

Proxy precedence: `--proxy` → state proxy proven by `reset` → `config.proxy` →
`FOCUSCODE_PROXY`/`HTTPS_PROXY`. `--direct` bypasses all of them.

`engine` chooses the transport: `opencode` (default) drives the installed client; `http` posts
to `baseUrl` directly and needs a real key in `OPENCODE_API_KEY`, `~/.config/focuscode/auth.json`
(`focuscode auth set`), or `config.apiKey`. `enginePath` pins the binary, `autoInstallEngine`
controls automatic bootstrap, and `agent` selects the client's agent profile.

`OPENCODE_API_KEY` takes precedence over `auth.json` (`focuscode auth set`) and `config.apiKey`
for both `http` mode and `opencode` mode.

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

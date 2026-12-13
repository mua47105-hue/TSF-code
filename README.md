# FocusCode

A standalone terminal CLI (`cli/`) for the free OpenCode model tier on Linux and macOS. It drives the installed OpenCode client (`opencode`) — the only client the signed-out free gateway serves — and owns autonomous, strict same-model egress rotation (`proxyPool` → WARP → Tor `ControlPort`), per-worker `XDG_DATA_HOME` isolation, a local HTTP/CONNECT proxy daemon (`focuscode proxy`), an auto-recovering `opencode` wrapper (`focuscode opencode`), free-window tracking, sessions, optional self-critic verification (`--critic`), empirical benchmarking (`bench`), and a concurrent OpenAI-compatible gateway (`focuscode gateway`).

No Electron app. The compiled CLI binary is self-contained; Bun (`1.4.5`) is only needed to build or run tests.

## Repository layout

- `cli/` — Active FocusCode CLI source, tests, build/install scripts, and [CLI documentation](cli/README.md) ([architecture notes](cli/ARCHITECTURE.md)). Compiles to standalone Linux and macOS binaries (`focuscode-linux-x64`, `focuscode-linux-arm64`, `focuscode-darwin-x64`, `focuscode-darwin-arm64`).
- `build/` — Local gitignored Windows-only build output directory (e.g., `build/focuscode.exe`, `build/focuscode.version`, `build/focuscode.brand` from the legacy Windows toolchain); separate from `cli/` and not used on Linux or macOS.
- `.github/workflows/` — GitHub Actions CI (`ci.yml`) and cross-platform binary release (`release.yml`).
- `src/`, `tools/`, `build.bat`, `run.bat`, `push.bat`, `update.bat`, `update.ts` — Legacy Windows desktop app and PowerShell reset scripts kept at root; separate from `cli/`.

## Install

The signed-out free tier requires the official OpenCode client (`opencode`). On a fresh Linux sandbox or macOS machine without `opencode` preinstalled, FocusCode can install it directly into `~/.local/share/focuscode/bin/opencode` (no global `npm` required):

```bash
focuscode engine install         # downloads and verifies the official opencode binary
```

Alternatively, install it globally with `npm i -g @opencode/cli`, or paste an API key/token via `focuscode auth set` and use direct `http` mode (`focuscode config set engine http`) with no `opencode` binary at all.

Then install FocusCode one of two ways:

**Download a release binary** for your platform from the Releases page (`focuscode-darwin-arm64`, `focuscode-darwin-x64`, `focuscode-linux-x64`, `focuscode-linux-arm64`), make it executable, and place it on your `PATH`:

```bash
chmod +x focuscode-darwin-arm64
mv focuscode-darwin-arm64 ~/.local/bin/focuscode
```

**Or build and install locally** with Bun (`1.4.5`):

```bash
cd cli
bun install
./install.sh                 # builds and installs into ~/.local/bin/focuscode
```

## Quickstart

```bash
focuscode                          # interactive agent
focuscode "explain the auth flow"  # one-shot run
focuscode engine install           # install managed opencode binary (great for fresh Linux sandboxes)
focuscode auth set                 # paste & store an OpenCode / platform API key (chmod 0600)
focuscode run -m deepseek-v4.1-flash-free --max-rotations 6 "..."  # strict same-model recovery
focuscode run --critic "audit auth.ts"          # verify answer with self-critic pass
focuscode run --critic --critic-repair "..."    # verify and repair failed checks
focuscode models --probe           # check free models concurrently via isolated XDG dirs
focuscode quota -m deepseek-v4.1-flash-free --probe  # probe a specific model
focuscode reset -m deepseek-v4.1-flash-free          # rotate egress (proxyPool -> WARP -> Tor) and verify
focuscode reset --force -m deepseek-v4.1-flash-free  # force rotation even if current proxy is healthy
focuscode proxy start --daemon     # local HTTP/CONNECT forward proxy (port 4020)
focuscode opencode -m deepseek-v4.1-flash-free -- run "hello"  # wrap native opencode with auto-rotation
focuscode tui -m deepseek-v4.1-flash-free           # alias for `focuscode opencode`
focuscode bench --compare-raw --runs 3          # empirical raw-HTTP vs opencode check
focuscode gateway start --daemon --port 4010    # concurrent OpenAI-compatible endpoint
focuscode doctor                   # installation and connectivity checks
```

## How quota, `opencode`, and raw HTTP actually behave

- **Client-gated transport**: The signed-out free tier (`Authorization: Bearer public`) is served only to the official `opencode` client. Replaying identical headers and JSON bodies over raw HTTP (`curl` or `fetch`) returns `HTTP 429 FreeUsageLimitError` even on the exact same egress IP where `opencode` succeeds.
- **Not unconditionally unlimited**: Free usage is metered per egress/workspace and per model, with windows reopening at UTC midnight (`retry-after`). Exhaustion is also per-model — one model (for example `big-pickle`) can return `provider.free-limit` while another free model on the same egress still answers. FocusCode **never** silently switches your chosen model during recovery.
- **Autonomous egress rotation & isolation**: On a free-limit error, `focuscode reset` (or automatic rotation up to `--max-rotations`, default 6) rotates through `config.proxyPool` → Cloudflare WARP (`warp-cli`, with cooldown backoff on Cloudflare registration rate limits) → a persistent Tor instance using `ControlPort` (`SIGNAL NEWNYM` + `ExcludeExitNodes` for burned exits), then verifies against the **exact target model**. Concurrent workers (`bench`, `gateway`, `models --probe`, `critic`) isolate `XDG_DATA_HOME` per worker so parallel `opencode --standalone` runs do not collide on OpenCode's SQLite database. Managed/organization WARP registrations cannot be rotated, and individual Tor exits or upstream proxies may already be rate-limited; `--continuous` waits across cooldowns instead of exiting immediately, while restricted sandboxes without WARP/Tor/proxyPool exit `3` honestly when quota is exhausted.
- **Transparent proxy & native wrapper**: `focuscode proxy` runs a local HTTP/CONNECT tunnel (`127.0.0.1:4020`) so native `opencode` keeps its genuine Bun TLS fingerprint while upstream tunnels rotate behind it (`GET /_focuscode/health`, `POST /_focuscode/rotate`). `focuscode opencode` wires `HTTPS_PROXY`/`HTTP_PROXY` to that proxy and relaunches non-interactive runs with `--continue` on `provider.free-limit` (or `--print-env` for sandbox/shell exports).
- **Direct HTTP mode & API keys**: Use `focuscode auth set` (interactive masked paste saved to `~/.config/focuscode/auth.json` with mode `0600`) or `OPENCODE_API_KEY` to supply a real API key. Stored non-`"public"` keys are forwarded to both `opencode` (`OPENCODE_API_KEY`) and direct `http` mode (`focuscode config set engine http`, which talks directly to `https://opencode.ai/inference/openai/v1` without needing an `opencode` binary).

Linux and macOS only; see [cli/README.md](cli/README.md) for the full command reference, configuration, and reset prerequisites.

## Development and CI/Release

```bash
cd cli
bun install --frozen-lockfile
bunx tsc --noEmit
bun test
bash ./build.sh --all
```

Unit tests (`cli/test/*.test.ts`) use local fake HTTP servers and mock `opencode` scripts, so `bun test` consumes no network or quota.

- **CI (`.github/workflows/ci.yml`)**: Runs on pushes and pull requests with pinned Bun `1.4.5`, executes `tsc --noEmit` and `bun test`, builds `focuscode-linux-x64` via `bash ./build.sh`, and runs an offline Linux binary smoke suite (`--version`, `help`, `bench --help`, `proxy --help`, `opencode --help`, `auth --help`, `engine --help`, `tui --help`, `doctor --offline`, `status --json`, and `run --json --yolo` against a fake `opencode`).
- **Release (`.github/workflows/release.yml`)**: Runs on `v*` tags or manual `workflow_dispatch` (`tag` input), validates that the tag matches `cli/package.json` and `cli/src/version.ts`, runs typecheck + tests, builds all four target binaries via `bash ./build.sh --all`, and publishes them to GitHub Releases.

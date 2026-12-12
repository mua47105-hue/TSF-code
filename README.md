# FocusCode

A standalone terminal CLI (`cli/`) for the free OpenCode model tier on Linux and macOS. It drives the installed OpenCode client (`opencode`) — the transport the signed-out free gateway serves — and owns egress rotation (WARP, then Tor), free-window tracking, sessions, optional self-critic verification (`--critic`), empirical benchmarking (`bench`), and a local OpenAI-compatible gateway.

No Electron app. The compiled CLI binary is self-contained; Bun (`1.4.5`) is only needed to build or run tests.

## Repository layout

- `cli/` — Active FocusCode CLI source, tests, build/install scripts, and [CLI documentation](cli/README.md) ([architecture notes](cli/ARCHITECTURE.md)).
- `.github/workflows/` — GitHub Actions CI (`ci.yml`) and cross-platform binary release (`release.yml`).
- `src/`, `tools/`, `build.bat`, `run.bat`, `push.bat`, `update.bat`, `update.ts` — Legacy Windows desktop app and PowerShell reset scripts kept at root; separate from `cli/`.

## Install

The signed-out free tier requires the official OpenCode client:

```bash
npm i -g @opencode/cli
```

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
focuscode run --critic "audit auth.ts"          # verify answer with self-critic pass
focuscode run --critic --critic-repair "..."    # verify and repair failed checks
focuscode models --probe           # check free models through the engine
focuscode quota --probe            # real quota check through opencode
focuscode reset                    # rotate egress (WARP -> Tor) and verify
focuscode bench --compare-raw --runs 3          # empirical raw-HTTP vs opencode check
focuscode gateway --port 4010      # local OpenAI-compatible endpoint
focuscode doctor                   # installation and connectivity checks
```

## How quota, `opencode`, and raw HTTP actually behave

- **Client-gated transport**: The signed-out free tier (`Authorization: Bearer public`) is served only to the official `opencode` client. Replaying identical headers and JSON bodies over raw HTTP (`curl` or `fetch`) returns `HTTP 429 FreeUsageLimitError` even on the exact same egress IP where `opencode` succeeds.
- **Not unconditionally unlimited**: Free usage is metered per egress/workspace and per model, with windows reopening at UTC midnight (`retry-after`). Exhaustion is also per-model — one model (for example `big-pickle`) can return `provider.free-limit` while another free model on the same egress still answers.
- **Egress rotation**: On a free-limit error, `focuscode reset` (or automatic rotation unless `--no-reset` is set) rotates Cloudflare WARP (`warp-cli`) or falls back to a private Tor HTTP tunnel (`tor`), then verifies with real engine probes. Managed/organization WARP registrations cannot be rotated, and individual Tor exit nodes may already be rate-limited.
- **Direct HTTP mode**: Setting `focuscode config set engine http` bypasses `opencode` and sends requests directly to `https://opencode.ai/inference/openai/v1`, which is only useful when you provide a real API key via `OPENCODE_API_KEY` (or `apiKey`).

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

- **CI (`.github/workflows/ci.yml`)**: Runs on pushes and pull requests with pinned Bun `1.4.5`, executes `tsc --noEmit` and `bun test`, builds `focuscode-linux-x64` via `bash ./build.sh`, and runs an offline Linux binary smoke suite (`--version`, `help`, `bench --help`, `doctor --offline`, `status --json`, and `run --json --yolo` against a fake `opencode`).
- **Release (`.github/workflows/release.yml`)**: Runs on `v*` tags or manual `workflow_dispatch` (`tag` input), validates that the tag matches `cli/package.json` and `cli/src/version.ts`, runs typecheck + tests, builds all four target binaries via `bash ./build.sh --all`, and publishes them to GitHub Releases.

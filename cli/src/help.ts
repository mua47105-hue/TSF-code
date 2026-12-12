import { color } from "./log"
import { VERSION } from "./version"

const COMMAND_HELP: Record<string, () => string> = {
  run: () => `${color.bold("focuscode run")} ${color.dim("— run a one-shot prompt (reads stdin when no prompt is given)")}

${color.bold("USAGE")}
  focuscode run [options] [prompt...]
  focuscode [options] <prompt...>

${color.bold("OPTIONS")}
  -m, --model <id>        model to use (opencode/<id> also accepted)
  -s, --session <id>      continue or create a specific session
  -c, --continue          continue the newest session in --cwd
  -C, --cwd <dir>         working directory (default: current directory)
      --prompt <text>     explicit prompt (can start with dashes)
      --max-steps <n>     agent step limit for the direct http transport
      --timeout <sec>     turn / critic timeout in seconds
      --yolo              auto-approve writes and shell commands (--yolo=false disables)
      --critic            verify the primary answer for accuracy and completeness
      --critic-repair     run a targeted repair pass if the critic returns FAIL
      --no-reset          disable automatic egress rotation on free-limit errors
      --reset             enable automatic egress rotation
      --attempts <n>      override WARP and Tor rotation attempts
      --warp-attempts <n> override WARP rotation attempts
      --tor-attempts <n>  override Tor rotation attempts
      --proxy <url>       use this HTTP proxy
      --direct            ignore state/config/environment proxies
      --json              machine-readable JSON output
      --quiet             suppress progress lines
      --debug             verbose logs
`,

  chat: () => `${color.bold("focuscode chat")} ${color.dim("— interactive agent session")}

${color.bold("USAGE")}
  focuscode chat [options] [initial prompt...]

${color.bold("OPTIONS")}
  -m, --model <id>        model to use
  -s, --session <id>      continue or create a specific session
  -c, --continue          continue the newest session in --cwd
  -C, --cwd <dir>         working directory
      --max-steps <n>     agent step limit for the direct http transport
      --timeout <sec>     turn / critic timeout in seconds
      --yolo              auto-approve tool calls (--yolo=false disables)
      --critic            verify each reply with the self-critic pass
      --critic-repair     repair replies that fail self-critic verification
      --no-reset          disable automatic egress rotation
      --attempts <n>      override WARP and Tor rotation attempts
      --warp-attempts <n> override WARP rotation attempts
      --tor-attempts <n>  override Tor rotation attempts
      --proxy <url>       use this HTTP proxy
      --direct            ignore state/config/environment proxies

${color.bold("SLASH COMMANDS")}
  /model [id]   show or switch the model
  /models       list free chat models
  /reset        rotate the egress now
  /status       show proxy, quota, and session
  /new          start a new session
  /yolo         toggle auto-approval for tools
  /session      show the current session id
  /clear        clear the terminal
  /exit, /quit  quit
  /help         list slash commands
`,

  models: () => `${color.bold("focuscode models")} ${color.dim("— list free models and optionally probe quota")}

${color.bold("USAGE")}
  focuscode models [--all] [--probe] [--json] [--proxy <url> | --direct]

${color.bold("OPTIONS")}
      --all               include non-chat free models from the catalog
      --probe             probe each model sequentially through the active transport
      --json              machine-readable output
`,

  quota: () => `${color.bold("focuscode quota")} ${color.dim("— check free usage on the active egress")}

${color.bold("USAGE")}
  focuscode quota [--probe] [--json] [--proxy <url> | --direct]

${color.bold("OPTIONS")}
      --probe             ask the installed opencode client for a real answer
      --json              machine-readable output
`,

  reset: () => `${color.bold("focuscode reset")} ${color.dim("— rotate egress (WARP, then Tor) and verify quota")}

${color.bold("USAGE")}
  focuscode reset [--warp-only | --tor-only] [--attempts N]
                  [--warp-attempts N] [--tor-attempts N] [--json]
`,

  status: () => `${color.bold("focuscode status")} ${color.dim("— show proxy, quota, egress, engine, and paths")}

${color.bold("USAGE")}
  focuscode status [--json] [--proxy <url> | --direct]
`,

  doctor: () => `${color.bold("focuscode doctor")} ${color.dim("— installation, connectivity, and engine diagnostics")}

${color.bold("USAGE")}
  focuscode doctor [--probe | --offline] [--json] [--proxy <url> | --direct]

${color.bold("OPTIONS")}
      --probe             test raw gateway and opencode client answers
      --offline           skip network checks (egress trace, catalog, probes)
      --json              machine-readable output
`,

  bench: () => `${color.bold("focuscode bench")} ${color.dim("— empirical E2E & quota benchmark (no unproved claims)")}

${color.bold("USAGE")}
  focuscode bench [options]

${color.bold("OPTIONS")}
      --runs <n>          number of benchmark iterations (default: 3, or model count)
      --concurrency <n>   parallel worker count (default: 1)
      --models <csv|all>  comma-separated model IDs or "all"
      --tool-use          verify tool execution by reading a generated nonce file
      --compare-raw       compare raw Bearer public HTTP vs opencode on the same IP
      --reset             allow egress rotation on free-limit errors
      --no-reset          disable egress rotation during benchmark
      --attempts <n>      rotation attempts when --reset is active
      --timeout <sec>     per-run timeout in seconds (default: 90)
      --proxy <url>       use this HTTP proxy
      --direct            ignore state/config/environment proxies
      --json              machine-readable report with per-run telemetry and verdict
`,

  gateway: () => `${color.bold("focuscode gateway")} ${color.dim("— serve an OpenAI-compatible endpoint locally")}

${color.bold("USAGE")}
  focuscode gateway [--port 4010] [--host 127.0.0.1] [--key <token>]

${color.bold("OPTIONS")}
  -p, --port <1..65535>   listen port (default: config gateway.port)
      --host <addr>       bind address (default: 127.0.0.1)
      --key <token>       optional bearer token required by clients
`,

  config: () => `${color.bold("focuscode config")} ${color.dim("— inspect or update ~/.config/focuscode/config.json")}

${color.bold("USAGE")}
  focuscode config list
  focuscode config path
  focuscode config get <key>
  focuscode config set <key> <value>
  focuscode config reset

${color.bold("EXAMPLES")}
  focuscode config set enginePath /usr/local/bin/opencode
  focuscode config set critic.enabled true
  focuscode config set critic.repair true
  focuscode config set yolo true
`,

  sessions: () => `${color.bold("focuscode sessions")} ${color.dim("— manage saved conversation transcripts")}

${color.bold("USAGE")}
  focuscode sessions list [--json]
  focuscode sessions show <id>
  focuscode sessions rm <id>
`,

  help: () => helpText(),
  version: () => `focuscode version\nPrints the CLI version, OS release, and architecture.\n`,
}

export function helpText(command?: string): string {
  if (command && Object.hasOwn(COMMAND_HELP, command)) {
    return COMMAND_HELP[command]()
  }
  return `${color.bold("focuscode")} ${VERSION} ${color.dim("— free-tier OpenCode CLI for Linux and macOS")}

${color.bold("USAGE")}
  focuscode                        start an interactive agent
  focuscode <prompt>               one-shot agent run
  focuscode run [prompt]           one-shot (reads stdin when no prompt is given)
  focuscode chat [prompt]          interactive agent (with optional initial turn)
  focuscode models [--all] [--probe]
                                   list free models, optionally check quota
  focuscode quota [--probe]        check free usage (--probe asks the client for a real answer)
  focuscode reset                  rotate the egress (WARP, then Tor) and verify
  focuscode status                 show proxy, quota, egress, and paths
  focuscode doctor [--probe|--offline]
                                   installation and connectivity checks
  focuscode bench [options]        empirical E2E, tool-use, and raw-vs-opencode quota benchmark
  focuscode gateway                serve an OpenAI-compatible endpoint locally
  focuscode config <action>        list | get <key> | set <key> <value> | path | reset
  focuscode sessions <action>      list | show <id> | rm <id>
  focuscode help [command]         show global or per-command help
  focuscode version                show the CLI version

${color.bold("OPTIONS")}
  -m, --model <id>        model to use (opencode/<id> also accepted)
  -s, --session <id>      continue a specific session, or create it
  -c, --continue          continue the newest session in --cwd
  -C, --cwd <dir>         working directory (default: current directory)
      --prompt <text>     explicit prompt (useful for dash-leading prompts)
      --max-steps <n>     agent step limit for the direct transport (config: maxSteps)
      --timeout <sec>     turn/run timeout in seconds
      --yolo              auto-approve writes and shell commands (--yolo=false disables)
      --critic            run a self-critic verification pass on the response
      --critic-repair     run a targeted repair pass when the critic verdict is FAIL
      --reset             enable automatic egress rotation (or allow rotation in bench)
      --no-reset          never rotate the egress automatically
      --attempts <n>      override WARP and Tor rotation attempts (run, chat, reset, bench)
      --warp-attempts <n> override WARP rotation attempts
      --tor-attempts <n>  override Tor rotation attempts
      --proxy <url>       use this HTTP proxy for every request
      --direct            ignore state/config/environment proxies
      --json              machine-readable output
      --quiet             suppress progress lines
      --debug             verbose logs
  -h, --help              show help (global or for <command>)
  -v, --version           show the version

${color.bold("SELF-CRITIC")}
  focuscode run --critic "explain this diff"
  focuscode run --critic --critic-repair "write a safe parser"
  Persistent defaults:
    focuscode config set critic.enabled true
    focuscode config set critic.repair true

${color.bold("BENCHMARK")}
  focuscode bench [--runs 3] [--concurrency 1] [--models csv|all]
                  [--tool-use] [--compare-raw] [--reset | --no-reset] [--json]

${color.bold("ENGINE")}
  Free models are served only to the OpenCode client, so focuscode drives the installed
  \`opencode\` binary for every model call and owns egress rotation, sessions, and output.
    focuscode config set enginePath /usr/local/bin/opencode   pin the binary
    focuscode config set engine http                           talk to the gateway directly (needs a key)
    focuscode config set agent build                           agent profile passed to the client

${color.bold("RESET")}
  focuscode reset [--warp-only | --tor-only] [--attempts N]
                  [--warp-attempts N] [--tor-attempts N]

  WARP: rotates a Cloudflare WARP registration and uses its local proxy when proxy mode is on.
  Tor:  starts a private tor with an HTTP tunnel port and a fresh data directory.

${color.bold("CHAT SLASH COMMANDS")}
  /model [id]  /models  /reset  /status  /new  /yolo  /session  /clear  /exit  /quit  /help

${color.bold("GATEWAY")}
  focuscode gateway [--port 4010] [--host 127.0.0.1] [--key <token>]
  Then point any OpenAI-compatible client at http://127.0.0.1:4010/v1
  (any API key, or the configured --key). Requests that hit the free limit rotate
  the egress and retry automatically.

${color.bold("ENVIRONMENT")}
  OPENCODE_API_KEY     API key to send (default: public, the signed-out free tier)
  FOCUSCODE_OPENCODE   explicit opencode binary used as the engine
  FOCUSCODE_PROXY      proxy used when no state/config proxy is set
  HTTPS_PROXY          fallback proxy
  WARP_CLI             explicit warp-cli path
  TOR_BINARY           explicit tor path
  NO_COLOR             disable ANSI colors

${color.bold("FILES")}
  ~/.config/focuscode/config.json      user configuration
  ~/.local/state/focuscode/state.json  proven proxy, quota, reset markers
  ~/.local/state/focuscode/tor.log     tor log
  ~/.local/share/focuscode/sessions/   session transcripts

${color.bold("EXIT CODES")}
  0 success · 1 error · 2 usage or exhausted quota · 3 free limit · 130 interrupted
`
}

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
      --max-rotations <n> max egress rotations per turn (0..100, default: config maxRotations)
      --continuous        wait and retry across cooldowns when rotation engines are exhausted
      --no-continuous     disable continuous cooldown waiting
      --attempts <n>      override WARP and Tor rotation attempts
      --warp-attempts <n> override WARP rotation attempts
      --tor-attempts <n>  override Tor rotation attempts
      --proxy <url>       use this HTTP proxy
      --direct            ignore state/config/environment proxies
      --json              machine-readable JSON output
      --quiet             suppress progress lines
      --debug             verbose logs

${color.bold("NOTES")}
  FocusCode keeps your chosen model strictly fixed during recovery and NEVER
  silently switches to a different model.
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
      --max-rotations <n> max egress rotations per turn (0..100, default: config maxRotations)
      --continuous        wait and retry across cooldowns when rotation engines are exhausted
      --no-continuous     disable continuous cooldown waiting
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
      --probe             probe each model via isolated temporary XDG directories
      --json              machine-readable output
`,

  quota: () => `${color.bold("focuscode quota")} ${color.dim("— check free usage on the active egress")}

${color.bold("USAGE")}
  focuscode quota [-m <model>] [--probe] [--json] [--proxy <url> | --direct]

${color.bold("OPTIONS")}
  -m, --model <id>        target model to probe (strictly this model; e.g. deepseek-v4.1-flash-free)
      --probe             ask the installed opencode client for a real answer
      --json              machine-readable output
`,

  reset: () => `${color.bold("focuscode reset")} ${color.dim("— rotate egress (proxyPool -> WARP -> Tor) and verify quota")}

${color.bold("USAGE")}
  focuscode reset [-m <model>] [--warp-only | --tor-only] [--force] [--attempts N]
                  [--warp-attempts N] [--tor-attempts N] [--json]

${color.bold("OPTIONS")}
  -m, --model <id>        verify the rotated egress strictly against this model
      --warp-only         only rotate Cloudflare WARP
      --tor-only          only rotate Tor (ControlPort NEWNYM / fresh instance)
      --force             force egress rotation even if the current proxy is healthy
      --attempts <n>      override WARP and Tor rotation attempts
      --warp-attempts <n> override WARP rotation attempts
      --tor-attempts <n>  override Tor rotation attempts
      --json              machine-readable output
`,

  status: () => `${color.bold("focuscode status")} ${color.dim("— show proxy, quota, egress, engine, and paths")}

${color.bold("USAGE")}
  focuscode status [--json] [--proxy <url> | --direct]
`,

  doctor: () => `${color.bold("focuscode doctor")} ${color.dim("— installation, connectivity, and engine diagnostics")}

${color.bold("USAGE")}
  focuscode doctor [-m <model>] [--probe | --offline] [--json] [--proxy <url> | --direct]

${color.bold("OPTIONS")}
  -m, --model <id>        target model to probe when --probe is set
      --probe             test raw gateway and opencode client answers
      --offline           skip network checks (egress trace, catalog, probes)
      --json              machine-readable output
`,

  bench: () => `${color.bold("focuscode bench")} ${color.dim("— empirical E2E & quota benchmark (no unproved claims)")}

${color.bold("USAGE")}
  focuscode bench [options]

${color.bold("OPTIONS")}
  -m, --model <id>        benchmark a single target model
      --runs <n>          number of benchmark iterations (default: 3, or model count)
      --concurrency <n>   parallel worker count (isolated XDG_DATA_HOME per worker)
      --models <csv|all>  comma-separated model IDs or "all"
      --all-models        probe/benchmark every free chat model
      --tool-use          verify tool execution by reading a generated nonce file
      --compare-raw       compare raw Bearer public HTTP vs opencode on the same IP
      --reset             allow egress rotation on free-limit errors
      --no-reset          disable egress rotation during benchmark
      --max-rotations <n> max egress rotations per run (0..100)
      --continuous        wait and retry across cooldowns when rotation engines are exhausted
      --no-continuous     disable continuous cooldown waiting
      --attempts <n>      rotation attempts when --reset is active
      --timeout <sec>     per-run timeout in seconds (default: 90)
      --proxy <url>       use this HTTP proxy
      --direct            ignore state/config/environment proxies
      --json              machine-readable report with per-run telemetry and verdict
`,

  gateway: () => `${color.bold("focuscode gateway")} ${color.dim("— serve an OpenAI-compatible endpoint locally")}

${color.bold("USAGE")}
  focuscode gateway [start|stop|status] [options]

${color.bold("OPTIONS")}
  -p, --port <1..65535>   listen port (default: config gateway.port, 4010)
      --host <addr>       bind address (default: 127.0.0.1)
      --key <token>       optional bearer token required by clients
      --daemon            run the gateway in the background (with PID management)
      --concurrency <n>   isolated XDG_DATA_HOME worker slots (default: 4)
      --max-rotations <n> max egress rotations per request (0..100)
      --continuous        wait and retry across cooldowns when rotation engines are exhausted
      --no-continuous     disable continuous cooldown waiting
      --json              machine-readable output (status/stop)

${color.bold("NOTES")}
  Concurrent requests run in isolated XDG_DATA_HOME worker slots (only egress
  rotation is serialized). Preserves OpenAI tools / tool_calls and never silently
  switches your chosen model.
`,

  proxy: () => `${color.bold("focuscode proxy")} ${color.dim("— local HTTP/CONNECT forward proxy with live egress rotation")}

${color.bold("USAGE")}
  focuscode proxy [start|stop|status] [options]

${color.bold("OPTIONS")}
  -p, --port <1..65535>   listen port (default: config proxyServer.port, 4020)
      --host <addr>       bind address (default: 127.0.0.1)
      --daemon            run the proxy server in the background (with PID management)
      --max-rotations <n> max upstream rotation attempts (0..100)
      --continuous        wait and retry across cooldowns when rotation engines are exhausted
      --no-continuous     disable continuous cooldown waiting
      --proxy <url>       initial upstream proxy override
      --direct            start with direct upstream egress
      --json              machine-readable output (status/stop)

${color.bold("CONTROL ENDPOINTS")}
  GET  /_focuscode/health   redacted active upstream egress and tunnel stats
  POST /_focuscode/rotate   trigger serialized egress rotation for new tunnels
`,

  opencode: () => `${color.bold("focuscode opencode")} ${color.dim("— run native opencode with autonomous same-model egress rotation")}

${color.bold("USAGE")}
  focuscode opencode [options] [-- <opencode-args...>]
  focuscode tui [options] [-- <opencode-args...>]

${color.bold("OPTIONS")}
  -m, --model <id>        target model passed to opencode (strictly never auto-switched)
      --host <addr>       proxy host to connect to or bind for embedded proxy
      --port <1..65535>   proxy port to connect to
      --print-env         print shell exports (HTTPS_PROXY/HTTP_PROXY/NO_PROXY) and exit
      --max-rotations <n> max rotations on provider.free-limit (0..100)
      --continuous        wait and retry across cooldowns when rotation engines are exhausted
      --no-continuous     disable continuous cooldown waiting
      --reset             enable autonomous rotation on free-limit errors
      --no-reset          disable autonomous rotation
      --attempts <n>      override WARP and Tor rotation attempts
      --warp-attempts <n> override WARP rotation attempts
      --tor-attempts <n>  override Tor rotation attempts
      --proxy <url>       upstream proxy override for the embedded/active proxy
      --direct            ignore state/config/environment proxies
      --json              machine-readable env/status output (with --print-env)
`,

  tui: () => `${color.bold("focuscode tui")} ${color.dim("— alias for `focuscode opencode` (native opencode TUI with auto-rotation)")}

${color.bold("USAGE")}
  focuscode tui [options] [-- <opencode-args...>]

${color.bold("OPTIONS")}
  -m, --model <id>        target model passed to opencode (strictly never auto-switched)
      --host <addr>       proxy host to connect to or bind for embedded proxy
      --port <1..65535>   proxy port to connect to
      --print-env         print shell exports (HTTPS_PROXY/HTTP_PROXY/NO_PROXY) and exit
      --max-rotations <n> max rotations on provider.free-limit (0..100)
      --continuous        wait and retry across cooldowns when rotation engines are exhausted
      --no-continuous     disable continuous cooldown waiting
      --reset             enable autonomous rotation on free-limit errors
      --no-reset          disable autonomous rotation
      --attempts <n>      override WARP and Tor rotation attempts
      --warp-attempts <n> override WARP rotation attempts
      --tor-attempts <n>  override Tor rotation attempts
      --proxy <url>       upstream proxy override for the embedded/active proxy
      --direct            ignore state/config/environment proxies
      --json              machine-readable env/status output (with --print-env)
`,

  auth: () => `${color.bold("focuscode auth")} ${color.dim("— manage OpenCode / platform API key credentials")}

${color.bold("USAGE")}
  focuscode auth [set|status|clear|login] [options]
  focuscode auth set [key] [--key <token>]

${color.bold("ACTIONS")}
  set [key]               store an API key in ~/.config/focuscode/auth.json (prompts with masked input on TTY)
  status                  show the active credential source (OPENCODE_API_KEY, auth.json, config) and mask
  clear                   remove the stored credential from auth.json
  login                   launch \`opencode auth login\` interactively (or guide \`focuscode auth set\`)

${color.bold("OPTIONS")}
      --key <token>       API key / token to store with \`auth set\`
      --json              machine-readable output (redacts secret values)
`,

  engine: () => `${color.bold("focuscode engine")} ${color.dim("— inspect or install the managed opencode client binary")}

${color.bold("USAGE")}
  focuscode engine [status|install|path] [options]

${color.bold("ACTIONS")}
  status                  show detected opencode binary, version, and managed install path
  install                 download and install the official opencode binary into ~/.local/share/focuscode/bin/
  path                    print the resolved opencode binary path (or exit 1 if missing)

${color.bold("OPTIONS")}
      --force             re-download and overwrite an existing managed opencode binary
      --json              machine-readable output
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
  focuscode config set proxyPool "http://127.0.0.1:8080,http://127.0.0.1:8081"
  focuscode config set maxRotations 6
  focuscode config set continuous true
  focuscode config set proxyServer.port 4020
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
  focuscode quota [-m <id>] [--probe]
                                   check free usage (--probe asks the client for a real answer)
  focuscode reset [-m <id>]        rotate egress (proxyPool -> WARP -> Tor) and verify
  focuscode status                 show proxy, quota, egress, and paths
  focuscode doctor [--probe|--offline]
                                   installation and connectivity checks
  focuscode bench [options]        empirical E2E, tool-use, and raw-vs-opencode quota benchmark
  focuscode proxy [start|stop|status]
                                   local HTTP/CONNECT proxy daemon with live rotation
  focuscode opencode [-- <args>]   launch native opencode wired to auto-rotating egress
  focuscode tui [-- <args>]        alias for \`focuscode opencode\`
  focuscode engine [status|install|path]
                                   manage or install the local opencode engine binary
  focuscode auth [set|status|clear|login]
                                   paste or manage an API key/token for direct or opencode mode
  focuscode gateway [start|stop|status]
                                   serve an OpenAI-compatible endpoint locally
  focuscode config <action>        list | get <key> | set <key> <value> | path | reset
  focuscode sessions <action>      list | show <id> | rm <id>
  focuscode help [command]         show global or per-command help
  focuscode version                show the CLI version

${color.bold("OPTIONS")}
  -m, --model <id>        model to use (strictly honored; never silently switched)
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
      --max-rotations <n> max egress rotations per run/request (0..100, default: 6)
      --continuous        wait and retry across cooldowns when all rotation engines fail
      --no-continuous     disable continuous cooldown waiting
      --daemon            run proxy or gateway as a background daemon
      --force             force reset rotation or engine reinstall
      --attempts <n>      override WARP and Tor rotation attempts (run, chat, reset, bench, opencode)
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
  FocusCode NEVER silently switches your chosen model during rotation or recovery.
    focuscode engine install                               install opencode into ~/.local/share/focuscode/bin/
    focuscode auth set                                     paste an API key for direct http or opencode mode
    focuscode config set enginePath /usr/local/bin/opencode   pin the binary
    focuscode config set engine http                           talk to the gateway directly (needs a key)
    focuscode config set agent build                           agent profile passed to the client

${color.bold("RESET")}
  focuscode reset [-m <model>] [--warp-only | --tor-only] [--force] [--attempts N]
                  [--warp-attempts N] [--tor-attempts N]

  Ladder: proxyPool -> WARP (with cooldown tracking) -> Tor ControlPort (NEWNYM + ExcludeExitNodes).
  WARP: rotates a Cloudflare WARP registration and uses its local proxy when proxy mode is on.
  Tor:  runs a private tor with HTTP tunnel + ControlPort and cookie authentication.

${color.bold("PROXY & OPENCODE")}
  focuscode proxy start [--daemon] [--port 4020]
  focuscode opencode -m deepseek-v4.1-flash-free -- run "explain this repo"
  focuscode opencode --print-env

${color.bold("CHAT SLASH COMMANDS")}
  /model [id]  /models  /reset  /status  /new  /yolo  /session  /clear  /exit  /quit  /help

${color.bold("GATEWAY")}
  focuscode gateway [start|stop|status] [--port 4010] [--host 127.0.0.1] [--key <token>] [--daemon]
  Then point any OpenAI-compatible client at http://127.0.0.1:4010/v1
  (any API key, or the configured --key). Concurrent requests run in isolated
  XDG_DATA_HOME worker slots, preserve tools/tool_calls, and rotate egress automatically.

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
  ~/.config/focuscode/auth.json        stored API key/token (mode 0600)
  ~/.local/state/focuscode/state.json  proven proxy, quota, cooldowns, reset markers
  ~/.local/state/focuscode/tor.log     tor log
  ~/.local/state/focuscode/proxy.pid   background proxy daemon PID
  ~/.local/state/focuscode/gateway.pid background gateway daemon PID
  ~/.local/share/focuscode/bin/opencode managed opencode engine binary
  ~/.local/share/focuscode/sessions/   session transcripts

${color.bold("EXIT CODES")}
  0 success · 1 error · 2 usage or exhausted quota · 3 free limit · 130 interrupted
`
}

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DEFAULTS, setKey } from "../src/config"
import { intRangeFlag, optionalBoolFlag, parseArgs, UsageError } from "../src/options"
import { startFakeServer, sse, chatDelta, chatDone, FREE_LIMIT, json } from "./fake-upstream"

const CLI = join(import.meta.dir, "..", "src", "index.ts")
let root = ""
let home = ""
let project = ""

const catalog = {
  object: "list",
  data: [
    {
      id: "test-model",
      name: "Test Model",
      type: "chat",
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      capabilities: { tools: { supported: true }, reasoning: { supported: false } },
      limit: { context: 128000, output: 8000 },
    },
  ],
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "focuscode-cli-"))
  home = join(root, "home")
  project = join(root, "project")
  await mkdir(join(home, ".config", "focuscode"), { recursive: true })
  await mkdir(project, { recursive: true })
  await writeFile(join(project, "README.md"), "# demo\n")
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

async function configure(baseUrl: string): Promise<void> {
  await writeFile(
    join(home, ".config", "focuscode", "config.json"),
    JSON.stringify(
      {
        baseUrl: `${baseUrl}/v1`,
        catalogUrl: `${baseUrl}/models`,
        apiKey: "public",
        model: "test-model",
        models: ["test-model"],
        engine: "http",
        autoReset: true,
        maxSteps: 3,
      },
      null,
      2,
    ) + "\n",
  )
}

function env(): Record<string, string> {
  // Allowlisted on purpose: host proxy/key variables must not leak into hermetic runs.
  const picked: Record<string, string> = {}
  for (const key of ["PATH", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME"]) {
    const value = process.env[key]
    if (value) picked[key] = value
  }
  return {
    ...picked,
    NO_COLOR: "1",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_DATA_HOME: join(home, ".local", "share"),
  }
}

async function runCli(
  args: string[],
  timeoutMs = 30_000,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn([process.execPath, "run", CLI, ...args], {
    cwd: project,
    env: { ...env(), ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill()
    setTimeout(() => proc.kill("SIGKILL"), 2_000).unref?.()
  }, timeoutMs)
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  clearTimeout(timer)
  return { code, stdout, stderr, timedOut }
}

describe("focuscode binary", () => {
  test("runs a prompt end to end and persists the session", async () => {
    const server = startFakeServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") return json(catalog)
      return sse([chatDelta("integration "), chatDelta("ok"), chatDone()])
    })
    await configure(server.url)

    try {
      const result = await runCli(["run", "--json", "--yolo", "hello from the test"])
      expect(result.code).toBe(0)
      const payload = JSON.parse(result.stdout) as {
        text: string
        session: string
        model: string
        messages: { role: string }[]
      }
      expect(payload.text).toBe("integration ok")
      expect(payload.model).toBe("test-model")
      expect(payload.messages.map((message) => message.role)).toEqual(["user", "assistant"])

      const sessions = await readdir(join(home, ".local", "share", "focuscode", "sessions"))
      expect(sessions).toContain(`${payload.session}.json`)
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("runs through the opencode engine when it is configured", async () => {
    const fake = join(root, "fake-opencode")
    await writeFile(
      fake,
      `#!${process.execPath}
const args = process.argv.slice(2)
if (args.includes("--version")) { console.log("2.5.1"); process.exit(0) }
const session = "ses_engine0123456789abcdef"
console.log(JSON.stringify({ type: "step_start", sessionID: session, part: { id: "s1" } }))
console.log(JSON.stringify({ type: "text", sessionID: session, part: { id: "t1", text: "engine ok" } }))
console.log(JSON.stringify({ type: "step_finish", sessionID: session, part: { tokens: { input: 7, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } }))
`,
      "utf8",
    )
    await chmod(fake, 0o755)
    await writeFile(
      join(home, ".config", "focuscode", "config.json"),
      JSON.stringify({ model: "test-model", models: ["test-model"], engine: "opencode", enginePath: fake }, null, 2) + "\n",
    )

    const result = await runCli(["run", "--json", "--yolo", "hello"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.stdout) as {
      engine: string
      text: string
      session: string
      usage: { input: number; output: number }
    }
    expect(payload.engine).toBe("opencode")
    expect(payload.text).toBe("engine ok")
    expect(payload.session).toBe("ses_engine0123456789abcdef")
    expect(payload.usage.input).toBe(7)
  }, 40_000)

  test("exits 3 when the free limit cannot be rotated away", async () => {
    const server = startFakeServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") return json(catalog)
      return json(FREE_LIMIT, 429)
    })
    await configure(server.url)

    try {
      // No egress tooling in this sandbox: the ladder fails fast instead of dialing WARP or Tor.
      const result = await runCli(["run", "--yolo", "--tor-attempts", "1", "--warp-attempts", "1", "hello"], 30_000, {
        WARP_CLI: join(root, "no-warp"),
        TOR_BINARY: join(root, "no-tor"),
      })
      expect(result.timedOut).toBe(false)
      expect(result.code).toBe(3)
      expect(result.stderr).toContain("rate-limited")
      expect(result.stdout).toContain("focuscode reset")
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("run --json reports a free-limit failure as parseable JSON with code 3", async () => {
    const server = startFakeServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") return json(catalog)
      return json(FREE_LIMIT, 429)
    })
    await configure(server.url)

    try {
      const result = await runCli(["run", "--json", "--yolo", "--tor-attempts", "1", "--warp-attempts", "1", "hello"], 30_000, {
        WARP_CLI: join(root, "no-warp"),
        TOR_BINARY: join(root, "no-tor"),
      })
      expect(result.timedOut).toBe(false)
      expect(result.code).toBe(3)
      const payload = JSON.parse(result.stdout) as { error: string; code: number; session: string; engine: string }
      expect(payload.code).toBe(3)
      expect(payload.error).toMatch(/free usage/i)
      expect(payload.session.length).toBeGreaterThan(0)
      expect(payload.engine).toBe("http")
      expect(result.stderr).not.toContain("rate-limited")
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("models lists the live catalog through the configured endpoint", async () => {
    const server = startFakeServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") return json(catalog)
      return json({ error: { message: "unexpected" } }, 500)
    })
    await configure(server.url)

    try {
      const result = await runCli(["models", "--json"])
      expect(result.code).toBe(0)
      const payload = JSON.parse(result.stdout) as { source: string; models: { id: string }[] }
      expect(payload.source).toBe("live")
      expect(payload.models.map((model) => model.id)).toEqual(["test-model"])
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("status reports the resolved configuration", async () => {
    const server = startFakeServer(() => json(catalog))
    await configure(server.url)
    try {
      const result = await runCli(["status", "--json"])
      expect(result.code).toBe(0)
      const payload = JSON.parse(result.stdout) as { version: string; model: string; paths: { state: string } }
      expect(payload.version).toBe("0.1.0")
      expect(payload.model).toBe("test-model")
      expect(payload.paths.state).toBe(join(home, ".local", "state", "focuscode", "state.json"))
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("doctor --offline makes no network calls to the configured endpoint", async () => {
    let hits = 0
    const server = startFakeServer(() => {
      hits++
      return json(catalog)
    })
    await configure(server.url)
    try {
      const result = await runCli(["doctor", "--offline", "--json"], 30_000, {
        WARP_CLI: join(root, "no-warp"),
        TOR_BINARY: join(root, "no-tor"),
      })
      expect(result.timedOut).toBe(false)
      expect(result.code).toBe(0)
      expect(hits).toBe(0)
      const payload = JSON.parse(result.stdout) as { checks: { name: string; status: string; detail: string }[] }
      expect(payload.checks.find((check) => check.name === "egress trace")?.detail).toBe("skipped (--offline)")
      expect(payload.checks.find((check) => check.name === "catalog")?.detail).toBe("skipped (--offline)")
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("supports --critic, --critic-repair, and config.critic end to end", async () => {
    const server = startFakeServer(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") return json(catalog)
      const body = (await request.json()) as { messages: { role: string; content: string }[] }
      const userPrompt = body.messages.at(-1)?.content ?? ""
      if (userPrompt.includes("--- CRITIC FINDINGS TO FIX ---")) {
        return sse([chatDelta("repaired final answer"), chatDone()])
      }
      if (userPrompt.includes("repaired final answer")) {
        return sse([chatDelta('{"verdict":"PASS","findings":[]}'), chatDone()])
      }
      if (userPrompt.includes("--- PRIMARY RESPONSE ---")) {
        return sse([chatDelta('{"verdict":"FAIL","findings":["initial answer was incomplete"]}'), chatDone()])
      }
      return sse([chatDelta("draft answer"), chatDone()])
    })
    await configure(server.url)

    try {
      const flagRun = await runCli(["run", "--json", "--yolo", "--critic", "--critic-repair", "answer carefully"])
      expect(flagRun.code).toBe(0)
      const flagPayload = JSON.parse(flagRun.stdout) as {
        text: string
        session: string
        critic: { passed: boolean; verdict: string; findings: string[]; repaired: boolean }
      }
      expect(flagPayload.text).toBe("repaired final answer")
      expect(flagPayload.critic).toEqual({
        passed: true,
        verdict: "PASS",
        findings: [],
        repaired: true,
      })

      const saved = JSON.parse(
        await readFile(join(home, ".local", "share", "focuscode", "sessions", `${flagPayload.session}.json`), "utf8"),
      ) as { messages: { role: string; content: string }[] }
      expect(saved.messages.at(-1)?.content).toBe("repaired final answer")

      const setEnabled = await runCli(["config", "set", "critic.enabled", "true"])
      expect(setEnabled.code).toBe(0)
      const setRepair = await runCli(["config", "set", "critic.repair", "true"])
      expect(setRepair.code).toBe(0)

      const cfgRun = await runCli(["run", "--json", "--yolo", "from config"])
      expect(cfgRun.code).toBe(0)
      const cfgPayload = JSON.parse(cfgRun.stdout) as {
        text: string
        critic?: { passed: boolean; verdict: string; repaired: boolean }
      }
      expect(cfgPayload.text).toBe("repaired final answer")
      expect(cfgPayload.critic?.repaired).toBe(true)

      const disabledRun = await runCli(["run", "--json", "--yolo", "--critic=false", "skip critic"])
      expect(disabledRun.code).toBe(0)
      const disabledPayload = JSON.parse(disabledRun.stdout) as { text: string; critic?: unknown }
      expect(disabledPayload.text).toBe("draft answer")
      expect(disabledPayload.critic).toBeUndefined()
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("--yolo=false overrides config.yolo: true and denies file writes", async () => {
    let calls = 0
    const server = startFakeServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") return json(catalog)
      calls++
      if (calls === 1) {
        return sse([
          {
            id: "c1",
            object: "chat.completion.chunk",
            model: "test-model",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_w1",
                      type: "function",
                      function: { name: "write", arguments: '{"path":"blocked.txt","content":"nope"}' },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          chatDone("tool_calls"),
        ])
      }
      return sse([chatDelta("denied cleanly"), chatDone()])
    })
    await configure(server.url)
    await runCli(["config", "set", "yolo", "true"])

    try {
      const result = await runCli(["run", "--json", "--yolo=false", "write blocked.txt"])
      expect(result.code).toBe(0)
      const payload = JSON.parse(result.stdout) as {
        text: string
        messages: { role: string; content: string }[]
      }
      expect(payload.text).toBe("denied cleanly")
      const toolMsg = payload.messages.find((m) => m.role === "tool")
      expect(toolMsg?.content).toContain("denied")
      expect(await Bun.file(join(project, "blocked.txt")).exists()).toBe(false)
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("validates --port bounds 1..65535 and --yolo=false parsing", async () => {
    const parsed = parseArgs(["--yolo=false", "--port", "65535"])
    expect(optionalBoolFlag(parsed.flags, "yolo")).toBe(false)
    expect(intRangeFlag(parsed.flags, "port", 1, 65535)).toBe(65535)
    expect(intRangeFlag(parseArgs(["--port", "1"]).flags, "port", 1, 65535)).toBe(1)
    expect(() => intRangeFlag(parseArgs(["--port", "0"]).flags, "port", 1, 65535)).toThrow(UsageError)
    expect(() => intRangeFlag(parseArgs(["--port", "65536"]).flags, "port", 1, 65535)).toThrow(UsageError)

    for (const badPort of ["0", "65536", "-1"]) {
      const res = await runCli(["gateway", "--port", badPort, "--json"])
      expect(res.code).toBe(2)
      const payload = JSON.parse(res.stdout) as { error: string; code: number }
      expect(payload.code).toBe(2)
      expect(payload.error).toContain("between 1 and 65535")
    }
  }, 40_000)

  test("config set enforces prototype guards and type validation", async () => {
    const cfg = structuredClone(DEFAULTS)
    expect(() => setKey(cfg, "__proto__.polluted", "true")).toThrow()
    expect(() => setKey(cfg, "constructor.prototype.x", "1")).toThrow()
    expect(() => setKey(cfg, "critic.enabled", "notabool")).toThrow()
    expect(() => setKey(cfg, "critic", "bad")).toThrow()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const protoRes = await runCli(["config", "set", "__proto__.polluted", "true"])
    expect(protoRes.code).toBe(1)
    expect(protoRes.stderr).toContain("unknown config path")

    const badBoolRes = await runCli(["config", "set", "critic.enabled", "maybe"])
    expect(badBoolRes.code).toBe(1)
    expect(badBoolRes.stderr).toContain("boolean")
  }, 40_000)

  test("supports per-command --help and help <command>", async () => {
    const top = await runCli(["--help"])
    const benchHelp = await runCli(["bench", "--help"])
    const doctorHelp = await runCli(["doctor", "--help"])
    const helpBench = await runCli(["help", "bench"])

    expect(top.code).toBe(0)
    expect(benchHelp.code).toBe(0)
    expect(doctorHelp.code).toBe(0)
    expect(helpBench.code).toBe(0)

    expect(benchHelp.stdout).toContain("focuscode bench")
    expect(benchHelp.stdout).toContain("--compare-raw")
    expect(benchHelp.stdout).not.toBe(top.stdout)
    expect(helpBench.stdout).toBe(benchHelp.stdout)
    expect(doctorHelp.stdout).toContain("focuscode doctor")
    expect(doctorHelp.stdout).toContain("--offline")
    expect(doctorHelp.stdout).not.toBe(top.stdout)
  }, 40_000)

  test("-m overrides the previous session model when resuming via -s or -c", async () => {
    const seenModels: string[] = []
    const server = startFakeServer(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") return json(catalog)
      const body = (await request.json()) as { model: string }
      seenModels.push(body.model)
      return sse([chatDelta(`ok-${body.model}`), chatDone()])
    })
    await configure(server.url)

    try {
      const first = await runCli(["run", "--json", "--yolo", "first turn"])
      expect(first.code).toBe(0)
      const firstPayload = JSON.parse(first.stdout) as { session: string; model: string }
      expect(firstPayload.model).toBe("test-model")

      const resumedById = await runCli([
        "run",
        "--json",
        "--yolo",
        "-s",
        firstPayload.session,
        "-m",
        "opencode/override-model",
        "second turn",
      ])
      expect(resumedById.code).toBe(0)
      const resumedPayload = JSON.parse(resumedById.stdout) as { session: string; model: string; text: string }
      expect(resumedPayload.session).toBe(firstPayload.session)
      expect(resumedPayload.model).toBe("override-model")
      expect(resumedPayload.text).toBe("ok-override-model")

      const resumedByContinue = await runCli([
        "run",
        "--json",
        "--yolo",
        "-c",
        "-m",
        "second-override",
        "third turn",
      ])
      expect(resumedByContinue.code).toBe(0)
      const continuePayload = JSON.parse(resumedByContinue.stdout) as { session: string; model: string }
      expect(continuePayload.session).toBe(firstPayload.session)
      expect(continuePayload.model).toBe("second-override")
      expect(seenModels).toEqual(["test-model", "override-model", "second-override"])
    } finally {
      await server.stop()
    }
  }, 40_000)

  test("supports auth, engine, tui alias, opencode --host/--port, reset --force, and --critic FAIL exit 1", async () => {
    // 1) Help for new commands & aliases
    for (const cmd of ["auth", "engine", "tui"]) {
      const h = await runCli([cmd, "--help"])
      expect(h.code).toBe(0)
      expect(h.stdout.length).toBeGreaterThan(20)
    }

    // 2) `tui` and `opencode --host/--port` via OPENCODE_VALUED
    const tuiEnv = await runCli(["tui", "--host", "127.0.0.1", "--port", "4555", "--print-env", "--json"])
    expect(tuiEnv.code).toBe(0)
    expect((JSON.parse(tuiEnv.stdout) as { HTTPS_PROXY: string }).HTTPS_PROXY).toBe("http://127.0.0.1:4555")

    const opencodeEnv = await runCli(["opencode", "--host=127.0.0.1", "--port=4666", "--print-env", "--json"])
    expect(opencodeEnv.code).toBe(0)
    expect((JSON.parse(opencodeEnv.stdout) as { HTTPS_PROXY: string }).HTTPS_PROXY).toBe("http://127.0.0.1:4666")

    // 3) `auth set/status/clear` via CLI binary
    const secret = "sk-cli-end-to-end-9988"
    const setRes = await runCli(["auth", "set", secret, "--json"])
    expect(setRes.code).toBe(0)
    expect(setRes.stdout).not.toContain(secret)
    const setPayload = JSON.parse(setRes.stdout) as { ok: boolean; path: string; maskedKey: string }
    expect(setPayload.ok).toBe(true)
    expect(setPayload.maskedKey).toBe("sk-cli...9988")
    expect(((await stat(setPayload.path)).mode & 0o777)).toBe(0o600)

    const statusRes = await runCli(["auth", "status", "--json"])
    expect(statusRes.code).toBe(0)
    expect(statusRes.stdout).not.toContain(secret)
    expect((JSON.parse(statusRes.stdout) as { authenticated: boolean; source: string }).source).toBe("auth.json")

    const clearRes = await runCli(["auth", "clear", "--json"])
    expect(clearRes.code).toBe(0)
    expect((JSON.parse(clearRes.stdout) as { cleared: boolean }).cleared).toBe(true)

    // 3b) `config set` must not write env OPENCODE_API_KEY to config.json, and `config list`/`get` mask secrets.
    await writeFile(
      join(home, ".config", "focuscode", "config.json"),
      JSON.stringify({ apiKey: "public", gateway: { host: "127.0.0.1", port: 4010, key: "gw-secret-key-5678" } }, null, 2) + "\n",
      "utf8",
    )
    const cfgSetRes = await runCli(["config", "set", "maxRotations", "7"], 30_000, {
      OPENCODE_API_KEY: "sk-env-must-not-write-disk",
    })
    expect(cfgSetRes.code).toBe(0)
    const diskConfig = JSON.parse(await readFile(join(home, ".config", "focuscode", "config.json"), "utf8")) as {
      apiKey: string
      maxRotations: number
    }
    expect(diskConfig.maxRotations).toBe(7)
    expect(diskConfig.apiKey).toBe("public")

    const cfgListRes = await runCli(["config", "list", "--json"])
    expect(cfgListRes.code).toBe(0)
    expect(cfgListRes.stdout).not.toContain("gw-secret-key-5678")
    expect(cfgListRes.stdout).toContain("gw-sec...5678")

    // 4) `engine status` & `engine path`
    const engineStatus = await runCli(["engine", "status", "--json"])
    expect(engineStatus.code).toBe(0)
    const esPayload = JSON.parse(engineStatus.stdout) as { platform: string; managedPath: string }
    expect(esPayload.platform).toBe(`${process.platform}-${process.arch}`)
    expect(esPayload.managedPath).toContain("opencode")

    // 5) `reset --force --json` & `--critic` without `--critic-repair` exiting 1 on FAIL
    const server = startFakeServer(async (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/models") return json(catalog)
      const body = (await request.json()) as { messages: { role: string; content: string }[] }
      const last = body.messages.at(-1)?.content ?? ""
      if (last.includes("--- PRIMARY RESPONSE ---")) {
        return sse([chatDelta('{"verdict":"FAIL","findings":["unverified claim"]}'), chatDone()])
      }
      return sse([chatDelta("answer with claim"), chatDone()])
    })
    await configure(server.url)
    try {
      const criticFail = await runCli(["run", "--json", "--yolo", "--critic", "--critic-repair=false", "check this"])
      expect(criticFail.code).toBe(1)
      const cfPayload = JSON.parse(criticFail.stdout) as { code: number; critic: { passed: boolean; verdict: string } }
      expect(cfPayload.code).toBe(1)
      expect(cfPayload.critic.passed).toBe(false)
      expect(cfPayload.critic.verdict).toBe("FAIL")

      // `reset --force` rejects short-circuiting even though upstream returns 200; fails cleanly with no engines.
      const resetForce = await runCli(
        ["reset", "--force", "--json", "--warp-attempts", "1", "--tor-attempts", "1"],
        30_000,
        { WARP_CLI: join(root, "no-warp"), TOR_BINARY: join(root, "no-tor") },
      )
      expect(resetForce.code).toBe(1)
      const rfPayload = JSON.parse(resetForce.stdout) as { ok: boolean; engine: string | null; probe: { state: string } | null }
      expect(rfPayload.ok).toBe(false)
      // Since --force skipped the initial healthy short-circuit, no initial probe returned engine=null ok=true.
      expect(rfPayload.engine).toBeNull()
    } finally {
      await server.stop()
    }
  }, 40_000)
})

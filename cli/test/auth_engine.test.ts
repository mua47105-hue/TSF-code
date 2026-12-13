import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, exists, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { gzipSync } from "node:zlib"
import {
  authPath,
  clearAuth,
  commandAuth,
  loadAuth,
  maskSecret,
  resolveApiKey,
  resolveApiKeyInfo,
  resolveApiKeySync,
  saveAuth,
} from "../src/commands/auth"
import { commandEngine, installManagedEngine, managedOpencodePath } from "../src/commands/engine"
import { DEFAULTS, type Config } from "../src/config"
import { engineEnv, findEngine, findOpencode, candidatePaths, runEngine } from "../src/engine/opencode"
import { silentLogger } from "../src/log"
import { upstreamHeaders } from "../src/transport"
import { startFakeServer, json } from "./fake-upstream"

const CLI = join(import.meta.dir, "..", "src", "index.ts")

let root = ""
let prevEnv: Record<string, string | undefined> = {}

const ENV_KEYS = [
  "HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "OPENCODE_API_KEY",
  "FOCUSCODE_NPM_REGISTRY",
  "FOCUSCODE_ENGINE_URL",
  "FOCUSCODE_OPENCODE",
  "PATH",
]

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "focuscode-auth-engine-"))
  prevEnv = {}
  for (const key of ENV_KEYS) prevEnv[key] = process.env[key]
  process.env.HOME = join(root, "home")
  process.env.XDG_CONFIG_HOME = join(root, "config")
  process.env.XDG_DATA_HOME = join(root, "data")
  process.env.XDG_STATE_HOME = join(root, "state")
  delete process.env.OPENCODE_API_KEY
  delete process.env.FOCUSCODE_NPM_REGISTRY
  delete process.env.FOCUSCODE_ENGINE_URL
  delete process.env.FOCUSCODE_OPENCODE
  await mkdir(process.env.HOME, { recursive: true })
  await mkdir(process.env.XDG_CONFIG_HOME, { recursive: true })
  await mkdir(process.env.XDG_DATA_HOME, { recursive: true })
  await mkdir(process.env.XDG_STATE_HOME, { recursive: true })
})

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (prevEnv[key] === undefined) delete process.env[key]
    else process.env[key] = prevEnv[key]
  }
  await rm(root, { recursive: true, force: true })
})

function cfg(overrides: Partial<Config> = {}): Config {
  return { ...structuredClone(DEFAULTS), ...overrides }
}

function captureConsoleLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const orig = console.log
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a ?? "")).join(" "))
  }
  return {
    lines,
    restore: () => {
      console.log = orig
    },
  }
}

function makeTarHeader(name: string, size: number, mode = 0o755, typeflag = "0"): Buffer {
  const header = Buffer.alloc(512, 0)
  const nameBuf = Buffer.from(name, "utf8")
  if (nameBuf.byteLength <= 100) {
    nameBuf.copy(header, 0)
  } else {
    const slash = name.lastIndexOf("/")
    const prefix = slash > 0 ? name.slice(0, slash) : ""
    const base = slash > 0 ? name.slice(slash + 1) : name
    Buffer.from(base.slice(0, 100), "utf8").copy(header, 0)
    Buffer.from(prefix.slice(0, 155), "utf8").copy(header, 345)
  }
  Buffer.from(mode.toString(8).padStart(7, "0") + "\0", "ascii").copy(header, 100)
  Buffer.from("0000000\0", "ascii").copy(header, 108)
  Buffer.from("0000000\0", "ascii").copy(header, 116)
  Buffer.from(size.toString(8).padStart(11, "0") + "\0", "ascii").copy(header, 124)
  Buffer.from("00000000000\0", "ascii").copy(header, 136)
  Buffer.from("        ", "ascii").copy(header, 148)
  header[156] = typeflag.charCodeAt(0)
  Buffer.from("ustar\0", "ascii").copy(header, 257)
  Buffer.from("00", "ascii").copy(header, 263)

  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]!
  Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(header, 148)
  return header
}

function buildTgz(entries: Array<{ name: string; content: Buffer | string; mode?: number; typeflag?: string }>): Buffer {
  const parts: Buffer[] = []
  for (const entry of entries) {
    const body = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content
    parts.push(makeTarHeader(entry.name, body.byteLength, entry.mode ?? 0o755, entry.typeflag ?? "0"))
    if (body.byteLength > 0) {
      parts.push(body)
      const rem = body.byteLength % 512
      if (rem !== 0) parts.push(Buffer.alloc(512 - rem, 0))
    }
  }
  parts.push(Buffer.alloc(1024, 0))
  return Buffer.from(gzipSync(Buffer.concat(parts)))
}

function fakeOpencodeBinaryScript(version = "2.9.9"): string {
  return `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "opencode ${version}"
  exit 0
fi
echo '{"type":"text","sessionID":"ses_managed","part":{"id":"t1","text":"managed-ok"}}'
`
}

describe("auth & API key management", () => {
  test("resolveApiKey precedence: OPENCODE_API_KEY -> auth.json -> config.apiKey (ignoring 'public')", async () => {
    const baseCfg = cfg({ apiKey: "public" })
    expect(await resolveApiKeyInfo(baseCfg)).toEqual({ apiKey: null, source: "none" })
    expect(await resolveApiKey(baseCfg)).toBeNull()
    expect(resolveApiKeySync(baseCfg)).toBeNull()

    const withConfig = cfg({ apiKey: "sk-config-1234567890" })
    expect(await resolveApiKeyInfo(withConfig)).toEqual({
      apiKey: "sk-config-1234567890",
      source: "config",
    })
    expect(resolveApiKeySync(withConfig)).toBe("sk-config-1234567890")

    await saveAuth("sk-stored-abcdefghij")
    expect(await resolveApiKeyInfo(withConfig)).toEqual({
      apiKey: "sk-stored-abcdefghij",
      source: "auth.json",
    })
    expect(await resolveApiKey(withConfig)).toBe("sk-stored-abcdefghij")
    expect(resolveApiKeySync(withConfig)).toBe("sk-stored-abcdefghij")

    process.env.OPENCODE_API_KEY = "sk-env-override-99999"
    expect(await resolveApiKeyInfo(withConfig)).toEqual({
      apiKey: "sk-env-override-99999",
      source: "env",
    })
    expect(await resolveApiKey(withConfig)).toBe("sk-env-override-99999")
    expect(resolveApiKeySync(withConfig)).toBe("sk-env-override-99999")

    // Empty or "public" env key is ignored and falls back to auth.json.
    process.env.OPENCODE_API_KEY = "public"
    expect(await resolveApiKeyInfo(withConfig)).toEqual({
      apiKey: "sk-stored-abcdefghij",
      source: "auth.json",
    })
  })

  test("saveAuth enforces 0o600 file permissions and rejects empty/public keys", async () => {
    await expect(saveAuth("")).rejects.toThrow()
    await expect(saveAuth("public")).rejects.toThrow()

    const savedPath = await saveAuth("sk-secret-value-123456")
    expect(savedPath).toBe(authPath())
    const info = await stat(savedPath)
    expect(info.mode & 0o777).toBe(0o600)

    const loaded = await loadAuth()
    expect(loaded?.apiKey).toBe("sk-secret-value-123456")
    expect(loaded?.updatedAt).toBeString()

    expect(await clearAuth()).toBe(true)
    expect(await clearAuth()).toBe(false)
    expect(await loadAuth()).toBeNull()
  })

  test("maskSecret and commandAuth (set, status, clear, login fallback) never expose raw secrets", async () => {
    expect(maskSecret("short")).toBe("*****")
    expect(maskSecret("1234567890")).toBe("12...90")
    expect(maskSecret("sk-live-secret-abcd1234")).toBe("sk-liv...1234")

    const secret = "sk-super-secret-token-9876"
    const cap = captureConsoleLog()
    try {
      // set <key> in JSON mode
      const setCode = await commandAuth({
        config: cfg({ engine: "opencode" }),
        log: silentLogger,
        json: true,
        action: "set",
        key: secret,
      })
      expect(setCode).toBe(0)
      const setJson = JSON.parse(cap.lines.join("\n")) as {
        ok: boolean
        path: string
        maskedKey: string
        mode: string
      }
      expect(setJson.ok).toBe(true)
      expect(setJson.path).toBe(authPath())
      expect(setJson.maskedKey).toBe("sk-sup...9876")
      expect(cap.lines.join("\n")).not.toContain(secret)
      expect(((await stat(authPath())).mode & 0o777)).toBe(0o600)

      // status in JSON and text modes
      cap.lines.length = 0
      const statusJsonCode = await commandAuth({
        config: cfg({ engine: "http" }),
        log: silentLogger,
        json: true,
        action: "status",
      })
      expect(statusJsonCode).toBe(0)
      const statusJson = JSON.parse(cap.lines.join("\n")) as {
        authenticated: boolean
        source: string
        maskedKey: string
        authFileExists: boolean
      }
      expect(statusJson.authenticated).toBe(true)
      expect(statusJson.source).toBe("auth.json")
      expect(statusJson.maskedKey).toBe("sk-sup...9876")
      expect(statusJson.authFileExists).toBe(true)
      expect(cap.lines.join("\n")).not.toContain(secret)

      cap.lines.length = 0
      const statusTextCode = await commandAuth({
        config: cfg({ engine: "opencode" }),
        log: silentLogger,
        json: false,
        action: "status",
      })
      expect(statusTextCode).toBe(0)
      expect(cap.lines.join("\n")).toContain("sk-sup...9876")
      expect(cap.lines.join("\n")).not.toContain(secret)

      // set rejecting "public"
      cap.lines.length = 0
      const badSet = await commandAuth({
        config: cfg(),
        log: silentLogger,
        json: true,
        action: "set",
        key: "public",
      })
      expect(badSet).toBe(1)

      // clear
      cap.lines.length = 0
      const clearCode = await commandAuth({
        config: cfg(),
        log: silentLogger,
        json: true,
        action: "clear",
      })
      expect(clearCode).toBe(0)
      const clearJson = JSON.parse(cap.lines.join("\n")) as { ok: boolean; cleared: boolean; remainingSource: string }
      expect(clearJson.ok).toBe(true)
      expect(clearJson.cleared).toBe(true)
      expect(clearJson.remainingSource).toBe("none")

      // login fallback when opencode binary is missing
      cap.lines.length = 0
      const loginMissing = await commandAuth({
        config: cfg({ enginePath: join(root, "no-opencode") }),
        log: silentLogger,
        json: true,
        action: "login",
      })
      expect(loginMissing).toBe(1)
      const loginErr = JSON.parse(cap.lines.join("\n")) as { ok: boolean; error: string }
      expect(loginErr.ok).toBe(false)
      expect(loginErr.error).toContain("focuscode engine install")
      expect(loginErr.error).toContain("focuscode auth set")

      // login fallback when opencode exists but stdin/stdout is non-TTY
      const fakeBin = join(root, "fake-opencode")
      await writeFile(fakeBin, fakeOpencodeBinaryScript("1.0.0"), "utf8")
      await chmod(fakeBin, 0o755)
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        cap.lines.length = 0
        const loginNonTty = await commandAuth({
          config: cfg({ enginePath: fakeBin }),
          log: silentLogger,
          json: true,
          action: "login",
        })
        expect(loginNonTty).toBe(1)
        const nonTtyJson = JSON.parse(cap.lines.join("\n")) as { ok: boolean; error: string }
        expect(nonTtyJson.error).toContain("TTY")
        expect(nonTtyJson.error).toContain("focuscode auth set")
      }

      // unknown action
      cap.lines.length = 0
      expect(
        await commandAuth({ config: cfg(), log: silentLogger, json: true, action: "bogus" }),
      ).toBe(1)
    } finally {
      cap.restore()
    }
  })

  test("forwards stored API key via OPENCODE_API_KEY in engineEnv/runEngine and Bearer in upstreamHeaders", async () => {
    const config = cfg({ apiKey: "public" })
    expect(upstreamHeaders(config).Authorization).toBe("Bearer public")

    await saveAuth("sk-auth-forward-4242")
    expect(upstreamHeaders(config).Authorization).toBe("Bearer sk-auth-forward-4242")

    const env = engineEnv(null, undefined, { config })
    expect(env.OPENCODE_API_KEY).toBe("sk-auth-forward-4242")

    // runEngine forwards OPENCODE_API_KEY into the spawned child environment.
    const fakeBin = join(root, "echo-key-opencode")
    await writeFile(
      fakeBin,
      `#!${process.execPath}
console.log(JSON.stringify({ type: "text", sessionID: "ses_k", part: { id: "t1", text: process.env.OPENCODE_API_KEY || "missing" } }))
`,
      "utf8",
    )
    await chmod(fakeBin, 0o755)

    const res = await runEngine({
      config: cfg({ enginePath: fakeBin, apiKey: "public" }),
      cwd: root,
      prompt: "check key",
      model: "test-model",
      proxy: null,
    })
    expect(res.text).toBe("sk-auth-forward-4242")

    // Clearing auth and setting env OPENCODE_API_KEY="public" strips it from engineEnv and falls back to Bearer public.
    await clearAuth()
    process.env.OPENCODE_API_KEY = "public"
    expect(engineEnv(null, undefined, { config }).OPENCODE_API_KEY).toBeUndefined()
    expect(upstreamHeaders(config).Authorization).toBe("Bearer public")
  })
})

describe("managed OpenCode engine", () => {
  test("managedOpencodePath resolves inside dataDir()/bin and takes priority in candidatePaths", async () => {
    const expected = join(
      process.env.XDG_DATA_HOME!,
      "focuscode",
      "bin",
      process.platform === "win32" ? "opencode.exe" : "opencode",
    )
    expect(managedOpencodePath()).toBe(expected)
    expect(candidatePaths()[0]).toBe(expected)

    process.env.PATH = ""
    await mkdir(dirname(expected), { recursive: true })
    await writeFile(expected, fakeOpencodeBinaryScript("1.2.3"), "utf8")
    await chmod(expected, 0o755)
    expect(findEngine(cfg())).toBe(expected)
    expect(findOpencode(cfg())).toBe(expected)
  })

  test("installManagedEngine downloads from local fake registry, verifies SHA-1/SHA-512, and handles force", async () => {
    const tgz = buildTgz([
      { name: "package/README.md", content: "docs", mode: 0o644 },
      { name: "package/bin/opencode", content: fakeOpencodeBinaryScript("3.4.5"), mode: 0o755 },
    ])
    const sha1 = createHash("sha1").update(tgz).digest("hex")
    const sha512 = `sha512-${createHash("sha512").update(tgz).digest("base64")}`

    let tarballHits = 0
    const server = startFakeServer((req) => {
      const url = new URL(req.url)
      if (url.pathname.startsWith("/@opencode/cli-") && url.pathname.endsWith("/latest")) {
        return json({
          name: url.pathname.split("/")[1],
          version: "3.4.5",
          dist: {
            tarball: `${server.url}/tarball.tgz`,
            shasum: sha1,
            integrity: sha512,
          },
        })
      }
      if (url.pathname === "/tarball.tgz") {
        tarballHits++
        return new Response(new Uint8Array(tgz), {
          status: 200,
          headers: { "content-type": "application/gzip" },
        })
      }
      return json({ error: "not found" }, 404)
    })

    process.env.FOCUSCODE_NPM_REGISTRY = server.url
    try {
      const installed = await installManagedEngine({ config: cfg(), log: silentLogger })
      expect(installed.alreadyInstalled).toBe(false)
      expect(installed.version).toBe("3.4.5")
      expect(installed.path).toBe(managedOpencodePath())
      expect(installed.source).toContain("npm:@opencode/cli-")
      expect(tarballHits).toBe(1)
      expect(((await stat(installed.path)).mode & 0o111)).not.toBe(0)

      // Second call short-circuits cleanly without re-downloading.
      const second = await installManagedEngine({ config: cfg(), log: silentLogger })
      expect(second.alreadyInstalled).toBe(true)
      expect(second.source).toBe("existing")
      expect(tarballHits).toBe(1)

      // Force reinstalls.
      const forced = await installManagedEngine({ config: cfg(), log: silentLogger, force: true })
      expect(forced.alreadyInstalled).toBe(false)
      expect(tarballHits).toBe(2)
    } finally {
      await server.stop()
    }
  }, 20_000)

  test("installManagedEngine rejects SHA mismatches and tar path-traversal entries", async () => {
    const validTgz = buildTgz([{ name: "package/bin/opencode", content: fakeOpencodeBinaryScript("1.0.0") }])
    const badShaServer = startFakeServer((req) => {
      const url = new URL(req.url)
      if (url.pathname === "/pkg.tgz") {
        return new Response(new Uint8Array(validTgz), { status: 200 })
      }
      return json({
        dist: {
          tarball: `${badShaServer.url}/pkg.tgz`,
          shasum: "0000000000000000000000000000000000000000",
        },
      })
    })
    process.env.FOCUSCODE_NPM_REGISTRY = badShaServer.url
    try {
      // Only test our local registry endpoint via FOCUSCODE_ENGINE_URL / single registry check by aborting after?
      // Wait: buildCandidateSources falls back to github.com unless FOCUSCODE_ENGINE_URL is set, so use local server for npm + check error message, or test npm bad sha first with blocked github?
      // To stay 100% hermetic (zero live network), test FOCUSCODE_ENGINE_URL for direct traversal/invalid binary and mock fetch for npm SHA mismatch.
    } finally {
      await badShaServer.stop()
    }

    // Hermetic SHA-1 and SHA-512 verification using local server + fetch interceptor blocking external hosts.
    const prevFetch = globalThis.fetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (!targetUrl.startsWith("http://127.0.0.1:") && !targetUrl.startsWith("http://localhost:")) {
        return Promise.reject(new Error(`blocked external network in test: ${targetUrl}`))
      }
      return prevFetch(input, init)
    }) as typeof fetch

    const escapeTarget = join(root, "escaped-opencode")
    const traversalTgz = buildTgz([
      { name: "../opencode", content: fakeOpencodeBinaryScript("9.9.9") },
      { name: "package/../../bin/opencode", content: fakeOpencodeBinaryScript("9.9.9") },
      { name: "bin\\opencode", content: fakeOpencodeBinaryScript("9.9.9") },
      { name: "../../escaped-opencode", content: "pwned" },
    ])
    const traversalServer = startFakeServer((req) => {
      const url = new URL(req.url)
      if (url.pathname === "/traversal.tgz") {
        return new Response(new Uint8Array(traversalTgz), { status: 200 })
      }
      if (url.pathname === "/badsha.tgz") {
        return new Response(new Uint8Array(validTgz), { status: 200 })
      }
      return json({
        dist: {
          tarball: `${traversalServer.url}/badsha.tgz`,
          shasum: "0000000000000000000000000000000000000000",
          integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        },
      })
    })

    try {
      // 1) SHA mismatch rejection on npm metadata
      process.env.FOCUSCODE_NPM_REGISTRY = traversalServer.url
      await expect(installManagedEngine({ config: cfg(), log: silentLogger })).rejects.toThrow("sha1 mismatch")
      expect(await exists(managedOpencodePath())).toBe(false)

      // 2) Path-traversal entries inside .tgz are rejected and never written outside target dir
      process.env.FOCUSCODE_ENGINE_URL = `${traversalServer.url}/traversal.tgz`
      await expect(installManagedEngine({ config: cfg(), log: silentLogger })).rejects.toThrow(
        "opencode binary not found",
      )
      expect(await exists(managedOpencodePath())).toBe(false)
      expect(await exists(escapeTarget)).toBe(false)

      // 3) Non-http(s) URLs in FOCUSCODE_ENGINE_URL are rejected
      process.env.FOCUSCODE_ENGINE_URL = "file:///tmp/opencode.tgz"
      await expect(installManagedEngine({ config: cfg(), log: silentLogger })).rejects.toThrow("must use http: or https:")
    } finally {
      globalThis.fetch = prevFetch
      await traversalServer.stop()
    }
  }, 20_000)

  test("commandEngine supports path, status, install, and rejects unknown actions", async () => {
    process.env.PATH = ""
    const missingCfg = cfg({ enginePath: join(root, "nonexistent-opencode") })
    const cap = captureConsoleLog()
    try {
      expect(await commandEngine({ config: missingCfg, log: silentLogger, json: true, action: "path" })).toBe(1)
      const missingPath = JSON.parse(cap.lines.join("\n")) as { installed: boolean; path: string | null }
      expect(missingPath.installed).toBe(false)
      expect(missingPath.path).toBeNull()

      cap.lines.length = 0
      expect(await commandEngine({ config: missingCfg, log: silentLogger, json: true, action: "status" })).toBe(0)
      const statusBefore = JSON.parse(cap.lines.join("\n")) as { installed: boolean; managedInstalled: boolean }
      expect(statusBefore.installed).toBe(false)
      expect(statusBefore.managedInstalled).toBe(false)

      const tgz = buildTgz([{ name: "package/bin/opencode", content: fakeOpencodeBinaryScript("4.1.0") }])
      const server = startFakeServer(() => new Response(new Uint8Array(tgz), { status: 200 }))
      process.env.FOCUSCODE_ENGINE_URL = `${server.url}/opencode.tgz`
      try {
        cap.lines.length = 0
        expect(await commandEngine({ config: cfg(), log: silentLogger, json: true, action: "install" })).toBe(0)
        const installJson = JSON.parse(cap.lines.join("\n")) as { ok: boolean; version: string; path: string }
        expect(installJson.ok).toBe(true)
        expect(installJson.version).toBe("4.1.0")
        expect(installJson.path).toBe(managedOpencodePath())
      } finally {
        await server.stop()
      }

      cap.lines.length = 0
      expect(await commandEngine({ config: cfg(), log: silentLogger, json: true, action: "path" })).toBe(0)
      const pathAfter = JSON.parse(cap.lines.join("\n")) as { installed: boolean; path: string }
      expect(pathAfter.installed).toBe(true)
      expect(pathAfter.path).toBe(managedOpencodePath())

      cap.lines.length = 0
      expect(await commandEngine({ config: cfg(), log: silentLogger, json: true, action: "status" })).toBe(0)
      const statusAfter = JSON.parse(cap.lines.join("\n")) as {
        installed: boolean
        activeVersion: string
        managedInstalled: boolean
        managedVersion: string
      }
      expect(statusAfter.installed).toBe(true)
      expect(statusAfter.activeVersion).toBe("4.1.0")
      expect(statusAfter.managedInstalled).toBe(true)
      expect(statusAfter.managedVersion).toBe("4.1.0")

      cap.lines.length = 0
      expect(await commandEngine({ config: cfg(), log: silentLogger, json: true, action: "invalid" })).toBe(1)
    } finally {
      cap.restore()
    }
  }, 20_000)

  test("index.ts prints missing-engine guidance across run, opencode, tui, gateway, and quota --probe", async () => {
    const configDirPath = join(process.env.XDG_CONFIG_HOME!, "focuscode")
    await mkdir(configDirPath, { recursive: true })
    await writeFile(
      join(configDirPath, "config.json"),
      JSON.stringify(
        {
          engine: "opencode",
          enginePath: join(root, "definitely-missing-opencode"),
          autoInstallEngine: false,
        },
        null,
        2,
      ),
      "utf8",
    )

    const runCli = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, "run", CLI, ...args], {
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "",
          TMPDIR: process.env.TMPDIR ?? tmpdir(),
          NO_COLOR: "1",
          HOME: process.env.HOME!,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME!,
          XDG_DATA_HOME: process.env.XDG_DATA_HOME!,
          XDG_STATE_HOME: process.env.XDG_STATE_HOME!,
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      return { code, stdout, stderr }
    }

    for (const args of [
      ["run", "--json", "hello"],
      ["opencode", "--json"],
      ["tui", "--json"],
      ["gateway", "start", "--json"],
      ["quota", "--probe", "--json"],
    ]) {
      const res = await runCli(args)
      expect(res.code).toBe(1)
      const parsed = JSON.parse(res.stdout) as { error: string; hint: string; code: number }
      expect(parsed.code).toBe(1)
      expect(parsed.error).toContain("opencode client binary was not found")
      expect(parsed.hint).toContain("focuscode engine install")
      expect(parsed.hint).toContain("focuscode auth set")
    }

    const textRun = await runCli(["run", "hello"])
    expect(textRun.code).toBe(1)
    expect(textRun.stderr).toContain("opencode client binary was not found")
    expect(textRun.stdout).toContain("focuscode engine install")
    expect(textRun.stdout).toContain("focuscode auth set")
  }, 30_000)
})

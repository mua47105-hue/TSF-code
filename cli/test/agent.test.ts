import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { ChatMessage } from "../src/upstream"
import type { Renderer } from "../src/ui"
import { Ui } from "../src/ui"
import { runAgent, trimHistory } from "../src/agent/loop"
import { newSession } from "../src/agent/session"
import { silentLogger } from "../src/log"
import { DEFAULTS } from "../src/config"
import { startFakeServer, sse, chatDelta, chatDone, FREE_LIMIT, json } from "./fake-upstream"

let dataHome = ""

beforeAll(async () => {
  dataHome = await mkdtemp(join(tmpdir(), "focuscode-agent-"))
  process.env.XDG_DATA_HOME = dataHome
  process.env.XDG_STATE_HOME = dataHome
})

afterAll(async () => {
  await rm(dataHome, { recursive: true, force: true })
  delete process.env.XDG_DATA_HOME
  delete process.env.XDG_STATE_HOME
})

class Recorder implements Renderer {
  textContent = ""
  tools: { name: string; result: string }[] = []
  notices: string[] = []
  errors: string[] = []
  text(delta: string) {
    this.textContent += delta
  }
  reasoning() {}
  toolStart() {}
  toolEnd(name: string, result: { content: string }) {
    this.tools.push({ name, result: result.content })
  }
  notice(message: string) {
    this.notices.push(message)
  }
  error(message: string) {
    this.errors.push(message)
  }
  endTurn() {}
}

function baseConfig(url: string, models = ["test-model"]) {
  return { ...DEFAULTS, baseUrl: url, models, model: models[0] }
}

function toolCallResponse() {
  return sse([
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      model: "test-model",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "bash", arguments: '{"command":"echo hi"}' },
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

describe("agent loop", () => {
  test("runs a tool call and feeds the result back to the model", async () => {
    const bodies: Record<string, unknown>[] = []
    let calls = 0
    const server = startFakeServer(async (request) => {
      bodies.push((await request.json()) as Record<string, unknown>)
      calls++
      if (calls === 1) return toolCallResponse()
      return sse([chatDelta("all "), chatDelta("done"), chatDone()])
    })

    try {
      const session = newSession(process.cwd(), "test-model")
      const recorder = new Recorder()
      const result = await runAgent({
        config: baseConfig(server.url),
        session,
        userInput: "say hi",
        model: "test-model",
        proxy: null,
        yolo: true,
        maxSteps: 4,
        renderer: recorder,
        ui: new Ui({ interactive: false }),
        log: silentLogger,
        reset: async () => ({ ok: false, proxy: null }),
      })

      expect(result.text).toBe("all done")
      expect(calls).toBe(2)
      expect(recorder.tools).toEqual([{ name: "bash", result: "hi" }])

      const second = bodies[1].messages as ChatMessage[]
      const assistant = second.find((message) => message.role === "assistant")!
      expect(assistant.role === "assistant" && assistant.tool_calls?.[0].function.name).toBe("bash")
      const tool = second.find((message) => message.role === "tool") as { content: string }
      expect(tool.content).toBe("hi")

      expect(session.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"])
      expect(session.title).toBe("say hi")
    } finally {
      await server.stop()
    }
  })

  test("rotates the egress on a free-limit refusal and retries the step", async () => {
    let calls = 0
    let resets = 0
    const server = startFakeServer(() => {
      calls++
      if (calls === 1) return json(FREE_LIMIT, 429)
      return sse([chatDelta("recovered"), chatDone()])
    })

    try {
      const session = newSession(process.cwd(), "test-model")
      const recorder = new Recorder()
      const result = await runAgent({
        config: baseConfig(server.url),
        session,
        userInput: "hello",
        model: "test-model",
        proxy: null,
        yolo: true,
        maxSteps: 3,
        renderer: recorder,
        ui: new Ui({ interactive: false }),
        log: silentLogger,
        reset: async () => {
          resets++
          return { ok: true, proxy: null }
        },
      })

      expect(result.text).toBe("recovered")
      expect(result.resets).toBe(1)
      expect(resets).toBe(1)
      expect(calls).toBe(2)
      expect(recorder.errors[0]).toContain("Free usage limit")
    } finally {
      await server.stop()
    }
  })

  test("stops with a reset error when rotation fails and auto-reset is allowed", async () => {
    const server = startFakeServer(() => json(FREE_LIMIT, 429))
    try {
      const session = newSession(process.cwd(), "test-model")
      const promise = runAgent({
        config: baseConfig(server.url),
        session,
        userInput: "hello",
        model: "test-model",
        proxy: null,
        yolo: true,
        maxSteps: 2,
        renderer: new Recorder(),
        ui: new Ui({ interactive: false }),
        log: silentLogger,
        reset: async () => ({ ok: false, proxy: null }),
        maxResets: 1,
      })
      await expect(promise).rejects.toThrow(/could not be restored/)
    } finally {
      await server.stop()
    }
  })

  test("switches to the next model when the current one is unavailable", async () => {
    const seen: string[] = []
    const server = startFakeServer(async (request) => {
      const body = (await request.json()) as { model: string }
      seen.push(body.model)
      if (body.model === "bad-free") return json({ error: { message: "Model is unavailable" } }, 400)
      return sse([chatDelta("from good model"), chatDone()])
    })

    try {
      const session = newSession(process.cwd(), "bad-free")
      const result = await runAgent({
        config: { ...baseConfig(server.url, ["bad-free", "good-free"]), model: null },
        session,
        userInput: "hello",
        model: "bad-free",
        proxy: null,
        yolo: true,
        maxSteps: 2,
        renderer: new Recorder(),
        ui: new Ui({ interactive: false }),
        log: silentLogger,
        reset: async () => ({ ok: false, proxy: null }),
      })
      expect(seen).toEqual(["bad-free", "good-free"])
      expect(result.text).toBe("from good model")
      expect(result.model).toBe("good-free")
    } finally {
      await server.stop()
    }
  })

  test("trimHistory drops oldest complete user turns without leaving orphaned tool messages", () => {
    const session = newSession(process.cwd(), "test-model")
    session.messages = [
      { role: "user", content: "turn-1 " + "a".repeat(80) },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "b".repeat(80) },
      { role: "assistant", content: "reply-1" },
      { role: "user", content: "turn-2" },
      { role: "assistant", content: "reply-2" },
    ]
    trimHistory(session, 50)
    expect(session.messages).toEqual([
      { role: "user", content: "turn-2" },
      { role: "assistant", content: "reply-2" },
    ])
  })

  test("trimHistory drops oldest assistant+tool group in single-turn long tool chains", () => {
    const session = newSession(process.cwd(), "test-model")
    session.messages = [
      { role: "user", content: "fix it" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"1"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "x".repeat(120) },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c2", type: "function", function: { name: "bash", arguments: '{"command":"2"}' } }],
      },
      { role: "tool", tool_call_id: "c2", content: "ok" },
    ]
    trimHistory(session, 150)
    expect(session.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"])
    expect((session.messages[2] as { tool_call_id: string }).tool_call_id).toBe("c2")
  })
})

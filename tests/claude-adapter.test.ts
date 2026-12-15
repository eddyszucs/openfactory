import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { register, type Transport } from "../src/adapters/claude/register.js"
import { startHostDaemon } from "../src/adapters/host/daemon.js"
import { explicitFactory, writeGlobalFactory } from "./helpers.js"

type Hook = ($: any, event: any, next: any) => any

interface Registration {
  event: string
  matcher?: Record<string, unknown>
  hook: Hook
}

function registerFake() {
  const registrations: Registration[] = []
  const on = (event: string, matcherOrHook: any, maybeHook?: any) => {
    const matcher = typeof matcherOrHook === "function" ? undefined : matcherOrHook
    const hook = typeof matcherOrHook === "function" ? matcherOrHook : maybeHook
    registrations.push({ event, matcher, hook })
    const registration = { catch: (_handler: unknown) => registration }
    return registration
  }
  const find = (event: string, value: Record<string, unknown> = {}): Hook => {
    const found = registrations.find((registration) => {
      if (registration.event !== event) return false
      if (!registration.matcher) return true
      return Object.entries(registration.matcher).every(([key, expected]) => {
        const actual = value[key]
        if (expected instanceof RegExp) return expected.test(String(actual ?? ""))
        if (Array.isArray(expected)) return expected.includes(actual)
        return expected === actual
      })
    })
    if (!found) throw new Error(`no hook for ${event} ${JSON.stringify(value)}`)
    return found.hook
  }
  return { on, find, registrations }
}

function fakeDollar(sessionID: string, root: string) {
  const prompts: { text: string }[] = []
  const logs: string[] = []
  const invalidations: string[] = []
  const tools: { name: string; inputSchema: unknown }[] = []
  const commands: { name: string; description?: string }[] = []
  let askIndex = 0
  const answers: string[] = []
  let submitResult: unknown

  const dollar: any = {
    prompts,
    logs,
    invalidations,
    tools,
    commands,
    answers,
    setSubmitResult(value: unknown) {
      submitResult = value
    },
    prompt: {
      submit: async (input: { text: string }) => {
        prompts.push({ text: input.text })
        return submitResult ?? { text: input.text }
      },
    },
    ui: {
      log: (text: string) => logs.push(String(text)),
      invalidate: (event: string) => invalidations.push(event),
      ask: async () => {
        const answer = answers[askIndex] ?? ""
        askIndex += 1
        return answer
      },
    },
    tool: {
      register: async (spec: { name: string; inputSchema: unknown }) => {
        tools.push(spec)
        return { dispose: async () => undefined }
      },
    },
    command: {
      register: async (spec: { name: string }) => {
        commands.push(spec)
        return { dispose: async () => undefined }
      },
    },
    session: {
      id: async () => sessionID,
      root: async () => root,
      cwd: async () => root,
    },
    process: {
      hookEnv: async () => ({}),
      spawn: () => {
        throw new Error("not used in this test")
      },
    },
    env: {
      get: async () => undefined,
      set: async () => undefined,
    },
    http: {
      fetch: async () => {
        throw new Error("not used in this test")
      },
    },
    fs: {
      read: async () => {
        throw new Error("not used in this test")
      },
    },
    clock: {
      sleep: async () => undefined,
    },
  }
  return dollar
}

interface Call {
  path: string
  body: Record<string, any>
}

function fakeTransport(handler: (call: Call) => any = () => ({})) {
  const calls: Call[] = []
  const transport: Transport = async (path, body) => {
    const call = { path, body }
    calls.push(call)
    return handler(call)
  }
  return { transport, calls }
}

function createAdapter(options: {
  transport: Transport
  root?: string
  options?: Record<string, unknown>
}) {
  const fake = registerFake()
  register(fake.on, { transport: options.transport, ...(options.options ?? {}) })
  const root = options.root ?? "C:/repo"
  const $ = fakeDollar("session-1", root)
  return { ...fake, $, root }
}

describe("Claude Code mod", () => {
  it("registers the command and tools, then maps command and prompt events", async () => {
    const { transport } = fakeTransport((call) => {
      if (call.path === "/command") return { ok: true, result: { output: "factory list output" } }
      return { ok: true }
    })
    const { find, $, root } = createAdapter({ transport })

    const started = await find("session.start")($, { cwd: root }, async (event: unknown) => event)
    expect(started).toEqual({ cwd: root })
    expect($.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "factory_step",
      "factory_show",
      "factory_brief",
    ])
    expect($.commands.map((command: { name: string }) => command.name)).toEqual(["factory"])

    const output = await find("command.run", { command: "factory" })(
      $,
      { command: "factory", args: "list" },
      async () => ({}),
    )
    expect(output).toEqual({ text: "factory list output", isTextDisplayOnly: true })

    const eventCalls: Call[] = []
    const promptTransport = fakeTransport((call) => {
      eventCalls.push(call)
      return { ok: true }
    }).transport
    const second = createAdapter({ transport: promptTransport })
    await second.find("prompt.submit")(
      second.$,
      { text: "fix the bug", origin: { kind: "composer" } },
      async (event: unknown) => event,
    )
    await second.find("prompt.submit")(
      second.$,
      { text: "from the plugin", origin: { kind: "plugin", name: "openfactories" } },
      async (event: unknown) => event,
    )
    expect(eventCalls[0]?.body).toMatchObject({
      kind: "prompt",
      text: "fix the bug",
      origin: "user",
    })
    expect(eventCalls[1]?.body).toMatchObject({
      kind: "prompt",
      text: "from the plugin",
      origin: "plugin",
    })
  })

  it("maps tool before and after to tool, shell and result evidence, including children", async () => {
    const { transport, calls } = fakeTransport(() => ({ ok: true }))
    const { find, $, root } = createAdapter({ transport })

    const result = await find("tool.call")(
      $,
      { tool: "Bash", tool_use_id: "call-1", command: "npm test", cwd: root },
      async () => ({ text: "all tests passed", result: { exitCode: 0 } }),
    )
    expect(result).toEqual({ text: "all tests passed", result: { exitCode: 0 } })

    expect(calls.map((call) => call.body.kind).filter(Boolean)).toEqual([
      "tool",
      "shell",
      "tool",
      "result",
    ])
    expect(calls[0]?.body).toMatchObject({
      kind: "tool",
      sessionID: "session-1",
      callID: "call-1",
      tool: "bash",
      phase: "before",
    })
    expect(calls[1]?.body).toMatchObject({ kind: "shell", command: "npm test", cwd: root })
    expect(calls[3]?.body).toMatchObject({ kind: "result", exit: 0, output: "all tests passed" })

    calls.length = 0
    await find("tool.call")(
      $,
      { tool: "Read", tool_use_id: "call-2", file_path: "src/a.ts", agentId: "agent-1" },
      async () => ({ text: "contents" }),
    )
    expect(calls[0]?.body.sessionID).toBe("session-1#agent:agent-1")
    expect(calls[0]?.body.paths).toEqual(["src/a.ts"])
  })

  it("routes the factory tools through the host and refuses them in a child", async () => {
    const { transport, calls } = fakeTransport((call) => {
      if (call.path === "/tool/factory_step") return { ok: true, content: "Recorded step 1" }
      if (call.path === "/inject") {
        return {
          ok: true,
          injection: { text: '<factory id="coding">steps</factory>', activeFactoryIDs: ["coding"] },
        }
      }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport })

    const result = await find("tool.call", { tool: "mcp__openfactories__factory_step" })(
      $,
      { tool: "mcp__openfactories__factory_step", factory: "coding", step: 1, status: "done" },
      async () => ({}),
    )
    expect(result.result).toContain("Recorded step 1")
    expect(result.result).toContain('<factory id="coding">')
    expect(calls[0]?.path).toBe("/tool/factory_step")
    expect(calls[0]?.body.input).toMatchObject({ factory: "coding", step: 1, status: "done" })
    expect(calls[1]?.path).toBe("/inject")

    calls.length = 0
    const denied = await find("tool.call", { tool: "mcp__openfactories__factory_step" })(
      $,
      { tool: "mcp__openfactories__factory_step", step: 2, status: "done", agentId: "agent-1" },
      async () => ({}),
    )
    expect(denied.deny).toContain("subagent")
    expect(calls).toHaveLength(0)
  })

  it("injects a section, breaks the prompt cache on a change and hides idle tools", async () => {
    let injection: { text: string; activeFactoryIDs: string[] } | null = {
      text: "first block",
      activeFactoryIDs: ["coding"],
    }
    const { transport } = fakeTransport((call) => {
      if (call.path === "/inject") return { ok: true, injection }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport })

    const composed = await find("prompt.compose")($, {}, async () => ({
      sections: [{ id: "intro", text: "base", scope: "shared" }],
    }))
    expect(composed.sections).toEqual([
      { id: "intro", text: "base", scope: "shared" },
      { id: "openfactories:playbook", text: "first block", scope: "session" },
    ])
    expect($.invalidations).toContain("tool.offer")

    const offered = await find("tool.offer", { tool: "mcp__openfactories__factory_step" })(
      $,
      { tool: "mcp__openfactories__factory_step", for: "list" },
      async () => ({ isOffered: true }),
    )
    expect(offered).toEqual({ isOffered: true, breakPromptCache: true })

    injection = null
    await find("turn.start")($, {}, async (event: unknown) => event)
    await find("prompt.compose")($, {}, async () => ({ sections: [] }))
    const hidden = await find("tool.offer", { tool: "mcp__openfactories__factory_step" })(
      $,
      { tool: "mcp__openfactories__factory_step", for: "list" },
      async () => ({ isOffered: true }),
    )
    expect(hidden).toEqual({ isOffered: false, breakPromptCache: true })
  })

  it("submits a reminder only when the stop check returns one and skips interrupted turns", async () => {
    let reminder: string | undefined = "Finish the closing step."
    const { transport, calls } = fakeTransport((call) => {
      if (call.path === "/turn-end") return { ok: true, reminder, infos: ["Run complete."] }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport })

    const completed = await find("turn.complete")(
      $,
      { reason: "answer", isAborted: false },
      async () => ({ text: "answer" }),
    )
    expect(completed).toEqual({ text: "Run complete." })
    expect($.prompts).toHaveLength(1)
    expect($.prompts[0]?.text).toBe("Finish the closing step.")

    reminder = undefined
    $.prompts.length = 0
    const quiet = await find("turn.complete")(
      $,
      { reason: "answer", isAborted: false },
      async () => ({ text: "answer" }),
    )
    expect(quiet).toEqual({ text: "Run complete." })
    expect($.prompts).toHaveLength(0)

    calls.length = 0
    $.prompts.length = 0
    await find("turn.complete")($, { reason: "aborted", isAborted: true }, async () => ({
      text: "stopped",
    }))
    expect(calls.map((call) => call.path)).toEqual(["/event"])
    expect(calls[0]?.body).toMatchObject({ kind: "turn", outcome: "interrupted" })
    expect($.prompts).toHaveLength(0)
  })

  it("runs the interview with $.ui.ask and falls back to conversation when it is unavailable", async () => {
    const fields = [
      { key: "job", title: "Repeatable job", type: "string", required: true },
      {
        key: "stage",
        title: "Stage",
        type: "string",
        options: [
          { label: "work", value: "work" },
          { label: "verify", value: "verify" },
        ],
      },
    ]
    const { transport } = fakeTransport((call) => {
      if (call.path === "/command") {
        return {
          ok: true,
          result: { prompt: "Interview the user.", form: { title: "New factory", fields } },
        }
      }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport })
    $.answers.push("release", "verify")

    const result = await find("command.run", { command: "factory" })(
      $,
      { command: "factory", args: "new" },
      async () => ({}),
    )
    expect(result.text).toContain("Interview the user.")
    expect(result.text).toContain("- job: release")
    expect(result.text).toContain("- stage: verify")

    const unavailable = fakeTransport((call) => {
      if (call.path === "/command") {
        return {
          ok: true,
          result: { prompt: "Interview the user.", form: { title: "New factory", fields } },
        }
      }
      return { ok: true }
    })
    const second = createAdapter({ transport: unavailable.transport })
    second.$.ui.ask = async () => {
      throw new Error("no terminal")
    }
    const fallback = await second.find("command.run", { command: "factory" })(
      second.$,
      { command: "factory", args: "new" },
      async () => ({}),
    )
    expect(fallback.text).toContain("Ask these questions in conversation")
  })

  it("keeps a refused reminder for the next turn", async () => {
    let reminder: string | undefined = "Finish the closing step."
    const { transport } = fakeTransport((call) => {
      if (call.path === "/turn-end") return { ok: true, ...(reminder ? { reminder } : {}) }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport })
    $.setSubmitResult({ drop: "the session was stopped and nobody has sent input since" })

    await find("turn.complete")($, { reason: "answer", isAborted: false }, async () => ({}))
    expect($.prompts).toHaveLength(1)

    reminder = undefined
    $.setSubmitResult({ text: "ok" })
    await find("turn.complete")($, { reason: "answer", isAborted: false }, async () => ({}))
    expect($.prompts.map((prompt: { text: string }) => prompt.text)).toEqual([
      "Finish the closing step.",
      "Finish the closing step.",
    ])
  })

  it("skips injection while a subagent turn is running", async () => {
    const { transport, calls } = fakeTransport((call) => {
      if (call.path === "/inject")
        return { ok: true, injection: { text: "block", activeFactoryIDs: ["coding"] } }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport })

    await find("turn.start")($, { agentId: "agent-1" }, async (event: unknown) => event)
    const composed = await find("prompt.compose")($, {}, async () => ({
      sections: [{ id: "intro", text: "base", scope: "shared" }],
    }))
    expect(composed.sections).toEqual([{ id: "intro", text: "base", scope: "shared" }])
    expect(calls.some((call) => call.path === "/inject")).toBe(false)
  })

  it("records agent spawns, skips resumes, and supports /factory forget", async () => {
    const { transport, calls } = fakeTransport((call) => {
      if (call.path === "/forget") return { ok: true }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport })

    await find("agent.spawn")(
      $,
      { subagentType: "Explore", description: "read the parser", resume: undefined },
      async (event: unknown) => event,
    )
    expect(calls[0]?.body).toMatchObject({ kind: "factory", action: "spawn", factoryID: "Explore" })

    calls.length = 0
    await find("agent.spawn")(
      $,
      { subagentType: "Explore", resume: { agentId: "agent-1" } },
      async (event: unknown) => event,
    )
    expect(calls).toHaveLength(0)

    const forgotten = await find("command.run", { command: "factory" })(
      $,
      { command: "factory", args: "forget old-session" },
      async () => ({}),
    )
    expect(forgotten).toEqual({
      text: "Forgot the Openfactories ledger for old-session.",
      isTextDisplayOnly: true,
    })
    expect(calls.at(-1)?.path).toBe("/forget")
    expect(calls.at(-1)?.body.sessionID).toBe("old-session")
  })

  it("adds the first-message context only when the fallback is enabled", async () => {
    const { transport, calls } = fakeTransport((call) => {
      if (call.path === "/inject") {
        return {
          ok: true,
          injection: { text: '<factory id="coding">', activeFactoryIDs: ["coding"] },
        }
      }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport, options: { promptContextFallback: true } })

    const result = await find("prompt.context")(
      $,
      { blocks: [{ name: "claudeMd", text: "instructions" }] },
      async (event: unknown) => event,
    )
    expect(result.blocks).toEqual([
      { name: "claudeMd", text: "instructions" },
      { name: "openfactories", text: '<factory id="coding">' },
    ])
    expect(calls[0]?.path).toBe("/inject")

    const disabled = createAdapter({ transport })
    const plain = await disabled.find("prompt.context")(
      disabled.$,
      { blocks: [{ name: "claudeMd", text: "instructions" }] },
      async (event: unknown) => event,
    )
    expect(plain.blocks).toHaveLength(1)
  })

  it("can append the block to engine request bodies for per-request injection", async () => {
    const { transport } = fakeTransport((call) => {
      if (call.path === "/inject") {
        return { ok: true, injection: { text: "factory block", activeFactoryIDs: ["coding"] } }
      }
      return { ok: true }
    })
    const { find, $ } = createAdapter({ transport, options: { perRequestInjection: true } })
    const next = async (event: any) => event
    next.origin = { plugin: "engine", tier: "core" }
    const body = JSON.stringify({
      model: "x",
      system: [{ type: "text", text: "base" }],
      messages: [],
    })

    const changed = await find("http.fetch")($, { init: { body } }, next)
    const parsed = JSON.parse(changed.init.body)
    expect(parsed.system).toEqual([
      { type: "text", text: "base" },
      { type: "text", text: "factory block" },
    ])
    expect(changed.init.compress).toBeUndefined()

    const compose = await find("prompt.compose")($, {}, async () => ({
      sections: [{ id: "intro", text: "base", scope: "shared" }],
    }))
    expect(compose.sections).toEqual([{ id: "intro", text: "base", scope: "shared" }])
  })

  it("registers /factory as an immediate command and passes core options to the daemon", async () => {
    const fake = registerFake()
    register(fake.on, { maxBlockTokens: 1234, generateSkills: true, debug: true, idleMinutes: 5 })
    const root = "C:/repo"
    const $ = fakeDollar("session-1", root)
    const launches: any[] = []
    $.process.run = async (argv: string[], init: unknown) => {
      launches.push({ argv, init })
      return {
        exitCode: 0,
        stdout: `OPENFACTORIES_DAEMON ${JSON.stringify({ port: 12345, project: root, version: "test" })}`,
        stderr: "",
      }
    }
    $.process.hookEnv = async () => ({ CLAUDE_PLUGIN_ROOT: "C:/plugin" })
    $.env.get = async () => undefined
    $.fs.read = async () => {
      throw new Error("missing")
    }
    $.http.fetch = async () => ({ status: 200, ok: true, text: '{"ok":true}', headers: {} })

    await fake.find("session.start")($, { cwd: root }, async (event: unknown) => event)
    expect($.commands[0]?.immediate).toBe(true)

    await fake.find("prompt.submit")(
      $,
      { text: "hello", origin: { kind: "composer" } },
      async (event: unknown) => event,
    )
    expect(launches).toHaveLength(1)
    const argv = launches[0].argv as string[]
    expect(argv).toContain("--detach")
    expect(argv).toContain("--generate-skills")
    expect(argv).toContain("--debug")
    expect(argv).toContain("--max-block-tokens")
    expect(argv[argv.indexOf("--max-block-tokens") + 1]).toBe("1234")
    expect(argv[argv.indexOf("--idle-ms") + 1]).toBe("300000")
  })

  it("passes the daemon bearer token through the environment, not argv, and still connects", async () => {
    const fake = registerFake()
    register(fake.on)
    const root = "C:/repo"
    const $ = fakeDollar("session-1", root)
    const launches: { argv: string[]; init: any }[] = []
    $.process.run = async (argv: string[], init: unknown) => {
      launches.push({ argv, init })
      return {
        exitCode: 0,
        stdout: `OPENFACTORIES_DAEMON ${JSON.stringify({ port: 12345, project: root, version: "test" })}`,
        stderr: "",
      }
    }
    $.process.hookEnv = async () => ({ CLAUDE_PLUGIN_ROOT: "C:/plugin" })
    $.env.get = async () => undefined
    $.fs.read = async () => {
      throw new Error("missing")
    }
    const requests: { url: string; init: any }[] = []
    $.http.fetch = async (url: string, init: any = {}) => {
      requests.push({ url, init })
      if (url.endsWith("/health")) {
        return {
          status: 200,
          ok: true,
          text: `{"ok":true,"projects":[${JSON.stringify(root)}]}`,
          headers: {},
        }
      }
      return { status: 200, ok: true, text: '{"ok":true}', headers: {} }
    }

    await fake.find("prompt.submit")(
      $,
      { text: "hello", origin: { kind: "composer" } },
      async (event: unknown) => event,
    )
    expect(launches).toHaveLength(1)
    const argv = launches[0]!.argv
    const tokenIndex = argv.indexOf("--token")
    // Pre-fix this fails: the token and its flag are on the command line.
    expect(tokenIndex).toBe(-1)
    expect(argv.some((argument) => argument.startsWith("--token"))).toBe(false)
    const token = launches[0]!.init?.env?.OPENFACTORIES_DAEMON_TOKEN
    expect(typeof token).toBe("string")
    expect(token.length).toBeGreaterThan(0)
    expect(argv).not.toContain(token)
    expect(argv.join(" ")).not.toContain(token)

    const event = requests.find((request) => request.url.endsWith("/event"))
    expect(event?.init.headers.authorization).toBe(`Bearer ${token}`)
  })

  it("reaches the generated daemon through the loopback transport and discovery file", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-claude-transport-"))
    const root = path.join(base, "repo")
    const home = path.join(base, "home")
    await fs.mkdir(root, { recursive: true })
    await fs.mkdir(home, { recursive: true })
    await writeGlobalFactory(home, "coding", explicitFactory())
    const daemon = await startHostDaemon({
      root,
      home,
      token: "transport-token",
      port: 0,
      version: "test",
    })
    try {
      const fake = registerFake()
      register(fake.on)
      const $ = fakeDollar("transport-session", root)
      $.fs.read = async (file: string) => fs.readFile(file, "utf8")
      $.http.fetch = async (url: string, init: RequestInit = {}) => {
        const response = await fetch(url, init)
        return {
          status: response.status,
          ok: response.ok,
          headers: Object.fromEntries(response.headers.entries()),
          text: await response.text(),
        }
      }
      $.process.spawn = () => {
        throw new Error("an existing daemon should be reused")
      }

      await fake.find("session.start")($, { cwd: root }, async (event: unknown) => event)
      const command = await fake.find("command.run", { command: "factory" })(
        $,
        { command: "factory", args: "coding" },
        async () => ({}),
      )
      expect(command.text).toContain("coding factory")

      const composed = await fake.find("prompt.compose")($, {}, async () => ({ sections: [] }))
      expect(composed.sections[0].text).toContain('<factory id="coding"')
    } finally {
      await daemon.close()
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  it("negative-caches failed daemon launches during the cooldown and retries after it", async () => {
    const fake = registerFake()
    let now = 1_000_000
    register(fake.on, { now: () => now })
    const root = "C:/repo"
    const $ = fakeDollar("session-1", root)
    let launches = 0
    let failLaunch = true
    let throwNextEvent = false
    $.process.run = async () => {
      launches += 1
      if (failLaunch) return { exitCode: 1, stdout: "", stderr: "broken node" }
      return {
        exitCode: 0,
        stdout: `OPENFACTORIES_DAEMON ${JSON.stringify({ port: 12345, project: root, version: "test" })}`,
        stderr: "",
      }
    }
    $.process.hookEnv = async () => ({ CLAUDE_PLUGIN_ROOT: "C:/plugin" })
    $.env.get = async () => undefined
    $.fs.read = async () => {
      throw new Error("missing")
    }
    let eventPosts = 0
    $.http.fetch = async (url: string) => {
      if (url.endsWith("/health")) {
        return {
          status: 200,
          ok: true,
          text: `{"ok":true,"projects":[${JSON.stringify(root)}]}`,
          headers: {},
        }
      }
      if (throwNextEvent) {
        throwNextEvent = false
        throw new Error("connection dropped")
      }
      if (url.endsWith("/event")) eventPosts += 1
      return { status: 200, ok: true, text: '{"ok":true}', headers: {} }
    }

    const submit = (text: string) =>
      fake.find("prompt.submit")(
        $,
        { text, origin: { kind: "composer" } },
        async (event: unknown) => event,
      )

    await submit("one")
    await submit("two")
    // Pre-fix this is 2: the failed launch is retried on the next hook.
    expect(launches).toBe(1)

    now += 30_000
    await submit("three")
    expect(launches).toBe(2)

    now += 30_000
    failLaunch = false
    eventPosts = 0
    await submit("four")
    expect(launches).toBe(3)
    expect(eventPosts).toBeGreaterThan(0)

    // A successful launch clears the failure cache, so a dropped connection is
    // relaunched immediately without waiting for another cooldown.
    throwNextEvent = true
    await submit("five")
    expect(launches).toBe(4)
  })

  it("does not re-run a tool after its failure when the registration fallback is armed", async () => {
    const { transport, calls } = fakeTransport(() => ({ ok: true }))
    const { find, $ } = createAdapter({ transport })
    const hook = find("tool.call")
    const event = { tool: "Write", tool_use_id: "call-fail", file_path: "src/a.ts" }
    let nextCalls = 0
    const next = async (_event?: unknown) => {
      nextCalls += 1
      throw new Error("tool exploded")
    }

    let outcome: any
    let rejected = false
    try {
      outcome = await hook($, event, next)
    } catch {
      rejected = true
      // Mirror the registration's `.catch(($, event, next) => next(event))`.
      try {
        outcome = await next(event)
      } catch (fallbackError) {
        outcome = fallbackError
      }
    }

    expect(rejected).toBe(false)
    expect(nextCalls).toBe(1)
    expect(outcome).toEqual({ deny: expect.any(String) })
    const errorEvent = calls.find(
      (call) => call.path === "/event" && call.body.kind === "tool" && call.body.phase === "after",
    )
    expect(errorEvent?.body).toMatchObject({
      kind: "tool",
      sessionID: "session-1",
      callID: "call-fail",
      tool: "Write",
      phase: "after",
      status: "error",
      paths: ["src/a.ts"],
      output: "tool exploded",
    })
  })

  it("does not call next twice when tool.check's next rejects", async () => {
    const { transport } = fakeTransport(() => ({ ok: true }))
    const { find, $ } = createAdapter({ transport })
    const hook = find("tool.check")
    let nextCalls = 0
    const next = async (_event?: unknown) => {
      nextCalls += 1
      throw new Error("check exploded")
    }

    let outcome: any
    let rejected = false
    try {
      outcome = await hook($, { tool: "Write" }, next)
    } catch {
      rejected = true
      try {
        outcome = await next({ tool: "Write" })
      } catch (fallbackError) {
        outcome = fallbackError
      }
    }

    expect(rejected).toBe(false)
    expect(nextCalls).toBe(1)
    expect(outcome).toMatchObject({ decision: "deny" })
  })

  it("runs the fail-open fallback inside hooks when setup throws before next", async () => {
    const { transport } = fakeTransport(() => ({ ok: true }))
    const { find, $ } = createAdapter({ transport })
    $.session.id = async () => {
      throw new Error("session lookup failed")
    }

    let promptNextCalls = 0
    const promptEvent = { text: "hello", origin: { kind: "composer" } }
    const promptNext = async (event: unknown) => {
      promptNextCalls += 1
      return { event, via: "prompt" }
    }
    await expect(find("prompt.submit")($, promptEvent, promptNext)).resolves.toEqual({
      event: promptEvent,
      via: "prompt",
    })
    expect(promptNextCalls).toBe(1)

    let toolNextCalls = 0
    const toolEvent = { tool: "Write", tool_use_id: "call-1", file_path: "src/a.ts" }
    const toolNext = async (event: unknown) => {
      toolNextCalls += 1
      return { event, via: "tool" }
    }
    await expect(find("tool.call")($, toolEvent, toolNext)).resolves.toEqual({
      event: toolEvent,
      via: "tool",
    })
    expect(toolNextCalls).toBe(1)

    let offerNextCalls = 0
    const offerEvent = { tool: "mcp__openfactories__factory_step", for: "list" }
    const offerNext = async (event: unknown) => {
      offerNextCalls += 1
      return { event, via: "offer" }
    }
    await expect(
      find("tool.offer", { tool: "mcp__openfactories__factory_step" })($, offerEvent, offerNext),
    ).resolves.toEqual({
      event: offerEvent,
      via: "offer",
    })
    expect(offerNextCalls).toBe(1)

    let compactNextCalls = 0
    const compactNext = async (event: unknown) => {
      compactNextCalls += 1
      return { event, via: "compact" }
    }
    await expect(find("session.compact")($, { trigger: "manual" }, compactNext)).resolves.toEqual({
      event: { trigger: "manual" },
      via: "compact",
    })
    expect(compactNextCalls).toBe(1)

    let commandNextCalls = 0
    const commandNext = async (event: unknown) => {
      commandNextCalls += 1
      return event
    }
    await expect(
      find("command.run", { command: "factory" })(
        $,
        { command: "factory", args: "status" },
        commandNext,
      ),
    ).resolves.toEqual({ text: "Openfactories command failed." })
    expect(commandNextCalls).toBe(0)

    let checkNextCalls = 0
    const checkNext = async () => {
      checkNextCalls += 1
      return { decision: "ask" }
    }
    await expect(find("tool.check")($, { tool: "Write" }, checkNext)).resolves.toEqual({
      decision: "deny",
      reason: "Openfactories could not check this tool call.",
    })
    expect(checkNextCalls).toBe(1)
  })

  it("fails open for turn.start when the host session lookup throws", async () => {
    const { transport } = fakeTransport(() => ({ ok: true }))
    const { find, $ } = createAdapter({ transport })
    $.session.id = async () => {
      throw new Error("session lookup failed")
    }
    const event = { turn: 1 }
    let nextCalls = 0
    const next = async (input: unknown) => {
      nextCalls += 1
      return { event: input, via: "turn.start" }
    }
    await expect(find("turn.start")($, event, next)).resolves.toEqual({
      event,
      via: "turn.start",
    })
    expect(nextCalls).toBe(1)
  })

  it("fails open for turn.complete when the host session lookup throws", async () => {
    const { transport } = fakeTransport(() => ({ ok: true }))
    const { find, $ } = createAdapter({ transport })
    $.session.id = async () => {
      throw new Error("session lookup failed")
    }
    const event = { reason: "answer", isAborted: false }
    let nextCalls = 0
    const next = async (input: unknown) => {
      nextCalls += 1
      return { event: input, via: "turn.complete" }
    }
    await expect(find("turn.complete")($, event, next)).resolves.toEqual({
      event,
      via: "turn.complete",
    })
    expect(nextCalls).toBe(1)
  })

  it("fails open for session.start when the host session lookup throws", async () => {
    const { transport } = fakeTransport(() => ({ ok: true }))
    const { find, $ } = createAdapter({ transport })
    $.session.id = async () => {
      throw new Error("session lookup failed")
    }
    const event = { cwd: "C:/repo" }
    let nextCalls = 0
    const next = async (input: unknown) => {
      nextCalls += 1
      return { event: input, via: "session.start" }
    }
    await expect(find("session.start")($, event, next)).resolves.toEqual({
      event,
      via: "session.start",
    })
    expect(nextCalls).toBe(1)
  })

  it("fails open for session.end when the host session lookup throws", async () => {
    const { transport } = fakeTransport(() => ({ ok: true }))
    const { find, $ } = createAdapter({ transport })
    $.session.id = async () => {
      throw new Error("session lookup failed")
    }
    const event = { ended: true }
    let nextCalls = 0
    const next = async (input: unknown) => {
      nextCalls += 1
      return { event: input, via: "session.end" }
    }
    await expect(find("session.end")($, event, next)).resolves.toEqual({
      event,
      via: "session.end",
    })
    expect(nextCalls).toBe(1)
  })

  it("keeps the own-tool denial fallback and its next.called passthrough", async () => {
    const { transport } = fakeTransport(() => ({ ok: true }))
    const { find, $ } = createAdapter({ transport })
    $.session.id = async () => {
      throw new Error("session lookup failed")
    }
    const hook = find("tool.call", { tool: "mcp__openfactories__factory_step" })
    const event = {
      tool: "mcp__openfactories__factory_step",
      factory: "coding",
      step: 1,
      status: "done",
    }

    let denialNextCalls = 0
    const denialNext = async (input: unknown) => {
      denialNextCalls += 1
      return input
    }
    await expect(hook($, event, denialNext)).resolves.toEqual({
      deny: "Openfactories failed, so the factory step was not recorded.",
    })
    expect(denialNextCalls).toBe(0)

    let calledNextCalls = 0
    const calledNext = Object.assign(
      async (input: unknown) => {
        calledNextCalls += 1
        return { event: input, via: "own" }
      },
      { called: true },
    )
    await expect(hook($, event, calledNext)).resolves.toEqual({ event, via: "own" })
    expect(calledNextCalls).toBe(1)
  })
})

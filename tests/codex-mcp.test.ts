import { PassThrough, Readable, Writable } from "node:stream"
import { describe, expect, it } from "vitest"
import { CodexAdapter } from "../src/adapters/codex/adapter.js"
import {
  CodexMcpServer,
  MCP_INSTRUCTIONS,
  MCP_TOOLS,
  runMcpServer,
} from "../src/adapters/codex/mcp.js"
import { createCodexState, sessionFor } from "../src/adapters/codex/state.js"
import { Openfactories } from "../src/core/openfactories.js"
import { cleanup, TestHost, workspace } from "./helpers.js"

interface RpcResponse {
  id?: string | number
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

function responseText(response: RpcResponse): string {
  const content = response.result?.content
  if (!Array.isArray(content)) throw new Error("missing response content")
  const entry = content[0] as { text?: unknown } | undefined
  if (typeof entry?.text !== "string") throw new Error("missing response text")
  return entry.text
}

describe("Codex MCP server", () => {
  it("implements initialize, tools/list and tools/call over JSON-RPC", async () => {
    const calls: { name: string; args: Record<string, unknown>; meta: unknown }[] = []
    const server = new CodexMcpServer(async (name, args, meta) => {
      calls.push({ name, args, meta })
      return { content: `ok ${name}`, isError: name === "factory_show" }
    })

    const init = (await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    })) as RpcResponse
    expect(init.result?.protocolVersion).toBe("2025-06-18")
    expect(init.result?.instructions).toBe(MCP_INSTRUCTIONS)
    const initResult = init.result
    if (!initResult) throw new Error("missing initialize result")
    expect((initResult.capabilities as { tools?: unknown }).tools).toBeDefined()

    const list = (await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })) as RpcResponse
    const tools = list.result?.tools as { name: string }[]
    expect(tools.map((tool) => tool.name)).toEqual([
      "factory_step",
      "factory_show",
      "factory_brief",
      "factory_command",
    ])
    expect(MCP_INSTRUCTIONS.length).toBeGreaterThan(0)

    const call = (await server.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "factory_step",
        arguments: { step: 1, status: "done" },
        _meta: { thread_id: "t1" },
      },
    })) as RpcResponse
    expect(call.result?.isError).toBeUndefined()
    expect(responseText(call)).toBe("ok factory_step")
    expect(calls[0]?.meta).toEqual({ thread_id: "t1" })

    const errorCall = (await server.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "factory_show", arguments: {} },
    })) as RpcResponse
    expect(errorCall.result?.isError).toBe(true)

    const missing = (await server.handle({ jsonrpc: "2.0", id: 5, method: "nope" })) as RpcResponse
    expect(missing.error?.code).toBe(-32601)

    expect(
      await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeUndefined()
    expect(MCP_TOOLS).toHaveLength(4)
    expect(MCP_TOOLS.find((tool) => tool.name === "factory_show")?.annotations?.readOnlyHint).toBe(
      true,
    )
    expect(MCP_TOOLS.find((tool) => tool.name === "factory_step")?.annotations?.readOnlyHint).toBe(
      false,
    )
  })

  it("offers an MCP elicitation form when the client supports it", async () => {
    let elicited: unknown
    const server = new CodexMcpServer(
      async () => ({
        content: "Ask the interview questions.",
        form: {
          title: "New factory interview",
          fields: [
            { key: "job", title: "Repeatable job", type: "string", required: true },
            {
              key: "stage",
              title: "Stage",
              type: "string",
              required: true,
              options: [
                { label: "work", value: "work" },
                { label: "ship", value: "ship" },
              ],
            },
          ],
        },
      }),
      async (form) => {
        elicited = form
        return { job: "fix the tests", stage: "work" }
      },
    )
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } },
    })
    const call = (await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "factory_command", arguments: { args: "new" } },
    })) as RpcResponse
    const text = responseText(call)
    expect(text).toContain("The user answered the interview form")
    expect(text).toContain("fix the tests")
    expect(elicited).toBeDefined()
  })

  it("falls back to conversation when elicitation is unavailable", async () => {
    const server = new CodexMcpServer(async () => ({
      content: "Ask the interview questions.",
      form: {
        title: "New factory interview",
        fields: [{ key: "job", type: "string", required: true }],
      },
    }))
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {} },
    })
    const call = (await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "factory_command", arguments: { args: "new" } },
    })) as RpcResponse
    const text = responseText(call)
    expect(text).toContain("does not support MCP elicitation")
  })

  it("times out an unanswered elicitation request and declines the form", async () => {
    const input = new PassThrough()
    const chunks: string[] = []
    let notify: (() => void) | undefined
    const output = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk))
        notify?.()
        callback()
      },
    })
    const waitForResponse = (id: number, timeoutMs: number) =>
      new Promise<RpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          notify = undefined
          reject(new Error(`no response for request ${id} within ${timeoutMs}ms`))
        }, timeoutMs)
        const check = () => {
          for (const line of chunks.join("").split("\n")) {
            if (line.trim() === "") continue
            const message = JSON.parse(line) as RpcResponse
            if (message.id !== id) continue
            clearTimeout(timer)
            notify = undefined
            resolve(message)
            return
          }
        }
        notify = check
        check()
      })
    const running = runMcpServer({
      input,
      output,
      requestTimeoutMs: 100,
      callTool: async (name, args) => {
        expect(name).toBe("factory_command")
        expect(args.args).toBe("new")
        return {
          content: "Ask the interview questions.",
          form: {
            title: "New factory interview",
            fields: [{ key: "job", title: "Repeatable job", type: "string", required: true }],
          },
        }
      },
    })
    try {
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: { elicitation: {} } },
        })}\n`,
      )
      await waitForResponse(1, 500)
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "factory_command", arguments: { args: "new" } },
        })}\n`,
      )
      const call = await waitForResponse(2, 600)
      const text = responseText(call)
      expect(text).toContain("Ask the interview questions.")
      expect(text).toContain("declined the interview form")
    } finally {
      notify = undefined
      input.end()
      input.destroy()
      output.destroy()
      await running.catch(() => undefined)
    }
  }, 1000)

  it("frames newline-delimited JSON over stdio", async () => {
    const chunks: string[] = []
    const output = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk))
        callback()
      },
    })
    const input = Readable.from([
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
    ])
    await runMcpServer({
      input,
      output,
      callTool: async () => ({ content: "unused" }),
    })
    const responses = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RpcResponse)
    expect(responses).toHaveLength(2)
    expect(responses[0]?.result?.serverInfo).toBeDefined()
    const second = responses[1]
    if (!second) throw new Error("missing tools/list response")
    const result = second.result
    if (!result) throw new Error("missing tools/list result")
    const tools = result.tools as { name: string }[]
    expect(tools.map((tool) => tool.name)).toContain("factory_command")
  })
})

describe("Codex tool session resolution", () => {
  it("uses an explicit or meta id, then one open turn, and refuses to guess between sessions", async () => {
    const base = await workspace()
    try {
      const state = createCodexState()
      const host = new TestHost(base.root, base.home, base.builtin)
      const core = new Openfactories(host)
      await core.initialize()
      const adapter = new CodexAdapter(core, state)

      expect(adapter.resolveSession()).toEqual({ sessionID: "codex-default" })

      const first = sessionFor(state, "s1", base.root, host.now())
      first.openTurn = { id: "t1", at: host.now() }
      expect(adapter.resolveSession()).toEqual({ sessionID: "s1" })
      expect(adapter.resolveSession({ explicit: "manual" })).toEqual({ sessionID: "manual" })
      expect(adapter.resolveSession({ meta: { thread_id: "from-meta" } })).toEqual({
        sessionID: "from-meta",
      })

      const second = sessionFor(state, "s2", base.root, host.now())
      second.openTurn = { id: "t2", at: host.now() }
      const ambiguous = adapter.resolveSession()
      expect(ambiguous.error).toContain("More than one Codex turn")

      first.openTurn = undefined
      second.openTurn = undefined
      const ambiguousRecent = adapter.resolveSession()
      expect(ambiguousRecent.error).toContain("More than one Codex session")

      const listed = await adapter.handleTool(
        "factory_command",
        { args: "list" },
        { session: "s1" },
      )
      expect(listed.isError).not.toBe(true)
      const noFactory = await adapter.handleTool(
        "factory_step",
        { step: 1, status: "done" },
        { session: "s1" },
      )
      expect(noFactory.isError).toBe(true)
      expect(noFactory.content).toContain("No factory")
      const unknown = await adapter.handleTool("factory_nope", {})
      expect(unknown.isError).toBe(true)
    } finally {
      await cleanup(base)
    }
  })
})

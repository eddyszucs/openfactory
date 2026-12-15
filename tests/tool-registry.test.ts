import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { CODEX_TOOLS } from "../src/adapters/codex/adapter.js"
import { startCodexDaemon } from "../src/adapters/codex/daemon.js"
import { requestJson } from "../src/adapters/codex/discovery.js"
import { MCP_TOOLS } from "../src/adapters/codex/mcp.js"
import { type HostDaemon, startHostDaemon } from "../src/adapters/host/daemon.js"
import { TOOL_ROUTES, type ToolName } from "../src/adapters/host/protocol.js"
import { FACTORY_TOOLS, type FactoryTool } from "../src/core/types.js"
import { cleanup, workspace } from "./helpers.js"

const CORE_TOOLS = ["factory_step", "factory_show", "factory_brief"] as const

describe("tool registry", () => {
  it("declares the core tool surface once and derives every host route from it", () => {
    expect(FACTORY_TOOLS).toEqual([...CORE_TOOLS])
    expect(Object.keys(TOOL_ROUTES)).toEqual([...FACTORY_TOOLS])
    for (const tool of FACTORY_TOOLS) {
      const route: `/tool/${ToolName}` = TOOL_ROUTES[tool as FactoryTool]
      expect(route).toBe(`/tool/${tool}`)
    }
  })

  it("derives the daemon allow-lists from the shared tool lists", async () => {
    const read = (relative: string) => fs.readFile(path.join(process.cwd(), relative), "utf8")
    const hostDaemon = await read("src/adapters/host/daemon.ts")
    const hostProtocol = await read("src/adapters/host/protocol.ts")
    const codexDaemon = await read("src/adapters/codex/daemon.ts")

    expect(hostDaemon).toContain("FACTORY_TOOLS")
    expect(hostDaemon).not.toContain('"/tool/factory_step"')
    expect(hostProtocol).toContain("FACTORY_TOOLS")
    expect(hostProtocol).not.toContain('factory_step: "/tool/factory_step"')
    expect(codexDaemon).toContain("CODEX_TOOLS")
    expect(codexDaemon).not.toContain(
      '["factory_step", "factory_show", "factory_brief", "factory_command"]',
    )
  })

  it("accepts each core tool route on the Claude host daemon and rejects factory_command", async () => {
    const base = await workspace()
    let daemon: HostDaemon | undefined
    try {
      daemon = await startHostDaemon({
        root: base.root,
        home: base.home,
        builtinFactoriesDir: base.builtin,
        token: "tool-registry-token",
        port: 0,
        version: "test",
        log: () => undefined,
      })
      const post = async (route: string, body: unknown) => {
        const response = await fetch(`${daemon!.url}${route}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${daemon!.token}`,
          },
          body: JSON.stringify(body),
        })
        return { status: response.status, json: (await response.json()) as Record<string, unknown> }
      }

      for (const tool of FACTORY_TOOLS) {
        const input = tool === "factory_step" ? { step: 1, status: "done" } : {}
        const result = await post(`/tool/${tool}`, { sessionID: "s-tools", input })
        expect(result.status, `host route for ${tool}`).toBe(200)
        expect(result.json.ok).toBe(true)
      }

      const rejected = await post("/tool/factory_command", {
        sessionID: "s-tools",
        input: { args: "list" },
      })
      expect(rejected.status).toBe(404)
      expect(rejected.json.ok).toBe(false)

      const unknown = await post("/tool/factory_nope", { sessionID: "s-tools", input: {} })
      expect(unknown.status).toBe(404)
    } finally {
      if (daemon) await daemon.close()
      await cleanup(base)
    }
  })

  it("keeps factory_command as a Codex-local extension point on the Codex daemon and MCP server", async () => {
    expect(CODEX_TOOLS).toEqual([...FACTORY_TOOLS, "factory_command"])
    expect(MCP_TOOLS.map((tool) => tool.name)).toEqual([...CODEX_TOOLS])

    const base = await workspace()
    const data = path.join(path.dirname(base.root), "data")
    await fs.mkdir(data, { recursive: true })
    let daemon: Awaited<ReturnType<typeof startCodexDaemon>> | undefined
    try {
      daemon = await startCodexDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        home: base.home,
        builtinFactoriesDir: base.builtin,
        logger: () => undefined,
      })
      const url = `http://127.0.0.1:${daemon.discovery.port}`
      const post = (tool: string, args: Record<string, unknown>) =>
        requestJson(`${url}/mcp/${tool}`, {
          method: "POST",
          token: daemon!.discovery.token,
          body: { arguments: args, session: "s1" },
        })

      for (const tool of CODEX_TOOLS) {
        const args =
          tool === "factory_step"
            ? { step: 1, status: "done" }
            : tool === "factory_command"
              ? { args: "list" }
              : {}
        const result = await post(tool, args)
        expect(result.status, `codex route for ${tool}`).toBe(200)
      }

      const unknown = await post("factory_nope", {})
      expect(unknown.status).toBe(404)
      expect((unknown.body as { error?: string }).error).toContain("unknown openfactories tool")
    } finally {
      if (daemon) await daemon.close()
      await cleanup(base)
    }
  })
})

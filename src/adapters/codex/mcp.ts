import path from "node:path"
import readline from "node:readline"
import type { Readable, Writable } from "node:stream"
import { ensureDaemon, requestJson, resolveDataDirectory, VERSION } from "./discovery.js"
import type { ToolResult } from "./adapter.js"

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const MCP_INSTRUCTIONS = [
  "Openfactories exposes factory_step, factory_show, factory_brief and factory_command.",
  "They act only while an Openfactories factory/playbook is active in this Codex session.",
  "Use factory_step to record progress, factory_show to reload the playbook, factory_brief before delegating,",
  "and factory_command for /factory commands such as list, status, report, approve and an explicit load.",
].join(" ")

const SESSION_PROPERTY = {
  type: "string",
  description: "Codex thread id. Only needed when more than one session is active in this project.",
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "factory_step",
    description:
      "Record progress on an active factory step. Use status attested when the playbook has no machine check, and blocked to record a conflict. Returns an error when no factory is active.",
    inputSchema: {
      type: "object",
      properties: {
        factory: { type: "string", description: "Factory id. Required when more than one factory is active." },
        step: { type: "number", description: "Step number from the playbook." },
        status: { type: "string", enum: ["done", "attested", "blocked"] },
        note: { type: "string", description: "Evidence, or the reason for a blocked step." },
        session: SESSION_PROPERTY,
      },
      required: ["step", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "factory_show",
    description:
      "Return the full playbook of an active factory and force a full injection on the next model call. Returns an error when no factory is active.",
    inputSchema: {
      type: "object",
      properties: {
        factory: { type: "string", description: "Factory id. Required when more than one factory is active." },
        session: SESSION_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: "factory_brief",
    description:
      "Return the steps and closing checks a subagent brief must carry. Use this before delegating work to a Codex subagent.",
    inputSchema: {
      type: "object",
      properties: {
        factory: { type: "string", description: "Factory id. Required when more than one factory is active." },
        session: SESSION_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  {
    name: "factory_command",
    description:
      "Run an Openfactories /factory command for this session: an explicit factory load, or one of list, status, why, report, show, pause, resume, skip, off, approve, revoke, new, mine, export, check. Use this for every /factory request; never invent a factory.",
    inputSchema: {
      type: "object",
      properties: {
        args: {
          type: "string",
          description: "The command arguments, for example the factory id or 'report'. Do not include the leading /factory.",
        },
        session: SESSION_PROPERTY,
      },
      required: ["args"],
      additionalProperties: false,
    },
  },
]

export type McpToolCaller = (
  name: string,
  args: Record<string, unknown>,
  meta: unknown,
) => Promise<ToolResult>

interface JsonRpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * A minimal MCP stdio server. The host (Codex) owns the transport; this class
 * stays synchronous over one JSON-RPC message so it is easy to test without a
 * process.
 */
export class CodexMcpServer {
  private readonly callTool: McpToolCaller

  constructor(callTool: McpToolCaller) {
    this.callTool = callTool
  }

  async handle(raw: unknown): Promise<unknown | undefined> {
    const message = asRecord(raw) as JsonRpcMessage | undefined
    if (!message || typeof message.method !== "string") return undefined
    const id = message.id
    const isNotification = id === undefined || id === null

    const respond = (result: unknown) => (isNotification ? undefined : { jsonrpc: "2.0", id, result })
    const fail = (code: number, text: string) =>
      isNotification ? undefined : { jsonrpc: "2.0", id, error: { code, message: text } }

    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion
        return respond({
          protocolVersion: typeof requested === "string" ? requested : "2024-11-05",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "openfactories", version: VERSION },
          instructions: MCP_INSTRUCTIONS,
        })
      }

      case "notifications/initialized":
      case "notifications/cancelled":
      case "initialized":
        return undefined

      case "ping":
        return respond({})

      case "tools/list":
        return respond({ tools: MCP_TOOLS })

      case "tools/call": {
        const name = message.params?.name
        if (typeof name !== "string" || name === "") return fail(-32602, "tools/call requires a name")
        const args = asRecord(message.params?.arguments) ?? {}
        try {
          const result = await this.callTool(name, args, message.params?._meta)
          return respond({
            content: [{ type: "text", text: result.content }],
            ...(result.isError ? { isError: true } : {}),
          })
        } catch (error) {
          return respond({
            content: [{ type: "text", text: `openfactories ${name} failed: ${String(error)}` }],
            isError: true,
          })
        }
      }

      case "resources/list":
        return respond({ resources: [] })

      case "prompts/list":
        return respond({ prompts: [] })

      default:
        return fail(-32601, `method not found: ${message.method}`)
    }
  }
}

export interface DaemonToolCallerOptions {
  projectDirectory?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  allowSpawn?: boolean
}

/** The MCP server attaches to the project daemon, or starts it on first use. */
export function createDaemonToolCaller(options: DaemonToolCallerOptions = {}): McpToolCaller {
  const env = options.env ?? process.env
  return async (name, args, meta) => {
    const projectDirectory = path.resolve(options.projectDirectory ?? options.cwd ?? process.cwd())
    const dataDirectory = resolveDataDirectory(projectDirectory, env)
    const { discovery } = await ensureDaemon({
      projectDirectory,
      dataDirectory,
      env,
      allowSpawn: options.allowSpawn,
      timeoutMs: 8_000,
    })
    if (!discovery) {
      return {
        content: "The Openfactories daemon is not running and could not be started. The MCP tools are unavailable; check the Codex sandbox and CODEX_HOME permissions.",
        isError: true,
      }
    }
    const response = await requestJson(
      `http://127.0.0.1:${discovery.port}/mcp/${encodeURIComponent(name)}`,
      {
        method: "POST",
        token: discovery.token,
        body: { arguments: args, meta, cwd: projectDirectory },
        timeoutMs: 60_000,
      },
    )
    const record = asRecord(response.body)
    if (response.status !== 200 || !record) {
      return {
        content: `openfactories ${name} failed (HTTP ${response.status}): ${response.text.slice(0, 2_000)}`,
        isError: true,
      }
    }
    return {
      content: typeof record.content === "string" ? record.content : response.text,
      isError: record.isError === true,
    }
  }
}

export interface McpStdioOptions {
  input: Readable
  output: Writable
  callTool: McpToolCaller
  onError?: (error: unknown) => void
}

/** Newline-delimited JSON-RPC over stdio, the MCP stdio framing. */
export async function runMcpServer(options: McpStdioOptions): Promise<void> {
  const server = new CodexMcpServer(options.callTool)
  const lines = readline.createInterface({ input: options.input, crlfDelay: Infinity })
  for await (const line of lines) {
    const text = line.trim()
    if (text === "") continue
    let message: unknown
    try {
      message = JSON.parse(text)
    } catch (error) {
      options.onError?.(error)
      continue
    }
    try {
      const response = await server.handle(message)
      if (response !== undefined) options.output.write(`${JSON.stringify(response)}\n`)
    } catch (error) {
      options.onError?.(error)
    }
  }
}

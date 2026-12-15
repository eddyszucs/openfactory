import { appendFileSync } from "node:fs"
import path from "node:path"
import readline from "node:readline"
import type { Readable, Writable } from "node:stream"
import type { FormField } from "../../core/types.js"
import { CODEX_TOOLS, type CodexTool, type ToolResult } from "./adapter.js"
import { ensureDaemon, requestJson, resolveDataDirectory, VERSION } from "./discovery.js"

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: {
    readOnlyHint?: boolean
    destructiveHint?: boolean
    openWorldHint?: boolean
  }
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

const MCP_TOOL_DEFINITIONS: Record<CodexTool, Omit<McpToolDefinition, "name">> = {
  factory_step: {
    description:
      "Record progress on an active factory step. Use status attested when the playbook has no machine check, and blocked to record a conflict. Returns an error when no factory is active.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        factory: {
          type: "string",
          description: "Factory id. Required when more than one factory is active.",
        },
        step: { type: "number", description: "Step number from the playbook." },
        status: { type: "string", enum: ["done", "attested", "blocked"] },
        note: { type: "string", description: "Evidence, or the reason for a blocked step." },
        session: SESSION_PROPERTY,
      },
      required: ["step", "status"],
      additionalProperties: false,
    },
  },
  factory_show: {
    description:
      "Return the full playbook of an active factory and force a full injection on the next model call. Returns an error when no factory is active.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        factory: {
          type: "string",
          description: "Factory id. Required when more than one factory is active.",
        },
        session: SESSION_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  factory_brief: {
    description:
      "Return the steps and closing checks a subagent brief must carry. Use this before delegating work to a Codex subagent.",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        factory: {
          type: "string",
          description: "Factory id. Required when more than one factory is active.",
        },
        session: SESSION_PROPERTY,
      },
      additionalProperties: false,
    },
  },
  // Codex-local extension point; see CODEX_TOOLS in adapter.ts.
  factory_command: {
    description:
      "Run an Openfactories /factory command for this session: an explicit factory load, or one of list, status, why, report, show, pause, resume, skip, off, approve, revoke, new, mine, export, forget, check. Use this for every /factory request; never invent a factory. Approval, skip, forget, export, pause/resume, new and mine require the matching /factory command in the user's own prompt.",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        args: {
          type: "string",
          description:
            "The command arguments, for example the factory id or 'report'. Do not include the leading /factory.",
        },
        session: SESSION_PROPERTY,
      },
      required: ["args"],
      additionalProperties: false,
    },
  },
}

export const MCP_TOOLS: McpToolDefinition[] = CODEX_TOOLS.map((name) => ({
  name,
  ...MCP_TOOL_DEFINITIONS[name],
}))

export type McpToolCaller = (
  name: string,
  args: Record<string, unknown>,
  meta: unknown,
) => Promise<ToolResult>

export type McpElicitor = (
  form: NonNullable<ToolResult["form"]>,
) => Promise<Record<string, unknown> | undefined>

function fieldSchema(field: FormField): Record<string, unknown> {
  const base: Record<string, unknown> = { title: field.title ?? field.key }
  if (field.description) base.description = field.description
  if (field.default !== undefined) base.default = field.default
  switch (field.type) {
    case "number":
    case "integer":
      return { ...base, type: field.type }
    case "boolean":
      return { ...base, type: "boolean" }
    case "multiselect":
      return {
        ...base,
        type: "array",
        items: {
          type: "string",
          ...(field.options ? { enum: field.options.map((option) => option.value) } : {}),
        },
      }
    default:
      return {
        ...base,
        type: "string",
        ...(field.options ? { enum: field.options.map((option) => option.value) } : {}),
      }
  }
}

export function elicitationSchema(form: NonNullable<ToolResult["form"]>): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const field of form.fields) {
    properties[field.key] = fieldSchema(field)
    if (field.required) required.push(field.key)
  }
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}) }
}

function answerText(
  form: NonNullable<ToolResult["form"]>,
  answer: Record<string, unknown>,
): string {
  const lines = form.fields.map((field) => {
    const value = answer[field.key]
    const text = Array.isArray(value) ? value.join(", ") : value === undefined ? "" : String(value)
    return `- ${field.title ?? field.key}: ${text || "(no answer)"}`
  })
  return lines.join("\n")
}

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

function mcpLog(message: string, fields?: unknown): void {
  const file = process.env.OPENFACTORIES_LOG_FILE
  if (!file) return
  try {
    appendFileSync(file, `${JSON.stringify({ at: Date.now(), source: "mcp", message, fields })}\n`)
  } catch {
    // Debug logging must never break the server.
  }
}

/**
 * A minimal MCP stdio server. The host (Codex) owns the transport; this class
 * stays synchronous over one JSON-RPC message so it is easy to test without a
 * process.
 */
export class CodexMcpServer {
  private readonly callTool: McpToolCaller
  private readonly elicit?: McpElicitor
  private clientSupportsElicitation = false

  constructor(callTool: McpToolCaller, elicit?: McpElicitor) {
    this.callTool = callTool
    this.elicit = elicit
  }

  async handle(raw: unknown): Promise<unknown | undefined> {
    const message = asRecord(raw) as JsonRpcMessage | undefined
    if (!message || typeof message.method !== "string") return undefined
    const id = message.id
    const isNotification = id === undefined || id === null

    const respond = (result: unknown) =>
      isNotification ? undefined : { jsonrpc: "2.0", id, result }
    const fail = (code: number, text: string) =>
      isNotification ? undefined : { jsonrpc: "2.0", id, error: { code, message: text } }

    switch (message.method) {
      case "initialize": {
        const requested = message.params?.protocolVersion
        const capabilities = asRecord(message.params?.capabilities)
        this.clientSupportsElicitation = Boolean(capabilities?.elicitation)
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
        if (typeof name !== "string" || name === "")
          return fail(-32602, "tools/call requires a name")
        const args = asRecord(message.params?.arguments) ?? {}
        try {
          const result = await this.callTool(name, args, message.params?._meta)
          let content = result.content
          if (result.form && !result.isError) {
            if (this.clientSupportsElicitation && this.elicit) {
              const answers = await this.elicit(result.form).catch(() => undefined)
              content = answers
                ? `${content}\n\nThe user answered the interview form. Use these answers; do not repeat the questions.\n\n${answerText(result.form, answers)}`
                : `${content}\n\nThe user declined the interview form. Ask the questions in conversation.`
            } else {
              content = `${content}\n\nThis host does not support MCP elicitation. Ask the questions in conversation.`
            }
          }
          return respond({
            content: [{ type: "text", text: content }],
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
        content:
          "The Openfactories daemon is not running and could not be started. The MCP tools are unavailable; check the Codex sandbox and CODEX_HOME permissions.",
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
      ...(asRecord(record.form) ? { form: record.form as NonNullable<ToolResult["form"]> } : {}),
    }
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

class StdioTransport {
  private readonly output: Writable
  private readonly requestTimeoutMs: number
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >()
  private nextID = 1

  constructor(output: Writable, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.output = output
    this.requestTimeoutMs = requestTimeoutMs
  }

  send(message: unknown): void {
    this.output.write(`${JSON.stringify(message)}\n`)
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextID
    this.nextID += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.reject(new Error(`MCP request timed out after ${this.requestTimeoutMs}ms: ${method}`))
      }, this.requestTimeoutMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
      this.send({ jsonrpc: "2.0", id, method, params })
    })
  }

  handleResponse(message: Record<string, unknown>): boolean {
    if (typeof message.method === "string") return false
    const id = message.id
    if (typeof id !== "number") return false
    const entry = this.pending.get(id)
    if (!entry) return false
    this.pending.delete(id)
    clearTimeout(entry.timer)
    if (message.error !== undefined) {
      const error = asRecord(message.error)
      entry.reject(
        new Error(typeof error?.message === "string" ? error.message : "MCP request failed"),
      )
    } else {
      entry.resolve(message.result)
    }
    return true
  }

  close(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error("MCP transport closed"))
    }
    this.pending.clear()
  }
}

export interface McpStdioOptions {
  input: Readable
  output: Writable
  callTool: McpToolCaller
  onError?: (error: unknown) => void
  requestTimeoutMs?: number
}

/** Newline-delimited JSON-RPC over stdio, the MCP stdio framing. */
export async function runMcpServer(options: McpStdioOptions): Promise<void> {
  const transport = new StdioTransport(options.output, options.requestTimeoutMs)
  const elicit: McpElicitor = async (form) => {
    mcpLog("elicitation request", {
      title: form.title,
      fields: form.fields.map((field) => field.key),
    })
    const result = await transport.request("elicitation/create", {
      message: form.title,
      requestedSchema: elicitationSchema(form),
    })
    const record = asRecord(result)
    mcpLog("elicitation response", { action: record?.action, hasContent: Boolean(record?.content) })
    if (!record || record.action !== "accept") return undefined
    return asRecord(record.content)
  }
  const server = new CodexMcpServer(options.callTool, elicit)
  const lines = readline.createInterface({ input: options.input, crlfDelay: Infinity })
  try {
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
      const record = asRecord(message)
      if (record?.method === "initialize") {
        mcpLog("initialize", { capabilities: asRecord(record.params)?.capabilities })
      }
      if (record && transport.handleResponse(record)) continue
      // Do not await a request: an elicitation inside it needs this loop to
      // keep reading the client's response.
      void server
        .handle(message)
        .then((response) => {
          if (response !== undefined) transport.send(response)
        })
        .catch((error) => options.onError?.(error))
    }
  } finally {
    transport.close()
  }
}

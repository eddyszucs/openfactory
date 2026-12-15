/**
 * Codex hook payload parsing and evidence extraction.
 *
 * Codex hooks arrive as loosely typed JSON payloads. These helpers normalize
 * event names, session and tool fields, and extract paths, commands, output
 * text and exit status for the core's `Observed` events.
 */

export type Json = Record<string, unknown>

const SHELL_TOOLS = new Set([
  "shell",
  "bash",
  "sh",
  "exec",
  "exec_command",
  "local_shell",
  "container.exec",
])
const AGENT_TOOLS = new Set(["spawn_agent", "task", "agent", "delegate"])
const PATH_KEYS = ["filePath", "file_path", "path", "file", "files", "paths", "pattern"]

export function asRecord(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined
}

export function pickString(source: Json, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "string" && value.trim() !== "") return value
  }
  return undefined
}

export function pickNumber(source: Json, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

export function pickBoolean(source: Json, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "boolean") return value
  }
  return undefined
}

export function normalizeEventName(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()
}

export function readSessionID(payload: Json): string | undefined {
  return pickString(payload, [
    "session_id",
    "sessionId",
    "conversation_id",
    "conversationId",
    "thread_id",
    "threadId",
  ])
}

export function readTurnID(payload: Json): string | undefined {
  return pickString(payload, ["turn_id", "turnId", "request_id", "requestId"])
}

export function readAgentID(payload: Json): string | undefined {
  return pickString(payload, ["agent_id", "agentId"])
}

export function readCwd(payload: Json): string | undefined {
  return pickString(payload, ["cwd", "working_directory", "workingDirectory", "workdir"])
}

export function readPromptText(payload: Json): string {
  const value =
    payload.prompt ?? payload.user_prompt ?? payload.userPrompt ?? payload.message ?? payload.text
  if (typeof value === "string") return value
  const record = asRecord(value)
  if (record) {
    return pickString(record, ["text", "content", "prompt", "message"]) ?? ""
  }
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part
        const entry = asRecord(part)
        return entry && typeof entry.text === "string" ? entry.text : ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

export function readToolName(payload: Json): string | undefined {
  return pickString(payload, ["tool_name", "toolName", "tool"])
}

export function readToolUseID(payload: Json, toolName: string): string {
  return (
    pickString(payload, ["tool_use_id", "toolUseId", "call_id", "callId", "id"]) ??
    `call-${toolName}`
  )
}

export function readToolInput(payload: Json): unknown {
  const value =
    payload.tool_input ?? payload.toolInput ?? payload.input ?? payload.arguments ?? payload.args
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value)
      if (parsed && typeof parsed === "object") return parsed
    } catch {
      // apply_patch can legitimately carry a plain string.
    }
  }
  return value
}

export function readToolResponse(payload: Json): unknown {
  return (
    payload.tool_response ??
    payload.toolResponse ??
    payload.result ??
    payload.response ??
    payload.output
  )
}

function patchPaths(text: string): string[] {
  const paths: string[] = []
  const patterns = [
    /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm,
    /^\+\+\+ b\/(.+)$/gm,
    /^--- a\/(.+)$/gm,
    /^diff --git a\/(.+?) b\/(.+)$/gm,
    /^Index: (.+)$/gm,
  ]
  for (const [index, pattern] of patterns.entries()) {
    for (const match of text.matchAll(pattern)) {
      const value = (index === 3 ? match[2] : match[1])?.trim()
      if (value) paths.push(value.replace(/^[ab]\//, ""))
    }
  }
  return paths
}

function collectStrings(value: unknown, output: string[]): void {
  if (typeof value === "string") {
    if (value.trim() !== "") output.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, output)
    return
  }
  const record = asRecord(value)
  if (!record) return
  for (const key of PATH_KEYS) {
    if (key in record) collectStrings(record[key], output)
  }
}

export function inputPaths(input: unknown): string[] {
  if (typeof input === "string") return patchPaths(input)
  const record = asRecord(input)
  if (!record) return []
  const values: string[] = []
  collectStrings(record, values)
  for (const key of ["patch", "input", "content", "diff"]) {
    const value = record[key]
    if (typeof value === "string") values.push(...patchPaths(value))
  }
  return [...new Set(values)]
}

export function readCommand(input: unknown): string | undefined {
  if (typeof input === "string") return input.trim() || undefined
  const record = asRecord(input)
  if (!record) return undefined
  for (const key of ["command", "cmd", "argv"]) {
    const value = record[key]
    if (typeof value === "string" && value.trim() !== "") return value
    if (Array.isArray(value)) {
      const parts = value.filter((entry): entry is string => typeof entry === "string")
      if (parts.length > 0) return parts.join(" ")
    }
  }
  return undefined
}

export function commandCwd(input: unknown): string | undefined {
  const record = asRecord(input)
  if (!record) return undefined
  return pickString(record, ["cwd", "workdir", "working_directory", "workingDirectory"])
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part
        const record = asRecord(part)
        if (!record) return ""
        return typeof record.text === "string" ? record.text : ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

export function responseText(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  const record = asRecord(value)
  if (record) {
    const parts: string[] = []
    const stdout = contentText(record.stdout)
    const stderr = contentText(record.stderr)
    if (stdout) parts.push(stdout)
    if (stderr) parts.push(stderr)
    for (const key of ["output", "content", "text", "result", "message"]) {
      const text = contentText(record[key])
      if (text) parts.push(text)
    }
    if (parts.length > 0) return [...new Set(parts)].join("\n")
    try {
      return JSON.stringify(value).slice(0, 200_000)
    } catch {
      return ""
    }
  }
  return String(value)
}

export function responseExit(value: unknown, isError: boolean): number {
  const record = asRecord(value)
  if (record) {
    const exit = pickNumber(record, ["exit_code", "exitCode", "exit", "code", "status_code"])
    if (exit !== undefined) return exit
    const metadata = asRecord(record.metadata)
    if (metadata) {
      const nested = pickNumber(metadata, ["exit_code", "exitCode", "exit", "code"])
      if (nested !== undefined) return nested
    }
  }
  return isError ? 1 : 0
}

export function responseIsError(value: unknown): boolean {
  const record = asRecord(value)
  if (!record) return false
  const explicit = pickBoolean(record, ["is_error", "isError", "is_error_result"])
  if (explicit !== undefined) return explicit
  const success = pickBoolean(record, ["success", "ok"])
  if (success === false) return true
  const error = record.error
  if (error !== undefined && error !== null && error !== false && error !== "") return true
  const status = pickString(record, ["status", "outcome"])
  if (status && ["error", "failed", "failure"].includes(status.toLowerCase())) return true
  const exit = pickNumber(record, ["exit_code", "exitCode", "exit", "code"])
  return exit !== undefined && exit !== 0
}

export function observedToolName(tool: string): string {
  const lower = tool.toLowerCase()
  if (SHELL_TOOLS.has(lower)) return "bash"
  if (AGENT_TOOLS.has(lower)) return "task"
  return tool
}

export function isShellTool(tool: string): boolean {
  return SHELL_TOOLS.has(tool.toLowerCase())
}

export function isAgentTool(tool: string): boolean {
  return AGENT_TOOLS.has(tool.toLowerCase())
}

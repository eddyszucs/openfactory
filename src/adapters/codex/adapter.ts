import type {
  CommandResult,
  FactoryShowInput,
  FactoryStepInput,
  Openfactories,
} from "../../core/openfactories.js"
import { FACTORY_TOOLS, type Observed, type SessionLedger } from "../../core/types.js"
import {
  childParentID,
  childSessionID,
  closeChildWindow,
  isChildWindowOpen,
  openChildWindow,
  registerChild,
  rememberText,
  sessionFor,
  unregisterChild,
  type CodexSessionState,
  type CodexState,
} from "./state.js"

export interface ToolResult {
  content: string
  isError?: boolean
  /** Present when the host can offer an MCP elicitation form. */
  form?: CommandResult["form"]
}

export interface HookOutput {
  continue?: boolean
  stopReason?: string
  systemMessage?: string
  suppressOutput?: boolean
  decision?: "block"
  reason?: string
  hookSpecificOutput?: { hookEventName: string; additionalContext?: string }
}

export interface AdapterOptions {
  /** Used when no Codex session has been observed yet, for example /factory list over MCP. */
  defaultSessionID?: string
  /** A pending PermissionRequest suppresses the stop check for this long. */
  pendingInputTTLMs?: number
}

export interface SessionResolution {
  sessionID?: string
  error?: string
}

type Json = Record<string, unknown>

const SHELL_TOOLS = new Set(["shell", "bash", "sh", "exec", "exec_command", "local_shell", "container.exec"])
const USER_ONLY_COMMANDS = new Set([
  "approve",
  "revoke",
  "skip",
  "off",
  "forget",
  "export",
  "pause",
  "resume",
  "new",
  "mine",
])
const AGENT_TOOLS = new Set(["spawn_agent", "task", "agent", "delegate"])

/**
 * Codex-local extension point: `factory_command` is exposed only by the Codex
 * adapter (MCP server and daemon `/mcp/<tool>` route). The other adapters
 * expose only the core `FACTORY_TOOLS`; broader exposure is a separate decision.
 */
export const CODEX_TOOLS = [...FACTORY_TOOLS, "factory_command"] as const
export type CodexTool = (typeof CODEX_TOOLS)[number]

const OWN_TOOL = new RegExp(`(?:^|[.:/]|_{2,})(${CODEX_TOOLS.join("|")})$`, "i")
const PATH_KEYS = ["filePath", "file_path", "path", "file", "files", "paths", "pattern"]

function asRecord(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined
}

function pickString(source: Json, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "string" && value.trim() !== "") return value
  }
  return undefined
}

function pickNumber(source: Json, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return undefined
}

function pickBoolean(source: Json, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === "boolean") return value
  }
  return undefined
}

export function normalizeEventName(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase()
}

export function readSessionID(payload: Json): string | undefined {
  return pickString(payload, ["session_id", "sessionId", "conversation_id", "conversationId", "thread_id", "threadId"])
}

function readTurnID(payload: Json): string | undefined {
  return pickString(payload, ["turn_id", "turnId", "request_id", "requestId"])
}

function readAgentID(payload: Json): string | undefined {
  return pickString(payload, ["agent_id", "agentId"])
}

function isChildSessionID(sessionID: string): boolean {
  return childParentID(sessionID) !== undefined
}

function readCwd(payload: Json): string | undefined {
  return pickString(payload, ["cwd", "working_directory", "workingDirectory", "workdir"])
}

function readPromptText(payload: Json): string {
  const value = payload.prompt ?? payload.user_prompt ?? payload.userPrompt ?? payload.message ?? payload.text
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

function readToolName(payload: Json): string | undefined {
  return pickString(payload, ["tool_name", "toolName", "tool"])
}

function readToolUseID(payload: Json, toolName: string): string {
  return pickString(payload, ["tool_use_id", "toolUseId", "call_id", "callId", "id"]) ?? `call-${toolName}`
}

function readToolInput(payload: Json): unknown {
  const value = payload.tool_input ?? payload.toolInput ?? payload.input ?? payload.arguments ?? payload.args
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

function readToolResponse(payload: Json): unknown {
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

function inputPaths(input: unknown): string[] {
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

function readCommand(input: unknown): string | undefined {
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

function commandCwd(input: unknown): string | undefined {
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

function responseText(value: unknown): string {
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

function responseExit(value: unknown, isError: boolean): number {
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

function responseIsError(value: unknown): boolean {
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

function observedToolName(tool: string): string {
  const lower = tool.toLowerCase()
  if (SHELL_TOOLS.has(lower)) return "bash"
  if (AGENT_TOOLS.has(lower)) return "task"
  return tool
}

function isShellTool(tool: string): boolean {
  return SHELL_TOOLS.has(tool.toLowerCase())
}

function isAgentTool(tool: string): boolean {
  return AGENT_TOOLS.has(tool.toLowerCase())
}

export function ownToolName(tool: string): string | undefined {
  const normalized = tool.replaceAll("\\", "/")
  const match = OWN_TOOL.exec(normalized)
  return match?.[1]?.toLowerCase()
}

/**
 * The daemon attaches the block only when the active set or a step changed. The
 * fingerprint deliberately excludes the injection counters, which change on
 * every contextInjection call.
 */
export function injectionFingerprint(ledger: SessionLedger | undefined): string {
  if (!ledger) return ""
  const runs = Object.values(ledger.runs)
    .filter((run) => run.state !== "closed" && run.state !== "paused")
    .sort((left, right) => left.factory.id.localeCompare(right.factory.id))
  if (runs.length === 0) return ""
  return runs
    .map((run) => {
      const steps = Object.keys(run.steps)
        .sort((left, right) => Number(left) - Number(right))
        .map((step) => `${step}:${run.steps[step]?.status ?? "open"}:${run.steps[step]?.evidenceKind ?? ""}`)
        .join(",")
      return `${run.factory.id}@${run.factory.hash}:${run.state}:${run.mode}:${steps}`
    })
    .join("|")
}

function contextOutput(eventName: string, text: string): HookOutput {
  // The 0.177 hook output schema sets additionalProperties: false. Only the
  // nested Claude-compatible form is accepted; a top-level additionalContext
  // makes the whole hook output invalid.
  return { hookSpecificOutput: { hookEventName: eventName, additionalContext: text } }
}

export class CodexAdapter {
  private readonly core: Openfactories
  private readonly state: CodexState
  private readonly options: Required<Pick<AdapterOptions, "defaultSessionID" | "pendingInputTTLMs">>

  constructor(core: Openfactories, state: CodexState, options: AdapterOptions = {}) {
    this.core = core
    this.state = state
    this.options = {
      defaultSessionID: options.defaultSessionID ?? "codex-default",
      pendingInputTTLMs: options.pendingInputTTLMs ?? 120_000,
    }
  }

  get sessionState(): CodexState {
    return this.state
  }

  async isChildSession(sessionID: string): Promise<boolean> {
    return isChildSessionID(sessionID) || isChildWindowOpen(this.state, sessionID)
  }

  async parentSessionID(sessionID: string): Promise<string> {
    return childParentID(sessionID) ?? sessionID
  }

  async hasPendingInput(sessionID: string): Promise<boolean> {
    const now = this.core.host.now()
    const session = this.state.sessions.get(sessionID)
    if (session?.pendingInputUntil && now <= session.pendingInputUntil) return true
    const parent = childParentID(sessionID)
    if (!parent) return false
    const parentSession = this.state.sessions.get(parent)
    return Boolean(parentSession?.pendingInputUntil && now <= parentSession.pendingInputUntil)
  }

  async handleHook(eventName: string, rawPayload: unknown): Promise<HookOutput> {
    const payload = asRecord(rawPayload) ?? {}
    const name = normalizeEventName(
      eventName || pickString(payload, ["hook_event_name", "hookEventName"]) || "",
    )
    const now = this.core.host.now()
    const parentSessionID = readSessionID(payload) ?? this.options.defaultSessionID
    const agentID = readAgentID(payload)
    const cwd = readCwd(payload) ?? this.core.host.project.directory
    const model = pickString(payload, ["model"])
    const permissionMode = pickString(payload, ["permission_mode", "permissionMode"])

    const touch = (sessionID: string): CodexSessionState => {
      const session = sessionFor(this.state, sessionID, cwd, now)
      session.model = model ?? session.model
      session.permissionMode = permissionMode ?? session.permissionMode
      return session
    }

    if (name === "subagentstart") {
      touch(parentSessionID)
      if (agentID) registerChild(this.state, childSessionID(parentSessionID, agentID), parentSessionID, now)
      else openChildWindow(this.state, parentSessionID, now)
      return {}
    }

    if (name === "subagentstop") {
      touch(parentSessionID)
      if (agentID) unregisterChild(this.state, childSessionID(parentSessionID, agentID))
      // spawn_agent may have opened a parent fallback window.
      closeChildWindow(this.state, parentSessionID)
      return {}
    }

    const sessionID = agentID ? childSessionID(parentSessionID, agentID) : parentSessionID
    const session = touch(sessionID)

    switch (name) {
      case "sessionstart":
        return this.onSessionStart(session, payload)

      case "sessionend": {
        try {
          await this.core.flush()
        } finally {
          this.core.releaseSession(sessionID)
          this.clearSession(sessionID)
        }
        return {}
      }

      case "userpromptsubmit":
        return this.onUserPrompt(session, payload)

      case "pretooluse":
        return this.onPreTool(session, payload)

      case "posttooluse":
        return this.onPostTool(session, payload)

      case "stop":
        return this.onStop(session, payload)

      case "permissionrequest":
        session.pendingInputUntil = now + this.options.pendingInputTTLMs
        if (agentID) touch(parentSessionID).pendingInputUntil = now + this.options.pendingInputTTLMs
        return {}

      case "interrupt": {
        if (!isChildWindowOpen(this.state, sessionID)) {
          await this.core.handle({ kind: "turn", sessionID, phase: "end", outcome: "interrupted" })
        }
        session.openTurn = undefined
        this.discardQueued(session)
        return {}
      }

      case "precompact":
      case "postcompact":
        await this.core.compaction(sessionID)
        return {}

      case "premodelrequest":
        session.modelRequests += 1
        return {}

      case "postmodelrequest":
        session.modelResponses += 1
        return {}

      default:
        return {}
    }
  }

  private async onSessionStart(session: CodexSessionState, payload: Json): Promise<HookOutput> {
    if (isChildSessionID(session.id) || isChildWindowOpen(this.state, session.id)) return {}
    const source = (pickString(payload, ["source", "session_source", "reason"]) ?? "").toLowerCase()
    if (source.includes("compact")) await this.core.compaction(session.id)
    return this.inject(session, "SessionStart", true)
  }

  private async onUserPrompt(session: CodexSessionState, payload: Json): Promise<HookOutput> {
    const child = isChildSessionID(session.id) || isChildWindowOpen(this.state, session.id)
    if (!child) {
      // A real prompt is the parent's next turn; do not let a lost SubagentStop
      // keep suppressing injection forever.
      this.clearStaleChild(session.id)
    }
    const text = readPromptText(payload)
    const origin = this.consumeExpectedPrompt(session, text) ? "plugin" : "user"
    if (origin === "user") session.lastUserPrompt = text
    if (!child) {
      const echo = session.lastPluginPrompt
      const isEcho = origin === "plugin" && echo && echo.text === text.trim() && this.core.host.now() - echo.at < 10_000
      if (!isEcho) {
        await this.core.handle({
          kind: "prompt",
          sessionID: session.id,
          messageID: readTurnID(payload),
          text,
          origin,
        })
      }
      if (echo && isEcho) delete session.lastPluginPrompt
      await this.core.handle({ kind: "turn", sessionID: session.id, phase: "start" })
      const turnID = readTurnID(payload) ?? `turn-${this.core.host.now()}`
      session.openTurn = { id: turnID, at: this.core.host.now() }
      this.state.turnToSession.set(turnID, session.id)
    }
    return this.inject(session, "UserPromptSubmit", true)
  }

  private async onPreTool(session: CodexSessionState, payload: Json): Promise<HookOutput> {
    const toolName = readToolName(payload) ?? "unknown"
    if (ownToolName(toolName)) {
      // Our own tools are not evidence: a step report must not count itself.
      return {}
    }
    const callID = readToolUseID(payload, toolName)
    const input = readToolInput(payload)
    const observed = observedToolName(toolName)
    const child =
      isChildSessionID(session.id) ||
      isChildWindowOpen(this.state, childParentID(session.id) ?? session.id)

    await this.core.handle({
      kind: "tool",
      sessionID: session.id,
      callID,
      tool: observed,
      phase: "before",
      paths: inputPaths(input),
      input,
    })

    if (isShellTool(toolName)) {
      const command = readCommand(input)
      if (command) {
        const cwd = commandCwd(input) ?? session.cwd
        this.state.shellCalls.set(`${session.id}\u0000${callID}`, { command, cwd })
        await this.core.handle({ kind: "shell", sessionID: session.id, callID, command, cwd })
      }
    }

    if (!child && isAgentTool(toolName)) openChildWindow(this.state, session.id, this.core.host.now())
    if (child) return {}
    return this.inject(session, "PreToolUse", false)
  }

  private async onPostTool(session: CodexSessionState, payload: Json): Promise<HookOutput> {
    const toolName = readToolName(payload) ?? "unknown"
    const child =
      isChildSessionID(session.id) ||
      isChildWindowOpen(this.state, childParentID(session.id) ?? session.id)
    const pending = this.drainInfo(session)
    session.pendingInputUntil = undefined
    const own = ownToolName(toolName)

    if (!own) {
      const callID = readToolUseID(payload, toolName)
      const response = readToolResponse(payload)
      const isError = responseIsError(response)
      const status = isError ? "error" : "completed"
      const output = responseText(response)
      await this.core.handle({
        kind: "tool",
        sessionID: session.id,
        callID,
        tool: observedToolName(toolName),
        phase: "after",
        status,
        output,
        metadata: response,
      })
      if (isShellTool(toolName)) {
        const key = `${session.id}\u0000${callID}`
        const shell = this.state.shellCalls.get(key)
        if (shell) {
          this.state.shellCalls.delete(key)
          await this.core.handle({
            kind: "result",
            sessionID: session.id,
            callID,
            command: shell.command,
            exit: responseExit(response, isError),
            output,
          })
        }
      }
    }

    const output = child ? {} : await this.inject(session, "PostToolUse", false)
    if (pending) output.systemMessage = pending
    return output
  }

  private async onStop(session: CodexSessionState, payload: Json): Promise<HookOutput> {
    const stopActive = pickBoolean(payload, ["stop_hook_active", "stopHookActive"]) === true
    if (isChildSessionID(session.id)) return {}
    this.clearStaleChild(session.id)

    if (isChildWindowOpen(this.state, session.id)) {
      this.discardQueued(session)
      session.openTurn = undefined
      return {}
    }

    // A turn that is already continuing from a stop-hook block must never block
    // again, and must not spend another reminder from the run's budget.
    if (stopActive) {
      this.discardQueued(session)
      session.openTurn = undefined
      const info = this.drainInfo(session)
      return info ? { systemMessage: info } : {}
    }

    await this.core.turnEnd(session.id)
    session.pendingInputUntil = undefined
    const prompts = this.takeQueued(session)
    const info = this.drainInfo(session)

    if (prompts.length > 0 && !stopActive) {
      const block = await this.buildInjection(session, false)
      const reminder = prompts.join("\n\n")
      const reason = block ? `${block}\n\n${reminder}` : reminder
      session.stopBlockedAt = this.core.host.now()
      session.openTurn = undefined
      await this.core.handle({ kind: "prompt", sessionID: session.id, text: reason, origin: "plugin" })
      session.lastPluginPrompt = { text: reason.trim(), at: this.core.host.now() }
      const output: HookOutput = { decision: "block", reason }
      if (info) output.systemMessage = info
      return output
    }

    if (prompts.length > 0) {
      for (const prompt of prompts) this.forgetExpectedPrompt(session, prompt)
    }
    session.openTurn = undefined
    const output: HookOutput = {}
    if (info) output.systemMessage = info
    return output
  }

  private async buildInjection(session: CodexSessionState, force: boolean): Promise<string | undefined> {
    if (isChildSessionID(session.id) || isChildWindowOpen(this.state, session.id)) return undefined
    if (!force) {
      const fingerprint = injectionFingerprint(this.core.getLedger(session.id))
      if (fingerprint === "" || fingerprint === session.lastInjectionFingerprint) return undefined
    }
    const injection = await this.core.contextInjection(session.id)
    if (!injection) {
      session.lastInjectionFingerprint = undefined
      return undefined
    }
    session.lastInjectionFingerprint = injectionFingerprint(this.core.getLedger(session.id))
    session.lastInjectionAt = this.core.host.now()
    session.lastInjectionTurn = session.openTurn?.id
    return injection.text
  }

  private async inject(session: CodexSessionState, eventName: string, force: boolean): Promise<HookOutput> {
    const text = await this.buildInjection(session, force)
    return text ? contextOutput(eventName, text) : {}
  }

  private takeQueued(session: CodexSessionState): string[] {
    const queued = session.queuedPrompts.splice(0, session.queuedPrompts.length)
    return queued.filter(Boolean)
  }

  private discardQueued(session: CodexSessionState): void {
    for (const prompt of this.takeQueued(session)) this.forgetExpectedPrompt(session, prompt)
  }

  private consumeExpectedPrompt(session: CodexSessionState, text: string): boolean {
    const trimmed = text.trim()
    if (!trimmed) return false
    const index = session.expectedPrompts.indexOf(trimmed)
    if (index === -1) return false
    session.expectedPrompts.splice(index, 1)
    return true
  }

  private forgetExpectedPrompt(session: CodexSessionState, text: string): void {
    const trimmed = text.trim()
    const index = session.expectedPrompts.indexOf(trimmed)
    if (index !== -1) session.expectedPrompts.splice(index, 1)
  }

  private drainInfo(session: CodexSessionState): string | undefined {
    const messages = session.pendingInfo.splice(0, session.pendingInfo.length).filter(Boolean)
    return messages.length > 0 ? messages.join("\n\n") : undefined
  }

  private clearStaleChild(sessionID: string): void {
    const openedAt = this.state.childOpenedAt.get(sessionID)
    if (openedAt === undefined) return
    if (this.core.host.now() - openedAt > 10 * 60_000) {
      this.state.children.delete(sessionID)
      this.state.childOpenedAt.delete(sessionID)
    }
  }

  private clearSession(sessionID: string): void {
    this.state.sessions.delete(sessionID)
    this.state.children.delete(sessionID)
    this.state.childOpenedAt.delete(sessionID)
    for (const [child, parent] of this.state.childParents) {
      if (parent === sessionID || child === sessionID) {
        this.state.childParents.delete(child)
        this.state.openChildren.delete(child)
        this.state.sessions.delete(child)
      }
    }
    for (const [turn, session] of this.state.turnToSession) {
      if (session === sessionID) this.state.turnToSession.delete(turn)
    }
    for (const key of [...this.state.shellCalls.keys()]) {
      if (key.startsWith(`${sessionID}\u0000`)) this.state.shellCalls.delete(key)
    }
  }

  private metaSession(meta: unknown): string | undefined {
    const record = asRecord(meta)
    if (!record) return undefined
    const direct = readSessionID(record)
    if (direct) return direct
    const nested = asRecord(record._meta) ?? asRecord(record.metadata)
    return nested ? readSessionID(nested) : undefined
  }

  /**
   * Resolution ladder: an explicit argument, a thread id on the request, the one
   * open turn, the one recently active session, then a structured error.
   */
  resolveSession(input: { explicit?: string; meta?: unknown; cwd?: string } = {}): SessionResolution {
    const explicit = input.explicit?.trim()
    if (explicit) return { sessionID: explicit }

    const fromMeta = this.metaSession(input.meta)
    if (fromMeta) return { sessionID: fromMeta }

    const now = this.core.host.now()
    const sessions = [...this.state.sessions.values()].filter(
      (session) => !isChildSessionID(session.id) && now - session.lastSeen < 10 * 60_000,
    )
    const open = sessions.filter((session) => session.openTurn && now - session.lastSeen < 10 * 60_000)
    if (open.length === 1) return { sessionID: open[0]!.id }
    if (open.length > 1) {
      return {
        error: `More than one Codex turn is open (${open
          .map((session) => session.id)
          .join(", ")}). Pass the session argument with the thread id.`,
      }
    }

    const recent = sessions.filter((session) => now - session.lastSeen < 5 * 60_000)
    if (recent.length === 1) return { sessionID: recent[0]!.id }
    if (recent.length > 1) {
      return {
        error: `More than one Codex session is active in this project (${recent
          .map((session) => session.id)
          .join(", ")}). Pass the session argument with the thread id.`,
      }
    }

    return { sessionID: this.options.defaultSessionID }
  }

  /**
   * Trust, skip, forget, export and lifecycle commands are user decisions. The
   * model mediates a Codex prompt file, so without this gate it could approve a
   * repo factory or skip a closing check on its own.
   */
  private userAskedForCommand(session: CodexSessionState, verb: string, id?: string, step?: string): boolean {
    const prompt = session.lastUserPrompt ?? ""
    const escapedVerb = verb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    // A TUI can expand prompts/factory.md before the prompt hook sees it, so
    // accept either the raw /factory command or the prompt-file marker plus
    // the same arguments.
    const raw = new RegExp(`(?:^|\\s)/factory\\s+${escapedVerb}\\b`, "i").test(prompt)
    const expanded =
      /Call the Openfactories\s+`?factory_command`?\s+tool/i.test(prompt) &&
      new RegExp(`\\b${escapedVerb}\\b`, "i").test(prompt)
    if (!raw && !expanded) return false
    if (verb === "skip" && step) {
      const escapedStep = step.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      if (!new RegExp(`\\b${escapedStep}\\b`).test(prompt)) return false
    }
    if (!id || verb === "new") return true
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    return new RegExp(`\\b${escaped}\\b`, "i").test(prompt)
  }

  async handleTool(
    name: string,
    rawArguments: unknown,
    options: { session?: string; meta?: unknown; cwd?: string } = {},
  ): Promise<ToolResult> {
    const tool = ownToolName(name) ?? normalizeEventName(name)
    const args = asRecord(rawArguments) ?? {}
    const explicit = options.session ?? (typeof args.session === "string" ? args.session : undefined)
    const resolution = this.resolveSession({ explicit, meta: options.meta, cwd: options.cwd })
    if (!resolution.sessionID) return { content: resolution.error ?? "No Codex session.", isError: true }
    const sessionID = resolution.sessionID
    const cwd = options.cwd ?? this.core.host.project.directory
    const session = sessionFor(this.state, sessionID, cwd, this.core.host.now())

    if (isChildSessionID(sessionID) || isChildWindowOpen(this.state, childParentID(sessionID) ?? sessionID)) {
      // A child could otherwise resolve to the parent's open turn and load or
      // advance the parent's run. OF-14 keeps children out of every tool.
      return {
        content:
          "This is a delegated Codex subagent. Openfactories does not inject playbooks into child sessions and its tools are not available here; report progress to the parent, which records the step.",
        isError: true,
      }
    }

    try {
      switch (tool) {
        case "factory_step": {
          const result = await this.core.factoryStep(
            {
              factory: typeof args.factory === "string" ? args.factory : undefined,
              step: Number(args.step),
              status: args.status as FactoryStepInput["status"],
              note: typeof args.note === "string" ? args.note : undefined,
            },
            sessionID,
          )
          return { content: result.content, isError: result.isError }
        }
        case "factory_show": {
          const input: FactoryShowInput = {
            factory: typeof args.factory === "string" ? args.factory : undefined,
          }
          const result = await this.core.factoryShow(input, sessionID)
          return { content: result.content, isError: result.isError }
        }
        case "factory_brief": {
          const input: FactoryShowInput = {
            factory: typeof args.factory === "string" ? args.factory : undefined,
          }
          const result = await this.core.factoryBrief(input, sessionID)
          return { content: result.content, isError: result.isError }
        }
        // Codex-local extension point; see CODEX_TOOLS.
        case "factory_command": {
          const commandText = String(args.args ?? "").trim().replace(/^\/?factory(?:\s+|$)/i, "")
          const tokens = commandText.split(/\s+/)
          const [verb, id] = tokens
          const step = tokens.slice(1).find((token) => /^\d+$/.test(token))
          if (
            verb &&
            USER_ONLY_COMMANDS.has(verb.toLowerCase()) &&
            !this.userAskedForCommand(session, verb.toLowerCase(), id, step)
          ) {
            return {
              content: `"${verb}" is a user action. Ask the user to run /factory ${commandText} themselves; the model must not approve, skip, forget or abandon a run on its own.`,
              isError: true,
            }
          }
          const result = await this.core.command(String(args.args ?? ""), sessionID)
          if (result.output && typeof args.args === "string" && /^\s*(?:\/?factory\s+)?why\b/i.test(args.args)) {
            result.output += `\n\nCodex host diagnostics: ${session.modelRequests} model request${session.modelRequests === 1 ? "" : "s"}, ${session.modelResponses} response${session.modelResponses === 1 ? "" : "s"}, ${this.state.openChildren.size} open subagent window${this.state.openChildren.size === 1 ? "" : "s"}.`
          }
          if (result.prompt) {
            // A Codex prompt file cannot inject before the tool call. Deliver
            // the playbook in the tool result so /factory <id> works in one call.
            const injection = await this.core.contextInjection(sessionID)
            if (injection) {
              session.lastInjectionFingerprint = injectionFingerprint(this.core.getLedger(sessionID))
              session.lastInjectionAt = this.core.host.now()
              session.lastInjectionTurn = session.openTurn?.id
            }
            const block = injection ? `\n\n${injection.text}` : ""
            // The MCP server appends form answers or the conversation fallback.
            return { content: `${result.prompt}${block}`, form: result.form }
          }
          if (result.output) {
            session.pendingInfo.push(result.output)
            return {
              content: `${result.output}\n\n(Shown to the user through Codex. Do not act on this output.)`,
            }
          }
          return { content: "Done." }
        }
        default:
          return {
            content: `Unknown openfactories tool "${name}". Available: ${CODEX_TOOLS.join(", ")}.`,
            isError: true,
          }
      }
    } catch (error) {
      return { content: `${tool} failed: ${String(error)}`, isError: true }
    }
  }
}

export { rememberText, openChildWindow, closeChildWindow, isChildWindowOpen }

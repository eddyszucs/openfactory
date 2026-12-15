import type { FactoryShowInput, FactoryStepInput, Openfactories } from "../../core/openfactories.js"
import { runFactoryCommand } from "./commands.js"
import { contextOutput, injectionFingerprint } from "./hook-output.js"
import {
  asRecord,
  commandCwd,
  inputPaths,
  isAgentTool,
  isShellTool,
  type Json,
  normalizeEventName,
  observedToolName,
  pickBoolean,
  pickString,
  readAgentID,
  readCommand,
  readCwd,
  readPromptText,
  readSessionID,
  readToolInput,
  readToolName,
  readToolResponse,
  readToolUseID,
  readTurnID,
  responseExit,
  responseIsError,
  responseText,
} from "./payload.js"
import type { AdapterOptions, HookOutput, SessionResolution, ToolResult } from "./protocol.js"
import {
  type CodexSessionState,
  type CodexState,
  childParentID,
  childSessionID,
  closeChildWindow,
  isChildWindowOpen,
  openChildWindow,
  registerChild,
  rememberText,
  sessionFor,
  unregisterChild,
} from "./state.js"
import { CODEX_TOOLS, ownToolName } from "./tools.js"

export { injectionFingerprint } from "./hook-output.js"
export { normalizeEventName, readSessionID } from "./payload.js"
export type { AdapterOptions, HookOutput, SessionResolution, ToolResult } from "./protocol.js"
export { CODEX_TOOLS, type CodexTool, ownToolName } from "./tools.js"

function isChildSessionID(sessionID: string): boolean {
  return childParentID(sessionID) !== undefined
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
      if (agentID)
        registerChild(this.state, childSessionID(parentSessionID, agentID), parentSessionID, now)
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
      const isEcho =
        origin === "plugin" &&
        echo &&
        echo.text === text.trim() &&
        this.core.host.now() - echo.at < 10_000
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

    if (!child && isAgentTool(toolName))
      openChildWindow(this.state, session.id, this.core.host.now())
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
      await this.core.handle({
        kind: "prompt",
        sessionID: session.id,
        text: reason,
        origin: "plugin",
      })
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

  private async buildInjection(
    session: CodexSessionState,
    force: boolean,
  ): Promise<string | undefined> {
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

  private async inject(
    session: CodexSessionState,
    eventName: string,
    force: boolean,
  ): Promise<HookOutput> {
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
  resolveSession(
    input: { explicit?: string; meta?: unknown; cwd?: string } = {},
  ): SessionResolution {
    const explicit = input.explicit?.trim()
    if (explicit) return { sessionID: explicit }

    const fromMeta = this.metaSession(input.meta)
    if (fromMeta) return { sessionID: fromMeta }

    const now = this.core.host.now()
    const sessions = [...this.state.sessions.values()].filter(
      (session) => !isChildSessionID(session.id) && now - session.lastSeen < 10 * 60_000,
    )
    const open = sessions.filter(
      (session) => session.openTurn && now - session.lastSeen < 10 * 60_000,
    )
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

  async handleTool(
    name: string,
    rawArguments: unknown,
    options: { session?: string; meta?: unknown; cwd?: string } = {},
  ): Promise<ToolResult> {
    const tool = ownToolName(name) ?? normalizeEventName(name)
    const args = asRecord(rawArguments) ?? {}
    const explicit =
      options.session ?? (typeof args.session === "string" ? args.session : undefined)
    const resolution = this.resolveSession({ explicit, meta: options.meta, cwd: options.cwd })
    if (!resolution.sessionID)
      return { content: resolution.error ?? "No Codex session.", isError: true }
    const sessionID = resolution.sessionID
    const cwd = options.cwd ?? this.core.host.project.directory
    const session = sessionFor(this.state, sessionID, cwd, this.core.host.now())

    if (
      isChildSessionID(sessionID) ||
      isChildWindowOpen(this.state, childParentID(sessionID) ?? sessionID)
    ) {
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
          const result = await runFactoryCommand(this.core, session, this.state, sessionID, args)
          return result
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

export { closeChildWindow, isChildWindowOpen, openChildWindow, rememberText }

export interface CodexTurn {
  id: string
  at: number
}

export interface CodexSessionState {
  id: string
  cwd: string
  lastSeen: number
  openTurn?: CodexTurn
  lastInjectionFingerprint?: string
  lastInjectionAt?: number
  lastInjectionTurn?: string
  /** Set by PermissionRequest, cleared by the next PostToolUse or Stop. */
  pendingInputUntil?: number
  /** Reminder texts the daemon submitted; the next matching prompt is plugin origin. */
  expectedPrompts: string[]
  /** Prompts the host asked for during a hook, drained by the Stop response. */
  queuedPrompts: string[]
  /** Output for the user, delivered as systemMessage without a model turn. */
  pendingInfo: string[]
  stopBlockedAt?: number
  modelRequests: number
  modelResponses: number
  model?: string
  permissionMode?: string
  /** The plugin prompt the daemon just recorded, so the host echo is not double-counted. */
  lastPluginPrompt?: { text: string; at: number }
}

export interface ShellCall {
  command: string
  cwd: string
}

/**
 * State the daemon keeps for the whole project. The core keeps its own
 * in-memory state; this is only the host-side translation layer.
 */
export interface CodexState {
  readonly sessions: Map<string, CodexSessionState>
  /** Open subagent windows, keyed by the parent session id. */
  readonly children: Map<string, number>
  readonly childOpenedAt: Map<string, number>
  readonly turnToSession: Map<string, string>
  readonly shellCalls: Map<string, ShellCall>
}

export function createCodexState(): CodexState {
  return {
    sessions: new Map(),
    children: new Map(),
    childOpenedAt: new Map(),
    turnToSession: new Map(),
    shellCalls: new Map(),
  }
}

export function sessionFor(
  state: CodexState,
  sessionID: string,
  cwd: string,
  now: number,
): CodexSessionState {
  let session = state.sessions.get(sessionID)
  if (!session) {
    session = {
      id: sessionID,
      cwd,
      lastSeen: now,
      expectedPrompts: [],
      queuedPrompts: [],
      pendingInfo: [],
      modelRequests: 0,
      modelResponses: 0,
    }
    state.sessions.set(sessionID, session)
  } else {
    session.lastSeen = now
    if (cwd) session.cwd = cwd
  }
  return session
}

export function openChildWindow(state: CodexState, sessionID: string, now: number): void {
  state.children.set(sessionID, (state.children.get(sessionID) ?? 0) + 1)
  if (!state.childOpenedAt.has(sessionID)) state.childOpenedAt.set(sessionID, now)
}

export function closeChildWindow(state: CodexState, sessionID: string): void {
  const current = state.children.get(sessionID) ?? 0
  if (current <= 1) {
    state.children.delete(sessionID)
    state.childOpenedAt.delete(sessionID)
  } else {
    state.children.set(sessionID, current - 1)
  }
}

export function isChildWindowOpen(state: CodexState, sessionID: string): boolean {
  return (state.children.get(sessionID) ?? 0) > 0
}

export function rememberText(list: string[], text: string, limit = 20): void {
  const trimmed = text.trim()
  if (!trimmed) return
  list.push(trimmed)
  if (list.length > limit) list.splice(0, list.length - limit)
}

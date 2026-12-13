import type { CommandResult } from "../../core/openfactories.js"
import type { ContextInjection, Observed } from "../../core/types.js"

/**
 * The loopback protocol between the Claude Code mod and the host daemon.
 *
 * Both sides are in this package, but the mod is loaded by Claude Code without
 * Node APIs, so the shape is deliberately plain JSON: no classes, no binary
 * framing and no request-scoped state.
 */

export type ToolName = "factory_step" | "factory_show" | "factory_brief"

export interface SessionRequest {
  sessionID: string
  /** The session's working directory, used by VCS sampling and shell events. */
  projectDirectory?: string
}

/** One `Observed` value, with the session directory as an envelope field. */
export type EventRequest = Observed & { projectDirectory?: string }

export interface InjectionResponse {
  ok: true
  injection: ContextInjection | null
}

export interface ToolRequest extends SessionRequest {
  input: Record<string, unknown>
}

export interface ToolResponse {
  ok: true
  content: string
  isError?: boolean
}

export interface CommandRequest extends SessionRequest {
  args: string
}

export interface CommandResponse {
  ok: true
  result: CommandResult
  /** Informational text queued by the core during the command, if any. */
  infos?: string[]
}

export interface TurnEndResponse {
  ok: true
  reminder?: string
  infos?: string[]
}

export interface PendingInputRequest extends SessionRequest {
  pending: boolean
}

export interface HealthResponse {
  ok: true
  pid: number
  version: string
  projects: string[]
  sessions: number
  startedAt: number
}

export interface FailureResponse {
  ok: false
  error: string
}

export type HostResponse =
  | InjectionResponse
  | ToolResponse
  | CommandResponse
  | TurnEndResponse
  | HealthResponse
  | FailureResponse

export const TOOL_ROUTES: Record<ToolName, `/tool/${ToolName}`> = {
  factory_step: "/tool/factory_step",
  factory_show: "/tool/factory_show",
  factory_brief: "/tool/factory_brief",
}

export const MAX_BODY_BYTES = 1024 * 1024

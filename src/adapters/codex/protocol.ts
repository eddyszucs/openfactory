import type { CommandResult } from "../../core/openfactories.js"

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

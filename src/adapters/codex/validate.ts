import type { Observed } from "../../core/types.js"

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringField(record: Json, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function optionalString(record: Json, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

function pathsField(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const paths = value.filter((entry): entry is string => typeof entry === "string")
  return paths.length === value.length ? paths : undefined
}

/**
 * Validate an untrusted request body before it reaches the core. Every branch
 * rebuilds the value, so extra fields never become part of an `Observed`.
 */
export function parseObserved(value: unknown): { event: Observed } | { error: string } {
  if (!isRecord(value)) return { error: "event must be an object" }
  const kind = stringField(value, "kind")
  const sessionID = stringField(value, "sessionID")
  if (!kind) return { error: "event.kind is required" }
  if (!sessionID) return { error: "event.sessionID is required" }
  if (sessionID.length > 512) return { error: "event.sessionID is too long" }

  switch (kind) {
    case "prompt": {
      const text = optionalString(value, "text")
      if (text === undefined) return { error: "prompt.text must be a string" }
      const origin = value.origin
      if (origin !== "user" && origin !== "plugin") return { error: 'prompt.origin must be "user" or "plugin"' }
      const messageID = optionalString(value, "messageID")
      return { event: { kind: "prompt", sessionID, text, origin, ...(messageID ? { messageID } : {}) } }
    }
    case "tool": {
      const callID = stringField(value, "callID")
      const tool = stringField(value, "tool")
      const phase = value.phase
      if (!callID) return { error: "tool.callID is required" }
      if (!tool) return { error: "tool.tool is required" }
      if (phase !== "before" && phase !== "after") return { error: 'tool.phase must be "before" or "after"' }
      const status = value.status
      if (status !== undefined && status !== "completed" && status !== "error") {
        return { error: 'tool.status must be "completed" or "error"' }
      }
      const paths = pathsField(value.paths)
      if (value.paths !== undefined && paths === undefined) return { error: "tool.paths must be an array of strings" }
      const output = optionalString(value, "output")
      return {
        event: {
          kind: "tool",
          sessionID,
          callID,
          tool,
          phase,
          ...(status === "completed" || status === "error" ? { status } : {}),
          ...(paths ? { paths } : {}),
          ...(value.input !== undefined ? { input: value.input } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
        },
      }
    }
    case "shell": {
      const callID = stringField(value, "callID")
      const command = stringField(value, "command")
      const cwd = stringField(value, "cwd")
      if (!callID) return { error: "shell.callID is required" }
      if (!command) return { error: "shell.command is required" }
      if (!cwd) return { error: "shell.cwd is required" }
      return { event: { kind: "shell", sessionID, callID, command, cwd } }
    }
    case "result": {
      const callID = stringField(value, "callID")
      const command = stringField(value, "command")
      const exit = value.exit
      const output = optionalString(value, "output")
      if (!callID) return { error: "result.callID is required" }
      if (!command) return { error: "result.command is required" }
      if (typeof exit !== "number" || !Number.isFinite(exit)) return { error: "result.exit must be a number" }
      if (output === undefined) return { error: "result.output must be a string" }
      return { event: { kind: "result", sessionID, callID, command, exit, output } }
    }
    case "vcs": {
      const dirty = value.dirty
      const branch = optionalString(value, "branch")
      if (typeof dirty !== "boolean") return { error: "vcs.dirty must be a boolean" }
      if (branch === undefined) return { error: "vcs.branch must be a string" }
      return { event: { kind: "vcs", sessionID, dirty, branch } }
    }
    case "turn": {
      const phase = value.phase
      if (phase !== "start" && phase !== "end") return { error: 'turn.phase must be "start" or "end"' }
      const outcome = optionalString(value, "outcome")
      return { event: { kind: "turn", sessionID, phase, ...(outcome !== undefined ? { outcome } : {}) } }
    }
    case "factory": {
      const factoryID = stringField(value, "factoryID")
      const action = stringField(value, "action")
      if (!factoryID) return { error: "factory.factoryID is required" }
      if (!action) return { error: "factory.action is required" }
      const detail = optionalString(value, "detail")
      return {
        event: { kind: "factory", sessionID, factoryID, action, ...(detail !== undefined ? { detail } : {}) },
      }
    }
    default:
      return { error: `unknown event kind: ${kind}` }
  }
}

const SESSION_START_SOURCES = new Set(["startup", "resume", "clear", "compact", "fork"])
const COMPACT_TRIGGERS = new Set(["manual", "auto"])

function requireString(record: Json, key: string): string | undefined {
  const value = stringField(record, key)
  return value && value.length <= 4096 ? value : undefined
}

/**
 * Validate the envelope and the fields the adapter consumes. Codex adds fields
 * between releases; unknown extras are allowed, but a wrong type for a known
 * field is rejected so it cannot reach the core.
 */
export function validateHookPayload(
  eventName: string,
  value: unknown,
): { payload: Json } | { error: string } {
  if (!isRecord(value)) return { error: "hook payload must be an object" }
  const reported = typeof value.hook_event_name === "string" ? value.hook_event_name : undefined
  if (reported && reported !== eventName) {
    return { error: `hook_event_name ${reported} does not match ${eventName}` }
  }
  const sessionID = requireString(value, "session_id")
  if (!sessionID) return { error: "session_id is required" }
  if (!requireString(value, "cwd")) return { error: "cwd is required" }
  if (value.transcript_path !== undefined && value.transcript_path !== null && typeof value.transcript_path !== "string") {
    return { error: "transcript_path must be a string or null" }
  }

  const event = eventName.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()
  switch (event) {
    case "sessionstart":
      if (!SESSION_START_SOURCES.has(String(value.source))) return { error: "invalid SessionStart source" }
      break
    case "sessionend":
      if (value.reason !== undefined && typeof value.reason !== "string") return { error: "reason must be a string" }
      break
    case "userpromptsubmit":
      if (typeof value.prompt !== "string") return { error: "prompt must be a string" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      break
    case "pretooluse":
    case "permissionrequest":
    case "posttooluse":
      if (!requireString(value, "tool_name")) return { error: "tool_name is required" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      if (event !== "permissionrequest" && !requireString(value, "tool_use_id")) {
        return { error: "tool_use_id is required" }
      }
      if (event === "posttooluse" && !("tool_response" in value)) return { error: "tool_response is required" }
      break
    case "stop":
    case "subagentstop":
      if (typeof value.stop_hook_active !== "boolean") return { error: "stop_hook_active must be a boolean" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      if (event === "subagentstop" && !requireString(value, "agent_id")) return { error: "agent_id is required" }
      break
    case "subagentstart":
      if (!requireString(value, "agent_id")) return { error: "agent_id is required" }
      if (!requireString(value, "agent_type")) return { error: "agent_type is required" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      break
    case "precompact":
    case "postcompact":
      if (!COMPACT_TRIGGERS.has(String(value.trigger))) return { error: "invalid compaction trigger" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      break
    case "interrupt":
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      break
    case "premodelrequest":
    case "postmodelrequest":
      if (!requireString(value, "request_id")) return { error: "request_id is required" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      if (typeof value.attempt_number !== "number") return { error: "attempt_number must be a number" }
      break
    default:
      break
  }
  return { payload: value }
}

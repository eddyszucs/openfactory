export { parseObserved } from "../hostkit/observed.js"

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringField(record: Json, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.trim() !== "" ? value : undefined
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
  if (
    value.transcript_path !== undefined &&
    value.transcript_path !== null &&
    typeof value.transcript_path !== "string"
  ) {
    return { error: "transcript_path must be a string or null" }
  }

  const event = eventName.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()
  switch (event) {
    case "sessionstart":
      if (!SESSION_START_SOURCES.has(String(value.source)))
        return { error: "invalid SessionStart source" }
      break
    case "sessionend":
      if (value.reason !== undefined && typeof value.reason !== "string")
        return { error: "reason must be a string" }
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
      if (event === "posttooluse" && !("tool_response" in value))
        return { error: "tool_response is required" }
      break
    case "stop":
    case "subagentstop":
      if (typeof value.stop_hook_active !== "boolean")
        return { error: "stop_hook_active must be a boolean" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      if (event === "subagentstop" && !requireString(value, "agent_id"))
        return { error: "agent_id is required" }
      break
    case "subagentstart":
      if (!requireString(value, "agent_id")) return { error: "agent_id is required" }
      if (!requireString(value, "agent_type")) return { error: "agent_type is required" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      break
    case "precompact":
    case "postcompact":
      if (!COMPACT_TRIGGERS.has(String(value.trigger)))
        return { error: "invalid compaction trigger" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      break
    case "interrupt":
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      break
    case "premodelrequest":
    case "postmodelrequest":
      if (!requireString(value, "request_id")) return { error: "request_id is required" }
      if (!requireString(value, "turn_id")) return { error: "turn_id is required" }
      if (typeof value.attempt_number !== "number")
        return { error: "attempt_number must be a number" }
      break
    default:
      break
  }
  return { payload: value }
}

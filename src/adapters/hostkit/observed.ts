import type { Observed } from "../../core/types.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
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
 * returns a freshly built object, so extra fields from a request never become
 * part of an `Observed` value.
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
      if (origin !== "user" && origin !== "plugin")
        return { error: 'prompt.origin must be "user" or "plugin"' }
      return {
        event: {
          kind: "prompt",
          sessionID,
          text,
          origin,
          ...(optionalString(value, "messageID")
            ? { messageID: optionalString(value, "messageID") }
            : {}),
        },
      }
    }
    case "tool": {
      const callID = stringField(value, "callID")
      const tool = stringField(value, "tool")
      const phase = value.phase
      if (!callID) return { error: "tool.callID is required" }
      if (!tool) return { error: "tool.tool is required" }
      if (phase !== "before" && phase !== "after")
        return { error: 'tool.phase must be "before" or "after"' }
      const status = value.status
      if (status !== undefined && status !== "completed" && status !== "error") {
        return { error: 'tool.status must be "completed" or "error"' }
      }
      const paths = pathsField(value.paths)
      if (value.paths !== undefined && paths === undefined)
        return { error: "tool.paths must be an array of strings" }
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
      if (typeof exit !== "number" || !Number.isFinite(exit))
        return { error: "result.exit must be a number" }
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
      if (phase !== "start" && phase !== "end")
        return { error: 'turn.phase must be "start" or "end"' }
      const outcome = optionalString(value, "outcome")
      return {
        event: { kind: "turn", sessionID, phase, ...(outcome !== undefined ? { outcome } : {}) },
      }
    }
    case "factory": {
      const factoryID = stringField(value, "factoryID")
      const action = stringField(value, "action")
      if (!factoryID) return { error: "factory.factoryID is required" }
      if (!action) return { error: "factory.action is required" }
      const detail = optionalString(value, "detail")
      return {
        event: {
          kind: "factory",
          sessionID,
          factoryID,
          action,
          ...(detail !== undefined ? { detail } : {}),
        },
      }
    }
    default:
      return { error: `unknown event kind: ${kind}` }
  }
}

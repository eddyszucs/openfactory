import { redact } from "../redact.js"
import { OBSERVED_KINDS, type Observed } from "../types.js"

export const TRACE_VERSION = 1

export interface TraceEvent {
  version?: number
  at: number
  kind: Observed["kind"]
  summary: string
  data?: Record<string, unknown>
}

export class TraceStore {
  private max: number
  private readonly sessions = new Map<string, TraceEvent[]>()

  constructor(max = 2000) {
    this.max = max
  }

  /** Apply a config/runtime cap change and trim existing buffers to match. */
  setMax(max: number): void {
    if (!Number.isFinite(max) || max < 0) return
    this.max = max
    for (const list of this.sessions.values()) {
      if (list.length > this.max) list.splice(0, list.length - this.max)
    }
  }

  add(sessionID: string, event: Observed, at: number): void {
    const list = this.sessions.get(sessionID) ?? []
    const entry = this.toTrace(event, at)
    if (!entry) return
    list.push({ version: TRACE_VERSION, ...entry })
    if (list.length > this.max) list.splice(0, list.length - this.max)
    this.sessions.set(sessionID, list)
  }

  get(sessionID: string): readonly TraceEvent[] {
    return this.sessions.get(sessionID) ?? []
  }

  drop(sessionID: string): void {
    this.sessions.delete(sessionID)
  }

  private toTrace(event: Observed, at: number): TraceEvent | undefined {
    switch (event.kind) {
      case "prompt":
        return {
          at,
          kind: "prompt",
          summary: redact(event.text, { maxOutput: 400 }),
          data: { origin: event.origin, messageID: event.messageID },
        }
      case "tool": {
        const paths = event.paths?.map((value) => redact(value, { maxOutput: 300 }))
        return {
          at,
          kind: "tool",
          summary: `${event.tool} ${event.phase}${paths?.length ? ` ${paths.join(", ")}` : ""}`,
          data: {
            callID: event.callID,
            tool: event.tool,
            phase: event.phase,
            paths,
            status: event.status,
          },
        }
      }
      case "shell":
        return {
          at,
          kind: "shell",
          summary: redact(event.command, { maxOutput: 300 }),
          data: {
            callID: event.callID,
            cwd: redact(event.cwd),
            command: redact(event.command, { maxOutput: 300 }),
          },
        }
      case "result":
        return {
          at,
          kind: "result",
          summary: `${redact(event.command, { maxOutput: 160 })} -> exit ${event.exit}`,
          data: {
            callID: event.callID,
            command: redact(event.command, { maxOutput: 300 }),
            exit: event.exit,
            output: redact(event.output, { maxOutput: 600 }),
          },
        }
      case "vcs":
        return {
          at,
          kind: "vcs",
          summary: `${redact(event.branch, { maxOutput: 300 })} ${event.dirty ? "dirty" : "clean"}`,
        }
      case "turn":
        return {
          at,
          kind: "turn",
          summary: `${event.phase}${event.outcome ? ` ${event.outcome}` : ""}`,
        }
      case "factory":
        return {
          at,
          kind: "factory",
          summary: `${event.factoryID} ${event.action}`,
          data: { detail: event.detail === undefined ? undefined : redact(event.detail) },
        }
    }
  }
}

export function traceAsText(events: readonly TraceEvent[]): string {
  return events
    .map(
      (entry) =>
        `[${entry.at}] ${entry.kind}: ${entry.summary}${entry.data ? ` ${JSON.stringify(entry.data)}` : ""}`,
    )
    .join("\n")
}

/** One redacted trace event per line, for a replay fixture in a pull request. */
export function traceToJsonl(events: readonly TraceEvent[]): string {
  if (events.length === 0) return ""
  return `${events.map((entry) => JSON.stringify({ ...entry, version: TRACE_VERSION })).join("\n")}\n`
}

const TRACE_KINDS = new Set<string>(OBSERVED_KINDS)

export function parseTraceJsonl(text: string): {
  events: TraceEvent[]
  errors: string[]
  warnings: string[]
} {
  const events: TraceEvent[] = []
  const errors: string[] = []
  const warnings: string[] = []
  const lines = text.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch (error) {
      errors.push(
        `line ${index + 1}: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      )
      continue
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`line ${index + 1}: expected a trace event object`)
      continue
    }
    const record = value as Record<string, unknown>
    if (record.version !== undefined && record.version !== 0 && record.version !== 1) {
      errors.push(`line ${index + 1}: version must be 0 or 1`)
      continue
    }
    if (typeof record.at !== "number" || !Number.isFinite(record.at)) {
      errors.push(`line ${index + 1}: at must be a number`)
      continue
    }
    if (typeof record.kind !== "string") {
      errors.push(`line ${index + 1}: kind must be a string`)
      continue
    }
    if (!TRACE_KINDS.has(record.kind)) {
      warnings.push(`line ${index + 1}: unknown kind "${record.kind}" skipped`)
      continue
    }
    if (typeof record.summary !== "string") {
      errors.push(`line ${index + 1}: summary must be a string`)
      continue
    }
    if (
      record.data !== undefined &&
      (typeof record.data !== "object" || record.data === null || Array.isArray(record.data))
    ) {
      errors.push(`line ${index + 1}: data must be an object when present`)
      continue
    }
    events.push({
      version: typeof record.version === "number" ? record.version : 0,
      at: record.at,
      kind: record.kind as TraceEvent["kind"],
      summary: record.summary,
      ...(record.data ? { data: record.data as Record<string, unknown> } : {}),
    })
  }
  return { events, errors, warnings }
}

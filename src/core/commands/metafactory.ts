import { interviewPrompt, MINE_PLAYBOOK } from "../metafactory/metafactory.js"
import { type TraceEvent, traceAsText } from "../trace/trace.js"
import type { Factory, FormField } from "../types.js"

export const MINE_TRACE_LIMIT = 400

export function newFactoryFields(): FormField[] {
  return [
    { key: "job", title: "Repeatable job", type: "string", required: true },
    {
      key: "scope",
      title: "Scope",
      description: "Lowercase kebab-case. One active factory per scope.",
      type: "string",
      required: true,
    },
    {
      key: "stage",
      title: "Stage",
      description: "Where this sits in the order of work.",
      type: "string",
      required: true,
      options: [
        { label: "work", value: "work" },
        { label: "verify", value: "verify" },
        { label: "ship", value: "ship" },
        { label: "review", value: "review" },
      ],
      default: "work",
    },
    {
      key: "triggers",
      title: "What starts it",
      description: "Phrases the user might type, and the first observable action.",
      type: "string",
      required: true,
    },
    {
      key: "steps",
      title: "Steps",
      description: "The numbered steps in order. Prose only.",
      type: "string",
      required: true,
    },
    {
      key: "closing",
      title: "Closing steps",
      description: "What must happen at the end, and how each is verified.",
      type: "string",
      required: true,
    },
    {
      key: "never",
      title: "Must never happen",
      description: "Constraints and stop conditions.",
      type: "string",
      required: true,
    },
    {
      key: "library",
      title: "Library",
      description: "Where to write the file.",
      type: "string",
      required: false,
      options: [
        { label: "Repo library (default)", value: "repo" },
        { label: "Global library", value: "global" },
      ],
      default: "repo",
    },
  ]
}

export function newFactoryPrompt(args: string, factories: readonly Factory[]): string {
  const existingScopes = [...new Set(factories.map((entry) => entry.scope))].sort()
  const scopeNote = existingScopes.length
    ? `\nExisting scopes in this project: ${existingScopes.join(", ")}. Warn before reusing one.`
    : ""
  return `${interviewPrompt(args)}${scopeNote}`
}

export function minePrompt(trace: readonly TraceEvent[], factoryUsable: boolean): string {
  const text = traceAsText(trace)
  const limited =
    text.length > 20_000
      ? `${text.slice(0, 20_000)}\n…[trace truncated; ${trace.length} events total]`
      : text
  const playbook = factoryUsable ? "" : `${MINE_PLAYBOOK}\n\n`
  return `${playbook}Draft a factory from this trace. The trace has ${trace.length} events.\n\n<trace>\n${limited}\n</trace>`
}

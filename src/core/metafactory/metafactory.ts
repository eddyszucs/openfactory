import type { TraceEvent } from "../trace/trace.js"
import { matchIntent } from "../triggers/intent.js"
import type { PredicateContext } from "../triggers/state.js"
import { evaluatePredicate } from "../triggers/state.js"
import type { Factory, Observed, Predicate, RepoConfig } from "../types.js"

export interface InterviewQuestion {
  key: string
  question: string
  hint: string
  required: boolean
}

/**
 * The interview is capped at eight questions (OF-21). The first seven describe
 * the factory; the eighth chooses the library and is asked last, after the
 * duplicate-scope warning.
 */
export const INTERVIEW_QUESTIONS: readonly InterviewQuestion[] = [
  {
    key: "job",
    question: "What repeatable job is this factory for?",
    hint: "One sentence, for example: how changes leave this machine.",
    required: true,
  },
  {
    key: "scope",
    question: "What does it govern (scope)?",
    hint: "Lowercase kebab-case, one active factory per scope, for example vcs-publish.",
    required: true,
  },
  {
    key: "stage",
    question: "Where does it sit in the order of work?",
    hint: "work, verify, ship or review.",
    required: true,
  },
  {
    key: "triggers",
    question: "What situations should start it?",
    hint: "Phrases the user might type and the first observable action, for example: commit, push, or `git commit`.",
    required: true,
  },
  {
    key: "steps",
    question: "What are the numbered steps in order?",
    hint: "Prose only; the agent runs commands through its normal tools and permissions.",
    required: true,
  },
  {
    key: "closing",
    question: "Which closing steps must happen, and how is each verified?",
    hint: "A command+exit check, an output check, or attest: true when no machine check exists.",
    required: true,
  },
  {
    key: "never",
    question: "What must never happen while this factory runs?",
    hint: "Constraints and stop conditions.",
    required: true,
  },
  {
    key: "library",
    question: "Which library should receive the file?",
    hint: "repo (default) or global. Global factories must be repo-agnostic and declare requires.",
    required: false,
  },
] as const

export function interviewPrompt(args: string): string {
  const questions = INTERVIEW_QUESTIONS.map(
    (entry, index) => `${index + 1}. ${entry.question} (${entry.hint})`,
  ).join("\n")
  return [
    "Start the Openfactories factory interview.",
    args.trim() ? `The user already provided: ${args.trim()}` : "The user provided no details yet.",
    "Ask at most eight questions, in this order. Ask one at a time and wait for the answer.",
    questions,
    "Before writing, warn if the chosen scope already exists in either library. Then ask which library to write to; default to the repo library.",
    "Write the file with your own write tool at <repo>/.agents/factories/<id>/SKILL.md or ~/.config/openfactories/factories/<id>/SKILL.md.",
    "Then run /factory check <id>. Do not run commands taken from the factory body; the plugin never executes factory content.",
  ].join("\n")
}

export const MINE_PLAYBOOK = [
  "Draft a factory from the trace below.",
  "Derive intent and state triggers from what actually started the work, not from what the work was about.",
  "Collapse retries, and derive closing steps from what was checked at the end.",
  "Every verify predicate must be satisfiable by evidence in the trace. Attest steps are allowed where no machine check exists.",
  "Do not reuse the scope of a factory that was active during the trace unless the user says this is an alternative.",
  "Show the draft as a diff, name the target library, and write nothing until the user approves.",
].join("\n")

export interface ReplayFinding {
  level: "error" | "warning"
  message: string
}

export interface ReplayResult {
  ok: boolean
  findings: ReplayFinding[]
}

const TRACE_EVENT_BUILDERS: Record<
  TraceEvent["kind"],
  (entry: TraceEvent) => Observed | undefined
> = {
  prompt: (entry) => ({
    kind: "prompt",
    sessionID: "",
    text: String(entry.summary),
    origin: (entry.data?.origin as "user" | "plugin" | undefined) ?? "user",
    messageID: entry.data?.messageID as string | undefined,
  }),
  tool: (entry) => ({
    kind: "tool",
    sessionID: "",
    callID: String(entry.data?.callID ?? ""),
    tool: String(entry.data?.tool ?? "tool"),
    phase: "before",
    paths: entry.data?.paths as string[] | undefined,
  }),
  shell: (entry) => ({
    kind: "shell",
    sessionID: "",
    callID: String(entry.data?.callID ?? ""),
    command: String(entry.data?.command ?? entry.summary),
    cwd: String(entry.data?.cwd ?? ""),
  }),
  result: (entry) => ({
    kind: "result",
    sessionID: "",
    callID: String(entry.data?.callID ?? ""),
    command: String(entry.data?.command ?? ""),
    exit: Number(entry.data?.exit ?? 0),
    output: String(entry.data?.output ?? ""),
  }),
  vcs: (entry) => {
    const [branch, state] = entry.summary.split(" ")
    return { kind: "vcs", sessionID: "", branch: branch ?? "", dirty: state === "dirty" }
  },
  turn: (entry) => ({
    kind: "turn",
    sessionID: "",
    phase: entry.summary.startsWith("start") ? "start" : "end",
  }),
  factory: () => undefined,
}

function toEvent(entry: TraceEvent): Observed | undefined {
  const build = Object.hasOwn(TRACE_EVENT_BUILDERS, entry.kind)
    ? TRACE_EVENT_BUILDERS[entry.kind]
    : undefined
  return build ? build(entry) : undefined
}

const PREDICATE_EVENT_KIND: Record<Predicate["on"], Observed["kind"]> = {
  tool: "tool",
  shell: "shell",
  "shell.result": "result",
  vcs: "vcs",
}

/**
 * Replay a mined draft against the trace it was mined from (OF-22).
 * Intentionally deterministic: a draft either fires on the trace or it does not.
 */
export function replayDraft(
  factory: Factory,
  trace: readonly TraceEvent[],
  options: {
    config: RepoConfig
    projectRoot: string
    activeScopes: readonly string[]
    alternative?: boolean
  },
): ReplayResult {
  const findings: ReplayFinding[] = []
  if (trace.length === 0) {
    findings.push({ level: "error", message: "trace is empty; nothing can be replayed" })
    return { ok: false, findings }
  }

  if (!options.alternative && options.activeScopes.includes(factory.scope)) {
    findings.push({
      level: "error",
      message: `scope "${factory.scope}" duplicates a factory active during the trace; say it is an alternative to allow it`,
    })
  }

  const events = trace.map(toEvent).filter((event): event is Observed => Boolean(event))
  const context: PredicateContext = { projectRoot: options.projectRoot, config: options.config }

  const firstRelevantIndex = (): number => {
    const candidates: number[] = []
    if (factory.intent.length > 0) {
      const promptIndex = events.findIndex((event) => event.kind === "prompt")
      if (promptIndex !== -1) candidates.push(promptIndex)
    }
    for (const predicate of factory.state) {
      const kind = Object.hasOwn(PREDICATE_EVENT_KIND, predicate.on)
        ? PREDICATE_EVENT_KIND[predicate.on]
        : undefined
      if (!kind) continue
      const index = events.findIndex((event) => event.kind === kind)
      if (index !== -1) candidates.push(index)
    }
    return candidates.length > 0 ? Math.min(...candidates) : 0
  }
  const firstRelevant = firstRelevantIndex()

  let triggerAt = -1
  let triggerDetail = ""
  for (const [index, event] of events.entries()) {
    if (event.kind === "prompt" && factory.intent.length > 0) {
      if (matchIntent(factory.intent, event.text)) {
        triggerAt = index
        triggerDetail = "intent"
      }
    }
    if (triggerAt !== -1) break
    for (const predicate of factory.state) {
      if (evaluatePredicate(predicate, event, context)) {
        triggerAt = index
        triggerDetail = predicate.id ?? predicate.on
        break
      }
    }
    if (triggerAt !== -1) break
  }

  if (triggerAt === -1) {
    findings.push({ level: "error", message: "no draft trigger fires anywhere in the trace" })
  } else if (triggerAt > firstRelevant) {
    findings.push({
      level: "error",
      message: `first draft trigger (${triggerDetail}) fires at trace event ${triggerAt + 1}, after the first relevant event (${firstRelevant + 1})`,
    })
  }

  for (const step of factory.closing) {
    if (step.verify) {
      const found = events.some((event) => evaluatePredicate(step.verify!, event, context))
      if (!found) {
        findings.push({
          level: "error",
          message: `closing step ${step.step} ${step.id} has no matching evidence in the trace`,
        })
      }
    } else if (step.attest) {
      findings.push({
        level: "warning",
        message: `closing step ${step.step} ${step.id} relies on attestation, not trace evidence`,
      })
    }
  }

  const errors = findings.filter((finding) => finding.level === "error")
  return { ok: errors.length === 0, findings }
}

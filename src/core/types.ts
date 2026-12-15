/**
 * Openfactories core types.
 *
 * This module is harness-neutral. It imports nothing from OpenCode, or from any
 * other harness. Adapters translate host events into the `Observed` shape below.
 */

export type Stage = "work" | "verify" | "ship" | "review"

export const STAGES: readonly Stage[] = ["work", "verify", "ship", "review"]

export const OBSERVED_KINDS = ["prompt", "tool", "shell", "result", "vcs", "turn", "factory"] as const
export type ObservedKind = (typeof OBSERVED_KINDS)[number]

export const PREDICATE_KINDS = ["tool", "shell", "shell.result", "vcs"] as const
export type PredicateKind = (typeof PREDICATE_KINDS)[number]

/**
 * Model-facing tools implemented by the core. Every harness that exposes
 * factory tools must derive its route/tool allow-lists from this list.
 */
export const FACTORY_TOOLS = ["factory_step", "factory_show", "factory_brief"] as const
export type FactoryTool = (typeof FACTORY_TOOLS)[number]

export type FactoryLayer = "builtin" | "global" | "repo"

export type TriggerMode = "explicit" | "intent" | "state"

export type LintLevel = "error" | "warning"

export interface LintFinding {
  level: LintLevel
  rule: string
  message: string
}

export interface PathSpec {
  include?: string[]
  exclude?: string[]
}

export interface VcsCondition {
  dirty?: boolean
  branch?: string
}

/**
 * A predicate over observed events. Shared by state triggers, engage rules and
 * closing-step verification.
 */
export interface Predicate {
  /** Stable id used in evidence and in `/factory why`. */
  id?: string
  on: PredicateKind
  /** Tool names for `on: tool`. */
  tools?: string[]
  /** Path globs for `on: tool`. Defaults to the repo config's `source` block. */
  path?: PathSpec
  /** Command regex for `on: shell` and `on: shell.result`. */
  command?: string
  /** Working-directory glob for `on: shell`. */
  cwd?: string
  /** Exit status for `on: shell.result`. */
  exit?: number
  /** Output regex for `on: shell.result`. */
  output?: string
  /** Inverts a `shell.result` or `vcs` match. */
  negate?: boolean
  /** Additional conditions that must also hold. */
  require?: Requirement[]
  /** `on: vcs` conditions. */
  dirty?: boolean
  branch?: string
  /** How often the predicate may fire. Default `session`. */
  once?: "session" | "turn" | "always"
}

export interface Requirement {
  vcs?: VcsCondition
}

export interface ClosingStep {
  step: number
  id: string
  verify?: Predicate
  attest?: boolean
  /** Text of the step, from the body, when available. */
  text?: string
}

export interface IntentRule {
  phrases?: string[]
  regex?: string
  /** Regex patterns that suppress the whole rule when they match. */
  exclude?: string[]
  /** Plain phrases that suppress the whole rule when they appear. */
  suppress?: string[]
  match?: "any" | "all"
  /** Set to false to disable the built-in negation window for this rule. */
  negationWindow?: boolean
}

export interface FactoryBudget {
  maxTokens?: number
}

export interface FactoryFrontmatter {
  name?: string
  description?: string
  metadata?: Record<string, unknown>
  [key: string]: unknown
}

export interface StepInfo {
  number: number
  text: string
  section: "steps" | "closing"
}

export interface FactorySource {
  /** Absolute path to SKILL.md. */
  path: string
  /** Absolute directory containing SKILL.md. */
  directory: string
}

export interface Factory {
  id: string
  layer: FactoryLayer
  source: FactorySource
  name: string
  description: string
  body: string
  /** Complete file contents, used when an explicit load has to be shown. */
  fileText: string
  hash: string
  /** Full 64-hex SHA-256 of fileText, used for trust when present. */
  fullHash: string
  autoinvoke: boolean
  scope: string
  stage: Stage
  intent: IntentRule[]
  state: Predicate[]
  engage: Predicate[]
  closing: ClosingStep[]
  requires: string[]
  budget: FactoryBudget
  steps: StepInfo[]
  lint: LintFinding[]
  /** True when no error-level lint finding exists. */
  valid: boolean
  trusted: boolean
  usable: boolean
  unusableReason?: string
  /** Set when a repo factory replaces a global factory with the same id. */
  collisionWith?: FactoryLayer
  /** True when the repo config disables this global factory. */
  disabled?: boolean
}

/**
 * The snapshot of a factory that a run keeps for its lifetime. It is the full
 * `Factory` shape so a new field cannot be dropped by a hand-written list.
 */
export type RunFactory = Factory

export interface Evidence {
  rule: string
  detail: string
  at: number
  mode: TriggerMode
}

export interface StepState {
  status: "open" | "done" | "attested" | "skipped" | "blocked"
  evidenceKind?: "observed" | "attested" | "skipped"
  evidence?: string
  at?: number
  reason?: string
}

export interface Run {
  factory: RunFactory
  mode: TriggerMode
  evidence: Evidence
  state: "pending" | "active" | "paused" | "closed"
  engaged: boolean
  engagedBy?: string
  steps: Record<string, StepState>
  injections: number
  reminders: number
  outcome?: "complete" | "incomplete" | "abandoned" | "superseded" | "interrupted"
  activatedAt: number
  /** Injection count through which the full body is shown. */
  fullUntil: number
  /** Step number at the last full-body injection, used to detect step changes. */
  lastFullStep?: number
  /** Set by OFF/RESUME to restore the previous state. */
  pausedFrom?: "pending" | "active"
  /** Set when the harness was restarted while the run was live. */
  interrupted?: boolean
}

export interface Candidate {
  id: string
  scope: string
  mode: TriggerMode
  rule: string
  evidence: string
  at: number
}

/** An intent rule that would have matched but was suppressed. */
export interface IntentSuppression {
  factoryID: string
  rule: string
  reason: "negation" | "suppress" | "exclude"
  detail: string
  at: number
}

export interface SessionLedger {
  /** Persisted ledger schema version. Missing means a legacy pre-version ledger. */
  version?: number
  sessionID: string
  /**
   * Host-supplied epoch of the logical session (string or finite number).
   * Missing on legacy ledgers; adopted from the host on restore when present.
   */
  epoch?: string | number
  /** Activation order of runs, by factory id. */
  order: string[]
  runs: Record<string, Run>
  candidates: Candidate[]
  /** Prompt-admission keys already processed, for OF-9. */
  promptKeys: string[]
  /** Recent intent matches suppressed by negation, a suppress list or exclude. */
  intentSuppressions?: IntentSuppression[]
  /** Digest-window reset requested by compaction (OF-13). */
  compactionPending?: boolean
  /** Predicate ids consumed under `once: session`, per factory. */
  onceConsumed?: Record<string, string[]>
  /** The last turn-end check, used to collapse duplicate host signals. */
  lastTurnEndAt?: number
  /** Set when the harness reported the turn was interrupted. */
  lastInterrupted?: boolean
  /** Turn counter for `once: turn` predicates. */
  turn?: number
  /** The most recent rendered injection, for `/factory status` observability. */
  lastInjection?: {
    tokens: number
    modes: { id: string; mode: "full" | "digest" }[]
    degraded: string[]
    at: number
  }
}

export interface RuntimeConfig {
  /** Per-call injection cap in estimated tokens. */
  maxBlockTokens?: number
  /** Reminder limit per run. */
  maxReminders?: number
  /** Trace ring-buffer size. */
  maxTraceEvents?: number
  /** Prompts used by the `/factory check` intent dry run. */
  samplePrompts?: string[]
}

export interface RepoConfig {
  source?: PathSpec
  commands?: Record<string, string>
  disable?: string[]
  runtime?: RuntimeConfig
  [key: string]: unknown
}

/** Repository-relative, forward-slashed path. */
export type RelPath = string

export type Observed =
  | {
      kind: "prompt"
      sessionID: string
      messageID?: string
      text: string
      origin: "user" | "plugin"
    }
  | {
      kind: "tool"
      sessionID: string
      callID: string
      tool: string
      phase: "before" | "after"
      status?: "completed" | "error"
      paths?: RelPath[]
      input?: unknown
      output?: string
      metadata?: unknown
    }
  | {
      kind: "shell"
      sessionID: string
      callID: string
      command: string
      cwd: string
    }
  | {
      kind: "result"
      sessionID: string
      callID: string
      command: string
      exit: number
      output: string
    }
  | {
      kind: "vcs"
      sessionID: string
      dirty: boolean
      branch: string
    }
  | {
      kind: "turn"
      sessionID: string
      phase: "start" | "end"
      outcome?: string
    }
  | {
      kind: "factory"
      sessionID: string
      factoryID: string
      action: string
      detail?: string
    }

export interface VcsState {
  dirty: boolean
  branch: string
}

/**
 * The only surface the core has onto a harness. Adapters own every host call.
 */
export interface CoreHost {
  project: {
    id?: string
    /** Canonical project root, used as the trust key. */
    canonical: string
    /** Directory the plugin was loaded for. */
    directory: string
  }
  home: string
  /** Shipped factory library, inside the package. */
  builtinFactoriesDir?: string
  now(): number
  log(level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown): void
  storage: {
    get(key: string): Promise<unknown | undefined>
    set(key: string, value: unknown): Promise<void>
    remove(key: string): Promise<void>
    /**
     * `next` is the last key of this page; pass it back as `after`. `undefined`
     * means the end. Entries are sorted lexicographically and `after` is
     * exclusive: only keys strictly greater than `after` are returned.
     */
    scan?(options: { prefix: string; limit?: number; after?: string }): Promise<{
      entries: { key: string; value: unknown }[]
      next?: string
    }>
  }
  /** Sample VCS state. Called on tool and shell events, never polled. */
  vcsStatus?(): Promise<VcsState | undefined>
  /**
   * Tool names that modify source files and therefore need path classification
   * even when a predicate has no explicit `path`. Defaults to the built-in set
   * exported by `triggers/state.ts`.
   */
  sourceTools?: ReadonlySet<string>
  /**
   * Optional epoch identifying the logical session behind a reused session id
   * (for example a thread incarnation or reuse counter). When the host supplies
   * a different epoch than the stored ledger, the core starts a fresh ledger;
   * when unchanged or absent, resume behavior is preserved. Errors are treated
   * as undefined. Host adapters that reuse session ids should implement this.
   */
  sessionEpoch?(sessionID: string): Promise<string | number | undefined>
  /** True for a subagent/child session. Child sessions are never injected. */
  isChildSession?(sessionID: string): Promise<boolean | undefined>
  /** The parent of a child session, used to mirror delegated evidence. */
  parentSessionID?(sessionID: string): Promise<string | undefined>
  /** True when a form or permission request is pending for the session. */
  hasPendingInput?(sessionID: string): Promise<boolean>
  /** Submit a normal user prompt. Used by commands and reminders. */
  submitPrompt?(sessionID: string, text: string, delivery: "steer" | "queue"): Promise<void>
  /** Put command output into the session without starting a model turn. */
  info?(sessionID: string, text: string): Promise<void>
  /** Called after the registry changes, so an adapter can replay skill registration. */
  registryChanged?(): Promise<void>
  /** The effort made when the plugin wants a structured answer. Optional. */
  form?: {
    create(
      sessionID: string,
      title: string,
      fields: FormField[],
    ): Promise<{ id: string }>
    onReply(
      sessionID: string,
      handler: (formID: string, answer: Record<string, unknown>) => Promise<void>,
    ): () => void
  }
  debug?: boolean
}

export interface FormField {
  key: string
  title?: string
  description?: string
  type: "string" | "number" | "integer" | "boolean" | "multiselect"
  required?: boolean
  options?: { label: string; value: string }[]
  default?: string | string[] | boolean | number
}

export interface CoreOptions {
  /** Per-call injection cap in estimated tokens. Default 4000. */
  maxBlockTokens?: number
  /** Reminder limit per run. Default 2. */
  maxReminders?: number
  /** Time in ms before an unengaged run closes as abandoned at turn end. Default 1_800_000. */
  unengagedTimeoutMs?: number
  /** Trace ring-buffer size. Default 2000. */
  maxTraceEvents?: number
  /** Turn dry-run matching in `/factory check` with these prompts. */
  samplePrompts?: string[]
  /** Skill ids already present in the host, for collision lint (R-10). */
  knownSkillIDs?: string[]
  /** Harness name used in user-facing text. Default `"opencode"`. */
  harnessName?: string
  debug?: boolean
}

export interface ContextInjection {
  text: string
  activeFactoryIDs: string[]
}

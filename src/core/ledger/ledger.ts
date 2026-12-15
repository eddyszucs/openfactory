import { contentHash, fullContentHash } from "../hash.js"
import { redact } from "../redact.js"
import type {
  Candidate,
  ClosingStep,
  Evidence,
  Factory,
  IntentSuppression,
  PathSpec,
  Predicate,
  Requirement,
  Run,
  RunFactory,
  SessionLedger,
  Stage,
  StepInfo,
  StepState,
  TriggerMode,
} from "../types.js"
import { STAGES } from "../types.js"

/** Ledger notes are prose, not shell output; keep them readable while masking secrets. */
const LEDGER_REDACT_MAX = 4_000

function redactLedgerText(value: string): string {
  return redact(value, { maxOutput: LEDGER_REDACT_MAX })
}

function redactEvidence<T extends Evidence>(evidence: T): T {
  return { ...evidence, detail: redactLedgerText(evidence.detail) }
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

function safeKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record).filter((key) => !DANGEROUS_KEYS.has(key))
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function validEpoch(value: unknown): string | number | undefined {
  if (typeof value === "string") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  return undefined
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string")
}

function isTriggerMode(value: unknown): value is TriggerMode {
  return value === "explicit" || value === "intent" || value === "state"
}

function isRunState(value: unknown): value is Run["state"] {
  return value === "pending" || value === "active" || value === "paused" || value === "closed"
}

function isOutcome(value: unknown): value is NonNullable<Run["outcome"]> {
  return (
    value === "complete" ||
    value === "incomplete" ||
    value === "abandoned" ||
    value === "superseded" ||
    value === "interrupted"
  )
}

function normalizePathSpec(value: unknown): PathSpec | undefined {
  if (!isRecord(value)) return undefined
  const spec: PathSpec = {}
  const include = own(value, "include")
  if (Array.isArray(include)) spec.include = stringArray(include)
  const exclude = own(value, "exclude")
  if (Array.isArray(exclude)) spec.exclude = stringArray(exclude)
  return spec
}

function normalizeRequirement(value: unknown): Requirement | undefined {
  if (!isRecord(value)) return undefined
  const vcsValue = own(value, "vcs")
  if (!isRecord(vcsValue)) return {}
  const vcs: { dirty?: boolean; branch?: string } = {}
  const dirty = own(vcsValue, "dirty")
  if (typeof dirty === "boolean") vcs.dirty = dirty
  const branch = own(vcsValue, "branch")
  if (typeof branch === "string") vcs.branch = branch
  return { vcs }
}

function normalizePredicate(value: unknown): Predicate | undefined {
  if (!isRecord(value)) return undefined
  const on = own(value, "on")
  if (on !== "tool" && on !== "shell" && on !== "shell.result" && on !== "vcs") return undefined
  const predicate: Predicate = { on }
  const id = own(value, "id")
  if (typeof id === "string") predicate.id = id
  const tools = own(value, "tools")
  if (Array.isArray(tools)) predicate.tools = stringArray(tools)
  const pathValue = own(value, "path")
  if (isRecord(pathValue)) {
    const path = normalizePathSpec(pathValue)
    if (path) predicate.path = path
  }
  const command = own(value, "command")
  if (typeof command === "string") predicate.command = command
  const cwd = own(value, "cwd")
  if (typeof cwd === "string") predicate.cwd = cwd
  const exit = own(value, "exit")
  if (typeof exit === "number" && Number.isFinite(exit)) predicate.exit = exit
  const output = own(value, "output")
  if (typeof output === "string") predicate.output = output
  const negate = own(value, "negate")
  if (typeof negate === "boolean") predicate.negate = negate
  const requireValue = own(value, "require")
  if (Array.isArray(requireValue)) {
    const requirements: Requirement[] = []
    for (const entry of requireValue) {
      const requirement = normalizeRequirement(entry)
      if (requirement) requirements.push(requirement)
    }
    predicate.require = requirements
  }
  const dirty = own(value, "dirty")
  if (typeof dirty === "boolean") predicate.dirty = dirty
  const branch = own(value, "branch")
  if (typeof branch === "string") predicate.branch = branch
  const once = own(value, "once")
  if (once === "session" || once === "turn" || once === "always") predicate.once = once
  return predicate
}

function normalizeStepInfo(value: unknown): StepInfo | undefined {
  if (!isRecord(value)) return undefined
  const number = own(value, "number")
  const text = own(value, "text")
  if (typeof number !== "number" || !Number.isFinite(number) || typeof text !== "string")
    return undefined
  const section = own(value, "section") === "closing" ? "closing" : "steps"
  return { number, text, section }
}

function normalizeClosingStep(value: unknown): ClosingStep | undefined {
  if (!isRecord(value)) return undefined
  const step = own(value, "step")
  const id = own(value, "id")
  if (typeof step !== "number" || !Number.isFinite(step) || typeof id !== "string") return undefined
  const closing: ClosingStep = { step, id }
  const verify = own(value, "verify")
  if (isRecord(verify)) {
    const predicate = normalizePredicate(verify)
    if (predicate) closing.verify = predicate
  }
  const attest = own(value, "attest")
  if (typeof attest === "boolean") closing.attest = attest
  const text = own(value, "text")
  if (typeof text === "string") closing.text = text
  return closing
}

function normalizeStepState(value: unknown): StepState | undefined {
  if (!isRecord(value)) return undefined
  const status = own(value, "status")
  if (
    status !== "open" &&
    status !== "done" &&
    status !== "attested" &&
    status !== "skipped" &&
    status !== "blocked"
  ) {
    return undefined
  }
  const state: StepState = { status }
  const evidenceKind = own(value, "evidenceKind")
  if (evidenceKind === "observed" || evidenceKind === "attested" || evidenceKind === "skipped") {
    state.evidenceKind = evidenceKind
  }
  const evidence = own(value, "evidence")
  if (typeof evidence === "string") state.evidence = evidence
  const at = own(value, "at")
  if (typeof at === "number" && Number.isFinite(at)) state.at = at
  const reason = own(value, "reason")
  if (typeof reason === "string") state.reason = reason
  return state
}

function normalizeSteps(value: unknown): Record<string, StepState> {
  const steps: Record<string, StepState> = {}
  if (!isRecord(value)) return steps
  for (const key of safeKeys(value)) {
    const state = normalizeStepState(own(value, key))
    if (state) steps[key] = state
  }
  return steps
}

function normalizeRunFactory(value: unknown): RunFactory | undefined {
  if (!isRecord(value)) return undefined
  const id = own(value, "id")
  const body = own(value, "body")
  const scope = own(value, "scope")
  const stage = own(value, "stage")
  const hash = own(value, "hash")
  const fullHash = own(value, "fullHash")
  const fileText = own(value, "fileText")
  if (
    typeof id !== "string" ||
    typeof body !== "string" ||
    typeof scope !== "string" ||
    typeof stage !== "string" ||
    typeof hash !== "string"
  ) {
    return undefined
  }
  const layerValue = own(value, "layer")
  const layer: RunFactory["layer"] =
    layerValue === "builtin" || layerValue === "global" || layerValue === "repo"
      ? layerValue
      : "global"
  const name = own(value, "name")
  const description = own(value, "description")
  const steps: StepInfo[] = []
  const stepsValue = own(value, "steps")
  if (Array.isArray(stepsValue)) {
    for (const entry of stepsValue) {
      const step = normalizeStepInfo(entry)
      if (step) steps.push(step)
    }
  }
  const closing: ClosingStep[] = []
  const closingValue = own(value, "closing")
  if (Array.isArray(closingValue)) {
    for (const entry of closingValue) {
      const step = normalizeClosingStep(entry)
      if (step) closing.push(step)
    }
  }
  const engage: Predicate[] = []
  const engageValue = own(value, "engage")
  if (Array.isArray(engageValue)) {
    for (const entry of engageValue) {
      const predicate = normalizePredicate(entry)
      if (predicate) engage.push(predicate)
    }
  }
  const state: Predicate[] = []
  const stateValue = own(value, "state")
  if (Array.isArray(stateValue)) {
    for (const entry of stateValue) {
      const predicate = normalizePredicate(entry)
      if (predicate) state.push(predicate)
    }
  }
  const normalized: Record<string, unknown> = {}
  for (const key of safeKeys(value)) {
    const entry = own(value, key)
    if (entry !== undefined) normalized[key] = entry
  }
  normalized.id = id
  normalized.layer = layer
  normalized.name = typeof name === "string" ? name : ""
  normalized.description = typeof description === "string" ? description : ""
  normalized.body = body
  normalized.hash = hash
  normalized.fullHash =
    typeof fullHash === "string" && fullHash !== ""
      ? fullHash
      : typeof fileText === "string"
        ? fullContentHash(fileText)
        : hash
  normalized.scope = scope
  normalized.stage = stage as Stage
  normalized.steps = steps
  normalized.closing = closing
  normalized.engage = engage
  normalized.state = state
  return normalized as unknown as RunFactory
}

function normalizeEvidence(value: unknown, fallbackMode: TriggerMode): Evidence {
  const record = isRecord(value) ? value : {}
  const rule = own(record, "rule")
  const detail = own(record, "detail")
  const mode = own(record, "mode")
  return {
    rule: typeof rule === "string" ? rule : "",
    detail: typeof detail === "string" ? detail : "",
    at: finiteNumber(own(record, "at"), 0),
    mode: isTriggerMode(mode) ? mode : fallbackMode,
  }
}

function normalizeRun(value: unknown): Run | undefined {
  if (!isRecord(value)) return undefined
  const factory = normalizeRunFactory(own(value, "factory"))
  if (!factory) return undefined
  const mode = own(value, "mode")
  if (!isTriggerMode(mode)) return undefined
  const state = own(value, "state")
  if (!isRunState(state)) return undefined
  const run: Run = {
    factory,
    mode,
    evidence: normalizeEvidence(own(value, "evidence"), mode),
    state,
    engaged: own(value, "engaged") === true,
    steps: normalizeSteps(own(value, "steps")),
    injections: finiteNumber(own(value, "injections"), 0),
    reminders: finiteNumber(own(value, "reminders"), 0),
    activatedAt: finiteNumber(own(value, "activatedAt"), 0),
    fullUntil: finiteNumber(own(value, "fullUntil"), 0),
  }
  const engagedBy = own(value, "engagedBy")
  if (typeof engagedBy === "string") run.engagedBy = engagedBy
  const outcome = own(value, "outcome")
  if (isOutcome(outcome)) run.outcome = outcome
  const lastFullStep = own(value, "lastFullStep")
  if (typeof lastFullStep === "number" && Number.isFinite(lastFullStep))
    run.lastFullStep = lastFullStep
  const pausedFrom = own(value, "pausedFrom")
  if (pausedFrom === "pending" || pausedFrom === "active") run.pausedFrom = pausedFrom
  const interrupted = own(value, "interrupted")
  if (typeof interrupted === "boolean") run.interrupted = interrupted
  return run
}

function normalizeCandidate(value: unknown): Candidate | undefined {
  if (!isRecord(value)) return undefined
  const id = own(value, "id")
  const scope = own(value, "scope")
  const mode = own(value, "mode")
  const rule = own(value, "rule")
  const evidence = own(value, "evidence")
  const at = own(value, "at")
  if (
    typeof id !== "string" ||
    typeof scope !== "string" ||
    !isTriggerMode(mode) ||
    typeof rule !== "string" ||
    typeof evidence !== "string" ||
    typeof at !== "number" ||
    !Number.isFinite(at)
  ) {
    return undefined
  }
  return { id, scope, mode, rule, evidence, at }
}

function normalizeIntentSuppression(value: unknown): IntentSuppression | undefined {
  if (!isRecord(value)) return undefined
  const factoryID = own(value, "factoryID")
  const rule = own(value, "rule")
  const reason = own(value, "reason")
  const detail = own(value, "detail")
  const at = own(value, "at")
  if (
    typeof factoryID !== "string" ||
    typeof rule !== "string" ||
    (reason !== "negation" && reason !== "suppress" && reason !== "exclude") ||
    typeof detail !== "string" ||
    typeof at !== "number" ||
    !Number.isFinite(at)
  ) {
    return undefined
  }
  return { factoryID, rule, reason, detail, at }
}

function normalizeOnceConsumed(value: unknown): Record<string, string[]> | undefined {
  if (!isRecord(value)) return undefined
  const consumed: Record<string, string[]> = {}
  for (const key of safeKeys(value)) {
    const list = own(value, key)
    if (Array.isArray(list)) consumed[key] = stringArray(list)
  }
  return consumed
}

function normalizeLastInjection(
  value: unknown,
): NonNullable<SessionLedger["lastInjection"]> | undefined {
  if (!isRecord(value)) return undefined
  const tokens = own(value, "tokens")
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return undefined
  const modes: NonNullable<SessionLedger["lastInjection"]>["modes"] = []
  const modesValue = own(value, "modes")
  if (Array.isArray(modesValue)) {
    for (const entry of modesValue) {
      if (!isRecord(entry)) continue
      const id = own(entry, "id")
      const mode = own(entry, "mode")
      if (typeof id === "string" && (mode === "full" || mode === "digest")) modes.push({ id, mode })
    }
  }
  return {
    tokens,
    modes,
    degraded: stringArray(own(value, "degraded")),
    at: finiteNumber(own(value, "at"), 0),
  }
}

/**
 * Validate and normalize a persisted ledger. Returns undefined when the value is
 * not a ledger for the expected session or uses an unsupported schema version.
 * Individual malformed runs are dropped rather than aborting the whole restore.
 */
export function migrateLedger(
  value: unknown,
  expectedSessionID?: string,
): SessionLedger | undefined {
  if (!isRecord(value)) return undefined
  const version = own(value, "version")
  if (version !== undefined && version !== 0 && version !== 1) return undefined
  const sessionID = own(value, "sessionID")
  if (typeof sessionID !== "string") return undefined
  if (expectedSessionID !== undefined && sessionID !== expectedSessionID) return undefined

  const runs: Record<string, Run> = {}
  const runsValue = own(value, "runs")
  if (isRecord(runsValue)) {
    for (const key of safeKeys(runsValue)) {
      const run = normalizeRun(own(runsValue, key))
      if (run) runs[key] = run
    }
  }
  const candidates: Candidate[] = []
  const candidatesValue = own(value, "candidates")
  if (Array.isArray(candidatesValue)) {
    for (const entry of candidatesValue) {
      const candidate = normalizeCandidate(entry)
      if (candidate) candidates.push(candidate)
    }
  }
  const ledger: SessionLedger = {
    version: 1,
    sessionID,
    order: stringArray(own(value, "order")),
    runs,
    candidates,
    promptKeys: stringArray(own(value, "promptKeys")),
  }
  const epoch = validEpoch(own(value, "epoch"))
  if (epoch !== undefined) ledger.epoch = epoch
  const suppressionsValue = own(value, "intentSuppressions")
  if (Array.isArray(suppressionsValue)) {
    const suppressions: IntentSuppression[] = []
    for (const entry of suppressionsValue) {
      const suppression = normalizeIntentSuppression(entry)
      if (suppression) suppressions.push(suppression)
    }
    ledger.intentSuppressions = suppressions
  }
  const compactionPending = own(value, "compactionPending")
  if (typeof compactionPending === "boolean") ledger.compactionPending = compactionPending
  const onceConsumed = normalizeOnceConsumed(own(value, "onceConsumed"))
  if (onceConsumed !== undefined) ledger.onceConsumed = onceConsumed
  const lastTurnEndAt = own(value, "lastTurnEndAt")
  if (typeof lastTurnEndAt === "number" && Number.isFinite(lastTurnEndAt)) {
    ledger.lastTurnEndAt = lastTurnEndAt
  }
  const lastInterrupted = own(value, "lastInterrupted")
  if (typeof lastInterrupted === "boolean") ledger.lastInterrupted = lastInterrupted
  const turn = own(value, "turn")
  if (typeof turn === "number" && Number.isFinite(turn)) ledger.turn = turn
  const lastInjection = normalizeLastInjection(own(value, "lastInjection"))
  if (lastInjection) ledger.lastInjection = lastInjection
  return ledger
}

export function createLedger(sessionID: string, epoch?: string | number): SessionLedger {
  const ledger: SessionLedger = {
    version: 1,
    sessionID,
    order: [],
    runs: {},
    candidates: [],
    promptKeys: [],
  }
  const clean = validEpoch(epoch)
  if (clean !== undefined) ledger.epoch = clean
  return ledger
}

export function runFactory(factory: Factory): RunFactory {
  return {
    ...factory,
    source: { ...factory.source },
    intent: factory.intent.map((rule) => ({ ...rule })),
    steps: factory.steps.map((step) => ({ ...step })),
    closing: factory.closing.map((step) => ({ ...step })),
    engage: factory.engage.map((predicate) => ({ ...predicate })),
    state: factory.state.map((predicate) => ({ ...predicate })),
    requires: [...factory.requires],
    budget: { ...factory.budget },
    lint: factory.lint.map((finding) => ({ ...finding })),
  }
}

export function stageRank(stage: Stage): number {
  const index = STAGES.indexOf(stage)
  return index === -1 ? STAGES.length : index
}

/**
 * Injection order is stage, then activation time, then id. It is computed from
 * the ledger, so it is stable across model calls (OF-33).
 */
export function orderedRuns(ledger: SessionLedger): Run[] {
  return Object.values(ledger.runs).sort((left, right) => {
    const stage = stageRank(left.factory.stage) - stageRank(right.factory.stage)
    if (stage !== 0) return stage
    if (left.activatedAt !== right.activatedAt) return left.activatedAt - right.activatedAt
    return left.factory.id.localeCompare(right.factory.id)
  })
}

export function activeRuns(ledger: SessionLedger): Run[] {
  return orderedRuns(ledger).filter((run) => run.state === "active" || run.state === "pending")
}

export function injectedRuns(ledger: SessionLedger): Run[] {
  return orderedRuns(ledger).filter((run) => run.state !== "closed" && run.state !== "paused")
}

export function engagedRuns(ledger: SessionLedger): Run[] {
  return orderedRuns(ledger).filter((run) => run.state !== "closed" && run.engaged)
}

export function scopeHolder(
  ledger: SessionLedger,
  scope: string,
  ignore?: string,
): Run | undefined {
  return Object.values(ledger.runs).find(
    (run) => run.factory.scope === scope && run.state !== "closed" && run.factory.id !== ignore,
  )
}

export function closedRun(ledger: SessionLedger, id: string): Run | undefined {
  const run = ledger.runs[id]
  return run?.state === "closed" ? run : undefined
}

export function allStepNumbers(factory: RunFactory): number[] {
  const numbers = new Set<number>()
  for (const step of factory.steps) numbers.add(step.number)
  for (const step of factory.closing) numbers.add(step.step)
  return [...numbers].sort((left, right) => left - right)
}

export function nextStep(run: Run): StepInfo | undefined {
  const factory = run.factory
  const closing = factory.closing.map<StepInfo>((step) => ({
    number: step.step,
    text: step.text ?? step.id,
    section: "closing",
  }))
  const ordered: StepInfo[] = [...factory.steps, ...closing].sort(
    (left, right) => left.number - right.number,
  )
  return ordered.find((step) => {
    const closingStep = factory.closing.find((entry) => entry.step === step.number)
    if (closingStep) return !closingStepSatisfied(run, closingStep)
    const state = run.steps[String(step.number)]
    return !state || !["done", "attested", "skipped"].includes(state.status)
  })
}

export function currentStepNumber(run: Run): number {
  return nextStep(run)?.number ?? 0
}

export function totalStepCount(run: Run): number {
  return allStepNumbers(run.factory).length
}

export function isClosingStep(run: Run, step: number): boolean {
  return run.factory.closing.some((entry) => entry.step === step)
}

export interface ActivateInput {
  factory: Factory
  mode: TriggerMode
  evidence: Evidence
  engaged: boolean
  engagedBy?: string
  at: number
  /** Close a same-scope run as superseded first. Only explicit loads do this. */
  supersede?: boolean
}

export interface ActivateResult {
  run?: Run
  superseded?: Run
  candidate?: Candidate
  reason?: "candidate-scope" | "closed-candidate"
}

export function activateRun(ledger: SessionLedger, input: ActivateInput): ActivateResult {
  const evidence = redactEvidence(input.evidence)
  const engagedBy = input.engagedBy === undefined ? undefined : redactLedgerText(input.engagedBy)
  const existing = ledger.runs[input.factory.id]
  if (existing && existing.state === "closed") {
    const candidate: Candidate = {
      id: input.factory.id,
      scope: input.factory.scope,
      mode: input.mode,
      rule: evidence.rule,
      evidence: evidence.detail,
      at: input.at,
    }
    if (input.mode !== "explicit") {
      addCandidate(ledger, candidate)
      return { candidate, reason: "closed-candidate" }
    }
    delete ledger.runs[input.factory.id]
    ledger.order = ledger.order.filter((id) => id !== input.factory.id)
  }

  const holder = scopeHolder(ledger, input.factory.scope, input.factory.id)
  if (holder) {
    if (!input.supersede) {
      const candidate: Candidate = {
        id: input.factory.id,
        scope: input.factory.scope,
        mode: input.mode,
        rule: evidence.rule,
        evidence: `${evidence.detail}; scope already held by ${holder.factory.id}`,
        at: input.at,
      }
      addCandidate(ledger, candidate)
      return { candidate, reason: "candidate-scope" }
    }
    holder.state = "closed"
    holder.outcome = "superseded"
    holder.engaged = false
  }

  const existingActive = ledger.runs[input.factory.id]
  if (existingActive && existingActive.state !== "closed") {
    existingActive.mode = input.mode
    existingActive.evidence = evidence
    existingActive.state = "active"
    existingActive.engaged ||= input.engaged
    existingActive.engagedBy ??= engagedBy
    if (input.mode === "explicit") {
      existingActive.engaged = true
      existingActive.engagedBy = engagedBy ?? "explicit load"
      existingActive.fullUntil = existingActive.injections + 3
    }
    return { run: existingActive }
  }

  const numbers = new Set<number>([
    ...input.factory.steps.map((step) => step.number),
    ...input.factory.closing.map((step) => step.step),
  ])
  const steps: Run["steps"] = {}
  for (const number of [...numbers].sort((left, right) => left - right)) {
    steps[String(number)] = { status: "open" }
  }

  const run: Run = {
    factory: runFactory(input.factory),
    mode: input.mode,
    evidence,
    state: "pending",
    engaged: input.engaged,
    steps,
    injections: 0,
    reminders: 0,
    activatedAt: input.at,
    fullUntil: 3,
  }
  if (engagedBy) run.engagedBy = engagedBy
  ledger.runs[run.factory.id] = run
  ledger.order.push(run.factory.id)
  return { run, superseded: holder }
}

export function addCandidate(ledger: SessionLedger, candidate: Candidate): void {
  const clean: Candidate = { ...candidate, evidence: redactLedgerText(candidate.evidence) }
  const duplicate = ledger.candidates.some(
    (entry) =>
      entry.id === clean.id &&
      entry.scope === clean.scope &&
      entry.rule === clean.rule &&
      entry.evidence === clean.evidence,
  )
  if (duplicate) return
  ledger.candidates.push(clean)
  if (ledger.candidates.length > 50) ledger.candidates.splice(0, ledger.candidates.length - 50)
}

export function rememberIntentSuppression(
  ledger: SessionLedger,
  suppression: IntentSuppression,
): void {
  const clean: IntentSuppression = { ...suppression, detail: redactLedgerText(suppression.detail) }
  ledger.intentSuppressions ??= []
  const duplicate = ledger.intentSuppressions.some(
    (entry) =>
      entry.factoryID === clean.factoryID &&
      entry.rule === clean.rule &&
      entry.reason === clean.reason &&
      entry.detail === clean.detail,
  )
  if (duplicate) return
  ledger.intentSuppressions.push(clean)
  if (ledger.intentSuppressions.length > 40) {
    ledger.intentSuppressions.splice(0, ledger.intentSuppressions.length - 40)
  }
}

export function markEngaged(run: Run, by: string): void {
  run.engaged = true
  run.engagedBy = redactLedgerText(by)
}

export function markInjected(run: Run): void {
  run.state = "active"
  run.injections += 1
}

export function resetFullWindow(run: Run, now: number): void {
  run.fullUntil = run.injections + 3
  run.lastFullStep = currentStepNumber(run)
  void now
}

export function markCompacted(ledger: SessionLedger): void {
  ledger.compactionPending = true
}

export function applyCompaction(ledger: SessionLedger): void {
  if (!ledger.compactionPending) return
  for (const run of Object.values(ledger.runs)) {
    if (run.state === "closed") continue
    run.fullUntil = run.injections + 3
    run.lastFullStep = currentStepNumber(run)
  }
  ledger.compactionPending = false
}

export function closeRun(run: Run, outcome: NonNullable<Run["outcome"]>): void {
  run.state = "closed"
  run.outcome = outcome
  if (outcome !== "complete") run.engaged = false
}

export function pauseRun(run: Run): boolean {
  if (run.state !== "active" && run.state !== "pending") return false
  run.pausedFrom = run.state
  run.state = "paused"
  return true
}

export function resumeRun(run: Run): boolean {
  if (run.state !== "paused") return false
  run.state = run.pausedFrom ?? "active"
  delete run.pausedFrom
  return true
}

export function recordStep(
  run: Run,
  step: number,
  status: "done" | "attested" | "blocked",
  note: string | undefined,
  at: number,
): boolean {
  const state = run.steps[String(step)]
  if (!state) return false
  const clean = note === undefined ? undefined : redactLedgerText(note)
  state.status = status
  state.at = at
  state.evidence = clean
  state.evidenceKind = status === "blocked" ? undefined : "attested"
  if (status === "blocked") state.reason = clean
  return true
}

export function skipStep(run: Run, step: number, reason: string, at: number): boolean {
  const state = run.steps[String(step)]
  if (!state) return false
  const clean = redactLedgerText(reason)
  state.status = "skipped"
  state.evidenceKind = "skipped"
  state.reason = clean
  state.evidence = clean
  state.at = at
  return true
}

export function promptKey(
  sessionID: string,
  factoryID: string,
  messageID: string | undefined,
  text: string,
): string {
  const message = messageID ?? contentHash(text)
  return `${sessionID}\u0000${factoryID}\u0000${message}`
}

export function rememberPromptKey(ledger: SessionLedger, key: string): boolean {
  if (ledger.promptKeys.includes(key)) return false
  ledger.promptKeys.push(key)
  if (ledger.promptKeys.length > 500) ledger.promptKeys.splice(0, ledger.promptKeys.length - 500)
  return true
}

/** Maximum onceConsumed keys retained per factory; oldest keys are trimmed on push. */
export const ONCE_CONSUMED_LIMIT = 500

export function consumeOnce(
  ledger: SessionLedger,
  factoryID: string,
  predicateID: string,
): boolean {
  ledger.onceConsumed ??= {}
  let list = ledger.onceConsumed[factoryID]
  if (!list) {
    list = []
    ledger.onceConsumed[factoryID] = list
  }
  const key = predicateID
  if (list.includes(key)) return false
  list.push(key)
  if (list.length > ONCE_CONSUMED_LIMIT) list.splice(0, list.length - ONCE_CONSUMED_LIMIT)
  return true
}

export function onceConsumed(
  ledger: SessionLedger,
  factoryID: string,
  predicateID: string,
): boolean {
  return Boolean(ledger.onceConsumed?.[factoryID]?.includes(predicateID))
}

export function stepIsSatisfied(run: Run, step: number): boolean {
  const state = run.steps[String(step)]
  return state?.status === "done" || state?.status === "attested" || state?.status === "skipped"
}

/**
 * A closing step is satisfied by a user skip, by observed evidence for a
 * `verify` step, or by the agent's attestation for an `attest` step. An agent's
 * "done" on a verify step is not a substitute for the machine check.
 */
export function closingStepSatisfied(run: Run, step: ClosingStep): boolean {
  const state = run.steps[String(step.step)]
  if (!state) return false
  if (state.status === "skipped") return true
  if (step.verify) return state.status === "done" && state.evidenceKind === "observed"
  if (step.attest)
    return (
      state.status === "attested" || (state.status === "done" && state.evidenceKind === "attested")
    )
  return false
}

export function closingOpen(run: Run): ClosingStep[] {
  return run.factory.closing.filter((step) => !closingStepSatisfied(run, step))
}

export function missingClosing(run: Run): ClosingStep[] {
  return closingOpen(run)
}

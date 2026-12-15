import type {
  Candidate,
  ClosingStep,
  Evidence,
  Factory,
  IntentSuppression,
  Run,
  RunFactory,
  SessionLedger,
  Stage,
  StepInfo,
  TriggerMode,
} from "../types.js"
import { STAGES } from "../types.js"
import { contentHash } from "../hash.js"
import { redact } from "../redact.js"

/** Ledger notes are prose, not shell output; keep them readable while masking secrets. */
const LEDGER_REDACT_MAX = 4_000

function redactLedgerText(value: string): string {
  return redact(value, { maxOutput: LEDGER_REDACT_MAX })
}

function redactEvidence<T extends Evidence>(evidence: T): T {
  return { ...evidence, detail: redactLedgerText(evidence.detail) }
}

export function createLedger(sessionID: string): SessionLedger {
  return { sessionID, order: [], runs: {}, candidates: [], promptKeys: [] }
}

export function runFactory(factory: Factory): RunFactory {
  return {
    id: factory.id,
    layer: factory.layer,
    name: factory.name,
    description: factory.description,
    body: factory.body,
    hash: factory.hash,
    scope: factory.scope,
    stage: factory.stage,
    steps: factory.steps.map((step) => ({ ...step })),
    closing: factory.closing.map((step) => ({ ...step })),
    engage: factory.engage.map((predicate) => ({ ...predicate })),
    state: factory.state.map((predicate) => ({ ...predicate })),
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

export function scopeHolder(ledger: SessionLedger, scope: string, ignore?: string): Run | undefined {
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
  const ordered: StepInfo[] = [...factory.steps, ...closing].sort((left, right) => left.number - right.number)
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

export function rememberIntentSuppression(ledger: SessionLedger, suppression: IntentSuppression): void {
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

export function promptKey(sessionID: string, factoryID: string, messageID: string | undefined, text: string): string {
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

export function consumeOnce(ledger: SessionLedger, factoryID: string, predicateID: string): boolean {
  ledger.onceConsumed ??= {}
  const list = (ledger.onceConsumed[factoryID] ??= [])
  const key = predicateID
  if (list.includes(key)) return false
  list.push(key)
  if (list.length > ONCE_CONSUMED_LIMIT) list.splice(0, list.length - ONCE_CONSUMED_LIMIT)
  return true
}

export function onceConsumed(ledger: SessionLedger, factoryID: string, predicateID: string): boolean {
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
  if (step.attest) return state.status === "attested" || (state.status === "done" && state.evidenceKind === "attested")
  return false
}

export function closingOpen(run: Run): ClosingStep[] {
  return run.factory.closing.filter((step) => !closingStepSatisfied(run, step))
}

export function missingClosing(run: Run): ClosingStep[] {
  return closingOpen(run)
}

import { closeRun, closingStepSatisfied, isClosingStep, missingClosing } from "../ledger/ledger.js"
import type { PredicateContext } from "../triggers/state.js"
import { evaluatePredicate } from "../triggers/state.js"
import type { Observed, Predicate, Run, SessionLedger, VcsState } from "../types.js"

export interface TimedObserved {
  at: number
  event: Observed
}

export interface ClosingEvaluation {
  run: Run
  missing: { step: number; id: string; text?: string; kind: "verify" | "attest" }[]
}

export interface StopCheckResult {
  complete: Run[]
  missing: ClosingEvaluation[]
  incomplete: Run[]
  reminded: Run[]
}

function satisfied(run: Run, step: number): boolean {
  const closing = run.factory.closing.find((entry) => entry.step === step)
  if (!closing) {
    const state = run.steps[String(step)]
    return Boolean(state && ["done", "attested", "skipped"].includes(state.status))
  }
  return closingStepSatisfied(run, closing)
}

function checkVerify(
  predicate: Predicate,
  events: readonly TimedObserved[],
  context: PredicateContext,
): { detail: string } | null {
  for (const entry of events) {
    if (
      entry.event.kind === "prompt" ||
      entry.event.kind === "turn" ||
      entry.event.kind === "factory"
    )
      continue
    const match = evaluatePredicate(predicate, entry.event, context)
    if (match) return { detail: match.detail }
  }
  return null
}

/**
 * Evaluate the closing steps of one run from the plugin's own event log. A
 * `verify` step is satisfied by a matching observation, an `attest` step only
 * by the agent's own `factory_step` record, and a user skip by the ledger.
 */
export function evaluateRun(
  run: Run,
  events: readonly TimedObserved[],
  context: PredicateContext,
  at = Date.now(),
): ClosingEvaluation {
  const missing: ClosingEvaluation["missing"] = []
  for (const step of run.factory.closing) {
    if (satisfied(run, step.step)) continue
    if (step.verify) {
      const found = checkVerify(step.verify, events, context)
      if (found) {
        const state = run.steps[String(step.step)] ?? { status: "open" as const }
        run.steps[String(step.step)] = {
          ...state,
          status: "done",
          evidenceKind: "observed",
          evidence: found.detail,
          at,
        }
        continue
      }
      missing.push({ step: step.step, id: step.id, text: step.text, kind: "verify" })
      continue
    }
    if (step.attest) {
      missing.push({ step: step.step, id: step.id, text: step.text, kind: "attest" })
      continue
    }
    missing.push({ step: step.step, id: step.id, text: step.text, kind: "verify" })
  }
  return { run, missing }
}

export function reminderText(
  evaluations: readonly ClosingEvaluation[],
  maxReminders: number,
): string {
  const lines = [
    "Openfactories stop check: one or more closing steps are still open for this turn.",
    "Finish them, or record them with the factory_step tool. A step with no machine check must be recorded as attested.",
  ]
  for (const evaluation of evaluations) {
    const steps = evaluation.missing
      .map((step) => `${step.step} ${step.id}${step.kind === "attest" ? " (attest)" : ""}`)
      .join("; ")
    lines.push(
      `- ${evaluation.run.factory.id}: ${steps} (reminder ${evaluation.run.reminders} of at most ${maxReminders})`,
    )
  }
  lines.push(
    "If a step is not required, the user can run /factory skip <factory> <step> --reason <text>. The run closes as incomplete after the reminder limit.",
  )
  return lines.join("\n")
}

export interface StopCheckOptions {
  maxReminders: number
  context: PredicateContext
  at?: number
}

/**
 * Evaluate engaged runs, close the complete ones, close the exhausted ones, and
 * return at most one combined reminder for the rest (OF-17..OF-19).
 */
export function stopCheck(
  ledger: SessionLedger,
  events: readonly TimedObserved[],
  options: StopCheckOptions,
): StopCheckResult {
  const complete: Run[] = []
  const incomplete: Run[] = []
  const evaluations: ClosingEvaluation[] = []

  const engaged = Object.values(ledger.runs).filter(
    (run) => run.state !== "closed" && run.state !== "paused" && run.engaged,
  )

  for (const run of engaged) {
    const relevant = events.filter((entry) => entry.at >= run.activatedAt)
    const evaluation = evaluateRun(run, relevant, options.context, options.at)
    if (evaluation.missing.length === 0) {
      closeRun(run, "complete")
      complete.push(run)
      continue
    }
    if (run.reminders >= options.maxReminders) {
      closeRun(run, "incomplete")
      incomplete.push(run)
      continue
    }
    evaluations.push(evaluation)
  }

  const reminded: Run[] = []
  if (evaluations.length > 0) {
    for (const evaluation of evaluations) {
      evaluation.run.reminders += 1
      reminded.push(evaluation.run)
    }
  }

  return { complete, missing: evaluations, incomplete, reminded }
}

export function reportIncomplete(runs: readonly Run[]): string {
  const lines = [
    "Openfactories closed these runs as incomplete; the closing steps were not satisfied:",
  ]
  for (const run of runs) {
    const open = missingClosing(run).map((step) => `${step.step} ${step.id}`)
    lines.push(`- ${run.factory.id}: ${open.join(", ") || "no closing step recorded"}`)
  }
  lines.push("The playbook is still available with /factory <id> if the job resumes.")
  return lines.join("\n")
}

export function reportComplete(runs: readonly Run[]): string {
  const lines = ["Openfactories closed these runs as complete:"]
  for (const run of runs) {
    const steps = run.factory.closing.map((step) => {
      const state = run.steps[String(step.step)]
      const kind = state?.evidenceKind ?? "unrecorded"
      return `${step.step} ${step.id} (${kind})`
    })
    lines.push(`- ${run.factory.id}: ${steps.join("; ")}`)
  }
  lines.push("An attested step is the agent's own record, not a machine check.")
  return lines.join("\n")
}

export { isClosingStep }

import type { FactoryRegistry } from "./factory/registry.js"
import {
  currentStepNumber,
  missingClosing,
  nextStep,
  orderedRuns,
  totalStepCount,
} from "./ledger/ledger.js"
import { oneLine, sanitizeTerminal } from "./text.js"
import type { Factory, SessionLedger, StepState } from "./types.js"

export function formatTime(at: number | undefined): string {
  if (!at) return "-"
  return new Date(at).toISOString()
}

function triggerSummary(factory: Factory): string {
  const modes: string[] = []
  if (factory.intent.length > 0) modes.push(`intent:${factory.intent.length}`)
  if (factory.state.length > 0) modes.push(`state:${factory.state.length}`)
  return modes.join(",") || "explicit-only"
}

function lintSummary(factory: Factory): string {
  const errors = factory.lint.filter((finding) => finding.level === "error").length
  const warnings = factory.lint.filter((finding) => finding.level === "warning").length
  if (errors === 0 && warnings === 0) return "ok"
  if (errors > 0)
    return `${errors} error${errors === 1 ? "" : "s"}${warnings ? `, ${warnings} warning${warnings === 1 ? "" : "s"}` : ""}`
  return `${warnings} warning${warnings === 1 ? "" : "s"}`
}

export function renderList(
  registry: FactoryRegistry,
  repoRoot: string,
  globalRoot: string,
  harnessName = "opencode",
): string {
  const lines: string[] = [
    "Openfactories libraries",
    `repo:   ${repoRoot}`,
    `global: ${globalRoot}`,
  ]
  const factories = registry.all()
  if (factories.length === 0) {
    lines.push("", "No factories found. Run /factory new to write one.")
    return sanitizeTerminal(lines.join("\n"))
  }
  for (const layer of ["builtin", "global", "repo"] as const) {
    const group = factories.filter((factory) => factory.layer === layer)
    if (group.length === 0) continue
    lines.push("", `${layer}:`)
    for (const factory of group) {
      const trust =
        factory.layer === "repo" ? (factory.trusted ? "trusted" : "UNTRUSTED") : "trusted"
      const usable = factory.usable ? "usable" : `unusable (${factory.unusableReason ?? "lint"})`
      const collision = factory.collisionWith ? `, replaces ${factory.collisionWith}` : ""
      lines.push(
        `  ${factory.id}  scope=${factory.scope} stage=${factory.stage} triggers=${triggerSummary(factory)} trust=${trust} lint=${lintSummary(factory)} ${usable}${collision}`,
      )
    }
  }
  lines.push(
    "",
    `CI is not an event in ${harnessName}. A CI failure is only detectable from a matching shell result, or by loading the`,
    "factory explicitly with /factory <id>.",
  )
  return sanitizeTerminal(lines.join("\n"))
}

export function renderStatus(
  ledger: SessionLedger,
  stopCheckAvailable: boolean,
  factoryID?: string,
): string {
  const orderedAll = orderedRuns(ledger)
  const ordered = factoryID ? orderedAll.filter((run) => run.factory.id === factoryID) : orderedAll
  const lines: string[] = []
  if (!stopCheckAvailable) {
    lines.push("stop check unavailable: the host did not provide a turn-end signal.", "")
  }
  if (ledger.lastInjection) {
    const modes = ledger.lastInjection.modes.map((entry) => `${entry.id}=${entry.mode}`).join(", ")
    lines.push(
      `Last injection: ${ledger.lastInjection.tokens} tokens; ${modes}${ledger.lastInjection.degraded.length > 0 ? `; degraded=${ledger.lastInjection.degraded.join(",")}` : ""}`,
      "",
    )
  }
  if (factoryID && ordered.length === 0)
    return sanitizeTerminal(`No run for "${factoryID}" in this session.`)
  const live = ordered.filter((run) => run.state !== "closed")
  const closed = ordered.filter((run) => run.state === "closed")
  if (live.length === 0 && closed.length === 0) {
    return sanitizeTerminal([...lines, "No factories active in this session."].join("\n"))
  }
  if (live.length > 0) {
    lines.push("Active factories in injection order:")
    for (const [index, run] of live.entries()) {
      const step = currentStepNumber(run)
      const total = totalStepCount(run)
      lines.push(
        `${index + 1}. ${run.factory.id}  scope=${run.factory.scope} stage=${run.factory.stage} state=${run.state} mode=${run.mode} step=${step}/${total} engaged=${run.engaged}${run.engagedBy ? ` (${run.engagedBy})` : ""} injections=${run.injections} reminders=${run.reminders}`,
      )
      lines.push(
        `   evidence: ${run.evidence.rule} — ${run.evidence.detail} (${formatTime(run.evidence.at)})`,
      )
      const done = Object.entries(run.steps)
        .filter(([, state]) => state.status !== "open")
        .sort(([left], [right]) => Number(left) - Number(right))
      if (done.length > 0) {
        lines.push(
          `   steps: ${done
            .map(([number, state]) => {
              const evidence = state.evidence ? ` (${oneLine(state.evidence, 60)})` : ""
              return `${number}=${state.status}${state.evidenceKind ? `/${state.evidenceKind}` : ""}${evidence}`
            })
            .join(", ")}`,
        )
      }
      const open = missingClosing(run)
      if (open.length > 0)
        lines.push(
          `   closing open: ${open.map((entry) => `${entry.step} ${entry.id}`).join(", ")}`,
        )
    }
  }
  if (closed.length > 0) {
    lines.push("", "Closed in this session:")
    for (const run of closed) {
      lines.push(
        `  ${run.factory.id}: ${run.outcome ?? "closed"} (injections=${run.injections}, reminders=${run.reminders}${run.engagedBy ? `, engagedBy=${oneLine(run.engagedBy, 80)}` : ""})`,
      )
    }
  }
  if (ledger.candidates.length > 0) {
    const candidates = factoryID
      ? ledger.candidates.filter((candidate) => candidate.id === factoryID)
      : ledger.candidates
    if (candidates.length > 0) {
      lines.push("", "Candidates (matched but not co-activated):")
      for (const candidate of candidates) {
        lines.push(
          `  ${candidate.id} scope=${candidate.scope} mode=${candidate.mode} rule=${candidate.rule} — ${candidate.evidence} (${formatTime(candidate.at)})`,
        )
      }
    }
  }
  return sanitizeTerminal(lines.join("\n"))
}

export function renderWhy(ledger: SessionLedger, factoryID?: string): string {
  const ordered = orderedRuns(ledger).filter(
    (run) => run.state !== "closed" && (!factoryID || run.factory.id === factoryID),
  )
  const suppressions = (ledger.intentSuppressions ?? []).filter(
    (entry) => !factoryID || entry.factoryID === factoryID,
  )
  if (ordered.length === 0 && suppressions.length === 0) {
    return sanitizeTerminal(
      factoryID ? `No active run for "${factoryID}".` : "No active factories to explain.",
    )
  }
  const lines: string[] = []
  for (const run of ordered) {
    lines.push(`${run.factory.id}: injected by ${run.mode}, rule ${run.evidence.rule}`)
    lines.push(`  evidence: ${run.evidence.detail}`)
    lines.push(`  at: ${formatTime(run.evidence.at)}`)
    lines.push(`  engaged: ${run.engaged}${run.engagedBy ? ` (${run.engagedBy})` : ""}`)
    lines.push(`  injections: ${run.injections}, reminders: ${run.reminders}, state: ${run.state}`)
  }
  if (ledger.candidates.length > 0) {
    const candidates = factoryID
      ? ledger.candidates.filter((candidate) => candidate.id === factoryID)
      : ledger.candidates
    if (candidates.length > 0) {
      lines.push("", "Candidates:")
      for (const candidate of candidates) {
        lines.push(
          `  ${candidate.id} (${candidate.mode}, ${candidate.rule}): ${candidate.evidence}`,
        )
      }
    }
  }
  if (suppressions.length > 0) {
    lines.push("", "Suppressed intent matches:")
    for (const entry of suppressions) {
      lines.push(
        `  ${entry.factoryID} (${entry.rule}): ${entry.reason} — ${entry.detail} (${formatTime(entry.at)})`,
      )
    }
  }
  return sanitizeTerminal(lines.join("\n"))
}

export function renderSteps(run: {
  factory: {
    steps: { number: number; text: string }[]
    closing: { step: number; id: string; text?: string }[]
  }
  steps: Record<string, StepState>
}): string {
  const lines: string[] = []
  for (const step of run.factory.steps) {
    const state = run.steps[String(step.number)]
    lines.push(`${step.number}. [${state?.status ?? "open"}] ${oneLine(step.text, 100)}`)
  }
  lines.push("Closing steps:")
  for (const step of run.factory.closing) {
    const state = run.steps[String(step.step)]
    lines.push(
      `${step.step}. [${state?.status ?? "open"}] ${step.id}${step.text ? ` — ${oneLine(step.text, 100)}` : ""}`,
    )
  }
  return sanitizeTerminal(lines.join("\n"))
}

export { nextStep }

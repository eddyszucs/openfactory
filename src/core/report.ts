import type { CoreHost, Run, SessionLedger, TriggerMode } from "./types.js"
import { missingClosing } from "./ledger/ledger.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asLedger(value: unknown): SessionLedger | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.sessionID !== "string" || !isRecord(value.runs)) return undefined
  return value as unknown as SessionLedger
}

/**
 * Read every persisted ledger, with the in-memory copies taking precedence over
 * an older stored version of the same session. Storage is the only cross-session
 * store the core has; adapters provide `storage.scan`.
 */
export async function collectLedgers(
  host: CoreHost,
  extra: Iterable<SessionLedger> = [],
): Promise<SessionLedger[]> {
  const bySession = new Map<string, SessionLedger>()
  const scan = host.storage.scan?.bind(host.storage)
  if (scan) {
    let after: string | undefined
    for (let page = 0; page < 1000; page += 1) {
      const result = await scan({ prefix: "ledger/", after, limit: 100 })
      for (const entry of result.entries) {
        const ledger = asLedger(entry.value)
        if (ledger) bySession.set(ledger.sessionID, ledger)
      }
      if (!result.next || result.next === after) break
      after = result.next
    }
  }
  for (const ledger of extra) bySession.set(ledger.sessionID, ledger)
  return [...bySession.values()]
}

export interface EvidenceCounts {
  observed: number
  attested: number
  skipped: number
  unrecorded: number
}

export interface FactoryReportGroup {
  id: string
  hash: string
  activations: number
  modes: Record<TriggerMode, number>
  outcomes: Record<string, number>
  closed: number
  reminders: number
  injections: number
  missing: { id: string; count: number }[]
  evidence: EvidenceCounts
}

export interface FactoryReport {
  sessions: number
  runs: number
  groups: FactoryReportGroup[]
}

function emptyModes(): Record<TriggerMode, number> {
  return { explicit: 0, intent: 0, state: 0 }
}

function addOutcome(outcomes: Record<string, number>, run: Run): void {
  const key = run.state !== "closed" ? run.state : (run.outcome ?? "closed")
  outcomes[key] = (outcomes[key] ?? 0) + 1
}

function addEvidence(counts: EvidenceCounts, run: Run): void {
  if (run.state !== "closed" || (run.outcome !== "complete" && run.outcome !== "incomplete")) return
  for (const step of run.factory.closing) {
    const state = run.steps[String(step.step)]
    const kind = state?.evidenceKind
    if (kind === "observed") counts.observed += 1
    else if (kind === "attested") counts.attested += 1
    else if (kind === "skipped") counts.skipped += 1
    else counts.unrecorded += 1
  }
}

export function buildReport(ledgers: readonly SessionLedger[]): FactoryReport {
  const groups = new Map<string, FactoryReportGroup>()
  let sessions = 0
  let runs = 0
  for (const ledger of ledgers) {
    const ledgerRuns = Object.values(ledger.runs ?? {})
    if (ledgerRuns.length === 0) continue
    sessions += 1
    for (const run of ledgerRuns) {
      runs += 1
      const key = `${run.factory.id}\u0000${run.factory.hash}`
      let group = groups.get(key)
      if (!group) {
        group = {
          id: run.factory.id,
          hash: run.factory.hash,
          activations: 0,
          modes: emptyModes(),
          outcomes: {},
          closed: 0,
          reminders: 0,
          injections: 0,
          missing: [],
          evidence: { observed: 0, attested: 0, skipped: 0, unrecorded: 0 },
        }
        groups.set(key, group)
      }
      group.activations += 1
      group.modes[run.mode] += 1
      addOutcome(group.outcomes, run)
      if (run.state === "closed") group.closed += 1
      group.reminders += run.reminders
      group.injections += run.injections
      addEvidence(group.evidence, run)
      if (run.outcome === "incomplete") {
        for (const step of missingClosing(run)) {
          const existing = group.missing.find((entry) => entry.id === step.id)
          if (existing) existing.count += 1
          else group.missing.push({ id: step.id, count: 1 })
        }
      }
    }
  }
  for (const group of groups.values()) {
    group.missing.sort((left, right) => right.count - left.count || left.id.localeCompare(right.id))
  }
  return {
    sessions,
    runs,
    groups: [...groups.values()].sort(
      (left, right) =>
        right.activations - left.activations ||
        left.id.localeCompare(right.id) ||
        left.hash.localeCompare(right.hash),
    ),
  }
}

function percent(value: number, total: number): string {
  if (total === 0) return "-"
  return `${Math.round((value / total) * 100)}%`
}

function ratio(value: number, total: number): string {
  if (total === 0) return "-"
  return (value / total).toFixed(2)
}

function outcomeSummary(group: FactoryReportGroup): string {
  const order = ["complete", "incomplete", "superseded", "abandoned", "interrupted", "pending", "active", "paused"]
  const keys = [...new Set([...order, ...Object.keys(group.outcomes)])].filter((key) => group.outcomes[key])
  return keys
    .map((key) => `${key} ${group.outcomes[key]}${group.closed > 0 && key !== "pending" && key !== "active" && key !== "paused" ? ` (${percent(group.outcomes[key]!, group.closed)})` : ""}`)
    .join(", ")
}

export function renderReport(report: FactoryReport, json = false): string {
  if (json) return JSON.stringify(report, null, 2)
  const lines: string[] = [
    `Openfactories report: ${report.sessions} session${report.sessions === 1 ? "" : "s"}, ${report.runs} factory run${report.runs === 1 ? "" : "s"}`,
  ]
  if (report.groups.length === 0) {
    lines.push("", "No persisted ledgers found under ledger/. Run a factory for a turn, then try again.")
    return lines.join("\n")
  }
  for (const group of report.groups) {
    lines.push("", `${group.id} @ ${group.hash.slice(0, 10)}`)
    lines.push(
      `  activations: ${group.activations} (explicit ${group.modes.explicit}, intent ${group.modes.intent}, state ${group.modes.state})`,
    )
    lines.push(`  outcomes: ${outcomeSummary(group) || "none"}`)
    if (group.missing.length > 0) {
      const top = group.missing
        .slice(0, 3)
        .map((entry) => `${entry.id} (${entry.count})`)
        .join(", ")
      lines.push(`  most missed closing step: ${top}`)
    } else {
      lines.push("  most missed closing step: none recorded")
    }
    lines.push(
      `  reminders: ${group.reminders} (${ratio(group.reminders, group.activations)}/run); injections: ${group.injections} (${ratio(group.injections, group.activations)}/run)`,
    )
    const evidence = group.evidence
    const closeEvidence = evidence.observed + evidence.attested
    const attestShare = percent(evidence.attested, closeEvidence)
    lines.push(
      `  closing evidence: observed ${evidence.observed}, attested ${evidence.attested}, skipped ${evidence.skipped}, unrecorded ${evidence.unrecorded} (${attestShare} attested of observed+attested)`,
    )
    if (evidence.observed === 0 && evidence.attested > 0) {
      lines.push("  honesty: every recorded closing step was attested; this factory checks nothing by itself")
    }
  }
  lines.push(
    "",
    "A high attested share is not a pass: it means the factory trusts the agent's own report. Add verify predicates where a command can prove the step.",
  )
  return lines.join("\n")
}

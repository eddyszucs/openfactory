import { closeRun, orderedRuns, pauseRun, resumeRun, skipStep } from "../ledger/ledger.js"
import type { Run, SessionLedger } from "../types.js"

export function resolveRun(ledger: SessionLedger, id?: string): { run?: Run; error?: string } {
  const live = orderedRuns(ledger).filter(
    (run) => run.state === "active" || run.state === "pending",
  )
  if (id) {
    const run = Object.hasOwn(ledger.runs, id) ? ledger.runs[id] : undefined
    if (!run) {
      const ids = Object.keys(ledger.runs)
      return { error: `No factory "${id}" active. Active: ${ids.join(", ") || "none"}.` }
    }
    if (run.state === "closed") return { error: `Factory "${id}" is closed (${run.outcome}).` }
    return { run }
  }
  if (live.length === 0)
    return { error: "No factory is active in this session. Run /factory <id> first." }
  if (live.length > 1) {
    return {
      error: `More than one factory is active (${live.map((run) => run.factory.id).join(", ")}); pass the factory id.`,
    }
  }
  return { run: live[0]! }
}

export function pauseOrResume(
  ledger: SessionLedger,
  args: string[],
  action: "pause" | "resume",
): string {
  const all = args.includes("--all")
  const id = args.find((value) => value !== "--all")
  if (all) {
    const runs = Object.values(ledger.runs).filter((run) => run.state !== "closed")
    if (runs.length === 0) return "No active factories."
    const changed: string[] = []
    for (const run of runs) {
      if (action === "pause" ? pauseRun(run) : resumeRun(run)) changed.push(run.factory.id)
    }
    return changed.length > 0
      ? `${action === "pause" ? "Paused" : "Resumed"}: ${changed.join(", ")}.`
      : `No factory could be ${action === "pause" ? "paused" : "resumed"}.`
  }
  const resolved = resolveRun(ledger, id)
  if (!resolved.run) return resolved.error ?? "No active factory."
  const changed = action === "pause" ? pauseRun(resolved.run) : resumeRun(resolved.run)
  return changed
    ? `${action === "pause" ? "Paused" : "Resumed"} ${resolved.run.factory.id}.`
    : `${resolved.run.factory.id} is ${resolved.run.state}; cannot ${action}.`
}

export function skip(ledger: SessionLedger, args: string[], now: () => number): string {
  const reasonIndex = args.findIndex(
    (value) => value === "--reason" || value.startsWith("--reason="),
  )
  let reason = ""
  let head = args
  if (reasonIndex !== -1) {
    const token = args[reasonIndex]!
    reason = token.startsWith("--reason=")
      ? token.slice("--reason=".length)
      : args.slice(reasonIndex + 1).join(" ")
    head = args.slice(0, reasonIndex)
  }
  if (!reason.trim()) return "Usage: /factory skip [<id>] <step> --reason <text>"
  let id: string | undefined
  let stepToken: string | undefined
  const live = orderedRuns(ledger).filter((run) => run.state !== "closed")
  if (head.length === 0) return "Usage: /factory skip [<id>] <step> --reason <text>"
  if (live.length === 1 && /^\d+$/.test(head[0]!)) {
    stepToken = head[0]
  } else if (live.length > 1 && /^\d+$/.test(head[0]!)) {
    return `More than one factory is active (${live.map((run) => run.factory.id).join(", ")}); pass the factory id.`
  } else {
    id = head[0]
    stepToken = head[1]
  }
  const resolved = resolveRun(ledger, id)
  if (!resolved.run) return resolved.error ?? "No active factory."
  const step = Number(stepToken)
  if (!Number.isSafeInteger(step) || !resolved.run.steps[String(step)]) {
    return `Step "${stepToken ?? ""}" does not exist for ${resolved.run.factory.id}.`
  }
  skipStep(resolved.run, step, reason, now())
  const closing = resolved.run.factory.closing.find((entry) => entry.step === step)
  return `Recorded step ${step} for ${resolved.run.factory.id} as not required. Reason: ${reason}${
    closing ? "" : " (this is not a closing step)"
  }`
}

export function off(ledger: SessionLedger, args: string[]): string {
  if (args.includes("--all")) {
    const runs = Object.values(ledger.runs).filter((run) => run.state !== "closed")
    if (runs.length === 0) return "No active factories."
    for (const run of runs) closeRun(run, "abandoned")
    return `Closed as abandoned: ${runs.map((run) => run.factory.id).join(", ")}.`
  }
  const resolved = resolveRun(ledger, args[0])
  if (!resolved.run) return resolved.error ?? "No active factory."
  closeRun(resolved.run, "abandoned")
  return `Closed ${resolved.run.factory.id} as abandoned.`
}

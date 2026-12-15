import type { SessionLedger } from "../../core/types.js"
import type { HookOutput } from "./protocol.js"

/**
 * The daemon attaches the block only when the active set or a step changed. The
 * fingerprint deliberately excludes the injection counters, which change on
 * every contextInjection call.
 */
export function injectionFingerprint(ledger: SessionLedger | undefined): string {
  if (!ledger) return ""
  const runs = Object.values(ledger.runs)
    .filter((run) => run.state !== "closed" && run.state !== "paused")
    .sort((left, right) => left.factory.id.localeCompare(right.factory.id))
  if (runs.length === 0) return ""
  return runs
    .map((run) => {
      const steps = Object.keys(run.steps)
        .sort((left, right) => Number(left) - Number(right))
        .map(
          (step) =>
            `${step}:${run.steps[step]?.status ?? "open"}:${run.steps[step]?.evidenceKind ?? ""}`,
        )
        .join(",")
      return `${run.factory.id}@${run.factory.hash}:${run.state}:${run.mode}:${steps}`
    })
    .join("|")
}

export function contextOutput(eventName: string, text: string): HookOutput {
  // The 0.177 hook output schema sets additionalProperties: false. Only the
  // nested Claude-compatible form is accepted; a top-level additionalContext
  // makes the whole hook output invalid.
  return { hookSpecificOutput: { hookEventName: eventName, additionalContext: text } }
}

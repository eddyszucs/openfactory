import type { TimedObserved } from "./ledger/closing.js"
import { redact } from "./redact.js"
import type { Observed } from "./types.js"

// Stored evidence is bounded by entry count and by the size/redaction of its
// free-text fields. Keep the count cap at 1500; cap each output/prompt/command
// field at 64_000 characters (redact() adds a short omission marker) and mask
// credential-shaped strings with redact(). This changes what a closing `verify`
// predicate can observe: matches only after the cap, or only inside a redacted
// secret, are intentionally not observed.
const EVIDENCE_MAX_ENTRIES = 1500
const EVIDENCE_MAX_TEXT = 64_000

export interface EvidenceMeta {
  delegated?: boolean
  childSessionID?: string
}

function sanitizeEvidenceText(home: string, value: string): string {
  return redact(value, { home, maxOutput: EVIDENCE_MAX_TEXT })
}

/** Build the bounded, redacted clone stored as evidence without mutating the host event. */
export function sanitizeEvidenceEvent(home: string, event: Observed): Observed {
  switch (event.kind) {
    case "prompt":
      return { ...event, text: sanitizeEvidenceText(home, event.text) }
    case "tool":
      return event.output === undefined
        ? { ...event }
        : { ...event, output: sanitizeEvidenceText(home, event.output) }
    case "shell":
      return {
        ...event,
        command: sanitizeEvidenceText(home, event.command),
        cwd: sanitizeEvidenceText(home, event.cwd),
      }
    case "result":
      return {
        ...event,
        command: sanitizeEvidenceText(home, event.command),
        output: sanitizeEvidenceText(home, event.output),
      }
    case "vcs":
    case "turn":
      return { ...event }
    case "factory":
      return event.detail === undefined
        ? { ...event }
        : { ...event, detail: sanitizeEvidenceText(home, event.detail) }
  }
}

export function appendEvidence(
  list: TimedObserved[],
  home: string,
  event: Observed,
  at: number,
  meta?: EvidenceMeta,
): void {
  list.push({ at, event: sanitizeEvidenceEvent(home, event), ...meta })
  if (list.length > EVIDENCE_MAX_ENTRIES) list.splice(0, list.length - EVIDENCE_MAX_ENTRIES)
}

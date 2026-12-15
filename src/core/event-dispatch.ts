import type { Observed, SessionLedger } from "./types.js"

export type EventHandler = (ledger: SessionLedger, event: Observed) => Promise<void>

export interface EventHandlerCallbacks {
  handlePrompt: (
    ledger: SessionLedger,
    event: Extract<Observed, { kind: "prompt" }>,
  ) => Promise<void>
  processEvent: (ledger: SessionLedger, event: Observed) => Promise<void>
}

/** Build the event-kind dispatch table from the engine's action callbacks. */
export function createEventHandlers(
  callbacks: EventHandlerCallbacks,
): Record<Observed["kind"], EventHandler> {
  return {
    prompt: async (ledger, event) => {
      if (event.kind === "prompt") await callbacks.handlePrompt(ledger, event)
    },
    tool: async (ledger, event) => {
      if (event.kind === "tool" && event.phase === "before")
        await callbacks.processEvent(ledger, event)
    },
    shell: (ledger, event) => callbacks.processEvent(ledger, event),
    result: (ledger, event) => callbacks.processEvent(ledger, event),
    vcs: (ledger, event) => callbacks.processEvent(ledger, event),
    turn: async (ledger, event) => {
      if (event.kind !== "turn") return
      if (event.phase === "start") {
        ledger.turn = (ledger.turn ?? 0) + 1
        ledger.lastInterrupted = false
      } else if (event.outcome === "interrupted" || event.outcome === "failed") {
        ledger.lastInterrupted = true
      }
    },
    factory: async () => {},
  }
}

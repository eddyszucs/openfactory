export type DecisionKind = "inject" | "candidate" | "skip" | "engage" | "close"

export interface DecisionLogEntry {
  level: "info" | "debug"
  message: string
  record: Record<string, unknown>
}

export function decisionLog(
  sessionID: string,
  factoryID: string,
  decision: DecisionKind,
  detail: Record<string, unknown>,
  debug: boolean,
): DecisionLogEntry {
  return {
    level: debug ? "info" : "debug",
    message: `trigger decision: ${decision} ${factoryID}`,
    record: { sessionID, factory: factoryID, decision, ...detail },
  }
}

import type { RenderResult } from "./inject/render.js"
import type { SessionLedger } from "./types.js"

export function lastInjectionRecord(
  result: RenderResult,
  at: number,
): NonNullable<SessionLedger["lastInjection"]> {
  return {
    tokens: result.tokens,
    modes: result.entries.map((entry) => ({ id: entry.run.factory.id, mode: entry.mode })),
    degraded: result.degraded,
    at,
  }
}

export function injectionDecisionDetail(result: RenderResult): {
  perCall: true
  tokens: number
  degraded: string[]
  modes: string[]
} {
  return {
    perCall: true,
    tokens: result.tokens,
    degraded: result.degraded,
    modes: result.entries.map((entry) => `${entry.run.factory.id}:${entry.mode}`),
  }
}

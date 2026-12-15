import { describe, expect, it } from "vitest"
import {
  evaluateRun,
  isClosingStep,
  reminderText,
  reportComplete,
  reportIncomplete,
  stopCheck,
  type TimedObserved,
} from "../src/core/ledger/closing.js"
import {
  activateRun,
  closeRun,
  createLedger,
  missingClosing,
  pauseRun,
  recordStep,
  skipStep,
} from "../src/core/ledger/ledger.js"
import type { PredicateContext } from "../src/core/triggers/state.js"
import type { ClosingStep, Factory, Run, SessionLedger } from "../src/core/types.js"

const context: PredicateContext = { projectRoot: "/repo", config: {} }

const DEFAULT_CLOSING: ClosingStep[] = [
  {
    step: 3,
    id: "tests-green",
    text: "Run tests",
    verify: { id: "tests", on: "shell.result", command: "(?i)npm test", exit: 0 },
  },
  { step: 4, id: "diff-shown", text: "Show diff", attest: true },
]

function makeFactory(
  options: { id?: string; closing?: ClosingStep[]; scope?: string } = {},
): Factory {
  const id = options.id ?? "coding"
  return {
    id,
    layer: "global",
    source: { path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` },
    name: id,
    description: "test factory",
    body: "body",
    fileText: "---\n---\n",
    hash: "hash",
    fullHash: "a".repeat(64),
    autoinvoke: false,
    scope: options.scope ?? `scope-${id}`,
    stage: "work",
    intent: [],
    state: [],
    engage: [],
    closing: options.closing ?? DEFAULT_CLOSING,
    requires: [],
    budget: {},
    steps: [
      { number: 1, text: "Read the code", section: "steps" },
      { number: 2, text: "Make the change", section: "steps" },
    ],
    lint: [],
    valid: true,
    trusted: true,
    usable: true,
  }
}

function makeRun(
  ledger: SessionLedger,
  factory: Factory,
  options: { engaged?: boolean; at?: number } = {},
): Run {
  const at = options.at ?? 1000
  const result = activateRun(ledger, {
    factory,
    mode: "explicit",
    evidence: { rule: "test", detail: "test", at, mode: "explicit" },
    engaged: options.engaged ?? true,
    at,
  })
  if (!result.run) throw new Error("expected a run to be activated")
  return result.run
}

function shellResult(at: number, command = "npm test", exit = 0, output = "passed"): TimedObserved {
  return {
    at,
    event: { kind: "result", sessionID: "s1", callID: `call-${at}`, command, exit, output },
  }
}

describe("closing evaluation", () => {
  it("satisfies a verify step only on matching observed evidence", () => {
    const ledger = createLedger("s1")
    const run = makeRun(ledger, makeFactory())

    const initial = evaluateRun(run, [], context, 2000)
    expect(initial.missing).toEqual([
      { step: 3, id: "tests-green", text: "Run tests", kind: "verify" },
      { step: 4, id: "diff-shown", text: "Show diff", kind: "attest" },
    ])

    // The agent's own done record is not observed evidence for a verify step.
    expect(recordStep(run, 3, "done", "trust me", 2001)).toBe(true)
    expect(run.steps["3"]).toMatchObject({ status: "done", evidenceKind: "attested" })
    const afterDone = evaluateRun(run, [], context, 2002)
    expect(afterDone.missing.map((entry) => entry.id)).toContain("tests-green")

    // A non-matching exit status is not evidence either.
    const failed = evaluateRun(run, [shellResult(2003, "npm test", 1, "failed")], context, 2004)
    expect(failed.missing.map((entry) => entry.id)).toContain("tests-green")

    // A matching shell result closes the step and records observed evidence.
    const observed = evaluateRun(run, [shellResult(2005, "NPM TEST", 0, "passed")], context, 2006)
    expect(observed.missing.map((entry) => entry.id)).toEqual(["diff-shown"])
    expect(run.steps["3"]).toMatchObject({
      status: "done",
      evidenceKind: "observed",
      at: 2006,
    })
    expect(run.steps["3"]?.evidence).toContain("NPM TEST")
  })

  it("accepts an explicit attest for an attest step and a user skip for any step", () => {
    const ledger = createLedger("s1")
    const run = makeRun(ledger, makeFactory())

    recordStep(run, 4, "attested", "diff shown in the summary", 1200)
    const withAttestation = evaluateRun(run, [shellResult(1300)], context, 1400)
    expect(withAttestation.missing).toEqual([])
    expect(run.steps["4"]).toMatchObject({ status: "attested", evidenceKind: "attested" })

    const skippedLedger = createLedger("s2")
    const skipped = makeRun(skippedLedger, makeFactory())
    expect(skipStep(skipped, 3, "tests run in CI", 1100)).toBe(true)
    recordStep(skipped, 4, "attested", "diff shown", 1200)
    expect(evaluateRun(skipped, [], context, 1300).missing).toEqual([])
  })

  it("lists outstanding closing steps and treats skips and observations as closed", () => {
    const ledger = createLedger("s1")
    const run = makeRun(ledger, makeFactory())

    expect(missingClosing(run).map((step) => step.id)).toEqual(["tests-green", "diff-shown"])

    recordStep(run, 3, "done", "agent says done", 1100)
    expect(missingClosing(run).map((step) => step.id)).toEqual(["tests-green", "diff-shown"])

    skipStep(run, 3, "not needed", 1200)
    expect(missingClosing(run).map((step) => step.id)).toEqual(["diff-shown"])

    recordStep(run, 4, "attested", "shown", 1300)
    expect(missingClosing(run)).toEqual([])
  })

  it("excludes closed, paused, and unengaged runs from the stop check", () => {
    const ledger = createLedger("s1")

    const closed = makeRun(ledger, makeFactory({ id: "closed-run" }))
    closeRun(closed, "complete")
    closed.reminders = 5

    const paused = makeRun(ledger, makeFactory({ id: "paused-run" }))
    expect(pauseRun(paused)).toBe(true)
    paused.reminders = 5

    const unengaged = makeRun(ledger, makeFactory({ id: "unengaged-run" }), { engaged: false })
    unengaged.reminders = 5

    const active = makeRun(ledger, makeFactory({ id: "active-run" }))

    const result = stopCheck(ledger, [], { maxReminders: 2, context })
    expect(result.complete).toEqual([])
    expect(result.incomplete).toEqual([])
    expect(result.missing.map((evaluation) => evaluation.run.factory.id)).toEqual(["active-run"])
    expect(result.reminded.map((run) => run.factory.id)).toEqual(["active-run"])

    expect(active.reminders).toBe(1)
    expect(paused.state).toBe("paused")
    expect(paused.reminders).toBe(5)
    expect(unengaged.state).toBe("pending")
    expect(unengaged.reminders).toBe(5)
    expect(closed.state).toBe("closed")
    expect(closed.outcome).toBe("complete")
    expect(closed.reminders).toBe(5)
  })

  it("ignores events from before a run was activated", () => {
    const ledger = createLedger("s1")
    const run = makeRun(ledger, makeFactory(), { at: 1000 })

    const result = stopCheck(ledger, [shellResult(999)], { maxReminders: 2, context })
    expect(result.complete).toEqual([])
    expect(result.missing).toHaveLength(1)
    expect(result.missing[0]?.missing.map((step) => step.id)).toEqual(["tests-green", "diff-shown"])
    expect(result.reminded).toEqual([run])
    expect(run.reminders).toBe(1)

    // An observation at the activation timestamp is included.
    const boundaryLedger = createLedger("s2")
    const boundary = makeRun(boundaryLedger, makeFactory(), { at: 1000 })
    recordStep(boundary, 4, "attested", "shown", 1000)
    const completed = stopCheck(boundaryLedger, [shellResult(1000)], { maxReminders: 2, context })
    expect(completed.complete).toEqual([boundary])
    expect(boundary.outcome).toBe("complete")
  })

  it("closes complete runs and returns one reminder for the rest", () => {
    const ledger = createLedger("s1")
    const complete = makeRun(ledger, makeFactory({ id: "coding" }))
    recordStep(complete, 4, "attested", "diff shown", 1100)

    const reviewClosing: ClosingStep[] = [
      {
        step: 3,
        id: "lint-green",
        verify: { id: "lint", on: "shell.result", command: "npm run lint", exit: 0 },
      },
      { step: 4, id: "note", attest: true },
    ]
    const pending = makeRun(ledger, makeFactory({ id: "review", closing: reviewClosing }))

    const result = stopCheck(ledger, [shellResult(1200)], { maxReminders: 2, context, at: 1500 })
    expect(result.complete).toEqual([complete])
    expect(complete.state).toBe("closed")
    expect(complete.outcome).toBe("complete")

    expect(result.incomplete).toEqual([])
    expect(result.reminded).toEqual([pending])
    expect(pending.state).not.toBe("closed")
    expect(pending.reminders).toBe(1)
    expect(result.missing).toHaveLength(1)
    expect(result.missing[0]?.run).toBe(pending)
    expect(result.missing[0]?.missing.map((step) => step.id)).toEqual(["lint-green", "note"])
  })

  it("caps reminders and closes the run as incomplete at the limit", () => {
    const ledger = createLedger("s1")
    const run = makeRun(ledger, makeFactory())
    const options = { maxReminders: 2, context }

    const first = stopCheck(ledger, [], options)
    expect(first.reminded).toEqual([run])
    expect(first.incomplete).toEqual([])
    expect(run.reminders).toBe(1)
    expect(run.state).not.toBe("closed")

    const second = stopCheck(ledger, [], options)
    expect(second.reminded).toEqual([run])
    expect(second.incomplete).toEqual([])
    expect(run.reminders).toBe(2)
    expect(run.state).not.toBe("closed")

    const third = stopCheck(ledger, [], options)
    expect(third.reminded).toEqual([])
    expect(third.missing).toEqual([])
    expect(third.incomplete).toEqual([run])
    expect(run.state).toBe("closed")
    expect(run.outcome).toBe("incomplete")
    expect(run.engaged).toBe(false)
    expect(run.reminders).toBe(2)
  })
})

describe("closing reports", () => {
  it("formats reminder text with the attest marker and reminder limit", () => {
    const ledger = createLedger("s1")
    const run = makeRun(ledger, makeFactory())
    run.reminders = 1
    const evaluation = evaluateRun(run, [], context, 2000)

    const text = reminderText([evaluation], 2)
    expect(text).toContain("Openfactories stop check")
    expect(text).toContain(
      "- coding: 3 tests-green; 4 diff-shown (attest) (reminder 1 of at most 2)",
    )
    expect(text).toContain("/factory skip <factory> <step> --reason <text>")
  })

  it("reports incomplete runs with their open closing steps", () => {
    const ledger = createLedger("s1")
    const run = makeRun(ledger, makeFactory())

    const text = reportIncomplete([run])
    expect(text).toContain("closed these runs as incomplete")
    expect(text).toContain("- coding: 3 tests-green, 4 diff-shown")
    expect(text).toContain("The playbook is still available with /factory <id>")

    skipStep(run, 3, "not needed", 1100)
    recordStep(run, 4, "attested", "shown", 1200)
    expect(reportIncomplete([run])).toContain("- coding: no closing step recorded")
  })

  it("reports complete runs with the evidence kind for each closing step", () => {
    const ledger = createLedger("s1")
    const run = makeRun(ledger, makeFactory())
    evaluateRun(run, [shellResult(1100)], context, 1200)
    recordStep(run, 4, "attested", "shown", 1300)

    const text = reportComplete([run])
    expect(text).toContain("- coding: 3 tests-green (observed); 4 diff-shown (attested)")
    expect(text).toContain("An attested step is the agent's own record, not a machine check.")

    expect(isClosingStep(run, 3)).toBe(true)
    expect(isClosingStep(run, 2)).toBe(false)
  })
})

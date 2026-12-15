import { describe, expect, it } from "vitest"
import { buildReport } from "../src/core/report.js"
import {
  cleanup,
  explicitFactory,
  Openfactories,
  workspace,
  writeGlobalFactory,
} from "./helpers.js"

describe("cross-session report", () => {
  it("groups persisted ledgers by factory and hash and shows the honesty ratio", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory({ name: "Coding" }))
      await core.command("coding", "s1")
      await core.handle({
        kind: "result",
        sessionID: "s1",
        callID: "c1",
        command: "npm test",
        exit: 0,
        output: "12 passed",
      })
      await core.factoryStep({ step: 4, status: "attested", note: "shown" }, "s1")
      await core.turnEnd("s1")

      await core.command("coding", "s2")
      host.advance(2_000)
      await core.turnEnd("s2")
      host.advance(2_000)
      await core.turnEnd("s2")
      host.advance(2_000)
      await core.turnEnd("s2")

      // A fresh core reads only persisted ledgers, as a later process would.
      const fresh = new Openfactories(host)
      await fresh.initialize()
      const report = await fresh.command("report", "s3")
      expect(report.output).toContain("2 sessions, 2 factory runs")
      expect(report.output).toContain("coding @")
      expect(report.output).toContain("explicit 2")
      expect(report.output).toContain("complete 1 (50%)")
      expect(report.output).toContain("incomplete 1 (50%)")
      expect(report.output).toContain("tests-green")
      expect(report.output).toContain("observed 1, attested 1")
      expect(report.output).toContain("50% attested")

      const json = await fresh.command("report --json", "s3")
      const parsed = JSON.parse(json.output ?? "{}")
      expect(parsed.sessions).toBe(2)
      expect(parsed.runs).toBe(2)
      expect(parsed.groups[0].activations).toBe(2)
    } finally {
      await cleanup({ root })
    }
  })

  it("builds an empty report when storage has no ledgers", () => {
    const report = buildReport([])
    expect(report.sessions).toBe(0)
    expect(report.runs).toBe(0)
    expect(report.groups).toEqual([])
  })
})

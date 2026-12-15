import { describe, expect, it } from "vitest"
import {
  cleanup,
  explicitFactory,
  factoryText,
  workspace,
  writeGlobalFactory,
} from "./helpers.js"

describe("ledger redaction", () => {
  it("redacts prompt-derived intent evidence in the persisted ledger", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "secret-intent",
        factoryText({
          name: "Secret intent",
          scope: "secret",
          intent: '    intent:\n      - regex: "secret=[^ ]+"\n',
          state: "",
        }),
      )
      await core.handle({
        kind: "prompt",
        sessionID: "s1",
        messageID: "m1",
        text: "please run with secret=hunter2",
        origin: "user",
      })
      const ledger = core.getLedger("s1")
      expect(ledger?.runs["secret-intent"]).toBeDefined()
      expect(ledger?.runs["secret-intent"]?.mode).toBe("intent")
      const persisted = JSON.stringify(host.storageMap.get("ledger/s1"))
      expect(persisted).not.toContain("hunter2")
      expect(persisted).toContain("<redacted>")
      expect(JSON.stringify(ledger)).not.toContain("hunter2")
    } finally {
      await cleanup({ root })
    }
  })

  it("redacts step notes and skip reasons without changing closing semantics", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory({ name: "Coding" }))
      await core.command("coding", "s1")
      const done = await core.factoryStep(
        { step: 1, status: "done", note: "used api_key=abcdef123456" },
        "s1",
      )
      expect(done.isError).toBeUndefined()
      const blocked = await core.factoryStep(
        { step: 2, status: "blocked", note: "Bearer abcdef123456" },
        "s1",
      )
      expect(blocked.isError).toBeUndefined()
      const skipped = await core.command('skip coding 3 --reason "password=hunter2"', "s1")
      expect(skipped.output).toContain("Recorded step 3")
      const attested = await core.factoryStep({ step: 4, status: "attested", note: "shown" }, "s1")
      expect(attested.isError).toBeUndefined()

      const ledger = core.getLedger("s1")
      expect(ledger?.runs.coding.steps["1"]?.status).toBe("done")
      expect(ledger?.runs.coding.steps["2"]?.status).toBe("blocked")
      expect(ledger?.runs.coding.steps["3"]?.status).toBe("skipped")
      expect(ledger?.runs.coding.steps["3"]?.evidenceKind).toBe("skipped")
      expect(ledger?.runs.coding.steps["4"]?.status).toBe("attested")

      const persisted = JSON.stringify(host.storageMap.get("ledger/s1"))
      const inMemory = JSON.stringify(ledger)
      for (const secret of ["abcdef123456", "hunter2"]) {
        expect(persisted).not.toContain(secret)
        expect(inMemory).not.toContain(secret)
      }
      expect(persisted).toContain("<redacted>")

      await core.turnEnd("s1")
      expect(host.prompts).toHaveLength(0)
      expect(core.getLedger("s1")?.runs.coding.outcome).toBe("complete")
    } finally {
      await cleanup({ root })
    }
  })
})

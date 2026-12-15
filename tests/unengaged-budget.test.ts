import { describe, expect, it } from "vitest"
import { Openfactories } from "../src/core/openfactories.js"
import { cleanup, factoryText, workspace, writeGlobalFactory } from "./helpers.js"

const ENGAGED_FACTORY_A = (scope = "code-style"): string =>
  factoryText({
    name: "Git publish",
    scope,
    intent: '    intent:\n      - phrases: ["commit"]\n',
    state: "",
    engage: '  openfactories/engage:\n    - on: shell\n      command: "(?i)git commit"\n',
  })

const ENGAGED_FACTORY_B = (scope = "code-style"): string =>
  factoryText({
    name: "Coding",
    scope,
    intent: '    intent:\n      - phrases: ["fix the bug"]\n',
    state: "",
  })

describe("unengaged run budget (ROB-18)", () => {
  it("closes an unengaged run as abandoned after the default timeout and frees its scope", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "git-publish", ENGAGED_FACTORY_A())
      await writeGlobalFactory(home, "coding", ENGAGED_FACTORY_B())

      await core.handle({
        kind: "prompt",
        sessionID: "s1",
        messageID: "m1",
        text: "commit",
        origin: "user",
      })
      const ledger = core.getLedger("s1")
      expect(ledger?.runs["git-publish"]).toBeDefined()
      expect(ledger?.runs["git-publish"]?.engaged).toBe(false)
      await core.contextInjection("s1")
      expect(core.getLedger("s1")?.runs["git-publish"]?.state).toBe("active")

      // The unengaged run still holds its scope, so the same-scope factory is a candidate.
      await core.handle({
        kind: "prompt",
        sessionID: "s1",
        messageID: "m2",
        text: "fix the bug",
        origin: "user",
      })
      expect(core.getLedger("s1")?.runs.coding).toBeUndefined()
      const codingCandidates = () =>
        core.getLedger("s1")?.candidates.filter((candidate) => candidate.id === "coding").length ??
        0
      expect(codingCandidates()).toBe(1)

      // Before the 30 minute budget expires, the run stays active and is not abandoned.
      host.advance(60_000)
      await core.turnEnd("s1")
      expect(core.getLedger("s1")?.runs["git-publish"]?.state).toBe("active")
      expect(core.getLedger("s1")?.runs["git-publish"]?.outcome).toBeUndefined()
      expect(host.prompts).toHaveLength(0)

      // Past the budget, turn end closes it as abandoned without a reminder.
      host.advance(1_800_000)
      await core.turnEnd("s1")
      expect(core.getLedger("s1")?.runs["git-publish"]?.state).toBe("closed")
      expect(core.getLedger("s1")?.runs["git-publish"]?.outcome).toBe("abandoned")
      expect(host.prompts).toHaveLength(0)
      expect(
        host.logs.some((entry) => {
          const fields = entry.fields as Record<string, unknown> | undefined
          return (
            fields?.decision === "close" &&
            fields?.reason === "unengaged timeout" &&
            fields?.outcome === "abandoned"
          )
        }),
      ).toBe(true)

      // The scope is free, so the retried prompt activates the other factory instead of becoming a candidate.
      await core.handle({
        kind: "prompt",
        sessionID: "s1",
        messageID: "m3",
        text: "fix the bug",
        origin: "user",
      })
      const run = core.getLedger("s1")?.runs.coding
      expect(run).toBeDefined()
      expect(run?.engaged).toBe(true)
      expect(codingCandidates()).toBe(1)
    } finally {
      await cleanup({ root })
    }
  })

  it("honors an explicit unengagedTimeoutMs option", async () => {
    const { root, home, host } = await workspace()
    try {
      const core = new Openfactories(host, { unengagedTimeoutMs: 1_000 })
      await core.initialize()
      await writeGlobalFactory(home, "git-publish", ENGAGED_FACTORY_A())

      await core.handle({
        kind: "prompt",
        sessionID: "s2",
        messageID: "m1",
        text: "commit",
        origin: "user",
      })
      expect(core.getLedger("s2")?.runs["git-publish"]?.engaged).toBe(false)

      host.advance(500)
      await core.turnEnd("s2")
      expect(core.getLedger("s2")?.runs["git-publish"]?.state).not.toBe("closed")

      host.advance(600)
      await core.turnEnd("s2")
      expect(core.getLedger("s2")?.runs["git-publish"]?.state).toBe("closed")
      expect(core.getLedger("s2")?.runs["git-publish"]?.outcome).toBe("abandoned")
    } finally {
      await cleanup({ root })
    }
  })
})

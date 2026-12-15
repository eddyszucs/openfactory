import { describe, expect, it } from "vitest"
import { cleanup, explicitFactory, workspace, writeGlobalFactory } from "./helpers.js"

describe("subagent evidence", () => {
  it("satisfies the parent's closing check from a delegated shell result", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory({ name: "Coding" }))
      await core.command("coding", "parent")
      host.parents.set("child", "parent")

      await core.handle({
        kind: "result",
        sessionID: "child",
        callID: "child-c1",
        command: "npm test",
        exit: 0,
        output: "12 passed",
      })
      expect(core.getLedger("child")).toBeUndefined()

      await core.factoryStep(
        { step: 4, status: "attested", note: "delegated diff reviewed" },
        "parent",
      )
      await core.turnEnd("parent")
      expect(host.prompts).toHaveLength(0)
      expect(core.getLedger("parent")?.runs.coding?.outcome).toBe("complete")
    } finally {
      await cleanup({ root })
    }
  })

  it("does not inject or trigger in the child session", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "coding",
        explicitFactory({
          name: "Coding",
          intent: '    intent:\n      - phrases: ["fix the bug"]\n',
        }),
      )
      host.parents.set("child", "parent")
      await core.handle({
        kind: "prompt",
        sessionID: "child",
        messageID: "m1",
        text: "fix the bug",
        origin: "user",
      })
      expect(core.getLedger("child")).toBeUndefined()
      expect(await core.contextInjection("child")).toBeNull()
    } finally {
      await cleanup({ root })
    }
  })

  it("produces a delegation brief with steps and closing checks", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory({ name: "Coding" }))
      await core.command("coding", "s1")
      const brief = await core.factoryBrief({}, "s1")
      expect(brief.isError).toBeUndefined()
      expect(brief.content).toContain("Delegation brief for coding")
      expect(brief.content).toContain("Steps:")
      expect(brief.content).toContain("tests-green")
      expect(brief.content).toContain("verify shell.result")
      expect(brief.content).toContain("diff-shown")
    } finally {
      await cleanup({ root })
    }
  })
})

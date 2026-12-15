import { describe, expect, it } from "vitest"
import { cleanup, explicitFactory, workspace, writeGlobalFactory } from "./helpers.js"

const closingFor = (id: string, output: string): string =>
  `  openfactories/closing:\n    - step: 3\n      id: ${id}\n      verify: { on: shell.result, output: ${JSON.stringify(output)} }\n`

describe("evidence store", () => {
  it("still closes a verify step when the matching text is within the output cap", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "coding",
        explicitFactory({
          name: "Coding",
          closing: closingFor("tests-green", "(?i)passed"),
          closingBody: "3. Run the tests.\n",
        }),
      )
      await core.command("coding", "s1")
      await core.handle({
        kind: "result",
        sessionID: "s1",
        callID: "c1",
        command: "npm test",
        exit: 0,
        output: `tests passed\n${"x".repeat(80_000)}`,
      })
      await core.turnEnd("s1")
      expect(host.prompts).toHaveLength(0)
      expect(core.getLedger("s1")?.runs.coding?.outcome).toBe("complete")
    } finally {
      await cleanup({ root })
    }
  })

  it("redacts secrets before storing evidence so a secret cannot satisfy a verify step", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "coding",
        explicitFactory({
          name: "Coding",
          closing: closingFor("secret-check", "hunter2"),
          closingBody: "3. Run the tests.\n",
        }),
      )
      await core.command("coding", "s1")
      await core.handle({
        kind: "result",
        sessionID: "s1",
        callID: "c1",
        command: "cat .env",
        exit: 0,
        output: "password=hunter2",
      })
      await core.turnEnd("s1")
      expect(host.prompts).toHaveLength(1)
      expect(host.prompts[0]?.text).toContain("secret-check")
      expect(core.getLedger("s1")?.runs.coding).toBeDefined()
      expect(core.getLedger("s1")?.runs.coding?.outcome).not.toBe("complete")
    } finally {
      await cleanup({ root })
    }
  })

  it("does not mutate the caller's event when sanitizing the stored copy", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "coding",
        explicitFactory({
          name: "Coding",
          closing: closingFor("tests-green", "(?i)passed"),
          closingBody: "3. Run the tests.\n",
        }),
      )
      await core.command("coding", "s1")
      const output = `passed password=hunter2 ${"x".repeat(80_000)}`
      const event = {
        kind: "result" as const,
        sessionID: "s1",
        callID: "c1",
        command: "npm test",
        exit: 0,
        output,
      }
      await core.handle(event)
      expect(event.output).toBe(output)
      expect(event.command).toBe("npm test")
    } finally {
      await cleanup({ root })
    }
  })
})

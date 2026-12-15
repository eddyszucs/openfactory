import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  cleanup,
  factoryText,
  workspace,
  writeBuiltinFactory,
  writeRepoFactory,
} from "./helpers.js"

const newFactoryText = await fs.readFile(path.resolve("factories/metafactory-new/SKILL.md"), "utf8")
const mineFactoryText = await fs.readFile(
  path.resolve("factories/metafactory-mine/SKILL.md"),
  "utf8",
)

describe("metafactory commands", () => {
  it("offers the eight-question form and activates metafactory-new", async () => {
    const { root, builtin, core } = await workspace()
    try {
      await writeBuiltinFactory(builtin, "metafactory-new", newFactoryText)
      const result = await core.command("new", "s1")
      expect(result.form?.fields).toHaveLength(8)
      expect(result.prompt).toContain("at most eight questions")
      expect(core.getLedger("s1")?.runs["metafactory-new"]?.mode).toBe("explicit")
    } finally {
      await cleanup({ root })
    }
  })

  it("builds a trace and replays a draft against it", async () => {
    const { root, builtin, core } = await workspace()
    try {
      await writeBuiltinFactory(builtin, "metafactory-mine", mineFactoryText)
      await core.handle({
        kind: "prompt",
        sessionID: "s1",
        messageID: "m1",
        text: "fix the bug in the parser",
        origin: "user",
      })
      await core.handle({
        kind: "tool",
        sessionID: "s1",
        callID: "c1",
        tool: "edit",
        phase: "before",
        paths: ["src/index.ts"],
      })
      await core.handle({
        kind: "result",
        sessionID: "s1",
        callID: "c2",
        command: "npm test",
        exit: 0,
        output: "passed",
      })
      const mined = await core.command("mine", "s1")
      expect(mined.prompt).toContain("<trace>")
      expect(mined.prompt).toContain("fix the bug in the parser")
      expect(core.getLedger("s1")?.runs["metafactory-mine"]?.mode).toBe("explicit")

      await writeRepoFactory(
        root,
        "parser-fix",
        factoryText({
          name: "Parser fix",
          scope: "parser-fix",
          intent: '    intent:\n      - phrases: ["fix the bug"]\n',
          closing:
            '  openfactories/closing:\n    - step: 3\n      id: tests-green\n      verify: { on: shell.result, command: "(?i)npm test", exit: 0 }\n    - step: 4\n      id: diff-shown\n      attest: true\n',
        }),
      )
      const checked = await core.command("check parser-fix", "s1")
      expect(checked.output).toContain("replay against last /factory mine trace: ok")
    } finally {
      await cleanup({ root })
    }
  })
})

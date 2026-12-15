import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { checkFactoryLibrary } from "../src/core/check.js"
import { parseTraceJsonl } from "../src/core/trace/trace.js"
import { cleanup, factoryText, workspace, writeRepoFactory } from "./helpers.js"

const trace = [
  JSON.stringify({
    at: 1,
    kind: "prompt",
    summary: "fix the bug in the parser",
    data: { origin: "user" },
  }),
  JSON.stringify({
    at: 2,
    kind: "tool",
    summary: "edit before src/index.ts",
    data: { callID: "c1", tool: "edit", phase: "before", paths: ["src/index.ts"] },
  }),
  JSON.stringify({
    at: 3,
    kind: "result",
    summary: "npm test -> exit 0",
    data: { callID: "c2", command: "npm test", exit: 0, output: "passed" },
  }),
].join("\n")

async function writeFixture(root: string, id: string, name: string, text: string): Promise<void> {
  const directory = path.join(root, ".agents", "factories", id, "tests")
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, name), `${text}\n`, "utf8")
}

describe("openfactories check", () => {
  it("lints a repo factory and replays its JSONL fixture", async () => {
    const { root } = await workspace()
    try {
      await writeRepoFactory(root, "coding", factoryText())
      await writeFixture(root, "coding", "fix.jsonl", trace)
      const result = await checkFactoryLibrary(path.join(root, ".agents", "factories"))
      expect(result.ok).toBe(true)
      expect(result.factories).toBe(1)
      expect(result.fixtures).toBe(1)
      expect(result.findings.filter((finding) => finding.level === "error")).toEqual([])
      expect(result.findings.some((finding) => finding.message.includes("attestation"))).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("reports a lint error in a factory file", async () => {
    const { root } = await workspace()
    try {
      await writeRepoFactory(
        root,
        "coding",
        factoryText({ intent: '    intent:\n      - regex: "["\n' }),
      )
      const result = await checkFactoryLibrary(path.join(root, ".agents", "factories"))
      expect(result.ok).toBe(false)
      expect(result.findings.some((finding) => finding.rule === "intent-regex")).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("reports a malformed fixture with a line number", async () => {
    const { root } = await workspace()
    try {
      await writeRepoFactory(root, "coding", factoryText())
      await writeFixture(root, "coding", "broken.jsonl", '{"at": 1, "kind": "prompt"')
      const result = await checkFactoryLibrary(path.join(root, ".agents", "factories"))
      expect(result.ok).toBe(false)
      expect(
        result.findings.some(
          (finding) => finding.rule === "fixture-jsonl" && finding.message.includes("line 1"),
        ),
      ).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("exports a session trace as a JSONL fixture", async () => {
    const { root, core } = await workspace()
    try {
      await core.handle({
        kind: "prompt",
        sessionID: "s1",
        messageID: "m1",
        text: "fix the bug",
        origin: "user",
      })
      const file = path.join(root, "trace.jsonl")
      const result = await core.command(`export ${file}`, "s1")
      expect(result.output).toContain("Wrote 1 redacted trace events")
      const parsed = parseTraceJsonl(await fs.readFile(file, "utf8"))
      expect(parsed.errors).toEqual([])
      expect(parsed.events[0]?.kind).toBe("prompt")
    } finally {
      await cleanup({ root })
    }
  })

  it("reports a replay trigger that never fires", async () => {
    const { root } = await workspace()
    try {
      await writeRepoFactory(
        root,
        "coding",
        factoryText({ intent: '    intent:\n      - phrases: ["deploy"]\n', state: "" }),
      )
      await writeFixture(root, "coding", "unrelated.jsonl", trace)
      const result = await checkFactoryLibrary(path.join(root, ".agents", "factories"))
      expect(result.ok).toBe(false)
      expect(result.findings.some((finding) => finding.message.includes("no draft trigger"))).toBe(
        true,
      )
    } finally {
      await cleanup({ root })
    }
  })
})

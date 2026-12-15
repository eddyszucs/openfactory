import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import entry from "../src/index.js"
import {
  cleanup,
  explicitFactory,
  factoryText,
  workspace,
  writeGlobalFactory,
  writeRepoConfig,
  writeRepoFactory,
} from "./helpers.js"

const HARNESS_IMPORT = /from\s+["'](?:@opencode\/plugin|@opencode-ai\/plugin)["']/

function sourceFiles(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...sourceFiles(full))
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full)
  }
  return files
}

/**
 * Invariants from AGENTS.md and docs/specsheet.md that currently hold. These are
 * deliberately narrow and literal: they are the tripwire for every later fix,
 * not a replacement for the feature tests. A failing case here means a change
 * weakened a rule the project promises not to weaken.
 */
describe("invariants", () => {
  it("keeps src/core free of harness imports", () => {
    const files = sourceFiles(path.join(process.cwd(), "src", "core"))
    expect(files.length).toBeGreaterThan(10)
    const offenders = files.filter((file) => HARNESS_IMPORT.test(readFileSync(file, "utf8")))
    expect(offenders).toEqual([])
  })

  it("exports the V2 plugin and the V1 server from one entrypoint", () => {
    const plugin = entry as unknown as { id?: string; setup?: unknown; server?: unknown }
    expect(plugin.id).toBe("openfactories")
    expect(typeof plugin.setup).toBe("function")
    expect(typeof plugin.server).toBe("function")
  })

  it("does not let a repository grant itself trust through config", async () => {
    const { root, core } = await workspace()
    try {
      await writeRepoFactory(root, "coding", explicitFactory())
      await writeRepoConfig(root, { approve: ["coding"], trust: ["coding"] })
      await core.command("list", "s")
      expect(core.registry.get("coding")?.trusted).toBe(false)
      expect(core.registry.get("coding")?.usable).toBe(false)
    } finally {
      await cleanup({ root })
    }
  })

  it("invalidates a repo approval when the factory content changes", async () => {
    const { root, core } = await workspace()
    try {
      await writeRepoFactory(root, "coding", explicitFactory({ body: "Original body." }))
      await core.command("list", "s")
      const approved = await core.command("approve coding", "s")
      expect(approved.output).toContain("Approved")
      const approvedHash = core.registry.get("coding")?.hash
      expect(core.registry.get("coding")?.trusted).toBe(true)

      await writeRepoFactory(root, "coding", explicitFactory({ body: "Changed body." }))
      await core.command("list", "s")
      const changed = core.registry.get("coding")
      expect(changed?.hash).not.toBe(approvedHash)
      expect(changed?.trusted).toBe(false)

      const refused = await core.command("coding", "s")
      expect(refused.prompt).toBeUndefined()
      expect(refused.output).toContain("has not been approved")

      await core.command("approve coding", "s")
      expect(core.registry.get("coding")?.trusted).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("closes a verify closing step only on observed evidence", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s1")

      await core.factoryStep({ step: 3, status: "done", note: "trust me" }, "s1")
      await core.turnEnd("s1")
      expect(host.prompts).toHaveLength(1)
      expect(host.prompts[0]?.text).toContain("tests-green")
      expect(core.getLedger("s1")?.runs.coding).toBeDefined()
      expect(core.getLedger("s1")?.runs.coding?.state).not.toBe("closed")

      await core.handle({
        kind: "result",
        sessionID: "s1",
        callID: "c1",
        command: "npm test",
        exit: 0,
        output: "passed",
      })
      await core.factoryStep({ step: 4, status: "attested", note: "diff shown" }, "s1")
      host.advance(2_000)
      await core.turnEnd("s1")
      expect(core.getLedger("s1")?.runs.coding?.outcome).toBe("complete")
    } finally {
      await cleanup({ root })
    }
  })

  it("refuses to inject or trigger in a child session", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "coding",
        explicitFactory({ intent: '    intent:\n      - phrases: ["fix the bug"]\n' }),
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

  it("records /factory off as abandoned", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s1")
      const result = await core.command("off coding", "s1")
      expect(result.output).toContain("abandoned")
      const run = core.getLedger("s1")?.runs.coding
      expect(run?.state).toBe("closed")
      expect(run?.outcome).toBe("abandoned")
    } finally {
      await cleanup({ root })
    }
  })

  it("does not re-arm a closed run from a state trigger", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", factoryText({ intent: "" }))
      await core.command("coding", "s1")
      await core.command("off coding", "s1")
      await core.handle({
        kind: "tool",
        sessionID: "s1",
        callID: "call-2",
        tool: "edit",
        phase: "before",
        paths: ["src/index.ts"],
      })
      const ledger = core.getLedger("s1")
      expect(ledger?.runs.coding?.state).toBe("closed")
      expect(ledger?.candidates.some((candidate) => candidate.id === "coding")).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("caps reminders at two and closes the run as incomplete", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s1")
      await core.turnEnd("s1")
      host.advance(2_000)
      await core.turnEnd("s1")
      host.advance(2_000)
      await core.turnEnd("s1")
      expect(host.prompts).toHaveLength(2)
      expect(core.getLedger("s1")?.runs.coding?.outcome).toBe("incomplete")
    } finally {
      await cleanup({ root })
    }
  })
})

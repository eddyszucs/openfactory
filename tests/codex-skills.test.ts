import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { syncFactorySkills } from "../src/adapters/codex/skills.js"
import type { Factory } from "../src/core/types.js"
import { cleanup, workspace } from "./helpers.js"

function factory(id: string, overrides: Partial<Factory> = {}): Factory {
  return {
    id,
    layer: "builtin",
    source: { path: `/builtin/${id}/SKILL.md`, directory: `/builtin/${id}` },
    name: id,
    description: `Description for ${id}.`,
    body: `## Steps\n1. Do ${id}.`,
    fileText: "",
    hash: `hash-${id}`,
    fullHash: "a".repeat(64),
    autoinvoke: false,
    scope: id,
    stage: "work",
    intent: [],
    state: [],
    engage: [],
    closing: [],
    requires: [],
    budget: {},
    steps: [],
    lint: [],
    valid: true,
    trusted: true,
    usable: true,
    ...overrides,
  }
}

describe("Codex generated skills", () => {
  it("writes, updates and removes generated skills without touching user directories", async () => {
    const base = await workspace()
    const skillsRoot = path.join(path.dirname(base.root), "skills")
    try {
      const first = await syncFactorySkills([factory("coding"), factory("release")], { skillsRoot })
      expect(first.written.sort()).toEqual(["coding", "release"])
      const skill = await fs.readFile(
        path.join(skillsRoot, "openfactories-coding", "SKILL.md"),
        "utf8",
      )
      expect(skill).toContain('name: "openfactories-coding"')
      expect(skill).toContain("## Steps")

      const second = await syncFactorySkills([factory("coding", { description: "Updated." })], {
        skillsRoot,
      })
      expect(second.removed).toEqual(["openfactories-release"])
      const updated = await fs.readFile(
        path.join(skillsRoot, "openfactories-coding", "SKILL.md"),
        "utf8",
      )
      expect(updated).toContain("Updated.")

      const userDirectory = path.join(skillsRoot, "openfactories-manual")
      await fs.mkdir(userDirectory, { recursive: true })
      await fs.writeFile(path.join(userDirectory, "SKILL.md"), "user owned", "utf8")
      const third = await syncFactorySkills([factory("manual")], { skillsRoot })
      expect(third.skipped.some((entry) => entry.id === "manual")).toBe(true)
      expect(await fs.readFile(path.join(userDirectory, "SKILL.md"), "utf8")).toBe("user owned")
    } finally {
      await cleanup(base)
    }
  })

  it("skips untrusted repo factories", async () => {
    const base = await workspace()
    const skillsRoot = path.join(path.dirname(base.root), "skills")
    try {
      const result = await syncFactorySkills(
        [factory("repo-only", { layer: "repo", trusted: false })],
        { skillsRoot },
      )
      expect(result.written).toEqual([])
      expect(result.skipped[0]?.reason).toContain("untrusted")
    } finally {
      await cleanup(base)
    }
  })
})

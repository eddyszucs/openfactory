import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { checkFactoryLibrary } from "../src/core/check.js"
import { parseFactory } from "../src/core/factory/parse.js"

describe("shipped factories", () => {
  it("lint clean", async () => {
    const root = path.resolve("factories")
    const entries = await fs.readdir(root, { withFileTypes: true })
    const files = entries.filter((entry) => entry.isDirectory())
    expect(files.length).toBeGreaterThanOrEqual(2)
    for (const entry of files) {
      const file = path.join(root, entry.name, "SKILL.md")
      const text = await fs.readFile(file, "utf8")
      const factory = parseFactory({
        id: entry.name,
        layer: "builtin",
        source: { path: file, directory: path.dirname(file) },
        fileText: text,
      })
      expect(factory.lint.filter((finding) => finding.level === "error"), entry.name).toEqual([])
      expect(factory.valid, entry.name).toBe(true)
      expect(factory.closing.length, entry.name).toBeGreaterThan(0)
    }
  })

  it("replays the shipped fixtures", async () => {
    const result = await checkFactoryLibrary(path.resolve("factories"), { layer: "builtin" })
    expect(result.ok).toBe(true)
    expect(result.fixtures).toBeGreaterThan(0)
  })
})

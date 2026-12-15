import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { parseFactory } from "../src/core/factory/parse.js"
import { migrateLedger, runFactory } from "../src/core/ledger/ledger.js"
import { factoryText } from "./helpers.js"

const source = (id: string) => ({ path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` })

function parse(text = factoryText()) {
  return parseFactory({ id: "coding", layer: "global", source: source("coding"), fileText: text })
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

const ALL_KEYS_FACTORY = () =>
  factoryText({
    requires: ["commands.test"],
    engage: "  openfactories/engage:\n    - on: tool\n      tools: [edit]\n",
  }).replace(
    "  openfactories/closing:",
    "  openfactories/budget:\n    maxTokens: 1200\n  openfactories/closing:",
  )

describe("frontmatter field extensibility", () => {
  it("warns on an unknown openfactories namespace key without invalidating the factory", () => {
    const text = factoryText().replace(
      "  openfactories/scope:",
      "  openfactories/triggerz: true\n  openfactories/scope:",
    )
    const factory = parse(text)
    expect(factory.valid).toBe(true)
    const findings = factory.lint.filter((finding) => finding.rule === "metadata-unknown")
    expect(
      findings.some(
        (finding) => finding.level === "warning" && finding.message.includes("openfactories/triggerz"),
      ),
    ).toBe(true)
  })

  it("accepts every known openfactories key and the legacy opencode/autoinvoke alias without unknown-key warnings", () => {
    const factory = parse(ALL_KEYS_FACTORY())
    expect(factory.valid).toBe(true)
    expect(factory.lint.filter((finding) => finding.rule === "metadata-unknown")).toEqual([])
    expect(factory.autoinvoke).toBe(false)
  })

  it("keeps shipped factories free of unknown metadata warnings", async () => {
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
      expect(
        factory.lint.filter((finding) => finding.rule === "metadata-unknown"),
        entry.name,
      ).toEqual([])
    }
  })

  it("runFactory snapshots every factory key and copies nested arrays", () => {
    const factory = parse(ALL_KEYS_FACTORY())
    const snapshot = runFactory(factory) as unknown as Record<string, unknown>
    for (const key of Object.keys(factory)) {
      expect(Object.prototype.hasOwnProperty.call(snapshot, key), key).toBe(true)
    }

    const copied = runFactory(factory)
    const before = clone(copied)
    factory.steps.push({ number: 99, text: "extra", section: "steps" })
    factory.closing.push({ step: 100, id: "extra", attest: true })
    factory.engage.push({ on: "tool", tools: ["write"] })
    factory.state.push({ on: "tool", tools: ["write"] })
    factory.intent.push({ phrases: ["extra"] })
    factory.requires.push("commands.build")
    factory.lint.push({ level: "warning", rule: "extra", message: "extra" })
    expect(copied.steps).toHaveLength(before.steps.length)
    expect(copied.closing).toHaveLength(before.closing.length)
    expect(copied.engage).toHaveLength(before.engage.length)
    expect(copied.state).toHaveLength(before.state.length)
    expect(copied.intent).toHaveLength(before.intent.length)
    expect(copied.requires).toHaveLength(before.requires.length)
    expect(copied.lint).toHaveLength(before.lint.length)
  })

  it("migrateLedger round-trip preserves the full factory snapshot key set", () => {
    const factory = parse(ALL_KEYS_FACTORY())
    const snapshot = {
      ...runFactory(factory),
      fileText: factory.fileText,
      budget: factory.budget,
      source: factory.source,
      futureField: { enabled: true, tags: ["a", "b"] },
    }
    const storedLedger = clone({
      version: 1,
      sessionID: "s1",
      order: ["coding"],
      runs: {
        coding: {
          factory: snapshot,
          mode: "explicit",
          evidence: { rule: "explicit", detail: "load", at: 1, mode: "explicit" },
          state: "active",
          engaged: true,
          steps: {},
          injections: 1,
          reminders: 0,
          activatedAt: 1,
          fullUntil: 1,
        },
      },
      candidates: [],
      promptKeys: [],
    })
    const migrated = migrateLedger(storedLedger, "s1")
    expect(migrated).toBeDefined()
    const restored = migrated?.runs.coding?.factory as unknown as Record<string, unknown>
    expect(restored).toBeDefined()
    for (const key of Object.keys(snapshot)) {
      expect(Object.prototype.hasOwnProperty.call(restored, key), key).toBe(true)
    }
    expect(restored.fileText).toBe(factory.fileText)
    expect(restored.budget).toEqual(factory.budget)
    expect(restored.source).toEqual(factory.source)
    expect(restored.futureField).toEqual({ enabled: true, tags: ["a", "b"] })
  })
})

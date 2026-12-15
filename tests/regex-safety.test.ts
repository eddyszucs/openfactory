import { describe, expect, it } from "vitest"
import { parseFactory } from "../src/core/factory/parse.js"
import { compilePattern } from "../src/core/regex.js"
import { factoryText } from "./helpers.js"

const source = (id: string) => ({ path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` })

describe("regex length safety", () => {
  it("rejects patterns longer than 512 characters", () => {
    const compiled = compilePattern("a".repeat(513))
    expect("error" in compiled).toBe(true)
    if ("error" in compiled) {
      expect(compiled.error).toBe("pattern is longer than 512 characters")
    }
  })

  it("compiles a pattern at the 512-character boundary", () => {
    const compiled = compilePattern("a".repeat(512))
    expect("error" in compiled).toBe(false)
    if (!("error" in compiled)) {
      expect(compiled.regex.test("a".repeat(512))).toBe(true)
    }
  })

  it("still compiles a normal short pattern", () => {
    const compiled = compilePattern("(?i)\\b(refactor)\\b")
    expect("error" in compiled).toBe(false)
    if (!("error" in compiled)) {
      expect(compiled.regex.test("REFACTOR this")).toBe(true)
    }
  })

  it("warns but keeps a factory valid when an intent regex is too long", () => {
    const long = "a".repeat(513)
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText({
        intent: `    intent:\n      - regex: "${long}"\n`,
      }),
    })
    expect(factory.valid).toBe(true)
    expect(factory.lint.filter((finding) => finding.level === "error")).toEqual([])
    expect(
      factory.lint.some(
        (finding) => finding.level === "warning" && finding.rule === "pattern-length",
      ),
    ).toBe(true)
  })

  it("warns but keeps a factory valid when a state predicate command is too long", () => {
    const long = "a".repeat(513)
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText({
        state: `    state:\n      - id: long-command\n        on: shell\n        command: "${long}"\n`,
      }),
    })
    expect(factory.valid).toBe(true)
    expect(factory.lint.filter((finding) => finding.level === "error")).toEqual([])
    expect(
      factory.lint.some(
        (finding) => finding.level === "warning" && finding.rule === "pattern-length",
      ),
    ).toBe(true)
  })

  it("warns for an over-long requirement vcs branch regex", () => {
    const long = "a".repeat(513)
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText({
        state:
          "    state:\n      - id: branch-check\n        on: tool\n        tools: [edit]\n" +
          `        require:\n          - vcs:\n              branch: "${long}"\n`,
      }),
    })
    expect(factory.valid).toBe(true)
    expect(factory.lint.filter((finding) => finding.level === "error")).toEqual([])
    expect(
      factory.lint.some(
        (finding) => finding.level === "warning" && finding.rule === "pattern-length",
      ),
    ).toBe(true)
  })

  it("does not warn for a normal factory", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText(),
    })
    expect(factory.valid).toBe(true)
    expect(factory.lint.some((finding) => finding.rule === "pattern-length")).toBe(false)
  })
})

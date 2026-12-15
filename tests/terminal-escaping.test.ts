// biome-ignore-all lint/suspicious/noControlCharactersInRegex: tests intentionally construct terminal control characters
import { describe, expect, it } from "vitest"
import type { CheckResult } from "../src/core/check.js"
import { renderCheckResult } from "../src/core/check.js"
import { parseFactory } from "../src/core/factory/parse.js"
import type { FactoryRegistry } from "../src/core/factory/registry.js"
import { renderList } from "../src/core/render.js"
import * as text from "../src/core/text.js"
import type { Factory } from "../src/core/types.js"
import { explicitFactory } from "./helpers.js"

// Resolve dynamically so the pre-fix suite still exercises the output boundaries
// instead of failing everything at module import.
function sanitizeTerminal(value: string): string {
  const fn = (text as unknown as { sanitizeTerminal?: (input: string) => string }).sanitizeTerminal
  if (typeof fn !== "function") throw new TypeError("sanitizeTerminal is not exported")
  return fn(value)
}

const RAW_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/
const ESC = "\u001b"

describe("terminal escaping", () => {
  it("strips ANSI CSI/OSC sequences and control characters but keeps newlines and tabs", () => {
    const input = `head${ESC}[31mred${ESC}[0m\nrow\tcol${ESC}]0;title\u0007${ESC}(Btail\u0000\u000b\u000c\u007f\u000e`
    const cleaned = sanitizeTerminal(input)
    expect(cleaned).toBe("headred\nrow\tcoltail")
    expect(cleaned).not.toContain(ESC)
    expect(cleaned).not.toMatch(RAW_CONTROL)
  })

  it("sanitizes factory ids embedded in parseFactory lint messages", () => {
    const id = `evil${ESC}[2Jid`
    const factory = parseFactory({
      id,
      layer: "global",
      source: { path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` },
      fileText: explicitFactory(),
    })
    const finding = factory.lint.find((entry) => entry.rule === "id")
    expect(finding).toBeDefined()
    const message = finding?.message ?? ""
    expect(message).not.toContain(ESC)
    expect(message).not.toContain(ESC + "]")
    expect(message).not.toMatch(RAW_CONTROL)
    expect(message).toContain("evilid")
  })

  it("sanitizes renderCheckResult findings while preserving lines", () => {
    const result: CheckResult = {
      ok: false,
      factories: 1,
      fixtures: 0,
      findings: [
        {
          factory: `bad${ESC}[2Jid`,
          file: `path${ESC}]0;pwned\u0007/file.ts`,
          level: "error",
          rule: "id",
          message: `bad${ESC}[31mmessage${ESC}[0m`,
        },
      ],
    }
    const output = renderCheckResult(result)
    expect(output).not.toContain(ESC)
    expect(output).not.toContain("pwned")
    expect(output).not.toMatch(RAW_CONTROL)
    expect(output.split("\n")).toHaveLength(3)
    expect(output).toContain("badid")
    expect(output).toContain("path/file.ts")
    expect(output).toContain("badmessage")
  })

  it("sanitizes renderList ids and paths while preserving lines", () => {
    const factory = {
      id: `evil${ESC}[2Jrepo`,
      layer: "repo",
      scope: "code-style",
      stage: "work",
      intent: [],
      state: [],
      trusted: false,
      usable: false,
      unusableReason: `lint${ESC}[31m`,
      lint: [{ level: "error", rule: "id", message: `bad${ESC}[2J` }],
    } as unknown as Factory
    const registry = { all: () => [factory] } as unknown as FactoryRegistry
    const output = renderList(registry, `repo${ESC}[31m`, `global${ESC}]0;title\u0007`)
    expect(output).not.toContain(ESC)
    expect(output).not.toContain("title")
    expect(output).not.toMatch(RAW_CONTROL)
    expect(output).toContain("evilrepo")
    expect(output).toContain("repo:   repo")
    expect(output).toContain("global: global")
    expect(output).toContain("unusable (lint)")
    expect(output).toContain("\n")
  })
})

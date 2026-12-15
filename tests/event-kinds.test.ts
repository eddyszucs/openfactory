import { describe, expect, it } from "vitest"
import { parseFactory } from "../src/core/factory/parse.js"
import { evaluatePredicate } from "../src/core/triggers/state.js"
import type { Observed, Predicate } from "../src/core/types.js"
import { OBSERVED_KINDS, PREDICATE_KINDS } from "../src/core/types.js"
import { cleanup, factoryText, workspace, writeGlobalFactory } from "./helpers.js"

const context = { projectRoot: "/repo", config: {} }

describe("event kind registries", () => {
  it("exports the observed and predicate kinds", () => {
    expect([...OBSERVED_KINDS]).toEqual([
      "prompt",
      "tool",
      "shell",
      "result",
      "vcs",
      "turn",
      "factory",
    ])
    expect([...PREDICATE_KINDS]).toEqual(["tool", "shell", "shell.result", "vcs"])
  })

  it("returns null for an unknown predicate on", () => {
    const event: Observed = {
      kind: "tool",
      sessionID: "s",
      callID: "c1",
      tool: "edit",
      phase: "before",
      paths: ["src/index.ts"],
    }
    const unknown = { on: "future-kind" } as unknown as Predicate
    expect(evaluatePredicate(unknown, event, context)).toBeNull()
    // A prototype key must not resolve to Object.prototype.toString.
    const prototypeKey = { on: "toString" } as unknown as Predicate
    expect(evaluatePredicate(prototypeKey, event, context)).toBeNull()
  })

  it("warns on an unknown observed event kind without throwing", async () => {
    const { root, host, core } = await workspace()
    try {
      await expect(
        core.handle({ kind: "future-kind", sessionID: "s1", detail: "new shape" } as never),
      ).resolves.toBeUndefined()
      expect(
        host.logs.some(
          (entry) =>
            entry.level === "warn" &&
            entry.message.includes("unknown") &&
            entry.message.includes("future-kind"),
        ),
      ).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("keeps known handlers working", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "coding",
        factoryText({ intent: '    intent:\n      - phrases: ["fix the bug"]\n' }),
      )
      await core.handle({
        kind: "prompt",
        sessionID: "s1",
        messageID: "m1",
        text: "please fix the bug",
        origin: "user",
      })
      expect(core.getLedger("s1")?.runs.coding?.mode).toBe("intent")

      await core.handle({ kind: "turn", sessionID: "s1", phase: "start" })
      expect(core.getLedger("s1")?.turn).toBe(1)
      expect(core.getLedger("s1")?.lastInterrupted).toBe(false)

      await core.handle({
        kind: "tool",
        sessionID: "s1",
        callID: "call-1",
        tool: "edit",
        phase: "before",
        paths: ["src/index.ts"],
      })
      expect(core.trace.get("s1").map((entry) => entry.kind)).toEqual(
        expect.arrayContaining(["prompt", "turn", "tool"]),
      )
    } finally {
      await cleanup({ root })
    }
  })

  it("rejects unknown predicate kinds when parsing a factory and accepts valid ones", () => {
    const source = { path: "/tmp/event-kinds/SKILL.md", directory: "/tmp/event-kinds" }
    const unknown = parseFactory({
      id: "event-kinds",
      layer: "global",
      source,
      fileText: factoryText({ state: "    state:\n      - id: future\n        on: future-kind\n" }),
    })
    expect(unknown.valid).toBe(false)
    expect(
      unknown.lint.some((finding) => finding.level === "error" && finding.rule === "trigger-on"),
    ).toBe(true)

    const state = [
      "    state:\n",
      "      - id: tool-kind\n        on: tool\n",
      "      - id: shell-kind\n        on: shell\n",
      "      - id: result-kind\n        on: shell.result\n",
      "      - id: vcs-kind\n        on: vcs\n",
    ].join("")
    const valid = parseFactory({
      id: "event-kinds",
      layer: "global",
      source,
      fileText: factoryText({ state }),
    })
    expect(valid.valid).toBe(true)
    expect(valid.state.map((predicate) => predicate.on)).toEqual([...PREDICATE_KINDS])
  })
})

import { describe, expect, it } from "vitest"
import { parseFactory } from "../src/core/factory/parse.js"
import { INTERVIEW_QUESTIONS, replayDraft } from "../src/core/metafactory/metafactory.js"
import type { TraceEvent } from "../src/core/trace/trace.js"
import { explicitFactory } from "./helpers.js"

const source = (id: string) => ({ path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` })

const trace: TraceEvent[] = [
  { at: 1, kind: "prompt", summary: "fix the bug in the parser", data: { origin: "user" } },
  {
    at: 2,
    kind: "tool",
    summary: "edit before src/index.ts",
    data: { callID: "c1", tool: "edit", phase: "before", paths: ["src/index.ts"] },
  },
  {
    at: 3,
    kind: "result",
    summary: "npm test -> exit 0",
    data: { callID: "c2", command: "npm test", exit: 0, output: "passed" },
  },
]

describe("metafactory", () => {
  it("caps the interview at eight questions", () => {
    expect(INTERVIEW_QUESTIONS.length).toBeLessThanOrEqual(8)
  })

  it("accepts a draft whose trigger and closing step are in the trace", () => {
    const factory = parseFactory({
      id: "parser-fix",
      layer: "global",
      source: source("parser-fix"),
      fileText: explicitFactory({
        name: "Parser fix",
        scope: "parser-fix",
        intent: '    intent:\n      - phrases: ["fix the bug"]\n',
        closing:
          '  openfactories/closing:\n    - step: 3\n      id: tests-green\n      verify: { on: shell.result, command: "(?i)npm test", exit: 0 }\n    - step: 4\n      id: diff-shown\n      attest: true\n',
      }),
    })
    const result = replayDraft(factory, trace, {
      config: {},
      projectRoot: "/repo",
      activeScopes: [],
    })
    expect(result.findings.filter((finding) => finding.level === "error")).toHaveLength(0)
    expect(result.ok).toBe(true)
  })

  it("rejects a draft whose trigger never fires", () => {
    const factory = parseFactory({
      id: "deploy",
      layer: "global",
      source: source("deploy"),
      fileText: explicitFactory({
        name: "Deploy",
        scope: "deploy",
        intent: '    intent:\n      - phrases: ["ship to production"]\n',
      }),
    })
    const result = replayDraft(factory, trace, {
      config: {},
      projectRoot: "/repo",
      activeScopes: [],
    })
    expect(result.ok).toBe(false)
    expect(result.findings.some((finding) => finding.message.includes("no draft trigger"))).toBe(
      true,
    )
  })

  it("rejects a closing step the trace cannot satisfy", () => {
    const factory = parseFactory({
      id: "parser-fix",
      layer: "global",
      source: source("parser-fix"),
      fileText: explicitFactory({
        name: "Parser fix",
        scope: "parser-fix",
        intent: '    intent:\n      - phrases: ["fix the bug"]\n',
        closing:
          '  openfactories/closing:\n    - step: 3\n      id: ci-green\n      verify: { on: shell.result, command: "(?i)gh run", exit: 0 }\n',
        closingBody: "3. Wait for CI.\n",
      }),
    })
    const result = replayDraft(factory, trace, {
      config: {},
      projectRoot: "/repo",
      activeScopes: [],
    })
    expect(result.ok).toBe(false)
    expect(result.findings.some((finding) => finding.message.includes("ci-green"))).toBe(true)
  })

  it("rejects a duplicated active scope unless it is an alternative", () => {
    const factory = parseFactory({
      id: "parser-fix",
      layer: "global",
      source: source("parser-fix"),
      fileText: explicitFactory({
        name: "Parser fix",
        scope: "code-style",
        intent: '    intent:\n      - phrases: ["fix the bug"]\n',
      }),
    })
    const rejected = replayDraft(factory, trace, {
      config: {},
      projectRoot: "/repo",
      activeScopes: ["code-style"],
    })
    expect(rejected.ok).toBe(false)
    const allowed = replayDraft(factory, trace, {
      config: {},
      projectRoot: "/repo",
      activeScopes: ["code-style"],
      alternative: true,
    })
    expect(allowed.findings.some((finding) => finding.message.includes("duplicates"))).toBe(false)
  })
})

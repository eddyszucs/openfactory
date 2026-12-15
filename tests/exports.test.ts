import { describe, expect, it } from "vitest"
import * as core from "../src/core/index.js"
import entry, * as root from "../src/index.js"

describe("package and core exports", () => {
  it("exposes both the V2 plugin and the V1 server from the root entrypoint", () => {
    const plugin = entry as unknown as { id?: string; setup?: unknown; server?: unknown }
    expect(plugin.id).toBe("openfactories")
    expect(typeof plugin.setup).toBe("function")
    expect(typeof plugin.server).toBe("function")
    expect(typeof root.createV2Plugin).toBe("function")
    expect(typeof root.createV1Plugin).toBe("function")
    expect(typeof root.Openfactories).toBe("function")
    // The root entrypoint re-exports the core surface as named exports.
    expect(root.stopCheck).toBe(core.stopCheck)
  })

  it("exports the core modules from src/core/index.ts", () => {
    const expectedFunctions = [
      "Openfactories",
      "FactoryRegistry",
      "hasConfigKey",
      "parseFactory",
      "lintFactoryFile",
      "splitFrontmatter",
      "parseBodySections",
      "matchIntent",
      "explainIntent",
      "evaluatePredicate",
      "evaluateAny",
      "describePredicate",
      "createLedger",
      "orderedRuns",
      "activeRuns",
      "scopeHolder",
      "activateRun",
      "closeRun",
      "pauseRun",
      "resumeRun",
      "recordStep",
      "skipStep",
      "markEngaged",
      "evaluateRun",
      "stopCheck",
      "reminderText",
      "reportIncomplete",
      "reportComplete",
      "renderInjection",
      "renderEnvelope",
      "renderFull",
      "renderDigest",
      "neutralizeFence",
      "traceAsText",
      "traceToJsonl",
      "parseTraceJsonl",
      "collectLedgers",
      "buildReport",
      "renderReport",
      "checkFactoryLibrary",
      "renderCheckResult",
      "readCheckConfig",
      "redact",
      "redactSecrets",
      "redactHome",
      "runCommand",
      "buildCommandLine",
      "safeEnvironment",
      "gitStatus",
      "shellQuote",
      "interviewPrompt",
      "replayDraft",
      "tokenize",
      "renderList",
      "renderStatus",
      "renderWhy",
      "renderSteps",
    ]
    for (const name of expectedFunctions) {
      expect(typeof (core as Record<string, unknown>)[name], `${name} should be exported`).toBe(
        "function",
      )
    }
    expect(typeof core.TraceStore).toBe("function")
    expect(Array.isArray(core.ENVELOPE_LINES)).toBe(true)
    expect(Array.isArray(core.INTERVIEW_QUESTIONS)).toBe(true)
    expect(typeof core.MINE_PLAYBOOK).toBe("string")
  })
})

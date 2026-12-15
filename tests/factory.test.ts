import { describe, expect, it } from "vitest"
import { parseBodySections, parseFactory, splitFrontmatter } from "../src/core/factory/parse.js"
import { explicitFactory, factoryText } from "./helpers.js"

const source = (id: string) => ({ path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` })

describe("factory parsing", () => {
  it("splits frontmatter and body", () => {
    const parsed = splitFrontmatter(factoryText())
    expect(parsed.hasFrontmatter).toBe(true)
    expect(parsed.frontmatter.name).toBe("Coding")
    expect(parsed.body).toContain("## Steps")
  })

  it("parses numbered steps and closing steps", () => {
    const parsed = parseBodySections("## Steps\n1. One\n2. Two\n\n## Closing steps\n3. Three\n")
    expect(parsed.hasSteps).toBe(true)
    expect(parsed.hasClosing).toBe(true)
    expect(parsed.steps.map((step) => step.number)).toEqual([1, 2])
    expect(parsed.closingSteps.map((step) => step.number)).toEqual([3])
  })

  it("accepts a complete factory", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText(),
    })
    expect(factory.valid).toBe(true)
    expect(factory.scope).toBe("code-style")
    expect(factory.stage).toBe("work")
    expect(factory.intent).toHaveLength(1)
    expect(factory.state).toHaveLength(1)
    expect(factory.engage).toHaveLength(1)
    expect(factory.closing.map((step) => step.id)).toEqual(["tests-green", "diff-shown"])
    expect(factory.valid).toBe(true)
  })

  it("defaults autoinvoke to false and stage to work", () => {
    const factory = parseFactory({
      id: "explicit",
      layer: "global",
      source: source("explicit"),
      fileText: explicitFactory({ name: "Explicit" }),
    })
    expect(factory.autoinvoke).toBe(false)
    expect(factory.stage).toBe("work")
    expect(factory.valid).toBe(true)
  })

  it("rejects an invalid id pattern", () => {
    const factory = parseFactory({
      id: "Coding Factory",
      layer: "global",
      source: source("Coding Factory"),
      fileText: explicitFactory(),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "id")).toBe(true)
  })

  it("rejects a missing name", () => {
    const text = explicitFactory().replace("name: Coding\n", "")
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: text,
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "name")).toBe(true)
  })

  it("rejects an invalid state predicate", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText({
        state: "    state:\n      - id: bad\n        on: deploy\n        once: sometimes\n",
      }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "trigger-on")).toBe(true)
  })

  it("rejects a missing scope", () => {
    const text = explicitFactory().replace("  openfactories/scope: code-style\n", "")
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: text,
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "scope")).toBe(true)
  })

  it("rejects a bad stage", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: explicitFactory({ stage: "deploy" }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "stage")).toBe(true)
  })

  it("rejects an invalid regex", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText({
        intent: '    intent:\n      - regex: "["\n',
      }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "intent-regex")).toBe(true)
  })

  it("parses a suppress list and negation opt-out on intent", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText({
        intent:
          '    intent:\n      - phrases: ["push"]\n        suppress: ["just review"]\n        negationWindow: false\n',
      }),
    })
    expect(factory.valid).toBe(true)
    expect(factory.intent[0]?.suppress).toEqual(["just review"])
    expect(factory.intent[0]?.negationWindow).toBe(false)
  })

  it("rejects a non-boolean negationWindow", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: factoryText({
        intent: '    intent:\n      - phrases: ["push"]\n        negationWindow: "no"\n',
      }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "intent-negation")).toBe(true)
  })

  it("requires a verify or attest for every closing step", () => {
    const text = explicitFactory({
      closing: "  openfactories/closing:\n    - step: 3\n      id: nothing\n",
    })
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: text,
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "closing-evidence")).toBe(true)
  })

  it("requires every closing metadata entry to have a body line", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: explicitFactory({ closingBody: "3. Run the tests.\n" }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.message.includes("closing step 4"))).toBe(true)
  })

  it("rejects a secret-looking string", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: explicitFactory({ body: "Set password = hunter2hunter2 before starting." }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "secret")).toBe(true)
  })

  it("rejects a machine-specific absolute path", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: explicitFactory({ body: "Run the script at /Users/alice/project/run.sh." }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "machine-path")).toBe(true)
  })

  it("rejects a Windows drive-letter absolute path in the body", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: explicitFactory({ body: "Run the script at C:\\Users\\alice\\project\\run.sh." }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "machine-path")).toBe(true)
  })

  it("rejects a UNC absolute path in the body", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: explicitFactory({ body: "Run the script at \\\\server\\share\\run.sh." }),
    })
    expect(factory.valid).toBe(false)
    expect(factory.lint.some((finding) => finding.rule === "machine-path")).toBe(true)
  })

  it("rejects requires on a repo factory", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "repo",
      source: source("coding"),
      fileText: explicitFactory({ requires: ["commands.test"] }),
    })
    expect(factory.lint.some((finding) => finding.rule === "requires-repo")).toBe(true)
  })

  it("warns above the body budget", () => {
    const factory = parseFactory({
      id: "coding",
      layer: "global",
      source: source("coding"),
      fileText: explicitFactory({ body: "word ".repeat(1600) }),
    })
    expect(factory.valid).toBe(true)
    expect(factory.lint.some((finding) => finding.rule === "body-budget")).toBe(true)
  })
})

import path from "node:path"
import { describe, expect, it } from "vitest"
import { explainIntent, matchIntent } from "../src/core/triggers/intent.js"
import { evaluatePredicate } from "../src/core/triggers/state.js"
import type { Observed, Predicate, RepoConfig } from "../src/core/types.js"

const config: RepoConfig = {
  source: { include: ["src/**"], exclude: ["**/*.md"] },
}

const context = { projectRoot: "/repo", config }

describe("intent matcher", () => {
  it("matches a phrase case-insensitively", () => {
    const match = matchIntent([{ phrases: ["fix the bug"] }], "Please FIX THE BUG in the parser")
    expect(match?.rule).toBe("intent[0]")
    expect(match?.offset).toBe(7)
  })

  it("supports the PCRE (?i) prefix", () => {
    const match = matchIntent([{ regex: "(?i)\\b(refactor)\\b" }], "REFACTOR this module")
    expect(match?.matched).toBe("REFACTOR")
  })

  it("suppresses a match with exclude", () => {
    const match = matchIntent(
      [{ phrases: ["commit"], exclude: ["commit message only"] }],
      "commit message only",
    )
    expect(match).toBeNull()
  })

  it("requires all signals with match: all", () => {
    const rule = { phrases: ["fix", "bug"], match: "all" as const }
    expect(matchIntent([rule], "fix the bug")).not.toBeNull()
    expect(matchIntent([rule], "fix the parser")).toBeNull()
  })

  it("returns null when nothing matches", () => {
    expect(matchIntent([{ phrases: ["deploy"] }], "explain this function")).toBeNull()
  })

  it("suppresses a phrase preceded by a negation", () => {
    const match = matchIntent([{ phrases: ["push"] }], "don't push yet, just review the diff")
    expect(match).toBeNull()
  })

  it("suppresses never, not, without and no need to", () => {
    const rule = [{ phrases: ["commit"] }]
    expect(matchIntent(rule, "never commit directly")).toBeNull()
    expect(matchIntent(rule, "do not commit this yet")).toBeNull()
    expect(matchIntent(rule, "without committing anything")).toBeNull()
    expect(matchIntent(rule, "no need to commit now")).toBeNull()
  })

  it("matches a later occurrence that is not negated", () => {
    const match = matchIntent([{ phrases: ["push"] }], "don't push yet; push after the review")
    expect(match?.matched).toBe("push")
    expect(match?.offset).toBe(16)
  })

  it("does not let negation cross a comma into the next clause", () => {
    const match = matchIntent(
      [{ phrases: ["push"] }, { phrases: ["review the diff"] }],
      "don't push yet, just review the diff",
    )
    expect(match?.rule).toBe("intent[1]")
    expect(match?.matched).toBe("review the diff")
  })

  it("suppresses the rule from a plain phrase suppress list", () => {
    const match = matchIntent(
      [{ phrases: ["push"], suppress: ["just review"] }],
      "push is not needed; just review the diff",
    )
    expect(match).toBeNull()
  })

  it("lets a rule opt out of the negation window", () => {
    const match = matchIntent([{ phrases: ["push"], negationWindow: false }], "don't push yet")
    expect(match?.matched).toBe("push")
  })

  it("keeps the suppression reason for /factory why", () => {
    const explanation = explainIntent([{ phrases: ["push"] }], "don't push yet")
    expect(explanation.match).toBeNull()
    expect(explanation.suppressions[0]?.reason).toBe("negation")
    expect(explanation.suppressions[0]?.rule).toBe("intent[0]")
  })

  it("caps the prompt length used for intent matching", () => {
    const cap = 100_000
    const phraseRule = [{ phrases: ["NEEDLE"] }]
    const regexRule = [{ regex: "NEEDLE" }]

    // Normal input and a match ending exactly at the cap still match.
    expect(matchIntent(phraseRule, "NEEDLE")?.offset).toBe(0)
    expect(matchIntent(regexRule, "NEEDLE")?.offset).toBe(0)
    const atCap = `${"x".repeat(cap - 6)}NEEDLE`
    expect(matchIntent(phraseRule, atCap)?.offset).toBe(cap - 6)
    expect(matchIntent(regexRule, atCap)?.offset).toBe(cap - 6)

    // A match that only exists past the cap is ignored.
    const pastCap = `${"x".repeat(cap)}NEEDLE`
    expect(matchIntent(phraseRule, pastCap)).toBeNull()
    expect(matchIntent(regexRule, pastCap)).toBeNull()
  })

  it("finds a non-negated occurrence after many negated ones", () => {
    const negated = "don't push. ".repeat(2000)
    const text = `${negated}push now`
    const match = matchIntent([{ phrases: ["push"] }], text)
    expect(match?.matched).toBe("push")
    expect(match?.offset).toBe(negated.length)
  })
})

describe("state predicates", () => {
  const edit: Observed = {
    kind: "tool",
    sessionID: "s",
    callID: "c1",
    tool: "edit",
    phase: "before",
    paths: ["src/index.ts"],
  }

  it("matches a tool call on a source path", () => {
    const predicate: Predicate = { on: "tool", tools: ["edit"], path: { include: ["src/**"] } }
    const match = evaluatePredicate(predicate, edit, context)
    expect(match?.detail).toContain("src/index.ts")
  })

  it("normalizes an absolute tool path before matching", () => {
    const root = path.resolve("repo")
    const predicate: Predicate = { on: "tool", tools: ["write"], path: { include: ["src/**"] } }
    const observed: Observed = {
      ...edit,
      tool: "write",
      paths: [path.join(root, "src", "app.ts")],
    }
    expect(evaluatePredicate(predicate, observed, { ...context, projectRoot: root })).not.toBeNull()
  })

  it("does not match an excluded path", () => {
    const predicate: Predicate = { on: "tool", tools: ["edit"], path: { include: ["src/**"] } }
    const observed = { ...edit, paths: ["src/README.md"] }
    expect(evaluatePredicate(predicate, observed, context)).toBeNull()
  })

  it("defaults edit paths to the repo's source block", () => {
    const predicate: Predicate = { on: "tool", tools: ["edit"] }
    expect(evaluatePredicate(predicate, edit, context)).not.toBeNull()
    expect(evaluatePredicate(predicate, { ...edit, paths: ["docs/readme.md"] }, context)).toBeNull()
  })

  it("matches a shell command", () => {
    const predicate: Predicate = { on: "shell", command: "(?i)^git (add|commit|push)" }
    const observed: Observed = {
      kind: "shell",
      sessionID: "s",
      callID: "c2",
      command: "git commit -m x",
      cwd: "/repo",
    }
    expect(evaluatePredicate(predicate, observed, context)).not.toBeNull()
  })

  it("matches a shell result on command, exit and output", () => {
    const predicate: Predicate = {
      on: "shell.result",
      command: "(?i)npm test",
      exit: 0,
      output: "(?i)passed",
    }
    const observed: Observed = {
      kind: "result",
      sessionID: "s",
      callID: "c3",
      command: "npm test",
      exit: 0,
      output: "42 passed",
    }
    expect(evaluatePredicate(predicate, observed, context)).not.toBeNull()
    expect(evaluatePredicate(predicate, { ...observed, exit: 1 }, context)).toBeNull()
  })

  it("implements negate for a no-secrets check", () => {
    const predicate: Predicate = {
      on: "shell.result",
      command: "(?i)git diff",
      output: "(?i)(api[_-]?key|secret|password)\\s*[:=]",
      negate: true,
    }
    const clean: Observed = {
      kind: "result",
      sessionID: "s",
      callID: "c4",
      command: "git diff",
      exit: 0,
      output: "+ const name = 'value'",
    }
    const dirty: Observed = { ...clean, output: "+ password = hunter2" }
    expect(evaluatePredicate(predicate, clean, context)).not.toBeNull()
    expect(evaluatePredicate(predicate, dirty, context)).toBeNull()
  })

  it("composes a require condition", () => {
    const predicate: Predicate = {
      on: "tool",
      tools: ["edit"],
      require: [{ vcs: { dirty: true } }],
    }
    expect(
      evaluatePredicate(predicate, edit, { ...context, vcs: { dirty: true, branch: "main" } }),
    ).not.toBeNull()
    expect(
      evaluatePredicate(predicate, edit, { ...context, vcs: { dirty: false, branch: "main" } }),
    ).toBeNull()
  })

  it("matches VCS state", () => {
    const predicate: Predicate = { on: "vcs", dirty: true, branch: "(?i)feature" }
    const observed: Observed = { kind: "vcs", sessionID: "s", dirty: true, branch: "feature/x" }
    expect(evaluatePredicate(predicate, observed, context)).not.toBeNull()
  })

  it("caps the value length a predicate regex is applied to", () => {
    const cap = 64_000
    const predicate: Predicate = { on: "shell.result", output: "NEEDLE" }
    const result = (output: string): Observed => ({
      kind: "result",
      sessionID: "s",
      callID: "c5",
      command: "build",
      exit: 0,
      output,
    })

    // Normal input still matches.
    expect(evaluatePredicate(predicate, result("NEEDLE"), context)).not.toBeNull()
    // A match ending exactly at the cap is still visible.
    expect(
      evaluatePredicate(predicate, result(`${"x".repeat(cap - 6)}NEEDLE`), context),
    ).not.toBeNull()
    // A match that only exists past the cap is ignored.
    expect(evaluatePredicate(predicate, result(`${"x".repeat(cap)}NEEDLE`), context)).toBeNull()
  })
})

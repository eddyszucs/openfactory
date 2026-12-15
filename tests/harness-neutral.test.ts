import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseFactory } from "../src/core/factory/parse.js"
import type { FactoryRegistry } from "../src/core/factory/registry.js"
import { Openfactories } from "../src/core/openfactories.js"
import { renderList } from "../src/core/render.js"
import { evaluatePredicate } from "../src/core/triggers/state.js"
import type { CoreHost, Observed, Predicate, RepoConfig } from "../src/core/types.js"
import { cleanup, factoryText, workspace, writeGlobalFactory, writeRepoConfig } from "./helpers.js"

const roots: string[] = []

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop()!
    await cleanup({ root })
  }
})

const source = (id: string) => ({ path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` })

const ciText = factoryText({
  intent: "",
  state:
    '    state:\n      - id: ci-failed\n        on: shell.result\n        command: "(?i)gh run"\n        exit: 1\n',
})

function ciWarning(factory: ReturnType<typeof parseFactory>): string | undefined {
  return factory.lint.find((finding) => finding.rule === "ci-trigger")?.message
}

describe("harness-neutral core", () => {
  it("classifies host-declared source tools and keeps the default edit/write classification", async () => {
    const config: RepoConfig = { source: { include: ["src/**"], exclude: ["**/*.md"] } }
    const predicate: Predicate = { on: "tool", tools: ["edit_file"] }
    const docs: Observed = {
      kind: "tool",
      sessionID: "s",
      callID: "c1",
      tool: "edit_file",
      phase: "before",
      paths: ["docs/readme.md"],
    }
    const src: Observed = { ...docs, callID: "c2", paths: ["src/index.ts"] }

    expect(
      evaluatePredicate(predicate, src, {
        projectRoot: "/repo",
        config,
        sourceTools: new Set(["edit_file"]),
      }),
    ).not.toBeNull()
    expect(
      evaluatePredicate(predicate, docs, {
        projectRoot: "/repo",
        config,
        sourceTools: new Set(["edit_file"]),
      }),
    ).toBeNull()

    // Default context still classifies the built-in edit/write tool names.
    const defaultEdit: Predicate = { on: "tool", tools: ["edit"] }
    expect(
      evaluatePredicate(defaultEdit, { ...docs, tool: "edit" }, { projectRoot: "/repo", config }),
    ).toBeNull()
    expect(
      evaluatePredicate(defaultEdit, { ...src, tool: "edit" }, { projectRoot: "/repo", config }),
    ).not.toBeNull()

    // Full core path: a host-declared source tool is used for state triggers.
    const { root, home, host } = await workspace()
    roots.push(root)
    await writeRepoConfig(root, { source: { include: ["src/**"], exclude: ["**/*.md"] } })
    await writeGlobalFactory(
      home,
      "edit-file",
      factoryText({
        intent: "",
        state: "    state:\n      - id: edit-file\n        on: tool\n        tools: [edit_file]\n",
      }),
    )
    const customHost: CoreHost = Object.assign(host, { sourceTools: new Set(["edit_file"]) })
    const core = new Openfactories(customHost)
    await core.initialize()
    await core.command("list", "s-docs")

    await core.handle({
      kind: "tool",
      sessionID: "s-docs",
      callID: "c-docs",
      tool: "edit_file",
      phase: "before",
      paths: ["docs/readme.md"],
    })
    expect(core.getLedger("s-docs")?.runs["edit-file"]).toBeUndefined()

    await core.handle({
      kind: "tool",
      sessionID: "s-src",
      callID: "c-src",
      tool: "edit_file",
      phase: "before",
      paths: ["src/index.ts"],
    })
    const run = core.getLedger("s-src")?.runs["edit-file"]
    expect(run).toBeDefined()
    expect(run?.engaged).toBe(true)
    expect(run?.evidence.detail).toContain("src/index.ts")
  })

  it("names the configured harness in ci-trigger lint and defaults to opencode", () => {
    const custom = parseFactory({
      id: "ci-watch",
      layer: "global",
      source: source("ci-watch"),
      fileText: ciText,
      context: { harnessName: "Claude Code" },
    })
    expect(ciWarning(custom)).toContain("Claude Code has no CI event")
    expect(ciWarning(custom)).not.toContain("opencode")

    const fallback = parseFactory({
      id: "ci-watch",
      layer: "global",
      source: source("ci-watch"),
      fileText: ciText,
    })
    expect(ciWarning(fallback)).toContain("opencode has no CI event")
  })

  it("names the configured harness in list output and defaults to opencode", async () => {
    const { root, home, core } = await workspace()
    roots.push(root)
    await writeGlobalFactory(home, "ci-watch", ciText)
    await core.command("list", "s1")
    const registry = core.registry as FactoryRegistry
    expect(renderList(registry, "/repo", "/home", "Codex")).toContain("CI is not an event in Codex")
    expect(renderList(registry, "/repo", "/home")).toContain("CI is not an event in opencode")
  })

  it("threads CoreOptions.harnessName through command list and check output", async () => {
    const { root, home, host, core } = await workspace()
    roots.push(root)
    await writeGlobalFactory(home, "ci-watch", ciText)

    const codex = new Openfactories(host, { harnessName: "Codex" })
    await codex.initialize()
    const listed = await codex.command("list", "s1")
    expect(listed.output).toContain("CI is not an event in Codex")
    expect(listed.output).not.toContain("CI is not an event in opencode")

    const checked = await codex.command("check", "s1")
    expect(checked.output).toContain("Codex has no CI event")

    const defaultList = await core.command("list", "s1")
    expect(defaultList.output).toContain("CI is not an event in opencode")
  })
})

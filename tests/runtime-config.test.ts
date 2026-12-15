import path from "node:path"
import { describe, expect, it } from "vitest"
import { checkFactoryLibrary, readCheckConfig } from "../src/core/check.js"
import { readRepoConfig } from "../src/core/config.js"
import { Openfactories } from "../src/core/openfactories.js"
import {
  cleanup,
  explicitFactory,
  factoryText,
  workspace,
  writeGlobalFactory,
  writeRepoConfig,
  writeRepoFactory,
} from "./helpers.js"

const runtime = {
  maxBlockTokens: 1234,
  maxReminders: 1,
  maxTraceEvents: 12,
  samplePrompts: ["fix the bug"],
}

describe("runtime repo config", () => {
  it("applies runtime knobs to Openfactories and exposes them through check and registry", async () => {
    const { root, home, host } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await writeRepoConfig(root, { runtime })
      const repoRoot = path.join(root, ".agents", "factories")

      const fromReader = await readRepoConfig(repoRoot)
      expect(fromReader.runtime).toEqual(runtime)
      const fromCheck = await readCheckConfig(repoRoot)
      expect(fromCheck.runtime).toEqual(runtime)

      const core = new Openfactories(host)
      await core.initialize()
      expect(core.registry.repoConfig.runtime).toEqual(runtime)
      expect(core.options.maxBlockTokens).toBe(1234)
      expect(core.options.maxReminders).toBe(1)
      expect(core.options.maxTraceEvents).toBe(12)
      expect(core.options.samplePrompts).toEqual(["fix the bug"])

      for (let index = 0; index < 20; index += 1) {
        await core.handle({
          kind: "prompt",
          sessionID: "s1",
          messageID: `m${index}`,
          text: `note ${index}`,
          origin: "plugin",
        })
      }
      expect(core.trace.get("s1")).toHaveLength(12)
    } finally {
      await cleanup({ root })
    }
  })

  it("lets explicit constructor options win over repo runtime config", async () => {
    const { root, host } = await workspace()
    try {
      await writeRepoConfig(root, { runtime })
      const partial = new Openfactories(host, { maxBlockTokens: 4321 })
      await partial.initialize()
      expect(partial.options.maxBlockTokens).toBe(4321)
      expect(partial.options.maxReminders).toBe(1)
      expect(partial.options.maxTraceEvents).toBe(12)
      expect(partial.options.samplePrompts).toEqual(["fix the bug"])

      const explicit = new Openfactories(host, {
        maxBlockTokens: 4321,
        maxReminders: 7,
        maxTraceEvents: 99,
        samplePrompts: ["explicit prompt"],
      })
      await explicit.initialize()
      expect(explicit.options.maxBlockTokens).toBe(4321)
      expect(explicit.options.maxReminders).toBe(7)
      expect(explicit.options.maxTraceEvents).toBe(99)
      expect(explicit.options.samplePrompts).toEqual(["explicit prompt"])
    } finally {
      await cleanup({ root })
    }
  })

  it("ignores invalid runtime fields and keeps defaults", async () => {
    const { root, host } = await workspace()
    try {
      await writeRepoConfig(root, {
        runtime: {
          maxBlockTokens: -10,
          maxReminders: "two",
          maxTraceEvents: 0,
          samplePrompts: ["ok", 3],
          surprise: "ignored",
        },
      })
      const repoRoot = path.join(root, ".agents", "factories")
      expect((await readRepoConfig(repoRoot)).runtime).toBeUndefined()
      expect((await readCheckConfig(repoRoot)).runtime).toBeUndefined()

      const core = new Openfactories(host)
      await core.initialize()
      expect(core.options.maxBlockTokens).toBe(4000)
      expect(core.options.maxReminders).toBe(2)
      expect(core.options.maxTraceEvents).toBe(2000)
      expect(core.options.samplePrompts).toBeUndefined()
    } finally {
      await cleanup({ root })
    }
  })

  it("sanitizes invalid config fields consistently", async () => {
    const { root } = await workspace()
    try {
      await writeRepoConfig(root, {
        source: { include: [1], exclude: "nope" },
        commands: { ok: "npm test", bad: 42 },
        disable: "coding",
        runtime: { maxBlockTokens: 1234, maxReminders: -1 },
        unknown: "kept",
      })
      const repoRoot = path.join(root, ".agents", "factories")
      const fromReader = await readRepoConfig(repoRoot)
      const fromCheck = await readCheckConfig(repoRoot)
      expect(fromCheck).toEqual(fromReader)
      expect(fromReader.source).toBeUndefined()
      expect(fromReader.commands).toEqual({ ok: "npm test" })
      expect(fromReader.disable).toBeUndefined()
      expect(fromReader.runtime).toEqual({ maxBlockTokens: 1234 })
      expect(fromReader.unknown).toBe("kept")
    } finally {
      await cleanup({ root })
    }
  })

  it("keeps reading repo config in checkFactoryLibrary", async () => {
    const { root } = await workspace()
    try {
      await writeRepoConfig(root, { commands: { ci: "gh run view" }, runtime })
      await writeRepoFactory(
        root,
        "ci-check",
        factoryText({
          intent: "",
          state: '    state:\n      - on: shell.result\n        command: "gh run view"\n',
        }),
      )
      const result = await checkFactoryLibrary(path.join(root, ".agents", "factories"))
      expect(result.factories).toBe(1)
      expect(result.findings.some((finding) => finding.rule === "ci-trigger")).toBe(false)
    } finally {
      await cleanup({ root })
    }
  })

  it("returns an empty config when config.json is missing", async () => {
    const { root } = await workspace()
    try {
      const repoRoot = path.join(root, ".agents", "factories")
      expect(await readRepoConfig(repoRoot)).toEqual({})
      expect(await readCheckConfig(repoRoot)).toEqual({})
    } finally {
      await cleanup({ root })
    }
  })
})

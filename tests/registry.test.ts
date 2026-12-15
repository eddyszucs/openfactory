import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  cleanup,
  explicitFactory,
  factoryText,
  workspace,
  writeGlobalFactory,
  writeRepoConfig,
  writeRepoFactory,
} from "./helpers.js"

describe("registry", () => {
  it("lets a repo factory replace a global factory with the same id", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", factoryText({ scope: "global-style" }))
      await writeRepoFactory(root, "coding", factoryText({ scope: "repo-style" }))
      await core.command("list", "s")
      const factory = core.factories().find((entry) => entry.id === "coding")
      expect(factory?.layer).toBe("repo")
      expect(factory?.scope).toBe("repo-style")
      const collision = core.registry.lint().find((finding) => finding.rule === "collision")
      expect(collision?.message).toContain("coding")
    } finally {
      await cleanup({ root })
    }
  })

  it("removes a global factory named in the repo disable list", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(home, "pr-review", explicitFactory({ scope: "pr-review" }))
      await writeRepoConfig(root, { disable: ["pr-review"] })
      await core.command("list", "s")
      expect(core.registry.get("pr-review")).toBeUndefined()
      expect(await core.command("list", "s")).not.toContain("pr-review")
    } finally {
      await cleanup({ root })
    }
  })

  it("marks a global factory unusable when a required config key is missing", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "git-publish",
        explicitFactory({ name: "Git publish", scope: "vcs-publish", requires: ["commands.test"] }),
      )
      await writeRepoConfig(root, { commands: { ci: "gh run" } })
      await core.command("list", "s")
      const factory = core.registry.get("git-publish")
      expect(factory?.usable).toBe(false)
      expect(factory?.unusableReason).toContain("commands.test")
      expect(core.registry.matchable().map((entry) => entry.id)).not.toContain("git-publish")
    } finally {
      await cleanup({ root })
    }
  })

  it("becomes usable when the required config key appears", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "git-publish",
        explicitFactory({ name: "Git publish", scope: "vcs-publish", requires: ["commands.test"] }),
      )
      await writeRepoConfig(root, { commands: { test: "npm test" } })
      await core.command("list", "s")
      expect(core.registry.get("git-publish")?.usable).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("reads a JSONC repo config with comments", async () => {
    const { root, home, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "git-publish",
        explicitFactory({ name: "Git publish", scope: "vcs-publish", requires: ["commands.test"] }),
      )
      const dir = path.join(root, ".agents", "factories")
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(
        path.join(dir, "config.json"),
        `{
  // the project's test command
  "commands": { "test": "npm test" },
  "disable": [],
}`,
        "utf8",
      )
      await core.command("list", "s")
      expect(core.registry.get("git-publish")?.usable).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("keeps a repo factory untrusted until the user approves its hash", async () => {
    const { root, core } = await workspace()
    try {
      await writeRepoFactory(root, "coding", explicitFactory())
      await core.command("list", "s")
      const untrusted = core.registry.get("coding")
      expect(untrusted?.trusted).toBe(false)
      expect(untrusted?.usable).toBe(false)
      const refused = await core.command("coding", "session-1")
      expect(refused.output).toContain("has not been approved")
      expect(core.getLedger("session-1")?.runs.coding).toBeUndefined()

      const approved = await core.command("approve coding", "session-1")
      expect(approved.output).toContain("Approved")
      expect(core.registry.get("coding")?.trusted).toBe(true)
      const loaded = await core.command("coding", "session-1")
      expect(loaded.prompt).toBeTruthy()
    } finally {
      await cleanup({ root })
    }
  })

  it("does not let a repository approve itself through config", async () => {
    const { root, core } = await workspace()
    try {
      await writeRepoFactory(root, "coding", explicitFactory())
      await writeRepoConfig(root, { approve: ["coding"], trust: ["coding"] })
      await core.command("list", "s")
      expect(core.registry.get("coding")?.trusted).toBe(false)
      const found = await core.registry.get("coding")
      expect(found?.usable).toBe(false)
    } finally {
      await cleanup({ root })
    }
  })
})

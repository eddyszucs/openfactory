import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { createV1Plugin } from "../src/adapters/opencode-v1.js"
import { explicitFactory } from "./helpers.js"

const SHELL_RESULT_STATE =
  '    state:\n      - id: result-seen\n        on: shell.result\n        command: "echo"\n'

async function createV1Harness() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-v1-shell-"))
  const root = path.join(base, "repo")
  await fs.mkdir(path.join(root, ".agents", "factories", "leak"), { recursive: true })
  await fs.writeFile(
    path.join(root, ".agents", "factories", "leak", "SKILL.md"),
    explicitFactory({ state: SHELL_RESULT_STATE }),
    "utf8",
  )
  const client = {
    session: {
      get: async () => ({ data: { id: "s1" } }),
      prompt: async () => undefined,
    },
  }
  const input = {
    client,
    project: { id: "proj", worktree: root, directory: root },
    directory: root,
    worktree: root,
    serverUrl: new URL("http://127.0.0.1"),
    experimental_workspace: { register: () => undefined },
    $: () => undefined,
  }
  const hooks = await createV1Plugin()(input as never, {})
  const before = async (sessionID: string, callID: string, command: string) => {
    await hooks["tool.execute.before"]?.(
      { sessionID, callID, tool: "bash" } as never,
      { args: { command } } as never,
    )
  }
  const after = async (sessionID: string, callID: string, output = "ok") => {
    await hooks["tool.execute.after"]?.(
      { sessionID, callID, tool: "bash" } as never,
      { metadata: { exitCode: 0 }, output } as never,
    )
  }
  const systemText = async (sessionID: string) => {
    const system: string[] = []
    await hooks["experimental.chat.system.transform"]?.(
      { sessionID, model: {} as never },
      { system },
    )
    return system.join("\n")
  }
  const approve = async () => {
    const output = { parts: [] as { type: string; text: string }[] }
    await hooks["command.execute.before"]?.(
      { command: "factory", sessionID: "s1", arguments: "approve leak" },
      output as never,
    )
    expect(output.parts[0]?.text).toContain("Approved")
  }
  return { base, hooks, before, after, systemText, approve }
}

describe("V1 adapter shell call tracking", () => {
  it("drops in-flight shell calls when the session is deleted", async () => {
    const harness = await createV1Harness()
    try {
      await harness.approve()
      await harness.before("s1", "c1", "echo leak")
      await harness.hooks.event?.({
        event: { type: "session.deleted", properties: { sessionID: "s1" } } as never,
      })
      await harness.after("s1", "c1", "leak")
      expect(await harness.systemText("s1")).toBe("")
    } finally {
      await fs.rm(harness.base, { recursive: true, force: true })
    }
  })

  it("caps tracked shell calls and evicts the oldest entry", async () => {
    const harness = await createV1Harness()
    try {
      await harness.approve()
      for (let index = 0; index < 70; index += 1) {
        await harness.before("s1", `c${index}`, `echo ${index}`)
      }
      await harness.after("s1", "c0", "old")
      expect(await harness.systemText("s1")).toBe("")
      await harness.after("s1", "c69", "recent")
      expect(await harness.systemText("s1")).toContain('<factory id="leak"')
    } finally {
      await fs.rm(harness.base, { recursive: true, force: true })
    }
  })
})

describe("V1 adapter against a fake context", () => {
  it("registers the command, approves a repo factory and injects it", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-v1-"))
    const root = path.join(base, "repo")
    await fs.mkdir(path.join(root, ".agents", "factories", "coding"), { recursive: true })
    await fs.writeFile(
      path.join(root, ".agents", "factories", "coding", "SKILL.md"),
      explicitFactory(),
      "utf8",
    )

    const prompts: string[] = []
    const client = {
      session: {
        get: async () => ({ data: { id: "s1" } }),
        prompt: async (input: { body: { parts: { text?: string }[] } }) => {
          prompts.push(input.body.parts.map((part) => part.text ?? "").join("\n"))
        },
      },
    }
    const input = {
      client,
      project: { id: "proj", worktree: root, directory: root },
      directory: root,
      worktree: root,
      serverUrl: new URL("http://127.0.0.1"),
      experimental_workspace: { register: () => undefined },
      $: () => undefined,
    }
    const plugin = createV1Plugin()
    const hooks = await plugin(input as never, {})
    try {
      const config: { command?: Record<string, { template: string; description?: string }> } = {}
      await hooks.config?.(config as never)
      expect(config.command?.factory?.template).toBe("$ARGUMENTS")
      expect(hooks.tool?.factory_step).toBeDefined()
      expect(hooks.tool?.factory_show).toBeDefined()
      expect(hooks.tool?.factory_brief).toBeDefined()

      const approved = { parts: [] as { type: string; text: string }[] }
      await hooks["command.execute.before"]?.(
        { command: "factory", sessionID: "s1", arguments: "approve coding" },
        approved as never,
      )
      expect(approved.parts[0]?.text).toContain("Approved")

      const loaded = { parts: [] as { type: string; text: string }[] }
      await hooks["command.execute.before"]?.(
        { command: "factory", sessionID: "s1", arguments: "coding" },
        loaded as never,
      )
      expect(loaded.parts[0]?.text).toContain("Continue with the coding factory")

      const system: string[] = []
      await hooks["experimental.chat.system.transform"]?.(
        { sessionID: "s1", model: {} as never },
        { system },
      )
      expect(system).toHaveLength(1)
      expect(system[0]).toContain('<factory id="coding"')
      expect(prompts.length).toBe(0)

      await hooks.event?.({
        event: { type: "session.idle", properties: { sessionID: "s1" } } as never,
      })
      expect(prompts.length).toBe(1)
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })
})

import type { ChildProcess } from "node:child_process"
import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { startCodexDaemon } from "../src/adapters/codex/daemon.js"
import { runHookClient } from "../src/adapters/codex/hook-client.js"
import { contentHash } from "../src/core/hash.js"
import { canonicalKey } from "../src/core/paths.js"
import { cleanup, explicitFactory, workspace, writeRepoFactory } from "./helpers.js"

function envFor(dataDirectory: string): NodeJS.ProcessEnv {
  return { ...process.env, OPENFACTORIES_DATA_DIR: dataDirectory }
}

describe("Codex hook client", () => {
  it("degrades to an empty output when no daemon is reachable", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "data")
    try {
      const result = await runHookClient({
        event: "UserPromptSubmit",
        input: JSON.stringify({ cwd: base.root }),
        env: envFor(data),
        allowSpawn: false,
      })
      expect(result.status).toBe(0)
      expect(result.stdout).toBe("{}")
    } finally {
      await cleanup(base)
    }
  })

  it("never spawns a daemon for SessionEnd or Interrupt", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "data")
    const spawned: string[] = []
    try {
      for (const event of ["SessionEnd", "Interrupt"]) {
        const result = await runHookClient({
          event,
          input: JSON.stringify({ cwd: base.root }),
          env: envFor(data),
          spawnDaemon: () => {
            spawned.push(event)
            return undefined
          },
        })
        expect(result.stdout).toBe("{}")
      }
      expect(spawned).toEqual([])
    } finally {
      await cleanup(base)
    }
  })

  it("starts a daemon when the discovery file is missing", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "spawn-data")
    let starting: Promise<Awaited<ReturnType<typeof startCodexDaemon>>> | undefined
    let daemon: Awaited<ReturnType<typeof startCodexDaemon>> | undefined
    try {
      const result = await runHookClient({
        event: "SessionStart",
        input: JSON.stringify({ session_id: "s1", cwd: base.root, source: "startup" }),
        env: envFor(data),
        spawnDaemon: (context) => {
          starting = startCodexDaemon({
            projectDirectory: context.projectDirectory,
            dataDirectory: context.dataDirectory,
            home: base.home,
            builtinFactoriesDir: base.builtin,
            logger: () => undefined,
          })
          return {} as unknown as ChildProcess
        },
      })
      expect(result.stdout).toBe("{}")
      expect(starting).toBeDefined()
      if (!starting) throw new Error("expected a daemon launch")
      daemon = await starting
      expect(daemon.discovery.port).toBeGreaterThan(0)
    } finally {
      if (daemon) await daemon.close()
      await cleanup(base)
    }
  })

  it("posts a real hook payload to the daemon and returns its output", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "data")
    const factory = explicitFactory()
    await writeRepoFactory(base.root, "coding", factory)
    await fs.mkdir(data, { recursive: true })
    await fs.writeFile(
      path.join(data, "trust.json"),
      JSON.stringify({ [canonicalKey(base.root)]: { coding: contentHash(factory) } }),
      "utf8",
    )
    const daemon = await startCodexDaemon({
      projectDirectory: base.root,
      dataDirectory: data,
      home: base.home,
      builtinFactoriesDir: base.builtin,
      logger: () => undefined,
    })
    try {
      const load = await daemon.adapter.handleTool(
        "factory_command",
        { args: "coding" },
        { session: "s1" },
      )
      expect(load.isError).not.toBe(true)

      const prompt = await runHookClient({
        event: "UserPromptSubmit",
        input: JSON.stringify({
          session_id: "s1",
          turn_id: "turn-1",
          cwd: base.root,
          prompt: "continue",
          hook_event_name: "UserPromptSubmit",
        }),
        env: envFor(data),
        allowSpawn: false,
      })
      const output = JSON.parse(prompt.stdout) as {
        hookSpecificOutput?: { additionalContext?: string; hookEventName?: string }
      }
      expect(output.hookSpecificOutput?.additionalContext).toContain('<factory id="coding"')
      expect(output.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit")

      const stop = await runHookClient({
        event: "Stop",
        input: JSON.stringify({
          session_id: "s1",
          turn_id: "turn-1",
          cwd: base.root,
          hook_event_name: "Stop",
          stop_hook_active: false,
        }),
        env: envFor(data),
        allowSpawn: false,
      })
      const stopOutput = JSON.parse(stop.stdout) as { decision?: string; reason?: string }
      expect(stopOutput.decision).toBe("block")
      expect(stopOutput.reason).toContain("closing steps are still open")
    } finally {
      await daemon.close()
      await cleanup(base)
    }
  })
})

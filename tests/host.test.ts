import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { startCodexDaemon } from "../src/adapters/codex/daemon.js"
import { requestJson } from "../src/adapters/codex/discovery.js"
import { FileStorage } from "../src/adapters/codex/storage.js"
import { contentHash } from "../src/core/hash.js"
import { canonicalKey } from "../src/core/paths.js"
import { cleanup, explicitFactory, workspace, writeRepoFactory } from "./helpers.js"

async function prepare() {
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
  return { base, data, factory }
}

describe("Codex host daemon", () => {
  it("authenticates, routes hooks and MCP calls, and restores a persisted ledger", async () => {
    const { base, data } = await prepare()
    let daemon: Awaited<ReturnType<typeof startCodexDaemon>> | undefined
    try {
      daemon = await startCodexDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        home: base.home,
        builtinFactoriesDir: base.builtin,
        logger: () => undefined,
      })
      const url = `http://127.0.0.1:${daemon.discovery.port}`

      const unauthorized = await requestJson(`${url}/health`)
      expect(unauthorized.status).toBe(401)

      const health = await requestJson(`${url}/health`, { token: daemon.discovery.token })
      expect(health.status).toBe(200)
      expect((health.body as { project: string }).project).toContain(path.basename(base.root))

      const start = await requestJson(`${url}/hook/SessionStart`, {
        method: "POST",
        token: daemon.discovery.token,
        body: { session_id: "s1", cwd: base.root, source: "startup" },
      })
      expect(start.status).toBe(200)

      const load = await requestJson(`${url}/mcp/factory_command`, {
        method: "POST",
        token: daemon.discovery.token,
        body: { arguments: { args: "coding" }, session: "s1" },
      })
      expect(load.status).toBe(200)
      expect((load.body as { isError?: boolean }).isError).not.toBe(true)

      await requestJson(`${url}/hook/UserPromptSubmit`, {
        method: "POST",
        token: daemon.discovery.token,
        body: { session_id: "s1", turn_id: "turn-1", cwd: base.root, prompt: "continue" },
      })
      const inject = await requestJson(`${url}/inject`, {
        method: "POST",
        token: daemon.discovery.token,
        body: { sessionID: "s1" },
      })
      expect((inject.body as { injection?: { text: string } }).injection?.text).toContain(
        '<factory id="coding"',
      )

      await requestJson(`${url}/hook/SessionEnd`, {
        method: "POST",
        token: daemon.discovery.token,
        body: { session_id: "s1", cwd: base.root },
      })
      await daemon.close()
      daemon = undefined

      daemon = await startCodexDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        home: base.home,
        builtinFactoriesDir: base.builtin,
        logger: () => undefined,
      })
      const restored = await requestJson(`http://127.0.0.1:${daemon.discovery.port}/inject`, {
        method: "POST",
        token: daemon.discovery.token,
        body: { sessionID: "s1" },
      })
      expect((restored.body as { injection?: { text: string } }).injection?.text).toContain(
        '<factory id="coding"',
      )

      const ledger = await new FileStorage(data).get("ledger/s1")
      expect((ledger as { runs?: Record<string, unknown> }).runs?.coding).toBeDefined()
    } finally {
      if (daemon) await daemon.close()
      await cleanup(base)
    }
  })

  it("gates /command with the same user-prompt check as /mcp", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "data")
    const factory = explicitFactory()
    await writeRepoFactory(base.root, "coding", factory)
    await fs.mkdir(data, { recursive: true })
    let daemon: Awaited<ReturnType<typeof startCodexDaemon>> | undefined
    try {
      daemon = await startCodexDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        home: base.home,
        builtinFactoriesDir: base.builtin,
        logger: () => undefined,
      })
      const url = `http://127.0.0.1:${daemon.discovery.port}`
      const token = daemon.discovery.token

      const raw = await requestJson(`${url}/command`, {
        method: "POST",
        token,
        body: { sessionID: "s1", args: "approve coding" },
      })
      expect(raw.status).toBe(200)
      const rawResult = (raw.body as { result?: { isError?: boolean; content?: string } }).result
      expect(rawResult?.isError).toBe(true)
      expect(rawResult?.content).toContain("is a user action")
      expect(daemon.core.registry.get("coding")?.trusted).toBe(false)

      const mcp = await requestJson(`${url}/mcp/factory_command`, {
        method: "POST",
        token,
        body: { arguments: { args: "approve coding" }, session: "s1" },
      })
      expect(mcp.status).toBe(200)
      const mcpResult = mcp.body as { isError?: boolean; content?: string }
      expect(mcpResult.isError).toBe(true)
      expect(mcpResult.content).toContain("is a user action")
      expect(daemon.core.registry.get("coding")?.trusted).toBe(false)

      await requestJson(`${url}/hook/UserPromptSubmit`, {
        method: "POST",
        token,
        body: {
          session_id: "s1",
          turn_id: "turn-1",
          cwd: base.root,
          prompt: "/factory approve coding",
        },
      })
      const allowed = await requestJson(`${url}/command`, {
        method: "POST",
        token,
        body: { sessionID: "s1", args: "approve coding" },
      })
      expect(allowed.status).toBe(200)
      const allowedResult = (allowed.body as { result?: { isError?: boolean; content?: string } })
        .result
      expect(allowedResult?.isError).not.toBe(true)
      expect(allowedResult?.content).toContain("Approved")
      expect(daemon.core.registry.get("coding")?.trusted).toBe(true)
    } finally {
      if (daemon) await daemon.close()
      await cleanup(base)
    }
  })

  it("persists JSON with atomic files and scans keys in order", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "storage")
    try {
      const storage = new FileStorage(data)
      await storage.set("ledger/s2", { sessionID: "s2" })
      await storage.set("ledger/s1", { sessionID: "s1" })
      await storage.set("trust", { project: { coding: "abc" } })

      expect(await storage.get("ledger/s1")).toEqual({ sessionID: "s1" })
      expect(await new FileStorage(data).get("ledger/s2")).toEqual({ sessionID: "s2" })

      const first = await storage.scan({ prefix: "ledger/", limit: 1 })
      expect(first.entries.map((entry) => entry.key)).toEqual(["ledger/s1"])
      expect(first.next).toBe("ledger/s1")
      const second = await storage.scan({ prefix: "ledger/", after: first.next, limit: 10 })
      expect(second.entries.map((entry) => entry.key)).toEqual(["ledger/s2"])

      await storage.remove("ledger/s1")
      expect(await storage.get("ledger/s1")).toBeUndefined()
    } finally {
      await cleanup(base)
    }
  })

  it("keeps concurrent writes to the same key from sharing a temp file", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "storage-race")
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
    const originalRename = fs.rename.bind(fs)
    const renames: { from: string; to: string }[] = []
    let releaseRenames: (() => void) | undefined
    const bothReachedRename = new Promise<void>((resolve) => {
      releaseRenames = resolve
    })
    let renameTail: Promise<unknown> = Promise.resolve()
    const renameSpy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      renames.push({ from: String(from), to: String(to) })
      if (renames.length === 2) releaseRenames?.()
      await bothReachedRename
      const result = renameTail.then(() => originalRename(from, to))
      renameTail = result.catch(() => undefined)
      return result
    })
    try {
      const warnings: string[] = []
      const storage = new FileStorage(data, (message) => warnings.push(message))
      await Promise.all([
        storage.set("ledger/race", { writer: "first" }),
        storage.set("ledger/race", { writer: "second" }),
      ])
      expect(warnings).toEqual([])
      expect(new Set(renames.map((rename) => rename.from)).size).toBe(2)
      const onDisk = JSON.parse(await fs.readFile(path.join(data, "ledger", "race.json"), "utf8"))
      expect([{ writer: "first" }, { writer: "second" }]).toContainEqual(onDisk)
    } finally {
      renameSpy.mockRestore()
      now.mockRestore()
      await cleanup(base)
    }
  })

  it("keeps a failed write in memory instead of crashing the core", async () => {
    const base = await workspace()
    const blocked = path.join(path.dirname(base.root), "not-a-directory")
    try {
      await fs.writeFile(blocked, "x", "utf8")
      const warnings: string[] = []
      const storage = new FileStorage(blocked, (message) => warnings.push(message))
      await storage.set("ledger/s1", { sessionID: "s1" })
      expect(await storage.get("ledger/s1")).toEqual({ sessionID: "s1" })
      expect(warnings).toHaveLength(1)
    } finally {
      await cleanup(base)
    }
  })

  it("rate-limits repeated failed-write warnings and reports the failure count", async () => {
    const base = await workspace()
    const blocked = path.join(path.dirname(base.root), "not-a-directory")
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
    try {
      await fs.writeFile(blocked, "x", "utf8")
      const warnings: { message: string; fields?: unknown }[] = []
      const storage = new FileStorage(blocked, (message, fields) =>
        warnings.push({ message, fields }),
      )
      await storage.set("ledger/s1", { sessionID: "s1" })
      await storage.set("ledger/s2", { sessionID: "s2" })
      expect(warnings).toHaveLength(1)

      now.mockReturnValue(1_700_000_000_000 + 300_000 + 1)
      await storage.set("ledger/s3", { sessionID: "s3" })
      expect(warnings).toHaveLength(2)
      expect(warnings[1]?.message).toContain("3 failures")
      expect(warnings[1]?.fields).toMatchObject({ failures: 3 })
      expect(await storage.get("ledger/s3")).toEqual({ sessionID: "s3" })
    } finally {
      now.mockRestore()
      await cleanup(base)
    }
  })
})

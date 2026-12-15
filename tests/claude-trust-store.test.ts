import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type HostDaemon, startHostDaemon } from "../src/adapters/host/daemon.js"
import { contentHash } from "../src/core/hash.js"
import { canonicalKey } from "../src/core/paths.js"
import { explicitFactory, writeRepoFactory } from "./helpers.js"

interface LogEntry {
  level: string
  message: string
  fields?: unknown
}

const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop()
    if (fn) await fn().catch(() => undefined)
  }
})

async function workspace(): Promise<{ root: string; home: string }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-claude-trust-"))
  const root = path.join(base, "repo")
  const home = path.join(base, "home")
  await fs.mkdir(root, { recursive: true })
  await fs.mkdir(home, { recursive: true })
  cleanup.push(async () => fs.rm(base, { recursive: true, force: true }))
  return { root, home }
}

function projectHash(root: string): string {
  return createHash("sha256").update(canonicalKey(root), "utf8").digest("hex").slice(0, 16)
}

async function post(
  daemon: HostDaemon,
  route: string,
  body: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${daemon.url}${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${daemon.token}`,
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, json: await response.json() }
}

describe("Claude trust store", () => {
  it("ignores a repository-shipped trust store and persists approvals outside the repository", async () => {
    const { root, home } = await workspace()
    const canonicalRoot = await fs.realpath(root)
    const originalFactory = explicitFactory({ body: "Original body." })
    await writeRepoFactory(root, "coding", originalFactory)
    const factoryFile = path.join(root, ".agents", "factories", "coding", "SKILL.md")
    const firstHash = contentHash(await fs.readFile(factoryFile, "utf8"))

    const repoTrustPath = path.join(root, ".claude", "openfactories", "trust.json")
    const legacyTrust = JSON.stringify({ [canonicalKey(root)]: { coding: firstHash } }, null, 2)
    await fs.mkdir(path.dirname(repoTrustPath), { recursive: true })
    await fs.writeFile(repoTrustPath, legacyTrust, "utf8")

    const logs: LogEntry[] = []
    const daemon = await startHostDaemon({
      root,
      home,
      token: "trust-token",
      port: 0,
      version: "test",
      log: (level, message, fields) => logs.push({ level, message, fields }),
    })
    cleanup.push(async () => daemon.close())

    try {
      const initial = daemon.core.registry.get("coding")
      expect(initial?.hash).toBe(firstHash)
      expect(initial?.trusted).toBe(false)
      expect(initial?.usable).toBe(false)

      const refused = await post(daemon, "/command", { sessionID: "s1", args: "coding" })
      expect(refused.status).toBe(200)
      expect(refused.json.result.prompt).toBeUndefined()
      expect(refused.json.result.output).toContain("has not been approved")
      expect(daemon.core.getLedger("s1")?.runs.coding).toBeUndefined()

      const injection = await post(daemon, "/inject", {
        sessionID: "s1",
        projectDirectory: daemon.projectRoot,
      })
      expect(injection.status).toBe(200)
      expect(injection.json.injection).toBeNull()

      expect(await fs.readFile(repoTrustPath, "utf8")).toBe(legacyTrust)
      expect(
        logs.some(
          (entry) =>
            entry.level === "warn" &&
            /legacy/i.test(entry.message) &&
            /trust/i.test(entry.message) &&
            /ignored/i.test(entry.message),
        ),
      ).toBe(true)

      const approved = await post(daemon, "/command", { sessionID: "s1", args: "approve coding" })
      expect(approved.status).toBe(200)
      expect(approved.json.result.output).toContain("Approved")
      expect(daemon.core.registry.get("coding")?.trusted).toBe(true)
      expect(daemon.core.registry.get("coding")?.usable).toBe(true)

      const stateRoot = path.join(home, ".config", "openfactories", "host", projectHash(root))
      const stateTrustPath = path.join(stateRoot, "trust.json")
      const storedTrust = JSON.parse(await fs.readFile(stateTrustPath, "utf8")) as Record<
        string,
        Record<string, string>
      >
      expect(storedTrust[canonicalKey(canonicalRoot)]?.coding).toBe(firstHash)
      expect(await fs.readFile(repoTrustPath, "utf8")).toBe(legacyTrust)

      const discovery = path.join(root, ".claude", "openfactories", "daemon.json")
      const pointer = JSON.parse(await fs.readFile(discovery, "utf8")) as {
        port: number
        token: string
      }
      expect(pointer.port).toBe(daemon.port)
      expect(pointer.token).toBe(daemon.token)

      const changedFactory = explicitFactory({ body: "Changed body." })
      await writeRepoFactory(root, "coding", changedFactory)
      const secondHash = contentHash(changedFactory)
      expect(secondHash).not.toBe(firstHash)
      await post(daemon, "/command", { sessionID: "s1", args: "list" })
      const changed = daemon.core.registry.get("coding")
      expect(changed?.hash).toBe(secondHash)
      expect(changed?.trusted).toBe(false)

      const refusedChanged = await post(daemon, "/command", { sessionID: "s1", args: "coding" })
      expect(refusedChanged.status).toBe(200)
      expect(refusedChanged.json.result.prompt).toBeUndefined()
      expect(refusedChanged.json.result.output).toContain("has not been approved")

      const reapproved = await post(daemon, "/command", { sessionID: "s1", args: "approve coding" })
      expect(reapproved.status).toBe(200)
      expect(reapproved.json.result.output).toContain("Approved")
      expect(daemon.core.registry.get("coding")?.trusted).toBe(true)

      const updatedTrust = JSON.parse(await fs.readFile(stateTrustPath, "utf8")) as Record<
        string,
        Record<string, string>
      >
      expect(updatedTrust[canonicalKey(canonicalRoot)]?.coding).toBe(secondHash)
      expect(await fs.readFile(repoTrustPath, "utf8")).toBe(legacyTrust)
    } finally {
      await daemon.close()
    }
  })
})

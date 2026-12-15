import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { FileStorage } from "../src/adapters/codex/storage.js"
import { createFileStorage } from "../src/adapters/host/storage.js"
import { Openfactories } from "../src/core/openfactories.js"
import { collectLedgers } from "../src/core/report.js"
import type { CoreHost, RunFactory, SessionLedger } from "../src/core/types.js"
import { cleanup, workspace } from "./helpers.js"

interface ScanOptions {
  prefix: string
  limit?: number
  after?: string
}

interface ScanResult {
  entries: { key: string; value: unknown }[]
  next?: string
}

interface StorageLike {
  set(key: string, value: unknown): Promise<void>
  scan?(options: ScanOptions): Promise<ScanResult>
}

interface Backend {
  storage: StorageLike
  host: CoreHost
  cleanup(): Promise<void>
}

const FACTORY: RunFactory = {
  id: "coding",
  layer: "global",
  source: { path: "/tmp/coding/SKILL.md", directory: "/tmp/coding" },
  name: "Coding",
  description: "Test factory.",
  body: "Test body.",
  fileText: "",
  hash: "hash-123",
  fullHash: "a".repeat(64),
  autoinvoke: false,
  scope: "code-style",
  stage: "work",
  intent: [],
  state: [],
  engage: [],
  closing: [],
  requires: [],
  budget: {},
  steps: [],
  lint: [],
  valid: true,
  trusted: true,
  usable: true,
}

function ledgerFor(sessionID: string): SessionLedger {
  return {
    sessionID,
    order: ["coding"],
    runs: {
      coding: {
        factory: FACTORY,
        mode: "explicit",
        evidence: { rule: "explicit", detail: "load", at: 1, mode: "explicit" },
        state: "closed",
        engaged: true,
        steps: {},
        injections: 1,
        reminders: 0,
        outcome: "complete",
        activatedAt: 1,
        fullUntil: 1,
      },
    },
    candidates: [],
    promptKeys: [],
  }
}

const backends: { name: string; create(): Promise<Backend> }[] = [
  {
    name: "TestHost",
    create: async () => {
      const base = await workspace()
      return {
        storage: base.host.storage,
        host: base.host,
        cleanup: () => cleanup(base),
      }
    },
  },
  {
    name: "createFileStorage",
    create: async () => {
      const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-storage-contract-"))
      const root = path.join(base, "repo")
      const home = path.join(base, "home")
      await fs.mkdir(root, { recursive: true })
      await fs.mkdir(home, { recursive: true })
      const storage = createFileStorage({ root: path.join(base, "state") })
      return {
        storage,
        host: {
          project: { canonical: root, directory: root },
          home,
          now: () => Date.now(),
          log: () => undefined,
          storage,
        },
        cleanup: () => fs.rm(base, { recursive: true, force: true }),
      }
    },
  },
  {
    name: "FileStorage",
    create: async () => {
      const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-storage-contract-"))
      const root = path.join(base, "repo")
      const home = path.join(base, "home")
      await fs.mkdir(root, { recursive: true })
      await fs.mkdir(home, { recursive: true })
      const storage = new FileStorage(path.join(base, "state"))
      return {
        storage,
        host: {
          project: { canonical: root, directory: root },
          home,
          now: () => Date.now(),
          log: () => undefined,
          storage,
        },
        cleanup: () => fs.rm(base, { recursive: true, force: true }),
      }
    },
  },
]

describe("storage.scan malformed file names", () => {
  it("tolerates malformed percent-encoding when scanning and collecting ledgers", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-storage-malformed-"))
    try {
      const stateRoot = path.join(base, "state")
      const repoRoot = path.join(base, "repo")
      const home = path.join(base, "home")
      await fs.mkdir(repoRoot, { recursive: true })
      await fs.mkdir(home, { recursive: true })
      const storage = createFileStorage({ root: stateRoot })
      await storage.set("ledger/session-a", ledgerFor("session-a"))
      await storage.set("ledger/session-b", ledgerFor("session-b"))
      await fs.writeFile(
        path.join(stateRoot, "ledger", "%.json"),
        JSON.stringify({ malformed: true }),
        "utf8",
      )

      const scan = storage.scan
      expect(scan).toBeDefined()
      const result = await scan!.call(storage, { prefix: "ledger/" })
      const validKeys = result.entries.map((entry) => entry.key).filter((key) => key !== "ledger/%")
      expect(validKeys).toEqual(["ledger/session-a", "ledger/session-b"])
      expect(result.entries.find((entry) => entry.key === "ledger/session-a")?.value).toEqual(
        ledgerFor("session-a"),
      )

      const host: CoreHost = {
        project: { canonical: repoRoot, directory: repoRoot },
        home,
        now: () => Date.now(),
        log: () => undefined,
        storage,
      }
      const ledgers = await collectLedgers(host)
      expect(ledgers.map((ledger) => ledger.sessionID).sort()).toEqual(["session-a", "session-b"])
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })
})

for (const backend of backends) {
  describe(`storage.scan contract: ${backend.name}`, () => {
    it("paginates lexicographically with an exclusive last-key cursor", async () => {
      const created = await backend.create()
      try {
        for (const key of ["ledger/e", "ledger/a", "ledger/c", "ledger/b", "ledger/d"]) {
          await created.storage.set(key, { key })
        }
        await created.storage.set("trust", { project: {} })
        await created.storage.set("other/x", { key: "other/x" })
        const scan = created.storage.scan
        expect(scan).toBeDefined()
        const call = (options: ScanOptions) => scan!.call(created.storage, options)

        const allKeys = ["ledger/a", "ledger/b", "ledger/c", "ledger/d", "ledger/e"]
        const pages: ScanResult[] = []
        let after: string | undefined
        for (let guard = 0; guard < 10; guard += 1) {
          const page = await call({ prefix: "ledger/", after, limit: 2 })
          pages.push(page)
          if (page.next === undefined) break
          expect(page.next).toBe(page.entries[page.entries.length - 1]?.key)
          after = page.next
        }

        expect(pages.map((page) => page.entries.map((entry) => entry.key))).toEqual([
          ["ledger/a", "ledger/b"],
          ["ledger/c", "ledger/d"],
          ["ledger/e"],
        ])
        expect(pages.map((page) => page.next)).toEqual(["ledger/b", "ledger/d", undefined])
        const seen = pages.flatMap((page) => page.entries.map((entry) => entry.key))
        expect(seen).toEqual(allKeys)
        expect(new Set(seen).size).toBe(allKeys.length)
        expect(seen.every((key) => key.startsWith("ledger/"))).toBe(true)
        expect(pages[0]?.entries[0]?.value).toEqual({ key: "ledger/a" })

        const afterB = await call({ prefix: "ledger/", after: "ledger/b", limit: 2 })
        expect(afterB.entries.map((entry) => entry.key)).toEqual(["ledger/c", "ledger/d"])
        expect(afterB.next).toBe("ledger/d")

        const betweenBAndC = await call({ prefix: "ledger/", after: "ledger/b0", limit: 10 })
        expect(betweenBAndC.entries.map((entry) => entry.key)).toEqual([
          "ledger/c",
          "ledger/d",
          "ledger/e",
        ])
        expect(betweenBAndC.next).toBeUndefined()

        const atEnd = await call({ prefix: "ledger/", after: "ledger/e", limit: 2 })
        expect(atEnd.entries).toEqual([])
        expect(atEnd.next).toBeUndefined()
      } finally {
        await created.cleanup()
      }
    })

    it("reports every persisted ledger across more than 100 keys", async () => {
      const created = await backend.create()
      try {
        const keys = Array.from(
          { length: 105 },
          (_, index) => `ledger/session-${String(index).padStart(3, "0")}`,
        )
        const sessionIDs = keys.map((key) => key.slice("ledger/".length))
        for (let index = 0; index < keys.length; index += 1) {
          await created.storage.set(keys[index]!, ledgerFor(sessionIDs[index]!))
        }
        const scan = created.storage.scan
        expect(scan).toBeDefined()
        const call = (options: ScanOptions) => scan!.call(created.storage, options)

        const seen: string[] = []
        let after: string | undefined
        let pages = 0
        for (let guard = 0; guard < 1000; guard += 1) {
          const page = await call({ prefix: "ledger/", after, limit: 13 })
          pages += 1
          expect(page.entries.length).toBeLessThanOrEqual(13)
          const pageKeys = page.entries.map((entry) => entry.key)
          seen.push(...pageKeys)
          if (page.next === undefined) break
          expect(page.next).toBe(pageKeys[pageKeys.length - 1])
          after = page.next
        }
        expect(pages).toBe(Math.ceil(keys.length / 13))
        expect(seen).toEqual(keys)
        expect(new Set(seen).size).toBe(keys.length)

        const ledgers = await collectLedgers(created.host)
        expect(ledgers.map((ledger) => ledger.sessionID).sort()).toEqual([...sessionIDs].sort())

        // A fresh core reads only persisted ledgers, as a later process would.
        const fresh = new Openfactories(created.host)
        await fresh.initialize()
        const report = await fresh.command("report --json", "observer-session")
        const parsed = JSON.parse(report.output ?? "{}") as {
          sessions: number
          runs: number
          groups: { id: string; activations: number }[]
        }
        expect(parsed.sessions).toBe(keys.length)
        expect(parsed.runs).toBe(keys.length)
        expect(parsed.groups).toHaveLength(1)
        expect(parsed.groups[0]?.id).toBe("coding")
        expect(parsed.groups[0]?.activations).toBe(keys.length)
      } finally {
        await created.cleanup()
      }
    })
  })
}

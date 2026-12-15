import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { startCodexDaemon } from "../src/adapters/codex/daemon.js"
import { startHostDaemon } from "../src/adapters/host/daemon.js"
import { Openfactories } from "../src/core/openfactories.js"
import { canonicalKey } from "../src/core/paths.js"
import type { CoreHost } from "../src/core/types.js"
import {
  cleanup,
  explicitFactory,
  workspace,
  writeGlobalFactory,
  writeRepoFactory,
} from "./helpers.js"

interface ContractBackend {
  host: CoreHost
  root: string
  home: string
  cleanup(): Promise<void>
  /** Register a child session for hosts that do not infer one from the id. */
  prepareChild?(childID: string, parentID: string): void
}

interface Backend {
  name: string
  create(): Promise<ContractBackend>
}

async function tempBase(prefix: string): Promise<{
  base: string
  root: string
  home: string
  builtin: string
  data: string
}> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const root = path.join(base, "repo")
  const home = path.join(base, "home")
  const builtin = path.join(base, "builtin")
  const data = path.join(base, "data")
  await Promise.all([
    fs.mkdir(root, { recursive: true }),
    fs.mkdir(home, { recursive: true }),
    fs.mkdir(builtin, { recursive: true }),
    fs.mkdir(data, { recursive: true }),
  ])
  return { base, root, home, builtin, data }
}

const backends: Backend[] = [
  {
    name: "TestHost",
    create: async () => {
      const base = await workspace()
      return {
        host: base.host,
        root: base.root,
        home: base.home,
        cleanup: () => cleanup(base),
        prepareChild: (childID, parentID) => {
          base.host.parents.set(childID, parentID)
        },
      }
    },
  },
  {
    name: "Claude host daemon",
    create: async () => {
      const base = await tempBase("openfactories-host-contract-")
      try {
        const daemon = await startHostDaemon({
          root: base.root,
          home: base.home,
          builtinFactoriesDir: base.builtin,
          token: "contract-token",
          port: 0,
          log: () => undefined,
        })
        return {
          host: daemon.core.host,
          root: base.root,
          home: base.home,
          cleanup: async () => {
            await daemon.close().catch(() => undefined)
            await fs.rm(base.base, { recursive: true, force: true })
          },
        }
      } catch (error) {
        await fs.rm(base.base, { recursive: true, force: true })
        throw error
      }
    },
  },
  {
    name: "Codex daemon",
    create: async () => {
      const base = await tempBase("openfactories-codex-contract-")
      try {
        const daemon = await startCodexDaemon({
          projectDirectory: base.root,
          dataDirectory: base.data,
          home: base.home,
          builtinFactoriesDir: base.builtin,
          logger: () => undefined,
        })
        return {
          host: daemon.core.host,
          root: base.root,
          home: base.home,
          cleanup: async () => {
            await daemon.close().catch(() => undefined)
            await fs.rm(base.base, { recursive: true, force: true })
          },
        }
      } catch (error) {
        await fs.rm(base.base, { recursive: true, force: true })
        throw error
      }
    },
  },
]

for (const backend of backends) {
  describe(`CoreHost contract: ${backend.name}`, () => {
    it("round-trips storage values and scans keys", async () => {
      const created = await backend.create()
      try {
        const { storage } = created.host
        await storage.set("contract/a", { n: 1 })
        await storage.set("contract/b", [1, 2])
        await storage.set("other/c", true)
        expect(await storage.get("contract/a")).toEqual({ n: 1 })
        expect(await storage.get("missing/key")).toBeUndefined()

        await storage.set("contract/a", { n: 2 })
        expect(await storage.get("contract/a")).toEqual({ n: 2 })

        const scan = storage.scan
        expect(scan).toBeDefined()
        const scanned = await scan!.call(storage, { prefix: "contract/" })
        expect(scanned.entries).toEqual([
          { key: "contract/a", value: { n: 2 } },
          { key: "contract/b", value: [1, 2] },
        ])

        await storage.remove("contract/a")
        expect(await storage.get("contract/a")).toBeUndefined()
        const afterRemove = await scan!.call(storage, { prefix: "contract/" })
        expect(afterRemove.entries).toEqual([{ key: "contract/b", value: [1, 2] }])

        await expect(storage.remove("contract/never-existed")).resolves.toBeUndefined()
      } finally {
        await created.cleanup()
      }
    })

    it("persists a ledger and restores it in a fresh core", async () => {
      const created = await backend.create()
      try {
        await writeGlobalFactory(created.home, "coding", explicitFactory())
        const core = new Openfactories(created.host)
        await core.initialize()
        const loaded = await core.command("coding", "restore-session")
        expect(loaded.prompt).toBeTruthy()
        expect(core.getLedger("restore-session")?.runs.coding?.state).toBe("pending")

        const stored = (await created.host.storage.get("ledger/restore-session")) as
          | { sessionID?: string; runs?: Record<string, unknown> }
          | undefined
        expect(stored?.sessionID).toBe("restore-session")
        expect(stored?.runs?.coding).toBeDefined()

        const restored = new Openfactories(created.host)
        await restored.initialize()
        await restored.command("status", "restore-session")
        const ledger = restored.getLedger("restore-session")
        expect(ledger?.sessionID).toBe("restore-session")
        expect(ledger?.order).toContain("coding")
        expect(ledger?.runs.coding?.state).toBe("pending")
        expect(ledger?.runs.coding?.mode).toBe("explicit")
        expect(ledger?.runs.coding?.engaged).toBe(true)
      } finally {
        await created.cleanup()
      }
    })

    it("binds repo factory approval to the content hash and invalidates on edit", async () => {
      const created = await backend.create()
      try {
        await writeRepoFactory(
          created.root,
          "coding",
          explicitFactory({ body: "Original body for trust." }),
        )
        const first = new Openfactories(created.host)
        await first.initialize()
        await first.command("list", "trust-session")
        expect(first.registry.get("coding")?.trusted).toBe(false)

        const refused = await first.command("coding", "trust-session")
        expect(refused.prompt).toBeUndefined()
        expect(refused.output).toContain("has not been approved")

        const approved = await first.command("approve coding", "trust-session")
        expect(approved.output).toContain("Approved")
        expect(first.registry.get("coding")?.trusted).toBe(true)
        const approvedHash = first.registry.get("coding")?.hash
        expect(approvedHash).toBeTruthy()

        const projectKey = canonicalKey(
          created.host.project.canonical || created.host.project.directory,
        )
        const storedTrust = (await created.host.storage.get("trust")) as
          | Record<string, unknown>
          | undefined
        const projectApprovals = storedTrust?.[projectKey] as Record<string, string> | undefined
        expect(projectApprovals?.coding).toBe(approvedHash)

        // A fresh core restores the persisted approval.
        const second = new Openfactories(created.host)
        await second.initialize()
        await second.command("list", "trust-session")
        expect(second.registry.get("coding")?.trusted).toBe(true)

        await writeRepoFactory(
          created.root,
          "coding",
          explicitFactory({
            body: "A much longer changed body that must invalidate the old approval.",
          }),
        )
        await second.command("list", "trust-session")
        const changed = second.registry.get("coding")
        expect(changed?.hash).not.toBe(approvedHash)
        expect(changed?.trusted).toBe(false)
        const refusedChanged = await second.command("coding", "trust-session")
        expect(refusedChanged.prompt).toBeUndefined()
        expect(refusedChanged.output).toContain("has not been approved")
      } finally {
        await created.cleanup()
      }
    })

    it("exposes project paths, monotonic now(), and failure-safe logging", async () => {
      const created = await backend.create()
      try {
        const { host } = created
        const project = host.project
        expect(typeof project.canonical).toBe("string")
        expect(project.canonical.trim()).not.toBe("")
        expect(typeof project.directory).toBe("string")
        expect(project.directory.trim()).not.toBe("")
        expect(path.isAbsolute(project.canonical)).toBe(true)
        expect(path.isAbsolute(project.directory)).toBe(true)
        expect(typeof host.home).toBe("string")
        expect(host.home.trim()).not.toBe("")

        const [canonicalReal, directoryReal, rootReal] = await Promise.all([
          fs.realpath(project.canonical),
          fs.realpath(project.directory),
          fs.realpath(created.root),
        ])
        expect(canonicalReal).toBe(directoryReal)
        expect(canonicalReal).toBe(rootReal)

        let previous = host.now()
        expect(typeof previous).toBe("number")
        expect(Number.isFinite(previous)).toBe(true)
        for (let index = 0; index < 20; index += 1) {
          const next = host.now()
          expect(typeof next).toBe("number")
          expect(Number.isFinite(next)).toBe(true)
          expect(next).toBeGreaterThanOrEqual(previous)
          previous = next
        }

        for (const level of ["debug", "info", "warn", "error"] as const) {
          expect(() => host.log(level, "contract log without fields")).not.toThrow()
          expect(() =>
            host.log(level, "contract log with failure fields", {
              error: "simulated failure",
              code: "EACCES",
            }),
          ).not.toThrow()
        }

        // A core operation that hits a storage failure logs through host.log
        // and still resolves without throwing.
        const failingHost: CoreHost = {
          project: host.project,
          home: host.home,
          ...(host.builtinFactoriesDir
            ? { builtinFactoriesDir: host.builtinFactoriesDir }
            : {}),
          now: () => host.now(),
          log: (level, message, fields) => host.log(level, message, fields),
          storage: {
            get: async () => {
              throw new Error("simulated storage failure")
            },
            set: async () => {
              throw new Error("simulated storage failure")
            },
            remove: async () => {
              throw new Error("simulated storage failure")
            },
          },
        }
        const core = new Openfactories(failingHost)
        await expect(core.initialize()).resolves.toBeUndefined()
        await expect(core.command("list", "failure-session")).resolves.toBeDefined()
      } finally {
        await created.cleanup()
      }
    })

    it("identifies plain and #agent child sessions when the optional hooks exist", async () => {
      const created = await backend.create()
      try {
        const { host } = created
        const parentID = "session-parent"
        const childID = `${parentID}#agent:child-1`
        created.prepareChild?.(childID, parentID)

        if (host.isChildSession) {
          expect(await host.isChildSession(parentID)).toBeFalsy()
          expect(await host.isChildSession(childID)).toBe(true)
        }
        if (host.parentSessionID) {
          expect(await host.parentSessionID(childID)).toBe(parentID)
          const plainParent = await host.parentSessionID(parentID)
          // Codex reports the session itself for non-child ids; the others use undefined.
          expect(plainParent === undefined || plainParent === parentID).toBe(true)
        }
      } finally {
        await created.cleanup()
      }
    })
  })
}

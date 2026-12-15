import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { FileStorage } from "../src/adapters/codex/storage.js"
import { createFileStorage } from "../src/adapters/host/storage.js"

interface StorageLike {
  get(key: string): Promise<unknown | undefined>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

interface Backend {
  name: string
  create(root: string, warnings: string[]): StorageLike
}

const backends: Backend[] = [
  {
    name: "createFileStorage",
    create: (root, warnings) =>
      createFileStorage({
        root,
        log: (level, message) => {
          if (level === "warn") warnings.push(message)
        },
      }),
  },
  {
    name: "FileStorage",
    create: (root, warnings) => new FileStorage(root, (message) => warnings.push(message)),
  },
]

interface Fixture {
  base: string
  root: string
  marker: string
  markerContent: string
  cleanup(): Promise<void>
}

async function createFixture(): Promise<Fixture> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-storage-security-"))
  const root = path.join(base, "state")
  await fs.mkdir(root, { recursive: true })
  const marker = path.join(base, "outside.json")
  const markerContent = JSON.stringify({ marker: "do-not-touch" })
  await fs.writeFile(marker, markerContent, "utf8")
  return { base, root, marker, markerContent, cleanup: () => fs.rm(base, { recursive: true, force: true }) }
}

async function captureError(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action()
    return undefined
  } catch (error) {
    return error
  }
}

async function listOutsideJsonFiles(base: string, root: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (directory: string): Promise<void> => {
    let entries
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return
      throw error
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name)
      if (path.resolve(full) === path.resolve(root)) continue
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && entry.name.endsWith(".json")) found.push(path.relative(base, full))
    }
  }
  await walk(base)
  return found.sort()
}

for (const backend of backends) {
  describe(`storage containment: ${backend.name}`, () => {
    it("rejects traversal keys in set/get/remove without writing outside root", async () => {
      const fixture = await createFixture()
      try {
        const warnings: string[] = []
        const storage = backend.create(fixture.root, warnings)
        const before = await listOutsideJsonFiles(fixture.base, fixture.root)
        expect(before).toEqual(["outside.json"])

        for (const key of ["ledger/../../outside", "../outside", "ledger/..", "a/../../evil/deep"]) {
          const error = await captureError(() => storage.set(key, { key, evil: true }))
          expect(await fs.readFile(fixture.marker, "utf8")).toBe(fixture.markerContent)
          expect(await listOutsideJsonFiles(fixture.base, fixture.root)).toEqual(before)
          expect(error).toBeInstanceOf(Error)
          expect((error as Error).message.length).toBeGreaterThan(0)
        }
        await expect(fs.access(path.join(fixture.base, "evil"))).rejects.toThrow()
        await expect(fs.access(path.join(fixture.base, "state.json"))).rejects.toThrow()

        for (const key of ["ledger/../../outside", "../outside", "ledger/.."]) {
          const error = await captureError(() => storage.get(key))
          expect(await fs.readFile(fixture.marker, "utf8")).toBe(fixture.markerContent)
          expect(error).toBeInstanceOf(Error)
        }
      } finally {
        await fixture.cleanup()
      }
    })

    it("rejects traversal keys in remove without deleting outside root", async () => {
      const fixture = await createFixture()
      try {
        const storage = backend.create(fixture.root, [])
        for (const key of ["../outside", "ledger/../../outside"]) {
          const error = await captureError(() => storage.remove(key))
          expect(await fs.readFile(fixture.marker, "utf8")).toBe(fixture.markerContent)
          expect(error).toBeInstanceOf(Error)
          expect((error as Error).message.length).toBeGreaterThan(0)
        }
      } finally {
        await fixture.cleanup()
      }
    })

    it("keeps valid nested, child-session, trust and dot-prefixed keys working", async () => {
      const fixture = await createFixture()
      try {
        const storage = backend.create(fixture.root, [])
        await storage.set("ledger/parent#agent:child", { child: true })
        expect(await storage.get("ledger/parent#agent:child")).toEqual({ child: true })
        await storage.set("trust", { project: {} })
        expect(await storage.get("trust")).toEqual({ project: {} })
        await storage.set("ledger/..hidden", { hidden: true })
        expect(await storage.get("ledger/..hidden")).toEqual({ hidden: true })
        expect(await fs.readFile(path.join(fixture.root, "ledger", "..hidden.json"), "utf8")).toContain("hidden")
        await storage.remove("ledger/parent#agent:child")
        expect(await storage.get("ledger/parent#agent:child")).toBeUndefined()
      } finally {
        await fixture.cleanup()
      }
    })
  })
}

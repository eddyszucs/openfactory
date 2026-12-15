import { describe, expect, it } from "vitest"
import { createLedger } from "../src/core/ledger/ledger.js"
import { Openfactories } from "../src/core/openfactories.js"
import { cleanup, explicitFactory, workspace, writeGlobalFactory } from "./helpers.js"

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function corruptLedger(sessionID: string): Record<string, unknown> {
  return {
    sessionID,
    order: ["missing-factory", "not-a-record"],
    runs: {
      "missing-factory": {
        mode: "explicit",
        state: "active",
        engaged: true,
        steps: {},
        injections: 1,
        reminders: 0,
        evidence: { rule: "explicit", detail: "load", at: 1, mode: "explicit" },
        activatedAt: 1,
        fullUntil: 1,
      },
      "not-a-record": "broken",
    },
    candidates: [],
    promptKeys: [],
  }
}

function warningsFor(
  host: { logs: { level: string; message: string }[] },
  sessionID: string,
): number {
  return host.logs.filter(
    (entry) =>
      entry.level === "warn" &&
      entry.message.toLowerCase().includes("ledger") &&
      entry.message.includes(sessionID),
  ).length
}

describe("ledger restore validation", () => {
  it("starts fresh, warns and backs up a corrupt ledger while valid sessions still restore", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s2")
      const corrupt = corruptLedger("s1")
      host.storageMap.set("ledger/s1", corrupt)
      host.logs.length = 0

      const fresh = new Openfactories(host)
      await fresh.initialize()
      await expect(fresh.contextInjection("s1")).resolves.toBeNull()
      await expect(fresh.turnEnd("s1")).resolves.toBeUndefined()
      const report = await fresh.command("report", "observer")
      expect(report.output).not.toContain("Cannot read persisted ledgers")

      expect(fresh.getLedger("s1")?.runs).toEqual({})
      expect(fresh.getLedger("s1")?.order).toEqual([])
      expect(warningsFor(host, "s1")).toBeGreaterThan(0)
      expect(host.storageMap.get("ledger/s1.corrupt")).toEqual(corrupt)

      const injection = await fresh.contextInjection("s2")
      expect(injection?.text).toContain('<factory id="coding"')
    } finally {
      await cleanup({ root })
    }
  })

  it("starts fresh and backs up a ledger with an unsupported version", async () => {
    const { root, home, host } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      const stale = {
        version: 99,
        sessionID: "s1",
        order: [],
        runs: {},
        candidates: [],
        promptKeys: [],
      }
      host.storageMap.set("ledger/s1", stale)
      host.logs.length = 0

      const fresh = new Openfactories(host)
      await fresh.initialize()
      await expect(fresh.contextInjection("s1")).resolves.toBeNull()
      expect(fresh.getLedger("s1")?.runs).toEqual({})
      expect(warningsFor(host, "s1")).toBeGreaterThan(0)
      expect(host.storageMap.get("ledger/s1.corrupt")).toEqual(stale)
    } finally {
      await cleanup({ root })
    }
  })

  it("restores a legacy ledger without version and creates new ledgers with version 1", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s2")
      const legacy = clone(host.storageMap.get("ledger/s2")) as Record<string, unknown>
      delete legacy.version
      host.storageMap.set("ledger/s2", legacy)

      const fresh = new Openfactories(host)
      await fresh.initialize()
      const injection = await fresh.contextInjection("s2")
      expect(injection?.text).toContain('<factory id="coding"')
      const restored = fresh.getLedger("s2")
      expect(restored?.runs.coding?.mode).toBe("explicit")
      expect(restored?.runs.coding?.factory.hash).toBe(
        (legacy.runs as { coding: { factory: { hash: string } } }).coding.factory.hash,
      )
      expect((restored as { version?: number } | undefined)?.version).toBe(1)
      expect((createLedger("s3") as { version?: number }).version).toBe(1)
    } finally {
      await cleanup({ root })
    }
  })

  it("skips corrupt storage keys and invalid runs when reporting", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s1")
      const valid = clone(host.storageMap.get("ledger/s1"))
      host.storageMap.set("ledger/bad", corruptLedger("bad"))
      host.storageMap.set("ledger/ghost.corrupt", {
        ...(clone(valid) as Record<string, unknown>),
        sessionID: "ghost",
      })

      const fresh = new Openfactories(host)
      await fresh.initialize()
      const result = await fresh.command("report --json", "observer")
      expect(result.output).not.toContain("Cannot read persisted ledgers")
      const parsed = JSON.parse(result.output ?? "{}") as {
        sessions: number
        runs: number
        groups: { id: string }[]
      }
      expect(parsed.sessions).toBe(1)
      expect(parsed.runs).toBe(1)
      expect(parsed.groups.map((group) => group.id)).toEqual(["coding"])
    } finally {
      await cleanup({ root })
    }
  })
})

import { describe, expect, it } from "vitest"
import { migrateLedger } from "../src/core/ledger/ledger.js"
import { Openfactories } from "../src/core/openfactories.js"
import type { SessionLedger } from "../src/core/types.js"
import { cleanup, explicitFactory, workspace, writeGlobalFactory } from "./helpers.js"

interface EpochHost {
  sessionEpoch?: (sessionID: string) => Promise<string | number | undefined>
}

function setHostEpoch(host: object, epoch: string | number | undefined): void {
  const target = host as EpochHost
  if (epoch === undefined) delete target.sessionEpoch
  else target.sessionEpoch = async () => epoch
}

function setHostEpochLookup(host: object, lookup: NonNullable<EpochHost["sessionEpoch"]>): void {
  const target = host as EpochHost
  target.sessionEpoch = lookup
}

function ledgerEpoch(ledger: SessionLedger | undefined): unknown {
  return (ledger as unknown as { epoch?: unknown } | undefined)?.epoch
}

function storedLedger(
  host: { storageMap: Map<string, unknown> },
  sessionID: string,
): Record<string, unknown> | undefined {
  return host.storageMap.get(`ledger/${sessionID}`) as Record<string, unknown> | undefined
}

function epochWarningsFor(
  host: { logs: { level: string; message: string }[] },
  sessionID: string,
): number {
  return host.logs.filter(
    (entry) =>
      entry.level === "warn" &&
      entry.message.includes(sessionID) &&
      entry.message.toLowerCase().includes("epoch"),
  ).length
}

function ledgerWarningsFor(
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

describe("session epoch ledger handling", () => {
  it("restores the ledger and injection when the host epoch is unchanged", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      setHostEpoch(host, "epoch-1")
      await core.command("coding", "s1")
      expect(storedLedger(host, "s1")?.epoch).toBe("epoch-1")
      host.logs.length = 0

      const resumed = new Openfactories(host)
      await resumed.initialize()
      const injection = await resumed.contextInjection("s1")
      expect(injection?.text).toContain('<factory id="coding"')
      expect(resumed.getLedger("s1")?.runs.coding?.state).toBe("active")
      expect(ledgerEpoch(resumed.getLedger("s1"))).toBe("epoch-1")
      expect(epochWarningsFor(host, "s1")).toBe(0)
    } finally {
      await cleanup({ root })
    }
  })

  it("starts a fresh ledger, warns and updates the epoch when the host epoch changes", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      setHostEpoch(host, "epoch-1")
      await core.command("coding", "s1")
      expect(storedLedger(host, "s1")?.epoch).toBe("epoch-1")

      setHostEpoch(host, "epoch-2")
      host.logs.length = 0
      const fresh = new Openfactories(host)
      await fresh.initialize()
      await expect(fresh.contextInjection("s1")).resolves.toBeNull()
      const ledger = fresh.getLedger("s1")
      expect(ledger?.runs).toEqual({})
      expect(ledger?.order).toEqual([])
      expect(ledger?.candidates).toEqual([])
      expect(ledgerEpoch(ledger)).toBe("epoch-2")
      expect(epochWarningsFor(host, "s1")).toBeGreaterThan(0)

      await fresh.handle({ kind: "turn", sessionID: "s1", phase: "start" })
      expect(storedLedger(host, "s1")?.epoch).toBe("epoch-2")
      expect(
        (storedLedger(host, "s1")?.runs as Record<string, unknown> | undefined)?.coding,
      ).toBeUndefined()
    } finally {
      await cleanup({ root })
    }
  })

  it("restores a legacy ledger without an epoch and adopts the host epoch", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s1")
      const legacy = JSON.parse(JSON.stringify(host.storageMap.get("ledger/s1"))) as Record<
        string,
        unknown
      >
      delete legacy.epoch
      host.storageMap.set("ledger/s1", legacy)
      expect(storedLedger(host, "s1")?.epoch).toBeUndefined()

      setHostEpoch(host, "epoch-legacy")
      host.logs.length = 0
      const restored = new Openfactories(host)
      await restored.initialize()
      const injection = await restored.contextInjection("s1")
      expect(injection?.text).toContain('<factory id="coding"')
      expect(restored.getLedger("s1")?.runs.coding?.mode).toBe("explicit")
      expect(ledgerEpoch(restored.getLedger("s1"))).toBe("epoch-legacy")
      expect(storedLedger(host, "s1")?.epoch).toBe("epoch-legacy")
      expect(epochWarningsFor(host, "s1")).toBe(0)
    } finally {
      await cleanup({ root })
    }
  })

  it("keeps resume behavior when the host supplies no epoch", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s1")
      expect(storedLedger(host, "s1")?.epoch).toBeUndefined()

      const resumed = new Openfactories(host)
      await resumed.initialize()
      const injection = await resumed.contextInjection("s1")
      expect(injection?.text).toContain('<factory id="coding"')
      expect(resumed.getLedger("s1")?.runs.coding?.state).toBe("active")
      expect(ledgerEpoch(resumed.getLedger("s1"))).toBeUndefined()
    } finally {
      await cleanup({ root })
    }
  })

  it("treats a failing epoch lookup as no epoch and still resumes", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      setHostEpoch(host, "epoch-1")
      await core.command("coding", "s1")

      setHostEpochLookup(host, async () => {
        throw new Error("epoch lookup failed")
      })
      host.logs.length = 0
      const resumed = new Openfactories(host)
      await resumed.initialize()
      const injection = await resumed.contextInjection("s1")
      expect(injection?.text).toContain('<factory id="coding"')
      expect(resumed.getLedger("s1")?.runs.coding?.state).toBe("active")
      expect(ledgerEpoch(resumed.getLedger("s1"))).toBe("epoch-1")
      expect(epochWarningsFor(host, "s1")).toBe(0)
    } finally {
      await cleanup({ root })
    }
  })

  it("still backs up corrupt and unsupported ledgers as .corrupt while adopting the epoch", async () => {
    const { root, home, host } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      setHostEpoch(host, "epoch-corrupt")
      const corrupt = {
        sessionID: "s1",
        runs: "not-a-record",
        order: [],
        candidates: [],
        promptKeys: [],
      }
      const unsupported = {
        version: 99,
        sessionID: "s2",
        order: [],
        runs: {},
        candidates: [],
        promptKeys: [],
      }
      host.storageMap.set("ledger/s1", corrupt)
      host.storageMap.set("ledger/s2", unsupported)
      host.logs.length = 0

      const fresh = new Openfactories(host)
      await fresh.initialize()
      await expect(fresh.contextInjection("s1")).resolves.toBeNull()
      await expect(fresh.contextInjection("s2")).resolves.toBeNull()
      expect(fresh.getLedger("s1")?.runs).toEqual({})
      expect(fresh.getLedger("s2")?.runs).toEqual({})
      expect(ledgerEpoch(fresh.getLedger("s1"))).toBe("epoch-corrupt")
      expect(ledgerEpoch(fresh.getLedger("s2"))).toBe("epoch-corrupt")
      expect(host.storageMap.get("ledger/s1.corrupt")).toEqual(corrupt)
      expect(host.storageMap.get("ledger/s2.corrupt")).toEqual(unsupported)
      expect(ledgerWarningsFor(host, "s1")).toBeGreaterThan(0)
      expect(ledgerWarningsFor(host, "s2")).toBeGreaterThan(0)
    } finally {
      await cleanup({ root })
    }
  })

  it("migrateLedger preserves valid own string and finite number epochs only", () => {
    const base = {
      version: 1,
      sessionID: "s1",
      order: [],
      runs: {},
      candidates: [],
      promptKeys: [],
    }
    expect(ledgerEpoch(migrateLedger({ ...base, epoch: "epoch-a" }))).toBe("epoch-a")
    expect(ledgerEpoch(migrateLedger({ ...base, epoch: 7 }))).toBe(7)
    expect(ledgerEpoch(migrateLedger({ ...base, epoch: Number.NaN }))).toBeUndefined()
    expect(ledgerEpoch(migrateLedger({ ...base, epoch: Number.POSITIVE_INFINITY }))).toBeUndefined()
    expect(ledgerEpoch(migrateLedger({ ...base, epoch: { value: "x" } }))).toBeUndefined()
  })
})

import { describe, expect, it } from "vitest"
import { createLedger } from "../src/core/ledger/ledger.js"
import { loadLedger, saveLedger } from "../src/core/ledger/persistence.js"
import type { SessionLedger } from "../src/core/types.js"
import { cleanup, workspace } from "./helpers.js"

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

function sampleRun() {
  return {
    factory: {
      id: "coding",
      layer: "global",
      name: "Coding",
      description: "How to change code.",
      body: "Playbook body.",
      hash: "hash-1",
      fullHash: "hash-1",
      scope: "code-style",
      stage: "work",
      steps: [],
      closing: [],
      engage: [],
      state: [],
    },
    mode: "explicit",
    evidence: { rule: "explicit", detail: "load", at: 1, mode: "explicit" },
    state: "active",
    engaged: true,
    steps: {},
    injections: 1,
    reminders: 0,
    activatedAt: 2,
    fullUntil: 4,
  }
}

function sampleLedger(sessionID: string): SessionLedger {
  return {
    version: 1,
    sessionID,
    order: ["coding"],
    runs: { coding: sampleRun() },
    candidates: [],
    promptKeys: ["key-1"],
    onceConsumed: { coding: ["on:1"] },
    compactionPending: true,
    lastTurnEndAt: 100,
    lastInterrupted: false,
    turn: 2,
    intentSuppressions: [
      { factoryID: "coding", rule: "r1", reason: "negation", detail: "not now", at: 3 },
    ],
    lastInjection: { tokens: 12, modes: [{ id: "coding", mode: "full" }], degraded: [], at: 50 },
  } as unknown as SessionLedger
}

describe("ledger persistence", () => {
  it("saves under ledger/<sessionID> and loads a round-tripped ledger", async () => {
    const { root, host } = await workspace()
    try {
      const ledger = sampleLedger("s1")
      await saveLedger(host, ledger)
      expect(host.storageMap.get("ledger/s1")).toEqual(ledger)
      expect(host.logs.filter((entry) => entry.level === "warn")).toEqual([])

      const loaded = await loadLedger(host, "s1")
      expect(loaded).toEqual(ledger)
      expect(warningsFor(host, "s1")).toBe(0)
    } finally {
      await cleanup({ root })
    }
  })

  it("returns a fresh version 1 ledger when none is stored", async () => {
    const { root, host } = await workspace()
    try {
      const loaded = await loadLedger(host, "missing")
      expect(loaded).toEqual(createLedger("missing"))
      expect(loaded.version).toBe(1)
      expect(warningsFor(host, "missing")).toBe(0)
      expect(host.storageMap.has("ledger/missing.corrupt")).toBe(false)
    } finally {
      await cleanup({ root })
    }
  })

  it("logs a warning, backs up a corrupt or unsupported ledger, and returns fresh", async () => {
    const { root, host } = await workspace()
    try {
      const corrupt = {
        sessionID: "s-corrupt",
        runs: "not-a-record",
        order: [],
        candidates: [],
        promptKeys: [],
      }
      const unsupported = {
        version: 99,
        sessionID: "s-version",
        order: [],
        runs: {},
        candidates: [],
        promptKeys: [],
      }
      host.storageMap.set("ledger/s-corrupt", corrupt)
      host.storageMap.set("ledger/s-version", unsupported)

      const fromCorrupt = await loadLedger(host, "s-corrupt")
      expect(fromCorrupt).toEqual(createLedger("s-corrupt"))
      expect(warningsFor(host, "s-corrupt")).toBeGreaterThan(0)
      expect(host.storageMap.get("ledger/s-corrupt.corrupt")).toEqual(corrupt)

      const fromUnsupported = await loadLedger(host, "s-version")
      expect(fromUnsupported).toEqual(createLedger("s-version"))
      expect(warningsFor(host, "s-version")).toBeGreaterThan(0)
      expect(host.storageMap.get("ledger/s-version.corrupt")).toEqual(unsupported)
    } finally {
      await cleanup({ root })
    }
  })

  it("treats stored ledgers whose runs were dropped by migration as corrupt and starts fresh", async () => {
    const { root, host } = await workspace()
    try {
      const stored = {
        version: 1,
        sessionID: "s1",
        order: ["coding", "broken"],
        runs: { coding: sampleRun(), broken: "not-a-run" },
        candidates: [],
        promptKeys: [],
      }
      host.storageMap.set("ledger/s1", stored)

      const loaded = await loadLedger(host, "s1")
      expect(loaded).toEqual(createLedger("s1"))
      expect(warningsFor(host, "s1")).toBeGreaterThan(0)
      expect(host.storageMap.get("ledger/s1.corrupt")).toEqual(stored)

      // A legacy snapshot with no runs key does not lose runs during migration.
      const noRuns = { sessionID: "s2", candidates: [], promptKeys: [] }
      host.storageMap.set("ledger/s2", noRuns)
      const restored = await loadLedger(host, "s2")
      expect(restored).toEqual(createLedger("s2"))
      expect(warningsFor(host, "s2")).toBe(0)
      expect(host.storageMap.has("ledger/s2.corrupt")).toBe(false)
    } finally {
      await cleanup({ root })
    }
  })

  it("falls back to a fresh ledger when storage.get fails", async () => {
    const { root, host } = await workspace()
    try {
      const originalGet = host.storage.get
      host.storage.get = async () => {
        throw new Error("read boom")
      }
      try {
        const loaded = await loadLedger(host, "s1")
        expect(loaded).toEqual(createLedger("s1"))
        expect(loaded.version).toBe(1)
        expect(warningsFor(host, "s1")).toBeGreaterThan(0)
        expect(
          host.logs.some(
            (entry) =>
              entry.level === "warn" &&
              String((entry.fields as { error?: unknown })?.error).includes("read boom"),
          ),
        ).toBe(true)
      } finally {
        host.storage.get = originalGet
      }
    } finally {
      await cleanup({ root })
    }
  })

  it("does not throw when storage.set fails while saving or backing up", async () => {
    const { root, host } = await workspace()
    try {
      const originalSet = host.storage.set
      host.storage.set = async () => {
        throw new Error("write boom")
      }
      try {
        const ledger = createLedger("s1")
        await expect(saveLedger(host, ledger)).resolves.toBeUndefined()
        expect(warningsFor(host, "s1")).toBeGreaterThan(0)
        expect(
          host.logs.some(
            (entry) =>
              entry.level === "warn" &&
              String((entry.fields as { error?: unknown })?.error).includes("write boom"),
          ),
        ).toBe(true)

        const corrupt = { sessionID: "s2", runs: "bad", order: [], candidates: [], promptKeys: [] }
        host.storageMap.set("ledger/s2", corrupt)
        const loaded = await loadLedger(host, "s2")
        expect(loaded).toEqual(createLedger("s2"))
        expect(
          host.logs.some(
            (entry) =>
              entry.level === "warn" &&
              entry.message.includes("cannot back up corrupt ledger for s2"),
          ),
        ).toBe(true)
      } finally {
        host.storage.set = originalSet
      }
    } finally {
      await cleanup({ root })
    }
  })
})

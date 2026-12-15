import { describe, expect, it } from "vitest"
import { consumeOnce, createLedger, onceConsumed } from "../src/core/ledger/ledger.js"

const CAP = 500

describe("onceConsumed", () => {
  it("caps per-factory consumed keys and keeps recent entries", () => {
    const ledger = createLedger("s1")
    const factoryID = "coding"
    const total = 1500

    for (let turn = 0; turn < total; turn += 1) {
      expect(consumeOnce(ledger, factoryID, `state:0@turn${turn}`)).toBe(true)
    }

    const stored = ledger.onceConsumed?.[factoryID] ?? []
    expect(stored.length).toBeLessThanOrEqual(CAP)
    expect(stored.length).toBe(CAP)

    // Oldest keys were trimmed.
    expect(onceConsumed(ledger, factoryID, "state:0@turn0")).toBe(false)
    expect(onceConsumed(ledger, factoryID, "state:0@turn1")).toBe(false)

    // Recent keys are still recognized and cannot be consumed twice.
    const recent = `state:0@turn${total - 1}`
    expect(onceConsumed(ledger, factoryID, recent)).toBe(true)
    expect(consumeOnce(ledger, factoryID, recent)).toBe(false)
    expect(ledger.onceConsumed?.[factoryID]?.length).toBe(CAP)
  })

  it("remembers a consumed key and rejects duplicates", () => {
    const ledger = createLedger("s1")
    expect(onceConsumed(ledger, "coding", "state:0")).toBe(false)
    expect(consumeOnce(ledger, "coding", "state:0")).toBe(true)
    expect(onceConsumed(ledger, "coding", "state:0")).toBe(true)
    expect(consumeOnce(ledger, "coding", "state:0")).toBe(false)
    expect(ledger.onceConsumed?.coding).toEqual(["state:0"])

    // Keys are scoped per factory.
    expect(onceConsumed(ledger, "review", "state:0")).toBe(false)
    expect(consumeOnce(ledger, "review", "state:0")).toBe(true)
  })
})

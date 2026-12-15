import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { contentHash, fullContentHash } from "../src/core/hash.js"
import { migrateLedger } from "../src/core/ledger/ledger.js"
import { Openfactories } from "../src/core/openfactories.js"
import { canonicalKey } from "../src/core/paths.js"
import { cleanup, explicitFactory, workspace, writeRepoFactory } from "./helpers.js"

describe("trust hash binding", () => {
  it("keeps the 16-hex display hash and adds a 64-hex full SHA-256", () => {
    const original = explicitFactory({ body: "Original body." })
    const edited = explicitFactory({ body: "Edited body." })

    const short = contentHash(original)
    const full = fullContentHash(original)

    expect(short).toMatch(/^[0-9a-f]{16}$/)
    expect(full).toMatch(/^[0-9a-f]{64}$/)
    expect(full).toBe(createHash("sha256").update(original, "utf8").digest("hex"))
    expect(full.startsWith(short)).toBe(true)

    expect(contentHash(edited)).not.toBe(short)
    expect(fullContentHash(edited)).not.toBe(full)
  })

  it("writes both short and full trust hashes on approve and reloads them", async () => {
    const { root, host, core } = await workspace()
    try {
      const text = explicitFactory()
      await writeRepoFactory(root, "coding", text)
      await core.command("list", "s")
      const approved = await core.command("approve coding", "s")
      expect(approved.output).toContain("Approved")

      const factory = core.registry.get("coding")
      const short = contentHash(text)
      const full = fullContentHash(text)
      expect(factory?.hash).toBe(short)
      expect(factory?.fullHash).toBe(full)

      const stored = host.storageMap.get("trust") as Record<string, unknown>
      const project = canonicalKey(root)
      expect((stored[project] as Record<string, string>).coding).toBe(short)
      expect(stored.$full).toEqual({ [project]: { coding: full } })

      const reloaded = new Openfactories(host)
      await reloaded.initialize()
      expect(reloaded.registry.get("coding")?.trusted).toBe(true)
      expect(reloaded.approvals().coding).toBe(short)
      expect(reloaded.fullApprovals().coding).toBe(full)
    } finally {
      await cleanup({ root })
    }
  })

  it("still trusts a legacy short-hash-only approval file", async () => {
    const { root, host } = await workspace()
    try {
      const text = explicitFactory()
      await writeRepoFactory(root, "coding", text)
      const short = contentHash(text)
      host.storageMap.set("trust", { [canonicalKey(root)]: { coding: short } })

      const fresh = new Openfactories(host)
      await fresh.initialize()
      expect(fresh.registry.get("coding")?.trusted).toBe(true)
      expect(fresh.approvals().coding).toBe(short)
      expect(fresh.fullApprovals().coding).toBeUndefined()
    } finally {
      await cleanup({ root })
    }
  })

  it("prefers the full hash when present, so tampering with $full revokes trust", async () => {
    const { root, host } = await workspace()
    try {
      const text = explicitFactory()
      await writeRepoFactory(root, "coding", text)
      const short = contentHash(text)
      const project = canonicalKey(root)

      host.storageMap.set("trust", {
        $version: 1,
        [project]: { coding: short },
        $full: { [project]: { coding: "0".repeat(64) } },
      })

      const tampered = new Openfactories(host)
      await tampered.initialize()
      expect(tampered.registry.get("coding")?.trusted).toBe(false)
      expect(tampered.registry.get("coding")?.usable).toBe(false)

      // Conversely, a matching full hash wins even if the legacy short value is wrong.
      host.storageMap.set("trust", {
        $version: 1,
        [project]: { coding: "0".repeat(16) },
        $full: { [project]: { coding: fullContentHash(text) } },
      })
      const strong = new Openfactories(host)
      await strong.initialize()
      expect(strong.registry.get("coding")?.trusted).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("invalidates trust on edit and restores it with new hashes on re-approve", async () => {
    const { root, host, core } = await workspace()
    try {
      await writeRepoFactory(root, "coding", explicitFactory({ body: "Original body." }))
      await core.command("list", "s")
      await core.command("approve coding", "s")
      const before = core.registry.get("coding")
      expect(before?.trusted).toBe(true)

      await writeRepoFactory(root, "coding", explicitFactory({ body: "Changed body." }))
      await core.command("list", "s")
      const changed = core.registry.get("coding")
      expect(changed?.hash).not.toBe(before?.hash)
      expect(changed?.fullHash).not.toBe(before?.fullHash)
      expect(changed?.trusted).toBe(false)

      await core.command("approve coding", "s")
      const restored = core.registry.get("coding")
      expect(restored?.trusted).toBe(true)
      expect(restored?.hash).not.toBe(before?.hash)
      expect(restored?.fullHash).not.toBe(before?.fullHash)

      const stored = host.storageMap.get("trust") as Record<string, unknown>
      const project = canonicalKey(root)
      expect((stored[project] as Record<string, string>).coding).toBe(restored?.hash)
      expect((stored.$full as Record<string, Record<string, string>>)[project]?.coding).toBe(
        restored?.fullHash,
      )

      const revoked = await core.command("revoke coding", "s")
      expect(revoked.output).toContain("Revoked")
      expect(core.registry.get("coding")?.trusted).toBe(false)
      const afterRevoke = host.storageMap.get("trust") as Record<string, unknown>
      expect((afterRevoke[project] as Record<string, string>)?.coding).toBeUndefined()
      expect(
        (afterRevoke.$full as Record<string, Record<string, string>> | undefined)?.[project]
          ?.coding,
      ).toBeUndefined()
    } finally {
      await cleanup({ root })
    }
  })

  it("normalizes fullHash on migrated run snapshots", () => {
    const text = explicitFactory()
    const hash = contentHash(text)
    const full = fullContentHash(text)
    const baseFactory = {
      id: "coding",
      layer: "repo",
      name: "Coding",
      description: "Test factory.",
      body: "Body.",
      fileText: text,
      hash,
      scope: "code-style",
      stage: "work",
    }
    const legacyLedger = {
      version: 1,
      sessionID: "s",
      order: ["coding"],
      runs: {
        coding: {
          factory: baseFactory,
          mode: "explicit",
          evidence: { rule: "explicit", detail: "load", at: 1, mode: "explicit" },
          state: "closed",
          engaged: true,
          steps: {},
          injections: 1,
          reminders: 0,
          activatedAt: 1,
          fullUntil: 1,
        },
      },
      candidates: [],
      promptKeys: [],
    }
    const migrated = migrateLedger(legacyLedger, "s")
    expect(migrated?.runs.coding?.factory.fullHash).toBe(full)

    const stored = migrateLedger(
      {
        ...legacyLedger,
        runs: {
          coding: {
            ...legacyLedger.runs.coding,
            factory: { ...baseFactory, fileText: undefined, fullHash: "stored-full" },
          },
        },
      },
      "s",
    )
    expect(stored?.runs.coding?.factory.fullHash).toBe("stored-full")

    const fallback = migrateLedger(
      {
        ...legacyLedger,
        runs: {
          coding: {
            ...legacyLedger.runs.coding,
            factory: { ...baseFactory, fileText: undefined },
          },
        },
      },
      "s",
    )
    expect(fallback?.runs.coding?.factory.fullHash).toBe(hash)
  })
})

import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { FileStorage } from "../src/adapters/codex/storage.js"
import { parseObserved as codexParseObserved } from "../src/adapters/codex/validate.js"
import { createFileStorage as hostCreateFileStorage } from "../src/adapters/host/storage.js"
import { parseObserved as hostParseObserved } from "../src/adapters/host/validate.js"
import { parseObserved as sharedParseObserved } from "../src/adapters/hostkit/observed.js"
import { createFileStorage as kitCreateFileStorage } from "../src/adapters/hostkit/storage.js"

async function tempRoot(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

describe("EXT-2 shared observed parsing", () => {
  const validPayloads: unknown[] = [
    { kind: "prompt", sessionID: "s1", text: "hi", origin: "user", extra: true },
    { kind: "prompt", sessionID: "s1", text: "hi", origin: "plugin", messageID: "m1", extra: true },
    { kind: "prompt", sessionID: "s1", text: "hi", origin: "user", messageID: "", extra: true },
    { kind: "prompt", sessionID: "s1", text: "hi", origin: "user", messageID: 42 },
    {
      kind: "tool",
      sessionID: "s1",
      callID: "c1",
      tool: "Read",
      phase: "after",
      status: "completed",
      paths: ["src/a.ts"],
      input: { path: "src/a.ts" },
      output: "contents",
      metadata: { transient: true },
      extra: "dropped",
    },
    { kind: "shell", sessionID: "s1", callID: "c1", command: "ls", cwd: "/repo", extra: true },
    {
      kind: "result",
      sessionID: "s1",
      callID: "c1",
      command: "npm test",
      exit: 0,
      output: "ok",
      extra: true,
    },
    { kind: "vcs", sessionID: "s1", dirty: false, branch: "main", extra: true },
    { kind: "turn", sessionID: "s1", phase: "start", extra: true },
    { kind: "turn", sessionID: "s1", phase: "end", outcome: "continue", extra: true },
    { kind: "factory", sessionID: "s1", factoryID: "coding", action: "load", extra: true },
    {
      kind: "factory",
      sessionID: "s1",
      factoryID: "coding",
      action: "step",
      detail: "1 done",
      extra: true,
    },
  ]

  const invalidPayloads: unknown[] = [
    null,
    [],
    "prompt",
    {},
    { kind: "nope", sessionID: "s1" },
    { kind: "prompt", sessionID: "", text: "hi", origin: "user" },
    { kind: "prompt", sessionID: "x".repeat(513), text: "hi", origin: "user" },
    { kind: "prompt", sessionID: "s1", text: "hi", origin: "other" },
    { kind: "prompt", sessionID: "s1", origin: "user" },
    { kind: "tool", sessionID: "s1", callID: "c1", tool: "Read", phase: "later" },
    { kind: "tool", sessionID: "s1", callID: "c1", tool: "Read", phase: "before", status: "other" },
    { kind: "tool", sessionID: "s1", callID: "c1", tool: "Read", phase: "before", paths: ["a", 2] },
    { kind: "shell", sessionID: "s1", callID: "c1", command: "ls" },
    {
      kind: "result",
      sessionID: "s1",
      callID: "c1",
      command: "ls",
      exit: Number.NaN,
      output: "ok",
    },
    { kind: "result", sessionID: "s1", callID: "c1", command: "ls", exit: 0 },
    { kind: "vcs", sessionID: "s1", dirty: "no", branch: "main" },
    { kind: "turn", sessionID: "s1", phase: "middle" },
    { kind: "factory", sessionID: "s1", factoryID: "coding" },
  ]

  it("agrees on valid payloads and strips extra fields", () => {
    for (const payload of validPayloads) {
      const shared = sharedParseObserved(payload)
      const host = hostParseObserved(payload)
      const codex = codexParseObserved(payload)
      expect("event" in shared, JSON.stringify(payload)).toBe(true)
      expect(host).toEqual(shared)
      expect(codex).toEqual(shared)
      if ("event" in shared) {
        expect(Object.keys(shared.event)).not.toContain("extra")
      }
    }
  })

  it("agrees on invalid payloads", () => {
    for (const payload of invalidPayloads) {
      const shared = sharedParseObserved(payload)
      const host = hostParseObserved(payload)
      const codex = codexParseObserved(payload)
      expect("error" in shared, JSON.stringify(payload)).toBe(true)
      expect(host).toEqual(shared)
      expect(codex).toEqual(shared)
    }
  })

  it("omits an empty prompt messageID and keeps a non-empty one", () => {
    const withoutMessage = sharedParseObserved({
      kind: "prompt",
      sessionID: "s1",
      text: "hi",
      origin: "user",
    })
    const emptyMessage = sharedParseObserved({
      kind: "prompt",
      sessionID: "s1",
      text: "hi",
      origin: "user",
      messageID: "",
    })
    const withMessage = sharedParseObserved({
      kind: "prompt",
      sessionID: "s1",
      text: "hi",
      origin: "user",
      messageID: "m1",
    })
    expect(emptyMessage).toEqual(withoutMessage)
    expect(withMessage).toEqual({
      event: { kind: "prompt", sessionID: "s1", text: "hi", origin: "user", messageID: "m1" },
    })
  })
})

describe("EXT-2 shared file storage", () => {
  it("re-exports the same createFileStorage function", () => {
    expect(hostCreateFileStorage).toBe(kitCreateFileStorage)
  })

  it("round-trips host and hostkit storage identically", async () => {
    const base = await tempRoot("openfactories-daemon-dedup-")
    try {
      const hostStorage = hostCreateFileStorage({ root: path.join(base, "host") })
      const kitStorage = kitCreateFileStorage({ root: path.join(base, "kit") })
      for (const storage of [hostStorage, kitStorage]) {
        await storage.set("ledger/b", { value: "b" })
        await storage.set("ledger/a", { value: "a" })
        await storage.set("ledger/c", { value: "c" })
        await storage.set("ledger/parent#agent:child", { value: "child" })
        await storage.set("trust", { project: { coding: "hash" } })

        const first = await storage.scan!({ prefix: "ledger/", limit: 2 })
        expect(first.entries.map((entry) => entry.key)).toEqual(["ledger/a", "ledger/b"])
        expect(first.next).toBe("ledger/b")

        const second = await storage.scan!({ prefix: "ledger/", limit: 10, after: first.next })
        expect(second.entries.map((entry) => entry.key)).toEqual([
          "ledger/c",
          "ledger/parent#agent:child",
        ])
        expect(second.entries[1]?.value).toEqual({ value: "child" })
        expect(second.next).toBeUndefined()

        expect(await storage.get("ledger/parent#agent:child")).toEqual({ value: "child" })
        expect(await storage.get("trust")).toEqual({ project: { coding: "hash" } })
        await storage.remove("ledger/a")
        expect(await storage.get("ledger/a")).toBeUndefined()
      }
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  it("keeps Codex FileStorage cursor, security, and layout behavior", async () => {
    const base = await tempRoot("openfactories-daemon-dedup-codex-")
    try {
      const root = path.join(base, "state")
      await fs.mkdir(root, { recursive: true })
      const storage = new FileStorage(root)
      const marker = path.join(base, "outside.json")
      await fs.writeFile(marker, JSON.stringify({ marker: "keep" }), "utf8")

      for (const key of ["ledger/s2", "ledger/s1", "ledger/s3"]) {
        await storage.set(key, { key })
      }
      await storage.set("ledger/parent#agent:child", { child: true })
      const first = await storage.scan({ prefix: "ledger/", limit: 2 })
      expect(first.entries.map((entry) => entry.key)).toEqual([
        "ledger/parent#agent:child",
        "ledger/s1",
      ])
      expect(first.next).toBe("ledger/s1")
      const second = await storage.scan({ prefix: "ledger/", limit: 2, after: first.next })
      expect(second.entries.map((entry) => entry.key)).toEqual(["ledger/s2", "ledger/s3"])
      expect(second.next).toBeUndefined()
      expect(await storage.get("ledger/parent#agent:child")).toEqual({ child: true })
      expect(await fs.readFile(path.join(root, "ledger", "s1.json"), "utf8")).toBeTruthy()

      for (const key of ["../outside", "ledger/../../outside", "ledger/.."]) {
        await expect(storage.set(key, { evil: true })).rejects.toThrow()
        await expect(storage.get(key)).rejects.toThrow()
        await expect(storage.remove(key)).rejects.toThrow()
      }
      expect(await fs.readFile(marker, "utf8")).toBe(JSON.stringify({ marker: "keep" }))
      await expect(fs.access(path.join(base, "outside.json"))).resolves.toBeUndefined()
      await expect(fs.access(path.join(root, "outside.json"))).rejects.toThrow()
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })
})

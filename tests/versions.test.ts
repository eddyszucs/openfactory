import { promises as fs, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { discoveryPath, readDiscovery, VERSION } from "../src/adapters/codex/discovery.js"
import { HOST_VERSION } from "../src/adapters/host/daemon.js"
import { checkFactoryLibrary } from "../src/core/check.js"
import { contentHash } from "../src/core/hash.js"
import { Openfactories } from "../src/core/openfactories.js"
import { canonicalKey } from "../src/core/paths.js"
import { parseTraceJsonl, TraceStore, traceToJsonl } from "../src/core/trace/trace.js"
import { cleanup, explicitFactory, factoryText, workspace, writeRepoFactory } from "./helpers.js"

async function writeFixture(root: string, id: string, name: string, text: string): Promise<void> {
  const directory = path.join(root, ".agents", "factories", id, "tests")
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, name), `${text}\n`, "utf8")
}

describe("persisted format versions", () => {
  it("loads a legacy trust map without a version sentinel", async () => {
    const { root, host } = await workspace()
    try {
      const factory = explicitFactory()
      await writeRepoFactory(root, "coding", factory)
      const hash = contentHash(factory)
      host.storageMap.set("trust", { [canonicalKey(root)]: { coding: hash } })

      const fresh = new Openfactories(host)
      await fresh.initialize()
      expect(fresh.registry.get("coding")?.trusted).toBe(true)
      expect(fresh.approvals().coding).toBe(hash)
    } finally {
      await cleanup({ root })
    }
  })

  it("saves a trust version sentinel alongside project keys and reloads it", async () => {
    const { root, host, core } = await workspace()
    try {
      await writeRepoFactory(root, "coding", explicitFactory())
      await core.command("list", "s")
      const approved = await core.command("approve coding", "s")
      expect(approved.output).toContain("Approved")

      const stored = host.storageMap.get("trust") as Record<string, unknown>
      expect(stored.$version).toBe(1)
      const project = canonicalKey(root)
      expect((stored[project] as Record<string, string>).coding).toBe(
        core.registry.get("coding")?.hash,
      )

      const reloaded = new Openfactories(host)
      await reloaded.initialize()
      expect(reloaded.registry.get("coding")?.trusted).toBe(true)
      expect(reloaded.approvals().coding).toBe(core.registry.get("coding")?.hash)
    } finally {
      await cleanup({ root })
    }
  })

  it("writes version 1 into trace JSONL and parses it back", () => {
    const trace = new TraceStore()
    trace.add(
      "s",
      { kind: "prompt", sessionID: "s", messageID: "m1", text: "fix the bug", origin: "user" },
      1,
    )
    const jsonl = traceToJsonl(trace.get("s"))
    const line = jsonl.trim().split("\n")[0]!
    expect((JSON.parse(line) as { version?: unknown }).version).toBe(1)

    const parsed = parseTraceJsonl(jsonl)
    expect(parsed.errors).toEqual([])
    expect(parsed.warnings).toEqual([])
    expect(parsed.events).toHaveLength(1)
    expect(parsed.events[0]?.kind).toBe("prompt")

    const legacy = parseTraceJsonl(
      JSON.stringify({ at: 1, kind: "prompt", summary: "fix the bug" }),
    )
    expect(legacy.errors).toEqual([])
    expect(legacy.events).toHaveLength(1)
    expect(legacy.events[0]?.kind).toBe("prompt")
  })

  it("skips an unknown trace kind with a warning instead of an error", () => {
    const jsonl = [
      JSON.stringify({ version: 1, at: 1, kind: "prompt", summary: "fix the bug" }),
      JSON.stringify({ version: 1, at: 2, kind: "future-kind", summary: "from a newer plugin" }),
    ].join("\n")
    const parsed = parseTraceJsonl(jsonl)
    expect(parsed.errors).toEqual([])
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain("line 2")
    expect(parsed.warnings[0]).toContain("future-kind")
    expect(parsed.events).toHaveLength(1)
    expect(parsed.events[0]?.kind).toBe("prompt")
  })

  it("treats an unknown-kind fixture line as a warning-level check finding", async () => {
    const { root } = await workspace()
    try {
      await writeRepoFactory(root, "coding", factoryText())
      const fixture = [
        JSON.stringify({
          version: 1,
          at: 1,
          kind: "prompt",
          summary: "fix the bug in the parser",
          data: { origin: "user" },
        }),
        JSON.stringify({
          version: 1,
          at: 2,
          kind: "tool",
          summary: "edit before src/index.ts",
          data: { callID: "c1", tool: "edit", phase: "before", paths: ["src/index.ts"] },
        }),
        JSON.stringify({
          version: 1,
          at: 3,
          kind: "result",
          summary: "npm test -> exit 0",
          data: { callID: "c2", command: "npm test", exit: 0, output: "passed" },
        }),
        JSON.stringify({ version: 1, at: 4, kind: "future-kind", summary: "from a newer plugin" }),
      ].join("\n")
      await writeFixture(root, "coding", "future.jsonl", fixture)
      const result = await checkFactoryLibrary(path.join(root, ".agents", "factories"))
      expect(result.ok).toBe(true)
      expect(
        result.findings.some(
          (finding) =>
            finding.rule === "fixture-jsonl" &&
            finding.level === "warning" &&
            finding.message.includes("line 4"),
        ),
      ).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })

  it("still reads a discovery file with a mismatched version and emits a warning", async () => {
    const { root } = await workspace()
    const data = path.join(path.dirname(root), "discovery-data")
    try {
      await fs.mkdir(data, { recursive: true })
      const base = {
        port: 1234,
        token: "token",
        pid: process.pid,
        project: root,
        dataDirectory: data,
        startedAt: 1,
      }
      await fs.writeFile(discoveryPath(data), JSON.stringify({ ...base, version: "9.9.9" }), "utf8")
      const warnings: string[] = []
      const discovery = await readDiscovery(data, (message: string) => warnings.push(message))
      expect(discovery?.port).toBe(1234)
      expect(discovery?.version).toBe("9.9.9")
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("version")

      await fs.writeFile(discoveryPath(data), JSON.stringify({ ...base, version: VERSION }), "utf8")
      const sameWarnings: string[] = []
      const same = await readDiscovery(data, (message: string) => sameWarnings.push(message))
      expect(same?.port).toBe(1234)
      expect(sameWarnings).toEqual([])

      await fs.writeFile(discoveryPath(data), JSON.stringify(base), "utf8")
      const legacy = await readDiscovery(data, () => undefined)
      expect(legacy?.port).toBe(1234)
    } finally {
      await cleanup({ root })
    }
  })

  it("derives both exported versions from package.json instead of hardcoding them", () => {
    const manifest = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")) as {
      version: string
    }
    expect(VERSION).toBe(manifest.version)
    expect(HOST_VERSION).toBe(manifest.version)

    const discoverySource = readFileSync(
      path.resolve("src", "adapters", "codex", "discovery.ts"),
      "utf8",
    )
    const hostSource = readFileSync(path.resolve("src", "adapters", "host", "daemon.ts"), "utf8")
    expect(discoverySource).not.toMatch(/export const VERSION\s*=\s*["']/)
    expect(hostSource).not.toMatch(/export const HOST_VERSION\s*=\s*["']/)
  })
})

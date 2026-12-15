import { describe, expect, it, vi } from "vitest"
import * as daemon from "../src/adapters/codex/daemon.js"
import * as discovery from "../src/adapters/codex/discovery.js"
import * as mcp from "../src/adapters/codex/mcp.js"

const state = vi.hoisted(() => ({ scrubCalls: 0, runCalls: 0 }))

function tag<T extends (...args: never[]) => unknown>(fn: T, name: string): T {
  Object.defineProperty(fn, "__mockName", { value: name })
  return fn
}

vi.mock("../src/adapters/codex/daemon.js", () => ({
  scrubEnvironment: tag(() => {
    state.scrubCalls += 1
    return []
  }, "scrubEnvironment"),
  startCodexDaemon: tag(async () => ({ close: async () => undefined }), "startCodexDaemon"),
}))

vi.mock("../src/adapters/codex/discovery.js", () => ({
  acquireDaemonLock: tag(async () => undefined, "acquireDaemonLock"),
  ensureDaemon: tag(
    async () => ({ discovery: { port: 1234, token: "test-token" } }),
    "ensureDaemon",
  ),
  releaseDaemonLock: tag(async () => undefined, "releaseDaemonLock"),
  resolveDataDirectory: tag(() => "test-data", "resolveDataDirectory"),
}))

vi.mock("../src/adapters/codex/mcp.js", () => ({
  createDaemonToolCaller: tag(() => async () => ({ ok: true }), "createDaemonToolCaller"),
  runMcpServer: tag(async () => {
    state.runCalls += 1
  }, "runMcpServer"),
}))

async function waitFor(
  check: () => boolean,
  timeoutMs = 5_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe("openfactories-mcp entrypoint", () => {
  it("attaches to an existing daemon and runs the MCP server with mocked transports", async () => {
    // Guard that all side-effecting dependencies are actually mocked before importing the bin.
    expect((daemon.scrubEnvironment as unknown as { __mockName?: string }).__mockName).toBe(
      "scrubEnvironment",
    )
    expect((discovery.ensureDaemon as unknown as { __mockName?: string }).__mockName).toBe(
      "ensureDaemon",
    )
    expect((mcp.runMcpServer as unknown as { __mockName?: string }).__mockName).toBe("runMcpServer")

    const originalArgv = process.argv
    const originalExitCode = process.exitCode
    process.argv = ["node", "openfactories-mcp"]
    process.exitCode = undefined
    try {
      vi.resetModules()
      await import("../src/bin/openfactories-mcp.js")
      await waitFor(() => typeof process.exitCode === "number", 5_000, "mcp exit code")
      expect(process.exitCode).toBe(0)
      expect(state.scrubCalls).toBe(1)
      expect(state.runCalls).toBe(1)
    } finally {
      process.argv = originalArgv
      process.exitCode = originalExitCode
    }
  })
})

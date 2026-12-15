import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { cleanup, factoryText, workspace, writeRepoFactory } from "./helpers.js"

async function waitForExitCode(timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (typeof process.exitCode !== "number") {
    if (Date.now() > deadline) throw new Error("CLI did not set an exit code")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function runCli(
  argv: string[],
): Promise<{ exitCode: number | undefined; logs: string[]; errors: string[] }> {
  const originalArgv = process.argv
  const originalExitCode = process.exitCode
  const logs: string[] = []
  const errors: string[] = []
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "))
  })
  const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "))
  })
  process.argv = argv
  process.exitCode = undefined
  try {
    vi.resetModules()
    await import("../src/cli.js")
    await waitForExitCode()
    return { exitCode: process.exitCode as number | undefined, logs, errors }
  } finally {
    logSpy.mockRestore()
    errorSpy.mockRestore()
    process.argv = originalArgv
    process.exitCode = originalExitCode
  }
}

describe("cli entrypoint", () => {
  it("prints usage and exits 2 with no command", async () => {
    const result = await runCli(["node", "openfactories"])
    expect(result.exitCode).toBe(2)
    expect(result.logs.join("\n")).toContain("Usage: openfactories check")
  })

  it("prints usage and exits 0 for help", async () => {
    const result = await runCli(["node", "openfactories", "help"])
    expect(result.exitCode).toBe(0)
    expect(result.logs.join("\n")).toContain("Usage: openfactories check")
  })

  it("rejects an unknown command with exit code 2", async () => {
    const result = await runCli(["node", "openfactories", "unknown-command"])
    expect(result.exitCode).toBe(2)
    expect(result.errors.join("\n")).toContain("unknown command: unknown-command")
    expect(result.errors.join("\n")).toContain("Usage: openfactories check")
  })

  it("runs check --json against a temporary factory library", async () => {
    const { root } = await workspace()
    try {
      await writeRepoFactory(root, "coding", factoryText())
      const library = path.join(root, ".agents", "factories")
      const result = await runCli(["node", "openfactories", "check", library, "--json"])
      expect(result.exitCode).toBe(0)
      expect(result.logs).toHaveLength(1)
      const parsed = JSON.parse(result.logs[0] ?? "") as { ok: boolean; factories: number }
      expect(parsed.ok).toBe(true)
      expect(parsed.factories).toBe(1)
    } finally {
      await cleanup({ root })
    }
  })

  it("exits 1 when the library has an error", async () => {
    const { root } = await workspace()
    try {
      await writeRepoFactory(
        root,
        "coding",
        factoryText({ intent: '    intent:\n      - regex: "["\n' }),
      )
      const library = path.join(root, ".agents", "factories")
      const result = await runCli(["node", "openfactories", "check", library])
      expect(result.exitCode).toBe(1)
      expect(result.logs.join("\n")).toContain("coding")
    } finally {
      await cleanup({ root })
    }
  })
})

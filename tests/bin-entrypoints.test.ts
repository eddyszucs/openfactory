import { describe, expect, it, vi } from "vitest"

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

describe("process entry points", () => {
  it("openfactories-host --help prints usage without starting a daemon", async () => {
    const originalArgv = process.argv
    const logs: string[] = []
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "))
    })
    process.argv = ["node", "openfactories-host", "--help"]
    try {
      vi.resetModules()
      await import("../src/bin/openfactories-host.js")
      await waitFor(() => logs.length > 0, 5_000, "host usage output")
      expect(logs.join("\n")).toContain("Usage: openfactories-host --project <dir>")
    } finally {
      logSpy.mockRestore()
      process.argv = originalArgv
    }
  })

  it("openfactories-claude-host --help prints usage without starting a daemon", async () => {
    const originalArgv = process.argv
    const originalExitCode = process.exitCode
    const logs: string[] = []
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "))
    })
    process.argv = ["node", "openfactories-claude-host", "--help"]
    try {
      vi.resetModules()
      await import("../src/bin/openfactories-claude-host.js")
      await waitFor(() => logs.length > 0, 5_000, "Claude host usage output")
      expect(logs.join("\n")).toContain("Usage: openfactories-claude-host --project <dir>")
    } finally {
      logSpy.mockRestore()
      process.argv = originalArgv
      process.exitCode = originalExitCode
    }
  })

  it("openfactories-hook with no event prints usage and empty JSON", async () => {
    const originalArgv = process.argv
    const originalExitCode = process.exitCode
    const stdout: string[] = []
    const stderr: string[] = []
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      stdout.push(String(chunk))
      return true
    }) as never)
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderr.push(String(chunk))
      return true
    }) as never)
    process.argv = ["node", "openfactories-hook"]
    process.exitCode = undefined
    try {
      vi.resetModules()
      await import("../src/bin/openfactories-hook.js")
      await waitFor(() => typeof process.exitCode === "number", 5_000, "hook exit code")
      expect(process.exitCode).toBe(0)
      expect(stderr.join("")).toContain("Usage: openfactories-hook <HookEvent>")
      expect(stdout.join("")).toBe("{}\n")
    } finally {
      stdoutSpy.mockRestore()
      stderrSpy.mockRestore()
      process.argv = originalArgv
      process.exitCode = originalExitCode
    }
  })
})

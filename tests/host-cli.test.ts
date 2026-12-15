import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import { runHostCli } from "../src/adapters/host/host-cli.js"

async function withFakeStdin<T>(
  value: { isTTY?: boolean; chunks?: string[] },
  action: () => Promise<T>,
): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, "stdin")
  const chunks = [...(value.chunks ?? [])]
  const fake = {
    isTTY: value.isTTY ?? false,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield Buffer.from(chunk, "utf8")
    },
  }
  Object.defineProperty(process, "stdin", { value: fake, configurable: true })
  try {
    return await action()
  } finally {
    if (descriptor) Object.defineProperty(process, "stdin", descriptor)
  }
}

describe("host-cli entrypoint", () => {
  it("prints usage and returns 2 when the command is missing or unknown", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      expect(await runHostCli([])).toBe(2)
      expect(errorSpy).toHaveBeenCalledWith(
        "Usage: openfactories-host <compaction|session-end> [--project <dir>] [--discovery <file>]",
      )
      expect(await runHostCli(["bogus"])).toBe(2)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("returns 0 when there is no discovery file, without throwing", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-host-cli-"))
    try {
      const project = path.join(base, "repo")
      await fs.mkdir(project, { recursive: true })
      const code = await withFakeStdin({ isTTY: true }, () =>
        runHostCli(["compaction", "--project", project]),
      )
      expect(code).toBe(0)

      const explicitDiscovery = path.join(base, "missing-daemon.json")
      const missingCode = await withFakeStdin(
        { chunks: ['{"session_id":"s1","cwd":"ignored"}'] },
        () =>
          runHostCli(["session-end", `--project=${project}`, `--discovery=${explicitDiscovery}`]),
      )
      expect(missingCode).toBe(0)
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  it("returns 0 when the discovery file is malformed", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-host-cli-"))
    try {
      const discovery = path.join(base, "daemon.json")
      await fs.writeFile(discovery, "not json", "utf8")
      const code = await withFakeStdin({ isTTY: true }, () =>
        runHostCli(["compaction", "--project", base, "--discovery", discovery]),
      )
      expect(code).toBe(0)
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })
})

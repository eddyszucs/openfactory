import { promises as fs } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { startCodexDaemon } from "../src/adapters/codex/daemon.js"
import { requestJson } from "../src/adapters/codex/discovery.js"
import { cleanup, workspace } from "./helpers.js"

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error("timed out waiting for log flush")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function restoreLogEnv(original: string | undefined): void {
  if (original === undefined) delete process.env.OPENFACTORIES_LOG_FILE
  else process.env.OPENFACTORIES_LOG_FILE = original
}

async function postPrompt(url: string, token: string, cwd: string): Promise<void> {
  await requestJson(`${url}/hook/UserPromptSubmit`, {
    method: "POST",
    token,
    body: { session_id: "s1", turn_id: "turn-1", cwd, prompt: "/factory report" },
  })
}

describe("Codex daemon log file", () => {
  it("rotates an oversized log file and writes the new log line asynchronously", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "data")
    const logFile = path.join(path.dirname(base.root), "daemon.log")
    const original = process.env.OPENFACTORIES_LOG_FILE
    let daemon: Awaited<ReturnType<typeof startCodexDaemon>> | undefined
    try {
      await fs.writeFile(logFile, "old\n".repeat(1024), "utf8")
      expect((await fs.stat(logFile)).size).toBe(4096)
      process.env.OPENFACTORIES_LOG_FILE = logFile

      daemon = await startCodexDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        home: base.home,
        builtinFactoriesDir: base.builtin,
        logMaxBytes: 100,
      })
      const url = `http://127.0.0.1:${daemon.discovery.port}`
      await postPrompt(url, daemon.discovery.token, base.root)

      await waitFor(async () => {
        const fresh = await fs.readFile(logFile, "utf8").catch(() => "")
        const rotated = await fs
          .stat(`${logFile}.1`)
          .then(() => true)
          .catch(() => false)
        return rotated && fresh.includes("hook response")
      })

      const fresh = await fs.readFile(logFile)
      expect(fresh.toString("utf8")).toContain("hook response")
      expect(fresh.length).toBeLessThan(4096)
      expect((await fs.stat(`${logFile}.1`)).size).toBeGreaterThan(0)
    } finally {
      if (daemon) await daemon.close()
      restoreLogEnv(original)
      await cleanup(base)
    }
  })

  it("appends lines to a normal log file without rotating it", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "data")
    const logFile = path.join(path.dirname(base.root), "daemon.log")
    const original = process.env.OPENFACTORIES_LOG_FILE
    let daemon: Awaited<ReturnType<typeof startCodexDaemon>> | undefined
    try {
      process.env.OPENFACTORIES_LOG_FILE = logFile

      daemon = await startCodexDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        home: base.home,
        builtinFactoriesDir: base.builtin,
      })
      const url = `http://127.0.0.1:${daemon.discovery.port}`
      await postPrompt(url, daemon.discovery.token, base.root)

      await waitFor(async () => {
        const content = await fs.readFile(logFile, "utf8").catch(() => "")
        return content.includes("hook response")
      })

      const content = await fs.readFile(logFile, "utf8")
      expect(content).toContain("daemon listening")
      expect(content).toContain("hook request")
      expect(content).toContain("hook response")
      await expect(fs.stat(`${logFile}.1`)).rejects.toThrow()
    } finally {
      if (daemon) await daemon.close()
      restoreLogEnv(original)
      await cleanup(base)
    }
  })
})

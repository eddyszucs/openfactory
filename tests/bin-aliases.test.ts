import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function readPackageBin(): Record<string, string> {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
    bin?: Record<string, string>
  }
  return pkg.bin ?? {}
}

describe("published daemon bin aliases", () => {
  it("exposes explicit Claude and Codex host bins with openfactories-host kept as the deprecated Codex alias", () => {
    const bin = readPackageBin()
    expect(bin["openfactories-claude-host"]).toBe("./dist/bin/openfactories-claude-host.js")
    expect(bin["openfactories-codex-host"]).toBe("./dist/bin/openfactories-host.js")
    expect(bin["openfactories-host"]).toBe("./dist/bin/openfactories-host.js")
  })

  it("maps every published bin to an existing source bin file", () => {
    const bin = readPackageBin()
    for (const [name, target] of Object.entries(bin)) {
      expect(target, `${name} should point into ./dist/`).toMatch(/^\.\/dist\/.+\.js$/)
      const relative = target.slice("./dist/".length).replace(/\.js$/, ".ts")
      const source = path.join(repoRoot, "src", relative)
      expect(existsSync(source), `${name} target ${target} should have source ${source}`).toBe(true)
    }
  })

  it("Claude host wrapper delegates to runDaemonCli and reports failures", () => {
    const sourcePath = path.join(repoRoot, "src", "bin", "openfactories-claude-host.ts")
    expect(existsSync(sourcePath), `${sourcePath} should exist`).toBe(true)
    const source = readFileSync(sourcePath, "utf8")
    expect(source).toMatch(
      /import\s*\{\s*runDaemonCli\s*\}\s*from\s*"\.\.\/adapters\/host\/daemon-main\.js"/,
    )
    expect(source).toContain("runDaemonCli(process.argv.slice(2))")
    expect(source).toContain("process.exitCode")
    expect(source).toContain("process.stderr.write")
  })
})

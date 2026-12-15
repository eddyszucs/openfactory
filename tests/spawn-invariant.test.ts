import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

function sourceFiles(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...sourceFiles(full))
    else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full)
  }
  return files
}

function isAllowedSpawnFile(relativePath: string): boolean {
  return (
    relativePath === "src/core/shell/shell.ts" || relativePath.startsWith("src/adapters/hostkit/")
  )
}

describe("spawn invariant", () => {
  it("keeps process spawning inside core/shell and adapters/hostkit", () => {
    const files = sourceFiles(path.join(process.cwd(), "src"))
    expect(files.length).toBeGreaterThan(20)
    const offenders: string[] = []
    for (const file of files) {
      const relativePath = path.relative(process.cwd(), file).split(path.sep).join("/")
      if (isAllowedSpawnFile(relativePath)) continue
      const lines = readFileSync(file, "utf8").split(/\r?\n/)
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!
        const trimmed = line.trim()
        if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*"))
          continue
        if (/\bspawn\s*\(/.test(line)) {
          offenders.push(`${relativePath}:${index + 1}: ${trimmed}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it("scrubs credential-shaped variables through the shared host helper", async () => {
    const hostkit = await import("../src/adapters/hostkit/env.js")
    const source: NodeJS.ProcessEnv = {
      PATH: "x",
      HOME: "x",
      TEMP: "x",
      NORMAL_VALUE: "keep",
      OPENAI_API_KEY: "secret",
      GITHUB_TOKEN: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
      DB_PASSWORD: "secret",
      AUTH_COOKIE: "secret",
      SESSION_ID: "secret",
    }

    const scrubbed = hostkit.scrubbedEnvironment(source)
    expect(scrubbed).toMatchObject({
      PATH: "x",
      HOME: "x",
      TEMP: "x",
      NORMAL_VALUE: "keep",
    })
    for (const key of [
      "OPENAI_API_KEY",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "DB_PASSWORD",
      "AUTH_COOKIE",
      "SESSION_ID",
    ]) {
      expect(scrubbed[key]).toBeUndefined()
    }

    const copy = { ...source }
    const removed = hostkit.scrubCredentialEnvironment(copy)
    expect(removed.sort()).toEqual([
      "AUTH_COOKIE",
      "AWS_SECRET_ACCESS_KEY",
      "DB_PASSWORD",
      "GITHUB_TOKEN",
      "OPENAI_API_KEY",
      "SESSION_ID",
    ])
    expect(copy.PATH).toBe("x")
    expect(copy.NORMAL_VALUE).toBe("keep")
    expect(copy.OPENAI_API_KEY).toBeUndefined()
  })
})

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

interface ExportEntry {
  types?: string
  import?: string
}

interface PackageManifest {
  name?: string
  version?: string
  type?: string
  main?: string
  types?: string
  bin?: Record<string, string>
  files?: string[]
  exports?: Record<string, ExportEntry>
}

interface TsConfigManifest {
  compilerOptions?: {
    rootDir?: string
    outDir?: string
    module?: string
    moduleResolution?: string
  }
  include?: string[]
}

interface LockManifest {
  version?: string
  packages?: Record<string, { version?: string }>
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(readFileSync(path.join(repoRoot, relativePath), "utf8")) as T
}

function normalizeRelative(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "")
}

function sourceForBuiltTarget(target: string, rootDir: string, outDir: string): string {
  const normalized = normalizeRelative(target)
  const prefix = `${normalizeRelative(outDir)}/`
  expect(normalized.startsWith(prefix), `${target} should point under ${prefix}`).toBe(true)
  const relative = normalized.slice(prefix.length)
  if (relative.endsWith(".d.ts")) return `${rootDir}/${relative.slice(0, -".d.ts".length)}.ts`
  if (relative.endsWith(".js")) return `${rootDir}/${relative.slice(0, -".js".length)}.ts`
  throw new Error(`${target} is not a JavaScript or declaration file`)
}

describe("package manifest", () => {
  it("keeps the package, lockfile, and Claude plugin manifest versions in sync", () => {
    const pkg = readJson<PackageManifest>("package.json")
    const plugin = readJson<{ version?: string }>("plugin/.claude-plugin/plugin.json")
    const lock = readJson<LockManifest>("package-lock.json")

    expect(typeof pkg.version).toBe("string")
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/)
    expect(plugin.version).toBe(pkg.version)
    expect(lock.version).toBe(pkg.version)
    expect(lock.packages?.[""]?.version).toBe(pkg.version)
  })

  it("maps every bin to a compiled dist entry backed by a TypeScript source in the build", () => {
    const pkg = readJson<PackageManifest>("package.json")
    const tsconfig = readJson<TsConfigManifest>("tsconfig.json")
    const rootDir = normalizeRelative(tsconfig.compilerOptions?.rootDir ?? "")
    const outDir = normalizeRelative(tsconfig.compilerOptions?.outDir ?? "")

    expect(rootDir).toBe("src")
    expect(outDir).toBe("dist")
    expect(tsconfig.include).toContain("src/**/*.ts")

    const bin = pkg.bin ?? {}
    expect(Object.keys(bin).sort()).toEqual(
      [
        "openfactories",
        "openfactories-claude-host",
        "openfactories-codex-host",
        "openfactories-host",
        "openfactories-hook",
        "openfactories-mcp",
      ].sort(),
    )

    for (const [name, target] of Object.entries(bin)) {
      expect(target, `${name} bin target`).toMatch(/^\.\/dist\/.+\.js$/)
      const sourceRelative = sourceForBuiltTarget(target, rootDir, outDir)
      const sourcePath = path.join(repoRoot, sourceRelative)
      expect(existsSync(sourcePath), `${name} source ${sourceRelative} should exist`).toBe(true)
      const source = readFileSync(sourcePath, "utf8")
      expect(source.split(/\r?\n/)[0], `${name} source shebang`).toBe("#!/usr/bin/env node")
    }
  })

  it("publishes required runtime assets and excludes private or generated paths", () => {
    const pkg = readJson<PackageManifest>("package.json")
    const files = (pkg.files ?? []).map((entry) => normalizeRelative(entry).replace(/\/+$/, ""))

    for (const required of [
      "dist",
      "factories",
      "codex",
      "plugin",
      "README.md",
      "LICENSE",
      "CONTRIBUTING.md",
    ]) {
      expect(files, `files should include ${required}`).toContain(required)
    }

    expect(files).not.toContain("")
    expect(files).not.toContain(".")
    expect(files).not.toContain("*")
    const forbidden =
      /^(?:tests|notes|\.live|AGENTS\.md|node_modules|src|coverage|\.github|\.git)(?:\/|$)/
    for (const entry of files) {
      expect(entry, `files must not include ${entry}`).not.toMatch(forbidden)
    }
  })

  it("maps both package exports to built files inside the published whitelist", () => {
    const pkg = readJson<PackageManifest>("package.json")
    const tsconfig = readJson<TsConfigManifest>("tsconfig.json")
    const rootDir = normalizeRelative(tsconfig.compilerOptions?.rootDir ?? "")
    const outDir = normalizeRelative(tsconfig.compilerOptions?.outDir ?? "")
    const files = (pkg.files ?? []).map((entry) => normalizeRelative(entry).replace(/\/+$/, ""))
    const exportsMap = pkg.exports ?? {}

    expect(files).toContain(outDir)
    expect(Object.keys(exportsMap)).toEqual(expect.arrayContaining([".", "./core"]))

    for (const key of [".", "./core"]) {
      const entry = exportsMap[key]
      expect(entry, `${key} export should be an object`).toBeTypeOf("object")
      expect(entry?.import, `${key} import target`).toMatch(/^\.\/dist\/.+\.js$/)
      expect(entry?.types, `${key} types target`).toMatch(/^\.\/dist\/.+\.d\.ts$/)
      for (const [kind, target] of [
        ["import", entry?.import],
        ["types", entry?.types],
      ] as const) {
        expect(target, `${key} ${kind} target`).toBeTypeOf("string")
        const sourceRelative = sourceForBuiltTarget(target ?? "", rootDir, outDir)
        expect(
          existsSync(path.join(repoRoot, sourceRelative)),
          `${key} ${kind} source ${sourceRelative} should exist`,
        ).toBe(true)
        expect(normalizeRelative(target ?? "").startsWith(`${outDir}/`)).toBe(true)
      }
    }

    expect(normalizeRelative(pkg.main ?? "")).toBe(normalizeRelative(exportsMap["."]?.import ?? ""))
    expect(normalizeRelative(pkg.types ?? "")).toBe(normalizeRelative(exportsMap["."]?.types ?? ""))
    expect(pkg.type).toBe("module")
  })
})

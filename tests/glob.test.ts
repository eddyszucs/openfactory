import { describe, expect, it } from "vitest"
import { matchesAny, matchesGlob, pathMatches } from "../src/core/glob.js"

describe("glob matching", () => {
  it("matches include patterns and dotfiles", () => {
    expect(matchesGlob("src/index.ts", "src/**")).toBe(true)
    expect(matchesGlob("src/nested/file.ts", "src/**/*.ts")).toBe(true)
    expect(matchesGlob("src/readme.md", "src/**/*.ts")).toBe(false)
    expect(matchesGlob(".github/workflows/ci.yml", ".github/**")).toBe(true)
    expect(matchesGlob("src/deep/index.test.ts", "**/*.test.ts")).toBe(true)
  })

  it("uses platform case sensitivity", () => {
    expect(matchesGlob("src/Index.ts", "src/index.ts")).toBe(process.platform === "win32")
  })

  it("matches any pattern and treats an empty or missing list as no match", () => {
    expect(matchesAny("src/index.ts", ["docs/**", "src/**"])).toBe(true)
    expect(matchesAny("src/index.ts", ["docs/**", "tests/**"])).toBe(false)
    expect(matchesAny("src/index.ts", [])).toBe(false)
    expect(matchesAny("src/index.ts", undefined)).toBe(false)
    expect(matchesAny(".env", [".env"])).toBe(true)
  })

  it("applies include and exclude path specs", () => {
    const spec = { include: ["src/**"], exclude: ["**/*.md", "src/generated/**"] }
    expect(pathMatches("src/index.ts", spec)).toBe(true)
    expect(pathMatches("src/index.md", spec)).toBe(false)
    expect(pathMatches("src/generated/api.ts", spec)).toBe(false)
    expect(pathMatches("docs/guide.md", spec)).toBe(false)
  })

  it("lets spec include override default include and merges excludes", () => {
    const defaults = { include: ["src/**"], exclude: ["**/*.test.ts"] }
    expect(pathMatches("src/index.ts", undefined, defaults)).toBe(true)
    expect(pathMatches("docs/index.ts", undefined, defaults)).toBe(false)
    expect(pathMatches("src/index.test.ts", undefined, defaults)).toBe(false)

    const spec = { include: ["docs/**"], exclude: ["docs/drafts/**"] }
    expect(pathMatches("docs/index.md", spec, defaults)).toBe(true)
    expect(pathMatches("src/index.ts", spec, defaults)).toBe(false)
    // Default excludes still apply alongside the spec's excludes.
    expect(pathMatches("docs/index.test.ts", spec, defaults)).toBe(false)
    expect(pathMatches("docs/drafts/note.md", spec, defaults)).toBe(false)
  })

  it("accepts everything when no include is configured, except excludes", () => {
    expect(pathMatches("anything/file.ts", {})).toBe(true)
    expect(pathMatches("anything/file.ts", undefined)).toBe(true)
    expect(pathMatches("dist/app.js", { exclude: ["dist/**"] })).toBe(false)
    expect(pathMatches("src/app.ts", { exclude: ["dist/**"] })).toBe(true)
  })
})

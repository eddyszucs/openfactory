import { describe, expect, it } from "vitest"
import { compilePattern, findPattern, MAX_PATTERN_LENGTH, testPattern } from "../src/core/regex.js"

describe("pattern compilation", () => {
  it("compiles the PCRE (?i) prefix into native flags", () => {
    const compiled = compilePattern("(?i)refactor")
    expect("error" in compiled).toBe(false)
    if ("error" in compiled) return
    expect(compiled.source).toBe("(?i)refactor")
    expect(compiled.regex.flags).toContain("i")
    expect(compiled.regex.source).toBe("refactor")
    expect(compiled.regex.test("REFACTOR")).toBe(true)
  })

  it("supports multiple flags and an anchored prefix", () => {
    const compiled = compilePattern("(?im)^hello$")
    expect("error" in compiled).toBe(false)
    if ("error" in compiled) return
    expect(compiled.regex.flags).toContain("i")
    expect(compiled.regex.flags).toContain("m")
    expect(compiled.regex.test("HELLO\nworld")).toBe(true)
    expect(compiled.regex.test("say hello")).toBe(false)

    const anchored = compilePattern("^(?i)start")
    expect("error" in anchored).toBe(false)
    if ("error" in anchored) return
    expect(anchored.regex.test("START here")).toBe(true)
    expect(anchored.regex.test("not start here")).toBe(false)
  })

  it("returns an error object for invalid patterns instead of throwing", () => {
    const compiled = compilePattern("[")
    expect("error" in compiled).toBe(true)
    if ("error" in compiled) {
      expect(compiled.error.length).toBeGreaterThan(0)
    }
    expect(compilePattern("a".repeat(MAX_PATTERN_LENGTH + 1))).toEqual({
      error: `pattern is longer than ${MAX_PATTERN_LENGTH} characters`,
    })
  })

  it("tests and finds patterns without leaking regex state", () => {
    expect(testPattern("(?i)fix", "FIX the bug")).toBe(true)
    expect(testPattern("(?i)fix", "explain the code")).toBe(false)
    expect(testPattern("[", "anything")).toBe(false)

    const found = findPattern("(?i)(fix)\\s+(bug)", "please FIX bug now")
    expect(found).not.toBeNull()
    expect(found?.[0]).toBe("FIX bug")
    expect(found?.[1]).toBe("FIX")
    expect(found?.index).toBe(7)
    expect(findPattern("(?i)fix", "nothing here")).toBeNull()
    expect(findPattern("[", "anything")).toBeNull()
  })
})

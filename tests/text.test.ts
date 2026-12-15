import { describe, expect, it } from "vitest"
import { closest, estimateTokens, levenshtein, oneLine } from "../src/core/text.js"

describe("text helpers", () => {
  it("computes Levenshtein distance", () => {
    expect(levenshtein("", "")).toBe(0)
    expect(levenshtein("same", "same")).toBe(0)
    expect(levenshtein("kitten", "sitting")).toBe(3)
    expect(levenshtein("", "abc")).toBe(3)
    expect(levenshtein("abc", "")).toBe(3)
    expect(levenshtein("flaw", "lawn")).toBe(2)
  })

  it("suggests the closest ids case-insensitively within the distance threshold", () => {
    expect(closest("codng", ["coding", "review", "deploy"])).toEqual(["coding"])
    expect(closest("CODNG", ["coding", "review"])).toEqual(["coding"])
    expect(closest("revie", ["coding", "review", "deploy"])).toEqual(["review"])
    expect(closest("zzzzzzzzzz", ["coding", "review"])).toEqual([])
  })

  it("respects the closest limit", () => {
    expect(closest("cat", ["cat", "bat", "hat", "mat"], 2)).toEqual(["cat", "bat"])
    expect(closest("cat", ["cat", "bat", "hat"], 1)).toEqual(["cat"])
    expect(closest("cat", [], 3)).toEqual([])
  })

  it("estimates tokens conservatively at four characters per token", () => {
    expect(estimateTokens("")).toBe(0)
    expect(estimateTokens("a")).toBe(1)
    expect(estimateTokens("abcd")).toBe(1)
    expect(estimateTokens("abcde")).toBe(2)
    expect(estimateTokens("a".repeat(40))).toBe(10)
    expect(estimateTokens("a".repeat(41))).toBe(11)
  })

  it("collapses whitespace and truncates with an ellipsis", () => {
    expect(oneLine("  hello\n\tworld   again  ")).toBe("hello world again")
    expect(oneLine("short", 10)).toBe("short")
    expect(oneLine("abcdefghij", 10)).toBe("abcdefghij")
    expect(oneLine("abcdefghijklmno", 10)).toBe("abcdefg...")
    expect(oneLine("a".repeat(200))).toHaveLength(160)
    expect(oneLine("a".repeat(200)).endsWith("...")).toBe(true)
  })
})

import { describe, expect, it } from "vitest"
import { tokenize } from "../src/core/tokenize.js"

describe("tokenize", () => {
  it("splits on whitespace", () => {
    expect(tokenize("alpha beta gamma")).toEqual(["alpha", "beta", "gamma"])
    expect(tokenize("  alpha\tbeta\n\r gamma  ")).toEqual(["alpha", "beta", "gamma"])
    expect(tokenize("")).toEqual([])
    expect(tokenize("   \n\t")).toEqual([])
  })

  it("keeps quoted tokens together and removes the quotes", () => {
    expect(tokenize('"fix the bug" now')).toEqual(["fix the bug", "now"])
    expect(tokenize("'single quoted value' next")).toEqual(["single quoted value", "next"])
    expect(tokenize('--flag="a b" plain')).toEqual(["--flag=a b", "plain"])
    expect(tokenize('a "b c" d')).toEqual(["a", "b c", "d"])
  })

  it("supports backslash escapes inside quotes and keeps backslashes outside quotes", () => {
    expect(tokenize('"say \\"hi\\"" next')).toEqual(['say "hi"', "next"])
    expect(tokenize("'it\\'s fine'")).toEqual(["it's fine"])
    expect(tokenize("a\\b c")).toEqual(["a\\b", "c"])
  })

  it("returns the accumulated text for an unterminated quote", () => {
    expect(tokenize('before "still open')).toEqual(["before", "still open"])
    expect(tokenize("'open single")).toEqual(["open single"])
  })
})

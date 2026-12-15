import path from "node:path"
import { describe, expect, it } from "vitest"

import { canonicalKey } from "../src/core/paths.js"

describe("canonicalKey", () => {
  it("treats macOS paths case-insensitively", () => {
    expect(canonicalKey("/Users/Foo/Proj", "darwin")).toBe(
      canonicalKey("/Users/foo/proj", "darwin"),
    )
  })

  it("lowercases Windows paths", () => {
    const resolved = path.resolve("/Users/Foo/Proj").toLowerCase()
    expect(canonicalKey("/Users/Foo/Proj", "win32")).toBe(resolved)
    expect(canonicalKey("/Users/Foo/Proj", "win32")).toBe(
      canonicalKey("/Users/foo/proj", "win32"),
    )
  })

  it("preserves case on POSIX platforms", () => {
    expect(canonicalKey("/Users/Foo/Proj", "linux")).not.toBe(
      canonicalKey("/Users/foo/proj", "linux"),
    )
  })

  it("defaults to the current platform's behavior", () => {
    expect(canonicalKey("/Users/Foo/Proj")).toBe(
      canonicalKey("/Users/Foo/Proj", process.platform),
    )
    if (process.platform === "win32" || process.platform === "darwin") {
      expect(canonicalKey("/Users/Foo/Proj")).toBe(
        canonicalKey("/Users/foo/proj"),
      )
    } else {
      expect(canonicalKey("/Users/Foo/Proj")).not.toBe(
        canonicalKey("/Users/foo/proj"),
      )
    }
  })
})

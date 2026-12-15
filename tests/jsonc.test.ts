import { describe, expect, it } from "vitest"
import { parseJsonc, stripJsonComments } from "../src/core/jsonc.js"

describe("jsonc parsing", () => {
  it("strips line and block comments outside strings", () => {
    const input = `{
      // a line comment
      "name": "openfactories", /* inline block */
      "nested": {
        /* multi
           line */
        "value": 1
      }
    }`
    const stripped = stripJsonComments(input)
    expect(stripped).not.toContain("a line comment")
    expect(stripped).not.toContain("inline block")
    expect(stripped).not.toContain("multi")
    expect(parseJsonc(input)).toEqual({ name: "openfactories", nested: { value: 1 } })
  })

  it("leaves comment markers inside strings untouched", () => {
    const value = {
      url: "https://example.com//path",
      block: "/* not a comment */",
      escaped: 'say "// still a string"',
      comma: "a, b",
    }
    const input = `{
      // comment before the object
      "url": "https://example.com//path",
      "block": "/* not a comment */",
      "escaped": "say \\"// still a string\\"",
      "comma": "a, b"
    }`
    expect(parseJsonc(input)).toEqual(value)
    expect(stripJsonComments('{"value":"/*keep*/"}')).toBe('{"value":"/*keep*/"}')
  })

  it("tolerates trailing commas in objects and arrays", () => {
    const input = `{
      // trailing commas
      "list": [1, 2, 3,],
      "source": {
        "include": ["src/**",],
      },
    }`
    expect(parseJsonc(input)).toEqual({
      list: [1, 2, 3],
      source: { include: ["src/**"] },
    })
  })

  it("throws on malformed JSON and unterminated block comments", () => {
    expect(() => parseJsonc("{ invalid")).toThrow()
    expect(() => parseJsonc('{"value": 1,,}')).toThrow()
    expect(() => parseJsonc('{"value": 1 /* unterminated')).toThrow()
  })
})

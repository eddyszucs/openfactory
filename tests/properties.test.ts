import path from "node:path"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { matchesAny, matchesGlob, pathMatches } from "../src/core/glob.js"
import {
  neutralizeFence,
  renderDigest,
  renderFull,
  renderInjection,
} from "../src/core/inject/render.js"
import {
  canonicalKey,
  isInside,
  isMachineAbsolutePath,
  toPosix,
  toRepoRelative,
} from "../src/core/paths.js"
import { redactHome, redactSecrets } from "../src/core/redact.js"
import { tokenize } from "../src/core/tokenize.js"
import { explainIntent, matchIntent } from "../src/core/triggers/intent.js"
import type { Factory, IntentRule, Run } from "../src/core/types.js"

const RUN_OPTIONS = { numRuns: 100, seed: 20261215 } as const

const weirdParts = [
  "a",
  "Z",
  "0",
  " ",
  "\t",
  "\n",
  "\r",
  "'",
  '"',
  "\\",
  "\u00a0",
  "\u2003",
  "\u2019",
  "İ",
  "Σ",
  "😀",
  "\u0307",
  "<",
  ">",
  "/",
  ".",
]

const weirdTextArb = fc.oneof(
  fc.array(fc.constantFrom(...weirdParts), { maxLength: 40 }).map((parts) => parts.join("")),
  fc.string({ maxLength: 40 }),
)

const safeCharArb = fc.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-".split(""),
)

const safeSegmentArb = fc
  .array(safeCharArb, { minLength: 1, maxLength: 8 })
  .map((characters) => characters.join(""))
  .filter((segment) => segment !== "." && segment !== "..")

const safeTokenArb = fc
  .array(
    fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("")),
    {
      minLength: 8,
      maxLength: 24,
    },
  )
  .map((characters) => characters.join(""))

function makeRun(id: string, body: string, description = "A factory description."): Run {
  const factory: Factory = {
    id,
    layer: "global",
    source: { path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` },
    name: id,
    description,
    body,
    fileText: body,
    hash: "hash",
    fullHash: "a".repeat(64),
    autoinvoke: false,
    scope: id,
    stage: "work",
    intent: [],
    state: [],
    engage: [],
    closing: [{ step: 2, id: "done", attest: true }],
    requires: [],
    budget: {},
    steps: [{ number: 1, text: "Do it.", section: "steps" }],
    lint: [],
    valid: true,
    trusted: true,
    usable: true,
  }
  return {
    factory,
    mode: "explicit",
    evidence: { rule: "explicit", detail: "test", at: 1, mode: "explicit" },
    state: "active",
    engaged: true,
    steps: { "1": { status: "open" }, "2": { status: "open" } },
    injections: 0,
    reminders: 0,
    activatedAt: 1,
    fullUntil: 3,
  }
}

describe("properties: tokenize", () => {
  it("is deterministic, bounded and safe on arbitrary Unicode and whitespace", () => {
    fc.assert(
      fc.property(weirdTextArb, (input) => {
        const first = tokenize(input)
        const second = tokenize(input)
        expect(second).toEqual(first)
        expect(first.length).toBeLessThanOrEqual(input.length)
        const totalLength = first.reduce((sum, token) => sum + token.length, 0)
        expect(totalLength).toBeLessThanOrEqual(input.length)
        for (const token of first) {
          expect(typeof token).toBe("string")
          expect(token.length).toBeGreaterThan(0)
        }
      }),
      RUN_OPTIONS,
    )
  })

  it("round-trips simple whitespace-separated tokens", () => {
    const tokensArb = fc.array(safeSegmentArb, { maxLength: 8 })
    fc.assert(
      fc.property(tokensArb, (tokens) => {
        const input = `  ${tokens.join(" \t ")}  `
        expect(tokenize(input)).toEqual(tokens)
      }),
      RUN_OPTIONS,
    )
  })
})

describe("properties: intent matching", () => {
  it("is deterministic with bounded offsets on arbitrary Unicode text", () => {
    const phraseArb = fc.constantFrom(
      "push",
      "commit",
      "fix the bug",
      "secret=abc",
      "İ",
      "push now",
    )
    fc.assert(
      fc.property(weirdTextArb, phraseArb, (text, phrase) => {
        const rules: IntentRule[] = [{ phrases: [phrase] }]
        const explanation = explainIntent(rules, text)
        expect(explainIntent(rules, text)).toEqual(explanation)
        expect(matchIntent(rules, text)).toEqual(explanation.match)
        if (explanation.match) {
          expect(explanation.match.offset).toBeGreaterThanOrEqual(0)
          expect(explanation.match.offset).toBeLessThanOrEqual(text.length)
        }
        for (const suppression of explanation.suppressions) {
          expect(suppression.offset === -1 || suppression.offset >= 0).toBe(true)
          if (suppression.offset >= 0) {
            expect(suppression.offset).toBeLessThanOrEqual(text.length)
          }
        }
      }),
      RUN_OPTIONS,
    )
  })

  it("suppresses within the five-token negation window and not beyond it", () => {
    const fillerArb = fc.array(
      fc.constantFrom("alpha", "beta", "gamma", "delta", "epsilon", "zeta"),
      { maxLength: 6 },
    )
    fc.assert(
      fc.property(fillerArb, (tokens) => {
        const rules: IntentRule[] = [{ phrases: ["push"] }]
        const before = tokens.length > 0 ? `not ${tokens.join(" ")} ` : "not "
        const text = `${before}push now`
        const explanation = explainIntent(rules, text)
        if (tokens.length <= 4) {
          expect(explanation.match).toBeNull()
          expect(explanation.suppressions[0]?.reason).toBe("negation")
        } else {
          expect(explanation.match?.matched).toBe("push")
        }
        expect(explainIntent(rules, `${before}. push`).match?.matched).toBe("push")
      }),
      RUN_OPTIONS,
    )
  })
})

describe("properties: glob and path normalization", () => {
  const patternArb = fc
    .array(
      fc.constantFrom("a", "b", "*", "**", "/", ".", "?", "[", "]", "{", "}", "!", " ", "\\"),
      { maxLength: 12 },
    )
    .map((parts) => parts.join(""))

  it("never throws and remains deterministic on arbitrary glob patterns", () => {
    fc.assert(
      fc.property(safeSegmentArb, patternArb, (value, pattern) => {
        const first = matchesGlob(value, pattern)
        expect(matchesGlob(value, pattern)).toBe(first)
        expect(typeof first).toBe("boolean")
        expect(matchesAny(value, [pattern])).toBe(first)
        expect(() => matchesGlob(value, "")).not.toThrow()
        expect(matchesGlob(value, "")).toBe(false)
      }),
      RUN_OPTIONS,
    )
  })

  it("applies exclude dominance and include semantics without crashing", () => {
    fc.assert(
      fc.property(
        safeSegmentArb,
        fc.array(patternArb, { maxLength: 4 }),
        fc.array(patternArb, { maxLength: 4 }),
        (value, include, exclude) => {
          const spec = { include, exclude }
          const result = pathMatches(value, spec)
          expect(pathMatches(value, spec)).toBe(result)
          expect(typeof result).toBe("boolean")
          if (exclude.length > 0 && matchesAny(value, exclude)) {
            expect(result).toBe(false)
          } else if (include.length === 0) {
            expect(result).toBe(true)
          }
        },
      ),
      RUN_OPTIONS,
    )
  })

  it("normalizes repo-relative paths and keeps containment invariants", () => {
    const root = path.resolve("repo-root")
    const segmentsArb = fc.array(safeSegmentArb, { minLength: 1, maxLength: 4 })
    fc.assert(
      fc.property(segmentsArb, weirdTextArb, (segments, arbitrary) => {
        const child = path.join(root, ...segments)
        expect(isInside(root, root)).toBe(true)
        expect(isInside(root, child)).toBe(true)
        const relative = toRepoRelative(root, child)
        expect(relative).toBe(segments.join("/"))
        expect(relative.includes("\\")).toBe(false)
        expect(toPosix(toPosix(arbitrary))).toBe(toPosix(arbitrary))
        expect(toPosix(arbitrary).includes("\\")).toBe(false)
        expect(() => isMachineAbsolutePath(toPosix(arbitrary))).not.toThrow()
        expect(() => canonicalKey(arbitrary)).not.toThrow()
        const outside = path.join(path.dirname(root), "sibling-outside")
        expect(isInside(root, outside)).toBe(false)
        expect(isMachineAbsolutePath(toRepoRelative(root, outside))).toBe(true)
      }),
      RUN_OPTIONS,
    )
  })
})

describe("properties: redaction", () => {
  const alnum = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("")
  const boundaryPrefixArb = fc.constantFrom("", " ", "\n", "(", "[", ":", "/", ",")
  const boundarySuffixArb = fc.constantFrom("", " ", "\n", ")", "]", ".", ",", "!")
  const longValueArb = fc
    .array(fc.constantFrom(...alnum), { minLength: 24, maxLength: 30 })
    .map((characters) => characters.join(""))

  const knownSecretArb = fc.oneof(
    fc
      .tuple(
        boundaryPrefixArb,
        boundarySuffixArb,
        longValueArb,
        fc.constantFrom("ghp", "gho", "ghs", "ghu", "ghr", "sk", "AKIA", "xoxb"),
      )
      .map(([prefix, suffix, value, kind]) => {
        if (kind === "AKIA") {
          const secret = `AKIA${value.slice(0, 16).toUpperCase()}`
          return { text: `${prefix}${secret}${suffix}`, secret }
        }
        const secret =
          kind === "sk" ? `sk-${value}` : kind === "xoxb" ? `xoxb-${value}` : `${kind}_${value}`
        return { text: `${prefix}${secret}${suffix}`, secret }
      }),
    fc
      .tuple(
        boundaryPrefixArb,
        boundarySuffixArb,
        safeTokenArb,
        fc.constantFrom("Bearer", "bearer", "BEARER", "BeArEr"),
      )
      .map(([prefix, suffix, value, scheme]) => ({
        text: `${prefix}${scheme} ${value}${suffix}`,
        secret: value,
      })),
    fc
      .tuple(
        boundaryPrefixArb,
        boundarySuffixArb,
        safeTokenArb,
        fc.constantFrom("api_key", "api-key", "apikey", "secret", "password", "passwd", "token"),
        fc.constantFrom(":", "=", " : ", " = "),
        fc.constantFrom("", '"', "'"),
        fc.constantFrom("", '"', "'"),
      )
      .map(([prefix, suffix, value, key, separator, keyQuote, valueQuote]) => ({
        text: `${prefix}${keyQuote}${key}${keyQuote}${separator}${valueQuote}${value}${valueQuote}${suffix}`,
        secret: value,
      })),
  )

  it("is idempotent and never leaks generated credential shapes", () => {
    fc.assert(
      fc.property(knownSecretArb, ({ text, secret }) => {
        const once = redactSecrets(text)
        expect(once).not.toContain(secret)
        expect(redactSecrets(once)).toBe(once)
      }),
      RUN_OPTIONS,
    )
  })

  it("is idempotent on arbitrary text", () => {
    fc.assert(
      fc.property(weirdTextArb, (text) => {
        const once = redactSecrets(text)
        expect(redactSecrets(once)).toBe(once)
      }),
      RUN_OPTIONS,
    )
  })

  it("masks explicit home paths idempotently", () => {
    const realisticHomeArb = safeSegmentArb.map((name) =>
      process.platform === "win32" ? `C:\\Users\\${name}` : `/home/${name}`,
    )
    const homeArb = fc.oneof(realisticHomeArb, fc.constantFrom("/", "\\", "C:\\"))
    const suffixArb = safeSegmentArb
    fc.assert(
      fc.property(homeArb, suffixArb, suffixArb, (home, first, second) => {
        const normalized = home.replaceAll("\\", "/").replace(/\/+$/, "")
        const variants = [
          `${home}${path.sep}${first}${path.sep}${second}`,
          `${normalized || "/"}/${first}/${second}`,
        ]
        for (const value of variants) {
          const once = redactHome(value, home)
          expect(once).not.toContain(home)
          expect(redactHome(once, home)).toBe(once)
          if (normalized !== "") expect(once).not.toContain(normalized)
          const shouldChange =
            value.includes(home) || (normalized !== "" && value.includes(normalized))
          if (shouldChange) expect(once).toContain("~")
          else expect(once).toBe(value)
        }
      }),
      RUN_OPTIONS,
    )
  })
})

describe("properties: fence neutralization and rendering", () => {
  const tagFragmentArb = fc.constantFrom(
    "a",
    " ",
    "\n",
    "</factory>",
    "</FACTORY>",
    "</factory >",
    "</factory\n>",
    "</factories>",
    "</FACTORIES>",
    "</factory",
    "</factories",
    "</facto</factory>ry>",
    "&lt;/factory>",
  )
  const maliciousTextArb = fc
    .array(tagFragmentArb, { maxLength: 15 })
    .map((parts) => parts.join(""))

  it("never leaves a raw closing factory tag after neutralization", () => {
    fc.assert(
      fc.property(maliciousTextArb, (body) => {
        const once = neutralizeFence(body)
        expect(neutralizeFence(body)).toBe(once)
        expect(neutralizeFence(once)).toBe(once)
        expect(once).not.toMatch(/<\/factor(?:y|ies)/i)
      }),
      RUN_OPTIONS,
    )
  })

  it("renders full and digest fences with exactly one closing tag", () => {
    fc.assert(
      fc.property(maliciousTextArb, maliciousTextArb, (body, description) => {
        const fullRun = makeRun("coding", body, description)
        const full = renderFull(fullRun)
        expect(renderFull(fullRun)).toBe(full)
        expect(full.endsWith("</factory>")).toBe(true)
        expect(full.match(/<\/factory>/gi)).toHaveLength(1)

        const digestRun = makeRun("digest", body, description)
        digestRun.engaged = false
        digestRun.injections = 4
        digestRun.fullUntil = 0
        const digest = renderDigest(digestRun)
        expect(renderDigest(digestRun)).toBe(digest)
        expect(digest.endsWith("\n</factory>")).toBe(true)
        expect(digest.match(/<\/factory>/gi)).toHaveLength(1)
      }),
      RUN_OPTIONS,
    )
  })

  it("renders deterministic multi-factory injections without leaked closing tags", () => {
    const specsArb = fc.array(
      fc.record({ body: maliciousTextArb, description: maliciousTextArb }),
      { minLength: 1, maxLength: 3 },
    )
    fc.assert(
      fc.property(specsArb, (specs) => {
        const build = (): Run[] =>
          specs.map((spec, index) => {
            const run = makeRun(`factory-${index}`, spec.body, spec.description)
            run.activatedAt = index + 1
            if (index % 2 === 0) {
              run.injections = 4
              run.fullUntil = 0
            }
            return run
          })
        const first = renderInjection(build(), { maxTokens: 100_000 })
        const second = renderInjection(build(), { maxTokens: 100_000 })
        expect(second.text).toBe(first.text)
        expect(first.text.endsWith("</factories>")).toBe(true)
        expect(first.text.match(/<\/factory>/gi)).toHaveLength(specs.length)
        expect(first.text.match(/<\/factories>/gi)).toHaveLength(1)
        expect(first.entries).toHaveLength(specs.length)
      }),
      RUN_OPTIONS,
    )
  })
})

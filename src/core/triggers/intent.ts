import { compilePattern } from "../regex.js"
import { oneLine } from "../text.js"
import type { IntentRule } from "../types.js"

export interface IntentMatch {
  rule: string
  detail: string
  matched: string
  offset: number
}

export interface IntentSuppression {
  rule: string
  reason: "negation" | "suppress" | "exclude"
  detail: string
  matched: string
  offset: number
}

export interface IntentExplanation {
  match: IntentMatch | null
  suppressions: IntentSuppression[]
}

interface Signal {
  matched: boolean
  detail: string
  matchedText: string
  offset: number
  suppressed?: IntentSuppression["reason"]
}

/**
 * A match is negated when one of these appears in the few tokens before it.
 * The window is deliberately small and deterministic: "don't push yet, just
 * review" suppresses push, while "review, then push" does not.
 */
const NEGATION_TOKENS = new Set([
  "not",
  "never",
  "without",
  "dont",
  "doesnt",
  "didnt",
  "isnt",
  "arent",
  "wasnt",
  "werent",
  "wont",
  "wouldnt",
  "cant",
  "couldnt",
  "shouldnt",
  "mustnt",
  "aint",
])

const NEGATION_WINDOW_TOKENS = 5

/**
 * Intent matching examines at most this many characters of the prompt. Normal
 * prompts are far shorter; the cap bounds phrase, regex, and negation scanning
 * on pathological inputs. Matches starting past the cap are ignored (ROB-29).
 */
const MAX_INTENT_MATCH_TEXT = 100_000

const CLAUSE_BOUNDARY = new Set([".", ";", ":", ",", "!", "?", "\n"])

function isTokenCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 39 ||
    code === 0x2019
  )
}

function negatedAt(text: string, offset: number): boolean {
  // A clause boundary ends the negation's scope; "don't push yet; push after
  // review" must match the second occurrence. Scan backwards only as far as
  // that boundary and the last NEGATION_WINDOW_TOKENS tokens so repeated
  // occurrences do not rescan the prefix (ROB-29).
  const tokens: string[] = []
  let index = Math.max(0, Math.min(offset, text.length)) - 1
  while (index >= 0 && tokens.length < NEGATION_WINDOW_TOKENS) {
    if (CLAUSE_BOUNDARY.has(text[index]!)) break
    if (isTokenCode(text.charCodeAt(index))) {
      const end = index + 1
      while (index >= 0 && isTokenCode(text.charCodeAt(index))) index -= 1
      tokens.push(
        text
          .slice(index + 1, end)
          .toLowerCase()
          .replaceAll("\u2019", "'"),
      )
    } else {
      index -= 1
    }
  }
  tokens.reverse()
  for (const token of tokens) {
    if (token.includes("n't")) return true
    if (NEGATION_TOKENS.has(token)) return true
  }
  return /\bno need to\b/.test(tokens.join(" "))
}

function foldCase(value: string): string {
  let output = ""
  for (const character of value) output += character.toLowerCase()
  return output
}

/** Lowercase text while keeping each folded code unit mapped to its original offset. */
function foldWithOffsets(text: string): { folded: string; offsets: number[] } {
  let folded = ""
  const offsets: number[] = []
  let index = 0
  for (const character of text) {
    const part = character.toLowerCase()
    for (let offset = 0; offset < part.length; offset += 1) offsets.push(index)
    folded += part
    index += character.length
  }
  return { folded, offsets }
}

function phraseOccurrence(phrase: string, text: string, negationWindow: boolean): Signal {
  const needle = foldCase(phrase)
  if (needle.length === 0) {
    return { matched: false, detail: "empty phrase", matchedText: "", offset: -1 }
  }
  const { folded: haystack, offsets } = foldWithOffsets(text)
  let from = 0
  let first = -1
  while (from <= haystack.length) {
    const located = haystack.indexOf(needle, from)
    if (located === -1) break
    const offset = offsets[located] ?? text.length
    if (first === -1) first = offset
    if (!negationWindow || !negatedAt(text, offset)) {
      return {
        matched: true,
        detail: `phrase "${phrase}" at offset ${offset}`,
        matchedText: phrase,
        offset,
      }
    }
    from = located + Math.max(needle.length, 1)
  }
  if (first !== -1) {
    return {
      matched: false,
      detail: `phrase "${phrase}" at offset ${first} is preceded by a negation`,
      matchedText: phrase,
      offset: first,
      suppressed: "negation",
    }
  }
  return { matched: false, detail: `phrase "${phrase}" not found`, matchedText: "", offset: -1 }
}

function regexOccurrence(pattern: string, text: string, negationWindow: boolean): Signal {
  const compiled = compilePattern(pattern)
  if ("error" in compiled)
    return { matched: false, detail: `invalid regex ${pattern}`, matchedText: "", offset: -1 }
  const base = compiled.regex
  const flags = base.flags.includes("g") ? base.flags : `${base.flags}g`
  const global = new RegExp(base.source, flags)
  let first: RegExpExecArray | undefined
  for (;;) {
    const match = global.exec(text)
    if (!match) break
    if (!first) first = match
    const offset = match.index ?? 0
    if (!negationWindow || !negatedAt(text, offset)) {
      return {
        matched: true,
        detail: `regex /${pattern}/ matched "${oneLine(match[0], 60)}"`,
        matchedText: match[0],
        offset,
      }
    }
    if (match[0].length === 0) global.lastIndex += 1
  }
  if (first) {
    return {
      matched: false,
      detail: `regex /${pattern}/ matched "${oneLine(first[0], 60)}" but it is preceded by a negation`,
      matchedText: first[0],
      offset: first.index ?? 0,
      suppressed: "negation",
    }
  }
  return { matched: false, detail: `regex /${pattern}/ did not match`, matchedText: "", offset: -1 }
}

/**
 * Match intent rules and keep the suppressions that explain a non-match.
 * `matchIntent` is the small wrapper for callers that only need the match.
 */
export function explainIntent(rules: readonly IntentRule[], fullText: string): IntentExplanation {
  const text =
    fullText.length > MAX_INTENT_MATCH_TEXT ? fullText.slice(0, MAX_INTENT_MATCH_TEXT) : fullText
  const suppressions: IntentSuppression[] = []
  for (const [index, rule] of rules.entries()) {
    const ruleID = `intent[${index}]`
    if (rule.exclude) {
      const excluded = rule.exclude.find((pattern) => regexOccurrence(pattern, text, false).matched)
      if (excluded) {
        suppressions.push({
          rule: ruleID,
          reason: "exclude",
          detail: `exclude regex /${excluded}/ matched`,
          matched: "",
          offset: -1,
        })
        continue
      }
    }
    if (rule.suppress) {
      const phrase = rule.suppress.find((entry) => phraseOccurrence(entry, text, false).matched)
      if (phrase) {
        const signal = phraseOccurrence(phrase, text, false)
        suppressions.push({
          rule: ruleID,
          reason: "suppress",
          detail: `suppress phrase "${phrase}" matched at offset ${signal.offset}`,
          matched: signal.matchedText,
          offset: signal.offset,
        })
        continue
      }
    }

    const negationWindow = rule.negationWindow !== false
    const signals: Signal[] = []
    for (const phrase of rule.phrases ?? [])
      signals.push(phraseOccurrence(phrase, text, negationWindow))
    if (rule.regex) signals.push(regexOccurrence(rule.regex, text, negationWindow))
    if (signals.length === 0) continue

    const all = rule.match === "all"
    const matched = all
      ? signals.every((signal) => signal.matched)
      : signals.some((signal) => signal.matched)
    if (!matched) {
      for (const signal of signals) {
        if (!signal.suppressed) continue
        suppressions.push({
          rule: ruleID,
          reason: signal.suppressed,
          detail: signal.detail,
          matched: signal.matchedText,
          offset: signal.offset,
        })
      }
      continue
    }

    const first = signals.find((signal) => signal.matched) ?? signals[0]!
    return {
      match: {
        rule: ruleID,
        detail: first.detail,
        matched: first.matchedText,
        offset: first.offset,
      },
      suppressions,
    }
  }
  return { match: null, suppressions }
}

export function matchIntent(rules: readonly IntentRule[], text: string): IntentMatch | null {
  return explainIntent(rules, text).match
}

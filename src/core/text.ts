// biome-ignore-all lint/suspicious/noControlCharactersInRegex: terminal sanitization intentionally matches ANSI and control characters
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row]
    for (let column = 1; column <= b.length; column += 1) {
      const cost = a[row - 1] === b[column - 1] ? 0 : 1
      current[column] = Math.min(
        (current[column - 1] ?? 0) + 1,
        (previous[column] ?? 0) + 1,
        (previous[column - 1] ?? 0) + cost,
      )
    }
    previous = current
  }
  return previous[b.length] ?? 0
}

export function closest(value: string, choices: readonly string[], limit = 3): string[] {
  return [...choices]
    .map((choice) => ({ choice, distance: levenshtein(value.toLowerCase(), choice.toLowerCase()) }))
    .sort((left, right) => left.distance - right.distance)
    .slice(0, limit)
    .filter((entry) => entry.distance <= Math.max(2, Math.ceil(value.length / 3)))
    .map((entry) => entry.choice)
}

export function estimateTokens(text: string): number {
  // Deterministic and deliberately conservative. The budget is a cap, not an
  // accounting system; four characters per token is close for English prose.
  return Math.ceil(text.length / 4)
}

export function oneLine(value: string, limit = 160): string {
  const text = value.replace(/\s+/g, " ").trim()
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text
}

// ANSI escape sequences and control characters can change terminal state or
// forge output when untrusted text (ids, lint messages, paths) is printed.
// Keep tabs and line breaks so multiline output stays readable.
const STRING_CONTROL_SEQUENCE = /\u001b[\]PX^_][\s\S]*?(?:\u0007|\u001b\\)/g
const CSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]/g
const C1_CSI_SEQUENCE = /\u009b[0-?]*[ -/]*[@-~]/g
const UNTERMINATED_STRING_CONTROL = /\u001b[\]PX^_][\s\S]*/g
const OTHER_ESCAPE_SEQUENCE = /\u001b[ -/]*[0-~]/g
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g

export function sanitizeTerminal(value: string): string {
  return value
    .replace(STRING_CONTROL_SEQUENCE, "")
    .replace(CSI_SEQUENCE, "")
    .replace(C1_CSI_SEQUENCE, "")
    .replace(UNTERMINATED_STRING_CONTROL, "")
    .replace(OTHER_ESCAPE_SEQUENCE, "")
    .replace(CONTROL_CHARACTERS, "")
}

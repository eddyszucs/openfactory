export const MAX_PATTERN_LENGTH = 512

export interface CompiledPattern {
  regex: RegExp
  source: string
}

/**
 * Compile a human-authored pattern. Openfactories accepts the PCRE-style
 * `(?i)` / `(?im)` prefix used in the spec examples, which JavaScript's RegExp
 * does not understand, and turns it into native flags.
 */
export function compilePattern(pattern: string): CompiledPattern | { error: string } {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return { error: `pattern is longer than ${MAX_PATTERN_LENGTH} characters` }
  }
  try {
    let flags = ""
    let source = pattern
    const prefix = /^(\^?)\(\?([ims]+)\)/.exec(source)
    if (prefix) {
      flags = prefix[2] ?? ""
      source = `${prefix[1] ?? ""}${source.slice(prefix[0].length)}`
    }
    const regex = new RegExp(source, flags)
    return { regex, source: pattern }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

export function testPattern(pattern: string, value: string): boolean {
  const compiled = compilePattern(pattern)
  if ("error" in compiled) return false
  return compiled.regex.test(value)
}

export function findPattern(pattern: string, value: string): RegExpExecArray | null {
  const compiled = compilePattern(pattern)
  if ("error" in compiled) return null
  return compiled.regex.exec(value)
}

import picomatch from "picomatch"
import type { PathSpec } from "./types.js"

const matchers = new Map<string, (value: string) => boolean>()

function matcher(pattern: string): (value: string) => boolean {
  const cached = matchers.get(pattern)
  if (cached) return cached
  let match: (value: string) => boolean
  try {
    match = picomatch(pattern, { dot: true, nocase: process.platform === "win32" })
  } catch {
    match = () => false
  }
  matchers.set(pattern, match)
  return match
}

export function matchesGlob(value: string, pattern: string): boolean {
  return matcher(pattern)(value)
}

export function matchesAny(value: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false
  return patterns.some((pattern) => matchesGlob(value, pattern))
}

export function pathMatches(
  value: string,
  spec: PathSpec | undefined,
  defaults?: PathSpec,
): boolean {
  const include = spec?.include?.length ? spec.include : defaults?.include
  const exclude = [...(spec?.exclude ?? []), ...(defaults?.exclude ?? [])]
  if (exclude.length > 0 && matchesAny(value, exclude)) return false
  if (!include || include.length === 0) return true
  return matchesAny(value, include)
}

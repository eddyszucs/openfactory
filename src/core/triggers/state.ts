import { pathMatches } from "../glob.js"
import { toRepoRelative } from "../paths.js"
import { compilePattern, findPattern } from "../regex.js"
import { oneLine } from "../text.js"
import type { Observed, PathSpec, Predicate, RepoConfig, VcsState } from "../types.js"

export interface PredicateContext {
  projectRoot: string
  config: RepoConfig
  vcs?: VcsState
  /** Host tool names that modify source files. Defaults to `DEFAULT_SOURCE_TOOLS`. */
  sourceTools?: ReadonlySet<string>
}

export interface PredicateMatch {
  rule: string
  detail: string
}

export const DEFAULT_SOURCE_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "patch",
  "multiedit",
  "apply_patch",
  "str_replace",
])

function hasSourceTool(sourceTools: ReadonlySet<string>, tool: string): boolean {
  const lower = tool.toLowerCase()
  for (const entry of sourceTools) {
    if (entry.toLowerCase() === lower) return true
  }
  return false
}

// Regex matching has no timeout (a worker thread would be needed for one), so
// bound the work by capping the value length before applying predicate regexes.
// A match that only occurs after this prefix is intentionally not observed.
const MAX_PREDICATE_VALUE_LENGTH = 64_000

function boundedRegexMatch(pattern: string, value: string): boolean {
  const compiled = compilePattern(pattern)
  if ("error" in compiled) return false
  return compiled.regex.test(value.slice(0, MAX_PREDICATE_VALUE_LENGTH))
}

function pathsFor(event: Extract<Observed, { kind: "tool" }>, projectRoot: string): string[] {
  if (event.paths && event.paths.length > 0) {
    return [...new Set(event.paths.map((value) => pathValue(projectRoot, value)))]
  }
  const input = event.input
  if (!input || typeof input !== "object") return []
  const record = input as Record<string, unknown>
  const values: unknown[] = []
  for (const key of ["filePath", "file_path", "path", "file", "files", "paths"]) {
    if (key in record) values.push(record[key])
  }
  const paths: string[] = []
  for (const value of values.flat()) {
    if (typeof value === "string" && value.trim() !== "") paths.push(pathValue(projectRoot, value))
  }
  return [...new Set(paths)]
}

function pathValue(projectRoot: string, value: string): string {
  const normal = value.replaceAll("\\", "/")
  if (normal.startsWith("/") || /^[A-Za-z]:\//.test(normal) || normal.startsWith("//")) {
    return toRepoRelative(projectRoot, normal)
  }
  return normal.replace(/^\.\//, "")
}

function toolMatches(
  predicate: Predicate,
  event: Extract<Observed, { kind: "tool" }>,
  context: PredicateContext,
): PredicateMatch | null {
  if (
    predicate.tools &&
    !predicate.tools.some((tool) => tool.toLowerCase() === event.tool.toLowerCase())
  )
    return null
  const paths = pathsFor(event, context.projectRoot)
  const defaults: PathSpec | undefined = context.config.source
  const sourceTools = context.sourceTools ?? DEFAULT_SOURCE_TOOLS
  const shouldClassify =
    Boolean(predicate.path) ||
    (predicate.tools ?? []).some((tool) => hasSourceTool(sourceTools, tool))
  if (shouldClassify) {
    const matching = paths.filter((value) => pathMatches(value, predicate.path, defaults))
    if (matching.length === 0) return null
    return {
      rule: predicate.id ?? "tool",
      detail: `${event.tool} ${matching.join(", ")} (call ${event.callID})`,
    }
  }
  return {
    rule: predicate.id ?? "tool",
    detail: `${event.tool} (call ${event.callID})`,
  }
}

function cwdMatches(predicate: Predicate, cwd: string, context: PredicateContext): boolean {
  if (!predicate.cwd) return true
  const relative = toRepoRelative(context.projectRoot, cwd)
  return pathMatches(relative, { include: [predicate.cwd] })
}

function requirementMatches(predicate: Predicate, context: PredicateContext): boolean {
  for (const requirement of predicate.require ?? []) {
    if (!requirement.vcs) continue
    if (!context.vcs) return false
    if (requirement.vcs.dirty !== undefined && requirement.vcs.dirty !== context.vcs.dirty)
      return false
    if (requirement.vcs.branch && !boundedRegexMatch(requirement.vcs.branch, context.vcs.branch))
      return false
  }
  return true
}

type PredicateEvaluator = (
  predicate: Predicate,
  event: Observed,
  context: PredicateContext,
) => PredicateMatch | null

const PREDICATE_EVALUATORS: Record<Predicate["on"], PredicateEvaluator> = {
  tool: (predicate, event, context) => {
    if (event.kind !== "tool" || event.phase !== "before") return null
    return toolMatches(predicate, event, context)
  },
  shell: (predicate, event, context) => {
    if (event.kind !== "shell") return null
    if (predicate.command && !boundedRegexMatch(predicate.command, event.command)) return null
    if (!cwdMatches(predicate, event.cwd, context)) return null
    return {
      rule: predicate.id ?? "shell",
      detail: `${oneLine(event.command, 120)} (call ${event.callID})`,
    }
  },
  "shell.result": (predicate, event) => {
    if (event.kind !== "result") return null
    const commandMatches = predicate.command
      ? boundedRegexMatch(predicate.command, event.command)
      : true
    if (!commandMatches) return null
    const exitMatches = predicate.exit === undefined ? true : predicate.exit === event.exit
    const outputMatches = predicate.output
      ? boundedRegexMatch(predicate.output, event.output)
      : true
    let matched = exitMatches && outputMatches
    if (predicate.negate) matched = !matched
    if (!matched) return null
    return {
      rule: predicate.id ?? "shell.result",
      detail: `${oneLine(event.command, 100)} exited ${event.exit}${predicate.negate ? " and did not match the excluded output" : ""}`,
    }
  },
  vcs: (predicate, event) => {
    if (event.kind !== "vcs") return null
    let matched = true
    if (predicate.dirty !== undefined) matched &&= event.dirty === predicate.dirty
    if (predicate.branch) matched &&= boundedRegexMatch(predicate.branch, event.branch)
    if (predicate.negate) matched = !matched
    if (!matched) return null
    return {
      rule: predicate.id ?? "vcs",
      detail: `branch ${event.branch}, ${event.dirty ? "dirty" : "clean"}`,
    }
  },
}

/**
 * Evaluate one predicate against one normalized event. `once` is handled by the
 * ledger; a pure predicate only answers "does this observation match".
 */
export function evaluatePredicate(
  predicate: Predicate,
  event: Observed,
  context: PredicateContext,
): PredicateMatch | null {
  if (!requirementMatches(predicate, context)) return null

  const evaluator = Object.hasOwn(PREDICATE_EVALUATORS, predicate.on)
    ? PREDICATE_EVALUATORS[predicate.on]
    : undefined
  if (!evaluator) return null
  return evaluator(predicate, event, context)
}

export function evaluateAny(
  predicates: readonly Predicate[],
  event: Observed,
  context: PredicateContext,
): { predicate: Predicate; match: PredicateMatch; index: number } | null {
  for (const [index, predicate] of predicates.entries()) {
    const match = evaluatePredicate(predicate, event, context)
    if (match) return { predicate, match, index }
  }
  return null
}

export function describePredicate(predicate: Predicate): string {
  const parts: string[] = [predicate.on]
  if (predicate.tools) parts.push(predicate.tools.join("|"))
  if (predicate.command) parts.push(`cmd~/${predicate.command}/`)
  if (predicate.output) parts.push(`out~/${predicate.output}/`)
  if (predicate.path?.include) parts.push(`include=${predicate.path.include.join(",")}`)
  if (predicate.exit !== undefined) parts.push(`exit=${predicate.exit}`)
  return parts.join(" ")
}

export { findPattern }

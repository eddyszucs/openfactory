import { promises as fs } from "node:fs"
import path from "node:path"
import { parse as parseYaml } from "yaml"
import { parseFactory } from "./factory/parse.js"
import { parseJsonc } from "./jsonc.js"
import { replayDraft } from "./metafactory/metafactory.js"
import { sanitizeTerminal } from "./text.js"
import { parseTraceJsonl } from "./trace/trace.js"
import type { Factory, FactoryLayer, LintFinding, RepoConfig } from "./types.js"

export interface CheckFinding extends LintFinding {
  factory: string
  file?: string
}

export interface CheckResult {
  ok: boolean
  factories: number
  fixtures: number
  findings: CheckFinding[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.every((entry) => typeof entry === "string") ? (value as string[]) : undefined
}

function ignoreMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code)))
}

/** Read the same optional config.json the registry uses, without a host. */
export async function readCheckConfig(factoriesRoot: string): Promise<RepoConfig> {
  const file = path.join(factoriesRoot, "config.json")
  try {
    const text = await fs.readFile(file, "utf8")
    let parsed: unknown
    try {
      parsed = parseJsonc(text)
    } catch {
      parsed = parseYaml(text)
    }
    if (!isRecord(parsed)) return {}
    const config: RepoConfig = { ...parsed }
    if (config.source !== undefined) {
      if (!isRecord(config.source)) delete config.source
      else {
        const include = asStringArray(config.source.include)
        const exclude = asStringArray(config.source.exclude)
        if (!include && !exclude) delete config.source
        else config.source = { ...(include ? { include } : {}), ...(exclude ? { exclude } : {}) }
      }
    }
    if (config.commands !== undefined) {
      if (!isRecord(config.commands)) delete config.commands
      else {
        const commands: Record<string, string> = {}
        for (const [key, value] of Object.entries(config.commands)) {
          if (typeof value === "string") commands[key] = value
        }
        config.commands = commands
      }
    }
    return config
  } catch (error) {
    if (ignoreMissing(error)) return {}
    return {}
  }
}

async function fixtureFiles(directory: string): Promise<string[]> {
  const tests = path.join(directory, "tests")
  try {
    const entries = await fs.readdir(tests, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((entry) => path.join(tests, entry.name))
  } catch (error) {
    if (ignoreMissing(error)) return []
    throw error
  }
}

/**
 * Lint every factory in a library and replay each `tests/*.jsonl` fixture. This
 * is the same parser and replay engine the plugin uses, without a host.
 */
export async function checkFactoryLibrary(
  factoriesRoot: string,
  options: { layer?: FactoryLayer; projectRoot?: string } = {},
): Promise<CheckResult> {
  const root = path.resolve(factoriesRoot)
  const config = await readCheckConfig(root)
  const parent = path.dirname(root)
  const projectRoot = options.projectRoot ?? (path.basename(parent) === ".agents" ? path.dirname(parent) : parent)
  const layer = options.layer ?? "repo"
  const findings: CheckFinding[] = []
  let factories = 0
  let fixtures = 0

  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    findings.push({
      factory: "-",
      level: "error",
      rule: "library",
      message: ignoreMissing(error)
        ? `factory library not found: ${root}`
        : `cannot read factory library ${root}: ${String(error)}`,
    })
    return { ok: false, factories, fixtures, findings }
  }

  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const directory = path.join(root, entry.name)
    const file = path.join(directory, "SKILL.md")
    let text: string
    try {
      text = await fs.readFile(file, "utf8")
    } catch (error) {
      if (ignoreMissing(error)) continue
      findings.push({
        factory: entry.name,
        level: "error",
        rule: "read",
        message: `cannot read ${file}: ${String(error)}`,
        file,
      })
      continue
    }
    factories += 1
    const factory: Factory = parseFactory({
      id: entry.name,
      layer,
      source: { path: file, directory },
      fileText: text,
      context: { config },
    })
    for (const finding of factory.lint) {
      findings.push({ ...finding, factory: factory.id, file })
    }

    const files = await fixtureFiles(directory)
    for (const fixture of files) {
      fixtures += 1
      let fixtureText: string
      try {
        fixtureText = await fs.readFile(fixture, "utf8")
      } catch (error) {
        findings.push({
          factory: factory.id,
          level: "error",
          rule: "fixture-read",
          message: `cannot read ${fixture}: ${String(error)}`,
          file: fixture,
        })
        continue
      }
      const parsed = parseTraceJsonl(fixtureText)
      for (const error of parsed.errors) {
        findings.push({
          factory: factory.id,
          level: "error",
          rule: "fixture-jsonl",
          message: `${path.basename(fixture)}: ${error}`,
          file: fixture,
        })
      }
      for (const warning of parsed.warnings) {
        findings.push({
          factory: factory.id,
          level: "warning",
          rule: "fixture-jsonl",
          message: `${path.basename(fixture)}: ${warning}`,
          file: fixture,
        })
      }
      if (parsed.errors.length > 0) continue
      const replay = replayDraft(factory, parsed.events, {
        config,
        projectRoot,
        activeScopes: [],
      })
      for (const finding of replay.findings) {
        findings.push({
          factory: factory.id,
          level: finding.level,
          rule: "replay",
          message: `${path.basename(fixture)}: ${finding.message}`,
          file: fixture,
        })
      }
    }
  }

  return {
    ok: !findings.some((finding) => finding.level === "error"),
    factories,
    fixtures,
    findings,
  }
}

export function renderCheckResult(result: CheckResult): string {
  const lines = [
    `openfactories check: ${result.factories} factor${result.factories === 1 ? "y" : "ies"}, ${result.fixtures} fixture${result.fixtures === 1 ? "" : "s"}`,
  ]
  if (result.findings.length === 0) {
    lines.push("OK: lint and replay passed.")
    return sanitizeTerminal(lines.join("\n"))
  }
  for (const finding of result.findings) {
    const where = finding.file ? ` [${finding.file}]` : ""
    lines.push(`${finding.level} ${finding.factory} ${finding.rule}: ${finding.message}${where}`)
  }
  lines.push(
    result.ok
      ? "OK with warnings."
      : `${result.findings.filter((finding) => finding.level === "error").length} error(s).`,
  )
  return sanitizeTerminal(lines.join("\n"))
}

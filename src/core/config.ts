import { promises as fs } from "node:fs"
import path from "node:path"
import { parse as parseYaml } from "yaml"
import { parseJsonc } from "./jsonc.js"
import type { RepoConfig, RuntimeConfig } from "./types.js"

export type ConfigWarn = (message: string, fields?: unknown) => void

export interface ReadRepoConfigOptions {
  /** Called for invalid or unreadable config; `openfactories check` passes none. */
  warn?: ConfigWarn
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.every((entry) => typeof entry === "string") ? (value as string[]) : undefined
}

function asPositiveFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function ignoreMissing(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      ["ENOENT", "ENOTDIR"].includes(String(error.code)),
  )
}

function sanitizeRuntime(value: unknown): RuntimeConfig | undefined {
  if (!isRecord(value)) return undefined
  const runtime: RuntimeConfig = {}
  const maxBlockTokens = asPositiveFiniteNumber(value.maxBlockTokens)
  if (maxBlockTokens !== undefined) runtime.maxBlockTokens = maxBlockTokens
  const maxReminders = asPositiveFiniteNumber(value.maxReminders)
  if (maxReminders !== undefined) runtime.maxReminders = maxReminders
  const maxTraceEvents = asPositiveFiniteNumber(value.maxTraceEvents)
  if (maxTraceEvents !== undefined) runtime.maxTraceEvents = maxTraceEvents
  const samplePrompts = asStringArray(value.samplePrompts)
  if (samplePrompts !== undefined) runtime.samplePrompts = [...samplePrompts]
  return Object.keys(runtime).length > 0 ? runtime : undefined
}

/**
 * Read the optional `<factoriesRoot>/config.json` shared by the registry and
 * `openfactories check`. Invalid fields are dropped while unknown top-level
 * keys pass through, so sanitised check behaviour and registry warnings stay
 * aligned.
 */
export async function readRepoConfig(
  factoriesRoot: string,
  options: ReadRepoConfigOptions = {},
): Promise<RepoConfig> {
  const file = path.join(factoriesRoot, "config.json")
  const warn = options.warn
  try {
    const text = await fs.readFile(file, "utf8")
    let parsed: unknown
    try {
      parsed = parseJsonc(text)
    } catch {
      parsed = parseYaml(text)
    }
    if (!isRecord(parsed)) {
      warn?.(`ignoring ${file}: expected a JSON object`)
      return {}
    }
    const config: RepoConfig = { ...parsed }
    if (config.disable !== undefined) {
      const disable = asStringArray(config.disable)
      if (!disable) {
        warn?.(`ignoring disable in ${file}: expected an array of ids`)
        delete config.disable
      } else config.disable = disable
    }
    if (config.source !== undefined) {
      if (!isRecord(config.source)) {
        warn?.(`ignoring source in ${file}: expected an object`)
        delete config.source
      } else {
        const include = asStringArray(config.source.include)
        const exclude = asStringArray(config.source.exclude)
        if (!include && !exclude) delete config.source
        else config.source = { ...(include ? { include } : {}), ...(exclude ? { exclude } : {}) }
      }
    }
    if (config.commands !== undefined) {
      if (!isRecord(config.commands)) {
        warn?.(`ignoring commands in ${file}: expected an object`)
        delete config.commands
      } else {
        const commands: Record<string, string> = {}
        for (const [key, value] of Object.entries(config.commands)) {
          if (typeof value === "string") commands[key] = value
        }
        config.commands = commands
      }
    }
    if (config.runtime !== undefined) {
      const runtime = sanitizeRuntime(config.runtime)
      if (runtime) config.runtime = runtime
      else {
        if (!isRecord(config.runtime)) warn?.(`ignoring runtime in ${file}: expected an object`)
        delete config.runtime
      }
    }
    return config
  } catch (error) {
    if (ignoreMissing(error)) return {}
    warn?.(`cannot read ${file}`, { error: String(error) })
    return {}
  }
}

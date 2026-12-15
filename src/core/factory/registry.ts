import { promises as fs } from "node:fs"
import path from "node:path"
import { parse as parseYaml } from "yaml"
import { parseFactory } from "./parse.js"
import { parseJsonc } from "../jsonc.js"
import type { Factory, FactoryLayer, LintFinding, RepoConfig } from "../types.js"

export type ApprovalMap = Record<string, string>

export interface RegistryHost {
  projectRoot: string
  home: string
  builtinDir?: string
  approvals: ApprovalMap
  knownSkillIDs?: readonly string[]
  /** Harness name passed to factory lint text. Default `"opencode"`. */
  harnessName?: string
  log(level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown): void
}

interface CacheEntry {
  mtimeMs: number
  size: number
  text: string
}

const MISSING = new Set(["ENOENT", "ENOTDIR"])

function ignoreMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && MISSING.has(String(error.code)))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.every((entry) => typeof entry === "string") ? (value as string[]) : undefined
}

export function hasConfigKey(config: RepoConfig, dotted: string): boolean {
  let current: unknown = config
  for (const part of dotted.split(".")) {
    if (!isRecord(current) || !(part in current)) return false
    current = current[part]
  }
  return current !== undefined && current !== null
}

export class FactoryRegistry {
  private readonly host: RegistryHost
  private readonly cache = new Map<string, CacheEntry>()
  private factories = new Map<string, Factory>()
  private collisions = new Map<string, FactoryLayer>()
  private readonly unusableLogged = new Set<string>()
  private config: RepoConfig = {}
  private loaded = false
  private loading: Promise<void> | undefined

  constructor(host: RegistryHost) {
    this.host = host
  }

  get repoConfig(): RepoConfig {
    return this.config
  }

  get factoryCount(): number {
    return this.factories.size
  }

  get collisionsByID(): ReadonlyMap<string, FactoryLayer> {
    return this.collisions
  }

  setApprovals(approvals: ApprovalMap): void {
    this.host.approvals = approvals
    this.loaded = false
  }

  setKnownSkillIDs(ids: readonly string[]): void {
    this.host.knownSkillIDs = ids
    this.loaded = false
  }

  async reload(force = true): Promise<void> {
    if (!force && this.loaded) return
    if (this.loading) return this.loading
    this.loading = this.doReload().finally(() => {
      this.loading = undefined
    })
    return this.loading
  }

  private async doReload(): Promise<void> {
    const repoRoot = path.join(this.host.projectRoot, ".agents", "factories")
    const globalRoot = path.join(this.host.home, ".config", "openfactories", "factories")

    this.config = await this.readConfig(repoRoot)
    const layers: { layer: FactoryLayer; root: string }[] = []
    if (this.host.builtinDir) layers.push({ layer: "builtin", root: this.host.builtinDir })
    layers.push({ layer: "global", root: globalRoot })
    layers.push({ layer: "repo", root: repoRoot })

    const next = new Map<string, Factory>()
    const collisions = new Map<string, FactoryLayer>()

    for (const { layer, root } of layers) {
      const found = await this.scanLibrary(layer, root)
      for (const factory of found) {
        const previous = next.get(factory.id)
        if (previous) {
          collisions.set(factory.id, previous.layer)
          this.host.log("debug", `factory id collision: ${factory.id} (${previous.layer} replaced by ${layer})`)
        }
        next.set(factory.id, factory)
      }
    }

    const disable = new Set(Array.isArray(this.config.disable) ? this.config.disable : [])
    for (const [id, factory] of [...next]) {
      if (factory.layer === "global" && disable.has(id)) {
        next.delete(id)
        this.host.log("debug", `global factory ${id} disabled by repo config`)
      }
    }

    for (const [id, factory] of next) {
      if (factory.layer !== "repo") {
        const missing = factory.requires.filter((key) => !hasConfigKey(this.config, key))
        if (missing.length > 0) {
          factory.usable = false
          factory.unusableReason = `missing repo config: ${missing.join(", ")}`
          const key = `${factory.id}:${missing.join(",")}`
          if (!this.unusableLogged.has(key)) {
            this.unusableLogged.add(key)
            this.host.log("info", `global factory ${factory.id} unusable here: missing ${missing.join(", ")}`)
          }
        } else {
          for (const key of [...this.unusableLogged]) {
            if (key.startsWith(`${factory.id}:`)) this.unusableLogged.delete(key)
          }
        }
      } else {
        const approved = this.host.approvals[id] === factory.hash
        factory.trusted = approved
        factory.usable = factory.valid && approved
        if (!approved) factory.unusableReason = "untrusted in this project"
        else if (!factory.valid) factory.unusableReason = "lint errors"
      }
      if (!factory.valid) {
        factory.usable = false
        factory.unusableReason ??= "lint errors"
      }
      if (collisions.has(id) && factory.layer === "repo") factory.collisionWith = collisions.get(id)
      if (collisions.has(id) && factory.layer === "global") {
        // A global factory that replaced a shipped builtin is not a project collision.
        if (collisions.get(id) === "builtin") factory.collisionWith = "builtin"
      }
    }

    this.factories = next
    this.collisions = collisions
    this.loaded = true
    this.host.log("info", `registry loaded: ${next.size} factories`, {
      repo: [...next.values()].filter((factory) => factory.layer === "repo").length,
      global: [...next.values()].filter((factory) => factory.layer === "global").length,
      builtin: [...next.values()].filter((factory) => factory.layer === "builtin").length,
    })
  }

  private async readConfig(repoRoot: string): Promise<RepoConfig> {
    const file = path.join(repoRoot, "config.json")
    try {
      const text = await fs.readFile(file, "utf8")
      let parsed: unknown
      try {
        parsed = parseJsonc(text)
      } catch {
        parsed = parseYaml(text)
      }
      if (!isRecord(parsed)) {
        this.host.log("warn", `ignoring ${file}: expected a JSON object`)
        return {}
      }
      const config: RepoConfig = { ...parsed }
      if (config.disable !== undefined && !Array.isArray(config.disable)) {
        this.host.log("warn", `ignoring disable in ${file}: expected an array of ids`)
        delete config.disable
      }
      if (config.source !== undefined) {
        if (!isRecord(config.source)) {
          this.host.log("warn", `ignoring source in ${file}: expected an object`)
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
          this.host.log("warn", `ignoring commands in ${file}: expected an object`)
          delete config.commands
        } else {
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
      this.host.log("warn", `cannot read ${file}`, { error: String(error) })
      return {}
    }
  }

  private async scanLibrary(layer: FactoryLayer, root: string): Promise<Factory[]> {
    let entries
    try {
      entries = await fs.readdir(root, { withFileTypes: true })
    } catch (error) {
      if (!ignoreMissing(error)) this.host.log("warn", `cannot read factory library ${root}`, { error: String(error) })
      return []
    }

    const files: { id: string; file: string; directory: string }[] = []
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "config.json") continue
      const full = path.join(root, entry.name)
      if (entry.isDirectory()) {
        const skill = path.join(full, "SKILL.md")
        try {
          const stat = await fs.stat(skill)
          if (stat.isFile()) files.push({ id: entry.name, file: skill, directory: full })
        } catch (error) {
          if (!ignoreMissing(error)) this.host.log("debug", `cannot stat ${skill}`, { error: String(error) })
        }
        continue
      }
      if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "SKILL.md") {
        files.push({
          id: entry.name.slice(0, -3),
          file: full,
          directory: root,
        })
      }
    }

    const factories: Factory[] = []
    for (const { id, file, directory } of files) {
      try {
        const text = await this.readCached(file)
        const factory = parseFactory({
          id,
          layer,
          source: { path: file, directory },
          fileText: text,
          context: {
            config: this.config,
            knownSkillIDs: this.host.knownSkillIDs,
            harnessName: this.host.harnessName,
          },
        })
        factories.push(factory)
      } catch (error) {
        this.host.log("warn", `cannot load factory ${file}`, { error: String(error) })
      }
    }
    return factories
  }

  private async readCached(file: string): Promise<string> {
    const stat = await fs.stat(file)
    const cached = this.cache.get(file)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.text
    const text = await fs.readFile(file, "utf8")
    this.cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text })
    return text
  }

  all(): Factory[] {
    return [...this.factories.values()].sort((left, right) => left.id.localeCompare(right.id))
  }

  get(id: string): Factory | undefined {
    return this.factories.get(id)
  }

  /** Factories that may be matched automatically, with the reason each is excluded. */
  matchable(): Factory[] {
    return this.all().filter((factory) => factory.usable && factory.trusted)
  }

  lint(): LintFinding[] {
    const findings: LintFinding[] = []
    for (const factory of this.all()) {
      for (const finding of factory.lint) {
        findings.push({ ...finding, message: `${factory.id}: ${finding.message}` })
      }
    }
    for (const [id, replaced] of this.collisions) {
      if (replaced === "builtin") continue
      const winning = this.factories.get(id)
      if (!winning || winning.layer !== "repo") continue
      findings.push({
        level: "error",
        rule: "collision",
        message: `${id}: repo factory replaces the ${replaced} factory with the same id`,
      })
    }
    for (const factory of this.all()) {
      if (factory.layer === "repo") continue
      if (factory.usable || !factory.unusableReason?.startsWith("missing repo config")) continue
      findings.push({
        level: "error",
        rule: "requires",
        message: `${factory.id}: ${factory.unusableReason}`,
      })
    }
    return findings
  }

  /** Check a global factory's `requires` against a config object. */
  static missingRequires(factory: Factory, config: RepoConfig): string[] {
    if (factory.layer === "repo") return []
    return factory.requires.filter((key) => !hasConfigKey(config, key))
  }
}

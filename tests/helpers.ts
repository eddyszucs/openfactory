import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Openfactories } from "../src/core/openfactories.js"
import type { CoreHost, CoreOptions, FactoryLayer, VcsState } from "../src/core/types.js"

export interface LogEntry {
  level: string
  message: string
  fields?: unknown
}

export class TestHost implements CoreHost {
  readonly root: string
  readonly home: string
  readonly builtinFactoriesDir?: string
  readonly project: { canonical: string; directory: string; id?: string }
  readonly storageMap = new Map<string, unknown>()
  readonly logs: LogEntry[] = []
  readonly prompts: { sessionID: string; text: string; delivery: string }[] = []
  readonly infos: { sessionID: string; text: string }[] = []
  readonly children = new Set<string>()
  readonly parents = new Map<string, string>()
  readonly pending = new Set<string>()
  vcs: VcsState | undefined
  registryChanges = 0
  private clock = 1_700_000_000_000

  constructor(root: string, home: string, builtinDir?: string) {
    this.root = root
    this.home = home
    this.builtinFactoriesDir = builtinDir
    this.project = { canonical: root, directory: root, id: "proj_test" }
  }

  now(): number {
    const value = this.clock
    this.clock += 1
    return value
  }

  advance(ms: number): void {
    this.clock += ms
  }

  log(level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown): void {
    this.logs.push({ level, message, fields })
  }

  readonly storage = {
    get: async (key: string) => this.storageMap.get(key),
    set: async (key: string, value: unknown) => {
      this.storageMap.set(key, value)
    },
    remove: async (key: string) => {
      this.storageMap.delete(key)
    },
    scan: async ({ prefix, after, limit }: { prefix: string; after?: string; limit?: number }) => {
      const keys = [...this.storageMap.keys()].filter((key) => key.startsWith(prefix)).sort()
      const start = after ? keys.findIndex((key) => key > after) : 0
      const index = start === -1 ? keys.length : start
      const pageLimit = limit ?? 100
      const slice = keys.slice(index, index + pageLimit)
      // `next` is the last key in this page: the next call asks for keys after it.
      const next = index + pageLimit < keys.length ? slice[slice.length - 1] : undefined
      return {
        entries: slice.map((key) => ({ key, value: this.storageMap.get(key) })),
        next,
      }
    },
  }

  async vcsStatus(): Promise<VcsState | undefined> {
    return this.vcs
  }

  async isChildSession(sessionID: string): Promise<boolean | undefined> {
    return this.children.has(sessionID) || this.parents.has(sessionID)
  }

  async parentSessionID(sessionID: string): Promise<string | undefined> {
    return this.parents.get(sessionID)
  }

  async hasPendingInput(sessionID: string): Promise<boolean> {
    return this.pending.has(sessionID)
  }

  async submitPrompt(sessionID: string, text: string, delivery: "steer" | "queue"): Promise<void> {
    this.prompts.push({ sessionID, text, delivery })
  }

  async info(sessionID: string, text: string): Promise<void> {
    this.infos.push({ sessionID, text })
  }

  async registryChanged(): Promise<void> {
    this.registryChanges += 1
  }
}

export async function workspace(): Promise<{
  root: string
  home: string
  builtin: string
  host: TestHost
  core: Openfactories
}> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-test-"))
  const root = path.join(base, "repo")
  const home = path.join(base, "home")
  const builtin = path.join(base, "builtin")
  await fs.mkdir(root, { recursive: true })
  await fs.mkdir(home, { recursive: true })
  await fs.mkdir(builtin, { recursive: true })
  const host = new TestHost(root, home, builtin)
  const core = new Openfactories(host)
  await core.initialize()
  return { root, home, builtin, host, core }
}

export async function cleanup(base: { root: string }): Promise<void> {
  const parent = path.dirname(base.root)
  await fs.rm(parent, { recursive: true, force: true }).catch(() => undefined)
}

export async function writeRepoFactory(root: string, id: string, text: string): Promise<void> {
  const dir = path.join(root, ".agents", "factories", id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "SKILL.md"), text, "utf8")
}

export async function writeGlobalFactory(home: string, id: string, text: string): Promise<void> {
  const dir = path.join(home, ".config", "openfactories", "factories", id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "SKILL.md"), text, "utf8")
}

export async function writeBuiltinFactory(
  builtinRoot: string,
  id: string,
  text: string,
): Promise<void> {
  const dir = path.join(builtinRoot, id)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "SKILL.md"), text, "utf8")
}

export async function writeRepoConfig(
  root: string,
  config: Record<string, unknown>,
): Promise<void> {
  const dir = path.join(root, ".agents", "factories")
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(config, null, 2), "utf8")
}

export interface FactoryOptions {
  id?: string
  name?: string
  description?: string
  scope?: string
  stage?: string
  autoinvoke?: boolean
  intent?: string
  state?: string
  engage?: string
  closing?: string
  steps?: string
  closingBody?: string
  requires?: string[]
  body?: string
}

export function factoryText(options: FactoryOptions = {}): string {
  const scope = options.scope ?? "code-style"
  const stage = options.stage ?? "work"
  const intent = options.intent ?? '    intent:\n      - phrases: ["fix the bug"]\n'
  const state =
    options.state ??
    '    state:\n      - id: first-source-edit\n        on: tool\n        tools: [edit, write]\n        path: { include: ["src/**"] }\n'
  const engage = options.engage ?? ""
  const closing =
    options.closing ??
    '  openfactories/closing:\n    - step: 3\n      id: tests-green\n      verify: { on: shell.result, command: "(?i)npm test", exit: 0 }\n    - step: 4\n      id: diff-shown\n      attest: true\n'
  const requires = options.requires
    ? `  openfactories/requires: ${JSON.stringify(options.requires)}\n`
    : ""
  const triggerBlock = intent || state ? `  openfactories/triggers:\n${intent}${state}` : ""
  const steps = options.steps ?? "1. Read the code.\n2. Make the smallest change.\n"
  const closingBody = options.closingBody ?? "3. Run the tests.\n4. Show the diff.\n"
  return `---
name: ${options.name ?? "Coding"}
description: ${options.description ?? "How to change code in this repository."}
metadata:
  opencode/autoinvoke: ${options.autoinvoke === true ? "true" : "false"}
  openfactories/scope: ${scope}
  openfactories/stage: ${stage}
${requires}${triggerBlock}${engage}${closing}---

## When this applies

${options.body ?? "Any change to source code in this repository."}

## Steps
${steps}
## Closing steps
${closingBody}`
}

export const explicitFactory = (options: FactoryOptions = {}): string =>
  factoryText({ intent: "", state: "", ...options })

export type { CoreOptions, FactoryLayer }
export { Openfactories }

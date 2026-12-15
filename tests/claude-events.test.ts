import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { generateFromSource } from "../scripts/gen-claude-events.mjs"
import { OBSERVED_BUILDERS, OBSERVED_KINDS } from "../src/adapters/claude/events.generated.js"

const root = process.cwd()
const coreTypesPath = path.join(root, "src", "core", "types.ts")
const generatedPath = path.join(root, "src", "adapters", "claude", "events.generated.ts")
const tscPath = path.join(root, "node_modules", "typescript", "bin", "tsc")

/** Extract `Observed["kind"]` literals independently of the generator. */
function coreObservedKinds(): string[] {
  const sourceText = readFileSync(coreTypesPath, "utf8")
  const alias = /\btype\s+Observed\s*=/.exec(sourceText)
  if (!alias) throw new Error("src/core/types.ts does not declare Observed")
  const tail = sourceText.slice(alias.index + alias[0].length)
  const nextDeclaration = /\n\s*(?:export|declare|interface|type|const|class|function)\b/.exec(tail)
  const unionText = nextDeclaration ? tail.slice(0, nextDeclaration.index) : tail
  const kinds: string[] = []
  for (const match of unionText.matchAll(/\bkind\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    kinds.push(JSON.parse(`"${match[1]}"`))
  }
  if (kinds.length === 0) throw new Error("Observed member has no string literal kind")
  return kinds
}

/** Type-check the generated module in isolation with the project's TypeScript. */
function typecheckGeneratedEvents(): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), "openfactories-claude-events-"))
  try {
    const configPath = path.join(dir, "tsconfig.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          skipLibCheck: true,
          types: [],
        },
        files: [generatedPath],
      }),
      "utf8",
    )
    const result = spawnSync(process.execPath, [tscPath, "-p", configPath, "--noEmit"], {
      cwd: root,
      encoding: "utf8",
    })
    if (result.error) throw result.error
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
    if (result.status === 0) return output ? output.split(/\r?\n/) : []
    return output ? output.split(/\r?\n/) : [`tsc exited with status ${result.status}`]
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const SAMPLES: Record<string, Record<string, unknown>> = {
  prompt: { sessionID: "s", text: "hello", origin: "user" },
  tool: { sessionID: "s", callID: "c", tool: "bash", phase: "before" },
  shell: { sessionID: "s", callID: "c", command: "npm test", cwd: "C:/repo" },
  result: { sessionID: "s", callID: "c", command: "npm test", exit: 0, output: "ok" },
  vcs: { sessionID: "s", dirty: false, branch: "main" },
  turn: { sessionID: "s", phase: "start" },
  factory: { sessionID: "s", factoryID: "coding", action: "spawn" },
}

describe("Claude generated Observed events", () => {
  it("covers every core Observed kind with a builder", () => {
    const kinds = coreObservedKinds()
    expect(kinds.length).toBeGreaterThan(0)
    expect([...OBSERVED_KINDS]).toEqual(kinds)
    expect(Object.keys(OBSERVED_BUILDERS)).toEqual(kinds)
    for (const kind of kinds) {
      expect(typeof OBSERVED_BUILDERS[kind as keyof typeof OBSERVED_BUILDERS]).toBe("function")
    }
  })

  it("matches freshly generated output from src/core/types.ts", () => {
    const sourceText = readFileSync(coreTypesPath, "utf8")
    const generated = generateFromSource(sourceText)
    expect(readFileSync(generatedPath, "utf8")).toBe(generated.source)
    expect(generated.kinds).toEqual(coreObservedKinds())
  })

  it("builds objects with the expected kind values", () => {
    const kinds = coreObservedKinds()
    for (const kind of kinds) {
      const sample = SAMPLES[kind]
      expect(sample, `add a sample input for Observed kind "${kind}"`).toBeDefined()
      const builder = OBSERVED_BUILDERS[kind as keyof typeof OBSERVED_BUILDERS] as unknown as (
        input: Record<string, unknown>,
      ) => { kind: string } & Record<string, unknown>
      const event = builder(sample!)
      expect(event.kind).toBe(kind)
      expect(event).toMatchObject(sample!)
    }
  })

  it("has no runtime imports and type-checks against the core Observed union", () => {
    const sourceText = readFileSync(generatedPath, "utf8")
    expect(sourceText).not.toMatch(/^\s*import\s+(?!type\b)/m)
    expect(sourceText).toMatch(
      /^\s*import\s+type\s+\{[^}]*\bObserved\b[^}]*\}\s+from\s+"\.\.\/\.\.\/core\/types\.js"/m,
    )

    expect(typecheckGeneratedEvents()).toEqual([])
  })

  it("keeps the Claude hooks source type-checked against Observed without runtime imports", () => {
    const registerSource = readFileSync(
      path.join(root, "src", "adapters", "claude", "register.ts"),
      "utf8",
    )
    expect(registerSource).toMatch(
      /^import type \{ Observed \} from "\.\.\/\.\.\/core\/types\.js"$/m,
    )
    expect(registerSource).toMatch(/function observed\(event: Observed\): Observed/)
    expect(registerSource).not.toMatch(/^\s*import\s+(?!type\b)/m)
  })
})

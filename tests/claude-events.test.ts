import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { generateFromSource } from "../scripts/gen-claude-events.mjs"
import { OBSERVED_BUILDERS, OBSERVED_KINDS } from "../src/adapters/claude/events.generated.js"

const root = process.cwd()
const coreTypesPath = path.join(root, "src", "core", "types.ts")
const generatedPath = path.join(root, "src", "adapters", "claude", "events.generated.ts")

/** Extract `Observed["kind"]` literals independently of the generator. */
function coreObservedKinds(): string[] {
  const sourceText = readFileSync(coreTypesPath, "utf8")
  const source = ts.createSourceFile(coreTypesPath, sourceText, ts.ScriptTarget.Latest, true)
  let observed: ts.TypeAliasDeclaration | undefined
  source.forEachChild((node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === "Observed") observed = node
  })
  if (!observed) throw new Error("src/core/types.ts does not declare Observed")
  const alias: ts.TypeAliasDeclaration = observed
  const members = ts.isUnionTypeNode(alias.type) ? alias.type.types : [alias.type]
  return members.map((member) => {
    if (!ts.isTypeLiteralNode(member))
      throw new Error("Observed member is not an object literal type")
    const kind = member.members.find(
      (property) => ts.isPropertySignature(property) && property.name.getText(source) === "kind",
    )
    if (
      !kind ||
      !ts.isPropertySignature(kind) ||
      !kind.type ||
      !ts.isLiteralTypeNode(kind.type) ||
      !ts.isStringLiteral(kind.type.literal)
    ) {
      throw new Error("Observed member has no string literal kind")
    }
    return kind.type.literal.text
  })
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

    const program = ts.createProgram([generatedPath], {
      noEmit: true,
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      skipLibCheck: true,
      types: [],
    })
    const diagnostics = ts.getPreEmitDiagnostics(program)
    expect(
      diagnostics.map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      ),
    ).toEqual([])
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

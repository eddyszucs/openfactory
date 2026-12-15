import { promises as fs, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))

export const coreTypesPath = path.join(root, "src", "core", "types.ts")
export const generatedEventsPath = path.join(
  root,
  "src",
  "adapters",
  "claude",
  "events.generated.ts",
)
export const generatedEventsRelative = path.relative(root, generatedEventsPath).replace(/\\/g, "/")

const TYPE_KEYWORDS = new Set([
  "abstract",
  "any",
  "as",
  "asserts",
  "bigint",
  "boolean",
  "const",
  "extends",
  "false",
  "function",
  "import",
  "in",
  "infer",
  "is",
  "keyof",
  "never",
  "new",
  "null",
  "number",
  "object",
  "out",
  "readonly",
  "satisfies",
  "string",
  "symbol",
  "this",
  "true",
  "typeof",
  "undefined",
  "unique",
  "unknown",
  "void",
])

function isIdentifierStart(ch) {
  return /[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) > 0x7f
}

function isIdentifierPart(ch) {
  return isIdentifierStart(ch) || (ch >= "0" && ch <= "9")
}

function readStringEscape(sourceText, index) {
  const next = sourceText[index + 1]
  switch (next) {
    case "b":
      return { value: "\b", end: index + 2 }
    case "f":
      return { value: "\f", end: index + 2 }
    case "n":
      return { value: "\n", end: index + 2 }
    case "r":
      return { value: "\r", end: index + 2 }
    case "t":
      return { value: "\t", end: index + 2 }
    case "v":
      return { value: "\v", end: index + 2 }
    case "0":
      return { value: "\0", end: index + 2 }
    case "\r":
      return { value: "", end: sourceText[index + 2] === "\n" ? index + 3 : index + 2 }
    case "\n":
      return { value: "", end: index + 2 }
    case "x": {
      const hex = sourceText.slice(index + 2, index + 4)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { value: String.fromCharCode(Number.parseInt(hex, 16)), end: index + 4 }
      }
      return { value: "x", end: index + 2 }
    }
    case "u": {
      if (sourceText[index + 2] === "{") {
        const close = sourceText.indexOf("}", index + 3)
        const hex = close === -1 ? "" : sourceText.slice(index + 3, close)
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const codePoint = Number.parseInt(hex, 16)
          if (codePoint <= 0x10ffff) {
            return { value: String.fromCodePoint(codePoint), end: close + 1 }
          }
        }
        return { value: "u", end: index + 2 }
      }
      const hex = sourceText.slice(index + 2, index + 6)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { value: String.fromCharCode(Number.parseInt(hex, 16)), end: index + 6 }
      }
      return { value: "u", end: index + 2 }
    }
    case undefined:
      return { value: "", end: index + 1 }
    default:
      return { value: next, end: index + 2 }
  }
}

function tokenize(sourceText) {
  const tokens = []
  let i = 0
  let lineBreakBefore = false
  const length = sourceText.length

  while (i < length) {
    const ch = sourceText[i]
    if (/\s/.test(ch)) {
      if (ch === "\n" || ch === "\r") lineBreakBefore = true
      i++
      continue
    }
    if (ch === "/" && sourceText[i + 1] === "/") {
      i += 2
      while (i < length && sourceText[i] !== "\n" && sourceText[i] !== "\r") i++
      continue
    }
    if (ch === "/" && sourceText[i + 1] === "*") {
      i += 2
      while (i < length && !(sourceText[i] === "*" && sourceText[i + 1] === "/")) {
        if (sourceText[i] === "\n" || sourceText[i] === "\r") lineBreakBefore = true
        i++
      }
      if (i < length) i += 2
      continue
    }

    const start = i
    const startsLine = lineBreakBefore
    lineBreakBefore = false

    if (isIdentifierStart(ch)) {
      i++
      while (i < length && isIdentifierPart(sourceText[i])) i++
      const text = sourceText.slice(start, i)
      tokens.push({
        kind: "identifier",
        value: text,
        text,
        start,
        end: i,
        lineBreakBefore: startsLine,
      })
      continue
    }

    if (ch >= "0" && ch <= "9") {
      i++
      while (i < length && /[0-9A-Za-z_.]/.test(sourceText[i])) i++
      const text = sourceText.slice(start, i)
      tokens.push({
        kind: "number",
        value: text,
        text,
        start,
        end: i,
        lineBreakBefore: startsLine,
      })
      continue
    }

    if (ch === '"' || ch === "'") {
      const quote = ch
      i++
      let value = ""
      while (i < length && sourceText[i] !== quote) {
        if (sourceText[i] === "\\") {
          const decoded = readStringEscape(sourceText, i)
          value += decoded.value
          i = decoded.end
          continue
        }
        value += sourceText[i]
        i++
      }
      if (i < length) i++
      const text = sourceText.slice(start, i)
      tokens.push({
        kind: "string",
        value,
        text,
        start,
        end: i,
        lineBreakBefore: startsLine,
      })
      continue
    }

    if (ch === "`") {
      i++
      while (i < length && sourceText[i] !== "`") {
        if (sourceText[i] === "\\") i += 2
        else i++
      }
      if (i < length) i++
      const text = sourceText.slice(start, i)
      tokens.push({
        kind: "template",
        value: text,
        text,
        start,
        end: i,
        lineBreakBefore: startsLine,
      })
      continue
    }

    if (sourceText.slice(i, i + 2) === "=>") {
      i += 2
      const text = sourceText.slice(start, i)
      tokens.push({ kind: "punct", value: "=>", text, start, end: i, lineBreakBefore: startsLine })
      continue
    }

    i++
    tokens.push({
      kind: "punct",
      value: ch,
      text: ch,
      start,
      end: i,
      lineBreakBefore: startsLine,
    })
  }

  return tokens
}

function isPunct(token, value) {
  return token?.kind === "punct" && token.value === value
}

function isIdentifier(token, value) {
  return token?.kind === "identifier" && (value === undefined || token.value === value)
}

function findObservedAlias(tokens) {
  let depth = 0
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (isPunct(token, "{")) depth++
    else if (isPunct(token, "}")) depth = Math.max(0, depth - 1)
    if (
      depth === 0 &&
      isIdentifier(token, "type") &&
      isIdentifier(tokens[i + 1], "Observed") &&
      isPunct(tokens[i + 2], "=")
    ) {
      return i + 3
    }
  }
  return -1
}

function findClosingBrace(tokens, openIndex) {
  let depth = 0
  for (let i = openIndex; i < tokens.length; i++) {
    if (isPunct(tokens[i], "{")) depth++
    else if (isPunct(tokens[i], "}")) {
      depth--
      if (depth === 0) return i
    }
  }
  throw new Error("Observed member is missing a closing brace")
}

function parseUnionMembers(tokens, startIndex) {
  let index = startIndex
  while (isPunct(tokens[index], "|")) index++
  const members = []
  while (index < tokens.length) {
    if (!isPunct(tokens[index], "{")) {
      throw new Error("Observed members must be object literal types")
    }
    const closeIndex = findClosingBrace(tokens, index)
    members.push(tokens.slice(index + 1, closeIndex))
    index = closeIndex + 1
    if (isPunct(tokens[index], "|")) {
      index++
      continue
    }
    break
  }
  return members
}

const CONTINUATION_START = new Set(["|", "&", "?", ":", "=>", "."])
const CONTINUATION_END = new Set([":", "|", "&", "?", "=>", ".", "(", "[", "{", "<", ",", ";"])

function memberHasTopLevelColon(tokens, start, end) {
  let depth = 0
  for (let i = start; i < end; i++) {
    const token = tokens[i]
    if (token.kind !== "punct") continue
    const value = token.value
    if (value === "{" || value === "[" || value === "(" || value === "<") depth++
    else if (value === "}" || value === "]" || value === ")" || value === ">") {
      depth = Math.max(0, depth - 1)
    } else if (depth === 0 && value === ":") return true
  }
  return false
}

function startsNewMember(tokens, start, index) {
  const current = tokens[index]
  const previous = tokens[index - 1]
  if (!previous) return false
  if (current.kind === "punct" && CONTINUATION_START.has(current.value)) return false
  if (isIdentifier(current, "extends")) return false
  if (previous.kind === "punct" && CONTINUATION_END.has(previous.value)) return false
  if (isIdentifier(previous, "extends")) return false
  return memberHasTopLevelColon(tokens, start, index)
}

function splitMemberTokens(memberTokens) {
  const members = []
  let depth = 0
  let start = 0
  for (let i = 0; i < memberTokens.length; i++) {
    const token = memberTokens[i]
    if (token.kind === "punct") {
      const value = token.value
      if (value === "{" || value === "[" || value === "(" || value === "<") depth++
      else if (value === "}" || value === "]" || value === ")" || value === ">") {
        depth = Math.max(0, depth - 1)
      }
      if (depth === 0 && (value === ";" || value === ",")) {
        if (i > start) members.push(memberTokens.slice(start, i))
        start = i + 1
        continue
      }
    }
    if (
      depth === 0 &&
      i > start &&
      token.lineBreakBefore &&
      startsNewMember(memberTokens, start, i)
    ) {
      members.push(memberTokens.slice(start, i))
      start = i
    }
  }
  if (start < memberTokens.length) members.push(memberTokens.slice(start))
  return members
}

function collectTypeReferences(tokens, references) {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.kind !== "identifier") continue
    if (TYPE_KEYWORDS.has(token.value)) continue
    const previous = tokens[i - 1]
    if (isPunct(previous, ".")) continue
    if (isIdentifier(previous, "typeof") || isIdentifier(previous, "infer")) continue
    const next = tokens[i + 1]
    if (isPunct(next, ":")) continue
    if (isPunct(next, "?") && isPunct(tokens[i + 2], ":")) continue
    if (isIdentifier(next, "in")) continue
    if (isPunct(next, ".")) {
      let chain = token.text
      let j = i + 1
      while (isPunct(tokens[j], ".")) {
        const part = tokens[j + 1]
        if (part?.kind !== "identifier") break
        chain += `.${part.text}`
        j += 2
      }
      throw new Error(`Observed references a qualified type: ${chain}`)
    }
    references.add(token.text)
  }
}

function parseMember(memberTokens, sourceText, references) {
  let index = 0
  if (isIdentifier(memberTokens[index], "readonly")) index++
  const nameToken = memberTokens[index]
  if (
    !nameToken ||
    (nameToken.kind !== "identifier" && nameToken.kind !== "string" && nameToken.kind !== "number")
  ) {
    throw new Error("Observed members must contain typed properties")
  }
  index++
  let optional = false
  if (isPunct(memberTokens[index], "?")) {
    optional = true
    index++
  }
  if (!isPunct(memberTokens[index], ":")) {
    throw new Error("Observed members must contain typed properties")
  }
  index++
  const typeTokens = memberTokens.slice(index)
  if (typeTokens.length === 0) throw new Error("Observed members must contain typed properties")

  const name = nameToken.kind === "string" ? nameToken.value : nameToken.text
  if (name === "kind") {
    if (typeTokens.length !== 1 || typeTokens[0].kind !== "string") {
      throw new Error("Observed.kind must be a string literal type")
    }
    return { kind: typeTokens[0].value }
  }

  collectTypeReferences(typeTokens, references)
  const typeText = sourceText
    .slice(typeTokens[0].start, typeTokens[typeTokens.length - 1].end)
    .replace(/\s+/g, " ")
    .trim()
  return { field: { name, optional, typeText } }
}

/**
 * Read the core `Observed` union from `src/core/types.ts` source text. The
 * generator only needs the discriminated members and their fields; using a
 * small TypeScript-aware scanner keeps it working when the union is reformatted
 * without depending on an unstable compiler API.
 */
export function extractObserved(sourceText, _fileName = coreTypesPath) {
  const tokens = tokenize(sourceText)
  const startIndex = findObservedAlias(tokens)
  if (startIndex === -1) throw new Error("src/core/types.ts does not declare Observed")

  const members = parseUnionMembers(tokens, startIndex)
  const kinds = []
  const events = []
  const references = new Set()

  for (const memberTokens of members) {
    const fields = []
    let kind
    for (const propertyTokens of splitMemberTokens(memberTokens)) {
      const parsed = parseMember(propertyTokens, sourceText, references)
      if (parsed.kind !== undefined) {
        kind = parsed.kind
      } else if (parsed.field) {
        fields.push(parsed.field)
      }
    }
    if (!kind) throw new Error("Observed member is missing a kind property")
    if (kinds.includes(kind)) throw new Error(`Observed declares duplicate kind ${kind}`)
    kinds.push(kind)
    events.push({ kind, fields })
  }

  return { kinds, events, references: [...references] }
}

function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

function identifierKey(name) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name)
}

/** Render deterministic TypeScript for the Claude event builders. */
export function generateFromSource(sourceText) {
  const { kinds, events, references } = extractObserved(sourceText)
  const imports = [...new Set(["Observed", ...references])].sort()
  const lines = [
    "/**",
    " * Generated by scripts/gen-claude-events.mjs from src/core/types.ts.",
    " * Do not edit by hand. Run `node scripts/gen-claude-events.mjs`.",
    " *",
    " * The import is type-only so the self-contained Claude hooks module stays",
    " * free of runtime imports.",
    " */",
    `import type { ${imports.join(", ")} } from "../../core/types.js"`,
    "",
    "/** Every `Observed.kind` from the core union, in source order. */",
    `export const OBSERVED_KINDS = [${kinds.map((kind) => JSON.stringify(kind)).join(", ")}] as const`,
    "",
    "export type ObservedKind = (typeof OBSERVED_KINDS)[number]",
  ]

  for (const event of events) {
    const name = capitalize(event.kind)
    lines.push("", `export interface ${name}EventInput {`)
    for (const field of event.fields) {
      lines.push(`  ${identifierKey(field.name)}${field.optional ? "?" : ""}: ${field.typeText}`)
    }
    lines.push("}", "")
    lines.push(
      `export function observed${name}(input: ${name}EventInput): Extract<Observed, { kind: ${JSON.stringify(event.kind)} }> {`,
    )
    lines.push(`  return { kind: ${JSON.stringify(event.kind)}, ...input }`)
    lines.push("}")
  }

  lines.push("", "export const OBSERVED_BUILDERS = {")
  for (const event of events) {
    lines.push(`  ${identifierKey(event.kind)}: observed${capitalize(event.kind)},`)
  }
  lines.push("} as const satisfies Record<ObservedKind, (input: never) => Observed>", "")

  return { source: lines.join("\n"), kinds }
}

export function generateClaudeEvents() {
  return generateFromSource(readFileSync(coreTypesPath, "utf8"))
}

export async function writeGeneratedEvents() {
  const { source } = generateClaudeEvents()
  await fs.mkdir(path.dirname(generatedEventsPath), { recursive: true })
  await fs.writeFile(generatedEventsPath, source, "utf8")
  return generatedEventsPath
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ""
if (
  invokedPath &&
  pathToFileURL(invokedPath).href.toLowerCase() === import.meta.url.toLowerCase()
) {
  const target = await writeGeneratedEvents()
  console.log(`wrote ${path.relative(root, target).replace(/\\/g, "/")}`)
}

#!/usr/bin/env node
import path from "node:path"
import { checkFactoryLibrary, renderCheckResult } from "./core/check.js"
import { sanitizeTerminal } from "./core/text.js"

interface ParsedArgs {
  command?: string
  directory?: string
  strict: boolean
  json: boolean
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { strict: false, json: false }
  const rest: string[] = []
  for (const arg of argv) {
    if (arg === "--strict") parsed.strict = true
    else if (arg === "--json") parsed.json = true
    else if (!arg.startsWith("-")) rest.push(arg)
  }
  parsed.command = rest[0]
  parsed.directory = rest[1]
  return parsed
}

function usage(): string {
  return [
    "Usage: openfactories check [library-dir] [--strict] [--json]",
    "",
    "Lints every <id>/SKILL.md in the library and replays each <id>/tests/*.jsonl",
    "fixture with the same engine the plugin uses. Defaults to ./.agents/factories.",
    "",
    "Exit code 0 when every factory and fixture passes; 1 on errors (or warnings with --strict).",
  ].join("\n")
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  if (!args.command || args.command === "help" || args.command === "--help") {
    console.log(sanitizeTerminal(usage()))
    return args.command ? 0 : 2
  }
  if (args.command !== "check") {
    console.error(sanitizeTerminal(`unknown command: ${args.command}\n\n${usage()}`))
    return 2
  }
  const directory = path.resolve(args.directory ?? path.join(".agents", "factories"))
  const result = await checkFactoryLibrary(directory)
  if (args.json) console.log(sanitizeTerminal(JSON.stringify(result, null, 2)))
  else console.log(sanitizeTerminal(renderCheckResult(result)))
  const errors = result.findings.filter((finding) => finding.level === "error").length
  const warnings = result.findings.filter((finding) => finding.level === "warning").length
  if (errors > 0) return 1
  if (args.strict && warnings > 0) return 1
  return 0
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(sanitizeTerminal(`openfactories check failed: ${String(error)}`))
    process.exitCode = 1
  })

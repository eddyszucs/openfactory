#!/usr/bin/env node
import { startCodexDaemon } from "../adapters/codex/daemon.js"

function usage(): string {
  return "Usage: openfactories-host --project <dir> [--data <dir>] [--home <dir>] [--idle <ms>] [--debug]"
}

function options(argv: readonly string[]): Map<string, string | true> {
  const parsed = new Map<string, string | true>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (!arg.startsWith("--")) continue
    const [key, inline] = arg.slice(2).split("=", 2)
    if (!key) continue
    if (inline !== undefined) {
      parsed.set(key, inline)
      continue
    }
    const next = argv[index + 1]
    if (next && !next.startsWith("--")) {
      parsed.set(key, next)
      index += 1
    } else {
      parsed.set(key, true)
    }
  }
  return parsed
}

async function main(): Promise<number> {
  const args = options(process.argv.slice(2))
  if (args.has("help")) {
    console.log(usage())
    return 0
  }
  const project = typeof args.get("project") === "string" ? (args.get("project") as string) : process.cwd()
  const data = typeof args.get("data") === "string" ? (args.get("data") as string) : undefined
  const home = typeof args.get("home") === "string" ? (args.get("home") as string) : undefined
  const idleText = args.get("idle")
  const idle = typeof idleText === "string" ? Number(idleText) : undefined

  const daemon = await startCodexDaemon({
    projectDirectory: project,
    dataDirectory: data,
    home,
    idleTimeoutMs: Number.isFinite(idle) ? idle : undefined,
    debug: args.has("debug") || process.env.OPENFACTORIES_DEBUG === "1",
    onIdleShutdown: () => process.exit(0),
  })

  const stop = async () => {
    await daemon.close()
    process.exit(0)
  }
  process.on("SIGINT", () => void stop())
  process.on("SIGTERM", () => void stop())
  return 0
}

main().catch((error) => {
  process.stderr.write(`[openfactories:codex] host failed: ${String(error)}\n`)
  process.exitCode = 1
})

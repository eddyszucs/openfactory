#!/usr/bin/env node
import { promises as fs } from "node:fs"
import path from "node:path"
import { scrubCredentialEnvironment } from "../hostkit/env.js"
import { spawnNode } from "../hostkit/spawn.js"
import { HOST_VERSION, startHostDaemon } from "./daemon.js"

interface Arguments {
  project?: string
  token?: string
  port: number
  discovery?: string
  debug: boolean
  version: string
  detach: boolean
  daemonChild: boolean
  help: boolean
  maxBlockTokens?: number
  maxReminders?: number
  maxTraceEvents?: number
  samplePrompts?: string[]
  generateSkills: boolean
  logFile?: string
  idleMs?: number
}

function numberValue(value: string | undefined): number | undefined {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parse(argv: readonly string[]): Arguments {
  const parsed: Arguments = {
    port: 0,
    debug: false,
    version: HOST_VERSION,
    detach: false,
    daemonChild: false,
    help: false,
    generateSkills: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!
    const value = (): string | undefined => argv[index + 1]
    const inline = (prefix: string): string | undefined =>
      argument.startsWith(`${prefix}=`) ? argument.slice(prefix.length + 1) : undefined
    if (argument === "--project") {
      parsed.project = value()
      index += 1
    } else if (inline("--project") !== undefined) {
      parsed.project = inline("--project")
    } else if (argument === "--token") {
      parsed.token = value()
      index += 1
    } else if (inline("--token") !== undefined) {
      parsed.token = inline("--token")
    } else if (argument === "--port") {
      const next = numberValue(value())
      parsed.port = Number.isSafeInteger(next) && next !== undefined && next >= 0 ? next : 0
      index += 1
    } else if (argument === "--discovery") {
      parsed.discovery = value()
      index += 1
    } else if (inline("--discovery") !== undefined) {
      parsed.discovery = inline("--discovery")
    } else if (argument === "--debug") {
      parsed.debug = true
    } else if (argument === "--detach") {
      parsed.detach = true
    } else if (argument === "--daemon-child") {
      parsed.daemonChild = true
    } else if (argument === "--help" || argument === "-h") {
      parsed.help = true
    } else if (argument === "--generate-skills") {
      parsed.generateSkills = true
    } else if (argument === "--max-block-tokens") {
      parsed.maxBlockTokens = numberValue(value())
      index += 1
    } else if (inline("--max-block-tokens") !== undefined) {
      parsed.maxBlockTokens = numberValue(inline("--max-block-tokens"))
    } else if (argument === "--max-reminders") {
      parsed.maxReminders = numberValue(value())
      index += 1
    } else if (inline("--max-reminders") !== undefined) {
      parsed.maxReminders = numberValue(inline("--max-reminders"))
    } else if (argument === "--max-trace-events") {
      parsed.maxTraceEvents = numberValue(value())
      index += 1
    } else if (inline("--max-trace-events") !== undefined) {
      parsed.maxTraceEvents = numberValue(inline("--max-trace-events"))
    } else if (argument === "--sample-prompts") {
      const text = value()
      index += 1
      if (text) {
        try {
          const value = JSON.parse(text) as unknown
          if (Array.isArray(value))
            parsed.samplePrompts = value.filter(
              (entry): entry is string => typeof entry === "string",
            )
        } catch {
          parsed.samplePrompts = text
            .split("|")
            .map((entry) => entry.trim())
            .filter(Boolean)
        }
      }
    } else if (argument === "--log-file") {
      parsed.logFile = value()
      index += 1
    } else if (inline("--log-file") !== undefined) {
      parsed.logFile = inline("--log-file")
    } else if (argument === "--idle-ms") {
      parsed.idleMs = numberValue(value())
      index += 1
    } else if (inline("--idle-ms") !== undefined) {
      parsed.idleMs = numberValue(inline("--idle-ms"))
    } else if (argument === "--version") {
      parsed.version = value() ?? HOST_VERSION
      index += 1
    }
  }
  return parsed
}

const TOKEN_ENV = "OPENFACTORIES_DAEMON_TOKEN"

/** The daemon inherits Claude Code's environment; drop anything credential-shaped. */
export function scrubEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  scrubCredentialEnvironment(env)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readiness(port: number, project: string, version: string, pid = process.pid): string {
  return `OPENFACTORIES_DAEMON ${JSON.stringify({ port, pid, project, version })}`
}

async function launchDetached(args: Arguments, argv: readonly string[]): Promise<number> {
  if (!args.project) {
    console.error("openfactories host: --project is required")
    return 2
  }
  if (!args.token) {
    console.error("openfactories host: --token is required")
    return 2
  }
  const project = path.resolve(args.project)
  const discovery = args.discovery ?? path.join(project, ".claude", "openfactories", "daemon.json")
  const childArguments = argv.filter(
    (argument) => argument !== "--detach" && argument !== "--daemon-child",
  )
  const script = process.argv[1]
  if (!script) {
    console.error("openfactories host: cannot locate the daemon script")
    return 2
  }
  const child = spawnNode({
    args: [script, ...childArguments, "--daemon-child"],
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: project,
    env: process.env,
    extraEnv: { [TOKEN_ENV]: args.token },
  })
  child.unref()

  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    await sleep(100)
    try {
      const info = JSON.parse(await fs.readFile(discovery, "utf8")) as {
        port?: unknown
        token?: unknown
        project?: unknown
        pid?: unknown
      }
      if (info.token === args.token && typeof info.port === "number") {
        console.log(
          readiness(
            info.port,
            typeof info.project === "string" ? info.project : project,
            args.version,
            typeof info.pid === "number" ? info.pid : process.pid,
          ),
        )
        return 0
      }
    } catch {
      // Wait for the child to create its discovery file.
    }
  }
  console.error("openfactories host: the detached daemon did not start")
  return 1
}

export async function runDaemonCli(argv: readonly string[]): Promise<number> {
  const args = parse(argv)
  if (args.help) {
    console.log(
      "Usage: openfactories-claude-host --project <dir> --token <token> [--detach] [--debug] [--discovery <file>] [--port <n>] [--version <version>]",
    )
    return 0
  }
  if (!args.token) {
    const fromEnv = process.env[TOKEN_ENV]
    if (fromEnv) args.token = fromEnv
  }
  scrubEnvironment()
  if (args.detach && !args.daemonChild) return launchDetached(args, argv)
  if (!args.project) {
    console.error("openfactories host: --project is required")
    return 2
  }
  if (!args.token) {
    console.error("openfactories host: --token is required")
    return 2
  }
  const root = path.resolve(args.project)
  const daemon = await startHostDaemon({
    root,
    token: args.token,
    port: args.port,
    discoveryPath: args.discovery,
    debug: args.debug,
    version: args.version,
    maxBlockTokens: args.maxBlockTokens,
    maxReminders: args.maxReminders,
    maxTraceEvents: args.maxTraceEvents,
    samplePrompts: args.samplePrompts,
    generateSkills: args.generateSkills,
    logFile: args.logFile,
    idleMs: args.idleMs,
  })

  // One line on stdout is the readiness contract with the mod. Keep it first
  // and keep diagnostics on stderr, where they cannot corrupt the handshake.
  console.log(readiness(daemon.port, daemon.projectRoot, args.version))

  const stop = async (): Promise<void> => {
    await daemon.close().catch(() => undefined)
    process.exitCode = 0
  }
  process.once("SIGINT", () => void stop())
  process.once("SIGTERM", () => void stop())
  process.once("disconnect", () => void stop())
  return 0
}

#!/usr/bin/env node
import path from "node:path"
import { startHostDaemon, HOST_VERSION } from "./daemon.js"

interface Arguments {
  project?: string
  token?: string
  port: number
  discovery?: string
  debug: boolean
  version: string
}

function parse(argv: readonly string[]): Arguments {
  const parsed: Arguments = { port: 0, debug: false, version: HOST_VERSION }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!
    const value = (): string | undefined => argv[index + 1]
    if (argument === "--project") {
      parsed.project = value()
      index += 1
    } else if (argument.startsWith("--project=")) {
      parsed.project = argument.slice("--project=".length)
    } else if (argument === "--token") {
      parsed.token = value()
      index += 1
    } else if (argument.startsWith("--token=")) {
      parsed.token = argument.slice("--token=".length)
    } else if (argument === "--port") {
      const next = Number(value())
      parsed.port = Number.isSafeInteger(next) && next >= 0 ? next : 0
      index += 1
    } else if (argument === "--discovery") {
      parsed.discovery = value()
      index += 1
    } else if (argument === "--debug") {
      parsed.debug = true
    } else if (argument === "--version") {
      parsed.version = value() ?? HOST_VERSION
      index += 1
    }
  }
  return parsed
}

const CREDENTIAL_SHAPE = /(key|token|secret|password|passwd|credential|auth|cookie|session)/i

/** The daemon inherits Claude Code's environment; drop anything credential-shaped. */
export function scrubEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (CREDENTIAL_SHAPE.test(key)) delete env[key]
  }
}

export async function runDaemonCli(argv: readonly string[]): Promise<number> {
  const args = parse(argv)
  if (!args.project) {
    console.error("openfactories host: --project is required")
    return 2
  }
  if (!args.token) {
    console.error("openfactories host: --token is required")
    return 2
  }
  scrubEnvironment()
  const root = path.resolve(args.project)
  const daemon = await startHostDaemon({
    root,
    token: args.token,
    port: args.port,
    discoveryPath: args.discovery,
    debug: args.debug,
    version: args.version,
  })

  // One line on stdout is the readiness contract with the mod. Keep it first
  // and keep diagnostics on stderr, where they cannot corrupt the handshake.
  console.log(
    `OPENFACTORIES_DAEMON ${JSON.stringify({
      port: daemon.port,
      pid: process.pid,
      project: daemon.projectRoot,
      version: args.version,
    })}`,
  )

  const stop = async (): Promise<void> => {
    await daemon.close().catch(() => undefined)
    process.exitCode = 0
  }
  process.once("SIGINT", () => void stop())
  process.once("SIGTERM", () => void stop())
  process.once("disconnect", () => void stop())
  return 0
}

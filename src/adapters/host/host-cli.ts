#!/usr/bin/env node
import { promises as fs } from "node:fs"
import path from "node:path"

interface Arguments {
  command?: string
  project?: string
  discovery?: string
}

interface Discovery {
  port: number
  token: string
}

function parse(argv: readonly string[]): Arguments {
  const parsed: Arguments = {}
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!
    if (argument === "--project") {
      parsed.project = argv[index + 1]
      index += 1
    } else if (argument.startsWith("--project=")) {
      parsed.project = argument.slice("--project=".length)
    } else if (argument === "--discovery") {
      parsed.discovery = argv[index + 1]
      index += 1
    } else if (argument.startsWith("--discovery=")) {
      parsed.discovery = argument.slice("--discovery=".length)
    } else if (!argument.startsWith("-") && !parsed.command) {
      parsed.command = argument
    }
  }
  return parsed
}

async function readStdinJson(): Promise<Record<string, unknown>> {
  if (process.stdin.isTTY) return {}
  const chunks: Buffer[] = []
  try {
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      if (Buffer.concat(chunks).length > 1024 * 1024) break
    }
  } catch {
    return {}
  }
  const text = Buffer.concat(chunks).toString("utf8").trim()
  if (!text) return {}
  try {
    const value = JSON.parse(text) as unknown
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

async function readDiscovery(file: string): Promise<Discovery | undefined> {
  try {
    const text = await fs.readFile(file, "utf8")
    const value = JSON.parse(text) as { port?: unknown; token?: unknown }
    if (typeof value.port !== "number" || typeof value.token !== "string") return undefined
    return { port: value.port, token: value.token }
  } catch {
    return undefined
  }
}

/**
 * One-shot client for classic settings hooks, which run as a short-lived
 * process and cannot reach the mod's in-memory daemon reference.
 *
 * Every failure exits 0: a missing daemon must not block the user's turn.
 */
export async function runHostCli(argv: readonly string[]): Promise<number> {
  const args = parse(argv)
  const command = args.command
  if (command !== "compaction" && command !== "session-end") {
    console.error(
      "Usage: openfactories-host <compaction|session-end> [--project <dir>] [--discovery <file>]",
    )
    return 2
  }

  const input = await readStdinJson()
  const project = path.resolve(
    args.project ?? process.env.CLAUDE_PROJECT_DIR ?? stringField(input, "cwd") ?? process.cwd(),
  )
  const discoveryPath =
    args.discovery ?? path.join(project, ".claude", "openfactories", "daemon.json")
  const discovery = await readDiscovery(discoveryPath)
  if (!discovery) return 0

  const sessionID = stringField(input, "session_id") ?? stringField(input, "sessionID") ?? "classic"
  const route = command === "compaction" ? "/compaction" : "/session-end"
  try {
    const response = await fetch(`http://127.0.0.1:${discovery.port}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${discovery.token}`,
      },
      body: JSON.stringify({ sessionID, projectDirectory: project }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok) return 0
    return 0
  } catch {
    return 0
  }
}

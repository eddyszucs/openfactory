#!/usr/bin/env node
import path from "node:path"
import { scrubEnvironment, startCodexDaemon, type CodexDaemon } from "../adapters/codex/daemon.js"
import {
  acquireDaemonLock,
  ensureDaemon,
  releaseDaemonLock,
  resolveDataDirectory,
} from "../adapters/codex/discovery.js"
import {
  createDaemonToolCaller,
  runMcpServer,
  type McpToolCaller,
} from "../adapters/codex/mcp.js"

function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`)
  if (index !== -1 && argv[index + 1] && !argv[index + 1]!.startsWith("--")) return argv[index + 1]
  const inline = argv.find((arg) => arg.startsWith(`--${name}=`))
  return inline ? inline.slice(`--${name}=`.length) : undefined
}

function flag(argv: readonly string[], name: string): boolean {
  return argv.includes(`--${name}`)
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  scrubEnvironment()

  const projectDirectory = path.resolve(option(argv, "project") ?? process.cwd())
  const env = process.env
  const dataDirectory = option(argv, "data") ?? resolveDataDirectory(projectDirectory, env)
  const home = option(argv, "home")
  const skills = flag(argv, "skills") || env.OPENFACTORIES_CODEX_SKILLS === "1"
  const skillsDirectory = option(argv, "skills-dir")
  const debug = flag(argv, "debug") || env.OPENFACTORIES_DEBUG === "1"

  // Prefer an already running daemon so two Codex sessions share one core.
  const lock = await acquireDaemonLock(dataDirectory)
  let daemon: CodexDaemon | undefined
  let callTool: McpToolCaller
  try {
    let existing = await ensureDaemon({
      projectDirectory,
      dataDirectory,
      env,
      allowSpawn: false,
      timeoutMs: 0,
    })
    if (!existing.discovery && !lock) {
      // Another MCP server holds the ownership lock; give it time to publish.
      const deadline = Date.now() + 5_000
      while (!existing.discovery && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        existing = await ensureDaemon({
          projectDirectory,
          dataDirectory,
          env,
          allowSpawn: false,
          timeoutMs: 0,
        })
      }
    }

    if (existing.discovery) {
      callTool = createDaemonToolCaller({ projectDirectory, cwd: projectDirectory, env })
    } else {
      try {
        // This process is long-lived, so it can own the core and write the
        // discovery file the short-lived hooks use. On Windows this avoids a
        // daemon child that Codex's hook runner would wait on.
        daemon = await startCodexDaemon({
          projectDirectory,
          dataDirectory,
          home,
          skills,
          skillsDirectory,
          debug,
        })
        const owned = daemon
        callTool = (name, args, meta) =>
          owned.adapter.handleTool(name, args, { meta, cwd: projectDirectory })
      } catch (error) {
        if (debug) {
          process.stderr.write(
            `[openfactories:codex] could not own the daemon; attaching instead: ${String(error)}\n`,
          )
        }
        callTool = createDaemonToolCaller({ projectDirectory, cwd: projectDirectory, env })
      }
    }
  } finally {
    if (lock) await releaseDaemonLock(dataDirectory)
  }

  try {
    await runMcpServer({
      input: process.stdin,
      output: process.stdout,
      callTool,
      onError: (error) => {
        if (debug) process.stderr.write(`[openfactories:codex] mcp error: ${String(error)}\n`)
      },
    })
  } finally {
    if (daemon) await daemon.close()
  }
  return 0
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stderr.write(`[openfactories:codex] mcp server failed: ${String(error)}\n`)
    process.exitCode = 1
  })

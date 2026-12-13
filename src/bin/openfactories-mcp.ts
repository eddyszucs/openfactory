#!/usr/bin/env node
import { createDaemonToolCaller, runMcpServer } from "../adapters/codex/mcp.js"

async function main(): Promise<number> {
  const callTool = createDaemonToolCaller({ projectDirectory: process.cwd() })
  await runMcpServer({
    input: process.stdin,
    output: process.stdout,
    callTool,
    onError: (error) => {
      if (process.env.OPENFACTORIES_DEBUG === "1") {
        process.stderr.write(`[openfactories:codex] mcp error: ${String(error)}\n`)
      }
    },
  })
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

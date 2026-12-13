#!/usr/bin/env node
import { runHookClient } from "../adapters/codex/hook-client.js"

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString("utf8")
}

async function main(): Promise<number> {
  const event = process.argv[2]
  if (!event) {
    process.stderr.write("Usage: openfactories-hook <HookEvent> < hook.json\n")
    process.stdout.write("{}\n")
    return 0
  }
  const input = await readStdin()
  const result = await runHookClient({ event, input })
  process.stdout.write(`${result.stdout}\n`)
  return result.status
}

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch(() => {
    // A hook must never break the host turn.
    process.stdout.write("{}\n")
    process.exitCode = 0
  })

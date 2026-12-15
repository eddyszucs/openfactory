#!/usr/bin/env node
import { runDaemonCli } from "../adapters/host/daemon-main.js"

runDaemonCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    process.stderr.write(`openfactories claude host failed: ${String(error)}\n`)
    process.exitCode = 1
  })

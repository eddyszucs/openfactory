#!/usr/bin/env node
import { runDaemonCli } from "../dist/adapters/host/daemon-main.js"

runDaemonCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(`openfactories host failed: ${String(error)}`)
    process.exitCode = 1
  })

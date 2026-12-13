#!/usr/bin/env node
import { runHostCli } from "../dist/adapters/host/host-cli.js"

runHostCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch(() => {
    // A classic hook is best effort: never block the user's turn.
    process.exitCode = 0
  })

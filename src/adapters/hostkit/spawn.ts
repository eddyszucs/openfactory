import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process"
import { scrubbedEnvironment } from "./env.js"

export interface SpawnNodeOptions {
  /** Arguments passed literally to the Node binary. */
  args: readonly string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  /** Explicit overrides applied after credential scrubbing (for example a daemon token). */
  extraEnv?: Record<string, string>
  detached?: boolean
  stdio?: SpawnOptions["stdio"]
  windowsHide?: boolean
}

/**
 * Re-executes `process.execPath` with literal argv and a credential-scrubbed
 * copy of the parent environment (OF-26). Adapters must use this instead of
 * importing `node:child_process`, so there is one place that knows how to
 * launch a daemon safely.
 */
export function spawnNode(options: SpawnNodeOptions): ChildProcess {
  return spawn(process.execPath, [...options.args], {
    cwd: options.cwd,
    env: { ...scrubbedEnvironment(options.env ?? process.env), ...options.extraEnv },
    detached: options.detached,
    stdio: options.stdio ?? "ignore",
    windowsHide: options.windowsHide ?? true,
  })
}

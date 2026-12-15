import { spawn } from "node:child_process"
import os from "node:os"
import path from "node:path"

/**
 * The only module in core that spawns a process (architecture section 2). It
 * builds the command line by hand for cmd.exe and passes an allowlisted
 * environment, so a subprocess never inherits harness credentials. Adapter
 * daemon re-execs go through `src/adapters/hostkit/spawn.ts`. OF-26 guarantees
 * factory content is never executed by the plugin and subprocesses get an
 * allowlisted environment (A-8).
 */

const ALLOWLIST = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "SYSTEMROOT",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "PWD",
  "APPDATA",
  "LOCALAPPDATA",
])

const CREDENTIAL_SHAPE = /(key|token|secret|password|passwd|credential|auth|cookie|session)/i

export function safeEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const output: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (!ALLOWLIST.has(key.toUpperCase())) continue
    if (CREDENTIAL_SHAPE.test(key)) continue
    output[key] = value
  }
  return output
}

export interface CommandLine {
  file: string
  args: string[]
  windowsVerbatimArguments: boolean
}

/**
 * Builds a shell command line for `command`.
 *
 * SECURITY: `command` is passed to cmd.exe or /bin/sh and is NOT injection-safe.
 * Never pass untrusted or factory-supplied input here; use `runCommand` only
 * for trusted constant commands and `runCommandArgs` for dynamic arguments.
 */
export function buildCommandLine(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): CommandLine {
  if (platform === "win32") {
    const file = env.COMSPEC || env.ComSpec || "cmd.exe"
    return {
      file,
      // cmd /s /c keeps the whole command together, including paths with spaces.
      args: ["/d", "/s", "/c", `"${command}"`],
      windowsVerbatimArguments: true,
    }
  }
  return {
    file: "/bin/sh",
    args: ["-c", command],
    windowsVerbatimArguments: false,
  }
}

export interface RunCommandOptions {
  cwd?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

export interface CommandResult {
  exit: number
  stdout: string
  stderr: string
  output: string
  timedOut: boolean
}

function killProcessTree(child: ReturnType<typeof spawn>, platform: NodeJS.Platform): void {
  if (platform === "win32" && child.pid !== undefined) {
    // cmd.exe does not terminate its grandchildren on child.kill(), so kill the tree explicitly.
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      env: safeEnvironment(),
      stdio: "ignore",
      windowsHide: true,
    })
    killer.on("error", () => {
      try {
        child.kill()
      } catch {
        // The timeout result is already settled; a failed kill is not fatal.
      }
    })
    killer.unref()
    return
  }
  child.kill()
}

/**
 * Runs a trusted constant shell command string through cmd.exe or /bin/sh.
 *
 * SECURITY: the command string is NOT injection-safe and must never contain
 * untrusted input (including factory content). Use `runCommandArgs` to pass
 * dynamic arguments as literal argv entries without a shell.
 */
export function runCommand(
  command: string,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const platform = options.platform ?? process.platform
  const line = buildCommandLine(command, platform, options.env ?? process.env)
  return runSpawn(line.file, line.args, options, platform, line.windowsVerbatimArguments)
}

/**
 * Runs `file` directly with literal `args` and no shell (`shell: false`).
 * Arguments may contain spaces, quotes or shell metacharacters safely.
 */
export function runCommandArgs(
  file: string,
  args: readonly string[],
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const platform = options.platform ?? process.platform
  return runSpawn(file, args, options, platform, false)
}

function runSpawn(
  file: string,
  args: readonly string[],
  options: RunCommandOptions,
  platform: NodeJS.Platform,
  windowsVerbatimArguments: boolean,
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 15_000
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    let timedOut = false
    const child = spawn(file, [...args], {
      cwd: options.cwd || os.homedir(),
      env: safeEnvironment(options.env ?? process.env),
      shell: false,
      windowsVerbatimArguments,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      timedOut = true
      clearTimeout(timer)
      killProcessTree(child, platform)
      resolve({
        exit: 124,
        stdout,
        stderr,
        output: `${stdout}${stderr}`,
        timedOut: true,
      })
    }, timeoutMs)
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
      if (stdout.length > 200_000) stdout = stdout.slice(0, 200_000)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
      if (stderr.length > 200_000) stderr = stderr.slice(0, 200_000)
    })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exit: 127,
        stdout,
        stderr: `${stderr}${error.message}`,
        output: `${stdout}${stderr}${error.message}`,
        timedOut,
      })
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exit: code ?? (timedOut ? 124 : 1),
        stdout,
        stderr,
        output: `${stdout}${stderr}`,
        timedOut,
      })
    })
  })
}

export interface GitStatus {
  dirty: boolean
  branch: string
}

export async function gitStatus(cwd: string): Promise<GitStatus | undefined> {
  try {
    const result = await runCommand("git status --porcelain=v1 --branch", { cwd, timeoutMs: 5_000 })
    if (result.exit !== 0) return undefined
    let branch = ""
    let dirty = false
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.startsWith("## ")) {
        const header = line.slice(3)
        const name = header.split("...")[0] ?? header
        branch = name.replace(/^No commits yet on /, "").trim()
        continue
      }
      if (line.trim() !== "") dirty = true
    }
    if (!branch) {
      const name = await runCommand("git rev-parse --abbrev-ref HEAD", { cwd, timeoutMs: 5_000 })
      if (name.exit === 0) branch = name.stdout.trim()
    }
    return { dirty, branch }
  } catch {
    return undefined
  }
}

/**
 * Quotes a single value for cmd.exe (win32) or POSIX sh. Exported for
 * compatibility; prefer `runCommandArgs` over assembling quoted shell strings.
 */
export function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `"${value.replaceAll('"', '""')}"`
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export { path }

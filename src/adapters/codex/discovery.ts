import type { ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { canonicalKey } from "../../core/paths.js"
import { PACKAGE_VERSION } from "../../version.js"
import { spawnNode } from "../hostkit/spawn.js"

export const VERSION = PACKAGE_VERSION

export interface Discovery {
  port: number
  token: string
  pid: number
  project: string
  dataDirectory: string
  startedAt: number
  version: string
}

export interface JsonResponse {
  status: number
  body: unknown
  text: string
}

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(os.homedir(), ".codex")
}

/**
 * The discovery file, ledger and trust store live outside the workspace so a
 * checkout wipe does not delete the ledger. A project hash keeps two checkouts
 * of the same project apart even when Codex shares one plugin data directory.
 */
export function resolveDataDirectory(
  projectDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.OPENFACTORIES_DATA_DIR) return path.resolve(env.OPENFACTORIES_DATA_DIR)
  if (env.OPENFACTORIES_CODEX_STATE === "project" || env.OPENFACTORIES_STATE === "project") {
    return path.join(path.resolve(projectDirectory), ".codex", "openfactories")
  }
  const project = projectHash(projectDirectory)
  if (env.OPENFACTORIES_CODEX_HOME) {
    return path.join(path.resolve(env.OPENFACTORIES_CODEX_HOME), "openfactories", project)
  }
  if (env.PLUGIN_DATA) {
    return path.join(path.resolve(env.PLUGIN_DATA), "openfactories", project)
  }
  return path.join(codexHome(env), "openfactories", project)
}

export function projectHash(projectDirectory: string): string {
  return createHash("sha256")
    .update(canonicalKey(projectDirectory), "utf8")
    .digest("hex")
    .slice(0, 16)
}

export function discoveryPath(dataDirectory: string): string {
  return path.join(dataDirectory, "daemon.json")
}

export function lockPath(dataDirectory: string): string {
  return path.join(dataDirectory, "daemon.lock")
}

export function daemonScriptPath(): string {
  return fileURLToPath(new URL("../../bin/openfactories-host.js", import.meta.url))
}

export function baseUrl(discovery: Pick<Discovery, "port">): string {
  return `http://127.0.0.1:${discovery.port}`
}

export function isDiscovery(
  value: unknown,
  onWarning?: (message: string) => void,
): value is Discovery {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  if (
    typeof record.port !== "number" ||
    !Number.isInteger(record.port) ||
    record.port <= 0 ||
    typeof record.token !== "string" ||
    record.token.length === 0 ||
    typeof record.project !== "string" ||
    typeof record.startedAt !== "number"
  ) {
    return false
  }
  if (record.version !== VERSION) {
    const found =
      typeof record.version === "string"
        ? record.version
        : record.version === undefined
          ? "missing"
          : String(record.version)
    onWarning?.(
      `daemon discovery version mismatch: found ${found}, expected ${VERSION}; connecting anyway`,
    )
  }
  return true
}

export async function readDiscovery(
  dataDirectory: string,
  onWarning?: (message: string) => void,
): Promise<Discovery | undefined> {
  try {
    const text = await fs.readFile(discoveryPath(dataDirectory), "utf8")
    const value: unknown = JSON.parse(text)
    if (!isDiscovery(value, onWarning)) return undefined
    return {
      ...value,
      dataDirectory: typeof value.dataDirectory === "string" ? value.dataDirectory : dataDirectory,
    }
  } catch {
    return undefined
  }
}

export async function writeDiscovery(discovery: Discovery): Promise<void> {
  const directory = discovery.dataDirectory
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const target = discoveryPath(directory)
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(temporary, JSON.stringify(discovery, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  })
  await fs.rename(temporary, target)
}

/** Remove the file only when it still belongs to this daemon. */
export async function removeDiscovery(dataDirectory: string, token?: string): Promise<void> {
  try {
    if (token) {
      const current = await readDiscovery(dataDirectory)
      if (current && current.token !== token) return
    }
    await fs.unlink(discoveryPath(dataDirectory))
  } catch {
    // Already gone.
  }
}

export function requestJson(
  url: string,
  options: { method?: string; token?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<JsonResponse> {
  const method = options.method ?? "GET"
  const timeoutMs = options.timeoutMs ?? 5_000
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
  return new Promise((resolve, reject) => {
    let settled = false
    let deadline: NodeJS.Timeout | undefined
    const clearDeadline = () => {
      if (deadline !== undefined) {
        clearTimeout(deadline)
        deadline = undefined
      }
    }
    const finish = (result: JsonResponse) => {
      if (settled) return
      settled = true
      clearDeadline()
      resolve(result)
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      clearDeadline()
      reject(error)
    }
    const request = http.request(
      url,
      {
        method,
        headers: {
          ...(payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
              }),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        },
      },
      (response) => {
        let text = ""
        response.setEncoding("utf8")
        response.on("data", (chunk: string) => {
          text += chunk
          if (text.length > 4 * 1024 * 1024) request.destroy(new Error("response too large"))
        })
        response.on("end", () => {
          let body: unknown
          try {
            body = text === "" ? undefined : JSON.parse(text)
          } catch {
            body = undefined
          }
          finish({ status: response.statusCode ?? 0, body, text })
        })
      },
    )
    deadline = setTimeout(() => {
      fail(new Error("request timed out"))
      request.destroy(new Error("request timed out"))
    }, timeoutMs)
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error("request timed out"))
    })
    request.on("error", fail)
    if (payload !== undefined) request.write(payload)
    request.end()
  })
}

export async function isHealthy(discovery: Discovery, timeoutMs = 500): Promise<boolean> {
  try {
    const response = await requestJson(`${baseUrl(discovery)}/health`, {
      token: discovery.token,
      timeoutMs,
    })
    return response.status === 200
  } catch {
    return false
  }
}

export interface EnsureDaemonOptions {
  projectDirectory: string
  dataDirectory: string
  env?: NodeJS.ProcessEnv
  /** SessionEnd and Interrupt must never spawn a daemon. */
  allowSpawn?: boolean
  timeoutMs?: number
  /** Test seam. Returns a child process, or undefined when spawning failed. */
  spawnDaemon?: (context: {
    projectDirectory: string
    dataDirectory: string
    env: NodeJS.ProcessEnv
  }) => ChildProcess | undefined
}

export interface EnsureDaemonResult {
  discovery?: Discovery
  spawned: boolean
}

function defaultSpawn(context: {
  projectDirectory: string
  dataDirectory: string
  env: NodeJS.ProcessEnv
}): ChildProcess | undefined {
  // Codex's Windows hook runner waits for the hook's process tree. A
  // detached daemon child can keep that hook from completing, so the MCP
  // server (already long-lived) owns the daemon there. Set the escape hatch
  // only for a Codex build that has fixed the hook job object.
  if (process.platform === "win32" && context.env.OPENFACTORIES_ALLOW_WINDOWS_HOOK_SPAWN !== "1") {
    return undefined
  }
  const script = daemonScriptPath()
  try {
    const child = spawnNode({
      args: [script, "--project", context.projectDirectory, "--data", context.dataDirectory],
      cwd: context.projectDirectory,
      detached: true,
      stdio: "ignore",
      env: context.env,
      windowsHide: true,
    })
    child.unref()
    return child
  } catch {
    return undefined
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** True when another hook is already starting a daemon. */
async function lockIsFresh(dataDirectory: string): Promise<boolean> {
  try {
    const stat = await fs.stat(lockPath(dataDirectory))
    return Date.now() - stat.mtimeMs < 15_000
  } catch {
    return false
  }
}

async function takeLock(dataDirectory: string): Promise<boolean> {
  await fs.mkdir(dataDirectory, { recursive: true })
  try {
    await fs.writeFile(lockPath(dataDirectory), String(process.pid), { flag: "wx", mode: 0o600 })
    return true
  } catch {
    return false
  }
}

async function releaseLock(dataDirectory: string): Promise<void> {
  await fs.unlink(lockPath(dataDirectory)).catch(() => undefined)
}

/** Cross-process ownership guard for the in-process MCP daemon. */
export async function acquireDaemonLock(dataDirectory: string): Promise<boolean> {
  if (await lockIsFresh(dataDirectory)) return false
  if (await takeLock(dataDirectory)) return true
  // takeLock failed because a lock file exists. If it is stale (its owner was
  // killed without releasing it), remove it and retry once.
  if (await lockIsFresh(dataDirectory)) return false
  await releaseLock(dataDirectory)
  return takeLock(dataDirectory)
}

export async function releaseDaemonLock(dataDirectory: string): Promise<void> {
  await releaseLock(dataDirectory)
}

/**
 * Reuse a live daemon or start one. A health check is the only truth: a stale
 * discovery file from a crashed process is replaced.
 */
export async function ensureDaemon(options: EnsureDaemonOptions): Promise<EnsureDaemonResult> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 8_000
  const project = canonicalKey(options.projectDirectory)

  const existing = await readDiscovery(options.dataDirectory)
  if (existing && canonicalKey(existing.project) === project && (await isHealthy(existing, 400))) {
    return { discovery: existing, spawned: false }
  }

  if (options.allowSpawn === false) return { discovery: undefined, spawned: false }

  const ownsLock = await acquireDaemonLock(options.dataDirectory)

  if (!ownsLock) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = await readDiscovery(options.dataDirectory)
      if (found && canonicalKey(found.project) === project && (await isHealthy(found, 400))) {
        return { discovery: found, spawned: false }
      }
      if (!(await lockIsFresh(options.dataDirectory))) break
      await sleep(100)
    }
  } else {
    try {
      const spawnFn = options.spawnDaemon ?? defaultSpawn
      const child = spawnFn({
        projectDirectory: options.projectDirectory,
        dataDirectory: options.dataDirectory,
        env,
      })
      if (child) {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          const found = await readDiscovery(options.dataDirectory)
          if (found && canonicalKey(found.project) === project && (await isHealthy(found, 300))) {
            return { discovery: found, spawned: true }
          }
          await sleep(100)
        }
      }
    } finally {
      await releaseLock(options.dataDirectory)
    }
  }

  const found = await readDiscovery(options.dataDirectory)
  if (found && canonicalKey(found.project) === project && (await isHealthy(found, 500))) {
    return { discovery: found, spawned: true }
  }
  return { discovery: undefined, spawned: false }
}

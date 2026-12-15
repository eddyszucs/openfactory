import type { ChildProcess } from "node:child_process"
import path from "node:path"
import { type Discovery, ensureDaemon, requestJson, resolveDataDirectory } from "./discovery.js"

export interface HookClientOptions {
  event: string
  input?: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  allowSpawn?: boolean
  timeoutMs?: number
  spawnDaemon?: (context: {
    projectDirectory: string
    dataDirectory: string
    env: NodeJS.ProcessEnv
  }) => ChildProcess | undefined
}

export interface HookClientResult {
  status: number
  stdout: string
  stderr?: string
}

const NO_SPAWN_EVENTS = new Set(["sessionend", "interrupt"])

function eventKey(event: string): string {
  return event.replace(/[^a-zA-Z0-9]/g, "").toLowerCase()
}

function parsePayload(input: string | undefined): Record<string, unknown> {
  if (!input || input.trim() === "") return {}
  try {
    const value: unknown = JSON.parse(input)
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function debugEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OPENFACTORIES_DEBUG === "1"
}

async function postHook(
  discovery: Discovery,
  event: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const response = await requestJson(
    `http://127.0.0.1:${discovery.port}/hook/${encodeURIComponent(event)}`,
    { method: "POST", token: discovery.token, body: payload, timeoutMs },
  )
  if (response.status !== 200) return {}
  return response.body && typeof response.body === "object" && !Array.isArray(response.body)
    ? (response.body as Record<string, unknown>)
    : {}
}

/**
 * One-shot hook client. It reads one hook payload, posts it to the project
 * daemon and prints the hook output. Failures degrade to `{}` so a missing
 * daemon never blocks the host (OF-30).
 */
export async function runHookClient(options: HookClientOptions): Promise<HookClientResult> {
  const env = options.env ?? process.env
  const payload = parsePayload(options.input)
  const key = eventKey(options.event)
  const noSpawn = NO_SPAWN_EVENTS.has(key)
  const projectDirectory = path.resolve(
    typeof payload.cwd === "string" && payload.cwd.trim() !== ""
      ? payload.cwd
      : (options.cwd ?? process.cwd()),
  )
  const dataDirectory = resolveDataDirectory(projectDirectory, env)
  const timeoutMs = options.timeoutMs ?? (noSpawn ? 2_000 : 20_000)

  try {
    const { discovery } = await ensureDaemon({
      projectDirectory,
      dataDirectory,
      env,
      allowSpawn: options.allowSpawn === false ? false : !noSpawn,
      timeoutMs: noSpawn ? 500 : 8_000,
      spawnDaemon: options.spawnDaemon,
    })
    if (!discovery) {
      if (debugEnabled(env))
        process.stderr.write("[openfactories:codex] no daemon; hook output is empty\n")
      return { status: 0, stdout: "{}" }
    }
    const output = await postHook(discovery, options.event, payload, timeoutMs)
    return { status: 0, stdout: JSON.stringify(output) }
  } catch (error) {
    if (debugEnabled(env)) {
      process.stderr.write(`[openfactories:codex] hook client failed: ${String(error)}\n`)
    }
    return { status: 0, stdout: "{}" }
  }
}

export { postHook }

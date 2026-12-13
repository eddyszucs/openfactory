import { randomBytes, timingSafeEqual } from "node:crypto"
import { realpathSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Openfactories } from "../../core/openfactories.js"
import { gitStatus } from "../../core/shell/shell.js"
import type { CoreHost, Observed } from "../../core/types.js"
import { CodexAdapter } from "./adapter.js"
import {
  isHealthy,
  readDiscovery,
  removeDiscovery,
  resolveDataDirectory,
  VERSION,
  writeDiscovery,
  type Discovery,
} from "./discovery.js"
import { FileStorage } from "./storage.js"
import {
  createCodexState,
  isChildWindowOpen,
  rememberText,
  sessionFor,
  type CodexState,
} from "./state.js"

export interface CodexDaemonOptions {
  projectDirectory: string
  dataDirectory?: string
  home?: string
  builtinFactoriesDir?: string
  idleTimeoutMs?: number
  debug?: boolean
  token?: string
  host?: string
  port?: number
  maxBlockTokens?: number
  maxReminders?: number
  logger?: (level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown) => void
  onIdleShutdown?: () => void
}

export interface CodexDaemon {
  discovery: Discovery
  core: Openfactories
  adapter: CodexAdapter
  storage: FileStorage
  state: CodexState
  close(): Promise<void>
}

const MAX_BODY = 1024 * 1024

function builtinFactoriesDir(): string {
  return fileURLToPath(new URL("../../../factories/", import.meta.url))
}

function canonicalProject(directory: string): string {
  try {
    return realpathSync(directory)
  } catch {
    return path.resolve(directory)
  }
}

function randomToken(): string {
  return randomBytes(32).toString("hex")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function readBody(request: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error("request body exceeds 1 MiB"))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8")
      if (text.trim() === "") {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    request.on("error", reject)
  })
}

function send(response: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(text)),
    "cache-control": "no-store",
  })
  response.end(text)
}

function authorized(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false
  const given = Buffer.from(header.slice("Bearer ".length), "utf8")
  const expected = Buffer.from(token, "utf8")
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * The daemon owns the core. Hooks and the MCP server are thin clients, so
 * evidence, the trace and the OF-12 fingerprint survive across short-lived
 * Codex processes.
 */
export async function startCodexDaemon(options: CodexDaemonOptions): Promise<CodexDaemon> {
  const projectDirectory = path.resolve(options.projectDirectory)
  const project = canonicalProject(projectDirectory)
  const dataDirectory = options.dataDirectory
    ? path.resolve(options.dataDirectory)
    : resolveDataDirectory(project)
  const debug = options.debug ?? process.env.OPENFACTORIES_DEBUG === "1"
  const state = createCodexState()
  const startedAt = Date.now()
  const token = options.token ?? randomToken()

  const log = (level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown): void => {
    if (level === "debug" && !debug) return
    if (options.logger) {
      options.logger(level, message, fields)
      return
    }
    const suffix = fields === undefined ? "" : ` ${JSON.stringify(fields)}`
    process.stderr.write(`[openfactories:codex] ${message}${suffix}\n`)
  }

  const storage = new FileStorage(dataDirectory, (message, fields) => log("warn", message, fields))
  const host: CoreHost = {
    project: { canonical: project, directory: projectDirectory },
    home: options.home ?? os.homedir(),
    builtinFactoriesDir: options.builtinFactoriesDir ?? builtinFactoriesDir(),
    now: () => Date.now(),
    log,
    storage,
    vcsStatus: async () => {
      const status = await gitStatus(project)
      return status ? { dirty: status.dirty, branch: status.branch } : undefined
    },
    isChildSession: async (sessionID) => isChildWindowOpen(state, sessionID),
    parentSessionID: async (sessionID) => sessionID,
    hasPendingInput: async (sessionID) => {
      const session = state.sessions.get(sessionID)
      return Boolean(session?.pendingInputUntil && Date.now() <= session.pendingInputUntil)
    },
    submitPrompt: async (sessionID, text) => {
      const session = sessionFor(state, sessionID, projectDirectory, Date.now())
      rememberText(session.queuedPrompts, text)
      rememberText(session.expectedPrompts, text)
    },
    info: async (sessionID, text) => {
      const session = sessionFor(state, sessionID, projectDirectory, Date.now())
      rememberText(session.pendingInfo, text, 10)
    },
    registryChanged: async () => undefined,
    debug,
  }

  const core = new Openfactories(host, {
    debug,
    maxBlockTokens: options.maxBlockTokens,
    maxReminders: options.maxReminders,
  })
  const adapter = new CodexAdapter(core, state)
  await core.initialize()

  let lastActivity = Date.now()
  let closing = false
  const idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60_000

  const server = http.createServer((request, response) => {
    void (async () => {
      lastActivity = Date.now()
      if (!authorized(request.headers.authorization, token)) {
        send(response, 401, { ok: false, error: "unauthorized" })
        return
      }
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      const segments = url.pathname.split("/").filter(Boolean)

      if (request.method === "GET" && segments[0] === "health" && segments.length === 1) {
        send(response, 200, {
          ok: true,
          pid: process.pid,
          version: VERSION,
          project,
          sessions: state.sessions.size,
          startedAt,
        })
        return
      }

      if (request.method === "POST" && segments[0] === "hook" && segments.length === 2) {
        let payload: unknown = {}
        try {
          payload = await readBody(request)
        } catch (error) {
          log("warn", "cannot read hook body", { error: String(error) })
        }
        let output: unknown = {}
        try {
          output = await adapter.handleHook(decodeURIComponent(segments[1]!), payload)
        } catch (error) {
          // A broken hook must never stop the turn. The MCP tools still work.
          log("error", "hook handling failed; returning an empty hook output", {
            event: segments[1],
            error: String(error),
          })
        }
        send(response, 200, output)
        return
      }

      if (request.method === "POST" && segments[0] === "mcp" && segments.length === 2) {
        const body = await readBody(request)
        const record = isRecord(body) ? body : {}
        const hasEnvelope = isRecord(record.arguments) || "session" in record || "meta" in record
        const tool = decodeURIComponent(segments[1]!)
        try {
          const result = await adapter.handleTool(tool, hasEnvelope ? record.arguments : body, {
            session: typeof record.session === "string" ? record.session : undefined,
            meta: record.meta,
            cwd: typeof record.cwd === "string" ? record.cwd : undefined,
          })
          send(response, 200, result)
        } catch (error) {
          send(response, 500, { content: `openfactories tool failed: ${String(error)}`, isError: true })
        }
        return
      }

      if (request.method === "POST" && segments[0] === "event" && segments.length === 1) {
        const body = await readBody(request)
        if (!isRecord(body) || typeof body.kind !== "string" || typeof body.sessionID !== "string") {
          send(response, 400, { ok: false, error: "expected an Observed value" })
          return
        }
        await core.handle(body as unknown as Observed)
        send(response, 200, { ok: true })
        return
      }

      if (request.method === "POST" && segments[0] === "inject" && segments.length === 1) {
        const body = await readBody(request)
        const sessionID = isRecord(body) && typeof body.sessionID === "string" ? body.sessionID : undefined
        if (!sessionID) {
          send(response, 400, { ok: false, error: "sessionID is required" })
          return
        }
        const injection = await core.contextInjection(sessionID)
        send(response, 200, { ok: true, injection })
        return
      }

      if (request.method === "POST" && segments[0] === "command" && segments.length === 1) {
        const body = await readBody(request)
        const record = isRecord(body) ? body : {}
        const sessionID = typeof record.sessionID === "string" ? record.sessionID : undefined
        if (!sessionID) {
          send(response, 400, { ok: false, error: "sessionID is required" })
          return
        }
        const result = await core.command(typeof record.args === "string" ? record.args : "", sessionID)
        send(response, 200, { ok: true, result })
        return
      }

      if (request.method === "POST" && segments[0] === "turn-end" && segments.length === 1) {
        const body = await readBody(request)
        const sessionID = isRecord(body) && typeof body.sessionID === "string" ? body.sessionID : undefined
        if (!sessionID) {
          send(response, 400, { ok: false, error: "sessionID is required" })
          return
        }
        await core.turnEnd(sessionID)
        send(response, 200, { ok: true })
        return
      }

      if (request.method === "POST" && segments[0] === "compaction" && segments.length === 1) {
        const body = await readBody(request)
        const sessionID = isRecord(body) && typeof body.sessionID === "string" ? body.sessionID : undefined
        if (!sessionID) {
          send(response, 400, { ok: false, error: "sessionID is required" })
          return
        }
        await core.compaction(sessionID)
        send(response, 200, { ok: true })
        return
      }

      if (request.method === "POST" && segments[0] === "pending-input" && segments.length === 1) {
        const body = await readBody(request)
        const record = isRecord(body) ? body : {}
        const sessionID = typeof record.sessionID === "string" ? record.sessionID : undefined
        if (!sessionID) {
          send(response, 400, { ok: false, error: "sessionID is required" })
          return
        }
        const session = sessionFor(state, sessionID, projectDirectory, Date.now())
        session.pendingInputUntil = record.pending === false ? undefined : Date.now() + 120_000
        send(response, 200, { ok: true })
        return
      }

      if (request.method === "POST" && segments[0] === "forget" && segments.length === 1) {
        const body = await readBody(request)
        const sessionID = isRecord(body) && typeof body.sessionID === "string" ? body.sessionID : undefined
        if (!sessionID) {
          send(response, 400, { ok: false, error: "sessionID is required" })
          return
        }
        await core.forgetSession(sessionID)
        state.sessions.delete(sessionID)
        send(response, 200, { ok: true })
        return
      }

      if (request.method === "POST" && segments[0] === "shutdown" && segments.length === 1) {
        send(response, 200, { ok: true })
        void shutdown()
        return
      }

      send(response, 404, { ok: false, error: "not found" })
    })().catch((error) => {
      log("error", "request failed", { error: String(error) })
      if (!response.headersSent) send(response, 500, { ok: false, error: String(error) })
      else response.end()
    })
  })

  const hostName = options.host ?? "127.0.0.1"
  const port = options.port ?? 0
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, hostName, () => {
      server.off("error", reject)
      resolve()
    })
  })
  const address = server.address()
  const boundPort = typeof address === "object" && address ? address.port : port

  const existing = await readDiscovery(dataDirectory)
  if (existing && existing.pid !== process.pid && (await isHealthy(existing, 400))) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Error(`an Openfactories daemon is already running on port ${existing.port}`)
  }

  const discovery: Discovery = {
    port: boundPort,
    token,
    pid: process.pid,
    project,
    dataDirectory,
    startedAt,
    version: VERSION,
  }
  await writeDiscovery(discovery)

  let idleTimer: ReturnType<typeof setInterval> | undefined
  const shutdown = async (): Promise<void> => {
    if (closing) return
    closing = true
    if (idleTimer) clearInterval(idleTimer)
    await removeDiscovery(dataDirectory, token)
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // A keep-alive socket can delay close indefinitely.
      const timer = setTimeout(resolve, 2_000)
      timer.unref?.()
    })
    options.onIdleShutdown?.()
  }

  idleTimer = setInterval(() => {
    if (closing) return
    if (Date.now() - lastActivity >= idleTimeoutMs) {
      log("info", "idle timeout; shutting the daemon down")
      void shutdown()
    }
  }, Math.max(5_000, Math.min(30_000, Math.floor(idleTimeoutMs / 2))))
  idleTimer.unref?.()

  log("info", "daemon listening", { project, dataDirectory, port: boundPort })

  return {
    discovery,
    core,
    adapter,
    storage,
    state,
    close: shutdown,
  }
}

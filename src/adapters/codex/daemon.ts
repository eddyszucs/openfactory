import { randomBytes, timingSafeEqual } from "node:crypto"
import { promises as fs, realpathSync } from "node:fs"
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
import { syncFactorySkills } from "./skills.js"
import { ensureStateDirectory, FileStorage } from "./storage.js"
import { parseObserved, validateHookPayload } from "./validate.js"
import {
  childParentID,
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
  /** Opt-in generated Codex skills for usable, trusted factories (OF-2). */
  skills?: boolean
  skillsDirectory?: string
  logger?: (level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown) => void
  /** Rotate OPENFACTORIES_LOG_FILE once it would exceed this many bytes. */
  logMaxBytes?: number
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
const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024

const CREDENTIAL_SHAPE = /(key|token|secret|password|passwd|credential|auth|cookie|session)/i
const SAFE_ENV = new Set([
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
  "APPDATA",
  "LOCALAPPDATA",
  "SHELL",
  "LANG",
  "TERM",
  "TZ",
  "PWD",
  "CODEX_HOME",
])
const SAFE_ENV_PREFIX = /^(OPENFACTORIES_|PLUGIN_|CLAUDE_PLUGIN_|NODE_|LC_)/

/**
 * The daemon never needs a model credential. Remove credential-shaped variables
 * from its own environment at startup; child processes still get the core's
 * narrower allowlist from `safeEnvironment`.
 */
export function scrubEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed: string[] = []
  for (const key of Object.keys(env)) {
    if (SAFE_ENV.has(key) || SAFE_ENV_PREFIX.test(key)) continue
    if (!CREDENTIAL_SHAPE.test(key)) continue
    delete env[key]
    removed.push(key)
  }
  return removed
}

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

/** Derive Codex's skills root even when the host does not forward CODEX_HOME. */
function defaultSkillsDirectory(dataDirectory: string): string {
  const explicit = process.env.OPENFACTORIES_CODEX_SKILLS_DIR
  if (explicit) return path.resolve(explicit)
  const codexHome = process.env.CODEX_HOME
  if (codexHome) return path.join(path.resolve(codexHome), "skills")
  const resolved = path.resolve(dataDirectory)
  if (path.basename(path.dirname(resolved)) === "openfactories") {
    return path.join(path.dirname(path.dirname(resolved)), "skills")
  }
  return path.join(os.homedir(), ".codex", "skills")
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
  await ensureStateDirectory(dataDirectory, projectDirectory)

  const logFile = process.env.OPENFACTORIES_LOG_FILE
  const logMaxBytes = options.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES
  const pendingLogLines: string[] = []
  let logQueue: Promise<void> = Promise.resolve()
  let logFlushScheduled = false

  const writeLogBatch = async (lines: string[]): Promise<void> => {
    if (!logFile || lines.length === 0) return
    const batch = lines.join("")
    try {
      const size = await fs
        .stat(logFile)
        .then((info) => info.size)
        .catch(() => 0)
      if (size > 0 && size + Buffer.byteLength(batch, "utf8") > logMaxBytes) {
        const rotated = `${logFile}.1`
        await fs.rm(rotated, { force: true }).catch(() => undefined)
        await fs.rename(logFile, rotated).catch(() => undefined)
      }
    } catch {
      // Rotation is best-effort; logging must never break the daemon.
    }
    try {
      await fs.appendFile(logFile, batch, "utf8")
    } catch {
      // Logging must never break the daemon.
    }
  }

  const scheduleLogFlush = (): void => {
    if (!logFile || logFlushScheduled || pendingLogLines.length === 0) return
    logFlushScheduled = true
    logQueue = logQueue
      .then(async () => {
        logFlushScheduled = false
        const lines = pendingLogLines.splice(0)
        if (lines.length > 0) await writeLogBatch(lines)
      })
      .catch(() => undefined)
  }

  const flushLogs = async (): Promise<void> => {
    while (pendingLogLines.length > 0 || logFlushScheduled) {
      await logQueue
      if (pendingLogLines.length > 0) scheduleLogFlush()
      else if (!logFlushScheduled) break
    }
  }

  const log = (level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown): void => {
    if (level === "debug" && !debug) return
    if (options.logger) {
      options.logger(level, message, fields)
      return
    }
    const suffix = fields === undefined ? "" : ` ${JSON.stringify(fields)}`
    const line = `[openfactories:codex] ${message}${suffix}\n`
    if (logFile) {
      pendingLogLines.push(line)
      scheduleLogFlush()
      return
    }
    process.stderr.write(line)
  }

  const storage = new FileStorage(dataDirectory, (message, fields) => log("warn", message, fields))
  const skillsEnabled = options.skills ?? process.env.OPENFACTORIES_CODEX_SKILLS === "1"
  let coreRef: Openfactories | undefined
  const syncSkills = async (): Promise<void> => {
    if (!skillsEnabled || !coreRef) return
    try {
      await syncFactorySkills(coreRef.factories(), {
        skillsRoot: options.skillsDirectory ?? defaultSkillsDirectory(dataDirectory),
        log,
      })
    } catch (error) {
      log("warn", "cannot synchronize factory skills", { error: String(error) })
    }
  }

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
    isChildSession: async (sessionID) =>
      sessionID.includes("#agent:") || isChildWindowOpen(state, sessionID),
    parentSessionID: async (sessionID) => childParentID(sessionID) ?? sessionID,
    hasPendingInput: async (sessionID) => {
      const now = Date.now()
      const session = state.sessions.get(sessionID)
      if (session?.pendingInputUntil && now <= session.pendingInputUntil) return true
      const parent = childParentID(sessionID)
      const parentSession = parent ? state.sessions.get(parent) : undefined
      return Boolean(parentSession?.pendingInputUntil && now <= parentSession.pendingInputUntil)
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
    registryChanged: async () => {
      await syncSkills()
    },
    debug,
  }

  const core = new Openfactories(host, {
    harnessName: "Codex",
    debug,
    maxBlockTokens: options.maxBlockTokens,
    maxReminders: options.maxReminders,
  })
  coreRef = core
  const adapter = new CodexAdapter(core, state)
  await core.initialize()
  await syncSkills()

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
        const event = decodeURIComponent(segments[1]!)
        const validated = validateHookPayload(event, payload)
        if ("error" in validated) {
          // Hooks fail open: a schema mismatch must not break the user's turn.
          log("warn", "invalid hook payload; returning an empty hook output", {
            event,
            error: validated.error,
          })
          send(response, 200, output)
          return
        }
        try {
          log("info", "hook request", { event, sessionID: validated.payload.session_id })
          output = await adapter.handleHook(event, validated.payload)
          log("info", "hook response", {
            event,
            decision: isRecord(output) ? output.decision : undefined,
            hasContext: isRecord(output) && isRecord(output.hookSpecificOutput),
          })
        } catch (error) {
          // A broken hook must never stop the turn. The MCP tools still work.
          log("error", "hook handling failed; returning an empty hook output", {
            event,
            error: String(error),
          })
        }
        send(response, 200, output)
        return
      }

      if (request.method === "POST" && segments[0] === "mcp" && segments.length === 2) {
        const body = await readBody(request)
        const tool = decodeURIComponent(segments[1]!)
        if (!["factory_step", "factory_show", "factory_brief", "factory_command"].includes(tool)) {
          send(response, 404, { ok: false, error: `unknown openfactories tool: ${tool}` })
          return
        }
        const record = isRecord(body) ? body : {}
        const hasEnvelope = isRecord(record.arguments) || "session" in record || "meta" in record
        const args = hasEnvelope ? record.arguments : body
        if (args !== undefined && !isRecord(args)) {
          send(response, 400, { content: "tool arguments must be an object", isError: true })
          return
        }
        try {
          const result = await adapter.handleTool(tool, args, {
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
        const parsed = parseObserved(body)
        if ("error" in parsed) {
          send(response, 400, { ok: false, error: parsed.error })
          return
        }
        await core.handle(parsed.event)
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
        // Share the MCP tool path so user-only commands pass the same
        // "the user asked for this" gate instead of calling core directly.
        const result = await adapter.handleTool(
          "factory_command",
          { args: typeof record.args === "string" ? record.args : "" },
          { session: sessionID },
        )
        send(response, 200, { ok: !result.isError, result })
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
    await flushLogs()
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

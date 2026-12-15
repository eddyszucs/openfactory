import { createHash, timingSafeEqual } from "node:crypto"
import { promises as fs } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Openfactories } from "../../core/openfactories.js"
import { canonicalKey, isInside } from "../../core/paths.js"
import { gitStatus } from "../../core/shell/shell.js"
import { type CoreHost, FACTORY_TOOLS, type FactoryTool } from "../../core/types.js"
import { PACKAGE_VERSION } from "../../version.js"
import {
  type CommandResponse,
  type HealthResponse,
  type InjectionResponse,
  MAX_BODY_BYTES,
  type ToolResponse,
  type TurnEndResponse,
} from "./protocol.js"
import { syncGeneratedSkills } from "./skills.js"
import { createFileStorage, ensureStateDirectory } from "./storage.js"
import { parseObserved } from "./validate.js"

const STARTED_AT = Date.now()
export const HOST_VERSION = PACKAGE_VERSION

// Only core tools are routed by the Claude host; Codex-local tools such as
// factory_command are deliberately not accepted here.
const FACTORY_TOOL_ROUTES: Record<string, FactoryTool> = Object.fromEntries(
  FACTORY_TOOLS.map((tool) => [`/tool/${tool}`, tool]),
)

type Outbound =
  { kind: "prompt"; text: string; delivery: "steer" | "queue" } | { kind: "info"; text: string }

export interface HostDaemonOptions {
  /** Project root. The canonical path is the trust key. */
  root: string
  token: string
  /** Defaults to 0, an ephemeral port. */
  port?: number
  home?: string
  builtinFactoriesDir?: string
  discoveryPath?: string
  debug?: boolean
  version?: string
  idleMs?: number
  log?: CoreHost["log"]
  logFile?: string
  maxBlockTokens?: number
  maxReminders?: number
  maxTraceEvents?: number
  samplePrompts?: string[]
  generateSkills?: boolean
}

export interface HostDaemon {
  readonly port: number
  readonly url: string
  readonly token: string
  readonly core: Openfactories
  readonly projectRoot: string
  close(): Promise<void>
}

class BodyTooLarge extends Error {}

function defaultLog(debug: boolean, file?: string): CoreHost["log"] {
  return (level, message, fields) => {
    if (level === "debug" && !debug) return
    const suffix = fields === undefined ? "" : ` ${JSON.stringify(fields)}`
    const line = `[openfactories:host] ${message}${suffix}`
    console.error(line)
    if (file) {
      void fs
        .mkdir(path.dirname(file), { recursive: true })
        .then(() =>
          fs.appendFile(
            file,
            `${JSON.stringify({ at: Date.now(), level, message, fields })}\n`,
            "utf8",
          ),
        )
        .catch(() => undefined)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function builtinDir(): string {
  return fileURLToPath(new URL("../../../factories/", import.meta.url))
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false

    const cleanup = (): void => {
      req.off("data", onData)
      req.off("end", onEnd)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      // Stop consuming the socket immediately; the caller responds then destroys it.
      req.pause()
      reject(error)
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > MAX_BODY_BYTES) {
        fail(new BodyTooLarge())
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      cleanup()
      const text = chunks.length === 0 ? "" : Buffer.concat(chunks).toString("utf8")
      if (text.trim() === "") {
        resolve({})
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        reject(new Error("body is not valid JSON"))
        return
      }
      if (!isRecord(parsed)) {
        reject(new Error("body must be a JSON object"))
        return
      }
      resolve(parsed)
    }
    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    req.on("data", onData)
    req.on("end", onEnd)
    req.on("error", onError)
  })
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  value: unknown,
  headers?: Record<string, string>,
): void {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers,
  })
  res.end(body)
}

function authorized(header: string | undefined, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false
  const given = Buffer.from(header.slice("Bearer ".length), "utf8")
  const expected = Buffer.from(token, "utf8")
  return given.length === expected.length && timingSafeEqual(given, expected)
}

function sessionField(body: Record<string, unknown>): string | undefined {
  const value = body.sessionID
  return typeof value === "string" && value.trim() !== "" && value.length <= 512 ? value : undefined
}

function directoryField(body: Record<string, unknown>): string | undefined {
  const value = body.projectDirectory
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

async function writeDiscovery(file: string, value: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 })
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function startHostDaemon(options: HostDaemonOptions): Promise<HostDaemon> {
  const root = path.resolve(options.root)
  const canonical = await fs.realpath(root).catch(() => root)
  const token = options.token
  if (!token) throw new Error("a bearer token is required")
  const debug = options.debug === true
  const log = options.log ?? defaultLog(debug, options.logFile)
  const home = options.home ?? os.homedir()
  const projectHash = createHash("sha256")
    .update(canonicalKey(root), "utf8")
    .digest("hex")
    .slice(0, 16)
  const pointerRoot = path.join(root, ".claude", "openfactories")
  const stateRoot = path.join(home, ".config", "openfactories", "host", projectHash)
  await ensureStateDirectory(pointerRoot)
  await ensureStateDirectory(stateRoot)
  const legacyTrustPath = path.join(pointerRoot, "trust.json")
  if (
    await fs.access(legacyTrustPath).then(
      () => true,
      () => false,
    )
  ) {
    log("warn", "legacy in-repo trust store is ignored; repository factories must be re-approved", {
      path: legacyTrustPath,
      stateRoot,
    })
  }

  const outbox = new Map<string, Outbound[]>()
  const sessions = new Map<string, { directory: string; lastSeen: number }>()
  const pendingInput = new Set<string>()
  let lastActivity = Date.now()
  let closed = false

  const queue = (sessionID: string, item: Outbound): void => {
    const list = outbox.get(sessionID) ?? []
    list.push(item)
    outbox.set(sessionID, list)
  }

  const drain = (sessionID: string): { prompts: string[]; infos: string[] } => {
    const items = outbox.get(sessionID) ?? []
    outbox.delete(sessionID)
    return {
      prompts: items.filter((item) => item.kind === "prompt").map((item) => item.text),
      infos: items.filter((item) => item.kind === "info").map((item) => item.text),
    }
  }

  const host: CoreHost = {
    project: {
      canonical,
      directory: root,
    },
    home,
    builtinFactoriesDir: options.builtinFactoriesDir ?? builtinDir(),
    now: () => Date.now(),
    log: (level, message, fields) => {
      if (level === "debug" && !debug) return
      log(level, message, fields)
    },
    storage: createFileStorage({ root: stateRoot, log }),
    vcsStatus: async () => {
      try {
        return await gitStatus(host.project.directory)
      } catch (error) {
        log("debug", "vcs sample failed", { error: String(error) })
        return undefined
      }
    },
    isChildSession: async (sessionID) => sessionID.includes("#agent:"),
    parentSessionID: async (sessionID) => {
      const index = sessionID.indexOf("#agent:")
      return index === -1 ? undefined : sessionID.slice(0, index)
    },
    hasPendingInput: async (sessionID) => pendingInput.has(sessionID),
    submitPrompt: async (sessionID, text, delivery) => {
      queue(sessionID, { kind: "prompt", text, delivery })
    },
    info: async (sessionID, text) => {
      queue(sessionID, { kind: "info", text })
    },
    registryChanged: async () => undefined,
    debug,
  }

  const core = new Openfactories(host, {
    harnessName: "Claude Code",
    debug,
    ...(typeof options.maxBlockTokens === "number"
      ? { maxBlockTokens: options.maxBlockTokens }
      : {}),
    ...(typeof options.maxReminders === "number" ? { maxReminders: options.maxReminders } : {}),
    ...(typeof options.maxTraceEvents === "number"
      ? { maxTraceEvents: options.maxTraceEvents }
      : {}),
    ...(Array.isArray(options.samplePrompts) ? { samplePrompts: options.samplePrompts } : {}),
  })
  const syncSkills = async (): Promise<void> => {
    if (options.generateSkills !== true) return
    const result = await syncGeneratedSkills(root, core.factories())
    if (result.written.length > 0) log("info", "generated project skills", { ids: result.written })
  }
  host.registryChanged = async () => {
    await syncSkills()
  }
  await core.initialize()
  await syncSkills()

  const discoveryPath = options.discoveryPath ?? path.join(pointerRoot, "daemon.json")
  let port = 0

  const track = (sessionID: string, directory?: string): void => {
    lastActivity = Date.now()
    const existing = sessions.get(sessionID)
    const accepted = directory && isInside(root, directory) ? directory : undefined
    sessions.set(sessionID, {
      directory: accepted ?? existing?.directory ?? host.project.directory,
      lastSeen: Date.now(),
    })
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      lastActivity = Date.now()
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const route = url.pathname

      if (!authorized(req.headers.authorization, token)) {
        sendJson(res, 401, { ok: false, error: "unauthorized" })
        return
      }

      if (req.method === "GET" && route === "/health") {
        const health: HealthResponse = {
          ok: true,
          pid: process.pid,
          version: options.version ?? HOST_VERSION,
          projects: [canonical],
          sessions: sessions.size,
          startedAt: STARTED_AT,
        }
        sendJson(res, 200, health)
        return
      }

      if (req.method !== "POST") {
        sendJson(res, 405, { ok: false, error: "method not allowed" })
        return
      }

      let body: Record<string, unknown>
      try {
        body = await readJson(req)
      } catch (error) {
        if (error instanceof BodyTooLarge) {
          res.once("finish", () => req.destroy())
          sendJson(
            res,
            413,
            { ok: false, error: String((error as Error).message ?? error) },
            { connection: "close" },
          )
          return
        }
        sendJson(res, 400, { ok: false, error: String((error as Error).message ?? error) })
        return
      }

      const directory = directoryField(body)

      try {
        if (route === "/event") {
          const parsed = parseObserved(body)
          if ("error" in parsed) {
            sendJson(res, 400, { ok: false, error: parsed.error })
            return
          }
          track(parsed.event.sessionID, directory)
          await core.handle(parsed.event)
          sendJson(res, 200, { ok: true })
          return
        }

        if (route === "/inject") {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          track(sessionID, directory)
          const injection = await core.contextInjection(sessionID)
          const response: InjectionResponse = { ok: true, injection }
          sendJson(res, 200, response)
          return
        }

        const factoryTool = FACTORY_TOOL_ROUTES[route]
        if (factoryTool) {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          if (sessionID.includes("#agent:")) {
            sendJson(res, 400, {
              ok: false,
              error: "factory tools are not available in a child session",
            })
            return
          }
          track(sessionID, directory)
          const input = isRecord(body.input) ? body.input : {}
          const result =
            factoryTool === "factory_step"
              ? await core.factoryStep(
                  {
                    factory: typeof input.factory === "string" ? input.factory : undefined,
                    step: Number(input.step),
                    status: input.status as "done" | "attested" | "blocked",
                    note: typeof input.note === "string" ? input.note : undefined,
                  },
                  sessionID,
                )
              : factoryTool === "factory_show"
                ? await core.factoryShow(
                    { factory: typeof input.factory === "string" ? input.factory : undefined },
                    sessionID,
                  )
                : await core.factoryBrief(
                    { factory: typeof input.factory === "string" ? input.factory : undefined },
                    sessionID,
                  )
          const response: ToolResponse = {
            ok: true,
            content: result.content,
            ...(result.isError ? { isError: true } : {}),
          }
          sendJson(res, 200, response)
          return
        }

        if (route === "/command") {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          track(sessionID, directory)
          const args = typeof body.args === "string" ? body.args : ""
          const result = await core.command(args, sessionID)
          const drained = drain(sessionID)
          const response: CommandResponse = {
            ok: true,
            result,
            ...(drained.infos.length > 0 ? { infos: drained.infos } : {}),
          }
          sendJson(res, 200, response)
          return
        }

        if (route === "/turn-end") {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          track(sessionID, directory)
          await core.turnEnd(sessionID)
          const drained = drain(sessionID)
          const response: TurnEndResponse = {
            ok: true,
            ...(drained.prompts.length > 0 ? { reminder: drained.prompts.join("\n\n") } : {}),
            ...(drained.infos.length > 0 ? { infos: drained.infos } : {}),
          }
          sendJson(res, 200, response)
          return
        }

        if (route === "/compaction") {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          track(sessionID, directory)
          await core.compaction(sessionID)
          sendJson(res, 200, { ok: true })
          return
        }

        if (route === "/forget") {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          track(sessionID, directory)
          await core.forgetSession(sessionID)
          sessions.delete(sessionID)
          outbox.delete(sessionID)
          sendJson(res, 200, { ok: true })
          return
        }

        if (route === "/pending-input") {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          track(sessionID, directory)
          if (body.pending === true) pendingInput.add(sessionID)
          else pendingInput.delete(sessionID)
          sendJson(res, 200, { ok: true })
          return
        }

        if (route === "/session-start") {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          track(sessionID, directory)
          sendJson(res, 200, { ok: true })
          return
        }

        if (route === "/session-end") {
          const sessionID = sessionField(body)
          if (!sessionID) {
            sendJson(res, 400, { ok: false, error: "sessionID is required" })
            return
          }
          core.releaseSession(sessionID)
          sessions.delete(sessionID)
          pendingInput.delete(sessionID)
          sendJson(res, 200, { ok: true })
          return
        }

        sendJson(res, 404, { ok: false, error: `unknown route: ${route}` })
      } catch (error) {
        log("error", "host request failed", { route, error: String(error) })
        sendJson(res, 500, { ok: false, error: String((error as Error).message ?? error) })
      }
    })().catch((error) => {
      log("error", "host request failed", { error: String(error) })
      if (!res.headersSent) {
        try {
          sendJson(res, 500, { ok: false, error: String((error as Error)?.message ?? error) })
        } catch {
          res.end()
        }
      } else {
        res.end()
      }
    })
  })

  server.requestTimeout = 30_000
  server.headersTimeout = 15_000

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.off("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(options.port ?? 0, "127.0.0.1")
  })

  const address = server.address()
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Error("daemon did not receive a TCP port")
  }
  port = address.port

  await writeDiscovery(discoveryPath, {
    port,
    token,
    pid: process.pid,
    project: canonical,
    startedAt: STARTED_AT,
    version: options.version ?? HOST_VERSION,
  })

  const idleMs = options.idleMs ?? 30 * 60_000
  const staleMs = 2 * 60 * 60_000
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    clearInterval(idleTimer)
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // A keep-alive socket can delay close indefinitely.
      const timer = setTimeout(resolve, 2_000)
      timer.unref?.()
    })
    try {
      const text = await fs.readFile(discoveryPath, "utf8")
      const existing = JSON.parse(text) as { token?: unknown }
      if (existing.token === token) await fs.rm(discoveryPath, { force: true })
    } catch {
      // A stale or replaced discovery file is not ours to remove.
    }
  }
  const idleTimer = setInterval(() => {
    const now = Date.now()
    for (const [sessionID, session] of sessions) {
      if (now - session.lastSeen <= staleMs) continue
      core.releaseSession(sessionID)
      sessions.delete(sessionID)
      pendingInput.delete(sessionID)
      outbox.delete(sessionID)
    }
    if (sessions.size > 0) return
    if (now - lastActivity < idleMs) return
    void close()
  }, 60_000)
  idleTimer.unref?.()

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    token,
    core,
    projectRoot: canonical,
    close,
  }
}

/**
 * Claude Code mod entry point.
 *
 * This file is copied into `plugin/hooks/register.js` by the build. It must
 * stay self-contained: the hooks module runs without Node APIs, and Claude
 * Code's static validation only permits imports from inside the plugin
 * directory. Keep every runtime dependency in the host daemon.
 *
 * The module is a thin client. It maps Claude Code events to `Observed` values,
 * forwards them over loopback HTTP, and performs the few host actions the core
 * asks for: submitting a reminder, showing informational text, and invalidating
 * a prompt section.
 */

import type { Observed } from "../../core/types.js"
import type {
  AdapterState,
  ClaudeModOptions,
  Connection,
  DiscoveryFile,
  FormField,
  Hook,
  InjectionState,
  ModApi,
  ModEvent,
  ModNext,
  On,
} from "./types.js"

export type { AdapterState, ClaudeModOptions, Transport } from "./types.js"

/**
 * Type-check an `Observed` event body against the core union without adding a
 * runtime import. The type-only import and this parameter are erased from the
 * built hooks module.
 */
function observed(event: Observed): Observed {
  return event
}

/**
 * Wrap a hook body in its fail-open fallback. Keeping the try/catch inside the
 * registered hook means it runs without relying on the host's `.catch` contract.
 */
function failOpen(body: Hook, fallback: Hook = ($, event, next) => next(event)): Hook {
  return async ($: ModApi, event: ModEvent, next: ModNext) => {
    try {
      return await body($, event, next)
    } catch {
      return await fallback($, event, next)
    }
  }
}

/**
 * Like failOpen, but never invokes next twice: if the body already called next
 * and that call threw, propagate the failure instead of replaying next(event).
 */
function failOpenOnce(body: Hook): Hook {
  return async ($: ModApi, event: ModEvent, next: ModNext) => {
    let called = false
    const guardedNext = (input: ModEvent) => {
      called = true
      return next(input)
    }
    try {
      return await body($, event, guardedNext)
    } catch (error) {
      if (called) throw error
      return await next(event)
    }
  }
}

const TOOL_STEP = "mcp__openfactories__factory_step"
const TOOL_SHOW = "mcp__openfactories__factory_show"
const TOOL_BRIEF = "mcp__openfactories__factory_brief"
const SECTION_ID = "openfactories:playbook"
const TOOL_DESCRIPTION =
  "Only meaningful while an Openfactories playbook block is active in this conversation. "

const REMINDER_REFUSED =
  /(stopped and nobody has sent input since|was removed from the queue before it ran)/i
const LAUNCH_FAILURE_COOLDOWN_MS = 30_000

function stateFor(options: ClaudeModOptions): AdapterState {
  return {
    options,
    connections: new Map(),
    failedUntil: new Map(),
    injections: new Map(),
    roots: new Map(),
    directories: new Map(),
    childTurns: new Map(),
    offers: new Map(),
    pendingReminders: new Map(),
    toolsRegistered: new Set(),
    commandsRegistered: new Set(),
  }
}

function joinRoot(root: string, ...parts: string[]): string {
  const base = root.replace(/[\\/]+$/, "")
  return [base, ...parts].join("/")
}

function normalizeRoot(root: string): string {
  return root.replace(/\\/g, "/").replace(/\/+$/, "")
}

function pathFromURL(url: URL): string {
  let value = decodeURIComponent(url.pathname)
  if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1)
  return value
}

function daemonScript(root: string | undefined): string {
  if (root && root.trim() !== "") return `${root.replace(/[\\/]+$/, "")}/host/daemon.js`
  return pathFromURL(new URL("../host/daemon.js", import.meta.url))
}

function discoveryPath(root: string): string {
  return joinRoot(root, ".claude", "openfactories", "daemon.json")
}

async function debugFor($: ModApi, options: ClaudeModOptions): Promise<boolean> {
  if (options.debug === true) return true
  try {
    return String(await $.env.get("OPENFACTORIES_DEBUG")) === "1"
  } catch {
    return false
  }
}

const TOKEN_ENV = "OPENFACTORIES_DAEMON_TOKEN"

function daemonArguments(
  root: string,
  script: string,
  options: ClaudeModOptions,
  debug: boolean,
): string[] {
  const argv = [
    "node",
    script,
    "--detach",
    "--port",
    "0",
    "--project",
    root,
    "--discovery",
    discoveryPath(root),
  ]
  if (debug) {
    argv.push("--debug")
    argv.push("--log-file", joinRoot(root, ".claude", "openfactories", "host.log"))
  }
  if (typeof options.maxBlockTokens === "number" && Number.isFinite(options.maxBlockTokens)) {
    argv.push("--max-block-tokens", String(options.maxBlockTokens))
  }
  if (typeof options.maxReminders === "number" && Number.isFinite(options.maxReminders)) {
    argv.push("--max-reminders", String(options.maxReminders))
  }
  if (typeof options.maxTraceEvents === "number" && Number.isFinite(options.maxTraceEvents)) {
    argv.push("--max-trace-events", String(options.maxTraceEvents))
  }
  if (Array.isArray(options.samplePrompts) && options.samplePrompts.length > 0) {
    argv.push("--sample-prompts", JSON.stringify(options.samplePrompts))
  }
  if (options.generateSkills === true) argv.push("--generate-skills")
  if (
    typeof options.idleMinutes === "number" &&
    Number.isFinite(options.idleMinutes) &&
    options.idleMinutes > 0
  ) {
    argv.push("--idle-ms", String(Math.round(options.idleMinutes * 60_000)))
  }
  return argv
}

function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes)
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(buffer)
  } else {
    for (let index = 0; index < buffer.length; index += 1)
      buffer[index] = Math.floor(Math.random() * 256)
  }
  return [...buffer].map((value) => value.toString(16).padStart(2, "0")).join("")
}

function newID(options: ClaudeModOptions): string {
  if (options.randomID) return options.randomID()
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    return crypto.randomUUID()
  return `call-${randomHex(8)}`
}

function log($: ModApi, text: string): void {
  try {
    $.ui.log(text)
  } catch {
    // Logging must never break a hook.
  }
}

function invalidate($: ModApi, event: string): void {
  try {
    const result = $.ui.invalidate(event)
    if (result && typeof result.then === "function") void result.catch(() => undefined)
  } catch {
    // An older Claude Code may not know the event.
  }
}

async function sessionIDOf($: ModApi): Promise<string> {
  return String(await $.session.id())
}

async function sessionRoot($: ModApi, state: AdapterState, sessionID: string): Promise<string> {
  const cached = state.roots.get(sessionID)
  if (cached) return cached
  let root: string | undefined
  try {
    root = await $.session.root()
  } catch {
    root = undefined
  }
  if (!root) {
    try {
      root = await $.session.cwd()
    } catch {
      root = undefined
    }
  }
  const value = String(root ?? ".")
  state.roots.set(sessionID, value)
  return value
}

async function sessionDirectory(
  $: ModApi,
  state: AdapterState,
  sessionID: string,
): Promise<string> {
  const cached = state.directories.get(sessionID)
  if (cached) return cached
  let directory: string | undefined
  try {
    directory = await $.session.cwd()
  } catch {
    directory = undefined
  }
  const value = String(directory ?? (await sessionRoot($, state, sessionID)))
  state.directories.set(sessionID, value)
  return value
}

function childSessionID(sessionID: string, agentID: unknown): string {
  return typeof agentID === "string" && agentID !== "" ? `${sessionID}#agent:${agentID}` : sessionID
}

function markDirty(state: AdapterState, sessionID: string): void {
  const current = state.injections.get(sessionID)
  if (current) state.injections.set(sessionID, { ...current, dirty: true })
  else
    state.injections.set(sessionID, {
      text: "",
      active: [],
      dirty: true,
      breakCache: false,
      known: false,
    })
}

async function readDiscovery($: ModApi, file: string): Promise<Connection | undefined> {
  try {
    const text = String(await $.fs.read(file))
    const value = JSON.parse(text) as DiscoveryFile
    if (typeof value.port !== "number" || typeof value.token !== "string") return undefined
    return {
      port: value.port,
      token: value.token,
      baseURL: `http://127.0.0.1:${value.port}`,
      projectRoot: typeof value.project === "string" ? value.project : "",
    }
  } catch {
    return undefined
  }
}

async function healthy($: ModApi, connection: Connection, root: string): Promise<boolean> {
  try {
    const response = await $.http.fetch(`${connection.baseURL}/health`, {
      method: "GET",
      headers: { authorization: `Bearer ${connection.token}` },
      timeoutMs: 2_000,
    })
    if (!response.ok) return false
    const payload = JSON.parse(String(response.text)) as { ok?: unknown; projects?: unknown }
    if (payload.ok !== true) return false
    const projects = Array.isArray(payload.projects) ? payload.projects : []
    if (projects.length === 0) return true
    const expected = normalizeRoot(root).toLowerCase()
    return projects.some(
      (project) => typeof project === "string" && normalizeRoot(project).toLowerCase() === expected,
    )
  } catch {
    return false
  }
}

async function launchDaemon(
  $: ModApi,
  root: string,
  options: ClaudeModOptions,
): Promise<Connection> {
  const existing = await readDiscovery($, discoveryPath(root))
  if (existing && (await healthy($, existing, root))) return existing

  const environment = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
  const script = daemonScript(environment.CLAUDE_PLUGIN_ROOT)
  const token = randomHex(32)
  const debug = await debugFor($, options)
  const argv = daemonArguments(root, script, options, debug)

  const result = await $.process
    .run(argv, {
      cwd: root,
      timeoutMs: 20_000,
      env: { [TOKEN_ENV]: token },
    })
    .catch((error: unknown) => ({
      exitCode: 1,
      stdout: "",
      stderr: String((error as Error)?.message ?? error),
    }))
  const match = /OPENFACTORIES_DAEMON\s+(\{[^\n]*\})/.exec(String(result.stdout ?? ""))
  if (match?.[1]) {
    try {
      const info = JSON.parse(match[1]) as { port?: unknown; project?: unknown }
      if (typeof info.port === "number") {
        return {
          port: info.port,
          token,
          baseURL: `http://127.0.0.1:${info.port}`,
          projectRoot: typeof info.project === "string" ? info.project : root,
        }
      }
    } catch {
      // Fall through to the discovery check.
    }
  }

  // Older launchers may print nothing useful; the daemon still writes its
  // discovery file before this process returns.
  const discovered = await readDiscovery($, discoveryPath(root))
  if (discovered && (await healthy($, discovered, root))) return discovered

  const detail = `${String(result.stderr ?? "")}\n${String(result.stdout ?? "")}`.trim().slice(-800)
  log($, `Openfactories host did not start: ${detail || "no output"}`)
  throw new Error("Openfactories host did not start")
}

async function ensureConnection(
  $: ModApi,
  state: AdapterState,
  root: string,
  options: ClaudeModOptions,
): Promise<Connection> {
  const key = normalizeRoot(root)
  const existing = state.connections.get(key)
  if (existing) return existing
  const now = options.now?.() ?? Date.now()
  const failedUntil = state.failedUntil.get(key)
  if (failedUntil !== undefined) {
    if (now < failedUntil) throw new Error("Openfactories host did not start")
    state.failedUntil.delete(key)
  }
  const pending = launchDaemon($, root, options).then(
    (connection) => {
      state.failedUntil.delete(key)
      return connection
    },
    (error) => {
      state.connections.delete(key)
      state.failedUntil.set(key, (options.now?.() ?? Date.now()) + LAUNCH_FAILURE_COOLDOWN_MS)
      throw error
    },
  )
  state.connections.set(key, pending)
  return pending
}

async function postToDaemon(
  path: string,
  body: Record<string, unknown>,
  $: ModApi,
  state: AdapterState,
  options: ClaudeModOptions,
): Promise<any> {
  const sessionID = typeof body.sessionID === "string" ? body.sessionID : ""
  const root = sessionID ? await sessionRoot($, state, sessionID) : "."
  const directory = sessionID ? await sessionDirectory($, state, sessionID) : root
  const connection = await ensureConnection($, state, root, options)
  const send = async (connection: Connection): Promise<any> => {
    const response = await $.http.fetch(`${connection.baseURL}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${connection.token}`,
      },
      body: JSON.stringify({ projectDirectory: directory, ...body }),
      timeoutMs: 5_000,
    })
    if (!response.ok) {
      throw new Error(
        `Openfactories host answered ${response.status}: ${String(response.text).slice(0, 300)}`,
      )
    }
    const payload = JSON.parse(String(response.text)) as { ok?: unknown; error?: unknown }
    if (payload.ok !== true) throw new Error(String(payload.error ?? "Openfactories host failed"))
    return payload
  }

  try {
    return await send(connection)
  } catch (error) {
    // A daemon may have exited after its idle timeout. Drop the cached
    // connection and make one fresh attempt before reporting failure.
    state.connections.delete(normalizeRoot(root))
    try {
      return await send(await ensureConnection($, state, root, options))
    } catch {
      throw error
    }
  }
}

async function callHost(
  path: string,
  body: Record<string, unknown>,
  $: ModApi,
  state: AdapterState,
): Promise<any> {
  if (state.options.transport) return state.options.transport(path, body)
  return postToDaemon(path, body, $, state, state.options)
}

async function refreshInjection(
  $: ModApi,
  state: AdapterState,
  sessionID: string,
): Promise<InjectionState> {
  const response = await callHost("/inject", { sessionID }, $, state)
  const injection = response?.injection
  const text = typeof injection?.text === "string" ? injection.text : ""
  const active = Array.isArray(injection?.activeFactoryIDs)
    ? injection.activeFactoryIDs.filter(
        (value: unknown): value is string => typeof value === "string",
      )
    : []
  const previous = state.injections.get(sessionID)
  const activeChanged = !previous || previous.active.join("\u0000") !== active.join("\u0000")
  const next: InjectionState = {
    text,
    active,
    dirty: false,
    breakCache: Boolean(previous && previous.text !== text),
    known: true,
  }
  state.injections.set(sessionID, next)
  if (activeChanged) invalidate($, "tool.offer")
  return next
}

async function setPendingInput(
  $: ModApi,
  state: AdapterState,
  sessionID: string,
  pending: boolean,
): Promise<void> {
  try {
    await callHost("/pending-input", { sessionID, pending }, $, state)
  } catch {
    // Pending input is an optimisation for the stop check, never a blocker.
  }
}

async function submitReminder(
  $: ModApi,
  state: AdapterState,
  sessionID: string,
  text: string,
): Promise<void> {
  try {
    const result = await $.prompt.submit({ text })
    const drop =
      result && typeof result === "object" ? (result as { drop?: unknown }).drop : undefined
    if (typeof drop === "string" && REMINDER_REFUSED.test(drop))
      state.pendingReminders.set(sessionID, text)
  } catch (error) {
    if (REMINDER_REFUSED.test(String((error as Error)?.message ?? error))) {
      state.pendingReminders.set(sessionID, text)
    }
  }
}

function flushPendingReminder($: ModApi, state: AdapterState, sessionID: string): void {
  const pending = state.pendingReminders.get(sessionID)
  if (!pending) return
  state.pendingReminders.delete(sessionID)
  void submitReminder($, state, sessionID, pending)
}

function pathsFromEvent(event: Record<string, unknown>): string[] {
  const values: unknown[] = []
  for (const key of [
    "file_path",
    "filePath",
    "path",
    "file",
    "files",
    "paths",
    "pattern",
    "notebook_path",
  ]) {
    if (key in event) values.push(event[key])
  }
  const paths: string[] = []
  for (const value of values.flat()) {
    if (typeof value === "string" && value.trim() !== "") paths.push(value)
  }
  return [...new Set(paths)]
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n…[truncated by Openfactories]`
}

/**
 * Tool arguments can carry a whole file. The core only needs the path and
 * command fields for triggers, so keep a large input from hitting the 1 MiB
 * request cap.
 */
function limitedInput(input: Record<string, unknown>): Record<string, unknown> {
  try {
    if (JSON.stringify(input).length <= 131_072) return input
  } catch {
    // Fall through to the compact shape.
  }
  return { omitted: true, keys: Object.keys(input).slice(0, 50) }
}

function limitedMetadata(value: unknown): unknown {
  if (value === undefined) return undefined
  try {
    return JSON.stringify(value).length <= 131_072 ? value : { omitted: true }
  } catch {
    return { omitted: true }
  }
}

function toolInput(event: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(event)) {
    if (
      key === "tool" ||
      key === "tool_use_id" ||
      key === "agentId" ||
      key === "consent" ||
      key === "requestMeta"
    )
      continue
    input[key] = value
  }
  return input
}

function resultText(result: any): string {
  if (!result || typeof result !== "object") return ""
  if (typeof result.text === "string") return result.text
  if (typeof result.result === "string") return result.result
  if (result.result !== undefined) {
    try {
      return JSON.stringify(result.result)
    } catch {
      return String(result.result)
    }
  }
  return ""
}

function resultExit(result: any, status: "completed" | "error"): number {
  if (result && typeof result === "object" && result.result && typeof result.result === "object") {
    for (const key of ["exitCode", "exit", "code", "exit_code"]) {
      const value = (result.result as Record<string, unknown>)[key]
      if (typeof value === "number" && Number.isFinite(value)) return value
    }
  }
  return status === "error" ? 1 : 0
}

function resultStatus(result: any): "completed" | "error" {
  if (result && typeof result === "object" && typeof result.deny === "string") return "error"
  if (result && typeof result === "object" && result.isError === true) return "error"
  return "completed"
}

async function askInterview(
  $: ModApi,
  state: AdapterState,
  sessionID: string,
  fields: FormField[],
): Promise<{ answers: string; failed: boolean }> {
  const lines: string[] = []
  let failed = false
  await setPendingInput($, state, sessionID, true)
  try {
    for (const field of fields.slice(0, 8)) {
      const title = String(field.title ?? field.key)
      const description = typeof field.description === "string" ? ` (${field.description})` : ""
      const question = `${title}${description}`
      let answer = ""
      const options = Array.isArray(field.options) ? field.options : []
      if (options.length > 0 && field.type !== "multiselect") {
        const labels = options.map((option) => String(option.label))
        const picked = String(await $.ui.ask(question, labels))
        const found = options.find((option) => option.label === picked || option.value === picked)
        answer = found?.value ?? picked
      } else if (options.length > 0) {
        const labels = options.map((option) => String(option.label))
        const typed = String(
          await $.ui.ask(`${question}\nChoices: ${labels.join(", ")} (comma separated)`, labels),
        )
        const values = typed
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean)
          .map(
            (entry) =>
              options.find((option) => option.label === entry || option.value === entry)?.value ??
              entry,
          )
        answer = values.join(", ")
      } else {
        answer = String(await $.ui.ask(question))
      }
      if (answer.trim() === "" && field.default !== undefined) {
        answer = Array.isArray(field.default) ? field.default.join(", ") : String(field.default)
      }
      lines.push(`- ${field.key}: ${answer.trim() || "(no answer)"}`)
    }
  } catch {
    failed = true
  } finally {
    await setPendingInput($, state, sessionID, false)
  }
  return { answers: lines.join("\n"), failed }
}

async function compactSession($: ModApi, state: AdapterState): Promise<void> {
  const sessionID = await sessionIDOf($)
  markDirty(state, sessionID)
  try {
    await callHost("/compaction", { sessionID }, $, state)
  } catch {
    // Compaction still proceeds; the next injection is simply not marked.
  }
}

export function register(on: On, options: ClaudeModOptions = {}): void {
  const state = stateFor(options)

  // Own tools answer in place, so the general tool observer below never counts
  // their calls as evidence for the playbook they report on.
  on(
    "tool.call",
    { tool: "mcp__openfactories__factory_step" },
    failOpen(
      async ($: ModApi, event: ModEvent) => {
        const rawSessionID = await sessionIDOf($)
        if (typeof event.agentId === "string") {
          return {
            deny: "factory_step is not available in a subagent. Report the step and its evidence to the parent instead.",
          }
        }
        try {
          const response = await callHost(
            "/tool/factory_step",
            {
              sessionID: rawSessionID,
              input: {
                factory: event.factory,
                step: Number(event.step),
                status: event.status,
                note: event.note,
              },
            },
            $,
            state,
          )
          if (response.isError) return { deny: String(response.content) }
          let content = String(response.content)
          const refreshed = await refreshInjection($, state, rawSessionID).catch(() => undefined)
          if (refreshed?.text) content = `${content}\n\n${refreshed.text}`
          return { result: content }
        } catch (error) {
          return {
            deny: `Openfactories is unavailable: ${String((error as Error)?.message ?? error)}`,
          }
        }
      },
      async (_$: ModApi, event: ModEvent, next: ModNext) => {
        if (next?.called) return next(event)
        return { deny: "Openfactories failed, so the factory step was not recorded." }
      },
    ),
  )

  on(
    "tool.call",
    { tool: "mcp__openfactories__factory_show" },
    failOpen(
      async ($: ModApi, event: ModEvent) => {
        const sessionID = await sessionIDOf($)
        if (typeof event.agentId === "string") {
          return {
            deny: "factory_show is not available in a subagent. Ask the parent for the playbook.",
          }
        }
        try {
          const response = await callHost(
            "/tool/factory_show",
            { sessionID, input: { factory: event.factory } },
            $,
            state,
          )
          if (response.isError) return { deny: String(response.content) }
          markDirty(state, sessionID)
          return { result: String(response.content) }
        } catch (error) {
          return {
            deny: `Openfactories is unavailable: ${String((error as Error)?.message ?? error)}`,
          }
        }
      },
      async (_$: ModApi, event: ModEvent, next: ModNext) => {
        if (next?.called) return next(event)
        return { deny: "Openfactories failed, so the full playbook could not be returned." }
      },
    ),
  )

  on(
    "tool.call",
    { tool: "mcp__openfactories__factory_brief" },
    failOpen(
      async ($: ModApi, event: ModEvent) => {
        const sessionID = await sessionIDOf($)
        if (typeof event.agentId === "string") {
          return { deny: "factory_brief is for the parent. Use the brief it gave you." }
        }
        try {
          const response = await callHost(
            "/tool/factory_brief",
            { sessionID, input: { factory: event.factory } },
            $,
            state,
          )
          if (response.isError) return { deny: String(response.content) }
          return { result: String(response.content) }
        } catch (error) {
          return {
            deny: `Openfactories is unavailable: ${String((error as Error)?.message ?? error)}`,
          }
        }
      },
      async (_$: ModApi, event: ModEvent, next: ModNext) => {
        if (next?.called) return next(event)
        return { deny: "Openfactories failed, so the delegation brief could not be returned." }
      },
    ),
  )

  on(
    "tool.call",
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      const tool = String(event.tool ?? "")
      if (tool === TOOL_STEP || tool === TOOL_SHOW || tool === TOOL_BRIEF) return next(event)

      const rawSessionID = await sessionIDOf($)
      const sessionID = childSessionID(rawSessionID, event.agentId)
      const callID =
        typeof event.tool_use_id === "string" && event.tool_use_id !== ""
          ? event.tool_use_id
          : newID(options)
      const paths = pathsFromEvent(event)
      const input = limitedInput(toolInput(event))
      const command =
        typeof event.command === "string"
          ? event.command
          : typeof input.command === "string"
            ? input.command
            : undefined
      const isShell =
        tool.toLowerCase() === "bash" ||
        tool.toLowerCase() === "sh" ||
        tool.toLowerCase() === "shell"
      const cwd =
        typeof event.cwd === "string" && event.cwd !== ""
          ? event.cwd
          : await sessionDirectory($, state, rawSessionID)
      const name = tool === "Bash" ? "bash" : tool === "Task" || tool === "Agent" ? "task" : tool

      try {
        await callHost(
          "/event",
          observed({
            kind: "tool",
            sessionID,
            callID,
            tool: name,
            phase: "before",
            paths,
            input,
          }),
          $,
          state,
        )
        if (isShell && command) {
          await callHost(
            "/event",
            observed({ kind: "shell", sessionID, callID, command, cwd }),
            $,
            state,
          )
        }
      } catch {
        // Evidence is best effort; the tool must still run.
      }

      let result: any
      try {
        result = await next(event)
      } catch (error) {
        try {
          await callHost(
            "/event",
            observed({
              kind: "tool",
              sessionID,
              callID,
              tool: name,
              phase: "after",
              status: "error",
              paths,
              output: String((error as Error)?.message ?? error),
            }),
            $,
            state,
          )
        } catch {
          // Keep the original failure.
        }
        // The tool already ran and failed; do not rethrow into the registration
        // fallback, which would call next(event) a second time.
        return { deny: `Tool call failed: ${String((error as Error)?.message ?? error)}` }
      }

      const status = resultStatus(result)
      const output = truncate(resultText(result), 262_144)
      try {
        await callHost(
          "/event",
          observed({
            kind: "tool",
            sessionID,
            callID,
            tool: name,
            phase: "after",
            status,
            paths,
            output,
            metadata: limitedMetadata(result?.result),
          }),
          $,
          state,
        )
        if (isShell && command) {
          await callHost(
            "/event",
            observed({
              kind: "result",
              sessionID,
              callID,
              command,
              exit: resultExit(result, status),
              output,
            }),
            $,
            state,
          )
        }
        await setPendingInput($, state, rawSessionID, false)
        if (typeof event.agentId !== "string") markDirty(state, rawSessionID)
      } catch {
        // A lost evidence event must not change the tool result.
      }
      return result
    }),
  )

  on(
    "tool.check",
    failOpen(
      async ($: ModApi, event: ModEvent, next: ModNext) => {
        let decision: any
        try {
          decision = await next(event)
        } catch (error) {
          return {
            decision: "deny",
            reason: `Openfactories could not check this tool call: ${String((error as Error)?.message ?? error)}`,
          }
        }
        if (decision && typeof decision === "object" && decision.decision === "ask") {
          const sessionID = await sessionIDOf($)
          await setPendingInput($, state, sessionID, true)
        }
        return decision
      },
      async () => ({
        decision: "deny",
        reason: "Openfactories could not check this tool call.",
      }),
    ),
  )

  on(
    "prompt.submit",
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      const sessionID = await sessionIDOf($)
      const origin =
        event?.origin && typeof event.origin === "object" && event.origin.kind === "plugin"
          ? "plugin"
          : "user"
      try {
        await callHost(
          "/event",
          observed({
            kind: "prompt",
            sessionID,
            text: String(event.text ?? ""),
            origin,
          }),
          $,
          state,
        )
      } catch {
        // Admission still proceeds.
      }
      const record = state.injections.get(sessionID)
      if (origin === "user" && record && record.active.length > 0) {
        const note = `Openfactories active factories: ${record.active.join(", ")}. Keep their closing steps and evidence requirements in view.`
        return next({
          ...event,
          context: [...(Array.isArray(event.context) ? event.context : []), note],
        })
      }
      return next(event)
    }),
  )

  on(
    "prompt.context",
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      if (options.promptContextFallback !== true || options.perRequestInjection === true)
        return next(event)
      const sessionID = await sessionIDOf($)
      if ((state.childTurns.get(sessionID) ?? 0) > 0) return next(event)
      let record = state.injections.get(sessionID)
      if (!record || record.dirty)
        record = await refreshInjection($, state, sessionID).catch(() => record)
      if (!record?.text) return next(event)
      const blocks = Array.isArray(event.blocks)
        ? event.blocks.filter((block: any) => block?.name !== "openfactories")
        : []
      return next({ ...event, blocks: [...blocks, { name: "openfactories", text: record.text }] })
    }),
  )

  on(
    "http.fetch",
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      if (options.perRequestInjection !== true) return next(event)
      if (!next?.origin || next.origin.plugin !== "engine") return next(event)
      const sessionID = await sessionIDOf($)
      if ((state.childTurns.get(sessionID) ?? 0) > 0) return next(event)
      const raw = event?.init?.body
      if (typeof raw !== "string" || raw.length > 4_000_000) return next(event)
      let parsed: any
      try {
        parsed = JSON.parse(raw)
      } catch {
        return next(event)
      }
      if (!parsed || typeof parsed !== "object") return next(event)
      let system = parsed.system
      if (typeof system === "string") system = [{ type: "text", text: system }]
      if (!Array.isArray(system)) return next(event)
      if (
        system.some(
          (block: any) => typeof block?.text === "string" && block.text.includes("Openfactories"),
        )
      ) {
        return next(event)
      }
      let record = state.injections.get(sessionID)
      if (!record || record.dirty)
        record = await refreshInjection($, state, sessionID).catch(() => record)
      if (!record?.text) return next(event)
      return next({
        ...event,
        init: {
          ...event.init,
          body: JSON.stringify({
            ...parsed,
            system: [...system, { type: "text", text: record.text }],
          }),
          compress: undefined,
        },
      })
    }),
  )

  on(
    "prompt.compose",
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      if (options.perRequestInjection === true) return next(event)
      const result = await next(event)
      const sessionID = await sessionIDOf($)
      if ((state.childTurns.get(sessionID) ?? 0) > 0) return result
      let record = state.injections.get(sessionID)
      if (!record || record.dirty) {
        record = await refreshInjection($, state, sessionID).catch(() => record)
      }
      if (!record?.text) return result
      const sections = Array.isArray(result?.sections) ? result.sections : []
      return {
        sections: [
          ...sections.filter((section: any) => section?.id !== SECTION_ID),
          { id: SECTION_ID, text: record.text, scope: "session" },
        ],
      }
    }),
  )

  on(
    "prompt.section",
    { name: "openfactories:playbook" },
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      if (options.perRequestInjection === true) return next(event)
      const sessionID = await sessionIDOf($)
      if ((state.childTurns.get(sessionID) ?? 0) > 0) return next(event)
      const record = state.injections.get(sessionID)
      if (!record?.text) return { text: null }
      const breakCache = record.breakCache
      if (breakCache) state.injections.set(sessionID, { ...record, breakCache: false })
      return breakCache ? { text: record.text, breakPromptCache: true } : { text: record.text }
    }),
  )

  on(
    "tool.offer",
    { tool: /^mcp__openfactories__factory_/ },
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      if (typeof event?.agentId === "string") return { isOffered: false }
      if (event?.for !== "list") return next(event)
      const sessionID = await sessionIDOf($)
      const record = state.injections.get(sessionID)
      if (!record || !record.known) return next(event)
      const desired = record.active.length > 0
      const previous = state.offers.get(sessionID)
      state.offers.set(sessionID, desired)
      if (previous === undefined || previous !== desired) {
        return { isOffered: desired, breakPromptCache: true }
      }
      return { isOffered: desired }
    }),
  )

  on(
    "agent.spawn",
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      if (event?.resume) return next(event)
      const sessionID = await sessionIDOf($)
      try {
        await callHost(
          "/event",
          observed({
            kind: "factory",
            sessionID,
            factoryID: String(event.subagentType ?? event.agent ?? "agent"),
            action: "spawn",
            detail: truncate(String(event.description ?? event.prompt ?? ""), 4_000),
          }),
          $,
          state,
        )
      } catch {
        // The spawn itself is unaffected.
      }
      return next(event)
    }),
  )

  on(
    "turn.start",
    failOpenOnce(async ($: ModApi, event: ModEvent, next: ModNext) => {
      const rawSessionID = await sessionIDOf($)
      const sessionID = childSessionID(rawSessionID, event.agentId)
      if (typeof event.agentId === "string") {
        state.childTurns.set(rawSessionID, (state.childTurns.get(rawSessionID) ?? 0) + 1)
      } else {
        markDirty(state, rawSessionID)
      }
      try {
        await callHost("/event", observed({ kind: "turn", sessionID, phase: "start" }), $, state)
      } catch {
        // The turn continues without the core's counter.
      }
      return next(event)
    }),
  )

  on(
    "turn.complete",
    failOpenOnce(async ($: ModApi, event: ModEvent, next: ModNext) => {
      const rawSessionID = await sessionIDOf($)
      if (typeof event.agentId === "string") {
        const remaining = Math.max(0, (state.childTurns.get(rawSessionID) ?? 1) - 1)
        if (remaining === 0) state.childTurns.delete(rawSessionID)
        else state.childTurns.set(rawSessionID, remaining)
        const sessionID = childSessionID(rawSessionID, event.agentId)
        try {
          await callHost(
            "/event",
            observed({
              kind: "turn",
              sessionID,
              phase: "end",
              ...(event.isAborted === true || event.reason === "aborted"
                ? { outcome: "interrupted" }
                : {}),
            }),
            $,
            state,
          )
        } catch {
          // Delegated evidence is best effort.
        }
        return next(event)
      }

      if (event.isAborted === true || event.reason === "aborted") {
        try {
          await callHost(
            "/event",
            observed({
              kind: "turn",
              sessionID: rawSessionID,
              phase: "end",
              outcome: "interrupted",
            }),
            $,
            state,
          )
        } catch {
          // Interruption is still reported by the next turn start.
        }
        return next(event)
      }

      try {
        await callHost(
          "/event",
          observed({ kind: "turn", sessionID: rawSessionID, phase: "end" }),
          $,
          state,
        )
      } catch {
        // The stop check below is the important call.
      }

      let reminder: string | undefined
      let infos: string[] = []
      try {
        const response = await callHost("/turn-end", { sessionID: rawSessionID }, $, state)
        if (typeof response.reminder === "string" && response.reminder.trim() !== "")
          reminder = response.reminder
        if (Array.isArray(response.infos))
          infos = response.infos.filter(
            (value: unknown): value is string => typeof value === "string",
          )
      } catch {
        // A missing stop check must not break the user's turn.
      }

      const rendered = await next(event)
      flushPendingReminder($, state, rawSessionID)
      if (reminder) void submitReminder($, state, rawSessionID, reminder)
      if (infos.length > 0) return { text: infos.join("\n") }
      return rendered
    }),
  )

  on(
    "session.start",
    failOpenOnce(async ($: ModApi, event: ModEvent, next: ModNext) => {
      const sessionID = await sessionIDOf($)
      try {
        await callHost(
          "/session-start",
          { sessionID, projectDirectory: String(event.cwd ?? "") },
          $,
          state,
        )
      } catch {
        // Registration below still gives the user a working command.
      }

      try {
        await $.tool.register({
          name: "factory_step",
          description:
            TOOL_DESCRIPTION +
            "Record progress on an active factory step. Use status attested when no machine check exists, and blocked to record a conflict between factories.",
          inputSchema: {
            type: "object",
            properties: {
              factory: {
                type: "string",
                description: "Factory id. Required when more than one factory is active.",
              },
              step: { type: "number", description: "Step number from the playbook." },
              status: { type: "string", enum: ["done", "attested", "blocked"] },
              note: { type: "string", description: "Evidence, or the reason for a blocked step." },
            },
            required: ["step", "status"],
            additionalProperties: false,
          },
          isDeferred: false,
        })
        state.toolsRegistered.add("factory_step")
      } catch (error) {
        log($, `factory_step registration failed: ${String((error as Error)?.message ?? error)}`)
      }

      try {
        await $.tool.register({
          name: "factory_show",
          description:
            TOOL_DESCRIPTION +
            "Return the full playbook of an active factory and force a full injection on the next model call.",
          inputSchema: {
            type: "object",
            properties: {
              factory: {
                type: "string",
                description: "Factory id. Required when more than one factory is active.",
              },
            },
            additionalProperties: false,
          },
          isDeferred: false,
        })
        state.toolsRegistered.add("factory_show")
      } catch (error) {
        log($, `factory_show registration failed: ${String((error as Error)?.message ?? error)}`)
      }

      try {
        await $.tool.register({
          name: "factory_brief",
          description:
            TOOL_DESCRIPTION +
            "Return the steps and closing checks a subagent brief must carry. Use this before delegating work to a child session.",
          inputSchema: {
            type: "object",
            properties: {
              factory: {
                type: "string",
                description: "Factory id. Required when more than one factory is active.",
              },
            },
            additionalProperties: false,
          },
          isDeferred: false,
        })
        state.toolsRegistered.add("factory_brief")
      } catch (error) {
        log($, `factory_brief registration failed: ${String((error as Error)?.message ?? error)}`)
      }

      try {
        await $.command.register({
          name: "factory",
          description: "Openfactories: load, inspect, pause, approve and mine factory playbooks",
          argumentHint:
            "<id|new|list|status|why|check|report|pause|resume|skip|off|approve|revoke|mine|export|forget>",
          immediate: options.immediateCommands !== false,
        })
        state.commandsRegistered.add("factory")
      } catch (error) {
        log($, `factory command registration failed: ${String((error as Error)?.message ?? error)}`)
      }
      invalidate($, "tool.offer")
      return next(event)
    }),
  )

  on(
    "command.run",
    { command: "factory" },
    failOpen(
      async ($: ModApi, event: ModEvent) => {
        const sessionID = await sessionIDOf($)
        try {
          const args = String(event.args ?? "").trim()
          if (/^forget(?:\s|$)/i.test(args)) {
            const target = args.replace(/^forget\s*/i, "").trim() || sessionID
            await callHost("/forget", { sessionID: target }, $, state)
            return {
              text: `Forgot the Openfactories ledger for ${target}.`,
              isTextDisplayOnly: true,
            }
          }
          const response = await callHost("/command", { sessionID, args }, $, state)
          const result = response.result ?? {}
          if (Array.isArray(response.infos)) {
            for (const info of response.infos) if (typeof info === "string") log($, info)
          }

          let prompt = typeof result.prompt === "string" ? result.prompt : ""
          if (result.form && Array.isArray(result.form.fields) && result.form.fields.length > 0) {
            const interview = await askInterview(
              $,
              state,
              sessionID,
              result.form.fields as FormField[],
            )
            if (!interview.failed) {
              const body = prompt || String(result.form.title ?? "Interview answers")
              prompt = `${body}\n\nInterview answers:\n${interview.answers || "(no answers)"}`
            } else {
              prompt = `${prompt || "Run /factory new again."}\n\nThe interactive interview was unavailable. Ask these questions in conversation instead:\n${(
                result.form.fields as FormField[]
              )
                .map((field) => `- ${field.key}: ${field.title ?? field.key}`)
                .join("\n")}`
            }
          }
          if (prompt) return { text: prompt }
          if (typeof result.output === "string" && result.output !== "") {
            return { text: result.output, isTextDisplayOnly: true }
          }
          return {}
        } catch (error) {
          return {
            text: `Openfactories command failed: ${String((error as Error)?.message ?? error)}`,
          }
        }
      },
      async () => ({ text: "Openfactories command failed." }),
    ),
  )

  on(
    "session.compact",
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      await compactSession($, state)
      return next(event)
    }),
  )

  on(
    "classic.PreCompact",
    failOpen(async ($: ModApi, event: ModEvent, next: ModNext) => {
      await compactSession($, state)
      return next(event)
    }),
  )

  on(
    "session.end",
    failOpenOnce(async ($: ModApi, event: ModEvent, next: ModNext) => {
      const sessionID = await sessionIDOf($)
      state.childTurns.delete(sessionID)
      state.injections.delete(sessionID)
      state.offers.delete(sessionID)
      state.pendingReminders.delete(sessionID)
      try {
        await callHost("/session-end", { sessionID }, $, state)
      } catch {
        // Nothing to clean up if the host is already gone.
      }
      return next(event)
    }),
  )
}

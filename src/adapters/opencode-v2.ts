import os from "node:os"
import { fileURLToPath } from "node:url"
import { Plugin, Skill } from "@opencode/plugin"
import {
  type FactoryShowInput,
  type FactoryStepInput,
  Openfactories,
} from "../core/openfactories.js"
import type { CoreHost } from "../core/types.js"

type PluginContext = Plugin.Context

const MAX_SHELL_CALLS = 64

interface TrackedShellCall {
  command: string
  cwd: string
  sessionID: string
}

function rememberShellCall(
  calls: Map<string, TrackedShellCall>,
  callID: string,
  call: TrackedShellCall,
): void {
  calls.delete(callID)
  calls.set(callID, call)
  while (calls.size > MAX_SHELL_CALLS) {
    const oldest = calls.keys().next().value
    if (oldest === undefined) break
    calls.delete(oldest)
  }
}

function forgetShellCalls(calls: Map<string, TrackedShellCall>, sessionID: string): void {
  for (const [callID, call] of calls) {
    if (call.sessionID === sessionID) calls.delete(callID)
  }
}

const FACTORY_STEP_SCHEMA = {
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
} as const

const FACTORY_SHOW_SCHEMA = {
  type: "object",
  properties: {
    factory: {
      type: "string",
      description: "Factory id. Required when more than one factory is active.",
    },
  },
  additionalProperties: false,
} as const

const FACTORY_BRIEF_SCHEMA = {
  type: "object",
  properties: {
    factory: {
      type: "string",
      description: "Factory id. Required when more than one factory is active.",
    },
  },
  additionalProperties: false,
} as const

function builtinFactoriesDir(): string {
  return fileURLToPath(new URL("../../factories/", import.meta.url))
}

function stringPaths(input: unknown): string[] {
  if (!input || typeof input !== "object") return []
  const record = input as Record<string, unknown>
  const values: unknown[] = []
  for (const key of ["filePath", "file_path", "path", "file", "files", "paths", "pattern"]) {
    if (key in record) values.push(record[key])
  }
  const paths: string[] = []
  for (const value of values.flat()) {
    if (typeof value === "string" && value.trim() !== "") paths.push(value)
  }
  return [...new Set(paths)]
}

interface NestedCall {
  tool: string
  path?: string
  command?: string
}

/**
 * Code Mode calls tools through `execute` with `tools.write(...)` in its code.
 * The nested call does not produce its own tool hook event, so normalize the
 * ones that matter for state triggers.
 */
function nestedCalls(code: unknown): NestedCall[] {
  if (typeof code !== "string") return []
  const calls: NestedCall[] = []
  const pattern = /tools\.(write|edit|patch|multiedit|apply_patch|read|bash|shell)\s*\(/g
  for (const match of code.matchAll(pattern)) {
    const tool = match[1]!
    const start = (match.index ?? 0) + match[0].length
    const window = code.slice(start, start + 4000)
    const pathMatch =
      /(?:filePath|file_path|path|file)\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(window) ??
      /(?:filePath|file_path|path|file)\s*:\s*`([^`]+)`/.exec(window)
    const commandMatch =
      /command\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(window) ?? /command\s*:\s*`([^`]+)`/.exec(window)
    calls.push({
      tool,
      ...(pathMatch?.[1] ? { path: pathMatch[1].replaceAll('\\"', '"') } : {}),
      ...(commandMatch?.[1] ? { command: commandMatch[1].replaceAll('\\"', '"') } : {}),
    })
  }
  return calls
}

function resultText(result: unknown): string {
  if (!result || typeof result !== "object") return ""
  const record = result as Record<string, unknown>
  if (typeof record.content === "string") return record.content
  if (Array.isArray(record.content)) {
    return record.content
      .map((part) =>
        part && typeof part === "object" && "text" in part
          ? String((part as { text: unknown }).text)
          : "",
      )
      .join("\n")
  }
  if (typeof record.output === "string") return record.output
  if (typeof record.text === "string") return record.text
  return ""
}

function resultExit(status: "completed" | "error", result: unknown): number {
  if (status === "error") return 1
  if (result && typeof result === "object") {
    const metadata = (result as { metadata?: unknown }).metadata
    if (metadata && typeof metadata === "object") {
      const record = metadata as Record<string, unknown>
      for (const key of ["exitCode", "exit", "code"]) {
        const value = record[key]
        if (typeof value === "number" && Number.isFinite(value)) return value
      }
    }
  }
  return 0
}

function log(level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown): void {
  const suffix = fields === undefined ? "" : ` ${JSON.stringify(fields)}`
  const line = `[openfactories] ${message}${suffix}`
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else console.error(line)
}

export function createV2Plugin() {
  return Plugin.define({
    id: "openfactories",
    async setup(ctx: PluginContext) {
      const projectRoot = ctx.location.project.canonical || ctx.location.directory
      const debug =
        (ctx.options as Record<string, unknown> | undefined)?.debug === true ||
        process.env.OPENFACTORIES_DEBUG === "1"
      const shellCalls = new Map<string, TrackedShellCall>()
      const nestedShells = new Map<string, { command: string; cwd: string }[]>()
      const pendingForms = new Map<
        string,
        { sessionID: string; prompt: string; timer?: ReturnType<typeof setTimeout> }
      >()

      const host: CoreHost = {
        project: {
          id: String(ctx.location.project.id),
          canonical: projectRoot,
          directory: ctx.location.directory,
        },
        home: os.homedir(),
        builtinFactoriesDir: builtinFactoriesDir(),
        now: () => Date.now(),
        log: (level, message, fields) => {
          if (level === "debug" && !debug) return
          log(level, message, fields)
        },
        storage: {
          get: (key) => ctx.storage.get(key),
          set: (key, value) => ctx.storage.set(key, value as never),
          remove: (key) => ctx.storage.remove(key),
          scan: async (options) => {
            const page = await ctx.storage.scan(options)
            return {
              entries: page.entries.map((entry) => ({ key: entry.key, value: entry.value })),
              next: page.next,
            }
          },
        },
        vcsStatus: async () => {
          try {
            const info = await ctx.vcs.get()
            const status = await ctx.vcs.status()
            const infoData = (info as { data?: { branch?: { current?: string } } })?.data ?? info
            const statusData = Array.isArray(status)
              ? status
              : (status as { data?: unknown[] })?.data
            const branch = String(
              (infoData as { branch?: { current?: string } })?.branch?.current ?? "",
            )
            return { dirty: Array.isArray(statusData) && statusData.length > 0, branch }
          } catch (error) {
            log("debug", "vcs status unavailable", { error: String(error) })
            return undefined
          }
        },
        isChildSession: async (sessionID) => {
          try {
            const session = (await ctx.session.get({ sessionID })) as {
              parentID?: string
              data?: { parentID?: string }
            }
            return Boolean(session.parentID ?? session.data?.parentID)
          } catch {
            return undefined
          }
        },
        parentSessionID: async (sessionID) => {
          try {
            const session = (await ctx.session.get({ sessionID })) as {
              parentID?: string
              data?: { parentID?: string }
            }
            return session.parentID ?? session.data?.parentID
          } catch {
            return undefined
          }
        },
        hasPendingInput: async (sessionID) => {
          try {
            const forms = await ctx.session.form.list({ sessionID })
            if (Array.isArray(forms) && forms.length > 0) return true
          } catch {
            // A host without forms is not a pending input.
          }
          try {
            const permissions = await ctx.permission.list({ sessionID })
            return Array.isArray(permissions) && permissions.length > 0
          } catch {
            return false
          }
        },
        submitPrompt: async (sessionID, text, delivery) => {
          await ctx.session.prompt({
            sessionID,
            text,
            delivery,
            metadata: { openfactories: { origin: "plugin" } },
          })
        },
        info: async (sessionID, text) => {
          await ctx.session.synthetic({
            sessionID,
            text,
            description: "Openfactories",
            resume: false,
          })
        },
        registryChanged: async () => {
          try {
            await ctx.skill.reload()
          } catch (error) {
            log("debug", "skill reload failed", { error: String(error) })
          }
        },
        debug,
      }

      try {
        const skillsResult = await ctx.skill.list()
        const skills = Array.isArray(skillsResult)
          ? skillsResult
          : Array.isArray(skillsResult?.data)
            ? skillsResult.data
            : []
        const pluginOptions = (ctx.options ?? {}) as Record<string, unknown>
        host.log("debug", "known skills", { count: skills.length })
        const core = new Openfactories(host, {
          debug,
          knownSkillIDs: skills.map((skill) => skill.id),
          maxBlockTokens:
            typeof pluginOptions.maxBlockTokens === "number"
              ? pluginOptions.maxBlockTokens
              : undefined,
          maxReminders:
            typeof pluginOptions.maxReminders === "number" ? pluginOptions.maxReminders : undefined,
          maxTraceEvents:
            typeof pluginOptions.maxTraceEvents === "number"
              ? pluginOptions.maxTraceEvents
              : undefined,
          samplePrompts: Array.isArray(pluginOptions.samplePrompts)
            ? pluginOptions.samplePrompts.filter(
                (value): value is string => typeof value === "string",
              )
            : undefined,
        })
        await core.initialize()

        await ctx.skill.transform((editor) => {
          for (const factory of core.factories()) {
            if (!factory.trusted || !factory.valid) continue
            if (editor.get(factory.id)) {
              host.log(
                "warn",
                `skill id collision: ${factory.id}; factory stays loadable by /factory only`,
              )
              continue
            }
            editor.add({
              id: Skill.ID.make(factory.id),
              name: Skill.Name.make(factory.name),
              description: factory.description,
              path: factory.source.path as Skill.Info["path"],
              content: factory.body,
              autoinvoke: factory.autoinvoke,
            })
          }
        })

        await ctx.command.transform((editor) => {
          editor.add({
            name: "factory",
            description: "Openfactories: load, inspect, pause, approve and mine factory playbooks",
            execute: async ({ sessionID, prompt, delivery }) => {
              try {
                const result = await core.command(prompt.text ?? "", sessionID)
                if (result.output) {
                  await ctx.session.synthetic({
                    sessionID,
                    text: result.output,
                    description: "Openfactories",
                    resume: false,
                  })
                }
                if (result.form) {
                  try {
                    const form = await ctx.session.form.create({
                      sessionID,
                      title: result.form.title,
                      fields: result.form.fields as never,
                    })
                    const timer = setTimeout(() => {
                      const pending = pendingForms.get(form.id)
                      if (!pending) return
                      pendingForms.delete(form.id)
                      void ctx.session
                        .prompt({
                          sessionID,
                          text: `${pending.prompt}\n\nThe interview form was not answered. Ask the eight questions in conversation.`,
                          delivery: "queue",
                          metadata: { openfactories: { origin: "plugin" } },
                        })
                        .catch(() => undefined)
                    }, 10 * 60_000)
                    timer.unref?.()
                    pendingForms.set(form.id, { sessionID, prompt: result.prompt ?? "", timer })
                    return
                  } catch (error) {
                    log("debug", "form API unavailable; using conversation", {
                      error: String(error),
                    })
                  }
                }
                if (result.prompt) {
                  await ctx.session.prompt({
                    sessionID,
                    text: result.prompt,
                    delivery: result.delivery ?? delivery,
                    metadata: { openfactories: { origin: "plugin" } },
                  })
                }
              } catch (error) {
                log("error", "factory command failed", { error: String(error) })
                await ctx.session
                  .synthetic({
                    sessionID,
                    text: `Openfactories command failed: ${String(error)}`,
                    description: "Openfactories",
                  })
                  .catch(() => undefined)
              }
            },
          })
        })

        await ctx.tool.transform((editor) => {
          editor.add({
            name: "factory_step",
            description:
              "Record progress on an active factory step. Use status attested when no machine check exists, and blocked to record a conflict between factories.",
            input: FACTORY_STEP_SCHEMA,
            execute: async (input, context) => {
              try {
                const value = input as FactoryStepInput
                const result = await core.factoryStep(
                  {
                    factory: value.factory,
                    step: Number(value.step),
                    status: value.status,
                    note: value.note,
                  },
                  context.sessionID,
                )
                return {
                  content: result.content,
                  metadata: result.isError ? { isError: true } : undefined,
                }
              } catch (error) {
                return {
                  content: `factory_step failed: ${String(error)}`,
                  metadata: { isError: true },
                }
              }
            },
          })
          editor.add({
            name: "factory_show",
            description:
              "Return the full playbook of an active factory and force a full injection on the next model call.",
            input: FACTORY_SHOW_SCHEMA,
            execute: async (input, context) => {
              try {
                const value = input as FactoryShowInput
                const result = await core.factoryShow({ factory: value.factory }, context.sessionID)
                return {
                  content: result.content,
                  metadata: result.isError ? { isError: true } : undefined,
                }
              } catch (error) {
                return {
                  content: `factory_show failed: ${String(error)}`,
                  metadata: { isError: true },
                }
              }
            },
          })
          editor.add({
            name: "factory_brief",
            description:
              "Return the steps and closing checks a subagent brief must carry. Use this before delegating work to a child session.",
            input: FACTORY_BRIEF_SCHEMA,
            execute: async (input, context) => {
              try {
                const value = input as FactoryShowInput
                const result = await core.factoryBrief(
                  { factory: value.factory },
                  context.sessionID,
                )
                return {
                  content: result.content,
                  metadata: result.isError ? { isError: true } : undefined,
                }
              } catch (error) {
                return {
                  content: `factory_brief failed: ${String(error)}`,
                  metadata: { isError: true },
                }
              }
            },
          })
        })

        const safe = async (name: string, fn: () => Promise<void>) => {
          try {
            await fn()
          } catch (error) {
            log("error", `${name} failed`, { error: String(error) })
          }
        }

        await ctx.session.hook("prompt", async (event) => {
          await safe("prompt hook", async () => {
            const metadata = event.metadata as { openfactories?: { origin?: string } } | undefined
            const origin = metadata?.openfactories?.origin === "plugin" ? "plugin" : "user"
            await core.handle({
              kind: "prompt",
              sessionID: String(event.sessionID),
              messageID: event.messageID ? String(event.messageID) : undefined,
              text: event.prompt.text,
              origin,
            })
          })
        })

        await ctx.session.hook("context", async (event) => {
          await safe("context hook", async () => {
            const injection = await core.contextInjection(String(event.sessionID))
            if (!injection) {
              delete event.tools.factory_step
              delete event.tools.factory_show
              delete event.tools.factory_brief
              return
            }
            // Last system block, re-applied on every agent-loop call.
            event.system.push({ type: "text", text: injection.text })
          })
        })

        await ctx.tool.hook("execute.before", async (event) => {
          await safe("tool before hook", async () => {
            const sessionID = String(event.sessionID)
            const callID = String(event.id)
            const input = event.input as Record<string, unknown> | undefined
            const command = typeof input?.command === "string" ? input.command : undefined
            const cwd = typeof input?.cwd === "string" ? input.cwd : projectRoot
            const tool = event.tool.toLowerCase()
            const shellTool =
              tool === "bash" || tool === "shell" || tool === "sh" || Boolean(command)
            if (shellTool && command) {
              rememberShellCall(shellCalls, callID, { command, cwd, sessionID })
              await core.handle({
                kind: "tool",
                sessionID,
                callID,
                tool: event.tool,
                phase: "before",
                paths: stringPaths(input),
                input,
              })
              await core.handle({ kind: "shell", sessionID, callID, command, cwd })
              return
            }
            await core.handle({
              kind: "tool",
              sessionID,
              callID,
              tool: event.tool,
              phase: "before",
              paths: stringPaths(input),
              input,
            })

            const nested = nestedCalls(input?.code)
            if (nested.length > 0) {
              const shells: { command: string; cwd: string }[] = []
              for (const [index, call] of nested.entries()) {
                const nestedID = `${callID}:nested:${index}`
                if ((call.tool === "bash" || call.tool === "shell") && call.command) {
                  shells.push({ command: call.command, cwd: projectRoot })
                  await core.handle({
                    kind: "shell",
                    sessionID,
                    callID: nestedID,
                    command: call.command,
                    cwd: projectRoot,
                  })
                }
                await core.handle({
                  kind: "tool",
                  sessionID,
                  callID: nestedID,
                  tool: call.tool,
                  phase: "before",
                  paths: call.path ? [call.path] : [],
                  input: { filePath: call.path, command: call.command },
                })
              }
              if (shells.length > 0) nestedShells.set(callID, shells)
            }
          })
        })

        await ctx.tool.hook("execute.after", async (event) => {
          await safe("tool after hook", async () => {
            const callID = String(event.id)
            const status = event.status
            const output =
              status === "completed"
                ? resultText(event.result)
                : String((event.error as { message?: string })?.message ?? "")
            const nested = nestedShells.get(callID)
            if (nested) {
              nestedShells.delete(callID)
              for (const [index, shell] of nested.entries()) {
                await core.handle({
                  kind: "result",
                  sessionID: String(event.sessionID),
                  callID: `${callID}:nested:${index}`,
                  command: shell.command,
                  exit: status === "completed" ? 0 : 1,
                  output,
                })
              }
            }
            const shell = shellCalls.get(callID)
            if (shell) {
              shellCalls.delete(callID)
              await core.handle({
                kind: "result",
                sessionID: String(event.sessionID),
                callID,
                command: shell.command,
                exit: resultExit(status, status === "completed" ? event.result : event.error),
                output,
              })
            }
          })
        })

        // Verified in @opencode/plugin 2.5.1: runs when the root session goes
        // idle, not after interruption, failure, or control-only work.
        await ctx.session.hook("experimental.idle", async (event) => {
          await safe("turn-end hook", async () => {
            await core.turnEnd(String(event.sessionID))
          })
        })

        const controller = new AbortController()
        void (async () => {
          try {
            for await (const event of ctx.event.subscribe({
              types: [
                "session.execution.started",
                "session.execution.interrupted",
                "session.compaction.ended",
                "session.deleted",
                "session.idle",
                "form.replied",
                "form.cancelled",
              ],
              signal: controller.signal,
            })) {
              const data = (
                event as {
                  data?: { sessionID?: string; id?: string; answer?: Record<string, unknown> }
                }
              ).data
              const sessionID = data?.sessionID
              if (!sessionID) continue
              if (event.type === "session.execution.started") {
                await safe("turn start", async () =>
                  core.handle({ kind: "turn", sessionID, phase: "start" }),
                )
              } else if (event.type === "session.execution.interrupted") {
                await safe("interruption", async () =>
                  core.handle({ kind: "turn", sessionID, phase: "end", outcome: "interrupted" }),
                )
              } else if (event.type === "session.compaction.ended") {
                await safe("compaction", async () => core.compaction(sessionID))
              } else if (event.type === "session.deleted") {
                await safe("session delete", async () => {
                  for (const [formID, pending] of pendingForms) {
                    if (pending.sessionID !== sessionID) continue
                    if (pending.timer) clearTimeout(pending.timer)
                    pendingForms.delete(formID)
                  }
                  forgetShellCalls(shellCalls, sessionID)
                  await core.forgetSession(sessionID)
                })
              } else if (event.type === "session.idle") {
                // Fallback for hosts where experimental.idle is unavailable.
                await safe("idle event", async () => core.turnEnd(sessionID))
              } else if (event.type === "form.replied" && data?.id) {
                const pending = pendingForms.get(data.id)
                if (!pending) continue
                pendingForms.delete(data.id)
                if (pending.timer) clearTimeout(pending.timer)
                const answer = data.answer ?? {}
                const answers = Object.entries(answer)
                  .map(
                    ([key, value]) =>
                      `- ${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`,
                  )
                  .join("\n")
                await safe("form reply", async () => {
                  await ctx.session.prompt({
                    sessionID: pending.sessionID,
                    text: `The user answered the interview form. Do not repeat the questions; use these answers to write the factory.\n\n${pending.prompt}\n\nInterview answers:\n${answers || "(no answers)"}`,
                    delivery: "steer",
                    metadata: { openfactories: { origin: "plugin" } },
                  })
                })
              } else if (event.type === "form.cancelled" && data?.id) {
                const pending = pendingForms.get(data.id)
                if (pending?.timer) clearTimeout(pending.timer)
                pendingForms.delete(data.id)
                if (pending) {
                  await core
                    .command("off metafactory-new", pending.sessionID)
                    .catch(() => undefined)
                }
              }
            }
          } catch (error) {
            if (!controller.signal.aborted)
              log("warn", "event subscription ended", { error: String(error) })
          }
        })()

        return () => {
          controller.abort()
          for (const pending of pendingForms.values()) {
            if (pending.timer) clearTimeout(pending.timer)
          }
          pendingForms.clear()
        }
      } catch (error) {
        log("error", "plugin setup failed", { error: String(error) })
      }
    },
  })
}

export default createV2Plugin()

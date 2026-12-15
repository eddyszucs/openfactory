import os from "node:os"
import { fileURLToPath } from "node:url"
import {
  type Hooks,
  type Plugin,
  type PluginInput,
  type PluginOptions,
  tool,
} from "@opencode-ai/plugin"
import { Openfactories } from "../core/openfactories.js"
import { gitStatus } from "../core/shell/shell.js"
import type { CoreHost } from "../core/types.js"

type Storage = Map<string, unknown>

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

function builtinFactoriesDir(): string {
  return fileURLToPath(new URL("../../factories/", import.meta.url))
}

function textParts(parts: unknown): string {
  if (!Array.isArray(parts)) return ""
  return parts
    .map((part) => {
      if (!part || typeof part !== "object") return ""
      if ((part as { type?: string }).type === "text")
        return String((part as { text?: unknown }).text ?? "")
      return ""
    })
    .join("\n")
}

function pathsFromArgs(args: unknown): string[] {
  if (!args || typeof args !== "object") return []
  const record = args as Record<string, unknown>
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

function memoryScan(storage: Storage, prefix: string, after?: string, limit = 100) {
  const keys = [...storage.keys()].filter((key) => key.startsWith(prefix)).sort()
  const start = after ? keys.findIndex((key) => key > after) : 0
  const index = start === -1 ? keys.length : start
  const slice = keys.slice(index, index + limit)
  // `next` is the last key in this page: the next call asks for keys after it.
  const next = index + limit < keys.length ? slice[slice.length - 1] : undefined
  return {
    entries: slice.map((key) => ({ key, value: storage.get(key) })),
    next,
  }
}

export function createV1Plugin(): Plugin {
  return async (input: PluginInput, options: PluginOptions = {}): Promise<Hooks> => {
    const projectRoot = input.worktree || input.directory || process.cwd()
    const debug = options.debug === true || process.env.OPENFACTORIES_DEBUG === "1"
    const storage: Storage = new Map()
    const shellCalls = new Map<string, TrackedShellCall>()
    const expectedPluginPrompts = new Set<string>()

    const log = (level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown) => {
      if (level === "debug" && !debug) return
      const suffix = fields === undefined ? "" : ` ${JSON.stringify(fields)}`
      const line = `[openfactories:v1] ${message}${suffix}`
      if (level === "error") console.error(line)
      else if (level === "warn") console.warn(line)
      else console.error(line)
    }

    const host: CoreHost = {
      project: { canonical: projectRoot, directory: input.directory || projectRoot },
      home: os.homedir(),
      builtinFactoriesDir: builtinFactoriesDir(),
      now: () => Date.now(),
      log,
      storage: {
        get: async (key) => storage.get(key),
        set: async (key, value) => {
          storage.set(key, value)
        },
        remove: async (key) => {
          storage.delete(key)
        },
        scan: async ({ prefix, after, limit }) => memoryScan(storage, prefix, after, limit ?? 100),
      },
      vcsStatus: async () => gitStatus(projectRoot),
      isChildSession: async (sessionID) => {
        try {
          const response = (await input.client.session.get({
            path: { id: sessionID },
          })) as unknown as {
            data?: { parentID?: string }
            parentID?: string
          }
          const session = response?.data ?? response
          return Boolean(session?.parentID)
        } catch {
          return undefined
        }
      },
      parentSessionID: async (sessionID) => {
        try {
          const response = (await input.client.session.get({
            path: { id: sessionID },
          })) as unknown as {
            data?: { parentID?: string }
            parentID?: string
          }
          const session = response?.data ?? response
          return session?.parentID
        } catch {
          return undefined
        }
      },
      hasPendingInput: async () => false,
      submitPrompt: async (sessionID, text) => {
        expectedPluginPrompts.add(`${sessionID}\u0000${text}`)
        await input.client.session.prompt({
          path: { id: sessionID },
          body: { parts: [{ type: "text", text }] },
        })
      },
      info: async (sessionID, text) => {
        try {
          await input.client.session.prompt({
            path: { id: sessionID },
            body: { parts: [{ type: "text", text }], noReply: true },
          })
        } catch (error) {
          log("debug", "cannot post informational message", { error: String(error) })
        }
      },
      debug,
    }

    let core: Openfactories
    try {
      const pluginOptions = options as Record<string, unknown>
      core = new Openfactories(host, {
        debug,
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
    } catch (error) {
      log("error", "core initialization failed; explicit use is unavailable", {
        error: String(error),
      })
      return {}
    }

    const sendCommandResult = async (
      sessionID: string,
      result: { output?: string; prompt?: string },
      output: { parts: unknown[] },
    ) => {
      const text = result.prompt ?? (result.output ? `Openfactories output:\n${result.output}` : "")
      if (!text) return
      expectedPluginPrompts.add(`${sessionID}\u0000${text}`)
      output.parts.splice(0, output.parts.length, { type: "text", text } as never)
    }

    return {
      config: async (config) => {
        const target = config as unknown as {
          command?: Record<string, { template: string; description?: string }>
        }
        target.command ??= {}
        target.command.factory = {
          template: "$ARGUMENTS",
          description: "Openfactories: load, inspect, pause, approve and mine factory playbooks",
        }
      },

      tool: {
        factory_step: tool({
          description:
            "Record progress on an active factory step. Use status attested when no machine check exists, and blocked to record a conflict between factories.",
          args: {
            factory: tool.schema
              .string()
              .optional()
              .describe("Factory id; required when more than one is active."),
            step: tool.schema.number().int().positive(),
            status: tool.schema.enum(["done", "attested", "blocked"]),
            note: tool.schema.string().optional(),
          },
          execute: async (args, context) => {
            const result = await core.factoryStep(
              {
                factory: args.factory,
                step: args.step,
                status: args.status,
                note: args.note,
              },
              context.sessionID,
            )
            return result.content
          },
        }),
        factory_show: tool({
          description:
            "Return the full playbook of an active factory and force a full injection on the next call.",
          args: {
            factory: tool.schema
              .string()
              .optional()
              .describe("Factory id; required when more than one is active."),
          },
          execute: async (args, context) => {
            const result = await core.factoryShow({ factory: args.factory }, context.sessionID)
            return result.content
          },
        }),
        factory_brief: tool({
          description:
            "Return the steps and closing checks a subagent brief must carry. Use this before delegating work to a child session.",
          args: {
            factory: tool.schema
              .string()
              .optional()
              .describe("Factory id; required when more than one is active."),
          },
          execute: async (args, context) => {
            const result = await core.factoryBrief({ factory: args.factory }, context.sessionID)
            return result.content
          },
        }),
      },

      "command.execute.before": async (command, output) => {
        if (command.command !== "factory" && command.command !== "/factory") return
        try {
          const result = await core.command(command.arguments ?? "", command.sessionID)
          await sendCommandResult(command.sessionID, result, output as { parts: unknown[] })
        } catch (error) {
          log("error", "factory command failed", { error: String(error) })
          output.parts.splice(0, output.parts.length, {
            type: "text",
            text: `Openfactories command failed: ${String(error)}`,
          } as never)
        }
      },

      "chat.message": async (message, output) => {
        try {
          const text = textParts(output.parts)
          const key = `${message.sessionID}\u0000${text}`
          const origin = expectedPluginPrompts.delete(key) ? "plugin" : "user"
          await core.handle({
            kind: "prompt",
            sessionID: message.sessionID,
            messageID: message.messageID,
            text,
            origin,
          })
        } catch (error) {
          log("error", "prompt hook failed", { error: String(error) })
        }
      },

      "experimental.chat.system.transform": async (event, output) => {
        try {
          if (!event.sessionID) return
          const injection = await core.contextInjection(event.sessionID)
          if (injection) output.system.push(injection.text)
        } catch (error) {
          log("error", "context hook failed", { error: String(error) })
        }
      },

      "tool.execute.before": async (event, output) => {
        try {
          const args = output.args as Record<string, unknown> | undefined
          const command = typeof args?.command === "string" ? args.command : undefined
          const cwd = typeof args?.cwd === "string" ? args.cwd : projectRoot
          const shellTool = event.tool === "bash" || event.tool === "shell" || Boolean(command)
          if (shellTool && command) {
            rememberShellCall(shellCalls, event.callID, {
              command,
              cwd,
              sessionID: event.sessionID,
            })
            await core.handle({
              kind: "tool",
              sessionID: event.sessionID,
              callID: event.callID,
              tool: event.tool,
              phase: "before",
              paths: pathsFromArgs(args),
              input: args,
            })
            await core.handle({
              kind: "shell",
              sessionID: event.sessionID,
              callID: event.callID,
              command,
              cwd,
            })
            return
          }
          await core.handle({
            kind: "tool",
            sessionID: event.sessionID,
            callID: event.callID,
            tool: event.tool,
            phase: "before",
            paths: pathsFromArgs(args),
            input: args,
          })
        } catch (error) {
          log("error", "tool before hook failed", { error: String(error) })
        }
      },

      "tool.execute.after": async (event, output) => {
        try {
          const shell = shellCalls.get(event.callID)
          if (!shell) return
          shellCalls.delete(event.callID)
          const metadata = output.metadata as Record<string, unknown> | undefined
          let exit = 0
          for (const key of ["exitCode", "exit", "code"]) {
            const value = metadata?.[key]
            if (typeof value === "number") {
              exit = value
              break
            }
          }
          await core.handle({
            kind: "result",
            sessionID: event.sessionID,
            callID: event.callID,
            command: shell.command,
            exit,
            output: output.output ?? "",
          })
        } catch (error) {
          log("error", "tool after hook failed", { error: String(error) })
        }
      },

      event: async ({ event }) => {
        try {
          const type = (event as { type?: string }).type ?? ""
          const properties = (event as { properties?: Record<string, unknown> }).properties ?? {}
          const sessionID = properties.sessionID as string | undefined
          if (!sessionID) return
          if (type === "session.idle") await core.turnEnd(sessionID)
          else if (type === "session.execution.started") {
            await core.handle({ kind: "turn", sessionID, phase: "start" })
          } else if (type === "session.deleted") {
            forgetShellCalls(shellCalls, sessionID)
            await core.forgetSession(sessionID)
          }
        } catch (error) {
          log("error", "event hook failed", { error: String(error) })
        }
      },
    }
  }
}

export default createV1Plugin()

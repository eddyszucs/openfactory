import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { createV2Plugin } from "../src/adapters/opencode-v2.js"
import { contentHash } from "../src/core/hash.js"
import { explicitFactory } from "./helpers.js"

interface FakeEditor<T> {
  list(): T[]
  get(id: string): T | undefined
  add(value: T): void
  update(id: string, update: (value: T) => void): void
  remove(id: string): void
}

function editor<T>(key: (value: T) => string): FakeEditor<T> {
  const values = new Map<string, T>()
  return {
    list: () => [...values.values()],
    get: (id) => values.get(id),
    add: (value) => {
      values.set(key(value), value)
    },
    update: (id, update) => {
      const value = values.get(id)
      if (value) update(value)
    },
    remove: (id) => {
      values.delete(id)
    },
  }
}

describe("V2 adapter against a fake context", () => {
  it("registers, loads explicitly and injects as the last system block", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-v2-"))
    const root = path.join(base, "repo")
    const factoryText = explicitFactory()
    const hash = contentHash(factoryText)
    await fs.mkdir(path.join(root, ".agents", "factories", "coding"), { recursive: true })
    await fs.writeFile(path.join(root, ".agents", "factories", "coding", "SKILL.md"), factoryText, "utf8")

    const storage = new Map<string, unknown>()
    storage.set("trust", { [root]: { coding: hash } })
    const hooks = new Map<string, (event: unknown) => Promise<void> | void>()
    const toolHooks = new Map<string, (event: unknown) => Promise<void> | void>()
    const prompts: { text: string; metadata?: unknown }[] = []
    const skills = editor<{ id: string; name: string; content: string; autoinvoke?: boolean }>((skill) => skill.id)
    const commands = new Map<string, { execute(input: unknown): Promise<void> }>()
    const tools = new Map<string, unknown>()

    const ctx = {
      app: { version: "test" },
      location: {
        directory: root,
        project: { id: "proj", directory: root, canonical: root },
      },
      options: {},
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => {
          storage.set(key, value)
        },
        remove: async (key: string) => {
          storage.delete(key)
        },
        scan: async ({ prefix, after, limit }: { prefix: string; after?: string; limit?: number }) => {
          const keys = [...storage.keys()].filter((key) => key.startsWith(prefix)).sort()
          const start = after ? keys.findIndex((key) => key > after) : 0
          const index = start === -1 ? keys.length : start
          const pageLimit = limit ?? 100
          const slice = keys.slice(index, index + pageLimit)
          return {
            entries: slice.map((key) => ({ key, value: storage.get(key) })),
            next: index + pageLimit < keys.length ? slice[slice.length - 1] : undefined,
          }
        },
      },
      skill: {
        list: async () => ({ location: { directory: root }, data: [] }),
        transform: async (callback: (editor: FakeEditor<unknown>) => void) => {
          callback(skills as never)
          return { dispose: async () => undefined }
        },
        reload: async () => undefined,
      },
      command: {
        transform: async (callback: (editor: { add(definition: unknown): void }) => void) => {
          callback({
            add: (definition) => {
              const command = definition as { name: string; execute(input: unknown): Promise<void> }
              commands.set(command.name, command)
            },
          })
          return { dispose: async () => undefined }
        },
      },
      tool: {
        transform: async (callback: (editor: { add(tool: unknown): void }) => void) => {
          callback({
            add: (tool) => {
              const value = tool as { name: string }
              tools.set(value.name, tool)
            },
          })
          return { dispose: async () => undefined }
        },
        hook: async (name: string, callback: (event: unknown) => Promise<void> | void) => {
          toolHooks.set(name, callback)
          return { dispose: async () => undefined }
        },
      },
      session: {
        hook: async (name: string, callback: (event: unknown) => Promise<void> | void) => {
          hooks.set(name, callback)
          return { dispose: async () => undefined }
        },
        prompt: async (input: { text: string; metadata?: unknown }) => {
          prompts.push({ text: input.text, metadata: input.metadata })
        },
        synthetic: async () => undefined,
        get: async () => ({ id: "s1" }),
        form: {
          create: async () => ({ id: "form-1" }),
          list: async () => [],
        },
      },
      permission: { list: async () => [] },
      vcs: {
        get: async () => ({ location: { directory: root }, data: { branch: { current: "main" } } }),
        status: async () => ({ location: { directory: root }, data: [] }),
      },
      event: {
        subscribe: async function* () {
          // No events in the fake host.
        },
      },
    }

    const plugin = createV2Plugin()
    const cleanup = await plugin.setup(ctx as never)
    try {
      expect([...skills.list()].map((skill) => skill.id)).toContain("coding")
      expect(tools.has("factory_step")).toBe(true)
      expect(tools.has("factory_show")).toBe(true)
      expect(tools.has("factory_brief")).toBe(true)

      const command = commands.get("factory")
      expect(command).toBeDefined()
      await command!.execute({ sessionID: "s1", prompt: { text: "coding" }, delivery: "steer" })
      expect(prompts).toHaveLength(1)

      const system: { type: "text"; text: string }[] = []
      await hooks.get("context")!({
        sessionID: "s1",
        system,
        messages: [],
        options: {},
        tools: { factory_step: {}, factory_show: {} },
      })
      expect(system).toHaveLength(1)
      expect(system[0]!.text).toContain('<factory id="coding"')

      await toolHooks.get("execute.before")!({
        tool: "edit",
        sessionID: "s1",
        id: "call-1",
        input: { filePath: "src/index.ts" },
        codemode: false,
        agent: "build",
        messageID: "m1",
      })
      await hooks.get("experimental.idle")!({ sessionID: "s1", background: [] })
    } finally {
      if (typeof cleanup === "function") await cleanup()
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  it("keeps consuming events after a form reply prompt rejects", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-v2-"))
    const root = path.join(base, "repo")
    await fs.mkdir(root, { recursive: true })

    const storage = new Map<string, unknown>()
    const hooks = new Map<string, (event: unknown) => Promise<void> | void>()
    const toolHooks = new Map<string, (event: unknown) => Promise<void> | void>()
    const prompts: { text: string; delivery?: string }[] = []
    const skills = editor<{ id: string; name: string; content: string; autoinvoke?: boolean }>((skill) => skill.id)
    const commands = new Map<string, { execute(input: unknown): Promise<void> }>()
    const tools = new Map<string, unknown>()

    let releaseEvents!: () => void
    const eventsReady = new Promise<void>((resolve) => {
      releaseEvents = resolve
    })
    let resolveReminder!: () => void
    let reminderTimer: ReturnType<typeof setTimeout> | undefined
    const reminder = new Promise<void>((resolve, reject) => {
      resolveReminder = resolve
      reminderTimer = setTimeout(
        () => reject(new Error("session.idle event was not handled after form.replied rejection")),
        2000,
      )
    })

    const ctx = {
      app: { version: "test" },
      location: {
        directory: root,
        project: { id: "proj", directory: root, canonical: root },
      },
      options: {},
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, value: unknown) => {
          storage.set(key, value)
        },
        remove: async (key: string) => {
          storage.delete(key)
        },
        scan: async ({ prefix, after, limit }: { prefix: string; after?: string; limit?: number }) => {
          const keys = [...storage.keys()].filter((key) => key.startsWith(prefix)).sort()
          const start = after ? keys.findIndex((key) => key > after) : 0
          const index = start === -1 ? keys.length : start
          const pageLimit = limit ?? 100
          const slice = keys.slice(index, index + pageLimit)
          return {
            entries: slice.map((key) => ({ key, value: storage.get(key) })),
            next: index + pageLimit < keys.length ? slice[slice.length - 1] : undefined,
          }
        },
      },
      skill: {
        list: async () => ({ location: { directory: root }, data: [] }),
        transform: async (callback: (editor: FakeEditor<unknown>) => void) => {
          callback(skills as never)
          return { dispose: async () => undefined }
        },
        reload: async () => undefined,
      },
      command: {
        transform: async (callback: (editor: { add(definition: unknown): void }) => void) => {
          callback({
            add: (definition) => {
              const command = definition as { name: string; execute(input: unknown): Promise<void> }
              commands.set(command.name, command)
            },
          })
          return { dispose: async () => undefined }
        },
      },
      tool: {
        transform: async (callback: (editor: { add(tool: unknown): void }) => void) => {
          callback({
            add: (tool) => {
              const value = tool as { name: string }
              tools.set(value.name, tool)
            },
          })
          return { dispose: async () => undefined }
        },
        hook: async (name: string, callback: (event: unknown) => Promise<void> | void) => {
          toolHooks.set(name, callback)
          return { dispose: async () => undefined }
        },
      },
      session: {
        hook: async (name: string, callback: (event: unknown) => Promise<void> | void) => {
          hooks.set(name, callback)
          return { dispose: async () => undefined }
        },
        prompt: async (input: { text: string; delivery?: string }) => {
          prompts.push({ text: input.text, delivery: input.delivery })
          if (input.text.startsWith("The user answered the interview form.")) {
            throw new Error("session is gone")
          }
          resolveReminder()
        },
        synthetic: async () => undefined,
        get: async () => ({ id: "s1" }),
        form: {
          create: async () => ({ id: "form-1" }),
          list: async () => [],
        },
      },
      permission: { list: async () => [] },
      vcs: {
        get: async () => ({ location: { directory: root }, data: { branch: { current: "main" } } }),
        status: async () => ({ location: { directory: root }, data: [] }),
      },
      event: {
        subscribe: async function* () {
          await eventsReady
          yield {
            type: "form.replied",
            data: { sessionID: "s1", id: "form-1", answer: { job: "release", scope: "release" } },
          }
          yield { type: "session.idle", data: { sessionID: "s1" } }
        },
      },
    }

    const plugin = createV2Plugin()
    const cleanup = await plugin.setup(ctx as never)
    try {
      const command = commands.get("factory")
      expect(command).toBeDefined()
      await command!.execute({ sessionID: "s1", prompt: { text: "new" }, delivery: "steer" })
      releaseEvents()
      await reminder
      expect(prompts.some((prompt) => prompt.text.startsWith("The user answered the interview form."))).toBe(true)
      expect(prompts.some((prompt) => prompt.text !== "" && !prompt.text.startsWith("The user answered the interview form."))).toBe(true)
    } finally {
      if (reminderTimer) clearTimeout(reminderTimer)
      if (typeof cleanup === "function") await cleanup()
      await fs.rm(base, { recursive: true, force: true })
    }
  })
})

import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type HostDaemon, startHostDaemon } from "../src/adapters/host/daemon.js"
import { MAX_BODY_BYTES } from "../src/adapters/host/protocol.js"
import { createFileStorage } from "../src/adapters/host/storage.js"
import { parseObserved } from "../src/adapters/host/validate.js"
import { canonicalKey } from "../src/core/paths.js"
import { explicitFactory, writeGlobalFactory } from "./helpers.js"

const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop()
    if (fn) await fn().catch(() => undefined)
  }
})

async function workspace(): Promise<{ root: string; home: string; base: string }> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-host-"))
  const root = path.join(base, "repo")
  const home = path.join(base, "home")
  await fs.mkdir(root, { recursive: true })
  await fs.mkdir(home, { recursive: true })
  cleanup.push(async () => fs.rm(base, { recursive: true, force: true }))
  return { root, home, base }
}

async function daemonFor(
  factory = true,
): Promise<{ daemon: HostDaemon; root: string; home: string }> {
  const { root, home } = await workspace()
  if (factory) await writeGlobalFactory(home, "coding", explicitFactory())
  const daemon = await startHostDaemon({
    root,
    home,
    token: "test-token",
    port: 0,
    version: "test",
  })
  cleanup.push(async () => daemon.close())
  return { daemon, root, home }
}

async function post(
  daemon: HostDaemon,
  route: string,
  body: unknown,
  token = daemon.token,
): Promise<{ status: number; json: any }> {
  const response = await fetch(`${daemon.url}${route}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })
  return { status: response.status, json: await response.json() }
}

function rawRequest(
  port: number,
  payload: string,
  timeoutMs = 1000,
): Promise<{ data: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1")
    let data = ""
    let settled = false
    const finish = (timedOut: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ data, timedOut })
    }
    const timer = setTimeout(() => finish(true), timeoutMs)
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(payload))
    socket.on("data", (chunk: string) => {
      data += chunk
    })
    socket.on("end", () => finish(false))
    socket.on("close", () => finish(false))
    socket.on("error", () => finish(false))
  })
}

describe("Claude host daemon", () => {
  it("requires the bearer token and reports health", async () => {
    const { daemon } = await daemonFor()
    const rejected = await fetch(`${daemon.url}/health`, {
      headers: { authorization: "Bearer wrong" },
    })
    expect(rejected.status).toBe(401)

    const health = await fetch(`${daemon.url}/health`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    })
    expect(health.status).toBe(200)
    const payload = (await health.json()) as any
    expect(payload.ok).toBe(true)
    expect(payload.version).toBe("test")
    expect(payload.projects).toHaveLength(1)
  })

  it("keeps serving when a request fails outside the route try", async () => {
    const { daemon } = await daemonFor()
    const unhandled: string[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(String(reason))
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      const malformed = await rawRequest(
        daemon.port,
        "GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer test-token\r\nConnection: close\r\n\r\n",
      )
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(unhandled).toEqual([])
      expect(malformed.timedOut).toBe(false)
      expect(malformed.data).toContain("HTTP/1.1 500")

      const health = await fetch(`${daemon.url}/health`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      })
      expect(health.status).toBe(200)
      expect(((await health.json()) as any).ok).toBe(true)
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("loads a global factory, injects it, and returns a closing-step reminder", async () => {
    const { daemon } = await daemonFor()

    const command = await post(daemon, "/command", { sessionID: "s1", args: "coding" })
    expect(command.status).toBe(200)
    expect(command.json.result.prompt).toContain("coding factory")

    const injection = await post(daemon, "/inject", {
      sessionID: "s1",
      projectDirectory: daemon.projectRoot,
    })
    expect(injection.json.injection.activeFactoryIDs).toContain("coding")
    expect(injection.json.injection.text).toContain('<factory id="coding"')

    const end = await post(daemon, "/turn-end", { sessionID: "s1" })
    expect(end.status).toBe(200)
    expect(end.json.reminder).toContain("closing")
  })

  it("releases in-memory session state at session end while keeping the persisted ledger", async () => {
    const { daemon, root, home } = await daemonFor()
    await post(daemon, "/command", { sessionID: "s1", args: "coding" })
    const injection = await post(daemon, "/inject", {
      sessionID: "s1",
      projectDirectory: daemon.projectRoot,
    })
    expect(injection.json.injection.activeFactoryIDs).toContain("coding")
    expect(daemon.core.getLedger("s1")).toBeDefined()
    const projectHash = createHash("sha256")
      .update(canonicalKey(root), "utf8")
      .digest("hex")
      .slice(0, 16)
    const ledgerFile = path.join(
      home,
      ".config",
      "openfactories",
      "host",
      projectHash,
      "ledger",
      "s1.json",
    )
    await expect(fs.access(ledgerFile)).resolves.toBeUndefined()

    const end = await post(daemon, "/session-end", { sessionID: "s1" })
    expect(end.status).toBe(200)
    expect(daemon.core.getLedger("s1")).toBeUndefined()
    await expect(fs.access(ledgerFile)).resolves.toBeUndefined()

    await daemon.close()
    const restarted = await startHostDaemon({
      root,
      home,
      token: "test-token",
      port: 0,
      version: "test",
    })
    cleanup.push(async () => restarted.close())
    const restored = await post(restarted, "/inject", {
      sessionID: "s1",
      projectDirectory: restarted.projectRoot,
    })
    expect(restored.status).toBe(200)
    expect(restored.json.injection.activeFactoryIDs).toContain("coding")
    expect(restored.json.injection.text).toContain('<factory id="coding"')
  })

  it("routes tool calls and rejects a child session", async () => {
    const { daemon } = await daemonFor()
    await post(daemon, "/command", { sessionID: "s1", args: "coding" })

    const step = await post(daemon, "/tool/factory_step", {
      sessionID: "s1",
      input: { step: 1, status: "done" },
    })
    expect(step.status).toBe(200)
    expect(step.json.content).toContain("Recorded step 1")
    expect(step.json.isError).toBeUndefined()

    const invalid = await post(daemon, "/tool/factory_step", {
      sessionID: "s1",
      input: { step: 99, status: "done" },
    })
    expect(invalid.json.isError).toBe(true)

    const child = await post(daemon, "/tool/factory_step", {
      sessionID: "s1#agent:agent-1",
      input: { step: 1, status: "done" },
    })
    expect(child.status).toBe(400)
    expect(child.json.error).toContain("child")
  })

  it("keeps the project directory anchored at the root across requests", async () => {
    const { daemon, root } = await daemonFor()
    const outside = path.join(path.dirname(root), "outside")
    await fs.mkdir(outside, { recursive: true })

    const rejected = await post(daemon, "/session-start", {
      sessionID: "s-outside",
      projectDirectory: outside,
    })
    expect(rejected.status).toBe(200)
    expect(daemon.core.host.project.directory).toBe(daemon.projectRoot)

    const nested = path.join(root, "sub")
    await fs.mkdir(nested, { recursive: true })
    const inside = await post(daemon, "/session-start", {
      sessionID: "s-inside",
      projectDirectory: nested,
    })
    expect(inside.status).toBe(200)
    expect(daemon.core.host.project.directory).toBe(daemon.projectRoot)
  })

  it("caps a request body at 1 MiB", async () => {
    const { daemon } = await daemonFor()
    const response = await fetch(`${daemon.url}/event`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${daemon.token}`,
      },
      body: "x".repeat(MAX_BODY_BYTES + 1),
    })
    expect(response.status).toBe(413)
  })

  it("stops reading an oversized streaming body without waiting for the rest", async () => {
    const { daemon } = await daemonFor()
    const declaredLength = 10 * 1024 * 1024
    const header =
      "POST /event HTTP/1.1\r\n" +
      "Host: 127.0.0.1\r\n" +
      `Authorization: Bearer ${daemon.token}\r\n` +
      "Content-Type: application/json\r\n" +
      `Content-Length: ${declaredLength}\r\n` +
      "Connection: close\r\n\r\n"
    let socket: net.Socket | undefined
    let timer: NodeJS.Timeout | undefined
    try {
      const started = Date.now()
      const response = await new Promise<{ data: string; closed: boolean; timedOut: boolean }>(
        (resolve) => {
          const s = net.connect(daemon.port, "127.0.0.1")
          socket = s
          let data = ""
          let settled = false
          const finish = (closed: boolean, timedOut: boolean): void => {
            if (settled) return
            settled = true
            if (timer) clearTimeout(timer)
            timer = undefined
            s.destroy()
            resolve({ data, closed, timedOut })
          }
          timer = setTimeout(() => finish(false, true), 2_000)
          s.setEncoding("utf8")
          s.on("connect", () => {
            s.write(header)
            s.write("x".repeat(MAX_BODY_BYTES + 1))
            // Deliberately keep the stream open without sending the rest of the body.
          })
          s.on("data", (chunk: string) => {
            data += chunk
          })
          s.on("end", () => finish(true, false))
          s.on("close", () => finish(true, false))
          s.on("error", () => finish(true, false))
        },
      )
      const elapsed = Date.now() - started
      expect(response.timedOut).toBe(false)
      expect(elapsed).toBeLessThan(2_000)
      expect(response.closed || response.data.includes(" 413 ")).toBe(true)
    } finally {
      if (timer) clearTimeout(timer)
      socket?.destroy()
    }
  })

  it("validates an observed event before it reaches the core", async () => {
    const { daemon } = await daemonFor()
    const bad = await post(daemon, "/event", {
      kind: "prompt",
      sessionID: "s1",
      text: "hi",
      origin: "nobody",
    })
    expect(bad.status).toBe(400)

    const good = await post(daemon, "/event", {
      kind: "prompt",
      sessionID: "s1",
      text: "hi",
      origin: "user",
    })
    expect(good.status).toBe(200)
  })

  it("writes project skills only when skill generation is enabled", async () => {
    const { root, home } = await workspace()
    await writeGlobalFactory(home, "coding", explicitFactory())
    const daemon = await startHostDaemon({
      root,
      home,
      token: "skills-token",
      port: 0,
      generateSkills: true,
    })
    cleanup.push(async () => daemon.close())
    const generated = path.join(root, ".claude", "skills", "coding", "SKILL.md")
    expect(await fs.readFile(generated, "utf8")).toContain("## Steps")

    const second = await workspace()
    await writeGlobalFactory(second.home, "coding", explicitFactory())
    const plain = await startHostDaemon({
      root: second.root,
      home: second.home,
      token: "plain-token",
      port: 0,
    })
    cleanup.push(async () => plain.close())
    await expect(
      fs.access(path.join(second.root, ".claude", "skills", "coding", "SKILL.md")),
    ).rejects.toThrow()
  })

  it("writes discovery data and removes it on close", async () => {
    const { daemon, root } = await daemonFor()
    const discovery = path.join(root, ".claude", "openfactories", "daemon.json")
    const value = JSON.parse(await fs.readFile(discovery, "utf8")) as {
      port: number
      token: string
      pid: number
    }
    expect(value.port).toBe(daemon.port)
    expect(value.token).toBe(daemon.token)
    expect(value.pid).toBeGreaterThan(0)

    await daemon.close()
    await expect(fs.access(discovery)).rejects.toThrow()
  })

  it("resolves close with a stuck socket and removes discovery", async () => {
    const { daemon, root } = await daemonFor()
    const discovery = path.join(root, ".claude", "openfactories", "daemon.json")
    let socket: net.Socket | undefined
    cleanup.push(async () => {
      socket?.destroy()
    })
    try {
      socket = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect(daemon.port, "127.0.0.1", () => {
          s.write(
            "POST /event HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer test-token\r\n" +
              'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{"partial":',
          )
          resolve(s)
        })
        s.once("error", reject)
      })
      await new Promise((resolve) => setTimeout(resolve, 50))

      const started = Date.now()
      await daemon.close()
      expect(Date.now() - started).toBeLessThan(4_000)
      await expect(fs.access(discovery)).rejects.toThrow()
    } finally {
      socket?.destroy()
    }
  }, 5_000)
})

describe("Claude host storage", () => {
  it("scans lexicographically with a cursor and encodes child session ids", async () => {
    const { root } = await workspace()
    const storage = createFileStorage({ root: path.join(root, ".state") })
    await storage.set("ledger/b", { value: "b" })
    await storage.set("ledger/a", { value: "a" })
    await storage.set("ledger/c", { value: "c" })
    await storage.set("ledger/parent#agent:child", { value: "child" })
    await storage.set("trust", { project: { coding: "hash" } })

    const first = await storage.scan!({ prefix: "ledger/", limit: 2 })
    expect(first.entries.map((entry) => entry.key)).toEqual(["ledger/a", "ledger/b"])
    expect(first.next).toBe("ledger/b")

    const second = await storage.scan!({ prefix: "ledger/", limit: 10, after: first.next })
    expect(second.entries.map((entry) => entry.key)).toEqual([
      "ledger/c",
      "ledger/parent#agent:child",
    ])
    expect(second.entries[1]?.value).toEqual({ value: "child" })
    expect(second.next).toBeUndefined()

    expect(await storage.get("ledger/parent#agent:child")).toEqual({ value: "child" })
    expect(await storage.get("trust")).toEqual({ project: { coding: "hash" } })

    await storage.remove("ledger/a")
    expect(await storage.get("ledger/a")).toBeUndefined()
  })
})

describe("Claude host event validation", () => {
  it("rejects malformed events and strips unknown fields", () => {
    expect(
      parseObserved({ kind: "prompt", sessionID: "s1", text: "hi", origin: "other" }),
    ).toHaveProperty("error")
    expect(
      parseObserved({ kind: "tool", sessionID: "s1", callID: "c", tool: "Read", phase: "later" }),
    ).toHaveProperty("error")
    const parsed = parseObserved({
      kind: "tool",
      sessionID: "s1",
      callID: "c",
      tool: "Read",
      phase: "before",
      paths: ["src/a.ts"],
      extra: true,
    })
    expect(parsed).toEqual({
      event: {
        kind: "tool",
        sessionID: "s1",
        callID: "c",
        tool: "Read",
        phase: "before",
        paths: ["src/a.ts"],
      },
    })
  })
})

import type { ChildProcess } from "node:child_process"
import { promises as fs, writeFileSync } from "node:fs"
import http from "node:http"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  acquireDaemonLock,
  discoveryPath,
  ensureDaemon,
  lockPath,
  releaseDaemonLock,
  requestJson,
} from "../src/adapters/codex/discovery.js"
import { canonicalKey } from "../src/core/paths.js"
import { cleanup, workspace } from "./helpers.js"

async function startHealthServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((request, response) => {
    response.setHeader("connection", "close")
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ ok: true }))
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("health server has no port")
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  }
}

async function writeStaleLock(dataDirectory: string): Promise<void> {
  await fs.mkdir(dataDirectory, { recursive: true })
  const lock = lockPath(dataDirectory)
  await fs.writeFile(lock, "999999", "utf8")
  const old = new Date(Date.now() - 60_000)
  await fs.utimes(lock, old, old)
}

describe("Codex daemon discovery and lock", () => {
  it("reclaims a stale daemon lock but does not steal a fresh one", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "lock-data")
    const lock = lockPath(data)
    try {
      await writeStaleLock(data)

      expect(await acquireDaemonLock(data)).toBe(true)
      expect(await fs.readFile(lock, "utf8")).toBe(String(process.pid))
      await releaseDaemonLock(data)

      await fs.mkdir(data, { recursive: true })
      await fs.writeFile(lock, "123", "utf8")
      expect(await acquireDaemonLock(data)).toBe(false)
      expect(await fs.readFile(lock, "utf8")).toBe("123")
    } finally {
      await cleanup(base)
    }
  })

  it("spawns a daemon when a stale lock is present", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "spawn-data")
    const server = await startHealthServer()
    let spawned = 0
    try {
      await writeStaleLock(data)

      const result = await ensureDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        timeoutMs: 2_000,
        spawnDaemon: (context) => {
          spawned += 1
          writeFileSync(
            discoveryPath(context.dataDirectory),
            JSON.stringify({
              port: server.port,
              token: "test-token",
              pid: process.pid,
              project: canonicalKey(context.projectDirectory),
              dataDirectory: context.dataDirectory,
              startedAt: Date.now(),
              version: "test",
            }),
            "utf8",
          )
          return {} as unknown as ChildProcess
        },
      })

      expect(spawned).toBe(1)
      expect(result.spawned).toBe(true)
      expect(result.discovery?.port).toBe(server.port)
      await expect(fs.stat(lockPath(data))).rejects.toThrow()
    } finally {
      await server.close()
      await cleanup(base)
    }
  })

  it("does not spawn a daemon while the lock is fresh", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "fresh-data")
    let spawned = 0
    try {
      await fs.mkdir(data, { recursive: true })
      await fs.writeFile(lockPath(data), "123", "utf8")

      const result = await ensureDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        timeoutMs: 150,
        spawnDaemon: () => {
          spawned += 1
          return undefined
        },
      })

      expect(spawned).toBe(0)
      expect(result).toEqual({ discovery: undefined, spawned: false })
      expect(await fs.readFile(lockPath(data), "utf8")).toBe("123")
    } finally {
      await cleanup(base)
    }
  })

  it("resolves a normal fast request", async () => {
    const server = await startHealthServer()
    try {
      const response = await requestJson(`http://127.0.0.1:${server.port}/health`, {
        timeoutMs: 1_000,
      })
      expect(response.status).toBe(200)
      expect(response.body).toEqual({ ok: true })
    } finally {
      await server.close()
    }
  })

  it("enforces a total deadline when a response keeps trickling chunks", async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" })
      const trickle = setInterval(() => {
        response.write(" ")
      }, 50)
      const finish = setTimeout(() => {
        clearInterval(trickle)
        response.end('{"ok":true}')
      }, 600)
      response.on("close", () => {
        clearInterval(trickle)
        clearTimeout(finish)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("trickle server has no port")
    try {
      const started = Date.now()
      await expect(
        requestJson(`http://127.0.0.1:${address.port}/`, { timeoutMs: 200 }),
      ).rejects.toThrow(/timed out/i)
      expect(Date.now() - started).toBeLessThan(1_000)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    }
  })
})

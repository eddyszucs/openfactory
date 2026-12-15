import { promises as fs } from "node:fs"
import path from "node:path"
import { isInside } from "../../core/paths.js"
import type { CoreHost } from "../../core/types.js"

type Storage = CoreHost["storage"]

const WRITE_WARNING_COOLDOWN_MS = 5 * 60_000

function safeSegment(segment: string): string {
  return encodeURIComponent(segment).replaceAll("%2F", "_").replaceAll("%5C", "_")
}

function keyToFile(root: string, key: string): string {
  const rawSegments = key.split("/").filter(Boolean)
  if (rawSegments.some((segment) => segment === "." || segment === "..")) {
    throw new Error(`storage key contains a traversal segment: ${key}`)
  }
  const segments = rawSegments.map(safeSegment)
  const file = path.join(root, ...segments) + ".json"
  if (!isInside(root, file)) throw new Error(`storage key escapes storage root: ${key}`)
  return file
}

function fileToKey(root: string, file: string): string {
  const relative = path.relative(root, file).replaceAll("\\", "/")
  const withoutExtension = relative.endsWith(".json") ? relative.slice(0, -".json".length) : relative
  return withoutExtension
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    .join("/")
}

async function listJsonFiles(root: string, directory = root, output: string[] = []): Promise<string[]> {
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch {
    return output
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) await listJsonFiles(root, full, output)
    else if (entry.isFile() && entry.name.endsWith(".json")) output.push(full)
  }
  return output
}

/**
 * Create the state directory. When the user opts into a project-local store,
 * keep the generated files out of the repository's diff.
 */
async function refuseSymlinkedStateDirectory(root: string): Promise<void> {
  let stats
  try {
    stats = await fs.lstat(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  if (stats.isSymbolicLink()) throw new Error(`refusing symlinked state directory: ${root}`)
}

export async function ensureStateDirectory(root: string, projectDirectory?: string): Promise<void> {
  await refuseSymlinkedStateDirectory(root)
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  await refuseSymlinkedStateDirectory(root)
  if (process.platform !== "win32") await fs.chmod(root, 0o700).catch(() => undefined)
  if (!projectDirectory || !isInside(projectDirectory, root)) return
  const ignore = path.join(root, ".gitignore")
  await fs.writeFile(ignore, "*\n", "utf8").catch(() => undefined)
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  await fs.writeFile(temporary, text, { encoding: "utf8", mode: 0o600 })
  try {
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined)
    throw error
  }
}

/**
 * File-backed JSON storage with an in-memory mirror. The mirror is
 * authoritative for this process, which keeps the core working in a read-only
 * sandbox: failed writes warn at most once per cooldown with a failure count,
 * and the ledger lives until the daemon exits (OF-15).
 */
export class FileStorage implements Storage {
  readonly root: string
  private readonly cache = new Map<string, unknown>()
  private readonly loaded = new Set<string>()
  private writeFailures = 0
  private lastWriteWarningAt = Number.NEGATIVE_INFINITY
  private readonly onWarning?: (message: string, fields?: unknown) => void

  constructor(root: string, onWarning?: (message: string, fields?: unknown) => void) {
    this.root = root
    this.onWarning = onWarning
  }

  async get(key: string): Promise<unknown | undefined> {
    const file = keyToFile(this.root, key)
    if (this.cache.has(key)) return this.cache.get(key)
    if (this.loaded.has(key)) return undefined
    this.loaded.add(key)
    try {
      const text = await fs.readFile(file, "utf8")
      const value: unknown = JSON.parse(text)
      this.cache.set(key, value)
      return value
    } catch {
      return undefined
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    const file = keyToFile(this.root, key)
    this.cache.set(key, value)
    this.loaded.add(key)
    try {
      await writeAtomic(file, JSON.stringify(value))
    } catch (error) {
      this.warnWriteFailure(`cannot write ${key} under ${this.root}; keeping it in memory for this daemon`, error)
    }
  }

  async remove(key: string): Promise<void> {
    const file = keyToFile(this.root, key)
    this.cache.delete(key)
    this.loaded.add(key)
    await fs.unlink(file).catch(() => undefined)
  }

  async scan(options: { prefix: string; limit?: number; after?: string }): Promise<{
    entries: { key: string; value: unknown }[]
    next?: string
  }> {
    const limit = options.limit ?? 100
    const keys = new Set<string>(this.cache.keys())
    for (const file of await listJsonFiles(this.root)) keys.add(fileToKey(this.root, file))
    const matching = [...keys].filter((key) => key.startsWith(options.prefix)).sort()
    const start = options.after ? matching.findIndex((key) => key > options.after!) : 0
    const index = start === -1 ? matching.length : start
    const slice = matching.slice(index, index + limit)
    const entries: { key: string; value: unknown }[] = []
    for (const key of slice) {
      entries.push({ key, value: await this.get(key) })
    }
    // `next` is the last key in this page: the next call asks for keys after it.
    const next = index + limit < matching.length ? slice[slice.length - 1] : undefined
    return { entries, next }
  }

  private warnWriteFailure(message: string, error: unknown): void {
    this.writeFailures += 1
    const now = Date.now()
    if (this.writeFailures > 1 && now - this.lastWriteWarningAt < WRITE_WARNING_COOLDOWN_MS) return
    this.lastWriteWarningAt = now
    const failures = this.writeFailures
    this.onWarning?.(`${message} (${failures} failure${failures === 1 ? "" : "s"})`, {
      error: String(error),
      failures,
    })
  }
}

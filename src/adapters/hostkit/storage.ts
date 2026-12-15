import { type Dirent, promises as fs, type Stats } from "node:fs"
import path from "node:path"
import { isInside } from "../../core/paths.js"
import type { CoreHost } from "../../core/types.js"

/**
 * Shared file-backed storage for host daemons.
 *
 * Keys map to files under `root`:
 *
 *   trust              -> trust.json
 *   ledger/<sessionID> -> ledger/<encoded sessionID>.json
 *
 * Session ids can contain `#agent:` for a synthetic child, so each key segment
 * is percent-encoded. Writes go to a sibling temp file and are renamed into
 * place, because several sessions can share one daemon.
 */

type Storage = CoreHost["storage"]
type ScanResult = Awaited<ReturnType<NonNullable<Storage["scan"]>>>

export function encodeStorageSegment(segment: string): string {
  return encodeURIComponent(segment).replaceAll("*", "%2A")
}

export function decodeStorageSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** Split a storage key into segments and reject traversal segments. */
export function storageKeySegments(key: string): string[] {
  const segments = key.split("/").filter((segment) => segment !== "")
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error(`storage key contains a traversal segment: ${key}`)
  }
  return segments
}

function missingPath(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      ["ENOENT", "ENOTDIR"].includes(String(error.code)),
  )
}

/** Reject any existing symlink component between the storage root and its target. */
export async function assertNoSymlinkComponents(root: string, target: string): Promise<void> {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`storage path escapes state root: ${target}`)
  }
  const segments = relative.split(path.sep).filter((segment) => segment !== "")
  let current = resolvedRoot
  for (const segment of ["", ...segments]) {
    if (segment !== "") current = path.join(current, segment)
    let stats: Stats
    try {
      stats = await fs.lstat(current)
    } catch (error) {
      if (missingPath(error)) return
      throw error
    }
    if (stats.isSymbolicLink()) {
      throw new Error(`storage path contains a symlink: ${current}`)
    }
  }
}

export function storageKeyToRelative(
  key: string,
  encodeSegment: (segment: string) => string = encodeStorageSegment,
): string {
  if (!key.trim()) throw new Error("storage key is empty")
  const segments = storageKeySegments(key)
  return `${segments.map(encodeSegment).join(path.sep)}.json`
}

export function relativeToStorageKey(relative: string): string {
  const withoutExtension = relative.endsWith(".json")
    ? relative.slice(0, -".json".length)
    : relative
  return withoutExtension
    .split(path.sep)
    .filter((segment) => segment !== "")
    .map(decodeStorageSegment)
    .join("/")
}

async function collectFiles(directory: string): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await collectFiles(full)))
    else if (entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith(".tmp-"))
      files.push(full)
  }
  return files
}

export interface FileStorageOptions {
  root: string
  log?: (level: "debug" | "info" | "warn" | "error", message: string, fields?: unknown) => void
  encodeSegment?: (segment: string) => string
}

export function createFileStorage(options: FileStorageOptions): Storage {
  const root = path.resolve(options.root)
  const log = options.log ?? (() => undefined)
  const encodeSegment = options.encodeSegment ?? encodeStorageSegment

  const fileFor = (key: string) => {
    const file = path.join(root, storageKeyToRelative(key, encodeSegment))
    if (!isInside(root, file)) {
      log("warn", "storage key escapes state root", { key })
      throw new Error(`storage key escapes state root: ${key}`)
    }
    return file
  }

  return {
    get: async (key) => {
      const target = fileFor(key)
      await assertNoSymlinkComponents(root, target)
      try {
        const text = await fs.readFile(target, "utf8")
        return JSON.parse(text) as unknown
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
        if (error instanceof SyntaxError) {
          log("warn", "storage value is not valid JSON", { key })
          return undefined
        }
        throw error
      }
    },

    set: async (key, value) => {
      const target = fileFor(key)
      await assertNoSymlinkComponents(root, target)
      const directory = path.dirname(target)
      await fs.mkdir(directory, { recursive: true })
      const temporary = path.join(
        directory,
        `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      )
      const body = JSON.stringify(value, null, 2)
      try {
        await fs.writeFile(temporary, body, { encoding: "utf8", mode: 0o600 })
        await fs.rename(temporary, target)
      } catch (error) {
        await fs.rm(temporary, { force: true }).catch(() => undefined)
        throw error
      }
    },

    remove: async (key) => {
      const target = fileFor(key)
      await assertNoSymlinkComponents(root, target)
      await fs.rm(target, { force: true })
    },

    scan: async ({
      prefix,
      limit = 100,
      after,
    }: {
      prefix: string
      limit?: number
      after?: string
    }): Promise<ScanResult> => {
      const files = await collectFiles(root)
      const keys = files
        .map((file) => relativeToStorageKey(path.relative(root, file)))
        .filter((key) => key.startsWith(prefix))
        .sort()
      const start = after ? keys.findIndex((key) => key > after) : 0
      const index = start === -1 ? keys.length : start
      const page = keys.slice(index, index + limit)
      const entries: { key: string; value: unknown }[] = []
      for (const key of page) {
        const target = fileFor(key)
        const value = await assertNoSymlinkComponents(root, target)
          .then(() => fs.readFile(target, "utf8"))
          .then((text) => JSON.parse(text) as unknown)
          .catch(() => undefined)
        entries.push({ key, value })
      }
      // `next` is the last key in this page: the next call asks for keys after it.
      const next = index + limit < keys.length ? page[page.length - 1] : undefined
      return { entries, next }
    },
  }
}

export async function refuseSymlinkedStateDirectory(root: string): Promise<void> {
  let stats: Stats
  try {
    stats = await fs.lstat(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  if (stats.isSymbolicLink()) throw new Error(`refusing symlinked state directory: ${root}`)
}

export interface StateDirectoryOptions {
  writeGitignore?: boolean
}

/**
 * Create the state directory with hardened permissions. `writeGitignore`
 * defaults to true; a project-local store passes false when it should not
 * touch the repository diff.
 */
export async function prepareStateDirectory(
  root: string,
  options: StateDirectoryOptions = {},
): Promise<void> {
  await refuseSymlinkedStateDirectory(root)
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  await refuseSymlinkedStateDirectory(root)
  if (process.platform !== "win32") await fs.chmod(root, 0o700).catch(() => undefined)
  if (options.writeGitignore === false) return
  const ignore = path.join(root, ".gitignore")
  await fs.writeFile(ignore, "*\n", "utf8").catch(() => undefined)
}

/** Create the state directory and keep generated state out of the user's diff. */
export async function ensureStateDirectory(root: string): Promise<void> {
  await prepareStateDirectory(root)
}

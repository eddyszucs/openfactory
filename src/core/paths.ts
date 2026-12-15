import path from "node:path"

export function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

export function isMachineAbsolutePath(value: string): boolean {
  if (value.startsWith("/")) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (value.startsWith("\\\\")) return true
  return false
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/** Normalize an absolute path to a repo-relative, forward-slashed path. */
export function toRepoRelative(root: string, absolute: string): string {
  const rel = path.relative(path.resolve(root), path.resolve(absolute))
  if (rel === "") return "."
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) return toPosix(rel)
  return toPosix(path.resolve(absolute))
}

export function canonicalKey(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolved = path.resolve(value)
  return platform === "win32" || platform === "darwin"
    ? resolved.toLowerCase()
    : resolved
}

export function uniquePaths(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

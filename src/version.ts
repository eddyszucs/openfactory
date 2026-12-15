import { readFileSync } from "node:fs"

interface VersionManifest {
  version?: unknown
}

function readVersion(url: URL): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(url, "utf8")) as VersionManifest
    if (typeof manifest.version === "string" && manifest.version.length > 0) return manifest.version
  } catch {
    // Try the next manifest location.
  }
  return undefined
}

/**
 * The package version read once at module load. `../package.json` resolves from
 * both `src/version.ts` (tests) and `dist/version.js` (build); the Claude
 * plugin manifest is the fallback for the copied plugin tree.
 */
export const PACKAGE_VERSION: string =
  readVersion(new URL("../package.json", import.meta.url)) ??
  readVersion(new URL("../.claude-plugin/plugin.json", import.meta.url)) ??
  "0.0.0"

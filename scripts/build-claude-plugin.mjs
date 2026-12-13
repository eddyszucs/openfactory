import { promises as fs } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const dist = path.join(root, "dist")
const source = path.join(dist, "adapters", "claude", "register.js")
const target = path.join(root, "plugin", "hooks", "register.js")
const pluginDist = path.join(root, "plugin", "dist")
const pluginFactories = path.join(root, "plugin", "factories")

const code = await fs.readFile(source, "utf8")
if (/^\s*import\s/m.test(code)) {
  throw new Error(
    "the Claude hooks module must be self-contained; built register.js contains a runtime import",
  )
}

await fs.mkdir(path.dirname(target), { recursive: true })
await fs.writeFile(
  target,
  `// Generated from src/adapters/claude/register.ts. Do not edit by hand.\n${code}`,
  "utf8",
)

// Keep the plugin directory self-contained: a marketplace install may copy
// only this directory, and its host launchers import this tree.
await fs.rm(pluginDist, { recursive: true, force: true })
await fs.cp(dist, pluginDist, { recursive: true })
await fs.rm(pluginFactories, { recursive: true, force: true })
await fs.cp(path.join(root, "factories"), pluginFactories, { recursive: true })

console.log(
  `wrote ${path.relative(root, target)}, ${path.relative(root, pluginDist)} and ${path.relative(root, pluginFactories)}`,
)

import { promises as fs } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  generateClaudeEvents,
  generatedEventsPath,
  generatedEventsRelative,
} from "./gen-claude-events.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))
const dist = path.join(root, "dist")
const source = path.join(dist, "adapters", "claude", "register.js")
const target = path.join(root, "plugin", "hooks", "register.js")
const pluginDist = path.join(root, "plugin", "dist")
const pluginFactories = path.join(root, "plugin", "factories")
const pluginSkills = path.join(root, "plugin", "skills")

// The Claude event builders are generated from the core Observed union. Fail
// the build when core types change without regenerating them.
const { source: expectedEvents, kinds: coreKinds } = generateClaudeEvents()
let currentEvents
try {
  currentEvents = await fs.readFile(generatedEventsPath, "utf8")
} catch {
  throw new Error(
    `${generatedEventsRelative} is missing; run \`node scripts/gen-claude-events.mjs\``,
  )
}
if (currentEvents !== expectedEvents) {
  throw new Error(
    `${generatedEventsRelative} is out of date with src/core/types.ts; run \`node scripts/gen-claude-events.mjs\``,
  )
}
if (/^\s*import\s+(?!type\b)/m.test(currentEvents)) {
  throw new Error(`${generatedEventsRelative} must not contain runtime imports`)
}
const declaredKindsMatch = /export const OBSERVED_KINDS = (\[[^\]]*\]) as const/.exec(currentEvents)
if (!declaredKindsMatch?.[1]) {
  throw new Error(`${generatedEventsRelative} does not declare OBSERVED_KINDS`)
}
const declaredKinds = JSON.parse(declaredKindsMatch[1])
const missingKinds = coreKinds.filter((kind) => !declaredKinds.includes(kind))
if (missingKinds.length > 0) {
  throw new Error(
    `${generatedEventsRelative} is missing Observed kinds: ${missingKinds.join(", ")}; run \`node scripts/gen-claude-events.mjs\``,
  )
}
const missingBuilders = coreKinds.filter((kind) => {
  const name = kind.charAt(0).toUpperCase() + kind.slice(1)
  return !new RegExp(`export function observed${name}\\(`).test(currentEvents)
})
if (missingBuilders.length > 0) {
  throw new Error(
    `${generatedEventsRelative} is missing Observed builders: ${missingBuilders.join(", ")}; run \`node scripts/gen-claude-events.mjs\``,
  )
}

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

// The plugin's own skills are the shipped factories. Static files avoid any
// generated state in the user's project for the built-in library.
await fs.rm(pluginSkills, { recursive: true, force: true })
for (const entry of await fs.readdir(path.join(root, "factories"), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const source = path.join(root, "factories", entry.name, "SKILL.md")
  try {
    await fs.access(source)
  } catch {
    continue
  }
  await fs.mkdir(path.join(pluginSkills, entry.name), { recursive: true })
  await fs.copyFile(source, path.join(pluginSkills, entry.name, "SKILL.md"))
}

console.log(
  `wrote ${path.relative(root, target)}, ${path.relative(root, pluginDist)}, ${path.relative(root, pluginFactories)} and ${path.relative(root, pluginSkills)}`,
)

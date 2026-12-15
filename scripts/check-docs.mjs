#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT_DOCS = ["README.md", "CONTRIBUTING.md", "SECURITY.md"]
const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "coverage",
  "notes",
  ".live",
  ".git",
  ".cache",
  "plugin",
])

function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function walkMarkdown(dir, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      walkMarkdown(path.join(dir, entry.name), out)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push(path.join(dir, entry.name))
    }
  }
}

function walkAdapterReadmes(dir, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      walkAdapterReadmes(path.join(dir, entry.name), out)
    } else if (entry.isFile() && entry.name.toLowerCase() === "readme.md") {
      out.push(path.join(dir, entry.name))
    }
  }
}

export function collectDocs(root) {
  const files = []
  for (const name of ROOT_DOCS) {
    const full = path.join(root, name)
    if (isFile(full)) files.push(full)
  }
  walkMarkdown(path.join(root, "docs"), files)
  walkMarkdown(path.join(root, "codex"), files)
  walkAdapterReadmes(path.join(root, "src", "adapters"), files)
  const pluginReadme = path.join(root, "plugin", "README.md")
  if (isFile(pluginReadme)) files.push(pluginReadme)
  return [...new Set(files)].sort()
}

function maskInlineCode(line) {
  let result = ""
  let index = 0
  while (index < line.length) {
    if (line[index] !== "`") {
      result += line[index]
      index += 1
      continue
    }
    let end = index
    while (line[end] === "`") end += 1
    const ticks = end - index
    let search = end
    let closing = -1
    while (search < line.length) {
      if (line[search] !== "`") {
        search += 1
        continue
      }
      let runEnd = search
      while (line[runEnd] === "`") runEnd += 1
      if (runEnd - search === ticks) {
        closing = runEnd
        break
      }
      search = runEnd
    }
    if (closing === -1) {
      result += line.slice(index, end)
      index = end
    } else {
      result += " ".repeat(closing - index)
      index = closing
    }
  }
  return result
}

/**
 * Split a Markdown document into lines and blank out fenced code blocks and
 * inline code spans. Links and requirement ids inside code are ignored while
 * line numbers stay stable for reporting.
 */
function analyzeLines(text) {
  const lines = []
  let fence
  for (const raw of text.split(/\r?\n/)) {
    const stripped = raw.replace(/^ {0,3}/, "")
    if (fence) {
      const close = new RegExp(`^${fence.char}{${fence.length},}[ \\t]*$`)
      if (close.test(stripped)) fence = undefined
      lines.push({ raw, masked: "", inFence: true })
      continue
    }
    if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
      const marker = /^(`{3,}|~{3,})(.*)$/.exec(stripped)
      if (marker) {
        const char = marker[1][0]
        const info = marker[2]
        if (char !== "`" || !info.includes("`")) {
          fence = { char, length: marker[1].length }
          lines.push({ raw, masked: "", inFence: true })
          continue
        }
      }
    }
    lines.push({ raw, masked: maskInlineCode(raw), inFence: false })
  }
  return lines
}

function extractDestinations(maskedLine) {
  const destinations = []
  let search = 0
  while (search < maskedLine.length) {
    const marker = maskedLine.indexOf("](", search)
    if (marker === -1) break
    let index = marker + 2
    while (index < maskedLine.length && /[ \t]/.test(maskedLine[index])) index += 1
    let destination = ""
    if (maskedLine[index] === "<") {
      const end = maskedLine.indexOf(">", index + 1)
      if (end === -1) {
        search = marker + 2
        continue
      }
      destination = maskedLine.slice(index + 1, end)
      index = end + 1
    } else {
      const start = index
      let depth = 0
      while (index < maskedLine.length) {
        const char = maskedLine[index]
        if (char === "\\" && index + 1 < maskedLine.length) {
          index += 2
          continue
        }
        if (char === "(") {
          depth += 1
          index += 1
          continue
        }
        if (char === ")") {
          if (depth === 0) break
          depth -= 1
          index += 1
          continue
        }
        if ((char === " " || char === "\t") && depth === 0) break
        index += 1
      }
      destination = maskedLine.slice(start, index)
    }
    const cleaned = destination.trim().replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    if (cleaned) destinations.push(cleaned)
    search = Math.max(index, marker + 2)
  }
  return destinations
}

function isExternal(target) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.startsWith("//")
}

function decodePart(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function plainHeading(text) {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[*_~]/g, "")
    .trim()
}

function githubSlug(text) {
  return plainHeading(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-")
}

function markdownAnchors(text) {
  const anchors = new Set()
  const counts = new Map()
  for (const line of analyzeLines(text)) {
    if (line.inFence) continue
    const heading = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line.raw)
    if (heading) {
      const title = heading[2].replace(/[ \t]+#+[ \t]*$/, "")
      const slug = githubSlug(title)
      if (slug) {
        const seen = counts.get(slug) ?? 0
        anchors.add(seen === 0 ? slug : `${slug}-${seen}`)
        counts.set(slug, seen + 1)
      }
    }
    for (const match of line.raw.matchAll(/<a\s[^>]*\b(?:id|name)=["']([^"']+)["'][^>]*>/gi)) {
      anchors.add(match[1])
    }
  }
  return anchors
}

function readText(file) {
  return readFileSync(file, "utf8")
}

function labelFor(root, file) {
  const relative = path.relative(root, file)
  return relative === "" ? path.basename(file) : relative.replaceAll("\\", "/")
}

function requirementDefinitions(root) {
  const specPath = path.join(root, "docs", "specsheet.md")
  if (!isFile(specPath)) return undefined
  const defined = new Set()
  for (const line of analyzeLines(readText(specPath))) {
    if (line.inFence) continue
    for (const match of line.raw.matchAll(/\*\*(OF-\d+[a-z]?)\b/g)) {
      defined.add(match[1])
    }
  }
  return defined
}

export function checkDocs(root) {
  const resolvedRoot = path.resolve(root)
  const docs = collectDocs(resolvedRoot)
  const errors = []
  const anchorCache = new Map()
  let linksChecked = 0
  let anchorsChecked = 0
  let requirementRefs = 0

  const anchorsFor = (file) => {
    let anchors = anchorCache.get(file)
    if (!anchors) {
      anchors = markdownAnchors(readText(file))
      anchorCache.set(file, anchors)
    }
    return anchors
  }

  for (const file of docs) {
    const label = labelFor(resolvedRoot, file)
    const text = readText(file)
    const lines = analyzeLines(text)

    for (const line of lines) {
      if (line.inFence) continue
      for (const target of extractDestinations(line.masked)) {
        if (isExternal(target)) continue
        linksChecked += 1
        const hashIndex = target.indexOf("#")
        const rawPath = hashIndex === -1 ? target : target.slice(0, hashIndex)
        const rawAnchor = hashIndex === -1 ? "" : target.slice(hashIndex + 1)
        const cleanPath = rawPath.split("?")[0]
        const decodedPath = decodePart(cleanPath)
        const decodedAnchor = decodePart(rawAnchor)
        let resolved
        if (decodedPath === "") {
          resolved = file
        } else {
          resolved = path.resolve(path.dirname(file), decodedPath)
        }
        if (!existsSync(resolved)) {
          errors.push({
            file: label,
            kind: "link",
            target,
            reason: `target not found (resolved to ${path.relative(resolvedRoot, resolved).replaceAll("\\", "/") || resolved})`,
          })
          continue
        }
        if (!decodedAnchor) continue
        let isMarkdown = false
        try {
          isMarkdown = statSync(resolved).isFile() && /\.(md|markdown)$/i.test(resolved)
        } catch {
          isMarkdown = false
        }
        if (!isMarkdown) continue
        anchorsChecked += 1
        if (!anchorsFor(resolved).has(decodedAnchor)) {
          errors.push({
            file: label,
            kind: "anchor",
            target,
            reason: `anchor "#${decodedAnchor}" not found in ${labelFor(resolvedRoot, resolved)}`,
          })
        }
      }
    }
  }

  const definitions = requirementDefinitions(resolvedRoot)
  for (const file of docs) {
    const label = labelFor(resolvedRoot, file)
    const lines = analyzeLines(readText(file))
    for (const line of lines) {
      if (line.inFence) continue
      for (const match of line.masked.matchAll(/\bOF-\d+[a-z]?\b/g)) {
        const id = match[0]
        requirementRefs += 1
        if (!definitions?.has(id)) {
          errors.push({
            file: label,
            kind: "requirement",
            target: id,
            reason: `requirement id not defined in docs/specsheet.md`,
          })
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    docs: docs.length,
    links: linksChecked,
    anchors: anchorsChecked,
    requirementRefs,
    errors,
  }
}

function formatError(entry) {
  if (entry.kind === "requirement") {
    return `${entry.file}: unknown requirement id "${entry.target}" (${entry.reason})`
  }
  return `${entry.file}: broken ${entry.kind === "anchor" ? "anchor" : "link"} "${entry.target}" (${entry.reason})`
}

function main() {
  const root = process.argv[2]
    ? path.resolve(process.argv[2])
    : fileURLToPath(new URL("..", import.meta.url))
  const result = checkDocs(root)
  if (!result.ok) {
    console.error(`Docs check failed with ${result.errors.length} issue(s):`)
    for (const error of result.errors) console.error(`- ${formatError(error)}`)
    process.exitCode = 1
    return
  }
  console.log(
    `Docs check passed: ${result.docs} docs, ${result.links} relative links, ${result.anchors} anchors, ${result.requirementRefs} OF references.`,
  )
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ""
if (invoked && import.meta.url === invoked) {
  main()
}

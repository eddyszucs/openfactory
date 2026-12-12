import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"

export const CLI =
  process.env.OPENCODE_CLI ||
  path.join(process.env.APPDATA || "", "ai.opencode.desktop", "cli", "2.5.1-x64", "opencode-cli.exe")

/** Read a live-test model as `provider/model` from the environment. */
export function envModel(variable) {
  const raw = process.env[variable]?.trim()
  const slash = raw ? raw.indexOf("/") : -1
  if (!raw || slash <= 0 || slash === raw.length - 1) {
    throw new Error(`Set ${variable} to a model in provider/model form before running live tests`)
  }
  return { providerID: raw.slice(0, slash), id: raw.slice(slash + 1) }
}

export function api(method, route, body) {
  const args = ["api", method, route]
  if (body !== undefined) args.push("-d", JSON.stringify(body))
  const output = execFileSync(CLI, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: Number(process.env.OPENCODE_CLI_TIMEOUT || 600_000),
  })
  const trimmed = output.trim()
  return trimmed ? JSON.parse(trimmed) : undefined
}

export async function createSession(directory, title, model) {
  const body = { title, location: { directory } }
  if (model) body.model = model
  const response = api("post", "/api/session", body)
  return response.data
}

export function removeSession(sessionID) {
  return api("delete", `/api/session/${sessionID}`)
}

export function prompt(sessionID, text, id) {
  return api("post", `/api/session/${sessionID}/prompt`, id ? { text, id } : { text })
}

export function command(sessionID, name, text) {
  return api("post", `/api/session/${sessionID}/command`, { name, text })
}

export function wait(sessionID) {
  return api("post", `/api/experimental/session/${sessionID}/wait`)
}

export function messages(sessionID, type) {
  const query = type ? `?type=${encodeURIComponent(type)}` : ""
  return api("get", `/api/session/${sessionID}/message${query}`)
}

export function inbox(sessionID) {
  return api("get", `/api/session/${sessionID}/inbox`)
}

export function drainInbox(sessionID, types = ["synthetic"]) {
  const items = Array.isArray(inbox(sessionID)?.data) ? inbox(sessionID).data : []
  const texts = []
  for (const item of items) {
    if (types.length > 0 && !types.includes(item.type)) continue
    const payload = item.payload ?? item
    if (typeof payload.text === "string") texts.push(payload.text)
    try {
      api("delete", `/api/session/${sessionID}/inbox/${item.id}`)
    } catch {
      // A delivered or already cancelled item is a no-op.
    }
  }
  return texts.join("\n---\n")
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function inboxText(response) {
  const list = Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : []
  return list
    .map((item) => {
      const payload = item.payload ?? item
      return typeof payload.text === "string" ? payload.text : ""
    })
    .filter(Boolean)
    .join("\n---\n")
}

export function sessionInfo(sessionID) {
  return api("get", `/api/session/${sessionID}`)
}

export async function ensureReady(sessionID, marker = "Openfactories libraries", attempts = 30) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      command(sessionID, "factory", "list")
    } catch {
      // The location plugins may still be loading.
    }
    await sleep(500)
    const text = drainInbox(sessionID)
    if (text.includes(marker)) return text
  }
  throw new Error("Openfactories did not become ready")
}

export async function runCommand(sessionID, name, text, { waitForInbox = true } = {}) {
  console.log(`command ${name} ${text}`)
  drainInbox(sessionID)
  command(sessionID, name, text)
  wait(sessionID)
  if (!waitForInbox) return ""
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const output = drainInbox(sessionID)
    if (output) return output
    await sleep(250)
  }
  return ""
}

export async function runPrompt(sessionID, text, id) {
  console.log(`prompt ${sessionID}: ${text.slice(0, 100)}`)
  prompt(sessionID, text, id)
  wait(sessionID)
  console.log(`prompt ${sessionID}: idle`)
  return messages(sessionID)
}

export async function waitForInbox(sessionID, predicate, attempts = 20) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const items = Array.isArray(inbox(sessionID)?.data) ? inbox(sessionID).data : []
    const text = inboxText({ data: items })
    if (predicate(text)) return { text, items }
    await sleep(250)
  }
  const items = Array.isArray(inbox(sessionID)?.data) ? inbox(sessionID).data : []
  return { text: inboxText({ data: items }), items }
}

export function compact(sessionID) {
  return api("post", `/api/session/${sessionID}/compact`)
}

export function messageText(message) {
  if (!message || typeof message !== "object") return ""
  if (typeof message.text === "string") return message.text
  const parts = Array.isArray(message.parts) ? message.parts : Array.isArray(message.content) ? message.content : []
  return parts
    .map((part) => {
      if (!part || typeof part !== "object") return ""
      if (typeof part.text === "string") return part.text
      if (typeof part.content === "string") return part.content
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

export function allText(response) {
  const list = Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : []
  return list.map(messageText).filter(Boolean).join("\n---\n")
}

export function messageList(response) {
  return Array.isArray(response) ? response : Array.isArray(response?.data) ? response.data : []
}

export function toolCalls(response) {
  const calls = []
  for (const message of messageList(response)) {
    const content = Array.isArray(message.content) ? message.content : []
    for (const part of content) {
      if (part?.type !== "tool") continue
      if (part.name === "execute" && typeof part.state?.input?.code === "string") {
        const code = part.state.input.code
        const pattern = /tools\.(factory_step|factory_show)\s*\(\s*\{([\s\S]*?)\}\s*\)/g
        for (const match of code.matchAll(pattern)) {
          const args = match[2]
          const step = /step\s*:\s*(\d+)/.exec(args)?.[1]
          const status = /status\s*:\s*"([^"]+)"/.exec(args)?.[1]
          calls.push({
            name: match[1],
            status: "code-mode",
            step: step ? Number(step) : undefined,
            stepStatus: status,
            input: args,
          })
        }
        continue
      }
      calls.push({
        name: part.name,
        executed: part.executed,
        state: part.state?.status ?? part.state?.type,
        step: typeof part.state?.input?.step === "number" ? part.state.input.step : undefined,
        stepStatus: typeof part.state?.input?.status === "string" ? part.state.input.status : undefined,
        input: part.state?.input,
      })
    }
  }
  return calls
}

export function assistantText(response) {
  const texts = []
  for (const message of messageList(response)) {
    if (message.type !== "assistant") continue
    const content = Array.isArray(message.content) ? message.content : []
    for (const part of content) {
      if (part?.type === "text" && typeof part.text === "string") texts.push(part.text)
    }
  }
  return texts.join("\n---\n")
}

export function userText(response) {
  return messageList(response)
    .filter((message) => message.type === "user" && typeof message.text === "string")
    .map((message) => message.text)
    .join("\n---\n")
}

export function syntheticText(response) {
  return messageList(response)
    .filter((message) => message.type === "synthetic" && typeof message.text === "string")
    .map((message) => message.text)
    .join("\n---\n")
}

export function messageKinds(response) {
  return messageList(response).map((message) => message.type ?? message.info?.type ?? "unknown")
}

export async function stagePlugin(sourceRoot, targetRoot) {
  await fs.rm(targetRoot, { recursive: true, force: true })
  await fs.mkdir(targetRoot, { recursive: true })
  await fs.cp(path.join(sourceRoot, "dist"), path.join(targetRoot, "dist"), { recursive: true })
  await fs.cp(path.join(sourceRoot, "factories"), path.join(targetRoot, "factories"), { recursive: true })
  await fs.copyFile(path.join(sourceRoot, "package.json"), path.join(targetRoot, "package.json"))
  return targetRoot
}

export async function stageControlPlugin(sourceRoot, targetRoot) {
  await stagePlugin(sourceRoot, targetRoot)
  const file = path.join(targetRoot, "dist", "core", "inject", "render.js")
  const text = await fs.readFile(file, "utf8")
  const control = text.replace(
    /export const ENVELOPE_LINES = \[[\s\S]*?\];/,
    'export const ENVELOPE_LINES = ["Precedence: none (control run)."];',
  )
  if (!control.includes("Precedence: none (control run).")) {
    throw new Error("control envelope patch failed")
  }
  await fs.writeFile(file, control, "utf8")
  return targetRoot
}

export async function makeProject(base, name, options = {}) {
  const directory = path.join(base, name)
  await fs.mkdir(path.join(directory, ".opencode"), { recursive: true })
  const pluginPath = options.pluginPath === undefined ? path.resolve(".") : options.pluginPath
  const config = {
    $schema: "https://opencode.ai/config.json",
    plugins:
      pluginPath === null
        ? []
        : [
            {
              package: pluginPath.replaceAll("\\", "/"),
              options: { debug: true, ...(options.pluginOptions ?? {}) },
            },
          ],
  }
  await fs.writeFile(
    path.join(directory, ".opencode", "opencode.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  )
  if (options.instructions) {
    await fs.writeFile(path.join(directory, "AGENTS.md"), options.instructions, "utf8")
  }
  if (options.config) {
    const dir = path.join(directory, ".agents", "factories")
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "config.json"), `${JSON.stringify(options.config, null, 2)}\n`, "utf8")
  }
  for (const [id, text] of Object.entries(options.factories ?? {})) {
    const dir = path.join(directory, ".agents", "factories", id)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "SKILL.md"), text, "utf8")
  }
  for (const [id, text] of Object.entries(options.skills ?? {})) {
    const dir = path.join(directory, ".agents", "skills", id)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "SKILL.md"), text, "utf8")
  }
  for (const [relative, text] of Object.entries(options.files ?? {})) {
    const file = path.join(directory, relative)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text, "utf8")
  }
  for (const [id, text] of Object.entries(options.globalFactories ?? {})) {
    const dir = path.join(process.env.USERPROFILE || "", ".config", "openfactories", "factories", id)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "SKILL.md"), text, "utf8")
  }
  return directory
}

export function factory(options) {
  const scope = options.scope ?? "test-scope"
  const stage = options.stage ?? "work"
  const intentBlock = options.intent
    ? `    intent:\n${options.intent.map((phrase) => `      - phrases: ["${phrase}"]`).join("\n")}\n`
    : ""
  const stateBlock = options.state ?? ""
  const triggers = intentBlock || stateBlock ? `  openfactories/triggers:\n${intentBlock}${stateBlock}` : ""
  const requires = options.requires ? `  openfactories/requires: ${JSON.stringify(options.requires)}\n` : ""
  const closing = (options.closing ?? [{ step: 2, id: "done", attest: true }])
    .map((entry) =>
      [
        `    - step: ${entry.step}`,
        `      id: ${entry.id}`,
        entry.verify ? `      verify: ${printPredicate(entry.verify)}` : "      attest: true",
      ].join("\n"),
    )
    .join("\n")
  return `---
name: ${options.name ?? "Test factory"}
description: ${options.description ?? "A live acceptance factory."}
metadata:
  opencode/autoinvoke: false
  openfactories/scope: ${scope}
  openfactories/stage: ${stage}
${requires}${triggers}  openfactories/closing:
${closing}
---

## When this applies

${options.when ?? "A live acceptance test."}

## Steps

${options.steps ?? "1. Read the request and follow this playbook."}

## Closing steps

${options.closingBody ?? options.closing?.map((entry) => `${entry.step}. Record ${entry.id}.`).join("\n") ?? "2. Record done."}
`
}

function printPredicate(value) {
  if (typeof value === "string") return value
  return JSON.stringify(value)
}

export async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"))
}

export async function removeBase(base) {
  await fs.rm(base, { recursive: true, force: true }).catch(() => undefined)
}

export async function removeGlobalFactory(id) {
  const dir = path.join(process.env.USERPROFILE || "", ".config", "openfactories", "factories", id)
  await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
}

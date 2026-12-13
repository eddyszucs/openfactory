#!/usr/bin/env node
/**
 * Host-level Codex smoke test.
 *
 * It does not call a real model. A local Responses API mock returns one
 * `factory_command` call followed by text, so Codex still exercises its real
 * hook runner, MCP client, approval path, tool router and Stop continuation.
 *
 * Run `npm run build` first, then:
 *   node tests/live/codex-mock.mjs
 *
 * Set CODEX_CLI to override the binary. The test needs Codex CLI 0.177+.
 */
import { promises as fs } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const useShell = process.platform === "win32"

function fail(message) {
  console.error(`FAIL: ${message}`)
  process.exit(1)
}

function versionAtLeast(version, major, minor) {
  const [a, b] = version.split(".").map((value) => Number.parseInt(value, 10))
  return a > major || (a === major && b >= minor)
}

function findCodex() {
  if (process.env.CODEX_JS) return { command: process.execPath, prefix: [process.env.CODEX_JS], shell: false }
  const globalRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8", shell: useShell })
    .stdout?.trim()
  if (globalRoot) {
    const candidate = path.join(globalRoot, "@openai/codex/bin/codex.js")
    return { command: process.execPath, prefix: [candidate], shell: false }
  }
  const command = process.env.CODEX_CLI ?? (process.platform === "win32" ? "codex.cmd" : "codex")
  return { command, prefix: [], shell: useShell }
}

const codex = findCodex()
const version = spawnSync(codex.command, [...codex.prefix, "--version"], {
  encoding: "utf8",
  shell: codex.shell,
})
if (version.status !== 0) {
  fail(`cannot run Codex: ${version.stderr || version.error?.message || "unknown error"}`)
}
const versionText = `${version.stdout} ${version.stderr}`.trim()
const parsed = /codex-cli\s+(\d+)\.(\d+)\.(\d+)/i.exec(versionText)
if (!parsed) fail(`cannot parse Codex version: ${versionText}`)
if (!versionAtLeast(`${parsed[1]}.${parsed[2]}.${parsed[3]}`, 0, 177)) {
  fail(`Codex ${parsed[1]}.${parsed[2]}.${parsed[3]} is too old; hooks need 0.177+`)
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-codex-smoke-"))
const home = path.join(base, "home")
const repo = path.join(base, "repo")
const data = path.join(base, "data")
const factoryDirectory = path.join(repo, ".agents", "factories", "coding")
await fs.mkdir(factoryDirectory, { recursive: true })
await fs.mkdir(path.join(home, "prompts"), { recursive: true })
await fs.mkdir(data, { recursive: true })

const factoryText = `---
name: Coding
description: How to change code in this repository.
metadata:
  openfactories/scope: coding
  openfactories/stage: work
  openfactories/triggers:
    intent:
      - phrases: ["fix the bug"]
  openfactories/closing:
    - step: 2
      id: tests-green
      verify: { on: shell.result, command: "(?i)npm test", exit: 0 }
---

## When this applies

Any source change.

## Steps
1. Read the code.

## Closing steps
2. Run the tests.
`
await fs.writeFile(path.join(factoryDirectory, "SKILL.md"), factoryText)
const { contentHash } = await import(pathToFileURL(path.join(repoRoot, "dist/core/hash.js")).href)
const { canonicalKey } = await import(pathToFileURL(path.join(repoRoot, "dist/core/paths.js")).href)
await fs.writeFile(
  path.join(data, "trust.json"),
  JSON.stringify({ [canonicalKey(repo)]: { coding: contentHash(factoryText) } }, null, 2),
)
await fs.copyFile(path.join(repoRoot, "codex/prompts/factory.md"), path.join(home, "prompts/factory.md"))

const hookBin = path.join(repoRoot, "dist/bin/openfactories-hook.js")
const mcpBin = path.join(repoRoot, "dist/bin/openfactories-mcp.js")
const events = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "PermissionRequest",
  "Interrupt",
  "SessionEnd",
  "PreModelRequest",
  "PostModelRequest",
]
const hooks = { hooks: {} }
for (const name of events) {
  hooks.hooks[name] = [
    {
      hooks: [
        {
          type: "command",
          command: `node "${hookBin}" ${name}`,
          timeout: name === "SessionEnd" || name === "Interrupt" ? 2 : 30,
          ...(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse"].includes(name)
            ? { additionalContextLimit: 0 }
            : {}),
        },
      ],
    },
  ]
}
await fs.writeFile(path.join(home, "hooks.json"), JSON.stringify(hooks, null, 2))

const requests = []
let nextResponse = 0
const server = http.createServer((request, response) => {
  const chunks = []
  request.on("data", (chunk) => chunks.push(chunk))
  request.on("end", async () => {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    const index = nextResponse
    nextResponse += 1
    requests.push(body)
    if (!request.url.endsWith("/responses")) {
      response.writeHead(404, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { message: "not found" } }))
      return
    }
    const tools = Array.isArray(body.tools) ? body.tools : []
    const namespace = tools.find((tool) => tool.type === "namespace" && tool.name === "mcp__openfactories")
    const command = namespace?.tools?.find((tool) => tool.name === "factory_command")
    const call =
      index === 0 && namespace && command
        ? {
            id: "fc_load",
            type: "function_call",
            status: "completed",
            namespace: namespace.name,
            name: command.name,
            arguments: JSON.stringify({ args: "coding" }),
            call_id: "call_load",
          }
        : undefined
    const item =
      call ??
      {
        id: `msg_${index}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "done", annotations: [] }],
      }
    const completed = {
      id: `resp_${index}`,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: "mock-model",
      output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    const send = (name, value) => response.write(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`)
    send("response.created", { type: "response.created", response: { ...completed, status: "in_progress", output: [] } })
    send("response.output_item.added", { type: "response.output_item.added", output_index: 0, item })
    if (call) {
      send("response.function_call_arguments.done", {
        type: "response.function_call_arguments.done",
        item_id: call.id,
        output_index: 0,
        arguments: call.arguments,
      })
    } else {
      send("response.output_text.delta", {
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: "done",
      })
    }
    send("response.output_item.done", { type: "response.output_item.done", output_index: 0, item })
    send("response.completed", { type: "response.completed", response: completed })
    response.end()
  })
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const port = server.address().port

await fs.writeFile(
  path.join(home, "config.toml"),
  `model = "mock-model"
model_provider = "mock"
suppress_unstable_features_warning = true

[model_providers.mock]
name = "Mock"
base_url = "http://127.0.0.1:${port}/v1"
env_key = "MOCK_API_KEY"
wire_api = "responses"

[mcp_servers.openfactories]
command = "node"
args = ["${mcpBin.replaceAll("\\", "/")}"]
cwd = "${repo.replaceAll("\\", "/")}"
env = { OPENFACTORIES_DATA_DIR = "${data.replaceAll("\\", "/")}", OPENFACTORIES_CODEX_SKILLS = "1", OPENFACTORIES_CODEX_SKILLS_DIR = "${path.join(home, "skills").replaceAll("\\", "/")}", OPENFACTORIES_LOG_FILE = "${path.join(base, "daemon.log").replaceAll("\\", "/")}", CODEX_HOME = "${home.replaceAll("\\", "/")}" }
startup_timeout_sec = 20
tool_timeout_sec = 60
required = true
default_tools_approval_mode = "approve"
`,
)

const child = spawn(
  codex.command,
  [
    ...codex.prefix,
    "exec",
    "--json",
    "--dangerously-bypass-hook-trust",
    "--skip-git-repo-check",
    "--config",
    'approval_policy="never"',
    "--disable",
    "plugins",
    "--disable",
    "recommended_plugins",
    "-C",
    repo,
    "fix the bug",
  ],
  {
    env: {
      ...process.env,
      CODEX_HOME: home,
      MOCK_API_KEY: "test",
      OPENFACTORIES_DATA_DIR: data,
      OPENFACTORIES_LOG_FILE: path.join(base, "daemon.log"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    shell: codex.shell,
  },
)

let stdout = ""
let stderr = ""
child.stdout.on("data", (chunk) => (stdout += chunk))
child.stderr.on("data", (chunk) => (stderr += chunk))
const exitCode = await new Promise((resolve) => {
  const timer = setTimeout(() => {
    child.kill()
    resolve(-1)
  }, 90_000)
  child.on("close", (code) => {
    clearTimeout(timer)
    resolve(code ?? -1)
  })
})
server.close()
await fs.writeFile(path.join(base, "codex.stdout.jsonl"), stdout).catch(() => undefined)
await fs.writeFile(path.join(base, "codex.stderr.txt"), stderr).catch(() => undefined)

try {
  if (exitCode !== 0) throw new Error(`codex exited ${exitCode}\n${stderr.slice(-4000)}`)

  const ledgerDirectory = path.join(data, "ledger")
  const ledgers = await fs.readdir(ledgerDirectory).catch(() => [])
  if (ledgers.length === 0) throw new Error("no ledger was written")
  const ledger = JSON.parse(await fs.readFile(path.join(ledgerDirectory, ledgers[0]), "utf8"))
  const run = ledger.runs?.coding
  if (!run) throw new Error("the coding run is missing from the ledger")
  if (run.reminders < 1) throw new Error("the Stop hook did not remind")
  if (run.injections < 1) throw new Error("the factory block was never injected")

  const bodies = requests.map((body) => JSON.stringify(body))
  if (!bodies[0]?.includes('<factory id=\\"coding\\"')) {
    throw new Error("the UserPromptSubmit hook did not inject the intent-triggered factory block")
  }
  if (!bodies.some((body) => body.includes('<factory id=\\"coding\\"'))) {
    throw new Error("factory block is missing from the model requests")
  }
  if (!bodies.some((body) => body.includes("Openfactories stop check"))) {
    throw new Error("the Stop reminder is missing from the continuation")
  }

  const skillPath = path.join(home, "skills", "openfactories-coding", "SKILL.md")
  const skill = await fs.readFile(skillPath, "utf8").catch(() => "")
  if (!skill.includes('name: "openfactories-coding"')) throw new Error("generated skill is missing")

  console.log("Codex mock smoke passed")
  console.log(`  requests: ${requests.length}`)
  console.log(`  reminders: ${run.reminders}`)
  console.log(`  injections: ${run.injections}`)
  console.log(`  ledger: ${path.join(ledgerDirectory, ledgers[0])}`)
} catch (error) {
  console.error(`FAIL: ${String(error)}`)
  console.error(`workdir kept at ${base}`)
  process.exitCode = 1
} finally {
  if (process.exitCode !== 1) await fs.rm(base, { recursive: true, force: true }).catch(() => undefined)
}

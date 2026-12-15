import { spawn } from "node:child_process"
import { existsSync, promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const failures = []
const notes = []

function check(condition, message, detail) {
  if (condition) {
    console.log(`ok - ${message}`)
    return
  }
  const full = detail ? `${message}: ${detail}` : message
  failures.push(full)
  console.error(`FAIL - ${full}`)
}

function normalizePackedPath(value) {
  return value.replaceAll("\\", "/").replace(/^\.?\//, "")
}

function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? repoRoot,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false

    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, options.timeoutMs ?? 20_000)
    if (typeof timer.unref === "function") timer.unref()

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.stdin.on("error", () => undefined)
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, signal, stdout, stderr, timedOut })
    })

    if (options.input === undefined) child.stdin.end()
    else child.stdin.end(options.input)
  })
}

function findNpmCli() {
  const candidates = []
  if (typeof process.env.npm_execpath === "string" && process.env.npm_execpath.endsWith(".js")) {
    candidates.push(process.env.npm_execpath)
  }
  const execDir = path.dirname(process.execPath)
  candidates.push(
    path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    "/usr/lib/node_modules/npm/bin/npm-cli.js",
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
  )
  return candidates.find((candidate) => existsSync(candidate))
}

function assertBuildOutputs() {
  const required = [
    "dist/index.js",
    "dist/cli.js",
    "dist/core/index.js",
    "dist/bin/openfactories-claude-host.js",
    "dist/bin/openfactories-host.js",
    "dist/bin/openfactories-hook.js",
    "dist/bin/openfactories-mcp.js",
    "plugin/hooks/register.js",
    "plugin/dist",
    "plugin/factories",
    "plugin/skills",
  ]
  const missing = required.filter((relative) => !existsSync(path.join(repoRoot, relative)))
  if (missing.length > 0) {
    throw new Error(
      `missing build output (${missing.join(", ")}). Run \`npm run build\` before \`npm run test:pack\`.`,
    )
  }
}

async function makeIsolatedEnvironment(tempRoot) {
  const dirs = {
    home: path.join(tempRoot, "home"),
    tmp: path.join(tempRoot, "tmp"),
    data: path.join(tempRoot, "data"),
    codexHome: path.join(tempRoot, "codex-home"),
    pluginData: path.join(tempRoot, "plugin-data"),
  }
  await Promise.all(Object.values(dirs).map((dir) => fs.mkdir(dir, { recursive: true })))

  const env = { ...process.env }
  for (const key of [
    "OPENFACTORIES_LOG_FILE",
    "OPENFACTORIES_DAEMON_TOKEN",
    "OPENFACTORIES_DEBUG",
    "OPENFACTORIES_CODEX_SKILLS",
    "OPENFACTORIES_ALLOW_WINDOWS_HOOK_SPAWN",
    "OPENFACTORIES_STATE",
    "OPENFACTORIES_CODEX_STATE",
    "NODE_OPTIONS",
  ]) {
    delete env[key]
  }
  Object.assign(env, {
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    XDG_CONFIG_HOME: path.join(dirs.home, ".config"),
    XDG_DATA_HOME: path.join(dirs.home, ".local", "share"),
    XDG_CACHE_HOME: path.join(dirs.home, ".cache"),
    APPDATA: path.join(dirs.home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(dirs.home, "AppData", "Local"),
    CODEX_HOME: path.join(dirs.home, ".codex"),
    OPENFACTORIES_DATA_DIR: dirs.data,
    OPENFACTORIES_CODEX_HOME: dirs.codexHome,
    PLUGIN_DATA: dirs.pluginData,
    TMP: dirs.tmp,
    TEMP: dirs.tmp,
    TMPDIR: dirs.tmp,
  })
  return { env, dirs }
}

async function linkDependency(source, destination) {
  await fs.mkdir(path.dirname(destination), { recursive: true })
  try {
    await fs.symlink(source, destination, process.platform === "win32" ? "junction" : "dir")
  } catch {
    await fs.cp(source, destination, { recursive: true })
  }
}

async function verifyPackage(tempRoot) {
  const packDir = path.join(tempRoot, "pack")
  const extractDir = path.join(tempRoot, "extract")
  const appDir = path.join(tempRoot, "app")
  const workRoot = path.join(tempRoot, "work")
  await Promise.all(
    [packDir, extractDir, appDir, workRoot].map((dir) => fs.mkdir(dir, { recursive: true })),
  )

  const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8"))
  const npmCli = findNpmCli()
  if (!npmCli) throw new Error("cannot locate npm-cli.js to run `npm pack`")

  const packResult = await runProcess(
    process.execPath,
    [npmCli, "pack", "--json", "--ignore-scripts", "--pack-destination", packDir],
    { cwd: repoRoot, timeoutMs: 60_000 },
  )
  if (packResult.timedOut) throw new Error("npm pack timed out")
  if (packResult.code !== 0) {
    throw new Error(`npm pack failed (exit ${packResult.code}): ${packResult.stderr.trim()}`)
  }
  let packPayload
  try {
    packPayload = JSON.parse(packResult.stdout)
  } catch {
    const start = packResult.stdout.indexOf("[")
    const end = packResult.stdout.lastIndexOf("]")
    if (start === -1 || end <= start) {
      throw new Error(`could not parse npm pack output: ${packResult.stdout.slice(0, 500)}`)
    }
    packPayload = JSON.parse(packResult.stdout.slice(start, end + 1))
  }
  const packInfo = Array.isArray(packPayload) ? packPayload[0] : packPayload
  if (!packInfo || typeof packInfo.filename !== "string") {
    throw new Error("npm pack did not report a tarball filename")
  }
  const tarballPath = path.join(packDir, path.basename(packInfo.filename))
  check(existsSync(tarballPath), "npm pack wrote the tarball into the temp directory")

  const packedFileEntries = Array.isArray(packInfo.files) ? packInfo.files : []
  const packedPaths = new Set(
    packedFileEntries.map((entry) => normalizePackedPath(String(entry.path ?? ""))),
  )
  check(packedPaths.size > 0, "tarball contains files")

  for (const target of [
    "dist/index.js",
    "dist/index.d.ts",
    "dist/core/index.js",
    "dist/core/index.d.ts",
  ]) {
    check(packedPaths.has(target), `tarball contains export target ${target}`)
  }

  const binEntries = Object.entries(pkg.bin ?? {})
  check(
    binEntries.length === 6,
    "package.json declares all six bin targets",
    `found ${binEntries.length}`,
  )
  for (const [name, target] of binEntries) {
    const normalized = normalizePackedPath(String(target))
    check(
      normalized.startsWith("dist/") && normalized.endsWith(".js"),
      `${name} bin target points into dist`,
      normalized,
    )
    check(packedPaths.has(normalized), `tarball contains ${name} bin target ${normalized}`)
  }

  const factoryDir = path.join(repoRoot, "factories")
  const factoryIds = (await fs.readdir(factoryDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  check(factoryIds.length >= 2, "shipped factories exist in the workspace")

  const requiredAssets = [
    "package.json",
    "README.md",
    "LICENSE",
    "CONTRIBUTING.md",
    "codex/config.toml.example",
    "codex/hooks/hooks.json",
    "codex/hooks/hooks.user.example.json",
    "codex/prompts/factory.md",
    "codex/README.md",
    "plugin/.claude-plugin/plugin.json",
    "plugin/hooks/hooks.json",
    "plugin/hooks/register.js",
    "plugin/host/daemon.js",
    "plugin/host/host-cli.js",
    "plugin/icon.png",
    "plugin/dist/cli.js",
    "plugin/dist/index.js",
    "plugin/dist/core/index.js",
  ]
  for (const id of factoryIds) {
    requiredAssets.push(
      `factories/${id}/SKILL.md`,
      `plugin/factories/${id}/SKILL.md`,
      `plugin/skills/${id}/SKILL.md`,
    )
    const testsDir = path.join(factoryDir, id, "tests")
    const fixtures = (await fs.readdir(testsDir).catch(() => []))
      .filter((entry) => entry.endsWith(".jsonl"))
      .sort()
    for (const fixture of fixtures) {
      requiredAssets.push(
        `factories/${id}/tests/${fixture}`,
        `plugin/factories/${id}/tests/${fixture}`,
      )
    }
  }
  const missingAssets = requiredAssets.filter((asset) => !packedPaths.has(asset))
  check(
    missingAssets.length === 0,
    "tarball includes shipped factories, fixtures, Codex, and Claude plugin assets",
    missingAssets.join(", "),
  )

  const excludedTopLevel = new Set([
    "tests",
    "notes",
    ".live",
    "AGENTS.md",
    "node_modules",
    "src",
    "coverage",
    ".git",
    ".github",
    ".claude",
    ".codex",
    ".agents",
    ".opencode",
    ".env",
  ])
  const excludedHits = [...packedPaths].filter((packed) => {
    const segments = packed.split("/")
    return excludedTopLevel.has(segments[0]) || segments.includes("node_modules")
  })
  check(
    excludedHits.length === 0,
    "tarball excludes tests, notes, .live, AGENTS.md, node_modules, and source paths",
    excludedHits.slice(0, 10).join(", "),
  )

  try {
    const extract = await runProcess("tar", ["-xzf", tarballPath, "-C", extractDir], {
      cwd: tempRoot,
      timeoutMs: 60_000,
    })
    if (extract.code !== 0) {
      throw new Error(`tar exited ${extract.code}: ${extract.stderr.trim()}`)
    }
  } catch (error) {
    throw new Error(`could not extract packed tarball: ${String(error)}`)
  }

  const extractedPackage = path.join(extractDir, "package")
  const installedPackage = path.join(appDir, "node_modules", "openfactories")
  await fs.mkdir(path.dirname(installedPackage), { recursive: true })
  await fs.cp(extractedPackage, installedPackage, { recursive: true })
  check(
    existsSync(path.join(installedPackage, "package.json")),
    "tarball extracts an installable package",
  )

  const installedPkg = JSON.parse(
    await fs.readFile(path.join(installedPackage, "package.json"), "utf8"),
  )
  const installedPlugin = JSON.parse(
    await fs.readFile(
      path.join(installedPackage, "plugin", ".claude-plugin", "plugin.json"),
      "utf8",
    ),
  )
  check(
    installedPkg.name === pkg.name && installedPkg.version === pkg.version,
    "packed package.json matches workspace name and version",
  )
  check(
    installedPlugin.version === installedPkg.version,
    "packed Claude plugin manifest version matches package version",
    `${installedPlugin.version} != ${installedPkg.version}`,
  )

  // Use the repository's installed runtime dependencies via links to keep the
  // import check offline and isolated. The packed package itself is extracted
  // under the temp directory and never resolves to the repository copy.
  for (const dependency of Object.keys(installedPkg.dependencies ?? {})) {
    const source = path.join(repoRoot, "node_modules", ...dependency.split("/"))
    if (!existsSync(source)) {
      throw new Error(`dependency ${dependency} is not installed; run \`npm ci\` first`)
    }
    const destination = path.join(appDir, "node_modules", ...dependency.split("/"))
    await linkDependency(source, destination)
  }

  const { env, dirs } = await makeIsolatedEnvironment(tempRoot)

  const importCheckPath = path.join(appDir, "import-check.mjs")
  await fs.writeFile(
    importCheckPath,
    [
      'import openfactories, * as root from "openfactories"',
      'import * as core from "openfactories/core"',
      "const problems = []",
      'if (!openfactories || typeof openfactories.setup !== "function") problems.push("default setup")',
      'if (!openfactories || typeof openfactories.server !== "function") problems.push("default server")',
      'if (typeof root.Openfactories !== "function") problems.push("named Openfactories")',
      'if (typeof root.stopCheck !== "function") problems.push("named stopCheck")',
      'if (typeof core.checkFactoryLibrary !== "function") problems.push("core checkFactoryLibrary")',
      'if (typeof core.Openfactories !== "function") problems.push("core Openfactories")',
      "if (problems.length > 0) {",
      "  console.error(problems.join(', '))",
      "  process.exitCode = 1",
      "} else {",
      '  console.log("exports ok")',
      "}",
      "",
    ].join("\n"),
    "utf8",
  )
  const importResult = await runProcess(process.execPath, ["import-check.mjs"], {
    cwd: appDir,
    env,
    timeoutMs: 20_000,
  })
  check(
    importResult.code === 0 && importResult.stdout.includes("exports ok"),
    "packed package exports `openfactories` and `openfactories/core` import from an isolated directory",
    `exit=${importResult.code} stderr=${importResult.stderr.trim().slice(0, 500)}`,
  )

  const binRuns = {
    openfactories: {
      args: ["help"],
      code: 0,
      stdout: "Usage: openfactories check",
    },
    "openfactories-codex-host": {
      args: ["--help"],
      code: 0,
      stdout: "Usage: openfactories-host",
    },
    "openfactories-host": {
      args: ["--help"],
      code: 0,
      stdout: "Usage: openfactories-host",
    },
    "openfactories-claude-host": {
      args: ["--help"],
      code: 0,
      stdout: "Usage",
    },
    "openfactories-hook": {
      args: [],
      code: 0,
      stdout: "{}",
      stderr: "Usage: openfactories-hook",
    },
    "openfactories-mcp": {
      code: 0,
      stdin: "",
      timeoutMs: 20_000,
    },
  }

  for (const [name, target] of binEntries) {
    const normalized = normalizePackedPath(String(target))
    const binPath = path.join(installedPackage, normalized)
    const workDir = path.join(workRoot, name)
    const projectDir = path.join(workDir, "project")
    await fs.mkdir(projectDir, { recursive: true })

    const exists = existsSync(binPath)
    check(exists, `${name} target exists in the extracted package`)
    if (!exists) continue
    const binSource = await fs.readFile(binPath, "utf8")
    check(
      binSource.split(/\r?\n/)[0] === "#!/usr/bin/env node",
      `${name} starts with the Node shebang`,
    )

    const plan = binRuns[name]
    if (!plan) {
      check(false, `${name} has a safe verification invocation`)
      continue
    }

    if (name === "openfactories-claude-host") {
      const help = await runProcess(process.execPath, [binPath, "--help"], {
        cwd: projectDir,
        env,
        timeoutMs: 15_000,
      })
      if (!help.timedOut && help.code === 0) {
        check(true, `${name} --help exits 0 without starting a daemon`)
        continue
      }
      const refusal = await runProcess(process.execPath, [binPath], {
        cwd: projectDir,
        env,
        timeoutMs: 15_000,
      })
      const noWrites = !existsSync(path.join(projectDir, ".claude"))
      check(
        !refusal.timedOut && refusal.code === 2 && refusal.stderr.includes("--project is required"),
        `${name} safely refuses a missing --project without starting a daemon`,
        `exit=${refusal.code} stderr=${refusal.stderr.trim().slice(0, 300)}`,
      )
      check(noWrites, `${name} refusal writes nothing into the project directory`)
      notes.push(
        `${name} has no --help/version exit-0 path; verified its safe non-starting refusal (exit 2) instead`,
      )
      continue
    }

    const args = Array.isArray(plan.args) ? [...plan.args] : []
    if (name === "openfactories-mcp") {
      args.push(
        "--project",
        projectDir,
        "--data",
        path.join(workDir, "data"),
        "--home",
        path.join(dirs.home, "codex-mcp"),
      )
    }
    const result = await runProcess(process.execPath, [binPath, ...args], {
      cwd: projectDir,
      env,
      input: plan.stdin,
      timeoutMs: plan.timeoutMs ?? 15_000,
    })
    check(
      !result.timedOut && result.code === plan.code,
      `${name} executes safely with exit code ${plan.code}`,
      `exit=${result.code} signal=${result.signal} timedOut=${result.timedOut} stderr=${result.stderr.trim().slice(0, 400)}`,
    )
    if (plan.stdout) {
      check(
        result.stdout.includes(plan.stdout),
        `${name} prints expected output`,
        result.stdout.trim().slice(0, 300),
      )
    }
    if (plan.stderr) {
      check(
        result.stderr.includes(plan.stderr),
        `${name} prints expected usage hint`,
        result.stderr.trim().slice(0, 300),
      )
    }
  }
}

async function main() {
  assertBuildOutputs()
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-pack-"))
  let cleanupError
  try {
    await verifyPackage(tempRoot)
  } finally {
    try {
      await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (error) {
      cleanupError = error
    }
  }
  if (cleanupError) {
    failures.push(`failed to remove temp directory ${tempRoot}: ${String(cleanupError)}`)
  }
  if (failures.length > 0) {
    console.error(`\npackage verification failed (${failures.length} issue(s))`)
    process.exitCode = 1
    return
  }
  for (const note of notes) console.log(`note - ${note}`)
  console.log("\npackage verification passed")
}

main().catch((error) => {
  console.error(
    `package verification failed: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exitCode = 1
})

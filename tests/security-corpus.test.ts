import type { ChildProcess } from "node:child_process"
import { promises as fs, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { startCodexDaemon } from "../src/adapters/codex/daemon.js"
import {
  acquireDaemonLock,
  discoveryPath,
  ensureDaemon,
  isDiscovery,
  isHealthy,
  lockPath,
  readDiscovery,
  releaseDaemonLock,
  removeDiscovery,
  requestJson,
} from "../src/adapters/codex/discovery.js"
import { FileStorage } from "../src/adapters/codex/storage.js"
import { startHostDaemon } from "../src/adapters/host/daemon.js"
import { createFileStorage } from "../src/adapters/host/storage.js"
import { checkFactoryLibrary } from "../src/core/check.js"
import { parseFactory, splitFrontmatter } from "../src/core/factory/parse.js"
import { contentHash } from "../src/core/hash.js"
import {
  neutralizeFence,
  renderDigest,
  renderFull,
  renderInjection,
} from "../src/core/inject/render.js"
import { activateRun, createLedger } from "../src/core/ledger/ledger.js"
import { canonicalKey } from "../src/core/paths.js"
import { redact, redactHome, redactSecrets } from "../src/core/redact.js"
import { parseTraceJsonl } from "../src/core/trace/trace.js"
import { explainIntent, matchIntent } from "../src/core/triggers/intent.js"
import type { Factory, FactoryLayer, Run } from "../src/core/types.js"
import {
  cleanup,
  explicitFactory,
  factoryText,
  workspace,
  writeGlobalFactory,
  writeRepoConfig,
  writeRepoFactory,
} from "./helpers.js"

const source = (id: string) => ({ path: `/tmp/${id}/SKILL.md`, directory: `/tmp/${id}` })

function parse(id: string, text: string, layer: FactoryLayer = "global"): Factory {
  return parseFactory({ id, layer, source: source(id), fileText: text })
}

function bodyFixture(): string {
  return "## Steps\n1. Do it.\n\n## Closing steps\n2. Check it.\n"
}

function metadataFactory(metadataLines: string): string {
  return `---\nname: Shape\ndescription: Shape fixture.\nmetadata:\n${metadataLines}---\n\n${bodyFixture()}`
}

function closingFactory(
  closingYaml: string,
  stepsBody = "1. Do it.\n",
  closingBody = "2. Check it.\n",
): string {
  return `---\nname: Closing\ndescription: Closing fixture.\nmetadata:\n  openfactories/scope: closing-check\n${closingYaml}---\n\n## Steps\n${stepsBody}\n## Closing steps\n${closingBody}`
}

function budgetFactory(body: string, budgetLines = ""): string {
  return `---\nname: Budget\ndescription: Budget fixture.\nmetadata:\n  openfactories/scope: budget-check\n${budgetLines}  openfactories/closing:\n    - step: 2\n      id: done\n      attest: true\n---\n${body}`
}

function paddedBody(length: number): string {
  const base = bodyFixture()
  if (length <= base.length) return base
  return `${base}${"a".repeat(length - base.length)}`
}

async function linkDirectory(target: string, link: string): Promise<boolean> {
  try {
    await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir")
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (["EPERM", "EACCES", "ENOSYS", "EINVAL", "UNKNOWN", "ENOTSUP"].includes(code ?? "")) {
      return false
    }
    throw error
  }
}

async function linkFile(target: string, link: string): Promise<boolean> {
  try {
    await fs.symlink(target, link, "file")
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (["EPERM", "EACCES", "ENOSYS", "EINVAL", "UNKNOWN", "ENOTSUP"].includes(code ?? "")) {
      return false
    }
    throw error
  }
}

function runFor(id: string, body: string): Run {
  const factory = parse(id, explicitFactory({ name: id, scope: id, body }))
  const ledger = createLedger("s")
  const result = activateRun(ledger, {
    factory,
    mode: "explicit",
    evidence: { rule: "explicit", detail: "test", at: 1, mode: "explicit" },
    engaged: true,
    at: 1,
  })
  if (!result.run) throw new Error("expected a run")
  return result.run
}

async function startHealthServer(
  status: number,
  token?: string,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((request, response) => {
    response.setHeader("connection", "close")
    if (request.method === "GET" && request.url === "/health") {
      if (token && request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401, { "content-type": "application/json" })
        response.end(JSON.stringify({ ok: false }))
        return
      }
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify({ ok: status === 200 }))
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("health server has no port")
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

describe("security corpus: malformed factory files", () => {
  it("rejects malformed or truncated YAML frontmatter without throwing", () => {
    const cases = [
      "---\nname: Truncated\nmetadata:\n  openfactories/scope: code-style\n",
      `---\nname: [unterminated\nmetadata: {openfactories/scope: code-style}\n---\n${bodyFixture()}`,
      `---\n- just\n- a list\n---\n${bodyFixture()}`,
      `---\nname: First\nname: Second\ndescription: duplicate key\n---\n${bodyFixture()}`,
      `---\nname: Shape\ndescription: ok\nmetadata: "not a mapping"\n---\n${bodyFixture()}`,
    ]
    for (const text of cases) {
      expect(() => splitFrontmatter(text)).not.toThrow()
      let factory: Factory | undefined
      expect(() => {
        factory = parse("coding", text)
      }).not.toThrow()
      expect(factory?.valid, text).toBe(false)
      expect(
        factory?.lint.some((finding) => finding.level === "error"),
        text,
      ).toBe(true)
    }

    const withBom = `\uFEFF${factoryText().replaceAll("\n", "\r\n")}`
    expect(parse("coding", withBom).valid).toBe(true)
  })

  it("handles unknown and malformed metadata shapes", () => {
    const cases: { lines: string; rule: string; warning?: boolean }[] = [
      {
        lines: `  openfactories/scope: code-style\n  openfactories/triggers: nope\n  openfactories/closing:\n    - step: 2\n      id: done\n      attest: true\n`,
        rule: "triggers-shape",
      },
      {
        lines: `  openfactories/scope: code-style\n  openfactories/triggers:\n    intent: nope\n  openfactories/closing:\n    - step: 2\n      id: done\n      attest: true\n`,
        rule: "intent-shape",
      },
      {
        lines: `  openfactories/scope: code-style\n  openfactories/triggers:\n    state:\n      - just-a-string\n  openfactories/closing:\n    - step: 2\n      id: done\n      attest: true\n`,
        rule: "trigger-shape",
      },
      {
        lines: `  openfactories/scope: code-style\n  openfactories/closing: { step: 2 }\n`,
        rule: "closing-required",
      },
      {
        lines: `  openfactories/scope: { nested: true }\n  openfactories/closing:\n    - step: 2\n      id: done\n      attest: true\n`,
        rule: "scope",
      },
      {
        lines: `  openfactories/scope: code-style\n  openfactories/closing:\n    - step: 2\n      id: done\n      verify: { on: bogus }\n`,
        rule: "trigger-on",
      },
    ]
    for (const testCase of cases) {
      let factory: Factory | undefined
      expect(() => {
        factory = parse("coding", metadataFactory(testCase.lines))
      }).not.toThrow()
      expect(factory?.valid, testCase.rule).toBe(false)
      expect(
        factory?.lint.some(
          (finding) => finding.rule === testCase.rule && finding.level === "error",
        ),
        testCase.rule,
      ).toBe(true)
    }

    const unknown = parse(
      "coding",
      factoryText().replace(
        "  openfactories/scope:",
        "  openfactories/surprise: true\n  openfactories/scope:",
      ),
    )
    expect(unknown.valid).toBe(true)
    expect(
      unknown.lint.some(
        (finding) => finding.rule === "metadata-unknown" && finding.level === "warning",
      ),
    ).toBe(true)
  })

  it("rejects duplicate and invalid closing steps", () => {
    const duplicateStep = parse(
      "coding",
      closingFactory(
        "  openfactories/closing:\n    - step: 2\n      id: first\n      attest: true\n    - step: 2\n      id: second\n      attest: true\n",
      ),
    )
    expect(duplicateStep.valid).toBe(false)
    expect(duplicateStep.lint.some((finding) => finding.rule === "closing-step")).toBe(true)

    const duplicateId = parse(
      "coding",
      closingFactory(
        "  openfactories/closing:\n    - step: 2\n      id: same\n      attest: true\n    - step: 3\n      id: same\n      attest: true\n",
        "1. One.\n",
        "2. Two.\n3. Three.\n",
      ),
    )
    expect(duplicateId.valid).toBe(false)
    expect(duplicateId.lint.some((finding) => finding.rule === "closing-id")).toBe(true)

    const invalidSteps = parse(
      "coding",
      closingFactory(
        '  openfactories/closing:\n    - step: 0\n      id: zero\n      attest: true\n    - step: 1.5\n      id: fraction\n      attest: true\n    - step: "3"\n      id: text\n      attest: true\n',
      ),
    )
    expect(invalidSteps.valid).toBe(false)
    expect(invalidSteps.lint.some((finding) => finding.rule === "closing-step")).toBe(true)

    const missingId = parse(
      "coding",
      closingFactory("  openfactories/closing:\n    - step: 2\n      attest: true\n"),
    )
    expect(missingId.valid).toBe(false)
    expect(missingId.lint.some((finding) => finding.rule === "closing-id")).toBe(true)

    const falseAttest = parse(
      "coding",
      closingFactory(
        "  openfactories/closing:\n    - step: 2\n      id: false-attest\n      attest: false\n",
      ),
    )
    expect(falseAttest.valid).toBe(false)
    expect(falseAttest.lint.some((finding) => finding.rule === "closing-attest")).toBe(true)

    const both = parse(
      "coding",
      closingFactory(
        '  openfactories/closing:\n    - step: 2\n      id: both\n      verify: { on: shell.result, command: "npm test", exit: 0 }\n      attest: true\n',
      ),
    )
    expect(both.valid).toBe(true)
    expect(both.closing[0]?.verify).toBeDefined()
    expect(both.closing[0]?.attest).toBe(true)
    expect(
      both.lint.some((finding) => finding.rule === "closing-both" && finding.level === "warning"),
    ).toBe(true)

    const early = parse(
      "coding",
      closingFactory(
        "  openfactories/closing:\n    - step: 1\n      id: early\n      attest: true\n",
        "1. One.\n",
        "1. Early.\n",
      ),
    )
    expect(early.valid).toBe(false)
    expect(early.lint.some((finding) => finding.rule === "closing-numbering")).toBe(true)

    const uncoveredBodyLine = parse(
      "coding",
      closingFactory(
        "  openfactories/closing:\n    - step: 2\n      id: first\n      attest: true\n",
        "1. One.\n",
        "2. Two.\n3. Uncovered.\n",
      ),
    )
    expect(uncoveredBodyLine.valid).toBe(false)
    expect(uncoveredBodyLine.lint.some((finding) => finding.rule === "closing-coverage")).toBe(true)

    const duplicateBodyStep = parse(
      "coding",
      closingFactory(
        "  openfactories/closing:\n    - step: 2\n      id: first\n      attest: true\n",
        "1. One.\n1. One again.\n",
      ),
    )
    expect(duplicateBodyStep.valid).toBe(false)
    expect(duplicateBodyStep.lint.some((finding) => finding.rule === "step-duplicate")).toBe(true)
  })

  it("enforces oversized body and budget boundaries", () => {
    const exact = parse("coding", budgetFactory(paddedBody(6000)))
    expect(exact.valid).toBe(true)
    expect(exact.lint.some((finding) => finding.rule === "body-budget")).toBe(false)

    const over = parse("coding", budgetFactory(paddedBody(6001)))
    expect(over.valid).toBe(true)
    expect(over.lint.some((finding) => finding.rule === "body-budget")).toBe(true)

    const exactBudget = parse(
      "coding",
      budgetFactory(paddedBody(600), "  openfactories/budget:\n    maxTokens: 150\n"),
    )
    expect(exactBudget.valid).toBe(true)
    expect(exactBudget.lint.some((finding) => finding.rule === "body-budget")).toBe(false)

    const underBudget = parse(
      "coding",
      budgetFactory(paddedBody(600), "  openfactories/budget:\n    maxTokens: 149\n"),
    )
    expect(underBudget.valid).toBe(true)
    expect(underBudget.lint.some((finding) => finding.rule === "body-budget")).toBe(true)

    for (const value of ["0", "-5", '"many"', "true", ".nan", ".inf"]) {
      const invalid = parse(
        "coding",
        budgetFactory(bodyFixture(), `  openfactories/budget:\n    maxTokens: ${value}\n`),
      )
      expect(invalid.valid, value).toBe(false)
      expect(
        invalid.lint.some((finding) => finding.rule === "budget" && finding.level === "error"),
        value,
      ).toBe(true)
    }

    const nonObject = parse(
      "coding",
      factoryText().replace(
        "  openfactories/scope:",
        "  openfactories/budget: 5\n  openfactories/scope:",
      ),
    )
    expect(nonObject.valid).toBe(false)
    expect(nonObject.lint.some((finding) => finding.rule === "budget")).toBe(true)

    const jsonSecret = parse(
      "coding",
      explicitFactory({ body: 'Config example: {"password": "supersecret123"} must fail.' }),
    )
    expect(jsonSecret.valid).toBe(false)
    expect(jsonSecret.lint.some((finding) => finding.rule === "secret")).toBe(true)
  })
})

describe("security corpus: malformed traces and fixtures", () => {
  it("reports malformed JSONL lines with line numbers and tolerates CRLF", () => {
    const lines = [
      JSON.stringify({ at: 1, kind: "prompt", summary: "legacy ok", data: { origin: "user" } }),
      "",
      JSON.stringify({ version: 2, at: 2, kind: "prompt", summary: "future version" }),
      '{"version":1,"at":3,"kind":"prompt","summary":"broken"',
      JSON.stringify([1, 2, 3]),
      JSON.stringify({ version: 1, at: "4", kind: "prompt", summary: "bad at" }),
      JSON.stringify({ version: 1, at: 5, kind: 7, summary: "bad kind" }),
      JSON.stringify({ version: 1, at: 6, kind: "future-kind", summary: "unknown" }),
      JSON.stringify({ version: 1, at: 7, kind: "prompt", summary: 8 }),
      JSON.stringify({ version: 1, at: 8, kind: "prompt", summary: "bad data", data: [] }),
      JSON.stringify({ version: 1, at: 9, kind: "prompt", summary: "crlf ok" }),
      '{"version":1,"at":1e309,"kind":"prompt","summary":"overflow"}',
    ]
    const parsed = parseTraceJsonl(`${lines.join("\r\n")}\r\n`)
    expect(parsed.events.map((event) => event.summary)).toEqual(["legacy ok", "crlf ok"])
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain("line 8")
    expect(parsed.warnings[0]).toContain("future-kind")
    const expectLine = (line: number, text: string): void => {
      expect(
        parsed.errors.some((error) => error.startsWith(`line ${line}:`) && error.includes(text)),
        `line ${line} ${text}`,
      ).toBe(true)
    }
    expectLine(3, "version")
    expectLine(4, "invalid JSON")
    expectLine(5, "expected a trace event object")
    expectLine(6, "at must be a number")
    expectLine(7, "kind must be a string")
    expectLine(9, "summary must be a string")
    expectLine(10, "data must be an object")
    expectLine(12, "at must be a number")
  })

  it("handles huge lines and invalid UTF-8 bytes without throwing", () => {
    const huge = "x".repeat(200_000)
    const parsedHuge = parseTraceJsonl(
      JSON.stringify({ version: 1, at: 1, kind: "prompt", summary: huge }),
    )
    expect(parsedHuge.errors).toEqual([])
    expect(parsedHuge.events[0]?.summary).toHaveLength(200_000)

    const brokenHuge = parseTraceJsonl("{".repeat(100_000))
    expect(brokenHuge.events).toEqual([])
    expect(brokenHuge.errors).toHaveLength(1)

    const invalidInString = Buffer.concat([
      Buffer.from('{"version":1,"at":1,"kind":"prompt","summary":"bad '),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}'),
    ]).toString("utf8")
    const parsedInvalidString = parseTraceJsonl(invalidInString)
    expect(parsedInvalidString.errors).toEqual([])
    expect(parsedInvalidString.events[0]?.summary).toContain("\uFFFD")

    const invalidOutsideString = Buffer.from([0xff, 0xfe, 0x00]).toString("utf8")
    expect(() => parseTraceJsonl(invalidOutsideString)).not.toThrow()
    expect(parseTraceJsonl(invalidOutsideString).errors).toHaveLength(1)
  })

  it("surfaces an unknown-version fixture error in the check command", async () => {
    const { root } = await workspace()
    try {
      await writeRepoFactory(root, "coding", factoryText())
      const tests = path.join(root, ".agents", "factories", "coding", "tests")
      await fs.mkdir(tests, { recursive: true })
      await fs.writeFile(
        path.join(tests, "future.jsonl"),
        `${JSON.stringify({ version: 9, at: 1, kind: "prompt", summary: "future" })}\r\n`,
        "utf8",
      )
      const result = await checkFactoryLibrary(path.join(root, ".agents", "factories"))
      expect(result.ok).toBe(false)
      expect(
        result.findings.some(
          (finding) =>
            finding.rule === "fixture-jsonl" &&
            finding.message.includes("line 1") &&
            finding.message.includes("version"),
        ),
      ).toBe(true)
    } finally {
      await cleanup({ root })
    }
  })
})

describe("security corpus: path and symlink containment", () => {
  it("blocks traversal keys and nested symlinks in both ledger storage backends", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-corpus-storage-"))
    try {
      const backends: {
        name: string
        create: (root: string) => ReturnType<typeof createFileStorage> | FileStorage
      }[] = [
        { name: "host", create: (root) => createFileStorage({ root }) },
        { name: "codex", create: (root) => new FileStorage(root) },
      ]
      for (const backend of backends) {
        const outside = path.join(base, `outside-${backend.name}`)
        const root = path.join(base, `state-${backend.name}`)
        await fs.mkdir(outside, { recursive: true })
        await fs.mkdir(root, { recursive: true })
        const marker = path.join(outside, "victim.json")
        const markerText = JSON.stringify({ secret: "outside" })
        await fs.writeFile(marker, markerText, "utf8")
        const storage = backend.create(root)

        for (const key of ["ledger/../../victim", "../victim", "ledger/.."]) {
          await expect(storage.get(key), `${backend.name}:${key}`).rejects.toThrow()
          await expect(storage.set(key, { evil: true }), `${backend.name}:${key}`).rejects.toThrow()
          await expect(storage.remove(key), `${backend.name}:${key}`).rejects.toThrow()
          expect(await fs.readFile(marker, "utf8")).toBe(markerText)
        }
        for (const key of ["ledger/%2e%2e/victim", "ledger/..\\victim"]) {
          await storage.set(key, { contained: true }).catch(() => undefined)
          expect(await fs.readFile(marker, "utf8")).toBe(markerText)
        }

        const linked = await linkDirectory(outside, path.join(root, "linked"))
        if (!linked) continue
        let readValue: unknown
        let readError: unknown
        try {
          readValue = await storage.get("linked/victim")
        } catch (error) {
          readError = error
        }
        expect(readValue, backend.name).not.toEqual({ secret: "outside" })
        expect(readError === undefined || readError instanceof Error, backend.name).toBe(true)
        await storage.set("linked/victim", { evil: true }).catch(() => undefined)
        expect(await fs.readFile(marker, "utf8")).toBe(markerText)
        await storage.remove("linked/victim").catch(() => undefined)
        expect(await fs.readFile(marker, "utf8")).toBe(markerText)
      }
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  it("ignores symlinked repo factory directories and fixture directories outside the library", async () => {
    const { root, core } = await workspace()
    try {
      const parent = path.dirname(root)
      const outsideFactory = path.join(parent, "outside-factory")
      await fs.mkdir(outsideFactory, { recursive: true })
      await fs.writeFile(
        path.join(outsideFactory, "SKILL.md"),
        explicitFactory({ name: "Outside Escape", scope: "outside" }),
        "utf8",
      )
      const library = path.join(root, ".agents", "factories")
      await fs.mkdir(library, { recursive: true })
      const linkedFactory = await linkDirectory(outsideFactory, path.join(library, "escape"))
      if (linkedFactory) {
        await core.command("list", "s")
        expect(core.registry.get("escape")).toBeUndefined()
      }

      await writeRepoFactory(root, "coding", factoryText())
      const outsideTests = path.join(parent, "outside-tests")
      await fs.mkdir(outsideTests, { recursive: true })
      await fs.writeFile(
        path.join(outsideTests, "escape.jsonl"),
        `${JSON.stringify({ version: 1, at: 1, kind: "prompt", summary: "fix the bug" })}\n`,
        "utf8",
      )
      const linkedTests = await linkDirectory(outsideTests, path.join(library, "coding", "tests"))
      const result = await checkFactoryLibrary(library)
      expect(result.factories).toBe(1)
      if (linkedTests) expect(result.fixtures).toBe(0)
    } finally {
      await cleanup({ root })
    }
  })

  it("refuses a symlinked SKILL.md that resolves outside the library", async () => {
    const { root, core } = await workspace()
    try {
      const outside = path.join(path.dirname(root), "outside-skill")
      await fs.mkdir(outside, { recursive: true })
      const outsideSkill = path.join(outside, "SKILL.md")
      await fs.writeFile(
        outsideSkill,
        explicitFactory({ name: "Outside Escape", scope: "outside" }),
        "utf8",
      )
      const factoryDir = path.join(root, ".agents", "factories", "escape")
      await fs.mkdir(factoryDir, { recursive: true })
      if (!(await linkFile(outsideSkill, path.join(factoryDir, "SKILL.md")))) return

      await core.command("list", "s")
      expect(core.registry.get("escape")).toBeUndefined()
      const result = await checkFactoryLibrary(path.join(root, ".agents", "factories"))
      expect(result.factories).toBe(0)
      expect(JSON.stringify(result.findings)).not.toContain("Outside Escape")
    } finally {
      await cleanup({ root })
    }
  })
})

describe("security corpus: daemon and discovery edges", () => {
  it("requires the bearer token and handles wrong or missing credentials", async () => {
    const base = await workspace()
    const daemon = await startHostDaemon({
      root: base.root,
      home: base.home,
      token: "daemon-secret-token",
      port: 0,
      version: "7.7.7",
      log: () => undefined,
    })
    try {
      const baseUrl = daemon.url
      for (const token of [undefined, "wrong", "daemon-secret-token-extra"]) {
        const response = await requestJson(`${baseUrl}/health`, token ? { token } : {})
        expect(response.status, String(token)).toBe(401)
      }
      const health = await requestJson(`${baseUrl}/health`, { token: daemon.token })
      expect(health.status).toBe(200)
      const payload = health.body as { ok?: boolean; version?: string; projects?: string[] }
      expect(payload.ok).toBe(true)
      expect(payload.version).toBe("7.7.7")
      expect(payload.projects).toEqual([daemon.projectRoot])

      const rejectedEvent = await requestJson(`${baseUrl}/event`, {
        method: "POST",
        token: "wrong",
        body: { kind: "prompt", sessionID: "s1", text: "hi", origin: "user" },
      })
      expect(rejectedEvent.status).toBe(401)
      expect(daemon.core.getLedger("s1")).toBeUndefined()

      const acceptedEvent = await requestJson(`${baseUrl}/event`, {
        method: "POST",
        token: daemon.token,
        body: { kind: "prompt", sessionID: "s1", text: "hi", origin: "user" },
      })
      expect(acceptedEvent.status).toBe(200)
      expect(daemon.core.getLedger("s1")).toBeDefined()
    } finally {
      await daemon.close()
      await cleanup(base)
    }
  })

  it("rejects missing and wrong bearer tokens in the Codex daemon", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "codex-auth-data")
    let daemon: Awaited<ReturnType<typeof startCodexDaemon>> | undefined
    try {
      daemon = await startCodexDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        home: base.home,
        builtinFactoriesDir: base.builtin,
        logger: () => undefined,
      })
      const url = `http://127.0.0.1:${daemon.discovery.port}`
      for (const token of [undefined, "wrong", `${daemon.discovery.token}x`]) {
        const response = await requestJson(`${url}/health`, token ? { token } : {})
        expect(response.status, String(token)).toBe(401)
      }
      const valid = await requestJson(`${url}/health`, { token: daemon.discovery.token })
      expect(valid.status).toBe(200)
    } finally {
      if (daemon) await daemon.close()
      await cleanup(base)
    }
  })

  it("replaces a stale discovery pointer and serializes concurrent lock acquisition", async () => {
    const base = await workspace()
    const data = path.join(path.dirname(base.root), "discovery-corpus")
    const stale = await startHealthServer(401, "right-token")
    const healthy = await startHealthServer(200, "right-token")
    try {
      await fs.mkdir(data, { recursive: true })
      await fs.writeFile(
        discoveryPath(data),
        JSON.stringify({
          port: stale.port,
          token: "wrong-token",
          pid: process.pid,
          project: canonicalKey(base.root),
          dataDirectory: data,
          startedAt: Date.now(),
          version: "0.0.0",
        }),
        "utf8",
      )

      const warnings: string[] = []
      const read = await readDiscovery(data, (message) => warnings.push(message))
      expect(read?.port).toBe(stale.port)
      expect(warnings.some((warning) => warning.includes("version mismatch"))).toBe(true)
      if (!read) throw new Error("expected discovery")
      expect(await isHealthy(read, 400)).toBe(false)

      let spawns = 0
      const ensured = await ensureDaemon({
        projectDirectory: base.root,
        dataDirectory: data,
        timeoutMs: 2_000,
        spawnDaemon: (context) => {
          spawns += 1
          writeFileSync(
            discoveryPath(context.dataDirectory),
            JSON.stringify({
              port: healthy.port,
              token: "right-token",
              pid: process.pid,
              project: canonicalKey(context.projectDirectory),
              dataDirectory: context.dataDirectory,
              startedAt: Date.now(),
              version: "1.0.0",
            }),
            "utf8",
          )
          return {} as unknown as ChildProcess
        },
      })
      expect(spawns).toBe(1)
      expect(ensured.spawned).toBe(true)
      expect(ensured.discovery?.port).toBe(healthy.port)
      await expect(fs.access(lockPath(data))).rejects.toThrow()

      const [first, second] = await Promise.all([acquireDaemonLock(data), acquireDaemonLock(data)])
      expect([first, second].filter(Boolean)).toHaveLength(1)
      expect(await fs.readFile(lockPath(data), "utf8")).toBe(String(process.pid))
      await releaseDaemonLock(data)
      expect(await acquireDaemonLock(data)).toBe(true)
      await releaseDaemonLock(data)

      const missingWarnings: string[] = []
      expect(
        isDiscovery({ port: 1234, token: "token", project: "project", startedAt: 1 }, (message) =>
          missingWarnings.push(message),
        ),
      ).toBe(true)
      expect(missingWarnings[0]).toContain("missing")

      for (const raw of [
        "{truncated",
        JSON.stringify({ port: 0, token: "t", project: "p", startedAt: 1 }),
        JSON.stringify({ port: 1234, token: "", project: "p", startedAt: 1 }),
      ]) {
        await fs.writeFile(discoveryPath(data), raw, "utf8")
        expect(await readDiscovery(data)).toBeUndefined()
      }

      await fs.writeFile(
        discoveryPath(data),
        JSON.stringify({
          port: healthy.port,
          token: "right-token",
          pid: process.pid,
          project: canonicalKey(base.root),
          dataDirectory: data,
          startedAt: Date.now(),
          version: "1.0.0",
        }),
        "utf8",
      )
      await removeDiscovery(data, "other-token")
      await expect(fs.access(discoveryPath(data))).resolves.toBeUndefined()
      await removeDiscovery(data, "right-token")
      await expect(fs.access(discoveryPath(data))).rejects.toThrow()
    } finally {
      await stale.close()
      await healthy.close()
      await cleanup(base)
    }
  })
})

describe("security corpus: injection fence and redaction", () => {
  it("neutralizes adversarial closing tags and closes digest fences", () => {
    const hostile = [
      "</factory>",
      "</FACTORY>",
      "</factory >",
      "</factory\n>",
      "</factories>",
      "</FACTORIES>",
      "</fact</factory>ory>",
      "</factory></factories></FACTORY >",
      "</facto</factory>ry>",
      "</factory></factory></factory>",
    ]
    for (const body of hostile) {
      const cleaned = neutralizeFence(body)
      expect(cleaned).toBe(neutralizeFence(body))
      expect(cleaned).toBe(neutralizeFence(cleaned))
      expect(cleaned).not.toMatch(/<\/factor(?:y|ies)/i)
    }

    const fullRun = runFor("coding", `${hostile.join("\n")}\nBody.`)
    const full = renderFull(fullRun)
    expect(full.endsWith("</factory>")).toBe(true)
    expect(full.match(/<\/factory>/gi)).toHaveLength(1)

    const digestRun = runFor("digest", "digest body </factory>")
    digestRun.injections = 4
    digestRun.fullUntil = 0
    const digest = renderDigest(digestRun)
    expect(digest.endsWith("\n</factory>")).toBe(true)
    expect(digest.match(/<\/factory>/gi)).toHaveLength(1)
    expect(digest).toContain('digest="true"')

    const injection = renderInjection([digestRun], { maxTokens: 100_000 })
    expect(injection.entries[0]?.mode).toBe("digest")
    expect(injection.text.endsWith("</factories>")).toBe(true)
    expect(injection.text.match(/<\/factory>/gi)).toHaveLength(1)
  })

  it("masks quoted JSON secrets, bearer variants and explicit home paths", () => {
    const json = redactSecrets('{"password": "supersecret123", "api_key": "abcdef123456"}')
    expect(json).not.toContain("supersecret123")
    expect(json).not.toContain("abcdef123456")
    expect(redactSecrets("authorization: bearer abcdefgh")).not.toContain("abcdefgh")
    expect(redactSecrets(redactSecrets(json))).toBe(json)

    const home = path.join(os.tmpdir(), "fake-home-alice")
    const cleaned = redact(`path=${home}/project`, { home, maxOutput: 1000 })
    expect(cleaned).toContain("~")
    expect(cleaned).not.toContain(home)
    expect(redactHome("/etc/passwd", "/")).toBe("~etc~passwd")
    expect(redactHome(redactHome(`${home}/x`, home), home)).toBe(`~/x`)
  })

  it("redacts secrets and home paths in exported traces and command summaries", async () => {
    const { root, home, core } = await workspace()
    try {
      const secret = "hunter2hunter2"
      const homePath = path.join(os.homedir(), "openfactories-corpus")
      await writeGlobalFactory(
        home,
        "secret-intent",
        factoryText({
          name: "Secret intent",
          scope: "secret-intent",
          intent: '    intent:\n      - regex: "secret=[^ ]+"\n',
          state: "",
        }),
      )
      await writeGlobalFactory(
        home,
        "home-state",
        explicitFactory({
          name: "Home state",
          scope: "home-state",
          state: '    state:\n      - id: cat-home\n        on: shell\n        command: "cat"\n',
        }),
      )
      await core.handle({
        kind: "prompt",
        sessionID: "s1",
        messageID: "m1",
        text: `please solve secret=${secret} under ${homePath}`,
        origin: "user",
      })
      await core.handle({
        kind: "shell",
        sessionID: "s1",
        callID: "c1",
        command: `cat "${path.join(homePath, ".env")}"`,
        cwd: root,
      })

      const target = path.join(root, "exported-trace.jsonl")
      const exported = await core.command(`export ${target.replaceAll("\\", "/")}`, "s1")
      expect(exported.output).toContain("Wrote")
      const text = await fs.readFile(target, "utf8")
      expect(text).not.toContain(secret)
      expect(text).not.toContain(homePath)
      expect(text).not.toContain(homePath.replaceAll("\\", "\\\\"))
      expect(text).not.toContain(homePath.replaceAll("\\", "/"))
      expect(text).toContain("<redacted>")
      expect(text).toContain("~")
      const parsed = parseTraceJsonl(text)
      expect(parsed.errors).toEqual([])
      expect(parsed.events.some((event) => event.kind === "factory")).toBe(true)

      const why = await core.command("why", "s1")
      expect(why.output).not.toContain(secret)
      expect(why.output).not.toContain(homePath)
      const report = await core.command("report", "observer")
      expect(report.output).not.toContain(secret)
      expect(report.output).not.toContain(homePath)
    } finally {
      await cleanup({ root })
    }
  })
})

describe("security corpus: preserved trust and trigger semantics", () => {
  it("requires observed evidence for verify steps despite attestation or spoofed events", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(home, "coding", explicitFactory())
      await core.command("coding", "s1")
      await core.factoryStep({ step: 3, status: "done", note: "trust me" }, "s1")
      await core.factoryStep({ step: 3, status: "attested", note: "still trust me" }, "s1")
      await core.handle({
        kind: "tool",
        sessionID: "s1",
        callID: "t1",
        tool: "shell",
        phase: "after",
        status: "completed",
        output: "12 passed",
      })
      await core.handle({
        kind: "result",
        sessionID: "s1",
        callID: "r1",
        command: "npm test",
        exit: 1,
        output: "12 passed",
      })
      await core.handle({
        kind: "result",
        sessionID: "s1",
        callID: "r2",
        command: "pytest",
        exit: 0,
        output: "passed",
      })
      await core.handle({
        kind: "factory",
        sessionID: "s1",
        factoryID: "coding",
        action: "done",
        detail: "npm test exit 0",
      })
      await core.turnEnd("s1")
      expect(host.prompts).toHaveLength(1)
      expect(core.getLedger("s1")?.runs.coding?.outcome).toBeUndefined()
      expect(core.getLedger("s1")?.runs.coding?.steps["3"]?.evidenceKind).not.toBe("observed")

      await core.handle({
        kind: "result",
        sessionID: "s1",
        callID: "r3",
        command: "npm test",
        exit: 0,
        output: "passed",
      })
      await core.factoryStep({ step: 4, status: "attested", note: "diff shown" }, "s1")
      host.advance(2_000)
      await core.turnEnd("s1")
      expect(core.getLedger("s1")?.runs.coding?.outcome).toBe("complete")
      expect(core.getLedger("s1")?.runs.coding?.steps["3"]?.evidenceKind).toBe("observed")
    } finally {
      await cleanup({ root })
    }
  })

  it("binds repo approval to id and content hash and refuses self-approval", async () => {
    const { root, core } = await workspace()
    try {
      const original = explicitFactory({ body: "Original body." })
      await writeRepoFactory(root, "coding", original)
      await writeRepoFactory(root, "deploy", original)
      await writeRepoConfig(root, {
        approve: ["deploy"],
        trust: ["deploy"],
        $full: { [canonicalKey(root)]: { deploy: contentHash(original) } },
      })
      await core.command("list", "s")
      expect(core.registry.get("deploy")?.trusted).toBe(false)

      const approved = await core.command("approve coding", "s")
      expect(approved.output).toContain("Approved")
      expect(core.registry.get("coding")?.trusted).toBe(true)
      expect(core.registry.get("deploy")?.trusted).toBe(false)
      const refused = await core.command("deploy", "s")
      expect(refused.prompt).toBeUndefined()
      expect(refused.output).toContain("has not been approved")
      expect((await core.command("approve ../deploy", "s")).output).toContain("Unknown factory")

      await writeRepoFactory(root, "coding", explicitFactory({ body: "Changed body." }))
      await core.command("list", "s")
      expect(core.registry.get("coding")?.trusted).toBe(false)
    } finally {
      await cleanup({ root })
    }
  })

  it("keeps intent matching deterministic and negation-aware across Unicode", () => {
    const rules = [{ phrases: ["push"] }]
    const curly = explainIntent(rules, "don\u2019t\u00a0push yet, just review")
    expect(curly.match).toBeNull()
    expect(curly.suppressions[0]?.reason).toBe("negation")

    const repeated = explainIntent(rules, "don\u2019t push. then push now")
    expect(repeated.match?.offset).toBe("don\u2019t push. then ".length)

    const unicode = "İİİİ push"
    const matched = matchIntent(rules, unicode)
    expect(matched?.offset).toBe(unicode.indexOf("push"))
    expect(matched?.offset).toBeLessThanOrEqual(unicode.length)

    expect(matchIntent(rules, "not a b c d push")).toBeNull()
    expect(matchIntent(rules, "not a b c d e push")?.matched).toBe("push")
    expect(explainIntent(rules, "FIX something")).toEqual(explainIntent(rules, "FIX something"))
    expect(JSON.stringify(explainIntent([{ regex: "(?i)push" }], "push"))).toBe(
      JSON.stringify(explainIntent([{ regex: "(?i)push" }], "push")),
    )
  })

  it("never injects or triggers child sessions while keeping delegated evidence", async () => {
    const { root, home, host, core } = await workspace()
    try {
      await writeGlobalFactory(
        home,
        "coding",
        factoryText({ intent: '    intent:\n      - phrases: ["fix the bug"]\n' }),
      )
      host.parents.set("child", "parent")
      await core.handle({
        kind: "prompt",
        sessionID: "child",
        messageID: "m1",
        text: "fix the bug",
        origin: "user",
      })
      await core.handle({
        kind: "tool",
        sessionID: "child",
        callID: "c1",
        tool: "edit",
        phase: "before",
        paths: ["src/index.ts"],
      })
      await core.handle({ kind: "turn", sessionID: "child", phase: "end" })
      expect(core.getLedger("child")).toBeUndefined()
      expect(core.getLedger("parent")).toBeUndefined()
      expect(await core.contextInjection("child")).toBeNull()
      await core.turnEnd("child")
      expect(host.prompts).toHaveLength(0)

      await core.command("coding", "parent")
      await core.handle({
        kind: "result",
        sessionID: "child",
        callID: "c2",
        command: "npm test",
        exit: 0,
        output: "passed",
      })
      await core.factoryStep({ step: 4, status: "attested", note: "diff shown" }, "parent")
      await core.turnEnd("parent")
      expect(core.getLedger("parent")?.runs.coding?.outcome).toBe("complete")
    } finally {
      await cleanup({ root })
    }
  })
})

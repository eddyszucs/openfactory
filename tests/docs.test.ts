import { spawnSync } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const script = path.join(repoRoot, "scripts", "check-docs.mjs")
const tempRoots: string[] = []

function runChecker(root?: string) {
  const args = root ? [script, root] : [script]
  return spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf8" })
}

async function createFixture(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-docs-test-"))
  tempRoots.push(root)
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, content, "utf8")
  }
  return root
}

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true })
  }
})

describe("docs checker", () => {
  it("passes on the current tree", () => {
    const result = runChecker()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("Docs check passed")
  })

  it("reports a broken relative link and a missing anchor", async () => {
    const root = await createFixture({
      "docs/specsheet.md": "# Spec\n\n- **OF-1 Defined.**\n",
      "docs/guide.md": "# Guide\n\n## My Section\n",
      "README.md": [
        "# Root",
        "[ok](docs/guide.md#my-section)",
        "[broken](docs/missing.md)",
        "[bad anchor](docs/guide.md#not-there)",
      ].join("\n"),
    })
    const result = runChecker(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("README.md")
    expect(result.stderr).toContain("docs/missing.md")
    expect(result.stderr).toContain("target not found")
    expect(result.stderr).toContain("#not-there")
    expect(result.stderr).toContain('anchor "#not-there" not found')
  })

  it("reports a missing OF requirement id", async () => {
    const root = await createFixture({
      "docs/specsheet.md": "# Spec\n\n- **OF-1 Known.**\n- **OF-6a Also known.**\n",
      "README.md": "# Root\n\nUses OF-1, OF-6a and OF-99.\n",
    })
    const result = runChecker(root)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("README.md")
    expect(result.stderr).toContain('"OF-99"')
    expect(result.stderr).toContain("not defined in docs/specsheet.md")
    expect(result.stderr).not.toContain('"OF-1"')
    expect(result.stderr).not.toContain('"OF-6a"')
  })

  it("ignores external URLs, inline code, fenced code blocks and CRLF", async () => {
    const root = await createFixture({
      "docs/specsheet.md": "# Spec\r\n\r\n- **OF-1 Known.**\r\n",
      "README.md": [
        "# Root",
        "",
        "External [site](https://example.com/missing.md) and [mail](mailto:test@example.com).",
        "Inline code: `[inline](missing.md)` and `OF-99`.",
        "",
        "```markdown",
        "[fenced](missing.md)",
        "OF-99",
        "```",
        "",
        "~~~text",
        "[tilde](missing.md)",
        "OF-98",
        "~~~",
        "",
        "Known requirement: OF-1.",
      ].join("\r\n"),
    })
    const result = runChecker(root)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("Docs check passed")
  })
})

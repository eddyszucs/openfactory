import { promises as fs } from "node:fs"
import path from "node:path"
import type { Factory } from "../../core/types.js"

export interface SkillSyncResult {
  written: string[]
  skipped: string[]
}

function safeSkillID(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && id !== "." && id !== ".."
}

/**
 * Write one `.claude/skills/<id>/SKILL.md` for each trusted, usable factory.
 *
 * Existing files are never overwritten: a generated skill is a convenience, and
 * the project owns anything already at that path. The daemon calls this after
 * the registry loads and whenever the registry changes.
 */
export async function syncGeneratedSkills(
  projectRoot: string,
  factories: readonly Factory[],
): Promise<SkillSyncResult> {
  const result: SkillSyncResult = { written: [], skipped: [] }
  const skillsRoot = path.join(projectRoot, ".claude", "skills")
  for (const factory of factories) {
    if (factory.layer === "builtin") continue
    if (!factory.trusted || !factory.valid || !factory.usable) continue
    if (!safeSkillID(factory.id)) {
      result.skipped.push(factory.id)
      continue
    }
    const directory = path.join(skillsRoot, factory.id)
    const target = path.join(directory, "SKILL.md")
    try {
      await fs.access(target)
      result.skipped.push(factory.id)
      continue
    } catch {
      // Missing: write it below.
    }
    try {
      await fs.mkdir(directory, { recursive: true })
      const temporary = path.join(directory, `.SKILL.md.${process.pid}.${Date.now()}.tmp`)
      await fs.writeFile(temporary, factory.fileText, { encoding: "utf8", mode: 0o600 })
      await fs.rename(temporary, target)
      result.written.push(factory.id)
    } catch {
      result.skipped.push(factory.id)
    }
  }
  return result
}

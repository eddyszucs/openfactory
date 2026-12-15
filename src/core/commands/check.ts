import type { FactoryRegistry } from "../factory/registry.js"
import { replayDraft } from "../metafactory/metafactory.js"
import type { TraceEvent } from "../trace/trace.js"
import { explainIntent } from "../triggers/intent.js"

export interface MiningState {
  sessionID: string
  trace: readonly TraceEvent[]
  activeScopes: string[]
}

export interface CheckCommandContext {
  registry: FactoryRegistry
  projectRoot: string
  samplePrompts?: string[]
  mining?: MiningState
}

export function checkOutput(
  context: CheckCommandContext,
  sessionID: string,
  id: string | undefined,
): string {
  const findings = context.registry
    .lint()
    .filter((finding) => !id || finding.message.startsWith(`${id}:`))
  const lines: string[] = []
  if (id) {
    const factory = context.registry.get(id)
    if (!factory) return `Unknown factory "${id}".`
    lines.push(`${id} (${factory.layer}): ${factory.valid ? "lint ok" : "lint failed"}`)
    for (const finding of factory.lint)
      lines.push(`  ${finding.level} ${finding.rule}: ${finding.message}`)
    for (const collision of findings.filter((finding) => finding.rule === "collision")) {
      lines.push(`  ${collision.level} ${collision.rule}: ${collision.message}`)
    }
    if (factory.lint.length === 0) lines.push("  no findings")
    if (factory.layer === "repo" && !factory.trusted)
      lines.push("  untrusted in this project; use /factory approve")
    if (!factory.usable && factory.unusableReason)
      lines.push(`  unusable: ${factory.unusableReason}`)
    if (context.mining?.sessionID === sessionID) {
      const replay = replayDraft(factory, context.mining.trace, {
        config: context.registry.repoConfig,
        projectRoot: context.projectRoot,
        activeScopes: context.mining.activeScopes,
      })
      lines.push("", `replay against last /factory mine trace: ${replay.ok ? "ok" : "failed"}`)
      for (const finding of replay.findings) lines.push(`  ${finding.level}: ${finding.message}`)
    }
    return lines.join("\n")
  }

  if (findings.length === 0) lines.push("All factories pass lint.")
  else {
    for (const finding of findings)
      lines.push(`${finding.level} ${finding.rule}: ${finding.message}`)
  }
  const samples = context.samplePrompts ?? [
    "fix the bug in the parser",
    "implement this feature",
    "commit and push these changes",
    "open a pull request",
    "review my changes",
    "run the test suite",
    "don't push yet, just review the diff",
  ]
  lines.push("", "Intent matcher dry run:")
  for (const sample of samples) {
    const matches: string[] = []
    for (const factory of context.registry.all()) {
      const explanation = explainIntent(factory.intent, sample)
      if (explanation.match) {
        matches.push(`${factory.id} (${explanation.match.rule}: ${explanation.match.detail})`)
      } else {
        for (const suppression of explanation.suppressions) {
          matches.push(`${factory.id} suppressed (${suppression.reason}: ${suppression.detail})`)
        }
      }
    }
    lines.push(`  "${sample}" -> ${matches.length ? matches.join("; ") : "no factory"}`)
  }
  lines.push(
    "",
    "CI limitation: there is no CI event. A CI factory can only fire from a shell result or an explicit load.",
  )
  return lines.join("\n")
}

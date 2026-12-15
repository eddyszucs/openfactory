import { FACTORY_TOOLS } from "../../core/types.js"
import type { CodexSessionState } from "./state.js"

/**
 * Codex-local extension point: `factory_command` is exposed only by the Codex
 * adapter (MCP server and daemon `/mcp/<tool>` route). The other adapters
 * expose only the core `FACTORY_TOOLS`; broader exposure is a separate decision.
 */
export const CODEX_TOOLS = [...FACTORY_TOOLS, "factory_command"] as const
export type CodexTool = (typeof CODEX_TOOLS)[number]

const OWN_TOOL = new RegExp(`(?:^|[.:/]|_{2,})(${CODEX_TOOLS.join("|")})$`, "i")

const USER_ONLY_COMMANDS = new Set([
  "approve",
  "revoke",
  "skip",
  "off",
  "forget",
  "export",
  "pause",
  "resume",
  "new",
  "mine",
])

export function ownToolName(tool: string): string | undefined {
  const normalized = tool.replaceAll("\\", "/")
  const match = OWN_TOOL.exec(normalized)
  return match?.[1]?.toLowerCase()
}

/**
 * Trust, skip, forget, export and lifecycle commands are user decisions. The
 * model mediates a Codex prompt file, so without this gate it could approve a
 * repo factory or skip a closing check on its own.
 */
export function userAskedForCommand(
  session: CodexSessionState,
  verb: string,
  id?: string,
  step?: string,
): boolean {
  const prompt = session.lastUserPrompt ?? ""
  const escapedVerb = verb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // A TUI can expand prompts/factory.md before the prompt hook sees it, so
  // accept either the raw /factory command or the prompt-file marker plus
  // the same arguments.
  const raw = new RegExp(`(?:^|\\s)/factory\\s+${escapedVerb}\\b`, "i").test(prompt)
  const expanded =
    /Call the Openfactories\s+`?factory_command`?\s+tool/i.test(prompt) &&
    new RegExp(`\\b${escapedVerb}\\b`, "i").test(prompt)
  if (!raw && !expanded) return false
  if (verb === "skip" && step) {
    const escapedStep = step.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    if (!new RegExp(`\\b${escapedStep}\\b`).test(prompt)) return false
  }
  if (!id || verb === "new") return true
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`\\b${escaped}\\b`, "i").test(prompt)
}

export function isUserOnlyCommand(verb: string): boolean {
  return USER_ONLY_COMMANDS.has(verb.toLowerCase())
}

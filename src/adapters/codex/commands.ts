import type { Openfactories } from "../../core/openfactories.js"
import { injectionFingerprint } from "./hook-output.js"
import type { ToolResult } from "./protocol.js"
import type { CodexSessionState, CodexState } from "./state.js"
import { isUserOnlyCommand, userAskedForCommand } from "./tools.js"

/**
 * Run the Codex-local `factory_command` tool: gate user-only verbs, then turn
 * the `/factory` result into MCP content and delivery state.
 */
export async function runFactoryCommand(
  core: Openfactories,
  session: CodexSessionState,
  state: CodexState,
  sessionID: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const commandText = String(args.args ?? "")
    .trim()
    .replace(/^\/?factory(?:\s+|$)/i, "")
  const tokens = commandText.split(/\s+/)
  const [verb, id] = tokens
  const step = tokens.slice(1).find((token) => /^\d+$/.test(token))
  if (
    verb &&
    isUserOnlyCommand(verb) &&
    !userAskedForCommand(session, verb.toLowerCase(), id, step)
  ) {
    return {
      content: `"${verb}" is a user action. Ask the user to run /factory ${commandText} themselves; the model must not approve, skip, forget or abandon a run on its own.`,
      isError: true,
    }
  }
  const result = await core.command(String(args.args ?? ""), sessionID)
  if (
    result.output &&
    typeof args.args === "string" &&
    /^\s*(?:\/?factory\s+)?why\b/i.test(args.args)
  ) {
    result.output += `\n\nCodex host diagnostics: ${session.modelRequests} model request${session.modelRequests === 1 ? "" : "s"}, ${session.modelResponses} response${session.modelResponses === 1 ? "" : "s"}, ${state.openChildren.size} open subagent window${state.openChildren.size === 1 ? "" : "s"}.`
  }
  if (result.prompt) {
    // A Codex prompt file cannot inject before the tool call. Deliver
    // the playbook in the tool result so /factory <id> works in one call.
    const injection = await core.contextInjection(sessionID)
    if (injection) {
      session.lastInjectionFingerprint = injectionFingerprint(core.getLedger(sessionID))
      session.lastInjectionAt = core.host.now()
      session.lastInjectionTurn = session.openTurn?.id
    }
    const block = injection ? `\n\n${injection.text}` : ""
    // The MCP server appends form answers or the conversation fallback.
    return { content: `${result.prompt}${block}`, form: result.form }
  }
  if (result.output) {
    session.pendingInfo.push(result.output)
    return {
      content: `${result.output}\n\n(Shown to the user through Codex. Do not act on this output.)`,
    }
  }
  return { content: "Done." }
}

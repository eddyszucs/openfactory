import { describe, expect, it } from "vitest"
import { CodexAdapter } from "../src/adapters/codex/adapter.js"
import {
  createCodexState,
  isChildWindowOpen,
  rememberText,
  sessionFor,
} from "../src/adapters/codex/state.js"
import { contentHash } from "../src/core/hash.js"
import { Openfactories } from "../src/core/openfactories.js"
import { canonicalKey } from "../src/core/paths.js"
import {
  cleanup,
  explicitFactory,
  factoryText,
  TestHost,
  workspace,
  writeRepoFactory,
} from "./helpers.js"

async function setup(factory = explicitFactory()) {
  const base = await workspace()
  const hash = contentHash(factory)
  await writeRepoFactory(base.root, "coding", factory)
  const host = new TestHost(base.root, base.home, base.builtin)
  host.storageMap.set("trust", { [canonicalKey(base.root)]: { coding: hash } })
  const state = createCodexState()

  host.isChildSession = async (sessionID) => isChildWindowOpen(state, sessionID)
  host.parentSessionID = async (sessionID) => sessionID
  host.hasPendingInput = async (sessionID) => {
    const session = state.sessions.get(sessionID)
    return Boolean(session?.pendingInputUntil && host.now() <= session.pendingInputUntil)
  }
  host.submitPrompt = async (sessionID, text, delivery) => {
    const session = sessionFor(state, sessionID, base.root, host.now())
    rememberText(session.queuedPrompts, text)
    rememberText(session.expectedPrompts, text)
    host.prompts.push({ sessionID, text, delivery })
  }
  host.info = async (sessionID, text) => {
    const session = sessionFor(state, sessionID, base.root, host.now())
    session.pendingInfo.push(text)
    host.infos.push({ sessionID, text })
  }

  const core = new Openfactories(host)
  await core.initialize()
  const adapter = new CodexAdapter(core, state)
  return { ...base, host, core, adapter, state }
}

describe("Codex hook policy", () => {
  it("loads explicitly, injects, reminds at Stop and closes a complete run", async () => {
    const context = await setup()
    try {
      const { adapter, host, core, root } = context
      const base = { session_id: "s1", cwd: root }

      expect(await adapter.handleHook("SessionStart", { ...base, source: "startup" })).toEqual({})

      const load = await adapter.handleTool(
        "factory_command",
        { args: "coding" },
        { session: "s1" },
      )
      expect(load.isError).not.toBe(true)
      expect(load.content).toContain("Continue with the coding factory")

      const prompt = await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "continue" })
      expect(prompt.hookSpecificOutput?.additionalContext).toContain('<factory id="coding"')
      expect(prompt.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit")

      const step = await adapter.handleTool(
        "factory_step",
        { step: 1, status: "done" },
        { session: "s1" },
      )
      expect(step.isError).not.toBe(true)
      expect(step.content).toContain("Recorded step 1")

      const stop = await adapter.handleHook("Stop", base)
      expect(stop.decision).toBe("block")
      expect(stop.reason).toContain("closing steps are still open")

      host.advance(2_000)
      const second = await adapter.handleHook("Stop", { ...base, stop_hook_active: true })
      expect(second.decision).toBeUndefined()
      expect(core.getLedger("s1")?.runs.coding?.reminders).toBe(1)

      await adapter.handleHook("PreToolUse", {
        ...base,
        tool_name: "shell",
        tool_use_id: "call-shell",
        tool_input: { command: "npm test", cwd: root },
      })
      await adapter.handleHook("PostToolUse", {
        ...base,
        tool_name: "shell",
        tool_use_id: "call-shell",
        tool_response: { exit_code: 0, stdout: "ok" },
      })
      await adapter.handleTool("factory_step", { step: 4, status: "attested" }, { session: "s1" })

      host.advance(2_000)
      const done = await adapter.handleHook("Stop", base)
      expect(done.decision).toBeUndefined()
      expect(done.systemMessage).toContain("closed these runs as complete")
      expect(core.getLedger("s1")?.runs.coding?.outcome).toBe("complete")
    } finally {
      await cleanup(context)
    }
  })

  it("activates from a tool state trigger and suppresses injection inside a subagent window", async () => {
    const stateFactory = factoryText({
      intent: "",
      state:
        '    state:\n      - id: first-source-edit\n        on: tool\n        tools: ["apply_patch"]\n        path: { include: ["src/**"] }\n',
    })
    const context = await setup(stateFactory)
    try {
      const { adapter, root } = context
      const base = { session_id: "s1", cwd: root }
      await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "make the change" })

      const before = await adapter.handleHook("PreToolUse", {
        ...base,
        tool_name: "apply_patch",
        tool_use_id: "call-1",
        tool_input: { patch: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch" },
      })
      expect(before.hookSpecificOutput?.additionalContext).toContain('<factory id="coding"')

      const turnBefore = context.core.getLedger("s1")?.turn
      // spawn_agent and SubagentStart both announce the same child; a single
      // SubagentStop must still close the window.
      await adapter.handleHook("PreToolUse", {
        ...base,
        tool_name: "spawn_agent",
        tool_use_id: "call-spawn",
        tool_input: { prompt: "child work" },
      })
      await adapter.handleHook("SubagentStart", base)
      const inside = await adapter.handleHook("PreToolUse", {
        ...base,
        tool_name: "apply_patch",
        tool_use_id: "call-2",
        tool_input: { patch: "*** Begin Patch\n*** Update File: src/b.ts\n*** End Patch" },
      })
      expect(inside.hookSpecificOutput?.additionalContext).toBeUndefined()

      const rejected = await adapter.handleTool(
        "factory_step",
        { step: 1, status: "done" },
        { session: "s1" },
      )
      expect(rejected.isError).toBe(true)
      expect(rejected.content).toContain("delegated Codex subagent")
      const rejectedCommand = await adapter.handleTool(
        "factory_command",
        { args: "list" },
        { session: "s1" },
      )
      expect(rejectedCommand.isError).toBe(true)
      expect(rejectedCommand.content).toContain("delegated Codex subagent")

      const childPrompt = await adapter.handleHook("UserPromptSubmit", {
        ...base,
        prompt: "child work",
      })
      expect(childPrompt.hookSpecificOutput?.additionalContext).toBeUndefined()
      expect(context.core.getLedger("s1")?.turn).toBe(turnBefore)

      await adapter.handleHook("SubagentStop", base)
      const after = await adapter.handleHook("UserPromptSubmit", {
        ...base,
        prompt: "back to the parent",
      })
      expect(after.hookSpecificOutput?.additionalContext).toContain('<factory id="coding"')
    } finally {
      await cleanup(context)
    }
  })

  it("uses the real agent_id as a synthetic child session", async () => {
    const context = await setup()
    try {
      const { adapter, root, core } = context
      const base = { session_id: "s1", cwd: root }
      await adapter.handleTool("factory_command", { args: "coding" }, { session: "s1" })
      await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "continue" })
      const turnBefore = core.getLedger("s1")?.turn

      const child = "s1#agent:agent-1"
      await adapter.handleHook("SubagentStart", {
        ...base,
        agent_id: "agent-1",
        agent_type: "explorer",
        turn_id: "turn-1",
      })
      expect(await adapter.isChildSession(child)).toBe(true)
      expect(await adapter.parentSessionID(child)).toBe("s1")

      const childTool = await adapter.handleHook("PreToolUse", {
        ...base,
        agent_id: "agent-1",
        agent_type: "explorer",
        tool_name: "apply_patch",
        tool_use_id: "child-call",
        tool_input: { patch: "*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch" },
      })
      expect(childTool.hookSpecificOutput?.additionalContext).toBeUndefined()

      const childPrompt = await adapter.handleHook("UserPromptSubmit", {
        ...base,
        agent_id: "agent-1",
        agent_type: "explorer",
        turn_id: "child-turn",
        prompt: "child work",
      })
      expect(childPrompt.hookSpecificOutput?.additionalContext).toBeUndefined()
      expect(core.getLedger("s1")?.turn).toBe(turnBefore)

      const rejected = await adapter.handleTool(
        "factory_step",
        { step: 1, status: "done" },
        { session: child },
      )
      expect(rejected.isError).toBe(true)

      await adapter.handleHook("SubagentStop", {
        ...base,
        agent_id: "agent-1",
        agent_type: "explorer",
        turn_id: "turn-1",
        stop_hook_active: false,
      })
      const after = await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "back" })
      expect(after.hookSpecificOutput?.additionalContext).toContain('<factory id="coding"')
    } finally {
      await cleanup(context)
    }
  })

  it("honours PermissionRequest and stop_hook_active", async () => {
    const context = await setup()
    try {
      const { adapter, host, root } = context
      const base = { session_id: "s1", cwd: root }
      await adapter.handleTool("factory_command", { args: "coding" }, { session: "s1" })
      await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "continue" })

      await adapter.handleHook("PermissionRequest", base)
      host.advance(1_000)
      const suppressed = await adapter.handleHook("Stop", base)
      expect(suppressed.decision).toBeUndefined()

      await adapter.handleHook("PostToolUse", {
        ...base,
        tool_name: "update_plan",
        tool_use_id: "call-plan",
        tool_response: "ok",
      })
      host.advance(2_000)
      const blocked = await adapter.handleHook("Stop", base)
      expect(blocked.decision).toBe("block")
    } finally {
      await cleanup(context)
    }
  })

  it("counts model request hooks and exposes them in /factory why", async () => {
    const context = await setup()
    try {
      const { adapter, root } = context
      const base = { session_id: "s1", cwd: root }
      await adapter.handleHook("PreModelRequest", {
        ...base,
        request_id: "r1",
        turn_id: "t1",
        attempt_number: 1,
      })
      await adapter.handleHook("PreModelRequest", {
        ...base,
        request_id: "r2",
        turn_id: "t1",
        attempt_number: 2,
      })
      await adapter.handleHook("PostModelRequest", {
        ...base,
        request_id: "r2",
        turn_id: "t1",
        attempt_number: 2,
      })
      const why = await adapter.handleTool("factory_command", { args: "why" }, { session: "s1" })
      expect(why.content).toContain("Codex host diagnostics: 2 model requests, 1 response")
    } finally {
      await cleanup(context)
    }
  })

  it("does not let the model approve, skip or forget without the user's own command", async () => {
    const context = await setup()
    try {
      const { adapter, root } = context
      const base = { session_id: "s1", cwd: root }
      await adapter.handleTool("factory_command", { args: "coding" }, { session: "s1" })
      await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "continue" })

      const blockedSkip = await adapter.handleTool(
        "factory_command",
        { args: "skip coding 2 --reason model decided" },
        { session: "s1" },
      )
      expect(blockedSkip.isError).toBe(true)
      expect(blockedSkip.content).toContain("is a user action")

      const blockedForget = await adapter.handleTool(
        "factory_command",
        { args: "forget current" },
        { session: "s1" },
      )
      expect(blockedForget.isError).toBe(true)

      await adapter.handleHook("UserPromptSubmit", {
        ...base,
        prompt: "/factory skip coding 2 --reason user decided",
      })
      const allowed = await adapter.handleTool(
        "factory_command",
        { args: "skip coding 2 --reason user decided" },
        { session: "s1" },
      )
      expect(allowed.isError).not.toBe(true)
      expect(allowed.content).toContain("not required")

      await adapter.handleHook("UserPromptSubmit", {
        ...base,
        prompt: "Call the Openfactories `factory_command` tool with `args` set to:\n\npause coding",
      })
      const paused = await adapter.handleTool(
        "factory_command",
        { args: "pause coding" },
        { session: "s1" },
      )
      expect(paused.isError).not.toBe(true)
      expect(paused.content).toContain("Paused")
    } finally {
      await cleanup(context)
    }
  })

  it("forgets a persisted ledger through /factory forget", async () => {
    const context = await setup()
    try {
      const { adapter, core, host, root } = context
      const base = { session_id: "s1", cwd: root }
      await adapter.handleTool("factory_command", { args: "coding" }, { session: "s1" })
      await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "continue" })
      expect(await host.storage.get("ledger/s1")).toBeDefined()
      expect(core.getLedger("s1")).toBeDefined()

      await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "/factory forget current" })
      const forgotten = await adapter.handleTool(
        "factory_command",
        { args: "forget current" },
        { session: "s1" },
      )
      expect(forgotten.isError).not.toBe(true)
      expect(forgotten.content).toContain("Forgot the persisted ledger")
      expect(await host.storage.get("ledger/s1")).toBeUndefined()
      expect(core.getLedger("s1")).toBeUndefined()
    } finally {
      await cleanup(context)
    }
  })

  it("releases in-memory session state on SessionEnd while keeping the persisted ledger", async () => {
    const context = await setup()
    try {
      const { adapter, core, host, root } = context
      const base = { session_id: "s1", cwd: root }
      await adapter.handleTool("factory_command", { args: "coding" }, { session: "s1" })
      await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "continue" })
      expect(core.getLedger("s1")).toBeDefined()
      expect(core.trace.get("s1").length).toBeGreaterThan(0)
      expect(await host.storage.get("ledger/s1")).toBeDefined()

      await adapter.handleHook("SessionEnd", base)
      expect(core.getLedger("s1")).toBeUndefined()
      expect(core.trace.get("s1")).toEqual([])
      expect(await host.storage.get("ledger/s1")).toBeDefined()

      const restored = new Openfactories(host)
      await restored.initialize()
      const injection = await restored.contextInjection("s1")
      expect(injection?.text).toContain('<factory id="coding"')
      expect(injection?.activeFactoryIDs).toContain("coding")
    } finally {
      await cleanup(context)
    }
  })

  it("delivers read-only command output as systemMessage without observing its own tool", async () => {
    const context = await setup()
    try {
      const { adapter, root } = context
      const base = { session_id: "s1", cwd: root }
      await adapter.handleTool("factory_command", { args: "coding" }, { session: "s1" })
      await adapter.handleHook("UserPromptSubmit", { ...base, prompt: "continue" })

      const shown = await adapter.handleTool("factory_command", { args: "show" }, { session: "s1" })
      expect(shown.content).toContain("## Closing step checks")

      const report = await adapter.handleTool(
        "factory_command",
        { args: "report" },
        { session: "s1" },
      )
      expect(report.content).toContain("Shown to the user")
      const post = await adapter.handleHook("PostToolUse", {
        ...base,
        tool_name: "mcp__openfactories__factory_command",
        tool_use_id: "call-command",
        tool_response: "ok",
      })
      expect(post.systemMessage).toContain("Openfactories report")
    } finally {
      await cleanup(context)
    }
  })
})

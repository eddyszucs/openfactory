import path from "node:path"
import { describe, expect, it } from "vitest"
import { scrubEnvironment } from "../src/adapters/codex/daemon.js"
import { resolveDataDirectory } from "../src/adapters/codex/discovery.js"
import { parseObserved, validateHookPayload } from "../src/adapters/codex/validate.js"

describe("Codex request validation", () => {
  it("rebuilds an Observed value and rejects malformed fields", () => {
    const parsed = parseObserved({
      kind: "tool",
      sessionID: "s1",
      callID: "c1",
      tool: "shell",
      phase: "before",
      paths: ["src/a.ts"],
      input: { command: "ls" },
      extra: "dropped",
    })
    expect("event" in parsed).toBe(true)
    if ("event" in parsed) {
      expect(parsed.event).toEqual({
        kind: "tool",
        sessionID: "s1",
        callID: "c1",
        tool: "shell",
        phase: "before",
        paths: ["src/a.ts"],
        input: { command: "ls" },
      })
    }
    expect(
      parseObserved({ kind: "prompt", sessionID: "s1", text: "hi", origin: "user" }),
    ).toHaveProperty("event")
    expect(
      parseObserved({ kind: "prompt", sessionID: "s1", text: "hi", origin: "other" }),
    ).toHaveProperty("error")
    expect(parseObserved({ kind: "nope", sessionID: "s1" })).toHaveProperty("error")
    expect(parseObserved(null)).toHaveProperty("error")
  })

  it("validates the hook envelope from the real 0.177 schema", () => {
    const start = validateHookPayload("SessionStart", {
      session_id: "s1",
      cwd: "/repo",
      hook_event_name: "SessionStart",
      model: "gpt",
      permission_mode: "default",
      source: "startup",
      transcript_path: null,
    })
    expect("payload" in start).toBe(true)

    const stop = validateHookPayload("Stop", {
      session_id: "s1",
      turn_id: "t1",
      cwd: "/repo",
      hook_event_name: "Stop",
      model: "gpt",
      permission_mode: "default",
      stop_hook_active: false,
      last_assistant_message: "ok",
      transcript_path: null,
    })
    expect("payload" in stop).toBe(true)

    expect(
      validateHookPayload("SessionStart", { session_id: "s1", cwd: "/repo", source: "nope" }),
    ).toHaveProperty("error")
    expect(
      validateHookPayload("Stop", { session_id: "s1", cwd: "/repo", stop_hook_active: "no" }),
    ).toHaveProperty("error")
    expect(
      validateHookPayload("PreToolUse", {
        session_id: "s1",
        cwd: "/repo",
        hook_event_name: "PostToolUse",
        tool_name: "shell",
        tool_use_id: "c1",
        turn_id: "t1",
      }),
    ).toHaveProperty("error")
  })

  it("scrubs credential-shaped daemon environment variables", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "x",
      CODEX_HOME: "x",
      OPENFACTORIES_DEBUG: "1",
      PLUGIN_DATA: "x",
      OPENROUTER_API_KEY: "secret",
      GITHUB_TOKEN: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
      NORMAL_VALUE: "keep",
    }
    const removed = scrubEnvironment(env)
    expect(removed.sort()).toEqual(["AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "OPENROUTER_API_KEY"])
    expect(env.PATH).toBe("x")
    expect(env.CODEX_HOME).toBe("x")
    expect(env.OPENFACTORIES_DEBUG).toBe("1")
    expect(env.NORMAL_VALUE).toBe("keep")
  })

  it("supports a project-local state directory", () => {
    const project = path.resolve("/repo")
    expect(resolveDataDirectory(project, { OPENFACTORIES_DATA_DIR: "/tmp/data" })).toBe(
      path.resolve("/tmp/data"),
    )
    expect(resolveDataDirectory(project, { OPENFACTORIES_CODEX_STATE: "project" })).toBe(
      path.join(project, ".codex", "openfactories"),
    )
  })
})

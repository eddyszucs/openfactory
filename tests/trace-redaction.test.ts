import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { TraceStore, traceToJsonl } from "../src/core/trace/trace.js"

describe("trace redaction", () => {
  it("redacts machine-local tool paths and credential-shaped filenames", () => {
    const trace = new TraceStore()
    const home = os.homedir()
    const secret = "ghp_exampleonlynotarealtoken0000"
    const file = path.join(home, "project", "secret.txt")
    const credentialFile = path.join(home, "project", `token=${secret}`)
    trace.add(
      "s",
      {
        kind: "tool",
        sessionID: "s",
        callID: "call-1",
        tool: "edit",
        phase: "before",
        paths: [file, credentialFile],
        status: "completed",
      },
      1,
    )
    const serialized = traceToJsonl(trace.get("s"))
    expect(serialized).not.toContain(home)
    expect(serialized).not.toContain(home.replaceAll("\\", "\\\\"))
    expect(serialized).not.toContain(home.replaceAll("/", "\\"))
    expect(serialized).not.toContain(os.userInfo().username + path.sep)
    expect(serialized).not.toContain(secret)
    expect(serialized).toContain("edit")
    expect(serialized).toContain("before")
    expect(serialized).toContain("call-1")
    expect(serialized).toContain("~")
    expect(serialized).toContain("status")
  })

  it("redacts credential-shaped vcs branch names", () => {
    const trace = new TraceStore()
    const secret = "ghp_exampleonlynotarealtoken0000"
    trace.add(
      "s",
      {
        kind: "vcs",
        sessionID: "s",
        dirty: true,
        branch: `feature/token=${secret}`,
      },
      1,
    )
    const serialized = traceToJsonl(trace.get("s"))
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain("ghp_")
    expect(serialized).toContain("dirty")
    expect(serialized).toContain("<redacted>")
  })
})

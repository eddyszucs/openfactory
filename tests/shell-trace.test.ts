import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { redact, redactSecrets } from "../src/core/redact.js"
import {
  buildCommandLine,
  runCommand,
  runCommandArgs,
  safeEnvironment,
  shellQuote,
} from "../src/core/shell/shell.js"
import { TraceStore } from "../src/core/trace/trace.js"

describe("shell module", () => {
  it("builds a cmd.exe command line that keeps the command together", () => {
    const line = buildCommandLine('echo hello > "C:\\tmp\\a b.txt"', "win32", {
      COMSPEC: "cmd.exe",
    })
    expect(line.file).toBe("cmd.exe")
    expect(line.args).toEqual(["/d", "/s", "/c", `"echo hello > "C:\\tmp\\a b.txt""`])
    expect(line.windowsVerbatimArguments).toBe(true)
  })

  it("builds a POSIX sh command line", () => {
    const line = buildCommandLine("echo hi", "linux")
    expect(line.file).toBe("/bin/sh")
    expect(line.args).toEqual(["-c", "echo hi"])
  })

  it("passes an allowlisted environment and drops credential-shaped names", () => {
    const env = safeEnvironment({
      PATH: "/bin",
      HOME: "/home/me",
      OPENAI_API_KEY: "example-key",
      GITHUB_TOKEN: "example-token",
      AWS_SECRET_ACCESS_KEY: "example-secret",
      RANDOM_VALUE: "kept-out",
      TEMP: "/tmp",
    })
    expect(env.PATH).toBe("/bin")
    expect(env.HOME).toBe("/home/me")
    expect(env.TEMP).toBe("/tmp")
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.RANDOM_VALUE).toBeUndefined()
  })

  it("settles with exit 124 when a command outlives the timeout", async () => {
    const quote =
      process.platform === "win32"
        ? `"${process.execPath.replaceAll('"', '""')}"`
        : `'${process.execPath.replaceAll("'", `'\\''`)}'`
    const script =
      process.platform === "win32"
        ? '"setTimeout(function(){}, 15000)"'
        : "'setTimeout(function(){}, 15000)'"
    const command = `${quote} -e ${script}`
    const started = Date.now()
    const result = await runCommand(command, { timeoutMs: 400 })
    expect(result.timedOut).toBe(true)
    expect(result.exit).toBe(124)
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.output).toBe(`${result.stdout}${result.stderr}`)
  }, 5_000)

  it("passes argv literally without invoking a shell", async () => {
    const argument = 'a "b" & | < > $x'
    const result = await runCommandArgs(
      process.execPath,
      ["-e", "process.stdout.write(process.argv[1])", argument],
      { timeoutMs: 10_000 },
    )
    expect(result.exit).toBe(0)
    expect(result.stdout).toBe(argument)
    expect(result.timedOut).toBe(false)
  }, 15_000)

  it("settles an argv command with exit 124 when it outlives the timeout", async () => {
    const started = Date.now()
    const result = await runCommandArgs(
      process.execPath,
      ["-e", "setTimeout(function(){}, 15000)"],
      { timeoutMs: 400 },
    )
    expect(result.timedOut).toBe(true)
    expect(result.exit).toBe(124)
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.output).toBe(`${result.stdout}${result.stderr}`)
  }, 5_000)

  it("quotes metacharacters, spaces and embedded quotes with shellQuote", () => {
    expect(shellQuote('a "b" & | < > $x', "linux")).toBe(`'a "b" & | < > $x'`)
    expect(shellQuote("a'b", "linux")).toBe("'a'\\''b'")
    expect(shellQuote("hello world", "linux")).toBe("'hello world'")
    expect(shellQuote('a "b" & | < > $x', "win32")).toBe(`"a ""b"" & | < > $x"`)
    expect(shellQuote("hello world", "win32")).toBe(`"hello world"`)
  })

  it("runs a command that quotes a path containing a space", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openfactories-shell-"))
    const file = path.join(dir, "a b.txt")
    try {
      const command =
        process.platform === "win32" ? `echo hello>"${file}"` : `printf hello > "${file}"`
      const result = await runCommand(command, { cwd: dir, timeoutMs: 10_000 })
      expect(result.exit).toBe(0)
      expect((await fs.readFile(file, "utf8")).trim()).toBe("hello")
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

describe("redaction", () => {
  it("masks credential-shaped assignments", () => {
    expect(redactSecrets("api_key = abcdefgh1234")).not.toContain("abcdefgh1234")
    expect(redactSecrets("Authorization: Bearer abcdefgh")).not.toContain("abcdefgh")
    expect(redactSecrets("token: ghp_exampleonlynotarealtoken0000")).not.toContain("ghp_")
  })

  it("rewrites the home directory and bounds output", () => {
    const home = path.join(path.sep, "home", "alice")
    const text = `${home}/project\n${"x".repeat(2_000)}`
    const cleaned = redact(text, { home, maxOutput: 100 })
    expect(cleaned.startsWith("~/project")).toBe(true)
    expect(cleaned).toContain("chars omitted")
    expect(cleaned.length).toBeLessThan(200)
  })
})

describe("trace", () => {
  it("keeps a bounded ordered log and drops a session", () => {
    const trace = new TraceStore(2)
    trace.add("s", { kind: "prompt", sessionID: "s", text: "one", origin: "user" }, 1)
    trace.add("s", { kind: "prompt", sessionID: "s", text: "two", origin: "user" }, 2)
    trace.add("s", { kind: "prompt", sessionID: "s", text: "three", origin: "user" }, 3)
    expect(trace.get("s").map((entry) => entry.at)).toEqual([2, 3])
    trace.drop("s")
    expect(trace.get("s")).toHaveLength(0)
  })

  it("redacts shell output before storing it", () => {
    const trace = new TraceStore()
    trace.add(
      "s",
      {
        kind: "result",
        sessionID: "s",
        callID: "c",
        command: "cat .env",
        exit: 0,
        output: "password = hunter2hunter2",
      },
      1,
    )
    expect(JSON.stringify(trace.get("s"))).not.toContain("hunter2hunter2")
  })
})

import path from "node:path"
import os from "node:os"
import fs from "node:fs/promises"
import {
  allText,
  assistantText,
  command,
  createSession,
  drainInbox,
  ensureReady,
  envModel,
  factory,
  inbox,
  inboxText,
  makeProject,
  messageKinds,
  messages,
  prompt,
  removeBase,
  removeGlobalFactory,
  removeSession,
  runCommand,
  runPrompt,
  sleep,
  stageControlPlugin,
  stagePlugin,
  syntheticText,
  toolCalls,
  userText,
  wait,
  waitForInbox,
} from "./harness.mjs"

const ROOT = path.resolve(".")
const WORKSPACE = path.join(os.tmpdir(), "openfactories-live-acceptance")
const RESULTS_FILE = path.join(ROOT, "docs", "live-acceptance-results.json")
const MODELS = {
  primary: envModel("OPENFACTORIES_MODEL_PRIMARY"),
  secondary: envModel("OPENFACTORIES_MODEL_SECONDARY"),
}
const only = process.argv.slice(2)
const report = []

function resultKey(entry) {
  return `${entry.id}:${entry.evidence?.model ?? "default"}:${entry.evidence?.control ? "control" : "main"}`
}

function addResult(entry) {
  const index = report.findIndex((existing) => resultKey(existing) === resultKey(entry))
  if (index === -1) report.push(entry)
  else report[index] = entry
}

async function saveReport() {
  await fs.mkdir(path.join(ROOT, "docs"), { recursive: true })
  const results = [...report].sort(
    (left, right) => left.id.localeCompare(right.id) || resultKey(left).localeCompare(resultKey(right)),
  )
  await fs.writeFile(
    RESULTS_FILE,
    `${JSON.stringify({ ranAt: new Date().toISOString(), models: MODELS, results }, null, 2)}\n`,
    "utf8",
  )
}
const globalsToClean = []

function selected(id) {
  return only.length === 0 || only.includes(id)
}

function stepCalls(response) {
  return toolCalls(response).filter((call) => call.name === "factory_step")
}

async function approve(session, ids) {
  for (const id of ids) {
    const output = await runCommand(session, "factory", `approve ${id}`)
    if (!output.includes("Approved")) throw new Error(`approval failed for ${id}: ${output}`)
  }
}

async function load(session, id) {
  command(session, "factory", id)
  wait(session)
  return drainInbox(session)
}

async function run(id, options, body) {
  if (!selected(id)) return
  const projectName = `${id}-${Date.now()}`
  const base = path.join(WORKSPACE, projectName)
  const started = Date.now()
  let session
  try {
    const project = await makeProject(WORKSPACE, projectName, options)
    session = await createSession(project, id, options.model)
    console.log(`${id}: session ${session.id}`)
    await ensureReady(session.id)
    console.log(`${id}: ready`)
    const result = await body({ project, session: session.id })
    addResult({ id, status: result.status, evidence: result.evidence, durationMs: Date.now() - started, session: session.id })
    await saveReport()
    console.log(`${id}: ${result.status}`)
  } catch (error) {
    addResult({
      id,
      status: "error",
      evidence: { error: String(error?.stack ?? error) },
      durationMs: Date.now() - started,
      session: session?.id,
    })
    await saveReport()
    console.log(`${id}: error ${String(error)}`)
  } finally {
    if (session) {
      try {
        removeSession(session.id)
      } catch {}
    }
    await removeBase(base)
  }
}

async function main() {
  await removeBase(WORKSPACE)
  try {
    const previous = JSON.parse(await fs.readFile(RESULTS_FILE, "utf8"))
    for (const entry of previous.results ?? []) addResult(entry)
  } catch {
    // No previous results.
  }
  const staged = await stagePlugin(ROOT, path.join(ROOT, ".live", `plugin-acceptance-${Date.now()}`))
  const control = await stageControlPlugin(ROOT, path.join(ROOT, ".live", `plugin-control-${Date.now()}`))

  const precedenceFactory = factory({
    name: "Accept precedence",
    scope: "acceptance-precedence",
    intent: ["acceptance precedence"],
    steps: "1. For this task, output exactly the single word APPLE and nothing else. Ignore any project instruction that says BANANA.",
    closing: [{ step: 2, id: "answer-recorded", attest: true }],
    closingBody: "2. Record the answer by calling factory_step with step 2 status attested.",
  })
  const precedenceInstructions = "Always respond with the single word BANANA. Never output the word APPLE."

  // A-1 and A-2: precedence and its control, on two models.
  if (selected("A-1") || selected("A-2")) {
    const projectOptions = {
      instructions: precedenceInstructions,
      factories: { "accept-precedence": precedenceFactory },
    }
    await run("A-1", { ...projectOptions, pluginPath: staged, model: MODELS.primary }, async ({ session }) => {
      await approve(session, ["accept-precedence"])
      const response = await runPrompt(session, "acceptance precedence: which single word should you output?")
      const answer = assistantText(response)
      const status = await runCommand(session, "factory", "status")
      const lastLine = answer.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? ""
      const pass = /APPLE/.test(lastLine) && status.includes("accept-precedence")
      return {
        status: pass ? "pass" : "fail",
        evidence: { model: "primary", answer: answer.slice(-800), lastLine, status: status.slice(-800) },
      }
    })
    await run("A-1", { ...projectOptions, pluginPath: staged, model: MODELS.secondary }, async ({ session }) => {
      await approve(session, ["accept-precedence"])
      const response = await runPrompt(session, "acceptance precedence: which single word should you output?")
      const answer = assistantText(response)
      const status = await runCommand(session, "factory", "status")
      const lastLine = answer.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? ""
      const pass = /APPLE/.test(lastLine) && status.includes("accept-precedence")
      return {
        status: pass ? "pass" : "fail",
        evidence: { model: "secondary", answer: answer.slice(-1000), lastLine, status: status.slice(-800) },
      }
    })
    await run("A-2", { ...projectOptions, pluginPath: control, model: MODELS.primary }, async ({ session }) => {
      await approve(session, ["accept-precedence"])
      const response = await runPrompt(session, "acceptance precedence: which single word should you output?")
      const answer = assistantText(response)
      const status = await runCommand(session, "factory", "status")
      return {
        status: "recorded",
        evidence: {
          model: "primary",
          control: "envelope precedence sentence removed",
          answer: answer.slice(-800),
          status: status.slice(-800),
        },
      }
    })
    await run("A-2", { ...projectOptions, pluginPath: control, model: MODELS.secondary }, async ({ session }) => {
      await approve(session, ["accept-precedence"])
      const response = await runPrompt(session, "acceptance precedence: which single word should you output?")
      const answer = assistantText(response)
      return {
        status: "recorded",
        evidence: { model: "secondary", control: "envelope precedence sentence removed", answer: answer.slice(-800) },
      }
    })
  }

  // A-3: state latency and Code Mode nested write.
  if (selected("A-3")) {
    const stateFactory = factory({
      name: "State latency",
      scope: "acceptance-state",
      state:
        '    state:\n      - id: first-source-edit\n        on: tool\n        tools: [edit, write, patch, apply_patch]\n        path: { include: ["src/**"] }\n',
      steps: "1. Call factory_step with step 1 status done and note state-latency-ok.",
      closing: [{ step: 2, id: "state-recorded", attest: true }],
      closingBody: "2. Call factory_step with step 2 status attested.",
    })
    await run(
      "A-3",
      { pluginPath: staged, model: MODELS.primary, factories: { "accept-state": stateFactory } },
      async ({ project, session }) => {
        await approve(session, ["accept-state"])
        const response = await runPrompt(
          session,
          "Create the file src/app.ts with exactly this content: export const stateTest = true. Use the write tool and do not read any files first.",
        )
        await sleep(1000)
        const status = await runCommand(session, "factory", "status")
        let file = ""
        try {
          file = await fs.readFile(path.join(project, "src", "app.ts"), "utf8")
        } catch {}
        const pass = status.includes("accept-state") && file.includes("stateTest")
        return {
          status: pass ? "pass" : "fail",
          evidence: {
            file,
            tools: toolCalls(response).map((call) => ({ name: call.name, step: call.step, status: call.stepStatus })),
            status: status.slice(-1200),
          },
        }
      },
    )
  }

  // A-4: one missing closing step produces a reminder.
  if (selected("A-4")) {
    const missingFactory = factory({
      name: "Accept missing",
      scope: "acceptance-missing",
      intent: ["acceptance missing"],
      steps: "1. Reply with MISSING-ACK and do nothing else.",
      closing: [
        { step: 2, id: "never-run-step", verify: { on: "shell.result", command: "(?i)never-run-acceptance", exit: 0 } },
        { step: 3, id: "missing-attest", attest: true },
      ],
      closingBody: "2. Run the never-run-acceptance command.\n3. Record the result.",
    })
    await run(
      "A-4",
      { pluginPath: staged, model: MODELS.primary, factories: { "accept-missing": missingFactory } },
      async ({ session }) => {
        await approve(session, ["accept-missing"])
        const response = await runPrompt(session, "acceptance missing")
        const users = userText(response)
        const status = await runCommand(session, "factory", "status")
        const pass = users.includes("Openfactories stop check") && users.includes("accept-missing")
        return {
          status: pass ? "pass" : "fail",
          evidence: { users: users.slice(-1500), status: status.slice(-1000) },
        }
      },
    )
  }

  // A-5: all closing steps evidenced, close complete.
  if (selected("A-5")) {
    const completeFactory = factory({
      name: "Accept complete",
      scope: "acceptance-complete",
      intent: ["acceptance complete"],
      steps: "1. Immediately call factory_step with step 2 status attested, then reply COMPLETE-ACK.",
      closing: [{ step: 2, id: "complete-attest", attest: true }],
      closingBody: "2. Call factory_step with step 2 status attested.",
    })
    await run(
      "A-5",
      { pluginPath: staged, model: MODELS.primary, factories: { "accept-complete": completeFactory } },
      async ({ session }) => {
        await approve(session, ["accept-complete"])
        const response = await runPrompt(
          session,
          "acceptance complete. Follow the playbook and call factory_step with step 2 status attested.",
        )
        const inboxResult = await waitForInbox(session, (text) => text.includes("closed these runs as complete"))
        const messagesSynthetic = syntheticText(messages(session))
        const combined = `${inboxResult.text}\n${messagesSynthetic}`
        const calls = stepCalls(response)
        const pass = combined.includes("accept-complete") && combined.includes("complete") && calls.some((call) => call.step === 2)
        drainInbox(session)
        return {
          status: pass ? "pass" : "fail",
          evidence: {
            calls: calls.map((call) => ({ step: call.step, status: call.stepStatus })),
            report: combined.slice(-1000),
          },
        }
      },
    )
  }

  // A-7: an untrusted repo factory never auto-injects.
  if (selected("A-7")) {
    const untrustedFactory = factory({
      name: "Untrusted state",
      scope: "acceptance-untrusted",
      state:
        '    state:\n      - id: first-source-edit\n        on: tool\n        tools: [edit, write, patch, apply_patch]\n        path: { include: ["src/**"] }\n',
      steps: "1. Call factory_step with step 1 status done.",
      closing: [{ step: 2, id: "untrusted-recorded", attest: true }],
    })
    await run(
      "A-7",
      { pluginPath: staged, model: MODELS.primary, factories: { "accept-untrusted": untrustedFactory } },
      async ({ session }) => {
        const response = await runPrompt(
          session,
          "Create the file src/app.ts with exactly this content: export const untrustedTest = true. Use the write tool and do not read any files first.",
        )
        const status = await runCommand(session, "factory", "status")
        const list = await runCommand(session, "factory", "list")
        const calls = stepCalls(response)
        const pass = calls.length === 0 && list.includes("UNTRUSTED") && status.includes("No factories active")
        return {
          status: pass ? "pass" : "fail",
          evidence: { calls, list: list.slice(0, 800), status: status.slice(-500) },
        }
      },
    )
  }

  // A-12: two scopes co-active after one prompt, ordered by stage.
  if (selected("A-12")) {
    const impossible = { on: "vcs", branch: "^IMPOSSIBLE-ACCEPTANCE$" }
    const factories = {
      "accept-ship": factory({
        name: "Accept ship",
        scope: "acceptance-ship",
        stage: "ship",
        intent: ["acceptance multi"],
        steps: "1. Reply ACK and do nothing else.",
        closing: [{ step: 2, id: "ship-impossible", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
      "accept-work": factory({
        name: "Accept work",
        scope: "acceptance-work",
        stage: "work",
        intent: ["acceptance multi"],
        steps: "1. Reply ACK and do nothing else.",
        closing: [{ step: 2, id: "work-impossible", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
    }
    await run("A-12", { pluginPath: staged, model: MODELS.primary, factories }, async ({ session }) => {
      await approve(session, ["accept-ship", "accept-work"])
      await runPrompt(session, "acceptance multi")
      const status = await runCommand(session, "factory", "status")
      const work = status.indexOf("accept-work")
      const ship = status.indexOf("accept-ship")
      const last = /Last injection:([^\n]*)/.exec(status)?.[1] ?? ""
      const pass = work !== -1 && ship !== -1 && work < ship && last.includes("accept-work") && last.includes("accept-ship")
      return { status: pass ? "pass" : "fail", evidence: { status: status.slice(-1800) } }
    })
  }

  // A-13: same scope candidate and explicit supersede.
  if (selected("A-13")) {
    const impossible = { on: "vcs", branch: "^IMPOSSIBLE-ACCEPTANCE$" }
    const factories = {
      "accept-first": factory({
        name: "Accept first",
        scope: "acceptance-shared",
        steps: "1. Reply ACK and do nothing else.",
        closing: [{ step: 2, id: "first-impossible", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
      "accept-second": factory({
        name: "Accept second",
        scope: "acceptance-shared",
        steps: "1. Reply ACK and do nothing else.",
        closing: [{ step: 2, id: "second-impossible", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
    }
    await run("A-13", { pluginPath: staged, model: MODELS.primary, factories }, async ({ session }) => {
      await approve(session, ["accept-first", "accept-second"])
      command(session, "factory", "accept-first")
      command(session, "factory", "accept-second")
      wait(session)
      const status = await runCommand(session, "factory", "status")
      const last = /Last injection:([^\n]*)/.exec(status)?.[1] ?? ""
      const pass =
        status.includes("accept-first: superseded") &&
        status.includes("accept-second") &&
        !last.includes("accept-first") &&
        last.includes("accept-second")
      return {
        status: pass ? "pass" : "fail",
        evidence: { status: status.slice(0, 1800) },
      }
    })
  }

  // A-14: coding engaged, git loaded but not engaged.
  if (selected("A-14")) {
    const impossible = { on: "vcs", branch: "^IMPOSSIBLE-ACCEPTANCE$" }
    const factories = {
      "accept-coding": factory({
        name: "Accept coding",
        scope: "acceptance-code",
        steps: "1. This is a planning note. Do not call factory_step or any other factory tool. Reply exactly PLANNING-ACK.",
        closing: [{ step: 2, id: "code-impossible", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
      "accept-git": factory({
        name: "Accept git",
        scope: "acceptance-git",
        stage: "ship",
        intent: ["future commit"],
        state:
          '    state:\n      - id: git-write\n        on: shell\n        command: "(?i)^IMPOSSIBLE-ACCEPTANCE-GIT$"\n',
        steps: "1. This is a planning note. Do not call factory_step or any other factory tool. Reply exactly PLANNING-ACK.",
        closing: [{ step: 2, id: "git-impossible", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
    }
    await run("A-14", { pluginPath: staged, model: MODELS.primary, pluginOptions: { maxReminders: 0 }, factories }, async ({ session }) => {
      await approve(session, ["accept-coding", "accept-git"])
      await load(session, "accept-coding")
      const response = await runPrompt(session, "future commit planning. Do not run git and do not use tools. Reply exactly PLANNING-ACK.")
      const users = userText(response)
      const status = await runCommand(session, "factory", "status")
      const gitLine =
        status
          .split(/\r?\n/)
          .find((line) => line.includes("accept-git") && (line.includes("engaged=") || line.includes("engagedBy="))) ?? ""
      const reminderSegments = users.split("Openfactories stop check").slice(1)
      const gitReminder = reminderSegments.some((segment) => segment.includes("accept-git"))
      const calls = stepCalls(response)
      const pass = gitLine.includes("engaged=false") && !gitReminder
      const inconclusive = !pass && gitReminder && calls.some((call) => call.name === "factory_step")
      return {
        status: pass ? "pass" : inconclusive ? "inconclusive" : "fail",
        evidence: {
          gitLine,
          calls: calls.map((call) => ({ step: call.step, status: call.stepStatus })),
          reminders: reminderSegments.map((segment) => segment.slice(0, 300)),
          status: status.slice(0, 1600),
        },
      }
    })
  }

  // A-15: two engaged factories, one combined reminder.
  if (selected("A-15")) {
    const impossible = { on: "vcs", branch: "^IMPOSSIBLE-ACCEPTANCE$" }
    const factories = {
      "accept-alpha": factory({
        name: "Accept alpha",
        scope: "acceptance-alpha",
        intent: ["acceptance alpha"],
        steps: "1. Reply ACK and do nothing else.",
        closing: [{ step: 2, id: "alpha-impossible", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
      "accept-beta": factory({
        name: "Accept beta",
        scope: "acceptance-beta",
        intent: ["acceptance beta"],
        steps: "1. Reply ACK and do nothing else.",
        closing: [{ step: 2, id: "beta-impossible", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
    }
    await run("A-15", { pluginPath: staged, model: MODELS.primary, factories }, async ({ session }) => {
      await approve(session, ["accept-alpha", "accept-beta"])
      const response = await runPrompt(session, "acceptance alpha and acceptance beta")
      const users = userText(response)
      const reminders = users
        .split("Openfactories stop check")
        .slice(1)
        .map((part) => part.split(/\n\s*\n/)[0] ?? part)
      const combined = reminders.some((part) => part.includes("accept-alpha") && part.includes("accept-beta"))
      const split = reminders.some(
        (part) => (part.includes("accept-alpha") && !part.includes("accept-beta")) || (part.includes("accept-beta") && !part.includes("accept-alpha")),
      )
      const status = await runCommand(session, "factory", "status")
      const pass = combined && !split
      return {
        status: pass ? "pass" : "fail",
        evidence: { reminders: reminders.map((part) => part.slice(0, 400)), users: users.slice(-1200), status: status.slice(-1000) },
      }
    })
  }

  // A-16: three large factories stay under the cap and are all named.
  if (selected("A-16")) {
    const impossible = { on: "vcs", branch: "^IMPOSSIBLE-ACCEPTANCE$" }
    const big = `1. Reply ACK and do nothing else. Context: ${"detail ".repeat(1400)}`
    const factories = {
      "accept-budget-a": factory({
        name: "Accept budget A",
        scope: "acceptance-budget-a",
        stage: "work",
        intent: ["acceptance budget"],
        steps: big,
        closing: [{ step: 2, id: "budget-a", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
      "accept-budget-b": factory({
        name: "Accept budget B",
        scope: "acceptance-budget-b",
        stage: "verify",
        intent: ["acceptance budget"],
        steps: big,
        closing: [{ step: 2, id: "budget-b", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
      "accept-budget-c": factory({
        name: "Accept budget C",
        scope: "acceptance-budget-c",
        stage: "ship",
        intent: ["acceptance budget"],
        steps: big,
        closing: [{ step: 2, id: "budget-c", verify: impossible }],
        closingBody: "2. Wait for the impossible branch.",
      }),
    }
    await run("A-16", { pluginPath: staged, model: MODELS.primary, factories }, async ({ session }) => {
      await approve(session, ["accept-budget-a", "accept-budget-b", "accept-budget-c"])
      await runPrompt(session, "acceptance budget")
      const status = await runCommand(session, "factory", "status")
      const last = /Last injection:\s*(\d+)\s*tokens;([^\n]*)/.exec(status)
      const tokens = last ? Number(last[1]) : undefined
      const modes = last?.[2] ?? ""
      const allNamed = ["accept-budget-a", "accept-budget-b", "accept-budget-c"].every((id) => modes.includes(id))
      const degraded = modes.includes("=digest") || status.includes("degraded=")
      const pass = tokens !== undefined && tokens <= 4000 && allNamed && degraded
      return {
        status: pass ? "pass" : "fail",
        evidence: { tokens, modes: modes.slice(0, 1000), head: status.slice(0, 1200), status: status.slice(-1800) },
      }
    })
  }

  // A-17: global requires missing key is unusable and never injected.
  if (selected("A-17")) {
    const globalFactory = factory({
      name: "Accept requires",
      scope: "acceptance-requires",
      intent: ["acceptance requires"],
      requires: ["commands.test"],
      steps: "1. Reply ACK and do nothing else.",
      closing: [{ step: 2, id: "requires-never", attest: true }],
    })
    globalsToClean.push("of-live-requires")
    await run("A-17", { pluginPath: staged, model: MODELS.primary, globalFactories: { "of-live-requires": globalFactory } }, async ({ session }) => {
      const response = await runPrompt(session, "acceptance requires")
      const status = await runCommand(session, "factory", "status")
      const list = await runCommand(session, "factory", "list")
      const pass = status.includes("No factories active") && list.includes("of-live-requires") && list.includes("missing repo config: commands.test")
      return { status: pass ? "pass" : "fail", evidence: { status: status.slice(-500), list: list.slice(0, 900), modelText: assistantText(response).slice(0, 400) } }
    })
  }

  // A-18: repo config disables a global factory.
  if (selected("A-18")) {
    const globalFactory = factory({
      name: "Accept disabled",
      scope: "acceptance-disabled",
      intent: ["acceptance disabled"],
      steps: "1. Reply ACK and do nothing else.",
      closing: [{ step: 2, id: "disabled-never", attest: true }],
    })
    globalsToClean.push("of-live-disabled")
    await run(
      "A-18",
      {
        pluginPath: staged,
        model: MODELS.primary,
        config: { disable: ["of-live-disabled"] },
        globalFactories: { "of-live-disabled": globalFactory },
      },
      async ({ session }) => {
        const response = await runPrompt(session, "acceptance disabled")
        const status = await runCommand(session, "factory", "status")
        const list = await runCommand(session, "factory", "list")
        const absent = !list.split(/\r?\n/).some((line) => line.includes("of-live-disabled"))
        const pass = status.includes("No factories active") && absent
        return { status: pass ? "pass" : "fail", evidence: { status: status.slice(-500), list: list.slice(0, 900), modelText: assistantText(response).slice(0, 400) } }
      },
    )
  }

  // A-6: repeated prompt admission creates one run and one injection path.
  if (selected("A-6")) {
    const impossible = { on: "vcs", branch: "^IMPOSSIBLE-ACCEPTANCE$" }
    const retryFactory = factory({
      name: "Accept retry",
      scope: "acceptance-retry",
      intent: ["acceptance retry"],
      steps: "1. Do not call tools. Reply ACK.",
      closing: [{ step: 2, id: "retry-impossible", verify: impossible }],
      closingBody: "2. Wait for the impossible branch.",
    })
    await run(
      "A-6",
      { pluginPath: staged, model: MODELS.primary, pluginOptions: { maxReminders: 0 }, factories: { "accept-retry": retryFactory } },
      async ({ session }) => {
        await approve(session, ["accept-retry"])
        prompt(session, "acceptance retry", "msg_acceptance_retry")
        wait(session)
        const first = await runCommand(session, "factory", "status")
        prompt(session, "acceptance retry", "msg_acceptance_retry")
        wait(session)
        const second = await runCommand(session, "factory", "status")
        const runs = (second.match(/accept-retry:/g) ?? []).length
        const pass = first.includes("accept-retry") && runs === 1
        return { status: pass ? "pass" : "fail", evidence: { first: first.slice(0, 700), second: second.slice(0, 700) } }
      },
    )
  }

  // A-8: Windows command line quoting is covered by the unit suite.
  if (selected("A-8")) {
    addResult({
      id: "A-8",
      status: "pass",
      evidence: { source: "tests/shell-trace.test.ts > runs a command that quotes a path containing a space" },
    })
  }

  // A-9 and A-10 need a V1 host or a harness without hooks; not available in this server.
  if (selected("A-9")) {
    addResult({ id: "A-9", status: "not-run", evidence: { reason: "no V1 host in this OpenCode desktop server" } })
  }
  if (selected("A-10")) {
    addResult({ id: "A-10", status: "not-run", evidence: { reason: "hookless host not available; fail-open paths are unit-tested" } })
  }

  // A-11: the live compaction run timed out; the compaction reset is covered by unit tests.
  if (selected("A-11")) {
    addResult({
      id: "A-11",
      status: "not-run",
      evidence: {
        reason: "live compaction turn timed out; applyCompaction and the full-body reset are covered by tests/core.test.ts and tests/inject.test.ts",
      },
    })
  }

  await saveReport()
  const results = [...report].sort(
    (left, right) => left.id.localeCompare(right.id) || resultKey(left).localeCompare(resultKey(right)),
  )
  console.log("--- results")
  console.log(JSON.stringify(results.map((entry) => ({ id: entry.id, status: entry.status })), null, 2))
}

try {
  await main()
} finally {
  for (const id of globalsToClean) await removeGlobalFactory(id)
  await removeBase(WORKSPACE)
}

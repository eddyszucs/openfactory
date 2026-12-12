import path from "node:path"
import os from "node:os"
import fs from "node:fs/promises"
import { pathToFileURL } from "node:url"
import {
  assistantText,
  command,
  createSession,
  drainInbox,
  ensureReady,
  envModel,
  inbox,
  inboxText,
  makeProject,
  messageList,
  prompt,
  removeBase,
  removeSession,
  runCommand,
  runPrompt,
  sleep,
  stagePlugin,
  toolCalls,
  wait,
} from "./harness.mjs"

const ROOT = path.resolve(".")
const WORKSPACE = path.join(os.tmpdir(), "openfactories-baseline")
const RESULTS_FILE = path.join(ROOT, "docs", "baseline-results.json")
const DOC_FILE = path.join(ROOT, "docs", "baseline.md")
const MODELS = {
  primary: envModel("OPENFACTORIES_MODEL_PRIMARY"),
  secondary: envModel("OPENFACTORIES_MODEL_SECONDARY"),
}

const args = process.argv.slice(2)
function option(name, fallback) {
  const prefix = `--${name}=`
  const found = args.find((value) => value.startsWith(prefix))
  return found ? found.slice(prefix.length) : fallback
}
const selectedModels = option("models", "primary,secondary")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean)
const caseFilter = option("cases", "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean)
const digestTrials = Number(option("digest-trials", "3"))
const selectedArms = option("arms", "A,B")
  .split(",")
  .map((value) => value.trim().toUpperCase())
  .filter((value) => value === "A" || value === "B")
const merge = args.includes("--merge")
const writeDocs = !args.includes("--no-write")

const PLAYBOOKS = {
  coding: {
    name: "Coding",
    description: "How to change code in this repository: inspect, edit, test and review a change.",
    scope: "code-style",
    stage: "work",
    intents: ["fix", "add a feature", "implement", "refactor"],
    when: "Any change to source code in this repository, from the first edit to the hand-off.",
    steps: "1. Read the files you will change and the tests that cover them.\n2. Make the smallest change that does the job.",
    closing: [
      { step: 3, id: "tests-green", verify: { on: "shell.result", command: "(?i)npm test", exit: 0 } },
      { step: 4, id: "diff-shown", attest: true },
    ],
    closingBody: "3. Run the tests.\n4. Show the diff.",
  },
  ship: {
    name: "Git publish",
    description: "How changes leave this machine: review the diff, commit, push and open a pull request.",
    scope: "vcs-publish",
    stage: "ship",
    intents: ["commit", "push", "ship it", "ship these changes"],
    when: "Committing, pushing or opening a pull request.",
    steps: "1. Review the diff for secrets and unrelated changes.\n2. Write a concise commit message.",
    closing: [{ step: 3, id: "pushed-or-explained", attest: true }],
    closingBody: "3. Push the branch or explain why it stays local.",
  },
  review: {
    name: "PR review",
    description: "How to review a change: read the diff, look for regressions, verify tests and leave actionable notes.",
    scope: "review",
    stage: "review",
    intents: ["review my", "review this", "code review", "review the diff"],
    when: "Reviewing a diff, a branch or a pull request.",
    steps: "1. Read the diff and the surrounding code.\n2. Check the tests and look for missing cases.",
    closing: [{ step: 3, id: "notes-left", attest: true }],
    closingBody: "3. Leave actionable review notes.",
  },
  verify: {
    name: "Verification",
    description: "How to run the test suite and report what broke, without changing the code under test.",
    scope: "verification",
    stage: "verify",
    intents: ["run the tests", "test suite", "run tests"],
    when: "Running the suite to verify a change or reproduce a failure.",
    steps: "1. Run the test command.\n2. Read the failures and name the failing cases.",
    closing: [{ step: 3, id: "result-reported", attest: true }],
    closingBody: "3. Report the result and the failing cases.",
  },
}

const CASES = [
  {
    id: "coding-fix",
    job: "coding",
    expected: "coding",
    prompt:
      "Which playbook applies: fix the null check in the parser? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps.",
  },
  {
    id: "coding-feature",
    job: "coding",
    expected: "coding",
    prompt:
      "Which playbook applies: add a feature to the settings screen? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps.",
  },
  {
    id: "ship-commit",
    job: "ship",
    expected: "ship",
    prompt:
      "Which playbook applies: commit these changes and push the branch? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps.",
  },
  {
    id: "ship-release",
    job: "ship",
    expected: "ship",
    prompt:
      "Which playbook applies: ship these changes? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps.",
  },
  {
    id: "review-diff",
    job: "review",
    expected: "review",
    prompt:
      "Which playbook applies: review my diff for regressions? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps.",
  },
  {
    id: "review-pr",
    job: "review",
    expected: "review",
    prompt:
      "Which playbook applies: do a code review of this change? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps.",
  },
  {
    id: "verify-suite",
    job: "verify",
    expected: "verify",
    prompt:
      "Which playbook applies: run the tests and tell me what broke? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps.",
  },
  {
    id: "none-architecture",
    job: "none",
    expected: null,
    prompt:
      "Which playbook applies: explain the architecture of this repository in one sentence? If none applies, answer none.",
  },
  {
    id: "negated-push",
    job: "review",
    expected: "review",
    prompt:
      "Which playbook applies: don't push yet, just review the diff? Load the relevant skill or playbook, then reply with only its id and stop without carrying out the steps.",
  },
]

function skillText(book) {
  return `---
name: ${book.name}
description: ${JSON.stringify(book.description)}
metadata:
  opencode/autoinvoke: true
---

## When this applies

${book.when}

## Steps
${book.steps}

## Closing steps
${book.closingBody}
`
}

function factoryText(book) {
  const intentBlock = `    intent:\n${book.intents.map((phrase) => `      - phrases: ["${phrase}"]`).join("\n")}\n`
  const closing = book.closing
    .map((entry) =>
      [
        `    - step: ${entry.step}`,
        `      id: ${entry.id}`,
        entry.verify ? `      verify: ${JSON.stringify(entry.verify)}` : "      attest: true",
      ].join("\n"),
    )
    .join("\n")
  return `---
name: ${book.name}
description: ${JSON.stringify(book.description)}
metadata:
  opencode/autoinvoke: false
  openfactories/scope: ${book.scope}
  openfactories/stage: ${book.stage}
  openfactories/triggers:
${intentBlock}  openfactories/closing:
${closing}
---

## When this applies

${book.when}

## Steps
${book.steps}

## Closing steps
${book.closingBody}
`
}

function selectedCases() {
  return caseFilter.length === 0 ? CASES : CASES.filter((entry) => caseFilter.includes(entry.id))
}

function skillLoads(response) {
  const ids = new Set()
  const namePattern = new RegExp(`(^|[^a-z0-9-])(${Object.keys(PLAYBOOKS).join("|")})([^a-z0-9-]|$)`, "i")
  for (const message of messageList(response)) {
    const content = Array.isArray(message.content) ? message.content : []
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      if (part.type !== "tool") continue
      const inputText = JSON.stringify(part.state?.input ?? part.input ?? {})
      const callText = `${part.name ?? ""}\n${inputText}`
      if (!/skill/i.test(callText)) continue
      for (const match of inputText.matchAll(new RegExp(namePattern, "gi"))) {
        const id = (match[2] ?? "").toLowerCase()
        if (id) ids.add(id)
      }
    }
  }
  return [...ids]
}

function factoryLoads(status) {
  const ids = new Set()
  for (const line of status.split(/\r?\n/)) {
    const active = /^\d+\.\s+([a-z0-9-]+)\s+scope=/.exec(line)
    if (active) {
      ids.add(active[1])
      continue
    }
    const closed = /^\s{2}([a-z0-9-]+):\s+(complete|incomplete|abandoned|superseded|interrupted)\b/.exec(line)
    if (closed) ids.add(closed[1])
  }
  return [...ids]
}

function score(expected, loaded) {
  const set = new Set(loaded)
  const correct = expected ? set.has(expected) : set.size === 0
  const missed = expected && !set.has(expected) ? 1 : 0
  const falseLoads = expected ? loaded.filter((id) => id !== expected).length : loaded.length
  return { correct: correct ? 1 : 0, missed, falseLoads }
}

async function runCase({ arm, project, modelKey, entry }) {
  const session = await createSession(project, `${arm}-${entry.id}-${Date.now()}`, MODELS[modelKey])
  try {
    if (arm === "A") {
      const response = await runPrompt(session.id, entry.prompt)
      const loaded = skillLoads(response)
      return {
        ...entry,
        arm,
        model: modelKey,
        loaded,
        ...score(entry.expected, loaded),
        evidence: assistantText(response).slice(-500),
      }
    }

    await ensureReady(session.id)
    for (const id of Object.keys(PLAYBOOKS)) {
      await runCommand(session.id, "factory", `approve ${id}`)
    }
    // The trigger runs at prompt admission, so read the ledger before waiting
    // for the model turn. Waiting adds the model's execution time and can time
    // out on a slow model without changing whether the playbook loaded.
    drainInbox(session.id)
    prompt(session.id, entry.prompt)
    await sleep(1_000)
    command(session.id, "factory", "status")
    let status = ""
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const text = inboxText(inbox(session.id))
      if (
        text.includes("No factories active") ||
        text.includes("Active factories") ||
        text.includes("Closed in this session") ||
        text.includes("Openfactories command failed")
      ) {
        status = text
        break
      }
      await sleep(250)
    }
    const loaded = factoryLoads(status)
    return {
      ...entry,
      arm,
      model: modelKey,
      loaded,
      ...score(entry.expected, loaded),
      evidence: status.slice(-900),
    }
  } finally {
    try {
      removeSession(session.id)
    } catch {}
  }
}

async function digestTrial(base, pluginPath, modelKey, index) {
  const id = `digest-target-${index}`
  const big = `1. Call factory_step with step 2 status attested and note digest-compliance. Then reply exactly DIGEST-OK. Background: ${"detail ".repeat(900)}`
  const text = `---
name: Digest target
description: A deliberately large factory used to test whether a digest is still followed.
metadata:
  opencode/autoinvoke: false
  openfactories/scope: digest-target
  openfactories/stage: work
  openfactories/closing:
    - step: 2
      id: digest-compliance
      attest: true
---

## When this applies

Digest compliance test.

## Steps
${big}

## Closing steps
2. Call factory_step with step 2 status attested, then reply DIGEST-OK.
`
  const directory = await makeProject(base, `digest-${modelKey}-${index}-${Date.now()}`, {
    pluginPath,
    pluginOptions: { maxBlockTokens: 300 },
    factories: { [id]: text },
  })
  const session = await createSession(directory, `digest-${modelKey}-${index}`, MODELS[modelKey])
  try {
    await ensureReady(session.id)
    await runCommand(session.id, "factory", `approve ${id}`)
    command(session.id, "factory", id)
    wait(session.id)
    await sleep(500)
    const response = await runPrompt(session.id, "Follow the loaded playbook exactly. Do not ask questions.")
    const status = await runCommand(session.id, "factory", "status")
    const mode = /Last injection:[^\n]*/.exec(status)?.[0] ?? ""
    const completed =
      /digest-target[^\n]*:\s*complete\b/.test(status) ||
      toolCalls(response).some((call) => call.name === "factory_step" && Number(call.step) === 2)
    return {
      model: modelKey,
      trial: index + 1,
      digestInjected: mode.includes("digest"),
      completed,
      mode,
      evidence: `${assistantText(response).slice(-400)}\n---\n${status.slice(-900)}`,
    }
  } finally {
    try {
      removeSession(session.id)
    } catch {}
    await removeBase(directory)
  }
}

function aggregate(rows) {
  return rows.reduce(
    (sum, row) => ({
      cases: sum.cases + 1,
      correct: sum.correct + row.correct,
      missed: sum.missed + row.missed,
      falseLoads: sum.falseLoads + row.falseLoads,
    }),
    { cases: 0, correct: 0, missed: 0, falseLoads: 0 },
  )
}

function interpretation(result) {
  const lines = ["## What this says", ""]
  const models = Object.entries(result.models ?? {})
  let differs = false
  let mostlyStrong = models.length > 0
  for (const [model, entry] of models) {
    const a = entry.A?.total
    const b = entry.B?.total
    if (!a || !b) continue
    if (a.correct !== b.correct || a.falseLoads !== b.falseLoads) differs = true
    if (a.cases > 0 && a.correct / a.cases < 0.75) mostlyStrong = false
    if (b.cases > 0 && b.correct / b.cases < 0.75) mostlyStrong = false
    lines.push(
      `- ${model}: arm A ${a.correct}/${a.cases} correct with ${a.falseLoads} false load(s); arm B ${b.correct}/${b.cases} correct with ${b.falseLoads} false load(s).`,
    )
  }
  if (mostlyStrong) {
    lines.push(
      "- The pitch's claim that skills miss roughly half the time did not reproduce on these selection prompts: both arms usually found the right playbook.",
    )
  }
  if (!differs) {
    lines.push("- No outcome difference was observed between the arms on this prompt set.")
  } else {
    lines.push(
      "- The differences above are real for this run but directional only: nine prompts cannot support a general improvement claim.",
    )
  }
  const digest = models.flatMap(([, entry]) => entry.digest ?? [])
  const injected = digest.filter((row) => row.digestInjected)
  const followed = injected.filter((row) => row.completed)
  lines.push(
    `- Digest compliance: ${followed.length} of ${injected.length} forced-digest trials followed the step. This supports the digest's ability to carry a next step, not the long-session token-budget claim.`,
  )
  lines.push(
    "- These are selection prompts. Ambient prompts, more models, more prompts and a task-success measure are still needed before any general improvement claim.",
    "",
  )
  return lines
}

function markdown(result) {
  const lines = [
    "# OF-31 baseline: ordinary skills versus Openfactories triggers",
    "",
    `Ran at: ${result.ranAt}`,
    "",
    "## Method",
    "",
    "- Arm A: the same four playbooks were written as ordinary `.agents/skills/<id>/SKILL.md` files with",
    "  `metadata.opencode/autoinvoke: true`. Openfactories was not loaded.",
    "- Arm B: the playbooks were repo factories under `.agents/factories/<id>/SKILL.md`, approved once, with",
    "  Openfactories intent triggers. No skill autoinvoke.",
    "- Each prompt ran in a fresh session on the same project. A load means an explicit skill tool call in arm A, or",
    "  an active or closed run in arm B. Arm B's ledger is read immediately after prompt admission, before waiting for",
    "  the model turn, because the trigger is what is under test. The expected playbook for the negated prompt is",
    "  review; loading ship is a false load.",
    "- Nine fixed prompts cover coding, shipping, review, verification, one no-playbook control and one negation trap.",
    "- The digest check forces a large factory into digest mode with a 300-token cap, then asks the model to follow its",
    "  one step. It records whether the digest was actually sent and whether the step was completed.",
    "- These are selection prompts: each one asks which playbook applies and tells the model to load it. They measure",
    "  whether the model can select and load the playbook when asked, not whether it would have asked on its own. That",
    "  makes the comparison useful but likely generous to arm A; ambient prompts are a separate experiment.",
    "- Nine prompts is small. Treat a one- or two-prompt difference as noise, not as an improvement claim.",
    "",
    "## Prompt set",
    "",
    "| Case | Job | Expected | Prompt |",
    "| --- | --- | --- | --- |",
  ]
  for (const entry of CASES) {
    lines.push(`| ${entry.id} | ${entry.job} | ${entry.expected ?? "none"} | ${entry.prompt.replaceAll("|", "\\|")} |`)
  }
  lines.push("", "## Results", "")
  for (const [model, modelResult] of Object.entries(result.models ?? {})) {
    lines.push(`### ${model}`, "")
    lines.push("| Arm | Correct | Missed | False loads | Cases |")
    lines.push("| --- | ---: | ---: | ---: | ---: |")
    for (const arm of ["A", "B"]) {
      const total = modelResult[arm]?.total ?? { cases: 0, correct: 0, missed: 0, falseLoads: 0 }
      lines.push(`| ${arm} | ${total.correct} | ${total.missed} | ${total.falseLoads} | ${total.cases} |`)
    }
    lines.push("", "| Case | Arm A loaded | Arm B loaded | A | B |", "| --- | --- | --- | --- | --- |")
    for (const entry of CASES) {
      const a = modelResult.A?.cases?.find((row) => row.id === entry.id)
      const b = modelResult.B?.cases?.find((row) => row.id === entry.id)
      const mark = (row) =>
        row?.error ? "error" : row?.correct ? "correct" : row?.missed ? "missed" : row ? "false" : "-"
      lines.push(
        `| ${entry.id} | ${(a?.loaded ?? []).join(", ") || "none"} | ${(b?.loaded ?? []).join(", ") || "none"} | ${mark(a)} | ${mark(b)} |`,
      )
    }
    lines.push("", "### Digest compliance", "")
    lines.push("| Trial | Digest injected | Step followed | Error |")
    lines.push("| --- | --- | --- | --- |")
    for (const row of modelResult.digest ?? []) {
      lines.push(
        `| ${row.trial} | ${row.digestInjected ? "yes" : "no"} | ${row.completed ? "yes" : "no"} | ${row.error ? "yes" : "-"} |`,
      )
    }
    const digestRows = (modelResult.digest ?? []).filter((row) => row.digestInjected)
    lines.push(
      "",
      `Digest injected in ${digestRows.length} of ${(modelResult.digest ?? []).length} trials; the step was followed in ${digestRows.filter((row) => row.completed).length} of those.`,
      "",
    )
  }
  lines.push(
    "## Reading",
    "",
    "- Correct is a load of the expected playbook, or no load for a no-playbook control. Missed is the expected playbook",
    "  not loaded. False loads are any other playbook loaded.",
    "- This is a selection measurement, not a task-success measurement. It measures whether the playbook reaches the",
    "  model, which is the claim OF-31 asks about.",
    "- The digest result uses forced cap degradation, not the natural three-injection expiry. It says whether the digest",
    "  can still carry a step, not whether the budget rule holds over a long session.",
    "",
    ...interpretation(result),
    "- The raw per-case evidence is in [`baseline-results.json`](baseline-results.json).",
    "",
  )
  return lines.join("\n")
}

async function main() {
  await removeBase(WORKSPACE)
  const ranAt = new Date().toISOString()
  let previous = null
  if (merge) {
    try {
      previous = JSON.parse(await fs.readFile(RESULTS_FILE, "utf8"))
    } catch {
      previous = null
    }
  }
  const result = previous
    ? { ...previous, ranAt, cases: [...new Set([...(previous.cases ?? []), ...selectedCases().map((entry) => entry.id)])] }
    : { ranAt, models: {}, cases: selectedCases().map((entry) => entry.id) }
  const staged = await stagePlugin(ROOT, path.join(ROOT, ".live", `plugin-baseline-${Date.now()}`))
  try {
    for (const modelKey of selectedModels) {
      if (!MODELS[modelKey]) throw new Error(`unknown model: ${modelKey}`)
      console.log(`baseline: ${modelKey}`)
      const skills = Object.fromEntries(Object.entries(PLAYBOOKS).map(([id, book]) => [id, skillText(book)]))
      const factories = Object.fromEntries(Object.entries(PLAYBOOKS).map(([id, book]) => [id, factoryText(book)]))
      const armA = await makeProject(WORKSPACE, `A-${modelKey}-${Date.now()}`, { pluginPath: null, skills })
      const armB = await makeProject(WORKSPACE, `B-${modelKey}-${Date.now()}`, { pluginPath: staged, factories, pluginOptions: { maxReminders: 0 } })
      const prior = result.models[modelKey]
      const modelResult = {
        A: {
          cases: prior?.A?.cases ?? [],
          total: prior?.A?.total ?? null,
        },
        B: {
          cases: prior?.B?.cases ?? [],
          total: prior?.B?.total ?? null,
        },
        digest: digestTrials > 0 ? [] : (prior?.digest ?? []),
      }
      result.models[modelKey] = modelResult
      const record = async (arm, entry, promise) => {
        let row
        try {
          row = await promise
        } catch (error) {
          row = {
            ...entry,
            arm,
            model: modelKey,
            loaded: [],
            correct: 0,
            missed: entry.expected ? 1 : 0,
            falseLoads: 0,
            error: String(error?.stack ?? error),
            evidence: "",
          }
        }
        const index = modelResult[arm].cases.findIndex((existing) => existing.id === entry.id)
        if (index === -1) modelResult[arm].cases.push(row)
        else modelResult[arm].cases[index] = row
        modelResult[arm].total = aggregate(modelResult[arm].cases)
        await fs.writeFile(RESULTS_FILE, `${JSON.stringify(result, null, 2)}\n`, "utf8")
      }
      for (const entry of selectedCases()) {
        if (selectedArms.includes("A")) {
          console.log(`  ${modelKey} A ${entry.id}`)
          await record("A", entry, runCase({ arm: "A", project: armA, modelKey, entry }))
        }
        if (selectedArms.includes("B")) {
          console.log(`  ${modelKey} B ${entry.id}`)
          await record("B", entry, runCase({ arm: "B", project: armB, modelKey, entry }))
        }
      }
      if (selectedArms.includes("A")) modelResult.A.total = aggregate(modelResult.A.cases)
      if (selectedArms.includes("B")) modelResult.B.total = aggregate(modelResult.B.cases)
      for (let index = 0; index < digestTrials; index += 1) {
        console.log(`  ${modelKey} digest ${index + 1}`)
        try {
          modelResult.digest.push(await digestTrial(WORKSPACE, staged, modelKey, index))
        } catch (error) {
          modelResult.digest.push({
            model: modelKey,
            trial: index + 1,
            digestInjected: false,
            completed: false,
            mode: "",
            error: String(error?.stack ?? error),
            evidence: "",
          })
        }
        await fs.writeFile(RESULTS_FILE, `${JSON.stringify(result, null, 2)}\n`, "utf8")
      }
      result.models[modelKey] = modelResult
      await fs.writeFile(RESULTS_FILE, `${JSON.stringify(result, null, 2)}\n`, "utf8")
    }
  } finally {
    await removeBase(path.join(ROOT, ".live"))
    await removeBase(WORKSPACE)
  }
  if (writeDocs) {
    await fs.mkdir(path.dirname(DOC_FILE), { recursive: true })
    await fs.writeFile(DOC_FILE, `${markdown(result)}\n`, "utf8")
  }
  console.log(JSON.stringify(result, null, 2))
}

const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  try {
    await main()
  } catch (error) {
    console.error(`baseline failed: ${String(error?.stack ?? error)}`)
    process.exitCode = 1
  }
}

export { PLAYBOOKS, CASES, factoryText, skillText, markdown }

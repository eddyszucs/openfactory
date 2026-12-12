import path from "node:path"
import os from "node:os"
import fs from "node:fs/promises"
import {
  allText,
  command,
  createSession,
  factory,
  inbox,
  inboxText,
  makeProject,
  messageKinds,
  messages,
  prompt,
  removeBase,
  removeSession,
  sleep,
  stagePlugin,
  toolCalls,
  wait,
} from "./harness.mjs"

const root = path.resolve(".")
const base = path.join(os.tmpdir(), "openfactories-live-smoke")
await removeBase(base)
const staged = await stagePlugin(root, path.join(root, ".live", `plugin-smoke-${Date.now()}`))
const project = await makeProject(base, "pilot", {
  pluginPath: staged,
  factories: {
    pilot: factory({
      name: "Pilot",
      scope: "pilot",
      intent: ["pilot factory"],
      steps: "1. Call factory_step with step 1, status done.",
      closing: [
        { step: 2, id: "pilot-one", attest: true },
        { step: 3, id: "pilot-two", attest: true },
      ],
      closingBody: "2. Call factory_step with step 2, status attested.\n3. Record the result.",
    }),
  },
})
const session = await createSession(project, "openfactories smoke")
console.log("session", session.id)
const report = { session: session.id, checks: {} }
try {
  // Wait for the location's plugins to be ready, then run an informational command.
  let listText = ""
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      command(session.id, "factory", "list")
    } catch {}
    await sleep(500)
    listText = inboxText(inbox(session.id))
    if (listText.includes("Openfactories libraries")) break
  }
  const messageResponse = messages(session.id)
  report.checks.list = {
    inboxHasList: listText.includes("Openfactories libraries"),
    messageKinds: messageKinds(messageResponse),
    modelTurnStarted: messageKinds(messageResponse).includes("assistant"),
  }

  command(session.id, "factory", "approve pilot")
  command(session.id, "factory", "pilot")
  await wait(session.id)
  const afterLoad = messages(session.id)
  report.checks.load = {
    kinds: messageKinds(afterLoad),
    text: allText(afterLoad).slice(-1500),
  }

  prompt(session.id, "Follow the pilot factory now: call factory_step for step 1 with status done, then step 2 with status attested.")
  await wait(session.id)
  const afterRun = messages(session.id)
  command(session.id, "factory", "status")
  await sleep(500)
  const statusText = inboxText(inbox(session.id))
  const calls = [...toolCalls(afterLoad), ...toolCalls(afterRun)]
  report.checks.run = {
    kinds: messageKinds(afterRun),
    tools: calls.map((call) => ({ name: call.name, status: call.state, input: call.input })),
    status: statusText.slice(-1200),
  }
  report.checks.load.text = report.checks.load.text.slice(0, 1000)
  report.passed =
    report.checks.list.inboxHasList &&
    !report.checks.list.modelTurnStarted &&
    report.checks.run.tools.some((call) => call.name === "factory_step") &&
    statusText.includes("pilot")
} finally {
  try {
    removeSession(session.id)
  } catch {}
  console.log(JSON.stringify(report, null, 2))
  await fs.rm(project, { recursive: true, force: true }).catch(() => undefined)
}

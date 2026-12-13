import { expect, test } from "claude-code/testing"

test("hides the factory tools from a subagent", async ($) => {
  const offered = await $.tool.offer({
    tool: "mcp__openfactories__factory_step",
    for: "list",
    agentId: "agent-1",
    provider: { plugin: "openfactories", tier: "user" },
  })
  expect(offered.isOffered).toBe(false)
})

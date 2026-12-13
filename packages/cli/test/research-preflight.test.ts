import { describe, expect, test } from "bun:test"
import { Preflight } from "../src/commands/handlers/research/preflight"

const base = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "webfetch", resource: "*", effect: "ask" },
  { action: "subagent", resource: "*", effect: "allow" },
]
const agents = (config: { action: string; resource: string; effect: string }[]) => [
  { id: "research", permissions: [...base, ...config] },
  { id: "reader", permissions: [...base, ...config] },
]

describe("research run preflight", () => {
  test("passes the research plugin's own rules, and a config that only asks", () => {
    expect(Preflight.blocked(agents([]))).toEqual([])
    expect(Preflight.blocked(agents([{ action: "webfetch", resource: "*", effect: "ask" }]))).toEqual([])
  })

  test("names a config that denies the subagent tool (permission.task) or webfetch, and how to fix it", () => {
    const blocked = Preflight.blocked(
      agents([
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "webfetch", resource: "*", effect: "deny" },
      ]),
    )
    expect(blocked.map((item) => `${item.agent}:${item.action}:${item.resource}`)).toEqual([
      "research:subagent:reader",
      "research:subagent:critic",
      "research:subagent:writer",
      "reader:webfetch:https://api.openalex.org/works",
    ])
    const message = Preflight.message(blocked)
    expect(message).toContain("the run was not started")
    expect(message).toContain('"permission": { "task": "allow", "webfetch": "ask" }')
  })

  test("a later rule wins, as on the server", () => {
    expect(
      Preflight.blocked(
        agents([
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "allow" },
        ]),
      ),
    ).toEqual([])
    expect(
      Preflight.blocked(agents([{ action: "webfetch", resource: "https://api.openalex.org/*", effect: "deny" }])),
    ).toHaveLength(1)
  })
})

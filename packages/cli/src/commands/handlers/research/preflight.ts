/**
 * What a research run needs from the agents' permissions before it starts. A user's config appends its rules to every
 * agent after the research plugin's, so a global `"permission": { "task": "deny" }` takes the subagent tool from the
 * lead, and `"webfetch": "deny"` stops every reader from searching OpenAlex or fetching a paper. `research run` reports
 * either and stops: it never overrides the user's config, and a team that cannot work would only end without an answer.
 */

interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: string
}

interface Agent {
  readonly id: string
  readonly permissions: readonly Rule[]
}

export interface Blocked {
  readonly agent: string
  readonly action: string
  readonly resource: string
  /** The key a config file writes under `permission` for this action. */
  readonly config: string
  readonly why: string
}

/** A search a reader makes, as its fetch asks: any URL stands for every URL a rule could name. */
const FETCH = "https://api.openalex.org/works"

const NEEDS = [
  { agent: "research", action: "subagent", resource: "reader", config: "task", why: "the lead cannot send readers" },
  { agent: "research", action: "subagent", resource: "critic", config: "task", why: "the lead cannot send the critic" },
  {
    agent: "research",
    action: "subagent",
    resource: "writer",
    config: "task",
    why: "the lead cannot send the writer, so no answer can be composed",
  },
  {
    agent: "reader",
    action: "webfetch",
    resource: FETCH,
    config: "webfetch",
    why: "readers cannot search OpenAlex or fetch a paper",
  },
] as const

/** What a minimal run needs: its lead may do all of the work itself, so its helpers are not among them. */
const MINIMAL_NEEDS: readonly Blocked[] = [
  {
    agent: "research",
    action: "webfetch",
    resource: FETCH,
    config: "webfetch",
    why: "the lead cannot search OpenAlex or fetch a paper",
  },
]

/** The needs the agents' own rules deny, the last matching rule deciding as on the server (core `Permission.evaluate`). */
export function blocked(agents: readonly Agent[], harness: "current" | "minimal" = "current"): Blocked[] {
  const needs: readonly Blocked[] = harness === "minimal" ? MINIMAL_NEEDS : NEEDS
  return needs.filter((need) => {
    const agent = agents.find((item) => item.id === need.agent)
    return agent !== undefined && effect(agent, need.action, need.resource) === "deny"
  })
}

const effect = (agent: Agent, action: string, resource: string) =>
  agent.permissions.findLast((item) => match(action, item.action) && match(resource, item.resource))?.effect

/**
 * The harness the server runs, by the rule that tells them apart: only a minimal run's lead may load the writer's skill.
 * Undefined when the server has no research agent.
 */
export function served(agents: readonly Agent[]) {
  const lead = agents.find((item) => item.id === "research")
  if (lead === undefined) return undefined
  return lead.permissions.some(
    (item) => item.action === "skill" && item.resource === "write-from-claims" && item.effect === "allow",
  )
    ? ("minimal" as const)
    : ("current" as const)
}

export function message(items: readonly Blocked[]) {
  const keys = [...new Set(items.map((item) => item.config))]
  return [
    "your config denies what a research run needs, so the run was not started:",
    ...items.map((item) => `- ${item.agent} may not use ${item.action} (${item.resource}): ${item.why}`),
    `Allow ${keys.map((key) => `"${key}"`).join(" and ")} for this project in its opencode.json, for example "permission": { ${keys.map((key) => `"${key}": "${key === "webfetch" ? "ask" : "allow"}"`).join(", ")} }. An unattended run never waits on "ask": it allows only the fetches the program derives and records the rest as denied.`,
  ].join("\n")
}

/** The server's wildcard match (core `Wildcard.match`): `*` any run, `?` one character, `x *` also matches `x`. */
function match(input: string, pattern: string) {
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"
  return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(input.replaceAll("\\", "/"))
}

export * as Preflight from "./preflight"

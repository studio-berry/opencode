export * as Method from "./method.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { Store } from "@opencode/research-store"
import type { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { Arm } from "./arm.js"
import { chosen, DEFAULT, find, method, of, roleOf } from "./skills.js"
import { resolveRun } from "./tools.js"

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i])

/**
 * The agent's instructions with its run's skills in place of the defaults. The agents are defined before any run, so
 * their instructions carry the default skills; once a protocol chooses others, each request of the run's sessions
 * carries those instead, and the receipts pin the same. A request outside a run, or in a run that kept the defaults,
 * is left as it is, so its cached prefix holds.
 */
export function swap(system: { text: string }[], agent: string, skills: readonly string[]) {
  if (same(skills, DEFAULT)) return
  const before = method(agent)
  const after = method(agent, skills)
  if (before === after) return
  const part = before === "" ? undefined : system.find((item) => item.text.includes(before))
  if (part !== undefined) {
    // A function replacement, so `$&` or `$1` in a skill's text reaches the agent as written.
    part.text = part.text.replace(before, () => after)
    return
  }
  // The defaults were not found as written (another plugin rewrote the part): the run's skills still reach the agent.
  const last = system.at(-1)
  if (last !== undefined && after !== "") last.text = `${last.text}${after}`
}

/**
 * The refusal for a lean agent loading a skill its run did not choose, or `undefined` when it may. Only the method
 * skills are checked; any other skill is the agent's rules' business.
 */
export function refusal(agent: string, id: string, skills: readonly string[], arm: Arm.Name = Arm.current()) {
  const role = roleOf(agent)
  if (role === undefined || find(id) === undefined) return undefined
  // A minimal run's lead may do any part of the work, so any method guide is its to read.
  if (arm === "minimal" && role === "research") return undefined
  if (of(agent, skills).some((skill) => skill.id === id)) return undefined
  return `This run's protocol did not choose the skill ${id} for the ${role}. Its skills are: ${
    of(agent, skills)
      .map((skill) => skill.id)
      .join(", ") || "none"
  }.`
}

export const install = Effect.fn("ResearchMethod.install")(function* (
  ctx: Pick<Context, "tool" | "session">,
  existing: () => Store.Store | undefined,
) {
  // The skills of the run a session works in. A project with no record has no run, and nothing is created for it.
  const skillsOf = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      const store = existing()
      if (store === undefined) return DEFAULT
      const run = yield* resolveRun(
        () => store,
        sessionID,
        (id) => Effect.map(ctx.session.get({ sessionID: id }), (session) => session.parentID),
      )
      return chosen(store, run)
    }).pipe(Effect.orElseSucceed(() => DEFAULT))

  const rewrite = (event: { readonly sessionID: Session.ID; readonly agent: string; system: { text: string }[] }) =>
    roleOf(event.agent) === undefined || Arm.current() !== "full"
      ? Effect.void
      : Effect.map(skillsOf(event.sessionID), (skills) => swap(event.system, event.agent, skills))
  yield* ctx.session.hook("context", rewrite)
  yield* ctx.session.hook("compaction", rewrite)
  yield* ctx.session.hook("generate", rewrite)

  yield* ctx.tool.hook("execute.before", (event) => {
    if (event.tool !== "skill" || roleOf(event.agent) === undefined) return Effect.void
    const input = event.input as { readonly id?: unknown } | undefined
    if (typeof input?.id !== "string") return Effect.void
    const id = input.id
    return Effect.flatMap(skillsOf(event.sessionID), (skills) => {
      const message = refusal(event.agent, id, skills)
      return message === undefined ? Effect.void : Effect.fail(new Tool.Error({ message }))
    })
  })
})

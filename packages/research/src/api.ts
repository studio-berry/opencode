export * as Api from "./api.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { Store } from "@opencode/research-store"
import type { Agent } from "@opencode/schema/agent"
import { Research } from "@opencode/schema/research"
import type { Session } from "@opencode/schema/session"
import { UNATTENDED, unattended } from "@opencode/schema/session-metadata"
import { DateTime, Effect, Option } from "effect"
import { Answer } from "./answer.js"
import { AnswerRender } from "./answer-render.js"
import { Arm } from "./arm.js"
import { Evidence } from "./evidence.js"
import type { Tools } from "./tools.js"

/**
 * The research API: the `opencode.research` RPC that the server's `/api/experimental/research/runs` routes call. A client starts a
 * run, reads its status and reads its answer without a terminal. A run it starts is the one `opencode research run`
 * starts: the research agent, the same prompt, and a session marked unattended, so nothing waits on a person.
 */

const PROMPT = [
  "Assess what the sources support; a sub-question they support only in part, or not at all, is a finding too.",
  "Scope it first and write the protocol with research_protocol, then send one reader to survey every sub-question before any is studied in depth.",
  "Quote before you claim, record every gap, and once answered plus disclosed equals asked, send the writer with the claim ids to compose the answer.",
]

/** The message that starts an unattended run on `question`, as `opencode research run` and the API send it. */
export function prompt(question: string) {
  // The lean arm sends the question alone: how to work is the lead's to decide.
  return ["Research this question:", "", question, "", ...(Arm.current() === "lean" ? Arm.LEAN_RUN : PROMPT)].join("\n")
}

/** What `research_status` reports for a run, or none where there is no record (`Tools.install`'s `status`). */
export type StatusOf = Effect.Success<ReturnType<typeof Tools.install>>["status"]

export const install = Effect.fn("ResearchApi.install")(function* (
  ctx: Pick<Context, "rpc" | "session" | "location">,
  existing: () => Store.Reader | undefined,
  statusOf: StatusOf,
) {
  const session = (sessionID: string) => ctx.session.get({ sessionID: sessionID as Session.ID }).pipe(Effect.option)

  /**
   * The run `id` names: a record run id, or the lead session's id (what `start` returns). A session that has not
   * written its protocol yet is a run still scoping. None when neither the record nor the server knows the id.
   */
  const resolve = Effect.fn("ResearchApi.resolve")(function* (id: string) {
    const graph = existing()?.graph()
    // A record run is one with a protocol: "none" and other ids that only tag revisions outside a run are not runs.
    if (graph !== undefined && id !== "none" && Evidence.protocolOf(graph, id) !== undefined) {
      const lead = Evidence.sessionsOf(graph, id).lead
      return { run: id, lead: lead === undefined ? Option.none() : yield* session(lead), leadID: lead }
    }
    const lead = yield* session(id)
    const own = graph
      ?.inSession(id)
      .findLast((entry) => entry.revision.kind === "protocol" && entry.revision.context !== "none")
    const run = own === undefined || own.revision.context === "none" ? undefined : own.revision.context.run
    if (run === undefined) {
      // Without a protocol, only a research session in this directory is a run still scoping; any other session id
      // (an ordinary chat, a session of another project) is not a research run.
      const info = Option.getOrUndefined(lead)
      if (info === undefined || info.agent !== "research" || info.location.directory !== ctx.location.directory)
        return undefined
    }
    return { run, lead, leadID: id }
  })

  /** What the run's sessions cost, as the server keeps each session's cost; sessions it cannot read are counted apart. */
  const costOf = Effect.fn("ResearchApi.cost")(function* (ids: readonly string[]) {
    const read = yield* Effect.forEach(ids, session, { concurrency: 8 })
    return {
      usd: read.reduce((sum, item) => sum + Option.match(item, { onNone: () => 0, onSome: (info) => info.cost }), 0),
      sessions: read.filter(Option.isSome).length,
      unread: read.filter(Option.isNone).length,
    }
  })

  yield* ctx.rpc
    .register(Research.Definition, {
      start: (input, call) =>
        Effect.gen(function* () {
          const created = yield* ctx.session.create({
            agent: "research" as Agent.ID,
            location: { directory: ctx.location.directory },
            // Nobody answers a prompt in this run: the server denies anything that would ask, records the denial, and
            // the answer discloses it. Its subagents inherit the mark, and the protocol is held to the effort.
            metadata: {
              [UNATTENDED]: true,
              ...(input.effort === undefined ? {} : { [Research.EFFORT]: input.effort }),
            },
          })
          // Returns once the message is queued; the run goes on in the session.
          yield* ctx.session.prompt({ sessionID: created.id, text: prompt(input.question) })
          return { id: created.id, sessionID: created.id, directory: ctx.location.directory }
        }).pipe(
          Effect.mapError((error) => call.error("failed", error instanceof Error ? error.message : String(error), {})),
        ),
      status: (input, call) =>
        Effect.gen(function* () {
          const found = yield* resolve(input.id)
          if (found === undefined)
            return yield* Effect.fail(call.error("not_found", `no research run has the id ${input.id}`, {}))
          const lead = Option.getOrUndefined(found.lead)
          const busy = lead?.time.busy
          const idle = lead?.time.idle
          const running =
            busy !== undefined && (idle === undefined || DateTime.toEpochMillis(busy) > DateTime.toEpochMillis(idle))
          const base = {
            id: input.id,
            ...(found.leadID === undefined ? {} : { sessionID: found.leadID }),
            running,
            ...(lead?.outcome === undefined ? {} : { outcome: lead.outcome }),
          }
          const store = existing()
          if (found.run === undefined || store === undefined)
            return {
              ...base,
              stage: "scoping" as const,
              open: [],
              unfinished: [],
              denied: [],
              ...(found.leadID === undefined ? {} : { cost: yield* costOf([found.leadID]) }),
            }
          const run = found.run
          const graph = store.graph()
          const reported = yield* statusOf(run, lead === undefined ? true : unattended(lead.metadata))
          const protocol = Evidence.protocolOf(graph, run)
          const answer = Answer.latest(graph, run)
          const sessions = Evidence.sessionsOf(graph, run).sessions
          const { protocol: _, rebinding: __, ...rest } = reported ?? { open: [], unfinished: [], denied: [] }
          return {
            ...base,
            ...rest,
            run,
            stage: answer === undefined ? ("researching" as const) : ("answered" as const),
            ...(protocol === undefined ? {} : { effort: protocol.body.effort as Research.Effort }),
            ...(answer === undefined ? {} : { answer: answer.artifact.objectId }),
            cost: yield* costOf(
              found.leadID === undefined || sessions.includes(found.leadID) ? sessions : [found.leadID, ...sessions],
            ),
          }
        }),
      answer: (input, call) =>
        Effect.gen(function* () {
          const found = yield* resolve(input.id)
          const store = existing()
          const answer =
            found?.run === undefined || store === undefined ? undefined : Answer.latest(store.graph(), found.run)
          if (answer === undefined || store === undefined)
            return yield* Effect.fail(call.error("not_found", `no answer yet for the research run ${input.id}`, {}))
          const view = yield* Effect.try({
            try: () => Answer.read(store, answer),
            catch: (error) => call.error("not_found", error instanceof Error ? error.message : String(error), {}),
          })
          const format = input.format ?? "view"
          const base = { run: answer.run, answer: answer.artifact.objectId }
          if (format === "html") return { ...base, text: AnswerRender.html(view) }
          if (format === "markdown") return { ...base, text: AnswerRender.markdown(view) }
          return { ...base, view }
        }),
    })
    .pipe(Effect.orDie)
})

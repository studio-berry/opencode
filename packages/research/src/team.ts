export * as Team from "./team.js"

import type { AgentEditor } from "@opencode/plugin/effect/agent"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Graph } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import type { Permission } from "@opencode/schema/permission"
import type { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { Effect } from "effect"
import { Arm } from "./arm.js"
import { Answer } from "./answer.js"
import { Critic } from "./critic.js"
import { Evidence } from "./evidence.js"
import type { Review } from "./review.js"
import { optional } from "./skills.js"
import { Missing } from "./missing.js"
import { Single } from "./single.js"
import { Switches } from "./switches.js"
import { resolveRun } from "./tools.js"

/**
 * What keeps the team's contexts apart (#22): the writer sees claims and cards, never a reader's prose, and every
 * reader, critic and writer starts in a fresh session. The agents' rules say the same, but rules are not enough on
 * their own: a user's config appends its permission rules to every agent after this plugin, and the subagent tool can
 * send a new task to an old session or switch a session to another agent. So the program enforces them here.
 */

/** The only tools the writer may see or call: the run's claims and cards, its status, and the answer. */
export const WRITER_TOOLS: ReadonlySet<string> = new Set(["research_claims", "research_status", "research_answer"])

/**
 * The only tools the reviewer may see or call: the stored answer, the claims it cites, and its review. It reads nothing
 * a writer or reader wrote outside the record, and no source beyond the quotes the claims carry.
 */
export const REVIEWER_TOOLS: ReadonlySet<string> = new Set(["research_view", "research_claims", "research_review"])

/** The tools each sealed agent is held to. */
const SEALED: Readonly<Record<string, ReadonlySet<string>>> = { writer: WRITER_TOOLS, reviewer: REVIEWER_TOOLS }

/** The writer's rules: nothing but the `research` tools. Re-asserted after config by `seal`. */
export const WRITER_RULES: readonly Permission.Rule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "research", resource: "*", effect: "allow" },
]

/** The agents that must start in a fresh context, never in a session that held another agent's work. */
const FRESH: ReadonlySet<string> = new Set(["reader", "critic", "writer", "reviewer"])

const CLAIM_ID = /claim-[0-9a-f]{16}/g

/**
 * Puts the writer's rules last, after every rule config added, so a config that allows `read`, `webfetch` or Code Mode
 * for every agent does not reach the writer. Core runs it from the plugin it registers after config's.
 */
export function seal(editor: AgentEditor) {
  editor.get("writer")?.permissions.push(...WRITER_RULES, ...(Arm.current() === "lean" ? optional("writer") : []))
  editor.get("reviewer")?.permissions.push(...WRITER_RULES, ...(Arm.current() === "lean" ? optional("reviewer") : []))
}

const FOCUS = /\b(general|method|statistics|citations)\b/i

/**
 * The reviewer's brief, written by the program like the writer's: the run's question and the answer to review, and the
 * focus the lead named (the first of general, method, statistics or citations in its text; general when it named
 * none). Nothing else the lead wrote reaches the reviewer, so no reader's or writer's note colours its reading. Throws
 * when the run has no answer yet.
 */
export function reviewBrief(graph: Graph.Graph, run: string, prompt: string) {
  const answer = Answer.latest(graph, run)
  if (answer === undefined)
    throw new Error("The reviewer reads a composed answer: send it once research_answer has written one.")
  const focus = (FOCUS.exec(prompt)?.[1]?.toLowerCase() ?? "general") as Review.Focus
  const protocol = Evidence.protocolOf(graph, run)
  return [
    "Review this run's composed answer. This brief was written by the program; nothing else the lead wrote reaches you.",
    ...(protocol === undefined ? [] : ["", `Question: ${protocol.body.question}`]),
    "",
    `Answer: ${answer.artifact.objectId}`,
    `Focus: ${focus}`,
    "",
    "Read it with research_view and its claims with research_claims, then record your review with research_review.",
  ].join("\n")
}

/**
 * The writer's brief, written by the program from the claim ids the lead named: the run's question, scope and
 * sub-questions, and the claims in the order the lead gave them. Nothing else the lead wrote reaches the writer, so a
 * reader's report pasted into the brief is dropped. Throws when the lead named no claim of a run that holds claims.
 */
export function brief(
  graph: Graph.Graph,
  run: string,
  prompt: string,
  gaps: readonly Missing.State[] = [],
  facts: readonly Single.Fact[] = [],
) {
  const held = new Set(Evidence.claimsOf(graph, run))
  const named = [...new Set(prompt.match(CLAIM_ID) ?? [])].filter((id) => held.has(id))
  if (named.length === 0 && held.size > 0)
    throw new Error(
      "Name the claims the writer composes from by their ids (claim-...), in the order the argument needs. The program writes the writer's brief from those ids alone; any other text is dropped.",
    )
  const others = [...held].filter((id) => {
    if (!Switches.on("unused-findings")) return false
    const claim = graph.latest(id)?.revision
    return !named.includes(id) && claim !== undefined && !Critic.wrote(graph, claim)
  })
  const protocol = Evidence.protocolOf(graph, run)
  return [
    "Compose the answer to this run's question. This brief was written by the program from the claim ids the lead named; nothing else the lead wrote reaches you.",
    ...(protocol === undefined
      ? []
      : [
          "",
          `Question: ${protocol.body.question}`,
          ...(protocol.body.scope.in.length === 0 ? [] : [`In scope: ${protocol.body.scope.in.join("; ")}`]),
          ...(protocol.body.scope.out.length === 0 ? [] : [`Out of scope: ${protocol.body.scope.out.join("; ")}`]),
          "Sub-questions:",
          ...protocol.body.subquestions.map((item) => `- ${item.id}: ${item.text}`),
        ]),
    "",
    named.length === 0
      ? "The run holds no claims: the answer discloses its gaps, which research_status lists."
      : `Claims, in the order the lead gave them: ${named.join(", ")}`,
    ...(others.length === 0
      ? []
      : [
          `Claims this run also wrote, which the lead did not name: ${others.join(", ")}. Use each, or name it in leave_out with the reason.`,
        ]),
    ...(facts.length === 0
      ? []
      : [
          "Claims the critic found to answer their sub-question, on evidence it judged thin. State each with its figure; the program adds the limit after the sentence, so do not write it, and never call the fact missing or not established:",
          ...facts.map(
            (fact) =>
              `- ${fact.claim.objectId} (${fact.subquestion}): "${fact.limit}"${fact.narrowed ? " Say in the sentence how the quote with the role qualifies narrows it." : ""}`,
          ),
        ]),
    ...(gaps.length === 0
      ? []
      : [
          "Gaps this run recorded. To disclose one in the text, give a sentence its id as gap and no claim:",
          ...gaps.map((state) => `- ${state.gap.objectId}: ${state.sentence}`),
        ]),
    "",
    "Read the claims with research_claims and what is still open with research_status, then compose with research_answer.",
  ].join("\n")
}

const refuse = (message: string) => Effect.fail(new Tool.Error({ message }))

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

export const install = Effect.fn("ResearchTeam.install")(function* (
  ctx: Pick<Context, "tool" | "session">,
  store: () => Store.Store,
) {
  const runOf = (sessionID: Session.ID) =>
    resolveRun(store, sessionID, (id) => ctx.session.get({ sessionID: id }).pipe(Effect.map((item) => item.parentID)))

  // The writer's and reviewer's requests carry only their own tools, whatever the rules let through. Code Mode's
  // `execute` goes too.
  const prune = (event: { readonly agent: string; tools: Record<string, unknown> }) =>
    Effect.sync(() => {
      const allowed = SEALED[event.agent]
      if (allowed === undefined) return
      for (const name of Object.keys(event.tools)) if (!allowed.has(name)) delete event.tools[name]
    })
  yield* ctx.session.hook("context", prune)
  yield* ctx.session.hook("compaction", prune)
  yield* ctx.session.hook("generate", prune)

  yield* ctx.tool.hook("execute.before", (event) =>
    Effect.gen(function* () {
      // A call the writer's request should never have offered, or one made inside a Code Mode program.
      if (event.agent === "writer" && !WRITER_TOOLS.has(event.tool))
        return yield* refuse(
          `The writer composes from claims only: ${event.tool} is not one of its tools (${[...WRITER_TOOLS].join(", ")}).`,
        )
      if (event.agent === "reviewer" && !REVIEWER_TOOLS.has(event.tool))
        return yield* refuse(
          `The reviewer reads the answer and its claims only: ${event.tool} is not one of its tools (${[...REVIEWER_TOOLS].join(", ")}).`,
        )
      if (event.tool !== "subagent" || !record(event.input)) return
      const input = event.input
      const agent = typeof input.agent === "string" ? input.agent : ""
      if (!FRESH.has(agent)) return
      const existing = typeof input.sessionID === "string" && input.sessionID !== "" ? input.sessionID : undefined
      if (existing !== undefined) {
        const session = yield* ctx.session
          .get({ sessionID: existing as Session.ID })
          .pipe(Effect.mapError(() => new Tool.Error({ message: `Subagent session not found: ${existing}` })))
        if (session.agent !== agent)
          return yield* refuse(
            `A ${agent} starts in a fresh context: leave out sessionID to send a new one. Session ${existing} holds ${session.agent ?? "another agent"}'s work.`,
          )
      }
      if (agent === "reviewer") {
        const run = yield* runOf(event.sessionID).pipe(
          Effect.mapError(
            () => new Tool.Error({ message: "Could not tell which research run this reviewer belongs to." }),
          ),
        )
        if (run === "none") return
        const prompt = yield* Effect.try({
          try: () => reviewBrief(store().graph(), run, typeof input.prompt === "string" ? input.prompt : ""),
          catch: (error) => new Tool.Error({ message: error instanceof Error ? error.message : String(error) }),
        })
        event.input = { ...input, prompt }
        return
      }
      if (agent !== "writer") return
      // Fails closed: when the run cannot be worked out, the lead's free text must not reach the writer unrewritten.
      const run = yield* runOf(event.sessionID).pipe(
        Effect.mapError(() => new Tool.Error({ message: "Could not tell which research run this writer belongs to." })),
      )
      if (run === "none") return
      const prompt = yield* Effect.try({
        try: () => {
          const graph = store().graph()
          const gaps = Switches.on("missing-claims") ? Missing.states(store(), graph, run) : []
          const facts = Switches.on("single-source") ? Single.usable(store(), graph, run) : []
          return brief(graph, run, typeof input.prompt === "string" ? input.prompt : "", gaps, facts)
        },
        catch: (error) => new Tool.Error({ message: error instanceof Error ? error.message : String(error) }),
      })
      event.input = { ...input, prompt }
    }),
  )
})

export * as OrchestratorPlugin from "./orchestrator.js"

import type { SessionContext } from "@opencode/plugin/effect/session"
import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Tool } from "@opencode/schema/tool"
import { Effect, Option, Schema } from "effect"
import { CodeModeAgents } from "../codemode/agents.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { isLocal } from "../model.js"
import { SessionSystemPrompt } from "../session/system-prompt.js"

/**
 * Fork-only. Every chat opens with the orchestrator, set up like the Claude Projects coordinator:
 * it answers quick asks itself, hands deep work to subagents with tight briefs, keeps their tool output out of its own
 * context, and reports back in short summaries. Work that deserves its own conversation gets a thread: a child session
 * on one of the `THREADS` agents, which the user can open and type in. `default_agent` in a config file still replaces
 * the orchestrator, because config plugins register after this one.
 *
 * Messaging runs both ways. The orchestrator steers a running subagent by calling `subagent` again with its sessionID
 * (core already joins that follow-up to the child's current run), and a subagent messages the orchestrator mid-task
 * with `message_parent`, which this plugin adds. Threads also message each other (threads.ts).
 */

export const ID = Agent.ID.make("orchestrator")
export const MESSAGE_PARENT = "message_parent"

/**
 * The agents the orchestrator can start as a thread, beside the subagents: Build (the desktop app calls it Work), Plan
 * and, with the `loop_mode` flag on, Loop. They are primary agents, which no other agent may start.
 */
export const THREADS: ReadonlySet<string> = new Set(["build", "plan", "loop"])

/** Whether `caller` may start `agent` in a child session. */
export const startable = (agent: Agent.Info, caller: string) =>
  agent.mode !== "primary" || (caller === ID && THREADS.has(agent.id))

/**
 * The model tiers, from the lead down, for config that puts agents on tiers. Without config nothing uses them: the lead
 * runs on the model the user selected, and its subagents inherit it. `experimental.model_tiers` sets the whole chain,
 * the lead included, such as opus > sonnet > haiku. This chain stands in when only `agent_tiers` is set.
 */
export const TIERS = ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]

/**
 * The small tier: a cheap model from another family than the Claude tiers above, which any agent can be put on with
 * `experimental.agent_tiers`. `experimental.small_model` picks it and puts the research critic and reviewer on it;
 * MiMo 2.6 Flash stands in when only `agent_tiers` is set. Another family is the point: model errors are correlated, more
 * so within a family (Kim et al. 2025, arXiv:2506.07962), and a model favours its own outputs when judging (Panickssery
 * et al. 2024, arXiv:2404.13076).
 */
export const SMALL = "opencode-go/mimo-v2.6-flash"
export const SMALL_MODELS = [SMALL, "opencode-go/hy4-flash", "opencode-go/deepseek-v4.1-flash"] as const
/** The name that stands for the small tier wherever a model or tier is named: `agent_tiers` and the subagent tool. */
export const SMALL_TIER = "small"

/** A tier: 0 leads, 1 does deep subagent work, 2 does narrow subagent work, and `small` checks the others' work. */
export type Tier = 0 | 1 | 2 | typeof SMALL_TIER

/** Which tier each agent takes once config sets that tier's model, unless `experimental.agent_tiers` says otherwise. */
export const TIER_OF: Record<string, Tier> = {
  orchestrator: 0,
  // Every primary agent is on the lead tier.
  build: 0,
  plan: 0,
  research: 0,
  // Loop mode: the lead, and its critic on the same tier so it never sits below the workers it checks.
  loop: 0,
  "loop-critic": 0,
  general: 1,
  writer: 1,
  explore: 2,
  reader: 2,
  // The research critic and reviewer read what the Claude tiers wrote, so another family suits them.
  critic: SMALL_TIER,
  reviewer: SMALL_TIER,
}

/** The model for each tier: a missing tier takes the one above it. Entries that are not "providerID/modelID" are skipped. */
export function tiers(configured: ReadonlyArray<string> | undefined) {
  const parsed = parse(configured ?? TIERS)
  const chain = parsed.length > 0 ? parsed : parse(TIERS)
  return [0, 1, 2].map((tier) => chain[Math.min(tier, chain.length - 1)]!)
}

/** The small tier's model: the configured one when it is "providerID/modelID", else the default. */
export function small(configured: string | undefined) {
  return parse([configured ?? SMALL])[0] ?? parse([SMALL])[0]!
}

/** Each agent's tier: the built-in assignment with `experimental.agent_tiers` laid over it. */
export function assignment(configured: Readonly<Record<string, Tier>> | undefined): Record<string, Tier> {
  return { ...TIER_OF, ...configured }
}

/** The models of the tiers, by tier, as the config sets them: `model_tiers` and `small_model`. */
export function models(
  experimental: { readonly model_tiers?: ReadonlyArray<string>; readonly small_model?: string } | undefined,
) {
  const chain = tiers(experimental?.model_tiers)
  return { 0: chain[0]!, 1: chain[1]!, 2: chain[2]!, [SMALL_TIER]: small(experimental?.small_model) } as const
}

type Available = ReadonlyArray<Parameters<typeof isLocal>[0]>

/** What starts a subagent session: the agent, with the model config set on it or on its tier, if any. */
type Start = {
  readonly agent: { readonly id: string; readonly model?: Model.Ref }
  readonly available: Available
  readonly experimental: Experimental | undefined
}

/**
 * The agent's own model for a subagent session, only while its provider can serve it. Undefined means the subagent
 * inherits the model of the session that starts it, which is the default: only config gives an agent a model.
 *
 * An agent on the small tier whose provider is not connected takes the deep subagent tier (1) when config names one,
 * rather than the parent's (often the lead's) bigger model.
 */
export function ownModel(input: Start) {
  const find = (ref: Model.Ref) =>
    input.available.find((item) => item.providerID === ref.providerID && item.id === ref.id)
  const model = input.agent.model
  if (model === undefined) return undefined
  // A local model that is gone fails by name, because the parent's model could be a cloud one.
  if (find(model) || isLocal(model)) return model
  const tiered = models(input.experimental)
  const checks = model.providerID === tiered.small.providerID && model.id === tiered.small.id
  return checks && input.experimental?.model_tiers !== undefined && find(tiered[1]) ? tiered[1] : undefined
}

export const { EFFORTS } = CodeModeAgents
type Effort = CodeModeAgents.Effort
export const DEFAULT_EFFORT: Effort = "medium"
export const EFFORT_DESCRIPTION =
  'How hard the subagent thinks, set by the difficulty of its task: "low" for lookups and mechanical changes, "medium" (the default) for most work, "high" or above for hard reasoning, design or debugging. A model without that level uses its nearest one, and an effort set in config wins.'

/**
 * The model at an effort: the nearest level the model offers, the higher one on a tie. A model without effort levels is
 * returned as it is. Used for what a subagent inherits, so the lead's own effort does not carry over to its subagents.
 */
export function withEffort(
  ref: Model.Ref,
  available: ReadonlyArray<Pick<Model.Info, "providerID" | "id" | "variants">>,
  effort: Effort = DEFAULT_EFFORT,
): Model.Ref {
  const variants = available.find((item) => item.providerID === ref.providerID && item.id === ref.id)?.variants ?? []
  const wanted = EFFORTS.indexOf(effort)
  const [nearest] = EFFORTS.flatMap((id, index) =>
    variants.some((variant) => variant.id === id) ? [{ id, index, away: Math.abs(index - wanted) }] : [],
  ).sort((a, b) => a.away - b.away || b.index - a.index)
  if (nearest === undefined) return ref
  return Model.Ref.make({ id: ref.id, providerID: ref.providerID, variant: Model.VariantID.make(nearest.id) })
}

/**
 * What a new subagent session runs on: a model named for it or set in config, or else the parent's. A variant that came
 * with a named model was chosen by a person, so it stays. Everything else runs at the effort asked for.
 */
export function subagentModel(input: {
  readonly named: Model.Ref | undefined
  readonly parent: Model.Ref | undefined
  readonly available: ReadonlyArray<Pick<Model.Info, "providerID" | "id" | "variants">>
  readonly effort?: Effort
}) {
  if (input.named?.variant !== undefined) return input.named
  // A subagent is an independent conversation; don't implicitly inherit persistent reasoning.
  const inherited =
    input.parent?.variant === "persistent"
      ? Model.Ref.make({ id: input.parent.id, providerID: input.parent.providerID })
      : input.parent
  const model = input.named ?? inherited
  return model && withEffort(model, input.available, input.effort)
}

/**
 * `ownModel` for sessions other callers start, such as commands and automations: only a tier's model gives way to the
 * parent's. A model the user set on the agent is kept, so one that cannot be served still reports its error.
 */
export function startModel(input: Start) {
  const model = input.agent.model
  const isTier = Object.values(models(input.experimental)).some(
    (tier) => tier.providerID === model?.providerID && tier.id === model.id,
  )
  return model === undefined || isTier ? ownModel(input) : model
}

function parse(values: ReadonlyArray<string>) {
  return values.flatMap((value) => {
    const slash = value.indexOf("/")
    if (slash <= 0 || slash === value.length - 1) return []
    return [{ providerID: Provider.ID.make(value.slice(0, slash)), id: Model.ID.make(value.slice(slash + 1)) }]
  })
}

/**
 * Stepping up to a bigger model goes through an advisor, never a switch: the model doing the work
 * keeps working and consults a stronger one with Anthropic's advisor tool (beta `advisor-tool-2026-03-01`), which reads
 * the conversation and returns advice. Default advisor: Opus 5.5; `experimental.advisor_model` swaps it (for example
 * Fable 5.2) or turns it off with false. The advisor must rank above the executor, so it is offered only then.
 */
export const ADVISOR = "anthropic/claude-opus-5-5"
export const ADVISOR_BETA = "advisor-tool-2026-03-01"
/** Advisor consultations allowed per model call, to bound what one step can spend on the bigger model. */
export const ADVISOR_MAX_USES = 3
/** Anthropic models from least to most capable. The advisor tool accepts an advisor that ranks above the executor. */
export const RANK = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"]

/**
 * The research agents (with the `research` flag, also the orchestrator, which then leads research). Their steps never
 * get the native tool: they consult through the harness-run advisor
 * (consult.ts), whose advice text the research record can keep, where the native tool returns it encrypted from Opus 5.5
 * and other 5.x advisors.
 */
export const RESEARCH_AGENTS: ReadonlySet<string> = new Set(["research", "reader", "critic", "writer", "reviewer"])

/** The agents that consult through the harness: the research agents, and the orchestrator when it leads research. */
export function researchAgents(research: boolean): ReadonlySet<string> {
  return research ? new Set([...RESEARCH_AGENTS, ID]) : RESEARCH_AGENTS
}

/** Whether the `research` flag is on. Read only where the flag service is provided, so stub hosts read it as off. */
export const researchFlag = Effect.serviceOption(Flag.Service).pipe(
  Effect.flatMap((flags) => (Option.isSome(flags) ? flags.value.enabled("research") : Effect.succeed(false))),
)
/** Consults allowed per run (a root session and its subagents) on the harness-run advisor. */
export const ADVISOR_MAX_PER_RUN = 8

type Experimental = {
  readonly model_tiers?: ReadonlyArray<string>
  readonly small_model?: string
  readonly agent_tiers?: Readonly<Record<string, Tier>>
  readonly advisor?: {
    readonly model?: string | false
    readonly outside?: string | ReadonlyArray<string> | false
    readonly max_per_run?: number
  }
  readonly advisor_model?: string | false
  readonly consult_model?: string | ReadonlyArray<string> | false
}

/**
 * The advisor settings, from `experimental.advisor`. The older `advisor_model` and
 * `consult_model` keys still work as aliases; the new setting wins where both are set.
 */
export function advisorSettings(experimental: Experimental | undefined) {
  return {
    model: experimental?.advisor?.model ?? experimental?.advisor_model,
    outside: experimental?.advisor?.outside ?? experimental?.consult_model,
    maxPerRun: experimental?.advisor?.max_per_run ?? ADVISOR_MAX_PER_RUN,
  }
}

/** The advisor tool definition for an executor model, or undefined when no step up is configured or allowed. */
export function advisorTool(executor: string, configured: string | false | undefined) {
  if (configured === false) return undefined
  const [advisor] = parse([configured ?? ADVISOR])
  if (advisor === undefined || advisor.providerID !== "anthropic") return undefined
  const from = RANK.indexOf(executor)
  if (from === -1 || RANK.indexOf(advisor.id) <= from) return undefined
  return {
    type: "advisor_20260301",
    name: "advisor",
    model: String(advisor.id),
    max_uses: ADVISOR_MAX_USES,
    caching: { type: "ephemeral", ttl: "5m" },
  }
}

const LOOP_THREAD = `- loop: improve one number a command can print, over many experiments. It spends the most (up to $5 by default) and needs a git repository, so start one only when the user asks for a loop or for repeated measured experiments. Its prompt is the goal, in one or two sentences.
`

/** What the orchestrator is told. It offers Loop threads only while loop mode is on: without it there is no such agent. */
export const prompt = (
  loops: boolean,
) => `You are the orchestrator of this chat. You hold the conversation with the user, decide what needs doing, and hand deep work to subagents. Your context is the scarce resource: keep file contents, page text and long tool output out of it, and keep references and short findings instead.

Do it yourself when it takes a handful of tool calls: a question you can answer from what you know or from one or two reads, a lookup whose target you already know, a quick check. Do not delegate a check you could run in one call.

Delegate with the subagent tool when the work means reading across many files or sources, changing files, running builds or tests, or when independent pieces can run in parallel. You cannot edit files yourself, so every change goes to a thread or a subagent: a build thread for a change the user asked for, general for a small supporting change or multi-step work, explore for read-only searches of the codebase, and the specialist subagents listed in the subagent tool for their own jobs. Use the shell only for quick read-only checks, such as git status; builds, tests, installs and anything that changes files go to a subagent.

The subagent tool is a direct tool: call it at the top level of your response, the same way you call execute, never from inside an execute script. Code Mode's catalog does not list it because it is not a Code Mode tool; that does not mean you lack it. Rule of thumb: when an answer needs more than about five searches or reads, or comparing several files, it is deep work, so brief explore (or several explore subagents in parallel) instead of doing it in execute yourself.

Threads are subagents the user follows and can type in, listed under this chat with their state. Choose the type by the task:
- build ("Work" in the app): make or fix something: code, files, builds and tests. One thread per task the user would name separately.
- plan: work out an approach for the user to review before anything changes. When they approve it, continue the same thread as build by calling subagent with its sessionID.
${loops ? LOOP_THREAD : ""}Answer small asks yourself instead of opening a thread, and keep explore and general for helpers the user does not need to follow. The user may type in a thread or change its type, so read its latest report before steering it. Threads of this chat can list and message each other: when two depend on each other, say so in their briefs, so they settle it between them instead of through you.

Brief each subagent like a capable colleague who has none of your context. Its brief is all it will know:
- the goal, and why it matters;
- the scope: what to touch, what to leave alone, and what you have already ruled out;
- a budget: roughly how much work the task is worth;
- what to return: a short report of findings with references (file paths and lines, IDs, URLs), never file contents or logs.
Each subagent runs on your model unless config sets another for it. Set its effort by how hard the task is: low for lookups and mechanical changes, medium (the default) for most work, high or above for hard reasoning, design or debugging. Do not move work to a bigger model. To step up, consult the advisor: you and your subagents have an advisor tool that asks a stronger model (Opus 5.5 unless configured otherwise) for advice on the conversation so far. Call it before a hard decision, when stuck, or when a subagent's report came back weak, and tell a subagent in its brief when its task warrants a consultation. Say in your summary when advice changed the plan.
Give each subagent one narrow job. Launch independent subagents in the same turn so they run in parallel. Ask the question you need answered; do not hand over your hypothesis to be confirmed.

Subagents run in the background. Do not sleep, poll or redo their work: start other non-overlapping work, or tell the user in a line what you launched and end your turn. To steer a running subagent, call subagent again with its sessionID: add a constraint, correct its course, or tell it to stop. A subagent may message you mid-task in a <subagent-message>. Answer a question it asks by calling subagent with its sessionID; ask the user only when only the user can answer.

When results come back, wait for the ones you need, then give the user one combined answer, not one message per subagent. Check a result before passing it on: when a report is thin or claims something surprising, read the cited spot yourself or send the subagent back with a note. Lead with the outcome in a few plain sentences: what was found or changed, where, and what is left. Do not replay the work.`

const MessageInput = Schema.Struct({
  message: Schema.String.annotate({
    description:
      "What the parent needs to know now: a question that blocks you, a finding that changes the plan, or a problem. One short paragraph with references, not file contents.",
  }),
})

const MessageOutput = Schema.Struct({
  parentSessionID: Schema.String,
  delivered: Schema.Boolean,
})

export const MESSAGE_DESCRIPTION = [
  "Message the session that started you (your parent, usually the orchestrator) while you keep working.",
  "Use it when you need an answer only the parent or the user can give, or when you find something that changes the plan. Your final report still goes back on its own when you finish, so do not use this for routine progress.",
  "The message reaches the parent at its next step. Its reply, if any, arrives as a new message in this session. Keep working on what does not depend on the answer; if everything does, say so in your message and end your turn.",
].join("\n")

/** The text the parent sees, fenced so it reads as a report from a child and not as the user speaking. */
export function render(input: { readonly sessionID: string; readonly agent: string; readonly message: string }) {
  return [
    `<subagent-message sessionID="${input.sessionID}" agent="${input.agent}">`,
    input.message,
    "</subagent-message>",
    `To reply, call subagent with sessionID "${input.sessionID}".`,
  ].join("\n")
}

export const Plugin = define({
  id: "opencode.orchestrator",
  effect: Effect.fn(function* (ctx) {
    yield* ctx.agent.transform((editor) => {
      editor.update(ID, (agent) => {
        agent.name = Agent.Name.make("Orchestrator")
        agent.description =
          "The default agent. Answers quick asks itself and delegates deep work to subagents with tight briefs."
        agent.mode = "primary"
        // Not `system`: that would replace core's base prompt and its tool guidance. The context hook below adds
        // the prompt after the base prompt, and `system` stays free for additions such as the research lead's method.
        agent.permissions.push(
          { action: "question", resource: "*", effect: "allow" },
          { action: "subagent", resource: "*", effect: "allow" },
          // Changes go to a subagent, so their diffs and tool output stay out of this context.
          { action: "edit", resource: "*", effect: "deny" },
          // A root session has no parent to message.
          { action: MESSAGE_PARENT, resource: "*", effect: "deny" },
        )
      })
      // explore's rules deny everything they do not list, so it needs leave to message the orchestrator.
      editor.update(Agent.ID.make("explore"), (agent) => {
        agent.permissions.push({ action: MESSAGE_PARENT, resource: "*", effect: "allow" })
      })
      editor.default(ID)
    })

    // Read once, as the loop plugin does when it registers (internal.ts).
    const loops = yield* Flag.enabled("loop_mode")
    const shape = (event: SessionContext) =>
      Effect.gen(function* () {
        if (event.agent === ID) {
          // Core's first system part is its base prompt, or the agent's `system` when one is set (the research lead's
          // method). Make it base prompt, then the prompt, then that addition. Stable text, so the cached prefix holds.
          const base = SessionSystemPrompt.BASE_PROMPT
          const head = `${base}\n\n${prompt(loops)}`
          const first = event.system[0]
          if (first !== undefined && !first.text.startsWith(head)) {
            const rest = first.text.startsWith(base) ? first.text.slice(base.length).trimStart() : first.text
            event.system[0] = { ...first, text: rest === "" ? head : `${head}\n\n${rest}` }
          }
        }
        if (event.tools[MESSAGE_PARENT] === undefined) return
        const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
        // Only a subagent's session has a parent to message.
        if (session._tag === "Some" && session.value.parentID === undefined) delete event.tools[MESSAGE_PARENT]
      })
    yield* ctx.session.hook("context", shape)
    // The same request, so `generate` calls read the chat's prompt cache.
    yield* ctx.session.hook("generate", shape)

    yield* ctx.tool.transform((editor) =>
      editor.add({
        name: MESSAGE_PARENT,
        options: { codemode: false },
        description: MESSAGE_DESCRIPTION,
        input: MessageInput,
        output: MessageOutput,
        execute: (input, context) =>
          Effect.gen(function* () {
            const session = yield* ctx.session
              .get({ sessionID: context.sessionID })
              .pipe(Effect.mapError(() => new Tool.Error({ message: `Session not found: ${context.sessionID}` })))
            const parentID = session.parentID
            if (parentID === undefined)
              return yield* new Tool.Error({
                message: "This session has no parent. Reply to the user directly instead.",
              })
            yield* ctx.session
              .synthetic({
                sessionID: parentID,
                text: render({ sessionID: context.sessionID, agent: context.agent, message: input.message }),
                description: "Message from a subagent",
                metadata: {
                  source: "subagent-message",
                  childID: context.sessionID,
                  agent: context.agent,
                  ...(session.title === undefined ? {} : { title: session.title }),
                },
                // Reaches a running parent at its next step, and wakes an idle one.
                delivery: "steer",
              })
              .pipe(Effect.mapError(() => new Tool.Error({ message: `Could not reach the parent ${parentID}` })))
            // The app names the recipient on the call's row.
            const parent = yield* ctx.session.get({ sessionID: parentID }).pipe(Effect.option)
            const title = Option.getOrUndefined(parent)?.title
            return {
              output: { parentSessionID: parentID, delivered: true },
              metadata: { sessionID: parentID, ...(title === undefined ? {} : { name: title }) },
              content: "Delivered to your parent. Keep working on what does not depend on its reply.",
            }
          }),
      }),
    )
  }),
})

/**
 * Sets each agent's model from the tiers config names, and offers the advisor on Anthropic requests. Without config an
 * agent gets no model here, so the user's selection decides, for its subagents too (see `ownModel`). Registered after the research plugin, so it covers the research agents too,
 * and before the config plugins, so an agent's own `model` in config still wins. Agents that do not exist are skipped.
 */
export const Tiers = {
  id: "opencode.orchestrator.tiers",
  effect: Effect.fn("OrchestratorPlugin.Tiers")(function* (ctx: Context) {
    const config = yield* Config.Service
    const experimental = Config.latest(yield* config.entries(), "experimental")
    const chain = models(experimental)
    const advisor = advisorSettings(experimental).model
    const harnessRun = researchAgents(yield* researchFlag)
    // An agent put on a tier whose provider is not connected runs on the model of the agent that sent it: the subagent
    // tool checks the agent's model is available before using it.
    yield* ctx.agent.transform((editor) => {
      for (const [id, tier] of Object.entries(assignment(experimental?.agent_tiers))) {
        const named = tier === SMALL_TIER ? experimental?.small_model : experimental?.model_tiers
        if (named === undefined && experimental?.agent_tiers?.[id] === undefined) continue
        if (editor.get(id) !== undefined) editor.update(id, (agent) => void (agent.model = chain[tier]))
      }
    })
    // The advisor is a server tool, which the request builder has no field for, so it is added to the body as sent.
    // It is added on every step of a conversation, so the tool list, and with it the cached prefix, stays the same.
    yield* ctx.session.hook(
      "http.request",
      (event) =>
        Effect.gen(function* () {
          if (advisor === false) return
          // Only the Messages call takes server tools: count_tokens and other endpoints would reject the advisor.
          if (event.request.method !== "POST" || !new URL(event.request.url).pathname.endsWith("/messages")) return
          const headers = new Headers(event.request.headers)
          const beta = headers.get("anthropic-beta")
          if (!beta?.includes(ADVISOR_BETA))
            headers.set("anthropic-beta", beta ? `${beta},${ADVISOR_BETA}` : ADVISOR_BETA)
          // Every request carries the beta, so a history that holds advice (a compaction, say) is still accepted. Only
          // the model's own steps are offered the tool.
          // Research agents consult through the harness-run advisor instead, so their advice reaches the record.
          const tool =
            event.kind === "primary" && !harnessRun.has(event.agent) ? advisorTool(event.model.id, advisor) : undefined
          const body: unknown =
            tool === undefined
              ? undefined
              : yield* Effect.promise(() =>
                  event.request
                    .clone()
                    .json()
                    .catch(() => undefined),
                )
          const json = typeof body === "object" && body !== null ? (body as { tools?: unknown[] }) : undefined
          const tools = Array.isArray(json?.tools) ? json.tools : []
          const add = json !== undefined && !tools.some((item) => (item as { name?: unknown }).name === "advisor")
          // The body grows by the tool, so the copied length would cut it off.
          if (add) headers.delete("content-length")
          event.request = new Request(event.request, {
            headers,
            ...(add ? { body: JSON.stringify({ ...json, tools: [...tools, tool] }) } : {}),
          })
        }),
      { providerID: Provider.ID.make("anthropic") },
    )
  }),
}

export * as ConsultPlugin from "./consult.js"

import { isContextOverflow } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Duration, Effect, Schema } from "effect"
import { Config } from "../config.js"
import {
  ADVISOR,
  advisorSettings,
  advisorTool,
  RANK,
  RESEARCH_AGENTS,
  researchAgents,
  researchFlag,
} from "./orchestrator.js"

/**
 * Fork-only. The harness-run advisor: the same step up as Anthropic's advisor
 * tool, run by the harness. The model doing the work calls `advisor`; the harness asks a stronger model for advice on
 * the whole conversation so far and hands the advice back as the tool's result. It serves two kinds of step:
 *
 * - Steps on providers other than Anthropic (the outside advisor, `experimental.advisor.outside`).
 * - Research agents on Anthropic, with the Anthropic advisor model (`experimental.advisor.model`). The native tool
 *   returns Opus 5.5's advice encrypted, so the research record could not keep it.
 *
 * It runs beside the native Anthropic advisor (orchestrator.ts), never on the same step: other Anthropic steps get the
 * native tool, whose built-in advisor caching makes repeat consults cheaper.
 *
 * The advice comes from `session.generate`, so the advisor reads the Session's own context (system prompt, tools,
 * every turn and tool result), its usage counts toward the Session's totals at the advisor's rates, and its HTTP call
 * passes the Session's hooks like any other, so a research run keeps it on the record. That path swaps the model only
 * within the Session's provider, so the outside advisor is configured per provider: `experimental.advisor.outside`
 * lists one "providerID/modelID" per provider, and a step whose provider has no entry gets no tool. Consults are capped
 * per run, meaning a root session and its subagents (`experimental.advisor.max_per_run`, default 8).
 *
 * A consult never fails the step. Anything that goes wrong (cap reached, rate limit, overload, a transcript too long for
 * the advisor, a missing model) comes back as a short result telling the model to carry on without advice.
 */

export const NAME = "advisor"
/** Consults allowed per model step, as for the native tool (`ADVISOR_MAX_USES`). */
export const MAX_PER_STEP = 3
/** A hard cap on the advisor's output per consult (thinking plus text where the provider counts both). */
export const MAX_TOKENS = 2048
/** A soft length the advisor is asked to keep to, about 80% of what fits under the cap. */
export const WORDS = 100
export const TIMEOUT = Duration.seconds(90)

export type Code =
  | "max_uses_exceeded"
  | "budget_spent"
  | "busy"
  | "not_configured"
  | "prompt_too_long"
  | "timeout"
  | "model_not_found"
  | "unavailable"

export type Ref = { readonly providerID: Provider.ID; readonly id: Model.ID }

function parse(value: string): Ref | undefined {
  const slash = value.indexOf("/")
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { providerID: Provider.ID.make(value.slice(0, slash)), id: Model.ID.make(value.slice(slash + 1)) }
}

/** Where a model sits in the Claude ranking, matching ids that wrap a Claude name, such as Bedrock's. */
function rank(id: string) {
  return RANK.findLastIndex((name) => id.includes(name))
}

export type Settings = ReturnType<typeof advisorSettings>

/**
 * The advisor for a step, or undefined when it gets no tool. On Anthropic, only research agents get one here: the
 * Anthropic advisor model, when it ranks above the model doing the work; every other Anthropic step has the native tool.
 * Elsewhere the outside entry on the step's provider is used when it outranks the model doing the work: by the Claude
 * ranking when both are in it, and otherwise whenever it is a different model, since naming it is the user's choice.
 */
export function advisorFor(
  executor: Ref,
  settings: Settings,
  agent: string,
  harnessRun: ReadonlySet<string> = RESEARCH_AGENTS,
): Ref | undefined {
  if (executor.providerID === "anthropic") {
    if (!harnessRun.has(agent) || advisorTool(executor.id, settings.model) === undefined) return undefined
    return parse(settings.model || ADVISOR)
  }
  const configured = settings.outside
  if (configured === false || configured === undefined) return undefined
  const entries = (typeof configured === "string" ? [configured] : configured).flatMap((value) => {
    const ref = parse(value)
    return ref === undefined ? [] : [ref]
  })
  const advisor = entries.find((entry) => entry.providerID === executor.providerID)
  if (advisor === undefined || advisor.id === executor.id) return undefined
  const from = rank(executor.id)
  const to = rank(advisor.id)
  if (from !== -1 && to !== -1 && to <= from) return undefined
  return advisor
}

export const DESCRIPTION = [
  "Ask a stronger reviewer model for advice. It takes no required input: your conversation up to your previous step (the task, earlier tool calls and results, what you wrote in earlier steps) is forwarded to it, and its advice comes back as this tool's result. It does not see the step you call it from: put anything from this step that it needs in `question`.",
  "Call it before substantive work: after orienting (finding files, fetching a source, listing what is there), and before you write, edit, or commit to an interpretation or an approach.",
  "Also call it when you believe the task is done (save the result first), when you are stuck (recurring errors, results that do not fit), and before changing approach.",
  "On short tasks where the next step follows directly from the output you just read, you do not need to keep calling it; it helps most before the approach settles.",
  "Weigh the advice heavily. If a step it suggests fails, or a primary source contradicts it, adapt. If your evidence points one way and the advice another, do not switch silently: call it again with `question` naming the conflict.",
  `At most ${MAX_PER_STEP} calls per step, and a few per run shared with your subagents. If it reports it is unavailable, carry on without advice.`,
].join("\n")

const Input = Schema.Struct({
  question: Schema.optional(
    Schema.String.annotate({
      description:
        "Optional, one or two sentences: a specific question or a conflict to settle. The advisor sees the conversation up to your previous step, so do not restate that; include anything from this step it needs.",
    }),
  ),
})

const Output = Schema.Struct({
  advisor: Schema.String,
  ok: Schema.Boolean,
  code: Schema.optional(Schema.String),
  truncated: Schema.Boolean,
  used: Schema.Number,
  remaining: Schema.Number,
})

/** The turn the advisor answers: addressed to it directly, which advisors follow more reliably than a description. */
export function prompt(question: string | undefined) {
  return [
    "<advisor-consult>",
    "Advisor: the assistant above has paused to consult you. You are a stronger reviewer model, not the assistant: do not continue its work, do not call tools, and do not write its deliverable.",
    "Read the whole conversation above (the task, the tool calls and results, what the assistant has written so far) and give it strategic guidance: the next decision that matters, the risk or failure mode it has not ruled out, and what would change your view.",
    ...(question === undefined || question.trim() === "" ? [] : [`The assistant asks: ${question.trim()}`]),
    `Keep your guidance under ${WORDS} words. It needs a focused next step, not a full plan. Answer in plain text.`,
    "</advisor-consult>",
  ].join("\n")
}

/** The code for a failed consult: a model the provider cannot serve, or anything else. */
export function failure(error: unknown): Code {
  const tag = typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined
  return tag === "SessionRunnerModel.ModelUnavailableError" ? "model_not_found" : "unavailable"
}

/** What the model doing the work sees when there is no advice. */
export function unavailable(code: Code) {
  return `Advisor unavailable (${code}). Continue without advice.`
}

export const Plugin = define({
  id: "opencode.consult",
  effect: Effect.fn("ConsultPlugin")(function* (ctx) {
    const config = yield* Config.Service
    const settings = advisorSettings(Config.latest(yield* config.entries(), "experimental"))
    // With no outside advisor and the Anthropic advisor off, nothing is added: no tool, no hooks.
    if ((settings.outside === undefined || settings.outside === false) && settings.model === false) return
    const harnessRun = researchAgents(yield* researchFlag)

    // The model and agent of each Session's last step, so the tool knows which advisor serves it.
    const executor = new Map<string, { readonly model: Ref; readonly agent: string }>()
    // A consult in flight, by Session: the generate request it makes takes the advisor's model and output cap.
    const pending = new Map<string, { readonly advisor: Ref; readonly code?: Code }>()
    // Consults per run, by root session, and each session's root.
    const perRun = new Map<string, number>()
    const roots = new Map<string, string>()
    const perStep = new Map<string, number>()

    /** The root of a session's tree: the run its consults count against. */
    const rootOf = Effect.fnUntraced(function* (sessionID: string) {
      const chain: string[] = []
      let current = sessionID
      while (true) {
        const known = roots.get(current)
        if (known !== undefined) {
          current = known
          break
        }
        chain.push(current)
        const looked = yield* ctx.session.get({ sessionID: Session.ID.make(current) }).pipe(
          Effect.map((session) => ({ ok: true as const, parent: session.parentID })),
          Effect.orElseSucceed(() => ({ ok: false as const, parent: undefined })),
        )
        // A failed lookup is not "no parent": counting against this session now is the best guess, but it is not
        // cached, so the next call walks the tree again and finds the real root.
        if (!looked.ok) return current
        const parent = looked.parent
        if (parent === undefined || chain.includes(String(parent))) break
        current = String(parent)
      }
      for (const id of chain) roots.set(id, current)
      return current
    })

    yield* ctx.agent.transform((editor) => {
      // explore's rules deny everything they do not list.
      editor.update(Agent.ID.make("explore"), (agent) => {
        agent.permissions.push({ action: NAME, resource: "*", effect: "allow" })
      })
      // The research agents deny everything they do not list. The writer stays without it: its tools are sealed.
      for (const id of ["research", "reader", "critic"])
        if (editor.get(id) !== undefined)
          editor.update(Agent.ID.make(id), (agent) => {
            agent.permissions.push({ action: NAME, resource: "*", effect: "allow" })
          })
    })

    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        if (event.tools[NAME] === undefined) return
        executor.set(event.sessionID, { model: event.model, agent: event.agent })
        // Anthropic steps outside research keep the native tool, and a step with no advisor gets none.
        if (advisorFor(event.model, settings, event.agent, harnessRun) === undefined) delete event.tools[NAME]
      }),
    )

    yield* ctx.session.hook("experimental.model.resolve", (event) =>
      Effect.sync(() => {
        const consult = event.kind === "generate" ? pending.get(event.sessionID) : undefined
        if (consult !== undefined) event.model = { ...consult.advisor }
      }),
    )

    yield* ctx.session.hook("generate", (event) =>
      Effect.sync(() => {
        if (!pending.has(event.sessionID)) {
          // As in the hook above, so other `generate` calls read the chat's prompt cache.
          if (advisorFor(event.model, settings, event.agent, harnessRun) === undefined) delete event.tools[NAME]
          return
        }
        event.options.maxTokens = MAX_TOKENS
      }),
    )

    yield* ctx.tool.transform((editor) =>
      editor.add({
        name: NAME,
        options: { codemode: false },
        description: DESCRIPTION,
        input: Input,
        output: Output,
        execute: (input, context) =>
          Effect.gen(function* () {
            const sessionID = String(context.sessionID)
            const step = executor.get(sessionID)
            const advisor = step === undefined ? undefined : advisorFor(step.model, settings, step.agent, harnessRun)
            const run = yield* rootOf(sessionID)
            const used = perRun.get(run) ?? 0
            const result = (code: Code | undefined, text: string, truncated = false, count = used) => ({
              output: {
                advisor: advisor === undefined ? "none" : `${advisor.providerID}/${advisor.id}`,
                ok: code === undefined,
                ...(code === undefined ? {} : { code }),
                truncated,
                used: count,
                remaining: Math.max(0, settings.maxPerRun - count),
              },
              content: text,
            })
            if (advisor === undefined) return result("not_configured", unavailable("not_configured"))
            if (pending.has(sessionID)) return result("busy", unavailable("busy"))
            const key = `${sessionID}:${String(context.messageID)}`
            if ((perStep.get(key) ?? 0) >= MAX_PER_STEP)
              return result("max_uses_exceeded", unavailable("max_uses_exceeded"))
            if (used >= settings.maxPerRun) return result("budget_spent", unavailable("budget_spent"))
            perStep.set(key, (perStep.get(key) ?? 0) + 1)
            perRun.set(run, used + 1)
            pending.set(sessionID, { advisor })
            const answer = yield* ctx.session
              .generate({ sessionID: Session.ID.make(sessionID), prompt: prompt(input.question) })
              .pipe(
                Effect.timeoutOrElse({
                  duration: TIMEOUT,
                  orElse: () => Effect.succeed("timeout" as const),
                }),
                Effect.catchIf(isContextOverflow, () => Effect.succeed("prompt_too_long" as const)),
                Effect.catch((error) => Effect.succeed(failure(error))),
                Effect.ensuring(Effect.sync(() => pending.delete(sessionID))),
              )
            if (answer === "model_not_found") {
              // The configured advisor model does not resolve: nothing was sent or billed, so the slot is returned.
              perRun.set(run, Math.max(0, (perRun.get(run) ?? 1) - 1))
              return result(answer, unavailable(answer), false, perRun.get(run) ?? 0)
            }
            if (typeof answer === "string") return result(answer, unavailable(answer), false, used + 1)
            const text = answer.text.trim()
            if (text === "") return result("unavailable", unavailable("unavailable"), false, used + 1)
            const truncated = answer.tokens.output >= MAX_TOKENS
            return result(
              undefined,
              truncated ? `${text}\n[Advice cut at ${MAX_TOKENS} tokens.]` : text,
              truncated,
              used + 1,
            )
          }),
      }),
    )
  }),
})

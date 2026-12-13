import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import type { Tool } from "@opencode/schema/tool"
import type { SessionContext, SessionGenerate, SessionModelResolve } from "@opencode/plugin/effect/session"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { ConsultPlugin } from "@opencode/core/plugin/consult"
import { OrchestratorPlugin } from "@opencode/core/plugin/orchestrator"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "./host"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, Location.node]), [
    Global.node.replace(
      Layer.succeed(Global.Service, Global.Service.of(Global.make({ data: "/d", config: "/c", tmp: "/t" }))),
    ),
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("/project") }))),
    ),
  ]) as unknown as Layer.Layer<unknown, never>,
)

const sessionID = Session.ID.make("ses_consult")
const childID = Session.ID.make("ses_consult_child")
const ref = (providerID: string, id: string) => ({ providerID: Provider.ID.make(providerID), id: Model.ID.make(id) })
const MISTRAL = { advisor: { outside: ["mistral/mistral-large-4"] } }
const settings = (experimental: Parameters<typeof OrchestratorPlugin.advisorSettings>[0]) =>
  OrchestratorPlugin.advisorSettings(experimental)

type Reply = { text: string; output?: number } | { fail: unknown }

/** Installs the plugin against stub session hooks; `session.generate` runs the registered hooks the way core does. */
const install = Effect.fnUntraced(function* (experimental: unknown, replies: Reply[] = [], research = false) {
  const agent = yield* Agent.Service
  const tools = new Map<string, Tool.Info>()
  const context: ((event: SessionContext) => Effect.Effect<void>)[] = []
  const resolve: ((event: SessionModelResolve) => Effect.Effect<void>)[] = []
  const generate: ((event: SessionGenerate) => Effect.Effect<void>)[] = []
  const sent: { sessionID: string; prompt: string; model: unknown; maxTokens: unknown }[] = []
  const plugin = host({
    agent: agentHost(agent),
    tool: {
      // SAFETY: the plugin only adds one tool.
      transform: (callback) =>
        Effect.sync(() => callback({ add: (tool: Tool.Info) => void tools.set(tool.name, tool) } as never)) as never,
      reload: () => Effect.die("unused tool.reload"),
      list: () => Effect.die("unused tool.list"),
      hook: () => Effect.die("unused tool.hook"),
    },
    session: {
      // SAFETY: the plugin reads only parentID, to find a run's root.
      get: (input) =>
        Effect.succeed({ id: input.sessionID, parentID: input.sessionID === childID ? sessionID : undefined }) as never,
      hook: ((name: string, callback: never) =>
        Effect.sync(() => {
          if (name === "context") context.push(callback)
          if (name === "experimental.model.resolve") resolve.push(callback)
          if (name === "generate") generate.push(callback)
          return { dispose: Effect.void }
        })) as never,
      generate: ((input: { sessionID: Session.ID; prompt: string }) =>
        Effect.gen(function* () {
          const resolving = { sessionID: input.sessionID, agent: "general", kind: "generate", model: ref("x", "x") }
          yield* Effect.forEach(resolve, (hook) => hook(resolving as never))
          const request = { sessionID: input.sessionID, options: {} as Record<string, unknown> }
          yield* Effect.forEach(generate, (hook) => hook(request as never))
          sent.push({
            sessionID: input.sessionID,
            prompt: input.prompt,
            model: resolving.model,
            maxTokens: request.options.maxTokens,
          })
          const reply = replies.shift() ?? { text: "Check the edge case first." }
          if ("fail" in reply) return yield* Effect.fail(reply.fail)
          return {
            text: reply.text,
            tokens: { input: 1000, output: reply.output ?? 120, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0.01,
          }
        })) as never,
    },
  })
  yield* AgentPlugin.Plugin.effect(plugin).pipe(
    Effect.provideService(
      Flag.Service,
      // SAFETY: the agent plugin reads only the flag changes stream and flag values.
      Flag.Service.of({
        enabled: () => Effect.succeed(research),
        changes: () => Stream.empty,
        current: () => ({ full_codemode: { enabled: false } }),
      } as never),
    ),
  )
  yield* ConsultPlugin.Plugin.effect(plugin).pipe(
    Effect.provideService(
      Config.Service,
      // SAFETY: the plugin reads only the config entries.
      Config.Service.of({ entries: () => Effect.succeed([{ type: "document", info: { experimental } }]) } as never),
    ),
    Effect.provideService(
      Flag.Service,
      // SAFETY: the plugin reads only the research flag.
      Flag.Service.of({ enabled: () => Effect.succeed(research) } as never),
    ),
  )
  return { agent, tools, tool: tools.get(ConsultPlugin.NAME)!, context, sent }
})

/** Runs the context hook for a step, as the Session does before each request. */
const step = (
  hooks: ((event: SessionContext) => Effect.Effect<void>)[],
  model: ReturnType<typeof ref>,
  agent = "general",
  id: Session.ID = sessionID,
) =>
  Effect.gen(function* () {
    const event = {
      sessionID: id,
      agent,
      model,
      system: [],
      messages: [],
      options: {},
      tools: { read: { description: "", input: {} }, [ConsultPlugin.NAME]: { description: "", input: {} } },
    } as unknown as SessionContext
    yield* Effect.forEach(hooks, (hook) => hook(event))
    return Object.keys(event.tools)
  })

type Result = {
  output: { advisor: string; ok: boolean; code?: string; truncated: boolean; used: number; remaining: number }
  content: string
}
const call = (tool: Tool.Info, input: { question?: string } = {}, messageID = "msg_1", id: Session.ID = sessionID) =>
  // SAFETY: the test calls the tool with the context fields it reads.
  (tool.execute as (input: unknown, context: unknown) => Effect.Effect<Result, unknown>)(input, {
    sessionID: id,
    agent: "general",
    messageID,
    id: "call_1",
    progress: () => Effect.void,
  })

describe("ConsultPlugin", () => {
  it.effect("reads one advisor setting, with the old keys as aliases", () =>
    Effect.sync(() => {
      expect(settings(undefined)).toEqual({ model: undefined, outside: undefined, maxPerRun: 8 })
      expect(settings({ advisor_model: false, consult_model: "mistral/m" })).toEqual({
        model: false,
        outside: "mistral/m",
        maxPerRun: 8,
      })
      expect(
        settings({
          advisor: { model: "anthropic/claude-fable-5-2", outside: false, max_per_run: 4 },
          advisor_model: false,
          consult_model: "mistral/m",
        }),
      ).toEqual({ model: "anthropic/claude-fable-5-2", outside: false, maxPerRun: 4 })
    }),
  )

  it.effect("picks the outside advisor on the step's own provider, above the model doing the work", () =>
    Effect.sync(() => {
      const mistral = settings(MISTRAL)
      expect(ConsultPlugin.advisorFor(ref("mistral", "mistral-medium-3"), mistral, "general")).toEqual(
        ref("mistral", "mistral-large-4"),
      )
      // One entry per provider: a Bedrock step takes the Bedrock entry.
      const list = settings({
        advisor: { outside: ["mistral/mistral-large-4", "amazon-bedrock/us.anthropic.claude-opus-5-5"] },
      })
      expect(
        ConsultPlugin.advisorFor(ref("amazon-bedrock", "us.anthropic.claude-haiku-5-5"), list, "general")?.id,
      ).toBe(Model.ID.make("us.anthropic.claude-opus-5-5"))
      // Claude models wrapped by another provider are ranked: never sideways or down.
      expect(
        ConsultPlugin.advisorFor(ref("amazon-bedrock", "us.anthropic.claude-fable-5-2"), list, "general"),
      ).toBeUndefined()
      // Off without an entry, off with false, none for a provider without an entry, never the same model.
      expect(ConsultPlugin.advisorFor(ref("mistral", "mistral-medium-3"), settings({}), "general")).toBeUndefined()
      expect(
        ConsultPlugin.advisorFor(
          ref("mistral", "mistral-medium-3"),
          settings({ advisor: { outside: false } }),
          "general",
        ),
      ).toBeUndefined()
      expect(ConsultPlugin.advisorFor(ref("openai", "gpt-5"), mistral, "general")).toBeUndefined()
      expect(ConsultPlugin.advisorFor(ref("mistral", "mistral-large-4"), mistral, "general")).toBeUndefined()
    }),
  )

  it.effect(
    "serves research agents on Anthropic with the Anthropic advisor, and leaves other Anthropic steps native",
    () =>
      Effect.sync(() => {
        const defaults = settings({})
        expect(ConsultPlugin.advisorFor(ref("anthropic", "claude-haiku-5-5"), defaults, "reader")).toEqual(
          ref("anthropic", "claude-opus-5-5"),
        )
        expect(
          ConsultPlugin.advisorFor(
            ref("anthropic", "claude-sonnet-5-5"),
            settings({ advisor: { model: "anthropic/claude-fable-5-2" } }),
            "research",
          ),
        ).toEqual(ref("anthropic", "claude-fable-5-2"))
        // Other agents keep the native tool, and the rank and off switch still hold.
        expect(ConsultPlugin.advisorFor(ref("anthropic", "claude-haiku-5-5"), defaults, "general")).toBeUndefined()
        expect(ConsultPlugin.advisorFor(ref("anthropic", "claude-opus-5-5"), defaults, "research")).toBeUndefined()
        expect(
          ConsultPlugin.advisorFor(
            ref("anthropic", "claude-haiku-5-5"),
            settings({ advisor: { model: false } }),
            "reader",
          ),
        ).toBeUndefined()
        // The answer reviewer is a research agent too.
        expect(ConsultPlugin.advisorFor(ref("anthropic", "claude-haiku-5-5"), defaults, "reviewer")).toEqual(
          ref("anthropic", "claude-opus-5-5"),
        )
        // With the research flag, the orchestrator leads research and consults through the harness too.
        expect(
          ConsultPlugin.advisorFor(
            ref("anthropic", "claude-sonnet-5-5"),
            defaults,
            "orchestrator",
            OrchestratorPlugin.researchAgents(true),
          ),
        ).toEqual(ref("anthropic", "claude-opus-5-5"))
        expect(
          ConsultPlugin.advisorFor(
            ref("anthropic", "claude-sonnet-5-5"),
            defaults,
            "orchestrator",
            OrchestratorPlugin.researchAgents(false),
          ),
        ).toBeUndefined()
      }),
  )

  it.effect("offers the tool only to steps it serves, and lets explore use it", () =>
    Effect.gen(function* () {
      const { agent, context } = yield* install(MISTRAL)
      expect(yield* step(context, ref("mistral", "mistral-medium-3"))).toEqual(["read", ConsultPlugin.NAME])
      // Never beside the native advisor.
      expect(yield* step(context, ref("anthropic", "claude-haiku-5-5"))).toEqual(["read"])
      expect(yield* step(context, ref("anthropic", "claude-haiku-5-5"), "reader")).toEqual(["read", ConsultPlugin.NAME])
      expect(yield* step(context, ref("openai", "gpt-5"))).toEqual(["read"])
      const explore = (yield* agent.get(Agent.ID.make("explore")))!
      expect(Permission.evaluate(ConsultPlugin.NAME, "*", explore.permissions).effect).toBe("allow")
    }),
  )

  it.effect("asks the advisor model on the session's context, capped, and returns its advice", () =>
    Effect.gen(function* () {
      const { tool, context, sent } = yield* install(MISTRAL)
      yield* step(context, ref("mistral", "mistral-medium-3"))
      const result = yield* call(tool, { question: "I found X, you said Y. Which wins?" })
      expect(result.content).toBe("Check the edge case first.")
      expect(result.output).toEqual({
        advisor: "mistral/mistral-large-4",
        ok: true,
        truncated: false,
        used: 1,
        remaining: OrchestratorPlugin.ADVISOR_MAX_PER_RUN - 1,
      })
      expect(sent).toHaveLength(1)
      expect(sent[0]!.model).toEqual(ref("mistral", "mistral-large-4"))
      expect(sent[0]!.maxTokens).toBe(ConsultPlugin.MAX_TOKENS)
      expect(sent[0]!.prompt).toContain("Advisor:")
      expect(sent[0]!.prompt).toContain("The assistant asks: I found X, you said Y. Which wins?")
      expect(sent[0]!.prompt).toContain(`under ${ConsultPlugin.WORDS} words`)
    }),
  )

  it.effect("consults Opus for a research agent on Anthropic", () =>
    Effect.gen(function* () {
      const { tool, context, sent } = yield* install({}, [], true)
      yield* step(context, ref("anthropic", "claude-haiku-5-5"), "critic")
      const result = yield* call(tool)
      expect(result.output).toMatchObject({ ok: true, advisor: "anthropic/claude-opus-5-5" })
      expect(sent[0]!.model).toEqual(ref("anthropic", "claude-opus-5-5"))
    }),
  )

  it.effect("marks advice the cap cut off", () =>
    Effect.gen(function* () {
      const { tool, context } = yield* install(MISTRAL, [{ text: "Long advice", output: ConsultPlugin.MAX_TOKENS }])
      yield* step(context, ref("mistral", "mistral-medium-3"))
      const result = yield* call(tool)
      expect(result.output.truncated).toBe(true)
      expect(result.content).toBe(`Long advice\n[Advice cut at ${ConsultPlugin.MAX_TOKENS} tokens.]`)
    }),
  )

  it.effect("stops at the per-step and per-run caps, shared with subagents, without failing the step", () =>
    Effect.gen(function* () {
      const { tool, context, sent } = yield* install(MISTRAL)
      const max = OrchestratorPlugin.ADVISOR_MAX_PER_RUN
      yield* step(context, ref("mistral", "mistral-medium-3"))
      yield* step(context, ref("mistral", "mistral-small-4"), "explore", childID)
      for (let n = 0; n < ConsultPlugin.MAX_PER_STEP; n++) expect((yield* call(tool)).output.ok).toBe(true)
      const over = yield* call(tool)
      expect(over.output.code).toBe("max_uses_exceeded")
      expect(over.content).toBe(ConsultPlugin.unavailable("max_uses_exceeded"))
      // The subagent's consults count against the same run.
      for (let n = ConsultPlugin.MAX_PER_STEP; n < max; n++)
        expect((yield* call(tool, {}, `msg_${n}`, childID)).output.ok).toBe(true)
      const spent = yield* call(tool, {}, "msg_last")
      expect(spent.output).toMatchObject({ code: "budget_spent", used: max, remaining: 0 })
      expect(sent).toHaveLength(max)
      expect(sent.filter((item) => item.sessionID === childID)).toHaveLength(max - ConsultPlugin.MAX_PER_STEP)
      // The run's cap is configurable.
      const small = yield* install({ advisor: { ...MISTRAL.advisor, max_per_run: 1 } })
      yield* step(small.context, ref("mistral", "mistral-medium-3"))
      expect((yield* call(small.tool)).output.ok).toBe(true)
      expect((yield* call(small.tool, {}, "msg_2")).output.code).toBe("budget_spent")
    }),
  )

  it.effect("turns a failed consult into advice to carry on", () =>
    Effect.gen(function* () {
      const { tool, context } = yield* install(MISTRAL, [
        { fail: { _tag: "SessionRunnerModel.ModelUnavailableError" } },
        { fail: new Error("overloaded") },
        { text: "   " },
      ])
      yield* step(context, ref("mistral", "mistral-medium-3"))
      const missing = yield* call(tool, {}, "msg_a")
      // A model that does not resolve was never billed, so it does not use up one of the run's consults.
      expect(missing.output).toMatchObject({ ok: false, code: "model_not_found", used: 0 })
      expect(missing.content).toBe("Advisor unavailable (model_not_found). Continue without advice.")
      expect((yield* call(tool, {}, "msg_b")).output).toMatchObject({ code: "unavailable", used: 1 })
      expect((yield* call(tool, {}, "msg_c")).output).toMatchObject({ code: "unavailable", used: 2 })
    }),
  )

  it.effect("adds nothing with both advisors off", () =>
    Effect.gen(function* () {
      const off = yield* install({ advisor: { model: false, outside: false } })
      expect(off.tools.size).toBe(0)
      expect(off.context).toHaveLength(0)
      expect((yield* install({ advisor_model: false })).tools.size).toBe(0)
    }),
  )

  it.effect("answers not_configured for a session it has not seen a step of", () =>
    Effect.gen(function* () {
      const { tool, sent } = yield* install(MISTRAL)
      expect((yield* call(tool)).output.code).toBe("not_configured")
      expect(sent).toHaveLength(0)
    }),
  )
})

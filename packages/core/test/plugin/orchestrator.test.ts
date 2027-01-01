import { describe, expect } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import type { Tool } from "@opencode/schema/tool"
import type { SessionContext, SessionHttpRequest } from "@opencode/plugin/effect/session"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { OrchestratorPlugin } from "@opencode/core/plugin/orchestrator"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "./host"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, Location.node, Flag.node]), [
    Flag.node.replace(Flag.testLayer()),
    Global.node.replace(
      Layer.succeed(Global.Service, Global.Service.of(Global.make({ data: "/d", config: "/c", tmp: "/t" }))),
    ),
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("/project") }))),
    ),
  ]) as unknown as Layer.Layer<unknown, never>,
)

const parentID = Session.ID.make("ses_orchestrator_parent")
const childID = Session.ID.make("ses_orchestrator_child")

/** Installs core's agents, then the orchestrator, against the real agent state and a stub session domain. */
const install = Effect.fnUntraced(function* (
  modelTiers?: string[],
  advisorModel?: string | false,
  experimental: Record<string, unknown> = {},
) {
  const agent = yield* Agent.Service
  const tools = new Map<string, Tool.Info>()
  const sent: { sessionID: string; text: string; delivery?: string; metadata?: unknown }[] = []
  const hooks: ((event: SessionContext) => Effect.Effect<void>)[] = []
  const http: ((event: SessionHttpRequest) => Effect.Effect<void>)[] = []
  const context = host({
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
      // SAFETY: the tool reads only parentID.
      get: (input) =>
        Effect.succeed({ id: input.sessionID, parentID: input.sessionID === childID ? parentID : undefined }) as never,
      synthetic: (input) => Effect.sync(() => void sent.push(input)) as never,
      // SAFETY: the plugins register only the context and http.request hooks.
      hook: ((name: string, callback: (event: never) => Effect.Effect<void>) =>
        Effect.sync(() => {
          if (name === "context") hooks.push(callback as never)
          if (name === "http.request") http.push(callback as never)
          return { dispose: Effect.void }
        })) as never,
    },
  })
  yield* AgentPlugin.Plugin.effect(context)
  yield* OrchestratorPlugin.Plugin.effect(context)
  yield* OrchestratorPlugin.Tiers.effect(context).pipe(
    Effect.provideService(
      Config.Service,
      // SAFETY: Tiers reads only the config entries.
      Config.Service.of({
        entries: () =>
          Effect.succeed([
            {
              type: "document",
              info: { experimental: { model_tiers: modelTiers, advisor_model: advisorModel, ...experimental } },
            },
          ]),
      } as never),
    ),
  )
  return { agent, tools, sent, hooks, http }
})

const call = (tool: Tool.Info, sessionID: Session.ID, message: string) =>
  // SAFETY: the test calls the tool with the context fields it reads.
  (tool.execute as (input: unknown, context: unknown) => Effect.Effect<unknown, unknown>)(
    { message },
    { sessionID, agent: "explore", messageID: "msg_1", id: "call_1", progress: () => Effect.void },
  )

describe("OrchestratorPlugin", () => {
  it.effect("makes the orchestrator the default agent, ahead of Build", () =>
    Effect.gen(function* () {
      const { agent } = yield* install()
      const selected = yield* agent.select()
      expect(selected.id).toBe(OrchestratorPlugin.ID)
      expect((yield* agent.list())[0]?.id).toBe(OrchestratorPlugin.ID)
      // Build is untouched and still a primary agent the user can pick.
      expect((yield* agent.get(Agent.defaultID))?.mode).toBe("primary")
    }),
  )

  it.effect("delegates changes: no edits, subagents allowed, messaging only for subagents", () =>
    Effect.gen(function* () {
      const { agent } = yield* install()
      const info = (yield* agent.get(OrchestratorPlugin.ID))!
      expect(info.mode).toBe("primary")
      // The prompt is added beside core's base prompt by the context hook, not as a replacement for it.
      expect(info.system).toBeUndefined()
      expect(Permission.evaluate("edit", "src/a.ts", info.permissions).effect).toBe("deny")
      expect(Permission.evaluate("subagent", "general", info.permissions).effect).toBe("allow")
      expect(Permission.evaluate("read", "/project/a.ts", info.permissions).effect).toBe("allow")
      expect(Permission.evaluate(OrchestratorPlugin.MESSAGE_PARENT, "*", info.permissions).effect).toBe("deny")
      const explore = (yield* agent.get(Agent.ID.make("explore")))!
      expect(Permission.evaluate(OrchestratorPlugin.MESSAGE_PARENT, "*", explore.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "*", explore.permissions).effect).toBe("deny")
      const general = (yield* agent.get(Agent.ID.make("general")))!
      expect(Permission.evaluate(OrchestratorPlugin.MESSAGE_PARENT, "*", general.permissions).effect).toBe("allow")
    }),
  )

  const ref = (id: string) => ({ id: Model.ID.make(id), providerID: Provider.ID.make("anthropic") })
  const models = Effect.fnUntraced(function* (agent: Agent.Interface) {
    return Object.fromEntries(
      yield* Effect.forEach(["orchestrator", "build", "general", "explore"], (id) =>
        agent.get(Agent.ID.make(id)).pipe(Effect.map((info) => [id, info?.model] as const)),
      ),
    )
  })

  it.effect("sets no agent's model without config, so the user's selection decides", () =>
    Effect.gen(function* () {
      const { agent } = yield* install()
      expect(yield* models(agent)).toEqual({
        orchestrator: undefined,
        build: undefined,
        general: undefined,
        explore: undefined,
      })
      // Plan's plugin is not installed here; it is on the lead tier with Build.
      expect(OrchestratorPlugin.TIER_OF.plan).toBe(0)
    }),
  )

  it.effect("swaps the chain from config: opus > sonnet > haiku", () =>
    Effect.gen(function* () {
      const { agent } = yield* install([
        "anthropic/claude-opus-5-5",
        "anthropic/claude-sonnet-5-5",
        "anthropic/claude-haiku-5-5",
      ])
      expect(yield* models(agent)).toEqual({
        orchestrator: ref("claude-opus-5-5"),
        build: ref("claude-opus-5-5"),
        general: ref("claude-sonnet-5-5"),
        explore: ref("claude-haiku-5-5"),
      })
    }),
  )

  it.effect("fills missing tiers from the one above, and skips malformed entries", () =>
    Effect.sync(() => {
      const fable = ref("claude-fable-5-2")
      expect(OrchestratorPlugin.tiers(["anthropic/claude-fable-5-2"])).toEqual([fable, fable, fable])
      const opus = ref("claude-opus-5-5")
      expect(OrchestratorPlugin.tiers(["opus", "anthropic/claude-opus-5-5", "anthropic/"])).toEqual([opus, opus, opus])
      expect(OrchestratorPlugin.tiers(["nonsense"])).toEqual(OrchestratorPlugin.tiers(undefined))
    }),
  )

  const go = (id: string) => ({ id: Model.ID.make(id), providerID: Provider.ID.make("opencode-go") })

  it.effect("puts the research critic and reviewer on the small tier, MiMo 2.6 Flash by default", () =>
    Effect.sync(() => {
      expect(OrchestratorPlugin.TIER_OF.critic).toBe("small")
      expect(OrchestratorPlugin.TIER_OF.reviewer).toBe("small")
      expect(OrchestratorPlugin.small(undefined)).toEqual(go("mimo-v2.6-flash"))
      expect(OrchestratorPlugin.SMALL_MODELS).toEqual([
        "opencode-go/mimo-v2.6-flash",
        "opencode-go/hy4-flash",
        "opencode-go/deepseek-v4.1-flash",
      ])
      // A malformed choice keeps the default rather than leaving the tier without a model.
      expect(OrchestratorPlugin.small("hy4-flash")).toEqual(go("mimo-v2.6-flash"))
      expect(OrchestratorPlugin.models({ small_model: "opencode-go/hy4-flash" }).small).toEqual(go("hy4-flash"))
    }),
  )

  const sonnet = ref("claude-sonnet-5-5")
  const haiku = ref("claude-haiku-5-5")
  const qwen = { id: Model.ID.make("qwen"), providerID: Provider.ID.make("lmstudio") }
  const all = [sonnet, haiku, go("mimo-v2.6-flash"), go("muse-ember-1.1"), qwen]
  const start = (id: string, from: Model.Ref | undefined, available: readonly Model.Ref[] = all, model?: Model.Ref) =>
    OrchestratorPlugin.startModel({ agent: { id, model }, from, available, experimental: undefined })

  it.effect("gives the subagents of a cloud session their tier's default, and the lead's agents none", () =>
    Effect.sync(() => {
      expect(start("general", sonnet)).toEqual(haiku)
      expect(start("explore", sonnet)).toEqual(haiku)
      expect(start("critic", sonnet)).toEqual(go("mimo-v2.6-flash"))
      expect(start("loop-critic", sonnet)).toBeUndefined()
      expect(start("custom", sonnet)).toBeUndefined()
      // With only OpenCode Go connected, the parent's model takes over; a small tier Go does not serve takes tier 1.
      expect(start("general", go("muse-ember-1.1"), [go("muse-ember-1.1"), go("mimo-v2.6-flash")])).toBeUndefined()
      expect(start("critic", sonnet, [sonnet, haiku])).toEqual(haiku)
      // A model the user set on the agent is kept, so an unavailable one still fails by name.
      expect(start("general", sonnet, all, go("gone"))).toEqual(go("gone"))
    }),
  )

  it.effect("keeps the subagents of a local session local unless config names a model", () =>
    Effect.sync(() => {
      const own = (id: string, experimental?: Parameters<typeof OrchestratorPlugin.ownModel>[0]["experimental"]) =>
        OrchestratorPlugin.ownModel({ agent: { id }, from: qwen, available: all, experimental })
      for (const id of ["general", "explore", "critic", "reviewer"]) {
        expect(start(id, qwen)).toBeUndefined()
        expect(own(id)).toBeUndefined()
        // A session whose model is not known could be local.
        expect(start(id, undefined)).toBeUndefined()
      }
      expect(start("general", qwen, all, haiku)).toEqual(haiku)
      // The configured small model is gone: tier 1 stands in only when config names it too.
      const gone = { id: "critic", model: go("gone") }
      const configured = { small_model: "opencode-go/gone" }
      const critic = { agent: gone, from: qwen, available: all }
      expect(OrchestratorPlugin.ownModel({ ...critic, experimental: configured })).toBeUndefined()
      expect(
        OrchestratorPlugin.ownModel({
          ...critic,
          experimental: { ...configured, model_tiers: ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"] },
        }),
      ).toEqual(haiku)
      // A local model set on the agent whose app is closed fails by name instead of taking a cloud parent's model.
      const closed = { id: Model.ID.make("closed"), providerID: Provider.ID.make("ollama") }
      expect(
        OrchestratorPlugin.ownModel({
          agent: { id: "general", model: closed },
          from: sonnet,
          available: all,
          experimental: undefined,
        }),
      ).toEqual(closed)
    }),
  )

  it.effect("moves any agent to any tier with agent_tiers, the small one included", () =>
    Effect.gen(function* () {
      const { agent } = yield* install(undefined, undefined, {
        small_model: "opencode-go/deepseek-v4.1-flash",
        agent_tiers: { explore: "small", general: 0 },
      })
      expect(yield* models(agent)).toEqual({
        orchestrator: undefined,
        build: undefined,
        general: ref("claude-sonnet-5-5"),
        explore: go("deepseek-v4.1-flash"),
      })
      // An override keeps the rest of the built-in assignment, and can take the critic off the small tier.
      expect(OrchestratorPlugin.assignment({ critic: 1 })).toEqual({ ...OrchestratorPlugin.TIER_OF, critic: 1 })
    }),
  )

  it.effect("delivers a subagent's message to its parent as a steer, fenced as a subagent message", () =>
    Effect.gen(function* () {
      const { tools, sent } = yield* install()
      const tool = tools.get(OrchestratorPlugin.MESSAGE_PARENT)!
      expect(tool.output).toBeDefined()
      const result = (yield* call(tool, childID, "Two configs disagree: which one wins?")) as {
        output: unknown
      }
      expect(result.output).toEqual({ parentSessionID: parentID, delivered: true })
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        sessionID: parentID,
        delivery: "steer",
        metadata: { source: "subagent-message", childID, agent: "explore" },
      })
      expect(sent[0]!.text).toBe(
        OrchestratorPlugin.render({
          sessionID: childID,
          agent: "explore",
          message: "Two configs disagree: which one wins?",
        }),
      )
      expect(sent[0]!.text).toContain(`To reply, call subagent with sessionID "${childID}".`)
    }),
  )

  it.effect("refuses from a session with no parent", () =>
    Effect.gen(function* () {
      const { tools, sent } = yield* install()
      const exit = yield* Effect.exit(call(tools.get(OrchestratorPlugin.MESSAGE_PARENT)!, parentID, "hello"))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(sent).toHaveLength(0)
    }),
  )

  const request = (sessionID: Session.ID, agent: string, system: string) =>
    ({
      sessionID,
      agent,
      model: { id: "claude-sonnet-5-5", providerID: "anthropic" },
      system: [{ type: "text", text: system }],
      messages: [],
      options: {},
      tools: {
        read: { description: "", input: {} },
        subagent: { description: "", input: { properties: { model: { description: "NEVER set this" } } } },
        [OrchestratorPlugin.MESSAGE_PARENT]: { description: "", input: {} },
      },
    }) as unknown as SessionContext

  it.effect("adds its prompt after core's base prompt, once, keeping an agent's own addition last", () =>
    Effect.gen(function* () {
      const { hooks } = yield* install()
      const base = SessionSystemPrompt.make(["read", "subagent", OrchestratorPlugin.MESSAGE_PARENT])
      const head = `${base}\n\n${OrchestratorPlugin.PROMPT}`
      const plain = request(parentID, OrchestratorPlugin.ID, base)
      yield* Effect.forEach(hooks, (hook) => hook(plain))
      expect(plain.system[0]!.text).toBe(head)
      // Code Mode's catalog never lists subagent; the model must still know it can call it (live test A3).
      expect(OrchestratorPlugin.PROMPT).toContain("never from inside an execute script")
      // A request whose system is reused must not get the prompt twice.
      yield* Effect.forEach(hooks, (hook) => hook(plain))
      expect(plain.system[0]!.text).toBe(head)
      const lead = request(parentID, OrchestratorPlugin.ID, "Lead the research.")
      yield* Effect.forEach(hooks, (hook) => hook(lead))
      expect(lead.system[0]!.text).toBe(`${head}\n\nLead the research.`)
      const build = request(parentID, "build", base)
      yield* Effect.forEach(hooks, (hook) => hook(build))
      expect(build.system[0]!.text).toBe(base)
      // Stepping up goes through the advisor, so core's rule on the subagent tool's model stays as it is.
      const describe = (request: SessionContext) =>
        (request.tools.subagent!.input as { properties: { model: { description: string } } }).properties.model
          .description
      expect(describe(plain)).toBe("NEVER set this")
    }),
  )

  it.effect("offers message_parent only to a session that has a parent", () =>
    Effect.gen(function* () {
      const { hooks } = yield* install()
      const root = request(parentID, "build", "")
      const child = request(childID, "explore", "")
      yield* Effect.forEach(hooks, (hook) => Effect.andThen(hook(root), hook(child)))
      expect(Object.keys(root.tools)).toEqual(["read", "subagent"])
      expect(Object.keys(child.tools)).toEqual(["read", "subagent", OrchestratorPlugin.MESSAGE_PARENT])
    }),
  )

  it.effect("offers a stronger advisor only above the model doing the work", () =>
    Effect.sync(() => {
      expect(OrchestratorPlugin.advisorTool("claude-haiku-5-5", undefined)).toEqual({
        type: "advisor_20260301",
        name: "advisor",
        model: "claude-opus-5-5",
        max_uses: OrchestratorPlugin.ADVISOR_MAX_USES,
        caching: { type: "ephemeral", ttl: "5m" },
      })
      expect(OrchestratorPlugin.advisorTool("claude-sonnet-5-5", "anthropic/claude-fable-5-2")?.model).toBe(
        "claude-fable-5-2",
      )
      // Never sideways or down, never for a model outside the ranking, and not when turned off.
      expect(OrchestratorPlugin.advisorTool("claude-opus-5-5", undefined)).toBeUndefined()
      expect(OrchestratorPlugin.advisorTool("claude-fable-5-2", "anthropic/claude-opus-5-5")).toBeUndefined()
      expect(OrchestratorPlugin.advisorTool("gpt-5", undefined)).toBeUndefined()
      expect(OrchestratorPlugin.advisorTool("claude-haiku-5-5", false)).toBeUndefined()
      expect(OrchestratorPlugin.advisorTool("claude-haiku-5-5", "openai/gpt-5")).toBeUndefined()
    }),
  )

  const sending = (kind: string, model: string, body: unknown, beta?: string, path = "/v1/messages") =>
    ({
      sessionID: childID,
      agent: "general",
      model: { id: model, providerID: "anthropic" },
      kind,
      request: new Request(`https://api.anthropic.com${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(JSON.stringify(body).length),
          ...(beta ? { "anthropic-beta": beta } : {}),
        },
        body: JSON.stringify(body),
      }),
    }) as unknown as SessionHttpRequest

  it.effect("adds the advisor tool and its beta to an Anthropic step", () =>
    Effect.gen(function* () {
      const { http } = yield* install()
      const step = sending("primary", "claude-haiku-5-5", { model: "claude-haiku-5-5", tools: [{ name: "read" }] }, "x")
      yield* Effect.forEach(http, (hook) => hook(step))
      expect(step.request.headers.get("anthropic-beta")).toBe(`x,${OrchestratorPlugin.ADVISOR_BETA}`)
      const sent = (yield* Effect.promise(() => step.request.json())) as { tools: { name: string }[] }
      expect(sent.tools.map((tool) => tool.name)).toEqual(["read", "advisor"])
      // The body grew, so the length copied from the original request is dropped.
      expect(step.request.headers.get("content-length")).toBeNull()
      // Only the Messages call is changed: count_tokens and other endpoints are sent as they were.
      const count = sending("primary", "claude-haiku-5-5", { tools: [] }, undefined, "/v1/messages/count_tokens")
      const counted = count.request
      yield* Effect.forEach(http, (hook) => hook(count))
      expect(count.request).toBe(counted)
      // A compaction gets the beta, so advice already in the history is accepted, but no tool.
      const compaction = sending("compaction", "claude-haiku-5-5", { tools: [] })
      yield* Effect.forEach(http, (hook) => hook(compaction))
      expect(compaction.request.headers.get("anthropic-beta")).toBe(OrchestratorPlugin.ADVISOR_BETA)
      expect(yield* Effect.promise(() => compaction.request.json())).toEqual({ tools: [] })
      // Opus already tops the default advisor, so its step is left alone apart from the beta.
      const top = sending("primary", "claude-opus-5-5", { tools: [] })
      yield* Effect.forEach(http, (hook) => hook(top))
      expect(yield* Effect.promise(() => top.request.json())).toEqual({ tools: [] })
    }),
  )

  it.effect("leaves research agents to the harness-run advisor, so their advice reaches the record", () =>
    Effect.gen(function* () {
      const { http } = yield* install()
      const step = { ...sending("primary", "claude-haiku-5-5", { tools: [{ name: "read" }] }), agent: "reader" }
      yield* Effect.forEach(http, (hook) => hook(step as unknown as SessionHttpRequest))
      expect(yield* Effect.promise(() => step.request.json())).toEqual({ tools: [{ name: "read" }] })
      // The beta stays, so a history holding earlier native advice is still accepted.
      expect(step.request.headers.get("anthropic-beta")).toBe(OrchestratorPlugin.ADVISOR_BETA)
    }),
  )

  it.effect("leaves requests alone with the advisor turned off", () =>
    Effect.gen(function* () {
      const { http } = yield* install(undefined, false)
      const step = sending("primary", "claude-haiku-5-5", { tools: [] })
      const original = step.request
      yield* Effect.forEach(http, (hook) => hook(step))
      expect(step.request).toBe(original)
    }),
  )
})

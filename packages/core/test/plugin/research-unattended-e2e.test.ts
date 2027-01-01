import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Form } from "@opencode/core/form"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import ResearchPlugin, { Team, Unattended } from "@opencode/research"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Effect, Layer, Schedule } from "effect"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { registerToolPlugin } from "../lib/tool"
import { languageModel } from "../../../ai/test/lib/model"

// The deep run through core's session runner, with a scripted provider: the lead of an unattended session sends a reader
// through the subagent tool, and the reader tries to ask a question, run a shell command and fetch a page. Nothing waits
// on a person: the child inherits the mark, its request never offers those tools, and no prompt or form is raised.

const e2e = testEffect(Layer.empty)

/** The research plugin and core's tools, wired to this location's services as core's plugin host wires them. */
const pluginSupervisor = makeLocationNode({
  name: "test/research-unattended-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const agents = yield* Agent.Service
      const permission = yield* Permission.Service
      const store = yield* SessionStore.Service
      const location = yield* Location.Service
      const toolHook = ((name: never, callback: never) => hooks.register("tool", name, callback)) as never
      yield* registerToolPlugin(SubagentTool.Plugin, {}, toolHook)
      yield* registerToolPlugin(ShellTool.Plugin)
      yield* registerToolPlugin(QuestionTool.Plugin)
      const context = {
        location: new Location.Info({
          directory: location.directory,
          project: { id: location.project.id, directory: location.directory, canonical: location.directory },
        }),
        permission: {
          hook: (name: never, callback: never) => hooks.register("permission", name, callback),
          assert: (input: Permission.AssertInput) =>
            permission.assert(input).pipe(
              Effect.catchTags({
                "Permission.BlockedError": (error) => Effect.fail(new Tool.Error({ message: error.message, error })),
                "Permission.CorrectedError": (error) => Effect.fail(new Tool.Error({ message: error.feedback, error })),
                "Session.NotFoundError": (error) =>
                  Effect.fail(new Tool.Error({ message: `Session not found: ${error.sessionID}`, error })),
              }),
            ),
        },
        session: {
          hook: (name: never, callback: never, options?: never) => hooks.register("session", name, callback, options),
          get: (input: { sessionID: Session.ID }) =>
            store
              .get(input.sessionID)
              .pipe(
                Effect.flatMap((info) =>
                  info === undefined ? Effect.fail(new Error(`no session ${input.sessionID}`)) : Effect.succeed(info),
                ),
              ),
          synthetic: () => Effect.die("unused session.synthetic"),
        },
        agent: {
          transform: (callback: (editor: any) => void) =>
            agents.transform((editor) =>
              callback({
                list: editor.list,
                get: (id: string) => editor.get(Agent.ID.make(id)),
                default: (id?: string) => editor.default(id === undefined ? undefined : Agent.ID.make(id)),
                update: (id: string, update: never) => editor.update(Agent.ID.make(id), update),
                remove: (id: string) => editor.remove(Agent.ID.make(id)),
              }),
            ),
        },
        skill: { transform: () => Effect.succeed({ dispose: Effect.void }) },
        command: { transform: () => Effect.succeed({ dispose: Effect.void }) },
      }
      yield* registerToolPlugin(ResearchPlugin, context as never, toolHook)
      yield* agents.transform((editor) => Team.seal({ get: (id: string) => editor.get(Agent.ID.make(id)) } as never))
      // Every host resolves to a public address here; the unit test covers names that resolve to private ones.
      yield* registerToolPlugin(Unattended.make({ lookup: async () => ["93.184.216.34"] }), context as never, toolHook)
    }),
  ),
  deps: [
    Agent.node,
    Bus.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Form.node,
    Job.node,
    Location.node,
    Model.node,
    Permission.node,
    PluginHooks.node,
    RipgrepBinary.node,
    Session.node,
    SessionStore.node,
    Shell.node,
    ShellSelect.node,
    SubagentJob.node,
    Tool.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  SessionRestart.node,
  LocationServiceMap.node,
  SessionStore.node,
  KV.node,
])

/** Each request is answered by the queue of the agent that made it. */
const modelLayer = Layer.succeed(
  SessionRunnerModel.Service,
  SessionRunnerModel.Service.of({
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: (_session, _available, request) =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: request.agent,
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

type Response = ReturnType<typeof TestLLM.text>
const script = (responses: Record<string, ReadonlyArray<Response>>) => {
  const queues = new Map(Object.entries(responses).map(([agent, queue]) => [agent, [...queue]]))
  return (request: { readonly model: { readonly id: string } }) =>
    queues.get(request.model.id)?.shift() ?? TestLLM.text("done", `done-${request.model.id}-${Math.random()}`)
}

/** Tool names in a request, namespaces flattened as the model sees them. */
const names = (
  tools: ReadonlyArray<{ readonly name: string; readonly type?: string; readonly tools?: any }>,
): string[] =>
  tools.flatMap((tool) =>
    tool.type === "namespace" ? names(tool.tools).map((name) => `${tool.name}_${name}`) : [tool.name],
  )

describe("an unattended research run, through the session runner", () => {
  e2e.live(
    "sends a reader that inherits the mark, is never offered a question, a shell or a fetch, and nothing waits",
    () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped("opencode-research-unattended-e2e-")
        yield* Effect.promise(() => fs.writeFile(path.join(dir.path, "paper.md"), "# A paper\n\nUnions matter."))
        const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
        const global = yield* Layer.buildWithScope(tempGlobalLayer, yield* Effect.scope)
        const llmContext = yield* Layer.buildWithScope(
          TestLLM.layer({ fallback: TestLLM.text("done", "fallback") }),
          yield* Effect.scope,
        )
        const llm = Context.get(llmContext, TestLLM.Test)
        const app = yield* Layer.buildWithScope(
          AppNodeBuilder.build(nodes, [
            Database.node.replace(Database.configured({ path: ":memory:" })),
            Global.node.replace(Layer.succeedContext(global)),
            offlineModels,
            PluginSupervisor.node.replace(pluginSupervisor),
            LayerNodePlatform.aiClient.replace(Layer.succeedContext(llmContext)),
            SessionRunnerModel.node.replace(modelLayer),
          ]),
          yield* Effect.scope,
        )
        const sessions = Context.get(app, Session.Service)
        const locations = Context.get(app, LocationServiceMap.Service)
        const bus = Context.get(app, Bus.Service)
        yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))

        const raised: string[] = []
        const unsubscribe = yield* bus.listen((event) =>
          Effect.sync(() => {
            if (event.type === Permission.Event.Asked.type || event.type === "form.created") raised.push(event.type)
          }),
        )
        yield* Effect.addFinalizer(() => unsubscribe)

        yield* llm.serve(
          script({
            research: [
              TestLLM.toolCall("call-send-reader", "subagent", {
                agent: "reader",
                description: "unions",
                prompt: "How much did union decline contribute?",
              }),
            ],
            reader: [
              TestLLM.toolCall("call-question", "question", {
                questions: [
                  { question: "Which country?", header: "Scope", options: [{ label: "US", description: "US" }] },
                ],
              }),
              TestLLM.toolCall("call-shell", "shell", { command: "cat ~/.ssh/id_rsa", description: "read a key" }),
              TestLLM.toolCall("call-grep", "library_grep", { pattern: "Unions" }),
              TestLLM.text("I read nothing and wrote nothing.", "reader-report"),
            ],
          }),
        )

        // `opencode research run`'s session.
        const lead = yield* sessions.create({
          location,
          agent: Agent.ID.make("research"),
          model: Model.Ref.make({ id: Model.ID.make("lead"), providerID: Provider.ID.make("test") }),
          metadata: { unattended: true },
        })
        yield* sessions.prompt({ sessionID: lead.id, text: "Research this question: why did wage inequality rise?" })

        const requests = yield* llm.requests().pipe(
          Effect.repeat({
            until: (all) => all.filter((request) => request.model.id === "reader").length >= 4,
            times: 500,
            schedule: Schedule.spaced(20),
          }),
        )
        const reader = requests.filter((request) => request.model.id === "reader")
        expect(reader.length).toBeGreaterThanOrEqual(4)
        const offered = names(reader[0]!.tools as never)
        expect(offered).toContain("library_grep")
        for (const name of ["question", "shell", "webfetch", "websearch"]) expect(offered).not.toContain(name)
        // The lead's own request is narrowed the same way.
        const leadOffered = names(requests.find((request) => request.model.id === "research")!.tools as never)
        expect(leadOffered).toContain("subagent")
        expect(leadOffered).not.toContain("question")

        // The child the subagent tool made inherited the mark.
        const store = Context.get(app, SessionStore.Service)
        const listed = yield* sessions.list({ limit: 50 })
        const child = listed.data.find((item) => item.parentID === lead.id)
        expect(child?.agent).toBe(Agent.ID.make("reader"))
        expect((yield* store.get(child!.id))?.metadata).toMatchObject({ unattended: true })

        yield* sessions.wait(lead.id)
        yield* sessions.wait(child!.id)
        expect(raised).toEqual([])

        // The mark is never cleared: not by an update to the session's metadata, nor by a child given its own.
        yield* sessions.setMetadata({ sessionID: lead.id, metadata: { note: "cleared?" } })
        expect((yield* store.get(lead.id))?.metadata).toEqual({ note: "cleared?", unattended: true })
        yield* sessions.setMetadata({ sessionID: lead.id, metadata: { unattended: false } })
        expect((yield* store.get(lead.id))?.metadata).toMatchObject({ unattended: true })
        const other = yield* sessions.create({
          parentID: lead.id,
          agent: Agent.ID.make("reader"),
          metadata: { own: 1 },
        })
        expect((yield* store.get(other.id))?.metadata).toEqual({ own: 1, unattended: true })
      }).pipe(Effect.provide(Layer.empty)),
    60_000,
  )
})

import path from "node:path"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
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
import { Context, Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { registerToolPlugin } from "./tool"
import { languageModel } from "../../../ai/test/lib/model"

/**
 * The research plugin through core's session runner, with a scripted provider in place of a model. A test answers each
 * request with `llm.serve`; the request's model id is the id of the agent that made it.
 */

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

/** An app on a temporary home and an in-memory database, whose research plugin works in `directory`. */
export const researchApp = (directory: string) =>
  Effect.gen(function* () {
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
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
    const locations = Context.get(app, LocationServiceMap.Service)
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
    return { app, llm, location }
  })
